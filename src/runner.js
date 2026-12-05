// Run queue: projects one after another (never in parallel), per-site DB lock,
// graceful stop (the running command finishes; no site is left half-updated),
// batched log writes plus live events.
import { EventEmitter } from 'node:events';
import { q, MACHINE } from './db.js';
import { processSite } from './wp.js';
import { checkProject, checkDockerApp, deployProject, TYPES } from './projects.js';
import { redactUrls } from './spaces.js';
import { appendWorklog } from './agentdir.js';

// One line per project for the shared WORKLOG.md that other AI agents read.
function worklogText(kind, status, s = {}) {
  const out = [`MuktoOS ${kind} run: ${status}.`];
  if (s.core) out.push(`- WordPress core ${s.core.from} → ${s.core.to}`);
  for (const u of [...(s.plugins || []), ...(s.themes || []), ...(s.premium || [])]) out.push(`- ${u.type || 'item'} ${u.name} ${u.from} → ${u.to}${u.ok ? '' : ' (FAILED)'}`);
  if (s.deploy?.changed) out.push(`- Deployed ${s.deploy.branch}: ${String(s.deploy.from).slice(0, 8)} → ${String(s.deploy.to).slice(0, 8)}`);
  for (const e of [s.error, ...(s.errors || []), ...(s.warnings || [])].filter(Boolean)) out.push(`- ${e}`);
  return out.join('\n');
}

export const runner = new EventEmitter();
runner.setMaxListeners(50);

const active = new Map(); // runId -> { stop: boolean, promise }

// ---- batched logging -------------------------------------------------------
let buffer = [];
let flushTimer = null;

async function flushLogs() {
  flushTimer = null;
  if (!buffer.length) return;
  const rows = buffer;
  buffer = [];
  const values = [], params = [];
  rows.forEach((r, i) => {
    const b = i * 6;
    values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6})`);
    params.push(r.run_id, r.site_id, r.level, r.step, r.message, r.data ? JSON.stringify(r.data) : null);
  });
  try {
    await q(`INSERT INTO site_logs (run_id, site_id, level, step, message, data) VALUES ${values.join(',')}`, params);
  } catch (e) {
    console.error('[runner] log flush failed:', e.message);
  }
}

export function writeLog(runId, siteId, level, step, message, data) {
  const row = {
    run_id: runId, site_id: siteId, level, step,
    message: redactUrls(message), data: data ?? null, created_at: new Date().toISOString(),
  };
  buffer.push(row);
  flushTimer ??= setTimeout(flushLogs, 300);
  runner.emit('log', row);
}

// ---- runs ------------------------------------------------------------------
async function resolveSites({ siteIds, tags }) {
  if (siteIds?.length) return (await q('SELECT * FROM sites WHERE id = ANY($1::int[]) ORDER BY domain', [siteIds])).rows;
  const t = (tags || []).filter((x) => x && x !== 'all');
  if (!t.length) return (await q('SELECT * FROM sites ORDER BY domain')).rows;
  return (await q('SELECT * FROM sites WHERE tags && $1::text[] ORDER BY domain', [t])).rows;
}

async function emitRun(runId) {
  const { rows } = await q('SELECT * FROM runs WHERE id=$1', [runId]);
  if (rows[0]) runner.emit('run', rows[0]);
  return rows[0];
}

export async function startRun({ kind, siteIds, tags, options = {}, startedBy }) {
  if (!['update', 'check', 'cache', 'deploy'].includes(kind)) throw Object.assign(new Error('Unknown run kind'), { status: 400 });
  const sites = await resolveSites({ siteIds, tags });
  if (!sites.length) throw Object.assign(new Error('No sites match this selection'), { status: 400 });
  const { rows: [run] } = await q(
    `INSERT INTO runs (kind, options, status, total, started_by, machine)
     VALUES ($1,$2,'running',$3,$4,$5) RETURNING *`,
    [kind, { ...options, tags: tags || [], siteIds: siteIds || [] }, sites.length, startedBy, MACHINE]);
  await q(`INSERT INTO run_sites (run_id, site_id) SELECT $1, unnest($2::int[])`, [run.id, sites.map((s) => s.id)]);
  const state = { stop: false };
  state.promise = execute(run, sites, state).catch((e) => console.error(`[runner] run ${run.id} crashed:`, e));
  active.set(run.id, state);
  runner.emit('run', run);
  return run;
}

async function execute(run, sites, state) {
  const shared = {};
  const counters = { done: 0, ok: 0, failed: 0 };
  try {
    for (const site of sites) {
      if (state.stop) {
        await q(`UPDATE run_sites SET status='skipped' WHERE run_id=$1 AND site_id=$2`, [run.id, site.id]);
        continue;
      }
      const ctx = {
        log: (level, step, message, data) => writeLog(run.id, site.id, level, step, message, data),
        stopRequested: () => state.stop,
      };
      const lock = await q(
        `UPDATE sites SET lock_run_id=$1, locked_at=now() WHERE id=$2 AND lock_run_id IS NULL RETURNING id`, [run.id, site.id]);
      if (!lock.rowCount) {
        ctx.log('warn', 'lock', `${site.domain} is busy (another run holds its lock); skipped`);
        await q(`UPDATE run_sites SET status='busy', finished_at=now() WHERE run_id=$1 AND site_id=$2`, [run.id, site.id]);
        counters.done++; counters.failed++;
        await q('UPDATE runs SET done=$2, failed=$3 WHERE id=$1', [run.id, counters.done, counters.failed]);
        await emitRun(run.id);
        continue;
      }
      await q(`UPDATE run_sites SET status='running', started_at=now() WHERE run_id=$1 AND site_id=$2`, [run.id, site.id]);
      runner.emit('site', { run_id: run.id, site_id: site.id, status: 'running', domain: site.domain });
      ctx.log('info', 'start', `── ${site.domain} (${kind(run)}) ──`);
      let status = 'failed', summary = {};
      try {
        ({ status, summary } = await processProject(ctx, site, run.kind, run.options, shared));
      } catch (e) {
        summary = { error: e.message };
        ctx.log('error', 'site', e.message);
      } finally {
        await q('UPDATE sites SET lock_run_id=NULL, locked_at=NULL, last_run_at=now(), last_status=$2 WHERE id=$1 AND lock_run_id=$3',
          [site.id, status, run.id]);
      }
      await q(`UPDATE run_sites SET status=$3, summary=$4, finished_at=now() WHERE run_id=$1 AND site_id=$2`,
        [run.id, site.id, status, summary]);
      ctx.log(status === 'ok' ? 'success' : status === 'partial' ? 'warn' : 'error', 'done', `${site.domain}: ${status}`);
      counters.done++;
      if (status === 'ok') counters.ok++; else if (status !== 'skipped') counters.failed++;
      await q('UPDATE runs SET done=$2, ok=$3, failed=$4 WHERE id=$1', [run.id, counters.done, counters.ok, counters.failed]);
      runner.emit('site', { run_id: run.id, site_id: site.id, status, domain: site.domain });
      if (status !== 'skipped' && (run.kind !== 'check' || status !== 'ok')) appendWorklog(site, 'MuktoOS', worklogText(run.kind, status, summary));
      await emitRun(run.id);
    }
  } finally {
    await flushLogs();
    const final = state.stop ? 'stopped' : counters.failed ? 'completed_with_errors' : 'completed';
    await q('UPDATE runs SET status=$2, finished_at=now() WHERE id=$1', [run.id, final]).catch(() => {});
    active.delete(run.id);
    const row = await emitRun(run.id).catch(() => null);
    runner.emit('finished', row || { id: run.id, status: final });
  }
}

const kind = (run) => ({ update: 'update', check: 'check only', cache: 'cache clear', deploy: 'deploy' }[run.kind]);

// WordPress maintenance for WordPress; check and git deploy for every type.
async function processProject(ctx, site, kind, options, shared) {
  if (!site.hostname) {
    ctx.log('info', 'skip', `${site.domain} is Mac-only (no server yet); skipped`);
    return { status: 'skipped', summary: {} };
  }
  if (site.docker && site.type !== 'wordpress') {
    if (kind === 'check') return checkDockerApp(ctx, site);
    ctx.log('info', 'skip', kind === 'deploy'
      ? `${site.domain} is deployed by Dokploy/compose, not MuktoOS: push to git (auto-deploy) or press Deploy in Dokploy.`
      : `${site.domain} runs in Docker: "${kind}" is for WordPress only; skipped`);
    return { status: 'skipped', summary: {} };
  }
  if (kind === 'deploy') return deployProject(ctx, site, options);
  if (site.type === 'wordpress') return processSite(ctx, site, kind, options, shared);
  if (kind === 'check') return checkProject(ctx, site);
  ctx.log('info', 'skip', `${TYPES[site.type]?.label || site.type} project: "${kind}" is for WordPress only; skipped`);
  return { status: 'skipped', summary: {} };
}

export async function stopRun(runId) {
  const state = active.get(runId);
  if (!state) return false;
  state.stop = true;
  await q(`UPDATE runs SET status='stopping' WHERE id=$1`, [runId]);
  await emitRun(runId);
  return true;
}

export const isActive = (runId) => active.has(runId);

// Graceful shutdown: let the running commands finish, persist logs.
export async function stopAll(timeoutMs = 60_000) {
  for (const id of active.keys()) await stopRun(id).catch(() => {});
  const all = Promise.all([...active.values()].map((s) => s.promise));
  await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs))]);
  await flushLogs();
}
