// Project types other than WordPress-maintenance: detect them on a server,
// check them, and deploy them from git (pull → build → restart → health,
// rolling back to the previous commit if anything fails).
import { shq, sshHint } from './ssh.js';
import { exec, healthCheck, bareHost } from './wp.js';
import { q } from './db.js';

export const TYPES = {
  wordpress: { label: 'WordPress', build: '', restart: '' },
  laravel: {
    label: 'Laravel',
    build: 'composer install --no-dev --no-interaction --prefer-dist --optimize-autoloader && php artisan migrate --force && php artisan optimize',
    restart: 'php artisan queue:restart',
  },
  node: {
    label: 'Node / Next.js',
    build: 'if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile && pnpm run --if-present build; ' +
      'elif [ -f yarn.lock ]; then yarn install --frozen-lockfile && (yarn run build || true); ' +
      'else npm ci && npm run build --if-present; fi',
    restart: '', // pm2 process running from this folder, found at deploy time
  },
  docker: { label: 'Docker', build: '', restart: 'docker compose up -d --build --remove-orphans' },
  static: { label: 'Static / HTML', build: 'if [ -f package.json ]; then npm ci && npm run build --if-present; fi', restart: '' },
};
export const TYPE_NAMES = Object.keys(TYPES);

// Marker file -> type, in priority order when one folder has several.
const MARKERS = [
  ['wp-load.php', 'wordpress'], ['artisan', 'laravel'],
  ['docker-compose.yml', 'docker'], ['docker-compose.yaml', 'docker'], ['compose.yml', 'docker'], ['compose.yaml', 'docker'],
  ['package.json', 'node'], ['index.html', 'static'],
];

export function typeFromFiles(files) {
  const set = new Set(files);
  return MARKERS.find(([f]) => set.has(f))?.[1] || null;
}

// Folders in a list that are inside another listed folder are dropped (Laravel's public/, a Node app's dist/).
function outermost(dirs) {
  const kept = [];
  for (const d of [...dirs].sort((a, b) => a.length - b.length)) {
    if (!kept.some((k) => d === k || d.startsWith(`${k}/`))) kept.push(d);
  }
  return kept;
}

const SCAN_SCRIPT = `for r in "$HOME" /var/www /srv/www /home /opt; do [ -d "$r" ] && find "$r" -maxdepth 4 ` +
  `\\( -name node_modules -o -name vendor -o -name .git -o -name wp-content -o -name wp-includes -o -name wp-admin -o -name storage -o -name .cache -o -name .npm -o -name .nvm -o -name '.app-backups' \\) -prune -o ` +
  `-type f \\( ${MARKERS.map(([f]) => `-name ${f}`).join(' -o ')} \\) -print 2>/dev/null; done | sort -u | head -1500; true`;

// Web server configs map a folder (root / DocumentRoot) to its domain.
const VHOST_SCRIPT = `for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /etc/apache2/sites-enabled/* /etc/httpd/conf.d/*.conf; do ` +
  `[ -r "$f" ] && grep -HiE '^[[:space:]]*(server_name|root|ServerName|ServerAlias|DocumentRoot)[[:space:]]' "$f"; done 2>/dev/null; true`;

function parseVhosts(text) {
  const pairs = []; // { root, names[] }
  const byFile = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/^([^:]+):\s*(\S+)\s+(.+?);?\s*$/);
    if (!m) continue;
    const [, file, key, rawVal] = m;
    const st = byFile.get(file) || { names: [] };
    byFile.set(file, st);
    const val = rawVal.replace(/;$/, '').replace(/^"|"$/g, '');
    if (/^(server_name|ServerName|ServerAlias)$/i.test(key)) {
      st.names = val.split(/\s+/).map(bareHost).filter((h) => h && h.includes('.') && !h.startsWith('*') && h !== 'localhost');
    } else if (/^(root|DocumentRoot)$/i.test(key) && st.names.length) {
      pairs.push({ root: val.replace(/\/+$/, ''), names: st.names });
    }
  }
  return pairs;
}

function domainFor(dir, vhosts) {
  const hit = vhosts.find((v) => v.root === dir || v.root.startsWith(`${dir}/`));
  if (hit) return hit.names[0];
  const base = dir.split('/').filter(Boolean).find((seg) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(seg) && !/^(public_html|htdocs)$/.test(seg));
  return base ? bareHost(base) : '';
}

// ---- Docker (Dokploy, Coolify, plain compose) --------------------------------
// Sites in containers have no folder the file scan can see: read Docker's own records instead
// (with sudo -n when the login is not in the docker group). Domains come from Traefik Host() rules.
const DOCKER_SCRIPT = String.raw`D=docker; docker ps >/dev/null 2>&1 || D="sudo -n docker"; $D ps >/dev/null 2>&1 || exit 0
echo @@CTR; $D ps --format '{{.Names}}	{{.Image}}	{{.Label "com.docker.compose.project"}}	{{.Label "com.docker.compose.project.working_dir"}}'
echo @@HOSTS; for c in $($D ps --format '{{.Names}}'); do printf '%s	' "$c"; $D inspect -f '{{json .Config.Labels}}' "$c" | grep -oE 'Host\([^)]*\)' | tr '
' ' '; echo; done
echo @@SVC; for s in $($D service ls --format '{{.Name}}' 2>/dev/null); do printf '%s	' "$s"; $D service inspect "$s" -f '{{json .Spec.Labels}}' | grep -oE 'Host\([^)]*\)' | tr '
' ' ';
  f=/etc/dokploy/traefik/dynamic/$s.yml; { cat "$f" 2>/dev/null || sudo -n cat "$f" 2>/dev/null; } | grep -oE 'Host\([^)]*\)' | tr '
' ' ';
  printf '	'; c=/etc/dokploy/applications/$s/code; { ls -A "$c" 2>/dev/null || sudo -n ls -A "$c" 2>/dev/null; } | tr '
' ' '; echo; done; true`;

const hostsOf = (text) => [...new Set((text.match(/Host\(([^)]*)\)/g) || [])
  .flatMap((h) => h.slice(5, -1).split(','))
  .map((h) => bareHost(h.replace(/[`'"\s]/g, '')))
  .filter((h) => h && h.includes('.') && !h.startsWith('*')))];

export function parseDocker(text) {
  const part = (name) => (text.split(`@@${name}\n`)[1] || '').split('\n@@')[0].split('\n').filter((l) => l.includes('\t'));
  const hosts = new Map(part('HOSTS').map((l) => { const [n, h = ''] = l.split('\t'); return [n, hostsOf(h)]; }));
  const stacks = new Map();
  for (const l of part('CTR')) {
    const [name, image = '', project = '', dir = ''] = l.split('\t');
    if (!project) continue; // swarm tasks are listed as services below
    const st = stacks.get(project) || { project, dir, containers: [] };
    st.containers.push({ name, image, hosts: hosts.get(name) || [] });
    stacks.set(project, st);
  }
  const out = [];
  for (const st of stacks.values()) {
    const wp = st.containers.find((c) => /^(library\/)?wordpress(:|$)/.test(c.image) && !/:cli/.test(c.image));
    const domains = [...new Set((wp ? [wp] : st.containers).flatMap((c) => c.hosts))];
    if (wp) out.push({ path: `docker:${wp.name}`, type: 'wordpress', docker: wp.name, wp_path: '/var/www/html', host: domains[0] || '', domains });
    else if (domains.length) out.push({ path: `docker:compose:${st.project}`, type: 'docker', docker: `compose:${st.project}`, wp_path: st.dir || null, host: domains[0], domains });
  }
  for (const l of part('SVC')) {
    const [name, h = '', files = ''] = l.split('\t');
    if (/^dokploy(-|$)/.test(name)) continue; // Dokploy itself, its database and cache
    const domains = hostsOf(h);
    if (!domains.length) continue;
    const type = typeFromFiles(files.trim().split(/\s+/)) || 'docker';
    out.push({ path: `docker:service:${name}`, type: type === 'wordpress' ? 'docker' : type, docker: `service:${name}`, wp_path: `/etc/dokploy/applications/${name}/code`, host: domains[0], domains });
  }
  return out;
}

// Every project this SSH login can reach: { path, type, host, branch, remote }.
export async function scanProjects(ctx, server) {
  const res = await exec(ctx, server, 'scan', SCAN_SCRIPT, { timeoutMs: 180_000, quiet: true });
  if (res.code === 255) throw new Error(`Cannot connect to ${server.username}@${server.hostname}: ${sshHint(res) || res.stderr.trim().split('\n').pop()}`);
  const dres = await exec(ctx, server, 'scan', DOCKER_SCRIPT, { timeoutMs: 180_000, quiet: true });
  const docker = dres.code === 0 ? parseDocker(dres.stdout) : [];
  const files = new Map(); // dir -> [marker names]
  for (const line of res.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const i = line.lastIndexOf('/');
    const dir = line.slice(0, i), name = line.slice(i + 1);
    files.set(dir, [...(files.get(dir) || []), name]);
  }
  const typed = [...files].map(([dir, names]) => ({ path: dir, type: typeFromFiles(names) })).filter((x) => x.type);
  const keep = new Set(outermost(typed.map((t) => t.path)));
  const projects = typed.filter((t) => keep.has(t.path)).slice(0, 120);
  if (!projects.length) return docker;

  const paths = projects.map((p) => p.path);
  const info = `${VHOST_SCRIPT}; echo '@@GIT'; for d in ${paths.map(shq).join(' ')}; do printf '%s\\t' "$d"; ` +
    `if [ -d "$d/.git" ]; then git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null | tr -d '\\n'; printf '\\t'; git -C "$d" config --get remote.origin.url 2>/dev/null | tr -d '\\n'; fi; echo; done; ` +
    `echo '@@WP'; for d in ${projects.filter((p) => p.type === 'wordpress').map((p) => shq(p.path)).join(' ') || "''"}; do [ -n "$d" ] || continue; printf '%s\\t' "$d"; ` +
    `wp option get home --path="$d" --skip-plugins --skip-themes 2>/dev/null | tail -n 1 || true; echo; done; true`;
  const r2 = await exec(ctx, server, 'scan', info, { timeoutMs: 180_000, quiet: true });
  const [vh, rest = ''] = r2.stdout.split('@@GIT');
  const [gitPart, wpPart = ''] = rest.split('@@WP');
  const vhosts = parseVhosts(vh);
  const git = new Map(gitPart.split('\n').filter((l) => l.includes('\t')).map((l) => {
    const [d, branch = '', remote = ''] = l.split('\t');
    return [d, { branch: branch.trim(), remote: remote.trim() }];
  }));
  const wpHome = new Map(wpPart.split('\n').filter((l) => l.includes('\t')).map((l) => { const [d, u] = l.split('\t'); return [d, bareHost((u || '').trim())]; }));
  return [...projects.map((p) => ({
    ...p,
    host: (p.type === 'wordpress' ? wpHome.get(p.path) : '') || domainFor(p.path, vhosts),
    branch: git.get(p.path)?.branch || '', remote: git.get(p.path)?.remote || '',
  })), ...docker];
}

// ---- check & deploy --------------------------------------------------------
const inDir = (site, cmd) => `cd ${shq(site.wp_path)} && ${cmd}`;
// Login shell, so nvm / composer / pm2 from the user's profile are on PATH.
const loginShell = (site, cmd) => `cd ${shq(site.wp_path)} && bash -lc ${shq(cmd)}`;

async function gitState(ctx, site) {
  const res = await exec(ctx, site, 'git', inDir(site,
    `git rev-parse --is-inside-work-tree >/dev/null && echo "head=$(git rev-parse HEAD)" && echo "branch=$(git rev-parse --abbrev-ref HEAD)" && ` +
    `echo "dirty=$(git status --porcelain --untracked-files=no | wc -l | tr -d ' ')" && echo "remote=$(git config --get remote.origin.url)"`),
  { timeoutMs: 60_000, quiet: true });
  if (res.code === 255) throw new Error(`SSH failed: ${sshHint(res) || res.stderr.trim()}`);
  if (res.code !== 0) return null;
  return Object.fromEntries(res.stdout.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
}

export async function checkProject(ctx, site) {
  if (!site.wp_path) throw new Error('Set the project folder on the server first (Projects → Edit).');
  const summary = { health: {}, git: null };
  const g = await gitState(ctx, site);
  if (g) {
    const branch = site.branch || g.branch;
    const f = await exec(ctx, site, 'git', inDir(site, `git fetch --quiet origin ${shq(branch)} && git rev-list --count HEAD..FETCH_HEAD`), { timeoutMs: 120_000, quiet: true });
    const behind = f.code === 0 ? Number(f.stdout.trim()) : null;
    summary.git = { ...g, branch, behind };
    ctx.log(Number(g.dirty) ? 'warn' : 'info', 'git',
      `${TYPES[site.type]?.label || site.type} · ${branch} @ ${g.head.slice(0, 7)}` +
      `${behind === null ? ' · could not fetch from origin' : behind ? ` · ${behind} new commit${behind === 1 ? '' : 's'} to deploy` : ' · up to date'}` +
      `${Number(g.dirty) ? ` · ${g.dirty} file(s) changed directly on the server` : ''}`);
  } else ctx.log('info', 'git', `${site.wp_path} is not a git repository; deploy is not available.`);
  summary.health.before = await healthCheck(ctx, site, 'now');
  return { status: summary.health.before.ok ? 'ok' : 'failed', summary };
}

// Apps run by Dokploy / compose: container state plus the public health check. Deploys stay with Dokploy.
export async function checkDockerApp(ctx, site) {
  const [kind, name] = site.docker.split(/:(.*)/s);
  const D = 'D=docker; docker ps >/dev/null 2>&1 || D="sudo -n docker"';
  const cmd = kind === 'service'
    ? `${D}; $D service ps ${shq(name)} --filter desired-state=running --format '{{.Name}} {{.CurrentState}} {{.Error}}'`
    : `${D}; $D ps -a --filter label=com.docker.compose.project=${shq(name)} --format '{{.Names}} {{.Status}}'`;
  const res = await exec(ctx, site, 'docker', cmd, { timeoutMs: 60_000, quiet: true });
  if (res.code === 255) throw new Error(`SSH failed: ${sshHint(res) || res.stderr.trim()}`);
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  const running = lines.filter((l) => /\b(Running|Up)\b/.test(l)).length;
  ctx.log(running ? 'info' : 'error', 'docker', `${kind === 'service' ? 'Dokploy app' : 'Compose stack'} ${name}: ${running}/${lines.length || 0} running${lines.length ? `\n${lines.join('\n')}` : ''}`);
  const summary = { health: {}, docker: { running, total: lines.length } };
  summary.health.before = await healthCheck(ctx, site, 'now');
  return { status: running && summary.health.before.ok ? 'ok' : 'failed', summary };
}

async function restartCommand(ctx, site) {
  if (site.restart_cmd) return site.restart_cmd;
  if (site.type !== 'node') return TYPES[site.type]?.restart || '';
  const res = await exec(ctx, site, 'restart', `bash -lc 'command -v pm2 >/dev/null && pm2 jlist'`, { timeoutMs: 60_000, quiet: true });
  try {
    const list = JSON.parse(res.stdout.slice(res.stdout.indexOf('[')));
    const proc = list.find((p) => (p.pm2_env?.pm_cwd || '').replace(/\/+$/, '') === site.wp_path.replace(/\/+$/, ''));
    if (proc) return `pm2 reload ${shq(proc.name)}`;
  } catch {}
  ctx.log('warn', 'restart', 'No pm2 process runs from this folder and no restart command is set (Projects → Edit), so the app was not restarted.');
  return '';
}

async function buildAndRestart(ctx, site, label) {
  const build = site.build_cmd ?? TYPES[site.type]?.build ?? '';
  if (build) {
    const b = await exec(ctx, site, 'build', loginShell(site, build), { timeoutMs: 1_200_000 });
    if (b.code !== 0) return `${label}build failed (exit ${b.code})`;
    ctx.log('success', 'build', `${label}Build done`);
  }
  const restart = await restartCommand(ctx, site);
  if (restart) {
    const r = await exec(ctx, site, 'restart', loginShell(site, restart), { timeoutMs: 600_000 });
    if (r.code !== 0) return `${label}restart failed (exit ${r.code})`;
    ctx.log('success', 'restart', `${label}Restarted: ${restart}`);
  }
  return null;
}

export async function deployProject(ctx, site, options = {}) {
  if (!site.wp_path) throw new Error('Set the project folder on the server first (Projects → Edit).');
  const summary = { health: {}, deploy: null, errors: [], warnings: [] };
  const g = await gitState(ctx, site);
  if (!g) throw new Error(`${site.wp_path} is not a git repository, so it cannot be deployed from git.`);
  if (Number(g.dirty)) throw new Error(`${g.dirty} file(s) were changed directly on the server. Commit or discard them there first; deploy refused so nothing is lost.`);
  const branch = site.branch || g.branch;
  const prev = g.head;

  const f = await exec(ctx, site, 'git', inDir(site, `git fetch --quiet origin ${shq(branch)} && git rev-parse FETCH_HEAD`), { timeoutMs: 180_000 });
  if (f.code !== 0) throw new Error(`git fetch failed. Can the server pull from ${g.remote || 'origin'}? (deploy key / token)`);
  const target = f.stdout.trim().split('\n').pop();
  if (target === prev && !options.force) {
    ctx.log('info', 'git', `Already at ${branch} @ ${prev.slice(0, 7)}; nothing to deploy.`);
    summary.deploy = { from: prev, to: prev, branch, changed: false };
    summary.health.after = await healthCheck(ctx, site, 'after');
    return { status: summary.health.after.ok ? 'ok' : 'failed', summary };
  }
  summary.health.before = await healthCheck(ctx, site, 'before');
  const log = await exec(ctx, site, 'git', inDir(site, `git log --oneline ${shq(`${prev}..${target}`)} | head -30`), { quiet: true, timeoutMs: 60_000 });
  ctx.log('info', 'git', `Deploying ${branch}: ${prev.slice(0, 7)} → ${target.slice(0, 7)}`, { commits: log.stdout.trim().split('\n').filter(Boolean) });

  const co = await exec(ctx, site, 'git', inDir(site, `git checkout --quiet ${shq(branch)} 2>/dev/null; git merge --ff-only --quiet ${shq(target)}`), { timeoutMs: 120_000 });
  if (co.code !== 0) throw new Error(`The server's ${branch} has commits that are not in origin (history diverged). Nothing was changed.`);

  let problem = await buildAndRestart(ctx, site, '');
  if (!problem) {
    summary.health.after = await healthCheck(ctx, site, 'after');
    if (!summary.health.after.ok && summary.health.before.ok) problem = 'site is unhealthy after deploy';
  }
  if (!problem) {
    await q('UPDATE sites SET deployed_commit=$2 WHERE id=$1', [site.id, target]);
    summary.deploy = { from: prev, to: target, branch, changed: true };
    ctx.log('success', 'deploy', `Deployed ${target.slice(0, 7)}`);
    return { status: 'ok', summary };
  }

  // Roll back to the commit that was live before.
  ctx.log('error', 'rollback', `${problem}. Rolling back to ${prev.slice(0, 7)}…`);
  summary.errors.push(problem);
  await exec(ctx, site, 'rollback', inDir(site, `git reset --hard --quiet ${shq(prev)}`), { timeoutMs: 120_000 });
  const again = await buildAndRestart(ctx, site, 'Rollback ');
  summary.health.after = await healthCheck(ctx, site, 'after-rollback');
  if (site.type === 'laravel') summary.warnings.push('Database migrations that already ran are not undone by a rollback.');
  summary.deploy = { from: prev, to: target, branch, changed: false, rolledBack: true, rollbackOk: !again && summary.health.after.ok };
  ctx.log(again ? 'error' : 'warn', 'rollback', again ? `Rollback had problems: ${again}` : `Rolled back to ${prev.slice(0, 7)}`);
  return { status: 'failed', summary };
}
