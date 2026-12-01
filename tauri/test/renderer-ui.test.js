'use strict';
// Focused renderer checks for behaviour the Tauri smoke bin cannot reach: the
// enabled file-toolbar operations and their localized titles, the manual
// reconnect banner (the bridge emits no reconnect event), sidebar recovery
// after the server drops the active session, and the B2 bridge primitives
// (exec limits, chunked upload, download directory). The real i18n/app/
// connections sources run in a vm context against a minimal DOM shim; no
// dependencies are installed and nothing touches the network.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');
// Objects created inside the vm realm have their own prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value));

const TITLED_BUTTONS = [
  ['btn-new-dir', 'files.newDir.title'],
  ['btn-upload', 'files.upload.title'],
  ['btn-download', 'files.download.title'],
  ['btn-rename', 'files.rename.title'],
  ['btn-delete', 'files.delete.title'],
];

function createNode(id = '') {
  const classes = new Set();
  return {
    id,
    nodeType: 1,
    title: '',
    textContent: '',
    innerHTML: '',
    className: '',
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    dataset: {},
    style: {},
    children: [],
    listeners: {},
    classList: {
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
    focus() {},
    append(...nodes) {
      for (const child of nodes) {
        if (child === null || child === undefined) continue;
        this.children.push(child);
        if (typeof child === 'string') this.textContent += child;
        else if (child.textContent) this.textContent += child.textContent;
      }
    },
    setAttribute() {},
  };
}

function createRenderer() {
  const nodes = new Map();
  const created = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  const titled = TITLED_BUTTONS.map(([id, key]) => {
    const button = node(id);
    button.dataset.i18nTitle = key;
    return button;
  });

  // Attribute-aware element factory: the connection editor is driven by the
  // attributes of the nodes it builds (type, value, placeholder).
  const makeEl = (tag, attrs = {}, ...children) => {
    const element = createNode();
    element.tagName = String(tag || '').toUpperCase();
    element.placeholder = '';
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined) continue;
      if (key === 'class') element.className = value;
      else if (key.startsWith('on') && typeof value === 'function') element.listeners[key.slice(2)] = [value];
      else element[key] = value;
    }
    element.append(...children);
    created.push(element);
    return element;
  };

  const documentStub = {
    documentElement: { dataset: {}, lang: '' },
    body: { classList: { toggle() {}, add() {}, remove() {} } },
    getElementById: (id) => node(id),
    querySelector: (selector) => (selector.startsWith('#') ? node(selector.slice(1)) : null),
    querySelectorAll: (selector) => (selector === '[data-i18n-title]' ? titled : []),
    addEventListener() {},
    createElement: (tag) => makeEl(tag),
    createElementNS: (tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };

  const calls = [];
  let modal = null;
  const App = {
    state: {
      connections: [],
      activeId: null,
      sessions: {},
      openFile: null,
      appInfo: null,
      forwards: [],
      legacyRestoreForwards: true,
    },
    ui: { theme: 'midnight', mini: false, pinned: true, selectedForwards: new Set(), forwardGroupFilter: '__all__' },
    toast() {},
    errMsg: (error) => String((error && error.message) || error || ''),
    errCode: (error) => (error && error.code) || null,
    setStatus() {},
    setStatusRight() {},
    confirm: async () => true,
    modal: (options) => {
      modal = { ...options, close: () => {} };
      return modal;
    },
    monitor: { counts: {}, start() {}, tick: async () => {} },
    files: { ensureRecent: async () => {}, renderRecent() {}, loadRoot: async () => {} },
    ports: { refresh: async () => {}, render() {}, updateLive() {} },
    mini: { render() {}, enter() {}, drawSpark() {} },
    connections: { refresh: async () => {}, render() {}, setState() {}, setActive: async () => {} },
  };
  const api = {
    on: () => () => {},
    app: {
      // Boot must stop at its first await: the unit test drives the renderer
      // functions directly instead of a real backend.
      info: async () => { throw new Error('no backend in renderer test'); },
      rebuildMenu: async () => {},
    },
    settings: {
      get: async (key, fallback) => fallback,
      set: async (key, value) => { calls.push(['setting', key, value]); },
    },
    window: { state: async () => ({ mini: false, pinned: true }), setMini: async () => ({ mini: false }) },
    connections: {
      list: async () => [],
      save: async (input) => ({ ...input, id: 'conn-saved', has_private_key: false }),
      delete: async () => true,
    },
    session: {
      status: async () => [],
      connect: async () => {},
      disconnect: async () => {},
      reconnect: async (id) => { calls.push(['reconnect', id]); },
    },
    forward: { list: async () => [] },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    document: documentStub,
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
    removeEventListener() {},
    App,
    api,
    $: (selector) => documentStub.querySelector(selector),
    $all: (selector) => Array.from(documentStub.querySelectorAll(selector)),
    el: makeEl,
    icon: () => createNode(),
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  vm.runInContext(read('app.js'), context, { filename: 'app.js' });
  vm.runInContext(read('connections.js'), context, { filename: 'connections.js' });
  vm.runInContext(read('mini.js'), context, { filename: 'mini.js' });
  return {
    App: sandbox.App,
    api,
    calls,
    node,
    context,
    created,
    modal: () => modal,
    // The connection form builds several text inputs; the key path is the one
    // carrying its own placeholder, and the newest form wins.
    findByPlaceholder: (key) => {
      context.__key = key;
      const placeholder = vm.runInContext('t(__key)', context);
      for (let i = created.length - 1; i >= 0; i -= 1) {
        if (created[i].placeholder === placeholder) return created[i];
      }
      return null;
    },
    text: (key, params) => {
      context.__key = key;
      context.__params = params;
      return vm.runInContext('t(__key, __params)', context);
    },
  };
}

test('file toolbar operations stay enabled and show the localized base title', async () => {
  const r = createRenderer();
  const upload = r.node('btn-upload');

  await r.App.setLang('en');
  assert.equal(upload.disabled, false);
  assert.equal(upload.title, r.text('files.upload.title'));
  assert.match(upload.title, /Upload a file to the current directory/);
  // B2 file operations are available: no pending hint may linger on the title.
  assert.doesNotMatch(upload.title, /B2/);

  await r.App.setLang('zh');
  assert.equal(upload.disabled, false);
  assert.equal(upload.title, r.text('files.upload.title'));
  assert.match(upload.title, /上传文件到当前目录/);

  await r.App.setLang('en');
  for (const [id, key] of TITLED_BUTTONS) {
    const button = r.node(id);
    assert.equal(button.disabled, false, id);
    assert.equal(button.title, r.text(key), id);
  }
});

test('manual reconnect banner shows for a dropped active session', () => {
  const r = createRenderer();
  const { App } = r;
  const banner = r.node('conn-reconnect');
  const text = r.node('reconnect-text');
  const button = r.node('btn-reconnect-now');

  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'disconnected' } };
  App.renderReconnect();
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.state, 'failed');
  assert.equal(text.textContent, r.text('reconnect.disconnected'));
  assert.equal(button.disabled, false);

  App.state.sessions = { 'conn-1': { state: 'error' } };
  App.renderReconnect();
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.state, 'failed');

  App.state.sessions = { 'conn-1': { state: 'connected' } };
  App.renderReconnect();
  assert.equal(banner.hidden, true);

  // No active session means no banner, even when a profile is disconnected.
  App.state.activeId = null;
  App.state.sessions = { 'conn-1': { state: 'disconnected' } };
  App.renderReconnect();
  assert.equal(banner.hidden, true);
});

test('automatic reconnect states keep their existing banner text and button lock', () => {
  const r = createRenderer();
  const { App } = r;
  const banner = r.node('conn-reconnect');
  const text = r.node('reconnect-text');
  const button = r.node('btn-reconnect-now');

  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'disconnected', reconnect: { state: 'waiting', attempt: 2, delayMs: 4000 } } };
  App.renderReconnect();
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.state, 'waiting');
  assert.match(text.textContent, /2/);
  assert.notEqual(text.textContent, r.text('reconnect.disconnected'));
  assert.equal(button.disabled, false);

  App.state.sessions = { 'conn-1': { state: 'disconnected', reconnect: { state: 'connecting', attempt: 2 } } };
  App.renderReconnect();
  assert.equal(banner.dataset.state, 'connecting');
  assert.equal(button.disabled, true);

  App.state.sessions = { 'conn-1': { state: 'disconnected', reconnect: { state: 'failed', attempt: 3 } } };
  App.renderReconnect();
  assert.equal(banner.dataset.state, 'failed');
  assert.match(text.textContent, /3/);
  assert.equal(button.disabled, false);
});

test('the manual retry lands the session state and refreshes the workspace', async () => {
  const r = createRenderer();
  const { App } = r;
  const transitions = [];
  App.connections.setState = (id, state) => transitions.push(['state', id, state]);
  App.files.loadRoot = async () => { transitions.push(['loadRoot']); };
  App.ports.refresh = async (id) => { transitions.push(['ports', id]); };
  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'disconnected' } };

  const handler = r.node('btn-reconnect-now').listeners.click[0];
  assert.equal(typeof handler, 'function');
  await handler();

  assert.deepEqual(r.calls.filter((entry) => entry[0] === 'reconnect'), [['reconnect', 'conn-1']]);
  // The retry is announced as in flight first, so the banner button is locked
  // for the whole round-trip instead of staying clickable.
  assert.deepEqual(plain(transitions), [
    ['state', 'conn-1', 'connecting'],
    ['state', 'conn-1', 'connected'],
    ['loadRoot'],
    ['ports', 'conn-1'],
  ]);
  assert.equal(App.connections.pending.has('conn-1'), false);
});

test('a manual retry in flight locks the banner and ignores a second click', async () => {
  const r = createRenderer();
  const { App } = r;
  const banner = r.node('conn-reconnect');
  const button = r.node('btn-reconnect-now');
  let settle = null;
  let reconnectCalls = 0;
  r.api.session.reconnect = (id) => {
    reconnectCalls += 1;
    r.calls.push(['reconnect', id]);
    return new Promise((resolve) => { settle = resolve; });
  };
  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'disconnected' } };
  App.renderReconnect();
  assert.equal(banner.dataset.state, 'failed');
  assert.equal(button.disabled, false);

  const click = button.listeners.click[0];
  const first = click();
  assert.equal(App.state.sessions['conn-1'].state, 'connecting');
  assert.equal(App.connections.pending.has('conn-1'), true);
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.state, 'connecting');
  assert.equal(button.disabled, true);
  assert.equal(r.node('reconnect-text').textContent, r.text('reconnect.manualConnecting'));

  // The poll reports only connected/disconnected; it must not push the
  // in-flight retry back to 'disconnected' and re-enable the button.
  r.api.session.status = async () => [{ id: 'conn-1', state: 'disconnected' }];
  await App.monitor.tick();
  assert.equal(App.state.sessions['conn-1'].state, 'connecting');
  assert.equal(button.disabled, true);

  await click();
  assert.equal(reconnectCalls, 1);
  assert.equal(App.connections.pending.has('conn-1'), true,
    'the in-flight attempt keeps its lock until it settles');

  settle();
  await first;
  assert.equal(App.state.sessions['conn-1'].state, 'connected');
  assert.equal(App.connections.pending.has('conn-1'), false);
  assert.equal(banner.hidden, true);
  assert.equal(button.disabled, false);
});

test('a failed manual retry restores a retryable banner', async () => {
  const r = createRenderer();
  const { App } = r;
  const banner = r.node('conn-reconnect');
  const button = r.node('btn-reconnect-now');
  r.api.session.reconnect = async () => { throw new Error('SSH connection failed: refused'); };
  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'disconnected' } };

  await button.listeners.click[0]();
  assert.equal(App.state.sessions['conn-1'].state, 'error');
  assert.equal(App.connections.pending.has('conn-1'), false);
  assert.equal(banner.hidden, false);
  assert.equal(banner.dataset.state, 'failed');
  assert.equal(button.disabled, false);
});

test('deleting a connection whose session is already gone still cleans up', async () => {
  // commands.rs connection_delete tolerates the not_found race with an
  // automatic reap of a closed transport: the bridge resolves a boolean
  // (false when the profile was already absent) instead of rejecting, so the
  // renderer must finish its local cleanup rather than strand the profile.
  for (const deleteResult of [false, true]) {
    const r = createRenderer();
    const { App } = r;
    // Let boot()'s "no backend" rejection land before toast counting starts.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const toasts = [];
    App.toast = (message, options) => toasts.push({ message, ...(options || {}) });
    const forgotten = [];
    App.files.forgetConnection = async (id) => { forgotten.push(id); };
    r.api.connections.delete = async (id) => {
      r.calls.push(['delete', id]);
      return deleteResult;
    };
    App.state.connections = [{ id: 'conn-1', name: 'race', host: 'example.com', port: 22, username: 'user' }];
    App.state.activeId = 'conn-1';
    App.state.sessions = { 'conn-1': { state: 'disconnected' } };
    App.connections.pending.add('conn-1');
    r.node('workspace').hidden = false;
    r.node('welcome').hidden = true;

    await App.connections.remove('conn-1');

    assert.deepEqual(r.calls.filter((entry) => entry[0] === 'delete'), [['delete', 'conn-1']]);
    assert.deepEqual(forgotten, ['conn-1'], 'recent files of the deleted connection are forgotten');
    assert.equal(App.state.sessions['conn-1'], undefined);
    assert.equal(App.connections.pending.has('conn-1'), false, 'a pending retry lock does not survive deletion');
    assert.equal(App.state.activeId, null);
    assert.equal(r.node('workspace').hidden, true);
    assert.equal(r.node('welcome').hidden, false);
    assert.deepEqual(App.state.connections, [], 'the sidebar refresh ran');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'success');
    assert.equal(toasts[0].message, r.text('toast.connDeleted'));
  }
});

test('browsing a key file stores its content instead of the basename', async () => {
  const r = createRenderer();
  const { App } = r;
  const saves = [];
  r.api.connections.save = async (input) => {
    saves.push(input);
    return { ...input, id: 'conn-1', has_private_key: true, privateKeyPath: input.privateKeyPath || '' };
  };
  const keyText = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
  const base = {
    id: 'conn-1', name: 'key auth', host: 'example.com', port: 22, username: 'user',
    authType: 'key', hostKeyPolicy: 'tofu', has_password: false, has_passphrase: false,
  };

  // 1. Existing profile with an inline key, no key path: browse, then save.
  App.connections.openForm({ ...base, has_private_key: true, privateKeyPath: '' });
  const fileInput = r.created.find((element) => element.type === 'file');
  assert.ok(fileInput, 'key file input is built');
  fileInput.files = [{ name: 'id_ed25519', size: keyText.length, text: async () => keyText }];
  await fileInput.listeners.change[0]();
  const keyPath = r.findByPlaceholder('ph.keyPath');
  assert.equal(keyPath.value, '', 'the picked basename must not become the key path');
  assert.ok(r.created.some((element) => element.textContent.includes('id_ed25519')),
    'the loaded file name is still shown to the user');
  await r.modal().buttons[1].onClick(() => {});
  assert.equal(saves[0].privateKey, keyText);
  assert.equal(saves[0].privateKeyPath, undefined);

  // 2. Reopen and save verbatim: the stored inline key must survive (no null).
  const saved = { ...base, has_private_key: true, privateKeyPath: '' };
  App.connections.openForm(saved);
  const keyPath2 = r.findByPlaceholder('ph.keyPath');
  assert.equal(keyPath2.value, '');
  await r.modal().buttons[1].onClick(() => {});
  assert.equal(Object.prototype.hasOwnProperty.call(saves[1], 'privateKey'), false,
    'an unchanged save must not clear or replace the inline key');
  assert.equal(saves[1].privateKeyPath, undefined);

  // 3. Same profile with the stored path typed back in: still no clear.
  App.connections.openForm({ ...base, has_private_key: true, privateKeyPath: '/home/user/.ssh/id_ed25519' });
  assert.equal(r.findByPlaceholder('ph.keyPath').value, '/home/user/.ssh/id_ed25519');
  await r.modal().buttons[1].onClick(() => {});
  assert.equal(Object.prototype.hasOwnProperty.call(saves[2], 'privateKey'), false);

  // 4. A genuinely new path supersedes the inline key (bridge maps null to
  // clearPrivateKey), which is what connects through the file instead.
  App.connections.openForm({ ...base, has_private_key: true, privateKeyPath: '' });
  r.findByPlaceholder('ph.keyPath').value = '/home/user/.ssh/other_key';
  await r.modal().buttons[1].onClick(() => {});
  assert.equal(saves[3].privateKey, null);
  assert.equal(saves[3].privateKeyPath, '/home/user/.ssh/other_key');
});

test('the session poll holds a connect in flight and drops only dead entries', async () => {
  const r = createRenderer();
  const { App } = r;
  r.api.session.status = async () => [
    { id: 'conn-c', state: 'disconnected' },
    { id: 'conn-d', state: 'connected' },
  ];
  App.state.connections = ['a', 'b', 'c', 'd'].map((suffix) => ({
    id: `conn-${suffix}`, name: suffix, host: 'example.com', port: 22, username: 'user',
  }));
  App.state.sessions = {
    'conn-a': { state: 'connecting' },   // connect in flight, absent from status
    'conn-b': { state: 'disconnected' }, // manual retry pending, absent from status
    'conn-c': { state: 'error' },        // sticky renderer-side failure
    'conn-d': { state: 'connected' },
    'conn-e': { state: 'connected' },    // profile deleted: must be dropped
  };
  App.connections.pending.add('conn-b');
  await App.monitor.tick();
  assert.equal(App.state.sessions['conn-a'].state, 'connecting');
  assert.equal(App.state.sessions['conn-b'].state, 'disconnected');
  assert.ok(App.state.sessions['conn-b'], 'a pending retry keeps its session entry');
  assert.equal(App.state.sessions['conn-c'].state, 'error');
  assert.equal(App.state.sessions['conn-d'].state, 'connected');
  assert.equal(App.state.sessions['conn-e'], undefined);
  App.connections.pending.delete('conn-b');
});

test('clicking a dropped active connection rebuilds it, a live one stays a no-op', async () => {
  const r = createRenderer();
  const { App } = r;
  const actions = [];
  App.connections.setActive = async (id) => actions.push(['setActive', id]);
  App.connections.connect = async (id, options) => actions.push(['connect', id, options]);
  r.node('workspace').hidden = false;

  App.state.activeId = 'conn-1';
  App.state.sessions = { 'conn-1': { state: 'connected' } };
  await App.connections.onItemClick('conn-1');
  assert.deepEqual(plain(actions), []);

  App.state.sessions = { 'conn-1': { state: 'disconnected' } };
  await App.connections.onItemClick('conn-1');
  assert.deepEqual(plain(actions), [['connect', 'conn-1', { force: true }]]);

  actions.length = 0;
  App.state.sessions = { 'conn-1': { state: 'error' } };
  await App.connections.onItemClick('conn-1');
  assert.deepEqual(plain(actions), [['connect', 'conn-1', { force: true }]]);

  // An in-flight connect must not be torn down by a second click.
  actions.length = 0;
  App.state.sessions = { 'conn-1': { state: 'connecting' } };
  await App.connections.onItemClick('conn-1');
  assert.deepEqual(plain(actions), [['setActive', 'conn-1']]);

  // Another live session still only switches the workspace.
  actions.length = 0;
  App.state.sessions = { 'conn-2': { state: 'connected' } };
  await App.connections.onItemClick('conn-2');
  assert.deepEqual(plain(actions), [['setActive', 'conn-2']]);

  // With the workspace hidden the active id is re-activated, not reconnected.
  actions.length = 0;
  r.node('workspace').hidden = true;
  App.state.sessions = { 'conn-1': { state: 'connected' } };
  await App.connections.onItemClick('conn-1');
  assert.deepEqual(plain(actions), [['setActive', 'conn-1']]);
});
test('bridge exec forwards the command and camelCase limits to the backend', async () => {
  const calls = [];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(plain(args));
          return { code: 0, signal: null, stdout: '', stderr: '', truncated: false, durationMs: 1 };
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const result = await context.window.api.exec('conn-1', 'echo hi', { timeoutMs: 5, maxBytes: 7 });
  assert.deepEqual(calls, [['exec', { connectionId: 'conn-1', command: 'echo hi', timeoutMs: 5, maxBytes: 7 }]]);
  assert.equal(result.code, 0);

  // Omitted options stay absent so the backend applies its 30 s / 1 MiB defaults.
  await context.window.api.exec('conn-2', 'pwd');
  assert.deepEqual(calls[1], ['exec', { connectionId: 'conn-2', command: 'pwd' }]);
});

test('exec panel runs on the active connection with the stated caps and renders status', async () => {
  const r = createRenderer();
  vm.runInContext(read('exec.js'), r.context);
  const calls = [];
  r.api.exec = async (id, command, options) => {
    calls.push([id, command, options]);
    return { code: 0, signal: null, stdout: 'hi\n', stderr: 'warn\n', truncated: true, durationMs: 7 };
  };

  r.App.state.activeId = 'conn-1';
  r.node('exec-command').value = 'echo hi';
  await r.App.exec.run();
  assert.deepEqual(plain(calls), [['conn-1', 'echo hi', { timeoutMs: 30000, maxBytes: 1024 * 1024 }]]);
  assert.equal(r.node('exec-output').textContent, 'hi\n' + r.text('exec.stderrLabel') + '\nwarn\n');
  assert.equal(r.node('exec-output').hidden, false);
  assert.equal(r.node('exec-status').textContent, r.text('exec.exit', { code: 0 }));
  assert.equal(r.node('exec-status').className, 'exec-status ok');
  assert.equal(r.node('exec-duration').textContent, r.text('exec.duration', { ms: 7 }));
  assert.equal(r.node('exec-notice').textContent, r.text('exec.truncated'));
  assert.equal(r.node('exec-notice').hidden, false);
  assert.equal(r.node('btn-exec-run').disabled, false);
  assert.equal(r.node('exec-empty').hidden, true);

  // A bounded command that runs out of time keeps the localized timeout hint
  // and never leaves remote output on screen.
  r.api.exec = async () => {
    const error = new Error('command timed out after 30000 ms');
    error.code = 'ETIMEDOUT';
    throw error;
  };
  await r.App.exec.run();
  assert.equal(r.node('exec-status').textContent, r.text('exec.failed'));
  assert.equal(r.node('exec-notice').textContent, r.text('exec.timeout'));
  assert.equal(r.node('exec-notice').className, 'exec-notice warn');
  assert.equal(r.node('exec-output').hidden, true);

  r.App.exec.clear();
  assert.equal(r.node('exec-empty').hidden, false);
  assert.equal(r.node('exec-meta').hidden, true);
});

test('bridge maps symlink entries and the B2 filesystem commands', async () => {
  const calls = [];
  const responses = {
    sftp_list: [
      { name: 'link', path: '/link', isDir: false, isSymlink: true, len: 0 },
      { name: 'docs', path: '/docs', isDir: true, isSymlink: false, len: 0 },
    ],
    sftp_mkdir: { path: '/new/sub' },
    sftp_rename: { oldPath: '/a', newPath: '/b' },
    sftp_remove: { path: '/a', removed: true },
    sftp_upload_begin: { uploadId: 'upload-7' },
    sftp_upload_chunk: { received: 3 },
    sftp_upload_finish: { path: '/a.bin', isDir: false, size: 3, mtime: null, mode: null },
    sftp_upload_abort: { removed: true },
    local_download_dir: { dir: 'C:\\downloads', source: 'env' },
    sftp_download: { localPath: 'C:\\downloads\\a.txt', size: 3 },
  };
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(plain(args));
          return responses[args[0]] ?? { path: '/x' };
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const fs = context.window.api.fs;

  const listed = await fs.list('conn-1', '/');
  assert.deepEqual(plain(listed.entries), [
    { name: 'link', path: '/link', type: 'symlink', size: 0 },
    { name: 'docs', path: '/docs', type: 'dir', size: 0 },
  ]);

  await fs.mkdir('conn-1', '/new/sub', { recursive: true });
  assert.deepEqual(calls[1], ['sftp_mkdir', { connectionId: 'conn-1', path: '/new/sub', recursive: true }]);
  await fs.mkdir('conn-1', '/single');
  assert.deepEqual(calls[2], ['sftp_mkdir', { connectionId: 'conn-1', path: '/single', recursive: false }]);

  await fs.rename('conn-1', '/a', '/b');
  assert.deepEqual(calls[3], ['sftp_rename', { connectionId: 'conn-1', oldPath: '/a', newPath: '/b', overwrite: false }]);
  await fs.rename('conn-1', '/a', '/b', { overwrite: true });
  assert.equal(calls[4][1].overwrite, true);

  await fs.remove('conn-1', '/a', { recursive: true });
  assert.deepEqual(calls[5], ['sftp_remove', { connectionId: 'conn-1', path: '/a', recursive: true }]);

  const upload = await fs.uploadBegin('conn-1', '/a.bin', 3, false);
  assert.equal(upload.uploadId, 'upload-7');
  assert.deepEqual(calls[6], ['sftp_upload_begin', { connectionId: 'conn-1', path: '/a.bin', size: 3, overwrite: false }]);
  await fs.uploadChunk('conn-1', upload.uploadId, 'YWJj');
  assert.deepEqual(calls[7], ['sftp_upload_chunk', { connectionId: 'conn-1', uploadId: 'upload-7', base64: 'YWJj' }]);
  await fs.uploadFinish('conn-1', upload.uploadId);
  assert.deepEqual(calls[8], ['sftp_upload_finish', { connectionId: 'conn-1', uploadId: 'upload-7' }]);
  await fs.uploadAbort('conn-1', 'upload-8');
  assert.deepEqual(calls[9], ['sftp_upload_abort', { connectionId: 'conn-1', uploadId: 'upload-8' }]);

  assert.deepEqual(plain(await fs.downloadDir()), { dir: 'C:\\downloads', source: 'env' });
  // The bridge invokes this command without arguments; the recorder still sees
  // the invoke() default parameter object.
  assert.deepEqual(calls[10], ['local_download_dir', {}]);

  const downloaded = await fs.download('conn-1', '/remote/a.txt');
  // The download directory is resolved first; only the validated single-segment
  // name crosses IPC, and no file bytes do.
  assert.deepEqual(calls[11], ['local_download_dir', {}]);
  assert.deepEqual(calls[12], [
    'sftp_download',
    { connectionId: 'conn-1', remotePath: '/remote/a.txt', fileName: 'a.txt', overwrite: false },
  ]);
  assert.deepEqual(plain(downloaded), {
    localPath: 'C:\\downloads\\a.txt',
    size: 3,
    dir: 'C:\\downloads',
  });

  const overwritten = await fs.download('conn-1', '/remote/dir/b.bin', { fileName: 'renamed.bin', overwrite: true });
  assert.deepEqual(calls[14], [
    'sftp_download',
    { connectionId: 'conn-1', remotePath: '/remote/dir/b.bin', fileName: 'renamed.bin', overwrite: true },
  ]);
  assert.equal(overwritten.dir, 'C:\\downloads');
});

test('bridge upload streams 1 MiB slices, reports progress and finishes', async () => {
  const CHUNK = 1024 * 1024;
  const size = CHUNK + 3;
  const calls = [];
  const chunks = [];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'sftp_upload_begin') return { uploadId: 'upload-9' };
          if (command === 'sftp_upload_chunk') {
            chunks.push(Buffer.from(args.base64, 'base64'));
            return { received: 0 };
          }
          if (command === 'sftp_upload_finish') {
            return { path: '/remote/big.bin', isDir: false, size, mtime: null, mode: null };
          }
          return {};
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const fsApi = context.window.api.fs;
  const slice = (start, end) => ({
    arrayBuffer: async () => new Uint8Array(end - start).fill(0x61).buffer,
  });

  // A file above the backend's 512 MiB transfer ceiling is rejected before any
  // begin/chunk call, with the size params the localized error interpolates.
  const huge = { name: 'huge.bin', size: 512 * 1024 * 1024 + 1, slice };
  await assert.rejects(fsApi.upload('conn-1', '/remote/huge.bin', huge), (error) => {
    const coded = JSON.parse(error.message);
    assert.equal(coded.__srs, 1);
    assert.equal(coded.code, 'ETOOLARGE');
    assert.equal(coded.size, huge.size);
    assert.equal(coded.maxBytes, 512 * 1024 * 1024);
    return true;
  });
  assert.equal(calls.length, 0, 'the oversized file never reaches the backend');

  const progress = [];
  const result = await fsApi.upload('conn-1', '/remote/big.bin', { name: 'big.bin', size, slice }, {
    onProgress: (sent, total) => progress.push([sent, total]),
  });
  assert.equal(result.path, '/remote/big.bin');
  assert.deepEqual(calls[0], ['sftp_upload_begin', {
    connectionId: 'conn-1', path: '/remote/big.bin', size, overwrite: false,
  }]);
  assert.equal(calls.filter(([command]) => command === 'sftp_upload_chunk').length, 2);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [CHUNK, 3]);
  assert.ok(chunks[0].every((byte) => byte === 0x61));
  assert.deepEqual(calls[3], ['sftp_upload_finish', { connectionId: 'conn-1', uploadId: 'upload-9' }]);
  assert.deepEqual(progress, [[CHUNK, size], [size, size]]);
  assert.equal(calls.some(([command]) => command === 'sftp_upload_abort'), false);
});

test('bridge upload aborts the backend upload when finish fails', async () => {
  const calls = [];
  const failure = new Error('finish failed');
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'sftp_upload_begin') return { uploadId: 'upload-3' };
          if (command === 'sftp_upload_chunk') return { received: 1 };
          if (command === 'sftp_upload_abort') return { removed: true };
          if (command === 'sftp_upload_finish') throw failure;
          return {};
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const file = {
    name: 'x.bin',
    size: 1,
    slice: () => ({ arrayBuffer: async () => new Uint8Array([7]).buffer }),
  };
  await assert.rejects(
    context.window.api.fs.upload('conn-1', '/remote/x.bin', file),
    (error) => /finish failed/.test(String(error.message)),
  );
  assert.deepEqual(calls[calls.length - 1], [
    'sftp_upload_abort',
    { connectionId: 'conn-1', uploadId: 'upload-3' },
  ]);
});

test('bridge download resolves the download directory and sends only the file name', async () => {
  const calls = [];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'local_download_dir') return { dir: 'D:\\dl', source: 'env' };
          if (command === 'sftp_download') return { localPath: `D:\\dl\\${args.fileName}`, size: 12 };
          return {};
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const fsApi = context.window.api.fs;

  const byRemote = await fsApi.download('conn-1', '/var/log/app.log', { overwrite: true });
  assert.deepEqual(calls[0], ['local_download_dir', {}]);
  assert.deepEqual(calls[1], ['sftp_download', {
    connectionId: 'conn-1',
    remotePath: '/var/log/app.log',
    fileName: 'app.log',
    overwrite: true,
  }]);
  assert.deepEqual(plain(byRemote), { localPath: 'D:\\dl\\app.log', size: 12, dir: 'D:\\dl' });

  const renamed = await fsApi.download('conn-1', '/remote/raw.bin', { fileName: 'saved.bin' });
  assert.deepEqual(calls[3], ['sftp_download', {
    connectionId: 'conn-1',
    remotePath: '/remote/raw.bin',
    fileName: 'saved.bin',
    overwrite: false,
  }]);
  assert.equal(renamed.localPath, 'D:\\dl\\saved.bin');
  assert.equal(renamed.dir, 'D:\\dl');
});
