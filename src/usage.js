// Plan limits for the dashboard. Claude Code reports its 5-hour and weekly use with every
// reply (remembered here, so the numbers are as fresh as the last Claude reply MuktoOS saw);
// Antigravity is asked directly with `agy usage`; Codex writes its limits into its own session logs.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_DIR, loadConfig } from './config.js';

const FILE = path.join(CONFIG_DIR, 'usage.json');
const iso = (sec) => (sec > 0 ? new Date(sec * 1000).toISOString() : null);

// From a Claude Code stream-json `rate_limit_event`.
export function saveClaudeLimits(info) {
  const w = info?.unifiedWindows;
  if (!w) return;
  const win = (k, label) => (w[k] ? { label, used: Math.round((w[k].utilization || 0) * 100), resetsAt: iso(w[k].resetsAt), blocked: w[k].status && w[k].status !== 'allowed' } : null);
  const data = { at: new Date().toISOString(), windows: [win('five_hour', '5-hour limit'), win('seven_day', 'Weekly limit')].filter(Boolean) };
  try { fs.writeFileSync(FILE, JSON.stringify(data), { mode: 0o600 }); } catch {}
}
export function claudeLimits() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    // A window that has already reset says nothing about now.
    d.windows = d.windows.map((x) => (x.resetsAt && new Date(x.resetsAt) < new Date() ? { ...x, used: null } : x));
    return d;
  } catch { return null; }
}

// One tiny Haiku message, only when the user presses Refresh: Claude Code has no free "how much is left" call.
export function refreshClaudeLimits() {
  return new Promise((resolve) => {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE(?!_CONFIG_DIR$)|AI_AGENT$|PORT$|APP_)/.test(k)) env[k] = v;
    const child = spawn(loadConfig().claude.path || 'claude', ['-p', 'Reply with: ok', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-turns', '1', '--disallowedTools', 'Bash', 'Edit', 'Write', 'Read'],
      { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('error', () => { clearTimeout(timer); resolve(claudeLimits()); });
    child.on('close', () => {
      clearTimeout(timer);
      for (const line of buf.split('\n')) { try { const e = JSON.parse(line); if (e.type === 'rate_limit_event') saveClaudeLimits(e.rate_limit_info); } catch {} }
      resolve(claudeLimits());
    });
  });
}

let agy = { at: 0, data: null };
export async function agyLimits(force = false) {
  if (!force && Date.now() - agy.at < 5 * 60_000) return agy.data;
  const bin = (loadConfig().agy?.path || path.join(os.homedir(), '.local/bin/agy')).replace(/^~(?=\/)/, os.homedir());
  const out = await new Promise((resolve) => execFile(bin, ['usage'], { timeout: 20_000 }, (err, stdout) => resolve(err ? '' : String(stdout))));
  const windows = out.split('\n').map((l) => l.split('\t')).filter((p) => p.length >= 4 && /^\d+%$/.test(p[2].trim())).map(([group, name, left, reset]) => ({
    label: `${group.trim()} · ${/week/i.test(name) ? 'weekly' : '5-hour'}`, used: 100 - parseInt(left, 10),
    resetsAt: new Date(reset.trim()).getFullYear() > 2000 ? new Date(reset.trim()).toISOString() : null,
  }));
  agy = { at: Date.now(), data: windows.length ? { at: new Date().toISOString(), windows } : null };
  return agy.data;
}

// Codex notes its plan limits in its session log with every reply (also for use outside MuktoOS),
// so the newest log has the latest numbers and nothing has to be sent to find out.
const windowName = (min) => (min === 300 ? '5-hour limit' : min === 10080 ? 'Weekly limit' : min >= 40000 && min <= 45000 ? 'Monthly limit'
  : min >= 1440 ? `${Math.round(min / 1440)}-day limit` : `${Math.round(min / 60)}-hour limit`);

// The last rate-limit note in one log file, read from its tail.
export function codexLimitsIn(file) {
  let text = '';
  try {
    const size = fs.statSync(file).size, len = Math.min(size, 512 * 1024), fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { return null; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    const r = e.payload?.rate_limits || e.payload?.info?.rate_limits;
    if (!r) continue;
    const win = (w) => (w && typeof w.used_percent === 'number' ? { label: windowName(w.window_minutes), used: Math.round(w.used_percent), resetsAt: iso(w.resets_at) } : null);
    const windows = [win(r.primary), win(r.secondary)].filter(Boolean)
      .map((x) => (x.resetsAt && new Date(x.resetsAt) < new Date() ? { ...x, used: null } : x)); // already reset: says nothing about now
    return windows.length ? { at: e.timestamp || new Date(fs.statSync(file).mtimeMs).toISOString(), plan: r.plan_type || null, windows } : null;
  }
  return null;
}

let codex = { at: 0, data: null };
export function codexLimits(force = false) {
  if (!force && Date.now() - codex.at < 60_000) return codex.data;
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const newest = (dir) => { try { return fs.readdirSync(dir).filter((n) => !n.startsWith('.')).sort().reverse().map((n) => path.join(dir, n)); } catch { return []; } };
  // sessions/<year>/<month>/<day>/rollout-*.jsonl: the few newest days are enough
  const days = newest(root).slice(0, 2).flatMap((y) => newest(y).slice(0, 2)).flatMap((m) => newest(m).slice(0, 3)).slice(0, 4);
  const files = days.flatMap((d) => newest(d)).filter((f) => f.endsWith('.jsonl'))
    .map((f) => { try { return { f, t: fs.statSync(f).mtimeMs }; } catch { return null; } }).filter(Boolean).sort((a, b) => b.t - a.t).slice(0, 12);
  let data = null;
  for (const { f } of files) { data = codexLimitsIn(f); if (data) break; }
  codex = { at: Date.now(), data };
  return data;
}
