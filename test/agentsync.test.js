import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Merging writes its scratch files under the settings folder: use one of our own.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-agentsync-test-'));
process.env.APP_CONFIG_DIR = dir;
const { kindOf, userPart, compose, untouched, mergeFile, parseTarget, okRel } = await import('../src/agentsync.js');
const { AUTO_START, AUTO_END, YOURS, NOTES_TEMPLATE } = await import('../src/agentdir.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const agents = (block, notes = NOTES_TEMPLATE) => `# shop.example.test\n\n${AUTO_START}\n${block}\n${AUTO_END}${notes}`;
const env = (managed, yours) => `# Access\n${managed}\n\n${YOURS}\n${yours}`;
const LOG = '# Work log: shop.example.test\n\nEvery agent adds an entry here. Newest at the bottom.\n';

test('only AGENTS.md and .env in a project folder have a part of their own', () => {
  assert.equal(kindOf('shop.example.test/AGENTS.md'), 'agents');
  assert.equal(kindOf('shop.example.test/.env'), 'env');
  assert.equal(kindOf('shop.example.test/WORKLOG.md'), 'plain');
  assert.equal(kindOf('shop.example.test/sub/AGENTS.md'), 'plain');
});

test('the MuktoOS block of AGENTS.md stays out of the synced text and comes back per side', () => {
  const mac = agents('_Refreshed 2026-12-06 14:57._\n- Code on this Mac: /Users/x/shop', '\n\n## Notes\nThe client is Rima.\n');
  const part = userPart('agents', mac);
  assert.ok(!part.includes('Code on this Mac') && part.includes('The client is Rima.'));
  assert.equal(compose('agents', mac, part), mac);
  assert.equal(userPart('agents', '# no markers here\n'), null);
  assert.equal(compose('agents', mac, '# markers lost\n'), null);
});

test('two copies whose own blocks differ but whose notes are the same need no write', () => {
  const mac = agents('_Refreshed 2026-12-06 14:57._\n## Recent MuktoOS activity\n- run check: ok');
  const server = agents('_Refreshed 2026-12-06 06:57._');
  const m = mergeFile('shop.example.test/AGENTS.md', mac, server, null);
  assert.equal(m.local, mac);
  assert.equal(m.remote, server);
});

test('first sync: notes written on one side reach an untouched other side, which keeps its own block', () => {
  const mac = agents('MAC BLOCK', '\n\n## Notes\nDo not touch the checkout plugin.\n');
  const server = agents('SERVER BLOCK');
  const m = mergeFile('shop.example.test/AGENTS.md', mac, server, null);
  assert.equal(m.local, mac);
  assert.equal(m.remote, agents('SERVER BLOCK', '\n\n## Notes\nDo not touch the checkout plugin.\n'));
  assert.ok(untouched('shop.example.test/AGENTS.md', 'agents', userPart('agents', server)));
});

test('later: a line added on one side and a line removed on the other both arrive', () => {
  const notes = (...lines) => `\n\n## Notes\n${lines.join('\n')}\n`;
  const before = userPart('agents', agents('X', notes('one', 'two', 'three', 'four', 'five')));
  const mac = agents('MAC', notes('one', 'two', 'three', 'four', 'five', 'six from the Mac'));
  const server = agents('SERVER', notes('two', 'three', 'four', 'five'));
  const m = mergeFile('shop.example.test/AGENTS.md', mac, server, before);
  assert.equal(m.local, agents('MAC', notes('two', 'three', 'four', 'five', 'six from the Mac')));
  assert.equal(m.remote, agents('SERVER', notes('two', 'three', 'four', 'five', 'six from the Mac')));
});

test('the same line changed on both sides: both versions are kept, nothing is lost', () => {
  const before = 'Phone: none\n';
  const m = mergeFile('shop.example.test/notes.md', 'Phone: 111\n', 'Phone: 222\n', before);
  assert.ok(m.merged.includes('Phone: 111') && m.merged.includes('Phone: 222'));
  assert.equal(m.local, m.remote);
});

test('.env: your own lines travel, the keys MuktoOS manages stay per side', () => {
  const mac = env('SSH_HOST=10.0.0.1\nMAC_CODE_FOLDER=/Users/x/shop', 'WP_ADMIN_USER=rima\nWP_ADMIN_PASSWORD=not-a-real-one\n');
  const server = env('SSH_HOST=10.0.0.1', 'WP_ADMIN_USER=\nWP_ADMIN_PASSWORD=\n');
  const m = mergeFile('shop.example.test/.env', mac, server, null);
  assert.equal(m.local, mac);
  assert.equal(m.remote, env('SSH_HOST=10.0.0.1', 'WP_ADMIN_USER=rima\nWP_ADMIN_PASSWORD=not-a-real-one\n'));
  // later each side adds a line of its own
  const m2 = mergeFile('shop.example.test/.env', `${mac}PANEL_USER=a\n`, `${m.remote}API_NOTE=b\n`, m.merged);
  for (const side of [m2.local, m2.remote]) assert.ok(side.includes('PANEL_USER=a') && side.includes('API_NOTE=b') && side.includes('WP_ADMIN_USER=rima'));
  assert.ok(m2.local.includes('MAC_CODE_FOLDER') && !m2.remote.includes('MAC_CODE_FOLDER'));
  assert.equal(mergeFile('shop.example.test/.env', 'A=1\n', server, null).hold, 'waiting for MuktoOS to write its part');
});

test('work log: entries from both sides are all kept, once, also on the first sync', () => {
  const a = '## 2026-12-01 10:00 · Claude\nFixed the form.\n', b = '## 2026-12-02 09:00 · MuktoOS\nrun update: ok\n', c = '## 2026-12-03 08:00 · Codex\nCleared the cache.\n';
  const count = (text, needle) => text.split(needle).length - 1;
  // first sync, the server's log still empty
  let m = mergeFile('shop.example.test/WORKLOG.md', `${LOG}\n${a}`, LOG, null);
  assert.equal(m.remote, `${LOG}\n${a}`);
  // first sync, both already have entries
  m = mergeFile('shop.example.test/WORKLOG.md', `${LOG}\n${a}`, `${LOG}\n${b}`, null);
  assert.equal(m.local, m.remote);
  assert.equal(count(m.merged, '# Work log:'), 1);
  assert.ok(m.merged.includes(a) && m.merged.includes(b));
  // later, one new entry on each side
  const shared = m.merged;
  m = mergeFile('shop.example.test/WORKLOG.md', `${shared}\n${c}`, `${shared}\n## 2026-12-04 07:00 · Gemini\nChecked the backups.\n`, shared);
  for (const part of [a, b, c, 'Checked the backups.']) assert.equal(count(m.merged, part), 1);
});

test('the other MuktoOS is written as an SSH login, with an optional folder', () => {
  assert.deepEqual(parseTarget(' muktoos@my-server '), { username: 'muktoos', hostname: 'my-server', dir: 'MuktoOS Projects' });
  assert.deepEqual(parseTarget('me@host.example.test:~/agents/all'), { username: 'me', hostname: 'host.example.test', dir: 'agents/all' });
  for (const bad of ['', 'my-server', 'user@', '@host', 'a b@host', 'user@ho st']) assert.equal(parseTarget(bad), null);
});

test('file paths that could leave the folder or are not ours to sync are refused', () => {
  for (const ok of ['a.example.test/AGENTS.md', 'a.example.test/notes/my file.md', 'a.example.test/.env']) assert.ok(okRel(ok), ok);
  for (const bad of ['loose-file.md', '../x/y', 'a/../../etc/passwd', '/etc/passwd', 'a/b\tc', 'a/b\nc', 'a/.git/config', 'a/node_modules/x/y.js',
    'a/.DS_Store', 'a/.muktoos-sync-123', 'a//b', 'a/b/', 'a/./b', 'a\\b/c']) assert.ok(!okRel(bad), bad);
});
