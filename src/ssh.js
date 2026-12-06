// Runs commands through the system `ssh` binary so the user's keys,
// ssh-agent passphrases and ~/.ssh/config work unchanged.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { loadConfig } from './config.js';

// Unix socket paths are capped at ~104 chars and macOS tmpdir is long.
const CONTROL_DIR = `/tmp/muktoos-ssh-${os.userInfo().uid}`;
fs.mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });

const MAX_OUT = 2 * 1024 * 1024;

export function baseArgs(site) {
  const cfg = loadConfig();
  const args = [
    '-p', String(site.port || cfg.ssh.port || 22),
    '-o', 'BatchMode=yes',                     // never prompt for a password
    '-o', 'StrictHostKeyChecking=accept-new',  // accept new hosts, stop on changed keys
    '-o', 'ConnectTimeout=25',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
  ];
  if (cfg.ssh.keyPath) args.push('-i', cfg.ssh.keyPath, '-o', 'IdentitiesOnly=yes');
  args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${CONTROL_DIR}/%C`, '-o', 'ControlPersist=90');
  args.push(`${site.username}@${site.hostname}`);
  return args;
}

// WordPress in Docker (Dokploy, compose): run the whole command in a throw-away WP-CLI (wordpress:cli)
// container that shares the site's files (--volumes-from), network (so the database host resolves)
// and WORDPRESS_* settings, as www-data (33). `cd /var/www/html && wp …`, cat, tar and gzip then work
// exactly as on a normal server. Backups go to ~/.muktoos-docker/<container>/.app-backups on the host,
// mounted as $HOME in the container, so they survive container restarts and redeploys.
export function dockerWp(container, command) {
  if (!/^[\w][\w.-]{0,127}$/.test(container)) throw new Error('Invalid container name');
  const C = shq(container);
  return [
    `D=docker; docker ps >/dev/null 2>&1 || D="sudo -n docker"`,
    `$D inspect ${C} >/dev/null 2>&1 || { echo "WordPress container ${container} is not running on this server (redeployed under a new name? Rescan the server)." >&2; exit 69; }`,
    // wordpress:cli plus the MySQL 8 sign-in plugin its mariadb-dump/mysql client lacks (for db export/import).
    `I=muktoos-wp-cli:1; $D image inspect $I >/dev/null 2>&1 || printf 'FROM wordpress:cli\\nUSER root\\nRUN apk add --no-cache mariadb-connector-c\\nUSER www-data\\n' | $D build -q -t $I - >/dev/null || { echo "Could not build the WP-CLI image on this server" >&2; exit 70; }`,
    `B="$HOME/.muktoos-docker/${container}"`,
    `[ -d "$B/.app-backups" ] || { mkdir -p "$HOME/.muktoos-docker" && chmod 700 "$HOME/.muktoos-docker" && $D run --rm -u 0 -v "$HOME/.muktoos-docker:/m" --entrypoint sh $I -c ${shq(`mkdir -p "/m/${container}/.app-backups" && chown -R 33:33 "/m/${container}" && chmod 700 "/m/${container}" "/m/${container}/.app-backups"`)} >/dev/null; } || exit 70`,
    `E=$(mktemp) && chmod 600 "$E" && $D inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${C} | grep -E '^WORDPRESS_' > "$E"`,
    `$D run --rm -i --volumes-from ${C} --network container:${container} --env-file "$E" -u 33:33 -e HOME=/muktoos -v "$B:/muktoos" -w /var/www/html --entrypoint sh $I -c ${shq(command)}; rc=$?; rm -f "$E"; exit $rc`,
  ].join('\n');
}

// Never rejects: resolves { code, stdout, stderr, ms, timedOut }.
export function sshExec(site, command, { timeoutMs = 300_000, input, maxOut = MAX_OUT } = {}) {
  // Mac-only projects have no server yet: answer like a failed connection, with a clear reason.
  if (!site.hostname || !site.username) {
    return Promise.resolve({ code: 255, stdout: '', stderr: 'This project has no server yet. Add one in Projects → Edit.', ms: 0, timedOut: false });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '', stderr = '', timedOut = false, done = false;
    // WP-CLI refuses to run as root without --allow-root; add it for every `wp` call.
    const remote = site.type === 'wordpress' && site.docker ? dockerWp(site.docker, command)
      : site.username === 'root' ? `wp() { command wp --allow-root "$@"; }; ${command}` : command;
    const child = spawn('ssh', [...baseArgs(site), remote], { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); // a character split over two chunks stays whole
    child.stdout.on('data', (d) => { if (stdout.length < maxOut) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < MAX_OUT) stderr += d; });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code, stdout, stderr, ms: Date.now() - started, timedOut });
    };
    child.on('error', (e) => { stderr += e.message; finish(255); });
    child.on('close', (code) => finish(code ?? 255));
    child.stdin.on('error', () => {}); // remote may close stdin early
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

// Single-quote a value for a POSIX shell.
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function sshHint(res) {
  if (/Permission denied \(publickey/i.test(res.stderr)) {
    return 'Your public key is not authorised on this host. Add it in the hosting panel (SSH keys).';
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(res.stderr)) {
    return 'The host key changed. Verify the server, then remove the old entry with ssh-keygen -R <host>.';
  }
  if (/Could not resolve hostname|Connection timed out|Connection refused/i.test(res.stderr)) {
    return 'Cannot reach the host. Check hostname, port and that SSH is enabled.';
  }
  return '';
}

export function publicKey() {
  const cfg = loadConfig();
  const candidates = cfg.ssh.keyPath
    ? [`${cfg.ssh.keyPath}.pub`]
    : ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub'].map((f) => `${os.homedir()}/.ssh/${f}`);
  for (const f of candidates) {
    try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  }
  return '';
}
