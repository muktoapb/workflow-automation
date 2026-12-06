import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A settings folder of its own: these tests make and change a login, and must never touch the real one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-login-test-'));
process.env.APP_CONFIG_DIR = dir;
const login = await import('../src/login.js');
const { loadConfig } = await import('../src/config.js');
const { parseProbe, parseMeminfo, parseVmStat, parsePs, topMemory, machineStatus } = await import('../src/status.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const refused = async (fn, status, words) => {
  await assert.rejects(fn, (e) => { assert.equal(e.status, status, e.message); if (words) assert.match(e.message, words); return true; });
};
const withCookie = (token) => ({ headers: { cookie: `other=1; muktoos_session=${token}` } });
const PASS = 'correct horse battery', ip = '203.0.113.7';

test('credentials are checked before they are accepted', () => {
  assert.deepEqual(login.cleanCredentials({ username: '  Owner ', password: PASS }), { username: 'owner', password: PASS });
  for (const bad of [{ username: 'ab', password: PASS }, { username: 'has space', password: PASS }, { username: 'owner', password: 'short' },
    { username: 'owner', password: 'x'.repeat(201) }, { username: 'owner', password: 'my-OWNER-password' }, {}]) {
    assert.throws(() => login.cleanCredentials(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('a password is kept as a salted scrypt hash and only the right one matches', async () => {
  const a = await login.hashPassword(PASS), b = await login.hashPassword(PASS);
  assert.match(a, /^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(await login.verifyPassword(PASS, a), true);
  assert.equal(await login.verifyPassword(`${PASS} `, a), false);
  assert.equal(await login.verifyPassword(PASS, 'not-a-hash'), false);
});

test('making the login needs the setup code from the server, and works once', async () => {
  assert.equal(login.hasLogin(), false);
  await refused(() => login.signIn({ username: 'owner', password: PASS }, { ip }), 409);
  const code = login.setupCode();
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.equal(login.setupCode(), code, 'the code stays the same until it is used');
  assert.equal(fs.statSync(path.join(dir, 'setup-code')).mode & 0o777, 0o600);
  await refused(() => login.createLogin({ code: 'AAAA-AAAA-AAAA-AAAA', username: 'owner', password: PASS }, { ip }), 401, /setup code/);
  await refused(() => login.createLogin({ code, username: 'owner', password: 'short' }, { ip }), 400);
  assert.equal(login.hasLogin(), false);
  const token = await login.createLogin({ code: code.toLowerCase().replace(/-/g, ' '), username: 'Owner', password: PASS }, { ip, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/140' });
  assert.match(token, /^[0-9a-f]{64}$/);
  const saved = loadConfig().login;
  assert.equal(saved.username, 'owner');
  assert.ok(!JSON.stringify(saved).includes(PASS) && !JSON.stringify(saved).includes(token), 'neither the password nor the cookie value is stored');
  assert.equal(saved.sessions[0].device, 'Mac · Chrome');
  assert.equal(fs.existsSync(path.join(dir, 'setup-code')), false, 'the code is gone once used');
  assert.equal(login.setupCode(), null);
  await refused(() => login.createLogin({ code, username: 'thief', password: PASS }, { ip }), 409);
  assert.equal(login.sessionFromCookie(withCookie(token)).username, 'owner');
});

test('only a real session cookie counts', async () => {
  assert.equal(login.sessionFromCookie({ headers: {} }), null);
  assert.equal(login.sessionFromCookie(withCookie('0'.repeat(64))), null);
  assert.equal(login.sessionFromCookie(withCookie('')), null);
  assert.match(login.sessionCookie('abc'), /^muktoos_session=abc; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Strict$/);
});

test('sign in, sign out, sign out everywhere else, 30 days without a visit', async () => {
  const one = await login.signIn({ username: ' OWNER ', password: PASS }, { ip: '198.51.100.1' });
  const two = await login.signIn({ username: 'owner', password: PASS }, { ip: '198.51.100.1' });
  assert.equal(login.sessionCount(), 3);
  login.signOut(login.sessionFromCookie(withCookie(two)));
  assert.equal(login.sessionFromCookie(withCookie(two)), null);
  assert.equal(login.signOutOthers(login.sessionFromCookie(withCookie(one))), 1);
  assert.equal(login.sessionCount(), 1);
  // a browser that has not come back for 31 days is signed out; one that came back 2 hours ago gets its cookie renewed
  const { saveConfig } = await import('../src/config.js');
  const age = (ms) => { const c = structuredClone(loadConfig()); c.login.sessions[0].seen = new Date(Date.now() - ms).toISOString(); saveConfig(c); };
  age(2 * 3_600_000);
  assert.equal(login.sessionFromCookie(withCookie(one)).renew, true);
  assert.equal(login.sessionFromCookie(withCookie(one)).renew, false);
  age(31 * 86_400_000);
  assert.equal(login.sessionFromCookie(withCookie(one)), null);
});

test('a new password needs the current one and signs the other browsers out', async () => {
  const mine = await login.signIn({ username: 'owner', password: PASS }, { ip: '198.51.100.2' });
  const other = await login.signIn({ username: 'owner', password: PASS }, { ip: '198.51.100.2' });
  const session = login.sessionFromCookie(withCookie(mine));
  await refused(() => login.changePassword({ current: 'wrong', password: 'another long password' }, session, { ip: '198.51.100.2' }), 401);
  await refused(() => login.changePassword({ current: PASS, password: 'short' }, session, { ip: '198.51.100.2' }), 400);
  await login.changePassword({ current: PASS, password: 'another long password' }, session, { ip: '198.51.100.2' });
  assert.ok(login.sessionFromCookie(withCookie(mine)));
  assert.equal(login.sessionFromCookie(withCookie(other)), null);
  await refused(() => login.signIn({ username: 'owner', password: PASS }, { ip: '198.51.100.3' }), 401);
  assert.ok(await login.signIn({ username: 'owner', password: 'another long password' }, { ip: '198.51.100.3' }));
});

test('wrong tries: 5 per address, then a wait, even when sent all at once; a right try does not count', async () => {
  const from = '192.0.2.50';
  const five = await Promise.allSettled(Array.from({ length: 8 }, () => login.signIn({ username: 'owner', password: 'wrong wrong wrong' }, { ip: from })));
  assert.deepEqual(five.map((r) => r.reason.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  await refused(() => login.signIn({ username: 'owner', password: 'another long password' }, { ip: from }), 429, /Try again in \d+ minutes/);
  // a wrong username is refused the same way as a wrong password
  await refused(() => login.signIn({ username: 'nobody', password: 'another long password' }, { ip: '192.0.2.51' }), 401, /Wrong username or password/);
  for (let i = 0; i < 6; i++) assert.ok(await login.signIn({ username: 'owner', password: 'another long password' }, { ip: '192.0.2.52' }));
});

test('wrong tries: 20 in total from many addresses, then nobody can try for a while', async () => {
  let refusedAt = null;
  for (let i = 0; i < 30 && refusedAt === null; i++) {
    await login.signIn({ username: 'owner', password: 'wrong wrong wrong' }, { ip: `192.0.2.${100 + i}` }).catch((e) => { if (e.status === 429) refusedAt = i; });
  }
  assert.ok(refusedAt !== null && refusedAt <= 20, `stopped after ${refusedAt} more tries`);
  await refused(() => login.signIn({ username: 'owner', password: 'another long password' }, { ip: '192.0.2.250' }), 429);
});

test('server status: the probe answer becomes numbers, and missing parts stay empty', () => {
  const full = parseProbe('up=1876543.21\nload=0.42\ncpus=4\nmem=8000000 6000000\ndisk=7654321 22345679\n');
  assert.deepEqual(full, { uptime: 1876543.21, load: 0.42, cpus: 4, mem: { total: 8000000 * 1024, used: 2000000 * 1024 }, disk: { total: 30000000 * 1024, used: 7654321 * 1024 } });
  assert.deepEqual(parseProbe('up=\nload=\ncpus=\nmem= \n'), { uptime: null, load: null, cpus: null, mem: null, disk: null });
  assert.deepEqual(parseProbe('Welcome to the server!\nload=1.5\ncpus=2\n'), { uptime: null, load: 1.5, cpus: 2, mem: null, disk: null });
});

test('this machine: memory and swap from what Linux and macOS report, and nothing made up when it is missing', () => {
  const K = 1024, M = 1024 ** 2;
  assert.deepEqual(parseMeminfo('MemTotal:        2000000 kB\nMemFree:          100000 kB\nMemAvailable:     500000 kB\nSwapTotal:       5000000 kB\nSwapFree:        4000000 kB\n'),
    { mem: { total: 2000000 * K, used: 1500000 * K }, swap: { total: 5000000 * K, used: 1000000 * K } });
  assert.deepEqual(parseMeminfo('MemTotal: 2000000 kB\nMemAvailable: 500000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n').swap, null, 'no swap set up');
  assert.deepEqual(parseMeminfo(''), { mem: null, swap: null });
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                    1000.\nPages active:                 90000.\nPages inactive:                3000.\nPages speculative:              500.\nPages wired down:             40000.\n';
  assert.deepEqual(parseVmStat(vm, 8192 * M, 'total = 5120.00M  used = 1024.00M  free = 4096.00M  (encrypted)'),
    { mem: { total: 8192 * M, used: 8192 * M - 4500 * 16384 }, swap: { total: 5120 * M, used: 1024 * M } });
  assert.deepEqual(parseVmStat(vm, 8192 * M, 'total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)').swap, null);
  assert.deepEqual(parseVmStat('', 8192 * M), { mem: null, swap: null });
});

test('this machine: the programs that hold the most memory are named without their arguments, and added up by name', () => {
  const ps = ['  11  512000 node', '  12   1024 sshd', '  13  204800 node', '   2       0 kworker/0:1', '  14 307200 /Applications/Some App.app/Contents/MacOS/Some App Helper (Renderer)', 'junk line', '  15  2048 postgres', '  16  4096 tmux: server'].join('\n');
  const rows = parsePs(ps);
  assert.deepEqual(rows.map((r) => [r.pid, r.name]), [[11, 'node'], [12, 'sshd'], [13, 'node'], [14, 'Some App Helper (Renderer)'], [15, 'postgres'], [16, 'tmux: server']]);
  assert.deepEqual(topMemory(rows, 3), [{ name: 'node', memory: 716800 * 1024, count: 2 }, { name: 'Some App Helper (Renderer)', memory: 307200 * 1024, count: 1 }, { name: 'tmux: server', memory: 4096 * 1024, count: 1 }]);
  assert.deepEqual([parsePs(''), topMemory([])], [[], []]);
});

test('this machine: one answer with everything Home shows', async () => {
  const m = await machineStatus({ fresh: true });
  assert.equal(m.ok, true);
  assert.ok(m.hostname && m.os && m.kernel && m.arch && m.cpus >= 1 && m.load.length === 3 && m.uptime > 0 && !Number.isNaN(Date.parse(m.at)));
  assert.ok(m.mem.total > 0 && m.mem.used > 0 && m.mem.used <= m.mem.total);
  assert.ok(m.disk.total > 0 && m.disk.used >= 0 && m.disk.used <= m.disk.total);
  assert.ok(m.app.node.startsWith('v') && m.app.uptime >= 0 && m.app.memory > 0);
  assert.ok(Array.isArray(m.top) && m.top.every((t) => t.name && !t.name.includes('/') && t.memory > 0 && t.count >= 1));
});
