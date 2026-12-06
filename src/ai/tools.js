// What each AI tool actually does, plus every safety guard. The MCP bridge
// only forwards calls here, so Claude cannot bypass these rules.
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { q } from '../db.js';
import { sshExec, shq } from '../ssh.js';
import { wpIn, clearCaches } from '../wp.js';
import { pagespeed } from './pagespeed.js';
import { restoreLocal } from '../local.js';
import { listCommands, commandOutput } from '../procs.js';
import { appendWorklog } from '../agentdir.js';
import { TOOL_DEFS } from './tool-defs.js';
import { notify, refreshSession } from './events.js';
import { siteOf, COMPUTER_TOOLS, canAct, openArgs } from './computer.js';
import { HOST_TOOLS } from './host.js';
import { shotTarget, takeScreenshot, captureScreen, keepCopy } from './screenshot.js';

const fail = (msg) => { throw Object.assign(new Error(msg), { toolError: true }); };
const cut = (s, n = 30_000) => (s.length > n ? `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]` : s);

// ---- read-only guard -------------------------------------------------------
// Command position: start of line, after a separator, or after a wrapper.
const AT = String.raw`(?:^|[;&|(]\s*|\b(?:xargs|sudo|nohup|env|time|nice|timeout\s+\d+)\s+)`;
const cmd = (names) => new RegExp(`${AT}(?:${names})(?=\\s|$)`);

// Commands that change something whatever their arguments.
const CHANGES = 'rm|rmdir|mv|cp|chmod|chown|chgrp|ln|truncate|dd|mkdir|touch|tee|unzip|tar|gzip|gunzip|zip|patch|kill|pkill|killall|install|rsync|scp|sftp|ftp|wget|git|composer|npm|pip|apt-get|yum|dnf|reboot|shutdown'
  + '|halt|poweroff|init|telinit|useradd|userdel|usermod|adduser|deluser|groupadd|groupdel|groupmod|passwd|chpasswd|visudo|umount|swapoff|mkfs[.\\w]*|mkswap|fdisk|parted|wipefs|chattr|setfacl'
  + '|update-rc\\.d|a2ensite|a2dissite|a2enmod|a2dismod|a2enconf|a2disconf|modprobe|rmmod|insmod|logrotate|iptables-restore|ip6tables-restore|make|yarn|pnpm|npx|gem|cargo|rpm|pacman|apk|brew'
  + '|ssh|ssh-keygen|ssh-copy-id|nc|ncat|netcat|socat|telnet|screen|tmux'
  // these run another command in a way that is not followed here, so they count as changing
  + '|su|doas|pkexec|runuser|busybox|watch|parallel|script|setsid|stdbuf|ionice|chrt|taskset|flock|unshare|nsenter|chroot';
const RUNS_CODE = 'sh|bash|zsh|dash|ksh|python[0-9.]*|perl|ruby|node|lua|eval|exec|source|\\.'; // shells, interpreters

const MUTATING = [
  cmd(CHANGES),
  cmd(RUNS_CODE),
  new RegExp(`${AT}php(?!\\s+(?:-v|-i|-m|--version|--ini)(?:\\s|$))(?=\\s|$)`),          // php other than info flags
  /\bsed\b[^|;&]*\s-[a-zA-Z]*i/,                                  // sed -i
  /(^|[^0-9&>=<-])>{1,2}(?!\s*(\/dev\/null|&[12]))/,              // > redirect
  /\bcurl\b[^|;&]*\s(-[a-zA-Z]*[oOT]\b|--output|--upload-file|-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s)/,
  /\bfind\b[^|;&]*\s-(delete|exec|execdir|ok|fprint)/,
  /\bawk\b[^|;&]*\bsystem\s*\(/,
];
const CHANGES_RE = new RegExp(`^(?:${CHANGES}|${RUNS_CODE})$`);

// Admin tools that also have a looking form: they pass only in that form (args = the words after the tool's name).
const first = (args) => args.find((x) => !x.startsWith('-')) || '';
const firstIs = (re) => (args) => re.test(first(args));
const ctl = firstIs(/^(status|show|show-[a-z-]+|list-[a-z-]+|timesync-status)?$/);
const webTest = (args) => args.length > 0 && args.every((x) => /^-[tTvVSMlh?]$/.test(x)); // nginx -t, apachectl -S
const firewall = (args) => args.some((x) => /^(-[a-zA-Z]*[LS][a-zA-Z]*|--list|--list-rules)$/.test(x))
  && !args.some((x) => /^(-[ADIFPXNRZE]|--(append|delete|insert|flush|policy|delete-chain|new-chain|replace|zero|rename-chain))$/.test(x));
// docker: skip its options (and the values some of them take), go through groups like "compose", then judge the subcommand.
const DOCKER_VALUE_FLAGS = /^(-f|--file|-p|--project-name|--project-directory|--env-file|--profile|-H|--host|-c|--context|--config|-l|--log-level)$/;
const DOCKER_GROUPS = /^(compose|container|image|network|volume|system|context|service|stack|node|buildx|builder|plugin|secret|config|swarm|manifest|trust)$/;
function docker(args) {
  let sub = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-')) { if (DOCKER_VALUE_FLAGS.test(args[i])) i++; continue; }
    if (DOCKER_GROUPS.test(args[i]) && sub !== 'compose') { sub = args[i]; continue; }
    return /^(ps|images|logs|inspect|top|stats|version|info|port|diff|history|events|search|ls|list|df)$/.test(args[i]) || (sub === 'compose' && args[i] === 'config' && !args.includes('-o') && !args.includes('--output'));
  }
  return sub === ''; // bare "docker" prints help; a group alone ("docker compose") too, but allow only the first
}
const LOOK_ONLY = {
  systemctl: firstIs(/^(status|show|cat|list-[a-z-]+|is-active|is-enabled|is-failed|is-system-running|get-default|show-environment)?$/),
  service: (args) => args.includes('--status-all') || args[1] === 'status',
  crontab: (args) => args.includes('-l') && !args.some((x) => /^-[a-z]*[eri]/.test(x)),
  journalctl: (args) => !args.some((x) => /^--(vacuum|rotate|flush|sync|relinquish|smart-relinquish|setup-keys|update-catalog)/.test(x)),
  docker, podman: docker, 'docker-compose': (args) => docker(['compose', ...args]),
  kubectl: firstIs(/^(get|describe|logs|top|version|cluster-info|explain|api-resources|api-versions)$/),
  ufw: firstIs(/^(status|show|version)$/),
  iptables: firewall, ip6tables: firewall,
  nft: firstIs(/^list$/),
  'fail2ban-client': firstIs(/^(status|ping|version|get)$/),
  pm2: firstIs(/^(list|ls|l|status|jlist|prettylist|logs|show|describe|info|env|id|pid|report)$/),
  supervisorctl: firstIs(/^(status|avail|version|pid|tail|maintail)$/),
  nginx: webTest, apachectl: webTest, apache2ctl: webTest, httpd: webTest,
  sysctl: (args) => !args.some((x) => /^(-w|--write|-p|--load|--system)/.test(x) || x.includes('=')),
  certbot: (args) => /^(certificates|plugins|show_account|--version)$/.test(args[0] || ''),
  snap: firstIs(/^(list|info|find|version|services|connections|changes|logs)$/),
  apt: firstIs(/^(list|show|search|policy|depends|rdepends)$/),
  dpkg: (args) => !args.some((x) => /^(--(install|remove|purge|configure|unpack|set-selections|clear-selections|add-architecture|remove-architecture|update-avail|merge-avail|clear-avail|forget-old-unavail|triggers-only)|-[a-zA-Z]*[irP][a-zA-Z]*)$/.test(x)),
  timedatectl: ctl, hostnamectl: ctl, loginctl: ctl, localectl: ctl,
  mount: (args) => args.every((x) => /^(-l|-V|--version|--show-labels)$/.test(x)),
  swapon: (args) => args.length > 0 && args.every((x) => /^(-s|--show|--summary|--noheadings|--raw|--bytes)$/.test(x)),
  ip: (args) => !args.some((x) => /^(add|del|delete|set|flush|replace|change|append|prepend|exec|restore|save)$/.test(x)),
};

// Each simple command of a line as [name, args], seen through its wrappers: `sudo -n`, `env X=1`, `xargs -I {}`, `timeout 5`…
function* simpleCommands(bare) {
  // Harmless redirections go first (2>&1, >/dev/null): their & would otherwise split the command in two.
  for (const seg of bare.replace(/\d*>{1,2}\s*(&\d|\/dev\/null)|\d*<\s*\/dev\/null/g, ' ').split(/[;&|()\n]+/)) {
    const w = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    for (let again = true; again && i < w.length;) {
      again = true;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) i++;                                                                     // VAR=value prefix
      else if (w[i] === 'sudo') { i++; while (/^-/.test(w[i] || '')) i += /^-[ugUhpCDRT]$/.test(w[i]) ? 2 : 1; }
      else if (w[i] === 'xargs') { i++; while (/^-/.test(w[i] || '')) i += /^-[InPdLsEa]$/.test(w[i]) ? 2 : 1; }
      else if (w[i] === 'nice' || w[i] === 'time' || w[i] === 'nohup' || w[i] === 'env' || w[i] === 'command') { i++; while (/^-/.test(w[i] || '')) i += /^-[nu]$/.test(w[i]) ? 2 : 1; }
      else if (w[i] === 'timeout') { i++; while (/^-/.test(w[i] || '')) i += /^-[sk]$/.test(w[i]) ? 2 : 1; i++; }       // options, then the duration
      else again = false;
    }
    if (w[i]) yield [w[i].replace(/^.*\//, ''), w.slice(i + 1)];
  }
}

const WP_WRITE_VERBS = new Set(('add update delete set create install activate deactivate toggle uninstall import reset drop ' +
  'flush regenerate run patch generate clean optimize repair replace search-replace eval eval-file shell enable disable ' +
  'switch move edit empty destroy spam unspam approve unapprove trash untrash recount migrate purge clear export ' +
  'pluck-set increment decrement prepend append rewrite upgrade downgrade restore emoji scaffold').split(' '));

const SQL_WRITE = /\b(insert|update|delete|replace|alter|drop|create|truncate|grant|revoke|rename|load\s+data|into\s+outfile)\b/i;

const stripQuoted = (cmd) => cmd.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');

// Secrets stay unread whatever the access: .env files, private keys, password hashes.
const SECRETS = [
  [/(?:^|[\s/'"=(<])\.env(?:\.[\w.-]+)?(?=$|[\s'";|&)<>])/, '.env files'],
  [/\/etc\/g?shadow\b|\/etc\/ssl\/private\b/, 'password hashes and private keys'],
  [/\bid_(rsa|dsa|ecdsa|ed25519)\b(?!\.pub)|\bprivkey\d*\.pem\b/, 'private keys'],
];
export function secretViolation(command) {
  const hit = SECRETS.find(([re]) => re.test(command));
  return hit ? `${hit[1]} are off limits` : null;
}

export function readOnlyViolation(command) {
  // $( … ) and backticks run a command inside the command: each inner one must itself be read-only.
  // Innermost first; it is then replaced by a plain word so the outer command is checked without it.
  for (let i = 0; i < 20 && /\$\(|`/.test(command); i++) {
    const m = command.match(/\$\(([^()`]*)\)/) || command.match(/`([^`]*)`/);
    if (!m) return 'this $( ) or backtick form cannot be checked; run the inner command separately';
    const inner = readOnlyViolation(m[1]);
    if (inner) return `inside $( ): ${inner}`;
    command = command.replace(m[0], 'SUBST');
  }
  if (/\$\(|`/.test(command)) return 'too many nested $( )';
  const bare = stripQuoted(command);
  for (const re of MUTATING) {
    const m = bare.match(re);
    if (m) return `"${m[0].trim().slice(0, 40)}" can change the site`;
  }
  for (const [name, args] of simpleCommands(bare)) {
    if (CHANGES_RE.test(name)) return `"${name}" can change the site`;
    if (name === 'php' && !/^(-v|-i|-m|--version|--ini)$/.test(args[0] || '')) return '"php" can run code';
    if (LOOK_ONLY[name] && !LOOK_ONLY[name](args)) return `"${[name, ...args].join(' ').slice(0, 40)}" can change the server (only the looking forms of ${name} pass)`;
  }
  // Every `wp …` segment: positional args must not be write verbs.
  for (const seg of bare.split(/[;&|]+/)) {
    const m = seg.match(/(?:^|\s)wp\s+(.*)$/);
    if (!m) continue;
    const positional = m[1].split(/\s+/).filter((t) => t && !t.startsWith('-'));
    const verb = positional.find((t) => WP_WRITE_VERBS.has(t.toLowerCase()));
    if (verb) return `"wp … ${verb}" changes the site`;
  }
  if (/\b(db\s+query|mysql|mariadb)\b/.test(command) && SQL_WRITE.test(command)) return 'SQL that writes';
  return null;
}

// ---- helpers ---------------------------------------------------------------
async function loadContext(sessionId) {
  const { rows: [session] } = await q('SELECT * FROM ai_sessions WHERE id=$1', [sessionId]);
  if (!session) fail('Unknown session');
  const site = await siteOf(session);
  if (!site) fail('Project no longer exists');
  return { session, site };
}

function sitePath(site, rel) {
  const root = path.posix.normalize(site.wp_path);
  const abs = path.posix.normalize(rel.startsWith('/') ? rel : path.posix.join(root, rel));
  if (root !== '/' && abs !== root && !abs.startsWith(`${root}/`)) fail(`Path must stay inside the project folder on the server (${root})`); // a server chat's folder is /
  if (secretViolation(abs)) fail(`Not allowed: ${secretViolation(abs)}.`);
  return abs;
}

const SEO_RE = /yoast|wpseo|rank[\s_-]?math|aioseo|all[\s-]in[\s-]one[\s-]seo|seopress|_aioseop_|the_seo_framework|autodescription/i;

// The four doors every change must pass.
function checkWrite(session, site, phaseId, text = '') {
  if (session.access === 'read') fail('This chat is read-only. Describe the change instead; the user can switch Access to "Ask first" or "Full access".');
  if (site.lock_run_id) fail('An update run is in progress on this site. Do nothing now; tell the user to retry when it finishes.');
  // Full access: no plan or approval needed. Backups are still taken (edit_file/write_file automatically, ssh_write needs one).
  if (session.access === 'full') return null;
  const plan = session.plan;
  if (!plan?.phases?.length) fail('No plan yet. Audit first and call propose_plan, then stop.');
  const phase = plan.phases.find((p) => p.id === phaseId);
  if (!phase) fail(`Phase ${phaseId} is not in the plan.`);
  if (!session.approved_phases.includes(phaseId)) fail(`Phase ${phaseId} is not approved by the user. Stop and wait.`);
  if ((phase.touches_existing_seo || SEO_RE.test(text)) && !session.seo_override) {
    fail('This touches existing SEO data. Call request_confirmation explaining exactly what changes, then stop.');
  }
  if (site.lock_run_id) fail('An update run is in progress on this site. Do nothing now; tell the user to retry when it finishes.');
  return phase;
}

async function run(site, command, opts) {
  if (!site.wp_path) fail('The project folder on the server is unknown. Run a "check" on it or set it in Projects → Edit.');
  return sshExec(site, command, { timeoutMs: 180_000, ...opts });
}

const fmt = (r) => cut(`exit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ''}`);

async function backupFiles(session, site, relPaths, note) {
  const abs = relPaths.map((p) => sitePath(site, p));
  const dir = `$HOME/.app-backups/session-${session.id}/${Date.now()}`;
  const rels = abs.map((a) => path.posix.relative(site.wp_path, a) || '.');
  const probe = await run(site, `cd ${shq(site.wp_path)} && for p in ${rels.map(shq).join(' ')}; do if [ -e "$p" ]; then echo "E $p"; else echo "N $p"; fi; done`);
  if (probe.code !== 0) fail(`Backup probe failed: ${fmt(probe)}`);
  const items = probe.stdout.trim().split('\n').filter(Boolean).map((l) => ({ path: l.slice(2), existed: l[0] === 'E' }));
  const existing = items.filter((i) => i.existed).map((i) => i.path);
  const cmd = `mkdir -p "${dir}" && chmod 700 "$HOME/.app-backups" && cd ${shq(site.wp_path)} && ` +
    (existing.length ? `tar -czf "${dir}/files.tar.gz" -- ${existing.map(shq).join(' ')} && ` : '') + `echo "${dir}"`;
  const res = await run(site, cmd, { timeoutMs: 600_000 });
  if (res.code !== 0) fail(`Backup failed: ${fmt(res)}`);
  const remote = res.stdout.trim().split('\n').pop();
  const { rows: [b] } = await q(
    `INSERT INTO ai_backups (session_id, kind, remote_path, items, note) VALUES ($1,'files',$2,$3,$4) RETURNING *`,
    [session.id, remote, JSON.stringify(items), note || null]);
  notify(session.id, { backup: b });
  return b;
}

async function backupDatabase(session, site, note) {
  const dir = `$HOME/.app-backups/session-${session.id}/${Date.now()}`;
  const res = await run(site, `mkdir -p "${dir}" && chmod 700 "$HOME/.app-backups" && cd ${shq(site.wp_path)} && wp db export "${dir}/db.sql" --quiet && gzip "${dir}/db.sql" && echo "${dir}"`, { timeoutMs: 900_000 });
  if (res.code !== 0) fail(`Database backup failed: ${fmt(res)}`);
  const remote = res.stdout.trim().split('\n').pop();
  const { rows: [b] } = await q(
    `INSERT INTO ai_backups (session_id, kind, remote_path, items, note) VALUES ($1,'database',$2,'[]',$3) RETURNING *`,
    [session.id, remote, note || null]);
  notify(session.id, { backup: b });
  return b;
}

export async function restoreBackup(sessionId, backupId) {
  const { session, site } = await loadContext(sessionId);
  const { rows: [b] } = await q('SELECT * FROM ai_backups WHERE id=$1 AND session_id=$2', [backupId, session.id]);
  if (!b) fail(`Backup ${backupId} does not belong to this session`);
  if (b.kind === 'mac') {
    if (!site.local_path) fail('This project has no Mac folder linked any more.');
    const r = await restoreLocal(site.local_path, { sha: b.remote_path, untracked: b.items.untracked, tar: b.items.tar });
    await q('UPDATE ai_backups SET restored_at=now() WHERE id=$1', [b.id]);
    notify(session.id, { backup: { ...b, restored_at: new Date().toISOString() } });
    return `Mac folder restored to snapshot ${b.id}${r.removed.length ? `; removed new files: ${r.removed.join(', ')}` : ''}.`;
  }
  if (b.removed_at) fail(`Backup ${b.id} was deleted from the server (cleanup) and cannot be restored.`);
  if (site.lock_run_id) fail('An update run is in progress on this project; restore after it finishes.');
  // remote_path is the echoed absolute dir; validate before using it unquoted-safe.
  if (!/^\/[\w./-]+\/\.app-backups\/session-\d+\/\d+$/.test(b.remote_path)) fail('Backup path looks wrong; refusing to restore');
  let cmd;
  if (b.kind === 'database') {
    cmd = `cd ${shq(site.wp_path)} && gunzip -c ${shq(`${b.remote_path}/db.sql.gz`)} > ${shq(`${b.remote_path}/restore.sql`)} && wp db import ${shq(`${b.remote_path}/restore.sql`)} --quiet; rc=$?; rm -f ${shq(`${b.remote_path}/restore.sql`)}; exit $rc`;
  } else {
    const absent = b.items.filter((i) => !i.existed).map((i) => i.path);
    const hasTar = b.items.some((i) => i.existed);
    cmd = `cd ${shq(site.wp_path)}` +
      (hasTar ? ` && tar -xzf ${shq(`${b.remote_path}/files.tar.gz`)}` : '') +
      (absent.length ? ` && rm -f -- ${absent.map(shq).join(' ')}` : '');
  }
  const res = await run(site, cmd, { timeoutMs: 900_000 });
  if (res.code !== 0) fail(`Restore failed: ${fmt(res)}`);
  await q('UPDATE ai_backups SET restored_at=now() WHERE id=$1', [b.id]);
  notify(session.id, { backup: { ...b, restored_at: new Date().toISOString() } });
  return `Backup ${b.id} (${b.kind}) restored.`;
}

// Delete backup files from the servers: one chat's (when it is deleted) or everything older than N days.
// A backup stays listed in its chat, marked deleted. Mac snapshots are git refs and are not touched here.
const BACKUP_DIR = /^\/[\w./-]+\/\.app-backups\/session-\d+\/\d+$/;
export async function cleanBackups({ sessionId = null, olderThanDays = null, backupId = null } = {}) {
  if (!sessionId && !backupId && !(olderThanDays > 0)) return { removed: 0, failed: [] };
  const { rows } = await q(`SELECT b.id, b.session_id, b.remote_path, a.site_id FROM ai_backups b JOIN ai_sessions a ON a.id = b.session_id
    WHERE b.kind <> 'mac' AND b.removed_at IS NULL AND ($1::int IS NULL OR b.session_id = $1)
      AND ($2::int IS NULL OR b.created_at < now() - make_interval(days => $2)) AND ($3::int IS NULL OR b.id = $3)`,
    [sessionId, sessionId || backupId ? null : olderThanDays, backupId]);
  const out = { removed: 0, failed: [] };
  for (const siteId of new Set(rows.map((r) => r.site_id))) {
    const mine = rows.filter((r) => r.site_id === siteId && BACKUP_DIR.test(r.remote_path));
    const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [siteId]);
    if (!mine.length || !site?.hostname) continue;
    const parents = [...new Set(mine.map((r) => path.posix.dirname(r.remote_path)))];
    try {
      // rmdir only removes a chat's folder once it is empty.
      const res = await sshExec(site, `rm -rf -- ${mine.map((r) => shq(r.remote_path)).join(' ')}; rc=$?; rmdir ${parents.map(shq).join(' ')} 2>/dev/null; exit $rc`, { timeoutMs: 120_000 });
      if (res.code !== 0) throw new Error(res.stderr.trim().slice(0, 200) || `exit ${res.code}`);
      await q('UPDATE ai_backups SET removed_at=now() WHERE id = ANY($1)', [mine.map((r) => r.id)]);
      out.removed += mine.length;
      for (const r of mine) notify(r.session_id, { backup: { id: r.id, removed_at: new Date().toISOString() } });
    } catch (e) { out.failed.push(`${site.domain}: ${e.message}`); }
  }
  return out;
}

// The Delete button beside Restore: one backup, on the server or (Mac snapshot) its git ref and saved new files.
export async function deleteBackup(sessionId, backupId) {
  const { rows: [b] } = await q('SELECT * FROM ai_backups WHERE id=$1 AND session_id=$2', [backupId, sessionId]);
  if (!b) fail('Backup not found in this chat');
  if (b.removed_at) return;
  if (b.kind !== 'mac') {
    const r = await cleanBackups({ sessionId, backupId });
    if (r.failed.length) fail(`Could not delete it on the server (${r.failed.join('; ')}).`);
    if (!r.removed) fail('Backup path looks wrong; nothing deleted.');
    return;
  }
  // Snapshot n of the chat is refs/muktoos/session-<chat>-<n>; rows are never removed, so n is its position.
  const { rows: [{ n }] } = await q(`SELECT count(*)::int AS n FROM ai_backups WHERE session_id=$1 AND kind='mac' AND id <= $2`, [sessionId, b.id]);
  const { rows: [site] } = await q('SELECT s.local_path FROM sites s JOIN ai_sessions a ON a.site_id = s.id WHERE a.id=$1', [sessionId]);
  if (site?.local_path) await new Promise((resolve) => execFile('git', ['-C', site.local_path, 'update-ref', '-d', `refs/muktoos/session-${sessionId}-${n}`], () => resolve()));
  if (b.items?.tar) fs.rmSync(b.items.tar, { force: true });
  await q('UPDATE ai_backups SET removed_at=now() WHERE id=$1', [b.id]);
  notify(sessionId, { backup: { id: b.id, removed_at: new Date().toISOString() } });
}

// ---- tool implementations --------------------------------------------------
const IMPL = {
  async site_info({ site }) {
    if (site.type !== 'wordpress') {
      return fmt(await run(site, `cd ${shq(site.wp_path)} && echo "== type: ${site.type}" && ls -la | head -60; echo "== git"; git log --oneline -5 2>/dev/null; git status --short 2>/dev/null | head -20; ` +
        `echo "== runtimes"; (php -v 2>/dev/null | head -1); (node -v 2>/dev/null); (docker compose ps 2>/dev/null | head -20); true`));
    }
    const cmd = `cd ${shq(site.wp_path)} && echo "== core" && wp core version && echo "== siteurl" && wp option get siteurl && ` +
      `echo "== php" && (php -v 2>/dev/null | head -1) ; echo "== prefix" && wp db prefix && echo "== theme" && wp theme list --status=active --fields=name,version --format=csv && ` +
      `echo "== plugins" && wp plugin list --fields=name,status,version,update --format=csv`;
    return fmt(await run(site, cmd));
  },

  async ssh_read({ session, site }, { command }) {
    const why = readOnlyViolation(command);
    if (why) fail(`Not run by ssh_read: ${why}. ssh_read only looks. ${session.access === 'full'
      ? 'You have full access: run this with ssh_write (pass a backup_id), or split it into plain read commands.'
      : session.access === 'read' ? 'This chat is read-only: use plain read commands, one at a time, without $( ) or backticks.'
      : 'Use plain read commands (no $( ) or backticks); changes need an approved phase and ssh_write.'}`);
    if (secretViolation(command)) fail(`Not run: ${secretViolation(command)}.`);
    return fmt(await run(site, `cd ${shq(site.wp_path)} && ${command}`));
  },

  async http_get({ site }, { path: p, headers_only }) {
    if (!p.startsWith('/')) fail('path must start with /');
    if (!site.hostname) fail('This project has no live domain/server in MuktoOS yet.');
    const url = `https://${site.domain}${p}`;
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'MuktoOS-Audit/1.0' } });
    const headers = [...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n');
    const body = headers_only ? '' : (await res.text()).slice(0, 200_000);
    return cut(`HTTP ${res.status} ${res.url}\n${headers}\n\n${body}`, 60_000);
  },

  async pagespeed({ site }, { strategy, path: p }) {
    const r = await pagespeed(`https://${site.domain}${p.startsWith('/') ? p : `/${p}`}`, strategy);
    return JSON.stringify(r, null, 2);
  },

  async propose_plan({ session }, plan) {
    const ids = plan.phases.map((p) => p.id);
    if (new Set(ids).size !== ids.length) fail('Phase ids must be unique');
    await q(`UPDATE ai_sessions SET plan=$2, approved_phases='{}', status='awaiting_approval', updated_at=now() WHERE id=$1`, [session.id, plan]);
    await refreshSession(session.id);
    return 'Plan saved and shown to the user. Stop now and wait; you will be told which phases are approved.';
  },

  async request_confirmation({ session }, { reason }) {
    await q(`UPDATE ai_sessions SET status='awaiting_confirmation', updated_at=now() WHERE id=$1`, [session.id]);
    await q(`INSERT INTO ai_messages (session_id, role, content, data) VALUES ($1,'event',$2,$3)`,
      [session.id, `Confirmation requested: ${reason}`, { type: 'confirmation', reason }]);
    await refreshSession(session.id);
    return 'Request shown to the user. Stop now and wait for their answer.';
  },

  async backup_files({ session, site }, { paths, note }) {
    const b = await backupFiles(session, site, paths, note);
    return `Backup created. backup_id=${b.id} at ${b.remote_path}`;
  },

  async backup_database({ session, site }, { note }) {
    const b = await backupDatabase(session, site, note);
    return `Database backup created. backup_id=${b.id} at ${b.remote_path}`;
  },

  async edit_file({ session, site }, { path: p, old_text, new_text, phase }) {
    checkWrite(session, site, phase, `${p}\n${old_text}\n${new_text}`);
    const abs = sitePath(site, p);
    const cur = await run(site, `cat -- ${shq(abs)}`);
    if (cur.code !== 0) fail(`Cannot read ${p}: ${cur.stderr.trim()}`);
    const count = cur.stdout.split(old_text).length - 1;
    if (count !== 1) fail(`old_text occurs ${count} times in ${p}; it must occur exactly once`);
    const b = await backupFiles(session, site, [p], `auto: edit ${p}`);
    const next = cur.stdout.replace(old_text, () => new_text);
    const res = await run(site, `cat > ${shq(abs)}`, { input: next });
    if (res.code !== 0) fail(`Write failed: ${fmt(res)}`);
    return `Edited ${p}. Automatic backup_id=${b.id}.`;
  },

  async write_file({ session, site }, { path: p, content, phase }) {
    checkWrite(session, site, phase, `${p}\n${content}`);
    const abs = sitePath(site, p);
    const b = await backupFiles(session, site, [p], `auto: write ${p}`);
    const res = await run(site, `mkdir -p -- ${shq(path.posix.dirname(abs))} && cat > ${shq(abs)}`, { input: content });
    if (res.code !== 0) fail(`Write failed: ${fmt(res)}`);
    return `Wrote ${p} (${content.length} bytes). Automatic backup_id=${b.id}.`;
  },

  async ssh_write({ session, site }, { command, phase, backup_id }) {
    checkWrite(session, site, phase, command);
    if (secretViolation(command)) fail(`Not run: ${secretViolation(command)}.`);
    // A project is backed up before every change. A whole server has nothing general to back up (a restart, a package):
    // there the plan names the copies to keep, and a backup_id is checked only when one is given.
    if (backup_id || session.workspace !== 'host') {
      const { rowCount } = await q('SELECT 1 FROM ai_backups WHERE id=$1 AND session_id=$2 AND restored_at IS NULL AND removed_at IS NULL', [backup_id || 0, session.id]);
      if (!rowCount) fail(`backup_id ${backup_id ?? '(none)'} is not a backup from this session. Take one first with backup_files or backup_database.`);
    }
    return fmt(await run(site, `cd ${shq(site.wp_path)} && ${command}`, { timeoutMs: 600_000 }));
  },

  async clear_caches({ site }) {
    if (site.lock_run_id) fail('An update run is in progress on this site; it will clear caches itself.');
    const lines = [];
    const ctx = { log: (level, step, message) => lines.push(`[${level}] ${message}`), stopRequested: () => false };
    const list = await run(site, wpIn(site, 'plugin list --fields=name,status --format=json'));
    let plugins = [];
    try { plugins = JSON.parse(list.stdout.slice(list.stdout.indexOf('['))); } catch {}
    await clearCaches(ctx, site, plugins);
    return lines.join('\n');
  },

  async restore_backup({ session }, { backup_id }) {
    return restoreBackup(session.id, backup_id);
  },

  async suggest_command({ session }, { command, reason }) {
    if (session.workspace !== 'mac') fail('suggest_command is for Mac sessions.');
    await q(`INSERT INTO ai_messages (session_id, role, content, data) VALUES ($1,'event',$2,$3)`,
      [session.id, reason, { type: 'command_suggestion', command }]);
    await refreshSession(session.id);
    return 'Shown to the user with a Run button. Stop now; they decide whether to run it. Afterwards read the result with command_output.';
  },

  async command_output({ session, site }, { id }) {
    if (session.workspace !== 'mac') fail('command_output is for Mac sessions.');
    const all = listCommands(site.id);
    if (!all.length) return 'The user has not run any command in this project yet.';
    const p = commandOutput(id ?? all[all.length - 1].id);
    if (!p || p.siteId !== site.id) fail(`No command ${id} in this project.`);
    const list = all.slice(-10).reverse().map((c) => `#${c.id} [${c.status}${c.code !== null ? ` exit ${c.code}` : ''}] ${c.command}`).join('\n');
    return cut(`Commands (newest first):\n${list}\n\nOutput of #${p.id} (${p.status}${p.urls.length ? `, serving ${p.urls.join(' ')}` : ''}):\n${p.out.slice(-12_000)}`, 20_000);
  },

  async report_phase({ session }, { phase, summary, before, after }) {
    await q(`INSERT INTO ai_messages (session_id, role, content, data) VALUES ($1,'event',$2,$3)`,
      [session.id, summary, { type: 'phase_report', phase, before, after }]);
    await refreshSession(session.id);
    return 'Phase report saved.';
  },

  async screenshot({ session, site }, input) {
    const target = shotTarget(session, site, input);
    const { uploadsDir } = await import('./manager.js'); // manager imports this file, so not at the top
    const dir = uploadsDir(session.id), stamp = Date.now();
    const seeIt = session.engine === 'claude' ? (f) => ` Open ${f} with Read if you want to check the result yourself.` : () => ' You have not seen this picture: do not describe what it shows.';
    const show = async (file, kind, note, extra) => {
      const saved = keepCopy(file, site.domain, kind);
      await q(`INSERT INTO ai_messages (session_id, role, content, data) VALUES ($1,'event',$2,$3)`,
        [session.id, note, { type: 'screenshot', file: path.basename(file), url: target.url || null, screen: !!target.screen, phone: input.phone, saved, ...extra }]);
      return saved;
    };
    if (target.screen) {
      const files = await captureScreen(path.join(dir, `${stamp}-shot-screen.jpg`));
      const saved = [];
      for (const [i, f] of files.entries()) saved.push(await show(f, files.length > 1 ? `screen ${i + 1}` : 'screen', input.note, files.length > 1 ? { display: i + 1, displays: files.length } : {}));
      await refreshSession(session.id);
      return `Shown to the user in the chat: ${files.length > 1 ? `one picture for each of the Mac's ${files.length} displays (display 1 is the main one)` : 'the Mac\'s screen'}, as it is now. ${
        saved.every(Boolean) ? `Copies are saved for the user at: ${saved.join(' ; ')}.` : 'A copy could not be saved in the Pictures folder; the chat has it.'}${seeIt(files.join(' and '))}`;
    }
    const kind = input.phone ? 'phone' : 'desktop', file = path.join(dir, `${stamp}-shot-${kind}.png`);
    await takeScreenshot(target.url, file, input);
    const saved = await show(file, kind, input.note, {});
    await refreshSession(session.id);
    return `Shown to the user in the chat (${kind === 'phone' ? 'phone-size' : 'desktop'} view of ${target.url}, as a logged-out visitor sees it). ${
      saved ? `A copy is saved for the user at ${saved}.` : 'A copy could not be saved in the Pictures folder; the chat has it.'}${seeIt(file)}`;
  },

  async open_on_mac({ session }, { target, app }) {
    if (session.workspace !== 'computer') fail('open_on_mac is only for "This Mac" chats.');
    if (!canAct(session)) fail(session.access === 'read' ? 'This chat is read-only: nothing can be opened.' : 'Not approved yet. Call propose_plan and stop; you can open things once the user approves.');
    const args = openArgs(target, app);
    await new Promise((resolve, reject) => execFile('/usr/bin/open', args, { timeout: 15_000 }, (e, _out, err) => (
      e ? reject(Object.assign(new Error(`Could not open it: ${String(err || e.message).trim().slice(0, 200)}`), { toolError: true })) : resolve())));
    return args[0] === '-R' ? `Shown in Finder, not opened (this kind of file would run): ${args[1]}` : `Opened ${target}${app ? ` in ${app}` : ''}.`;
  },

  async final_report({ session, site }, { report }) {
    await q(`UPDATE ai_sessions SET report=$2, status='done', updated_at=now() WHERE id=$1`, [session.id, report]);
    if (session.workspace === 'server') await appendWorklog(site, `MuktoOS AI (${session.engine}) session #${session.id}`, report);
    await refreshSession(session.id);
    return 'Final report saved. The session is complete.';
  },
};

export const SERVER_WRITE = new Set(['backup_files', 'backup_database', 'edit_file', 'write_file', 'ssh_write', 'clear_caches']);

export async function runTool(sessionId, name, rawInput) {
  const def = TOOL_DEFS[name];
  if (!def || !IMPL[name]) fail(`Unknown tool ${name}`);
  const parsed = z.object(def.input).safeParse(rawInput ?? {});
  if (!parsed.success) fail(`Invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const ctx = await loadContext(sessionId);
  // Mac sessions edit the local folder with Claude Code's own tools; the server stays read-only.
  if (ctx.session.workspace === 'computer' && !COMPUTER_TOOLS.includes(name)) fail(`${name} needs a project; this chat works on the Mac itself.`);
  if (ctx.session.workspace === 'host' && !HOST_TOOLS.includes(name)) fail(`${name} needs a project; this chat works on a whole server.`);
  if (ctx.session.access === 'read' && SERVER_WRITE.has(name)) fail(`${name} is not available: this chat is read-only. The user can switch Access to "Ask first" or "Full access".`);
  if (ctx.session.workspace === 'mac' && SERVER_WRITE.has(name)) fail(`${name} is not available when working on the Mac copy. The server stays read-only; changes go live when the user deploys.`);
  return IMPL[name](ctx, parsed.data);
}
