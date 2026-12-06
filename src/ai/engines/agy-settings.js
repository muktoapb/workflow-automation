// Antigravity CLI (agy) settings for one MuktoOS session, passed with
// `--settings` (session only, never saved). agy's precedence is deny > ask > allow
// and in headless runs anything not allowed is soft-denied, so the rules are:
// allow only what this session needs, deny everything dangerous explicitly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_NAMES, MCP_SERVER_NAME } from '../tool-defs.js';
import { SERVER_WRITE } from '../tools.js';
import { COMPUTER_TOOLS, canAct, privatePaths } from '../computer.js';
import { chatTools } from '../host.js';
import { CONFIG_FILE } from '../../config.js';

const SKIP = new Set(['node_modules', '.git', 'vendor', '.next', 'dist', 'build', '.venv', '.pnpm-store']);

// agy rules match exact paths or folders (no globs), so list every .env* file.
function envFiles(dir, depth = 0, out = []) {
  if (depth > 5 || out.length > 200) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !SKIP.has(e.name)) envFiles(p, depth + 1, out);
    else if (e.isFile() && /^\.env/.test(e.name)) out.push(p);
  }
  return out;
}

// Other MCP servers the user configured for Antigravity: not for MuktoOS sessions.
export function userMcpServers() {
  const names = new Set();
  for (const f of [path.join(os.homedir(), '.gemini/config/mcp_config.json'), path.join(os.homedir(), '.gemini/antigravity-cli/mcp_config.json')]) {
    try { Object.keys(JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers || {}).forEach((n) => names.add(n)); } catch {}
  }
  names.delete(MCP_SERVER_NAME);
  return [...names];
}

// The user's own allow rules would widen a session (deny > ask > allow, no tiers), so refuse to run under them.
export function userSettingsProblem() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini/antigravity-cli/settings.json'), 'utf8'));
    if (s.permissions?.allow?.length) return 'Your Antigravity settings have "allow" permission rules, which would widen what the AI may do in MuktoOS. Remove them (agy → /permissions) or use Claude for this session.';
    if (s.toolPermission === 'always-proceed' || s.allowNonWorkspaceAccess) return 'Your Antigravity settings auto-approve actions (toolPermission always-proceed or allowNonWorkspaceAccess). Change that, or use Claude for this session.';
  } catch {}
  return null;
}

// The folders Gemini works in during a "This Mac" chat.
export const computerDirs = (home = os.homedir()) => ['Desktop', 'Documents', 'Downloads'].map((d) => path.join(home, d));

export function agySettings(session, site) {
  if (session.workspace === 'computer') {
    // agy rules name paths one by one (no "every .env file" rule), so Gemini gets the three everyday folders,
    // small enough to look up the .env files in them, rather than the whole home folder.
    const home = os.homedir(), act = canAct(session), dirs = computerDirs(home);
    const hidden = [...privatePaths(home), CONFIG_FILE, ...dirs.flatMap((d) => envFiles(d))];
    const allow = ['read_url(*)', ...COMPUTER_TOOLS.map((n) => `mcp(${MCP_SERVER_NAME}/${n})`), ...dirs.map((d) => `read_file(${d})`)];
    const deny = ['execute_url(*)', 'unsandboxed(*)', ...userMcpServers().map((n) => `mcp(${n}/*)`),
      ...TOOL_NAMES.filter((n) => !COMPUTER_TOOLS.includes(n)).map((n) => `mcp(${MCP_SERVER_NAME}/${n})`),
      ...hidden.flatMap((f) => [`read_file(${f})`, `write_file(${f})`])];
    if (act) allow.push('command(*)', ...dirs.map((d) => `write_file(${d})`)); else deny.push('command(*)', 'write_file(*)', 'download_url(*)');
    return { agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false, enableTerminalSandbox: true, permissions: { allow, ask: [], deny } };
  }
  const mac = session.workspace === 'mac';
  const read = session.access === 'read', full = session.access === 'full';
  const ours = chatTools(session).filter((n) => !((mac || read) && SERVER_WRITE.has(n)));
  const allow = ['read_url(*)', ...ours.map((n) => `mcp(${MCP_SERVER_NAME}/${n})`)];
  const deny = [
    ...(mac && full ? [] : ['command(*)']), 'execute_url(*)', 'download_url(*)', 'unsandboxed(*)',
    ...userMcpServers().map((n) => `mcp(${n}/*)`),
    ...TOOL_NAMES.filter((n) => !ours.includes(n)).map((n) => `mcp(${MCP_SERVER_NAME}/${n})`),
  ];
  if (!mac) {
    deny.push('write_file(*)');
  } else {
    const dir = site.local_path.replace(/\/+$/, '');
    allow.push(`read_file(${dir})`);
    for (const f of envFiles(dir)) deny.push(`read_file(${f})`, `write_file(${f})`);
    deny.push(`write_file(${dir}/.git)`);
    if (full) allow.push('command(*)');
    if (full || (!read && session.approved_phases.length)) allow.push(`write_file(${dir})`);
    else deny.push('write_file(*)');
  }
  return {
    agentMode: '',                 // never "auto" (headless default): no reads outside the workspace
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    permissions: { allow, ask: [], deny },
  };
}
