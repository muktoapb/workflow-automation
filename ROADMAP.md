# MuktoOS: what to add next

Ideas and a recommended order, last updated on 2026-12-06. Nothing in this file is built unless it says so.
Sizes are rough: **S** = an afternoon, **M** = a few sessions, **L** = more than that.

## Where things stand

Built so far: projects and servers, update / check / deploy runs, AI chats on a project (live site or Mac copy),
a chat for the whole Mac, a chat for a whole server, screenshots in chat, phone access over Tailscale,
AI usage and server status on Home, the task board the AI works from, an MCP server for your own AI agent over
Tailscale, and a hosted mode: MuktoOS on a server with a login (README, "On a server").

## 1. Tasks: built

A board like Trello under **Tasks** in the menu: three fixed columns (To do, Doing, Done) and cards.

- A card has a title, details, a project and pictures. Drag it with the mouse; on the phone tap it and pick the column.
- **Approve** gives a card to the AI, with the provider, model and access you pick. The AI's report is written on the card.
- The board updates by itself on every open device.

Left out on purpose, to keep it simple: custom columns, due dates, labels and repeating tasks. Each can be added later
without changing what is there.

## 2. Other AI agents (Muse and others) through an MCP server

**Decided:** other AI agents do not get their own integration inside MuktoOS. MuktoOS offers one MCP server, and
any agent that can use MCP connects to it.

**Built, for Tailscale:** Settings → MCP server (README, "MCP server"). It differs from the plan below in three ways:
it has one token, not a key per agent; it can also approve a task, with the access you set in Settings (Ask first
unless you choose Full access); and it listens only on the machine's Tailscale address. The public door further down
is not built.

### What was planned

- **First: the task board only.** List the cards, add a card, move a card, edit a card, list the projects (names only,
  so a card can be linked). That is enough to say "add a task: renew the certificate on project X" to an agent.
- **Not at first:** server commands, AI chats, approvals, settings. Those stay inside MuktoOS, where every change needs
  a plan and your Approve. They can be added one by one, each with its own check.
- **Access:** a secret key made in Settings and sent with every request. One key per agent, each removable.
- This is a second door, separate from the tools MuktoOS gives its own AI chats. Those are tied to one chat and its rules
  and stay as they are.

### Can Muse reach it when MuktoOS is on Tailscale?

It depends on where the agent runs, not on which AI it is.

| Where the agent runs | Reaches MuktoOS? | What it needs |
|---|---|---|
| On the Mac itself: Muse Code, Claude Code, Codex, Gemini CLI | Yes | Nothing new. It connects to MuktoOS on the Mac directly. |
| On another of your devices that is on your Tailscale network | Yes | The key, and the Mac's Tailscale address. |
| In the vendor's cloud: the Muse app, ChatGPT, claude.ai connectors | **No, not over Tailscale alone** | A public HTTPS address (see below). |

Why the cloud ones cannot: the connection is made from the vendor's servers, and those are not devices on your
Tailscale network. Your phone being on Tailscale does not help, because the phone only shows the chat; the tool call
comes from the cloud.

What the sources say about Muse:

- **Muse Code** (Meta's terminal agent) takes MCP servers in its settings file, either started as a local program or
  reached at a URL with headers: [Muse Code: extending](https://dev.meta.ai/docs/muse-code/extending). It runs on your
  Mac, so it fits the first row.
- **The Muse app** can build a "custom connector" for a service that is not in its list, and Meta does not review such
  connectors: [How Muse works with Connectors](https://www.meta.com/help/artificial-intelligence/1687253048996149/).
  Third-party guides say the service must be on a public HTTPS address because Muse runs in Meta's cloud
  ([one guide](https://anythingmcp.com/guides/clients/muse), [another](https://www.sprites.ai/muse/mcp)). Meta's own
  page does not spell out the address rules, and whether this works from inside WhatsApp was not confirmed.

### The public door: a hosted MuktoOS

**Update:** MuktoOS can now run on a server with a public HTTPS address and a login (README, "On a server").
That is the public address a cloud agent needs, so Tailscale Funnel on the Mac is no longer the only way.
The MCP server does not use that address: it is reachable over Tailscale only. A public door for cloud agents is not built.

The notes below are about the other way, Funnel on the Mac.

[Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel) gives one port of the Mac a public HTTPS
address with a valid certificate. It is off by default and is switched on in the Tailscale admin console. Tailscale's
own warning: do not use it for services that hold sensitive data or are not meant to be public.

If this door is opened, the rules would be:

- Only the MCP address is public, on its own port. The MuktoOS pages stay private.
- Only the task tools, never server commands or approvals.
- A key or sign-in on every request, a limit on requests per minute, and a log of every call.
- One switch in Settings closes it again.
- The Mac must be on and awake for it to answer.

Opening it is your decision: it is the first part of MuktoOS that the internet could reach.

### Sizes

- MCP server with the task tools, over Tailscale: built.
- Public door with Funnel, sign-in, limits and the log: **M**.

## 3. Message channels (parked)

WhatsApp or Telegram as a way to send tasks to MuktoOS. Parked, because an AI agent with the MCP server above covers
the same need. Kept here in case it comes back.

- **WhatsApp**: the official Business Platform needs a Meta business account, a number for the bot and the same kind of
  public HTTPS address. Free-form replies work only within 24 hours of your last message. Check the current cost on
  [WhatsApp pricing](https://developers.facebook.com/docs/whatsapp/pricing). Unofficial WhatsApp-Web libraries break
  WhatsApp's terms and can get the number banned.
- **Telegram**: a bot can be asked for new messages from the Mac itself, so nothing is opened to the internet.
- **For either**: only your own number or ID is accepted, and approving a plan stays inside MuktoOS.

## 4. Smaller things

| Idea | What you get | Size |
|---|---|---|
| Tasks on Home | A count of open cards and the top three on the Home page | S |
| Server page shows its chats | Find earlier server chats from the Servers page, not only under AI | S |
| Scheduled checks | A daily health check of every project and server while the Mac is on, with a morning summary | M |
| Alerts | Phone notification when a site is down, a certificate is about to expire or a disk is nearly full | M |
| Before/after pictures on updates | Every update run photographs key pages before and after, side by side | S–M |
| Speed history | PageSpeed score per project over time (needs the PageSpeed key in Settings) | S |
| Monthly report per project | Updates done, uptime, speed, as a page or PDF to send to a client | M |
| Search everything | The search bar on top finds tasks, chats, runs and servers, not only projects | S |
| Dark mode | A switch like the one in the reference design | M |
| Mac app signing | macOS stops asking for folder and screen permission again after each app update | S |
| Ready to share | First-run setup guide and sample data for other people who install it from GitHub | M |

## Suggested order

1. **A second step at sign-in** (a code from an authenticator app) for the hosted copy.
2. **Scheduled checks and alerts**: they can add cards to the board by themselves.
3. **The monthly report.**
