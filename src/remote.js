// Phone access: Tailscale `serve` exposes the loopback server on the private
// tailnet over HTTPS, and every device must be approved on the Mac
// (WhatsApp-style 4-digit code). Device tokens are stored only as SHA-256.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { loadConfig, updateConfig } from './config.js';

export const remoteBus = new EventEmitter();

const TS_CANDIDATES = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale',
];

function tailscaleBin() {
  return TS_CANDIDATES.find((p) => fs.existsSync(p)) || 'tailscale';
}

// The App Store build is one binary for GUI and CLI; without TERM and with
// XPC_*/__CF* vars it thinks it is the GUI ("The Tailscale GUI failed to start").
function tsEnv() {
  const env = { ...process.env, TERM: process.env.TERM || 'xterm-256color' };
  for (const k of Object.keys(env)) if (k.startsWith('XPC_') || k.startsWith('__CF')) delete env[k];
  return env;
}

function ts(args, timeout = 20_000) {
  return new Promise((resolve) => {
    execFile(tailscaleBin(), args, { env: tsEnv(), timeout }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr || err?.message || '') });
    });
  });
}

export async function tailscaleStatus() {
  const r = await ts(['status', '--json']);
  if (!r.ok) return { installed: r.code !== 'ENOENT', running: false, error: r.stderr.trim() };
  try {
    const s = JSON.parse(r.stdout);
    const dns = (s.Self?.DNSName || '').replace(/\.$/, '');
    return {
      installed: true, running: s.BackendState === 'Running', dnsName: dns,
      ip: (s.BackendState === 'Running' && (s.Self?.TailscaleIPs || []).find((a) => /^\d+(\.\d+){3}$/.test(a))) || '', // this machine's Tailscale IPv4
      user: s.User?.[s.Self?.UserID]?.LoginName || '',
      url: dns ? `https://${dns}:${loadConfig().remote.port}` : '',
    };
  } catch { return { installed: true, running: false, error: 'Unexpected tailscale output' }; }
}

// The https address Tailscale Serve gives a local address (`target`, such as http://100.x.y.z:8787/mcp), from what
// `tailscale serve status --json` printed. `open` = Funnel is on for it, so it is reachable from the internet.
export function servedAt(status, target) {
  const bare = (u) => String(u || '').replace(/\/+$/, '');
  for (const [hostPort, web] of Object.entries(status?.Web || {})) {
    if (!status.TCP?.[hostPort.split(':').pop()]?.HTTPS) continue;
    for (const [path, handler] of Object.entries(web?.Handlers || {})) {
      if (bare(handler?.Proxy) === bare(target)) return { url: `https://${hostPort.replace(/:443$/, '')}${bare(path)}`, open: !!status.AllowFunnel?.[hostPort] };
    }
  }
  return { url: '', open: false };
}
export async function tailscaleServedAt(target) {
  const r = await ts(['serve', 'status', '--json']);
  try { return servedAt(r.ok ? JSON.parse(r.stdout) : {}, target); } catch { return servedAt({}, target); }
}

export async function enableRemote(localPort) {
  const port = loadConfig().remote.port;
  const r = await ts(['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${localPort}`], 60_000);
  if (!r.ok) throw Object.assign(new Error(`tailscale serve failed: ${(r.stderr || r.stdout).trim()}`), { status: 502 });
  updateConfig((c) => { c.remote.enabled = true; });
  return { output: r.stdout.trim() };
}

export async function disableRemote() {
  const port = loadConfig().remote.port;
  await ts(['serve', `--https=${port}`, 'off']);
  updateConfig((c) => { c.remote.enabled = false; });
}

// ---- pairing ---------------------------------------------------------------
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);
const requests = new Map();
const recent = []; // timestamps of requests, for rate limiting

function prune() {
  const now = Date.now();
  for (const [id, r] of requests) if (now - r.created > 5 * 60_000) requests.delete(id);
  while (recent.length && now - recent[0] > 10 * 60_000) recent.shift();
}

export function createPairRequest({ name, userAgent, tsUser }) {
  prune();
  const pendingCount = [...requests.values()].filter((r) => r.status === 'pending').length;
  if (recent.length >= 10 || pendingCount >= 3) throw Object.assign(new Error('Too many requests; try again in a few minutes'), { status: 429 });
  recent.push(Date.now());
  const id = crypto.randomBytes(12).toString('hex');
  const pollKey = crypto.randomBytes(24).toString('hex');
  const code = String(crypto.randomInt(0, 10_000)).padStart(4, '0');
  const req = {
    id, code, pollKeyHash: sha(pollKey), created: Date.now(), status: 'pending',
    name: String(name || 'Unknown device').slice(0, 60), userAgent: describeUA(userAgent), tsUser: tsUser || '',
  };
  requests.set(id, req);
  remoteBus.emit('pair', publicRequest(req));
  return { id, code, pollKey };
}

export const publicRequest = (r) => ({ id: r.id, code: r.code, name: r.name, userAgent: r.userAgent, tsUser: r.tsUser, created: r.created });
export const pendingRequests = () => { prune(); return [...requests.values()].filter((r) => r.status === 'pending').map(publicRequest); };

export function describeUA(ua = '') {
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Device';
  const browser = /CriOS|Chrome/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : 'Browser';
  return `${device} · ${browser}`;
}

export function decidePair(id, approve) {
  prune();
  const r = requests.get(id);
  if (!r || r.status !== 'pending') throw Object.assign(new Error('Request expired or already handled'), { status: 404 });
  if (!approve) { r.status = 'denied'; remoteBus.emit('pair-closed', { id }); return null; }
  const token = crypto.randomBytes(32).toString('hex');
  const device = {
    id: crypto.randomBytes(8).toString('hex'), name: r.name, userAgent: r.userAgent, tsUser: r.tsUser,
    tokenHash: sha(token).toString('hex'), linkedAt: new Date().toISOString(), push: null,
  };
  updateConfig((c) => { c.remote.devices.push(device); });
  r.status = 'approved';
  r.deliver = `${device.id}.${token}`; // handed out exactly once, to the poll-key holder
  remoteBus.emit('pair-closed', { id });
  return device;
}

// Returns { status, cookie? }. The cookie value is delivered once.
export function pollPair(id, pollKey) {
  prune();
  const r = requests.get(id);
  if (!r || !pollKey || !safeEq(sha(String(pollKey)), r.pollKeyHash)) return { status: 'unknown' };
  if (r.status === 'approved' && r.deliver) {
    const cookie = r.deliver;
    requests.delete(id);
    return { status: 'approved', cookie };
  }
  return { status: r.status };
}

const lastSeen = new Map();

export function deviceFromCookie(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('muktoos_device='));
  if (!raw) return null;
  const [id, token] = decodeURIComponent(raw.slice('muktoos_device='.length)).split('.');
  if (!id || !token) return null;
  const dev = loadConfig().remote.devices.find((d) => d.id === id);
  if (!dev || !safeEq(sha(token), Buffer.from(dev.tokenHash, 'hex'))) return null;
  lastSeen.set(dev.id, new Date().toISOString());
  return dev;
}

export function listDevices(onlineIds) {
  return loadConfig().remote.devices.map((d) => ({
    id: d.id, name: d.name, userAgent: d.userAgent, tsUser: d.tsUser, linkedAt: d.linkedAt,
    lastSeen: lastSeen.get(d.id) || null, online: onlineIds.has(d.id), push: !!d.push,
  }));
}

export function revokeDevice(id) {
  let found = false;
  updateConfig((c) => {
    const before = c.remote.devices.length;
    c.remote.devices = c.remote.devices.filter((d) => d.id !== id);
    found = c.remote.devices.length !== before;
  });
  if (found) remoteBus.emit('revoked', { id });
  return found;
}

export const deviceCookie = (value) =>
  `muktoos_device=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`;
