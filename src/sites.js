// Project validation and bulk-import parsing (shared by the API and the CLI script).
import { q } from './db.js';
import { TYPE_NAMES } from './projects.js';

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const HOST_RE = /^[a-zA-Z0-9.-]{1,253}$|^\[?[0-9a-fA-F:]+\]?$/;
const USER_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export function normalizeSite(input) {
  const domain = String(input.domain || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const hostname = String(input.hostname || '').trim();
  const username = String(input.username || '').trim();
  const port = input.port === undefined || input.port === '' ? 22 : Number(input.port);
  const tags = (Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(/[\s,;]+/))
    .map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  const wp_path = input.wp_path ? String(input.wp_path).trim() : null;
  const macOnly = !hostname && !username;
  if (macOnly) {
    // No server yet: a project name is enough, and a Mac folder is required.
    if (!NAME_RE.test(domain)) throw bad(`Invalid project name: ${input.domain} (letters, digits, . - _)`);
    if (!String(input.local_path || '').trim()) throw bad(`${domain}: a project without a server needs a Mac folder`);
  } else {
    if (!DOMAIN_RE.test(domain)) throw bad(`Invalid domain: ${input.domain}`);
    if (!HOST_RE.test(hostname)) throw bad(`Invalid hostname for ${domain}`);
    if (!USER_RE.test(username)) throw bad(`Invalid SSH username for ${domain}`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad(`Invalid port for ${domain}`);
  if (wp_path && !/^\/[^\0\n]*$/.test(wp_path)) throw bad('Server folder must be an absolute path');
  const type = input.type ? String(input.type) : 'wordpress';
  if (!TYPE_NAMES.includes(type)) throw bad(`Unknown project type: ${type}`);
  const text = (v, max = 2000) => { const t = String(v ?? '').trim(); if (t.length > max || /[\0\n]/.test(t)) throw bad('Value too long or has line breaks'); return t || null; };
  const local_path = text(input.local_path);
  if (local_path && !local_path.startsWith('/')) throw bad('Mac folder must be an absolute path');
  const branch = text(input.branch, 200);
  if (branch && !/^[\w./][\w./-]*$/.test(branch)) throw bad('Invalid git branch name');
  return { domain, hostname: hostname || null, username: username || null, port, tags: [...new Set(tags)], wp_path, type, local_path, branch,
    build_cmd: text(input.build_cmd), restart_cmd: text(input.restart_cmd) };
}

// Accepts "domain,hostname,username[,port][,tags]" lines, markdown tables or
// fenced blocks. Header and blank lines are skipped.
export function parseImport(text) {
  const sites = [], errors = [];
  for (const [i, raw] of String(text).split('\n').entries()) {
    let line = raw.trim();
    if (!line || line.startsWith('```') || line.startsWith('#') || /^\|?\s*:?-{3,}/.test(line)) continue;
    if (line.includes('|')) line = line.replace(/^\||\|$/g, '').split('|').map((s) => s.trim()).join(',');
    const parts = line.split(/\s*,\s*/);
    if (/^domain$/i.test(parts[0])) continue;
    if (parts.length < 3) { errors.push(`Line ${i + 1}: expected domain,hostname,username`); continue; }
    const [domain, hostname, username, port, ...rest] = parts;
    try {
      sites.push(normalizeSite({ domain, hostname, username, port: port || undefined, tags: rest.join(' ') }));
    } catch (e) { errors.push(`Line ${i + 1}: ${e.message}`); }
  }
  return { sites, errors };
}

export async function upsertSites(sites) {
  let added = 0, updated = 0;
  for (const s of sites) {
    const { rows: [r] } = await q(
      `INSERT INTO sites (domain, hostname, username, port, tags)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (domain) DO UPDATE SET hostname=EXCLUDED.hostname, username=EXCLUDED.username,
         port=EXCLUDED.port,
         wp_path=CASE WHEN (sites.hostname, sites.username) = (EXCLUDED.hostname, EXCLUDED.username) THEN sites.wp_path END,
         tags=CASE WHEN cardinality(EXCLUDED.tags) > 0 THEN EXCLUDED.tags ELSE sites.tags END
       RETURNING (xmax = 0) AS inserted`,
      [s.domain, s.hostname, s.username, s.port, s.tags]);
    if (r.inserted) added++; else updated++;
  }
  return { added, updated };
}
