// Local server: API, live events (SSE), static UI. Listens on 127.0.0.1 only;
// phones reach it through `tailscale serve` and must be approved devices.
import { exec as execCb, execFile as execFileCb, spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { loadConfig, updateConfig, publicConfig } from './config.js';
import { q, ready, testConnection, closePool, MACHINE } from './db.js';
import { sshExec, sshHint, publicKey } from './ssh.js';
import { normalizeSite, parseImport, upsertSites } from './sites.js';
import { runner, startRun, stopRun, stopAll } from './runner.js';
import { spacesConfigured, listZips } from './spaces.js';
import { listLocalZips, localZipDir, ensureLocalZipDir } from './localzips.js';
import { agentDir, projectsDir, syncAgentDir, scheduleAgentDirSync } from './agentdir.js';
import { aiBus } from './ai/events.js';
import * as ai from './ai/manager.js';
import { claudeLimits, refreshClaudeLimits, agyLimits, codexLimits } from './usage.js';
import { runTool, restoreBackup, cleanBackups, deleteBackup } from './ai/tools.js';
import * as remote from './remote.js';
import { normalizeServer, knownServers, saveServer, deleteServer, scanServer, addFromServer, findSite } from './servers.js';
import { TYPES } from './projects.js';
import { pickFolder, inspectLocal, compareWithServer, diffLocal } from './local.js';
import { procBus, runCommand, stopCommand, listCommands, commandOutput, suggestedCommands, stopAllCommands, runningCommands } from './procs.js';
import { vapidPublicKey, saveSubscription, pushAll } from './push.js';

const PORT = Number(process.env.PORT || 4517);
const APP_MODE = process.env.APP_MODE === '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
ai.setAppApi(`http://127.0.0.1:${PORT}`);

const app = express();
app.disable('x-powered-by');
app.set('etag', false);

// ---- trust -----------------------------------------------------------------
function isLocalRequest(req) {
  if (!LOOPBACK.has(req.socket.remoteAddress)) return false;
  // tailscale serve also connects from loopback but adds these headers.
  if (req.headers['x-forwarded-for'] || req.headers['tailscale-user-login']) return false;
  const host = String(req.headers.host || '').toLowerCase();
  return host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`; // anything else: proxy or DNS rebinding
}

const LINK_ALLOWED = new Set(['/link', '/link.html', '/styles.css', '/manifest.webmanifest', '/sw.js',
  '/api/pair/request', '/api/pair/status', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png', '/icons/maskable-512.png']);

app.use((req, res, next) => {
  res.set({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === req.headers.host; } catch {}
    if (!ok) return res.sendStatus(403); // cross-site request (CSRF)
  }
  if (isLocalRequest(req)) { req.local = true; return next(); }
  if (!loadConfig().remote.enabled) return res.status(403).send('Phone access is off');
  // Only tailscale serve can reach us from a non-local client; require its header.
  if (!LOOPBACK.has(req.socket.remoteAddress) || !req.headers['tailscale-user-login']) return res.sendStatus(403);
  const dev = remote.deviceFromCookie(req);
  if (dev) { req.device = dev; return next(); }
  if (LINK_ALLOWED.has(req.path)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Device not linked' });
  return res.redirect('/link');
});

const localOnly = (req, res, next) => (req.local ? next() : res.status(403).json({ error: 'Only allowed on the Mac itself' }));
const who = (req) => (req.device ? `${req.device.name} (${MACHINE})` : MACHINE);

// Chat messages may carry attached files (base64); everything else stays small.
const jsonSmall = express.json({ limit: '2mb' }), jsonImages = express.json({ limit: '150mb' });
app.use((req, res, next) => (/^\/api\/ai\/\d+\/message$/.test(req.path) ? jsonImages : jsonSmall)(req, res, next));
// Any change to projects or servers refreshes the agent folders (AGENTS.md, .env) shortly after.
app.use((req, res, next) => {
  if (req.method !== 'GET' && /^\/api\/(sites|servers|config)\b/.test(req.path) && !/\/(commands|test|scan)\b/.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 300 && loadConfig().databaseUrl) scheduleAgentDirSync(); });
  }
  next();
});

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw Object.assign(new Error('Bad id'), { status: 400 });
  return n;
};

// ---- AI tool endpoint (called by the MCP bridge) --------------------------
app.post('/api/ai/tool', h(async (req, res) => {
  if (!req.local || req.headers['x-app-token'] !== ai.APP_TOKEN) return res.status(403).json({ error: 'Forbidden' });
  try {
    const text = await runTool(Number(req.body.sessionId), String(req.body.name), req.body.input);
    res.json({ text });
  } catch (e) {
    res.json({ error: e.message }); // tool errors go back to Claude, not as HTTP failures
  }
}));

// ---- config / setup --------------------------------------------------------
app.get('/api/config', h(async (req, res) => {
  res.json({ ...publicConfig(), machine: MACHINE, local: !!req.local, device: req.device ? { id: req.device.id, name: req.device.name } : null,
    publicKey: publicKey(), spacesConfigured: spacesConfigured() });
}));

app.post('/api/config', localOnly, h(async (req, res) => {
  const b = req.body || {};
  if (typeof b.databaseUrl === 'string' && b.databaseUrl && !b.databaseUrl.includes('••••')) {
    if (!/^postgres(ql)?:\/\//.test(b.databaseUrl)) throw Object.assign(new Error('Database URL must start with postgres://'), { status: 400 });
    try { await testConnection(b.databaseUrl); } catch (e) {
      throw Object.assign(new Error(`Cannot connect to the database: ${e.message}`), { status: 400 });
    }
  }
  updateConfig((c) => {
    if (typeof b.databaseUrl === 'string' && b.databaseUrl && !b.databaseUrl.includes('••••')) c.databaseUrl = b.databaseUrl.trim();
    if (b.spaces) {
      for (const k of ['region', 'endpoint', 'bucket', 'prefix', 'key']) if (typeof b.spaces[k] === 'string') c.spaces[k] = b.spaces[k].trim();
      if (typeof b.spaces.secret === 'string' && b.spaces.secret) c.spaces.secret = b.spaces.secret.trim();
    }
    if (b.ssh) {
      if (typeof b.ssh.keyPath === 'string') c.ssh.keyPath = b.ssh.keyPath.trim().replace(/^~(?=\/)/, os.homedir());
      if (b.ssh.port) c.ssh.port = Number(b.ssh.port) || 22;
    }
    if (b.agy) {
      if (typeof b.agy.model === 'string') c.agy.model = b.agy.model.trim();
      if (typeof b.agy.path === 'string') c.agy.path = b.agy.path.trim();
    }
    if (b.codex) {
      c.codex = c.codex || { model: '', path: '' };
      if (typeof b.codex.model === 'string') c.codex.model = b.codex.model.trim();
      if (typeof b.codex.path === 'string') c.codex.path = b.codex.path.trim();
    }
    if (['claude', 'agy', 'codex'].includes(b.aiEngine)) c.aiEngine = b.aiEngine;
    if (['pnpm', 'npm', 'yarn', 'auto'].includes(b.packageManager)) c.packageManager = b.packageManager;
    if (Number.isInteger(b.backupKeepDays) && b.backupKeepDays >= 0 && b.backupKeepDays <= 3650) c.backupKeepDays = b.backupKeepDays;
    if (b.claude) {
      if (typeof b.claude.model === 'string') c.claude.model = b.claude.model.trim();
      if (typeof b.claude.path === 'string') c.claude.path = b.claude.path.trim();
    }
    if (typeof b.psiKey === 'string' && b.psiKey && !b.psiKey.includes('…')) c.psiKey = b.psiKey.trim();
    if (typeof b.localZipDir === 'string') c.localZipDir = b.localZipDir.trim();
    if (typeof b.projectsDir === 'string') c.projectsDir = b.projectsDir.trim();
  });
  if (loadConfig().databaseUrl) await ready();
  res.json(publicConfig());
}));

app.get('/api/premium', h(async (req, res) => {
  const z = await listLocalZips();
  res.json({ dir: localZipDir(), files: z.files });
}));
app.post('/api/premium/open', localOnly, h(async (req, res) => {
  const dir = ensureLocalZipDir();
  if (process.platform === 'darwin') spawn('open', [dir], { stdio: 'ignore' }).unref();
  res.json({ dir });
}));

app.post('/api/spaces/test', localOnly, h(async (req, res) => {
  const zips = await listZips();
  res.json({ plugins: zips.plugins.size, themes: zips.themes.size, sample: [...zips.plugins.values(), ...zips.themes.values()].slice(0, 10) });
}));

// ---- sites -----------------------------------------------------------------
app.get('/api/sites', h(async (req, res) => {
  const { rows } = await q(`SELECT s.*, r.status AS lock_run_status FROM sites s LEFT JOIN runs r ON r.id = s.lock_run_id ORDER BY s.domain`);
  res.json(rows);
}));

app.get('/api/tags', h(async (req, res) => {
  const { rows } = await q(`SELECT t AS tag, count(*)::int AS n FROM sites, unnest(tags) t GROUP BY t ORDER BY t`);
  res.json(rows);
}));

app.post('/api/sites', h(async (req, res) => {
  const s = normalizeSite(req.body || {});
  try {
    const { rows: [row] } = await q(
      `INSERT INTO sites (domain, hostname, username, port, tags, wp_path, type, local_path, branch, build_cmd, restart_cmd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [s.domain, s.hostname, s.username, s.port, s.tags, s.wp_path, s.type, s.local_path, s.branch, s.build_cmd, s.restart_cmd]);
    res.status(201).json(row);
  } catch (e) {
    if (e.code === '23505') throw Object.assign(new Error(`${s.domain} already exists`), { status: 409 });
    throw e;
  }
}));

app.put('/api/sites/:id', h(async (req, res) => {
  const s = normalizeSite(req.body || {});
  const { rows: [row] } = await q(
    `UPDATE sites SET domain=$2, hostname=$3, username=$4, port=$5, tags=$6,
       wp_path = CASE WHEN $7::text IS NOT NULL THEN $7 WHEN (hostname, username) = ($3, $4) THEN wp_path END,
       type=$8, local_path=$9, branch=$10, build_cmd=$11, restart_cmd=$12
     WHERE id=$1 RETURNING *`,
    [id(req), s.domain, s.hostname, s.username, s.port, s.tags, s.wp_path, s.type, s.local_path, s.branch, s.build_cmd, s.restart_cmd]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
}));

app.delete('/api/sites/:id', h(async (req, res) => {
  const { rowCount } = await q('DELETE FROM sites WHERE id=$1 AND lock_run_id IS NULL', [id(req)]);
  if (!rowCount) return res.status(409).json({ error: 'Site not found or busy in a run' });
  res.json({ ok: true });
}));

app.post('/api/sites/import', h(async (req, res) => {
  const { sites, errors } = parseImport(req.body?.text || '');
  const result = sites.length ? await upsertSites(sites) : { added: 0, updated: 0 };
  res.json({ ...result, errors });
}));

app.post('/api/sites/:id/test', h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  const r = await sshExec(site, site.type === 'wordpress' ? 'wp --version' : 'echo "SSH OK on $(hostname)"', { timeoutMs: 45_000 });
  const ok = r.code === 0;
  const hint = ok ? '' : sshHint(r) || (/not found/.test(r.stderr) ? 'SSH works, but WP-CLI (wp) is not installed on this server.' : '');
  res.json({ ok, output: (r.stdout || r.stderr).trim().slice(0, 2000), ms: r.ms, hint,
    publicKey: /publickey/i.test(r.stderr) ? publicKey() : undefined });
}));

// ---- Mac project folders -----------------------------------------------------
app.post('/api/local/pick', localOnly, h(async (req, res) => {
  const dir = await pickFolder();
  res.json(dir ? await inspectLocal(dir) : { cancelled: true });
}));
app.post('/api/local/inspect', h(async (req, res) => res.json(await inspectLocal(String(req.body?.path || '')))));
// Everything the project page shows: the project, its chats and its recent runs.
app.get('/api/sites/:id/overview', h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  const { rows: chats } = await q('SELECT id, kind, workspace, engine, status, updated_at FROM ai_sessions WHERE site_id=$1 ORDER BY updated_at DESC LIMIT 30', [site.id]);
  const { rows: runs } = await q(`SELECT r.id, r.kind, rs.status, rs.finished_at FROM run_sites rs JOIN runs r ON r.id = rs.run_id
    WHERE rs.site_id=$1 ORDER BY r.id DESC LIMIT 10`, [site.id]);
  res.json({ site, chats: chats.map((c) => ({ ...c, working: ai.isWorking(c.id) })), runs });
}));

// Commands in a project's Mac folder: started only by the user, on the Mac itself.
app.get('/api/sites/:id/commands', h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  res.json({ commands: listCommands(site.id), suggested: site.local_path ? suggestedCommands(site.local_path) : [], local: !!req.local });
}));
app.post('/api/sites/:id/commands', localOnly, h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  res.status(201).json(runCommand(site, req.body?.command, req.body?.by === 'ai' ? 'you (AI suggestion)' : 'you'));
}));
app.get('/api/commands/:cid', h(async (req, res) => {
  const p = commandOutput(req.params.cid);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.json(p);
}));
app.post('/api/commands/:cid/stop', localOnly, h(async (req, res) => res.json({ ok: stopCommand(req.params.cid) })));

// The project's agent folder (AGENTS.md, WORKLOG.md, .env): open it in Finder or Terminal.
app.post('/api/sites/:id/agent-folder', localOnly, h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  if (!site.hostname) return res.status(409).json({ error: 'Agent folders are for projects on a server; this project already has its Mac folder.' });
  const dir = await syncAgentDir(site);
  const args = req.body?.app === 'terminal' ? ['-a', 'Terminal', dir] : [dir];
  execFileCb('open', args, () => {});
  res.json({ dir });
}));
app.get('/api/agent-folders', h(async (req, res) => res.json({ dir: projectsDir() })));

app.get('/api/sites/:id/compare', h(async (req, res) => {
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [id(req)]);
  if (!site) return res.status(404).json({ error: 'Not found' });
  res.json(await compareWithServer(site));
}));

// ---- servers (scan a VPS, find a website) ----------------------------------
app.get('/api/servers', h(async (req, res) => res.json(await knownServers())));
app.post('/api/servers', h(async (req, res) => res.status(201).json(await saveServer(req.body || {}))));
app.post('/api/servers/delete', h(async (req, res) => { await deleteServer(req.body || {}); res.json({ ok: true }); }));
app.post('/api/servers/test', h(async (req, res) => {
  const r = await sshExec(normalizeServer(req.body), 'echo "SSH OK on $(hostname) · $(uname -sr)"; command -v git >/dev/null && git --version; command -v wp >/dev/null && wp --version 2>/dev/null; command -v docker >/dev/null && docker --version; bash -lc "command -v node >/dev/null && echo node \\$(node -v)"; true', { timeoutMs: 45_000 });
  res.json({ ok: r.code === 0, output: (r.stdout || r.stderr).trim().slice(0, 2000), hint: r.code === 0 ? '' : sshHint(r),
    publicKey: /publickey/i.test(r.stderr) ? publicKey() : undefined });
}));
app.get('/api/project-types', (req, res) => res.json(TYPES));

app.post('/api/servers/scan', h(async (req, res) => {
  res.json({ installs: await scanServer(normalizeServer(req.body)) });
}));

app.post('/api/servers/add', h(async (req, res) => {
  if (Array.isArray(req.body?.projects)) {
    const picks = req.body.projects.map((p) => ({ path: String(p.path || ''), domain: String(p.domain || '') }));
    const tags = String(req.body.tags || '').split(/[\s,;]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    return res.json(await addFromServer(normalizeServer(req.body), picks, tags));
  }
  const paths = Array.isArray(req.body?.paths) ? req.body.paths.map(String) : [];
  if (!paths.length) return res.status(400).json({ error: 'Choose at least one site' });
  const tags = String(req.body?.tags || '').split(/[\s,;]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  res.json(await addFromServer(normalizeServer(req.body), paths, tags));
}));

// "Is this website on my servers? If yes, do this." MuktoOS finds it; Claude gets the task.
app.post('/api/tasks', h(async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Describe what Claude should do' });
  const server = req.body?.server?.hostname ? normalizeServer(req.body.server) : null;
  const found = await findSite(String(req.body?.domain || ''), server);
  if (!found.site) return res.status(404).json({ error: 'Website not found on your servers', checked: found.checked });
  const s = await ai.createSession({ siteId: found.site.id, kind: 'task', startedBy: who(req), engine: req.body?.engine || loadConfig().aiEngine });
  await ai.send(s.id, text, { startedBy: who(req) });
  res.status(201).json({ sessionId: s.id, site: found.site, addedNow: found.addedNow, foundOn: found.foundOn });
}));

// ---- runs ------------------------------------------------------------------
app.get('/api/runs', h(async (req, res) => {
  const { rows } = await q('SELECT * FROM runs ORDER BY id DESC LIMIT 100');
  res.json(rows);
}));

app.get('/api/runs/:id', h(async (req, res) => {
  const runId = id(req);
  const { rows: [run] } = await q('SELECT * FROM runs WHERE id=$1', [runId]);
  if (!run) return res.status(404).json({ error: 'Not found' });
  const { rows: sites } = await q(
    `SELECT rs.*, s.domain FROM run_sites rs JOIN sites s ON s.id = rs.site_id WHERE rs.run_id=$1 ORDER BY rs.id`, [runId]);
  const { rows: logs } = await q(
    `SELECT id, site_id, level, step, message, data, created_at FROM site_logs WHERE run_id=$1 ORDER BY id LIMIT 20000`, [runId]);
  res.json({ run, sites, logs });
}));

app.post('/api/runs', h(async (req, res) => {
  const { kind, tags, siteIds, options } = req.body || {};
  const run = await startRun({
    kind, tags: Array.isArray(tags) ? tags.map(String) : [], siteIds: Array.isArray(siteIds) ? siteIds.map(Number) : [],
    options: { core: options?.core !== false, plugins: options?.plugins !== false, themes: options?.themes !== false, premium: options?.premium !== false,
      cache: ['auto', 'always', 'never'].includes(options?.cache) ? options.cache : 'auto' },
    startedBy: who(req),
  });
  res.status(201).json(run);
}));

app.post('/api/runs/:id/stop', h(async (req, res) => {
  const ok = await stopRun(id(req));
  if (!ok) return res.status(409).json({ error: 'Run is not active on this machine' });
  res.json({ ok });
}));

// ---- AI sessions -----------------------------------------------------------
app.get('/api/ai', h(async (req, res) => {
  const { rows } = await q(`SELECT a.*, COALESCE(s.domain, 'This Mac') AS domain FROM ai_sessions a LEFT JOIN sites s ON s.id=a.site_id ORDER BY a.updated_at DESC LIMIT 100`);
  res.json(rows.map((r) => ({ ...r, working: ai.isWorking(r.id) })));
}));

app.post('/api/ai', h(async (req, res) => {
  if (req.body?.workspace === 'computer' && !req.local) return res.status(403).json({ error: 'A chat for the whole Mac can only be started at the Mac itself. You can continue it from here afterwards.' });
  const s = await ai.createSession({ siteId: Number(req.body?.siteId), kind: String(req.body?.kind), startedBy: who(req), workspace: req.body?.workspace || 'server', engine: req.body?.engine || loadConfig().aiEngine });
  if (s.kind !== 'chat') await ai.send(s.id, null, { startedBy: who(req) });
  res.status(201).json(s);
}));

app.get('/api/ai/:id', h(async (req, res) => {
  const sid = id(req);
  const { rows: [session] } = await q(`SELECT a.*, COALESCE(s.domain, 'This Mac') AS domain, s.type, COALESCE(s.local_path, CASE WHEN a.workspace='computer' THEN $2 END) AS local_path
    FROM ai_sessions a LEFT JOIN sites s ON s.id=a.site_id WHERE a.id=$1`, [sid, os.homedir()]);
  if (!session) return res.status(404).json({ error: 'Not found' });
  const { rows: messages } = await q('SELECT * FROM ai_messages WHERE session_id=$1 ORDER BY id', [sid]);
  const { rows: backups } = await q('SELECT * FROM ai_backups WHERE session_id=$1 ORDER BY id', [sid]);
  res.json({ session: { ...session, working: ai.isWorking(sid) }, messages, backups });
}));

app.post('/api/ai/:id/message', h(async (req, res) => {
  if (ai.isWorking(id(req))) return res.status(409).json({ error: 'The AI is still working on this session' });
  const files = ai.saveFiles(id(req), req.body?.files);
  const text = String(req.body?.text || '').trim() || (files.length ? `Look at the attached file${files.length > 1 ? 's' : ''}.` : '');
  if (!text) return res.status(400).json({ error: 'Empty message' });
  await ai.send(id(req), text, { startedBy: who(req), files });
  res.json({ ok: true });
}));
const uploadPath = (req) => (/^[\w.-]+$/.test(req.params.name) && !req.params.name.startsWith('.') ? path.join(ai.uploadsDir(id(req)), req.params.name) : null);
app.get('/api/ai/:id/uploads/:name', h(async (req, res) => {
  const file = uploadPath(req);
  if (!file) return res.status(400).end();
  // Only images are shown in the page; anything else downloads, so an attached HTML or SVG can never run as MuktoOS.
  const headers = { 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
    ...(ai.isImageName(req.params.name) ? {} : { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' }) };
  res.sendFile(file, { headers }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
}));
app.post('/api/ai/:id/uploads/:name/reveal', localOnly, h(async (req, res) => {
  const file = uploadPath(req);
  if (!file || !fs.existsSync(file)) return res.status(404).json({ error: 'File not found' });
  execFileCb('open', ['-R', file], () => {});
  res.json({ ok: true });
}));

app.delete('/api/ai/:id', h(async (req, res) => {
  res.json({ ok: true, backupsRemoved: await ai.deleteSession(id(req)) });
}));
// Switch a chat's AI, model or access. Full access only from the Mac itself, never from a phone.
app.post('/api/ai/:id/options', h(async (req, res) => {
  const b = req.body || {};
  if (b.access === 'full' && !req.local) return res.status(403).json({ error: 'Full access can only be switched on at the Mac itself.' });
  await ai.setChatOptions(id(req), { engine: b.engine, model: b.model, access: b.access }, who(req));
  res.json({ ok: true });
}));
app.delete('/api/ai/:id/backups/:bid', h(async (req, res) => {
  if (ai.isWorking(id(req))) return res.status(409).json({ error: 'Stop the AI before deleting a backup' });
  await deleteBackup(id(req), Number(req.params.bid));
  res.json({ ok: true });
}));
// Delete AI-chat backups on the servers that are older than the Settings limit (also runs by itself once a day).
const cleanOldBackups = () => cleanBackups({ olderThanDays: loadConfig().backupKeepDays });
app.post('/api/backups/clean', localOnly, h(async (req, res) => res.json(await cleanOldBackups())));
// Home dashboard: plan limits, what needs attention, recent chats and recently worked projects.
app.get('/api/dashboard', h(async (req, res) => {
  const { rows: chats } = await q(`SELECT a.id, a.site_id, a.kind, a.workspace, a.engine, a.status, a.updated_at, a.cost_usd, COALESCE(s.domain, 'This Mac') AS domain
    FROM ai_sessions a LEFT JOIN sites s ON s.id = a.site_id ORDER BY a.updated_at DESC LIMIT 6`);
  const { rows: projects } = await q(`SELECT s.id, s.domain, s.type, s.hostname, s.last_status, x.at, x.what FROM sites s JOIN LATERAL (
      SELECT at, what FROM (
        SELECT a.updated_at AS at, 'AI chat' AS what FROM ai_sessions a WHERE a.site_id = s.id
        UNION ALL SELECT rs.finished_at, 'Run: ' || r.kind FROM run_sites rs JOIN runs r ON r.id = rs.run_id WHERE rs.site_id = s.id AND rs.finished_at IS NOT NULL
      ) u ORDER BY at DESC LIMIT 1) x ON true ORDER BY x.at DESC LIMIT 6`);
  const { rows: [spend] } = await q(`SELECT coalesce(sum(cost_usd),0)::float AS total, count(*)::int AS chats FROM ai_sessions WHERE updated_at > now() - interval '7 days'`);
  res.json({ chats: chats.map((c) => ({ ...c, working: ai.isWorking(c.id) })), projects, spend,
    limits: { claude: claudeLimits(), agy: await agyLimits().catch(() => null), codex: codexLimits() } });
}));
app.post('/api/dashboard/refresh-limits', localOnly, h(async (req, res) => {
  const [claude, agy] = await Promise.all([refreshClaudeLimits(), agyLimits(true).catch(() => null)]);
  res.json({ claude, agy, codex: codexLimits(true) });
}));
app.get('/api/ai-models', h(async (req, res) => res.json(await ai.modelChoices())));
app.post('/api/ai/:id/approve', h(async (req, res) => {
  const phases = (req.body?.phases || []).map(Number).filter(Number.isInteger);
  await ai.approvePhases(id(req), phases, who(req));
  res.json({ ok: true });
}));

app.post('/api/ai/:id/confirm', h(async (req, res) => {
  await ai.answerConfirmation(id(req), !!req.body?.granted, who(req));
  res.json({ ok: true });
}));

app.post('/api/ai/:id/stop', h(async (req, res) => {
  res.json({ ok: ai.stop(id(req)) });
}));

// What Claude changed in the Mac folder since the session's first snapshot.
app.get('/api/ai/:id/diff', h(async (req, res) => {
  const { rows: [row] } = await q(`SELECT b.remote_path, s.local_path FROM ai_backups b JOIN ai_sessions a ON a.id=b.session_id JOIN sites s ON s.id=a.site_id
    WHERE b.session_id=$1 AND b.kind='mac' ORDER BY b.id LIMIT 1`, [id(req)]);
  if (!row) return res.json({ stat: '', untracked: [] });
  res.json(await diffLocal(row.local_path, row.remote_path));
}));

app.post('/api/ai/:id/restore', h(async (req, res) => {
  const sid = id(req);
  if (ai.isWorking(sid)) return res.status(409).json({ error: 'Stop Claude before restoring' });
  const ids = req.body?.all
    ? (await q('SELECT id FROM ai_backups WHERE session_id=$1 AND restored_at IS NULL AND removed_at IS NULL ORDER BY id DESC', [sid])).rows.map((r) => r.id)
    : [Number(req.body?.backupId)];
  const results = [];
  for (const b of ids) results.push(await restoreBackup(sid, b)); // newest first when restoring everything
  res.json({ ok: true, results });
}));

// ---- phone access ----------------------------------------------------------
app.get('/api/remote', h(async (req, res) => {
  res.json({ enabled: loadConfig().remote.enabled, tailscale: await remote.tailscaleStatus(),
    devices: remote.listDevices(onlineDeviceIds()), pending: req.local ? remote.pendingRequests() : [] });
}));
// While phone access is on, keep the Mac from idle-sleeping (lid-closed still sleeps).
let caffeinate = null;
function keepAwake() {
  const want = process.platform === 'darwin' && loadConfig().remote.enabled;
  if (want && !caffeinate) {
    caffeinate = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinate.on('exit', () => { caffeinate = null; });
  } else if (!want && caffeinate) caffeinate.kill();
}

app.post('/api/remote/enable', localOnly, h(async (req, res) => {
  const r = await remote.enableRemote(PORT);
  keepAwake();
  res.json(r);
}));
app.post('/api/remote/disable', localOnly, h(async (req, res) => {
  await remote.disableRemote();
  keepAwake();
  res.json({ ok: true });
}));
app.post('/api/pair/request', h(async (req, res) => {
  res.json(remote.createPairRequest({
    name: req.body?.name, userAgent: req.headers['user-agent'], tsUser: req.headers['tailscale-user-login'],
  }));
}));
app.get('/api/pair/status', (req, res) => {
  const r = remote.pollPair(String(req.query.id || ''), String(req.query.key || ''));
  if (r.cookie) res.set('set-cookie', remote.deviceCookie(r.cookie));
  res.json({ status: r.status });
});
app.post('/api/pair/:rid/decide', localOnly, h(async (req, res) => {
  remote.decidePair(String(req.params.rid), !!req.body?.approve);
  res.json({ ok: true });
}));
app.delete('/api/devices/:did', localOnly, h(async (req, res) => {
  res.json({ ok: remote.revokeDevice(String(req.params.did)) });
}));
app.get('/api/push/key', (req, res) => res.json({ key: vapidPublicKey() }));
app.post('/api/push/subscribe', h(async (req, res) => {
  if (!req.device) return res.status(400).json({ error: 'Push is for linked phones; the Mac uses native notifications' });
  saveSubscription(req.device.id, req.body);
  res.json({ ok: true });
}));

// ---- live events (SSE) -----------------------------------------------------
const clients = new Set();
const onlineDeviceIds = () => new Set([...clients].map((c) => c.deviceId).filter(Boolean));

function broadcast(event, data, filter = () => true) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (!filter(c)) continue;
    if (c.res.writableEnded || c.res.destroyed) { clients.delete(c); continue; } // window gone or device revoked
    c.res.write(msg);
  }
}

let idleTimer = null;
app.get('/api/events', (req, res) => {
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  const client = { res, local: !!req.local, deviceId: req.device?.id || null };
  clients.add(client);
  res.on('error', () => clients.delete(client));
  clearTimeout(idleTimer);
  res.write(`event: hello\ndata: ${JSON.stringify({ machine: MACHINE })}\n\n`);
  if (client.local) for (const p of remote.pendingRequests()) res.write(`event: pair\ndata: ${JSON.stringify(p)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(ping);
    clients.delete(client);
    // App mode safety net: if the Mac window is gone (even after a crash), shut down.
    if (APP_MODE && !loadConfig().remote.enabled && !runningCommands() && ![...clients].some((c) => c.local)) {
      idleTimer = setTimeout(() => shutdown('no app window for 15s'), 15_000);
    }
  });
});

runner.on('log', (row) => broadcast('log', row));
procBus.on('proc', (p) => broadcast('proc', p));
procBus.on('out', (o) => broadcast('procout', o));
runner.on('run', (row) => broadcast('run', row));
runner.on('site', (row) => broadcast('site', row));
runner.on('finished', (row) => {
  broadcast('finished', row);
  scheduleAgentDirSync();
  pushAll({ title: `Run #${row.id} ${String(row.status).replace(/_/g, ' ')}`, body: `${row.ok ?? 0} ok · ${row.failed ?? 0} failed`, url: `/#/runs/${row.id}`, tag: `run-${row.id}` }).catch(() => {});
});

const notified = new Map();
aiBus.on('ai', (ev) => {
  broadcast('ai', ev);
  const s = ev.session;
  if (!s || !['awaiting_approval', 'awaiting_confirmation', 'done'].includes(s.status)) return;
  const key = `${s.id}:${s.status}:${s.updated_at}`;
  if (notified.get(s.id) === key) return;
  notified.set(s.id, key);
  const title = { awaiting_approval: 'Plan ready for approval', awaiting_confirmation: 'Claude needs a confirmation', done: 'AI report ready' }[s.status];
  pushAll({ title, body: `Session #${s.id} (${s.kind})`, url: `/#/ai/${s.id}`, tag: `ai-${s.id}` }).catch(() => {});
});

remote.remoteBus.on('pair', (p) => broadcast('pair', p, (c) => c.local)); // pairing details only to the Mac
remote.remoteBus.on('pair-closed', (p) => broadcast('pair-closed', p, (c) => c.local));
remote.remoteBus.on('revoked', ({ id: did }) => {
  for (const c of clients) if (c.deviceId === did) { c.res.end(); clients.delete(c); }
  broadcast('devices', {});
});

// ---- static UI -------------------------------------------------------------
app.get('/link', (req, res) => res.sendFile(path.join(ROOT, 'public', 'link.html')));
app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: 0 }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, _next) => {
  const status = err.status || (err.code === 'NOT_CONFIGURED' ? 409 : 500);
  if (status >= 500) console.error(`[api] ${req.method} ${req.path}:`, err);
  res.status(status).json({ error: err.message, code: err.code });
});

// ---- lifecycle -------------------------------------------------------------
const server = app.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`MuktoOS running at ${url} (${MACHINE})`);
  if (loadConfig().databaseUrl) ready().then(() => scheduleAgentDirSync()).catch((e) => console.error('[db]', e.message));
  const sweep = () => { if (loadConfig().databaseUrl) cleanOldBackups().then((r) => { if (r.removed || r.failed.length) console.log(`[backups] removed ${r.removed}${r.failed.length ? `, failed: ${r.failed.join('; ')}` : ''}`); }).catch(() => {}); };
  setTimeout(sweep, 5 * 60_000).unref();
  setInterval(sweep, 24 * 3600_000).unref();
  keepAwake();
  if (process.env.NO_OPEN !== '1' && !APP_MODE) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
    execCb(`${opener} ${url}`, () => {});
  }
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use (is the app already running?)` : e.message);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(reason) {
  stopAllCommands();
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down: ${reason}`);
  ai.stopAllSessions();
  for (const c of clients) c.res.end();
  server.close();
  await stopAll(45_000).catch(() => {});
  await closePool();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
