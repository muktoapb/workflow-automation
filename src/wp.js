// WordPress operations over SSH + WP-CLI: locate, inventory, update, cache, health.
// Every function takes a ctx: { log(level, step, message, data), stopRequested() }.
import { sshExec, shq, sshHint } from './ssh.js';
import fs from 'node:fs';
import { listZips, signedUrl, compareVersions, redactUrls } from './spaces.js';
import { listLocalZips } from './localzips.js';
import { listWebZips, webZipsConfigured } from './webzips.js';
import { q } from './db.js';

const tail = (s, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s);

export async function exec(ctx, site, step, command, { timeoutMs, input, quiet = false } = {}) {
  const res = await sshExec(site, command, { timeoutMs, input });
  const data = {
    command: redactUrls(command), code: res.code, ms: res.ms,
    stdout: redactUrls(tail(res.stdout)), stderr: redactUrls(tail(res.stderr)),
  };
  if (res.timedOut) ctx.log('error', step, `Timed out after ${Math.round(res.ms / 1000)}s`, data);
  else if (!quiet || res.code !== 0) ctx.log(res.code === 0 ? 'debug' : 'warn', step, `$ ${data.command} → exit ${res.code}`, data);
  return res;
}

export const wpIn = (site, args) => `cd ${shq(site.wp_path)} && wp ${args}`;

function parseJson(text, fallback) {
  // WP-CLI may print PHP notices before the JSON payload.
  const start = text.search(/[[{]/);
  if (start < 0) return fallback;
  try { return JSON.parse(text.slice(start)); } catch { return fallback; }
}

export async function connect(ctx, site) {
  const res = await exec(ctx, site, 'connect', 'wp --version', { timeoutMs: 60_000 });
  if (res.code !== 0) {
    const hint = sshHint(res) || (/wp: (command )?not found/.test(res.stderr) ? 'WP-CLI (wp) is not installed on this server.' : '');
    throw new Error(`SSH/WP-CLI check failed${hint ? `: ${hint}` : ` (exit ${res.code})`}`);
  }
  ctx.log('info', 'connect', `Connected · ${res.stdout.trim()}`);
}

export const bareHost = (u) => {
  try { return new URL(/^https?:\/\//.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
};

// Each candidate's own `home` URL, so a VPS with many sites never gets the wrong one.
async function homeUrls(ctx, server, paths) {
  const loop = `for d in ${paths.map(shq).join(' ')}; do printf '%s\\t' "$d"; wp option get home --path="$d" --skip-plugins --skip-themes 2>/dev/null | tail -n 1 || true; echo; done`;
  const res = await exec(ctx, server, 'locate', loop, { timeoutMs: 180_000, quiet: true });
  return res.stdout.split('\n').filter((l) => l.includes('\t'))
    .map((l) => { const [p, url] = l.split('\t'); return { path: p.trim(), url: (url || '').trim(), host: bareHost((url || '').trim()) }; });
}

// Every WordPress install reachable with this SSH login, with the domain each one answers to.
// `server` only needs hostname/username/port. Common layouts (cPanel, CyberPanel, EasyEngine,
// RunCloud, Cloudways, /var/www) plus a bounded search.
export async function listInstalls(ctx, server, domainHint = '') {
  const script = `DOMAIN=${shq(domainHint || 'none')}; { for d in "$HOME/public_html" "$HOME/$DOMAIN/public_html" "$HOME/$DOMAIN" "$HOME/htdocs" "/var/www/$DOMAIN" "/var/www/$DOMAIN/htdocs" "/var/www/$DOMAIN/public_html" "/var/www/html"; do [ -f "$d/wp-load.php" ] && echo "$d"; done; ` +
    `find "$HOME" /var/www /srv/www /home -maxdepth 5 -name wp-load.php -not -path '*/wp-content/*' 2>/dev/null | sed 's#/wp-load.php$##'; } | sort -u | head -60; true`;
  const res = await exec(ctx, server, 'locate', script, { timeoutMs: 120_000 });
  if (res.code === 255) throw new Error(`Cannot connect to ${server.username}@${server.hostname}: ${sshHint(res) || res.stderr.trim().split('\n').pop()}`);
  const found = [...new Set(res.stdout.split('\n').map((x) => x.trim()).filter(Boolean))];
  return found.length ? homeUrls(ctx, server, found) : [];
}

export async function locateWordPress(ctx, site) {
  if (site.wp_path) return site.wp_path;
  const homes = await listInstalls(ctx, site, site.domain);
  if (!homes.length) throw new Error('Could not find WordPress (wp-load.php) on this server. Set the WordPress path for this site manually.');
  const want = bareHost(site.domain);
  const matches = homes.filter((h) => h.host === want);
  if (!matches.length) {
    const list = homes.map((h) => `${h.path} (${h.host || 'unknown'})`).join(', ');
    throw new Error(`Found ${homes.length} WordPress install(s) but none is ${site.domain}: ${list}. Set the WordPress path manually.`);
  }
  const pick = (matches.find((m) => m.path.includes(want)) || matches[0]).path;
  await q('UPDATE sites SET wp_path=$1 WHERE id=$2', [pick, site.id]);
  site.wp_path = pick;
  ctx.log('info', 'locate', `WordPress for ${site.domain} found at ${pick}${homes.length > 1 ? ` (checked ${homes.length} installs on this server)` : ''}`);
  return pick;
}

// Every run: make sure the stored folder still belongs to this domain.
export async function verifySite(ctx, site) {
  const [h] = await homeUrls(ctx, site, [site.wp_path]);
  const got = h?.host || '';
  if (!got) throw new Error(`No WordPress answered at ${site.wp_path}. Check the WordPress path for this site.`);
  if (got !== bareHost(site.domain)) {
    throw new Error(`${site.wp_path} is the WordPress for ${got}, not ${site.domain}. Fix the WordPress path for this site (Sites → Edit).`);
  }
}

const FATAL_RE = /There has been a critical error|Fatal error|Parse error|Error establishing a database connection/i;

export async function healthCheck(ctx, site, label) {
  const url = `https://${site.domain}/`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow', signal: AbortSignal.timeout(30_000),
      headers: { 'user-agent': 'MuktoOS-HealthCheck/1.0', 'cache-control': 'no-cache' },
    });
    const body = await res.text();
    const fatal = FATAL_RE.test(body);
    const result = { url, status: res.status, ms: Date.now() - started, fatal, ok: res.status < 500 && !fatal };
    ctx.log(result.ok ? 'success' : 'error', `health-${label}`,
      `Health ${label}: HTTP ${res.status} in ${result.ms} ms${fatal ? ' · PHP fatal error on page' : ''}`, result);
    return result;
  } catch (e) {
    const result = { url, status: 0, ms: Date.now() - started, fatal: false, ok: false, error: e.message };
    ctx.log('error', `health-${label}`, `Health ${label}: request failed (${e.cause?.code || e.message})`, result);
    return result;
  }
}

const hasUpdate = (p) => p.update && p.update !== 'none';

export async function inventory(ctx, site) {
  const run = (cmd) => exec(ctx, site, 'inventory', wpIn(site, cmd), { quiet: true, timeoutMs: 120_000 });
  const core = await run('core version');
  const coreUpd = await run('core check-update --format=json');
  const plugins = await run('plugin list --fields=name,title,status,version,update,update_version,update_package --format=json');
  const themes = await run('theme list --fields=name,status,version,update,update_version,update_package --format=json');
  if (plugins.code !== 0) throw new Error(`plugin list failed: ${plugins.stderr.trim().split('\n').pop() || `exit ${plugins.code}`}`);
  const inv = {
    core: core.stdout.trim(),
    coreUpdates: parseJson(coreUpd.stdout, []),
    plugins: parseJson(plugins.stdout, []),
    themes: parseJson(themes.stdout, []),
  };
  if (inv.core) await q('UPDATE sites SET wp_version=$1 WHERE id=$2', [inv.core, site.id]);
  const pending = inv.plugins.filter(hasUpdate).length, tPending = inv.themes.filter(hasUpdate).length;
  ctx.log('info', 'inventory',
    `WordPress ${inv.core}${inv.coreUpdates.length ? ` → ${inv.coreUpdates[0].version} available` : ''} · ${inv.plugins.length} plugins (${pending} with updates) · ${inv.themes.length} themes (${tPending} with updates)`,
    { core: inv.core, coreUpdates: inv.coreUpdates, pluginUpdates: inv.plugins.filter(hasUpdate), themeUpdates: inv.themes.filter(hasUpdate) });
  return inv;
}

const isWpOrg = (p) => !p.update_package || /^https?:\/\/downloads\.wordpress\.org\//.test(p.update_package);
// Not from wordpress.org, or an update WordPress knows about but cannot download (licence missing).
const isPremium = (p) => !isWpOrg(p) || p.update === 'unavailable';

async function updateCore(ctx, site, inv, summary) {
  if (!inv.coreUpdates.length) return;
  const target = inv.coreUpdates[0].version;
  const res = await exec(ctx, site, 'core', wpIn(site, 'core update'), { timeoutMs: 300_000 });
  if (res.code !== 0) { summary.errors.push(`core update to ${target} failed`); return; }
  await exec(ctx, site, 'core', wpIn(site, 'core update-db'), { timeoutMs: 300_000 });
  summary.core = { from: inv.core, to: target };
  await q('UPDATE sites SET wp_version=$1 WHERE id=$2', [target, site.id]);
  ctx.log('success', 'core', `Core ${inv.core} → ${target}`);
}

// type is 'plugin' or 'theme'. Free items update from wordpress.org.
async function updateItem(ctx, site, type, p, summary) {
  const res = await exec(ctx, site, `${type}s`, wpIn(site, `${type} update ${shq(p.name)}`), { timeoutMs: 300_000 });
  const ok = res.code === 0 && !/Error:/i.test(res.stdout + res.stderr);
  summary[`${type}s`].push({ type, name: p.name, from: p.version, to: p.update_version, ok, via: 'wp' });
  ctx.log(ok ? 'success' : 'warn', `${type}s`, `${type} ${p.name} ${p.version} → ${p.update_version}${ok ? '' : ' failed'}`);
}

// Premium zips: your local folder, your web address and the bucket (the last two optional).
// The newest version wins; on a tie the folder comes before the web address, and that before the bucket.
export async function premiumZips(ctx) {
  const none = () => ({ plugins: new Map(), themes: new Map() });
  const local = await listLocalZips().catch((e) => { ctx.log('warn', 'premium', `Local premium folder: ${e.message}`); return none(); });
  const web = await listWebZips().catch((e) => ({ ...none(), status: { error: e.message } }));
  if (web.status?.error) ctx.log('warn', 'premium', `Web address for zips: ${web.status.error}. Using the copies from the last good check.`);
  for (const e of web.status?.errors || []) ctx.log('warn', 'premium', `Web address for zips: ${e.file}: ${e.why}`);
  const bucket = await listZips().catch((e) => { ctx.log('warn', 'premium', `Bucket listing failed: ${e.message}`); return none(); });
  const merged = { plugins: new Map(local.plugins), themes: new Map(local.themes) };
  for (const [source, from] of [['web', web], ['bucket', bucket]]) {
    for (const t of ['plugins', 'themes']) {
      for (const [slug, z] of from[t]) {
        const cur = merged[t].get(slug);
        if (!cur || compareVersions(z.version, cur.version) > 0) merged[t].set(slug, { ...z, source });
      }
    }
  }
  return merged;
}

const FROM = { local: 'your folder', web: 'your web address', bucket: 'bucket' };

// Premium: newest zip from your folder or your web address (uploaded over SSH) or the bucket, else the item's own licensed package.
async function updatePremium(ctx, site, type, p, zips, summary) {
  const zip = zips.get(p.name);
  if (zip && compareVersions(zip.version, p.version) > 0) {
    const tmp = `/tmp/muktoos-${site.id}-${Date.now()}.zip`;
    const install = `${wpIn(site, `${type} install ${tmp} --force`)}; rc=$?; rm -f ${tmp}; exit $rc`;
    let res;
    if (zip.file) { // a file on this computer: your folder, or the copy of a zip at your web address
      res = await exec(ctx, site, 'premium', `cat > ${tmp} && ${install}`, { timeoutMs: 600_000, input: fs.readFileSync(zip.file) });
    } else {
      res = await exec(ctx, site, 'premium', `curl -fsSL ${shq(await signedUrl(zip.key))} -o ${tmp} && ${install}`, { timeoutMs: 600_000 });
    }
    const ok = res.code === 0;
    summary.premium.push({ type, name: p.name, from: p.version, to: zip.version, ok, via: zip.source });
    ctx.log(ok ? 'success' : 'warn', 'premium', `${type} ${p.name} ${p.version} → ${zip.version} from ${FROM[zip.source]}${ok ? '' : ' failed'}`);
    return;
  }
  if (zip) ctx.log('info', 'premium', `${type} ${p.name}: newest zip is ${zip.version}, not newer than ${p.version}; skipped`);
  if (p.update !== 'available') {
    summary.premium.push({ type, name: p.name, from: p.version, to: p.update_version, ok: false, via: 'none', reason: 'no package' });
    ctx.log('warn', 'premium', `${type} ${p.name}: ${p.update_version} available but no licence on the site. Put the ${p.update_version} zip in your MuktoOS Premium/${type}s folder${webZipsConfigured() ? ' or at your web address' : ''}.`);
    return;
  }
  const list = summary[`${type}s`];
  const before = list.length;
  await updateItem(ctx, site, type, p, summary);
  summary.premium.push({ ...list.splice(before, 1)[0], via: 'licensed' });
}

const CACHE_COMMANDS = [
  ['elementor', 'elementor flush-css --regenerate'],
  ['w3-total-cache', 'w3-total-cache flush all'],
  ['litespeed-cache', 'litespeed-purge all'],
  ['wp-rocket', 'rocket clean --confirm'],
  ['wp-super-cache', 'super-cache flush'],
  ['wp-fastest-cache', 'fastest-cache clear all'],
  ['sg-cachepress', 'sg purge'],
  ['breeze', 'breeze purge --cache=all'],
];

export async function clearCaches(ctx, site, plugins) {
  const active = new Set((plugins || []).filter((p) => p.status === 'active' || p.status === 'active-network').map((p) => p.name));
  const done = [];
  for (const [slug, cmd] of CACHE_COMMANDS) {
    if (!active.has(slug)) continue;
    const res = await exec(ctx, site, 'cache', wpIn(site, cmd), { timeoutMs: 180_000 });
    done.push({ slug, ok: res.code === 0 });
  }
  const res = await exec(ctx, site, 'cache', wpIn(site, 'cache flush'), { timeoutMs: 120_000 });
  done.push({ slug: 'object-cache', ok: res.code === 0 });
  ctx.log('success', 'cache', `Caches cleared: ${done.map((d) => d.slug + (d.ok ? '' : ' (failed)')).join(', ')}`);
  return done;
}

async function itemList(ctx, site, type) {
  const res = await exec(ctx, site, 'verify', wpIn(site, `${type} list --fields=name,status,version --format=json`), { quiet: true });
  return parseJson(res.stdout, []);
}

// One site, one run. Returns { status, summary }.
export async function processSite(ctx, site, kind, options = {}, shared = {}) {
  const summary = { core: null, plugins: [], themes: [], premium: [], cache: null, health: {}, errors: [], warnings: [] };
  await connect(ctx, site);
  await locateWordPress(ctx, site);
  await verifySite(ctx, site);

  if (kind === 'cache') {
    const inv = await inventory(ctx, site);
    summary.cache = await clearCaches(ctx, site, inv.plugins);
    summary.health.after = await healthCheck(ctx, site, 'after');
    return { status: summary.health.after.ok ? 'ok' : 'failed', summary };
  }

  summary.health.before = await healthCheck(ctx, site, 'before');
  const inv = await inventory(ctx, site);
  summary.inventory = {
    core: inv.core,
    coreUpdate: inv.coreUpdates[0]?.version || null,
    pluginUpdates: inv.plugins.filter(hasUpdate).map((p) => ({ name: p.name, from: p.version, to: p.update_version, premium: isPremium(p) })),
    themeUpdates: inv.themes.filter(hasUpdate).map((p) => ({ name: p.name, from: p.version, to: p.update_version, premium: isPremium(p) })),
  };
  if (kind === 'check') return { status: summary.health.before.ok ? 'ok' : 'failed', summary };

  // kind === 'update'
  if (options.core !== false && !ctx.stopRequested()) await updateCore(ctx, site, inv, summary);
  const getZips = async () => (shared.zips ??= await premiumZips(ctx));
  for (const type of ['plugin', 'theme']) {
    if (options[`${type}s`] === false && options.premium === false) continue;
    for (const p of inv[`${type}s`].filter(hasUpdate)) {
      if (ctx.stopRequested()) break;
      if (!isPremium(p)) { if (options[`${type}s`] !== false) await updateItem(ctx, site, type, p, summary); }
      else if (options.premium !== false) await updatePremium(ctx, site, type, p, (await getZips())[`${type}s`], summary);
    }
  }

  // Verify versions really changed and no plugin got deactivated.
  const after = { plugin: await itemList(ctx, site, 'plugin'), theme: await itemList(ctx, site, 'theme') };
  for (const u of [...summary.plugins, ...summary.themes, ...summary.premium].filter((x) => x.ok)) {
    const now = after[u.type].find((x) => x.name === u.name);
    if (now && compareVersions(now.version, u.from) <= 0) {
      u.ok = false;
      summary.warnings.push(`${u.name} still at ${now.version}`);
      ctx.log('warn', 'verify', `${u.type} ${u.name} reported success but is still ${now.version}`);
    }
  }
  for (const p of inv.plugins) {
    const now = after.plugin.find((x) => x.name === p.name);
    if (p.status === 'active' && now && now.status !== 'active') {
      summary.warnings.push(`${p.name} was deactivated`);
      ctx.log('error', 'verify', `${p.name} was active and is now ${now.status}`);
    }
  }

  const updates = [...summary.plugins, ...summary.themes, ...summary.premium];
  const changed = !!summary.core || updates.some((x) => x.ok);
  const cacheMode = options.cache || 'auto';
  if (cacheMode === 'always' || (cacheMode === 'auto' && changed)) summary.cache = await clearCaches(ctx, site, after.plugin.length ? after.plugin : inv.plugins);

  summary.health.after = await healthCheck(ctx, site, 'after');
  const failedItems = updates.some((x) => !x.ok) || summary.errors.length || summary.warnings.length;
  let status = 'ok';
  if (!summary.health.after.ok) status = changed ? 'partial' : 'failed';
  else if (failedItems) status = 'partial';
  return { status, summary };
}
