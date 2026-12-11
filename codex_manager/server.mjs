import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Manager, options, diagnostics, failure, projectPath, parsePairing } from './manager.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/xterm.js', ['xterm.js', 'text/javascript']],
  ['/device-sign-in.png', ['device-sign-in.png', 'image/png']],
  ['/xterm.css', ['xterm.css', 'text/css']],
]);
const protections = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
};

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function bad(message, status = 400) {
  return Object.assign(new Error(message), { publicStatus: status });
}

async function body(req) {
  if (req.headers['content-type'] !== 'application/json') throw bad('Expected JSON.', 415);
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw bad('Request body is too large.', 413);
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw bad('Invalid JSON.');
}

export function createService(manager, trustedPeer) {
  const key = randomBytes(32);
  const terminals = new Map();
  let busy = null;
  let diagnostic = null;
  let updating = false;
  let loginOwner = null;

  const tokenFor = user => createHmac('sha256', key).update(user).digest('hex');
  function verify(req, user) {
    const supplied = req.headers['x-codex-csrf'];
    return typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
      timingSafeEqual(Buffer.from(supplied), Buffer.from(tokenFor(user))) &&
      (!req.headers['sec-fetch-site'] || req.headers['sec-fetch-site'] === 'same-origin');
  }

  function queue(label, action) {
    if (busy) throw bad('Another operation is running. Try again shortly.', 409);
    busy = label;
    return manager.serialize(action).finally(() => { busy = null; });
  }

  async function update(install = true) {
    if (updating) return;
    updating = true;
    try {
      const latest = await manager.checkRelease();
      if (install) await manager.install(manager.settings.version_pin || latest);
    } finally {
      updating = false;
    }
  }

  let lastAttemptedUpdate = 0;
  async function background() {
    await manager.tick();
    const needsPinnedVersion = manager.settings.version_pin &&
      manager.settings.version_pin !== manager.state.cli;
    if (Date.now() - lastAttemptedUpdate < 6 * 3600000) return;
    lastAttemptedUpdate = Date.now();
    await update(manager.settings.auto_cli_updates || needsPinnedVersion)
      .catch(error => manager.record('error', 'Automatic version check', failure(error)));
  }

  function removeTerminal(id) {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminals.delete(id);
    terminal.child.stdin.end();
    terminal.child.kill('SIGTERM');
    const timer = setTimeout(() => terminal.child.kill('SIGKILL'), 2000);
    timer.unref();
  }

  async function openTerminal(user, name, mode = 'codex') {
    if (mode !== 'codex' && mode !== 'shell') throw bad('Invalid terminal mode.');
    if (mode === 'shell' && !manager.settings.shell_access) throw bad('Shell access is disabled.', 403);
    const project = name ? await projectPath(manager.workspace, name) : manager.workspace;
    if (terminals.size >= 4) throw bad('The terminal limit has been reached.', 409);
    const cli = path.join(manager.prefix, 'node_modules/@openai/codex/bin/codex.js');
    const env = {
      ...manager.env,
      PATH: path.join(manager.prefix, 'node_modules/.bin') + ':' + manager.env.PATH,
    };
    const command = mode === 'shell'
      ? ['/bin/bash', '--noprofile', '--norc', '-i']
      : [process.execPath, cli];
    const child = spawn('/usr/bin/python3', [path.join(here, 'terminal.py'), project, ...command],
      { env, cwd: here, stdio: ['pipe', 'pipe', 'ignore'] });
    const id = randomUUID();
    const terminal = { child, user, output: Buffer.alloc(0), last: Date.now(), born: Date.now(), closed: false };
    terminals.set(id, terminal);
    child.stdout.on('data', chunk => {
      terminal.output = Buffer.concat([terminal.output, chunk]).subarray(-256 * 1024);
    });
    child.on('error', () => { terminal.closed = true; });
    child.stdin.on('error', () => { terminal.closed = true; });
    child.on('close', () => { terminal.closed = true; });
    return { id };
  }

  async function terminalAction(user, id, data) {
    const terminal = terminals.get(id);
    if (!terminal || terminal.user !== user) throw bad('Terminal session expired.', 404);
    terminal.last = Date.now();
    if (data.close === true) {
      removeTerminal(id);
      return { closed: true };
    }
    if (!terminal.closed && (data.input !== undefined || data.cols !== undefined)) {
      if (terminal.child.stdin.writableLength > 32768) throw bad('Terminal input is busy.', 429);
      let packet;
      if (typeof data.input === 'string' && data.input.length <= 4096) {
        packet = { input: Buffer.from(data.input).toString('base64') };
      } else if (Number.isInteger(data.cols) && Number.isInteger(data.rows) &&
          data.cols >= 10 && data.cols <= 500 && data.rows >= 3 && data.rows <= 250) {
        packet = { cols: data.cols, rows: data.rows };
      } else {
        throw bad('Invalid terminal input.');
      }
      terminal.child.stdin.write(JSON.stringify(packet) + '\n');
    }
    const output = terminal.output.toString('base64');
    terminal.output = Buffer.alloc(0);
    if (terminal.closed) removeTerminal(id);
    return { output, closed: terminal.closed };
  }

  async function listProjects() {
    const dir = await fs.opendir(manager.workspace);
    const projects = [];
    for await (const entry of dir) {
      if (entry.isDirectory() && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(entry.name)) {
        projects.push(entry.name);
        if (projects.length === 250) break;
      }
    }
    return projects.sort();
  }

  async function projectAction(data) {
    const { name, newName } = data;
    const newDirectory = value => {
      if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)) {
        throw bad('Use 1–64 letters, digits, dots, dashes or underscores, starting with a letter or digit.');
      }
      return path.join(manager.workspace, value);
    };
    if (data.action === 'create') {
      await fs.mkdir(newDirectory(name), { mode: 0o700 });
    } else {
      newDirectory(name);
      const from = await projectPath(manager.workspace, name);
      if (data.action === 'delete') await fs.rmdir(from);
      else if (data.action === 'rename') {
        const to = newDirectory(newName);
        // Reserve the new name so an existing empty directory is never replaced.
        await fs.mkdir(to, { mode: 0o700 });
        try { await fs.rename(from, to); } catch (error) {
          await fs.rmdir(to);
          throw error;
        }
      } else if (data.action === 'browse') {
        const handle = await fs.open(from, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const dir = await fs.opendir('/proc/self/fd/' + handle.fd);
          const entries = [];
          for await (const entry of dir) {
            entries.push({ name: entry.name, type: entry.isDirectory() ? 'Directory' :
              entry.isSymbolicLink() ? 'Link' : 'File' });
            if (entries.length === 250) break;
          }
          return { entries };
        } finally {
          await handle.close();
        }
      } else throw bad('Unknown project operation.');
    }
    return { projects: await listProjects() };
  }

  const server = http.createServer({ requestTimeout: 20000, headersTimeout: 10000, maxHeaderSize: 16384 },
    async (req, res) => {
      for (const [name, value] of Object.entries(protections)) res.setHeader(name, value);
      try {
        const route = req.url.split('?')[0];
        if (route === '/health' && req.method === 'GET') {
          res.writeHead(204);
          return res.end();
        }
        if (!trustedPeer(req.socket.remoteAddress)) return json(res, 403, { error: 'Use Home Assistant ingress.' });
        if (req.headers['sec-fetch-site'] === 'cross-site') throw bad('Cross-site request denied.', 403);
        // Supervisor enforces panel_admin and replaces these headers on every request.
        const user = req.headers['x-remote-user-id'];
        const groups = req.headers['x-remote-user-groups'];
        if (typeof user !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(user) ||
            !groups?.split(',').map(group => group.trim()).includes('system-admin')) {
          throw bad('A Home Assistant administrator ingress session is required.', 403);
        }
        const asset = assets.get(route);
        if (asset && req.method === 'GET') {
          const content = await fs.readFile(path.join(here, 'web', asset[0]));
          res.writeHead(200, { 'Content-Type': asset[1].startsWith('text/') ? asset[1] + '; charset=utf-8' : asset[1] });
          return res.end(content);
        }
        if (req.method === 'GET' && route === '/api/status') {
          return json(res, 200, {
            ...manager.state, busy, csrf: tokenFor(user), desired: manager.desired,
            events: manager.events.slice(0, 24), diagnostic,
            pin: manager.settings.version_pin, shared: manager.settings.shared_storage,
            workspace: manager.workspace, shellAccess: manager.settings.shell_access,
          });
        }
        if (req.method !== 'POST') return json(res, 404, { error: 'Unknown route.' });
        if (!verify(req, user)) throw bad('Invalid request verification. Reload the dashboard.', 403);
        const data = await body(req);
        switch (route) {
          case '/api/login-code':
            return json(res, 200, { code: loginOwner === user ? manager.loginCode || null : null });
          case '/api/logs':
            res.setHeader('Content-Disposition', 'attachment; filename="codex-manager-log.json"');
            return json(res, 200, manager.events);
          case '/api/projects':
            return json(res, 200, data.action ? await projectAction(data) : { projects: await listProjects() });
          case '/api/terminal/open':
            return json(res, 201, await openTerminal(user, data.project, data.mode));
          case '/api/terminal':
            return json(res, 200, await terminalAction(user, data.id, data));
          case '/api/action': {
            const actions = new Map([
              ['signin', () => {
                if (!manager.login) {
                  loginOwner = user;
                  manager.signIn();
                }
              }],
              ['signout', async () => {
                for (const id of terminals.keys()) removeTerminal(id);
                await manager.signOut();
              }],
              ['start', () => manager.start()],
              ['stop', () => manager.stop()],
              ['restart', async () => { await manager.stop(); await manager.start(); }],
              ['check', async () => {
                const version = await manager.checkRelease();
                await manager.record('info', 'Update check', 'Latest npm CLI is ' + version + '.');
              }],
              ['install', update],
              ['daemon-update', async () => {
                const { stdout } = await manager.command(['app-server', 'daemon', 'update'], { timeout: 180000 });
                const result = JSON.parse(stdout);
                if (!['updated', 'noUpdate', 'unsupported'].includes(result.status)) {
                  throw new Error('Incompatible daemon update response.');
                }
                await manager.daemonStatus();
                await manager.record(result.status === 'unsupported' ? 'error' : 'info', 'Managed daemon update',
                  { updated: 'Upstream installed a daemon update.', noUpdate: 'The managed daemon is current.',
                    unsupported: 'The upstream updater is unavailable for this installation.' }[result.status]);
              }],
              ['diagnostics', async () => { diagnostic = await diagnostics(manager.workspace); }],
            ]);
            if (data.action === 'pair') {
              if (manager.state.remote !== 'connected') throw bad('Wait for remote control to connect.', 409);
              const result = await queue('Pairing', async () => {
                const { stdout } = await manager.command(['remote-control', 'pair', '--json'], { timeout: 20000 });
                return parsePairing(stdout);
              });
              return json(res, 200, result);
            }
            const action = actions.get(data.action);
            if (!action) throw bad('Unknown operation.');
            void queue(data.action, action).catch(error =>
              manager.record('error', 'Management action (' + data.action + ')', failure(error)))
              .catch(() => {});
            return json(res, 202, { accepted: true });
          }
          default:
            return json(res, 404, { error: 'Unknown route.' });
        }
      } catch (error) {
        const messages = {
          ENOTEMPTY: 'Only empty projects can be deleted.', ENOENT: 'The requested item does not exist.',
          EEXIST: 'A project with that name already exists.', ELOOP: 'Symbolic links are unavailable.',
        };
        if (!res.headersSent) json(res, error.publicStatus || (messages[error.code] ? 409 : 500),
          { error: error.publicStatus ? error.message : messages[error.code] || failure(error) });
      }
    });
  server.maxConnections = 64;

  return {
    server,
    start() {
      void diagnostics(manager.workspace).then(result => { diagnostic = result; }).catch(() => {});
      const run = async () => {
        try {
          if (!busy) await manager.serialize(background);
        } catch {
          // Keep the management UI available even if the data volume is unavailable.
        }
        if (server.listening) healthTimer = setTimeout(run, manager.settings.health_check_interval * 1000);
      };
      let healthTimer = setTimeout(run, 100);
      const prune = setInterval(() => {
        for (const [id, term] of terminals) {
          if (Date.now() - term.last > 120000 || Date.now() - term.born > 6 * 3600000) removeTerminal(id);
        }
      }, 30000);
      server.on('close', () => {
        clearTimeout(healthTimer);
        clearInterval(prune);
        for (const id of terminals.keys()) removeTerminal(id);
      });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const manager = new Manager('/data/private', options(JSON.parse(process.argv[2] || '{}')));
  await manager.init();
  let peers = new Set();
  async function refreshPeers() {
    try {
      peers = new Set((await lookup('supervisor', { all: true })).map(peer => peer.address));
    } catch {
      peers = new Set();
    }
  }
  await refreshPeers();
  const refresh = setInterval(refreshPeers, 60000);
  refresh.unref();
  const service = createService(manager, address => peers.has(address?.replace(/^::ffff:/, '')));
  service.server.listen(8099, () => service.start());
  process.on('SIGTERM', () => {
    service.server.close();
    const timeout = setTimeout(() => process.exit(0), 7000);
    timeout.unref();
    void manager.serialize(async () => {
      // Retain the upstream remote-control preference for the next container boot.
      if (manager.login) manager.login.kill('SIGKILL');
      if (manager.state.health === 'Healthy') {
        await manager.command(['remote-control', 'stop', '--json'], { timeout: 6000 }).catch(() => {});
      }
      process.exit(0);
    });
  });
}
