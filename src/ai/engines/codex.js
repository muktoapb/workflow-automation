// Codex CLI engine: uses the user's ChatGPT plan. Headless `codex exec --json`, our MCP tools,
// and a per-session permission profile enforced by Codex's OS sandbox:
//  - server sessions: no shell at all, only our MCP tools;
//  - Mac sessions: shell confined to the linked folder (read-only until a phase is approved or
//    Full access is on), .env files unreadable, nothing outside the folder, no network unless Full access.
// The user's own ~/.codex/config.toml is not loaded (their MCP servers, plugins and rules stay out).
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_NAMES, MCP_SERVER_NAME } from '../tool-defs.js';
import os from 'node:os';
import { SERVER_WRITE } from '../tools.js';
import { COMPUTER_TOOLS, canAct, privatePaths } from '../computer.js';
import { chatTools } from '../host.js';
import { CONFIG_DIR } from '../../config.js';

export const label = 'Codex';

const str = (v) => JSON.stringify(String(v)); // JSON strings are valid TOML basic strings
const table = (o) => `{${Object.entries(o).map(([k, v]) => `${str(k)}=${typeof v === 'object' ? table(v) : typeof v === 'boolean' ? v : str(v)}`).join(',')}}`;

export function codexPolicy(session, site, uploads = null, hasDocs = false) {
  if (session.workspace === 'computer') {
    // Still inside Codex's sandbox: the home folder (read, or write once the chat may act), secrets unreadable,
    // internet only when it may act. Nothing outside the home folder can be changed.
    const act = canAct(session);
    const filesystem = { ':minimal': 'read', ':project_roots': { '.': act ? 'write' : 'read', '**/.env': 'none', '**/.env.*': 'none' } };
    for (const p of [...privatePaths(), CONFIG_DIR]) filesystem[p] = 'none';
    if (uploads) filesystem[uploads] = 'read';
    return { mac: false, computer: true, tools: COMPUTER_TOOLS, filesystem, shell: true, network: act };
  }
  const mac = session.workspace === 'mac';
  const read = session.access === 'read', full = session.access === 'full';
  const canEdit = mac && (full || (!read && session.approved_phases.length > 0));
  const tools = chatTools(session).filter((n) => !((mac || read) && SERVER_WRITE.has(n)));
  const filesystem = { ':minimal': 'read', ':project_roots': { '.': canEdit ? 'write' : 'read', '**/.env': 'none', '**/.env.*': 'none' } };
  if (mac && uploads) filesystem[uploads] = 'read'; // files the user attached to the chat
  // Server chats run in the (otherwise empty) attachments folder, and get a shell only when there is a document to read:
  // read-only, no network, nothing else on the Mac visible.
  return { mac, tools, filesystem, shell: mac || hasDocs, network: mac && full };
}

export function command({ session, site, cfg, dir, mcpServer, prompt, system, resumeId, images = [], uploads = null }) {
  const mac = session.workspace === 'mac', computer = session.workspace === 'computer';
  if (!mac && !computer && !uploads) { fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true, mode: 0o700 }); uploads = fs.realpathSync(path.join(dir, 'uploads')); }
  const hasDocs = !!uploads && fs.readdirSync(uploads).some((n) => !/\.(png|jpe?g|webp|gif)$/i.test(n));
  const p = codexPolicy(session, site, uploads, hasDocs);
  const cwd = computer ? os.homedir() : mac ? fs.realpathSync(site.local_path) : uploads;
  const c = (k, v) => ['-c', `${k}=${v}`];
  const args = ['exec', ...(resumeId ? ['resume'] : []), '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'memories',
    ...(p.shell ? [] : ['--disable', 'shell_tool', '--disable', 'unified_exec']),
    ...c('approval_policy', '"never"'), ...c('web_search', '"disabled"'),
    ...c('default_permissions', '"muktoos"'), ...c('permissions.muktoos.filesystem', table(p.filesystem)),
    ...(p.network ? c('permissions.muktoos.network.enabled', 'true') : []),
    ...c(`mcp_servers.${MCP_SERVER_NAME}.command`, str(mcpServer.command)),
    ...c(`mcp_servers.${MCP_SERVER_NAME}.args`, JSON.stringify(mcpServer.args)),
    ...c(`mcp_servers.${MCP_SERVER_NAME}.env`, table(mcpServer.env)),
    ...c(`mcp_servers.${MCP_SERVER_NAME}.enabled_tools`, JSON.stringify(p.tools)),
    ...c(`mcp_servers.${MCP_SERVER_NAME}.default_tools_approval_mode`, '"approve"'), // our tools enforce their own rules
    ...c(`mcp_servers.${MCP_SERVER_NAME}.tool_timeout_sec`, '900')];
  const model = session.model || cfg.codex?.model;
  if (model) args.push('-m', model);
  // Codex has no system-prompt flag: the rules open the conversation and stay in it.
  if (resumeId) args.push(resumeId, prompt); else args.push(`${system}\n\n---\n\n${prompt}`);
  if (images.length) args.push('-i', ...images); // last: -i takes every argument after it
  return { cmd: cfg.codex?.path || 'codex', args, cwd, sessionId: resumeId || null,
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE(?!_CONFIG_DIR$)|AI_AGENT$|PORT$|APP_)/.test(k))) };
}

// One JSONL line → normalized events.
export function parse(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return []; }
  if (ev.type === 'thread.started') return [{ kind: 'session', id: ev.thread_id }];
  if (ev.type === 'turn.completed') return [{ kind: 'done', costUsd: 0, usage: ev.usage, error: null }];
  if (ev.type === 'turn.failed' || ev.type === 'error') return [{ kind: 'done', costUsd: 0, error: ev.error?.message || ev.message || 'Codex reported an error' }];
  if (ev.type !== 'item.completed') return [];
  const it = ev.item || {};
  if (it.type === 'agent_message') return it.text?.trim() ? [{ kind: 'text', text: it.text }] : [];
  if (it.type === 'mcp_tool_call') {
    const err = it.error?.message || (it.status === 'failed' ? 'failed' : '');
    const content = it.result?.content;
    const text = err || (Array.isArray(content) ? content.map((x) => x.text || '').join('\n') : JSON.stringify(it.result ?? ''));
    return [{ kind: 'call', id: it.id, name: it.tool, input: it.arguments }, { kind: 'result', id: it.id, text, isError: !!err || !!it.result?.is_error }];
  }
  if (it.type === 'command_execution') {
    return [{ kind: 'call', id: it.id, name: 'shell', input: { command: it.command } },
      { kind: 'result', id: it.id, text: `exit ${it.exit_code}\n${it.aggregated_output || ''}`, isError: it.exit_code !== 0 && it.exit_code !== null }];
  }
  if (it.type === 'file_change') {
    return [{ kind: 'call', id: it.id, name: 'edit files', input: { changes: it.changes } }, { kind: 'result', id: it.id, text: it.status || 'done', isError: it.status === 'failed' }];
  }
  return [];
}

export function failureHint(stderr) {
  if (/ENOENT/.test(stderr)) return 'Codex CLI not found. Install it (brew install codex) and run `codex login` once.';
  if (/not logged in|login|unauthori|401/i.test(stderr)) return 'Codex is not logged in. Run `codex login` in a terminal.';
  if (/usage limit|rate limit|quota/i.test(stderr)) return `Codex hit its plan limit: ${stderr.trim().split('\n').pop().slice(0, 200)}`;
  return '';
}
