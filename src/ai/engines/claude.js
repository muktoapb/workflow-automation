// Claude Code CLI engine: headless `claude -p`, our MCP tools, permission rules per session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_NAMES, MCP_SERVER_NAME, mcpToolName } from '../tool-defs.js';
import { SERVER_WRITE } from '../tools.js';
import { COMPUTER_TOOLS, canAct, privatePaths } from '../computer.js';
import { chatTools } from '../host.js';
import { CONFIG_FILE } from '../../config.js';

export const label = 'Claude';

// Server sessions: only our MCP tools. Mac sessions: Claude Code's file tools
// confined to the linked folder; Edit/Write only once a phase is approved.
export function toolArgs(session, site, uploads = null) {
  const seeImages = uploads ? [`Read(/${uploads}/**)`] : []; // files the user attached to the chat
  const read = session.access === 'read', full = session.access === 'full';
  if (session.workspace === 'computer') {
    // The home folder: always readable except secrets; commands, edits and the browser only once the chat may act.
    const home = os.homedir().replace(/\/+$/, ''), h = `/${home}`, act = canAct(session);
    const allow = [...COMPUTER_TOOLS.map(mcpToolName), 'WebSearch', 'WebFetch', `Read(${h}/**)`, 'Glob', 'Grep', ...seeImages];
    if (act) allow.push('Bash', `Edit(${h}/**)`, `Write(${h}/**)`, 'mcp__claude-in-chrome');
    const deny = ['Task', 'NotebookEdit', `Read(${h}/**/.env*)`, `Edit(${h}/**/.env*)`, `Write(${h}/**/.env*)`,
      ...[...privatePaths(home), CONFIG_FILE].flatMap((p) => ['Read', 'Edit', 'Write'].flatMap((t) => [`${t}(/${p})`, `${t}(/${p}/**)`])),
      ...TOOL_NAMES.filter((n) => !COMPUTER_TOOLS.includes(n)).map(mcpToolName)];
    if (!act) deny.push('Bash', 'Edit', 'Write');
    return ['--add-dir', home, '--allowedTools', ...allow, '--disallowedTools', ...deny];
  }
  if (session.workspace !== 'mac') {
    const ours = chatTools(session).filter((n) => !(read && SERVER_WRITE.has(n)));
    return ['--allowedTools', ...ours.map(mcpToolName), 'WebSearch', 'WebFetch', ...seeImages,
      '--disallowedTools', 'Bash', 'Edit', 'Write', ...(uploads ? [] : ['Read']), 'Glob', 'Grep', 'Task', 'NotebookEdit',
      ...TOOL_NAMES.filter((n) => !ours.includes(n)).map(mcpToolName)];
  }
  const dir = site.local_path.replace(/\/+$/, '');
  const abs = `/${dir}`; // Claude Code permission rules: //absolute/path
  const allow = [
    ...TOOL_NAMES.filter((n) => !SERVER_WRITE.has(n)).map(mcpToolName), 'WebSearch', 'WebFetch',
    `Read(${abs}/**)`, ...seeImages, 'Glob', 'Grep',
    `Bash(git -C ${dir} status:*)`, `Bash(git -C ${dir} diff:*)`, `Bash(git -C ${dir} log:*)`, `Bash(git -C ${dir} show:*)`,
  ];
  const canEdit = full || (!read && session.approved_phases.length > 0);
  if (full) allow.push('Bash');
  if (canEdit) allow.push(`Edit(${abs}/**)`, `Write(${abs}/**)`);
  const deny = [`Read(${abs}/**/.env*)`, `Edit(${abs}/**/.env*)`, `Write(${abs}/**/.env*)`,
    `Read(${abs}/.env*)`, `Edit(${abs}/.env*)`, `Write(${abs}/.env*)`, `Edit(${abs}/.git/**)`, `Write(${abs}/.git/**)`,
    'Task', 'NotebookEdit', ...TOOL_NAMES.filter((n) => SERVER_WRITE.has(n)).map(mcpToolName)];
  if (!canEdit) deny.push('Edit', 'Write');
  return ['--add-dir', dir, '--allowedTools', ...allow, '--disallowedTools', ...deny];
}

// Claude picks no id itself: we choose the session UUID up front.
export function command({ session, site, cfg, dir, mcpServer, prompt, system, resumeId, newId, uploads = null }) {
  const mcpFile = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: mcpServer } }), { mode: 0o600 });
  const args = [
    '-p', prompt, '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', mcpFile, '--setting-sources', 'project',
    ...toolArgs(session, site, uploads), '--append-system-prompt', system,
    ...(resumeId ? ['--resume', resumeId] : ['--session-id', newId]),
  ];
  const model = session.model || cfg.claude.model;
  if (model) args.push('--model', model);
  if (session.workspace === 'computer' && canAct(session)) args.push('--chrome'); // web pages through the user's Chrome extension
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE(?!_CONFIG_DIR$)|AI_AGENT$)/.test(k)));
  delete env.ANTHROPIC_API_KEY; // the user's plan, never the API
  delete env.ANTHROPIC_AUTH_TOKEN;
  return { cmd: cfg.claude.path || 'claude', args, env, sessionId: resumeId || newId };
}

// One stdout line → normalized events.
export function parse(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return []; }
  const out = [];
  if (ev.type === 'assistant') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'text' && c.text.trim()) out.push({ kind: 'text', text: c.text });
      if (c.type === 'tool_use') out.push({ kind: 'call', id: c.id, name: c.name.replace(`mcp__${MCP_SERVER_NAME}__`, ''), input: c.input });
    }
  } else if (ev.type === 'user') {
    for (const c of ev.message?.content || []) {
      if (c.type !== 'tool_result') continue;
      const text = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join('\n') : String(c.content ?? '');
      out.push({ kind: 'result', id: c.tool_use_id, text, isError: !!c.is_error });
    }
  } else if (ev.type === 'rate_limit_event') {
    out.push({ kind: 'limits', info: ev.rate_limit_info });
  } else if (ev.type === 'result') {
    out.push({ kind: 'done', costUsd: ev.total_cost_usd || 0, error: ev.is_error ? (ev.result || ev.subtype || 'Claude reported an error') : null });
  }
  return out;
}

export function failureHint(stderr) {
  if (/ENOENT/.test(stderr)) return 'Claude Code CLI not found. Install it and run `claude` once to log in.';
  if (/login|auth|unauthori/i.test(stderr)) return 'Claude CLI is not logged in. Run `claude` in a terminal and log in.';
  return '';
}
