// Sign-in for a hosted MuktoOS (APP_HOSTED=1), where anyone on the internet can reach the page.
// One owner: a username and a password kept as a scrypt hash. A signed-in browser holds a random
// cookie value; only its SHA-256 is kept. Everything lives in config.json (owner-only file).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, updateConfig, CONFIG_DIR } from './config.js';
import { describeUA } from './remote.js';

export const HOSTED = process.env.APP_HOSTED === '1';

const scrypt = promisify(crypto.scrypt);
const N = 2 ** 15, R = 8, P = 1, KEYLEN = 32; // about 32 MB and a tenth of a second per try
const SESSION_DAYS = 30, MAX_SESSIONS = 20, DAY = 86_400_000;
const SETUP_FILE = path.join(CONFIG_DIR, 'setup-code');
const COOKIE = 'muktoos_session';
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, KEYLEN, { N, r: R, p: P, maxmem: 256 * N * R });
  return ['scrypt', N, R, P, salt.toString('hex'), key.toString('hex')].join('$');
}

export async function verifyPassword(password, stored) {
  const [kind, n, r, p, salt, key] = String(stored).split('$');
  if (kind !== 'scrypt' || !key) return false;
  const got = await scrypt(String(password), Buffer.from(salt, 'hex'), key.length / 2, { N: +n, r: +r, p: +p, maxmem: 256 * n * r });
  return same(got.toString('hex'), key);
}

export function cleanCredentials({ username, password } = {}) {
  const name = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(name)) throw bad('Username: 3 to 32 letters, digits, dots, dashes or underscores');
  const pass = String(password ?? '');
  if (pass.length < 10) throw bad('Password: at least 10 characters');
  if (pass.length > 200) throw bad('Password: 200 characters at most');
  if (pass.toLowerCase().includes(name)) throw bad('The password must not contain the username');
  return { username: name, password: pass };
}

// ---- wrong tries -----------------------------------------------------------
// 5 per address and 20 in total within 15 minutes, then a wait. A try counts from the moment it starts,
// so many tries sent at once cannot slip past, and it stops counting only when it turns out right.
const WINDOW = 15 * 60_000, PER_ADDRESS = 5, IN_TOTAL = 20;
const tries = [];

function startTry(ip) {
  const now = Date.now();
  while (tries.length && now - tries[0].at > WINDOW) tries.shift();
  const mine = tries.filter((t) => t.ip === ip);
  const first = tries.length >= IN_TOTAL ? tries[0] : mine.length >= PER_ADDRESS ? mine[0] : null;
  if (first) throw bad(`Too many wrong tries. Try again in ${Math.max(1, Math.ceil((first.at + WINDOW - now) / 60_000))} minutes.`, 429);
  const t = { at: now, ip };
  tries.push(t);
  return t;
}
const wasRight = (t) => { const i = tries.indexOf(t); if (i >= 0) tries.splice(i, 1); };

// ---- making the login ------------------------------------------------------
export const hasLogin = () => !!loadConfig().login.hash;

// Until the owner has made a login, the page that makes one asks for this code. It sits in a file that only
// someone with shell access to the server can read, so a stranger who finds the address first cannot claim it.
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function setupCode() {
  if (hasLogin()) return null;
  try { const c = fs.readFileSync(SETUP_FILE, 'utf8').trim(); if (c) return c; } catch {}
  const code = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('')).join('-');
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SETUP_FILE, `${code}\n`, { mode: 0o600 });
  return code;
}
const codeOnly = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function createLogin({ code, username, password } = {}, meta = {}) {
  if (hasLogin()) throw bad('A login already exists. Sign in instead.', 409);
  const c = cleanCredentials({ username, password });
  const t = startTry(meta.ip);
  if (!same(sha(codeOnly(code)), sha(codeOnly(setupCode())))) throw bad('Wrong setup code', 401);
  wasRight(t);
  const hash = await hashPassword(c.password);
  updateConfig((cfg) => {
    if (cfg.login.hash) throw bad('A login already exists. Sign in instead.', 409);
    cfg.login = { username: c.username, hash, sessions: [] };
  });
  fs.rmSync(SETUP_FILE, { force: true });
  return newSession(meta.userAgent);
}

// ---- signing in and out ----------------------------------------------------
let decoy = null; // a wrong username must cost the same time as a wrong password

export async function signIn({ username, password } = {}, meta = {}) {
  const { login } = loadConfig();
  if (!login.hash) throw bad('No login has been made yet', 409);
  const t = startTry(meta.ip);
  const nameOk = same(sha(String(username || '').trim().toLowerCase()), sha(login.username));
  const passOk = await verifyPassword(String(password ?? '').slice(0, 200), nameOk ? login.hash : await (decoy ??= hashPassword(crypto.randomBytes(16).toString('hex'))));
  if (!nameOk || !passOk) throw bad('Wrong username or password', 401);
  wasRight(t);
  return newSession(meta.userAgent);
}

const alive = (s) => Date.now() - Date.parse(s.seen) < SESSION_DAYS * DAY;

function newSession(userAgent) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  updateConfig((c) => {
    c.login.sessions = [...c.login.sessions.filter(alive).slice(-(MAX_SESSIONS - 1)), { hash: sha(token), created: now, seen: now, device: describeUA(userAgent) }];
  });
  return token;
}

// The signed-in session behind a request, or null. `renew` asks the caller to send the cookie again,
// so a browser that keeps coming back stays signed in.
export function sessionFromCookie(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  const token = raw.slice(COOKIE.length + 1), hash = sha(token);
  const { login } = loadConfig();
  const s = login.sessions.find((x) => same(x.hash, hash));
  if (!s || !alive(s) || !login.hash) return null;
  const renew = Date.now() - Date.parse(s.seen) > 3_600_000;
  if (renew) updateConfig((c) => { const mine = c.login.sessions.find((x) => x.hash === hash); if (mine) mine.seen = new Date().toISOString(); });
  return { hash, token, username: login.username, renew };
}

export const sessionCookie = (token) => `${COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86_400}; HttpOnly; Secure; SameSite=Strict`;
export const noCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

export function signOut(session) {
  updateConfig((c) => { c.login.sessions = c.login.sessions.filter((s) => s.hash !== session.hash); });
}

// Every other browser. Returns how many were signed out.
export function signOutOthers(session) {
  const before = loadConfig().login.sessions.filter(alive).length;
  updateConfig((c) => { c.login.sessions = c.login.sessions.filter((s) => s.hash === session.hash); });
  return Math.max(0, before - 1);
}

export const sessionCount = () => loadConfig().login.sessions.filter(alive).length;

// A new password signs every other browser out.
export async function changePassword({ current, password } = {}, session, meta = {}) {
  const { login } = loadConfig();
  const c = cleanCredentials({ username: login.username, password });
  const t = startTry(meta.ip);
  if (!(await verifyPassword(String(current ?? '').slice(0, 200), login.hash))) throw bad('The current password is wrong', 401);
  wasRight(t);
  const hash = await hashPassword(c.password);
  updateConfig((cfg) => { cfg.login.hash = hash; cfg.login.sessions = cfg.login.sessions.filter((s) => s.hash === session.hash); });
}
