import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The token's fingerprint lives in the settings file: use a settings folder of our own.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-mcp-test-'));
process.env.APP_CONFIG_DIR = dir;
delete process.env.MCP_API_TOKEN;
const { tokenOk, newToken, hasToken, limiter, taskView, setMcp, mcpState, authProblem, callerOf } = await import('../src/mcp.js');
const { servedAt } = await import('../src/remote.js');
const { loadConfig } = await import('../src/config.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the MCP server is off until it is switched on, and cannot be switched on without a token', async () => {
  assert.deepEqual([mcpState().enabled, mcpState().listening, mcpState().hasToken, mcpState().access, mcpState().port], [false, false, false, 'ask', 8787]);
  assert.equal(tokenOk('anything'), false);
  await assert.rejects(setMcp({ enabled: true }), { status: 400, message: 'Make a token first' });
  await assert.rejects(setMcp({ port: 80 }), { status: 400 });
  await assert.rejects(setMcp({ port: 8787.5 }), { status: 400 });
  await assert.rejects(setMcp({ access: 'read' }), { status: 400 });
  assert.equal(loadConfig().mcp.enabled, false);
});

test('a token is 32 random bytes as 64 plain characters, only its fingerprint is kept, and a new one replaces the old at once', () => {
  const first = newToken();
  assert.match(first, /^[0-9a-f]{64}$/); // one "word": nothing a selection or another program's field would cut at
  const saved = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.ok(!saved.includes(first), 'the token itself is not in the settings file');
  assert.equal(loadConfig().mcp.tokenHash, crypto.createHash('sha256').update(first).digest('hex'));
  assert.equal(hasToken(), true);
  assert.equal(tokenOk(first), true);
  for (const wrong of [`${first}x`, first.slice(0, -1), first.toUpperCase(), '', undefined, null, 42]) assert.equal(tokenOk(wrong), false);
  const second = newToken();
  assert.notEqual(second, first);
  assert.deepEqual([tokenOk(first), tokenOk(second)], [false, true]);
});

test('a token from the environment takes the place of the one made in Settings', () => {
  const made = newToken();
  process.env.MCP_API_TOKEN = 'from-the-environment-0123456789abcdef';
  try {
    assert.deepEqual([tokenOk('from-the-environment-0123456789abcdef'), tokenOk(made), mcpState().tokenFromEnv], [true, false, true]);
    assert.throws(() => newToken(), { status: 409 });
  } finally { delete process.env.MCP_API_TOKEN; }
  assert.equal(tokenOk(made), true);
});

test('a refused request is told what is wrong with its header, in words that never hold the token', () => {
  const token = newToken(), older = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
  const why = (authorization, more = {}) => authProblem({ ...(authorization === undefined ? {} : { authorization }), ...more });
  for (const good of [`Bearer ${token}`, `bearer ${token}`, `BEARER   ${token}`, `  Bearer ${token}  `]) assert.equal(why(good), '');
  assert.equal(why(undefined), 'there is no Authorization header');
  assert.equal(why(undefined, { 'x-api-key': token }), 'there is no Authorization header (the request carries "x-api-key" instead)');
  assert.equal(why(token), 'the Authorization header is not "Bearer <token>" (it is one word: "Bearer" and a space must come before the token)');
  assert.equal(why(`Basic ${token}`), 'the Authorization header is not "Bearer <token>" (it starts with "basic")');
  assert.equal(why(`Mystery ${token}`), 'the Authorization header is not "Bearer <token>"');
  assert.equal(why(`Bearer Bearer ${token}`), 'the Authorization header has more than one word after "Bearer" ("Bearer" is there twice)');
  assert.equal(why(`Bearer ${older}`), 'the Bearer token (64 characters, 0-9 and a-f) is not the current token: it may be an older one, replaced by "Make a new token"');
  assert.equal(why(`Bearer ${token.slice(0, 38)}`), 'the Bearer token (38 characters, 0-9 and a-f) is not the current token: a token made in Settings has 64 characters, 0-9 and a-f');
  assert.equal(why('Bearer Short'), 'the Bearer token (5 characters, letters and digits) is not the current token: a token made in Settings has 64 characters, 0-9 and a-f');
  assert.equal(why('Bearer ab_cd-ef'), 'the Bearer token (8 characters, letters, digits, "-" or "_") is not the current token: a token made in Settings has 64 characters, 0-9 and a-f');
  assert.equal(why('Bearer vault:0123456789abcdef0123456789abcdef'), 'the Bearer value (38 characters) is a placeholder ("vault:…"), not a token: the program that sent the request did not put the real token in its place');
  assert.equal(why('Bearer ab+cd/ef=='), 'the Bearer token (10 characters, with other signs) is not the current token: a token made in Settings has 64 characters, 0-9 and a-f');
  for (const said of [why(`Bearer ${older}`), why(token), why(`Basic ${token}`), why(`Mystery ${token}`), why(`Bearer Bearer ${token}`), why(undefined, { 'x-api-key': token })]) {
    assert.ok(!said.includes(token) && !said.includes(token.slice(0, 8)) && !said.includes(older.slice(-8)), 'no part of a token in the words');
  }
});

test('the caller is the address on the wire; only what this machine itself hands over (Tailscale Serve) may name another', () => {
  const req = (remoteAddress, localAddress, forwarded) => ({ socket: { remoteAddress, localAddress }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } });
  assert.equal(callerOf(req('100.64.0.9', '100.64.0.1')), '100.64.0.9');
  assert.equal(callerOf(req('100.64.0.9', '100.64.0.1', '100.64.0.77')), '100.64.0.9', 'another device cannot name a caller');
  assert.equal(callerOf(req('100.64.0.1', '100.64.0.1', '100.64.0.77')), '100.64.0.77');
  assert.equal(callerOf(req('100.64.0.1', '100.64.0.1', '203.0.113.5, 100.64.0.77')), '100.64.0.77', 'the last name is the one the nearest proxy wrote');
  assert.equal(callerOf(req('100.64.0.1', '100.64.0.1', 'fd7a:115c:a1e0::77')), 'fd7a:115c:a1e0::77');
  for (const junk of [undefined, '', 'not an address', '100.64.0.77\n[mcp] made up']) assert.equal(callerOf(req('100.64.0.1', '100.64.0.1', junk)), '100.64.0.1');
  assert.equal(callerOf(req(undefined, undefined, '100.64.0.77')), '');
});

test('the https address is the one Tailscale Serve carries for the MCP address, and Funnel on it is told', () => {
  const status = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 8080: { HTTP: true } },
    Web: { 'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4517' }, '/mcp': { Proxy: 'http://100.64.0.1:8787/mcp' } } },
      'box.example.ts.net:8443': { Handlers: { '/': { Proxy: 'http://100.64.0.1:8797/mcp/' } } },
      'box.example.ts.net:8080': { Handlers: { '/': { Proxy: 'http://100.64.0.1:8807/mcp' } } } } };
  assert.deepEqual(servedAt(status, 'http://100.64.0.1:8787/mcp'), { url: 'https://box.example.ts.net/mcp', open: false });
  assert.deepEqual(servedAt(status, 'http://100.64.0.1:8797/mcp'), { url: 'https://box.example.ts.net:8443', open: false });
  assert.deepEqual(servedAt(status, 'http://100.64.0.1:8807/mcp'), { url: '', open: false }, 'plain http through Serve is not an https address');
  assert.deepEqual(servedAt(status, 'http://100.64.0.1:9999/mcp'), { url: '', open: false });
  assert.deepEqual(servedAt({ ...status, AllowFunnel: { 'box.example.ts.net:443': true } }, 'http://100.64.0.1:8787/mcp'), { url: 'https://box.example.ts.net/mcp', open: true });
  for (const nothing of [{}, null, undefined, { Web: {} }]) assert.deepEqual(servedAt(nothing, 'http://100.64.0.1:8787/mcp'), { url: '', open: false });
});

test('the limiter lets `max` hits through per window and per caller, then says how long to wait', () => {
  const l = limiter(3, 60_000);
  for (let i = 0; i < 3; i++) { assert.equal(l.wait('a', 1000 + i), 0); l.hit('a', 1000 + i); }
  assert.equal(l.wait('a', 1500), 60); // 59.5 s left, rounded up
  assert.equal(l.wait('b', 1500), 0);  // another caller is not held back
  assert.equal(l.wait('a', 61_000), 0); // the window is over
  l.hit('a', 61_000);
  assert.equal(l.wait('a', 61_001), 0);
});

test('what an agent sees of a task: the board\'s own words, long details cut in a list, the result only in full', () => {
  const row = { id: 7, title: 'Fix the form', notes: 'x'.repeat(400), status: 'doing', site_id: 3, domain: 'shop.example.test', images: ['a.png'], agent: '', ai_engine: null, ai_model: null,
    result: '', created_by: 'MCP agent', created_at: 1, updated_at: 2, approved_by: null, approved_at: null, finished_at: null, session_id: null, position: 0 };
  const brief = taskView(row), full = taskView({ ...row, agent: 'done', ai_engine: 'claude', ai_model: 'opus', result: 'All done.' }, true);
  assert.deepEqual([brief.column, brief.project, brief.project_id, brief.pictures, brief.ai, brief.has_result, brief.details.length, 'result' in brief], ['doing', 'shop.example.test', 3, 1, 'not approved', false, 301, false]);
  assert.deepEqual([full.ai, full.ai_provider, full.ai_model, full.result, full.details.length], ['done', 'claude', 'opus', 'All done.', 400]);
  assert.ok(!('session_id' in full) && !('position' in full), 'nothing of the app\'s inner bookkeeping');
});
