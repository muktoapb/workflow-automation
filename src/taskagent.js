// Giving a card of the task board to the AI.
//
// "Approve" on a card starts an AI chat on the card's project, with the card (title, notes, pictures) as the request.
// From then on the card follows that chat: whenever the AI's turn ends, what it said is written on the card.
//   working  the AI is on it
//   waiting  the AI stopped for the user: a plan to approve, or an OK it asked for
//   replied  the AI ended its turn with a message but no final report (a question, or it could not finish)
//   done     the AI called final_report: the report is the card's result and the card moves to Done
//   failed   the turn ended in an error, or it was stopped
// Follow-up talk happens in the chat; a finished card stays finished and only a new final report changes its result.
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { loadConfig } from './config.js';
import { aiBus } from './ai/events.js';
import { createSession, deleteSession, setChatOptions, saveFiles, send, isWorking } from './ai/manager.js';
import { getTask, moveTask, taskDir, taskImages } from './tasks.js';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// The request the AI gets. The card's text is the user's own.
export function taskPrompt(task) {
  return `Task #${task.id} from the user's task board: ${task.title}${task.notes ? `\n\n${task.notes}` : ''}

When the task is finished, call final_report with a short report for the user in Markdown: what you changed and where, how you checked that it works, and anything they should look at. The report is shown on the task's card.
If you cannot finish the task, or you need something from the user first, say so in a normal message instead and stop: do not call final_report for unfinished work.`;
}

// Where a card stands, from its chat. `last`: the chat's last message from the AI or the last error, if any.
export function outcome(session, last) {
  if (session.status === 'done') return { agent: 'done', result: session.report || last?.content || 'Finished.' };
  if (session.status === 'working') return { agent: 'working' };
  if (session.status === 'awaiting_approval') return { agent: 'waiting', result: 'The AI made a plan and waits for your approval. Open the chat to read it and approve.' };
  if (session.status === 'awaiting_confirmation') return { agent: 'waiting', result: 'The AI asks for your OK before it goes on. Open the chat to answer.' };
  if (last?.role === 'error') return { agent: 'failed', result: last.content || 'The AI stopped with an error.' };
  if (last?.role === 'assistant' && last.content) return { agent: 'replied', result: last.content };
  return { agent: 'failed', result: 'The AI stopped without saying anything. Open the chat to see what happened.' };
}

const defaultWorkspace = (site) => (site.hostname ? 'server' : 'mac');

// Approve a card: the AI starts on it. `local`: the request comes from the owner at this MuktoOS itself (not a linked
// phone); only then may the AI get Full access, the same rule as in a chat.
export async function approveTask(id, { engine, model, workspace, access } = {}, by, { local = false } = {}) {
  const task = await getTask(id);
  if (!task.site_id) fail(400, 'Choose a project for this task first: the AI works on a project.');
  if (task.agent === 'working') fail(409, 'The AI is already working on this task.');
  if (task.agent === 'done') fail(409, 'The AI has finished this task. Go on in its chat, or add a new task.');
  if (access !== undefined && !['ask', 'full'].includes(access)) fail(400, 'access must be ask or full');
  if (access === 'full' && !local) fail(403, 'Full access can only be given at the Mac itself.');
  let session = task.session_id ? (await q('SELECT * FROM ai_sessions WHERE id=$1', [task.session_id])).rows[0] : null;
  if (session && isWorking(session.id)) fail(409, 'The AI is already working on this task.');
  if (session && ['waiting', 'replied'].includes(task.agent)) fail(409, 'The AI is waiting for you in the chat of this task.');
  const { rows: [site] } = await q('SELECT * FROM sites WHERE id=$1', [task.site_id]);
  const fresh = !session;
  if (fresh) session = await createSession({ siteId: task.site_id, kind: 'task', startedBy: by, workspace: workspace || defaultWorkspace(site), engine: engine || loadConfig().aiEngine, model });
  try {
    // What was chosen at Approve. A chat that exists already ("Try again") can go on with another AI or model.
    await setChatOptions(session.id, fresh ? { access } : { engine, model, access }, by);
    // The AI gets copies of the pictures in its chat's own folder, like files attached to a message.
    const files = saveFiles(session.id, taskImages(id).map((name) => ({ name: name.replace(/^\d+-\d+-/, ''), type: `image/${path.extname(name).slice(1)}`, data: fs.readFileSync(path.join(taskDir(id), name)).toString('base64') })));
    await q(`UPDATE tasks SET session_id=$2, agent='working', result='', approved_by=$3, approved_at=now(), finished_at=NULL, updated_at=now() WHERE id=$1`, [id, session.id, by || null]);
    await send(session.id, taskPrompt(task), { startedBy: by, files });
  } catch (e) { // nothing started: the card is as it was, and a chat made for it is not left behind
    await q('UPDATE tasks SET session_id=$2, agent=$3, result=$4, approved_by=$5, approved_at=$6, finished_at=$7 WHERE id=$1',
      [id, fresh ? null : task.session_id, task.agent, task.result, task.approved_by, task.approved_at, task.finished_at]);
    if (fresh) await deleteSession(session.id).catch(() => {});
    throw e;
  }
  if (task.status === 'todo') await moveTask(id, 'doing');
  return getTask(id);
}

// Bring the card of this chat (if it has one) in line with the chat. True when the card changed.
export async function followSession(session) {
  const { rows: [task] } = await q('SELECT * FROM tasks WHERE session_id=$1 ORDER BY id LIMIT 1', [session.id]);
  if (!task) return false;
  const last = ['done', 'working'].includes(session.status) ? null
    : (await q(`SELECT role, content FROM ai_messages WHERE session_id=$1 AND role IN ('assistant','error') ORDER BY id DESC LIMIT 1`, [session.id])).rows[0];
  const o = outcome(session, last);
  if (o.result !== undefined) o.result = o.result.slice(0, 20_000);
  if (task.agent === 'done' && (o.agent !== 'done' || o.result === task.result)) return false; // finished stays finished
  if (o.agent === task.agent && (o.result === undefined || o.result === task.result)) return false;
  if (o.agent === 'working') await q(`UPDATE tasks SET agent='working', updated_at=now() WHERE id=$1`, [task.id]);
  else await q(`UPDATE tasks SET agent=$2, result=$3, finished_at=CASE WHEN $2='done' THEN now() ELSE finished_at END, updated_at=now() WHERE id=$1`, [task.id, o.agent, o.result]);
  if (o.agent === 'done' && task.status !== 'done') await moveTask(task.id, 'done', 0); // on top of Done: the newest result first
  return true;
}

// Follow every chat from now on. `changed` is called when a card changed (to tell the open pages).
export function watchTasks(changed) {
  aiBus.on('ai', (ev) => {
    if (ev.session) followSession(ev.session).then((did) => { if (did) changed(); }).catch((e) => console.error('[tasks]', e.message));
  });
}

// At start: a card whose AI was cut off by a restart must not say "working" for ever. Returns how many were set right.
export async function reconcileTasks() {
  const { rows } = await q(`SELECT t.id, s.status, s.id AS session_id FROM tasks t LEFT JOIN ai_sessions s ON s.id = t.session_id WHERE t.agent='working'`);
  let n = 0;
  for (const r of rows) {
    if (r.session_id && isWorking(r.session_id)) continue;
    if (r.session_id && !['idle', 'working'].includes(r.status)) { // the chat got further than the card: take its word
      const { rows: [s] } = await q('SELECT * FROM ai_sessions WHERE id=$1', [r.session_id]);
      if (await followSession(s)) n++;
      continue;
    }
    await q(`UPDATE tasks SET agent='failed', result=$2, updated_at=now() WHERE id=$1`,
      [r.id, 'MuktoOS was restarted while the AI was working on this task. Press "Try again" to let it go on.']);
    n++;
  }
  return n;
}
