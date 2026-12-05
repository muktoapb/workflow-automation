// Servers = SSH logins (hostname, username, port): the ones saved on the Servers
// page plus any a project uses. Scan a server for every project on it, and
// answer "is this website on one of my servers?" without adding it first.
import { q } from './db.js';
import { bareHost } from './wp.js';
import { scanProjects } from './projects.js';

const HOST_RE = /^[a-zA-Z0-9.-]{1,253}$|^\[?[0-9a-fA-F:]+\]?$/;
const USER_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const quietCtx = { log: () => {}, stopRequested: () => false };

export function normalizeServer(input = {}) {
  const hostname = String(input.hostname || '').trim();
  const username = String(input.username || '').trim();
  const port = input.port === undefined || input.port === '' ? 22 : Number(input.port);
  if (!HOST_RE.test(hostname)) throw bad('Invalid SSH hostname');
  if (!USER_RE.test(username)) throw bad('Invalid SSH username');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Invalid port');
  return { hostname, username, port };
}

export const serverLabel = (s) => `${s.username}@${s.hostname}${s.port !== 22 ? `:${s.port}` : ''}`;

export async function knownServers() {
  const { rows } = await q(
    `SELECT k.hostname, k.username, k.port, max(sv.id) AS id, max(sv.name) AS name,
            count(s.id)::int AS sites,
            coalesce(array_agg(s.domain ORDER BY s.domain) FILTER (WHERE s.id IS NOT NULL), '{}') AS domains,
            coalesce(array_agg(DISTINCT s.type) FILTER (WHERE s.id IS NOT NULL), '{}') AS types
       FROM (SELECT hostname, username, port FROM servers UNION SELECT hostname, username, port FROM sites WHERE hostname IS NOT NULL) k
       LEFT JOIN servers sv USING (hostname, username, port)
       LEFT JOIN sites s USING (hostname, username, port)
      GROUP BY k.hostname, k.username, k.port ORDER BY k.hostname, k.username`);
  return rows;
}

export async function saveServer(input) {
  const s = normalizeServer(input);
  const name = String(input.name || '').trim().slice(0, 80) || null;
  const { rows: [row] } = await q(
    `INSERT INTO servers (hostname, username, port, name) VALUES ($1,$2,$3,$4)
     ON CONFLICT (hostname, username, port) DO UPDATE SET name=EXCLUDED.name RETURNING *`,
    [s.hostname, s.username, s.port, name]);
  return row;
}

export async function deleteServer(input) {
  const s = normalizeServer(input);
  const { rows: [n] } = await q('SELECT count(*)::int AS n FROM sites WHERE hostname=$1 AND username=$2 AND port=$3', [s.hostname, s.username, s.port]);
  if (n.n) throw bad(`${serverLabel(s)} still has ${n.n} project(s). Delete or move them first.`, 409);
  await q('DELETE FROM servers WHERE hostname=$1 AND username=$2 AND port=$3', [s.hostname, s.username, s.port]);
}

// Every project on the server, marked with the project it already is (if any).
export async function scanServer(server) {
  const found = await scanProjects(quietCtx, server);
  await q('INSERT INTO servers (hostname, username, port) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [server.hostname, server.username, server.port]);
  const { rows } = await q('SELECT id, domain, wp_path, docker FROM sites WHERE hostname=$1 AND username=$2 AND port=$3',
    [server.hostname, server.username, server.port]);
  const { rows: all } = await q('SELECT id, domain FROM sites');
  return found.map((i) => {
    const same = rows.find((r) => (i.docker ? r.docker === i.docker : !r.docker && r.wp_path === i.path)) || (i.host && all.find((r) => bareHost(r.domain) === i.host));
    return { ...i, siteId: same?.id || null };
  });
}

async function insertProject(server, p, domain, tags) {
  const { rows: [row] } = await q(
    `INSERT INTO sites (domain, hostname, username, port, wp_path, tags, type, branch, docker)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (domain) DO NOTHING RETURNING *`,
    [domain, server.hostname, server.username, server.port, p.docker ? p.wp_path : p.path, tags, p.type, p.branch || null, p.docker || null]);
  return row || null;
}

// Add chosen projects. `picks` = [{ path, domain? }]; rescans so type and path come from the server.
export async function addFromServer(server, picks, tags = []) {
  const found = await scanServer(server);
  const added = [], skipped = [];
  for (const pick of picks) {
    const p = found.find((x) => x.path === pick.path);
    if (!p) { skipped.push(`${pick.path}: not found on the server any more`); continue; }
    const domain = bareHost(pick.domain || p.host);
    if (!DOMAIN_RE.test(domain)) { skipped.push(`${p.path}: needs a domain`); continue; }
    if (p.siteId) { skipped.push(`${domain}: already added`); continue; }
    const row = await insertProject(server, p, domain, tags);
    if (row) added.push(row.domain); else skipped.push(`${domain}: already added`);
  }
  return { added, skipped };
}

// Is `domain` one of my projects, or on one of my servers? Adds it when found on a server.
export async function findSite(domainInput, server = null) {
  const want = bareHost(domainInput);
  if (!want || !want.includes('.')) throw bad('Enter a website domain, e.g. example.com');
  const { rows: [existing] } = await q(`SELECT * FROM sites WHERE lower(regexp_replace(domain, '^www\\.', '')) = $1`, [want]);
  if (existing && (!server || (existing.hostname === server.hostname && existing.username === server.username))) {
    return { site: existing, addedNow: false, checked: [] };
  }
  const servers = server ? [server] : await knownServers();
  if (!servers.length) throw bad('No servers known yet. Add a server on the Servers page, or choose one, so MuktoOS knows where to look.', 409);
  const checked = [];
  for (const s of servers) {
    try {
      const found = await scanProjects(quietCtx, s);
      const hit = found.find((i) => i.host === want);
      checked.push({ server: serverLabel(s), sites: found.map((i) => i.host || `(${i.type}) ${i.path}`) });
      if (hit) {
        const site = existing || await insertProject(s, hit, want, []);
        if (!site) throw bad(`${want} is already in Projects under another login`, 409);
        return { site, addedNow: !existing, foundOn: serverLabel(s), checked };
      }
    } catch (e) {
      if (e.status) throw e;
      checked.push({ server: serverLabel(s), error: e.message });
    }
  }
  return { site: null, checked };
}
