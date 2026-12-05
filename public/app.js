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
  es.addEventListener('hello', () => { conn.classList.add('on'); conn.lastChild.textContent = 'live'; });
  es.onerror = () => { conn.classList.remove('on'); conn.lastChild.textContent = 'reconnecting'; };
  for (const type of ['log', 'run', 'site', 'finished', 'ai', 'pair', 'pair-closed', 'devices', 'proc', 'procout']) {
    es.addEventListener(type, (e) => bus.dispatchEvent(new CustomEvent(type, { detail: JSON.parse(e.data) })));
  }
}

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
function dashboardHtml(d) {
  const need = d.chats.filter((c) => !c.working && ['awaiting_approval', 'awaiting_confirmation'].includes(c.status));
  const busy = d.chats.filter((c) => c.working);
  return `${need.map((c) => `<a class="banner" href="#/ai/${c.id}"><b>${esc(c.domain)}</b> is waiting for you: ${esc(STATUS_WORDS[c.status])} ›</a>`).join('')}
    ${busy.map((c) => `<a class="banner quiet" href="#/ai/${c.id}">The AI is working on <b>${esc(c.domain)}</b> ›</a>`).join('')}
    <div class="cols">
      <div class="stack">
        <div class="group"><div class="row between"><h3>AI usage</h3>${config.local ? '<button class="btn sm" id="limrefresh" title="Sends one tiny message to Claude to read the current numbers">Refresh</button>' : ''}</div>
          <div class="card stack" id="limits">${limitsHtml('Claude', d.limits.claude, 'Shown after the next Claude reply, or press Refresh.', AI_ICON.claude)}
            ${limitsHtml('Gemini (Antigravity)', d.limits.agy, 'Antigravity is not signed in or not installed.', AI_ICON.agy)}
            ${limitsHtml(`Codex${d.limits.codex?.plan ? ` <span class="small muted" style="font-weight:400">${esc(d.limits.codex.plan)} plan</span>` : ''}`, d.limits.codex, 'Shown after Codex has been used once on this Mac.', AI_ICON.codex)}
            <div class="small muted">Last 7 days in MuktoOS: ${d.spend.chats} chat${d.spend.chats === 1 ? '' : 's'}${d.spend.total ? `, about $${d.spend.total.toFixed(2)} of Claude plan usage` : ''}.</div></div></div>
        <div class="group"><div class="row between"><h3>Recent projects</h3><a class="small backlink" style="margin:0" href="#/sites">All projects</a></div>
          <div class="list">${d.projects.map((p) => `<a class="item" href="#/sites/${p.id}"><span class="avatar type-${esc(p.type)}">${esc((TYPE_LABEL[p.type] || p.type)[0])}</span>
            <span class="item-main"><b>${esc(p.domain)}</b><span class="small muted">${esc(p.what.replace(/^Run: (\w+)/, (m, k) => kindWord(k)))} · ${when(p.at)}</span></span><span class="chev">›</span></a>`).join('') || '<div class="empty" style="padding:18px">Nothing yet.</div>'}</div></div>
      </div>
      <div class="group"><div class="row between"><h3>Recent chats</h3><a class="small backlink" style="margin:0" href="#/ai">All chats</a></div>
        <div class="list">${d.chats.map((c) => `<a class="item" href="#/ai/${c.id}"><span class="item-main"><b>${esc(c.domain)}</b>
          <span class="small muted">${esc(kindWord(c.kind))}${c.workspace === 'mac' ? ' on Mac' : ''} · ${esc(ENGINE_LABEL[c.engine] || c.engine)} · ${when(c.updated_at)}</span></span>
          ${badge(c.working ? 'working' : c.status)}<span class="chev">›</span></a>`).join('') || '<div class="empty" style="padding:18px">No chats yet.</div>'}</div></div>
    </div>`;
}
document.addEventListener('click', async (e) => {
  if (e.target.id !== 'limrefresh') return;
  e.target.disabled = true; e.target.textContent = 'Checking…';
  try {
    const l = await api('/api/dashboard/refresh-limits', { body: {} });
    const d = await api('/api/dashboard');
    d.limits = l;
    if ($('#dash')) $('#dash').innerHTML = dashboardHtml(d);
  } catch (err) { fail(err); e.target.disabled = false; e.target.textContent = 'Refresh'; }
});

const computerFullWarning = (ai) => `Give ${ai} full access to this Mac?\n\nIt can run any command as you, open apps, and change or delete files in your home folder without asking first. There is NO undo here: no snapshots, no backups.\n\nKeys, password stores, browser data and .env files are off limits, and it is told to ask before deleting, installing, sending or paying. Codex is held to that by its sandbox. With Claude, shell commands are not fenced in, so there it is a rule the AI follows, not a wall.\n\nFor most tasks "Ask first" is safer: you see the plan before anything happens.`;

async function viewRun() {
  const [sites, tags, runs] = await Promise.all([api('/api/sites'), api('/api/tags'), api('/api/runs')]);
  const names = new Map(sites.map((s) => [s.id, s.domain]));
  const sel = new Set(['all']);
  let kind = 'update', current = runs.find((r) => ['running', 'stopping'].includes(r.status)) || null;
  app.innerHTML = `<div class="page-head"><h1>Home</h1></div>
  <div class="group" style="margin-bottom:18px"><h3>This Mac</h3>${config.local ? `<div class="card stack" id="pc">
      <textarea id="pc-text" rows="2" style="font-family:var(--sans);font-size:14px;min-height:64px" placeholder="Ask an AI to do something on this Mac: tidy my Downloads folder, find last month's invoice PDF, download a file and open it…"></textarea>
      <div class="row between"><div class="row">
        <select id="pc-eng" style="width:auto" title="AI">${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === (config.aiEngine || 'claude') ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select id="pc-access" style="width:auto" title="What the AI may do"><option value="ask">Ask first (shows a plan)</option><option value="read">Read only</option><option value="full">Full access</option></select></div>
        <button class="btn primary" id="pc-go">Start</button></div>
      <p class="small muted" style="margin:0">The AI can look at your files. It runs commands, opens apps, downloads or changes files only after you approve its plan. Keys, passwords, browser data and app settings are off limits. Only Claude can work inside web pages (through the Claude extension in Chrome); Codex and Gemini can open a page or an app for you.</p></div>`
    : '<div class="card small muted">A chat for the whole Mac is started at the Mac itself. Once started, you can continue it from here (see Recent chats).</div>'}</div>
  <div id="dash"><div class="empty">Loading…</div></div>
  <div class="group" style="margin-top:22px"><h3>Run on many projects</h3></div>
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
  </div>`;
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
  api('/api/dashboard').then((d) => { if ($('#dash')) $('#dash').innerHTML = dashboardHtml(d); }).catch(() => { if ($('#dash')) $('#dash').innerHTML = ''; });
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
    <h3 style="margin:4px 0 0">Mac &amp; git</h3>
    <div class="row" style="flex-wrap:nowrap"><label class="f" style="flex:1"><span>Folder on this Mac <small class="muted">(optional)</small></span><input name="local_path" value="${esc(site.local_path || '')}" placeholder="/Users/you/Documents/projects/example"></label>
      ${config.local ? '<button class="btn" data-pick style="align-self:flex-end">Choose…</button>' : ''}</div>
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
  const f = { q: '', type: 'all', tag: '', where: '' };
  app.innerHTML = `<div class="row between page-head"><div><h1>Projects</h1><p class="sub" id="pcount"></p></div>
    <div class="row"><button class="btn" id="scan">Scan server</button><button class="btn" id="import">Import</button><button class="btn primary" id="add">Add project</button></div></div>
    <div class="filters">
      <input id="pq" type="search" placeholder="Search name, server, tag, folder…" autocomplete="off">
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
  const act = (a, label, hint, cls = '') => `<button class="action ${cls}" data-a="${a}"><b>${label}</b><span>${hint}</span></button>`;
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
          ${onServer && config.local ? act('agentdir', 'Agent folder', 'AGENTS.md, work log, .env') : ''}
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
  app.innerHTML = `<div class="row between"><div><h1>Servers</h1><p class="sub">SSH logins. Add a server once; scan it to add its projects.</p></div>
    <div class="row"><button class="btn primary" id="addsrv">Add server</button></div></div>
    <div class="shell"><div class="card">${servers.length ? `<table class="t cards"><thead><tr><th>Server</th><th>Projects</th><th></th></tr></thead><tbody>
    ${servers.map((s, i) => `<tr data-i="${i}"><td data-l="Server"><b>${esc(s.name || s.hostname)}</b><div class="mono small muted">${esc(serverOf(s))}</div></td>
      <td data-l="Projects" class="small">${s.sites ? `${s.types.map(typeTag).join('')}<div class="muted">${s.domains.map(esc).join(', ')}</div>` : '<span class="muted">none yet</span>'}</td>
      <td><div class="row" style="justify-content:flex-end"><button class="btn sm" data-a="test">SSH test</button><button class="btn sm" data-a="scan">Scan</button>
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
  const runs = await api('/api/runs');
  app.innerHTML = `<div class="page-head"><h1>History</h1><p class="sub">Every run, newest first. Tap one to see what happened on each project.</p></div>
    ${runs.length ? `<div class="list">${runs.map((r) => `<a class="item" href="#/runs/${r.id}"><span class="item-main"><b>${esc(kindWord(r.kind))} · ${r.total} project${r.total === 1 ? '' : 's'}</b>
      <span class="small muted">#${r.id} · ${when(r.created_at)} · ${r.ok} ok${r.failed ? ` · ${r.failed} failed` : ''}${r.done < r.total ? ` · ${r.done}/${r.total} done` : ''}</span></span>
      ${badge(r.status)}<span class="chev">›</span></a>`).join('')}</div>` : '<div class="empty">No runs yet. Start one from the Run tab or a project page.</div>'}`;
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
      files.filter((f) => !isImg(f)).map((f) => (config.local
        ? `<button class="filechip" data-reveal="${url(f)}/reveal" title="Show in Finder">📎 ${esc(f.label)}</button>`
        : `<a class="filechip" href="${url(f)}" download="${esc(f.label)}">📎 ${esc(f.label)}</a>`)).join('')}${esc(m.content)}</div>`;
  }
  if (m.role === 'assistant') return `<div class="msg assistant md">${md(m.content)}</div>`;
  if (m.role === 'error') return `<div class="msg error">${esc(m.content)}</div>`;
  if (m.role === 'event') {
    const d = m.data || {};
    if (d.type === 'command_suggestion') {
      return `<div class="msg event"><b>Suggested command</b> ${esc(m.content)}<pre class="mono small" style="white-space:pre-wrap;margin:6px 0">${esc(d.command)}</pre>
        ${config.local ? `<button class="btn sm primary" data-runsug="${m.id}">Run it</button> ` : ''}<span class="small muted">Nothing runs unless you click.</span></div>`;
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
  const mac = session.workspace === 'mac', computer = session.workspace === 'computer';
  const ai = ENGINE_LABEL[session.engine] || 'AI';
  app.innerHTML = `<div class="chat" data-pane="chat">
  <div class="chat-head"><a class="backlink" href="${computer ? '#/' : `#/sites/${session.site_id}`}" aria-label="Back">‹</a>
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
    $('#meta').innerHTML = `${badge(working ? 'working' : session.status)} ${esc(kindWord(session.kind))}${computer ? ' · whole Mac, no undo' : mac ? ' · Mac copy' : ' · live site'}${Number(session.cost_usd) ? ` · $${Number(session.cost_usd).toFixed(2)}` : ''}`;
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
      if (v === 'full' && !confirm(computer ? computerFullWarning(ai) : mac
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
        <p>The first time it touches Desktop, Documents or Downloads, or controls another app, macOS asks you to allow MuktoOS.</p></div>`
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

async function viewSettings() {
  const [cfg, rem] = await Promise.all([api('/api/config'), api('/api/remote')]);
  const ro = cfg.local ? '' : 'disabled';
  app.innerHTML = `<h1>Settings</h1><p class="sub">Stored on this computer only (${esc(cfg.configDir)}/config.json, mode 600). ${cfg.local ? '' : 'Read-only from a phone.'}</p>
  <div class="shell grid2">
    <div class="card stack"><h2>Connections</h2>
      <label class="f"><span>Shared database URL</span><input id="db" value="${esc(cfg.databaseUrl)}" ${ro}></label>
      <h3>Agent folders</h3>
      <p class="small muted" style="margin:0">One folder per server project with <code>AGENTS.md</code> (context; Claude and Gemini files point to it), a shared <code>WORKLOG.md</code> and an owner-only <code>.env</code> with the access details. Open any AI agent in it to work on that project.</p>
      <label class="f"><span>Folder on this computer</span><input id="projdir" value="${esc(cfg.projectsDir || '')}" placeholder="~/MuktoOS Projects (default)" ${ro}></label>
      <h3>Premium plugins &amp; themes</h3>
      <p class="small muted" style="margin:0">Keep the vendor zips in this folder: <code>plugins/</code> and <code>themes/</code>. Replace a zip when a new version comes out; update runs upload it to every site that needs it.</p>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Folder on this computer</span><input id="zipdir" value="${esc(cfg.localZipDir)}" placeholder="~/MuktoOS Premium (default)" ${ro}></label>
        ${cfg.local ? '<button class="btn" id="openzip" style="align-self:flex-end">Open folder</button>' : ''}</div>
      <div id="ziplist" class="small muted">Reading folder…</div>
      <details><summary class="small">Optional: also use a cloud bucket (S3, R2, Spaces)</summary><div class="stack" style="margin-top:8px">
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Endpoint</span><input id="sp-endpoint" value="${esc(cfg.spaces.endpoint)}" placeholder="https://nyc3.digitaloceanspaces.com" ${ro}></label>
      <label class="f" style="max-width:140px"><span>Region</span><input id="sp-region" value="${esc(cfg.spaces.region)}" placeholder="nyc3 / auto" ${ro}></label></div>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Bucket</span><input id="sp-bucket" value="${esc(cfg.spaces.bucket)}" ${ro}></label>
      <label class="f"><span>Folder prefix</span><input id="sp-prefix" value="${esc(cfg.spaces.prefix)}" placeholder="plugins/" ${ro}></label></div>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Access key</span><input id="sp-key" value="${esc(cfg.spaces.key)}" ${ro}></label>
      <label class="f"><span>Secret ${cfg.spaces.hasSecret ? '(saved)' : ''}</span><input id="sp-secret" type="password" placeholder="${cfg.spaces.hasSecret ? '••••••••' : ''}" ${ro}></label></div>
      </div></details>
      <h3>SSH</h3>
      <label class="f"><span>Private key path (empty = your normal SSH setup)</span><input id="ssh-key" value="${esc(cfg.ssh.keyPath)}" placeholder="~/.ssh/id_ed25519" ${ro}></label>
      ${cfg.publicKey ? `<details><summary class="small">Your public key</summary><textarea readonly>${esc(cfg.publicKey)}</textarea></details>` : '<p class="small muted">No SSH key found. Create one with <code>ssh-keygen -t ed25519</code>.</p>'}
      <h3>AI</h3>
      <label class="f"><span>Default AI for new sessions</span><select id="ai-eng" ${ro}>${Object.entries(ENGINE_LABEL).map(([k, v]) => `<option value="${k}" ${k === cfg.aiEngine ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Codex model (empty = Codex default)</span><input id="cx-model" value="${esc(cfg.codex?.model || '')}" ${ro}></label>
      <label class="f"><span>codex binary path</span><input id="cx-path" value="${esc(cfg.codex?.path || '')}" placeholder="codex" ${ro}></label></div>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Gemini model (empty = Antigravity default)</span><input id="agy-model" value="${esc(cfg.agy?.model || '')}" placeholder="gemini-4-neon-high" ${ro}></label>
      <label class="f"><span>agy binary path</span><input id="agy-path" value="${esc(cfg.agy?.path || '')}" placeholder="~/.local/bin/agy" ${ro}></label></div>
      <label class="f"><span>Package manager (Mac projects: Terminal buttons and the AI)</span><select id="pm" ${ro}>${[['pnpm', 'pnpm'], ['npm', 'npm'], ['yarn', 'yarn'], ['auto', 'Follow each project\'s lockfile']].map(([k, v]) => `<option value="${k}" ${k === (cfg.packageManager || 'pnpm') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="f"><span>Delete AI backups on servers after (days; 0 = keep forever)</span><input id="bkdays" type="number" min="0" max="3650" value="${Number(cfg.backupKeepDays ?? 30)}" ${ro}></label>
      ${config.local ? '<button class="btn sm" id="bkclean" type="button">Delete old backups now</button>' : ''}
      <h3>Claude &amp; PageSpeed</h3>
      <div class="row" style="flex-wrap:nowrap"><label class="f"><span>Claude model (empty = plan default)</span><input id="cl-model" value="${esc(cfg.claude.model)}" ${ro}></label>
      <label class="f"><span>claude binary path</span><input id="cl-path" value="${esc(cfg.claude.path)}" placeholder="claude" ${ro}></label></div>
      <label class="f"><span>PageSpeed API key ${cfg.hasPsiKey ? `(${esc(cfg.psiKey)})` : '(optional, raises the rate limit)'}</span><input id="psi" type="password" ${ro}></label>
      ${cfg.local ? '<div class="row"><button class="btn primary" id="save">Save</button><button class="btn" id="testsp">Test bucket</button></div>' : ''}
    </div>
    <div class="card stack" id="remote"></div>
  </div>`;
  if (cfg.local) {
    $('#save').onclick = async () => {
      const v = (id) => $(id).value;
      try {
        await api('/api/config', { body: {
          databaseUrl: v('#db'), localZipDir: v('#zipdir'), projectsDir: v('#projdir'),
          spaces: { endpoint: v('#sp-endpoint'), region: v('#sp-region'), bucket: v('#sp-bucket'), prefix: v('#sp-prefix'), key: v('#sp-key'), secret: v('#sp-secret') },
          ssh: { keyPath: v('#ssh-key') }, claude: { model: v('#cl-model'), path: v('#cl-path') }, agy: { model: v('#agy-model'), path: v('#agy-path') }, codex: { model: v('#cx-model'), path: v('#cx-path') }, aiEngine: $('#ai-eng').value, packageManager: $('#pm').value, backupKeepDays: Number($('#bkdays').value) || 0, psiKey: v('#psi'),
        } });
        toast('Saved'); route();
      } catch (e) { fail(e); }
    };
    $('#testsp').onclick = async () => {
      try { const r = await api('/api/spaces/test', { body: {} }); toast(`Bucket OK · ${r.plugins} plugin zips, ${r.themes} theme zips`); } catch (e) { fail(e); }
    };
  }
  if ($('#openzip')) $('#openzip').onclick = () => api('/api/premium/open', { body: {} }).catch(fail);
  api('/api/premium').then((z) => {
    const ok = z.files.filter((f) => !f.error), bad = z.files.filter((f) => f.error);
    $('#ziplist').innerHTML = `<div class="mono" style="font-size:11.5px">${esc(z.dir)}</div>` + (z.files.length ? `<table class="t" style="margin-top:6px"><tbody>
      ${ok.map((f) => `<tr><td><b>${esc(f.name)}</b> <span class="tag">${esc(f.type)}</span><div class="muted">${esc(f.file)}</div></td><td class="mono">${esc(f.slug)}</td><td>${esc(f.version)}</td></tr>`).join('')}
      ${bad.map((f) => `<tr><td colspan="3" style="color:var(--red)">${esc(f.file)}: ${esc(f.error)}</td></tr>`).join('')}</tbody></table>`
      : '<p>No zips yet.</p>');
  }).catch((e) => { $('#ziplist').textContent = e.message; });
  renderRemote(cfg, rem);
  on('devices', () => api('/api/remote').then((r) => renderRemote(cfg, r)).catch(() => {}));
}

function renderRemote(cfg, rem) {
  const ts = rem.tailscale;
  const el = $('#remote');
  if (!el) return;
  el.innerHTML = `<h2>Phone access</h2>
    <p class="small muted">Work stays on this Mac; a phone is a second screen over your private Tailscale network. Nothing is opened to the internet, and every phone must be approved here.</p>
    <div class="row between"><span>Tailscale: ${!ts.installed ? badge('not installed') : ts.running ? badge('ok') : badge('stopped')} ${esc(ts.user || '')}</span>
    ${cfg.local ? (rem.enabled ? '<button class="btn danger sm" id="roff">Turn off</button>' : `<button class="btn primary sm" id="ron" ${ts.running ? '' : 'disabled'}>Turn on phone access</button>`) : ''}</div>
    ${rem.enabled && ts.url ? `<p>Open on your phone: <a href="${esc(ts.url)}" class="mono">${esc(ts.url)}</a><br><span class="small muted">Same Tailscale account on both devices; MagicDNS and HTTPS certificates enabled in the admin console.</span></p>` : ''}
    ${ts.error && !ts.running ? `<p class="small muted">${esc(ts.error)}</p>` : ''}
    <h3>Linked devices</h3>
    ${rem.devices.length ? rem.devices.map((d) => `<div class="row between" style="padding:6px 0;border-bottom:1px solid var(--z100)">
      <span><b>${esc(d.name)}</b> <span class="small muted">${esc(d.userAgent)} · linked ${when(d.linkedAt)}${d.lastSeen ? ` · seen ${when(d.lastSeen)}` : ''}</span> ${d.online ? badge('ok') : ''}${d.push ? ' <span class="tag">push</span>' : ''}</span>
      ${cfg.local ? `<button class="btn sm danger" data-rev="${esc(d.id)}">Log out</button>` : ''}</div>`).join('') : '<p class="small muted">No devices linked.</p>'}
    <h3>Notifications</h3>
    <button class="btn sm" id="notif">${cfg.device ? 'Enable push on this phone' : 'Enable desktop notifications'}</button>`;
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

function moveGlider(name) {
  const nav = $('#nav'), a = $(`#nav a[data-r="${name}"]`), g = $('.glider', nav);
  $$('#nav a').forEach((x) => x.classList.toggle('active', x === a));
  if (!a) { g.style.width = '0'; return; }
  g.style.left = `${a.offsetLeft}px`;
  g.style.width = `${a.offsetWidth}px`;
}

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  viewListeners.forEach((off) => off());
  viewListeners = [];
  $$('.modal-bg').forEach((m) => m.remove()); // a pop-up never outlives its page
  const [name = '', param] = location.hash.replace(/^#\/?/, '').split('/');
  moveGlider(name || 'run');
  try {
    if (!config.configured) { if (config.local) return await viewSetup(); app.innerHTML = '<div class="empty">The Mac has not been set up yet.</div>'; return; }
    document.body.classList.toggle('in-chat', name === 'ai' && !!param);
    if (name === 'sites') await (param ? viewProject(Number(param)) : viewSites());
    else if (name === 'servers') await viewServers();
    else if (name === 'term') await viewTerminal(Number(param));
    else if (name === 'runs') await (param ? viewRunDetail(Number(param)) : viewRuns());
    else if (name === 'ai') await (param ? viewAiDetail(Number(param)) : viewAiList());
    else if (name === 'settings') await viewSettings();
    else await viewRun();
  } catch (e) {
    console.error(e);
    if (seq !== routeSeq) return;
    if (e.code === 'NOT_CONFIGURED') { config.configured = false; return route(); }
    app.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

async function boot() {
  config = await api('/api/config');
  if (config.local && !config.configured) $$('#nav a').forEach((a) => { a.style.pointerEvents = 'none'; a.style.opacity = '.4'; });
  else $$('#nav a').forEach((a) => { a.style.pointerEvents = ''; a.style.opacity = ''; });
  route();
}

window.addEventListener('hashchange', route);
window.addEventListener('resize', () => moveGlider(location.hash.replace(/^#\/?/, '').split('/')[0] || 'run'));
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
connect();
boot().catch((e) => { app.innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
