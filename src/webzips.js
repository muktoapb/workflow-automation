// Premium plugin/theme zips kept at a web address of your own, such as a folder on your hosting.
// The address must show a page that links to the zips: the web server's own file listing, or any page with links.
// Folders linked from it are read too (two levels, like the folder on this computer).
//
// MuktoOS keeps a copy of every zip in its settings folder and reads slug and version from inside it, exactly as
// for the local folder. Update runs upload that copy over SSH, so the address and its password never reach a site.
// The copies mirror the address: a zip replaced there is fetched again, a zip removed there is removed here.
// When the address cannot be read, the copies from the last good check stay in use.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CONFIG_DIR, loadConfig } from './config.js';
import { scanZips } from './localzips.js';

export const WEB_ZIP_DIR = path.join(CONFIG_DIR, 'web-zips');
const STATE = path.join(WEB_ZIP_DIR, '.state.json');
const MAX_PAGES = 40, MAX_FILES = 500, MAX_BYTES = 512 * 1024 * 1024, MAX_PAGE_BYTES = 2 * 1024 * 1024;
const FRESH_MS = 60_000; // a check this recent is reused, so one update run does not ask once per site
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// The page to read, or null when the text is not an address MuktoOS will use. https only (a password would travel
// in the clear otherwise); a login written into the address itself is refused, it belongs in the two fields.
export function parseWebZipUrl(text) {
  let u;
  try { u = new URL(String(text).trim()); } catch { return null; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) return null;
  if (u.username || u.password) return null;
  u.hash = '';
  if (!u.search && !u.pathname.endsWith('/') && !u.pathname.split('/').pop().includes('.')) u.pathname += '/';
  return u;
}

export const webZipsConfigured = (cfg = loadConfig()) => !!parseWebZipUrl(cfg.webZips?.url || '');

// A name a zip may have in the copy folder: at most two folders deep, nothing hidden, nothing that climbs out.
function safeRel(rel) {
  const parts = rel.split('/');
  if (!parts.length || parts.length > 3) return null;
  for (const p of parts) if (!p || p.startsWith('.') || p.length > 200 || /[\\\0-\x1f:]/.test(p)) return null;
  return parts.join('/');
}

// What a listing page links to, below the configured address only: zips (name → address) and folders one step down.
export function linksIn(html, pageUrl, base) {
  const files = new Map(), folders = new Set();
  const page = new URL(pageUrl), here = new URL('.', page).pathname, root = new URL('.', base).pathname;
  for (const m of html.matchAll(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    let u;
    try { u = new URL((m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, '&'), page); } catch { continue; }
    if (u.origin !== page.origin || !u.pathname.startsWith(root)) continue;
    u.hash = '';
    if (/\.zip$/i.test(u.pathname)) {
      let rel;
      try { rel = safeRel(decodeURIComponent(u.pathname.slice(root.length))); } catch { continue; }
      if (rel) files.set(rel, u.href);
    } else if (u.pathname.endsWith('/') && !u.search && u.pathname.startsWith(here) && u.pathname.length > here.length) {
      folders.add(u.href);
    }
  }
  return { files, folders: [...folders] };
}

const why = (status, hasLogin) => (status === 401 ? (hasLogin ? 'the username or password is not accepted (401)' : 'the address asks for a username and password (401)')
  : status === 403 ? 'the web server refuses to show the folder (403): switch on the file listing for it'
  : status === 404 ? 'nothing is at this address (404)'
  : `the web server answered ${status}`);

async function request(url, cfg, { method = 'GET', timeoutMs = 30_000 } = {}) {
  const headers = { 'user-agent': 'MuktoOS' };
  if (cfg.user) headers.authorization = `Basic ${Buffer.from(`${cfg.user}:${cfg.password || ''}`).toString('base64')}`;
  try { return await fetch(url, { method, headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new Error(`cannot reach ${new URL(url).host} (${e.cause?.code || e.name || e.message})`); }
}

// What tells one version of a file from the next without fetching it. Empty when the web server says nothing useful.
const signature = (res) => {
  const etag = res.headers.get('etag') || '', modified = res.headers.get('last-modified') || '', size = res.headers.get('content-length') || '';
  return etag || modified ? `${etag}|${modified}|${size}` : '';
};

async function listing(base, cfg) {
  const files = new Map(), seen = new Set([base.href]), queue = [{ url: base.href, depth: 0 }];
  while (queue.length) {
    const { url, depth } = queue.shift();
    const res = await request(url, cfg);
    if (!res.ok) throw new Error(why(res.status, !!cfg.user));
    if (new URL(res.url).origin !== base.origin) throw new Error('the address leads to another site');
    const html = (await res.text()).slice(0, MAX_PAGE_BYTES);
    const found = linksIn(html, res.url, base);
    for (const [rel, href] of found.files) if (files.size < MAX_FILES && !files.has(rel)) files.set(rel, href);
    if (depth < 2) for (const f of found.folders) if (!seen.has(f) && seen.size < MAX_PAGES) { seen.add(f); queue.push({ url: f, depth: depth + 1 }); }
  }
  return files;
}

async function download(href, file, cfg) {
  const res = await request(href, cfg, { timeoutMs: 15 * 60_000 });
  if (!res.ok || !res.body) throw new Error(why(res.status, !!cfg.user));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.part`);
  let size = 0;
  try {
    await pipeline(Readable.fromWeb(res.body), async function* (chunks) {
      for await (const c of chunks) { size += c.length; if (size > MAX_BYTES) throw new Error('larger than 512 MB'); yield c; }
    }, fs.createWriteStream(tmp, { mode: 0o600 }));
    fs.renameSync(tmp, file);
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { url: '', files: {} }; } };

function cachedZips(dir = WEB_ZIP_DIR, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? cachedZips(path.join(dir, e.name), `${prefix}${e.name}/`)
    : e.isFile() && /\.zip$/i.test(e.name) && !e.name.startsWith('.') ? [`${prefix}${e.name}`] : []));
}

async function sync() {
  const cfg = loadConfig().webZips || {}, base = parseWebZipUrl(cfg.url || '');
  if (!base) { fs.rmSync(WEB_ZIP_DIR, { recursive: true, force: true }); return { off: true }; }
  let state = readState();
  if (state.url !== base.href) { fs.rmSync(WEB_ZIP_DIR, { recursive: true, force: true }); state = { url: base.href, files: {} }; } // copies of another address
  fs.mkdirSync(WEB_ZIP_DIR, { recursive: true, mode: 0o700 });
  const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state), { mode: 0o600 });
  saveState(); // whose copies these are, from the start: a check that is cut short is picked up, not begun again
  const out = { at: new Date().toISOString(), url: base.href, found: 0, fetched: 0, removed: 0, errors: [] };
  let files;
  try { files = await listing(base, cfg); } catch (e) { return { ...out, error: e.message }; }
  out.found = files.size;
  const todo = [...files];
  const worker = async () => {
    for (let next = todo.shift(); next; next = todo.shift()) {
      const [rel, href] = next, file = path.join(WEB_ZIP_DIR, rel);
      try {
        const head = await request(href, cfg, { method: 'HEAD' });
        const sig = head.ok ? signature(head) : '';
        if (fs.existsSync(file) && (!sig || sig === state.files[rel])) continue; // same as the copy, or no way to tell
        await download(href, file, cfg);
        state.files[rel] = sig; out.fetched++;
      } catch (e) { out.errors.push({ file: rel, why: e.message }); }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  for (const rel of cachedZips()) {
    if (files.has(rel)) continue;
    fs.rmSync(path.join(WEB_ZIP_DIR, rel), { force: true }); delete state.files[rel]; out.removed++;
  }
  saveState();
  return out;
}

let running = null, last = null;

// One check at a time; never rejects. { off } when no address is set, { error } when the address cannot be read,
// else { at, url, found, fetched, removed, errors: [{ file, why }] }.
export function syncWebZips({ force = false } = {}) {
  if (running) return running;
  const url = parseWebZipUrl(loadConfig().webZips?.url || '')?.href;
  if (!force && last && !last.error && last.url === url && Date.now() - Date.parse(last.at) < FRESH_MS) return Promise.resolve(last);
  running = sync().catch((e) => ({ at: new Date().toISOString(), url, error: e.message }))
    .then((r) => { last = r.off ? null : r; return r; }).finally(() => { running = null; });
  return running;
}

// The copies as they are now, without asking the address: { plugins, themes, files, status }.
// Copies of an address that is no longer the saved one are not offered (the next check removes them).
export async function cachedWebZips() {
  const base = parseWebZipUrl(loadConfig().webZips?.url || '');
  const status = last && last.url === base?.href ? last : null;
  if (!base || readState().url !== base.href) return { plugins: new Map(), themes: new Map(), files: [], status };
  return { ...(await scanZips(WEB_ZIP_DIR, 'web')), status };
}

// Checks the address (unless just checked), then the copies. For update runs.
export async function listWebZips(opts) {
  const status = await syncWebZips(opts);
  if (status.off) return { plugins: new Map(), themes: new Map(), files: [], status };
  return { ...(await scanZips(WEB_ZIP_DIR, 'web')), status };
}
