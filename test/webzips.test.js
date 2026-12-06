import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

// The copies of the zips live under the settings folder: use one of our own.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-webzips-test-'));
process.env.APP_CONFIG_DIR = dir;
const { parseWebZipUrl, linksIn, syncWebZips, listWebZips, cachedWebZips, WEB_ZIP_DIR } = await import('../src/webzips.js');
const { updateConfig } = await import('../src/config.js');

// A real zip with one top folder, as vendors ship them.
function makeZip(slug, files) {
  const work = fs.mkdtempSync(path.join(dir, 'zip-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, slug, name)), { recursive: true });
    fs.writeFileSync(path.join(work, slug, name), text);
  }
  execFileSync('zip', ['-q', '-r', 'out.zip', slug], { cwd: work });
  return fs.readFileSync(path.join(work, 'out.zip'));
}
const plugin = (name, version) => `<?php\n/**\n * Plugin Name: ${name}\n * Version: ${version}\n */\n`;
const theme = (name, version) => `/*\nTheme Name: ${name}\nVersion: ${version}\n*/\n`;

// A small file website the way a hosting folder with its listing switched on answers: pages of links, a password.
const site = { files: new Map(), pages: new Map(), hits: [], login: 'owner:a-long-test-password' };
const put = (p, body) => site.files.set(p, { body, etag: `"${body.length}-${Date.now()}-${Math.random()}"` });
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  site.hits.push(`${req.method} ${p}`);
  if (site.login && req.headers.authorization !== `Basic ${Buffer.from(site.login).toString('base64')}`) { res.writeHead(401, { 'www-authenticate': 'Basic' }); return res.end(); }
  if (site.pages.has(p)) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(req.method === 'HEAD' ? undefined : site.pages.get(p)); }
  const f = site.files.get(p);
  if (!f) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': f.body.length, etag: f.etag });
  res.end(req.method === 'HEAD' ? undefined : f.body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/files/`;
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const index = (...links) => `<html><body><h1>Index of</h1><a href="?C=N;O=D">Name</a> <a href="/">Parent Directory</a>\n${links.map((l) => `<a href="${l}">${l}</a>`).join('\n')}</body></html>`;
const fetched = () => site.hits.filter((h) => h.startsWith('GET ') && h.endsWith('.zip')).map((h) => h.slice(4));
const useAddress = (webZips) => updateConfig((c) => { c.webZips = webZips; });

test('an address is used only when it is https (or this computer), without a login written into it', () => {
  assert.equal(parseWebZipUrl('https://files.example.test/premium').href, 'https://files.example.test/premium/');
  assert.equal(parseWebZipUrl('https://files.example.test/premium/index.html').href, 'https://files.example.test/premium/index.html');
  assert.equal(parseWebZipUrl(' http://127.0.0.1:8080/z/ ').href, 'http://127.0.0.1:8080/z/');
  for (const bad of ['http://files.example.test/', 'https://user:pass@files.example.test/', 'ftp://files.example.test/', 'files.example.test', '']) assert.equal(parseWebZipUrl(bad), null, bad);
});

test('only zips and folders below the address are taken from a page', () => {
  const base = new URL('https://files.example.test/premium/');
  const page = index('plugins/', 'themes/', 'top.zip', 'My%20Plugin%20v2.ZIP', '../outside.zip', '/other/x.zip', 'https://elsewhere.example.test/premium/y.zip',
    '..%2f..%2fclimb.zip', '.hidden.zip', 'a/b/c/too-deep.zip', 'notes.txt', '../', 'https://files.example.test/premium/abs.zip#frag');
  const { files, folders } = linksIn(page, base.href, base);
  assert.deepEqual([...files.keys()].sort(), ['My Plugin v2.ZIP', 'abs.zip', 'top.zip']);
  assert.equal(files.get('abs.zip'), 'https://files.example.test/premium/abs.zip');
  assert.deepEqual(folders, ['https://files.example.test/premium/plugins/', 'https://files.example.test/premium/themes/']);
  // inside a folder: its own zips keep the folder in their name, and the way back up is not followed
  const sub = linksIn(index('one.zip', '../', '/premium/'), 'https://files.example.test/premium/plugins/', base);
  assert.deepEqual([[...sub.files.keys()], sub.folders], [['plugins/one.zip'], []]);
});

test('the zips at the address are copied once, read from the inside, and kept the same as the address', async () => {
  site.pages.set('/files/', index('plugins/', 'themes/', 'https://elsewhere.example.test/never.zip'));
  site.pages.set('/files/plugins/', index('pro-forms.zip', 'Vendor%20Download%20(1).zip', '../../outside.zip'));
  site.pages.set('/files/themes/', index('shop-theme.zip', 'broken.zip'));
  put('/files/plugins/pro-forms.zip', makeZip('pro-forms', { 'pro-forms.php': plugin('Pro Forms', '2.4.1') }));
  put('/files/plugins/Vendor Download (1).zip', makeZip('seo-suite', { 'seo-suite.php': plugin('SEO Suite', '10.0') }));
  put('/files/themes/shop-theme.zip', makeZip('shop-theme', { 'style.css': theme('Shop Theme', '1.9') }));
  put('/files/themes/broken.zip', Buffer.from('<html>not a zip</html>'));
  put('/outside.zip', makeZip('outside', { 'outside.php': plugin('Outside', '1.0') }));
  useAddress({ url: BASE, user: 'owner', password: 'a-long-test-password' });

  let z = await listWebZips({ force: true });
  assert.deepEqual([z.status.error, z.status.found, z.status.fetched, z.status.removed, z.status.errors], [undefined, 4, 4, 0, []]);
  assert.deepEqual([...z.plugins].map(([slug, p]) => [slug, p.version, p.type, p.source]).sort(), [['pro-forms', '2.4.1', 'plugin', 'web'], ['seo-suite', '10.0', 'plugin', 'web']]);
  assert.deepEqual([...z.themes].map(([slug, t]) => [slug, t.version, t.type]), [['shop-theme', '1.9', 'theme']]);
  assert.match(z.files.find((f) => f.file === 'themes/broken.zip').error, /not a valid zip/);
  assert.ok(fs.readFileSync(z.plugins.get('pro-forms').file).equals(site.files.get('/files/plugins/pro-forms.zip').body), 'the copy is the file itself');
  assert.ok(!site.hits.some((h) => h.includes('outside')), 'nothing outside the address is asked for');
  assert.equal(fs.statSync(WEB_ZIP_DIR).mode & 0o077, 0, 'the copies are for the owner only');

  // nothing changed: asked about, not fetched again
  site.hits.length = 0;
  z = await listWebZips({ force: true });
  assert.deepEqual([z.status.found, z.status.fetched, fetched()], [4, 0, []]);
  assert.equal(site.hits.filter((h) => h.startsWith('HEAD ')).length, 4);

  // a new version under the same name, a new file, and one taken away
  put('/files/plugins/pro-forms.zip', makeZip('pro-forms', { 'pro-forms.php': plugin('Pro Forms', '2.5.0') }));
  put('/files/plugins/extra.zip', makeZip('extra', { 'extra.php': plugin('Extra', '0.1') }));
  site.pages.set('/files/plugins/', index('pro-forms.zip', 'extra.zip'));
  site.hits.length = 0;
  z = await listWebZips({ force: true });
  assert.deepEqual([z.status.found, z.status.fetched, z.status.removed], [4, 2, 1]);
  assert.deepEqual(fetched().sort(), ['/files/plugins/extra.zip', '/files/plugins/pro-forms.zip']);
  assert.deepEqual([...z.plugins].map(([slug, p]) => [slug, p.version]).sort(), [['extra', '0.1'], ['pro-forms', '2.5.0']]);
  assert.ok(!fs.existsSync(path.join(WEB_ZIP_DIR, 'plugins', 'Vendor Download (1).zip')));
});

test('a check that just ran is reused, so one update run does not ask once per site', async () => {
  site.hits.length = 0;
  const z = await listWebZips();
  assert.deepEqual([z.plugins.size, site.hits], [2, []]);
});

test('when the address cannot be read, the copies stay and the reason is said plainly', async () => {
  useAddress({ url: BASE, user: 'owner', password: 'wrong' });
  let z = await listWebZips({ force: true });
  assert.match(z.status.error, /username or password is not accepted/);
  assert.deepEqual([...z.plugins.keys()].sort(), ['extra', 'pro-forms']);
  useAddress({ url: BASE, user: '', password: '' });
  assert.match((await syncWebZips({ force: true })).error, /asks for a username and password/);
  useAddress({ url: `${BASE}missing/`, user: 'owner', password: 'a-long-test-password' });
  assert.match((await syncWebZips({ force: true })).error, /nothing is at this address/);
  assert.deepEqual((await cachedWebZips()).files, [], 'copies of another address are not offered for this one');
});

test('one zip that cannot be fetched does not stop the others', async () => {
  site.pages.set('/files/themes/', index('shop-theme.zip', 'gone.zip'));
  useAddress({ url: BASE, user: 'owner', password: 'a-long-test-password' });
  const z = await listWebZips({ force: true });
  assert.deepEqual(z.status.errors.map((e) => e.file), ['themes/gone.zip']);
  assert.deepEqual([z.plugins.size, z.themes.size], [2, 1]);
});

test('taking the address away takes its copies away', async () => {
  useAddress({ url: '', user: '', password: '' });
  const z = await listWebZips({ force: true });
  assert.deepEqual([z.status.off, z.plugins.size, fs.existsSync(WEB_ZIP_DIR)], [true, 0, false]);
});
