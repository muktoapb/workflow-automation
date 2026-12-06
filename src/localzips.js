// Premium plugin/theme zips kept in a folder on this computer. Drop vendor zips
// in as downloaded: the slug and version are read from inside each zip
// (theme style.css or the plugin's main file header), so no renaming is needed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.js';
import { compareVersions } from './spaces.js';

export const localZipDir = (cfg = loadConfig()) =>
  (cfg.localZipDir || path.join(os.homedir(), 'MuktoOS Premium')).replace(/^~(?=\/|$)/, os.homedir());

export function ensureLocalZipDir() {
  const dir = localZipDir();
  const legacy = path.join(os.homedir(), 'Fleet Premium'); // old app name
  if (!loadConfig().localZipDir && !fs.existsSync(dir) && fs.existsSync(legacy)) {
    try { fs.renameSync(legacy, dir); } catch {}
  }
  for (const sub of ['plugins', 'themes']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const readme = path.join(dir, 'README.txt');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, 'Put premium plugin zips in plugins/ and premium theme zips in themes/.\n' +
      'Use the zip exactly as the vendor gives it; MuktoOS reads the name and version inside.\n' +
      'Replace a zip with the newer one when an update comes out. Old versions can be deleted.\n');
  }
  return dir;
}

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, encoding: 'latin1' }, (err, out) => (err ? reject(err) : resolve(out)));
});

const header = (text, name) => text.slice(0, 8192).match(new RegExp(`^[\\s*#@]*${name}:\\s*(.+)$`, 'mi'))?.[1].trim() || '';

export async function inspectZip(file) {
  const listing = await run('unzip', ['-Z1', file]).catch(() => { throw new Error('not a valid zip file (re-download it)'); });
  const names = listing.split('\n').map((s) => s.trim()).filter(Boolean);
  const tops = new Set(names.map((n) => n.split('/')[0]).filter((n) => n && n !== '__MACOSX'));
  if (tops.size !== 1 || !names.some((n) => n.includes('/'))) throw new Error('zip must contain a single top folder (the plugin/theme slug)');
  const [slug] = tops;
  if (names.includes(`${slug}/style.css`)) {
    const css = await run('unzip', ['-p', file, `${slug}/style.css`]);
    if (header(css, 'Theme Name')) return { slug, type: 'theme', version: header(css, 'Version'), name: header(css, 'Theme Name') };
  }
  for (const entry of names.filter((n) => new RegExp(`^${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+\\.php$`).test(n))) {
    const php = await run('unzip', ['-p', file, entry]);
    if (header(php, 'Plugin Name')) return { slug, type: 'plugin', version: header(php, 'Version'), name: header(php, 'Plugin Name') };
  }
  throw new Error('no plugin header or theme style.css found');
}

const cache = new Map(); // file -> { key, info }

// The zips in a folder: { plugins: Map<slug, zip>, themes: Map<slug, zip>, files: [...] } — newest zip per slug.
// `source` says where the folder's zips come from: 'local' (your folder) or 'web' (copies of your web address).
export async function scanZips(dir, source) {
  const out = { plugins: new Map(), themes: new Map(), files: [] };
  const walk = (d, depth = 0) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory() && depth < 2) return walk(p, depth + 1);
    return e.isFile() && e.name.toLowerCase().endsWith('.zip') && !e.name.startsWith('.') ? [p] : [];
  });
  for (const file of walk(dir)) {
    const st = fs.statSync(file);
    const key = `${st.size}:${st.mtimeMs}`;
    let entry = cache.get(file);
    if (entry?.key !== key) {
      try { entry = { key, info: await inspectZip(file) }; } catch (e) { entry = { key, error: e.message }; }
      cache.set(file, entry);
    }
    const rel = path.relative(dir, file);
    if (entry.error || !entry.info.version) {
      out.files.push({ file: rel, error: entry.error || 'no Version header' });
      continue;
    }
    const z = { ...entry.info, file, source, size: st.size };
    out.files.push({ file: rel, slug: z.slug, type: z.type, version: z.version, name: z.name });
    const map = z.type === 'theme' ? out.themes : out.plugins;
    const cur = map.get(z.slug);
    if (!cur || compareVersions(z.version, cur.version) > 0) map.set(z.slug, z);
  }
  return out;
}

export const listLocalZips = () => scanZips(ensureLocalZipDir(), 'local');
