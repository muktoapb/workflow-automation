// Local, per-user config. Secrets (database URL, bucket keys, device token
// hashes, VAPID keys) live here and never go into the shared database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_DIR = process.env.APP_CONFIG_DIR || path.join(os.homedir(), '.muktoos');

// One-time move from the app's old name (Fleet), so settings and linked phones carry over.
const LEGACY_DIR = path.join(os.homedir(), '.my-fleet');
if (!process.env.APP_CONFIG_DIR && !fs.existsSync(CONFIG_DIR) && fs.existsSync(LEGACY_DIR)) {
  try { fs.renameSync(LEGACY_DIR, CONFIG_DIR); } catch (e) { console.error(`Could not move ${LEGACY_DIR}: ${e.message}`); }
}
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const DEFAULTS = {
  databaseUrl: '',
  spaces: { region: '', endpoint: '', bucket: '', prefix: '', key: '', secret: '' },
  ssh: { keyPath: '', port: 22 },   // empty = system ssh setup (agent, ~/.ssh/config)
  claude: { model: '', path: '' },  // empty = plan default model, `claude` on PATH
  codex: { model: '', path: '' },   // Codex CLI: empty = its default model, `codex` on PATH
  agy: { model: '', path: '' },     // Antigravity CLI: empty = its default model, ~/.local/bin/agy
  backupKeepDays: 30,              // server backups of AI chats are deleted after this many days; 0 = keep forever
  packageManager: 'pnpm',          // for Mac projects: pnpm | npm | yarn | auto (follow each project's lockfile)
  aiEngine: 'claude',               // default engine for new sessions: claude | agy
  psiKey: '',
  localZipDir: '', // empty = ~/MuktoOS Premium
  webZips: { url: '', user: '', password: '' }, // a web address of your own that lists premium zips (see webzips.js)
  projectsDir: '', // empty = ~/MuktoOS Projects (a context folder per server project)
  agentSync: '',   // user@host of another MuktoOS whose agent folders are kept the same as these (see agentsync.js)
  remote: { enabled: false, port: 8443, devices: [] },
  // MCP server for the user's own AI agent (mcp.js): off until switched on in Settings. tokenHash: SHA-256 of the
  // bearer token, never the token. access: what the AI may do when the agent approves a task (ask | full).
  mcp: { enabled: false, port: 8787, tokenHash: '', access: 'ask' },
  login: { username: '', hash: '', sessions: [] }, // hosted MuktoOS only: the owner's sign-in (see login.js)
  push: { publicKey: '', privateKey: '', subject: 'mailto:admin@localhost' },
};

let cache = null;

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? merge(base[k], v)
      : v;
  }
  return out;
}

export function loadConfig() {
  if (cache) return cache;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`Cannot read ${CONFIG_FILE}: ${e.message}`);
  }
  cache = merge(DEFAULTS, raw);
  return cache;
}

export function saveConfig(next) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE); // atomic: a crash never leaves half a config
  cache = null;
}

export function updateConfig(fn) {
  const next = structuredClone(loadConfig());
  fn(next);
  saveConfig(next);
  return loadConfig();
}

const maskToken = (t) => (t ? `${t.slice(0, 6)}…${t.slice(-4)}` : '');

// Strip secrets before anything reaches a browser.
export function publicConfig(cfg = loadConfig()) {
  return {
    configured: !!cfg.databaseUrl,
    databaseUrl: cfg.databaseUrl.replace(/(:\/\/[^:/@]+:)[^@]+@/, '$1••••••@'),
    spaces: { ...cfg.spaces, secret: undefined, hasSecret: !!cfg.spaces.secret },
    ssh: cfg.ssh,
    claude: cfg.claude,
    agy: cfg.agy,
    codex: cfg.codex,
    aiEngine: cfg.aiEngine,
    packageManager: cfg.packageManager,
    backupKeepDays: cfg.backupKeepDays,
    psiKey: maskToken(cfg.psiKey),
    localZipDir: cfg.localZipDir,
    webZips: { url: cfg.webZips.url, user: cfg.webZips.user, hasPassword: !!cfg.webZips.password },
    projectsDir: cfg.projectsDir,
    agentSync: cfg.agentSync,
    hasPsiKey: !!cfg.psiKey,
    remote: { enabled: cfg.remote.enabled, port: cfg.remote.port },
    configDir: CONFIG_DIR,
  };
}
