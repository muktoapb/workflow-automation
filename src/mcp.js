// MCP server: the task board as tools for an AI agent of the user's own, on their Tailscale network.
//
// It is a listener of its own, bound to this machine's Tailscale address only: not to the public or the LAN address,
// and not part of the web page. Every request to /mcp carries "Authorization: Bearer <token>"; MuktoOS keeps only the
// token's fingerprint. Stateless Streamable HTTP with plain JSON answers (the official MCP SDK): each POST stands on
// its own, there is no session to keep.
//
// The tools are the board's own functions (tasks.js, taskagent.js). Nothing else of MuktoOS is reachable from here:
// no files, no commands, no settings.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig, updateConfig } from './config.js';
import { q } from './db.js';
import { HOSTED } from './login.js';
import { tailscaleStatus } from './remote.js';
import { STATUSES, listTasks, getTask, addTask, updateTask, moveTask, removeTask } from './tasks.js';
import { approveTask } from './taskagent.js';
import { modelChoices } from './ai/manager.js';

const BY = 'MCP agent'; // who made or approved a card, as the board shows it
const VERSION = '1.0.0';
const MAX_BODY = '256kb';
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// ---- the token: 32 random bytes written as 64 characters of 0-9 and a-f (no "-" or "_": a selection by hand or
// another program's field cannot cut such a word short), shown to the owner once; only its SHA-256 is kept
const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
const envToken = () => process.env.MCP_API_TOKEN || '';
export const hasToken = (cfg = loadConfig()) => !!(envToken() || cfg.mcp.tokenHash);
export function tokenOk(given, cfg = loadConfig()) {
  const want = envToken() ? sha(envToken()) : /^[0-9a-f]{64}$/.test(cfg.mcp.tokenHash) ? Buffer.from(cfg.mcp.tokenHash, 'hex') : null;
  return !!want && typeof given === 'string' && given.length > 0 && crypto.timingSafeEqual(sha(given), want); // constant time: two hashes of equal length
}
// Why a request may not come in, in words that never hold the token or any part of it: for the 401 answer and the
// log. '' = it may come in. "Bearer" is read in any letter case, as HTTP says.
const OTHER_SCHEMES = new Set(['basic', 'digest', 'token', 'apikey', 'api-key', 'key']);
const OTHER_HEADERS = ['x-api-key', 'api-key', 'x-api-token', 'x-auth-token'];
export function authProblem(headers, cfg = loadConfig()) {
  const raw = String(headers.authorization ?? '').trim();
  if (!raw) {
    const other = OTHER_HEADERS.find((h) => headers[h]);
    return `there is no Authorization header${other ? ` (the request carries "${other}" instead)` : ''}`;
  }
  const m = /^bearer\s+(\S.*)$/i.exec(raw);
  if (!m) {
    const scheme = /^([A-Za-z-]+)\s+\S/.exec(raw)?.[1].toLowerCase();
    return `the Authorization header is not "Bearer <token>"${OTHER_SCHEMES.has(scheme) ? ` (it starts with "${scheme}")` : /\s/.test(raw) ? '' : ' (it is one word: "Bearer" and a space must come before the token)'}`;
  }
  const token = m[1];
  if (/\s/.test(token)) return `the Authorization header has more than one word after "Bearer"${/^bearer\s/i.test(token) ? ' ("Bearer" is there twice)' : ''}`;
  if (tokenOk(token, cfg)) return '';
  if (!hasToken(cfg)) return 'no token has been made yet';
  // A secret store's stand-in ("name:id") that the sending program never swapped for the real token: say so, naming
  // only the part before the colon.
  const standIn = /^([A-Za-z][A-Za-z0-9]{1,11}):/.exec(token)?.[1];
  if (standIn) return `the Bearer value (${token.length} characters) is a placeholder ("${standIn}:…"), not a token: the program that sent the request did not put the real token in its place`;
  // what came in, by kind only: enough to see a token that was cut short or is another program's key
  const kind = /^[0-9a-f]+$/.test(token) ? '0-9 and a-f' : /^[A-Za-z0-9]+$/.test(token) ? 'letters and digits' : /^[A-Za-z0-9_-]+$/.test(token) ? 'letters, digits, "-" or "_"' : 'with other signs';
  return `the Bearer token (${token.length} characters, ${kind}) is not the current token${envToken() ? '' : token.length === 64 && kind === '0-9 and a-f' ? ': it may be an older one, replaced by "Make a new token"' : ': a token made in Settings has 64 characters, 0-9 and a-f'}`;
}
export function newToken() {
  if (envToken()) fail(409, 'The token is set by MCP_API_TOKEN in the environment: change it there.');
  const token = crypto.randomBytes(32).toString('hex');
  updateConfig((c) => { c.mcp.tokenHash = sha(token).toString('hex'); });
  return token; // works from the next request on; the old one stops at once
}

// ---- limits: a fixed window per caller address. `max` hits are let through, further ones wait until the window ends.
export function limiter(max, windowMs) {
  const seen = new Map();
  const live = (key, t) => { const e = seen.get(key); return e && t - e.start < windowMs ? e : null; };
  return {
    hit(key, t = Date.now()) {
      const e = live(key, t);
      if (e) { e.n++; return; }
      if (seen.size > 2000) for (const [k, v] of seen) if (t - v.start >= windowMs) seen.delete(k);
      seen.set(key, { start: t, n: 1 });
    },
    wait(key, t = Date.now()) { const e = live(key, t); return e && e.n >= max ? Math.ceil((e.start + windowMs - t) / 1000) : 0; }, // seconds; 0 = go on
  };
}

// ---- what an agent sees of a card
export const taskView = (t, full = false) => ({
  id: t.id, title: t.title, details: full || t.notes.length <= 300 ? t.notes : `${t.notes.slice(0, 300)}…`, column: t.status,
  project_id: t.site_id, project: t.domain || null, pictures: t.images.length,
  ai: t.agent || 'not approved', ai_provider: t.ai_engine || null, ai_model: t.ai_model || null,
  ...(full ? { result: t.result } : { has_result: !!t.result }),
  created_by: t.created_by, created_at: t.created_at, updated_at: t.updated_at, approved_by: t.approved_by, approved_at: t.approved_at, finished_at: t.finished_at,
});
const AI_STATES = 'not approved | working | waiting (the AI waits for the owner in MuktoOS: a plan to approve, or an OK) | replied (the AI asked something in its chat instead of finishing) | done (result is its report) | failed (result says why; approve_task tries again)';
const accessNow = () => (loadConfig().mcp.access === 'full' ? 'full' : 'ask');
const ACCESS_MEANS = {
  ask: 'Ask first: the AI looks, makes a plan and waits for the owner to approve the plan in MuktoOS. Nothing is changed before that.',
  full: 'Full access: the AI does the task without asking the owner again.',
};

// The tools, on a fresh server for one request. `changed`: tells the open MuktoOS pages that the board changed.
function buildTools(changed) {
  const server = new McpServer({ name: 'muktoos', version: VERSION });
  // Every tool answers with JSON text, or with the reason as an error the agent can read. Never a stack trace.
  const tool = (name, description, inputSchema, annotations, fn) => server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
    try {
      const data = await fn(args);
      if (!annotations.readOnlyHint) { changed(); console.log(`[mcp] ${name}${args.id ? ` #${args.id}` : data?.id ? ` #${data.id}` : ''}`); }
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] };
    } catch (e) {
      if (!e.status) console.error(`[mcp] ${name}: ${e.message}`);
      return { isError: true, content: [{ type: 'text', text: e.status ? e.message : 'MuktoOS could not do that (an internal error; the owner can see it in the log).' }] };
    }
  });
  const id = z.number().int().positive().describe('The task id, from list_tasks or add_task');
  const column = z.enum(STATUSES).describe('The board column: todo, doing or done');
  const project = z.number().int().positive().nullable().describe('A project id from list_projects; null = no project (a note, not for the AI)');
  const read = { readOnlyHint: true }, write = { readOnlyHint: false, destructiveHint: false };

  tool('list_projects', 'The projects a task can be for: those the AI of this MuktoOS can work on. Use the id as project_id.', {}, read, async () =>
    (await q('SELECT id, domain, type, hostname, local_path FROM sites ORDER BY domain')).rows
      .filter((s) => s.hostname || (s.local_path && !HOSTED)).map((s) => ({ id: s.id, name: s.domain, type: s.type })));
  tool('list_tasks', `The tasks on the board, in board order. Long details are cut short and the AI's result is left out: get_task gives a task in full. "ai" is one of: ${AI_STATES}.`,
    { column: column.optional() }, read, async ({ column: c }) => (await listTasks()).filter((t) => !c || t.status === c).map((t) => taskView(t)));
  tool('get_task', `One task in full, with the AI's result (its report once it is done). "ai" is one of: ${AI_STATES}.`, { id }, read, async (a) => taskView(await getTask(a.id), true));
  tool('add_task', 'Add a task to the board. It does not start the AI: approve_task does that, and only for a task with a project.',
    { title: z.string().min(1).max(200), details: z.string().max(5000).optional().describe('What the AI should know: where, what exactly, how to check it'), project_id: project.optional(), column: column.optional().describe('Default: todo') },
    write, async (a) => taskView(await addTask({ title: a.title, notes: a.details ?? '', site_id: a.project_id ?? null, status: a.column ?? 'todo' }, BY), true));
  tool('update_task', 'Change a task: only the fields given are changed. The project of a task the AI already has cannot be changed.',
    { id, title: z.string().min(1).max(200).optional(), details: z.string().max(5000).optional(), project_id: project.optional(), column: column.optional().describe('Moves the task to the bottom of that column') },
    write, async (a) => {
      let t = await updateTask(a.id, { title: a.title, notes: a.details, site_id: a.project_id });
      if (a.column && a.column !== t.status) t = await moveTask(a.id, a.column);
      return taskView(t, true);
    });
  tool('delete_task', 'Delete a task and its pictures for good. A task the AI is working on cannot be deleted. The AI chat of the task stays in MuktoOS.',
    { id }, { readOnlyHint: false, destructiveHint: true }, async (a) => { await removeTask(a.id); return { deleted: a.id }; });
  tool('list_ai_options', 'The AI providers and models approve_task can use, and how much the AI may do when a task is approved through this server (the owner sets that in MuktoOS).',
    {}, read, async () => {
      const models = await modelChoices(), access = accessNow();
      return { default_provider: loadConfig().aiEngine, providers: Object.entries(models).map(([p, list]) => ({ id: p, models: list.map(([m, name]) => ({ id: m, name })) })), access, access_means: ACCESS_MEANS[access] };
    });
  tool('approve_task', 'Approve a task: the AI of this MuktoOS starts working on it, on the task\'s project. Returns at once; the AI works on. Ask get_task until "ai" is no longer "working". On a failed task this tries again in the same chat.',
    { id, provider: z.enum(['claude', 'agy', 'codex']).optional().describe('The AI provider; default: the one set in MuktoOS'), model: z.string().max(80).optional().describe('A model id from list_ai_options; default: the provider\'s default model') },
    write, async (a) => {
      const access = accessNow(); // the owner's standing choice in Settings is what allows Full access here
      const t = await approveTask(a.id, { engine: a.provider, model: a.model, access }, BY, { local: access === 'full' });
      return { ...taskView(t, true), access, access_means: ACCESS_MEANS[access] };
    });
  return server;
}

// Who is calling. A request that Tailscale Serve hands over (the https address) comes from this machine itself, and
// Serve names the device it came from in X-Forwarded-For: that header is believed only then.
export function callerOf(req) {
  const peer = req.socket.remoteAddress || '';
  if (peer && peer === req.socket.localAddress) {
    const named = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (net.isIP(named)) return named;
  }
  return peer;
}

function buildApp(changed) {
  const app = express();
  app.disable('x-powered-by');
  const requests = limiter(240, 60_000), wrongTokens = limiter(10, 5 * 60_000);
  const refuse = (res, status, message, headers = {}) => res.status(status).set(headers).json({ jsonrpc: '2.0', error: { code: status === 400 ? -32700 : status >= 500 ? -32603 : -32000, message }, id: null });

  app.get('/health', (req, res) => res.json({ name: 'muktoos-mcp', version: VERSION, status: 'ok' }));
  app.use('/mcp', (req, res, next) => {
    const from = callerOf(req);
    const wait = requests.wait(from) || wrongTokens.wait(from);
    if (wait) return refuse(res, 429, 'Too many requests: wait and try again', { 'retry-after': String(wait) });
    requests.hit(from);
    // No browser is an MCP client of this server: a request sent by a web page is refused whatever it carries.
    if (req.headers.origin) return refuse(res, 403, 'Requests from web pages are refused');
    const problem = authProblem(req.headers);
    if (problem) {
      wrongTokens.hit(from);
      console.log(`[mcp] 401 for ${from}: ${problem}`); // what was wrong with the header, never what was in it
      return refuse(res, 401, `Unauthorized: ${problem}. Send "Authorization: Bearer <token>".`, { 'www-authenticate': 'Bearer' });
    }
    next();
  });
  app.post('/mcp', express.json({ limit: MAX_BODY }), async (req, res) => {
    const server = buildTools(changed), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (req, res) => refuse(res, 405, 'Method not allowed: this server answers POST only', { allow: 'POST' }));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (res.headersSent) return;
    if (err.type === 'entity.too.large') return refuse(res, 413, `Request too large (${MAX_BODY} at most)`);
    if (err.type === 'entity.parse.failed') return refuse(res, 400, 'Parse error: the body is not JSON');
    console.error(`[mcp] ${err.message}`);
    refuse(res, 500, 'Internal error');
  });
  return app;
}

// ---- the listener: on while Settings says so, on this machine's Tailscale address
let listener = null, changed = () => {}, retry = null;
let state = { listening: false, address: '', error: '' };
const portNow = () => Number(process.env.MCP_PORT) || loadConfig().mcp.port;

export function mcpState() {
  const c = loadConfig().mcp;
  return { enabled: c.enabled, port: portNow(), portFromEnv: !!process.env.MCP_PORT, hasToken: hasToken(), tokenFromEnv: !!envToken(), access: accessNow(), ...state };
}

async function stop() {
  clearTimeout(retry);
  const srv = listener;
  listener = null;
  state = { listening: false, address: '', error: '' };
  if (srv) await new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections(); });
}

// Bring the listener in line with the settings. While it should be on but cannot listen (Tailscale not up yet, the
// port taken), it tries again every half minute.
export async function applyMcp() {
  await stop();
  if (!loadConfig().mcp.enabled) return mcpState();
  const again = (error) => { state = { listening: false, address: '', error }; retry = setTimeout(() => applyMcp().catch(() => {}), 30_000); retry.unref(); return mcpState(); };
  if (!hasToken()) return again('There is no token yet: make one.');
  if (envToken() && envToken().length < 32) return again('MCP_API_TOKEN is too short: use at least 32 random bytes.');
  const host = process.env.MCP_HOST || (await tailscaleStatus()).ip;
  if (!host) return again('Tailscale is not running on this machine, so there is no private address to listen on.');
  const port = portNow(), srv = http.createServer(buildApp(() => changed()));
  const error = await new Promise((resolve) => { srv.once('error', resolve); srv.listen(port, host, () => resolve(null)); });
  if (error) return again(error.code === 'EADDRINUSE' ? `Port ${port} is already in use on this machine: choose another port.` : `Cannot listen on ${host}:${port} (${error.code || error.message})`);
  listener = srv;
  state = { listening: true, address: host, error: '' };
  console.log(`MCP server listening on http://${host}:${port}/mcp`);
  return mcpState();
}

// Settings: switch, port, and how much the AI may do when the agent approves a task.
export async function setMcp({ enabled, port, access } = {}) {
  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) fail(400, 'The port must be a number from 1024 to 65535');
  if (access !== undefined && !['ask', 'full'].includes(access)) fail(400, 'access must be ask or full');
  if (enabled === true && !hasToken()) fail(400, 'Make a token first');
  updateConfig((c) => {
    if (typeof enabled === 'boolean') c.mcp.enabled = enabled;
    if (port !== undefined) c.mcp.port = port;
    if (access !== undefined) c.mcp.access = access;
  });
  return enabled !== undefined || port !== undefined ? applyMcp() : mcpState();
}

export function startMcp(onChange) { changed = onChange; return applyMcp(); }
export const stopMcp = stop;
