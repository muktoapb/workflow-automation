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
| Hosted | `src/login.js`, `scripts/hosted/` | Optional: MuktoOS on a server behind HTTPS, one owner login (see "On a server") |
| Server status | `src/status.js` | The Servers page shows each server's load, memory, disk and uptime (one look-only command over SSH); Home shows the machine MuktoOS runs on, in more detail |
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

**The same folders on two MuktoOS copies.** If MuktoOS also runs on a server (see "On a server" below), Settings →
Agent folders → *Keep the same as on another MuktoOS* takes the SSH login of the user it runs as there, for example
`muktoos@my-server`. The Mac then brings both sides in line every few minutes, and on **Sync now**:

- What people and agents wrote travels both ways: the notes in `AGENTS.md`, `WORKLOG.md`, your own lines in `.env`,
  and any other file up to 1 MB. `.git` and `node_modules` are left alone.
- What each MuktoOS writes itself stays its own: its block in `AGENTS.md` and the managed keys in `.env`. The two
  copies have their own database, so these differ.
- A file changed on both sides is merged line by line (`git merge-file --union`, so the Mac needs git). Where both
  changed the same or neighbouring lines, both versions are kept.
- Only projects that have a folder on both sides are synced. Nothing is ever deleted: a file you remove comes back
  from the other side, so remove it on both. A file that is not text and changed on both sides is left alone and
  named in Settings.
- The login on the server needs your Mac's SSH key, and `sha256sum`, `base64` and `find` (any Linux has them).

### Terminal: run any command in a project's Mac folder

Projects → **Terminal** (shown when a Mac folder is linked) runs any command in that folder, in your login
shell, like Terminal.app: `npm install`, `npm run dev`, `git pull`, `docker compose up`… One-click buttons come
from `package.json` scripts, compose files and `artisan`. Output is live, localhost URLs become **Open** links,
**Stop** ends the command and its children, and quitting MuktoOS stops everything still running.
Commands start only from the Mac itself (not from a paired phone).

The AI never runs commands. In a Mac session it can *suggest* one (`suggest_command`); it appears with a
**Run it** button and nothing runs until you click. Afterwards the AI reads the output (`command_output`)
to check its work or fix errors.

### Home and Servers

**Home** shows what is waiting for you, the numbers, AI usage and the machine MuktoOS itself runs on (**This Mac**,
or **This server** on a server copy): CPU load over 1, 5 and 15 minutes, memory, swap, disk, the system and processor,
how long it and MuktoOS have been running, and the five programs that hold the most memory (their names only).
It is read on the machine itself, kept for a minute, and refreshed every minute while Home is open.

**Servers** shows one card per server you added: online or not reachable, CPU load, memory, disk and how long it has
been running, with its projects and its buttons (AI chat, SSH test, Scan, Rename). It is read with one look-only
command over SSH (`src/status.js`), kept for a minute, and refreshed every minute while the page is open.
A value a server does not report (shared hosting often hides load and disk) shows as a dash.

A run (update WordPress, deploy, check, clear cache) is started from a project's page and has a page of its own with
its log; a project's page lists its recent runs.

### Tasks: a board the AI works from

**Tasks** in the menu is a board with three fixed columns: To do, Doing, Done.

- **New task** (or "+ Add a task" in a column): a title, details, and the **project** it is for, chosen from your
  projects ("No project" makes it a note for yourself). **Pictures** can be added, pasted or dropped: screenshots of the
  problem, a design to follow.
- **Approve** on a card gives it to the AI. You pick the AI provider (Claude, Gemini, Codex), its model, and how much it may do:
  - *Full access*: the AI does the task without asking again. On a server it backs up every file before changing it.
    Only at this MuktoOS itself, never from a linked phone (the same rule as in a chat).
  - *Ask first*: the AI looks, shows a plan in the chat and changes nothing until you approve the plan there.
- The card then follows the AI: **AI working…** in Doing, and **AI finished** in Done with the AI's report on the card,
  so opening the task later shows what was done. If the AI stopped for you instead, the card says so (**AI needs you**
  for a plan or an OK, **AI replied** for a question, **AI failed** with **Try again**) and **Open the chat** takes you
  to every step. Home shows how many tasks wait for your approval or for an answer.
- **Try again** on a failed card asks the same and goes on in the same chat, with another provider or model if you pick one.
- The AI works where the project is: on its server, or in its folder on the Mac. The project list of a task offers only
  projects this MuktoOS can reach: on a server copy, projects that only have a folder on the Mac are left out. A card that
  already has such a project is marked **Mac only** and has no Approve button.
- With a mouse, drag a card to another column or place. On the phone, tap the card and pick the column.
- **Delete** removes the card and its pictures (**Clear** on Done does that for every finished card). The chat with the
  AI stays under AI chats. A card the AI is working on cannot be deleted: stop the AI in the chat first.
- The board updates by itself on every open device.

Pictures are files in MuktoOS's settings folder (`tasks/<id>/`, owner-only) on the computer or server MuktoOS runs on;
only real PNG, JPG, GIF and WebP files are kept, 10 per task, 10 MB each. The AI gets copies in its chat's folder.
Nothing starts without your Approve. The board is `src/tasks.js` (`/api/board`), giving a card to the AI is `src/taskagent.js`.

### MCP server: the task board for your own AI agent

**Settings → MCP server** lets an AI agent of your own, on your Tailscale network, work with the task board through the
Model Context Protocol. It is off until you turn it on. The code is `src/mcp.js` (official MCP SDK).

| | |
|---|---|
| Endpoint | `POST http://<tailscale-address>:8787/mcp` (the Tailscale IPv4 address or the MagicDNS name), or `POST https://<magicdns-name>/mcp` through Tailscale Serve (see *The https address*) |
| Transport | Streamable HTTP, stateless: JSON-RPC 2.0 in, plain `application/json` out. No session, no event stream; `GET /mcp` is 405 |
| Protocol versions | 2025-11-25, 2025-06-18, 2025-03-26 |
| Sign-in | `Authorization: Bearer <token>` on every request, `initialize` too; 401 without it, and the answer says what was wrong with the header |
| Health check | `GET /health`, no token: `{"name":"muktoos-mcp","version":"…","status":"ok"}` |

**Tools.** `list_projects`, `list_tasks`, `get_task`, `add_task`, `update_task`, `delete_task`, `list_ai_options`
(the AI providers and their models) and `approve_task` (the AI of this MuktoOS starts on the task, with the provider and
model asked for). Nothing else of MuktoOS is reachable: no files, no commands, no settings, no pictures. What the agent
does is on the board at once, marked "MCP agent", and is named in the log (`[mcp] add_task #12`).

**Turn it on.** Settings → MCP server → **Turn on**. The first time this makes the token and shows it once, with a Copy
button: give it to the agent through the agent's own secret settings, never in a chat. MuktoOS keeps only the token's
SHA-256, so it cannot show it again. The page then shows the address to give the agent.

**A new token (rotation).** **Make a new token**: the old one stops working with the next request, no restart needed.
The token is 32 random bytes, written as 64 characters of 0-9 and a-f, and is compared in constant time.

**What an approval allows.** *When the agent approves a task* is your standing choice, and only you can change it (at the
Mac itself, or signed in on a server copy):
- **Ask first** (default): the AI looks, makes a plan and waits; nothing changes until you approve the plan in MuktoOS.
- **Full access**: the AI does the task at once, on a live site too. The agent cannot ask for this itself.

**Where it listens.** Only on this machine's Tailscale IPv4 address, which MuktoOS asks Tailscale for: not on
`127.0.0.1`, not on the LAN or public address. Never put it behind Tailscale Funnel, a public reverse proxy or a public
domain. Plain HTTP is fine here: Tailscale encrypts the traffic between your devices. The `Host` header is not checked,
so the IP address and the MagicDNS name both work; a request that carries an `Origin` header (one sent by a web page)
is refused. If Tailscale is not up yet when MuktoOS starts, it tries again every half minute.

**The https address.** Some agents keep the token in a secret store of their own and send a stand-in for it, which
their platform swaps for the real token on the way out, and some platforms do that swap only in https requests. Over
plain http the stand-in itself then arrives here, and the answer is 401 "… is a placeholder, not a token". For such an
agent, let Tailscale Serve carry the MCP address over https, still inside the tailnet only (never Funnel):

```bash
tailscale serve --bg --https=443 --set-path /mcp "http://$(tailscale ip -4 | head -1):8787/mcp"
```

The agent then uses `https://<magicdns-name>/mcp`, and Settings shows that address first. `scripts/hosted/tailscale-only.sh`
does this on a server copy. Take it away with `tailscale serve --https=443 --set-path /mcp off`. If you change the MCP
port, run the command again with the new port. Settings warns if Funnel is on for that address.

**Firewall and Tailscale ACLs.** The port must be reachable on the Tailscale interface only. On a server set up with
`scripts/hosted/setup.sh` behind `ufw`, "allow in on tailscale0" plus "deny incoming" already does that: no new rule.
If your tailnet uses ACLs, allow the agent's device to reach this machine on TCP 8787 and nothing more.

**Limits.** 240 requests a minute per caller address; after 10 wrong tokens from one address that address waits up to
5 minutes (429 with `Retry-After`); a request body is at most 256 KB. Through the https address the caller is the
device Tailscale Serve names, so the limits stay per device.

**The log.** What the agent did (`[mcp] add_task #12`) and every refused sign-in with its reason and the caller's
address (`[mcp] 401 for 100.x.y.z: the Bearer token (38 characters, …) is not the current token`): how long the value
was and of what kind, never the value.

**Environment variables** (optional; they win over Settings). Without them everything is set in Settings.

| Variable | Meaning |
|---|---|
| `MCP_HOST` | The address to listen on instead of the Tailscale address MuktoOS finds itself. With `0.0.0.0` your firewall must keep the public internet and the LAN out |
| `MCP_PORT` | The port (default 8787; also in Settings) |
| `MCP_API_TOKEN` | The bearer token, instead of one made in Settings: at least 32 random bytes, for example from `openssl rand -hex 32`. To rotate it, change the variable and restart MuktoOS |

In development: `MCP_PORT=8797 npm start`, then turn the server on in Settings. In production the variables go into the
service (`Environment=` lines of the systemd unit, in a file only root can read) or are left out; never into the repository.

**Settings for the agent** (a placeholder, never a real token):

```json
{
  "mcpServers": {
    "muktoos": {
      "type": "http",
      "url": "http://TAILSCALE-ADDRESS:8787/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}
```

**When it does not work**

| What you see | Look at |
|---|---|
| Connection refused, or it hangs | Is the MCP server on in Settings, and does the section say "On"? Is Tailscale running on both devices (`tailscale status`)? Use the Tailscale address, not `127.0.0.1` or the public address. Try `curl http://<tailscale-address>:8787/health` from the agent's device |
| "On, but not reachable" in Settings | The line under it says why: Tailscale is not running, or the port is taken (set another port) |
| 401 | The answer and the log (`[mcp] 401 for …`) say which: no `Authorization: Bearer <token>` header, a header in another form, or a token that is not the current one (make a new token and give it to the agent) |
| 401 "… is a placeholder, not a token" | The agent's platform did not put the real token in place of its stand-in. Give the agent the https address (see *The https address*) |
| 429 | Too many requests, or too many wrong tokens from that device: wait the seconds in `Retry-After` |
| 403 "Requests from web pages are refused" | The client sends an `Origin` header: use an MCP client, not a browser page |
| 406 or 415 | Send `Accept: application/json, text/event-stream` and `Content-Type: application/json` |
| Health works on the machine itself but not from the agent | A firewall on the machine does not allow the Tailscale interface, or a Tailscale ACL does not allow that device to reach port 8787 |
| A tool answers with an error in words | That is a rule of the board itself, and the words say which: the task's project cannot be worked on from this MuktoOS, the AI is still working on the task, the AI waits for you in the task's chat |

### Server chats: an AI for a whole server

**Servers → AI chat** starts a chat about the server itself instead of one project: disk, memory and load, logs, a service
or container that keeps failing. The AI has no SSH of its own. MuktoOS runs each command, so the usual doors apply:

- **Looking** works right away, through a read-only guard. It follows a command through wrappers (`sudo -n`, `env X=1`,
  `xargs -I {}`) and knows the admin tools: `systemctl status` passes, `systemctl restart` does not; `docker ps` and
  `docker logs` pass, `docker rm` and `docker exec` do not.
- **Changing** anything needs a plan with the exact commands and your **Approve**. A server has no automatic undo, so the
  plan names the copies to keep (the AI is told to copy a config file before it edits it and to test before it reloads).
- **Never**: `.env` files, private keys and password hashes are refused in every command, in project chats too.
- Access starts at **Ask first**. **Read only** removes the write tools; **Full access** drops the plan and asks you to confirm.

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
MuktoOS because it starts the AI. The Mac app asks for the three folders as soon as it opens, so a chat is not
interrupted later. No app can skip these questions. macOS asks again only when the Mac app itself changes
(`scripts/mac/main.swift` or its Info.plist): the app is signed ad hoc, so a changed app counts as a new one.
Rebuilding without changes keeps the permissions.

### Screenshots in chat

Any AI can call the `screenshot` tool, and you can simply ask for one ("show me the home page"). MuktoOS loads
the page in a hidden Chrome on the Mac (a fresh, logged-out profile each time) and puts the picture in the chat,
desktop or phone size. A server chat can photograph its own project's live site; a chat on the Mac copy also the
dev server on this Mac (`local_port`); a "This Mac" chat any web page, once it may act. Pages behind a login
(wp-admin) cannot be photographed. Needs Google Chrome, Chromium, Edge or Brave.

Every screenshot is shown in the chat and a copy is kept in `~/Pictures/MuktoOS Screenshots/<project>/`
(**Show in Finder** under the picture). Clicking a picture in the chat opens it large inside the app.

A "This Mac" chat that may act can also take a picture of the Mac's own screen (`screen: true`): every display,
one picture each, everything visible on it. macOS only allows it after MuktoOS is switched on under System Settings → Privacy &
Security → Screen & System Audio Recording.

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
**Settings → AI → Keep AI backups for** days (default 30; 0 keeps them forever), once a day and from the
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

Keep the vendor zips in `~/MuktoOS Premium/plugins/` and `~/MuktoOS Premium/themes/` (Settings → Plugins & themes → Open folder).
No renaming: MuktoOS reads each zip's slug and version from the plugin header or theme `style.css`.
When a site has an older version, the update run uploads the zip over SSH and installs it.
A cloud bucket is optional (Settings → Plugins & themes); the newest version from any source wins.

**A web address of your own instead of, or next to, the folder.** Handy when MuktoOS runs in two places: both read the
same zips. Put the zips in a folder on your hosting (for example `https://files.example.com/premium/`, with `plugins/`
and `themes/` inside if you like), switch on the file listing for that folder and protect it with a password, both in
the hosting panel or with an `.htaccess` like the one below. Then fill in **Settings → Plugins & themes → Web address**
with the address, username and password, save, and press **Check now**.

```apache
Options +Indexes
AuthType Basic
AuthName "Files"
AuthUserFile /full/path/outside/the/website/.htpasswd
Require valid-user
```

- MuktoOS reads the page at the address and the folders it links to (two levels), keeps a copy of every zip in its
  settings folder and reads slug and version from inside, so the zips need no renaming here either.
- The copies mirror the address: a replaced zip is fetched again, a removed zip is removed. If the address cannot be
  read, the copies from the last good check are used and the run log says so.
- Update runs upload the copy over SSH: the address and its password never reach a site.
- Only `https://` addresses are accepted. Without a password anyone who finds the address can download your paid
  plugins, and whoever can write to that folder decides what gets installed on your sites: keep it locked.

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

### PageSpeed key for speed work

Speed sessions measure pages with Google PageSpeed Insights before and after each change. Requests without a key
share one small worldwide allowance that is usually used up (error 429), so add your own free key:
[get a key from Google](https://developers.google.com/speed/docs/insights/v5/get-started), paste it under
**Settings → Speed tests**, press **Save**, then **Test PageSpeed**.

### Phone access

Install Tailscale on the Mac and the phone with the same account, enable MagicDNS and HTTPS
certificates in the admin console, then **Settings → Phone access → Turn on phone access** and open the shown
`https://<mac>.<tailnet>.ts.net:8443` on the phone. Approve the 4-digit code on the Mac.
On iPhone use Safari → Share → Add to Home Screen for push notifications (iOS 16.4+).

### On a server: MuktoOS with a login, reachable from anywhere

MuktoOS can also run on a server of yours instead of (or next to) the Mac. Then it is on the internet, and a
username and password are its only door.

```bash
bash scripts/hosted/deploy.sh root@your-server os.example.com             # first time: sets the server up too
bash scripts/hosted/deploy.sh root@your-server os.example.com cloudflare  # the same, when the name goes through Cloudflare's proxy
bash scripts/hosted/deploy.sh root@your-server                            # later: new code only
```

The name must already point at the server (a DNS A record). The first run installs PostgreSQL, Node.js and Caddy
on a fresh Ubuntu or Debian, makes a system user `muktoos`, a database, a service (`muktoos.service`) and an SSH
key for it, and prints two things: that key's public half, and a one-time **setup code**.

- **Login:** open the address, enter the setup code, and choose a username and a password (10 characters or
  more). The code works once; it sits in a file on the server so a stranger who finds the address first cannot
  claim it. Change the password or sign out other browsers under **Settings → Login**.
- **How the login is kept:** the password as a salted scrypt hash, a signed-in browser as the SHA-256 of a random
  cookie value (HttpOnly, Secure, SameSite=Strict), both in the server's `~/.muktoos/config.json` (mode 600).
  Five wrong tries per address and twenty in total within 15 minutes, then a wait. A browser stays signed in for
  30 days after its last visit.
- **Servers:** add the printed public key to each server MuktoOS should reach (`~/.ssh/authorized_keys`).
- **AI chats:** install the AI's own program for the `muktoos` user and sign in to it yourself, for example
  `ssh -t root@your-server 'runuser -l muktoos -c claude'`. On a server without a browser, sign in to Codex with
  `codex login --device-auth`; Antigravity (`agy`) prints a link to open on your own computer.
- **Only through Tailscale:** to close the public website and public SSH, install Tailscale on the server and join
  your tailnet (`tailscale up`), switch off key expiry for the server in the Tailscale admin console, connect over
  the Tailscale address, and run `bash /opt/muktoos/scripts/hosted/tailscale-only.sh` as root. MuktoOS is then at
  `https://<server>.<tailnet>.ts.net` with a certificate from Tailscale; the login stays. The firewall undoes itself
  after 5 minutes unless you confirm it, so a mistake cannot lock you out. Later updates: `deploy.sh root@<server>`
  with the Tailscale name.
- **Codex on Ubuntu 23.10 or later:** Ubuntu blocks the sandbox Codex fences itself in with, and Codex then fails
  with `bwrap: loopback: Failed RTM_NEWADDR`. Run `bash /opt/muktoos/scripts/hosted/allow-codex-sandbox.sh` once
  as root: it installs Ubuntu's bubblewrap and adds one AppArmor rule for it, nothing else.
- **Not on a server:** everything that needs the Mac itself: the "This Mac" chat, Mac copies of projects,
  Terminal buttons, Finder buttons and phone linking over Tailscale.
- **Behind Cloudflare:** set its SSL mode to Full. Caddy starts with a certificate it signs itself and replaces
  it with a public one when it can get it.

A hosted MuktoOS has its own database: it does not share projects with the one on your Mac.

## Tests

```bash
npm test
```

## Troubleshooting

- **Permission denied (publickey):** add your public key (Settings → SSH key) in the site's hosting panel.
- **WP-CLI out of memory / DB connection errors:** check `wp --info`; try `WP_CLI_PHP_ARGS='-d memory_limit=512M'`.
- **Edited config.json by hand, nothing changed:** stop the app first; it caches and rewrites the file.
- **Hosted: forgot the password:** on the server, as root: stop the service, remove the `"login"` part from
  `/home/muktoos/.muktoos/config.json`, start the service, and read the new setup code from
  `/home/muktoos/.muktoos/setup-code`.
- **New feature returns 404:** an old `npm start` server is still running; quit it and open via the app.
- **Phone: "site can't be reached":** another program may hold port 443 (we use 8443), or the phone is on a different Tailscale account (`tailscale status`).
- **App logs:** `~/Library/Logs/MuktoOS.log`.
