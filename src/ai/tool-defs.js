// The only tools Claude can call. Names, descriptions and zod input shapes.
// Shared by the MCP bridge (advertises them) and tools.js (validates input).
import { z } from 'zod';

const phase = z.number().int().positive().default(1).describe('The approved plan phase this change belongs to (with Full access and no plan: 1)');

export const TOOL_DEFS = {
  site_info: {
    description: 'WordPress version, PHP version, active theme, plugins and table prefix. Read only.',
    input: {},
  },
  ssh_read: {
    description: 'Run a read-only shell command in the WordPress root (e.g. wp option get, grep, tail of logs, ls). Commands that change anything are rejected.',
    input: { command: z.string().min(1).max(4000) },
  },
  http_get: {
    description: 'Fetch a page of this site from outside (status, headers, and HTML up to 200 KB). Use for robots.txt, sitemaps, meta tags. Read only.',
    input: {
      path: z.string().default('/').describe('Path on the site, e.g. /robots.txt'),
      headers_only: z.boolean().default(false),
    },
  },
  pagespeed: {
    description: 'Run Google PageSpeed Insights (Lighthouse) for a page of this site. Takes up to a minute.',
    input: { strategy: z.enum(['mobile', 'desktop']).default('mobile'), path: z.string().default('/') },
  },
  propose_plan: {
    description: 'Submit audit findings and a phased plan. Required before any change. After calling it, stop and wait for the user to approve phases.',
    input: {
      summary: z.string().describe('Short audit summary'),
      findings: z.array(z.string()).default([]),
      phases: z.array(z.object({
        id: z.number().int().positive(),
        title: z.string(),
        goal: z.string().default(''),
        steps: z.array(z.string()).min(1),
        touches_existing_seo: z.boolean().default(false).describe('True if the phase changes existing SEO titles, descriptions, redirects or SEO plugin settings'),
        risk: z.enum(['low', 'medium', 'high']).default('low'),
      })).min(1),
    },
  },
  request_confirmation: {
    description: 'Ask the user for a special permission (e.g. to change existing SEO data). Stop and wait after calling it.',
    input: { reason: z.string() },
  },
  backup_files: {
    description: 'Back up files or folders (paths relative to the WordPress root) on the server. Returns a backup_id needed by ssh_write.',
    input: { paths: z.array(z.string()).min(1), phase, note: z.string().default('') },
  },
  backup_database: {
    description: 'Export the WordPress database to a backup on the server. Returns a backup_id needed by ssh_write.',
    input: { phase, note: z.string().default('') },
  },
  edit_file: {
    description: 'Replace exact text in a file (path relative to the WordPress root). The file is backed up automatically first. old_text must occur exactly once.',
    input: { path: z.string(), old_text: z.string().min(1), new_text: z.string(), phase },
  },
  write_file: {
    description: 'Create or overwrite a file (path relative to the WordPress root). An existing file is backed up automatically first.',
    input: { path: z.string(), content: z.string(), phase },
  },
  ssh_write: {
    description: 'Run a command that changes the site (e.g. wp option update, wp plugin install). Requires an approved phase and a backup_id taken this session.',
    input: { command: z.string().min(1).max(4000), phase, backup_id: z.number().int().positive() },
  },
  clear_caches: {
    description: 'Clear all known caches (page cache plugins, Elementor CSS, object cache).',
    input: {},
  },
  restore_backup: {
    description: 'Restore a backup taken in this session (undo).',
    input: { backup_id: z.number().int().positive() },
  },
  suggest_command: {
    description: 'Mac sessions: propose a shell command for the project folder (build, test, install, dev server, git). It is shown to the user with a Run button; YOU cannot run it. Stop and wait after suggesting; then read the result with command_output.',
    input: { command: z.string().min(1).max(2000), reason: z.string().describe('One line: why run this') },
  },
  command_output: {
    description: 'Mac sessions: status and recent output of commands the user ran in this project folder (newest first unless id is given). Read only.',
    input: { id: z.number().int().positive().optional() },
  },
  report_phase: {
    description: 'Report the outcome of a finished phase (what changed, before/after measurements).',
    input: { phase, summary: z.string(), before: z.string().default(''), after: z.string().default('') },
  },
  final_report: {
    description: 'Submit the final report for this session in Markdown.',
    input: { report: z.string() },
  },
  open_on_mac: {
    description: '"This Mac" chats only, once you may act: open something on the user\'s Mac, as if they double-clicked it. A web page (https://…), an app by name ("Safari"), a document, or a folder. Scripts, apps given by path and installers are never run: they are only shown in Finder.',
    input: {
      target: z.string().min(1).max(2000).describe('A web address (https://…), an absolute path or ~/path inside the home folder, or an app name such as "Safari"'),
      app: z.string().max(60).optional().describe('Only with a web address: the browser or app to open it in, e.g. "Google Chrome"'),
    },
  },
};

const COMPUTER_ONLY = ['open_on_mac'];
export const TOOL_NAMES = Object.keys(TOOL_DEFS).filter((n) => !COMPUTER_ONLY.includes(n)); // what a project chat can be given
export const MCP_SERVER_NAME = 'muktoos';
export const mcpToolName = (n) => `mcp__${MCP_SERVER_NAME}__${n}`;
