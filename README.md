# MuktoOS

Maintains many WordPress sites from one computer over SSH + WP-CLI: core, plugin and
premium-plugin updates, cache clearing, before/after health checks, a log of every step,
and Claude-assisted speed/SEO work that changes nothing until you approve it.
Built from a WordPress fleet automation guide.
ClickUp integration is not included yet.

**Local-first, shared data.** Nothing runs in the cloud. Each team member runs the app on
their own machine with their own SSH key and Claude login. Only data (sites, runs, logs,
AI sessions) lives in a shared Postgres database. Secrets stay in `~/.muktoos/config.json` (mode 600).

## Requirements

- Node.js 18.17+
- A Postgres database (Neon, Supabase, Railway or local)
- SSH key access to each site and WP-CLI (`wp`) on each server
- Optional: [Claude Code](https://docs.anthropic.com/en/docs/claude-code) logged in (`claude`) for AI sessions
- Optional: an S3-compatible bucket for premium plugin zips, Tailscale for phone access

## Start

```bash
npm install
npm start            # opens http://localhost:4517 → setup page asks for the database URL
npm run install-app  # optional: builds ~/Applications/MuktoOS.app (needs xcode-select --install)
```

Add sites in **Sites** (one at a time, or import `domain,hostname,username[,port][,tags]` lines),
press **SSH test**, then run **Check** once so the WordPress path is found.
`npm run import-sites sites.csv` does the import from the command line.

## How it works

| Part | File | Notes |
| --- | --- | --- |
| Config | `src/config.js` | Secrets only here; masked before reaching the browser |
| Database | `src/db.js` | Idempotent migrations on first use; crashed runs on this machine marked `interrupted` |
| SSH | `src/ssh.js` | System `ssh`, BatchMode, ControlMaster reuse, `accept-new` host keys |
| Runner | `src/runner.js`, `src/wp.js` | Sites one at a time, per-site DB lock, safe stop, batched logs + SSE |
| Premium plugins/themes | `src/spaces.js` | `<slug>-<version>.zip` in a private bucket (themes in a `themes/` folder), 15-min signed URLs |
| AI | `src/ai/*` | Claude Code CLI headless; only the app's MCP tools; plan → approval → backup → change |
| Phone | `src/remote.js`, `src/push.js` | `tailscale serve` on :8443, device approval on the Mac, web push |
| UI | `public/` | Plain JS, hash router, no build |
| Mac app | `scripts/mac/main.swift` | WKWebView window; starts/stops the server |

### Projects of any type (WordPress, Laravel, Node/Next.js, Docker, static)

- **Servers** page: add an SSH login once, test it, then **Scan** to find every project on it. Types come from marker files
  (`wp-load.php`, `artisan`, `docker-compose.yml`, `package.json`, `index.html`); domains from WordPress or nginx/Apache config.
- **Projects** page: each project has a type, a server folder, an optional **Mac folder**, a git branch, and build/restart
  commands (empty = the type's default; Node restarts the pm2 process running from the folder).
- **Deploy** (Run page or a project's button): refuses if files were edited directly on the server, then
  `git fetch` → fast-forward → build → restart → health check. On any failure it resets to the previous commit,
  rebuilds and restarts. Laravel migrations that already ran are not undone.
- **Mac vs server**: commits on the Mac that are not live yet, unpushed commits, uncommitted changes.
- **Claude on the Mac copy**: reads the linked folder; Edit/Write are allowed only after you approve a phase, only inside
  that folder, never `.env` or `.git`. A git snapshot (plus a copy of untracked files) is taken at each approval;
  **Undo** puts the folder back exactly. Claude cannot commit, push or deploy. The server stays read-only in these sessions.

### Docker servers (Dokploy, Coolify, compose)

Scan also reads Docker (with `sudo -n docker` when the login is not in the docker group): every compose stack and
Dokploy app, with domains from the Traefik `Host()` rules. Dokploy's own services are skipped.
- **WordPress in a container**: every MuktoOS command (updates, checks, cache, AI tools, backups, Undo) runs in a
  throw-away `muktoos-wp-cli:1` container (built once on the server from `wordpress:cli` plus the MySQL 8 sign-in
  plugin) that shares the site's files, network and `WORDPRESS_*` settings, as www-data. Backups live on the host in
  `~/.muktoos-docker/<container>/.app-backups`.
- **Apps** (Node, static, other stacks): check = container state + health check. Deploys stay with Dokploy.

### Agent folders: shared context for every AI agent

Every project on a server gets a folder in `~/MuktoOS Projects/<domain>/` (change it in Settings), so any AI agent
(MuktoOS's own sessions, or Claude Code / Codex / Gemini / Cursor started in that folder) works from the same facts:
- `AGENTS.md`: the project, server, access, deploy steps, rules for agents, and recent MuktoOS activity.
  MuktoOS rewrites only its marked block; your **Notes** section is kept. `CLAUDE.md` and `GEMINI.md` import it.
- `WORKLOG.md`: an append-only log every agent adds to when it finishes. MuktoOS adds run results and AI reports.
- `.env` (mode 600, git-ignored): SSH host/user/port, the ssh command, server folder, site URL, refreshed by
  MuktoOS; below the "Yours" line, your own logins (WP admin, hosting panel…), never changed. No password is copied
  off the server.

MuktoOS's own AI sessions get your Notes and the end of the work log as context. They never get `.env`.
Projects → **Agent folder** opens it. Agents started there by hand run with their own permissions, not MuktoOS's guards.

### Terminal: run any command in a project's Mac folder

Projects → **Terminal** (shown when a Mac folder is linked) runs any command in that folder, in your login
shell, like Terminal.app: `npm install`, `npm run dev`, `git pull`, `docker compose up`… One-click buttons come
from `package.json` scripts, compose files and `artisan`. Output is live, localhost URLs become **Open** links,
**Stop** ends the command and its children, and quitting MuktoOS stops everything still running.
Commands start only from the Mac itself (not from a paired phone).

The AI never runs commands. In a Mac session it can *suggest* one (`suggest_command`); it appears with a
**Run it** button and nothing runs until you click. Afterwards the AI reads the output (`command_output`)
to check its work or fix errors.

### This Mac: a chat for the whole computer

**Home → This Mac** starts a chat that is not tied to a project: tidy Downloads, find a file, download
something, open a page or an app. It can only be started at the Mac itself (it can be continued from the phone).

| Access | What the AI can do |
| --- | --- |
| Ask first (default) | Look at files. To act it must show a plan; it gets commands, downloads and file changes only after **Approve**, for that one plan |
| Read only | Look, nothing else |
| Full access | Act without a plan (Mac only, after a warning) |

There is **no undo** in these chats (no snapshots, no backups): the AI is told to move files to the Trash
instead of deleting them and to ask before deleting, installing, sending or paying.

Off limits in every mode: `~/Library` (browser data, keychains, mail, app settings), `~/.ssh`, `~/.config`,
`~/.aws`, other AI tools' logins, shell history, MuktoOS's own settings and every `.env` file.

| AI | How the limits are held | Opening things |
| --- | --- | --- |
| Codex | Its sandbox: nothing outside the home folder, off-limit places unreadable even for shell commands, internet only when it may act | Cannot start apps itself; uses the `open_on_mac` tool |
| Claude | File tools are blocked from the off-limit places. Shell commands (only once it may act) are **not** fenced in: there it is a rule the AI follows | `open_on_mac`, shell, and web pages through the Claude extension in Chrome |
| Gemini | Works in Desktop, Documents and Downloads only; `.env` files there and the off-limit places are blocked | `open_on_mac` |

`open_on_mac` is run by MuktoOS, not by the AI: it opens a web address, an app by name, a document or a
folder. Anything that would run when opened (scripts, apps given by path, installers) is only shown in Finder.

macOS asks once for Desktop, Documents and Downloads, and for controlling another app; the question names
MuktoOS because it starts the AI. Rebuilding the Mac app makes macOS ask again.

### Codex

A third AI engine, on your ChatGPT plan (`codex login` once). MuktoOS runs `codex exec` with your own
`~/.codex/config.toml` ignored and a per-chat sandbox: server chats get no shell at all (only MuktoOS tools); Mac
chats can read the linked folder but not `.env` files or anything outside it, edit only after approval (or Full
access), and reach the network only with Full access. Codex chats appear in Codex's own session history.

### Files in chat

Attach up to 10 files of any kind (25 MB each, 100 MB per message) with **+**, paste or drag-and-drop. They are stored
in the chat's folder under the config dir and deleted with the chat. Each AI opens them itself: Claude and Gemini with
their file-reading tool, Codex with a read-only sandboxed shell (images go to Codex directly). Text, code, logs, CSV,
JSON, PDFs and images work best; archives and Office files depend on the AI and the chat's access. `.env` files are
refused. In the chat, images show as thumbnails; other files open in Finder (Mac) or download (phone), never inline.

### Backup cleanup

AI-chat backups live on each site's server (`~/.app-backups/session-<chat>/`). MuktoOS deletes them after
**Settings → Delete AI backups on servers after** days (default 30; 0 keeps them forever), once a day and from the
"Delete old backups now" button. Deleting a chat deletes its server backups too. Deleted backups stay listed in the
chat, marked "deleted from server", and can no longer be restored.

### Chat controls: AI, model and access

Each chat's header switches, from the next message:
- **AI**: Claude or Gemini (Antigravity). The new AI continues from a summary of the conversation.
- **Model**: Claude's Fable, Opus, Sonnet or Haiku, or any model Antigravity offers (`agy models`); Default uses Settings.
- **Access**: **Read only** (looks, changes nothing; enforced by the tools), **Ask first** (plan, then the Approve button),
  or **Full access**. On a Mac folder, Full access runs commands and edits without approval after a git snapshot (Undo
  restores files, not what commands did elsewhere). On a server, it changes the live site without a plan but still backs
  up before every change. Full access can only be switched on at the Mac, never from a phone.

### AI engines: Claude or Gemini (Antigravity)

Each AI session runs on one engine, picked when it starts (default in Settings → AI):
- **Claude**: the Claude Code CLI on your Claude plan.
- **Gemini (Antigravity)**: the Antigravity CLI (`agy`, `~/.local/bin/agy`) on your Google AI plan.
  Gemini CLI is not used: Google no longer accepts personal-plan logins there.

Both follow the same rules. Server sessions only get MuktoOS's guarded tools. Mac sessions read the
linked folder and can write there only after approval, never `.env` or `.git`, with no shell commands.
For Antigravity these limits are session-only settings (`--settings`, never saved), and MuktoOS refuses to
start a session if your own Antigravity settings auto-approve actions. In headless mode Antigravity ends
the turn when the AI tries something outside its limits; the session shows why.

### Servers with many websites

- **Sites → Scan server:** lists every WordPress a login can reach (asking each install its own domain) and adds the ones you tick.
- **AI → Ask Claude about a website:** type a domain and a task. MuktoOS checks your servers (or one you pick),
  adds the site if found, and starts a Claude session on the task: audit, plan, your approval.
  If it isn't found, you see which servers and sites were checked.
- Every run re-checks that a site's folder still answers to its domain, so a shared VPS never gets the wrong site updated.
- Logging in as `root` works: `--allow-root` is added to WP-CLI automatically.

### Premium plugins and themes

Keep the vendor zips in `~/MuktoOS Premium/plugins/` and `~/MuktoOS Premium/themes/` (Settings → Open folder).
No renaming: MuktoOS reads each zip's slug and version from the plugin header or theme `style.css`.
When a site has an older version, the update run uploads the zip over SSH and installs it.
A cloud bucket is optional (Settings); the newest version from either source wins.

### Update run, per site

connect (`wp --version`) → locate WordPress → health check → inventory → core update →
wp.org plugins and themes one by one → premium plugins and themes from the bucket (or their licensed package) →
verify versions and that nothing got deactivated → clear caches (only if something changed) →
health check. HTTP 5xx or a PHP fatal error marks the site red.

### AI safety rules (enforced in `src/ai/tools.js`)

1. Claude has no shell or file tools: only the app's tools, forwarded by `mcp-bridge.js`.
2. `ssh_read` rejects anything that could write (redirects, rm/mv, `sed -i`, interpreters, `wp … update`, SQL writes…).
3. Every change needs a plan, an approved phase, a backup, no running update on the site,
   and a second confirmation when it touches existing SEO data (Yoast, Rank Math, AIOSEO, SEOPress).
4. Backups live on the server in `~/.app-backups/session-<id>/`; any backup or the whole session can be undone.

### Phone access

Install Tailscale on the Mac and the phone with the same account, enable MagicDNS and HTTPS
certificates in the admin console, then **Settings → Turn on phone access** and open the shown
`https://<mac>.<tailnet>.ts.net:8443` on the phone. Approve the 4-digit code on the Mac.
On iPhone use Safari → Share → Add to Home Screen for push notifications (iOS 16.4+).

## Tests

```bash
npm test
```

## Troubleshooting

- **Permission denied (publickey):** add your public key (Settings → SSH) in the site's hosting panel.
- **WP-CLI out of memory / DB connection errors:** check `wp --info`; try `WP_CLI_PHP_ARGS='-d memory_limit=512M'`.
- **Edited config.json by hand, nothing changed:** stop the app first; it caches and rewrites the file.
- **New feature returns 404:** an old `npm start` server is still running; quit it and open via the app.
- **Phone: "site can't be reached":** another program may hold port 443 (we use 8443), or the phone is on a different Tailscale account (`tailscale status`).
- **App logs:** `~/Library/Logs/MuktoOS.log`.
