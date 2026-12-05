// Project folders on this Mac: inspect them, compare with the server copy,
// and snapshot / restore them around Claude's edits (git based, nothing pushed).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.js';
import { sshExec, shq } from './ssh.js';
import { typeFromFiles } from './projects.js';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function run(cmd, args, { cwd, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || err?.message || '') }));
  });
}
const git = (dir, args, opts) => run('git', ['-C', dir, ...args], opts);

export function checkFolder(dir) {
  if (!dir || !path.isAbsolute(dir)) throw bad('Mac folder must be an absolute path');
  const real = fs.realpathSync.native(dir);
  if (!fs.statSync(real).isDirectory()) throw bad(`${dir} is not a folder`);
  if (real === '/' || real === process.env.HOME) throw bad('Pick the project folder itself, not / or your home folder');
  return real;
}

// Native "choose folder" dialog (Mac only, local requests only).
export async function pickFolder() {
  const r = await run('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose the project folder")'], { timeout: 300_000 });
  if (r.code !== 0) return null; // cancelled
  return r.stdout.trim().replace(/\/$/, '');
}

export async function inspectLocal(dir) {
  const real = checkFolder(dir);
  const type = typeFromFiles(fs.readdirSync(real));
  const top = await git(real, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return { path: real, type, git: null };
  const [branch, head, remote, status] = await Promise.all([
    git(real, ['rev-parse', '--abbrev-ref', 'HEAD']), git(real, ['rev-parse', 'HEAD']),
    git(real, ['config', '--get', 'remote.origin.url']), git(real, ['status', '--porcelain']),
  ]);
  const counts = await git(real, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
  const [behind, ahead] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [null, null];
  return {
    path: real, type,
    git: { branch: branch.stdout.trim(), head: head.stdout.trim(), remote: remote.stdout.trim(),
      changed: status.stdout.split('\n').filter(Boolean).length, ahead, behind },
  };
}

// What is on the Mac but not live yet, and the other way round.
export async function compareWithServer(site) {
  if (!site.local_path) throw bad('Link a Mac folder to this project first (Projects → Edit).', 409);
  if (!site.hostname || !site.wp_path) throw bad('Add the server and its project folder first (Projects → Edit).', 409);
  const local = await inspectLocal(site.local_path);
  if (!local.git) throw bad('The Mac folder is not a git repository.', 409);
  const r = await sshExec(site, `cd ${shq(site.wp_path)} && git rev-parse HEAD`, { timeoutMs: 45_000 });
  if (r.code !== 0) throw bad(`Could not read the server's git commit: ${(r.stderr || r.stdout).trim().split('\n').pop()}`, 502);
  const serverHead = r.stdout.trim().split('\n').pop();
  await git(site.local_path, ['fetch', '--quiet'], { timeout: 60_000 });
  const known = (await git(site.local_path, ['cat-file', '-e', `${serverHead}^{commit}`])).code === 0;
  const list = async (range) => (await git(site.local_path, ['log', '--oneline', '-50', range])).stdout.trim().split('\n').filter(Boolean);
  return {
    local, serverHead, known,
    notLive: known ? await list(`${serverHead}..HEAD`) : [],
    notOnMac: known ? await list(`HEAD..${serverHead}`) : [],
    pushNeeded: local.git.ahead > 0, uncommitted: local.git.changed,
  };
}

// ---- snapshots around Claude's edits ----------------------------------------
// Tracked files: `git stash create` (a commit object; the working tree is untouched),
// pinned with a ref so gc keeps it. Untracked files: copied into a tarball.
export async function snapshotLocal(dir, sessionId, n) {
  const real = checkFolder(dir);
  if ((await git(real, ['rev-parse', '--is-inside-work-tree'])).code !== 0) {
    throw bad('Claude edits Mac folders only when they are git repositories, so every change can be undone. Run `git init` and commit first.', 409);
  }
  const stash = (await git(real, ['stash', 'create'])).stdout.trim();
  const sha = stash || (await git(real, ['rev-parse', 'HEAD'])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw bad('Make one git commit in this folder first, so changes can be undone.', 409);
  await git(real, ['update-ref', `refs/muktoos/session-${sessionId}-${n}`, sha]);
  const untracked = (await git(real, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean);
  const dirOut = path.join(CONFIG_DIR, 'sessions', String(sessionId));
  fs.mkdirSync(dirOut, { recursive: true, mode: 0o700 });
  const tar = path.join(dirOut, `untracked-${n}.tar`);
  if (untracked.length) {
    const list = path.join(dirOut, `untracked-${n}.txt`);
    fs.writeFileSync(list, untracked.join('\n'));
    const t = await run('tar', ['-cf', tar, '-C', real, '-T', list], { timeout: 300_000 });
    if (t.code !== 0) throw bad(`Could not back up untracked files: ${t.stderr.trim()}`, 500);
  }
  return { sha, untracked, tar: untracked.length ? tar : null };
}

export async function restoreLocal(dir, snap) {
  const real = checkFolder(dir);
  if (!/^[0-9a-f]{40}$/.test(snap.sha)) throw bad('Snapshot looks wrong; refusing to restore', 500);
  const r = await git(real, ['restore', `--source=${snap.sha}`, '--worktree', '--', '.']);
  if (r.code !== 0) throw bad(`git restore failed: ${r.stderr.trim()}`, 500);
  // Files created since the snapshot go; untracked files from before come back.
  const before = new Set(snap.untracked || []);
  const now = (await git(real, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean);
  for (const f of now.filter((x) => !before.has(x))) {
    const abs = path.join(real, f);
    if (abs.startsWith(`${real}/`)) fs.rmSync(abs, { force: true });
  }
  if (snap.tar && fs.existsSync(snap.tar)) {
    const t = await run('tar', ['-xf', snap.tar, '-C', real], { timeout: 300_000 });
    if (t.code !== 0) throw bad(`Could not restore untracked files: ${t.stderr.trim()}`, 500);
  }
  const removed = now.filter((x) => !before.has(x));
  return { removed };
}

export async function diffLocal(dir, sha) {
  const real = checkFolder(dir);
  const stat = await git(real, ['diff', '--stat', sha]);
  const created = (await git(real, ['ls-files', '--others', '--exclude-standard'])).stdout.trim();
  return { stat: stat.stdout.trim(), untracked: created ? created.split('\n') : [] };
}
