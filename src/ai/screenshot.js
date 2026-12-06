// Pictures of web pages for the chat. MuktoOS (not the AI) loads the page in a hidden Chrome on this Mac,
// with a fresh logged-out profile each time, and saves a PNG into the chat's attachments folder.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canAct } from './computer.js';

const BROWSERS = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'];
const OWN_PORT = String(process.env.PORT || 4517);
const bad = (m) => { throw Object.assign(new Error(m), { toolError: true }); };
const isOwn = (u) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && u.port === OWN_PORT;

// The page a chat may photograph: its own project's live site, its own dev server on this Mac,
// or, in a "This Mac" chat that may act, any web page. Never MuktoOS itself (it would show every project).
export function shotUrl(session, site, { path: p = '/', local_port, url }) {
  if (session.workspace === 'computer') {
    if (!canAct(session)) bad(session.access === 'read' ? 'This chat is read-only: no pages are loaded.' : 'Not approved yet. Call propose_plan and stop; you can take screenshots once the user approves.');
    let u;
    try { u = new URL(url || ''); } catch { bad('Give the full web address in url (https://…)'); }
    if (!/^https?:$/.test(u.protocol)) bad('Only http and https pages can be photographed');
    if (isOwn(u)) bad('MuktoOS itself is not photographed');
    return u.href;
  }
  if (url) bad('url is only for "This Mac" chats. Use path, plus local_port for a dev server on this Mac.');
  if (!p.startsWith('/') || /[\s\\]/.test(p)) bad('path must start with / and contain no spaces');
  let base;
  if (local_port) {
    if (session.workspace !== 'mac') bad('local_port is only for chats on the Mac copy');
    if (String(local_port) === OWN_PORT) bad('That port is MuktoOS itself');
    base = `http://localhost:${local_port}`;
  } else {
    if (!site.hostname || !site.domain.includes('.')) {
      bad(session.workspace === 'mac' ? 'This project has no live site in MuktoOS. Give local_port: the port of the dev server running on this Mac.' : 'This project has no live domain in MuktoOS yet.');
    }
    base = `https://${site.domain}`;
  }
  const u = new URL(p, base);
  if (u.origin !== new URL(base).origin) bad('path must stay on this site');
  return u.href;
}

// What to photograph: a web page, or (only a "This Mac" chat that may act) the Mac's screen as it is now.
export function shotTarget(session, site, input) {
  if (!input.screen) return { url: shotUrl(session, site, input) };
  if (session.workspace !== 'computer') bad('screen is only for "This Mac" chats. Use path for a web page of this project.');
  if (!canAct(session)) bad(session.access === 'read' ? 'This chat is read-only: no picture of the screen.' : 'Not approved yet. Call propose_plan and stop; you can take a picture of the screen once the user approves.');
  return { screen: true };
}

// Every display, silently, one JPEG each (a full-resolution PNG of a Retina screen is several MB).
// screencapture writes one file per display and skips the names it does not need. Returns the files written.
export async function captureScreen(base) {
  fs.mkdirSync(path.dirname(base), { recursive: true, mode: 0o700 });
  const files = [1, 2, 3, 4].map((n) => base.replace(/\.jpg$/, `${n}.jpg`));
  const err = await new Promise((resolve) => execFile('/usr/sbin/screencapture', ['-x', '-t', 'jpg', ...files], { timeout: 20_000 },
    (e, _out, stderr) => resolve(e ? String(stderr || e.message).trim().slice(0, 160) : '')));
  const made = files.filter((f) => { try { return fs.statSync(f).size > 500; } catch { return false; } });
  if (err || !made.length) {
    bad(`macOS did not allow a picture of the screen${err ? ` (${err})` : ''}. The user has to allow MuktoOS under System Settings → Privacy & Security → Screen & System Audio Recording, then quit and reopen MuktoOS.`);
  }
  return made;
}

// Every screenshot is also kept where the user can find it: ~/Pictures/MuktoOS Screenshots/<project>/<date time> <kind>.
export const SHOTS_DIR = path.join(os.homedir(), 'Pictures', 'MuktoOS Screenshots');
export function keepCopy(file, project, kind, root = SHOTS_DIR) {
  try {
    const dir = path.join(root, String(project || '').replace(/[^\w.-]+/g, ' ').trim().replace(/^\.+/, '') || 'chat');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(), two = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
    let to = path.join(dir, `${stamp} ${kind}${path.extname(file)}`);
    for (let i = 2; fs.existsSync(to); i++) to = path.join(dir, `${stamp} ${kind} ${i}${path.extname(file)}`);
    fs.copyFileSync(file, to);
    return to;
  } catch { return null; } // the chat still has the picture
}

export async function takeScreenshot(url, file, { phone = false, tall = false } = {}) {
  const browser = BROWSERS.find((b) => fs.existsSync(b));
  if (!browser) bad('Screenshots need Google Chrome (or Chromium, Edge or Brave) installed on this Mac.');
  // Headless Chrome on macOS cannot go narrower than 500px: narrow enough for phone layouts.
  const [width, height] = phone ? [500, tall ? 2800 : 900] : [1440, tall ? 3000 : 900];
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-shot-'));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await new Promise((resolve) => {
      const child = spawn(browser, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--mute-audio', '--blink-settings=preferredColorScheme=1', // light, like most visitors, whatever this Mac is set to
        `--user-data-dir=${profile}`, `--window-size=${width},${height}`, `--screenshot=${file}`, url], { stdio: 'ignore' });
      let done = false, seen = -1;
      const finish = () => { if (done) return; done = true; clearInterval(poll); clearTimeout(limit); child.kill('SIGKILL'); resolve(); };
      // Chrome does not always quit after writing the picture (pages that keep a connection open), so watch the file.
      const poll = setInterval(() => { try { const s = fs.statSync(file).size; if (s > 0 && s === seen) finish(); seen = s; } catch {} }, 700);
      const limit = setTimeout(finish, 45_000);
      child.on('close', finish);
      child.on('error', finish);
    });
  } finally {
    // Chrome may still be closing its files for a moment; a leftover temp profile must never fail the screenshot.
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
  let size = 0;
  try { size = fs.statSync(file).size; } catch {}
  if (size < 500) bad('The page did not load in time, so there is no picture.');
  return { width, height, size };
}
