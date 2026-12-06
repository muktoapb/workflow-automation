import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readOnlyViolation } from '../src/ai/tools.js';
import { parseImport } from '../src/sites.js';
import { compareVersions, parseZipName, redactUrls } from '../src/spaces.js';

test('read-only guard allows reads', () => {
  for (const c of [
    'wp option get blogname',
    'wp plugin list --update=available --format=json',
    'wp post list --post_status=trash --format=count',
    'grep -rn "update_option" wp-content/themes/x | head -20',
    'tail -n 100 wp-content/debug.log',
    'ls -la wp-content/uploads',
    'cat wp-config.php 2>/dev/null | grep -v DB_PASSWORD',
    "wp db query 'SELECT option_name FROM wp_options LIMIT 5'",
    'php -v',
    'curl -sI https://example.com',
    'find . -name "*.log" -size +10M',
    'wp core version >/dev/null 2>&1',
  ]) assert.equal(readOnlyViolation(c), null, c);
});

test('read-only guard rejects writes', () => {
  for (const c of [
    'rm -rf wp-content/cache',
    'echo x > .htaccess',
    'echo x >> wp-config.php',
    "sed -i 's/a/b/' wp-config.php",
    'wp plugin update akismet',
    'wp option update blogname x',
    'wp search-replace a b',
    'wp db export backup.sql',
    'wp cache flush',
    "wp db query 'DELETE FROM wp_options'",
    'mysql -e "UPDATE wp_options SET x=1"',
    'bash -c "rm x"',
    'php -r "unlink(1);"',
    'php script.php',
    'python3 -c "print(1)"',
    'find . -name x -delete',
    'curl -o x.zip https://e.com/x.zip',
    'ls; mv a b',
    'ls $(rm -rf /)',
    'sudo chmod 777 .',
    'cat a | tee b',
    'wp eval "echo 1;"',
  ]) assert.notEqual(readOnlyViolation(c), null, c);
});

test('import parser accepts csv, markdown tables and reports bad lines', () => {
  const { sites, errors } = parseImport([
    'domain,hostname,username', '```', 'Example.COM,ssh.host.com,u1,2222,elementor client-a', '```',
    '| foo.org | h.foo.org | bob |', '|---|---|---|', 'bad domain,h,u', 'only,two',
  ].join('\n'));
  assert.deepEqual(sites.map((s) => [s.domain, s.port, s.tags]), [['example.com', 2222, ['elementor', 'client-a']], ['foo.org', 22, []]]);
  assert.equal(errors.length, 2);
});

test('versions and zip names', () => {
  assert.equal(compareVersions('2.9.10', '2.9.9'), 1);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('3.1-beta', '3.1'), 1 * Math.sign('beta'.localeCompare('0')));
  assert.deepEqual(parseZipName('plugins/gravityforms-2.9.1.zip'), { slug: 'gravityforms', version: '2.9.1', key: 'plugins/gravityforms-2.9.1.zip' });
  assert.deepEqual(parseZipName('elementor-pro-3.25.4.zip').slug, 'elementor-pro');
  assert.equal(parseZipName('readme.txt'), null);
  assert.equal(redactUrls('curl -fsSL \'https://b.s3.com/x.zip?X-Amz-Signature=abc\' -o y'), "curl -fsSL 'https://b.s3.com/x.zip?…' -o y");
});

test('guard is not fooled by file names', () => {
  for (const c of ['ls wp-content/plugins/rm-tools', 'grep -l php wp-content/*.sh x', 'cat node_modules.txt', 'ls bash-scripts']) {
    assert.equal(readOnlyViolation(c), null, c);
  }
  for (const c of ['ls && rm x', 'ls | xargs rm', 'true; sh x.sh', 'timeout 5 php x.php']) assert.notEqual(readOnlyViolation(c), null, c);
});

import { typeFromFiles } from '../src/projects.js';
import { normalizeSite } from '../src/sites.js';

test('project type detection picks the most specific marker', () => {
  assert.equal(typeFromFiles(['index.php', 'wp-load.php', 'index.html']), 'wordpress');
  assert.equal(typeFromFiles(['artisan', 'package.json', 'composer.json']), 'laravel');
  assert.equal(typeFromFiles(['docker-compose.yml', 'package.json']), 'docker');
  assert.equal(typeFromFiles(['package.json', 'next.config.js']), 'node');
  assert.equal(typeFromFiles(['index.html', 'style.css']), 'static');
  assert.equal(typeFromFiles(['README.md']), null);
});

test('project fields are validated', () => {
  const base = { domain: 'app.example.com', hostname: 'vps', username: 'u' };
  assert.equal(normalizeSite({ ...base, type: 'node', branch: 'release/v2' }).branch, 'release/v2');
  assert.throws(() => normalizeSite({ ...base, branch: '--upload-pack=x' }), /branch/);
  assert.throws(() => normalizeSite({ ...base, type: 'cobol' }), /type/);
  assert.throws(() => normalizeSite({ ...base, local_path: 'relative/dir' }), /absolute/);
  assert.equal(normalizeSite({ ...base, build_cmd: '  ' }).build_cmd, null);
});

import { agySettings } from '../src/ai/engines/agy-settings.js';

test('Gemini (agy) sessions: no edits before approval, edits only in the Mac folder after', () => {
  const site = { local_path: '/tmp/muktoos-test-project' };
  const before = agySettings({ workspace: 'mac', approved_phases: [] }, site);
  assert.ok(before.permissions.deny.includes('write_file(*)'));
  assert.ok(before.permissions.deny.includes('command(*)'));
  assert.ok(before.permissions.allow.includes('read_file(/tmp/muktoos-test-project)'));
  assert.notEqual(before.agentMode, 'auto');
  const after = agySettings({ workspace: 'mac', approved_phases: [1] }, site);
  assert.ok(after.permissions.allow.includes('write_file(/tmp/muktoos-test-project)'));
  assert.ok(!after.permissions.deny.includes('write_file(*)'));
  assert.ok(after.permissions.deny.includes('mcp(muktoos/ssh_write)'));
  const server = agySettings({ workspace: 'server', approved_phases: [1] }, { local_path: null });
  assert.ok(server.permissions.deny.includes('write_file(*)'));
  assert.ok(!server.permissions.allow.some((r) => r.startsWith('read_file(')));
});

import { toolArgs } from '../src/ai/engines/claude.js';

test('Full access: Mac sessions get Bash and edits without approval; off by default', () => {
  const site = { local_path: '/tmp/muktoos-test-project' };
  const off = toolArgs({ workspace: 'mac', approved_phases: [] }, site);
  assert.ok(!off.includes('Bash'));
  assert.ok(off.includes('Edit') && off.includes('Write')); // denied
  const on = toolArgs({ workspace: 'mac', approved_phases: [], access: 'full' }, site);
  assert.ok(on.includes('Bash'));
  assert.ok(on.includes('Edit(//tmp/muktoos-test-project/**)'));
  assert.ok(!on.slice(on.indexOf('--disallowedTools')).includes('Edit'));
  assert.ok(on.includes('Read(//tmp/muktoos-test-project/**/.env*)'));
  const agy = agySettings({ workspace: 'mac', approved_phases: [], access: 'full' }, site);
  assert.ok(agy.permissions.allow.includes('command(*)') && !agy.permissions.deny.includes('command(*)'));
  const server = toolArgs({ workspace: 'server', approved_phases: [1], access: 'full' }, { local_path: null });
  assert.ok(server.slice(server.indexOf('--disallowedTools')).includes('Bash'));
});

import { terminalEnv } from '../src/procs.js';

test('Terminal commands do not inherit MuktoOS PORT or AI-agent variables', () => {
  const env = terminalEnv({ PATH: '/bin', HOME: '/h', PORT: '4517', APP_MODE: '1', AI_AGENT: 'x', CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_TOKEN: 't' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' });
});

import { packageManager } from '../src/procs.js';

test('Package manager: the preference wins; auto follows the lockfile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muktoos-pm-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'next dev', build: 'next build' } }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  assert.equal(packageManager(dir, 'pnpm'), 'pnpm');
  assert.equal(packageManager(dir, 'auto'), 'npm');
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
  assert.equal(packageManager(dir, 'auto'), 'pnpm');
  fs.rmSync(dir, { recursive: true });
});

import { parseDocker } from '../src/projects.js';
import { dockerWp } from '../src/ssh.js';

test('Docker scan: WordPress stacks, Dokploy apps and compose stacks with domains; infra skipped', () => {
  const out = [
    '@@CTR',
    'shop-wp-1\twordpress:latest\tshop\t/etc/dokploy/compose/shop/code',
    'shop-db-1\tmysql:8.4\tshop\t/etc/dokploy/compose/shop/code',
    'n8n-1\tn8nio/n8n:latest\tautomations\t/x',
    'dokploy-traefik\ttraefik:v3\t\t',
    '@@HOSTS',
    'shop-wp-1\tHost(`shop.com`) Host(`www.shop.com`) ',
    'shop-db-1\t',
    'n8n-1\tHost(`n8n.example.com`) ',
    '@@SVC',
    'dokploy\tHost(`server.example.com`) \t',
    'app-abc\tHost(`app.example.com`) \tpackage.json next.config.ts ',
    'worker-x\t\tpackage.json ',
  ].join('\n');
  const r = parseDocker(out);
  assert.deepEqual(r.map((p) => [p.type, p.host, p.docker]), [
    ['wordpress', 'shop.com', 'shop-wp-1'],
    ['docker', 'n8n.example.com', 'compose:automations'],
    ['node', 'app.example.com', 'service:app-abc'],
  ]);
  assert.equal(r[0].wp_path, '/var/www/html');
  assert.throws(() => dockerWp('bad name; rm -rf /', 'true'));
});

test('Read only: no edits or commands on the Mac, no write tools on the server, even with approved phases', () => {
  const site = { local_path: '/tmp/muktoos-test-project' };
  const mac = toolArgs({ workspace: 'mac', approved_phases: [1], access: 'read' }, site);
  assert.ok(!mac.includes('Bash'));
  assert.ok(!mac.includes('Edit(//tmp/muktoos-test-project/**)'));
  assert.ok(mac.slice(mac.indexOf('--disallowedTools')).includes('Edit'));
  const server = toolArgs({ workspace: 'server', approved_phases: [1], access: 'read' }, { local_path: null });
  const allowed = server.slice(server.indexOf('--allowedTools'), server.indexOf('--disallowedTools'));
  assert.ok(!allowed.some((a) => /ssh_write|edit_file|backup_database/.test(a)));
  assert.ok(server.slice(server.indexOf('--disallowedTools')).some((a) => /ssh_write/.test(a)));
  const agy = agySettings({ workspace: 'server', approved_phases: [1], access: 'read' }, { local_path: null });
  assert.ok(agy.permissions.deny.some((r) => /ssh_write/.test(r)));
  const ask = toolArgs({ workspace: 'server', approved_phases: [], access: 'ask' }, { local_path: null });
  assert.ok(ask.slice(ask.indexOf('--allowedTools'), ask.indexOf('--disallowedTools')).some((a) => /ssh_write/.test(a))); // gated by approval in the tool itself
});

test('ssh_read: $( ) and backticks are allowed only when the inner command is read-only too', () => {
  for (const c of [
    'ls -la $(wp plugin path)',
    'grep -c foo "$(wp eval-file-path 2>/dev/null; echo wp-config.php)"',
    'cat `ls -t wp-content/debug.log | head -1`',
    'echo "$(wp option get siteurl) $(date)"',
    'wc -l $(find . -name "*.log" -mtime -1)',
    'head -5 $(ls $(wp plugin path)/akismet/*.php | head -1)',
  ]) assert.equal(readOnlyViolation(c), null, c);
  for (const c of [
    'echo $(rm -rf wp-content)',
    'echo "$(wp plugin delete akismet)"',
    'ls `touch x`',
    'cat $(echo a > b)',
    'echo "$(wp db query "DELETE FROM wp_posts")"',
    'ls $(echo $(wp option update blogname x))',
    'echo $((1+2))',
    'echo "$(curl -X POST https://example.com)"',
    'echo $(bash -c "rm x")',
  ]) assert.notEqual(readOnlyViolation(c), null, c);
});

test('Codex: server chats get no shell; Mac chats are confined, .env unreadable, edits only when allowed', async () => {
  const { codexPolicy, command } = await import('../src/ai/engines/codex.js');
  const site = { local_path: os.tmpdir() };
  const server = codexPolicy({ workspace: 'server', approved_phases: [1], access: 'ask' }, { local_path: null });
  assert.equal(server.shell, false); assert.equal(server.network, false);
  assert.equal(server.filesystem[':project_roots']['.'], 'read');
  assert.ok(server.tools.includes('ssh_write'));
  assert.ok(!codexPolicy({ workspace: 'server', approved_phases: [1], access: 'read' }, { local_path: null }).tools.includes('ssh_write'));
  const ask = codexPolicy({ workspace: 'mac', approved_phases: [], access: 'ask' }, site);
  assert.equal(ask.filesystem[':project_roots']['.'], 'read');
  assert.equal(ask.filesystem[':project_roots']['**/.env'], 'none');
  assert.ok(!ask.tools.includes('ssh_write'));
  assert.equal(codexPolicy({ workspace: 'mac', approved_phases: [1], access: 'ask' }, site).filesystem[':project_roots']['.'], 'write');
  assert.equal(codexPolicy({ workspace: 'mac', approved_phases: [1], access: 'read' }, site).filesystem[':project_roots']['.'], 'read');
  const full = codexPolicy({ workspace: 'mac', approved_phases: [], access: 'full' }, site);
  assert.equal(full.network, true); assert.equal(full.filesystem[':project_roots']['**/.env'], 'none');
  const run = command({ session: { workspace: 'server', approved_phases: [], access: 'ask' }, site: {}, cfg: {}, dir: os.tmpdir(), mcpServer: { command: 'node', args: ['b.js'], env: { A: '1' } }, prompt: 'p', system: 's', resumeId: null, images: ['/x/a.png'] });
  assert.ok(run.args.includes('shell_tool') && run.args.includes('--ignore-user-config'));
  assert.deepEqual(run.args.slice(-2), ['-i', '/x/a.png']);
});

test('Claude: attached images are readable, nothing else on a server chat', () => {
  const a = toolArgs({ workspace: 'server', approved_phases: [], access: 'ask' }, { local_path: null }, '/cfg/sessions/5/uploads');
  const allowed = a.slice(a.indexOf('--allowedTools'), a.indexOf('--disallowedTools'));
  assert.ok(allowed.includes('Read(//cfg/sessions/5/uploads/**)'));
  assert.ok(!allowed.includes('Read') && !allowed.includes('Bash'));
});

test('Attachments: Codex may read the attachments folder only; .env files are refused', async () => {
  const { codexPolicy } = await import('../src/ai/engines/codex.js');
  const { saveFiles } = await import('../src/ai/manager.js');
  const mac = codexPolicy({ workspace: 'mac', approved_phases: [], access: 'ask' }, { local_path: os.tmpdir() }, '/cfg/sessions/5/uploads');
  assert.equal(mac.filesystem['/cfg/sessions/5/uploads'], 'read');
  const serverNoDocs = codexPolicy({ workspace: 'server', approved_phases: [], access: 'ask' }, {}, '/cfg/sessions/5/uploads', false);
  assert.equal(serverNoDocs.shell, false);
  const serverDocs = codexPolicy({ workspace: 'server', approved_phases: [], access: 'ask' }, {}, '/cfg/sessions/5/uploads', true);
  assert.equal(serverDocs.shell, true); assert.equal(serverDocs.network, false);
  assert.equal(serverDocs.filesystem[':project_roots']['.'], 'read');
  assert.throws(() => saveFiles(999999, [{ name: '.env', type: '', data: 'QT0x' }]), /\.env files cannot be attached/);
  assert.throws(() => saveFiles(999999, [{ name: 'sub/.env.local', type: '', data: 'QT0x' }]), /\.env files cannot be attached/);
  assert.throws(() => saveFiles(999999, Array.from({ length: 11 }, () => ({ name: 'a.txt', data: 'QQ==' }))), /At most 10 files/);
});

test('"This Mac" chats: look only until a plan is approved; private places stay hidden in every access mode', async () => {
  const { toolArgs } = await import('../src/ai/engines/claude.js');
  const { agySettings } = await import('../src/ai/engines/agy-settings.js');
  const { canAct, privatePaths } = await import('../src/ai/computer.js');
  const { codexPolicy } = await import('../src/ai/engines/codex.js');
  const home = os.homedir();
  const chat = (access, approved = []) => ({ workspace: 'computer', access, approved_phases: approved, engine: 'claude' });
  assert.equal(canAct(chat('ask')), false);
  assert.equal(canAct(chat('ask', [1])), true);
  assert.equal(canAct(chat('read', [1])), false); // Read only wins over an old approval
  assert.equal(canAct(chat('full')), true);
  for (const p of ['.ssh', 'Library', '.config', '.zsh_history']) assert.ok(privatePaths(home).includes(path.join(home, p)), p);

  // Claude
  const split = (a) => ({ allow: a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--disallowedTools')), deny: a.slice(a.indexOf('--disallowedTools') + 1) });
  const look = split(toolArgs(chat('ask'), { local_path: home }));
  assert.ok(look.deny.includes('Bash') && look.deny.includes('Edit') && look.deny.includes('Write'));
  assert.ok(!look.allow.includes('Bash') && !look.allow.includes('mcp__claude-in-chrome'));
  assert.ok(look.allow.includes(`Read(/${home}/**)`));
  for (const access of ['ask', 'read', 'full']) {
    const { deny } = split(toolArgs(chat(access, [1]), { local_path: home }));
    assert.ok(deny.includes(`Read(/${home}/.ssh/**)`) && deny.includes(`Read(/${home}/Library/**)`) && deny.includes(`Read(/${home}/.netrc)`), access);
    assert.ok(deny.includes(`Read(/${home}/**/.env*)`), access);
    assert.ok(deny.some((d) => d.endsWith('ssh_write')) && deny.some((d) => d.endsWith('ssh_read')), 'no server tools without a project');
  }
  const act = split(toolArgs(chat('ask', [1]), { local_path: home }));
  assert.ok(act.allow.includes('Bash') && act.allow.includes(`Write(/${home}/**)`) && !act.deny.includes('Bash'));
  assert.ok(!split(toolArgs(chat('read', [1]), { local_path: home })).allow.includes('Bash'));

  // Codex: always inside its sandbox
  const cLook = codexPolicy(chat('ask'), { local_path: home }, '/cfg/sessions/9/uploads');
  assert.equal(cLook.filesystem[':project_roots']['.'], 'read'); assert.equal(cLook.network, false);
  assert.equal(cLook.filesystem[path.join(home, '.ssh')], 'none'); assert.equal(cLook.filesystem[path.join(home, 'Library')], 'none');
  assert.equal(cLook.filesystem[':project_roots']['**/.env'], 'none');
  assert.equal(cLook.filesystem['/cfg/sessions/9/uploads'], 'read');
  assert.deepEqual(cLook.tools, ['propose_plan', 'report_phase', 'final_report', 'open_on_mac', 'screenshot']);
  const cAct = codexPolicy(chat('full'), { local_path: home });
  assert.equal(cAct.filesystem[':project_roots']['.'], 'write'); assert.equal(cAct.network, true);
  assert.equal(cAct.filesystem[path.join(home, '.ssh')], 'none');

  // Gemini (Antigravity)
  const gLook = agySettings(chat('ask'), { local_path: home }).permissions;
  assert.ok(gLook.deny.includes('command(*)') && gLook.deny.includes('write_file(*)'));
  assert.ok(gLook.deny.includes(`read_file(${path.join(home, '.ssh')})`) && gLook.deny.includes(`read_file(${path.join(home, 'Library')})`));
  const gAct = agySettings(chat('full'), { local_path: home }).permissions;
  assert.ok(gAct.allow.includes('command(*)') && !gAct.deny.includes('command(*)'));
  assert.ok(gAct.deny.includes(`read_file(${path.join(home, '.ssh')})`));
});

test('open_on_mac: opens pages, apps by name and documents; never runs a file; private places are refused', async () => {
  const { openArgs } = await import('../src/ai/computer.js');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mk-home-')));
  for (const d of ['Desktop', '.ssh', 'Library/Safari', 'proj', 'Apps/Tool.app', 'my.folder']) fs.mkdirSync(path.join(home, d), { recursive: true });
  for (const f of ['Desktop/report.pdf', 'Desktop/run.command', 'Desktop/setup.pkg', 'Desktop/tool', '.ssh/id_rsa', 'Library/Safari/History.db', 'proj/.env', 'proj/.env.local']) fs.writeFileSync(path.join(home, f), 'x');
  fs.symlinkSync('/etc', path.join(home, 'Desktop/outside'));
  const open = (t, app) => openArgs(t, app, home);

  assert.deepEqual(open('https://example.com/a?b=1'), ['https://example.com/a?b=1']);
  assert.deepEqual(open('https://example.com', 'Google Chrome'), ['-a', 'Google Chrome', 'https://example.com']);
  assert.deepEqual(open('Safari'), ['-a', 'Safari']);
  assert.deepEqual(open('~/Desktop/report.pdf'), [path.join(home, 'Desktop/report.pdf')]);
  assert.deepEqual(open(path.join(home, 'Desktop')), [path.join(home, 'Desktop')]);
  // would run if opened: only shown in Finder
  for (const f of ['Desktop/run.command', 'Desktop/setup.pkg', 'Desktop/tool', 'Apps/Tool.app', 'my.folder']) assert.deepEqual(open(`~/${f}`), ['-R', path.join(home, f)], f);
  // refused
  for (const t of ['~/.ssh/id_rsa', '~/.ssh', '~/Library/Safari/History.db', '~/proj/.env', '~/proj/.env.local', '/etc/hosts', '~/Desktop/outside/hosts', `~/${path.relative(home, '/etc/hosts')}`]) {
    assert.throws(() => open(t), /off limits/, t);
  }
  assert.throws(() => open('~/Desktop/missing.pdf'), /Not found/);
  for (const t of ['file:///etc/hosts', 'ssh://host', '-g', '--args', 'a/b', 'x-apple.systempreferences:com.apple.preference.security', 'javascript:alert(1)']) assert.throws(() => open(t), /target must be/, t);
  assert.throws(() => open('~/Desktop/report.pdf', 'Terminal'), /only be given together with a web address/);
  assert.throws(() => open('https://example.com', '/Applications/Evil.app'), /plain app name/);
  assert.throws(() => open('https://example.com', '-n'), /plain app name/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Codex limits are read from the last rate-limit note in its session log', async () => {
  const { codexLimitsIn } = await import('../src/usage.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-codex-'));
  const f = path.join(dir, 'rollout-test.jsonl');
  const soon = Math.floor(Date.now() / 1000) + 3600, past = Math.floor(Date.now() / 1000) - 60;
  const note = (ts, primary, secondary = null) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary, secondary, plan_type: 'plus' } } });
  fs.writeFileSync(f, [
    note('2026-01-01T00:00:00Z', { used_percent: 3, window_minutes: 300, resets_at: soon }),
    '{"type":"response_item","payload":{"type":"message"}}', 'not json',
    note('2026-01-02T00:00:00Z', { used_percent: 41.6, window_minutes: 300, resets_at: soon }, { used_percent: 12, window_minutes: 10080, resets_at: past }),
  ].join('\n') + '\n');
  const l = codexLimitsIn(f);
  assert.equal(l.at, '2026-01-02T00:00:00Z'); assert.equal(l.plan, 'plus');
  assert.deepEqual(l.windows.map((w) => [w.label, w.used]), [['5-hour limit', 42], ['Weekly limit', null]]); // the weekly window has already reset
  fs.writeFileSync(f, '{"type":"session_meta"}\n');
  assert.equal(codexLimitsIn(f), null);
  assert.equal(codexLimitsIn(path.join(dir, 'missing.jsonl')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('screenshot: a chat may only photograph its own site, its own dev server, or (This Mac, allowed to act) a web page', async () => {
  const { shotUrl } = await import('../src/ai/screenshot.js');
  const live = { domain: 'shop.example.com', hostname: 'ssh.example.com' }, macOnly = { domain: 'myapp', hostname: null };
  const server = { workspace: 'server', access: 'ask', approved_phases: [] }, mac = { workspace: 'mac', access: 'ask', approved_phases: [] };
  assert.equal(shotUrl(server, live, {}), 'https://shop.example.com/');
  assert.equal(shotUrl({ ...server, access: 'read' }, live, { path: '/shop/?p=2' }), 'https://shop.example.com/shop/?p=2'); // looking is fine in Read only
  assert.equal(shotUrl(mac, macOnly, { path: '/about', local_port: 3000 }), 'http://localhost:3000/about');
  assert.equal(shotUrl(mac, live, { path: '/' }), 'https://shop.example.com/');
  assert.throws(() => shotUrl(mac, macOnly, { path: '/' }), /Give local_port/);
  assert.throws(() => shotUrl(server, live, { local_port: 3000 }), /only for chats on the Mac copy/);
  assert.throws(() => shotUrl(mac, macOnly, { local_port: Number(process.env.PORT || 4517) }), /MuktoOS itself/);
  for (const p of ['//evil.example/x', 'https://evil.example/', '/a b', '/\\evil.example', 'shop']) assert.throws(() => shotUrl(server, live, { path: p }), /path must/, p);
  assert.throws(() => shotUrl(server, live, { url: 'https://evil.example/' }), /only for "This Mac" chats/);

  const pc = (access, approved = []) => ({ workspace: 'computer', access, approved_phases: approved });
  assert.throws(() => shotUrl(pc('ask'), {}, { url: 'https://example.com/' }), /Not approved yet/); // no page loads while it may only look
  assert.throws(() => shotUrl(pc('read'), {}, { url: 'https://example.com/' }), /read-only/);
  assert.equal(shotUrl(pc('ask', [1]), {}, { url: 'https://example.com/a' }), 'https://example.com/a');
  assert.equal(shotUrl(pc('full'), {}, { url: 'http://localhost:3000/' }), 'http://localhost:3000/');
  for (const u of ['file:///etc/hosts', 'javascript:alert(1)', 'example.com', '']) assert.throws(() => shotUrl(pc('full'), {}, { url: u }), /web address|http and https/, u);
  assert.throws(() => shotUrl(pc('full'), {}, { url: `http://127.0.0.1:${process.env.PORT || 4517}/` }), /MuktoOS itself/);
});

test('screenshot: the Mac screen only in a "This Mac" chat that may act; copies land in the screenshots folder', async () => {
  const { shotTarget, keepCopy } = await import('../src/ai/screenshot.js');
  const live = { domain: 'shop.example.com', hostname: 'ssh.example.com' };
  const pc = (access, approved = []) => ({ workspace: 'computer', access, approved_phases: approved });
  assert.deepEqual(shotTarget(pc('full'), {}, { screen: true }), { screen: true });
  assert.deepEqual(shotTarget(pc('ask', [1]), {}, { screen: true }), { screen: true });
  assert.throws(() => shotTarget(pc('ask'), {}, { screen: true }), /Not approved yet/);
  assert.throws(() => shotTarget(pc('read', [1]), {}, { screen: true }), /read-only/);
  for (const workspace of ['server', 'mac']) assert.throws(() => shotTarget({ workspace, access: 'full', approved_phases: [1] }, live, { screen: true }), /only for "This Mac" chats/);
  assert.deepEqual(shotTarget({ workspace: 'server', access: 'ask', approved_phases: [] }, live, { path: '/x' }), { url: 'https://shop.example.com/x' });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-shots-'));
  const src = path.join(root, 'in.png');
  fs.writeFileSync(src, 'png');
  const a = keepCopy(src, 'shop.example.com', 'desktop', root), b = keepCopy(src, 'shop.example.com', 'desktop', root);
  assert.equal(path.dirname(a), path.join(root, 'shop.example.com'));
  assert.match(path.basename(a), /^\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d desktop\.png$/);
  assert.notEqual(a, b); assert.ok(fs.existsSync(a) && fs.existsSync(b)); // a second one in the same second does not overwrite
  // a hostile project name cannot leave the screenshots folder
  for (const name of ['../../etc', '..', '/abs/path', '', null]) {
    const to = keepCopy(src, name, 'phone', root);
    assert.ok(to && path.dirname(path.dirname(to)) === root, String(name));
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('read-only guard sees through wrappers (sudo -n, env X=1, xargs -I {}) and paths', () => {
  for (const c of ['sudo -n rm -rf /tmp/x', 'env A=1 rm x', 'ls | xargs -I {} rm {}', 'nice -n 10 rm x', 'timeout -s KILL 5 rm x', 'sudo -u www-data bash',
    'command rm x', '/bin/rm x', 'A=1 B=2 mv a b', 'ls 2>&1; rm x', 'su - root', 'sudo -n reboot']) assert.notEqual(readOnlyViolation(c), null, c);
  for (const c of ['sudo -n true', 'sudo nginx -t 2>&1', 'timeout 5 curl -sI https://example.com', 'cat a 2>/dev/null | grep b', 'env | sort']) assert.equal(readOnlyViolation(c), null, c);
});

test('read-only guard: server admin tools pass only in their looking form', () => {
  for (const c of ['systemctl status nginx --no-pager -n 50', 'sudo -n systemctl is-active mysql', 'systemctl list-units --state=failed', 'service nginx status', 'crontab -l',
    'journalctl -u nginx -n 100 --no-pager', 'docker ps -a', 'sudo -n docker logs --tail 100 web', 'docker compose -f /srv/app/docker-compose.yml ps', 'docker inspect web',
    'docker stats --no-stream', 'docker system df', 'docker-compose ps', 'nginx -t', 'ufw status verbose', 'sudo iptables -L -n -v', 'apt list --upgradable', 'dpkg -l',
    'pm2 list', 'certbot certificates', 'sysctl vm.swappiness', 'ip -br addr', 'mount', 'swapon --show', 'df -h', 'free -m', 'ss -tlnp', 'kubectl get pods -A',
    'fail2ban-client status sshd', 'supervisorctl status']) assert.equal(readOnlyViolation(c), null, c);
  for (const c of ['sudo -n systemctl restart nginx', 'systemctl reload nginx', 'service nginx restart', 'crontab -r', 'crontab -e', 'journalctl --vacuum-size=100M',
    'docker rm -f web', 'docker exec web sh', 'docker compose -f a.yml up -d', 'docker compose down', 'docker system prune -af', 'docker-compose restart', '/usr/bin/docker stop web',
    'docker compose config -o out.yml', 'nginx -s reload', 'ufw allow 22', 'iptables -F', 'iptables -A INPUT -j DROP', 'apt install htop', 'sudo apt upgrade -y', 'dpkg -i x.deb',
    'pm2 restart all', 'certbot renew', 'sysctl -w vm.swappiness=10', 'ip link set eth0 down', 'mount /dev/sdb1 /mnt', 'kubectl delete pod x', 'passwd root',
    'fail2ban-client set sshd unbanip 1.2.3.4', 'supervisorctl restart all']) assert.notEqual(readOnlyViolation(c), null, c);
});

test('secrets on a server are off limits in every command: .env files, private keys, password hashes', async () => {
  const { secretViolation } = await import('../src/ai/tools.js');
  for (const c of ['cat .env', 'cat /srv/app/.env', 'grep KEY ./.env.production', "head -3 '.env'", 'sudo -n cat /etc/shadow', 'cat ~/.ssh/id_ed25519', 'cat /root/.ssh/id_rsa',
    'cat /etc/letsencrypt/live/x/privkey.pem', 'ls /etc/ssl/private']) assert.notEqual(secretViolation(c), null, c);
  for (const c of ['grep -rn "process.env" /srv/app/src | head', 'cat ~/.ssh/id_ed25519.pub', 'cat ~/.ssh/authorized_keys', 'printenv PATH', 'cat /etc/nginx/nginx.conf',
    'ls /etc/letsencrypt/live']) assert.equal(secretViolation(c), null, c);
});

test('Server chats: only the server tools, write tools gone in Read only, and the stand-in project is the server at /', async () => {
  const { HOST_TOOLS, chatTools, hostSite, hostPrompt, hostAccessRules } = await import('../src/ai/host.js');
  const { toolArgs } = await import('../src/ai/engines/claude.js');
  const { codexPolicy } = await import('../src/ai/engines/codex.js');
  const { agySettings } = await import('../src/ai/engines/agy-settings.js');
  const { TOOL_NAMES, mcpToolName } = await import('../src/ai/tool-defs.js');
  const session = { workspace: 'host', approved_phases: [], access: 'ask', engine: 'claude', host: { hostname: '203.0.113.5', username: 'deploy', port: 22, name: 'Test VPS' } };
  const site = hostSite(session);
  assert.deepEqual([site.domain, site.hostname, site.username, site.port, site.wp_path, site.id], ['Test VPS', '203.0.113.5', 'deploy', 22, '/', null]);
  assert.equal(hostSite({ host: { hostname: 'h', username: 'u', port: 22, name: null } }).domain, 'h');
  assert.deepEqual(chatTools(session), HOST_TOOLS);
  assert.deepEqual(chatTools({ workspace: 'server' }), TOOL_NAMES);
  for (const n of ['site_info', 'http_get', 'pagespeed', 'backup_database', 'clear_caches', 'screenshot', 'suggest_command', 'open_on_mac']) assert.ok(!HOST_TOOLS.includes(n), n);

  // Claude: only the server tools are allowed, the project tools are denied, and no tool of its own that touches the Mac.
  const args = toolArgs(session, site);
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools')), denied = args.slice(args.indexOf('--disallowedTools') + 1);
  for (const n of HOST_TOOLS) assert.ok(allowed.includes(mcpToolName(n)), n);
  for (const n of ['site_info', 'pagespeed', 'screenshot', 'clear_caches']) { assert.ok(!allowed.includes(mcpToolName(n)), n); assert.ok(denied.includes(mcpToolName(n)), n); }
  for (const n of ['Bash', 'Edit', 'Write', 'Read']) assert.ok(denied.includes(n), n);
  const ro = toolArgs({ ...session, access: 'read' }, site);
  const roAllowed = ro.slice(ro.indexOf('--allowedTools') + 1, ro.indexOf('--disallowedTools'));
  assert.ok(roAllowed.includes(mcpToolName('ssh_read')));
  for (const n of ['ssh_write', 'edit_file', 'write_file', 'backup_files']) assert.ok(!roAllowed.includes(mcpToolName(n)), n);

  // Codex: no shell, no network, only the server tools. Gemini: the same list, the rest denied.
  const cx = codexPolicy(session, site);
  assert.deepEqual(cx.tools, HOST_TOOLS);
  assert.equal(cx.shell, false);
  assert.equal(cx.network, false);
  const agy = agySettings(session, site).permissions;
  assert.ok(agy.allow.includes('mcp(muktoos/ssh_read)') && agy.deny.includes('mcp(muktoos/pagespeed)') && agy.deny.includes('command(*)'));
  assert.ok(agySettings({ ...session, access: 'read' }, site).permissions.deny.includes('mcp(muktoos/ssh_write)'));

  const prompt = hostPrompt(session, site);
  assert.match(prompt, /propose_plan/);
  assert.match(prompt, /deploy@203\.0\.113\.5/);
  assert.match(hostAccessRules({ ...session, access: 'read' }), /READ ONLY/);
  assert.match(hostAccessRules({ ...session, access: 'full' }), /FULL/);
});
