// How each server is doing right now: reachable, load, memory, disk, uptime. One short look-only command
// per server over SSH. Answers are kept for a minute, so opening the Servers page does not open a connection every
// time. The machine MuktoOS itself runs on (a server or the Mac) is read on the spot, in more detail.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { knownServers } from './servers.js';
import { sshExec, sshHint } from './ssh.js';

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

// ---- the machine MuktoOS itself runs on
// /proc/meminfo (Linux): in use is the total less what the kernel says it can hand out.
export function parseMeminfo(out) {
  const b = {};
  for (const m of String(out).matchAll(/^(\w+):\s+(\d+)/gm)) b[m[1]] = Number(m[2]) * 1024;
  return {
    mem: b.MemTotal > 0 && b.MemAvailable >= 0 ? { total: b.MemTotal, used: b.MemTotal - b.MemAvailable } : null,
    swap: b.SwapTotal > 0 ? { total: b.SwapTotal, used: b.SwapTotal - (b.SwapFree || 0) } : null,
  };
}
// `vm_stat` and `sysctl -n vm.swapusage` (macOS): free, inactive and speculative pages can be handed out again.
export function parseVmStat(out, total, swapOut = '') {
  const page = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  const pages = (name) => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(out)?.[1]);
  const free = (pages('free') + pages('inactive') + pages('speculative')) * page;
  const size = (k) => { const m = new RegExp(`${k} = ([\\d.]+)([KMG])`).exec(swapOut); return m ? Number(m[1]) * 1024 ** ' KMG'.indexOf(m[2]) : NaN; };
  return {
    mem: total > 0 && free >= 0 && free <= total ? { total, used: total - free } : null,
    swap: size('total') > 0 && size('used') >= 0 ? { total: size('total'), used: size('used') } : null,
  };
}
// `ps -A -o pid= -o rss= -o comm=`: every program that holds memory, by name. Never its arguments.
const programName = (file) => String(file).replace(/ \(deleted\)$/, '').split('/').pop().slice(0, 60);
export function parsePs(out) {
  const rows = [];
  for (const line of String(out).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/);
    if (m && Number(m[2])) rows.push({ pid: Number(m[1]), memory: Number(m[2]) * 1024, name: m[3].startsWith('/') ? programName(m[3]) : m[3].slice(0, 60) });
  }
  return rows;
}
// The programs that hold the most memory; programs of one name are added up.
export function topMemory(rows, n = 5) {
  const by = new Map();
  for (const r of rows) {
    const e = by.get(r.name) || { name: r.name, memory: 0, count: 0 };
    e.memory += r.memory;
    e.count += 1;
    by.set(r.name, e);
  }
  return [...by.values()].sort((a, b) => b.memory - a.memory).slice(0, n);
}

const run = (cmd, args) => new Promise((resolve) => { execFile(cmd, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout))); });
const read = (file) => fs.readFile(file, 'utf8').catch(() => '');

async function probeMachine() {
  const mac = process.platform === 'darwin';
  const [meminfo, vm, swap, release, macVersion, ps, disk] = await Promise.all([
    mac ? '' : read('/proc/meminfo'), mac ? run('vm_stat', []) : '', mac ? run('sysctl', ['-n', 'vm.swapusage']) : '',
    mac ? '' : read('/etc/os-release'), mac ? run('sw_vers', ['-productVersion']) : '',
    run('ps', ['-A', '-o', 'pid=', '-o', 'rss=', '-o', 'comm=']), fs.statfs('/').catch(() => null),
  ]);
  const programs = parsePs(ps);
  // Linux names a program by its main thread ("MainThread" for every Node program): where the program file can be
  // read (this user's own programs), its name is the better one.
  if (!mac) await Promise.all(programs.map(async (p) => { const file = await fs.readlink(`/proc/${p.pid}/exe`).catch(() => ''); if (file) p.name = programName(file); }));
  const memory = mac ? parseVmStat(vm, os.totalmem(), swap) : parseMeminfo(meminfo);
  const cpus = os.cpus();
  return {
    ok: true, hostname: os.hostname(), arch: os.arch(), kernel: `${os.type()} ${os.release()}`,
    os: (mac ? `macOS ${macVersion.trim()}`.trim() : /^PRETTY_NAME="?([^"\n]+)/m.exec(release)?.[1]) || `${os.type()} ${os.release()}`,
    cpu: cpus[0]?.model?.trim() || '', cpus: cpus.length || os.availableParallelism(),
    load: os.loadavg(), uptime: os.uptime(),
    mem: memory.mem || { total: os.totalmem(), used: os.totalmem() - os.freemem() }, swap: memory.swap,
    // as `df` counts: what is in use, and what a program may still take
    disk: disk?.blocks > 0 ? { total: (disk.blocks - disk.bfree + disk.bavail) * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize } : null,
    top: topMemory(programs),
    app: { node: process.version, uptime: process.uptime(), memory: process.memoryUsage().rss },
  };
}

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
  for (const key of kept.keys()) if (Date.now() - kept.get(key).at > 10 * KEEP_MS) kept.delete(key); // servers that were removed
  return Promise.all(rows);
}

export const machineStatus = ({ fresh = false } = {}) => cached('self', fresh, () => probeMachine().catch((e) => ({ ok: false, error: e.message })));
