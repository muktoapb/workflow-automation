import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Pictures of a card are files under the settings folder: use one of our own.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-tasks-test-'));
process.env.APP_CONFIG_DIR = dir;
const { cleanTask, STATUSES, cleanImages, imageKind, taskImages, taskImagePath, taskDir } = await import('../src/tasks.js');
const { outcome, taskPrompt } = await import('../src/taskagent.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(40)]);
const b64 = (buf) => buf.toString('base64');

test('task board: three fixed columns', () => {
  assert.deepEqual(STATUSES, ['todo', 'doing', 'done']);
});

test('task fields are cleaned and checked; only the given keys come back', () => {
  assert.deepEqual(cleanTask({ title: '  Fix   the\ncontact form ' }), { title: 'Fix the contact form' });
  assert.deepEqual(cleanTask({ notes: '  line 1\nline 2  ', site_id: '7' }), { notes: 'line 1\nline 2', site_id: 7 });
  assert.deepEqual(cleanTask({ site_id: '' }), { site_id: null });
  assert.deepEqual(cleanTask({ site_id: null, status: 'doing' }), { site_id: null, status: 'doing' });
  assert.deepEqual(cleanTask({}), {});
  for (const bad of [{ title: '   ' }, { title: 'x'.repeat(201) }, { notes: 'x'.repeat(5001) }, { status: 'archived' }, { status: 'Done' },
    { site_id: 'abc' }, { site_id: 0 }, { site_id: 1.5 }, { site_id: -3 }]) {
    assert.throws(() => cleanTask(bad), (e) => e.status === 400, JSON.stringify(bad).slice(0, 60));
  }
});

test('a picture is told by its bytes, not by its name', () => {
  assert.deepEqual([PNG, JPG, GIF, WEBP].map(imageKind), ['png', 'jpg', 'gif', 'webp']);
  for (const not of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), Buffer.from('<html><script>alert(1)</script></html>'), Buffer.from('PK\x03\x04 a zip'), Buffer.alloc(0)]) assert.equal(imageKind(not), null);
});

test('pictures of a task get safe names with their true ending; anything else is refused', () => {
  const out = cleanImages([{ name: '../../etc/Screen Shot (1).PNG', data: b64(PNG) }, { name: 'really-a-jpeg.png', data: b64(JPG) }, { name: '.hidden', data: b64(GIF) }, { data: b64(WEBP) }]);
  assert.equal(out.length, 4);
  assert.match(out[0].name, /^\d+-1-Screen_Shot_1\.png$/);
  assert.match(out[1].name, /^\d+-2-really-a-jpeg\.jpg$/);
  assert.match(out[2].name, /^\d+-3-picture\.gif$/); // a name that is only a dot-ending has no name of its own
  assert.match(out[3].name, /^\d+-4-picture\.webp$/);
  for (const o of out) assert.ok(taskImagePath(7, o.name), o.name);
  assert.deepEqual(cleanImages(undefined), []);
  for (const bad of [[{ name: 'page.png', data: b64(Buffer.from('<html></html>')) }], [{ name: 'empty.png', data: '' }], [{ name: 'huge.png', data: b64(Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)])) }],
    Array.from({ length: 11 }, () => ({ name: 'a.png', data: b64(PNG) })), 'not a list']) {
    assert.throws(() => cleanImages(bad), (e) => e.status === 400);
  }
  assert.throws(() => cleanImages([{ name: 'a.png', data: b64(PNG) }], 10), /10 pictures at most/);
});

test('only a card\'s own pictures can be asked for', () => {
  for (const bad of ['../config.json', '..', '.state.json', 'a/b.png', 'notes.txt', 'x.svg', 'x.png/..', '']) assert.equal(taskImagePath(7, bad), null, bad);
  assert.equal(taskImagePath(7, '1700000000000-1-shot.png'), path.join(taskDir(7), '1700000000000-1-shot.png'));
  assert.ok(taskDir(7).startsWith(dir) && taskDir('7/../../x') === path.join(dir, 'tasks', 'NaN'));
  fs.mkdirSync(taskDir(7), { recursive: true });
  for (const n of ['2-b.png', '1-a.jpg', 'stray.txt', '.part']) fs.writeFileSync(path.join(taskDir(7), n), 'x');
  assert.deepEqual(taskImages(7), ['1-a.jpg', '2-b.png']);
  assert.deepEqual(taskImages(8), []);
});

test('the AI is given the card as its request and told how to end', () => {
  const p = taskPrompt({ id: 12, title: 'Fix the contact form', notes: 'It sends no mail since Monday.' });
  assert.match(p, /^Task #12 from the user's task board: Fix the contact form\n\nIt sends no mail since Monday\.\n\n/);
  assert.match(p, /call final_report/);
  assert.ok(!taskPrompt({ id: 1, title: 'T', notes: '' }).includes('\n\n\n'));
});

test('a card follows its chat: working, waiting for the user, replied, done, failed', () => {
  const s = (status, report = null) => ({ status, report });
  assert.deepEqual(outcome(s('working')), { agent: 'working' });
  assert.deepEqual(outcome(s('done', '## Done\nChanged the form.')), { agent: 'done', result: '## Done\nChanged the form.' });
  assert.equal(outcome(s('awaiting_approval'), { role: 'assistant', content: 'Here is my plan' }).agent, 'waiting');
  assert.match(outcome(s('awaiting_confirmation')).result, /asks for your OK/);
  assert.deepEqual(outcome(s('idle'), { role: 'assistant', content: 'Which form do you mean?' }), { agent: 'replied', result: 'Which form do you mean?' });
  assert.deepEqual(outcome(s('idle'), { role: 'error', content: 'Claude CLI is not logged in.' }), { agent: 'failed', result: 'Claude CLI is not logged in.' });
  assert.equal(outcome(s('idle')).agent, 'failed');
});
