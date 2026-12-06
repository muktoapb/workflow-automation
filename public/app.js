// MuktoOS UI: hash router, one async view per page, live updates over SSE.
// No framework, no build. All user/remote text goes through esc().

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'LOGIN') { location.href = `/login${location.hash}`; return new Promise(() => {}); } // signed out: this page is over
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { code: data.code, status: res.status, data });
  return data;
}

function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 7000 : 3500);
}
const fail = (e) => toast(e.message || String(e), 'error');
// At the Mac itself, in the Mac app: Finder, the folder picker, Terminal buttons. Never on a hosted MuktoOS.
const atMac = () => config.local && !config.hosted;

const time = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const when = (d) => (d ? new Date(d).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const STATUS_WORDS = { idle: 'your turn', working: 'working…', awaiting_approval: 'needs your approval', awaiting_confirmation: 'needs your OK',
  completed: 'finished', completed_with_errors: 'finished with errors', done: 'done', ok: 'ok', partial: 'partly done', interrupted: 'stopped early', busy: 'busy' };
const badge = (s) => `<span class="badge ${esc(s)}">${esc(STATUS_WORDS[s] || String(s || '—').replace(/_/g, ' '))}</span>`;
const KIND_WORDS = { update: 'Update WordPress', check: 'Check', cache: 'Clear cache', deploy: 'Deploy', chat: 'Chat', speed: 'Speed update', seo: 'SEO update', task: 'Task' };
const kindWord = (k) => KIND_WORDS[k] || k;

function md(src) {
  const blocks = String(src || '').split(/```/);
  return blocks.map((b, i) => {
    if (i % 2) return `<pre><code>${esc(b.replace(/^\w*\n/, ''))}</code></pre>`;
    const lines = esc(b).split('\n');
    let out = '', list = false, table = [];
    const inline = (s) => s.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    const flushTable = () => {
      if (!table.length) return;
      out += `<table>${table.filter((r) => !/^\|?\s*:?-{3,}/.test(r)).map((r) => `<tr>${r.replace(/^\||\|$/g, '').split('|').map((c) => `<td>${inline(c.trim())}</td>`).join('')}</tr>`).join('')}</table>`;
      table = [];
    };
    for (const l of lines) {
      if (/^\s*\|/.test(l)) { table.push(l.trim()); continue; }
      flushTable();
      const li = l.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
      if (li) { if (!list) { out += '<ul>'; list = true; } out += `<li>${inline(li[1])}</li>`; continue; }
      if (list) { out += '</ul>'; list = false; }
      const hd = l.match(/^(#{1,4})\s+(.*)/);
      if (hd) out += `<h3>${inline(hd[2])}</h3>`;
      else if (l.trim()) out += `<p>${inline(l)}</p>`;
    }
    flushTable();
    if (list) out += '</ul>';
    return out;
  }).join('');
}

function modal(html, onMount) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal">${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) close(); });
  document.body.append(bg);
  onMount?.(bg, close);
  return close;
}

function notify(title, body, url) {
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(title, { body });
  n.onclick = () => { window.focus(); if (url) location.hash = url.replace(/^\/?#/, '#'); };
}

// ---- live events -----------------------------------------------------------
const bus = new EventTarget();
let es;
function connect() {
  es = new EventSource('/api/events');
  const conn = $('#conn');
  es.addEventListener('hello', () => { conn.classList.add('on'); conn.lastChild.textContent = 'live'; checkBuild(); });
  es.onerror = () => { conn.classList.remove('on'); conn.lastChild.textContent = 'reconnecting'; };
  for (const type of ['log', 'run', 'site', 'finished', 'ai', 'pair', 'pair-closed', 'devices', 'proc', 'procout', 'tasks']) {
    es.addEventListener(type, (e) => bus.dispatchEvent(new CustomEvent(type, { detail: JSON.parse(e.data) })));
  }
}

// ---- stay current --------------------------------------------------------------
// A page left open (the phone's home-screen app above all) would keep running old screens after an update.
// Checked whenever the connection comes back and whenever the page is looked at again.
let loadedBuild = null;
async function checkBuild() {
  let build;
  try { ({ build } = await api('/api/build')); } catch { return; }
  if (loadedBuild === null) { loadedBuild = build; return; }
  if (build === loadedBuild) return;
  // Reload by itself only when nothing typed would be lost.
  const busy = [...document.querySelectorAll('textarea, input[type=text], input:not([type])')].some((el) => el.value.trim()) || $('.modal-bg') || $('#attached .chip');
  if (!busy) { location.reload(); return; }
  if ($('#update-bar')) return;
  const bar = document.createElement('button');
  bar.id = 'update-bar';
  bar.className = 'update-bar';
  bar.textContent = 'MuktoOS was updated. Tap to reload.';
  bar.onclick = () => location.reload();
  document.body.appendChild(bar);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBuild(); });

// ---- pictures open large, inside the app -------------------------------------
// (A new tab would leave the Mac app, and the home-screen app on a phone.)
function showPicture(src, alt = '') {
  const box = document.createElement('div');
  box.className = 'lightbox';
  box.innerHTML = '<button class="lightbox-x" aria-label="Close">✕</button><img>';
  const img = box.querySelector('img');
  img.alt = alt;
  img.src = src;
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
  img.addEventListener('click', (e) => { e.stopPropagation(); box.classList.toggle('zoom'); }); // tap the picture: full size, tap again: fit the screen
  box.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(box);
}
document.addEventListener('click', (e) => {
  const img = e.target.closest('img.msg-img');
  if (!img) return;
  e.preventDefault();
  showPicture(img.currentSrc || img.src, img.alt);
});

let viewListeners = [];
function on(type, fn) {
  const h = (e) => fn(e.detail);
  bus.addEventListener(type, h);
  viewListeners.push(() => bus.removeEventListener(type, h));
}

// Global: run finished / AI needs you → desktop notification; pairing popup on the Mac.
bus.addEventListener('finished', (e) => notify(`Run #${e.detail.id} ${String(e.detail.status).replace(/_/g, ' ')}`, `${e.detail.ok ?? 0} ok · ${e.detail.failed ?? 0} failed`, `#/runs/${e.detail.id}`));
bus.addEventListener('ai', (e) => {
  const s = e.detail.session;
  if (s && ['awaiting_approval', 'awaiting_confirmation', 'done'].includes(s.status)) notify(`AI session #${s.id}: ${s.status.replace(/_/g, ' ')}`, '', `#/ai/${s.id}`);
});
const pairModals = new Map();
bus.addEventListener('pair', (e) => {
  const p = e.detail;
  if (pairModals.has(p.id)) return;
  if ('Notification' in window && Notification.permission === 'granted') new Notification('Link a new device?', { body: `${p.name} · code ${p.code}` });
  const close = modal(`
    <h2>Link a new device?</h2>
    <p class="muted">${esc(p.name)} · ${esc(p.userAgent)}${p.tsUser ? ` · ${esc(p.tsUser)}` : ''}</p>
    <p class="small muted">Approve only if the phone shows the same code.</p>
    <div class="code-big">${esc(p.code)}</div>
    <div class="row" style="justify-content:flex-end">
      <button class="btn" data-deny>Deny</button><button class="btn primary" data-approve>Approve</button>
    </div>`, (el, done) => {
    const decide = (approve) => api(`/api/pair/${p.id}/decide`, { body: { approve } }).then(() => { done(); if (approve) toast(`${p.name} linked`); }).catch((err) => { fail(err); done(); });
    $('[data-approve]', el).onclick = () => decide(true);
    $('[data-deny]', el).onclick = () => decide(false);
  });
  pairModals.set(p.id, close);
});
bus.addEventListener('pair-closed', (e) => { pairModals.get(e.detail.id)?.(); pairModals.delete(e.detail.id); });

// ---- terminal --------------------------------------------------------------
function terminal(el, siteNames) {
  let mode = 'main', filterSite = null;
  const rows = [];
  el.innerHTML = `<div class="term-head"><div class="small muted" data-cap>Live log</div>
    <div class="seg"><button data-m="main" class="on">Main</button><button data-m="all">All</button></div></div><div class="term"></div>`;
  const box = $('.term', el);
  const visible = (r) => (mode === 'all' || r.level !== 'debug') && (!filterSite || r.site_id === filterSite);
  const line = (r) => {
    const d = document.createElement('span');
    d.className = `l ${r.level}`;
    d.innerHTML = `<span class="t">${time(r.created_at)}</span> <span class="s">${esc(siteNames.get(r.site_id) || '')}</span> ${esc(r.message)}`;
    if (r.data?.stdout && mode === 'all') d.title = r.data.stdout;
    return d;
  };
  const render = () => { box.replaceChildren(...rows.filter(visible).slice(-3000).map(line)); box.scrollTop = box.scrollHeight; };
  $$('[data-m]', el).forEach((b) => { b.onclick = () => { mode = b.dataset.m; $$('[data-m]', el).forEach((x) => x.classList.toggle('on', x === b)); render(); }; });
  return {
    add(r) {
      rows.push(r);
      if (!visible(r)) return;
      const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
      box.append(line(r));
      if (stick) box.scrollTop = box.scrollHeight;
    },
    set(list) { rows.length = 0; rows.push(...list); render(); },
    site(id, label) { filterSite = id; $('[data-cap]', el).textContent = label ? `Log · ${label}` : 'Live log'; render(); },
  };
}

// ---- views -----------------------------------------------------------------
let config = null;

async function viewSetup() {
  app.innerHTML = `<h1>Welcome</h1><p class="sub">Connect the shared Postgres database your team uses. It holds sites, runs and logs — never secrets.</p>
  <div class="shell" style="max-width:640px"><div class="card stack">
    <label class="f"><span>Database URL</span><input id="db" placeholder="postgres://user:password@host:5432/dbname" autocomplete="off"></label>
    <p class="small muted">Free options: Neon, Supabase, Railway. The connection is tested before it is saved, and the URL is stored only in <code>${esc(config.configDir)}/config.json</code> (mode 600).</p>
    <p class="small muted">SSH needs no setup: your existing keys, ssh-agent and ~/.ssh/config are used.</p>
    <button class="btn primary" id="save">Test and save</button>
  </div></div>`;
  $('#save').onclick = async () => {
    $('#save').disabled = true;
    try { await api('/api/config', { body: { databaseUrl: $('#db').value.trim() } }); toast('Database connected'); await boot(); }
    catch (e) { fail(e); } finally { $('#save').disabled = false; }
  };
}

// Home dashboard: AI plan limits, chats that need you, recent chats and recently worked projects.
const AI_ICON = {
  claude: '<svg class="ai-ic" viewBox="0 0 24 24" aria-hidden="true"><g stroke="#d97757" stroke-width="2.6" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></g></svg>',
  agy: '<svg class="ai-ic" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="gmn" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4285f4"/><stop offset="1" stop-color="#9b72cb"/></linearGradient></defs><path fill="url(#gmn)" d="M12 2c.6 5.4 4.6 9.4 10 10-5.4.6-9.4 4.6-10 10-.6-5.4-4.6-9.4-10-10 5.400-.6 9.400-4.600 10-10z"/></svg>',
  codex: '<svg class="ai-ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill="#1f2328"/><path d="M7.5 9l3.2 3-3.2 3M12.6 15.4h4" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};
function limitsHtml(name, l, hint, icon = '') {
  name = `<span class="ai-name">${icon}${name}</span>`;
  if (!l) return `<div class="limit"><b>${name}</b><div class="small muted">${hint}</div></div>`;
  const until = (d) => { if (!d) return ''; const m = Math.round((new Date(d) - Date.now()) / 60000); return m <= 0 ? '' : m < 90 ? ` · resets in ${m} min` : m < 2880 ? ` · resets in ${Math.round(m / 60)} h` : ` · resets ${new Date(d).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}`; };
  return `<div class="limit"><div class="row between"><b>${name}</b><span class="small muted">as of ${when(l.at)}</span></div>
    ${l.windows.filter((w) => w.used !== 0 || w.resetsAt).map((w) => (w.used === null ? `<div class="small muted">${esc(w.label)}: has reset since last check</div>`
      : `<div class="small row between" style="margin-top:8px"><span>${esc(w.label)}</span><span class="${w.used >= 90 ? 'hot' : 'muted'}">${w.used}% used${until(w.resetsAt)}</span></div>
        <div class="progress"><div class="${w.used >= 90 ? 'hot' : w.used >= 70 ? 'warm' : ''}" style="width:${Math.max(2, w.used)}%"></div></div>`)).join('')}</div>`;
}
// Line icons on a 24px grid, drawn like the menu's.
const ICON = {
  folder: '<path d="M3 7.5a2 2 0 0 1 2-2h4.2l2 2.3H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  server: '<rect x="4" y="3" width="16" height="7" rx="2"/><rect x="4" y="14" width="16" height="7" rx="2"/><path d="M8 6.5h.01M8 17.5h.01"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 19.5h20"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  pulse: '<path d="M3 12h4l2.5-6 4 12 2.5-6h5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M5 20h14"/>',
  link: '<path d="M9 15l6-6"/><path d="M10.5 6.5l1-1a4.2 4.2 0 0 1 6 6l-1 1M13.5 17.5l-1 1a4.2 4.2 0 0 1-6-6l1-1"/>',
  swap: '<path d="M7 4v16M4 17l3 3 3-3M17 20V4M14 7l3-3 3 3"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 10l3 2.5L7 15M12.5 15H17"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c1.1-3.6 4-5.5 7.5-5.5s6.4 1.9 7.5 5.5"/>',
};
const ico = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;

// Fills Home's live parts: what is waiting, the overview tiles, AI usage, and the recent column.
function renderDash(d) {
  if (!$('#stats')) return; // Home is no longer on screen
  const need = d.chats.filter((c) => !c.working && ['awaiting_approval', 'awaiting_confirmation'].includes(c.status));
  const busy = d.chats.filter((c) => c.working);
  const n = (k, one, many) => (d.tasks?.[k] ? `<a class="banner" href="#/tasks"><b>${d.tasks[k]} task${d.tasks[k] === 1 ? '' : 's'}</b> ${d.tasks[k] === 1 ? one : many} ›</a>` : '');
  $('#waiting').innerHTML = `${n('approve', 'waits for your approval', 'wait for your approval')}${n('answer', 'needs you: the AI stopped on it', 'need you: the AI stopped on them')}
    ${need.map((c) => `<a class="banner" href="#/ai/${c.id}"><b>${esc(c.domain)}</b> is waiting for you: ${esc(STATUS_WORDS[c.status])} ›</a>`).join('')}
    ${busy.map((c) => `<a class="banner quiet" href="#/ai/${c.id}">The AI is working on <b>${esc(c.domain)}</b> ›</a>`).join('')}`;
  const stat = (href, icon, color, value, label) => `<a class="stat" href="${href}"><span class="avatar c-${color}">${ico(icon)}</span>
    <span class="item-main"><b>${value}</b><span class="small muted">${label}</span></span></a>`;
  $('#stats').innerHTML = stat('#/sites', 'folder', 'accent', d.counts.projects, 'Projects') + stat('#/servers', 'server', 'green', d.counts.servers, 'Servers')
    + stat('#/ai', 'bell', 'orange', d.counts.waiting, 'Need your OK') + stat('#/ai', 'spark', 'pink', d.spend.chats, 'AI chats this week');
  $('#usage').innerHTML = `<div class="row between"><h3>AI usage</h3>${config.local ? '<button class="btn sm" id="limrefresh" title="Sends one tiny message to Claude to read the current numbers">Refresh</button>' : ''}</div>
    <div class="card stack" id="limits">${limitsHtml('Claude', d.limits.claude, 'Shown after the next Claude reply, or press Refresh.', AI_ICON.claude)}
      ${limitsHtml('Gemini (Antigravity)', d.limits.agy, 'Antigravity is not signed in or not installed.', AI_ICON.agy)}
      ${limitsHtml(`Codex${d.limits.codex?.plan ? ` <span class="small muted" style="font-weight:400">${esc(d.limits.codex.plan[0].toUpperCase() + d.limits.codex.plan.slice(1))} plan</span>` : ''}`, d.limits.codex, 'Shown after Codex has been used once on this Mac.', AI_ICON.codex)}
      <div class="small muted">Last 7 days in MuktoOS: ${d.spend.chats} chat${d.spend.chats === 1 ? '' : 's'}${d.spend.total ? `, about $${d.spend.total.toFixed(2)} of Claude plan usage` : ''}.</div></div>`;
  $('#dash-side').innerHTML = `<div class="group"><div class="row between"><h3>Recent chats</h3><a class="small backlink" style="margin:0" href="#/ai">See all</a></div>
      <div class="list">${d.chats.map((c) => `<a class="item" href="#/ai/${c.id}"><span class="avatar plain">${AI_ICON[c.engine] || ''}</span><span class="item-main"><b>${esc(c.domain)}</b>
        <span class="small muted">${esc(kindWord(c.kind))}${c.workspace === 'mac' ? ' on Mac' : ''} · ${when(c.updated_at)}</span></span>
        ${badge(c.working ? 'working' : c.status)}</a>`).join('') || '<div class="empty" style="padding:18px">No chats yet.</div>'}</div></div>
    <div class="group"><div class="row between"><h3>Recent projects</h3><a class="small backlink" style="margin:0" href="#/sites">See all</a></div>
      <div class="list">${d.projects.map((p) => `<a class="item" href="#/sites/${p.id}"><span class="avatar type-${esc(p.type)}">${esc((TYPE_LABEL[p.type] || p.type)[0])}</span>
        <span class="item-main"><b>${esc(p.domain)}</b><span class="small muted">${esc(p.what.replace(/^Run: (\w+)/, (m, k) => kindWord(k)))} · ${when(p.at)}</span></span><span class="chev">›</span></a>`).join('') || '<div class="empty" style="padding:18px">Nothing yet.</div>'}</div></div>`;
}
document.addEventListener('click', async (e) => {
  if (e.target.id !== 'limrefresh') return;
  e.target.disabled = true; e.target.textContent = 'Checking…';
  try {
    const l = await api('/api/dashboard/refresh-limits', { body: {} });
    const d = await api('/api/dashboard');
    d.limits = l;
    renderDash(d);
  } catch (err) { fail(err); e.target.disabled = false; e.target.textContent = 'Refresh'; }
});

const computerFullWarning = (ai) => `Give ${ai} full access to this Mac?\n\nIt can run any command as you, open apps, and change or delete files in your home folder without asking first. There is NO undo here: no snapshots, no backups.\n\nKeys, password stores, browser data and .env files are off limits, and it is told to ask before deleting, installing, sending or paying. Codex is held to that by its sandbox. With Claude, shell commands are not fenced in, so there it is a rule the AI follows, not a wall.\n\nFor most tasks "Ask first" is safer: you see the plan before anything happens.`;

// ---- Home: what is waiting, the numbers, how the servers are doing ----------
const gb = (bytes) => { const g = bytes / 1024 ** 3; return g >= 10 ? g.toFixed(0) : g.toFixed(1); };
const upFor = (sec) => (sec >= 172800 ? `${Math.floor(sec / 86400)} days` : sec >= 7200 ? `${Math.floor(sec / 3600)} hours` : `${Math.max(1, Math.floor(sec / 60))} min`);
function meter(label, pct, detail) {
  if (pct == null) return `<div class="srv-m"><div class="row between small"><span class="muted">${label}</span><span class="muted" title="This server does not report it">–</span></div><div class="progress"></div></div>`;
  const p = Math.round(pct);
  return `<div class="srv-m"><div class="row between small"><span class="muted">${label}</span><b>${p}%</b></div>
    <div class="progress"><div class="${p >= 90 ? 'hot' : p >= 70 ? 'warm' : ''}" style="width:${Math.min(100, Math.max(2, p))}%"></div></div><div class="small muted">${esc(detail)}</div></div>`;
}
function serverCard(s) {
  const head = `<div class="row between" style="flex-wrap:nowrap;gap:10px"><span class="item-main"><b>${esc(s.name || s.hostname)}</b>
    <span class="small muted mono">${esc(s.self ? s.hostname : serverOf(s))}</span></span><span class="badge ${s.pending ? 'running' : s.ok ? 'ok' : 'failed'}">${s.pending ? 'checking…' : s.ok ? 'online' : 'not reachable'}</span></div>`;
  if (s.pending) return `<a class="srv" href="#/servers">${head}<div class="small muted">Waiting for its answer…</div></a>`;
  if (!s.ok) return `<a class="srv" href="#/servers">${head}<div class="small" style="color:var(--red)">${esc(s.error || 'No answer')}</div></a>`;
  const part = (x) => (x ? (x.used / x.total) * 100 : null);
  const cpu = s.load != null && s.cpus ? Math.min(100, (s.load / s.cpus) * 100) : null;
  const foot = [s.uptime != null ? `Running for ${upFor(s.uptime)}` : '', s.self ? '' : `${s.sites} project${s.sites === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  return `<a class="srv" href="#/servers">${head}<div class="srv-ms">
    ${meter('CPU load', cpu, cpu == null ? '' : `${s.load.toFixed(2)} on ${s.cpus} CPU${s.cpus === 1 ? '' : 's'}`)}
    ${meter('Memory', part(s.mem), s.mem ? `${gb(s.mem.used)} of ${gb(s.mem.total)} GB` : '')}
    ${meter('Disk', part(s.disk), s.disk ? `${gb(s.disk.used)} of ${gb(s.disk.total)} GB` : '')}</div>
    ${foot ? `<div class="small muted">${foot}</div>` : ''}</a>`;
}

async function viewHome() {
  const blank = '<span class="stat"><span class="avatar"></span><span class="item-main"><b>–</b><span class="small muted">&nbsp;</span></span></span>';
  app.innerHTML = `<div class="page-head"><h1>Home</h1></div>
  <div id="waiting"></div>
  <div class="home"><div class="home-main">
  <div class="group"><h3>Overview</h3><div class="stats" id="stats">${blank.repeat(4)}</div></div>
  <div class="group"><div class="row between"><h3>Servers</h3><button class="btn sm" id="srvrefresh">Refresh</button></div>
    <div class="srvs" id="srvs"><div class="empty">Checking the servers…</div></div></div>
  ${config.hosted ? '' : `<div class="group"><h3>This Mac</h3>${config.local ? `<div class="card stack" id="pc">
      <textarea id="pc-text" rows="2" style="font-family:var(--sans);font-size:14px;min-height:64px" placeholder="Ask an AI to do something on this Mac: tidy my Downloads folder, find last month's invoice PDF, download a file and open it…"></textarea>
      <div class="row between"><div class="row">
        <select id="pc-eng" style="width:auto" title="AI">${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === (config.aiEngine || 'claude') ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select id="pc-access" style="width:auto" title="What the AI may do"><option value="ask">Ask first (shows a plan)</option><option value="read">Read only</option><option value="full">Full access</option></select></div>
        <button class="btn primary" id="pc-go">Start</button></div>
      <p class="small muted" style="margin:0">The AI can look at your files. It runs commands, opens apps, downloads or changes files only after you approve its plan. Keys, passwords, browser data and app settings are off limits. Only Claude can work inside web pages (through the Claude extension in Chrome); Codex and Gemini can open a page or an app for you.</p></div>`
    : '<div class="card small muted">A chat for the whole Mac is started at the Mac itself. Once started, you can continue it from here (see Recent chats).</div>'}</div>`}
  <div class="group" id="usage"></div>
  </div><aside class="home-side" id="dash-side"><div class="empty">Loading…</div></aside></div>`;
  if ($('#pc-go')) $('#pc-go').onclick = async () => {
    const text = $('#pc-text').value.trim(), engine = $('#pc-eng').value, access = $('#pc-access').value;
    if (!text) { toast('Say what the AI should do on this Mac', 'error'); return; }
    if (access === 'full' && !confirm(computerFullWarning(ENGINE_LABEL[engine]))) return;
    $('#pc-go').disabled = true;
    try {
      const chat = await api('/api/ai', { body: { workspace: 'computer', kind: 'chat', engine } });
      if (access !== 'ask') await api(`/api/ai/${chat.id}/options`, { body: { access } });
      await api(`/api/ai/${chat.id}/message`, { body: { text } });
      location.hash = `#/ai/${chat.id}`;
    } catch (e) { fail(e); $('#pc-go').disabled = false; }
  };
  api('/api/dashboard').then(renderDash).catch(() => { if ($('#dash-side')) $('#dash-side').innerHTML = '<div class="empty">Could not load.</div>'; });
  let slow = null;
  const loadServers = async (fresh) => {
    try {
      const list = await api(`/api/servers/status${fresh ? '?fresh=1' : ''}`);
      if (!$('#srvs')) return;
      $('#srvs').innerHTML = list.map(serverCard).join('') || '<div class="empty">No servers yet. Add one on the Servers page.</div>';
      clearTimeout(slow);
      if (list.some((s) => s.pending)) slow = setTimeout(() => loadServers(), 3000); // a slow server: ask again for its answer
    } catch (e) { if ($('#srvs')) $('#srvs').innerHTML = `<div class="empty">Could not check the servers: ${esc(e.message)}</div>`; }
  };
  loadServers();
  $('#srvrefresh').onclick = async (e) => { e.target.disabled = true; e.target.textContent = 'Checking…'; await loadServers(true); e.target.disabled = false; e.target.textContent = 'Refresh'; };
  const again = setInterval(() => { if (!document.hidden) loadServers(); }, 60_000); // a page left open keeps showing the present
  viewListeners.push(() => { clearInterval(again); clearTimeout(slow); });
}

const ENGINE_LABEL = { claude: 'Claude', agy: 'Gemini (Antigravity)', codex: 'Codex' };
let modelCache = null;
const modelsFor = async (engine) => ((modelCache ??= api('/api/ai-models').catch(() => ({ claude: [['', 'Default model']], agy: [['', 'Default model']] }))).then((m) => m[engine] || [['', 'Default model']]));
const engineSelect = (id) => `<label class="f"><span>AI</span><select id="${id}">${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === (config.aiEngine || 'claude') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>`;
const TYPE_LABEL = { wordpress: 'WordPress', laravel: 'Laravel', node: 'Node / Next.js', docker: 'Docker', static: 'Static' };
const typeTag = (t) => `<span class="tag type-${esc(t)}">${esc(TYPE_LABEL[t] || t)}</span>`;
const serverOf = (s) => `${s.username}@${s.hostname}${s.port !== 22 ? `:${s.port}` : ''}`;
let projectTypes = null;

function siteForm(site = {}) {
  const t = site.type || 'wordpress';
  return `<h2>${site.id ? 'Edit project' : 'Add project'}</h2><div class="stack">
    <div class="row" style="flex-wrap:nowrap"><label class="f" style="flex:2"><span>Domain (live URL), or a name if it has no server yet</span><input name="domain" value="${esc(site.domain || '')}" placeholder="example.com"></label>
      <label class="f" style="flex:1"><span>Type</span><select name="type">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${k === t ? 'selected' : ''}>${v}</option>`).join('')}</select></label></div>
    <h3 style="margin:4px 0 0">Server <small class="muted" style="font-weight:400">(leave empty for a Mac-only project)</small></h3>
    <div class="row" style="flex-wrap:nowrap"><label class="f" style="flex:2"><span>SSH hostname</span><input name="hostname" value="${esc(site.hostname || '')}" placeholder="ssh.example.com"></label>
      <label class="f" style="flex:1.2"><span>SSH username</span><input name="username" value="${esc(site.username || '')}"></label>
      <label class="f" style="flex:.7"><span>Port</span><input name="port" type="number" value="${esc(site.port || 22)}"></label></div>
    <label class="f"><span>Folder on the server <small class="muted">(WordPress: found automatically)</small></span><input name="wp_path" value="${esc(site.wp_path || '')}" placeholder="/var/www/example.com"></label>
    <h3 style="margin:4px 0 0">${config.hosted ? 'Git' : 'Mac &amp; git'}</h3>
    <div class="row" style="flex-wrap:nowrap" ${config.hosted ? 'hidden' : ''}><label class="f" style="flex:1"><span>Folder on this Mac <small class="muted">(optional)</small></span><input name="local_path" value="${esc(site.local_path || '')}" placeholder="/Users/you/Documents/projects/example"></label>
      ${atMac() ? '<button class="btn" data-pick style="align-self:flex-end">Choose…</button>' : ''}</div>
    <div class="small muted" data-localinfo></div>
    <label class="f"><span>Git branch to deploy <small class="muted">(empty = the server's current branch)</small></span><input name="branch" value="${esc(site.branch || '')}" placeholder="main"></label>
    <details ${site.build_cmd || site.restart_cmd ? 'open' : ''}><summary class="small">Build &amp; restart commands</summary><div class="stack" style="margin-top:8px">
      <label class="f"><span>Build (runs in the server folder after git pull; empty = default)</span><input name="build_cmd" value="${esc(site.build_cmd || '')}"></label>
      <label class="f"><span>Restart (empty = default; Node: the pm2 process in this folder)</span><input name="restart_cmd" value="${esc(site.restart_cmd || '')}"></label>
      <p class="small muted" style="margin:0">To skip a step, enter <code>true</code>.</p></div></details>
    <label class="f"><span>Tags (space separated)</span><input name="tags" value="${esc((site.tags || []).join(' '))}" placeholder="client-a vps-1"></label>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save</button></div></div>`;
}

function bindSiteForm(el, onSaved, site) {
  const type = $('[name=type]', el);
  const placeholders = () => {
    const d = projectTypes?.[type.value] || {};
    $('[name=build_cmd]', el).placeholder = d.build || '(none)';
    $('[name=restart_cmd]', el).placeholder = d.restart || (type.value === 'node' ? 'pm2 process running from the folder' : '(none)');
  };
  type.onchange = placeholders;
  api('/api/project-types').then((t) => { projectTypes = t; placeholders(); }).catch(() => {});
  const showLocal = (info) => {
    $('[data-localinfo]', el).innerHTML = info.git
      ? `${info.type ? typeTag(info.type) : ''} git <b>${esc(info.git.branch)}</b> · ${esc(info.git.remote || 'no remote')}${info.git.changed ? ` · ${info.git.changed} uncommitted` : ''}${info.git.ahead ? ` · ${info.git.ahead} not pushed` : ''}`
      : `${info.type ? typeTag(info.type) : ''} <span style="color:var(--yellow)">Not a git repository: deploy and AI on the Mac need git.</span>`;
  };
  const pick = $('[data-pick]', el);
  if (pick) pick.onclick = async () => {
    pick.disabled = true;
    try {
      const info = await api('/api/local/pick', { body: {} });
      if (info.cancelled) return;
      $('[name=local_path]', el).value = info.path;
      if (info.type && !site.id) { type.value = info.type; placeholders(); }
      if (info.git?.branch && !$('[name=branch]', el).value) $('[name=branch]', el).value = info.git.branch;
      showLocal(info);
    } catch (e) { fail(e); } finally { pick.disabled = false; }
  };
  if (site.local_path) api('/api/local/inspect', { body: { path: site.local_path } }).then(showLocal).catch((e) => { $('[data-localinfo]', el).textContent = e.message; });
  $('[data-save]', el).onclick = async () => {
    const body = Object.fromEntries($$('input, select', el).filter((i) => i.name).map((i) => [i.name, i.value.trim()]));
    try { await api(site.id ? `/api/sites/${site.id}` : '/api/sites', { method: site.id ? 'PUT' : 'POST', body }); onSaved(); toast('Saved'); } catch (e) { fail(e); }
  };
}

function openScan(servers, preset = null) {
  modal(`<h2>Scan a server</h2><p class="small muted">Finds WordPress, Laravel, Node, Docker and static projects this SSH login can reach, including sites in Docker containers (Dokploy, Coolify, compose). Domains come from WordPress, the web server config or the Docker proxy.</p>
    <div class="stack">${serverPicker(servers)}<button class="btn primary" data-go>Scan</button><div data-res></div></div>`, (el, close) => {
    const pick = bindServerPicker(el, servers);
    const sel = $('[data-srv]', el);
    if (preset) sel.value = String(servers.findIndex((s) => s.hostname === preset.hostname && s.username === preset.username && s.port === preset.port));
    else if (!servers.length) sel.value = 'new';
    sel.onchange();
    $('[data-go]', el).onclick = async (ev) => {
      const server = pick(), res = $('[data-res]', el);
      ev.target.disabled = true; ev.target.textContent = 'Scanning…';
      try {
        const { installs } = await api('/api/servers/scan', { body: server });
        if (!installs.length) { res.innerHTML = '<p class="muted">No projects found with this login.</p>'; return; }
        $('.modal', el).classList.add('wide');
        const fresh = installs.filter((i) => !i.siteId).length;
        res.innerHTML = `<div class="stack"><div class="row between"><span class="small"><b>${installs.length} found</b> · ${installs.length - fresh} already added · <span data-count></span></span>
            <span class="row" style="gap:6px"><button class="btn sm" data-all>Select all with a domain</button><button class="btn sm" data-none>Select none</button></span></div>
          <div class="scan-grid">${installs.map((i, n) => `<label class="scan-item${i.siteId ? ' done' : ''}">
            <input type="checkbox" data-p="${n}" ${i.siteId ? 'disabled' : i.host ? 'checked' : ''} style="margin-top:3px">
            <div style="flex:1;min-width:0">${typeTag(i.type)} ${i.docker && i.type !== 'docker' ? '<span class="tag">Docker</span> ' : ''}<span class="small muted mono" style="overflow-wrap:anywhere">${esc(i.docker ? i.docker.replace(/^(service|compose):/, '') : i.path)}</span>${i.domains?.length > 1 ? ` <span class="small muted">also ${esc(i.domains.slice(1).join(', '))}</span>` : ''}${i.branch ? ` <span class="small muted">git ${esc(i.branch)}</span>` : ''}
              ${i.siteId ? `<div><b>${esc(i.host)}</b> <span class="tag">already added</span></div>` : `<input data-d="${n}" value="${esc(i.host)}" placeholder="domain (needed to add)" style="margin-top:4px;width:100%">`}</div></label>`).join('')}</div>
          <label class="f"><span>Tags for the new projects</span><input data-tags placeholder="vps-1"></label>
          <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Close</button><button class="btn primary" data-add>Add selected</button></div></div>`;
        const boxes = $$('[data-p]:not([disabled])', el);
        const count = () => { $('[data-count]', el).textContent = `${boxes.filter((b) => b.checked).length} selected`; };
        boxes.forEach((b) => { b.onchange = count; });
        $$('[data-d]', el).forEach((d) => { d.oninput = () => { $(`[data-p="${d.dataset.d}"]`, el).checked = !!d.value.trim(); count(); }; });
        $('[data-all]', el).onclick = () => { boxes.forEach((b) => { b.checked = !!$(`[data-d="${b.dataset.p}"]`, el)?.value.trim(); }); count(); };
        $('[data-none]', el).onclick = () => { boxes.forEach((b) => { b.checked = false; }); count(); };
        count();
        $('[data-add]', el).onclick = async () => {
          const projects = $$('[data-p]:checked', el).map((c) => ({ path: installs[Number(c.dataset.p)].path, domain: $(`[data-d="${c.dataset.p}"]`, el)?.value.trim() || '' }));
          try {
            const r = await api('/api/servers/add', { body: { ...server, projects, tags: $('[data-tags]', el).value } });
            toast(`${r.added.length} project${r.added.length === 1 ? '' : 's'} added${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`, r.skipped.length ? 'error' : '');
            if (r.skipped.length) console.warn(r.skipped);
            close(); route();
          } catch (e) { fail(e); }
        };
      } catch (e) { fail(e); } finally { ev.target.disabled = false; ev.target.textContent = 'Scan'; }
    };
  });
}

function sshFailModal(r) {
  modal(`<h2>SSH test failed</h2><p>${esc(r.hint || 'Connection failed.')}</p><pre class="mono small" style="white-space:pre-wrap">${esc(r.output)}</pre>
    ${r.publicKey ? `<p class="small">Add this public key to the server (~/.ssh/authorized_keys or the hosting panel):</p><textarea readonly>${esc(r.publicKey)}</textarea><button class="btn sm" data-copy>Copy key</button>` : ''}
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>Close</button></div>`,
  (el) => { const c = $('[data-copy]', el); if (c) c.onclick = () => navigator.clipboard.writeText(r.publicKey).then(() => toast('Copied')); });
}

async function compareModal(site) {
  modal(`<h2>${esc(site.domain)}: Mac vs server</h2><div data-body class="muted">Comparing…</div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>Close</button></div>`, async (el) => {
    const body = $('[data-body]', el);
    try {
      const c = await api(`/api/sites/${site.id}/compare`);
      const list = (xs) => `<ul class="small mono">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
      body.classList.remove('muted');
      body.innerHTML = `<p class="small">Mac: <b>${esc(c.local.git.branch)}</b> @ <span class="mono">${esc(c.local.git.head.slice(0, 7))}</span> · server @ <span class="mono">${esc(c.serverHead.slice(0, 7))}</span></p>
        ${c.uncommitted ? `<p class="small" style="color:var(--yellow)">${c.uncommitted} uncommitted change${c.uncommitted === 1 ? '' : 's'} on the Mac (commit and push before deploying).</p>` : ''}
        ${c.pushNeeded ? `<p class="small" style="color:var(--yellow)">${c.local.git.ahead} commit${c.local.git.ahead === 1 ? '' : 's'} not pushed yet. Deploy pulls from git, so push first.</p>` : ''}
        ${!c.known ? '<p class="small">The server is on a commit your Mac does not have. Pull on the Mac to compare.</p>'
          : `<h3>On the Mac, not live (${c.notLive.length})</h3>${c.notLive.length ? list(c.notLive) : '<p class="small muted">Nothing: the server has everything.</p>'}
             ${c.notOnMac.length ? `<h3>Live, not on the Mac (${c.notOnMac.length})</h3>${list(c.notOnMac)}` : ''}`}`;
    } catch (e) { body.innerHTML = `<span style="color:var(--red)">${esc(e.message)}</span>`; }
  });
}

async function startAi(site, value) {
  const [workspace, kind] = value.split(':');
  const s = await api('/api/ai', { body: { siteId: site.id, kind, workspace } });
  location.hash = `#/ai/${s.id}`;
}

const aiOptions = (s) => `<option value="">AI…</option>
  ${s.hostname ? `<optgroup label="On the server">${s.type === 'wordpress' ? '<option value="server:speed">Speed update</option><option value="server:seo">SEO update</option>' : ''}<option value="server:chat">Chat</option></optgroup>` : ''}
  ${s.local_path ? '<optgroup label="On the Mac copy"><option value="mac:chat">Code chat</option></optgroup>' : ''}`;

const editProject = (site, done = route) => modal(siteForm(site), (el, close) => bindSiteForm(el, () => { close(); done(); }, site));

// Projects: a searchable list. Tapping a project opens its own page.
async function viewSites() {
  const sites = await api('/api/sites');
  const types = [...new Set(sites.map((s) => s.type))];
  const tags = [...new Set(sites.flatMap((s) => s.tags))].sort();
  const f = { q: $('#gq').value, type: 'all', tag: '', where: '' };
  app.innerHTML = `<div class="row between page-head"><div><h1>Projects</h1><p class="sub" id="pcount"></p></div>
    <div class="row"><button class="btn" id="scan">Scan server</button><button class="btn" id="import">Import</button><button class="btn primary" id="add">Add project</button></div></div>
    <div class="filters">
      <input id="pq" type="search" placeholder="Search name, server, tag, folder…" autocomplete="off" value="${esc(f.q)}">
      <select id="pwhere"><option value="">Anywhere</option><option value="server">On a server</option><option value="mac">Mac only</option><option value="failed">Last run failed</option></select>
      ${tags.length ? `<select id="ptag"><option value="">All tags</option>${tags.map((t) => `<option>${esc(t)}</option>`).join('')}</select>` : ''}
    </div>
    ${types.length > 1 ? `<div class="chips scroll-x" id="tf"><span class="chip on" data-t="all">All <small>${sites.length}</small></span>${types.map((t) => `<span class="chip" data-t="${esc(t)}">${esc(TYPE_LABEL[t] || t)} <small>${sites.filter((s) => s.type === t).length}</small></span>`).join('')}</div>` : ''}
    <div class="list" id="plist">${sites.map((s) => `<a class="item" href="#/sites/${s.id}" data-id="${s.id}">
        <span class="avatar type-${esc(s.type)}">${esc((TYPE_LABEL[s.type] || s.type)[0])}</span>
        <span class="item-main"><b>${esc(s.domain)}</b>
          <span class="small muted">${esc(TYPE_LABEL[s.type] || s.type)} · ${s.hostname ? esc(s.hostname) : 'Mac only'}${s.tags.length ? ` · ${esc(s.tags.join(', '))}` : ''}</span></span>
        ${s.lock_run_id ? badge('busy') : s.last_status ? badge(s.last_status) : ''}<span class="chev">›</span></a>`).join('')}</div>
    <div class="empty" id="pempty" hidden>${sites.length ? 'No project matches. Clear the search or filters.' : 'No projects yet. Add one, scan a server, or import a list.'}</div>`;
  const apply = () => {
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const el of $$('#plist .item')) {
      const s = sites.find((x) => x.id === Number(el.dataset.id));
      const hay = [s.domain, s.hostname, s.username, s.type, TYPE_LABEL[s.type], s.wp_path, s.local_path, s.docker, ...s.tags].filter(Boolean).join(' ').toLowerCase();
      const ok = words.every((w) => hay.includes(w)) && (f.type === 'all' || s.type === f.type) && (!f.tag || s.tags.includes(f.tag))
        && (!f.where || (f.where === 'server' ? !!s.hostname : f.where === 'mac' ? !s.hostname : ['failed', 'partial'].includes(s.last_status)));
      el.hidden = !ok;
      if (ok) shown++;
    }
    $('#pcount').textContent = shown === sites.length ? `${sites.length} projects` : `${shown} of ${sites.length} projects`;
    $('#pempty').hidden = shown > 0;
  };
  $('#pq').oninput = (e) => { f.q = e.target.value; apply(); };
  $('#pwhere').onchange = (e) => { f.where = e.target.value; apply(); };
  if ($('#ptag')) $('#ptag').onchange = (e) => { f.tag = e.target.value; apply(); };
  $$('#tf .chip').forEach((c) => { c.onclick = () => { f.type = c.dataset.t; $$('#tf .chip').forEach((x) => x.classList.toggle('on', x === c)); apply(); }; });
  apply();
  $('#add').onclick = () => editProject({});
  $('#scan').onclick = async () => openScan(await api('/api/servers').catch(() => []));
  $('#import').onclick = () => modal(`<h2>Import WordPress sites</h2><p class="small muted">One site per line: <code>domain,hostname,username[,port][,tags]</code>. Markdown tables work too. Existing domains are updated.</p>
    <textarea id="imp" placeholder="acmeplumbing.com,ssh.host.com,acme,22,elementor client-a"></textarea>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>Cancel</button><button class="btn primary" data-go>Import</button></div>`, (el, close) => {
    $('[data-go]', el).onclick = async () => {
      try {
        const r = await api('/api/sites/import', { body: { text: $('#imp', el).value } });
        toast(`${r.added} added, ${r.updated} updated${r.errors.length ? `, ${r.errors.length} errors` : ''}`, r.errors.length ? 'error' : '');
        if (r.errors.length) console.warn(r.errors);
        close(); route();
      } catch (e) { fail(e); }
    };
  });
}

// One project, one page: status, actions, its AI chats and its recent runs.
async function viewProject(siteId) {
  const { site, chats, runs } = await api(`/api/sites/${siteId}/overview`);
  const wp = site.type === 'wordpress', onServer = !!site.hostname, dockerApp = site.docker && !wp;
  const fact = (k, v) => (v ? `<div class="fact"><span>${k}</span><span>${v}</span></div>` : '');
  const ACT = { check: ['pulse', 'green'], update: ['refresh', 'accent'], cache: ['bolt', 'orange'], deploy: ['upload', 'blue'], test: ['link', 'blue'],
    compare: ['swap', 'pink'], term: ['terminal', 'accent'], agentdir: ['folder', 'orange'] };
  const act = (a, label, hint) => `<button class="action" data-a="${a}"><span class="avatar c-${ACT[a][1]}">${ico(ACT[a][0])}</span>
    <span class="item-main"><b>${label}</b><span class="small muted">${hint}</span></span></button>`;
  app.innerHTML = `<a class="backlink" href="#/sites">‹ Projects</a>
    <div class="row between page-head"><div style="min-width:0"><h1 style="overflow-wrap:anywhere">${esc(site.domain)}</h1>
      <p class="sub">${typeTag(site.type)}${site.docker ? '<span class="tag">Docker</span>' : ''}${site.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}
        ${site.lock_run_id ? badge('busy') : site.last_status ? badge(site.last_status) : ''} <span class="small muted">${site.last_run_at ? `last run ${when(site.last_run_at)}` : ''}</span></p></div>
      <div class="row">${onServer ? `<a class="btn" href="https://${esc(site.domain)}" target="_blank" rel="noopener">Open site ↗</a>` : ''}<button class="btn" data-a="edit">Edit</button></div></div>
    <div class="cols">
      <div class="stack">
        <div class="group"><h3>Actions</h3><div class="actions">
          ${onServer ? act('check', 'Check', 'Health and pending updates') : ''}
          ${onServer && wp ? act('update', 'Update', 'Core, plugins and themes') + act('cache', 'Clear cache', 'Flush all caches') : ''}
          ${onServer && !wp && !dockerApp ? act('deploy', 'Deploy', 'Pull from git, build, restart') : ''}
          ${onServer ? act('test', 'SSH test', 'Can MuktoOS connect?') : ''}
          ${onServer && site.local_path ? act('compare', 'Mac vs server', 'What is not live yet') : ''}
          ${site.local_path ? act('term', 'Terminal', 'Run commands on the Mac') : ''}
          ${onServer && atMac() ? act('agentdir', 'Agent folder', 'AGENTS.md, work log, .env') : ''}
        </div></div>
        <div class="group"><h3>Details</h3><div class="card facts">
          ${fact('Server', onServer ? `<span class="mono">${esc(serverOf(site))}</span>` : 'None (Mac only)')}
          ${fact(site.docker ? 'Container' : '', site.docker ? `<span class="mono">${esc(site.docker)}</span>` : '')}
          ${fact('Server folder', site.wp_path ? `<span class="mono">${esc(site.wp_path)}</span>` : '')}
          ${fact('Mac folder', site.local_path ? `<span class="mono">${esc(site.local_path)}</span>` : '')}
          ${fact('WordPress', wp && site.wp_version ? esc(site.wp_version) : '')}
          ${fact('Git branch', site.branch ? esc(site.branch) : '')}
          ${fact('Deployed', site.deployed_commit ? `<span class="mono">${esc(site.deployed_commit.slice(0, 7))}</span>` : '')}
        </div></div>
        <button class="btn danger" data-a="del" style="width:100%">Delete project</button>
      </div>
      <div class="stack">
        <div class="group"><h3>AI chats</h3>
          <div class="chips">${onServer ? `<span class="chip" data-ai="server:chat">+ Chat on server</span>${wp ? '<span class="chip" data-ai="server:speed">+ Speed</span><span class="chip" data-ai="server:seo">+ SEO</span>' : ''}` : ''}
            ${site.local_path ? '<span class="chip" data-ai="mac:chat">+ Code chat on Mac</span>' : ''}</div>
          <div class="list" style="margin-top:10px">${chats.map((c) => `<a class="item" href="#/ai/${c.id}"><span class="item-main"><b>${esc(kindWord(c.kind))}${c.workspace === 'mac' ? ' on Mac' : ''}</b>
            <span class="small muted">#${c.id} · ${esc(ENGINE_LABEL[c.engine] || c.engine)} · ${when(c.updated_at)}</span></span>${badge(c.working ? 'working' : c.status)}<span class="chev">›</span></a>`).join('') || '<div class="empty" style="padding:18px">No chats yet.</div>'}</div></div>
        <div class="group"><h3>Recent runs</h3><div class="list">${runs.map((r) => `<a class="item" href="#/runs/${r.id}"><span class="item-main"><b>${esc(kindWord(r.kind))}</b>
            <span class="small muted">Run #${r.id} · ${when(r.finished_at)}</span></span>${badge(r.status)}<span class="chev">›</span></a>`).join('') || '<div class="empty" style="padding:18px">No runs yet.</div>'}</div></div>
      </div>
    </div>`;
  $$('[data-ai]').forEach((c) => { c.onclick = () => startAi(site, c.dataset.ai).catch(fail); });
  $$('[data-a]').forEach((b) => { b.onclick = async () => {
    const a = b.dataset.a;
    b.disabled = true;
    try {
      if (a === 'edit') editProject(site);
      if (a === 'term') location.hash = `#/term/${site.id}`;
      if (a === 'test') { const r = await api(`/api/sites/${site.id}/test`, { body: {} }); if (r.ok) toast(`${site.domain}: ${r.output} (${r.ms} ms)`); else sshFailModal(r); }
      if (['check', 'update', 'cache', 'deploy'].includes(a)) {
        if (a === 'deploy' && !confirm(`Deploy ${site.domain}? The server pulls from git, builds and restarts. It rolls back automatically if the site breaks.`)) return;
        if (a === 'update' && !confirm(`Update WordPress core, plugins and themes on ${site.domain}?`)) return;
        const run = await api('/api/runs', { body: { kind: a, siteIds: [site.id] } }); location.hash = `#/runs/${run.id}`;
      }
      if (a === 'compare') compareModal(site);
      if (a === 'agentdir') { const r = await api(`/api/sites/${site.id}/agent-folder`, { body: {} }); toast(`Opened ${r.dir}`); }
      if (a === 'del' && confirm(`Delete ${site.domain} from MuktoOS? Files on the server and Mac are not touched. Its run history and AI sessions are deleted.`)) { await api(`/api/sites/${site.id}`, { method: 'DELETE' }); location.hash = '#/sites'; }
    } catch (err) { fail(err); } finally { b.disabled = false; }
  }; });
}

async function viewServers() {
  const servers = await api('/api/servers');
  app.innerHTML = `<div class="row between"><div><h1>Servers</h1><p class="sub">SSH logins. Add a server once; scan it to add its projects, or start an AI chat about the server itself.</p></div>
    <div class="row"><button class="btn primary" id="addsrv">Add server</button></div></div>
    <div class="shell"><div class="card">${servers.length ? `<table class="t cards"><thead><tr><th>Server</th><th>Projects</th><th></th></tr></thead><tbody>
    ${servers.map((s, i) => `<tr data-i="${i}"><td data-l="Server"><b>${esc(s.name || s.hostname)}</b><div class="mono small muted">${esc(serverOf(s))}</div></td>
      <td data-l="Projects" class="small">${s.sites ? `${s.types.map(typeTag).join('')}<div class="muted">${s.domains.map(esc).join(', ')}</div>` : '<span class="muted">none yet</span>'}</td>
      <td><div class="row" style="justify-content:flex-end;flex-wrap:nowrap"><button class="btn sm primary" data-a="chat" title="An AI chat about this whole server: it can look right away, and changes only after you approve its plan">AI chat</button><button class="btn sm" data-a="test">SSH test</button><button class="btn sm" data-a="scan">Scan</button>
        <button class="btn sm" data-a="edit">Rename</button>${s.sites ? '' : '<button class="btn sm danger" data-a="del">Remove</button>'}</div></td></tr>`).join('')}
    </tbody></table>` : '<div class="empty">No servers yet. Add one with its SSH login, then scan it.</div>'}</div></div>`;
  const form = (s = {}) => modal(`<h2>${s.hostname ? 'Rename server' : 'Add server'}</h2><div class="stack">
      <label class="f"><span>Name (optional)</span><input name="name" value="${esc(s.name || '')}" placeholder="Hetzner VPS 1"></label>
      <div class="row" style="flex-wrap:nowrap"><label class="f" style="flex:2"><span>SSH hostname / IP</span><input name="hostname" value="${esc(s.hostname || '')}" ${s.hostname ? 'readonly' : ''}></label>
        <label class="f" style="flex:1.2"><span>Username</span><input name="username" value="${esc(s.username || '')}" ${s.hostname ? 'readonly' : ''}></label>
        <label class="f" style="flex:.7"><span>Port</span><input name="port" type="number" value="${esc(s.port || 22)}" ${s.hostname ? 'readonly' : ''}></label></div>
      <p class="small muted" style="margin:0">MuktoOS logs in with your SSH key (Settings → SSH). No passwords are stored.</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button>${s.hostname ? '' : '<button class="btn" data-test>Test</button>'}<button class="btn primary" data-save>Save</button></div></div>`, (el, close) => {
    const body = () => Object.fromEntries($$('input', el).map((i) => [i.name, i.value.trim()]));
    if ($('[data-test]', el)) $('[data-test]', el).onclick = async (e) => {
      e.target.disabled = true;
      try { const r = await api('/api/servers/test', { body: body() }); if (r.ok) toast(r.output.split('\n')[0]); else sshFailModal(r); } catch (err) { fail(err); } finally { e.target.disabled = false; }
    };
    $('[data-save]', el).onclick = async () => { try { await api('/api/servers', { body: body() }); close(); toast('Saved'); route(); } catch (e) { fail(e); } };
  });
  $('#addsrv').onclick = () => form();
  $$('tr[data-i]').forEach((tr) => {
    const s = servers[Number(tr.dataset.i)];
    tr.onclick = async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (!a) return;
      try {
        if (a === 'test') {
          e.target.disabled = true;
          const r = await api('/api/servers/test', { body: s });
          if (r.ok) modal(`<h2>${esc(serverOf(s))}</h2><pre class="mono small" style="white-space:pre-wrap">${esc(r.output)}</pre><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Close</button></div>`);
          else sshFailModal(r);
        }
        if (a === 'chat') {
          e.target.disabled = true;
          const c = await api('/api/ai', { body: { workspace: 'host', kind: 'chat', engine: config.aiEngine || 'claude', server: { hostname: s.hostname, username: s.username, port: s.port } } });
          location.hash = `#/ai/${c.id}`;
        }
        if (a === 'scan') openScan(servers, s);
        if (a === 'edit') form(s);
        if (a === 'del' && confirm(`Remove ${serverOf(s)} from MuktoOS? Nothing on the server changes.`)) { await api('/api/servers/delete', { body: s }); route(); }
      } catch (err) { fail(err); } finally { e.target.disabled = false; }
    };
  });
}

function runSummary(rs) {
  const s = rs.summary || {};
  const parts = [];
  if (s.error) parts.push(`<span style="color:var(--red)">${esc(s.error)}</span>`);
  if (s.core) parts.push(`core ${esc(s.core.from)} → ${esc(s.core.to)}`);
  const pl = (s.plugins || []).filter((p) => p.ok).length, pf = (s.plugins || []).filter((p) => !p.ok).length;
  if (pl || pf) parts.push(`${pl} plugins updated${pf ? `, ${pf} failed` : ''}`);
  const tl = (s.themes || []).filter((p) => p.ok).length, tf = (s.themes || []).filter((p) => !p.ok).length;
  if (tl || tf) parts.push(`${tl} themes updated${tf ? `, ${tf} failed` : ''}`);
  const pr = (s.premium || []).filter((p) => p.ok).length, prf = (s.premium || []).filter((p) => !p.ok).length;
  if (pr || prf) parts.push(`${pr} premium${prf ? `, ${prf} failed` : ''}`);
  if (s.inventory && !s.core && !pl && !tl) parts.push(`${s.inventory.pluginUpdates.length + (s.inventory.themeUpdates || []).length} updates pending${s.inventory.coreUpdate ? ` · core ${esc(s.inventory.coreUpdate)}` : ''}`);
  const h = (x) => (x ? `${x.status || 'ERR'}${x.fatal ? ' fatal' : ''}` : '');
  if (s.health?.before || s.health?.after) parts.push(`health ${h(s.health.before)}${s.health.before && s.health.after ? ' → ' : ''}${h(s.health.after)}`);
  for (const w of s.warnings || []) parts.push(`<span style="color:var(--yellow)">${esc(w)}</span>`);
  return parts.join(' · ') || '—';
}

async function viewRuns() {
  const [sites, tags, runs] = await Promise.all([api('/api/sites'), api('/api/tags'), api('/api/runs')]);
  const names = new Map(sites.map((s) => [s.id, s.domain]));
  const sel = new Set(['all']);
  let kind = 'update', current = runs.find((r) => ['running', 'stopping'].includes(r.status)) || null;
  const history = (list) => (list.length ? `<div class="list">${list.map((r) => `<a class="item" href="#/runs/${r.id}"><span class="item-main"><b>${esc(kindWord(r.kind))} · ${r.total} project${r.total === 1 ? '' : 's'}</b>
      <span class="small muted">#${r.id} · ${when(r.created_at)} · ${r.ok} ok${r.failed ? ` · ${r.failed} failed` : ''}${r.done < r.total ? ` · ${r.done}/${r.total} done` : ''}</span></span>
      ${badge(r.status)}<span class="chev">›</span></a>`).join('')}</div>` : '<div class="empty">No runs yet. Start one above or from a project page.</div>');
  app.innerHTML = `<div class="page-head"><h1>Runs</h1></div>
  <div class="group"><h3>Run on many projects</h3></div>
  <p class="sub" style="margin-bottom:10px">${sites.length} projects. Pick tags, choose what to do, press Start. Projects run one after another.</p>
  <div class="shell grid2">
    <div class="card stack">
      <div><h3 style="margin-top:0">Projects</h3><div class="chips" id="tags">
        <span class="chip on" data-t="all">all <small>${sites.length}</small></span>
        ${tags.filter((t) => t.tag !== 'all').map((t) => `<span class="chip" data-t="${esc(t.tag)}">${esc(t.tag)} <small>${t.n}</small></span>`).join('')}
      </div></div>
      <div><h3>Action</h3><div class="seg" id="kind">
        <button data-k="update" class="on">Update WordPress</button><button data-k="deploy">Deploy</button><button data-k="check">Check only</button><button data-k="cache">Clear cache</button></div>
        <p class="small muted" id="kindhelp" style="margin:6px 0 0"></p></div>
      <div id="opts" class="stack">
        <div class="row"><label class="check"><input type="checkbox" id="o-core" checked> Core</label>
          <label class="check"><input type="checkbox" id="o-plugins" checked> Plugins</label>
          <label class="check"><input type="checkbox" id="o-themes" checked> Themes</label>
          <label class="check"><input type="checkbox" id="o-premium" checked> Premium plugins &amp; themes</label></div>
        <label class="f"><span>Clear cache</span><select id="o-cache"><option value="auto">Only if something updated</option><option value="always">Always</option><option value="never">Never</option></select></label>
      </div>
      <button class="btn primary" id="start" ${sites.length ? '' : 'disabled'}>Start</button>
      <div id="status"></div>
    </div>
    <div class="card" id="term"></div>
  </div>
  <div class="group" style="margin-top:22px"><h3>History</h3></div>
  <div id="runhistory">${history(runs)}</div>`;
  const term = terminal($('#term'), names);
  const count = () => (sel.has('all') ? sites.length : sites.filter((s) => s.tags.some((t) => sel.has(t))).length);
  const renderStart = () => { $('#start').textContent = `Start · ${count()} project${count() === 1 ? '' : 's'}`; $('#start').disabled = !count() || !!current; };
  $$('#tags .chip').forEach((c) => c.onclick = () => {
    const t = c.dataset.t;
    if (t === 'all') { sel.clear(); sel.add('all'); } else { sel.delete('all'); sel.has(t) ? sel.delete(t) : sel.add(t); if (!sel.size) sel.add('all'); }
    $$('#tags .chip').forEach((x) => x.classList.toggle('on', sel.has(x.dataset.t)));
    renderStart();
  });
  const HELP = {
    update: 'Core, plugins and themes on WordPress projects. Other types are skipped.',
    deploy: 'git pull → build → restart → health check, with automatic rollback. Projects whose server folder is not a git repo fail safely.',
    check: 'Read-only: versions, pending updates, git status, health.',
    cache: 'WordPress caches. Other types are skipped.',
  };
  const setKind = (k) => {
    kind = k;
    $$('#kind button').forEach((x) => x.classList.toggle('on', x.dataset.k === k));
    $('#opts').style.display = kind === 'update' ? '' : 'none';
    $('#kindhelp').textContent = HELP[k];
  };
  $$('#kind button').forEach((b) => b.onclick = () => setKind(b.dataset.k));
  setKind('update');
  const renderStatus = () => {
    renderStart();
    if (!current) { $('#status').innerHTML = ''; return; }
    const pct = current.total ? Math.round((current.done / current.total) * 100) : 0;
    const active = ['running', 'stopping'].includes(current.status);
    $('#status').innerHTML = `<div class="row between"><a href="#/runs/${current.id}"><b>Run #${current.id}</b></a> ${badge(current.status)}</div>
      <div class="progress" style="margin:8px 0"><div style="width:${pct}%"></div></div>
      <div class="row between small muted"><span>${current.done}/${current.total} · ${current.ok} ok · ${current.failed} failed</span>
      ${active ? `<button class="btn sm danger" id="stop" ${current.status === 'stopping' ? 'disabled' : ''}>Stop</button>` : ''}</div>
      ${current.status === 'stopping' ? '<p class="small muted">Stopping after the current command finishes…</p>' : ''}`;
    if ($('#stop')) $('#stop').onclick = () => api(`/api/runs/${current.id}/stop`, { body: {} }).catch(fail);
    if (!active) current = null, setTimeout(renderStart, 0);
  };
  if (current) {
    const d = await api(`/api/runs/${current.id}`);
    current = d.run; term.set(d.logs);
  }
  renderStatus();
  $('#start').onclick = async () => {
    if (kind === 'deploy' && !confirm(`Deploy ${count()} project${count() === 1 ? '' : 's'} from git?`)) return;
    try {
      const body = { kind, tags: [...sel], options: { core: $('#o-core').checked, plugins: $('#o-plugins').checked, themes: $('#o-themes').checked, premium: $('#o-premium').checked, cache: $('#o-cache').value } };
      current = await api('/api/runs', { body });
      term.set([]);
      renderStatus();
    } catch (e) { fail(e); }
  };
  on('run', (r) => { if (current && r.id === current.id) { current = r; renderStatus(); } else if (!current && r.status === 'running') { current = r; term.set([]); renderStatus(); } });
  on('log', (r) => { if (current && r.run_id === current.id) term.add(r); });
  on('finished', (r) => { if (current && r.id === current.id) { current = r; renderStatus(); } });
  on('finished', async () => { const list = await api('/api/runs').catch(() => null); if (list && $('#runhistory')) $('#runhistory').innerHTML = history(list); });
}

async function viewRunDetail(runId) {
  const d = await api(`/api/runs/${runId}`);
  let run = d.run;
  const names = new Map(d.sites.map((s) => [s.site_id, s.domain]));
  app.innerHTML = `<div class="row between"><div><h1>Run #${run.id} <span id="rbadge">${badge(run.status)}</span></h1>
    <p class="sub">${esc(run.kind)} · ${esc(run.started_by)} · ${when(run.created_at)}</p></div><div id="ractions"></div></div>
    <div class="shell grid2"><div class="card"><table class="t"><tbody id="rsites"></tbody></table></div><div class="card" id="term"></div></div>`;
  const term = terminal($('#term'), names);
  term.set(d.logs);
  let sel = null;
  const renderSites = () => {
    $('#rsites').innerHTML = `<tr class="click${sel ? '' : ' on'}" data-s=""><td colspan="2"><b>All sites</b> <span class="small muted">${run.done}/${run.total} · ${run.ok} ok · ${run.failed} failed</span></td></tr>` +
      d.sites.map((s) => `<tr class="click" data-s="${s.site_id}" style="${sel === s.site_id ? 'background:var(--z50)' : ''}"><td><b>${esc(s.domain)}</b><div class="small muted">${runSummary(s)}</div></td><td>${badge(s.status)}</td></tr>`).join('');
    $$('#rsites tr').forEach((tr) => { tr.onclick = () => { sel = Number(tr.dataset.s) || null; term.site(sel, names.get(sel)); renderSites(); }; });
    const active = ['running', 'stopping'].includes(run.status);
    $('#ractions').innerHTML = active ? `<button class="btn danger" id="stop" ${run.status === 'stopping' ? 'disabled' : ''}>Stop</button>` : '';
    if ($('#stop')) $('#stop').onclick = () => api(`/api/runs/${run.id}/stop`, { body: {} }).catch(fail);
    $('#rbadge').innerHTML = badge(run.status);
  };
  renderSites();
  const refresh = async () => { const n = await api(`/api/runs/${runId}`); run = n.run; d.sites = n.sites; renderSites(); };
  on('log', (r) => { if (r.run_id === run.id) term.add(r); });
  on('run', (r) => { if (r.id === run.id) { run = r; renderSites(); } });
  on('site', (r) => { if (r.run_id === run.id) refresh().catch(() => {}); });
  on('finished', (r) => { if (r.id === run.id) refresh().catch(() => {}); });
}

// Server picker shared by "Ask AI" and "Scan server": known logins or a new one.
function serverPicker(servers, { any = false } = {}) {
  return `<label class="f"><span>Server</span><select data-srv>
      ${any ? '<option value="any">Any of my servers</option>' : ''}
      ${servers.map((s, i) => `<option value="${i}">${s.name ? `${esc(s.name)} · ` : ''}${esc(s.username)}@${esc(s.hostname)}${s.port !== 22 ? `:${s.port}` : ''} · ${s.sites} project${s.sites === 1 ? '' : 's'}</option>`).join('')}
      <option value="new">Another server…</option></select></label>
    <div class="row" data-newsrv style="display:none;flex-wrap:nowrap">
      <label class="f" style="flex:2"><span>SSH hostname / IP</span><input data-f="hostname"></label>
      <label class="f" style="flex:1.2"><span>Username</span><input data-f="username"></label>
      <label class="f" style="flex:.7"><span>Port</span><input data-f="port" type="number" value="22"></label></div>`;
}
function bindServerPicker(el, servers) {
  const sel = $('[data-srv]', el), box = $('[data-newsrv]', el);
  const sync = () => { box.style.display = sel.value === 'new' ? '' : 'none'; };
  sel.onchange = sync; sync();
  return () => {
    if (sel.value === 'any') return null;
    if (sel.value === 'new') return Object.fromEntries($$('[data-f]', box).map((i) => [i.dataset.f, i.value.trim()]));
    const s = servers[Number(sel.value)];
    return { hostname: s.hostname, username: s.username, port: s.port };
  };
}

async function viewAiList() {
  const [sessions, sites, servers] = await Promise.all([api('/api/ai'), api('/api/sites'), api('/api/servers')]);
  app.innerHTML = `<div class="row between page-head"><div><h1>AI chats</h1><p class="sub">The AI looks first and proposes a plan. Nothing changes until you approve (unless a chat has Full access).</p></div>
    <div class="row"><button class="btn" id="askweb">Ask about a website</button><button class="btn primary" id="newchat" ${sites.length ? '' : 'disabled'}>New chat</button></div></div>
    ${sessions.length > 5 ? '<div class="filters"><input id="aq" type="search" placeholder="Search chats by project…" autocomplete="off"></div>' : ''}
    ${sessions.length ? `<div class="list" id="alist">${sessions.map((s) => `<a class="item" href="#/ai/${s.id}" data-d="${esc(s.domain.toLowerCase())}"><span class="item-main"><b>${esc(s.domain)}</b>
      <span class="small muted">#${s.id} · ${esc(kindWord(s.kind))}${s.workspace === 'mac' ? ' on Mac' : ''} · ${esc(ENGINE_LABEL[s.engine] || s.engine)} · ${when(s.updated_at)}</span></span>
      ${badge(s.working ? 'working' : s.status)}${s.working ? '' : `<button class="btn sm danger" data-del="${s.id}" title="Delete this chat">Delete</button>`}<span class="chev">›</span></a>`).join('')}</div>`
    : '<div class="empty">No chats yet. Press <b>New chat</b>, or open a project and start one there.</div>'}`;
  if ($('#aq')) $('#aq').oninput = (e) => { const w = e.target.value.trim().toLowerCase(); $$('#alist .item').forEach((el) => { el.hidden = !el.dataset.d.includes(w); }); };
  $$('[data-del]').forEach((b) => { b.onclick = async (e) => { e.preventDefault(); if (await deleteChat(b.dataset.del)) viewAiList(); }; });
  $('#newchat').onclick = () => modal(`<h2>New chat</h2><div class="stack">
    <label class="f"><span>Project</span><select id="site">${sites.map((s) => `<option value="${s.id}">${esc(s.domain)} · ${esc(TYPE_LABEL[s.type] || s.type)}${s.local_path ? ' · Mac linked' : ''}</option>`).join('')}</select></label>
    <label class="f"><span>Where the AI works</span><select id="ws"><option value="server">On the server (the live site)</option><option value="mac">On the Mac copy (edits code, you deploy)</option></select></label>
    <label class="f"><span>Task</span><select id="kind"><option value="chat">Chat: I'll say what I need</option><option value="speed">Speed update</option><option value="seo">SEO update</option></select></label>
    ${engineSelect('eng')}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">Start</button></div></div>`, (el, close) => {
    $('#go', el).onclick = async () => {
      $('#go', el).disabled = true;
      try { const s = await api('/api/ai', { body: { siteId: Number($('#site', el).value), kind: $('#kind', el).value, workspace: $('#ws', el).value, engine: $('#eng', el).value } }); location.hash = `#/ai/${s.id}`; }
      catch (e) { fail(e); $('#go', el).disabled = false; }
    };
  });
  $('#askweb').onclick = () => modal(`<div class="stack" id="ask"><h2>Ask AI about a website</h2>
    <p class="small muted" style="margin:0">For a site that is not in Projects yet: MuktoOS looks for it on your servers, adds it, and the AI starts on your task.</p>
    <label class="f"><span>Website</span><input id="t-domain" placeholder="example.com"></label>
    ${serverPicker(servers, { any: true })}
    <label class="f"><span>What should the AI do?</span><textarea id="t-text" style="font-family:var(--sans);font-size:14px;min-height:90px" placeholder="The contact form stopped sending emails. Find out why and fix it."></textarea></label>
    ${engineSelect('t-eng')}
    <div id="t-out"></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" id="t-go">Find website and start</button></div></div>`, (el, close) => {
    const pickServer = bindServerPicker($('#ask', el), servers);
    $('#t-go', el).onclick = async () => {
      const b = $('#t-go', el), out = $('#t-out', el);
      b.disabled = true; b.textContent = 'Checking your servers…'; out.innerHTML = '';
      try {
        const r = await api('/api/tasks', { body: { domain: $('#t-domain', el).value, text: $('#t-text', el).value, server: pickServer(), engine: $('#t-eng', el).value } });
        toast(r.addedNow ? `${r.site.domain} found on ${r.foundOn} and added` : `${r.site.domain} is already in Sites`);
        location.hash = `#/ai/${r.sessionId}`;
      } catch (e) {
        if (e.data?.checked) {
          out.innerHTML = `<div class="phase" style="border-color:var(--yellow)"><b>Not found.</b> MuktoOS checked:
            <ul class="small">${e.data.checked.map((c) => `<li><b>${esc(c.server)}</b>: ${c.error ? `<span style="color:var(--red)">${esc(c.error)}</span>` : c.sites.length ? esc(c.sites.join(', ')) : 'no WordPress found'}</li>`).join('')}</ul></div>`;
        } else fail(e);
      } finally { b.disabled = false; b.textContent = 'Find website and start'; }
    };
  });
}

document.addEventListener('click', async (e) => {
  if (e.target.id !== 'bkclean') return;
  if (!confirm('Delete AI backups older than the saved number of days from your servers now? Those changes can then no longer be undone.')) return;
  e.target.disabled = true;
  try {
    const r = await api('/api/backups/clean', { body: {} });
    toast(`${r.removed} backup${r.removed === 1 ? '' : 's'} deleted${r.failed.length ? `; could not reach: ${r.failed.join('; ')}` : ''}`, r.failed.length ? 'error' : '');
  } catch (err) { fail(err); } finally { e.target.disabled = false; }
});

async function deleteChat(sid) {
  if (!confirm(`Delete chat #${sid}?\n\nIts messages, plan, Undo snapshots and its backups on the server are deleted, so its changes can no longer be undone. Your site and files stay as they are now.`)) return false;
  try { await api(`/api/ai/${sid}`, { method: 'DELETE' }); toast(`Chat #${sid} deleted`); return true; } catch (e) { fail(e); return false; }
}

function messageHtml(m) {
  if (m.role === 'user') {
    const files = m.data?.files || (m.data?.images || []).map((n) => ({ name: n, label: n }));
    const url = (f) => `/api/ai/${m.session_id}/uploads/${esc(f.name)}`;
    const isImg = (f) => /\.(png|jpe?g|webp|gif)$/i.test(f.name);
    return `<div class="msg user">${files.filter(isImg).map((f) => `<a href="${url(f)}" target="_blank" rel="noopener"><img class="msg-img" src="${url(f)}" alt="${esc(f.label)}"></a>`).join('')}${
      files.filter((f) => !isImg(f)).map((f) => (atMac()
        ? `<button class="filechip" data-reveal="${url(f)}/reveal" title="Show in Finder">📎 ${esc(f.label)}</button>`
        : `<a class="filechip" href="${url(f)}" download="${esc(f.label)}">📎 ${esc(f.label)}</a>`)).join('')}${esc(m.content)}</div>`;
  }
  if (m.role === 'assistant') return `<div class="msg assistant md">${md(m.content)}</div>`;
  if (m.role === 'error') return `<div class="msg error">${esc(m.content)}</div>`;
  if (m.role === 'event') {
    const d = m.data || {};
    if (d.type === 'command_suggestion') {
      return `<div class="msg event"><b>Suggested command</b> ${esc(m.content)}<pre class="mono small" style="white-space:pre-wrap;margin:6px 0">${esc(d.command)}</pre>
        ${atMac() ? `<button class="btn sm primary" data-runsug="${m.id}">Run it</button> ` : ''}<span class="small muted">Nothing runs unless you click.</span></div>`;
    }
    if (d.type === 'screenshot') {
      const src = `/api/ai/${m.session_id}/uploads/${esc(d.file)}`;
      const folder = d.saved ? d.saved.replace(/^\/Users\/[^/]+/, '~').replace(/\/[^/]+$/, '') : '';
      return `<div class="msg event"><b>Screenshot</b>${m.content ? ` ${esc(m.content)}` : ''}<div class="small muted" style="margin:2px 0 6px;word-break:break-all">${d.screen ? `This Mac's screen${d.displays ? ` · display ${d.display} of ${d.displays}` : ''}` : esc(d.url)}${d.phone ? ' · phone size' : ''}</div>
        <a href="${src}" target="_blank" rel="noopener"><img class="msg-img shot" src="${src}" alt="${d.screen ? 'Picture of the Mac screen' : `Screenshot of ${esc(d.url)}`}"></a>
        ${folder ? `<div class="small muted" style="margin-top:6px;word-break:break-all">Saved in ${esc(folder)}${atMac() ? ` <button class="btn sm" data-reveal="/api/ai/${m.session_id}/shots/${esc(d.file)}/reveal">Show in Finder</button>` : ' on the Mac'}</div>` : ''}</div>`;
    }
    if (d.type === 'phase_report') return `<div class="msg event"><b>Phase ${esc(d.phase)} done.</b> ${esc(m.content)}${d.before || d.after ? `<div class="small">Before: ${esc(d.before)} · After: ${esc(d.after)}</div>` : ''}</div>`;
    return `<div class="msg event">${esc(m.content)}</div>`;
  }
  const d = m.data || {};
  if (d.kind === 'call') return `<div class="msg tool"><details><summary>→ ${esc(m.content)}</summary><pre>${esc(JSON.stringify(d.input, null, 2))}</pre></details></div>`;
  return `<div class="msg tool${d.is_error ? ' err' : ''}"><details><summary>← ${d.is_error ? 'rejected: ' : ''}${esc(m.content.split('\n')[0].slice(0, 120))}</summary><pre>${esc(m.content)}</pre></details></div>`;
}

async function viewAiDetail(sid) {
  let { session, messages, backups } = await api(`/api/ai/${sid}`);
  const mac = session.workspace === 'mac', computer = session.workspace === 'computer', host = session.workspace === 'host';
  const ai = ENGINE_LABEL[session.engine] || 'AI';
  app.innerHTML = `<div class="chat" data-pane="chat">
  <div class="chat-head"><a class="backlink" href="${computer ? '#/' : host ? '#/servers' : `#/sites/${session.site_id}`}" aria-label="Back">‹</a>
    <div class="chat-title"><b>${esc(session.domain)}</b><span class="small muted" id="meta"></span></div>
    <div class="seg chat-tabs"><button data-pane="chat" class="on">Chat</button><button data-pane="plan">Plan<i id="plandot" hidden></i></button></div></div>
  <div id="actions" class="chat-opts"></div>
  <div class="shell grid2 chat-body"><div class="card stack" id="side"></div>
  <div class="card chat-main"><div class="msgs" id="msgs"></div>
    <div id="approvebar"></div>
    <div id="attached" class="chips"></div>
    <div class="composer"><button class="btn attach" id="attach" type="button" aria-label="Attach files" title="Attach files or images">+</button><input type="file" id="imgs" multiple style="position:absolute;width:1px;height:1px;opacity:0;pointer-events:none" tabindex="-1" aria-hidden="true"><textarea id="say" rows="1" placeholder="Message the AI…"></textarea><button class="btn primary" id="send" aria-label="Send">↑</button></div></div></div></div>`;
  $$('.chat-tabs button').forEach((b) => { b.onclick = () => {
    $('.chat').dataset.pane = b.dataset.pane;
    $$('.chat-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    if (b.dataset.pane === 'chat') msgs.scrollTop = msgs.scrollHeight;
  }; });
  const say = $('#say');
  say.oninput = () => { say.style.height = 'auto'; say.style.height = `${Math.min(say.scrollHeight, 160)}px`; };
  const msgs = $('#msgs');
  msgs.addEventListener('click', async (e) => {
    const id = e.target.dataset?.runsug;
    if (!id) return;
    const m = (await api(`/api/ai/${sid}`)).messages.find((x) => String(x.id) === id);
    if (!m) return;
    e.target.disabled = true;
    try {
      const p = await api(`/api/sites/${session.site_id}/commands`, { body: { command: m.data.command, by: 'ai' } });
      e.target.outerHTML = `<a class="btn sm" href="#/term/${session.site_id}">Running #${p.id} · open Terminal</a>`;
      toast('Started. Tell the AI when it is done, so it can read the output.');
    } catch (err) { fail(err); e.target.disabled = false; }
  });
  msgs.innerHTML = messages.map(messageHtml).join('') || '<div class="empty">Starting…</div>';
  msgs.scrollTop = msgs.scrollHeight;

  const renderSide = () => {
    const working = session.working || session.status === 'working';
    $('#meta').innerHTML = `${badge(working ? 'working' : session.status)} ${esc(kindWord(session.kind))}${computer ? ' · whole Mac, no undo' : host ? ' · whole server' : mac ? ' · Mac copy' : ' · live site'}${Number(session.cost_usd) ? ` · $${Number(session.cost_usd).toFixed(2)}` : ''}`;
    $('#actions').innerHTML = `<div class="row" style="gap:6px;justify-content:flex-end;align-items:center">
        <select class="btn sm" id="opt-eng" title="AI" ${working ? 'disabled' : ''} style="width:auto">${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === session.engine ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select class="btn sm" id="opt-model" title="Model" ${working ? 'disabled' : ''} style="width:auto"><option>${esc(session.model || 'Default model')}</option></select>
        <select class="btn sm" id="opt-access" title="What the AI may do" ${working ? 'disabled' : ''} style="width:auto">
          <option value="read" ${session.access === 'read' ? 'selected' : ''}>Read only</option>
          <option value="ask" ${session.access === 'ask' ? 'selected' : ''}>Ask first (plan + approve)</option>
          <option value="full" ${session.access === 'full' ? 'selected' : ''} ${config.local ? '' : 'disabled'}>Full access</option></select>
        ${working ? `<button class="btn danger sm" id="stopai">Stop ${esc(ai)}</button>` : '<button class="btn danger sm" id="delai">Delete chat</button>'}</div>`;
    const setOpt = async (body) => {
      try { await api(`/api/ai/${sid}/options`, { body }); toast('Applies from your next message.'); }
      catch (err) { fail(err); }
      route();
    };
    modelsFor(session.engine).then((list) => {
      const sel = $('#opt-model');
      if (!sel) return;
      const have = list.some(([k]) => k === (session.model || ''));
      sel.innerHTML = [...list, ...(have ? [] : [[session.model, session.model]])].map(([k, v]) => `<option value="${esc(k)}" ${k === (session.model || '') ? 'selected' : ''}>${esc(v)}</option>`).join('');
    });
    $('#opt-model').onchange = (e) => setOpt({ model: e.target.value });
    $('#opt-eng').onchange = (e) => {
      if (!confirm(`Switch this chat to ${ENGINE_LABEL[e.target.value]}? It continues with the conversation so far (sent as a summary), with its default model.`)) { e.target.value = session.engine; return; }
      setOpt({ engine: e.target.value });
    };
    $('#opt-access').onchange = (e) => {
      const v = e.target.value;
      if (v === 'full' && !confirm(computer ? computerFullWarning(ai) : host
        ? `Give ${ai} full access to the server ${session.domain}?\n\nIt can run any command there without a plan or your approval: restart services, change settings, delete files (as root too, if this SSH login may use sudo). A server has no automatic undo, and every site on it can be affected.\n\n"Ask first" is safer: you see the exact commands before anything changes.`
        : mac
        ? `Give ${ai} full access to ${session.local_path}?\n\nIt can run any command (as you, with your SSH keys and logins) and edit files there without asking. A snapshot is taken first, so Undo restores the files, but not what commands did (installs, git pushes, anything outside the folder).`
        : `Give ${ai} full access to the live site ${session.domain}?\n\nIt can change files, the database and settings without a plan or your approval. It still backs up before each change, so Undo works, but visitors may see problems before you do.`)) { e.target.value = session.access; return; }
      setOpt({ access: v });
    };
    if ($('#delai')) $('#delai').onclick = async () => { if (await deleteChat(sid)) location.hash = '#/ai'; };
    if ($('#stopai')) $('#stopai').onclick = () => api(`/api/ai/${sid}/stop`, { body: {} }).catch(fail);
    $('#send').disabled = working;
    const plan = session.plan;
    let html = '';
    if (session.status === 'awaiting_confirmation') {
      html += `<div class="phase" style="border-color:var(--yellow)"><b>The AI asks for a special permission</b><p class="small">See the latest yellow message. Changing existing SEO data needs your explicit OK.</p>
        <div class="row"><button class="btn primary sm" data-conf="1">Grant</button><button class="btn sm" data-conf="0">Deny</button></div></div>`;
    }
    if (plan) {
      html += `<div><h2>Plan</h2><div class="md small">${md(plan.summary)}</div>
        ${plan.findings?.length ? `<details><summary class="small">Findings (${plan.findings.length})</summary><ul class="small">${plan.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></details>` : ''}</div>
        ${plan.phases.map((p) => {
          const ok = session.approved_phases.includes(p.id);
          return `<div class="phase${ok ? ' approved' : ''}"><label class="check"><input type="checkbox" data-ph="${p.id}" ${ok ? 'checked disabled' : 'checked'}>
            <b>Phase ${p.id}: ${esc(p.title)}</b></label> ${badge(p.risk)}${p.touches_existing_seo ? ' <span class="badge warn">existing SEO</span>' : ''}
            ${p.goal ? `<div class="small muted">${esc(p.goal)}</div>` : ''}<ol class="small">${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>`;
        }).join('')}
        ${plan.phases.some((p) => !session.approved_phases.includes(p.id)) ? '<button class="btn primary" id="approve">Approve selected phases</button>' : ''}`;
    } else html += computer
      ? `<div class="muted small">${session.access === 'full' ? `${esc(ai)} has full access to this Mac in this chat: it acts without showing a plan. There is no undo.`
        : session.access === 'read' ? `${esc(ai)} can only look at files in your home folder in this chat. It cannot change anything.`
        : `${esc(ai)} can look at your files now. Before it runs commands, opens apps or changes anything, its plan appears here and it waits for you to press Approve. Each approval covers that one plan.`}
        <p>Off limits: keys, password stores, browser data, app settings (~/Library, ~/.ssh, ~/.config) and .env files.${session.engine === 'agy' ? ' Gemini works in Desktop, Documents and Downloads only.' : session.engine === 'codex' ? ' Codex stays inside its sandbox: it cannot touch anything outside your home folder.' : ''}</p>
        <p>macOS asks you to allow MuktoOS for Desktop, Documents and Downloads when the app opens, and the first time the AI controls another app or pictures the screen.</p></div>`
      : host
      ? `<div class="muted small">${session.access === 'full' ? `${esc(ai)} has full access to this server in this chat: it runs commands without showing a plan. A server has no automatic undo.`
        : session.access === 'read' ? `${esc(ai)} can only look at this server in this chat (read-only commands, run by MuktoOS). It cannot change anything.`
        : `${esc(ai)} can look at this server now (read-only commands, run by MuktoOS). Before it restarts, installs or changes anything, its plan with the exact commands appears here and it waits for you to press Approve.`}
        <p>Off limits: .env files, private keys and password hashes.</p></div>`
      : mac
      ? `<div class="muted small">${esc(ai)} reads the code in <span class="mono">${esc(session.local_path)}</span> first. The plan appears here; it can only edit files after you approve phases, and a git snapshot is taken first.</div>`
      : `<div class="muted small">${esc(ai)} audits read-only first. The plan appears here; nothing changes until you approve phases.</div>`;
    if (mac && backups.length) html += `<div><h2>Changes on your Mac</h2><pre class="mono small" id="macdiff" style="white-space:pre-wrap;margin:0">Loading…</pre>
      <p class="small muted">Review in your editor or with <code>git diff</code>, then commit, push and Deploy.</p></div>`;
    if (backups.length) {
      html += `<div><h2>${mac ? 'Snapshots' : 'Backups'}</h2>${backups.map((b) => `<div class="row between small" style="padding:4px 0"><span>#${b.id} ${esc(b.kind === 'mac' ? 'Mac folder' : b.kind)} · ${esc(b.note || '')} <span class="muted">${when(b.created_at)}</span></span>
        ${b.removed_at ? '<span class="badge">deleted</span>' : `<span class="row" style="gap:4px;flex-wrap:nowrap">${b.restored_at ? badge('restored') : `<button class="btn sm" data-restore="${b.id}">Restore</button>`}<button class="btn sm danger" data-delbk="${b.id}">Delete</button></span>`}</div>`).join('')}
        ${backups.some((b) => !b.restored_at && !b.removed_at) ? `<button class="btn sm danger" id="restoreall">${mac ? 'Undo all of the AI\'s changes' : 'Undo whole session'}</button>` : ''}</div>`;
    }
    if (session.report) html += `<div><h2>Report</h2><div class="md">${md(session.report)}</div></div>`;
    $('#side').innerHTML = html;
    if ($('#macdiff')) api(`/api/ai/${sid}/diff`).then((d) => {
      $('#macdiff').textContent = [d.stat || 'No changes to tracked files yet.', d.untracked.length ? `New/untracked files:\n${d.untracked.join('\n')}` : ''].filter(Boolean).join('\n\n');
    }).catch((e) => { $('#macdiff').textContent = e.message; });
    const boxes = $$('[data-ph]:not([disabled])');
    const approve = (phases) => api(`/api/ai/${sid}/approve`, { body: { phases } }).catch(fail);
    const syncApprove = () => { if ($('#approve')) $('#approve').disabled = working || !boxes.some((x) => x.checked); };
    boxes.forEach((b) => { b.onchange = syncApprove; });
    syncApprove();
    if ($('#approve')) $('#approve').onclick = () => approve(boxes.filter((x) => x.checked).map((x) => Number(x.dataset.ph)));
    // A plan waiting for approval: say so right above the message box, where people type "ok".
    const pending = plan ? plan.phases.filter((p) => !session.approved_phases.includes(p.id)) : [];
    $('#plandot').hidden = !(pending.length && session.status !== 'done');
    $('#approvebar').innerHTML = pending.length && !working && session.status !== 'done'
      ? `<div class="phase" style="border-color:var(--blue);margin-bottom:8px"><div class="row between" style="flex-wrap:nowrap;gap:12px">
          <span class="small"><b>The plan is waiting for your approval.</b> Typing "ok" here doesn't approve it: nothing changes until you press Approve.</span>
          <button class="btn primary sm" id="approveall" style="white-space:nowrap">Approve ${pending.length === 1 ? 'phase' : `all ${pending.length} phases`}</button></div>
          ${pending.length > 1 ? '<div class="small muted">To approve only some, untick phases in the plan and use "Approve selected phases".</div>' : ''}</div>`
      : '';
    if ($('#approveall')) $('#approveall').onclick = (e) => { e.target.disabled = true; approve(pending.map((p) => p.id)); };
    $$('[data-conf]').forEach((b) => { b.onclick = () => api(`/api/ai/${sid}/confirm`, { body: { granted: b.dataset.conf === '1' } }).catch(fail); });
    $$('[data-restore]').forEach((b) => { b.onclick = async () => {
      if (!confirm(mac ? 'Put the Mac folder back to this snapshot? Changes made after it are lost.' : 'Restore this backup on the live site?')) return;
      b.disabled = true;
      try { await api(`/api/ai/${sid}/restore`, { body: { backupId: Number(b.dataset.restore) } }); toast('Restored'); } catch (e) { fail(e); b.disabled = false; }
    }; });
    $$('[data-delbk]').forEach((b) => { b.onclick = async () => {
      if (!confirm(`Delete backup #${b.dataset.delbk}${mac ? '' : ' from the server'}? The changes made after it can then no longer be undone with it.`)) return;
      b.disabled = true;
      try { await api(`/api/ai/${sid}/backups/${b.dataset.delbk}`, { method: 'DELETE' }); toast('Backup deleted'); } catch (e) { fail(e); b.disabled = false; }
    }; });
    if ($('#restoreall')) $('#restoreall').onclick = async () => {
      if (!confirm('Restore every backup from this session (newest first)?')) return;
      try { await api(`/api/ai/${sid}/restore`, { body: { all: true } }); toast('Session undone'); } catch (e) { fail(e); }
    };
  };
  renderSide();

  // Files to send with the next message: picked with +, pasted, or dropped on the chat.
  let pending = [];
  const sizeText = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const renderAttached = () => {
    $('#attached').innerHTML = pending.map((p, i) => `<span class="chip on" data-drop="${i}" title="Remove">${esc(p.name)} <small>${sizeText(p.size)}</small> ✕</span>`).join('');
    $$('#attached [data-drop]').forEach((c) => { c.onclick = () => { pending.splice(Number(c.dataset.drop), 1); renderAttached(); }; });
  };
  const addFiles = async (files) => {
    for (const f of files) {
      if (/^\.env/i.test(f.name)) { toast('.env files cannot be attached: the AI never sees secrets files.', 'error'); continue; }
      if (!f.size) { toast(`${f.name} is empty (folders cannot be attached)`, 'error'); continue; }
      if (f.size > 25 * 1024 * 1024) { toast(`${f.name} is over 25 MB`, 'error'); continue; }
      if (pending.length >= 10) { toast('At most 10 files per message', 'error'); break; }
      if (pending.reduce((n, p) => n + p.size, 0) + f.size > 100 * 1024 * 1024) { toast('At most 100 MB per message', 'error'); break; }
      try {
        const data = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = () => reject(r.error); r.readAsDataURL(f); });
        pending.push({ name: f.name || `pasted.${(f.type.split('/')[1] || 'bin').replace('jpeg', 'jpg')}`, type: f.type, size: f.size, data });
      } catch (err) { toast(`Could not read ${f.name}: ${err?.message || 'unknown error'}`, 'error'); }
    }
    renderAttached();
  };
  $('#attach').onclick = () => $('#imgs').click();
  $('#imgs').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
  $('#say').addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); addFiles(f); } });
  const chatBox = $('.chat-main');
  chatBox.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
  chatBox.addEventListener('drop', (e) => { const f = [...(e.dataTransfer?.files || [])]; if (f.length) { e.preventDefault(); addFiles(f); } });
  msgs.addEventListener('click', (e) => { const r = e.target.closest('[data-reveal]')?.dataset.reveal; if (r) api(r, { body: {} }).catch(fail); });
  const send = async () => {
    const text = $('#say').value.trim();
    if (!text && !pending.length) return;
    const files = pending;
    $('#say').value = ''; $('#say').style.height = 'auto'; pending = []; renderAttached();
    if (files.length) { $('#send').disabled = true; toast(`Sending ${files.length} file${files.length > 1 ? 's' : ''}…`); }
    try { await api(`/api/ai/${sid}/message`, { body: { text, files: files.map(({ size, ...f }) => f) } }); }
    catch (e) { fail(e); $('#say').value = text; pending = files; renderAttached(); $('#send').disabled = false; }
  };
  $('#send').onclick = send;
  // Enter sends on a keyboard; on a phone Enter is a new line and the ↑ button sends.
  $('#say').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); send(); } };

  on('ai', (ev) => {
    if (ev.sessionId !== sid) return;
    if (ev.message) {
      $('.empty', msgs)?.remove();
      const stick = msgs.scrollTop + msgs.clientHeight >= msgs.scrollHeight - 40;
      msgs.insertAdjacentHTML('beforeend', messageHtml(ev.message));
      if (stick) msgs.scrollTop = msgs.scrollHeight;
    }
    if (ev.session) { session = { ...session, ...ev.session, working: ev.session.status === 'working' }; renderSide(); }
    if (ev.backup) { const i = backups.findIndex((b) => b.id === ev.backup.id); if (i >= 0) backups[i] = { ...backups[i], ...ev.backup }; else backups.push(ev.backup); renderSide(); }
  });
}

// Settings: a menu of sections, one section on screen at a time. The fields of every section stay in the page, so
// one Save covers them all; the bar with Save shows up as soon as something was changed.
const setSections = (cfg) => [
  ['general', 'General', cfg.hosted ? 'server' : 'laptop'],
  ['ai', 'AI', 'spark'],
  ['folders', 'Agent folders', 'folder'],
  ['premium', 'Plugins & themes', 'upload'],
  ['ssh', 'SSH key', 'terminal'],
  ['speed', 'Speed tests', 'bolt'],
  cfg.hosted ? ['access', 'Login', 'user'] : ['access', 'Phone access', 'phone'],
  ['mcp', 'MCP server', 'link'],
];
const setHead = (icon, color, title, text) => `<div class="set-head"><span class="avatar c-${color}">${ico(icon)}</span><div><h2>${title}</h2><p class="small muted">${text}</p></div></div>`;
// One setting: what it is on the left, its control on the right (under it on a phone, or when `wide`).
const opt = (title, hint, control, { id = '', wide = false } = {}) => `<div class="opt${wide ? ' wide' : ''}"><div>${id ? `<label for="${id}">${title}</label>` : `<b>${title}</b>`}${hint ? `<div class="small muted">${hint}</div>` : ''}</div><div>${control}</div></div>`;

async function viewSettings(open) {
  const [cfg, rem, mcp] = await Promise.all([api('/api/config'), api('/api/remote'), api('/api/mcp')]);
  const ro = cfg.local ? '' : 'disabled';
  const where = cfg.hosted ? 'the server' : 'this computer';
  const sections = setSections(cfg);
  const options = (list, value) => list.map(([k, v]) => `<option value="${k}" ${k === value ? 'selected' : ''}>${v}</option>`).join('');
  const engine = (name, p, c, modelHint, pathHint) => `<b>${name}</b><input id="${p}-model" aria-label="${name} model" value="${esc(c?.model || '')}" placeholder="${modelHint}" ${ro}><input id="${p}-path" aria-label="${name} program" value="${esc(c?.path || '')}" placeholder="${pathHint}" ${ro}>`;
  app.innerHTML = `<h1>Settings</h1><p class="sub">Stored on ${where} only (${esc(cfg.configDir)}/config.json, mode 600). ${cfg.local ? '' : 'Read-only from a phone.'}</p>
  <div class="set">
    <div class="set-nav" role="tablist" aria-label="Settings sections">${sections.map(([k, label, icon]) => `<button type="button" role="tab" data-sec="${k}">${ico(icon)}<span>${label}</span></button>`).join('')}</div>
    <div class="set-body">
      <section class="card set-sec" data-sec="general">
        ${setHead(cfg.hosted ? 'server' : 'laptop', 'accent', 'General', `The basics of this MuktoOS on ${where}.`)}
        ${opt('Database', 'The Postgres address where projects, runs, chats and tasks are kept.', `<input id="db" value="${esc(cfg.databaseUrl)}" ${ro}>`, { id: 'db' })}
        ${opt('Package manager', 'For Mac projects: the Terminal buttons and the AI use it.', `<select id="pm" ${ro}>${options([['pnpm', 'pnpm'], ['npm', 'npm'], ['yarn', 'yarn'], ['auto', 'Follow each project\'s lockfile']], cfg.packageManager || 'pnpm')}</select>`, { id: 'pm' })}
      </section>

      <section class="card set-sec" data-sec="ai">
        ${setHead('spark', 'pink', 'AI', 'Which AI works for you, and how long its safety backups are kept.')}
        ${opt('Default AI', 'For new chats. Each chat can still use another one.', `<select id="ai-eng" ${ro}>${options(Object.entries(ENGINE_LABEL), cfg.aiEngine)}</select>`, { id: 'ai-eng' })}
        ${opt('Models and programs', 'Leave a model empty to use that AI\'s own default. Fill in a program only if MuktoOS cannot find it.', `<div class="eng">
          <span></span><span class="small muted">Model</span><span class="small muted">Program</span>
          ${engine('Claude', 'cl', cfg.claude, 'Default', 'claude')}
          ${engine('Codex', 'cx', cfg.codex, 'Default', 'codex')}
          ${engine('Gemini', 'agy', cfg.agy, 'Default', '~/.local/bin/agy')}
        </div>`, { wide: true })}
        ${opt('Keep AI backups for', 'Before it changes a server, the AI backs up what it touches there. After this many days those backups are deleted; 0 keeps them forever.',
    `<div class="row"><input id="bkdays" type="number" min="0" max="3650" value="${Number(cfg.backupKeepDays ?? 30)}" style="width:96px" ${ro}><span class="muted">days</span>${config.local ? '<button class="btn sm" id="bkclean" type="button" style="margin-left:auto">Delete old backups now</button>' : ''}</div>`, { id: 'bkdays' })}
      </section>

      <section class="card set-sec" data-sec="folders">
        ${setHead('folder', 'orange', 'Agent folders', 'One folder per server project with <code>AGENTS.md</code> (context; the Claude and Gemini files point to it), a shared <code>WORKLOG.md</code> and an owner-only <code>.env</code> with the access details. Open any AI agent in it to work on that project.')}
        ${opt('Folder', `Where the folders are kept on ${where}.`, `<input id="projdir" value="${esc(cfg.projectsDir || '')}" placeholder="~/MuktoOS Projects (default)" ${ro}>`, { id: 'projdir' })}
        ${cfg.hosted ? '' : opt('Keep the same as on another MuktoOS', 'Its SSH login. Notes, work logs, your own lines in <code>.env</code> and other files are merged both ways every few minutes, for projects both have. Nothing is deleted: a file you remove comes back from the other side.',
    `<input id="agsync" value="${esc(cfg.agentSync || '')}" placeholder="off · for example muktoos@my-server" ${ro}>
          <div class="row" style="margin-top:10px;flex-wrap:nowrap"><button class="btn sm" id="agsync-now" ${cfg.local && cfg.agentSync ? '' : 'disabled'}>Sync now</button><span class="small muted" id="agsync-state" style="white-space:normal"></span></div>`, { id: 'agsync' })}
      </section>

      <section class="card set-sec" data-sec="premium">
        ${setHead('upload', 'green', 'Plugins &amp; themes', 'Keep the vendor zips of premium plugins and themes in one folder: <code>plugins/</code> and <code>themes/</code>. Replace a zip when a new version comes out; update runs upload it to every site that needs it.')}
        ${opt('Folder', `Where the zips are kept on ${where}.`, `<div class="row" style="flex-wrap:nowrap"><input id="zipdir" value="${esc(cfg.localZipDir)}" placeholder="~/MuktoOS Premium (default)" ${ro}>${cfg.local && !cfg.hosted ? '<button class="btn" id="openzip">Open folder</button>' : ''}</div>`, { id: 'zipdir' })}
        ${opt('In the folder now', '', '<div id="ziplist" class="small muted">Reading folder…</div>', { wide: true })}
        ${opt('Web address', 'Optional: a folder on your own hosting that lists the zips. MuktoOS keeps a copy of each zip and uploads it over SSH, so the address and its password never reach a site.',
          `<div class="stack"><input id="wz-url" value="${esc(cfg.webZips.url)}" placeholder="https://files.example.com/premium/" inputmode="url" autocomplete="off" ${ro}>
            <div class="fields2">
              <label class="f"><span>Username</span><input id="wz-user" value="${esc(cfg.webZips.user)}" autocomplete="off" ${ro}></label>
              <label class="f"><span>Password ${cfg.webZips.hasPassword ? '(saved)' : ''}</span><input id="wz-pass" type="password" autocomplete="new-password" placeholder="${cfg.webZips.hasPassword ? '••••••••' : ''}" ${ro}></label>
            </div>
            ${cfg.webZips.url ? `<div class="row">${cfg.local ? '<button class="btn sm" id="wz-check">Check now</button>' : ''}<span class="small muted" id="wz-state"></span></div>` : ''}</div>`, { id: 'wz-url' })}
        ${cfg.webZips.url ? opt('At the web address now', '', '<div id="wzlist" class="small muted">Reading…</div>', { wide: true }) : ''}
        <div class="opt wide"><details ${cfg.spaces.bucket ? 'open' : ''}><summary><b>Also use a cloud bucket</b> <span class="small muted">optional · S3, R2, Spaces</span></summary>
          <div class="fields2" style="margin-top:14px">
            <label class="f"><span>Endpoint</span><input id="sp-endpoint" value="${esc(cfg.spaces.endpoint)}" placeholder="https://nyc3.digitaloceanspaces.com" ${ro}></label>
            <label class="f"><span>Region</span><input id="sp-region" value="${esc(cfg.spaces.region)}" placeholder="nyc3 / auto" ${ro}></label>
            <label class="f"><span>Bucket</span><input id="sp-bucket" value="${esc(cfg.spaces.bucket)}" ${ro}></label>
            <label class="f"><span>Folder prefix</span><input id="sp-prefix" value="${esc(cfg.spaces.prefix)}" placeholder="plugins/" ${ro}></label>
            <label class="f"><span>Access key</span><input id="sp-key" value="${esc(cfg.spaces.key)}" ${ro}></label>
            <label class="f"><span>Secret ${cfg.spaces.hasSecret ? '(saved)' : ''}</span><input id="sp-secret" type="password" placeholder="${cfg.spaces.hasSecret ? '••••••••' : ''}" ${ro}></label>
          </div>
          ${cfg.local ? '<div class="row" style="margin-top:12px"><button class="btn sm" id="testsp">Test bucket</button><span class="small muted">Tests what is saved: save first.</span></div>' : ''}
        </details></div>
      </section>

      <section class="card set-sec" data-sec="ssh">
        ${setHead('terminal', 'blue', 'SSH key', `MuktoOS reaches your servers over SSH from ${where}, with a key and never a password.`)}
        ${opt('Private key', 'Leave empty to use your normal SSH setup (ssh-agent, <code>~/.ssh/config</code>).', `<input id="ssh-key" value="${esc(cfg.ssh.keyPath)}" placeholder="~/.ssh/id_ed25519" ${ro}>`, { id: 'ssh-key' })}
        ${cfg.publicKey
    ? opt('Your public key', 'Add it to a server, or to its hosting panel, so MuktoOS can connect.', `<textarea readonly id="pubkey" aria-label="Your public key" style="min-height:76px">${esc(cfg.publicKey)}</textarea><div class="row" style="margin-top:8px"><button class="btn sm" id="copykey" type="button">Copy</button></div>`, { wide: true })
    : opt('Your public key', 'No SSH key found. Create one with <code>ssh-keygen -t ed25519</code>.', '', { wide: true })}
      </section>

      <section class="card set-sec" data-sec="speed">
        ${setHead('bolt', 'orange', 'Speed tests', 'Speed work measures pages with Google PageSpeed. Without your own key, Google\'s shared allowance is usually used up.')}
        ${opt('PageSpeed API key', `${cfg.hasPsiKey ? `Saved: <span class="mono">${esc(cfg.psiKey)}</span>. Type a new one to replace it.` : 'Not set yet.'} The key is free: <a href="https://developers.google.com/speed/docs/insights/v5/get-started" target="_blank" rel="noopener">get a key from Google</a>.`,
    `<input id="psi" type="password" autocomplete="off" placeholder="${cfg.hasPsiKey ? 'Saved' : 'Paste the key'}" ${ro}>
          ${cfg.local ? '<div class="row" style="margin-top:10px"><button class="btn sm" id="testpsi">Test PageSpeed</button><span class="small muted">Tests what is saved: save first.</span></div>' : ''}`, { id: 'psi' })}
      </section>

      <section class="card set-sec" data-sec="access" id="${cfg.hosted ? 'loginbox' : 'remote'}"></section>
      <section class="card set-sec" data-sec="mcp" id="mcpbox"></section>

      ${cfg.local ? '<div class="savebar" id="savebar" hidden><span>Unsaved changes</span><button class="btn" id="discard" type="button">Discard</button><button class="btn primary" id="save" type="button">Save</button></div>' : ''}
    </div>
  </div>`;

  // one section at a time; the address remembers which, without loading the page again
  const show = (k) => {
    $$('.set-sec').forEach((s) => { s.hidden = s.dataset.sec !== k; });
    const nav = $('.set-nav');
    $$('.set-nav button').forEach((b) => {
      const on = b.dataset.sec === k;
      b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on));
      // on a phone the menu is a row you swipe: bring the chosen one into view (sideways only)
      if (on) nav.scrollLeft += b.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - b.offsetWidth) / 2;
    });
    history.replaceState(null, '', k === 'general' ? '#/settings' : `#/settings/${k}`);
  };
  $$('.set-nav button').forEach((b) => { b.onclick = () => show(b.dataset.sec); });
  show(sections.some(([k]) => k === open) ? open : 'general');

  if ($('#agsync-now')) {
    const say = (s) => {
      const l = s.last, n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
      $('#agsync-state').textContent = !s.target ? 'Off' : s.running ? 'Syncing…' : !l ? 'No sync yet since MuktoOS started' : l.error ? `Failed ${when(l.at)}: ${l.error}`
        : `Synced ${when(l.at)}: ${n(l.projects, 'project')}, ${n(l.files, 'file')}${l.changed ? `, ${l.changed} brought in line` : ''}${l.held.length ? `. Left alone: ${l.held.map((h) => `${h.file} (${h.why})`).join('; ')}` : ''}`;
    };
    api('/api/agent-sync').then(say).catch(() => {});
    $('#agsync-now').onclick = async (e) => {
      e.target.disabled = true; $('#agsync-state').textContent = 'Syncing…';
      try { say({ target: cfg.agentSync, last: await api('/api/agent-sync', { method: 'POST' }) }); } catch (err) { fail(err); }
      e.target.disabled = false;
    };
  }
  if ($('#copykey')) $('#copykey').onclick = () => navigator.clipboard.writeText(cfg.publicKey).then(() => toast('Public key copied'), fail);
  if (cfg.local) {
    // the Login and Phone access section saves by itself; everything else waits for Save
    $('.set-body').addEventListener('input', (e) => { if (!e.target.closest('[data-sec=access], [data-sec=mcp]')) $('#savebar').hidden = false; });
    $('#discard').onclick = () => route();
    $('#save').onclick = async () => {
      const v = (id) => $(id).value;
      try {
        await api('/api/config', { body: {
          databaseUrl: v('#db'), localZipDir: v('#zipdir'), projectsDir: v('#projdir'), agentSync: $('#agsync')?.value,
          webZips: { url: v('#wz-url'), user: v('#wz-user'), password: v('#wz-pass') },
          spaces: { endpoint: v('#sp-endpoint'), region: v('#sp-region'), bucket: v('#sp-bucket'), prefix: v('#sp-prefix'), key: v('#sp-key'), secret: v('#sp-secret') },
          ssh: { keyPath: v('#ssh-key') }, claude: { model: v('#cl-model'), path: v('#cl-path') }, agy: { model: v('#agy-model'), path: v('#agy-path') }, codex: { model: v('#cx-model'), path: v('#cx-path') }, aiEngine: $('#ai-eng').value, packageManager: $('#pm').value, backupKeepDays: Number($('#bkdays').value) || 0, psiKey: v('#psi'),
        } });
        toast('Saved'); route();
      } catch (e) { fail(e); }
    };
    $('#testpsi').onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = 'Testing… (up to a minute)';
      try { const r = await api('/api/pagespeed/test', { body: {} }); toast(`PageSpeed works (test page scored ${r.score})`); } catch (err) { fail(err); }
      e.target.disabled = false; e.target.textContent = 'Test PageSpeed';
    };
    $('#testsp').onclick = async () => {
      try { const r = await api('/api/spaces/test', { body: {} }); toast(`Bucket OK · ${r.plugins} plugin zips, ${r.themes} theme zips`); } catch (e) { fail(e); }
    };
  }
  if ($('#openzip')) $('#openzip').onclick = () => api('/api/premium/open', { body: {} }).catch(fail);
  const zipTable = (files) => {
    const ok = files.filter((f) => !f.error), bad = files.filter((f) => f.error);
    return files.length ? `<table class="t" style="margin-top:6px"><tbody>
      ${ok.map((f) => `<tr><td><b>${esc(f.name)}</b> <span class="tag">${esc(f.type)}</span><div class="muted">${esc(f.file)}</div></td><td class="mono">${esc(f.slug)}</td><td>${esc(f.version)}</td></tr>`).join('')}
      ${bad.map((f) => `<tr><td colspan="3" style="color:var(--red)">${esc(f.file)}: ${esc(f.error)}</td></tr>`).join('')}</tbody></table>`
      : '<p style="margin:6px 0 0">No zips yet.</p>';
  };
  api('/api/premium').then((z) => {
    $('#ziplist').innerHTML = `<div class="mono" style="font-size:11.5px">${esc(z.dir)}</div>${zipTable(z.files)}`;
  }).catch((e) => { $('#ziplist').textContent = e.message; });
  if ($('#wzlist')) {
    const showWeb = (z) => {
      const s = z.status;
      $('#wz-state').textContent = !s ? 'Not checked since MuktoOS started' : s.error ? `Could not be read: ${s.error}`
        : `Checked ${when(s.at)}: ${s.found} zip${s.found === 1 ? '' : 's'}${s.fetched ? `, ${s.fetched} fetched` : ''}${s.removed ? `, ${s.removed} removed` : ''}`;
      $('#wz-state').style.color = s?.error ? 'var(--red)' : '';
      $('#wzlist').innerHTML = zipTable(z.files)
        + (s?.errors || []).map((e) => `<div style="color:var(--red);margin-top:6px">${esc(e.file)}: ${esc(e.why)}</div>`).join('');
    };
    api('/api/premium/web').then(showWeb).catch((e) => { $('#wzlist').textContent = e.message; });
    if ($('#wz-check')) $('#wz-check').onclick = async (e) => {
      e.target.disabled = true; $('#wz-state').style.color = ''; $('#wz-state').textContent = 'Checking… the first time every zip is fetched once';
      try { showWeb(await api('/api/premium/web', { body: {} })); } catch (err) { $('#wz-state').textContent = ''; fail(err); }
      e.target.disabled = false;
    };
  }
  if (cfg.hosted) renderLogin(cfg);
  renderRemote(cfg, rem);
  renderMcp(cfg, mcp);
  on('devices', () => api('/api/remote').then((r) => renderRemote(cfg, r)).catch(() => {}));
}

// Settings → MCP server: the switch, the address, the token (shown once: `fresh`) and what an approval through it allows.
function renderMcp(cfg, m, fresh = '') {
  const el = $('#mcpbox');
  if (!el) return;
  const urls = [m.address, m.dnsName].filter(Boolean).map((host) => `http://${host}:${m.port}/mcp`);
  const example = JSON.stringify({ mcpServers: { muktoos: { type: 'http', url: urls[0] || `http://TAILSCALE-ADDRESS:${m.port}/mcp`, headers: { Authorization: 'Bearer YOUR_TOKEN' } } } }, null, 2);
  const dis = cfg.local ? '' : 'disabled';
  el.innerHTML = `${setHead('link', 'accent', 'MCP server', `For an AI agent of your own on your Tailscale network. It can read, add, change and delete tasks, and approve a task so the AI here starts on it. It listens only on the Tailscale address of ${cfg.hosted ? 'this server' : 'this computer'}: the internet cannot reach it.`)}
    ${opt('MCP server', m.enabled && !m.listening ? `<span class="err">${esc(m.error || 'Starting…')}</span> It tries again every half minute.` : '',
    `<div class="row between"><span>${m.enabled ? badge(m.listening ? 'ok' : 'failed') : ''} <span class="muted" id="mcp-state">${m.enabled ? (m.listening ? 'On' : 'On, but not reachable') : 'Off'}</span></span>
      ${cfg.local ? (m.enabled ? '<button class="btn danger sm" id="mcp-off">Turn off</button>' : '<button class="btn primary sm" id="mcp-on">Turn on</button>') : ''}</div>`)}
    ${m.listening ? opt('Address for the agent', 'Health check without a token: the same address ending in <code>/health</code>.',
    urls.map((u) => `<div class="row between mcp-url" style="flex-wrap:nowrap;gap:8px"><span class="mono" style="overflow-wrap:anywhere">${esc(u)}</span><button class="btn sm" type="button" data-copy="${esc(u)}">Copy</button></div>`).join(''), { wide: true }) : ''}
    ${opt('Token', m.tokenFromEnv ? 'Set by <code>MCP_API_TOKEN</code> in the environment: change it there.' : 'The agent sends it with every request. MuktoOS keeps only its fingerprint, so it is shown once: when it is made.',
    fresh ? `<div class="row between" style="flex-wrap:nowrap;gap:8px"><input id="mcp-token" class="mono" readonly aria-label="The new token" value="${esc(fresh)}"><button class="btn sm primary" type="button" data-copy="${esc(fresh)}">Copy</button></div>
        <div class="small" style="margin-top:6px"><b>Copy it now.</b> It is not shown again; if it is lost, make a new one.</div>`
      : `<div class="row between"><span class="muted" id="mcp-tokenstate">${m.hasToken ? 'A token is set.' : 'No token yet.'}</span>${cfg.local && !m.tokenFromEnv ? `<button class="btn sm" id="mcp-newtoken">${m.hasToken ? 'Make a new token' : 'Make a token'}</button>` : ''}</div>`, { wide: !!fresh })}
    ${opt('When the agent approves a task', 'Ask first: the AI makes a plan and nothing changes until you approve the plan in MuktoOS. Full access: the AI does the task at once.',
    `<select id="mcp-access" ${dis}><option value="ask" ${m.access === 'ask' ? 'selected' : ''}>Ask first</option><option value="full" ${m.access === 'full' ? 'selected' : ''}>Full access</option></select>`, { id: 'mcp-access' })}
    ${opt('Port', m.portFromEnv ? 'Set by <code>MCP_PORT</code> in the environment.' : 'Default 8787.',
    `<div class="row" style="flex-wrap:nowrap"><input id="mcp-port" type="number" min="1024" max="65535" value="${m.port}" style="width:110px" ${m.portFromEnv ? 'disabled' : dis}>${cfg.local && !m.portFromEnv ? '<button class="btn sm" id="mcp-setport" type="button">Set</button>' : ''}</div>`, { id: 'mcp-port' })}
    ${opt('Settings for the agent', 'Put your token in place of YOUR_TOKEN in the agent\'s own settings, never in a chat.', `<textarea readonly id="mcp-example" aria-label="Example settings for the agent" class="mono" style="min-height:190px">${esc(example)}</textarea>`, { wide: true })}`;
  // after a change the section is drawn again from the server's answer; `pick` says which token (if any) to keep showing
  const send = async (path, body, said, pick = () => '') => { try { const r = await api(path, { body }); if (said) toast(said); renderMcp(cfg, r, pick(r)); } catch (err) { fail(err); renderMcp(cfg, m, fresh); } };
  $$('[data-copy]', el).forEach((b) => { b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied'), fail); });
  if ($('#mcp-on')) $('#mcp-on').onclick = async () => {
    let token = ''; // the first time, the token is made with it and shown once
    try { if (!m.hasToken) ({ token } = await api('/api/mcp/token', { body: {} })); } catch (err) { fail(err); return; }
    send('/api/mcp', { enabled: true }, 'MCP server on', () => token);
  };
  if ($('#mcp-off')) $('#mcp-off').onclick = () => send('/api/mcp', { enabled: false }, 'MCP server off');
  if ($('#mcp-newtoken')) $('#mcp-newtoken').onclick = () => {
    if (m.hasToken && !confirm('Make a new token? The token the agent has now stops working at once.')) return;
    send('/api/mcp/token', {}, 'New token made', (r) => r.token);
  };
  $('#mcp-access').onchange = (e) => {
    if (e.target.value === 'full' && !confirm('Full access: a task the agent approves is done by the AI at once, on a live site too, without you seeing a plan first. Allow this?')) { e.target.value = 'ask'; return; }
    send('/api/mcp', { access: e.target.value }, e.target.value === 'full' ? 'Tasks the agent approves now run with Full access' : 'Tasks the agent approves now ask first', () => fresh);
  };
  if ($('#mcp-setport')) $('#mcp-setport').onclick = () => send('/api/mcp', { port: Number($('#mcp-port').value) }, 'Port set', () => fresh);
}

// Hosted MuktoOS: the owner's sign-in. The password is the only door, so changing it signs every other browser out.
async function renderLogin(cfg) {
  const st = await api('/api/login/state').catch(() => ({}));
  const el = $('#loginbox');
  if (!el) return;
  el.innerHTML = `${setHead('user', 'accent', 'Login', `Signed in as <b>${esc(cfg.user || '')}</b>. Whoever can reach this MuktoOS still needs this login: use a long password that you use nowhere else.`)}
    ${opt('Change the password', 'At least 10 characters. Changing it signs every other browser out.', `<div class="stack">
      <label class="f"><span>Current password</span><input id="pw-old" type="password" autocomplete="current-password"></label>
      <label class="f"><span>New password</span><input id="pw-new" type="password" autocomplete="new-password"></label>
      <label class="f"><span>New password again</span><input id="pw-new2" type="password" autocomplete="new-password"></label>
      <div class="row"><button class="btn primary" id="pw-save">Change password</button></div></div>`)}
    ${opt('Signed-in browsers', `${st.browsers === 1 ? 'Only this browser is signed in.' : `${st.browsers || 'Several'} browsers are signed in, this one included.`} A browser stays signed in for 30 days after its last visit.`,
    `<div class="row"><button class="btn" id="out">Sign out</button>${st.browsers > 1 ? '<button class="btn" id="outothers">Sign out everywhere else</button>' : ''}</div>`)}
    ${opt('Notifications', '', '<button class="btn sm" id="notif">Enable notifications in this browser</button>')}`;
  $('#pw-save').onclick = async (e) => {
    if ($('#pw-new').value !== $('#pw-new2').value) { toast('The two new passwords are not the same', 'error'); return; }
    e.target.disabled = true;
    try {
      await api('/api/login/password', { body: { current: $('#pw-old').value, password: $('#pw-new').value } });
      toast('Password changed. Other browsers were signed out.'); renderLogin(cfg);
    } catch (err) { fail(err); e.target.disabled = false; }
  };
  $('#out').onclick = async () => { try { await api('/api/logout', { body: {} }); location.href = '/login'; } catch (err) { fail(err); } };
  if ($('#outothers')) $('#outothers').onclick = async () => { try { const r = await api('/api/login/others', { body: {} }); toast(`Signed out ${r.signedOut} other browser${r.signedOut === 1 ? '' : 's'}`); renderLogin(cfg); } catch (err) { fail(err); } };
  $('#notif').onclick = () => Notification.requestPermission().then((p) => toast(`Notifications: ${p}`)).catch(fail);
}

function renderRemote(cfg, rem) {
  const ts = rem.tailscale;
  const el = $('#remote');
  if (!el) return;
  el.innerHTML = `${setHead('phone', 'accent', 'Phone access', 'Work stays on this Mac; a phone is a second screen over your private Tailscale network. Nothing is opened to the internet, and every phone must be approved here.')}
    ${opt('Tailscale', `${esc(ts.user || '')}${ts.error && !ts.running ? ` ${esc(ts.error)}` : ''}`,
    `<div class="row between"><span>${!ts.installed ? badge('not installed') : ts.running ? badge('ok') : badge('stopped')} <span class="muted">Phone access is ${rem.enabled ? 'on' : 'off'}</span></span>
      ${cfg.local ? (rem.enabled ? '<button class="btn danger sm" id="roff">Turn off</button>' : `<button class="btn primary sm" id="ron" ${ts.running ? '' : 'disabled'}>Turn on phone access</button>`) : ''}</div>`)}
    ${rem.enabled && ts.url ? opt('Open on your phone', 'Same Tailscale account on both devices; MagicDNS and HTTPS certificates enabled in the admin console.', `<a href="${esc(ts.url)}" class="mono" style="overflow-wrap:anywhere">${esc(ts.url)}</a>`) : ''}
    ${opt('Linked devices', '', rem.devices.length ? rem.devices.map((d) => `<div class="row between dev">
      <span><b>${esc(d.name)}</b> ${d.online ? badge('ok') : ''}${d.push ? ' <span class="tag">push</span>' : ''}<div class="small muted">${esc(d.userAgent)} · linked ${when(d.linkedAt)}${d.lastSeen ? ` · seen ${when(d.lastSeen)}` : ''}</div></span>
      ${cfg.local ? `<button class="btn sm danger" data-rev="${esc(d.id)}">Log out</button>` : ''}</div>`).join('') : '<span class="small muted">No devices linked.</span>', { wide: true })}
    ${opt('Notifications', '', `<button class="btn sm" id="notif">${cfg.device ? 'Enable push on this phone' : 'Enable desktop notifications'}</button>`)}`;
  if ($('#ron')) $('#ron').onclick = async (e) => { e.target.disabled = true; try { await api('/api/remote/enable', { body: {} }); toast('Phone access on'); route(); } catch (err) { fail(err); e.target.disabled = false; } };
  if ($('#roff')) $('#roff').onclick = async () => { try { await api('/api/remote/disable', { body: {} }); toast('Phone access off'); route(); } catch (err) { fail(err); } };
  $$('[data-rev]').forEach((b) => { b.onclick = async () => { try { await api(`/api/devices/${b.dataset.rev}`, { method: 'DELETE' }); route(); } catch (err) { fail(err); } }; });
  $('#notif').onclick = () => (cfg.device ? enablePush() : Notification.requestPermission().then((p) => toast(`Notifications: ${p}`))).catch(fail);
}

async function enablePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('Push needs the home-screen app (Safari → Share → Add to Home Screen) on iOS 16.4+');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications were not allowed');
  const reg = await navigator.serviceWorker.ready;
  const { key } = await api('/api/push/key');
  const pad = '='.repeat((4 - (key.length % 4)) % 4);
  const raw = atob((key + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
  await api('/api/push/subscribe', { body: sub.toJSON() });
  toast('Push notifications on');
}

// ---- router ----------------------------------------------------------------
// ---- Terminal: commands in a project's Mac folder, started only by the user --
const linkUrls = (urls) => (urls || []).map((u) => `<a class="btn sm" href="${esc(u)}" target="_blank" rel="noopener">Open ${esc(u.replace(/^https?:\/\//, ''))}</a>`).join(' ');

async function viewTerminal(siteId) {
  const [sites, data] = await Promise.all([api('/api/sites'), api(`/api/sites/${siteId}/commands`)]);
  const site = sites.find((s) => s.id === siteId);
  if (!site) { app.innerHTML = '<div class="empty">Project not found.</div>'; return; }
  let cmds = data.commands, current = cmds[cmds.length - 1]?.id || null;
  app.innerHTML = `<div class="row between"><div><h1>${esc(site.domain)} · Terminal</h1>
      <p class="sub mono">${esc(site.local_path || 'No Mac folder linked')}</p></div><a class="btn" href="#/sites">Back to Projects</a></div>
    <div class="shell grid2"><div class="card stack">
      ${data.local ? `<div class="row" style="flex-wrap:nowrap"><input id="cmd" class="mono" placeholder="Any command, e.g. npm run dev" autocomplete="off"><button class="btn primary" id="runcmd">Run</button></div>
        <div class="chips">${data.suggested.map((c) => `<span class="chip" data-c="${esc(c)}">${esc(c)}</span>`).join('')}</div>`
        : '<p class="small muted">Commands can only be started on the Mac itself. You can watch them here.</p>'}
      <h3 style="margin-bottom:0">Commands</h3><div id="cmdlist" class="stack"></div>
      <p class="small muted" style="margin:0">Runs in your login shell in the project folder, like Terminal. Only you start commands; the AI can suggest one and read its output.</p>
    </div>
    <div class="card"><div class="term-head"><div class="small muted" id="outcap">Output</div><div id="outurls"></div></div><pre class="term mono" id="out" style="white-space:pre-wrap;margin:0"></pre></div></div>`;
  const out = $('#out');
  const renderList = () => {
    $('#cmdlist').innerHTML = cmds.length ? [...cmds].reverse().map((c) => `<div class="row between${c.id === current ? ' sel' : ''}" data-id="${c.id}" style="cursor:pointer;flex-wrap:nowrap;gap:8px;padding:6px 8px;border-radius:8px;${c.id === current ? 'background:var(--z100)' : ''}">
        <span class="mono small" style="overflow-wrap:anywhere">${esc(c.command)}</span>
        <span class="row" style="flex-wrap:nowrap;gap:6px">${badge(c.status === 'done' ? 'ok' : c.status)}${c.status === 'running' && data.local ? `<button class="btn sm danger" data-stop="${c.id}">Stop</button>` : ''}</span></div>`).join('')
      : '<p class="small muted">Nothing run yet.</p>';
    $$('#cmdlist [data-id]').forEach((r) => { r.onclick = (e) => { if (!e.target.dataset.stop) show(Number(r.dataset.id)); }; });
    $$('[data-stop]').forEach((b) => { b.onclick = () => api(`/api/commands/${b.dataset.stop}/stop`, { body: {} }).catch(fail); });
    const c = cmds.find((x) => x.id === current);
    $('#outcap').textContent = c ? `$ ${c.command}${c.status === 'stopped' ? '  (stopped)' : c.code !== null && c.code !== undefined ? `  (exit ${c.code})` : ''}` : 'Output';
    $('#outurls').innerHTML = c ? linkUrls(c.urls) : '';
  };
  const show = async (cid) => {
    current = cid; renderList();
    const p = await api(`/api/commands/${cid}`).catch(() => null);
    out.textContent = p?.out || '';
    out.scrollTop = out.scrollHeight;
  };
  const run = async (command) => {
    if (!command.trim()) return;
    try { const p = await api(`/api/sites/${siteId}/commands`, { body: { command } }); if (!cmds.some((c) => c.id === p.id)) cmds.push(p); current = p.id; out.textContent = ''; show(p.id); } catch (e) { fail(e); }
  };
  if (data.local) {
    $('#runcmd').onclick = () => { run($('#cmd').value); $('#cmd').value = ''; };
    $('#cmd').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#runcmd').click(); } };
    $$('[data-c]').forEach((c) => { c.onclick = () => run(c.dataset.c); });
    $('#cmd').focus();
  }
  renderList();
  if (current) show(current);
  on('proc', (p) => {
    if (p.siteId !== siteId) return;
    const i = cmds.findIndex((c) => c.id === p.id);
    if (i >= 0) cmds[i] = p; else cmds.push(p);
    renderList();
  });
  on('procout', (o) => {
    if (o.id !== current) return;
    const stick = out.scrollTop + out.clientHeight >= out.scrollHeight - 30;
    out.textContent = (out.textContent + o.text).slice(-400_000);
    if (stick) out.scrollTop = out.scrollHeight;
  });
}

// ---- tasks: a small board (To do, Doing, Done) ---------------------------------
const TASK_COLS = [['todo', 'To do'], ['doing', 'Doing'], ['done', 'Done']];
// How a card that was given to the AI stands: [badge colour, words].
const TASK_AI = { working: ['working', 'AI working…'], waiting: ['awaiting_approval', 'AI needs you'], replied: ['warn', 'AI replied'], done: ['done', 'AI finished'], failed: ['failed', 'AI failed'] };
const taskAi = (t) => (TASK_AI[t.agent] ? `<span class="badge ${TASK_AI[t.agent][0]}">${TASK_AI[t.agent][1]}</span>` : '');
// Where an AI started from this MuktoOS can work on a project: on its server, or in its folder on the Mac (not from the server copy).
const workPlaces = (hasServer, hasFolder) => [hasServer ? ['server', 'On the server (the live site)'] : null, hasFolder && !config.hosted ? ['mac', 'On the Mac copy (edits code, you deploy)'] : null].filter(Boolean);
const noPlace = (name) => (config.hosted ? `${name} has no server, so the AI cannot reach it from this server copy. If its code is in a folder on your Mac, approve the task in MuktoOS on the Mac.`
  : `${name} has no server and no linked Mac folder: add one in Projects → Edit.`);
const taskStuck = (t) => !!t.site_id && !workPlaces(t.has_server, t.has_folder).length; // a project the AI cannot work on from here
// A card can go to the AI when it has a project the AI can work on, and the AI does not have it already (or its try failed, or its chat is gone).
const canApprove = (t) => !!t.site_id && !taskStuck(t) && (!t.agent || t.agent === 'failed' || (!t.session_id && t.agent !== 'done'));
const aiName = (t) => (t.ai_engine ? `${ENGINE_LABEL[t.ai_engine] || t.ai_engine}${t.ai_model ? ` · ${t.ai_model}` : ''}` : '');
const taskPic = (t, name) => `/api/board/${t.id}/images/${encodeURIComponent(name)}`;

async function viewTasks() {
  const canDrag = matchMedia('(hover: hover) and (pointer: fine)').matches; // a mouse; on a phone a card is moved from its pop-up
  const here = config.hosted ? 'the server' : 'this computer';
  let tasks = [], sites = null, dragging = null, pending = null;
  app.innerHTML = `<div class="row between page-head"><div><h1>Tasks</h1><p class="sub">Write a task, choose its project and approve it: the AI works on it and writes the result on the card. ${canDrag ? 'Drag a card to move it, click it to open.' : 'Tap a card to open it.'}</p></div>
    <button class="btn primary" id="newtask">New task</button></div>
    <div class="board" id="board">${TASK_COLS.map(([s, label]) => `<section class="col" data-s="${s}" aria-label="${label}">
      <header><h3>${label}</h3><span class="badge" data-n>0</span>${s === 'done' ? '<button class="btn sm" id="cleardone" hidden>Clear</button>' : ''}</header>
      <div class="cards"></div>
      <button class="btn sm addcard" data-add="${s}" aria-label="Add a task to ${label}">+ Add a task</button>
    </section>`).join('')}</div>`;
  const board = $('#board');
  const card = (t) => `<article class="tcard" data-id="${t.id}" role="button" tabindex="0"${canDrag ? ' draggable="true"' : ''}><div class="tt">${esc(t.title)}</div>
    ${t.notes ? `<div class="tnote">${esc(t.notes.slice(0, 160))}</div>` : ''}
    ${t.images.length ? `<div class="tpics">${t.images.slice(0, 3).map((n) => `<img src="${taskPic(t, n)}" alt="" loading="lazy" draggable="false">`).join('')}${t.images.length > 3 ? `<span class="small muted">+${t.images.length - 3}</span>` : ''}</div>` : ''}
    ${t.domain || t.agent ? `<div class="tmeta">${t.domain ? `<span class="badge">${esc(t.domain)}</span>` : ''}${taskAi(t)}${taskStuck(t) && !t.agent ? `<span class="badge warn" title="${esc(noPlace(t.domain))}">${config.hosted ? 'Mac only' : 'Nowhere to work'}</span>` : ''}${canApprove(t) ? `<button class="btn sm primary" data-approve="${t.id}">${t.agent === 'failed' ? 'Try again' : 'Approve'}</button>` : ''}</div>` : ''}</article>`;
  const draw = () => {
    for (const col of $$('.col', board)) {
      const mine = tasks.filter((t) => t.status === col.dataset.s);
      $('.cards', col).innerHTML = mine.map(card).join('');
      $('[data-n]', col).textContent = mine.length;
    }
    $('#cleardone').hidden = !tasks.some((t) => t.status === 'done');
  };
  const load = async () => {
    const rows = await api('/api/board');
    if (!board.isConnected) return; // the user went to another page meanwhile
    tasks = rows;
    if (!dragging) draw();
  };
  const act = async (fn) => { try { await fn(); await load(); return true; } catch (e) { fail(e); return false; } };

  // Approve: the AI starts on the card, in a chat of its own.
  const approve = async (t) => {
    sites ??= await api('/api/sites');
    const site = sites.find((s) => s.id === t.site_id);
    if (!site) { toast('This task has no project: open it and choose one first.', 'error'); return; }
    const places = workPlaces(!!site.hostname, !!site.local_path);
    if (!places.length) { toast(noPlace(site.domain), 'error'); return; }
    const fullOk = !!config.local; // the same rule as in a chat: Full access is not given from a linked phone
    const again = !!t.session_id; // "Try again": the card's chat goes on, with what it had unless changed here
    const engine0 = (again && t.ai_engine) || config.aiEngine || 'claude';
    let access = again && t.ai_access !== 'full' ? 'ask' : fullOk ? 'full' : 'ask';
    modal(`<h2>${t.agent === 'failed' ? 'Let the AI try again?' : 'Approve this task?'}</h2><div class="stack">
      <div><b>${esc(t.title)}</b><div class="small muted">${esc(site.domain)}${t.images.length ? ` · ${t.images.length} picture${t.images.length === 1 ? '' : 's'}` : ''}</div></div>
      <div class="fields2"><label class="f"><span>AI provider</span><select id="tk-eng">${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === engine0 ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="f"><span>Model</span><select id="tk-model"><option value="">Default (Settings)</option></select></label></div>
      ${again ? '' : places.length > 1 ? `<label class="f"><span>Where the AI works</span><select id="tk-ws">${places.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`
        : `<div class="small muted">Where the AI works: ${places[0][1].toLowerCase()}.</div>`}
      <div><span class="flabel" id="tk-al">How much the AI may do</span><div class="seg" id="tk-access" role="group" aria-labelledby="tk-al">
        <button type="button" data-a="full" ${fullOk ? '' : 'disabled'}>Full access</button><button type="button" data-a="ask">Ask first</button></div>
        <p class="small muted" id="tk-note" style="margin:8px 0 0"></p></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" id="tk-go">Approve and start</button></div></div>`, (bg, close) => {
      const show = () => {
        $$('#tk-access button', bg).forEach((b) => { b.classList.toggle('on', b.dataset.a === access); b.setAttribute('aria-pressed', String(b.dataset.a === access)); });
        $('#tk-note', bg).textContent = access === 'full'
          ? 'The AI does the task without asking again and writes the result on the card. On a server it backs up every file before it changes it.'
          : `The AI looks first and shows a plan in the chat. Nothing changes until you approve the plan there.${fullOk ? '' : ' Full access can only be given at the Mac itself.'}`;
      };
      $('#tk-access', bg).onclick = (e) => { const b = e.target.closest('button:not([disabled])'); if (b) { access = b.dataset.a; show(); } };
      show();
      // The models of the chosen provider; on "Try again" the chat's own model stays chosen until changed.
      const models = async (keep) => {
        const eng = $('#tk-eng', bg).value, list = await modelsFor(eng);
        if (!bg.isConnected || $('#tk-eng', bg).value !== eng) return;
        const all = keep && !list.some(([k]) => k === keep) ? [...list, [keep, keep]] : list;
        $('#tk-model', bg).innerHTML = all.map(([k, v]) => `<option value="${esc(k)}" ${k === (keep || '') ? 'selected' : ''}>${esc(v)}</option>`).join('');
      };
      $('#tk-eng', bg).onchange = () => models('');
      models(again && t.ai_engine === engine0 ? t.ai_model || '' : '');
      $('#tk-go', bg).onclick = async () => {
        $('#tk-go', bg).disabled = true;
        try {
          await api(`/api/board/${t.id}/approve`, { body: { engine: $('#tk-eng', bg).value, model: $('#tk-model', bg).value, workspace: again ? undefined : ($('#tk-ws', bg)?.value || places[0][0]), access } });
          close(); toast('The AI started on the task'); await load();
        } catch (e) { fail(e); $('#tk-go', bg).disabled = false; }
      };
    });
  };

  // One pop-up for a new card and for an existing one.
  const openTask = async (given) => {
    sites ??= await api('/api/sites');
    let t = given;
    const isNew = !t.id, locked = !!t.session_id; // the AI has the card: its project stays
    let status = t.status;
    const picked = []; // pictures chosen for a card that does not exist yet
    modal(`<h2>${isNew ? 'New task' : 'Task'}</h2><div class="stack">
      <label class="f"><span>Title</span><input name="title" maxlength="200" value="${esc(t.title)}" placeholder="What needs doing?"></label>
      <label class="f"><span>Details (optional)</span><textarea name="notes" rows="4" maxlength="5000" placeholder="What the AI should know: where, what exactly, how you will check it" style="font-family:var(--sans);font-size:14px;min-height:96px">${esc(t.notes)}</textarea></label>
      <label class="f"><span>Project${locked ? ' (the AI has this task: it stays)' : ''}</span><select name="site_id" ${locked ? 'disabled' : ''}>
        ${isNew ? '<option value="" selected disabled>Choose a project…</option>' : ''}${sites.filter((s) => workPlaces(!!s.hostname, !!s.local_path).length || s.id === t.site_id) // only projects the AI can work on from here; a card's own project stays listed
          .map((s) => `<option value="${s.id}" ${s.id === t.site_id ? 'selected' : ''}>${esc(s.domain)}${workPlaces(!!s.hostname, !!s.local_path).length ? '' : config.hosted ? ' · Mac only' : ' · no server or folder'}</option>`).join('')}
        <option value="none" ${!isNew && !t.site_id ? 'selected' : ''}>No project (a note for me)</option></select></label>
      <div><span class="flabel">Pictures</span><div class="timgs" id="timgs"></div>
        <div class="row" style="margin-top:8px"><button type="button" class="btn sm" id="tpick">Add pictures</button><span class="small muted">or paste or drop them here · kept on ${here}, deleted with the task</span></div>
        <input type="file" id="tfile" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden aria-label="Pictures for this task"></div>
      ${isNew ? '' : `<div><span class="flabel">Column</span><div class="seg" id="tstatus">${TASK_COLS.map(([s, label]) => `<button type="button" data-s="${s}" class="${s === status ? 'on' : ''}">${label}</button>`).join('')}</div></div>
      <div class="tai" id="tai"></div>`}
      <div class="row between">${isNew ? '<span></span>' : '<button class="btn danger" id="tdel">Delete</button>'}<div class="row"><button class="btn" data-close>Cancel</button><button class="btn primary" id="tsave">${isNew ? 'Add task' : 'Save'}</button></div></div></div>`, (bg, close) => {
      bg.firstElementChild.classList.add('task');
      const save = async () => {
        const title = $('[name=title]', bg).value, notes = $('[name=notes]', bg).value, project = $('[name=site_id]', bg).value;
        if (!title.trim()) { toast('Give the task a title', 'error'); $('[name=title]', bg).focus(); return false; }
        if (!project) { toast('Choose a project, or "No project" for a note to yourself', 'error'); $('[name=site_id]', bg).focus(); return false; }
        const site_id = project === 'none' ? null : project;
        return act(async () => {
          if (isNew) { await api('/api/board', { body: { title, notes, site_id, status, files: picked.map(({ url, ...p }) => p) } }); return; }
          await api(`/api/board/${t.id}`, { body: locked ? { title, notes } : { title, notes, site_id } });
          if (status !== t.status) await api(`/api/board/${t.id}/move`, { body: { status } }); // to the bottom of the new column
        });
      };
      const drawPics = () => {
        $('#timgs', bg).innerHTML = [
          ...(t.images || []).map((n) => `<span class="timg"><a href="${taskPic(t, n)}" target="_blank" rel="noopener"><img src="${taskPic(t, n)}" alt="Picture of this task"></a><button type="button" data-rm="${esc(n)}" aria-label="Remove this picture" title="Remove">✕</button></span>`),
          ...picked.map((p, i) => `<span class="timg"><img src="${p.url}" alt="${esc(p.name)}"><button type="button" data-unpick="${i}" aria-label="Remove ${esc(p.name)}" title="Remove">✕</button></span>`),
        ].join('') || '<span class="small muted">None.</span>';
      };
      const addPics = async (files) => {
        const ready = [];
        for (const f of files) {
          if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { toast(`${f.name || 'That file'} is not a picture (PNG, JPG, GIF or WebP)`, 'error'); continue; }
          if (f.size > 10 * 1024 * 1024) { toast(`${f.name} is over 10 MB`, 'error'); continue; }
          if ((t.images || []).length + picked.length + ready.length >= 10) { toast('A task can have 10 pictures at most', 'error'); break; }
          try {
            const data = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = () => reject(r.error); r.readAsDataURL(f); });
            ready.push({ name: f.name || `pasted.${f.type.split('/')[1].replace('jpeg', 'jpg')}`, type: f.type, data, url: URL.createObjectURL(f) });
          } catch (err) { toast(`Could not read ${f.name}: ${err?.message || 'unknown error'}`, 'error'); }
        }
        if (!ready.length) return;
        if (isNew) { picked.push(...ready); drawPics(); return; }
        try { t = await api(`/api/board/${t.id}/images`, { body: { files: ready.map(({ url, ...p }) => p) } }); drawPics(); load().catch(() => {}); } catch (e) { fail(e); }
      };
      const drawAi = () => {
        const el = $('#tai', bg);
        if (!el) return;
        const again = canApprove(t) ? `<button class="btn sm primary" id="tapprove">${t.agent ? 'Try again' : 'Approve'}</button>` : '';
        const chat = t.session_id ? `<a class="btn sm" href="#/ai/${t.session_id}" data-close>Open the chat</a>` : '';
        if (!t.agent) {
          el.innerHTML = taskStuck(t) ? `<b>The AI cannot work on this from here</b><div class="small muted">${esc(noPlace(t.domain))}</div>`
            : t.site_id ? `<div class="row between"><div><b>Not approved yet</b><div class="small muted">Approve it and the AI starts working on ${esc(t.domain)}.</div></div>${again}</div>`
            : '<b>Not for the AI</b><div class="small muted">Choose a project and save: then you can approve it for the AI.</div>';
        } else {
          el.innerHTML = `<div class="row between"><div>${taskAi(t)}${t.agent === 'done' && t.finished_at ? ` <span class="small muted">${when(t.finished_at)}</span>` : ''}
            ${t.approved_at ? `<div class="small muted" style="margin-top:3px">Approved ${when(t.approved_at)}${t.approved_by ? ` by ${esc(t.approved_by)}` : ''}${aiName(t) ? ` · ${esc(aiName(t))}` : ''}</div>` : ''}</div><div class="row">${again}${chat}</div></div>
            ${t.result ? `<div class="res md">${md(t.result)}</div>` : t.agent === 'working' ? '<div class="small muted" style="margin-top:8px">The result appears here when the AI is done.</div>' : ''}`;
        }
        if ($('#tapprove', bg)) $('#tapprove', bg).onclick = async () => { if (await save()) { close(); approve(tasks.find((x) => x.id === t.id) || t).catch(fail); } };
      };
      drawPics(); drawAi();
      $('#tpick', bg).onclick = () => $('#tfile', bg).click();
      $('#tfile', bg).onchange = (e) => { addPics([...e.target.files]); e.target.value = ''; };
      bg.addEventListener('paste', (e) => { const f = [...(e.clipboardData?.files || [])]; if (f.length) { e.preventDefault(); addPics(f); } });
      bg.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
      bg.addEventListener('drop', (e) => { const f = [...(e.dataTransfer?.files || [])]; if (f.length) { e.preventDefault(); addPics(f); } });
      $('#timgs', bg).onclick = async (e) => {
        const un = e.target.closest('[data-unpick]'), rm = e.target.closest('[data-rm]');
        if (un) { URL.revokeObjectURL(picked.splice(Number(un.dataset.unpick), 1)[0].url); drawPics(); }
        if (rm && confirm('Delete this picture from the task?')) {
          try { t = await api(`/api/board/${t.id}/images/${encodeURIComponent(rm.dataset.rm)}`, { method: 'DELETE' }); drawPics(); load().catch(() => {}); } catch (err) { fail(err); }
        }
      };
      if ($('#tstatus', bg)) $('#tstatus', bg).onclick = (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        status = b.dataset.s;
        $$('#tstatus button', bg).forEach((x) => x.classList.toggle('on', x === b));
      };
      $('#tsave', bg).onclick = async () => { if (await save()) close(); };
      $('[name=title]', bg).onkeydown = (e) => { if (e.key === 'Enter') $('#tsave', bg).click(); };
      if ($('#tdel', bg)) $('#tdel', bg).onclick = async () => {
        const extra = `${t.images.length ? ` Its ${t.images.length === 1 ? 'picture is' : `${t.images.length} pictures are`} deleted too.` : ''}${t.session_id ? ' The chat with the AI stays in AI chats.' : ''}`;
        if (confirm(`Delete the task "${t.title}"?${extra}`) && await act(() => api(`/api/board/${t.id}`, { method: 'DELETE' }))) close();
      };
      if (isNew) $('[name=title]', bg).focus();
    });
  };
  const newTask = (status = 'todo') => openTask({ status, title: '', notes: '', site_id: null, images: [] }).catch(fail);

  $('#newtask').onclick = () => newTask();
  board.addEventListener('click', (e) => {
    if (e.target.closest('#cleardone')) {
      const n = tasks.filter((t) => t.status === 'done').length;
      if (confirm(`Delete ${n === 1 ? 'the 1 finished task' : `all ${n} finished tasks`} and their pictures? This cannot be undone.`)) act(() => api('/api/board/clear-done', { body: {} }));
      return;
    }
    const add = e.target.closest('[data-add]'), ok = e.target.closest('[data-approve]');
    if (add) { newTask(add.dataset.add); return; }
    const c = e.target.closest('.tcard'), t = c && tasks.find((x) => x.id === Number(c.dataset.id));
    if (t) (ok ? approve(t) : openTask(t)).catch(fail);
  });
  board.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.tcard')) { e.preventDefault(); e.target.click(); }
  });

  // Dragging with a mouse: the card moves in the page while you drag; the drop tells MuktoOS the column and the place.
  board.addEventListener('dragstart', (e) => {
    const c = e.target.closest?.('.tcard');
    if (!c) return;
    dragging = c;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', c.dataset.id);
    requestAnimationFrame(() => c.classList.add('dragging'));
  });
  board.addEventListener('dragover', (e) => {
    const col = dragging && e.target.closest('.col');
    if (!col) return;
    e.preventDefault();
    const list = $('.cards', col);
    const next = $$('.tcard', list).find((el) => { if (el === dragging) return false; const r = el.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    if (next) { if (dragging.nextElementSibling !== next) list.insertBefore(dragging, next); } else if (list.lastElementChild !== dragging) list.append(dragging);
  });
  board.addEventListener('drop', (e) => {
    if (!dragging) return;
    e.preventDefault();
    const col = dragging.closest('.col');
    pending = api(`/api/board/${dragging.dataset.id}/move`, { body: { status: col.dataset.s, index: $$('.tcard', col).indexOf(dragging) } }).catch(fail);
  });
  board.addEventListener('dragend', async () => {
    const wait = pending;
    pending = null;
    dragging?.classList.remove('dragging');
    await wait;
    dragging = null;
    load().catch(fail); // shows what MuktoOS saved; a card dropped outside the board goes back
  });

  on('tasks', () => load().catch(() => {}));
  await load();
}

function markNav(name) {
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.r === name));
}

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  viewListeners.forEach((off) => off());
  viewListeners = [];
  $$('.modal-bg, .lightbox').forEach((m) => m.remove()); // a pop-up never outlives its page
  const [name = '', param] = location.hash.replace(/^#\/?/, '').split('/');
  markNav(name || 'home');
  try {
    if (!config.configured) { if (config.local) return await viewSetup(); app.innerHTML = '<div class="empty">The Mac has not been set up yet.</div>'; return; }
    document.body.classList.toggle('in-chat', name === 'ai' && !!param);
    if (name === 'sites') await (param ? viewProject(Number(param)) : viewSites());
    else if (name === 'servers') await viewServers();
    else if (name === 'tasks') await viewTasks();
    else if (name === 'term') await viewTerminal(Number(param));
    else if (name === 'runs') await (param ? viewRunDetail(Number(param)) : viewRuns());
    else if (name === 'ai') await (param ? viewAiDetail(Number(param)) : viewAiList());
    else if (name === 'settings') await viewSettings(param);
    else await viewHome();
  } catch (e) {
    console.error(e);
    if (seq !== routeSeq) return;
    if (e.code === 'NOT_CONFIGURED') { config.configured = false; return route(); }
    app.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

async function boot() {
  config = await api('/api/config');
  $('#me').innerHTML = config.hosted ? `<span class="avatar c-accent">${ico('user')}</span>${esc(config.user || '')}`
    : `<span class="avatar c-accent">${ico(config.local ? 'laptop' : 'phone')}</span>${esc(config.local ? 'This Mac' : config.device?.name || 'Phone')}`;
  $('#me').title = config.machine || '';
  $('#me').hidden = false;
  if (config.local && !config.configured) $$('#nav a').forEach((a) => { a.style.pointerEvents = 'none'; a.style.opacity = '.4'; });
  else $$('#nav a').forEach((a) => { a.style.pointerEvents = ''; a.style.opacity = ''; });
  route();
}

window.addEventListener('hashchange', () => { $('#scroll').scrollTop = 0; route(); }); // a new page starts at its top
// The search bar on top finds projects from any page: it drives the Projects list's own search box.
$('#gq').addEventListener('input', (e) => {
  const pq = $('#pq');
  if (pq) { pq.value = e.target.value; pq.dispatchEvent(new Event('input')); } else if (e.target.value.trim()) location.hash = '#/sites';
});
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
connect();
boot().catch((e) => { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
