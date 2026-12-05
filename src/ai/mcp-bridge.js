// Tiny stdio MCP server started by the Claude CLI for each session. It does no
// work itself: every tool call is forwarded to the local app, which runs and
// guards it. Env: APP_API, APP_TOKEN, SESSION_ID.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TOOL_DEFS, MCP_SERVER_NAME } from './tool-defs.js';

const { APP_API, APP_TOKEN, SESSION_ID } = process.env;
const server = new McpServer({ name: MCP_SERVER_NAME, version: '1.0.0' });

for (const [name, def] of Object.entries(TOOL_DEFS)) {
  server.registerTool(name, { description: def.description, inputSchema: def.input }, async (input) => {
    try {
      const res = await fetch(`${APP_API}/api/ai/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-app-token': APP_TOKEN },
        body: JSON.stringify({ sessionId: Number(SESSION_ID), name, input }),
      });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok || data.error) return { content: [{ type: 'text', text: String(data.error || `HTTP ${res.status}`) }], isError: true };
      return { content: [{ type: 'text', text: String(data.text) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `App unreachable: ${e.message}` }], isError: true };
    }
  });
}

await server.connect(new StdioServerTransport());
