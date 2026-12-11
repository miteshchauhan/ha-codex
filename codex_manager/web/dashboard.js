'use strict';

const get = id => document.getElementById(id);
let csrf;
let session;
let terminal;
let terminalTimer;
let terminalObserver;
let pollInProgress = false;
let pairTimer;
let terminalActions = Promise.resolve();
let terminalPolling = false;

async function request(route, data) {
  const response = await fetch(new URL('api/' + route, location.href), {
    method: data === undefined ? 'GET' : 'POST',
    headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Codex-CSRF': csrf },
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: 'no-store',
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'Request failed.');
  return value;
}

function notice(text, error = false) {
  const banner = get('notice');
  banner.hidden = !text;
  banner.textContent = text;
  banner.classList.toggle('error', error);
}

function describe(id, entries) {
  get(id).replaceChildren(...entries.flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value ?? 'Unavailable';
    return [term, detail];
  }));
}

function age(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? hours + 'h ' + minutes + 'm' : minutes ? minutes + 'm' : seconds + 's';
}

function size(value) {
  if (value == null) return 'Unavailable';
  const mib = value / 1048576;
  return mib >= 1024 ? (mib / 1024).toFixed(1) + ' GiB' : Math.round(mib) + ' MiB';
}

function showEvents(events) {
  const rows = events.map(event => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = event.time;
    time.textContent = new Date(event.time).toLocaleString();
    const title = document.createElement('strong');
    title.textContent = event.event;
    title.classList.toggle('error', event.level === 'error');
    row.append(time, title, document.createTextNode(' · ' + event.detail));
    return row;
  });
  if (!rows.length) {
    const row = document.createElement('li');
    row.textContent = 'No activity recorded yet.';
    rows.push(row);
  }
  get('events').replaceChildren(...rows);
}

async function status() {
  if (pollInProgress) return;
  pollInProgress = true;
  try {
    const data = await request('status');
    csrf = data.csrf;
    get('remoteBadge').textContent = data.remote;
    describe('remoteInfo', [
      ['Daemon health', data.health],
      ['Observed uptime', data.since ? age(data.since) : 'Unavailable'],
      ['Requested state', data.desired ? 'On' : 'Off'],
    ]);
    describe('accountInfo', [['Authentication', data.loginPending ? 'Waiting for device authorization' : data.auth]]);
    describe('versionInfo', [
      ['Installed CLI', data.cli], ['Latest npm release', data.latest],
      ['Managed daemon package', data.managed], ['Running daemon', data.running],
      ['CLI version pin', data.pin || 'Off'],
    ]);
    const d = data.diagnostic;
    if (d) describe('systemInfo', [
      ['Architecture', d.architecture], ['CLI execution probe', data.cli ? 'Passed' : 'Failed'],
      ['CPU instruction flags', d.instructionFlags.join(', ') || 'Unavailable'],
      ['Kernel', d.kernel], ['Kernel RNG', d.kernelRng], ['Entropy available', d.entropyBits == null ? null : d.entropyBits + ' bits'],
      ['Host memory available', size(d.memoryAvailable) + ' / ' + size(d.memoryTotal)],
      ['Container memory used', size(d.memoryUsed) + (d.memoryLimit == null ? '' : ' / ' + size(d.memoryLimit))],
      ['Storage available', size(d.storageAvailable) + ' / ' + size(d.storageTotal)],
      ['Project workspace', data.workspace],
      ['Shared storage', data.shared ? 'Read-only at /run/codex-shared/share' : 'Off'],
    ]);
    get('openShell').hidden = !data.shellAccess;
    showEvents(data.events);
    document.querySelectorAll('[data-action]').forEach(button => {
      const action = button.dataset.action;
      button.disabled = Boolean(data.busy) || (action === 'pair' && data.remote !== 'connected') ||
        (action === 'signin' && (data.loginPending || data.auth === 'ChatGPT')) ||
        (['start', 'restart'].includes(action) && data.auth !== 'ChatGPT');
    });
    if (data.loginPending) {
      const { code } = await request('login-code', {});
      get('deviceCode').textContent = code || '';
      get('device').hidden = !code;
    } else {
      get('deviceCode').textContent = '';
      get('device').hidden = true;
    }
  } catch (error) {
    notice(error.message, true);
  } finally {
    pollInProgress = false;
  }
}

function setProjects(projects) {
  const select = get('projects');
  const selected = select.value;
  select.replaceChildren(new Option('Workspace', ''), ...projects.map(name => new Option(name, name)));
  if (projects.includes(selected)) select.value = selected;
}

async function action(name) {
  if (name === 'signout' && !confirm('Sign out, stop remote control and close open terminals?')) return;
  if (name === 'daemon-update' && !confirm('Update the managed daemon? This can interrupt Codex sessions.')) return;
  const result = await request('action', { action: name });
  if (name === 'pair') {
    const expiration = result.expiresAt > 1e12 ? result.expiresAt : result.expiresAt * 1000;
    if (expiration <= Date.now()) throw new Error('The pairing code expired. Request another code.');
    get('pairCode').textContent = result.code;
    get('pairing').hidden = false;
    clearTimeout(pairTimer);
    pairTimer = setTimeout(clearPair, Math.min(900000, expiration - Date.now()));
  } else {
    notice('Request accepted. See recent activity for results.');
  }
  await status();
}

function clearPair() {
  clearTimeout(pairTimer);
  get('pairing').hidden = true;
  get('pairCode').textContent = '';
}

function handle(work) {
  return async event => {
    try { await work(event); } catch (error) { notice(error.message, true); }
  };
}

async function project(action) {
  const name = get('projects').value;
  const newName = get('projectName').value.trim();
  if (action === 'delete' && (!name || !confirm('Delete the empty project ' + name + '?'))) return;
  if (['browse', 'rename'].includes(action) && !name) throw new Error('Select a project first.');
  const result = await request('projects', { action, name: action === 'create' ? newName : name, newName });
  if (result.projects) {
    setProjects(result.projects);
    if (['create', 'rename'].includes(action)) get('projects').value = newName;
    get('projectName').value = '';
  }
  const entries = get('entries');
  entries.hidden = !result.entries;
  entries.replaceChildren(...(result.entries || []).map(item => {
    const row = document.createElement('li');
    row.textContent = item.name + ' · ' + item.type;
    return row;
  }));
  if (result.entries?.length === 0) entries.textContent = 'This project is empty.';
}

function sendTerminal(data = {}) {
  const id = session;
  if (!id) return;
  terminalActions = terminalActions.then(async () => {
    if (id !== session) return;
    try {
      const result = await request('terminal', { id, ...data });
      if (id !== session) return;
      if (result.output) terminal.write(Uint8Array.from(atob(result.output), char => char.charCodeAt(0)));
      if (result.closed) {
        session = null;
        clearInterval(terminalTimer);
        terminal.writeln('\r\n[Terminal exited]');
      }
    } catch (error) {
      if (id === session) {
        notice(error.message, true);
        session = null;
        clearInterval(terminalTimer);
      }
    }
  });
  return terminalActions;
}

async function closeTerminal() {
  const id = session;
  session = null;
  clearInterval(terminalTimer);
  terminalObserver?.disconnect();
  terminal?.dispose();
  terminal = null;
  get('terminalPanel').hidden = true;
  if (id) await request('terminal', { id, close: true });
}

async function openTerminal(mode) {
  if (typeof Terminal !== 'function') throw new Error('Terminal assets did not load.');
  await closeTerminal();
  const { id } = await request('terminal/open', { project: get('projects').value, mode });
  session = id;
  const title = mode === 'shell' ? 'Bash shell' : 'Codex terminal';
  get('terminalTitle').textContent = title;
  get('terminal').setAttribute('aria-label', title);
  get('terminalPanel').hidden = false;
  terminal = new Terminal({
    cursorBlink: true, fontFamily: 'ui-monospace, monospace', fontSize: 13,
    theme: { background: '#141b22', foreground: '#eef4fa' },
    screenReaderMode: true, scrollback: 1500,
    linkHandler: { activate() {} },
  });
  terminal.open(get('terminal'));
  terminal.onData(input => {
    for (let start = 0; start < input.length; start += 1000) sendTerminal({ input: input.slice(start, start + 1000) });
  });
  const resize = () => {
    const bounds = get('terminal').getBoundingClientRect();
    const cols = Math.max(10, Math.min(500, Math.floor((bounds.width - 26) / 8)));
    const rows = Math.max(3, Math.min(250, Math.floor((bounds.height - 16) / 17)));
    terminal.resize(cols, rows);
    sendTerminal({ cols, rows });
  };
  terminalObserver = new ResizeObserver(resize);
  terminalObserver.observe(get('terminal'));
  resize();
  terminal.focus();
  terminalTimer = setInterval(async () => {
    if (terminalPolling) return;
    terminalPolling = true;
    try { await sendTerminal(); } finally { terminalPolling = false; }
  }, 350);
}

document.querySelectorAll('[data-action]').forEach(button =>
  button.addEventListener('click', handle(() => action(button.dataset.action))));
document.querySelectorAll('[data-project]').forEach(button =>
  button.addEventListener('click', handle(() => project(button.dataset.project))));
get('clearPair').addEventListener('click', clearPair);
get('openTerminal').addEventListener('click', handle(() => openTerminal('codex')));
get('openShell').addEventListener('click', handle(() => openTerminal('shell')));
get('closeTerminal').addEventListener('click', handle(closeTerminal));
get('download').addEventListener('click', handle(async () => {
  const logs = await request('logs', {});
  const blob = URL.createObjectURL(new Blob([JSON.stringify(logs, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = blob;
  link.download = 'codex-manager-log.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(blob), 5000);
}));
get('theme').addEventListener('change', () => {
  const theme = get('theme').value;
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
});
void status().then(handle(async () => setProjects((await request('projects', {})).projects)));
setInterval(status, 2500);
