// Shared Postgres: projects (table `sites`), servers, runs, logs, AI sessions. Never secrets.
// Migrations are idempotent (IF NOT EXISTS), so old and new app versions
// used by different team members can share one database.
import os from 'node:os';
import pg from 'pg';
import { loadConfig } from './config.js';

export const MACHINE = `${os.userInfo().username}@${os.hostname()}`;

let pool = null;
let poolUrl = '';
let migrated = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  id           SERIAL PRIMARY KEY,
  domain       TEXT NOT NULL UNIQUE,
  hostname     TEXT NOT NULL,
  username     TEXT NOT NULL,
  port         INT  NOT NULL DEFAULT 22,
  wp_path      TEXT,
  tags         TEXT[] NOT NULL DEFAULT '{}',
  wp_version   TEXT,
  last_run_at  TIMESTAMPTZ,
  last_status  TEXT,
  lock_run_id  INT,
  locked_at    TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sites_tags_gin ON sites USING GIN (tags);

CREATE TABLE IF NOT EXISTS runs (
  id          SERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  options     JSONB NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'queued',
  total       INT NOT NULL DEFAULT 0,
  done        INT NOT NULL DEFAULT 0,
  ok          INT NOT NULL DEFAULT 0,
  failed      INT NOT NULL DEFAULT 0,
  started_by  TEXT NOT NULL,
  machine     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS run_sites (
  id          SERIAL PRIMARY KEY,
  run_id      INT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  site_id     INT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending',
  summary     JSONB NOT NULL DEFAULT '{}',
  started_at  TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  UNIQUE (run_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_logs (
  id         BIGSERIAL PRIMARY KEY,
  run_id     INT REFERENCES runs(id)  ON DELETE CASCADE,
  site_id    INT REFERENCES sites(id) ON DELETE CASCADE,
  level      TEXT NOT NULL,
  step       TEXT,
  message    TEXT NOT NULL,
  data       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_logs_run_idx ON site_logs (run_id, id);

CREATE TABLE IF NOT EXISTS ai_sessions (
  id                SERIAL PRIMARY KEY,
  site_id           INT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'idle',
  plan              JSONB,
  approved_phases   INT[] NOT NULL DEFAULT '{}',
  seo_override      BOOLEAN NOT NULL DEFAULT false,
  claude_session_id TEXT,
  machine           TEXT,
  started_by        TEXT NOT NULL,
  report            TEXT,
  cost_usd          NUMERIC NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id         BIGSERIAL PRIMARY KEY,
  session_id INT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL DEFAULT '',
  data       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_messages_session_idx ON ai_messages (session_id, id);

CREATE TABLE IF NOT EXISTS ai_backups (
  id          SERIAL PRIMARY KEY,
  session_id  INT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  items       JSONB NOT NULL DEFAULT '[]',
  note        TEXT,
  restored_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Projects: the sites table holds every project; wp_path is its folder on the server.
ALTER TABLE sites ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'wordpress';
ALTER TABLE sites ADD COLUMN IF NOT EXISTS local_path TEXT;      -- linked folder on this Mac
ALTER TABLE sites ADD COLUMN IF NOT EXISTS branch TEXT;          -- git branch to deploy (empty = server's current)
ALTER TABLE sites ADD COLUMN IF NOT EXISTS build_cmd TEXT;       -- empty = the type's default
ALTER TABLE sites ADD COLUMN IF NOT EXISTS restart_cmd TEXT;     -- empty = the type's default
ALTER TABLE sites ADD COLUMN IF NOT EXISTS deployed_commit TEXT;
-- Mac-only projects: no server yet; \`domain\` then holds the project's name.
ALTER TABLE sites ALTER COLUMN hostname DROP NOT NULL;
ALTER TABLE sites ALTER COLUMN username DROP NOT NULL;

CREATE TABLE IF NOT EXISTS servers (
  id         SERIAL PRIMARY KEY,
  hostname   TEXT NOT NULL,
  username   TEXT NOT NULL,
  port       INT  NOT NULL DEFAULT 22,
  name       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hostname, username, port)
);

-- The task board: cards in three fixed columns, in the order the user arranged them.
CREATE TABLE IF NOT EXISTS tasks (
  id         SERIAL PRIMARY KEY,
  title      TEXT NOT NULL,
  notes      TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'todo', -- todo | doing | done
  position   INT  NOT NULL DEFAULT 0,      -- order inside the column, 0 on top
  site_id    INT REFERENCES sites(id) ON DELETE SET NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS workspace TEXT NOT NULL DEFAULT 'server'; -- server | mac
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS engine TEXT NOT NULL DEFAULT 'claude';     -- claude | agy
ALTER TABLE sites ADD COLUMN IF NOT EXISTS docker TEXT; -- WordPress container name, or service:<name> / compose:<project>
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS full_access BOOLEAN NOT NULL DEFAULT false; -- replaced by access
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS access TEXT NOT NULL DEFAULT 'ask'; -- read | ask (plan + approve) | full
UPDATE ai_sessions SET access='full' WHERE full_access AND access='ask';
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS host JSONB; -- server chats: {hostname, username, port, name}, no project
ALTER TABLE ai_sessions ALTER COLUMN site_id DROP NOT NULL; -- "This Mac" chats have no project
ALTER TABLE ai_backups ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ; -- files deleted from the server (cleanup)
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS model TEXT;  -- empty = the engine's default from Settings
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS notice TEXT; -- told to the AI with the next message (access/model changes)
-- claude_session_id holds the engine's own conversation id (Claude session / agy conversation).
-- A card of the task board given to the AI (see taskagent.js). Its pictures are files in the settings folder.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS session_id INT REFERENCES ai_sessions(id) ON DELETE SET NULL; -- the chat that works on it
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS agent TEXT NOT NULL DEFAULT '';  -- '' not given to the AI | working | waiting | replied | done | failed
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result TEXT NOT NULL DEFAULT ''; -- what the AI said last: its final report once it is done
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;
`;

export function getPool() {
  const { databaseUrl } = loadConfig();
  if (!databaseUrl) throw Object.assign(new Error('Database is not configured'), { status: 409, code: 'NOT_CONFIGURED' });
  if (!pool || poolUrl !== databaseUrl) {
    pool?.end().catch(() => {});
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8, ssl: sslFor(databaseUrl) });
    pool.on('error', (e) => console.error('[db] idle client error:', e.message));
    poolUrl = databaseUrl;
    migrated = null;
  }
  return pool;
}

function sslFor(url) {
  // Local: this machine by name or address, or a Unix socket (@%2Fvar%2Frun%2Fpostgresql), which never uses SSL.
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]|@%2F/i.test(url) || !url.includes('@');
  if (local || /sslmode=disable/.test(url)) return undefined;
  return { rejectUnauthorized: false }; // managed hosts (Neon, Railway, Supabase) use their own CAs
}

// Run migrations once per pool, then recover this machine's crashed runs.
export async function ready() {
  const p = getPool();
  if (!migrated) {
    migrated = (async () => {
      await p.query(SCHEMA);
      await p.query(
        `UPDATE runs SET status='interrupted', finished_at=now()
          WHERE machine=$1 AND status IN ('queued','running','stopping')`, [MACHINE]);
      await p.query(
        `UPDATE sites SET lock_run_id=NULL, locked_at=NULL
          WHERE lock_run_id IN (SELECT id FROM runs WHERE status NOT IN ('queued','running','stopping'))`);
      await p.query(
        `UPDATE ai_sessions SET status='idle' WHERE machine=$1 AND status='working'`, [MACHINE]);
    })().catch((e) => { migrated = null; throw e; });
  }
  await migrated;
  return p;
}

export async function q(text, params) {
  const p = await ready();
  return p.query(text, params);
}

export async function testConnection(url) {
  const client = new pg.Client({ connectionString: url, ssl: sslFor(url), connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    await client.end().catch(() => {});
  }
}

export async function closePool() {
  if (pool) await pool.end().catch(() => {});
  pool = null;
}
