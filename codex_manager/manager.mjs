import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebSocket } from 'ws';

const exec = promisify(execFile);
const stable = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const codePattern = /^[A-Z0-9-]{4,20}$/i;
const component = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const remoteStates = new Set(['disabled', 'connecting', 'connected', 'errored']);
const cliScript = 'node_modules/@openai/codex/bin/codex.js';
const daemon = ['app-server', 'daemon'];
const remote = ['remote-control'];
const bundle = '/opt/codex-bundled';

function initialize() {
  return { id: 1, method: 'initialize', params: {
    clientInfo: { name: 'ha-codex-manager', version: '0.1.4' },
    capabilities: { experimentalApi: true },
  } };
}

export function options(input) {
  const defaults = {
    auto_cli_updates: true, auto_daemon_recovery: true, health_check_interval: 30,
    remote_control_startup: true, workspace_directory: 'projects', log_verbosity: 'info',
    shared_storage: false, expose_projects: false, shell_access: false, version_pin: '',
  };
  const result = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (typeof input[key] === typeof defaults[key]) result[key] = input[key];
  }
  if (!Number.isInteger(result.health_check_interval) ||
      result.health_check_interval < 10 || result.health_check_interval > 300) {
    throw new Error('Invalid health-check interval.');
  }
  if (!component.test(result.workspace_directory) ||
      (result.version_pin && !stable.test(result.version_pin)) ||
      !['error', 'info', 'debug'].includes(result.log_verbosity)) {
    throw new Error('Invalid workspace, version pin, or log verbosity.');
  }
  return result;
}

function managerError(message) {
  return Object.assign(new Error(message), { managerMessage: message });
}

export function isNewer(candidate, installed) {
  if (!installed) return true;
  const current = installed.split('.').map(Number);
  const latest = candidate.split('.').map(Number);
  const difference = latest.findIndex((value, index) => value !== current[index]);
  return difference !== -1 && latest[difference] > current[difference];
}

export function failure(error) {
  if (error.managerMessage) return error.managerMessage;
  const output = String(error.stderr || '').slice(-65536) + String(error.stdout || '').slice(-65536);
  if (error.signal === 'SIGILL' || error.code === 132 ||
      /SIGILL|illegal instruction|signal: 4|x86-64-v[234].*required/i.test(output)) {
    return 'Illegal CPU instruction. Keep the last working CLI, check the host CPU flags and VM CPU model, and report the release and architecture upstream.';
  }
  if (/getrandom|failed to (?:generate|obtain).*random|entropy|random device/i.test(output)) {
    return 'Kernel randomness failed. Check Home Assistant OS and kernel updates and, for a VM, enable a host-backed virtual RNG. Retry after the kernel RNG initializes.';
  }
  if (/GLIBC_[\d.]+.*not found|exec format error/i.test(output)) {
    return 'Binary compatibility check failed. Check the CPU architecture and the Debian runtime requirements for this release.';
  }
  if (error.code === 'ENOSPC' || /no space left|ENOSPC/i.test(output)) return 'Storage is full. Free space before retrying.';
  if (/device.code.*(?:not enabled|unsupported)|device code request failed with status (?:401|403)/i.test(output)) {
    return 'Device sign-in was rejected. Enable device-code authorization in ChatGPT security settings and check workspace policy.';
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONN|network|certificate|fetch failed/i.test(output + ' ' + error.cause?.code)) {
    return 'Network request failed. Check DNS, internet access, and TLS trust.';
  }
  if (error.killed || error.code === 'TIMEOUT') return 'Operation timed out. Check network access, CPU compatibility, and kernel randomness.';
  return 'Codex operation failed. Run diagnostics and retry. Upstream output was withheld to protect private data.';
}

export function parseDeviceCode(output) {
  const plain = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const match = plain.match(/^\s*https:\/\/auth\.openai\.com\/codex\/device\s*\n[\s\S]*?^\s*2\. Enter this one-time code[^\n]*\n[ \t]*([A-Z0-9-]{4,20})[ \t]*\r?$/mi);
  return match?.[1] ?? null;
}

export function parsePairing(output) {
  const { manualPairingCode, expiresAt } = JSON.parse(output);
  if (typeof manualPairingCode !== 'string' || !codePattern.test(manualPairingCode) ||
      !Number.isSafeInteger(expiresAt)) throw managerError('The experimental pairing response changed. Report the CLI and daemon versions.');
  return { code: manualPairingCode, expiresAt };
}

export async function diagnostics(directory) {
  const read = name => fs.readFile(name, 'utf8').catch(() => '');
  const [cpu, entropy, memory, fsInfo, cgroupLimit, cgroupUsed] = await Promise.all([
    read('/proc/cpuinfo'), read('/proc/sys/kernel/random/entropy_avail'), read('/proc/meminfo'),
    fs.statfs(directory), read('/sys/fs/cgroup/memory.max'), read('/sys/fs/cgroup/memory.current'),
  ]);
  const flagSets = [...cpu.matchAll(/^(?:flags|Features)\s*:\s*(.*)$/gm)]
    .map(match => new Set(match[1].split(/\s+/)));
  const flags = ['sse2', 'ssse3', 'sse4_1', 'sse4_2', 'popcnt', 'avx', 'avx2', 'bmi1',
    'bmi2', 'fma', 'asimd', 'aes', 'crc32'].filter(flag => flagSets.length &&
      flagSets.every(set => set.has(flag)));
  const available = memory.match(/^MemAvailable:\s+(\d+)/m);
  const rawEntropy = entropy.trim();
  const probe = await exec('/usr/bin/python3', ['-c', 'import os; os.getrandom(1, os.GRND_NONBLOCK)'],
    { timeout: 3000 }).then(() => 'ready', e => /BlockingIOError/.test(e.stderr) ? 'not initialized' : 'unavailable');
  return {
    architecture: os.arch(), kernel: os.release(), instructionFlags: flags,
    entropyBits: /^\d+$/.test(rawEntropy) ? Number(rawEntropy) : null, kernelRng: probe,
    memoryAvailable: available ? Number(available[1]) * 1024 : null, memoryTotal: os.totalmem(),
    memoryLimit: /^\d+$/.test(cgroupLimit.trim()) ? Number(cgroupLimit) : null,
    memoryUsed: /^\d+$/.test(cgroupUsed.trim()) ? Number(cgroupUsed) : null,
    storageAvailable: fsInfo.bavail * fsInfo.bsize, storageTotal: fsInfo.blocks * fsInfo.bsize,
  };
}

export async function projectPath(root, name) {
  if (typeof name !== 'string' || !component.test(name)) throw new Error('Invalid project name.');
  const candidate = path.join(root, name);
  const stats = await fs.lstat(candidate);
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('Project must be a real directory.');
  return candidate;
}

export class Manager {
  constructor(root, settings, bundled = bundle) {
    this.root = root;
    this.settings = settings;
    this.bundled = bundled;
    this.prefix = bundled;
    this.home = path.join(root, 'home');
    this.codexHome = path.join(this.home, '.codex');
    this.workspaceRoot = settings.expose_projects ? '/config/workspaces' : path.join(root, 'workspaces');
    this.workspace = path.join(this.workspaceRoot, settings.workspace_directory);
    this.state = { auth: 'unknown', remote: 'unknown', health: 'starting', cli: null,
      managed: null, running: null, latest: null, since: null, loginPending: false };
    this.env = {
      PATH: '/usr/local/bin:/usr/bin:/bin', HOME: this.home, CODEX_HOME: this.codexHome,
      LANG: 'C.UTF-8', TERM: 'xterm-256color',
    };
    this.events = [];
    this.desired = settings.remote_control_startup;
    this.attemptAfter = 0;
    this.failures = 0;
    this.attempted = false;
    this.tail = Promise.resolve();
  }

  async init() {
    for (const directory of [this.home, this.codexHome, this.workspaceRoot, this.workspace]) {
      const mode = this.settings.expose_projects && directory === this.workspace ? 0o755 : 0o700;
      await fs.mkdir(directory, { recursive: true, mode });
      const info = await fs.lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Expected a real workspace or data directory.');
    }
    try {
      this.events = JSON.parse(await fs.readFile(path.join(this.root, 'events.json'), 'utf8'));
      if (!Array.isArray(this.events)) this.events = [];
    } catch {
      this.events = [];
    }
    const active = await fs.readFile(path.join(this.root, 'active-version'), 'utf8').catch(() => '');
    const preferred = this.settings.version_pin || active.trim();
    if (stable.test(preferred)) {
      try {
        const candidate = this.candidate(preferred);
        await this.validate(candidate, preferred);
        this.prefix = candidate;
      } catch (error) {
        await this.record('error', 'CLI validation', failure(error));
      }
    }
    try {
      this.state.cli = await this.version(this.prefix);
      if (!this.desired) await this.command([...daemon, 'disable-remote-control'], { timeout: 10000 });
    } catch (error) {
      await this.record('error', 'Bundled CLI', failure(error));
    }
  }

  serialize(work) {
    const operation = this.tail.then(work);
    this.tail = operation.catch(() => {});
    return operation;
  }

  async record(level, event, detail) {
    if (this.settings.log_verbosity === 'error' && level !== 'error' &&
        !['CLI update', 'Managed daemon update', 'Daemon version change'].includes(event)) return;
    if (this.settings.log_verbosity !== 'debug' && level === 'debug') return;
    const previous = this.events[0];
    if (previous?.level === level && previous.event === event && previous.detail === detail &&
        Date.now() - Date.parse(previous.time) < 300000) return;
    this.events.unshift({ time: new Date().toISOString(), level, event, detail });
    this.events.length = Math.min(this.events.length, 150);
    await this.write('events.json', JSON.stringify(this.events));
  }

  async write(name, value) {
    const file = path.join(this.root, name);
    const temporary = file + '.' + crypto.randomUUID();
    try {
      await fs.writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  candidate(version) {
    if (!stable.test(version)) throw new Error('Invalid version.');
    return path.join(this.root, 'cli', version);
  }

  command(args, { prefix = this.prefix, env = this.env, timeout = 90000 } = {}) {
    return exec(process.execPath, [path.join(prefix, cliScript), ...args], {
      env, cwd: this.workspace, timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
    });
  }

  async version(prefix) {
    const { stdout } = await this.command(['--version'], { prefix, timeout: 10000 });
    const version = stdout.trim().match(/^codex-cli (\d+\.\d+\.\d+)$/)?.[1];
    if (!version || !stable.test(version)) throw new Error('Incompatible version output.');
    return version;
  }

  async validate(prefix, expected) {
    const actual = await this.version(prefix);
    if (expected !== actual) throw new Error('Unexpected package version.');
    const commands = [
      [['login', '--help'], ['--device-auth', 'status']],
      [[...remote, '--help'], ['--json', 'start', 'stop', 'pair']],
      [[...daemon, '--help'], ['version', 'update', 'disable-remote-control']],
    ];
    for (const [args, required] of commands) {
      const { stdout } = await this.command(args, { prefix, timeout: 10000 });
      if (required.some(word => !stdout.includes(word))) {
        throw managerError('The candidate CLI is missing a required command or option. Kept the active CLI.');
      }
    }
    const isolated = await fs.mkdtemp(path.join(this.root, 'cli-probe-'));
    try {
      await this.probeStdio(prefix, { ...this.env, HOME: isolated, CODEX_HOME: isolated });
    } finally {
      await fs.rm(isolated, { recursive: true, force: true });
    }
  }

  async checkRelease() {
    const response = await fetch('https://registry.npmjs.org/@openai%2fcodex/latest', {
      signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    if (!response.ok) throw managerError('The npm registry rejected the update check. Try again later.');
    const data = await response.json();
    if (data.name !== '@openai/codex' || typeof data.version !== 'string' ||
        !stable.test(data.version)) throw new Error('Unexpected npm metadata.');
    this.state.latest = data.version;
    return data.version;
  }

  installPackage(stage, version) {
    return exec('/usr/local/bin/npm', [
      'install', '--prefix', stage, '--registry=https://registry.npmjs.org',
      '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', '@openai/codex@' + version,
    ], { cwd: '/app', env: this.env, timeout: 180000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 });
  }

  async install(version) {
    const target = this.candidate(version);
    if (version === this.state.cli || (!this.settings.version_pin && !isNewer(version, this.state.cli))) {
      await this.record('debug', 'Update check', 'The installed npm CLI meets the selected version.');
      return;
    }
    const parent = path.dirname(target);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    try {
      await this.validate(target, version);
    } catch {
      const stage = await fs.mkdtemp(path.join(parent, 'staging-'));
      try {
        await this.installPackage(stage, version);
        await this.validate(stage, version);
        // Remove only an inactive, invalid candidate.
        if (this.prefix === target) throw new Error('Active candidate cannot be replaced in place.');
        await fs.rm(target, { recursive: true, force: true });
        await fs.rename(stage, target);
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
    }
    await this.write('active-version', version);
    this.prefix = target;
    this.state.cli = version;
    await this.record('info', 'CLI update', 'Validated and activated npm CLI ' + version + '.');
  }

  async auth() {
    if (this.login) return this.state.auth;
    try {
      const { stdout, stderr } = await this.command(['login', 'status'], { timeout: 10000 });
      this.state.auth = (stdout + stderr).split(/\r?\n/).includes('Logged in using ChatGPT')
        ? 'ChatGPT' : 'Other sign-in method';
    } catch (error) {
      if (error.code === 1 && /(?:^|\n)Not logged in(?:\r?\n|$)/.test(error.stderr || '')) {
        this.state.auth = 'Signed out';
      } else {
        this.state.auth = 'Unknown';
        await this.record('error', 'Authentication check', failure(error));
      }
    }
    return this.state.auth;
  }

  signIn() {
    if (this.login) return;
    const login = spawn(process.execPath, [path.join(this.prefix, cliScript), 'login', '--device-auth'],
      { cwd: this.workspace, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.login = login;
    this.state.loginPending = true;
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => login.kill('SIGKILL'), 16 * 60000);
    login.stdout.on('data', chunk => {
      stdout = (stdout + chunk).slice(-16384);
      this.loginCode = parseDeviceCode(stdout);
    });
    login.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
    login.on('error', () => {});
    login.once('close', (code, signal) => {
      clearTimeout(timeout);
      const cancelled = this.login !== login;
      if (!cancelled) this.login = null;
      this.state.loginPending = false;
      this.loginCode = null;
      if (cancelled) return;
      void this.serialize(async () => {
        if (code !== 0) return this.record('error', 'ChatGPT sign-in', failure({ code, signal, stdout, stderr }));
        await this.record('info', 'ChatGPT sign-in', 'Device authorization completed.');
        this.attemptAfter = 0;
        this.attempted = false;
        await this.tick();
      }).catch(() => {});
    });
  }

  async signOut() {
    if (this.login) {
      const child = this.login;
      this.login = null;
      const closed = new Promise(resolve => child.once('close', resolve));
      child.kill('SIGKILL');
      await closed;
    }
    await this.stop();
    await this.command(['logout'], { timeout: 20000 });
    this.desired = this.settings.remote_control_startup;
    await this.auth();
  }

  async daemonStatus() {
    let daemonInfo;
    try {
      const { stdout } = await this.command([...daemon, 'version'], { timeout: 10000 });
      daemonInfo = JSON.parse(stdout);
      if (daemonInfo.status !== 'running' || typeof daemonInfo.appServerVersion !== 'string') {
        throw new Error('Incompatible daemon version response.');
      }
    } catch (error) {
      this.state.health = this.desired && this.state.auth === 'ChatGPT' ? 'Unavailable' : 'Stopped';
      this.state.since = null;
      this.state.running = null;
      this.state.remote = this.desired ? 'Unknown' : 'Disabled';
      if (error instanceof SyntaxError || error.message === 'Incompatible daemon version response.') {
        await this.record('error', 'Daemon protocol', 'Version response was incompatible.');
      }
      return;
    }
    const safeVersion = value => typeof value === 'string' &&
      /^(?:codex\/)?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,30})?$/.test(value) ? value : null;
    const running = safeVersion(daemonInfo.appServerVersion);
    if (this.state.since === null || this.state.running !== running) {
      this.state.since = Date.now();
      if (this.state.running) {
        await this.record('info', 'Daemon version change', 'The running daemon version changed.');
      }
    }
    this.state.health = 'Healthy';
    this.state.running = running;
    this.state.managed = safeVersion(daemonInfo.managedCodexVersion);
    this.state.remote = await this.remoteStatus(daemonInfo.socketPath).catch(() => 'Unknown');
  }

  async remoteStatus(socketPath) {
    if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || /[:\s?#]/.test(socketPath)) {
      return 'Unknown';
    }
    const relative = path.relative(this.codexHome, socketPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return 'Unknown';
    return new Promise(resolve => {
      const connection = new WebSocket('ws+unix://' + socketPath + ':/', {
        handshakeTimeout: 4000, maxPayload: 128000, perMessageDeflate: false,
      });
      const timer = setTimeout(() => finish('Unknown'), 5000);
      function finish(status) {
        clearTimeout(timer);
        resolve(status);
        connection.terminate();
      }
      connection.on('error', () => finish('Unknown'));
      connection.on('close', () => finish('Unknown'));
      connection.on('open', () => connection.send(JSON.stringify(initialize())));
      connection.on('message', data => {
        try {
          const response = JSON.parse(data.toString());
          if (response.id === 1 && response.result) {
            connection.send(JSON.stringify({ method: 'initialized' }));
            connection.send(JSON.stringify({ id: 2, method: 'remoteControl/status/read' }));
          } else if (response.id === 1 && response.error) {
            finish('Unknown');
          } else if (response.id === 2) {
            finish(remoteStates.has(response.result?.status) ? response.result.status : 'Unknown');
          }
        } catch {
          finish('Unknown');
        }
      });
    });
  }

  probeStdio(prefix, env) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(prefix, cliScript), 'app-server'],
        { cwd: this.workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => finish(reject, { code: 'TIMEOUT' }), 5000);
      let pending = '';
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-32768); });
      const finish = (callback, result) => {
        clearTimeout(timer);
        child.kill('SIGKILL');
        callback(result);
      };
      child.on('error', error => finish(reject, error));
      child.on('close', (code, signal) => finish(reject, { code, signal, stderr }));
      child.stdin.on('error', () => {});
      child.stdout.on('data', chunk => {
        pending += chunk;
        if (pending.length > 128000) return finish(reject, new Error('Status response too long.'));
        let end;
        while ((end = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          try {
            const value = JSON.parse(line);
            if (value.id === 1 && value.result) {
              return finish(resolve, true);
            }
            if (value.id === 1 && value.error) {
              return finish(reject, managerError('The app-server rejected the initialization probe.'));
            }
          } catch (error) {
            return finish(reject, error);
          }
        }
      });
      child.stdin.write(JSON.stringify(initialize()) + '\n');
    });
  }

  async start() {
    if (await this.auth() !== 'ChatGPT') throw managerError('Sign in with ChatGPT before starting remote control.');
    if (this.settings.version_pin && this.state.cli !== this.settings.version_pin) {
      throw managerError('The configured CLI pin is unavailable. Install it or clear the pin and restart the add-on.');
    }
    this.desired = true;
    this.attempted = true;
    // The upstream managed daemon owns its automatic updates.
    const { stdout } = await this.command([...remote, 'start', '--json']);
    const result = JSON.parse(stdout);
    if (result.mode !== 'daemon' || !remoteStates.has(result.status)) {
      throw managerError('The experimental startup response changed. Report the CLI and daemon versions.');
    }
    await this.daemonStatus();
    if (this.state.remote === 'Unknown') this.state.remote = result.status;
    if (this.state.health !== 'Healthy') throw new Error('Daemon did not pass health checks.');
    this.failures = 0;
    this.attemptAfter = 0;
    await this.record('info', 'Remote control', 'Managed daemon started.');
  }

  async stop() {
    this.desired = false;
    await this.daemonStatus();
    // Disable upstream desired state before stopping, including for CLI terminals.
    await this.command([...daemon, 'disable-remote-control'], { timeout: 45000 });
    await this.command([...remote, 'stop', '--json'], { timeout: 60000 });
    this.state.remote = 'Disabled';
    this.state.health = 'Stopped';
    this.state.running = null;
    this.state.since = null;
    await this.record('info', 'Remote control', 'Managed daemon stopped.');
  }

  async tick() {
    await this.auth();
    await this.daemonStatus();
    if (!this.desired || this.state.auth !== 'ChatGPT' || Date.now() < this.attemptAfter) return;
    if (this.state.health === 'Healthy' && this.state.remote !== 'disabled') {
      this.attempted = true;
      this.failures = 0;
      return;
    }
    if (this.attempted && !this.settings.auto_daemon_recovery) return;
    try {
      await this.start();
    } catch (error) {
      this.failures++;
      this.attemptAfter = Date.now() + Math.min(900000, 15000 * 2 ** Math.min(this.failures, 6));
      await this.record('error', 'Daemon recovery', failure(error));
    }
  }
}
