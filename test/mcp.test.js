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
const { tokenOk, newToken, hasToken, limiter, taskView, setMcp, mcpState } = await import('../src/mcp.js');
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

test('a token is 32 random bytes, only its fingerprint is kept, and a new one replaces the old at once', () => {
  const first = newToken();
  assert.equal(Buffer.from(first, 'base64url').length, 32);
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
