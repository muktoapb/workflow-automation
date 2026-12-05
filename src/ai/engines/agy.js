// Antigravity CLI engine (agy): uses the user's Google AI plan. Headless
// `agy --print`, our MCP tools via the workspace .agents/mcp_config.json, and
// session-only permission settings (see agy-settings.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MCP_SERVER_NAME } from '../tool-defs.js';
import { agySettings, userSettingsProblem, computerDirs } from './agy-settings.js';

export const label = 'Gemini (Antigravity)';
export const defaultPath = path.join(os.homedir(), '.local/bin/agy');

export function command({ session, site, cfg, dir, mcpServer, prompt, system, resumeId }) {
  const problem = userSettingsProblem();
  if (problem) throw Object.assign(new Error(problem), { status: 409 });
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, '.agents', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: mcpServer } }), { mode: 0o600 });
  // agy has no system-prompt flag: the rules open the conversation and stay in it.
  const text = resumeId ? prompt : `${system}\n\n---\n\n${prompt}`;
  const args = ['--print', text, '--output-format', 'stream-json', '--print-timeout', '3600s',
    '--settings', JSON.stringify(agySettings(session, site))];
  if (session.workspace === 'mac') args.push('--add-dir', site.local_path);
  if (session.workspace === 'computer') for (const d of computerDirs()) args.push('--add-dir', d);
  if (resumeId) args.push('--conversation', resumeId);
  const model = session.model || cfg.agy?.model;
  if (model) args.push('--model', model);
  return { cmd: (cfg.agy?.path || defaultPath).replace(/^~(?=\/)/, os.homedir()), args, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE(?!_CONFIG_DIR$)|AI_AGENT$)/.test(k))), sessionId: resumeId || null };
}

// agy streams text in chunks per step; collect them until the step is DONE.
export function makeParser() {
  const textBySteps = new Map();
  return (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return []; }
    if (ev.event === 'init') return [{ kind: 'session', id: ev.conversation_id }];
    if (ev.event === 'result') {
      const r = ev.result || {};
      return [{ kind: 'done', costUsd: 0, usage: r.usage, error: r.status === 'SUCCESS' ? null : (r.error?.message || r.error || `Antigravity ended with status ${r.status}`) }];
    }
    const s = ev.step_update;
    if (!s) return [];
    if (s.step_type === 'agent_response') {
      const k = s.step_index;
      textBySteps.set(k, (textBySteps.get(k) || '') + (s.text_delta || ''));
      if (s.state !== 'DONE') return [];
      const text = textBySteps.get(k); textBySteps.delete(k);
      return text?.trim() ? [{ kind: 'text', text }] : [];
    }
    if (s.step_type === 'tool' && s.state === 'DONE') {
      const info = s.tool_info || {};
      const p = info.parameters || {};
      const mcp = s.tool_name === 'call_mcp_tool' && p.ServerName === MCP_SERVER_NAME;
      const id = `agy-${s.step_index}`;
      const out = info.error ? (info.error.message || JSON.stringify(info.error)) : typeof info.output === 'string' ? info.output : JSON.stringify(info.output ?? '');
      return [
        { kind: 'call', id, name: mcp ? p.ToolName : s.tool_name, input: mcp ? p.Arguments : p },
        { kind: 'result', id, text: out, isError: !!info.error },
      ];
    }
    return [];
  };
}
export const parse = null; // stateful: use makeParser()

export function failureHint(stderr) {
  if (/ENOENT/.test(stderr)) return 'Antigravity CLI (agy) not found. Install Antigravity and sign in once.';
  if (/sign in|login|auth|unauthori/i.test(stderr)) return 'Antigravity is not signed in. Run `agy` in a terminal once and sign in.';
  if (/auto-denied|cannot prompt/i.test(stderr)) return `Gemini tried something outside this session's limits and the turn stopped: ${stderr.trim().split('\n').pop()}`;
  return '';
}
