// How each server is doing right now: reachable, load, memory, disk, uptime. One short look-only command
// per server over SSH. Answers are kept for a minute, so opening Home does not open a connection every time.
import { execFile } from 'node:child_process';
import os from 'node:os';
import { knownServers } from './servers.js';
import { sshExec, sshHint } from './ssh.js';
import { HOSTED } from './login.js';

const PROBE = [
  `echo "up=$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"`,
  `echo "load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)"`,
  `echo "cpus=$(nproc 2>/dev/null)"`,
  `awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print "mem=" t " " a}' /proc/meminfo 2>/dev/null`,
  // A read-only system image (shared hosting) is always "100% full": that is no disk reading, so it is left out.
  `df -PkT / 2>/dev/null | awk 'NR==2 && $2 !~ /^(erofs|squashfs|cramfs|romfs|iso9660)$/ {print "disk=" $4 " " $5}'`,
].join('; ');

// The probe's answer as numbers; whatever a server does not report stays null.
export function parseProbe(out) {
  const v = {};
  for (const line of String(out).split('\n')) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m) v[m[1]] = m[2].trim().split(/\s+/).map((x) => (x === '' ? NaN : Number(x)));
  }
  const one = (k) => (Number.isFinite(v[k]?.[0]) ? v[k][0] : null);
  const [memTotal, memFree] = v.mem || [], [diskUsed, diskFree] = v.disk || [];
  return {
    uptime: one('up'), load: one('load'), cpus: one('cpus'),
    mem: memTotal > 0 && memFree >= 0 ? { total: memTotal * 1024, used: (memTotal - memFree) * 1024 } : null,
    disk: diskUsed >= 0 && diskFree >= 0 && diskUsed + diskFree > 0 ? { total: (diskUsed + diskFree) * 1024, used: diskUsed * 1024 } : null,
  };
}

const lastLine = (s) => String(s || '').trim().split('\n').pop().slice(0, 200);

async function probe(server) {
  const res = await sshExec(server, PROBE, { timeoutMs: 20_000 });
  if (res.code !== 0) return { ok: false, error: res.timedOut ? 'No answer within 20 seconds' : sshHint(res) || lastLine(res.stderr) || 'No answer' };
  return { ok: true, ...parseProbe(res.stdout) };
}

// The machine MuktoOS itself runs on, when that is a server.
const probeSelf = () => new Promise((resolve) => {
  execFile('sh', ['-c', PROBE], { timeout: 10_000 }, (err, stdout) => resolve(err ? { ok: false, error: err.message } : { ok: true, ...parseProbe(stdout) }));
});

const KEEP_MS = 60_000;
const kept = new Map(); // key -> { at, answer (promise) }

function cached(key, fresh, fn) {
  const hit = kept.get(key);
  if (hit && !fresh && Date.now() - hit.at < KEEP_MS) return hit.answer;
  const at = Date.now();
  const answer = fn().then((r) => ({ ...r, at: new Date().toISOString() }));
  kept.set(key, { at, answer });
  return answer;
}

// A server that is slow or down must not hold the others back: after a few seconds it is reported as
// `pending` and its check goes on in the background, so the next ask gets the answer.
const WAIT_MS = 4000;
const soon = (answer) => Promise.race([answer, new Promise((resolve) => { setTimeout(() => resolve({ pending: true }), WAIT_MS).unref(); })]);

export async function serverStatuses({ fresh = false } = {}) {
  const servers = await knownServers();
  const rows = servers.map(async (s) => ({
    hostname: s.hostname, username: s.username, port: s.port, name: s.name || null, sites: s.sites,
    ...await soon(cached(`${s.username}@${s.hostname}:${s.port}`, fresh, () => probe(s))),
  }));
  if (HOSTED) rows.unshift(soon(cached('self', fresh, probeSelf)).then((r) => ({ self: true, hostname: os.hostname(), name: 'This server (MuktoOS runs here)', ...r })));
  for (const key of kept.keys()) if (Date.now() - kept.get(key).at > 10 * KEEP_MS) kept.delete(key); // servers that were removed
  return Promise.all(rows);
}
