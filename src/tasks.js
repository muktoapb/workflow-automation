// The task board: cards in three fixed columns (To do, Doing, Done), in the order the user arranged them.
// A card can point at a project and carry pictures. Nothing here starts work by itself: giving a card to the AI
// is taskagent.js, and only after the user approved the card.
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { CONFIG_DIR } from './config.js';

export const STATUSES = ['todo', 'doing', 'done'];
const bad = (message) => { throw Object.assign(new Error(message), { status: 400 }); };

// The fields of a card as the user (or a tool) gave them. Only the keys that are present are returned.
export function cleanTask(input = {}) {
  const out = {};
  if (input.title !== undefined) {
    out.title = String(input.title).replace(/\s+/g, ' ').trim();
    if (!out.title) bad('A task needs a title');
    if (out.title.length > 200) bad('Title is too long (200 characters at most)');
  }
  if (input.notes !== undefined) {
    out.notes = String(input.notes ?? '').trim();
    if (out.notes.length > 5000) bad('Notes are too long (5000 characters at most)');
  }
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) bad(`status must be one of: ${STATUSES.join(', ')}`);
    out.status = input.status;
  }
  if (input.site_id !== undefined) {
    out.site_id = input.site_id === null || input.site_id === '' ? null : Number(input.site_id);
    if (out.site_id !== null && !(Number.isInteger(out.site_id) && out.site_id > 0)) bad('site_id must be a project id');
  }
  return out;
}

// A card may only point at a project that exists; the database's foreign key is the check.
const projectMustExist = (e) => { throw e.code === '23503' ? Object.assign(new Error('That project does not exist'), { status: 400 }) : e; };

// ---- pictures: files in a folder of the card's own, in the settings folder of this MuktoOS; they go when the card goes
const MAX_IMAGES = 10, MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const taskDir = (id) => path.join(CONFIG_DIR, 'tasks', String(Number(id)));
const imageName = (name) => /^[\w-][\w.-]*\.(png|jpg|gif|webp)$/.test(String(name));

// What the bytes are, whatever the file is called: only real pictures are kept.
export function imageKind(buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 6 && /^GIF8[79]a/.test(buf.toString('latin1', 0, 6))) return 'gif';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// Pictures as the browser sent them ({ name, data: base64 }) → [{ name, buf }] with names safe to keep on disk.
export function cleanImages(files, have = 0) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) bad('files must be a list of pictures');
  if (have + files.length > MAX_IMAGES) bad(`A task can have ${MAX_IMAGES} pictures at most`);
  const stamp = Date.now();
  return files.map((f, i) => {
    const label = path.basename(String(f?.name || 'picture').replace(/\\/g, '/')).slice(0, 120) || 'picture';
    const buf = Buffer.from(String(f?.data || ''), 'base64');
    if (!buf.length) bad(`${label} is empty`);
    if (buf.length > MAX_IMAGE_BYTES) bad(`${label} is over 10 MB`);
    const kind = imageKind(buf);
    if (!kind) bad(`${label} is not a picture (PNG, JPG, GIF or WebP)`);
    const base = label.replace(/\.[^.]*$/, '').replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '').slice(-60) || 'picture';
    return { name: `${stamp}-${i + 1}-${base}.${kind}`, buf };
  });
}

// The names of a card's pictures, oldest first.
export function taskImages(id) {
  try { return fs.readdirSync(taskDir(id)).filter(imageName).sort(); } catch { return []; }
}
export const taskImagePath = (id, name) => (imageName(name) ? path.join(taskDir(id), name) : null);
function saveImages(id, images) {
  if (!images.length) return;
  fs.mkdirSync(taskDir(id), { recursive: true, mode: 0o700 });
  for (const im of images) fs.writeFileSync(path.join(taskDir(id), im.name), im.buf, { mode: 0o600 });
}
const dropImages = (id) => fs.rmSync(taskDir(id), { recursive: true, force: true });

export async function addTaskImages(id, files) {
  await need(id);
  saveImages(id, cleanImages(files, taskImages(id).length));
  return one(id);
}
export async function removeTaskImage(id, name) {
  await need(id);
  const file = taskImagePath(id, name);
  if (!file || !fs.existsSync(file)) throw Object.assign(new Error('Picture not found'), { status: 404 });
  fs.rmSync(file);
  return one(id);
}

// With the card: its project's name and where that project can be worked on, and the AI of its chat.
const SELECT = `SELECT t.*, s.domain, coalesce(s.hostname, '') <> '' AS has_server, coalesce(s.local_path, '') <> '' AS has_folder,
  a.engine AS ai_engine, a.model AS ai_model, a.access AS ai_access
  FROM tasks t LEFT JOIN sites s ON s.id = t.site_id LEFT JOIN ai_sessions a ON a.id = t.session_id`;
const shown = (row) => (row ? { ...row, images: taskImages(row.id) } : null);
const one = async (id) => shown((await q(`${SELECT} WHERE t.id=$1`, [id])).rows[0]);
async function need(id) {
  const task = Number.isInteger(id) ? await one(id) : null;
  if (!task) throw Object.assign(new Error('Task not found'), { status: 404 });
  return task;
}
export const getTask = need;

export async function listTasks() {
  return (await q(`${SELECT} ORDER BY array_position($1::text[], t.status), t.position, t.id`, [STATUSES])).rows.map(shown);
}

// A new card goes to the bottom of its column. `files`: pictures to keep with it.
export async function addTask({ files, ...input } = {}, by) {
  const t = cleanTask({ notes: '', status: 'todo', site_id: null, ...input });
  if (!t.title) bad('A task needs a title');
  const images = cleanImages(files); // checked before the card exists, so a bad picture leaves nothing behind
  const { rows: [row] } = await q(
    `INSERT INTO tasks (title, notes, status, site_id, created_by, position)
     VALUES ($1,$2,$3,$4,$5, (SELECT COALESCE(MAX(position), -1) + 1 FROM tasks WHERE status=$3)) RETURNING id`,
    [t.title, t.notes, t.status, t.site_id, by || null]).catch(projectMustExist);
  saveImages(row.id, images);
  return one(row.id);
}

export async function updateTask(id, input) {
  const task = await need(id);
  const { status, ...t } = cleanTask(input); // a card changes column through moveTask, which also keeps the order
  if (t.site_id !== undefined && t.site_id !== task.site_id && task.session_id) {
    throw Object.assign(new Error('The AI already has this task for its project: the project cannot be changed any more. Add a new task for another project.'), { status: 409 });
  }
  const keys = Object.keys(t);
  if (keys.length) await q(`UPDATE tasks SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(', ')}, updated_at=now() WHERE id=$1`, [id, ...keys.map((k) => t[k])]).catch(projectMustExist);
  return one(id);
}

// Put a card into a column at a place (0 = top; past the end = bottom) and renumber that column, in one statement.
export async function moveTask(id, status, index = 1e9) {
  await need(id);
  ({ status } = cleanTask({ status }));
  const at = Math.max(0, Math.min(1e9, Math.trunc(Number(index)) || 0));
  await q(
    `WITH others AS (SELECT id, row_number() OVER (ORDER BY position, id) - 1 AS rn FROM tasks WHERE status=$2 AND id<>$1),
          placed AS (SELECT id, CASE WHEN rn >= $3 THEN rn + 1 ELSE rn END AS pos FROM others
                     UNION ALL SELECT $1::int, LEAST($3::bigint, (SELECT count(*) FROM others)))
     UPDATE tasks t SET position = p.pos, status = $2, updated_at = CASE WHEN t.id = $1 THEN now() ELSE t.updated_at END
     FROM placed p WHERE t.id = p.id`, [id, status, at]);
  return one(id);
}

// The card goes, and its pictures with it. Its chat with the AI stays in AI chats.
export async function removeTask(id) {
  const task = await need(id);
  if (task.agent === 'working') throw Object.assign(new Error('The AI is still working on this task. Stop it in the chat first.'), { status: 409 });
  await q('DELETE FROM tasks WHERE id=$1', [id]);
  dropImages(id);
}

// Empties the Done column (not a card the AI is working on). Returns how many cards went.
export async function clearDone() {
  const { rows } = await q("DELETE FROM tasks WHERE status='done' AND agent <> 'working' RETURNING id");
  for (const r of rows) dropImages(r.id);
  return rows.length;
}
