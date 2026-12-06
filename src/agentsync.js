// Keeps the agent folders of two MuktoOS copies the same: this Mac's and a hosted copy's, over SSH.
//
// Only what people and agents wrote travels: the notes in AGENTS.md, WORKLOG.md, your own lines in .env and
// every other file. What each MuktoOS writes itself (its block in AGENTS.md, the managed keys in .env) stays
// that copy's own, because the two copies have their own database and would otherwise overwrite each other.
// A file changed on both sides is merged line by line against the last synced text (git merge-file --union:
// where both changed the same or neighbouring lines, both versions are kept), so nothing anybody wrote is
// overwritten. The price: a line removed right next to a line the other side just added comes back.
//
// Rules that keep it safe: a project is a folder that exists on both sides; a file is only replaced if it is
// still exactly what was read (on both sides); nothing is ever deleted, so a deleted file comes back from the
// other side; files over 1 MB, .git and node_modules are left alone.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CONFIG_DIR, loadConfig } from './config.js';
import { sshExec, shq, sshHint } from './ssh.js';
import { projectsDir, AUTO_START, AUTO_END, YOURS, NOTES_TEMPLATE } from './agentdir.js';

const MAX_FILE = 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const EMPTY_BLOCK = `${AUTO_START}\n${AUTO_END}`;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const stateDir = () => path.join(CONFIG_DIR, 'agent-sync');

// ---- what part of a file is synced ----------------------------------------------------------------------

// Only the two files MuktoOS itself writes into have a part that stays local.
export function kindOf(rel) {
  const parts = rel.split('/');
  if (parts.length === 2 && parts[1] === 'AGENTS.md') return 'agents';
  if (parts.length === 2 && parts[1] === '.env') return 'env';
  return 'plain';
}

// The part people and agents wrote. null: MuktoOS has not written its markers into this file (yet).
export function userPart(kind, text) {
  if (kind === 'agents') {
    const a = text.indexOf(AUTO_START), b = text.indexOf(AUTO_END);
    return a >= 0 && b > a ? text.slice(0, a) + EMPTY_BLOCK + text.slice(b + AUTO_END.length) : null;
  }
  if (kind === 'env') {
    const i = text.indexOf(YOURS);
    return i >= 0 ? text.slice(i + YOURS.length) : null;
  }
  return text;
}

// The whole file again: this side's own MuktoOS part around the merged text. null: the merge lost the markers.
export function compose(kind, own, merged) {
  if (kind === 'agents') {
    const a = own.indexOf(AUTO_START), b = own.indexOf(AUTO_END), i = merged.indexOf(EMPTY_BLOCK);
    if (i < 0 || merged.indexOf(AUTO_START, i + 1) >= 0) return null;
    return merged.slice(0, i) + own.slice(a, b + AUTO_END.length) + merged.slice(i + EMPTY_BLOCK.length);
  }
  if (kind === 'env') return own.slice(0, own.indexOf(YOURS) + YOURS.length) + merged;
  return merged;
}

// Still as MuktoOS made it? On the first sync the other side's text then simply wins.
export function untouched(rel, kind, part) {
  const name = rel.split('/').pop();
  if (kind === 'agents') return part.slice(part.indexOf(EMPTY_BLOCK) + EMPTY_BLOCK.length).trim() === NOTES_TEMPLATE.trim();
  if (kind === 'env') return part.split('\n').every((l) => !l.trim() || /^[A-Z0-9_]+=$/.test(l.trim()));
  if (name === 'WORKLOG.md') return !part.includes('\n## ');
  if (name === 'CLAUDE.md' || name === 'GEMINI.md') return part === '@AGENTS.md\n';
  if (name === '.gitignore') return part === '.env\n';
  return false;
}

// First sync, no shared history yet: an untouched side counts as the old text; otherwise what both start with.
function firstBase(rel, kind, l, r) {
  if (untouched(rel, kind, r)) return r;
  if (untouched(rel, kind, l)) return l;
  const a = l.split('\n'), b = r.split('\n');
  let n = 0;
  while (n < a.length - 1 && n < b.length - 1 && a[n] === b[n]) n++;
  return a.slice(0, n).map((x) => `${x}\n`).join('');
}

function merge3(l, base, r) {
  if (l === r || r === base) return l;
  if (l === base) return r;
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(stateDir(), 'merge-')); // may hold lines from .env: owner-only, gone right after
  try {
    const f = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text, { mode: 0o600 }); return p; };
    const args = ['merge-file', '-p', '--union', f('here', l), f('before', base), f('there', r)];
    try { return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * MAX_FILE, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
      if (e.code === 'ENOENT') throw new Error('Syncing agent folders needs git on this computer');
      if (e.status > 0 && e.status < 128 && typeof e.stdout === 'string') return e.stdout; // that many places where both sides were kept
      throw new Error(`Could not merge: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// One text file that differs between the sides. → { hold: why } or { merged, local, remote }: the text both now
// share, and each side's new whole file (the same as before = nothing to write there).
export function mergeFile(rel, localText, remoteText, baseText) {
  const kind = kindOf(rel);
  const l = userPart(kind, localText), r = userPart(kind, remoteText);
  if (l === null || r === null) return { hold: 'waiting for MuktoOS to write its part' };
  const merged = merge3(l, baseText ?? firstBase(rel, kind, l, r), r);
  const local = compose(kind, localText, merged), remote = compose(kind, remoteText, merged);
  if (local === null || remote === null) return { hold: 'the MuktoOS markers in it were changed' };
  return { merged, local, remote };
}

// ---- the two folders -------------------------------------------------------------------------------------

// "user@host", or "user@host:folder" when the folder there is not "MuktoOS Projects" in that user's home.
export function parseTarget(s) {
  const m = /^([a-z_][\w.-]*)@([\w.-]+)(?::(.+))?$/i.exec(String(s || '').trim());
  return m ? { username: m[1], hostname: m[2], dir: (m[3] || 'MuktoOS Projects').replace(/^~\//, '') } : null;
}

// Paths come from file listings on both machines: nothing that could leave the folder or break a line of the protocol.
export const okRel = (rel) => rel.length < 500 && rel.includes('/') && !/[\t\n\r\\]|(^|\/)\.\.?(\/|$)|^\/|\/\/|\/$/.test(rel)
  && !/(^|\/)(\.muktoos-sync-[^/]*|\.DS_Store)$/.test(rel) && !rel.split('/').some((p) => SKIP_DIRS.has(p));

function walk(root, rel, out) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(root, r, out); }
    else if (e.isFile() && okRel(r)) {
      const p = path.join(root, r);
      if (fs.statSync(p).size <= MAX_FILE) out.set(r, sha(fs.readFileSync(p)));
    }
  }
}

// The other side runs plain sh: list with checksums, hand files over, and take files, each only if it still is
// what we read (or still missing), into folders that already exist there.
const LIST = `find . -mindepth 2 -type f -size -1025k ! -path '*/.git/*' ! -path '*/node_modules/*' -exec sha256sum {} +`;
const FETCH = `while IFS= read -r p; do [ -f "./$p" ] || continue; printf '%s\\t' "$p"; base64 -w0 -- "./$p"; echo; done`;
const APPLY = `T=$(printf '\\t'); umask 077
while IFS="$T" read -r want mode p data; do
  f="./$p"
  [ -d "./\${p%%/*}" ] || { printf 'skip\\t%s\\n' "$p"; continue; }
  if [ -e "$f" ]; then have=$(sha256sum < "$f" | cut -c1-64); else have=-; fi
  [ "$have" = "$want" ] || { printf 'skip\\t%s\\n' "$p"; continue; }
  d=$(dirname -- "$f"); mkdir -p -- "$d"; tmp="$d/.muktoos-sync-$$"
  if printf '%s' "$data" | base64 -d > "$tmp" && { if [ -e "$f" ]; then chmod --reference="$f" "$tmp"; else chmod "$mode" "$tmp"; fi; } && mv -f -- "$tmp" "$f"
  then printf 'ok\\t%s\\n' "$p"; else rm -f -- "$tmp"; printf 'fail\\t%s\\n' "$p"; fi
done`;

const isText = (buf) => !buf.includes(0) && Buffer.from(buf.toString('utf8')).equals(buf);
const newMode = (rel) => (rel.endsWith('/.env') ? 0o600 : 0o644);

// Replace a local file only if it still is what we read (expect '-' = still missing).
function writeLocal(root, rel, expect, buf) {
  const file = path.join(root, rel);
  let have = '-', mode = newMode(rel);
  try { have = sha(fs.readFileSync(file)); mode = fs.statSync(file).mode & 0o777; } catch (e) { if (e.code !== 'ENOENT') return false; }
  if (have !== expect) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.muktoos-sync-${process.pid}`);
  fs.writeFileSync(tmp, buf, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
  return true;
}

// What both sides held after the last sync: checksums per file, and the shared text for the next merge.
function loadState(target, root) {
  const key = `${target.username}@${target.hostname}:${target.dir}`;
  let s = null;
  try { s = JSON.parse(fs.readFileSync(path.join(stateDir(), 'state.json'), 'utf8')); } catch {}
  if (s?.target === key && s.root === root && s.files) return s;
  fs.rmSync(path.join(stateDir(), 'base'), { recursive: true, force: true }); // another folder or server: start afresh
  return { target: key, root, files: {} };
}
function saveState(s) {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = path.join(stateDir(), `state.json.${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  fs.renameSync(tmp, path.join(stateDir(), 'state.json'));
}
const baseFile = (rel) => path.join(stateDir(), 'base', rel);
function readBase(rel) { try { return fs.readFileSync(baseFile(rel), 'utf8'); } catch { return null; } }
function writeBase(rel, text) {
  fs.mkdirSync(path.dirname(baseFile(rel)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(baseFile(rel), text, { mode: 0o600 });
}

async function run() {
  const cfg = loadConfig();
  const target = parseTarget(cfg.agentSync);
  if (!target) throw new Error('No other MuktoOS is set to sync with');
  const root = projectsDir(cfg);
  const remote = (script, opts = {}) => sshExec(target, `sh -c ${shq(`cd -- ${shq(target.dir)} || exit 3\n${script}`)}`, { timeoutMs: 120_000, ...opts });
  const must = (res, what) => {
    if (res.code === 0) return res.stdout;
    throw new Error(`${what}: ${res.code === 3 ? `no folder "${target.dir}" there` : sshHint(res) || res.stderr.trim().split('\n').pop() || `ssh ended with ${res.code}`}`);
  };

  // 1. What is where. Files that are as they were after the last sync need nothing.
  const there = new Map(), here = new Map();
  for (const line of must(await remote(LIST), 'Could not read the other folder').split('\n')) {
    const m = /^([0-9a-f]{64}) {2}\.\/(.+)$/.exec(line);
    if (m && okRel(m[2])) there.set(m[2], m[1]);
  }
  if (fs.existsSync(root)) walk(root, '', here);
  const top = (rel) => rel.slice(0, rel.indexOf('/'));
  const tops = (m) => new Set([...m.keys()].map(top));
  const hereTops = tops(here), shared = new Set([...tops(there)].filter((t) => hereTops.has(t)));
  const state = loadState(target, root);
  const all = [...new Set([...here.keys(), ...there.keys()])].filter((rel) => shared.has(top(rel))).sort();
  for (const rel of Object.keys(state.files)) if (!here.has(rel) && !there.has(rel)) { delete state.files[rel]; fs.rmSync(baseFile(rel), { force: true }); } // gone on both sides
  const todo = all.filter((rel) => { const s = state.files[rel]; return !(s && s.l === (here.get(rel) || '-') && s.r === (there.get(rel) || '-')); });

  // 2. Read both versions of each file that changed.
  const theirs = new Map(), wanted = todo.filter((rel) => there.has(rel));
  if (wanted.length) {
    const out = must(await remote(FETCH, { input: `${wanted.join('\n')}\n`, maxOut: 128 * MAX_FILE }), 'Could not read the other files');
    for (const line of out.split('\n')) {
      const i = line.indexOf('\t');
      if (i < 0) continue;
      const buf = Buffer.from(line.slice(i + 1), 'base64');
      if (sha(buf) === there.get(line.slice(0, i))) theirs.set(line.slice(0, i), buf);
    }
  }

  // 3. Decide per file what each side should hold.
  const plan = [];
  for (const rel of todo) {
    const lSha = here.get(rel) || '-', rSha = there.get(rel) || '-';
    let lBuf = null, rBuf = theirs.get(rel) || null;
    if (lSha !== '-') { try { lBuf = fs.readFileSync(path.join(root, rel)); } catch {} if (!lBuf || sha(lBuf) !== lSha) continue; } // changed while we looked: next time
    if (rSha !== '-' && !rBuf) continue;
    const hold = (why) => { state.files[rel] = { l: lSha, r: rSha, hold: why }; };
    const old = state.files[rel]?.hold ? null : state.files[rel];
    if (lSha === rSha) plan.push({ rel, lBuf, rBuf, merged: isText(lBuf) ? userPart(kindOf(rel), lBuf.toString('utf8')) : null });
    else if (!lBuf || !rBuf) {
      if (kindOf(rel) !== 'plain') hold('waiting for MuktoOS to write it on the other side');
      else { const one = lBuf || rBuf; plan.push({ rel, lBuf, rBuf, merged: isText(one) ? one.toString('utf8') : null, newL: lBuf ? null : rBuf, newR: rBuf ? null : lBuf }); }
    } else if (!isText(lBuf) || !isText(rBuf)) {
      if (old?.l === lSha) plan.push({ rel, lBuf, rBuf, newL: rBuf });
      else if (old?.r === rSha) plan.push({ rel, lBuf, rBuf, newR: lBuf });
      else hold('changed on both sides and not text: make the two the same by hand');
    } else {
      const lText = lBuf.toString('utf8'), rText = rBuf.toString('utf8');
      const m = mergeFile(rel, lText, rText, old ? readBase(rel) : null);
      if (m.hold) hold(m.hold);
      else plan.push({ rel, lBuf, rBuf, merged: m.merged, newL: m.local === lText ? null : Buffer.from(m.local), newR: m.remote === rText ? null : Buffer.from(m.remote) });
    }
  }

  // 4. Write: the other side first, then here. A file that changed meanwhile is left for the next time.
  const send = plan.filter((p) => p.newR), landed = new Set();
  if (send.length) {
    const lines = send.map((p) => `${there.get(p.rel) || '-'}\t${newMode(p.rel).toString(8)}\t${p.rel}\t${p.newR.toString('base64')}\n`);
    const out = must(await remote(APPLY, { input: lines.join('') }), 'Could not write the other files');
    for (const line of out.split('\n')) if (line.startsWith('ok\t')) landed.add(line.slice(3));
  }
  let changed = 0;
  for (const p of plan) {
    if (p.newR && !landed.has(p.rel)) continue;
    if (p.newL && !writeLocal(root, p.rel, here.get(p.rel) || '-', p.newL)) continue;
    state.files[p.rel] = { l: sha(p.newL || p.lBuf), r: sha(p.newR || p.rBuf) };
    if (p.merged == null) fs.rmSync(baseFile(p.rel), { force: true });
    if (p.merged != null) writeBase(p.rel, p.merged);
    if (p.newL || p.newR) changed++;
  }
  saveState(state);
  const held = all.filter((rel) => state.files[rel]?.hold).map((rel) => ({ file: rel, why: state.files[rel].hold }));
  return { projects: shared.size, files: all.length, changed, held, waiting: all.filter((rel) => !state.files[rel]).length };
}

let running = null, last = null;
export const syncStatus = () => ({ target: loadConfig().agentSync || '', running: !!running, last });

// One sync at a time; a second caller gets the result of the one that is going. Never rejects.
export function syncAgentFolders() {
  running ||= run().then((r) => ({ at: Date.now(), ...r }), (e) => ({ at: Date.now(), error: e.message }))
    .then((r) => { last = r; running = null; return r; });
  return running;
}
