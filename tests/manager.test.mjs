import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import {
  Manager, options, failure, parseDeviceCode, parsePairing, projectPath, isNewer, diagnostics,
} from '../codex_manager/manager.mjs';
import { createService } from '../codex_manager/server.mjs';

async function isolated(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-manager-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('validates native options and defaults to updates and recovery', () => {
  const settings = options({});
  assert.equal(settings.auto_cli_updates, true);
  assert.equal(settings.auto_daemon_recovery, true);
  assert.equal(settings.shared_storage, false);
  const exposed = new Manager('/data/private', options({ expose_projects: true }));
  assert.equal(exposed.workspace, '/config/workspaces/projects');
  assert.equal(exposed.codexHome, '/data/private/home/.codex');
  assert.throws(() => options({ workspace_directory: '../home' }));
  assert.throws(() => options({ version_pin: 'latest; arbitrary' }));
  assert.throws(() => options({ health_check_interval: 0 }));
  assert.equal(options({ version_pin: '0.177.1', remote_control_startup: false })
    .remote_control_startup, false);
  assert.ok(isNewer('0.177.10', '0.177.2'));
  assert.ok(!isNewer('0.177.2', '0.177.10'));
  assert.ok(!isNewer('0.177.2', '0.177.2'));
});

test('diagnostics classify failures and suppress upstream content', async t => {
  assert.match(failure({ signal: 'SIGILL' }), /CPU instruction/);
  assert.match(failure({ stderr: 'getrandom failed: arbitrary-private-text' }), /Kernel randomness/);
  assert.doesNotMatch(failure({ stderr: 'getrandom failed: arbitrary-private-text' }), /arbitrary-private-text/);
  assert.match(failure({ stderr: 'GLIBC_2.39 not found' }), /Binary compatibility/);
  assert.match(failure({ code: 'ENOSPC' }), /Storage is full/);
  const result = await diagnostics(await isolated(t));
  assert.ok(result.architecture);
  assert.ok(result.kernel);
  assert.ok(result.storageTotal > 0);
  assert.ok(['ready', 'not initialized', 'unavailable'].includes(result.kernelRng));
});

test('device and pairing parsers isolate one-time codes and reject unexpected formats', () => {
  const prompt = '1. Open this link\n   \x1b[34mhttps://auth.openai.com/codex/device\x1b[0m\n\n' +
    '2. Enter this one-time code (expires in 15 minutes)\n   \x1b[34mTEST-CODE\x1b[0m\n';
  assert.equal(parseDeviceCode(prompt), 'TEST-CODE');
  assert.equal(parseDeviceCode(prompt.replace('auth.openai.com', 'example.test')), null);
  assert.deepEqual(parsePairing(JSON.stringify({
    manualPairingCode: 'TEST-CODE', pairingCode: 'never-returned', expiresAt: 1900000000,
  })), { code: 'TEST-CODE', expiresAt: 1900000000 });
  assert.throws(() => parsePairing('{"manualPairingCode":"<script>","expiresAt":1}'));
});

test('failed activation retains the working CLI and recoverable storage', async t => {
  const root = await isolated(t);
  const manager = new Manager(root, options({}), '/unused/bundled');
  manager.state.cli = '0.177.1';
  const candidate = manager.candidate('0.178.0');
  await fs.mkdir(candidate, { recursive: true });
  manager.installPackage = async () => {};
  manager.validate = async () => { throw Object.assign(new Error('bad package'), { signal: 'SIGILL' }); };
  await assert.rejects(manager.install('0.178.0'), { signal: 'SIGILL' });
  assert.equal(manager.state.cli, '0.177.1');
  assert.equal(manager.prefix, '/unused/bundled');
  await assert.rejects(fs.stat(path.join(root, 'active-version')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.join(root, 'cli')), ['0.178.0']);
  manager.validate = async (prefix, version) => {
    assert.equal(prefix, candidate);
    assert.equal(version, '0.178.0');
  };
  await manager.install('0.178.0');
  assert.equal(await fs.readFile(path.join(root, 'active-version'), 'utf8'), '0.178.0');
});

test('daemon health loop honors authentication, start preference, backoff, and recovery setting', async t => {
  const manager = new Manager(await isolated(t), options({}));
  let launches = 0;
  manager.auth = async () => {};
  manager.daemonStatus = async () => { manager.state.health = 'Unavailable'; };
  manager.start = async () => { launches++; throw { signal: 'SIGILL' }; };
  await manager.tick();
  assert.equal(launches, 0);
  manager.state.auth = 'ChatGPT';
  manager.attempted = true;
  await manager.tick();
  assert.equal(launches, 1);
  assert.match(manager.events[0].detail, /CPU instruction/);
  await manager.tick();
  assert.equal(launches, 1);
  manager.attemptAfter = 0;
  await manager.tick();
  assert.equal(launches, 2);
  manager.settings.auto_daemon_recovery = false;
  manager.attemptAfter = 0;
  await manager.tick();
  assert.equal(launches, 2);
  manager.attempted = false;
  manager.desired = false;
  await manager.tick();
  assert.equal(launches, 2);
});

async function serving(t, accepted, settings = {}) {
  const manager = new Manager(await isolated(t), options(settings));
  await fs.mkdir(manager.workspace, { recursive: true });
  const service = createService(manager, () => accepted);
  await new Promise(resolve => service.server.listen(0, resolve));
  t.after(() => new Promise(resolve => service.server.close(resolve)));
  const base = 'http://localhost:' + service.server.address().port;
  const user = 'test-administrator';
  async function request(route, { method = 'GET', as = user, csrf, data, extra } = {}) {
    return fetch(base + route, { method, headers: {
      ...(as ? { 'X-Remote-User-Id': as, 'X-Remote-User-Groups': 'system-admin' } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(csrf ? { 'X-Codex-CSRF': csrf } : {}), ...extra,
    }, body: data === undefined ? undefined : JSON.stringify(data) });
  }
  return { request, manager };
}

test('direct peers cannot reach ingress API even with forged identity', async t => {
  const { request } = await serving(t, false);
  assert.equal((await request('/health')).status, 204);
  assert.equal((await request('/api/status')).status, 403);
});

test('ingress identity, request verification, and project paths are enforced', async t => {
  const { request, manager } = await serving(t, true);
  assert.equal((await request('/api/status', { as: null })).status, 403);
  assert.equal((await request('/api/status', { extra: { 'X-Remote-User-Groups': 'system-users' } })).status, 403);
  const qr = await request('/device-sign-in.png');
  assert.equal(qr.status, 200);
  assert.equal(qr.headers.get('content-type'), 'image/png');
  assert.match(qr.headers.get('content-security-policy'), /img-src 'self'/);
  assert.equal((await request('/device-sign-in.png', { as: null })).status, 403);
  const status = await request('/api/status');
  assert.equal(status.headers.get('cache-control'), 'no-store');
  const { csrf } = await status.json();
  const post = (data, extra = {}) => request('/api/projects', { method: 'POST', csrf, data, ...extra });
  assert.equal((await post({ action: 'create', name: 'safe' }, { csrf: null })).status, 403);
  assert.equal((await post({ action: 'create', name: 'safe' }, { as: 'another-user' })).status, 403);
  assert.equal((await post({ action: 'create', name: 'safe' }, { extra: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await post({ action: 'create', name: '../escape' })).status, 400);
  assert.equal((await post({ action: 'create', name: 'safe' })).status, 200);
  await fs.symlink(manager.root, path.join(manager.workspace, 'jump'));
  await assert.rejects(projectPath(manager.workspace, 'jump'));
  assert.deepEqual((await (await post({})).json()).projects, ['safe']);
  await fs.writeFile(path.join(manager.workspace, 'safe', 'README.md'), 'test');
  assert.equal((await post({ action: 'delete', name: 'safe' })).status, 409);
  assert.deepEqual((await (await post({ action: 'browse', name: 'safe' })).json()).entries,
    [{ name: 'README.md', type: 'File' }]);
  assert.equal((await post({ action: 'rename', name: 'safe', newName: 'renamed' })).status, 200);
  assert.equal((await post({ action: 'create', name: 'empty' })).status, 200);
  assert.equal((await post({ action: 'delete', name: 'empty' })).status, 200);
});

test('terminal transports PTY input and output and enforces session ownership', async t => {
  const { request, manager } = await serving(t, true);
  const launcher = path.join(manager.root, 'node_modules/@openai/codex/bin/codex.js');
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, "process.stdout.write('PTY ready\\n'); process.stdin.on('data', chunk => process.stdout.write(chunk));\n");
  manager.prefix = manager.root;
  const { csrf } = await (await request('/api/status')).json();
  for (const [mode, status] of [['shell', 403], ['other', 400]]) {
    const response = await request('/api/terminal/open', { method: 'POST', csrf, data: { mode } });
    assert.equal(response.status, status);
  }
  const open = await request('/api/terminal/open', { method: 'POST', csrf, data: {} });
  assert.equal(open.status, 201);
  const { id } = await open.json();
  const call = (data, extra) => request('/api/terminal', {
    method: 'POST', csrf, data: { id, ...data }, ...extra,
  });
  try {
    const other = await (await request('/api/status', { as: 'other-admin' })).json();
    assert.equal((await call({}, { as: 'other-admin', csrf: other.csrf })).status, 404);
    assert.equal((await call({ cols: 72, rows: 18 })).status, 200);
    assert.equal((await call({ cols: -1, rows: 18 })).status, 400);
    assert.equal((await call({ input: 'test message\n' })).status, 200);
    let output = '';
    for (let n = 0; n < 40 && !output.includes('test message'); n++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const response = await (await call({})).json();
      output += Buffer.from(response.output, 'base64').toString();
    }
    assert.match(output, /test message/);
  } finally {
    await call({ close: true });
  }
  assert.equal((await call({})).status, 404);
});

test('opt-in Bash terminal executes commands in the selected project', async t => {
  const { request, manager } = await serving(t, true, { shell_access: true });
  const project = path.join(manager.workspace, 'shell-project');
  await fs.mkdir(project);
  const status = await (await request('/api/status')).json();
  assert.equal(status.shellAccess, true);
  const post = (route, data) => request(route, { method: 'POST', csrf: status.csrf, data });
  const open = await post('/api/terminal/open', { mode: 'shell', project: 'shell-project' });
  assert.equal(open.status, 201);
  const { id } = await open.json();
  try {
    const send = await post('/api/terminal', { id, input: 'pwd > location.txt\n' });
    assert.equal(send.status, 200);
    let cwd;
    for (let attempt = 0; attempt < 20 && !cwd; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      cwd = await fs.readFile(path.join(project, 'location.txt'), 'utf8').catch(() => '');
    }
    assert.equal(cwd.trim(), project);
  } finally {
    await post('/api/terminal', { id, close: true });
  }
});
