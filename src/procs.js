// Commands the user runs in a project's Mac folder (Terminal page, or a command
// the AI suggested and the user clicked Run). Only the user starts them; the AI
// can read their output. Each runs in the user's login shell, in its own process
// group so Stop ends dev servers and their children too.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { checkFolder } from './local.js';
import { loadConfig } from './config.js';

// The user's package manager (Settings), or the project's lockfile when set to auto.
export function packageManager(dir, pref = loadConfig().packageManager || 'pnpm') {
  if (pref !== 'auto') return pref;
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

export const procBus = new EventEmitter();
const procs = new Map(); // id -> proc
let nextId = 1;
const MAX_OUT = 400_000;
const KEEP_FINISHED = 15;

// Commands get the environment of a normal Terminal: none of MuktoOS's own settings (PORT would
// make dev servers take MuktoOS's port) and nothing from an AI tool that may have launched MuktoOS.
const MUKTOOS_VARS = new Set(['PORT', 'APP_MODE', 'APP_CONFIG_DIR', 'NO_OPEN', 'AI_AGENT']);
export function terminalEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!MUKTOOS_VARS.has(k) && !/^CLAUDE(?!_CONFIG_DIR$)/.test(k)) env[k] = v;
  return env;
}

const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '').replace(/\r(?!\n)/g, '\n');
const pub = (p) => ({ id: p.id, siteId: p.siteId, command: p.command, status: p.status, code: p.code, startedAt: p.startedAt, endedAt: p.endedAt, by: p.by, urls: p.urls });

export function runCommand(site, command, by = 'you') {
  const cmd = String(command || '').trim();
  if (!cmd || cmd.length > 4000 || cmd.includes('\0')) throw Object.assign(new Error('Enter a command'), { status: 400 });
  if (!site.local_path) throw Object.assign(new Error('Link a Mac folder to this project first (Projects → Edit).'), { status: 409 });
  const cwd = checkFolder(site.local_path);
  const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/zsh';
  const child = spawn(shell, ['-lc', cmd], { cwd, detached: true, env: { ...terminalEnv(), FORCE_COLOR: '0', NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const p = { id: nextId++, siteId: site.id, command: cmd, status: 'running', code: null, startedAt: new Date().toISOString(), endedAt: null, by, out: '', urls: [], child };
  procs.set(p.id, p);
  const onData = (d) => {
    const text = strip(String(d));
    p.out = (p.out + text).slice(-MAX_OUT);
    for (const u of text.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s'")\]]*/g) || []) {
      const url = u.replace('0.0.0.0', 'localhost').replace(/[.,;]+$/, '');
      if (!p.urls.includes(url)) { p.urls.push(url); procBus.emit('proc', pub(p)); }
    }
    procBus.emit('out', { id: p.id, siteId: p.siteId, text });
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => onData(`\n${e.message}\n`));
  child.on('close', (code, signal) => {
    p.status = p.stopping ? 'stopped' : code === 0 ? 'done' : 'failed';
    p.code = code ?? signal;
    p.endedAt = new Date().toISOString();
    delete p.child;
    procBus.emit('proc', pub(p));
    const done = [...procs.values()].filter((x) => x.siteId === p.siteId && x.status !== 'running');
    for (const old of done.slice(0, Math.max(0, done.length - KEEP_FINISHED))) procs.delete(old.id);
  });
  procBus.emit('proc', pub(p));
  return pub(p);
}

export function stopCommand(id) {
  const p = procs.get(Number(id));
  if (!p || p.status !== 'running') return false;
  p.stopping = true;
  try { process.kill(-p.child.pid, 'SIGTERM'); } catch {}
  setTimeout(() => { if (p.status === 'running') try { process.kill(-p.child.pid, 'SIGKILL'); } catch {} }, 5000).unref();
  return true;
}

export const runningCommands = () => [...procs.values()].filter((p) => p.status === 'running').length;
export const listCommands = (siteId) => [...procs.values()].filter((p) => p.siteId === siteId).map(pub);
export const commandOutput = (id) => { const p = procs.get(Number(id)); return p ? { ...pub(p), out: p.out } : null; };
export const latestCommand = (siteId) => [...procs.values()].filter((p) => p.siteId === siteId).pop() || null;

export function stopAllCommands() {
  for (const p of procs.values()) if (p.status === 'running') stopCommand(p.id);
}

// Handy one-click commands for this folder: package.json scripts, docker compose, composer.
export function suggestedCommands(dir) {
  const out = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const pm = packageManager(dir);
    out.push(`${pm} install`);
    for (const s of ['dev', 'start', 'build', 'lint', 'test', 'preview'].filter((x) => pkg.scripts?.[x])) out.push(pm === 'npm' && s !== 'start' && s !== 'test' ? `npm run ${s}` : `${pm} ${s}`);
  } catch {}
  if (['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'].some((f) => fs.existsSync(path.join(dir, f)))) out.push('docker compose up', 'docker compose down');
  if (fs.existsSync(path.join(dir, 'artisan'))) out.push('composer install', 'php artisan serve');
  if (fs.existsSync(path.join(dir, '.git'))) out.push('git status', 'git pull');
  return out;
}
