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

const hasClass = (node, className) => String((node && node.className) || '').split(/\s+/).includes(className);
const findByClass = (nodes, className) => nodes.filter((node) => hasClass(node, className));
// Descendants in document order, so a jump row's host/port/credential inputs
// can be addressed without depending on the order they were created in.
const within = (root, className) => {
  const found = [];
  const walk = (node) => {
    for (const child of node.children || []) {
      if (!child || typeof child !== 'object') continue;
      if (hasClass(child, className)) found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
};
const submit = async (renderer, index = 1) => {
  await renderer.modal().buttons[index].onClick(() => {});
};

const TITLED_BUTTONS = [
  ['btn-new-dir', 'files.newDir.title'],
  ['btn-upload', 'files.upload.title'],
  ['btn-download', 'files.download.title'],
  ['btn-rename', 'files.rename.title'],
  ['btn-delete', 'files.delete.title'],
];

function createNode(id = '') {
  const classes = new Set();
  let html = '';
  const node = {
    id,
    nodeType: 1,
    title: '',
    textContent: '',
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
    focus() { this.focused = true; },
    select() { this.selected = true; },
    append(...nodes) {
      for (const child of nodes) {
        if (child === null || child === undefined) continue;
        // Mirror DOM insertion: re-appending an attached node moves it instead
        // of duplicating it, and remove() detaches it from its parent.
        if (typeof child === 'object' && child.parent) {
          child.parent.children = child.parent.children.filter((other) => other !== child);
        }
        this.children.push(child);
        if (typeof child === 'object') child.parent = this;
        if (typeof child === 'string') this.textContent += child;
        else if (child.textContent) this.textContent += child.textContent;
      }
    },
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    },
    attrs: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
  };
  // `innerHTML = ''` is the renderer's way to clear a notice; the shim must
  // drop the children as the real DOM does.
  Object.defineProperty(node, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = String(value);
      if (html === '') node.children = [];
    },
  });
  return node;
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
      localActive: false,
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
    fwdErr: (forward) => (forward && forward.error) || '',
    setStatus() {},
    setStatusRight() {},
    confirm: async () => true,
    modal: (options) => {
      modal = { ...options, close: () => {} };
      return modal;
    },
    monitor: { counts: {}, start() {}, tick: async () => {} },
    files: { ensureRecent: async () => {}, renderRecent() {}, loadRoot: async () => {}, applyFollowCwd() {} },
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

// Localization helpers live in ui.js, which rebuilds window.App. This context
// only runs i18n + ui so App.errMsg/App.fwdErr can be checked without the rest
// of the renderer booting.
function createUiContext() {
  const documentStub = {
    documentElement: { dataset: {}, lang: '' },
    body: { classList: { toggle() {}, add() {}, remove() {} } },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, append() {}, addEventListener() {} }),
    createElementNS: () => ({ setAttribute() {}, append() {} }),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
    document: documentStub,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  vm.runInContext(read('ui.js'), context, { filename: 'ui.js' });
  return context;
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

test('bridge opens a terminal with Tauri channels and keeps raw bytes ordered', async () => {
  const calls = [];
  const callbacks = new Map();
  const unregistered = [];
  let nextId = 1;
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(plain(args));
          return { terminalId: 'term-9', cols: 100, rows: 30 };
        },
        transformCallback: (callback) => {
          const id = nextId++;
          callbacks.set(id, callback);
          return id;
        },
        unregisterCallback: (id) => { unregistered.push(id); },
      },
    },
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    setTimeout,
  });
  vm.runInContext(read('bridge.js'), context);
  const received = [];
  const events = [];
  const frames = [];
  const opened = await context.window.api.terminal.open('conn-1', 100, 30, {
    onData: (message) => {
      const bytes = new Uint8Array(message);
      frames.push({ length: bytes.length, first: bytes[0], last: bytes[bytes.length - 1] });
      received.push(bytes[0]);
    },
    onControl: (event) => events.push(event),
  });

  assert.deepEqual(calls, [['terminal_open', {
    connectionId: 'conn-1',
    cols: 100,
    rows: 30,
    onData: '__CHANNEL__:1',
    onControl: '__CHANNEL__:2',
  }]]);
  assert.equal(opened.terminalId, 'term-9');

  // Out-of-order delivery is buffered until the missing index arrives.
  callbacks.get(1)({ index: 1, message: new Uint8Array([66]).buffer });
  assert.deepEqual(received, []);
  callbacks.get(1)({ index: 0, message: new Uint8Array([65]).buffer });
  assert.deepEqual(received, [65, 66]);
  assert.deepEqual(frames, [
    { length: 1, first: 65, last: 65 },
    { length: 1, first: 66, last: 66 },
  ]);

  // A raw frame above the 1 KiB direct-eval threshold (Tauri would deliver it
  // through the fetch channel) must arrive intact and in order.
  const large = new Uint8Array(5000);
  large[0] = 7;
  large[large.length - 1] = 9;
  callbacks.get(1)({ index: 2, message: large.buffer });
  assert.deepEqual(frames[2], { length: 5000, first: 7, last: 9 });

  callbacks.get(2)({ index: 0, message: { type: 'started', terminalId: 'term-9' } });
  assert.equal(events[0].type, 'started');
  callbacks.get(2)({ end: true, index: 1 });
  assert.ok(unregistered.includes(2));

  await context.window.api.terminal.write('term-9', '\u0003');
  await context.window.api.terminal.resize('term-9', 120, 40);
  await context.window.api.terminal.close('term-9');
  await context.window.api.terminal.closeAll();
  assert.deepEqual(calls.slice(1), [
    ['terminal_write', { terminalId: 'term-9', data: '\u0003' }],
    ['terminal_resize', { terminalId: 'term-9', cols: 120, rows: 40 }],
    ['terminal_close', { terminalId: 'term-9' }],
    ['terminal_close_all', {}],
  ]);
});

test('bridge opens local terminals with channels and cleans up on rejection', async () => {
  const calls = [];
  const unregistered = [];
  let nextId = 1;
  let fail = false;
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(plain(args));
          if (fail) throw new Error('boom');
          return { terminalId: 'local-9', cols: 90, rows: 20 };
        },
        transformCallback: () => nextId++,
        unregisterCallback: (id) => { unregistered.push(id); },
      },
    },
    Uint8Array, ArrayBuffer, TextEncoder, TextDecoder, atob, btoa, setTimeout,
  });
  vm.runInContext(read('bridge.js'), context);

  const opened = await context.window.api.localTerminal.open(90, 20, { onData() {}, onControl() {} });
  assert.deepEqual(calls, [['local_terminal_open', {
    cols: 90,
    rows: 20,
    onData: '__CHANNEL__:1',
    onControl: '__CHANNEL__:2',
  }]]);
  assert.equal(opened.terminalId, 'local-9');

  fail = true;
  await assert.rejects(context.window.api.localTerminal.open(80, 24, {}), /boom/);
  assert.deepEqual(unregistered, [3, 4], 'both rejected-open callbacks are released');
});

function installTerminalLibrary(r) {
  const instances = [];
  class Terminal {
    constructor(options) {
      this.options = options || {};
      this.writes = [];
      this.disposed = false;
      this.dataHandlers = [];
      this.resizeHandlers = [];
      instances.push(this);
    }
    loadAddon(addon) { this.addon = addon; }
    open(element) { this.element = element; }
    onData(handler) { this.dataHandlers.push(handler); }
    onResize(handler) { this.resizeHandlers.push(handler); }
    attachCustomKeyEventHandler(handler) { this.customKeyHandler = handler; }
    hasSelection() { return !!this.selection; }
    getSelection() { return this.selectionText || ''; }
    paste(data) { this.pasted = this.pasted || []; this.pasted.push(data); }
    write(data) { this.writes.push(data); }
    reset() { this.resetCount = (this.resetCount || 0) + 1; }
    focus() {}
    dispose() { this.disposed = true; }
    emitData(data) { for (const handler of this.dataHandlers) handler(data); }
    emitResize(size) { for (const handler of this.resizeHandlers) handler(size); }
  }
  class FitAddon {
    fit() {}
    proposeDimensions() { return { cols: 100, rows: 30 }; }
  }
  r.context.Terminal = Terminal;
  r.context.FitAddon = { FitAddon };
  r.context.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  return instances;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('terminal tab opens, streams bytes, forwards input/resize and keeps errors', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const opens = [];
  const writes = [];
  const resizes = [];
  const closes = [];
  r.api.terminal = {
    open: async (connectionId, cols, rows, handlers) => {
      const terminalId = `term-${opens.length + 1}`;
      opens.push({ connectionId, cols, rows, handlers, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
    write: async (...args) => { writes.push(args); },
    resize: async (...args) => { resizes.push(args); },
    close: async (terminalId) => { closes.push(terminalId); },
    closeAll: async () => 0,
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  const pane = r.App.terminal.createTerminal('conn-1', { activate: true, updateCount: true });
  await flush();
  const host = r.App.terminal.hosts.get('conn-1');
  assert.deepEqual(plain(host.ids), [pane.localId]);
  assert.equal(host.activeId, pane.localId);
  assert.deepEqual([opens[0].connectionId, opens[0].cols, opens[0].rows], ['conn-1', 100, 30]);
  assert.equal(pane.status, 'ready');
  assert.equal(pane.backendId, opens[0].terminalId);

  // Raw PTY bytes go to xterm as a Uint8Array (xterm decodes UTF-8 itself).
  opens[0].handlers.onData(new Uint8Array([104, 105, 10]).buffer);
  const term = instances[0];
  assert.deepEqual(Array.from(term.writes[0]), [104, 105, 10]);

  // Input and resize address the backend terminal id, not the connection id.
  term.emitData('\u0003');
  assert.deepEqual(writes[0], [opens[0].terminalId, '\u0003']);
  term.emitResize({ cols: 120, rows: 40 });
  assert.deepEqual(resizes[0], [opens[0].terminalId, 120, 40]);

  // exit + closed update the notice and release the backend entry.
  opens[0].handlers.onControl({ type: 'exit', terminalId: opens[0].terminalId, code: 0, signal: null });
  opens[0].handlers.onControl({ type: 'closed', terminalId: opens[0].terminalId, reason: 'remote', message: '' });
  await flush();
  assert.equal(pane.status, 'closed');
  assert.ok(closes.includes(opens[0].terminalId));
  assert.equal(pane.notice.hidden, false);
  const noticeText = pane.notice.children.map((child) => child.textContent || '').join(' ');
  assert.match(noticeText, new RegExp(r.text('terminal.closed.remote')));
  assert.match(noticeText, new RegExp(r.text('terminal.exit.code', { code: 0 }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Reopen reuses the same tab but opens a fresh terminal id.
  const reopen = pane.notice.children.find((child) => child.tagName === 'BUTTON');
  assert.ok(reopen);
  reopen.listeners.click[0]();
  await flush();
  assert.equal(opens.length, 2);
  assert.equal(pane.status, 'ready');
  assert.equal(pane.backendId, opens[1].terminalId);

  // Events from the replaced channel are ignored (token changed).
  opens[0].handlers.onControl({ type: 'closed', terminalId: opens[0].terminalId, reason: 'local', message: '' });
  assert.equal(pane.status, 'ready');

  // P3: a rejected PTY/shell keeps the error even after `closed(rejected)`.
  opens[1].handlers.onControl({ type: 'error', terminalId: opens[1].terminalId, code: 'terminal', message: 'PTY rejected' });
  opens[1].handlers.onControl({ type: 'closed', terminalId: opens[1].terminalId, reason: 'rejected', message: 'PTY rejected' });
  await flush();
  assert.equal(pane.status, 'closed');
  assert.equal(pane.error.message, 'PTY rejected');
  const rejectedText = pane.notice.children.map((child) => child.textContent || '').join(' ');
  assert.match(rejectedText, /PTY rejected/);
  assert.match(rejectedText, new RegExp(r.text('terminal.closed.rejected')));
});

test('terminal tabs create, switch, close neighbours and enforce the 8 limit', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  installTerminalLibrary(r);
  const toasts = [];
  r.App.toast = (message) => { toasts.push(message); };
  r.api.terminal = {
    open: async (connectionId, cols, rows) => ({
      terminalId: `term-${connectionId}-${cols}`,
      cols,
      rows,
      onData: { cleanup() {} },
      onControl: { cleanup() {} },
    }),
    write: async () => {},
    resize: async () => {},
    close: async () => {},
    closeAll: async () => 0,
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  const first = r.App.terminal.createTerminal('conn-1', { activate: true });
  const second = r.App.terminal.createTerminal('conn-1', { activate: true });
  const third = r.App.terminal.createTerminal('conn-1', { activate: true });
  await flush();
  const host = r.App.terminal.hosts.get('conn-1');
  assert.equal(host.ids.length, 3);
  assert.equal(host.activeId, third.localId);
  const labels = r.node('terminal-tab-list').children.map((tab) => tab.textContent);
  assert.equal(labels.length, 3);
  assert.match(labels[0], new RegExp(r.text('terminal.tab', { n: 1 })));

  // Switching a tab only swaps visibility.
  r.App.terminal.selectPane(first.localId);
  assert.equal(host.activeId, first.localId);
  assert.equal(first.el.hidden, false);
  assert.equal(second.el.hidden, true);

  // Closing the active tab selects its right neighbour.
  r.App.terminal.closeTerminal(first.localId);
  assert.equal(host.ids.length, 2);
  assert.equal(host.activeId, second.localId);
  assert.equal(r.App.terminal.panes.has(first.localId), false);

  // Closing the last two leaves the empty state.
  r.App.terminal.closeTerminal(second.localId);
  assert.equal(host.activeId, third.localId);
  r.App.terminal.closeTerminal(third.localId);
  assert.equal(host.ids.length, 0);
  assert.equal(host.activeId, null);
  assert.equal(r.App.terminal.panes.size, 0);
  assert.equal(r.node('terminal-empty').hidden, false);

  // The ninth tab is refused and the + button states the ceiling.
  for (let index = 0; index < 8; index += 1) {
    r.App.terminal.createTerminal('conn-1', { activate: false, quiet: true });
  }
  assert.equal(host.ids.length, 8);
  const add = r.node('btn-terminal-new');
  const hint = r.node('terminal-limit-hint');
  r.App.terminal.render();
  assert.equal(add.disabled, true);
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, r.text('terminal.limit.hint', { max: 8 }));
  const ninth = r.App.terminal.createActive();
  assert.equal(ninth, null);
  // Drop the async boot toast ("no backend in renderer test") from the capture.
  toasts.length = 0;
  const blocked = r.App.terminal.createActive();
  assert.equal(blocked, null);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0], r.text('terminal.limit', { max: 8 }));
  assert.equal(host.ids.length, 8);
});

test('hosts keep independent tab sets; disconnect remembers and reconnect rebuilds them', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const opens = [];
  const closes = [];
  r.api.terminal = {
    open: async (connectionId, cols, rows) => {
      const terminalId = `term-${opens.length + 1}`;
      opens.push({ connectionId, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
    write: async () => {},
    resize: async () => {},
    close: async (terminalId) => { closes.push(terminalId); },
    closeAll: async () => 0,
  };
  r.App.state.sessions = { 'conn-1': { state: 'connected' }, 'conn-2': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  r.App.state.activeId = 'conn-1';
  const a1 = r.App.terminal.createTerminal('conn-1', { activate: true });
  const a2 = r.App.terminal.createTerminal('conn-1', { activate: true });
  await flush();
  r.App.state.activeId = 'conn-2';
  const b1 = r.App.terminal.createTerminal('conn-2', { activate: true });
  await flush();
  assert.equal(r.App.terminal.panes.size, 3);
  const host1 = r.App.terminal.hosts.get('conn-1');
  assert.equal(host1.activeId, a2.localId);

  // Switching hosts only shows that host's active tab.
  r.App.state.activeId = 'conn-1';
  r.App.terminal.onConnection('conn-1');
  assert.equal(a2.el.hidden, false);
  assert.equal(a1.el.hidden, true);
  assert.equal(b1.el.hidden, true);

  // Disconnect drops the panes but remembers two tabs and the active index.
  r.App.terminal.drop('conn-1');
  assert.equal(r.App.terminal.panes.size, 1);
  assert.equal(host1.ids.length, 0);
  assert.equal(host1.lastCount, 2);
  assert.equal(host1.lastActiveIndex, 1);
  assert.equal(host1.needsRestore, true);
  assert.equal(instances[0].disposed, true);
  assert.equal(instances[1].disposed, true);
  assert.ok(closes.length >= 2);

  // A background reconnect rebuilds the tab set without opening hidden PTYs.
  r.App.state.activeId = 'conn-2';
  const opensBeforeRestore = opens.length;
  r.App.terminal.onSessionReady('conn-1');
  assert.equal(host1.ids.length, 2);
  assert.equal(host1.activeId, host1.ids[1]);
  assert.equal(opens.length, opensBeforeRestore);
  assert.equal(r.App.terminal.panes.size, 3);

  // Selecting the host opens only its active tab.
  r.App.state.activeId = 'conn-1';
  r.App.terminal.onConnection('conn-1');
  await flush();
  assert.equal(opens.length, opensBeforeRestore + 1);
  const rebuiltActive = r.App.terminal.panes.get(host1.activeId);
  assert.equal(rebuiltActive.status, 'ready');

  // Deleting the connection forgets the remembered layout too.
  r.App.state.activeId = 'conn-2';
  r.App.terminal.forget('conn-1');
  assert.equal(r.App.terminal.hosts.has('conn-1'), false);
  assert.equal(r.App.terminal.panes.size, 1);
});

test('rebuilding a background host never steals the active host visibility', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  installTerminalLibrary(r);
  const opens = [];
  r.api.terminal = {
    open: async (connectionId, cols, rows) => {
      const terminalId = `term-${opens.length + 1}`;
      opens.push({ connectionId, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
    write: async () => {},
    resize: async () => {},
    close: async () => {},
    closeAll: async () => 0,
  };
  r.App.state.sessions = { 'conn-1': { state: 'connected' }, 'conn-2': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  r.App.state.activeId = 'conn-1';
  const a = r.App.terminal.createTerminal('conn-1', { activate: true });
  await flush();
  r.App.state.activeId = 'conn-2';
  r.App.terminal.createTerminal('conn-2', { activate: true });
  await flush();
  r.App.state.activeId = 'conn-1';
  r.App.terminal.onConnection('conn-1');

  // conn-2 disconnects and reconnects while conn-1 is on screen.
  r.App.terminal.drop('conn-2');
  r.App.terminal.onSessionReady('conn-2');
  const host2 = r.App.terminal.hosts.get('conn-2');
  assert.equal(host2.ids.length, 1);
  const rebuilt = r.App.terminal.panes.get(host2.ids[0]);
  assert.equal(a.el.hidden, false);
  assert.equal(rebuilt.el.hidden, true);
  // The tab bar still belongs to conn-1, matching the visible pane.
  assert.equal(r.node('terminal-tab-list').children.length, 1);
  assert.equal(r.App.terminal.hosts.get('conn-1').ids.length, 1);
});

test('reconnect with zero remembered tabs keeps the empty state', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  installTerminalLibrary(r);
  const opens = [];
  r.api.terminal = {
    open: async (connectionId, cols, rows) => {
      const terminalId = `term-${opens.length + 1}`;
      opens.push({ connectionId, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
    write: async () => {},
    resize: async () => {},
    close: async () => {},
    closeAll: async () => 0,
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  const pane = r.App.terminal.createTerminal('conn-1', { activate: true });
  await flush();
  r.App.terminal.closeTerminal(pane.localId);
  const host = r.App.terminal.hosts.get('conn-1');
  assert.equal(host.ids.length, 0);
  assert.equal(host.initialized, true);

  // Disconnect with zero tabs, then reconnect: no automatic tab is created.
  r.App.terminal.drop('conn-1');
  assert.equal(host.needsRestore, true);
  assert.equal(host.lastCount, 0);
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.App.terminal.onSessionReady('conn-1');
  assert.equal(host.ids.length, 0);
  // Duplicate ready notifications (manual retry + status poll) must not turn
  // the zero count into an automatic tab either.
  r.App.terminal.onSessionReady('conn-1');
  assert.equal(host.ids.length, 0);
  assert.equal(r.App.terminal.panes.size, 0);
  assert.equal(r.node('terminal-empty').hidden, false);
  assert.equal(opens.length, 1);

  // The New-terminal action remains available and creates tab 1.
  const restored = r.App.terminal.createActive();
  assert.ok(restored);
  await flush();
  assert.equal(host.ids.length, 1);
  assert.equal(opens.length, 2);
});

test('monitor poll rebuilds terminals after auto-reconnect and drops them on a backend drop', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  installTerminalLibrary(r);
  const opens = [];
  r.api.terminal = {
    open: async (connectionId, cols, rows) => {
      const terminalId = `term-${opens.length + 1}`;
      opens.push({ connectionId, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
    write: async () => {},
    resize: async () => {},
    close: async () => {},
    closeAll: async () => 0,
  };
  r.api.forward.list = async () => [];
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  r.App.terminal.createTerminal('conn-1', { activate: true });
  await flush();
  assert.equal(r.App.terminal.panes.size, 1);

  // The bridge delivers no session events: a backend-side drop only reaches
  // the renderer through the status poll, which must drop the panes and keep
  // the count for the next reconnect.
  r.api.session.status = async () => [{ id: 'conn-1', state: 'disconnected' }];
  await r.App.monitor._sample();
  assert.equal(r.App.terminal.panes.size, 0);
  assert.equal(r.App.terminal.hosts.get('conn-1').lastCount, 1);

  // After the automatic reconnect the poll sees 'connected' and rebuilds it.
  r.api.session.status = async () => [{ id: 'conn-1', state: 'connected' }];
  await r.App.monitor._sample();
  await flush();
  assert.equal(r.App.terminal.panes.size, 1);
  assert.deepEqual(opens.map((call) => call.connectionId), ['conn-1', 'conn-1']);
});

test('an in-flight open from a dropped generation is closed, not adopted', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  installTerminalLibrary(r);
  const closes = [];
  let resolveOpen;
  const pending = new Promise((resolve) => { resolveOpen = resolve; });
  r.api.terminal = {
    open: () => pending,
    write: async () => {},
    resize: async () => {},
    close: async (terminalId) => { closes.push(terminalId); },
    closeAll: async () => 0,
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  const pane = r.App.terminal.createTerminal('conn-1', { activate: true });
  assert.equal(pane.status, 'opening');
  await flush(); // the backend open request is now in flight
  // The session drops while the backend channel is still opening.
  r.App.terminal.drop('conn-1');
  assert.equal(r.App.terminal.panes.size, 0);
  resolveOpen({ terminalId: 'term-stale', cols: 100, rows: 30, onData: { cleanup() {} }, onControl: { cleanup() {} } });
  await flush();
  assert.deepEqual(closes, ['term-stale']);
  assert.equal(r.App.terminal.panes.size, 0);
  assert.equal(r.App.terminal.hosts.get('conn-1').needsRestore, true);
});

test('err.not_found is localized instead of leaking the raw backend message', () => {
  const c = createUiContext();
  c.setLang('zh');
  assert.equal(c.App.errMsg({ code: 'not_found', message: 'raw' }), c.t('err.not_found'));
  c.setLang('en');
  assert.equal(c.App.errMsg({ code: 'not_found', message: 'raw' }), c.t('err.not_found'));
  assert.match(c.t('err.not_found'), /no longer exists/);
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

test('bridge routes local fs operations to local_fs_* without an SSH id', async () => {
  const calls = [];
  const responses = {
    local_fs_home: '/C:/Users/me',
    local_fs_list: [{ name: 'Users', path: '/C:/Users', isDir: true, isSymlink: false, len: 0 }],
    local_fs_read: { bytes: 3, mtime: 1, mode: null, base64: 'YWJj' },
    local_fs_write: { path: '/C:/a.txt', isDir: false, size: 2, mtime: 2, mode: null },
    local_fs_upload_begin: { uploadId: 'up-1' },
    local_fs_upload_chunk: { received: 3 },
    local_fs_upload_finish: { path: '/C:/a.bin', isDir: false, size: 3, mtime: 3, mode: null },
    local_fs_upload_abort: { removed: true },
    local_fs_download: { localPath: 'C:\\downloads\\a.txt', size: 3 },
    local_download_dir: { dir: 'C:\\downloads', source: 'env' },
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

  assert.equal(await fs.home('local'), '/C:/Users/me');
  const listed = await fs.list('local', '/C:');
  assert.equal(listed.entries[0].path, '/C:/Users');
  const content = await fs.read('local', '/C:/a.txt');
  assert.equal(content.content, 'abc');
  await fs.write('local', '/C:/a.txt', 'hi');
  await fs.mkdir('local', '/C:/new', { recursive: true });
  await fs.rename('local', '/C:/a', '/C:/b', { overwrite: true });
  await fs.remove('local', '/C:/a', { recursive: true });

  const upload = await fs.uploadBegin('local', '/C:/a.bin', 3, false);
  assert.equal(upload.uploadId, 'up-1');
  await fs.uploadChunk('local', upload.uploadId, 'YWJj');
  await fs.uploadFinish('local', upload.uploadId);
  await fs.uploadAbort('local', 'up-2');

  const downloaded = await fs.download('local', '/C:/a.txt');
  assert.equal(downloaded.localPath, 'C:\\downloads\\a.txt');

  const commands = calls.map((call) => call[0]);
  for (const command of ['local_fs_home', 'local_fs_list', 'local_fs_read', 'local_fs_write',
    'local_fs_mkdir', 'local_fs_rename', 'local_fs_remove', 'local_fs_upload_begin',
    'local_fs_upload_chunk', 'local_fs_upload_finish', 'local_fs_upload_abort',
    'local_fs_download']) {
    assert.ok(commands.includes(command), `${command} is routed`);
  }
  assert.equal(commands.some((command) => command.startsWith('sftp_')), false,
    'local targets never reach the SFTP commands');
  for (const call of calls) {
    assert.equal(Object.prototype.hasOwnProperty.call(call[1] || {}, 'connectionId'), false,
      `${call[0]} carries no SSH connection id`);
  }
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

test('jump editor renders imported hops outermost-first with a route preview', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-1' }; };

  r.App.connections.openForm({
    id: 'conn-1', name: 'chain', host: 'target.example', port: 22, username: 'me',
    authType: 'agent', hostKeyPolicy: 'tofu',
    jump: [
      {
        host: 'bastion1', port: 2222, username: 'jump1', authType: 'key',
        privateKeyPath: '/home/jump1/.ssh/id_ed25519',
        has_password: false, has_passphrase: true, has_private_key: false,
      },
      {
        host: 'bastion2', port: 22, username: 'jump2', authType: 'password',
        privateKeyPath: '', has_password: true, has_passphrase: false, has_private_key: false,
      },
    ],
  });
  const list = findByClass(r.created, 'jump-list').pop();
  const rows = within(list, 'jump-row');
  assert.equal(rows.length, 2, 'one row per imported hop');
  assert.equal(within(rows[0], 'jump-host')[0].value, 'bastion1');
  assert.equal(within(rows[0], 'jump-port')[0].value, '2222');
  assert.equal(within(rows[0], 'jump-username')[0].value, 'jump1');
  assert.equal(within(rows[0], 'jump-keypath')[0].value, '/home/jump1/.ssh/id_ed25519');
  assert.equal(within(rows[0], 'jump-passphrase')[0].placeholder, r.text('ph.passphrase.saved'));
  assert.equal(within(rows[1], 'jump-password')[0].placeholder, r.text('ph.password.saved'));
  assert.equal(within(rows[0], 'jump-auth-key')[0].classList.contains('checked'), true);
  assert.equal(within(rows[1], 'jump-auth-password')[0].classList.contains('checked'), true);
  // Stored inline key / passphrase rows are offered for explicit clearing.
  assert.equal(within(rows[0], 'jump-clear-passphrase').length, 1);
  assert.equal(within(rows[0], 'jump-clear-key').length, 0);
  assert.equal(within(rows[1], 'jump-clear-password').length, 1);

  const route = findByClass(r.created, 'jump-route').pop();
  assert.equal(route.textContent, r.text('conn.jump.route', {
    route: 'jump1@bastion1:2222 → jump2@bastion2:22 → target.example:22',
  }));
  // The preview follows live edits to the target endpoint. The target host is
  // created before any hop row, so the first matching input is the target.
  const targetHost = r.created.find((element) => element.placeholder === r.text('ph.host'));
  targetHost.value = 'other.example';
  targetHost.listeners.input[0]();
  assert.match(findByClass(r.created, 'jump-route').pop().textContent, /other\.example:22$/);

  const add = findByClass(r.created, 'jump-add').pop();
  assert.equal(add.disabled, false, 'two hops leave room for two more');

  // Untouched hops must keep their stored secrets: no password/passphrase/
  // privateKey key at all, only the identity and key path.
  await submit(r);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].jump, [
    { host: 'bastion1', port: 2222, username: 'jump1', authType: 'key', privateKeyPath: '/home/jump1/.ssh/id_ed25519' },
    { host: 'bastion2', port: 22, username: 'jump2', authType: 'password', privateKeyPath: '' },
  ]);
});

test('jump editor adds, reorders and removes hops outermost-first', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-new' }; };

  r.App.connections.openForm(null);
  r.findByPlaceholder('ph.host').value = 'target.example';
  r.findByPlaceholder('ph.username').value = 'me';
  const add = findByClass(r.created, 'jump-add').pop();
  const list = findByClass(r.created, 'jump-list').pop();
  const rows = () => within(list, 'jump-row');
  const fillHop = (row, host, user, password) => {
    within(row, 'jump-host')[0].value = host;
    within(row, 'jump-username')[0].value = user;
    within(row, 'jump-password')[0].value = password;
  };

  add.listeners.click[0]();
  fillHop(rows()[0], 'bastion1', 'j1', 'p1');
  add.listeners.click[0]();
  fillHop(rows()[1], 'bastion2', 'j2', 'p2');
  add.listeners.click[0]();
  fillHop(rows()[2], 'bastion3', 'j3', 'p3');
  assert.deepEqual(rows().map((row) => within(row, 'jump-host')[0].value), ['bastion1', 'bastion2', 'bastion3']);

  // Moving a row rewrites the connection order, not only its position.
  within(rows()[2], 'jump-up')[0].listeners.click[0]();
  assert.deepEqual(rows().map((row) => within(row, 'jump-host')[0].value), ['bastion1', 'bastion3', 'bastion2']);
  within(rows()[1], 'jump-up')[0].listeners.click[0]();
  assert.deepEqual(rows().map((row) => within(row, 'jump-host')[0].value), ['bastion3', 'bastion1', 'bastion2']);

  // Removing the middle hop detaches only that row.
  within(rows()[1], 'jump-remove')[0].listeners.click[0]();
  assert.deepEqual(rows().map((row) => within(row, 'jump-host')[0].value), ['bastion3', 'bastion2']);

  await submit(r);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].jump.map((hop) => hop.host), ['bastion3', 'bastion2']);
  assert.deepEqual(saves[0].jump[0], {
    host: 'bastion3', port: 22, username: 'j3', authType: 'password', privateKeyPath: '', password: 'p3',
  });
});

test('jump gather keeps stored secrets, clears with null and replaces strings', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-1' }; };
  const base = {
    id: 'conn-1', host: 't.example', port: 22, username: 'me', authType: 'agent', hostKeyPolicy: 'tofu',
    jump: [{
      host: 'h1', port: 22, username: 'u1', authType: 'key', privateKeyPath: '/k1',
      has_password: true, has_passphrase: true, has_private_key: true,
    }],
  };

  r.App.connections.openForm(base);
  let row = within(findByClass(r.created, 'jump-list').pop(), 'jump-row')[0];
  await submit(r);
  let hop = saves[0].jump[0];
  assert.equal(Object.prototype.hasOwnProperty.call(hop, 'password'), false, 'undefined keeps the stored password');
  assert.equal(Object.prototype.hasOwnProperty.call(hop, 'passphrase'), false, 'undefined keeps the stored passphrase');
  assert.equal(Object.prototype.hasOwnProperty.call(hop, 'privateKey'), false, 'undefined keeps the stored inline key');
  assert.equal(hop.privateKeyPath, '/k1');

  // Explicit clear checkboxes emit null (the bridge turns it into clear*).
  for (const className of ['jump-clear-password', 'jump-clear-passphrase', 'jump-clear-key']) {
    const checkbox = within(row, className)[0];
    checkbox.checked = true;
    checkbox.listeners.change[0]();
  }
  await submit(r);
  hop = saves[1].jump[0];
  assert.equal(hop.password, null);
  assert.equal(hop.passphrase, null);
  assert.equal(hop.privateKey, null);

  // A typed secret replaces the stored one.
  r.App.connections.openForm({ ...base, jump: [{ ...base.jump[0], has_private_key: false }] });
  row = within(findByClass(r.created, 'jump-list').pop(), 'jump-row')[0];
  within(row, 'jump-passphrase')[0].value = 'new-secret';
  await submit(r);
  assert.equal(saves[2].jump[0].passphrase, 'new-secret');
  assert.equal(Object.prototype.hasOwnProperty.call(saves[2].jump[0], 'password'), false);

  r.App.connections.openForm({
    ...base,
    authType: 'password',
    jump: [{ ...base.jump[0], authType: 'password', privateKeyPath: '' }],
  });
  row = within(findByClass(r.created, 'jump-list').pop(), 'jump-row')[0];
  within(row, 'jump-password')[0].value = 'new-pass';
  await submit(r);
  assert.equal(saves[3].jump[0].password, 'new-pass');
  assert.equal(Object.prototype.hasOwnProperty.call(saves[3].jump[0], 'passphrase'), false);
});

test('jump identity edits clear saved placeholders and require re-entry', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-1' }; };
  const base = {
    id: 'conn-1', host: 'target.example', port: 22, username: 'me', authType: 'agent', hostKeyPolicy: 'tofu',
    jump: [{
      host: 'bastion', port: 22, username: 'jump', authType: 'password', privateKeyPath: '',
      has_password: true, has_passphrase: false, has_private_key: false,
    }],
  };
  const errorText = () => findByClass(r.created, 'conn-form-error').pop().textContent;
  for (const [className, nextValue] of [['jump-host', 'bastion2'], ['jump-port', '2222'], ['jump-username', 'ops']]) {
    r.App.connections.openForm(base);
    const row = within(findByClass(r.created, 'jump-list').pop(), 'jump-row')[0];
    const password = within(row, 'jump-password')[0];
    assert.equal(password.placeholder, r.text('ph.password.saved'), `${className} starts with the saved marker`);
    const field = within(row, className)[0];
    field.value = nextValue;
    // Validation compares the current value even before the input event fires.
    await submit(r);
    assert.equal(errorText(), r.text('conn.jump.error.password'), `${className} cannot save blank`);
    assert.equal(saves.length, 0);
    field.listeners.input[0]();
    assert.equal(password.placeholder, r.text('ph.password'), `${className} drops the saved placeholder`);
    assert.equal(within(row, 'jump-clear-password')[0].parent.hidden, true, 'the clear row belongs to the old identity');
    password.value = `fresh-${className}`;
    await submit(r);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].jump[0].password, `fresh-${className}`);
    saves.length = 0;
  }
});

test('jump identity edits stop an inline key from satisfying validation', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-1' }; };
  const errorText = () => findByClass(r.created, 'conn-form-error').pop().textContent;
  r.App.connections.openForm({
    id: 'conn-1', host: 'target.example', port: 22, username: 'me', authType: 'agent', hostKeyPolicy: 'tofu',
    jump: [{
      host: 'bastion', port: 22, username: 'jump', authType: 'key', privateKeyPath: '',
      has_password: false, has_passphrase: false, has_private_key: true,
    }],
  });
  const row = within(findByClass(r.created, 'jump-list').pop(), 'jump-row')[0];
  const hopHost = within(row, 'jump-host')[0];
  hopHost.value = 'bastion2';
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.error.key'), 'the old identity key no longer counts');
  assert.equal(saves.length, 0);
  hopHost.listeners.input[0]();
  assert.equal(within(row, 'jump-clear-key')[0].parent.hidden, true);
  within(row, 'jump-keypath')[0].value = '/new/bastion2_key';
  await submit(r);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].jump[0].privateKeyPath, '/new/bastion2_key');
  assert.equal(Object.prototype.hasOwnProperty.call(saves[0].jump[0], 'privateKey'), false);
});

test('jump validation rejects loops, bad credentials and oversized chains without saving', async () => {
  const r = createRenderer();
  const saves = [];
  r.api.connections.save = async (input) => { saves.push(plain(input)); return { ...input, id: 'conn-new' }; };
  const errorText = () => findByClass(r.created, 'conn-form-error').pop().textContent;

  r.App.connections.openForm(null);
  const targetHost = r.findByPlaceholder('ph.host');
  const targetUser = r.findByPlaceholder('ph.username');
  const targetPort = r.created.find((element) => element.type === 'number');
  targetHost.value = 'target.example';
  targetUser.value = 'me';
  const add = findByClass(r.created, 'jump-add').pop();
  const list = findByClass(r.created, 'jump-list').pop();
  let rows = within(list, 'jump-row');

  add.listeners.click[0]();
  rows = within(list, 'jump-row');
  assert.equal(rows.length, 1);

  // A hop identical to the target is a loop.
  within(rows[0], 'jump-host')[0].value = 'target.example';
  within(rows[0], 'jump-username')[0].value = 'u1';
  within(rows[0], 'jump-password')[0].value = 'p1';
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.loop'));
  assert.equal(within(rows[0], 'jump-error')[0].textContent, r.text('conn.jump.loop'), 'the row shows its own error');
  assert.equal(saves.length, 0, 'nothing is saved while the chain is invalid');

  // Adjacent hops on the same host/port but different login users are distinct.
  within(rows[0], 'jump-host')[0].value = 'bastion1';
  add.listeners.click[0]();
  rows = within(list, 'jump-row');
  assert.equal(rows.length, 2);
  within(rows[1], 'jump-host')[0].value = 'bastion1';
  within(rows[1], 'jump-username')[0].value = 'u2';
  within(rows[1], 'jump-password')[0].value = 'p2';
  await submit(r);
  assert.equal(saves.length, 1, 'another user on the same hop host is allowed');

  // Repeating the login identity (username compared case-insensitively) is a loop.
  within(rows[1], 'jump-username')[0].value = 'U1';
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.loop'));

  // Port range, then the credential rule of the selected method.
  within(rows[1], 'jump-host')[0].value = 'bastion2';
  within(rows[1], 'jump-port')[0].value = '70000';
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.error.port'));

  within(rows[1], 'jump-port')[0].value = '22';
  within(rows[1], 'jump-password')[0].value = '';
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.error.password'));

  within(rows[1], 'jump-auth-key')[0].listeners.click[0]();
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.error.key'));

  // The target port uses the same range.
  targetPort.value = '70000';
  await submit(r);
  assert.equal(errorText(), r.text('err.port'));
  assert.equal(saves.length, 1, 'the target port is checked before saving');
  targetPort.value = '22';

  // Four hops is the cap: adding is disabled and every save stays rejected.
  for (let index = 0; index < 2; index += 1) {
    add.listeners.click[0]();
    rows = within(list, 'jump-row');
    const row = rows[rows.length - 1];
    within(row, 'jump-host')[0].value = `bastion-extra-${index}`;
    within(row, 'jump-username')[0].value = 'u';
    within(row, 'jump-password')[0].value = 'p';
  }
  rows = within(list, 'jump-row');
  assert.equal(rows.length, 4);
  assert.equal(add.disabled, true);
  add.listeners.click[0]();
  assert.equal(within(list, 'jump-row').length, 4);
  assert.equal(errorText(), r.text('conn.jump.max'));
  // Four hops are still a valid chain once each hop has its credentials.
  within(rows[1], 'jump-auth-password')[0].listeners.click[0]();
  within(rows[1], 'jump-password')[0].value = 'p2';
  await submit(r);
  assert.equal(saves.length, 2);
  assert.equal(saves[1].jump.length, 4);

  // An imported profile above the cap still renders every hop so one can be
  // removed, but it cannot be saved until it fits.
  r.App.connections.openForm({
    id: 'conn-many', host: 'target.example', port: 22, username: 'me', authType: 'agent', hostKeyPolicy: 'tofu',
    jump: Array.from({ length: 5 }, (_, index) => ({
      host: `bastion-${index}`, port: 22, username: 'u', authType: 'key', privateKeyPath: `/k${index}`,
      has_password: false, has_passphrase: false, has_private_key: false,
    })),
  });
  const bigList = findByClass(r.created, 'jump-list').pop();
  assert.equal(within(bigList, 'jump-row').length, 5);
  assert.equal(findByClass(r.created, 'jump-add').pop().disabled, true);
  await submit(r);
  assert.equal(errorText(), r.text('conn.jump.max'));
  assert.equal(saves.length, 2, 'the oversized chain is never saved');
});

test('bridge normalizes jump credential flags and clear sentinels', async () => {
  const calls = [];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'connections_list') {
            return [{
              id: 'conn-1', host: 't.example', port: 22, username: 'me', authType: 'agent',
              hasPassword: false, hasPassphrase: false, hasPrivateKey: false,
              jump: [{
                host: 'bastion', port: 2222, username: 'jump', authType: 'key', privateKeyPath: '/k', agent: '',
                hasPassword: true, hasPassphrase: false, hasPrivateKey: true,
              }],
            }];
          }
          if (command === 'connection_save') return { ...args.input, id: 'conn-1' };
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
  const api = context.window.api;

  // Profile hops expose snake_case flags to the shared editor and keep the
  // remaining fields (including the camelCase originals) untouched.
  const [profile] = await api.connections.list();
  assert.deepEqual(plain(profile.jump[0]), {
    host: 'bastion',
    port: 2222,
    username: 'jump',
    authType: 'key',
    privateKeyPath: '/k',
    agent: '',
    hasPassword: true,
    hasPassphrase: false,
    hasPrivateKey: true,
    has_password: true,
    has_passphrase: false,
    has_private_key: true,
  });
  assert.equal(profile.has_password, false);

  await api.connections.save({
    id: 'conn-1', host: 't.example', port: 22, username: 'me', authType: 'password',
    password: null,
    jump: [
      { host: 'h1', port: 22, username: 'u1', authType: 'password', privateKeyPath: '', password: null },
      { host: 'h2', port: 22, username: 'u2', authType: 'key', privateKeyPath: '/k2', passphrase: null, privateKey: null },
      { host: 'h3', port: 22, username: 'u3', authType: 'password', privateKeyPath: '', password: 'p3' },
    ],
  });
  const input = calls.find(([command]) => command === 'connection_save')[1].input;
  assert.equal(input.homeDir, '');
  assert.equal(input.clearPassword, true);
  assert.equal(Object.prototype.hasOwnProperty.call(input, 'password'), false);
  assert.deepEqual(plain(input.jump[0]), {
    host: 'h1', port: 22, username: 'u1', authType: 'password', privateKeyPath: '', clearPassword: true,
  });
  assert.deepEqual(plain(input.jump[1]), {
    host: 'h2', port: 22, username: 'u2', authType: 'key', privateKeyPath: '/k2',
    clearPassphrase: true, clearPrivateKey: true,
  });
  assert.deepEqual(plain(input.jump[2]), {
    host: 'h3', port: 22, username: 'u3', authType: 'password', privateKeyPath: '', password: 'p3',
  });
});

test('forward form submits local, remote and dynamic definitions', async () => {
  const r = createRenderer();
  vm.runInContext(read('ports.js'), r.context);
  const added = [];
  r.api.forward.add = async (id, definition) => {
    added.push([id, plain(definition)]);
    return { id: 'fwd-new', status: 'active', label: 'new', ...plain(definition) };
  };
  r.App.state.activeId = 'conn-1';
  r.App.ports.openForm();

  const radioRow = findByClass(r.created, 'radio-row').pop();
  const labels = radioRow.children;
  assert.deepEqual(labels.map((label) => label.textContent), [
    r.text('fwd.local'), r.text('fwd.remote'), r.text('fwd.dynamic'),
  ]);
  // B3 is complete: every type is selectable, carries its own hint and never
  // shows the retired pending marker.
  for (const label of labels) {
    assert.equal(label.classList.contains('unavailable'), false);
    assert.doesNotMatch(label.title, /B3|pending/);
  }
  assert.ok(labels[0].classList.contains('checked'));

  const numbers = r.created.filter((element) => element.type === 'number');
  const bindPort = numbers[0];
  const destPort = numbers[1];
  const destRow = destPort.parent.parent;
  assert.equal(bindPort.value, '8080');
  assert.equal(destRow.hidden, false);

  // Switching to dynamic hides the target row and picks the SOCKS port.
  labels[2].listeners.click[0]();
  assert.equal(labels[2].classList.contains('checked'), true);
  assert.equal(labels[0].classList.contains('checked'), false);
  assert.equal(labels[0].title, r.text('fwd.local.hint'));
  assert.equal(bindPort.value, '1080');
  assert.equal(destRow.hidden, true);

  await submit(r);
  assert.deepEqual(added[0], ['conn-1', {
    type: 'dynamic', bindHost: '127.0.0.1', bindPort: 1080, group: '',
  }]);

  // Switching to remote restores the destination fields and submits them.
  labels[1].listeners.click[0]();
  assert.equal(destRow.hidden, false);
  assert.equal(bindPort.value, '8080');
  bindPort.value = '9000';
  destPort.value = '5432';
  await submit(r);
  assert.deepEqual(added[1], ['conn-1', {
    type: 'remote', bindHost: '127.0.0.1', bindPort: 9000, group: '',
    destHost: '127.0.0.1', destPort: 5432,
  }]);

  // Out-of-range ports are rejected before the backend sees them.
  bindPort.value = '70000';
  await submit(r);
  assert.equal(findByClass(r.created, 'form-error').pop().textContent, r.text('err.bindPort'));
  assert.equal(added.length, 2);
  bindPort.value = '9000';
  destPort.value = '0';
  await submit(r);
  assert.equal(findByClass(r.created, 'form-error').pop().textContent, r.text('err.destPort'));
  assert.equal(added.length, 2);

  labels[0].listeners.click[0]();
  assert.equal(destRow.hidden, false);
  assert.equal(bindPort.value, '9000', 'a local/remote switch keeps the typed port');
  destPort.value = '80';
  await submit(r);
  assert.deepEqual(added[2], ['conn-1', {
    type: 'local', bindHost: '127.0.0.1', bindPort: 9000, group: '',
    destHost: '127.0.0.1', destPort: 80,
  }]);
});

test('exposed forward rows keep a warning badge while loopback rows do not', () => {
  const r = createRenderer();
  // updateLive uses descendant lookups the shim does not model.
  r.node('view-ports').hidden = true;
  r.context.fmtBytes = (value) => String(value);
  vm.runInContext(read('ports.js'), r.context);
  r.App.state.activeId = 'conn-1';
  r.App.state.forwards = [
    { id: 'fwd-dyn-exposed', type: 'dynamic', status: 'stopped', bindHost: '0.0.0.0', bindPort: 1080, exposed: true, group: '' },
    { id: 'fwd-dyn-loop', type: 'dynamic', status: 'stopped', bindHost: '127.0.0.1', bindPort: 1081, exposed: false, group: '' },
    { id: 'fwd-remote-exposed', type: 'remote', status: 'stopped', bindHost: '0.0.0.0', bindPort: 9000, destHost: '127.0.0.1', destPort: 80, exposed: true, group: '' },
    { id: 'fwd-local-loop', type: 'local', status: 'stopped', bindHost: 'localhost', bindPort: 8080, destHost: '127.0.0.1', destPort: 80, exposed: false, group: '' },
  ];
  r.App.ports.render();

  const rows = r.node('ports-body').children.filter((node) => node.tagName === 'TR');
  assert.equal(rows.length, 4);
  const badges = rows.map((row) => within(row, 'fwd-exposed'));
  // 127.0.0.1/localhost rows never warn; both non-loopback rows do.
  assert.equal(badges[1].length, 0);
  assert.equal(badges[3].length, 0);
  assert.equal(badges[0].length, 1);
  assert.equal(badges[2].length, 1);
  assert.equal(badges[0][0].title, r.text('fwd.exposed.dynamic'));
  assert.equal(badges[2][0].title, r.text('fwd.exposed.network'));
  assert.match(badges[0][0].title, /SOCKS5/);

  // The badge is rebuilt on a language switch, so its tooltip follows the UI.
  r.context.setLang('en');
  // The shim's innerHTML setter does not clear children like a real DOM.
  r.node('ports-body').children.length = 0;
  r.App.ports.render();
  const english = r.node('ports-body').children
    .filter((node) => node.tagName === 'TR')
    .map((row) => within(row, 'fwd-exposed'));
  assert.equal(english[1].length, 0);
  assert.equal(english[3].length, 0);
  assert.equal(english[0][0].title, r.text('fwd.exposed.dynamic'));
  assert.match(english[0][0].title, /unauthenticated/);
  assert.equal(english[2][0].title, r.text('fwd.exposed.network'));
});

test('exposed warning copy exists symmetrically in zh and en', () => {
  const c = createUiContext();
  const keys = ['fwd.exposed.dynamic', 'fwd.exposed.network'];

  c.setLang('zh');
  const zh = keys.map((key) => {
    assert.equal(c.hasText(key), true, key);
    const text = c.t(key);
    assert.notEqual(text, key);
    assert.ok(text.length > 0, key);
    return text;
  });
  assert.equal(zh[0], 'SOCKS5 未认证，将对网络开放');
  assert.equal(zh[1], '监听地址将对局域网/远端网络开放');

  c.setLang('en');
  const en = keys.map((key) => {
    assert.equal(c.hasText(key), true, key);
    const text = c.t(key);
    assert.notEqual(text, key);
    assert.ok(text.length > 0, key);
    return text;
  });
  assert.match(en[0], /SOCKS5.*unauthenticated/i);
  assert.match(en[1], /Listen address.*network/i);
  for (let index = 0; index < keys.length; index += 1) {
    assert.notEqual(zh[index], en[index], keys[index]);
  }
});

test('restore switch persists per connection and disables without one', async () => {
  const r = createRenderer();
  const { App } = r;
  const box = r.node('chk-restore-forwards');
  const calls = [];
  const toasts = [];
  App.toast = (message, options) => toasts.push({ message, ...(options || {}) });
  r.api.connections.setRestoreForwards = async (id, enabled) => {
    calls.push([id, enabled]);
    return true;
  };
  App.state.connections = [
    { id: 'conn-1', restoreForwards: true },
    { id: 'conn-2', restoreForwards: false },
  ];

  App.state.activeId = 'conn-1';
  App.syncRestoreForwards();
  assert.equal(box.disabled, false);
  assert.equal(box.checked, true);

  box.checked = false;
  await box.listeners.change[0]();
  assert.deepEqual(calls, [['conn-1', false]]);
  assert.equal(App.state.connections[0].restoreForwards, false);
  assert.equal(box.checked, false);
  assert.equal(box.disabled, false);
  assert.equal(toasts.at(-1).message, r.text('toast.restoreOff'));

  // Another profile mirrors its own saved value.
  App.state.activeId = 'conn-2';
  App.syncRestoreForwards();
  assert.equal(box.checked, false);
  box.checked = true;
  await box.listeners.change[0]();
  assert.deepEqual(calls[1], ['conn-2', true]);
  assert.equal(App.state.connections[1].restoreForwards, true);
  assert.equal(toasts.at(-1).message, r.text('toast.restoreOn'));

  // A rejected write keeps the stored value.
  r.api.connections.setRestoreForwards = async () => { throw new Error('save failed'); };
  App.syncRestoreForwards();
  box.checked = false;
  await box.listeners.change[0]();
  assert.equal(box.checked, true, 'the checkbox falls back to the saved value');
  assert.equal(App.state.connections[1].restoreForwards, true);

  // No active connection: the switch is disabled and writes nothing.
  App.state.activeId = null;
  App.syncRestoreForwards();
  assert.equal(box.disabled, true);
  const before = calls.length;
  await box.listeners.change[0]();
  assert.equal(calls.length, before);
});

test('bridge starts every forward kind through forward_start', async () => {
  const calls = [];
  let rows = [
    { id: 'fwd-local', type: 'local', status: 'stopped', bindHost: '127.0.0.1', bindPort: 8080, destHost: '127.0.0.1', destPort: 80 },
    { id: 'fwd-remote', type: 'remote', status: 'stopped', bindHost: '127.0.0.1', bindPort: 9000, destHost: '127.0.0.1', destPort: 80 },
    { id: 'fwd-dynamic', type: 'dynamic', status: 'stopped', bindHost: '127.0.0.1', bindPort: 1080, destHost: '', destPort: 0 },
    { id: 'fwd-fail', type: 'remote', status: 'stopped', bindHost: '127.0.0.1', bindPort: 9100, destHost: '127.0.0.1', destPort: 80 },
  ];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'forwards_list') return rows.map((row) => ({ ...row }));
          if (command === 'forwards_save') {
            rows = args.forwards.map((row) => ({ ...row }));
            return rows;
          }
          if (command === 'forward_start') {
            if (args.forwardId === 'fwd-fail') throw { code: 'forward', message: 'refused' };
            return { id: args.forwardId, status: 'active', label: 'started' };
          }
          if (command === 'tunnel_stop') return {};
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
  const forward = context.window.api.forward;

  const listed = await forward.list('conn-1');
  assert.deepEqual(listed.map((row) => row.status), ['stopped', 'stopped', 'stopped', 'stopped']);
  assert.equal(listed.some((row) => 'error' in row), false, 'no B3 degradation is injected');

  for (const id of ['fwd-local', 'fwd-remote', 'fwd-dynamic']) {
    const started = await forward.start('conn-1', id);
    assert.equal(started.status, 'active');
  }
  assert.deepEqual(
    calls.filter(([command]) => command === 'forward_start').map(([, args]) => args.forwardId),
    ['fwd-local', 'fwd-remote', 'fwd-dynamic'],
  );
  assert.equal(calls.some(([command]) => command === 'tunnel_start'), false);

  // add persists the definition, then returns the forward_start view.
  const added = await forward.add('conn-1', { type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0, group: '' });
  const saved = calls.filter(([command]) => command === 'forwards_save').pop()[1];
  assert.equal(saved.forwards.length, 5);
  assert.equal(added.id, saved.forwards[4].id);
  assert.equal(added.status, 'active');
  assert.equal(calls.at(-1)[0], 'forward_start');

  // restart starts the saved definition by id.
  const restarted = await forward.restart('conn-1', 'fwd-remote');
  assert.deepEqual(calls.at(-1), ['forward_start', { connectionId: 'conn-1', forwardId: 'fwd-remote' }]);
  assert.equal(restarted.status, 'active');

  // Batch failures use the same { code, message } shape as command errors.
  const batch = await forward.batch('conn-1', { action: 'start', ids: ['fwd-local', 'fwd-fail'] });
  assert.equal(batch.succeeded, 1);
  assert.deepEqual(plain(batch.failed), [
    { id: 'fwd-fail', error: { code: 'forward', message: 'refused' } },
  ]);
  assert.equal(batch.forwards.length, 5, 'the refreshed list is returned after the loop');
});

test('bridge rolls a saved forward back out when its start fails', async () => {
  const calls = [];
  let rows = [
    { id: 'fwd-a', type: 'local', status: 'stopped', bindHost: '127.0.0.1', bindPort: 8080, destHost: '127.0.0.1', destPort: 80 },
    { id: 'fwd-b', type: 'remote', status: 'stopped', bindHost: '127.0.0.1', bindPort: 9000, destHost: '127.0.0.1', destPort: 80 },
  ];
  let rollbackFailOnSave = -1;
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => {
          calls.push([command, plain(args)]);
          if (command === 'forwards_list') return rows.map((row) => ({ ...row }));
          if (command === 'forwards_save') {
            const saveIndex = calls.filter(([name]) => name === 'forwards_save').length;
            // Target a specific save so the failure lands on the rollback.
            if (rollbackFailOnSave === saveIndex) throw { code: 'internal', message: 'save failed' };
            rows = args.forwards.map((row) => ({ ...row }));
            return rows;
          }
          if (command === 'forward_start') throw { code: 'forward', message: 'refused' };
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
  const forward = context.window.api.forward;

  await assert.rejects(
    () => forward.add('conn-1', {
      type: 'remote', bindHost: '127.0.0.1', bindPort: 9100, destHost: '127.0.0.1', destPort: 80, group: '',
    }),
    (error) => error.code === 'forward' && error.message === 'refused',
    'the original start error must survive the rollback',
  );
  const saves = calls.filter(([name]) => name === 'forwards_save');
  assert.equal(saves.length, 2, 'the failed add must be rolled back');
  assert.equal(saves[0][1].forwards.length, 3);
  assert.equal(saves[1][1].forwards.length, 2);
  assert.deepEqual(plain(saves[1][1].forwards.map((row) => row.id)), ['fwd-a', 'fwd-b']);
  assert.equal(calls.at(-1)[0], 'forwards_save');
  // The stored list is the pre-add list: the failed row is gone, not duplicated.
  assert.deepEqual(plain(rows.map((row) => row.id)), ['fwd-a', 'fwd-b']);
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);

  // A rollback that itself fails is best effort: the start error still wins.
  // First add used saves 1 (append) and 2 (rollback); the next rollback is 4.
  rollbackFailOnSave = 4;
  await assert.rejects(
    () => forward.add('conn-1', {
      type: 'local', bindHost: '127.0.0.1', bindPort: 8080, destHost: '127.0.0.1', destPort: 80, group: '',
    }),
    (error) => error.code === 'forward' && error.message === 'refused',
  );
});

test('forward form refreshes and stays retryable when a new forward fails to start', async () => {
  const r = createRenderer();
  const rows = [{
    id: 'fwd-existing', type: 'local', status: 'stopped',
    bindHost: '127.0.0.1', bindPort: 8080, destHost: '127.0.0.1', destPort: 80,
  }];
  let fail = true;
  const added = [];
  r.api.forward.list = async () => rows.map((row) => ({ ...row }));
  r.api.forward.add = async (id, definition) => {
    added.push(plain(definition));
    if (fail) throw { code: 'forward', message: 'refused' };
    return { id: 'fwd-new', status: 'active', label: 'new', ...plain(definition) };
  };
  // ports.js render uses these ui helpers that the shim does not define.
  r.context.fmtBytes = (value) => String(value);
  r.context.fmtTime = () => '';
  r.context.CSS = { escape: (value) => String(value) };
  r.App.monitor.rates = {};
  // The shim treats every #selector as an element id; a descendant selector
  // (the per-row traffic lookup) must miss like a real DOM with no rows.
  const documentStub = r.context.document;
  const queryById = documentStub.querySelector.bind(documentStub);
  documentStub.querySelector = (selector) => (String(selector).includes(' ') ? null : queryById(selector));
  vm.runInContext(read('ports.js'), r.context);
  r.App.state.activeId = 'conn-1';
  r.App.state.forwards = rows.slice();
  r.App.ports.openForm();
  await submit(r);

  assert.equal(added.length, 1);
  assert.equal(findByClass(r.created, 'form-error').pop().textContent, 'refused');
  // The failed add was rolled back and the list refreshed: no duplicate row.
  assert.deepEqual(plain(r.App.state.forwards.map((row) => row.id)), ['fwd-existing']);
  assert.equal(new Set(r.App.state.forwards.map((row) => row.id)).size, r.App.state.forwards.length);

  // The form stays open, so the same values can be submitted again.
  fail = false;
  await submit(r);
  assert.equal(added.length, 2);
  assert.deepEqual(added[1], added[0]);
});

test('forward errors localize their codes and fall back to the raw message', async () => {
  const c = createUiContext();
  const { App } = c;

  // zh default: the refusal explains port/serving causes instead of showing
  // the backend's English text.
  assert.equal(App.errMsg({ code: 'forward', message: 'Remote forward was refused' }), c.t('err.forward'));
  assert.match(App.errMsg({ code: 'forward', message: 'x' }), /端口可能已被占用/);
  assert.equal(App.errMsg({ code: 'EINVAL', message: 'bad listen port' }), c.t('err.EINVAL'));
  assert.notEqual(c.t('err.EINVAL'), 'err.EINVAL');
  assert.notEqual(c.t('err.forward'), 'err.forward');
  // A fixed-port timeout names the operation; a generic ETIMEDOUT stays generic.
  const fixedTimeout = '远端转发请求超时：the server did not answer the remote forward request within 5 seconds; the session stays connected';
  assert.equal(App.errMsg({ code: 'ETIMEDOUT', message: fixedTimeout }), c.t('err.forwardTimeout'));
  assert.equal(
    App.errMsg({ code: 'ETIMEDOUT', message: 'command timed out after 30000 ms' }),
    c.t('err.ETIMEDOUT'),
  );
  // Unknown codes and code-less failures keep the original message.
  assert.equal(App.errMsg({ code: 'EUNKNOWN', message: 'raw detail' }), 'raw detail');
  assert.equal(App.errMsg({ code: null, message: 'plain failure' }), 'plain failure');

  // Rows use the same mapping; an ephemeral remote timeout keeps ETIMEDOUT
  // because that path disconnects the session.
  assert.equal(
    App.fwdErr({ type: 'remote', errorCode: 'ETIMEDOUT', error: fixedTimeout, configuredBindPort: 9000 }),
    c.t('err.forwardTimeout'),
  );
  assert.equal(
    App.fwdErr({ type: 'remote', errorCode: 'ETIMEDOUT', error: 'old timeout', configuredBindPort: 0, bindPort: 0 }),
    c.t('err.ETIMEDOUT'),
  );
  assert.equal(App.fwdErr({ type: 'remote', errorCode: 'forward', error: 'refused' }), c.t('err.forward'));
  assert.equal(App.fwdErr({ type: 'local', errorCode: 'EUNKNOWN', error: 'raw row' }), 'raw row');
  assert.equal(App.fwdErr(null), '');

  // English copy exists for both forward codes.
  c.setLang('en');
  assert.match(App.errMsg({ code: 'forward', message: 'x' }), /disabled forwarding/);
  assert.match(App.errMsg({ code: 'EINVAL', message: 'x' }), /Invalid argument/);
  assert.match(App.fwdErr({ type: 'remote', errorCode: 'forward', error: 'x' }), /disabled forwarding/);
  assert.match(c.t('err.forwardTimeout'), /stays connected/);
});

test('the sidebar shows the whole jump chain and welcome states chain support', async () => {
  const r = createRenderer();
  const { App } = r;
  App.state.connections = [{
    id: 'conn-1', name: '', host: 'target.example', port: 22, username: 'me',
    jump: [
      { host: 'bastion1', port: 22, username: 'j1' },
      { host: 'bastion2', port: 2222, username: 'j2' },
    ],
  }];
  App.state.sessions = {};
  App.connections.render();
  const subs = findByClass(r.created, 'conn-sub');
  assert.equal(
    subs[subs.length - 1].textContent,
    `me@target.example:22 · ${r.text('conn.via', { host: 'bastion1 → bastion2' })}`,
    'every hop, not only the last one, is listed',
  );

  // ProxyJump is no longer deferred: the copy states chain support instead.
  assert.doesNotMatch(r.text('welcome.sub'), /ProxyJump|延期|deferred/i);
  assert.match(r.text('welcome.sub'), /跳板机链（最多4跳）/);
  assert.match(r.text('sshconfig.hint', { path: '~/.ssh/config' }), /凭据/);

  await App.setLang('en');
  assert.doesNotMatch(r.text('welcome.sub'), /deferred|ProxyJump/i);
  assert.match(r.text('welcome.sub'), /jump-host chains/i);
  assert.match(r.text('conn.jump.route', { route: 'a → b' }), /a → b$/);
  assert.equal(r.text('conn.via', { host: 'bastion1 → bastion2' }), 'via bastion1 → bastion2');
});

// ---------- M0/M1 pure helpers (remote-path.js) ----------
const RemotePath = require(path.join(SRC, 'remote-path.js'));

test('remote-path extracts absolute, home and relative candidates without URLs', () => {
  const line = 'drwxr-xr-x /var/log/app.log README.md src/main.rs https://example.com/a.md a@b.com';
  const hits = RemotePath.extract(line).map((hit) => hit.text);
  assert.deepEqual(hits, ['/var/log/app.log', 'README.md', 'src/main.rs']);

  const relative = RemotePath.extract('open ./x/y.md and ~/notes.md and ../up/ then /tmp/dir/');
  assert.deepEqual(relative.map((hit) => [hit.text, hit.dir]), [
    ['./x/y.md', false],
    ['~/notes.md', false],
    ['../up/', true],
    ['/tmp/dir/', true],
  ]);

  // Compiler/grep suffixes are trimmed but reported for future line jumps.
  const suffixed = RemotePath.extract('error at src/app.js:42:7 and /tmp/a.md:12,');
  assert.deepEqual(suffixed.map((hit) => [hit.text, hit.line, hit.column]), [
    ['src/app.js', 42, 7],
    ['/tmp/a.md', 12, null],
  ]);
  // Windows-style tokens must not leak in as remote files.
  assert.equal(RemotePath.extract('C:\\\\tmp\\\\a.md').length, 0);
});

test('remote-path links Chinese filenames, folders and full-width wrappers with exact offsets', () => {
  const hit = (line) => RemotePath.extract(line);
  const texts = (line) => hit(line).map((item) => item.text);

  assert.deepEqual(texts('报告.txt 报告.pdf 中文日志.log'), ['报告.txt', '报告.pdf', '中文日志.log']);
  assert.deepEqual(texts('目录/报告.txt 文档目录/report.txt'), ['目录/报告.txt', '文档目录/report.txt']);
  const withLine = hit('报告.md:12')[0];
  assert.equal(withLine.text, '报告.md');
  assert.equal(withLine.line, 12);
  assert.equal(withLine.column, null);

  for (const line of [
    '“/tmp/报告.txt”',
    '（./报告.txt）',
    '“报告.txt”',
    '“ /tmp/报告.txt”',
    'error at src/app.js:42:7 and /tmp/a.md:12,',
    'open 目录/说明.md and 报告.pdf',
  ]) {
    for (const item of hit(line)) {
      assert.equal(line.slice(item.index, item.end), item.text, `offsets for ${line}`);
    }
  }
  assert.deepEqual(texts('“/tmp/报告.txt”'), ['/tmp/报告.txt']);
  assert.deepEqual(texts('（./报告.txt）'), ['./报告.txt']);
  assert.deepEqual(texts('“报告.txt”'), ['报告.txt']);
  assert.deepEqual(texts('“ /tmp/报告.txt”'), ['/tmp/报告.txt']);
  assert.equal(hit('“/tmp/报告.txt”')[0].index, 1);

  assert.ok(texts('See report.txt and notes.md').includes('report.txt'));
  assert.deepEqual(texts('git@github.com:org/repo.git'), []);
  assert.deepEqual(texts('C:\\\\Users\\\\测试\\\\报告.txt'), []);

  const local = RemotePath.extractLocal('type C:\\\\Users\\\\测试\\\\报告.txt');
  assert.ok(local.some((item) => item.text === 'C:\\\\Users\\\\测试\\\\报告.txt'));
  for (const item of local) {
    assert.equal(item.text.length, item.end - item.index);
  }
});

test('local path extraction accepts Windows drives without changing SSH extraction', () => {
  assert.equal(RemotePath.extract('C:\\tmp\\a.md').length, 0, 'SSH extract still ignores Windows paths');
  const hits = RemotePath.extractLocal(
    'PS C:\\Users\\me> type C:\\Windows\\notepad.exe .\\out.txt /tmp/a.md README.md',
  ).map((hit) => hit.text);
  assert.ok(hits.includes('C:\\Windows\\notepad.exe'), hits.join(','));
  assert.ok(hits.includes('.\\out.txt'), hits.join(','));
  assert.ok(hits.includes('/tmp/a.md'), hits.join(','));
  assert.ok(hits.includes('README.md'), hits.join(','));
  assert.equal(RemotePath.extractLocal('\\\\server\\share\\a.md').length, 0);

  assert.equal(RemotePath.resolveLocal('C:\\Users\\me', { windows: true }), '/C:/Users/me');
  assert.equal(RemotePath.resolveLocal('C:/Users/me/../you', { windows: true }), '/C:/Users/you');
  assert.equal(RemotePath.resolveLocal('/C:/Windows', { windows: true }), '/C:/Windows');
  assert.equal(RemotePath.resolveLocal('~/notes.md', { home: '/C:/Users/me' }), '/C:/Users/me/notes.md');
  assert.equal(RemotePath.resolveLocal('.\\out.txt', { cwd: '/C:/Users/me', windows: true }), '/C:/Users/me/out.txt');
  assert.equal(RemotePath.resolveLocal('/var/log', {}), '/var/log');
  assert.equal(RemotePath.resolveLocal('\\\\server\\share', { windows: true }), null);

  // POSIX local (macOS/Linux) resolution uses windows:false.
  assert.ok(RemotePath.extractLocal('/Users/u/a.txt').some((hit) => hit.text === '/Users/u/a.txt'));
  assert.equal(RemotePath.resolveLocal('/Users/u/a.txt', { windows: false }), '/Users/u/a.txt');
  assert.equal(RemotePath.resolveLocal('~/notes.md', { home: '/Users/u', windows: false }), '/Users/u/notes.md');
  assert.equal(RemotePath.resolveLocal('notes.md', { cwd: '/Users/u', windows: false }), '/Users/u/notes.md');
});

test('remote-path parses OSC 7 with a loose host and rejects unsafe payloads', () => {
  assert.deepEqual(plain(RemotePath.parseOsc7('file://my-host/home/user%20x/blog')), {
    host: 'my-host',
    path: '/home/user x/blog',
  });
  // Empty host, localhost and short names all stay accepted.
  assert.equal(RemotePath.parseOsc7('file:///home/user').path, '/home/user');
  assert.equal(RemotePath.parseOsc7('file://localhost/home/user').path, '/home/user');
  assert.equal(RemotePath.parseOsc7('file://bs01/var/www/').path, '/var/www');
  // A payload that still carries the BEL terminator is cleaned first.
  assert.equal(RemotePath.parseOsc7('file://bs01/var/www\u0007').path, '/var/www');
  // A payload without an absolute path is ignored.
  assert.equal(RemotePath.parseOsc7('file://host'), null);
  assert.equal(RemotePath.parseOsc7('file://host/var/%00bad'), null);
  assert.equal(RemotePath.parseOsc7('http://host/home/user'), null);
});

test('remote-path resolves candidates against cwd and home', () => {
  assert.equal(RemotePath.resolve('~/a/../b.md', { cwd: '/ignored', home: '/home/u/' }), '/home/u/b.md');
  assert.equal(RemotePath.resolve('../x', { cwd: '/a/b' }), '/a/x');
  assert.equal(RemotePath.resolve('./y.md', { cwd: '/a/b/' }), '/a/b/y.md');
  assert.equal(RemotePath.resolve('/var//log/./app.log', {}), '/var/log/app.log');
  assert.equal(RemotePath.resolve('~/a.md', { cwd: '/a' }), null, 'a home candidate needs a home');
  assert.equal(RemotePath.resolve('./a.md', {}), null, 'a relative candidate needs a cwd');
});

test('remote-path stat cache expires after its TTL', () => {
  let clock = 0;
  const cache = RemotePath.createStatCache({ ttl: 5000, now: () => clock });
  cache.set('/a', { type: 'file' });
  clock = 4000;
  assert.deepEqual(plain(cache.get('/a')), { type: 'file' });
  clock = 5001;
  assert.equal(cache.get('/a'), null);
  cache.set('/b', { type: 'dir' });
  cache.clear();
  assert.equal(cache.get('/b'), null);
});

// ---------- D1: safe shell-integration injection ----------
function terminalSandbox() {
  const sandbox = { App: {}, console, setTimeout, clearTimeout, Date, Map, t: (key) => key };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('terminal.js'), context, { filename: 'terminal.js' });
  return sandbox;
}

function terminalForGate() {
  return terminalSandbox().App.terminal;
}

test('injection gate never submits a half-typed command', () => {
  const terminal = terminalForGate();
  assert.deepEqual(plain(terminal.injectionGate({ bufferType: 'normal', line: 'user@host:~$ ', previous: [] })), {
    ok: true, clearInput: false, hadInput: false, reason: '',
  });
  // Text after the prompt token must be cleared with Ctrl-U, not executed.
  const pending = terminal.injectionGate({ bufferType: 'normal', line: 'user@host:~$ cd alpha', previous: [] });
  assert.equal(pending.ok, true);
  assert.equal(pending.clearInput, true);
  assert.equal(pending.hadInput, true);
  // A trailing $ is typed input, not a fresh prompt.
  const dollar = terminal.injectionGate({ bufferType: 'normal', line: 'echo $', previous: [] });
  assert.equal(dollar.ok, true);
  assert.equal(dollar.clearInput, true);
  // zsh's default host% prompt has no @/: marker; Ctrl-U is a safe no-op.
  const zsh = terminal.injectionGate({ bufferType: 'normal', line: 'host% ', previous: [] });
  assert.equal(zsh.ok, true);
  assert.equal(zsh.clearInput, true);
  assert.equal(zsh.hadInput, false);
});

test('injection gate defers on alternate screens and non-shell prompts', () => {
  const terminal = terminalForGate();
  assert.deepEqual(plain(terminal.injectionGate({ bufferType: 'alternate', line: '~', previous: [] })), {
    ok: false, clearInput: false, hadInput: false, reason: 'alternate',
  });
  assert.equal(terminal.injectionGate({ bufferType: 'normal', line: 'Password: ', previous: [] }).reason, 'unknown');
  assert.equal(terminal.injectionGate({ bufferType: 'normal', line: '>>> ', previous: [] }).reason, 'unknown');
  // A wrapped prompt is clean; output under a running cat is not.
  assert.equal(terminal.injectionGate({ bufferType: 'normal', line: '', previous: ['user@host:~$ '] }).ok, true);
  assert.equal(terminal.injectionGate({ bufferType: 'normal', line: '', previous: ['user@host:~$ cat'] }).reason, 'unknown');
});

test('disabling follow keeps an already-injected PTY idempotent', () => {
  const terminal = terminalForGate();
  const pane = {
    integration: true, followError: 'old', followDeferred: 'alternate',
    retryTimer: null, retryAt: 12,
  };
  terminal.panes = new Map([['p1', pane]]);
  terminal.renderFollow = () => {};
  terminal.onFollowChanged(false);
  assert.equal(pane.integration, true, 'the installed hooks must survive an off/on cycle');
  assert.equal(pane.followError, '');
  assert.equal(pane.followDeferred, '');
});

test('switch inputs stay focusable while visually hidden', () => {
  const css = fs.readFileSync(path.join(SRC, 'styles.css'), 'utf8');
  const block = /\.switch input\s*\{([\s\S]*?)\}/.exec(css);
  assert.ok(block, 'the .switch input rule must exist');
  assert.doesNotMatch(block[1], /display\s*:\s*none/);
  assert.match(block[1], /clip-path/);
  assert.match(block[1], /opacity\s*:\s*0/);
  assert.match(css, /\.switch[^}]*position\s*:\s*relative/);
  assert.match(css, /input:focus-visible\s*\+\s*\.switch-track/);
});

test('integration clears pending input before writing the hook', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  const writes = [];
  let lineText = 'user@host:~$ cd alpha';
  const pane = {
    localId: 'p1', hostId: 'c1', status: 'ready', backendId: 'term-1',
    shell: 'bash', integration: false, integrationPending: false,
    followError: '', followDeferred: '', statCache: null,
    term: {
      buffer: {
        active: {
          type: 'normal', baseY: 0, cursorY: 0, cursorX: lineText.length,
          getLine: (index) => (index === 0
            ? { translateToString: (trim, start) => (start ? lineText.slice(start) : lineText) }
            : null),
        },
      },
    },
  };
  sandbox.App.files = { followTerminal: true };
  sandbox.App.toast = () => {};
  sandbox.api = { terminal: { write: async (id, data) => { writes.push([id, data]); } } };
  terminal.panes = new Map([['p1', pane]]);
  terminal.detectShell = async () => 'bash';
  terminal.renderFollow = () => {};

  await terminal.ensureIntegration(pane);
  assert.equal(pane.integration, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], 'term-1');
  assert.ok(writes[0][1].startsWith('\x15'), 'the pending line must be killed first');
  assert.ok(!writes[0][1].startsWith('\r'), 'never submit the pending command with a bare Enter');

  // Alternate screen: no write at all, deferred until the buffer returns.
  pane.integration = false;
  pane.term.buffer.active.type = 'alternate';
  writes.length = 0;
  await terminal.ensureIntegration(pane);
  assert.equal(writes.length, 0);
  assert.equal(pane.integration, false);
  assert.equal(pane.followDeferred, 'alternate');
});

test('integration never writes when the cursor sits inside the command line', async () => {
  const terminal = terminalForGate();
  const lineText = 'user@host:~$ cd alpha';
  const pane = {
    localId: 'p2', hostId: 'c1', status: 'ready', backendId: 'term-2',
    shell: 'bash', integration: false, integrationPending: false,
    followError: '', followDeferred: '', statCache: null,
    term: {
      buffer: {
        active: {
          type: 'normal', baseY: 0, cursorY: 0, cursorX: 15,
          getLine: (index) => (index === 0
            ? { translateToString: (trim, start) => (start ? lineText.slice(start) : lineText) }
            : null),
        },
      },
    },
  };
  const writes = [];
  const sandbox = { App: { files: { followTerminal: true }, toast: () => {} }, console, setTimeout, clearTimeout, Date, Map, t: (key) => key };
  sandbox.window = sandbox;
  sandbox.api = { terminal: { write: async (id, data) => { writes.push([id, data]); } } };
  const context = vm.createContext(sandbox);
  vm.runInContext(read('terminal.js'), context, { filename: 'terminal.js' });
  const term = sandbox.App.terminal;
  term.panes = new Map([['p2', pane]]);
  term.detectShell = async () => 'bash';
  term.renderFollow = () => {};

  // Ctrl-U would keep "d alpha" to the right of the cursor: defer, no bytes.
  await term.ensureIntegration(pane);
  assert.equal(writes.length, 0);
  assert.equal(pane.integration, false);
  assert.equal(pane.followDeferred, 'cursor');
  assert.deepEqual(plain(term.injectionGate({ bufferType: 'normal', line: lineText, cursorAtEnd: false })), {
    ok: false, clearInput: false, hadInput: false, reason: 'cursor',
  });

  // Once the cursor reaches the end, the existing clear-and-inject path applies.
  pane.term.buffer.active.cursorX = lineText.length;
  await term.ensureIntegration(pane);
  assert.equal(writes.length, 1);
  assert.ok(writes[0][1].startsWith('\x15'));
  assert.equal(pane.integration, true);
});

test('link columns map wide CJK prefixes to real xterm cells', () => {
  const terminal = terminalForGate();
  const text = '中文 /tmp/a.md';
  const cells = [
    { chars: '中', width: 2 }, { chars: '', width: 0 },
    { chars: '文', width: 2 }, { chars: '', width: 0 },
    { chars: ' ', width: 1 },
  ];
  for (const ch of '/tmp/a.md') cells.push({ chars: ch, width: 1 });
  const line = {
    length: cells.length,
    getCell(x) {
      const cell = cells[x];
      return cell ? { getChars: () => cell.chars, getWidth: () => cell.width } : null;
    },
  };
  const start = text.indexOf('/tmp/a.md');
  assert.deepEqual(plain(terminal.mapCellRange(line, start, start + '/tmp/a.md'.length)), {
    startX: 6, endX: 14,
  });
  // ASCII-only lines keep the previous column values.
  const ascii = 'x /tmp/a.md';
  const asciiCells = [...ascii].map((chars) => ({ chars, width: 1 }));
  const asciiLine = {
    length: asciiCells.length,
    getCell: (x) => (asciiCells[x] ? { getChars: () => asciiCells[x].chars, getWidth: () => 1 } : null),
  };
  assert.deepEqual(plain(terminal.mapCellRange(asciiLine, 2, 11)), { startX: 3, endX: 11 });
});

test('relative link without a terminal cwd asks for follow instead of using the file cwd', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  const toasts = [];
  sandbox.App.toast = (message) => toasts.push(message);
  sandbox.App.state = { activeId: 'conn-a' };
  sandbox.window.RemotePath = {
    resolve: (raw, options) => (raw.startsWith('/') ? raw : (options.cwd ? `${options.cwd}/${raw}` : null)),
  };
  const pane = { hostId: 'conn-a', localId: 'p9', remoteCwd: null };
  terminal.panes = new Map([['p9', pane]]);

  assert.equal(await terminal.resolveRemotePath(pane, './a.md'), null);
  assert.deepEqual(toasts, ['follow.needCwd']);
  assert.equal(await terminal.resolveRemotePath(pane, '/tmp/a.md'), '/tmp/a.md');
  pane.remoteCwd = '/work';
  assert.equal(await terminal.resolveRemotePath(pane, './a.md'), '/work/./a.md');

  sandbox.App.state.activeId = 'conn-b';
  assert.equal(await terminal.resolveRemotePath(pane, '/tmp/a.md'), null, 'a switched host must abort');
});

test('directory link only changes cwd, focuses the files page and aborts on host switch', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  const calls = [];
  sandbox.App.state = { activeId: 'conn-a' };
  sandbox.window.RemotePath = { resolve: (raw) => raw };
  sandbox.api = { fs: { stat: async () => ({ type: 'dir' }) } };
  sandbox.App.files = {
    suspendFollow: (path) => calls.push(['suspend', path]),
    setCwd: async (path, options) => { calls.push(['setCwd', path, options]); return true; },
    focusCwd: () => calls.push(['focus']),
    isMarkdown: () => false,
    openFileByPath: async () => calls.push(['openFile']),
  };
  sandbox.App.switchTab = (name) => calls.push(['tab', name]);
  const pane = { hostId: 'conn-a', localId: 'p10', statCache: null };
  terminal.panes = new Map([['p10', pane]]);

  await terminal.openRemotePath(pane, '/tmp/dir');
  assert.deepEqual(plain(calls), [
    ['suspend', '/tmp/dir'],
    ['tab', 'files'],
    ['setCwd', '/tmp/dir', { follow: false, reveal: false, connId: 'conn-a' }],
    ['focus'],
  ]);

  // A host switch while stat is in flight must not touch the new workspace.
  calls.length = 0;
  let resolveStat;
  sandbox.api.fs.stat = () => new Promise((resolve) => { resolveStat = resolve; });
  const pending = terminal.openRemotePath(pane, '/tmp/dir');
  await new Promise((resolve) => setTimeout(resolve, 0));
  sandbox.App.state.activeId = 'conn-b';
  resolveStat({ type: 'dir' });
  await pending;
  assert.deepEqual(calls, []);
});

test('openRemotePath reports resolve and stat failures instead of failing silently', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  const toasts = [];
  sandbox.App.toast = (message, options) => toasts.push([message, options]);
  sandbox.App.errMsg = (error) => `ERR:${error && error.message ? error.message : error}`;
  sandbox.App.state = { activeId: 'conn-a' };
  sandbox.window.RemotePath = { resolve: (raw) => raw };
  sandbox.api = { fs: { stat: async () => { throw new Error('ENOENT'); } } };
  sandbox.App.files = {};
  const pane = { hostId: 'conn-a', localId: 'p11', statCache: null };
  terminal.panes = new Map([['p11', pane]]);

  await terminal.openRemotePath(pane, '/tmp/missing.txt');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0], '/tmp/missing.txt: ERR:ENOENT');
  assert.equal(toasts[0][1].type, 'error');

  toasts.length = 0;
  terminal.resolveRemotePath = async () => { throw new Error('EHOME'); };
  await terminal.openRemotePath(pane, '“/tmp/报告.txt”');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0][0], '“/tmp/报告.txt”: ERR:EHOME');
});

// ---------- files.js cwd guards ----------
function filesSandbox() {
  const toasts = [];
  const nodes = new Map();
  const makeNode = () => {
    const created = {
      value: '', hidden: false, textContent: '', children: [], focused: false, _html: '', attributes: {},
      append(...items) { this.children.push(...items); },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
      removeAttribute(k) {
        delete this.attributes[k];
        if (k === 'src') delete this.src;
      },
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, remove() {}, querySelector() { return null; },
      click() { this.clicked = (this.clicked || 0) + 1; },
      focus() { this.focused = true; },
    };
    Object.defineProperty(created, 'innerHTML', {
      get() { return created._html; },
      set(value) { created._html = String(value); if (created._html === '') created.children = []; },
    });
    return created;
  };
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };
  const calls = [];
  const api = {
    settings: { get: async (key, fallback) => fallback, set: async () => {} },
    fs: {
      stat: async () => { calls.push(['stat']); return { type: 'dir' }; },
      list: async (id, path) => { calls.push(['list', id, path]); return { entries: [] }; },
      realpath: async (id, path) => { calls.push(['realpath', id, path]); return path; },
      home: async () => '/home',
      read: async () => ({ content: '', size: 0, mtime: 0, mode: 0 }),
    },
  };
  const App = {
    state: {
      activeId: 'conn-a', cwd: '/home', connections: [], openFile: null,
      followTerminal: true, followSuspended: false, followSuspendedPath: null,
    },
    toast: (message) => toasts.push(message),
    errMsg: (error) => String((error && error.message) || error || ''),
    setStatus() {}, setStatusRight() {},
  };
  const sandbox = {
    App, console, setTimeout, clearTimeout, Map, Promise, window: { api },
  };
  sandbox.window.window = sandbox.window;
  sandbox.$ = (selector) => node(String(selector).replace(/^#/, ''));
  sandbox.$all = () => [];
  sandbox.el = (tag) => Object.assign(makeNode(), { tagName: String(tag || '').toUpperCase() });
  sandbox.icon = () => ({});
  sandbox.t = (key) => key;
  sandbox.fmtBytes = (n) => `${Number(n) || 0} B`;
  sandbox.fmtTime = () => 'time';
  sandbox.CSS = { escape: (value) => value };
  sandbox.getComputedStyle = () => ({ lineHeight: '20px' });
  const context = vm.createContext(sandbox);
  vm.runInContext(read('remote-path.js'), context, { filename: 'remote-path.js' });
  sandbox.RemotePath = sandbox.window.RemotePath;
  vm.runInContext(read('files.js'), context, { filename: 'files.js' });
  return { files: sandbox.App.files, App: sandbox.App, api, calls, node, toasts, sandbox };
}

test('files cwd writes abort when the initiating connection is no longer active', async () => {
  const { files, App, api, calls } = filesSandbox();
  const refused = await files.setCwd('/old', { connId: 'conn-b' });
  assert.equal(refused, false);
  assert.deepEqual(calls, [], 'a mismatched connId must not touch SFTP or the tree');

  let resolveStat;
  api.fs.stat = () => new Promise((resolve) => { resolveStat = resolve; });
  const pending = files.setCwd('/old', { follow: true, stat: true, connId: 'conn-a' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  App.state.activeId = 'conn-b';
  resolveStat({ type: 'dir' });
  assert.equal(await pending, false);
  assert.equal(App.state.cwd, '/home');
  assert.deepEqual(calls, [], 'a host switch during stat must stop before loadRoot');
});

test('manual suspension and navigation invalidate an in-flight background cwd', async () => {
  const { files, App, api, calls } = filesSandbox();
  let resolveStat;
  api.fs.stat = () => new Promise((resolve) => { resolveStat = resolve; });
  const background = files.setCwd('/old', { follow: true, stat: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  files.suspendFollow('/manual');
  resolveStat({ type: 'dir' });
  assert.equal(await background, false);
  assert.equal(App.state.cwd, '/home');
  assert.equal(App.state.followSuspendedPath, '/manual');
  assert.equal(calls.some((entry) => entry[0] === 'list'), false);

  calls.length = 0;
  let resolveNavStat;
  api.fs.stat = () => new Promise((resolve) => { resolveNavStat = resolve; });
  const bg = files.setCwd('/old2', { follow: true, stat: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const nav = files.navigate('/manual2');
  resolveNavStat({ type: 'dir' });
  await bg;
  await nav;
  assert.equal(App.state.cwd, '/manual2');
  const lists = calls.filter((entry) => entry[0] === 'list').map((entry) => entry[2]);
  assert.deepEqual(lists, ['/manual2']);
});

test('suspended manual navigation stays put when the files tab opens', () => {
  const { files, App, calls } = filesSandbox();
  App.state.followSuspended = true;
  App.state.followSuspendedPath = '/manual';
  files.applyFollowCwd();
  assert.deepEqual(calls, []);
  assert.equal(App.state.followSuspendedPath, '/manual');
});

test('markdown accepts Windows drive image paths but rejects scripts', () => {
  const context = vm.createContext({});
  vm.runInContext(read('markdown.js'), context);
  const html = context.AppMarkdown.render('![a](C:/Users/me/abs%20space.png)');
  assert.match(html, /<img class="md-img" data-md-src="C:\/Users\/me\/abs%20space\.png"/);
  assert.doesNotMatch(html, /&lt;script|onerror=/i);
  assert.doesNotMatch(context.AppMarkdown.render('![x](javascript:alert(1))'), /<img/);
});

test('markdown preview receives focus after switching to preview mode', () => {
  const { files, App, node } = filesSandbox();
  files.renderMarkdownPreview = () => {};
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'edit' };
  files.setMdMode('preview');
  assert.equal(node('markdown-preview').focused, true);
  assert.equal(node('markdown-preview').hidden, false);
});

test('mermaid preview keeps the svg id that scopes mermaid theme styles', async () => {
  const { files, sandbox } = filesSandbox();
  const view = {
    hidden: true, isConnected: true, children: [],
    replaceChildren(node) { this.children = [node]; },
    contains() { return false; },
  };
  const pre = { hidden: false };
  const err = { hidden: true, textContent: '' };
  const code = { textContent: 'flowchart LR\n  A --> B' };
  const block = {
    querySelector(selector) {
      return selector === 'code' ? code
        : selector === '.md-mermaid-view' ? view
          : selector === 'pre' ? pre
            : selector === '.md-mermaid-error' ? err : null;
    },
  };
  const box = { querySelectorAll(selector) { return selector === '.md-mermaid' ? [block] : []; } };
  const rendered = [];
  sandbox.window.mermaid = {
    initialize() {},
    async render(id, src) {
      rendered.push([id, src]);
      return {
        svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg">`
          + `<style>#${id} .node rect { fill: #ffffff; }</style>`
          + `<g class="node"><rect/></g></svg>`,
      };
    },
  };
  sandbox.document = { getElementById: () => null };
  files._mdToken = 7;
  files.mermaidConfig = () => ({ startOnLoad: false });
  files.adoptMermaidSvg = (svg) => {
    const match = String(svg).match(/\bid="([^"]+)"/);
    const node = { id: match ? match[1] : '', attributes: {} };
    if (node.id) node.attributes.id = node.id;
    node.removeAttribute = (name) => {
      delete node.attributes[name];
      if (name === 'id') delete node.id;
    };
    return node;
  };

  await files.renderMermaid(box, 7);

  assert.deepEqual(plain(rendered), [['mmd7x0', 'flowchart LR\n  A --> B']]);
  assert.equal(view.hidden, false);
  assert.equal(pre.hidden, true);
  assert.equal(err.hidden, true);
  assert.equal(view.children.length, 1);
  assert.equal(view.children[0].id, 'mmd7x0');
  assert.equal(view.children[0].attributes.id, 'mmd7x0',
    'Mermaid scopes its stylesheet by SVG id; stripping it turns the diagram black');
});

test('image files open through base64 read with preview state and release on close', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return { content: 'iVBORw0KGgo=', size: 1234, mtime: 42, mode: 420 };
  };
  await files.openFile({ __target: 'conn-a', path: '/tmp/照片.png', name: '照片.png', type: 'file' });
  assert.deepEqual(JSON.parse(JSON.stringify(reads)), [
    ['conn-a', '/tmp/照片.png', { encoding: 'base64', maxBytes: 20 * 1024 * 1024 }],
  ]);
  assert.equal(App.state.openFile.image, true);
  assert.equal(App.state.openFile.binary, true);
  assert.equal(App.state.openFile.markdown, false);
  assert.equal(App.state.openFile.dirty, false);
  assert.equal(App.state.openFile.path, '/tmp/照片.png');
  assert.equal(node('image-preview').hidden, false);
  assert.equal(node('editor-wrap').hidden, true);
  assert.equal(node('markdown-preview').hidden, true);
  assert.equal(node('editor-empty').hidden, true);
  assert.equal(node('editor-header').hidden, false);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  const img = node('image-preview-img');
  assert.equal(img.src, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(img.hidden, true, 'image stays hidden until onload proves it decodes');
  assert.equal(node('image-preview-status').hidden, false);
  assert.equal(node('image-preview-status-text').textContent, 'files.imgLoading');
  img.naturalWidth = 800;
  img.naturalHeight = 600;
  img.onload();
  assert.equal(img.hidden, false);
  assert.equal(node('image-preview-status').hidden, true);
  assert.equal(node('image-info').textContent, '800 × 600 · 1234 B');
  assert.equal(files._recent[0].path, '/tmp/照片.png');

  files.closeEditor();
  assert.equal(node('image-preview').hidden, true);
  assert.equal(img.src, undefined);
  assert.equal(node('image-preview-status').hidden, true);
});

test('image preview maps all supported extensions and keeps text files on the text path', async () => {
  const { files, api, calls } = filesSandbox();
  const expected = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  };
  for (const [ext, mime] of Object.entries(expected)) {
    assert.equal(files.mimeFor(`/tmp/a.${ext.toUpperCase()}`), mime);
  }
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([path, options]);
    return { content: 'hello', size: 5, mtime: 1, mode: 420 };
  };
  await files.openFile({ __target: 'conn-a', path: '/tmp/notes.txt', name: 'notes.txt', type: 'file' });
  assert.deepEqual(reads, [['/tmp/notes.txt', undefined]]);
  assert.equal(files.mimeFor('/tmp/notes.txt'), null);
  assert.equal(calls.some((entry) => entry[0] === 'list'), false);
});

test('image preview surfaces read/decode failures and retries on demand', async () => {
  const { files, api, node } = filesSandbox();
  let fail = true;
  api.fs.read = async () => {
    if (fail) throw new Error('ETOOLARGE: size=999 maxBytes=20');
    return { content: 'AAAA', size: 10, mtime: 2, mode: 420 };
  };
  await files.openFile({ __target: 'conn-a', path: '/tmp/big.gif', name: 'big.gif', type: 'file' });
  assert.equal(node('image-preview-status').hidden, false);
  assert.equal(node('image-preview-status-text').textContent, 'ETOOLARGE: size=999 maxBytes=20');
  assert.equal(node('btn-img-retry').hidden, false);
  assert.equal(node('image-preview-img').src, undefined);
  assert.equal(node('image-preview-img').hidden, true);

  fail = false;
  files.retryImagePreview();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const img = node('image-preview-img');
  assert.equal(img.src, 'data:image/gif;base64,AAAA');
  img.onerror();
  assert.equal(node('image-preview-status-text').textContent, 'files.imgLoadFailed');
  assert.equal(node('btn-img-retry').hidden, false);
  assert.equal(img.src, undefined);
  assert.equal(img.hidden, true);
});

test('image preview zoom shortcuts update data-scale and Escape closes the preview', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({ content: 'AAAA', size: 4, mtime: 1, mode: 420 });
  await files.openFile({ __target: 'conn-a', path: '/tmp/pic.webp', name: 'pic.webp', type: 'file' });
  const img = node('image-preview-img');
  img.naturalWidth = 100;
  img.naturalHeight = 50;
  img.onload();
  const box = node('image-preview');
  const key = (value) => ({ key: value, preventDefault() {}, stopPropagation() {} });
  assert.equal(box.getAttribute('data-scale'), 'fit');
  files.actualImagePreview();
  assert.equal(box.getAttribute('data-scale'), '100');
  files.stepImageZoom(1);
  assert.equal(box.getAttribute('data-scale'), '150');
  files.stepImageZoom(-1);
  assert.equal(box.getAttribute('data-scale'), '100');
  files.onImagePreviewKey(key('0'));
  assert.equal(box.getAttribute('data-scale'), 'fit');
  files.onImagePreviewKey(key('+'));
  assert.equal(box.getAttribute('data-scale'), '100');
  files.onImagePreviewKey(key('-'));
  assert.equal(box.getAttribute('data-scale'), '50');
  files.onImagePreviewKey(key('Escape'));
  assert.equal(box.hidden, true);
  assert.equal(App.state.openFile, null);
  assert.equal(img.src, undefined);
});

test('late image read cannot replace a newer opened image', async () => {
  const { files, App, api, node } = filesSandbox();
  const pending = new Map();
  api.fs.read = (id, path) => new Promise((resolve) => pending.set(path, resolve));
  const first = files.openFile({ __target: 'conn-a', path: '/tmp/a.png', name: 'a.png', type: 'file' });
  const second = files.openFile({ __target: 'conn-a', path: '/tmp/b.png', name: 'b.png', type: 'file' });
  pending.get('/tmp/b.png')({ content: 'Qg==', size: 1, mtime: 1, mode: 420 });
  await second;
  const img = node('image-preview-img');
  assert.equal(img.src, 'data:image/png;base64,Qg==');
  pending.get('/tmp/a.png')({ content: 'QQ==', size: 1, mtime: 1, mode: 420 });
  await first;
  assert.equal(img.src, 'data:image/png;base64,Qg==');
  assert.equal(App.state.openFile.path, '/tmp/b.png');
});

test('svg image preview only assigns img.src and never injects markup', async () => {
  const { files, api, node } = filesSandbox();
  api.fs.read = async () => ({ content: 'PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+', size: 30, mtime: 1, mode: 420 });
  await files.openFile({ __target: 'conn-a', path: '/tmp/x.svg', name: 'x.svg', type: 'file' });
  const img = node('image-preview-img');
  assert.equal(img.src, 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+');
  assert.equal(node('markdown-preview')._html, '');
});

test('link columns count NULL cells (TAB gaps / erased cells) as one column', () => {
  const terminal = terminalForGate();
  const text = '中文  /tmp/a.md';
  const cells = [
    { chars: '中', width: 2 }, { chars: '', width: 0 },
    { chars: '文', width: 2 }, { chars: '', width: 0 },
    // NULL cells from a TAB jump / erase render as spaces in translateToString.
    { chars: '', width: 1 }, { chars: '', width: 1 },
  ];
  for (const ch of '/tmp/a.md') cells.push({ chars: ch, width: 1 });
  const line = {
    length: cells.length,
    getCell: (x) => (cells[x] ? { getChars: () => cells[x].chars, getWidth: () => cells[x].width } : null),
  };
  const start = text.indexOf('/tmp/a.md');
  assert.deepEqual(plain(terminal.mapCellRange(line, start, start + '/tmp/a.md'.length)), {
    startX: 7, endX: 15,
  });
});

test('path box switches to the requested cwd before a slow listing resolves', async () => {
  const { files, api, node } = filesSandbox();
  let resolveList;
  api.fs.list = () => new Promise((resolve) => { resolveList = resolve; });
  const pending = files.loadRoot('conn-a', '/new', null);
  assert.equal(node('path-input').value, '/new');
  resolveList({ entries: [] });
  assert.equal(await pending, true);
  assert.equal(node('path-input').value, '/new');

  let rejectList;
  api.fs.list = () => new Promise((resolve, reject) => { rejectList = reject; });
  const failing = files.loadRoot('conn-a', '/broken', null);
  assert.equal(node('path-input').value, '/broken');
  rejectList(new Error('boom'));
  assert.equal(await failing, false);
  assert.equal(node('path-input').value, '/broken', 'a failed listing must not restore the old path');
});

test('disabling follow cancels an in-flight background cwd sync', async () => {
  const { files, App, api, calls } = filesSandbox();
  let resolveStat;
  api.fs.stat = () => new Promise((resolve) => { resolveStat = resolve; });
  const pending = files.setCwd('/old', { follow: true, stat: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await files.setFollowTerminal(false);
  resolveStat({ type: 'dir' });
  assert.equal(await pending, false);
  assert.equal(App.state.cwd, '/home');
  assert.equal(calls.some((entry) => entry[0] === 'list'), false);

  // Disabling follow must not cancel a manual navigation that is in flight.
  calls.length = 0;
  let resolveList;
  let listed = null;
  api.fs.list = (id, path) => { listed = path; return new Promise((resolve) => { resolveList = resolve; }); };
  api.fs.realpath = async (id, path) => path;
  const nav = files.navigate('/manual');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await files.setFollowTerminal(false);
  resolveList({ entries: [] });
  await nav;
  assert.equal(listed, '/manual');
  assert.equal(App.state.cwd, '/manual');
});

// Minimal layout harness: layout.js only needs getElementById, a style sink and
// localStorage, plus classList that stays in sync with className (the shared
// shim keeps them separate, which would hide rail-class mistakes).
function createLayoutRenderer(initial = {}) {
  const storage = new Map(Object.entries(initial));
  const nodes = new Map();
  const rootProps = {};
  const makeNode = (id) => {
    const classes = new Set();
    const node = {
      id,
      hidden: false,
      attrs: {},
      listeners: {},
      className: '',
      style: {},
      classList: {
        add(name) { if (!classes.has(name)) { classes.add(name); node.className = [...classes].join(' '); } },
        remove(name) { if (classes.delete(name)) node.className = [...classes].join(' '); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name); else classes.delete(name);
          node.className = [...classes].join(' ');
          return on;
        },
        contains(name) { return classes.has(name); },
      },
      addEventListener(type, handler) { (node.listeners[type] = node.listeners[type] || []).push(handler); },
      setAttribute(key, value) { node.attrs[key] = String(value); },
      fire(type, event = {}) { for (const handler of node.listeners[type] || []) handler(event); },
    };
    return node;
  };
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  const documentStub = {
    documentElement: {
      dataset: {},
      style: { setProperty(key, value) { rootProps[key] = value; } },
    },
    body: { classList: { toggle() {}, add() {}, remove() {} } },
    getElementById: (id) => node(id),
    addEventListener() {},
  };
  const sandbox = {
    console,
    document: documentStub,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    App: {},
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('layout.js'), context, { filename: 'layout.js' });
  return { App: sandbox.App, node, storage, rootProps };
}

test('sidebar collapse keeps a 56px rail instead of hiding the panel', () => {
  const r = createLayoutRenderer();
  const sidebar = r.node('sidebar');
  const resizer = r.node('sidebar-resizer');

  assert.equal(hasClass(sidebar, 'rail'), false);
  assert.equal(sidebar.hidden, false);
  assert.equal(resizer.hidden, false);

  r.node('btn-collapse-sidebar').fire('click');
  assert.equal(r.App.layout.state.sidebarCollapsed, true);
  assert.equal(hasClass(sidebar, 'rail'), true);
  assert.equal(sidebar.hidden, false, 'the rail must stay visible');
  assert.equal(resizer.hidden, true, 'the fixed rail is not resizable');
  assert.equal(r.storage.get('srs.sidebarCollapsed'), '1');
  assert.equal(r.node('btn-collapse-sidebar').attrs['aria-expanded'], 'false');

  r.node('btn-expand-sidebar').fire('click');
  assert.equal(hasClass(sidebar, 'rail'), false);
  assert.equal(sidebar.hidden, false);
  assert.equal(resizer.hidden, false);
  assert.equal(r.storage.get('srs.sidebarCollapsed'), '0');
  assert.equal(r.node('btn-expand-sidebar').attrs['aria-expanded'], 'true');
});

test('a persisted collapsed flag restores the rail on startup', () => {
  const r = createLayoutRenderer({ 'srs.sidebarCollapsed': '1', 'srs.sidebarWidth': '300' });
  assert.equal(hasClass(r.node('sidebar'), 'rail'), true);
  assert.equal(r.node('sidebar').hidden, false);
  assert.equal(r.node('sidebar-resizer').hidden, true);
  assert.equal(r.rootProps['--sidebar-w'], '300px');

  // Expanding restores the persisted width rather than resetting to the default.
  r.App.layout.toggleSidebar(false);
  assert.equal(r.rootProps['--sidebar-w'], '300px');
  assert.equal(hasClass(r.node('sidebar'), 'rail'), false);
});

test('connections render rail avatars, tones and accessible names', () => {
  const r = createRenderer();
  r.App.state.connections = [
    { id: 'conn-alpha', name: 'Build Box', username: 'dev', host: 'build.example', port: 2222 },
    { id: 'conn-beta', username: 'ops', host: 'ops.example', port: 22, jump: [] },
  ];
  r.App.state.sessions = { 'conn-alpha': { state: 'connected' } };
  r.App.connections.render();

  const [first, second] = r.node('conn-list').children;
  const avatar = first.children[0];
  assert.ok(hasClass(avatar, 'conn-avatar'), 'avatar leads every row');
  assert.equal(avatar.textContent, 'B');
  assert.match(avatar.className, /tone-[0-5]/);
  assert.match(first.title, /Build Box · dev@build\.example:2222/);
  assert.equal(first['aria-label'], 'Build Box, dev@build.example:2222');
  assert.equal(first.tabindex, '0');

  // Unnamed profiles fall back to the login name for the initial.
  assert.equal(second.children[0].textContent, 'O');
});

test('terminal is the first and default tab, and activation lands there', async () => {
  const html = read('index.html');
  const order = [...html.matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['terminal', 'files', 'ports']);
  assert.match(html, /class="tab active" data-tab="terminal"/);
  assert.match(html, /<section id="view-terminal" class="view">/);
  assert.match(html, /<section id="view-files" class="view" hidden>/);
  // The Agents page and approval bar were removed: no markup and no scripts.
  assert.doesNotMatch(html, /view-agents/);
  assert.doesNotMatch(html, /approvals-bar/);
  assert.doesNotMatch(html, /src="agents\.js"/);
  assert.doesNotMatch(html, /src="approvals\.js"/);
  assert.ok(html.indexOf('src="app.js"') > 0);

  const r = createRenderer();
  const terminalView = r.node('view-terminal');
  const filesView = r.node('view-files');
  r.App.switchTab('terminal');
  assert.equal(terminalView.hidden, false);
  assert.equal(filesView.hidden, true);
  // Explicit file navigation from terminal links must still win.
  r.App.switchTab('files');
  assert.equal(filesView.hidden, false);
  assert.equal(terminalView.hidden, true);

  r.App.state.connections = [{ id: 'conn-1', name: 'Box', username: 'u', host: 'h', port: 22 }];
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  await r.App.connections.setActive('conn-1');
  assert.equal(r.node('workspace').hidden, false);
  assert.equal(terminalView.hidden, false, 'activation defaults to the terminal');
});

test('application menu opens from both triggers, lists themes and syncs aria-expanded', () => {
  const r = createRenderer();
  const press = (node, type = 'click') => {
    for (const handler of node.listeners[type] || []) handler({ stopPropagation() {}, target: node });
  };
  const menu = r.node('app-menu');
  const footerTrigger = r.node('app-menu-btn');
  const railTrigger = r.node('app-menu-btn-rail');
  const themeMenu = r.node('theme-menu');

  // The shim does not parse HTML attributes; mirror hidden on both layers.
  menu.hidden = true;
  themeMenu.hidden = true;
  assert.equal(menu.hidden, true);
  assert.equal(themeMenu.hidden, true);

  press(footerTrigger);
  assert.equal(menu.hidden, false);
  assert.equal(footerTrigger.attrs['aria-expanded'], 'true');
  assert.equal(railTrigger.attrs['aria-expanded'], 'false');
  assert.equal(themeMenu.hidden, false, 'opening the menu reveals the theme choices');
  assert.equal(themeMenu.children.length, 4);
  assert.match(themeMenu.children[0].className, /theme-option/);

  press(footerTrigger);
  assert.equal(menu.hidden, true);
  assert.equal(footerTrigger.attrs['aria-expanded'], 'false');

  // The rail trigger opens the same body-level menu and owns the expanded flag.
  press(railTrigger);
  assert.equal(menu.hidden, false);
  assert.equal(railTrigger.attrs['aria-expanded'], 'true');
  assert.equal(footerTrigger.attrs['aria-expanded'], 'false');

  // The theme row collapses just the theme list, not the whole menu.
  press(r.node('theme-btn'));
  assert.equal(themeMenu.hidden, true);
  assert.equal(menu.hidden, false);
  press(r.node('theme-btn'));
  assert.equal(themeMenu.hidden, false);
});

test('application menu owns theme, language, mini and version; follow moved to files', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /id="topbar"/);
  assert.doesNotMatch(html, /id="brand-version"/);
  assert.doesNotMatch(html, /style="/);

  const menuStart = html.indexOf('id="app-menu"');
  assert.ok(menuStart > 0, 'body-level application menu exists');
  const menu = html.slice(menuStart, html.indexOf('id="mini"', menuStart));
  for (const id of ['theme-btn', 'theme-menu', 'theme-swatch', 'theme-name', 'lang-switch', 'btn-mini', 'app-version']) {
    assert.ok(menu.includes('id="' + id + '"'), id + ' lives in the application menu');
  }
  assert.match(menu, /id="lang-switch"[\s\S]*data-lang="zh"[\s\S]*data-lang="en"/);

  // Both triggers: expanded footer and rail footer.
  assert.match(html, /id="app-menu-btn"[\s\S]*aria-haspopup="menu"/);
  assert.match(html, /id="app-menu-btn-rail"[\s\S]*aria-haspopup="menu"/);
  assert.match(html, /id="btn-add-conn-rail"/);
  assert.match(html, /id="btn-import-sshconfig-rail"/);

  // Menu keyboard/ARIA contract: theme row controls the list, mini is a menu
  // item, language buttons are radio items with a synced checked state.
  assert.match(menu, /id="theme-btn"[^>]*aria-haspopup="menu"[^>]*aria-controls="theme-menu"/);
  assert.match(menu, /id="btn-mini"[^>]*role="menuitem"/);
  assert.match(menu, /data-lang="zh"[^>]*role="menuitemradio"[^>]*aria-checked/);
  assert.match(menu, /data-lang="en"[^>]*role="menuitemradio"[^>]*aria-checked/);

  const toolbarStart = html.indexOf('id="files-toolbar"');
  const toolbarEnd = html.indexOf('id="upload-input"', toolbarStart);
  const toolbar = html.slice(toolbarStart, toolbarEnd);
  assert.ok(toolbar.includes('id="follow-state"'));
  assert.ok(toolbar.includes('id="chk-follow-terminal"'));

  const tabsStart = html.indexOf('id="terminal-tabs"');
  const tabsEnd = html.indexOf('id="terminal-host"', tabsStart);
  const terminalTabs = html.slice(tabsStart, tabsEnd);
  assert.equal(terminalTabs.includes('chk-follow-terminal'), false);
  assert.equal(terminalTabs.includes('follow-state'), false);
});

test('openRecent shows the files page before opening a file on another host', async () => {
  const { files, App, node } = filesSandbox();
  const tabs = [];
  App.switchTab = (name) => {
    tabs.push(name);
    if (name === 'files') node('view-files').hidden = false;
    if (name === 'terminal') node('view-files').hidden = true;
  };
  App.state.activeId = 'conn-a';
  App.state.connections = [{ id: 'conn-b', name: 'B', username: 'u', host: 'h', port: 22 }];
  App.state.sessions = {};
  App.connections = {
    connect: async (id) => {
      App.state.activeId = id;
      App.state.sessions[id] = { state: 'connected' };
    },
    setActive: async (id) => { App.state.activeId = id; },
  };
  let opened = null;
  files.openFile = async (entry) => { opened = entry; };
  files.revealInTree = async () => {};

  await files.openRecent({ connId: 'conn-b', path: '/srv/app.log', name: 'app.log' });

  assert.equal(App.state.activeId, 'conn-b');
  assert.deepEqual(tabs, ['files'], 'the files tab is selected before opening');
  assert.equal(node('view-files').hidden, false);
  assert.equal(opened && opened.path, '/srv/app.log');
});

test('connection row keyboard handler ignores keys from its edit/delete buttons', () => {
  const r = createRenderer();
  r.App.state.connections = [{ id: 'conn-1', name: 'Box', username: 'u', host: 'h', port: 22 }];
  r.App.state.sessions = {};
  r.App.connections.render();

  const item = r.node('conn-list').children[0];
  const actions = item.children.filter((child) => hasClass(child, 'conn-actions'))[0];
  const calls = [];
  r.App.connections.onItemClick = (id) => calls.push(id);
  const press = (target, key = 'Enter') => {
    item.listeners.keydown[0]({ target, key, preventDefault() {} });
  };

  press(actions.children[0]);
  press(actions.children[1], ' ');
  assert.deepEqual(calls, [], 'button keys must not activate the row');
  press(item, ' ');
  assert.deepEqual(calls, ['conn-1']);
});

test('local terminals open without a session and route to the local backend', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const opens = [];
  const writes = [];
  const resizes = [];
  const closes = [];
  const execs = [];
  r.api.localTerminal = {
    open: async (cols, rows, handlers) => {
      const terminalId = `local-${opens.length + 1}`;
      opens.push({ cols, rows, handlers, terminalId });
      return { terminalId, cols, rows, onData: { cleanup() {} }, onControl: { cleanup() {} } };
    },
  };
  r.api.terminal = {
    write: async (...args) => { writes.push(args); },
    resize: async (...args) => { resizes.push(args); },
    close: async (terminalId) => { closes.push(terminalId); },
  };
  r.api.exec = (...args) => { execs.push(args); throw new Error('exec must not run for a local shell'); };
  r.App.files = { followTerminal: true, ensureIntegration: () => execs.push(['ensureIntegration']) };
  r.App.state.localActive = true;
  r.App.state.activeId = null;
  r.App.state.sessions = {};
  r.node('view-terminal').hidden = false;

  // The local host does not need App.state.sessions.
  const pane = r.App.terminal.createActive();
  await flush();
  assert.ok(pane, 'a local pane is created');
  assert.equal(pane.hostId, 'local');
  assert.equal(pane.status, 'ready');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].terminalId, 'local-1');
  assert.equal(pane.backendId, 'local-1');
  assert.match(r.node('local-state-dot').className, /connected/);
  assert.match(r.node('conn-state').className, /connected/);
  // SSH-only integrations (OSC 7 / file links / follow probe) stay off.
  assert.equal(pane.oscDisposable, null);
  assert.equal(pane.linkDisposable, null);
  assert.deepEqual(execs, []);

  const term = instances[0];
  term.emitData('dir\r');
  await flush();
  assert.deepEqual(writes[0], ['local-1', 'dir\r']);
  term.emitResize({ cols: 120, rows: 40 });
  await flush();
  assert.deepEqual(resizes[0], ['local-1', 120, 40]);

  // A shell that exits must not leave a green dot behind.
  opens[0].handlers.onControl({ type: 'closed', terminalId: 'local-1', reason: 'local', message: 'bye' });
  await flush();
  assert.equal(pane.status, 'closed');
  assert.equal(r.node('local-state-dot').className, 'dot');
  assert.equal(r.node('conn-state').className, 'state-dot');
  assert.equal(pane.notice.hidden, false);
  const closedText = pane.notice.children.map((child) => child.textContent || '').join(' ');
  assert.match(closedText, new RegExp(r.text('local.closed')));
  const reopen = pane.notice.children.find((child) => child.tagName === 'BUTTON');
  assert.ok(reopen, 'local exit offers Reopen');
  reopen.listeners.click[0]();
  await flush();
  assert.equal(opens.length, 2, 'Reopen starts a fresh local shell');
  assert.equal(pane.status, 'ready');
  assert.match(r.node('local-state-dot').className, /connected/);

  // Eight local tabs are the ceiling; the ninth is refused.
  while (r.App.terminal.hosts.get('local').ids.length < 8) r.App.terminal.createActive();
  await flush();
  assert.equal(r.App.terminal.hosts.get('local').ids.length, 8);
  assert.equal(r.App.terminal.createActive(), null);

  // Closing all local tabs ends their backend shells but not SSH panes.
  const localBackends = opens.map((open) => open.terminalId);
  r.App.terminal.closeAllLocal();
  assert.equal(r.App.terminal.hosts.has('local'), false);
  assert.equal(r.App.terminal.panes.size, 0);
  for (const terminalId of localBackends) assert.ok(closes.includes(terminalId), terminalId);
});

test('local files use virtual POSIX paths with Windows display and input', async () => {
  const { files, App, api, calls, node } = filesSandbox();
  App.state.localActive = true;
  App.state.activeId = null;
  App.state.appInfo = { platform: 'windows' };
  files._treeTargetId = null;
  api.fs.home = async (id) => { calls.push(['home', id]); return '/C:/Users/me'; };

  assert.equal(await files.ensureLocal(), true);
  assert.equal(App.state.cwd, '/C:/Users/me');
  assert.equal(files._treeTargetId, 'local');
  assert.equal(node('path-input').value, 'C:/Users/me');
  assert.deepEqual(calls.find((call) => call[0] === 'home'), ['home', 'local']);
  assert.deepEqual(calls.find((call) => call[0] === 'list'), ['list', 'local', '/C:/Users/me']);

  assert.equal(files.inputToVirtual('C:\\Program Files'), '/C:/Program Files');
  assert.equal(files.inputToVirtual('  C:\\Program Files  '), '/C:/Program Files');
  assert.equal(files.inputToVirtual('C:/Users/me'), '/C:/Users/me');
  assert.equal(files.inputToVirtual('/C:/Users/me'), '/C:/Users/me');
  assert.equal(files.displayPath('/C:/Program Files'), 'C:/Program Files');
  assert.equal(files.recentUri({ connId: 'local', path: '/C:/a.txt' }), 'file:///C:/a.txt');
  assert.equal(files.samePath('/C:/Users', '/c:/users'), true);
  assert.equal(files.isUnder('/C:/Users', '/c:/users/me'), true);
  assert.equal(files.isUnder('/C:/Users', '/C:/Windows'), false);

  App.state.localActive = false;
  App.state.activeId = 'conn-a';
  assert.equal(files.displayPath('/home/me'), '/home/me');
  assert.equal(files.inputToVirtual('C:\\Users'), 'C:\\Users',
    'SSH paths and backslashes stay untouched');
  assert.equal(files.inputToVirtual(' /home/me '), ' /home/me ',
    'SSH paths keep leading/trailing spaces');
});

test('local entry activation owns the workspace without an SSH session', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.terminal = {
    hosts: new Map([['local', { ids: ['local::1'] }]]),
    onShow: () => calls.push(['onShow']),
    onConnection: (id) => calls.push(['onConnection', id]),
    closeAllLocal: () => calls.push(['closeAllLocal']),
    render: () => {},
  };
  r.App.files = {
    closeEditor: () => calls.push(['closeEditor']), renderRecent() {},
    ensureLocal: async () => { calls.push(['ensureLocal']); return true; },
    applyFollowCwd: () => calls.push(['applyFollowCwd']),
  };
  r.App.state.appInfo = { platform: 'windows' };

  const ok = await r.App.connections.activateLocal();
  assert.equal(ok, true);
  assert.equal(r.App.state.localActive, true);
  assert.equal(r.App.state.activeId, null, 'activeId stays SSH-only');
  assert.equal(r.node('workspace').hidden, false);
  assert.equal(r.node('welcome').hidden, true);
  assert.equal(r.node('workspace').classList.contains('local'), true);
  assert.ok(calls.some((entry) => entry[0] === 'onConnection' && entry[1] === 'local'));
  assert.equal(r.node('conn-label').textContent, r.text('local.label', { shell: 'PowerShell' }));
  assert.equal(r.node('btn-disconnect-label').textContent, r.text('local.close'));
  assert.equal(r.node('local-term-entry').classList.contains('active'), true);
  assert.equal(r.node('local-term-entry').attrs['aria-current'], 'true');
  assert.equal(r.node('local-tab-count').hidden, false);
  assert.equal(r.node('local-tab-count').textContent, '1');
  assert.match(r.node('local-sub').textContent, /PowerShell/);

  // The chrome follows the UI language without leaving local mode.
  await r.App.setLang('en');
  assert.equal(r.node('btn-disconnect-label').textContent, r.text('local.close'));
  assert.equal(r.node('conn-label').textContent, r.text('local.label', { shell: 'PowerShell' }));
  await r.App.setLang('zh');

  // The local workspace offers terminal + files, but no port forwards.
  r.node('view-files').hidden = true;
  r.node('view-terminal').hidden = false;
  r.App.switchTab('files');
  await flush();
  assert.equal(r.node('view-files').hidden, false);
  assert.equal(r.node('view-terminal').hidden, true);
  assert.ok(calls.some((entry) => entry[0] === 'ensureLocal'));
  r.node('view-ports').hidden = true;
  r.App.switchTab('ports');
  assert.equal(r.node('view-ports').hidden, true, 'ports stay hidden in the local view');

  await r.App.connections.closeLocal();
  assert.equal(r.App.state.localActive, false);
  assert.equal(r.node('workspace').hidden, true);
  assert.equal(r.node('welcome').hidden, false);
  assert.equal(r.node('local-term-entry').classList.contains('active'), false);
  assert.equal(r.node('local-term-entry').attrs['aria-current'], 'false');
  assert.equal(r.node('btn-disconnect-label').textContent, r.text('workspace.disconnect'));
  assert.ok(calls.some((entry) => entry[0] === 'closeAllLocal'));
});

test('SSH activation clears the local view without closing local panes', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.state.connections = [{ id: 'conn-1', name: 'Box', username: 'u', host: 'h', port: 22 }];
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.App.state.localActive = true;
  r.App.state.activeId = null;
  r.node('workspace').hidden = false;
  r.node('workspace').classList.add('local');
  r.App.terminal = {
    hosts: new Map([['local', { ids: ['local::1'] }]]),
    onShow: () => {},
    onConnection: (id) => calls.push(['onConnection', id]),
    closeAllLocal: () => calls.push(['closeAllLocal']),
    drop: () => calls.push(['drop']),
  };
  r.App.files = { init: async () => {}, closeEditor() {} };
  r.App.ports = { refresh: async () => {} };

  await r.App.connections.setActive('conn-1');

  assert.equal(r.App.state.localActive, false);
  assert.equal(r.App.state.activeId, 'conn-1');
  assert.equal(r.node('workspace').classList.contains('local'), false);
  assert.equal(r.node('conn-label').textContent, 'u@h:22');
  assert.equal(r.node('btn-disconnect-label').textContent, r.text('workspace.disconnect'));
  assert.equal(r.node('local-term-entry').classList.contains('active'), false);
  assert.ok(calls.some((entry) => entry[0] === 'onConnection' && entry[1] === 'conn-1'));
  assert.equal(calls.some((entry) => entry[0] === 'closeAllLocal' || entry[0] === 'drop'), false,
    'local panes stay alive in the background');
});

test('local entry markup and CSS keep a rail-size shortcut with a local files tab', () => {
  const html = read('index.html');
  const css = read('styles.css');
  for (const id of ['local-term-entry', 'local-state-dot', 'local-sub', 'local-tab-count', 'btn-disconnect-label', 'btn-disconnect-icon']) {
    assert.ok(html.includes(`id="${id}"`), `${id} is present`);
  }
  assert.match(html, /id="local-term-entry"[\s\S]*data-i18n="local\.name"/);
  assert.doesNotMatch(css, /#workspace\.local \.tab\[data-tab="files"\]/,
    'the local file page must stay visible');
  assert.match(css, /#workspace\.local \.tab\[data-tab="ports"\]\s*\{\s*display:\s*none/);
  assert.match(css, /#sidebar\.rail \.local-entry/);
});

test('startup workspace gives a pending SSH restore priority over the local shell', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.state.connections = [{ id: 'c1' }, { id: 'c2' }];
  r.App.state.sessions = { c1: { state: 'connected' } };
  r.App.connections.setActive = async (id) => {
    calls.push(['setActive', id]);
    r.App.state.activeId = id;
    r.App.state.localActive = false;
  };
  r.App.connections.activateLocal = async () => {
    calls.push(['local']);
    r.App.state.localActive = true;
  };

  await r.App.startupWorkspace({ resumeIds: ['c1'], attempts: 1, delayMs: 0 });
  assert.deepEqual(calls, [['setActive', 'c1']], 'SSH restore wins and local is not opened');
  assert.equal(r.App.state.activeId, 'c1');
});

test('startup workspace opens local only after an SSH restore fails', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.state.connections = [{ id: 'c1' }];
  r.App.state.sessions = {};
  r.App.connections.setActive = async (id) => calls.push(['setActive', id]);
  r.App.connections.activateLocal = async () => {
    calls.push(['local']);
    r.App.state.localActive = true;
  };

  await r.App.startupWorkspace({ resumeIds: ['c1'], attempts: 3, delayMs: 0 });
  assert.deepEqual(calls, [['local']], 'no connected session means local opens');
});

test('startup workspace opens local immediately without pending SSH or in mini mode', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.connections.activateLocal = async () => calls.push(['local']);
  await r.App.startupWorkspace({ resumeIds: [] });
  assert.deepEqual(calls, [['local']]);

  calls.length = 0;
  r.App.ui.mini = true;
  r.App.state.localActive = false;
  await r.App.startupWorkspace({ resumeIds: [] });
  assert.deepEqual(calls, [], 'mini mode never spawns the local shell');
});

test('a slow SSH activation does not reopen its pane after switching to local', async () => {
  const r = createRenderer();
  let release;
  const slowInit = new Promise((resolve) => { release = resolve; });
  const opened = [];
  r.App.state.connections = [{ id: 'c1', name: 'C', username: 'u', host: 'h', port: 22 }];
  r.App.state.sessions = { c1: { state: 'connected' } };
  r.App.terminal = {
    hosts: new Map(),
    onShow: () => {},
    onConnection: (id) => opened.push(id),
    render: () => {},
  };
  r.App.files = { init: () => slowInit, closeEditor() {} };
  r.App.ports = { refresh: async () => {} };

  const activation = r.App.connections.setActive('c1');
  await Promise.resolve();
  // The local entry takes over while files.init is still pending.
  r.App.state.localActive = true;
  r.App.state.activeId = null;
  release();
  await activation;

  assert.deepEqual(opened, [], 'the stale SSH tail must not open its pane');
  assert.equal(r.App.state.localActive, true);
  assert.equal(r.App.state.activeId, null);

  // The same tail still runs for a normal SSH activation.
  const r2 = createRenderer();
  r2.App.state.connections = [{ id: 'c1', name: 'C', username: 'u', host: 'h', port: 22 }];
  r2.App.state.sessions = { c1: { state: 'connected' } };
  r2.App.terminal = { hosts: new Map(), onShow: () => {}, onConnection: (id) => opened.push(id), render: () => {} };
  r2.App.files = { init: async () => {}, closeEditor() {} };
  r2.App.ports = { refresh: async () => {} };
  await r2.App.connections.setActive('c1');
  assert.deepEqual(opened, ['c1']);
});

test('onConnection ignores a host that no longer owns the workspace', () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  r.App.state.localActive = true;
  r.App.state.activeId = null;
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;

  r.App.terminal.onConnection('conn-1');
  assert.equal(r.App.terminal.hosts.has('conn-1'), false, 'no background host is created');
});

test('mini add-forward is guarded while the local view is active', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.state.localActive = true;
  r.App.ports = { openForm: () => calls.push(['openForm']) };
  r.App.setMini = async () => calls.push(['setMini']);
  r.App.toast = (message) => calls.push(['toast', message]);

  await r.node('mini-add-fwd').listeners.click[0]();
  assert.equal(calls.some((entry) => entry[0] === 'openForm'), false);
  assert.ok(calls.some((entry) => entry[0] === 'toast'));
});

test('switching target clears the old tree before a slow home resolves', async () => {
  const { files, App, api, calls, node } = filesSandbox();
  App.state.localActive = true;
  App.state.activeId = null;
  App.state.appInfo = { platform: 'windows' };
  App.state.openFile = { path: '/old.txt', dirty: false };
  App.state.selected = '/old.txt';
  App.state.selectedEntry = { __target: 'conn-a', path: '/old.txt', type: 'file' };
  files._treeTargetId = 'conn-a';
  node('tree').append({ nodeType: 1, textContent: 'old row', children: [] });

  let resolveHome;
  api.fs.home = () => new Promise((resolve) => { resolveHome = resolve; });
  const reads = [];
  const mutations = [];
  api.fs.read = async (...args) => {
    reads.push(args);
    return { content: '', size: 0, mtime: 0, mode: 0 };
  };
  api.fs.download = async () => { mutations.push('download'); };
  api.fs.rename = async () => { mutations.push('rename'); };
  api.fs.remove = async () => { mutations.push('remove'); };

  const pending = files.ensureLocal();
  // The reset is synchronous: no window in which the old tree can act.
  assert.equal(files._treeTargetId, null);
  assert.equal(App.state.openFile, null);
  assert.equal(App.state.selected, null);
  assert.equal(App.state.selectedEntry, null);
  assert.equal(node('path-input').value, '');
  assert.equal(node('tree').children.length, 1, 'old rows are removed immediately');

  const stale = { __target: 'conn-a', path: '/old.txt', type: 'file' };
  files.select(stale);
  assert.equal(App.state.selected, null, 'old selection is rejected');
  await files.openFile(stale);
  assert.deepEqual(reads, [], 'old row cannot read through the new target');

  App.state.selectedEntry = stale;
  await files.download();
  await files.rename();
  await files.remove();
  assert.deepEqual(mutations, [], 'stale selection never reaches fs mutations');
  assert.equal(App.state.selectedEntry, null, 'stale selection is cleared');

  resolveHome('/C:/Users/me');
  await pending;
  assert.equal(App.state.cwd, '/C:/Users/me');
  assert.equal(files._treeTargetId, 'local');
  assert.ok(calls.some((entry) => entry[0] === 'list' && entry[1] === 'local'));
});

test('startup workspace stops waiting when the user opens the local shell', async () => {
  const r = createRenderer();
  const calls = [];
  r.App.state.connections = [{ id: 'c1' }];
  r.App.state.sessions = { c1: { state: 'connecting' } };
  r.App.state.localActive = false;
  r.App.connections.setActive = async (id) => calls.push(['setActive', id]);
  r.App.connections.activateLocal = async () => calls.push(['local']);

  const pending = r.App.startupWorkspace({ resumeIds: ['c1'], attempts: 6, delayMs: 5 });
  setTimeout(() => { r.App.state.localActive = true; }, 1);
  await pending;
  assert.deepEqual(calls, [], 'a local takeover cancels the pending SSH restore');
});

test('pending create operations abort when the target switches', async () => {
  const { files, App, api, calls, toasts } = filesSandbox();
  App.state.activeId = 'conn-a';
  App.state.cwd = '/home/a';
  const writes = [];
  const dirs = [];
  api.fs.write = async (...args) => { writes.push(args); };
  api.fs.mkdir = async (...args) => { dirs.push(args); };

  const promptResolvers = [];
  App.prompt = () => new Promise((resolve) => { promptResolvers.push(resolve); });

  const creatingFile = files.newFile();
  const creatingDir = files.newDir();
  // Target changes while both prompts are still pending.
  files.resetTargetView();
  App.state.activeId = 'conn-b';
  App.state.cwd = '/home/b';
  for (const resolve of promptResolvers) resolve('x.txt');
  await creatingFile;
  await creatingDir;

  assert.deepEqual(writes, [], 'newFile must not write into the new target');
  assert.deepEqual(dirs, [], 'newDir must not mkdir in the new target');
  assert.deepEqual(toasts, [], 'no stale error is shown');
});

test('pending remove/upload/rename operations abort after a target switch', async () => {
  const { files, App, api, node, toasts } = filesSandbox();
  App.state.activeId = 'conn-a';
  App.state.cwd = '/home/a';
  App.state.selectedEntry = { __target: 'conn-a', path: '/home/a/x.txt', type: 'file' };
  App.state.selected = '/home/a/x.txt';

  const removed = [];
  const uploads = [];
  const renames = [];
  api.fs.remove = async (...args) => { removed.push(args); };
  api.fs.upload = async (...args) => { uploads.push(args); };
  api.fs.rename = async (...args) => { renames.push(args); };
  App.guard = async (label, fn) => fn();
  App.prompt = async () => 'renamed.txt';

  // Remove: confirm is open while the target changes.
  let resolveConfirm;
  App.confirm = () => new Promise((resolve) => { resolveConfirm = resolve; });
  const removing = files.remove();
  files.resetTargetView();
  App.state.activeId = 'conn-b';
  App.state.cwd = '/home/b';
  resolveConfirm(true);
  await removing;
  assert.deepEqual(removed, [], 'remove never runs against the new target');

  // Upload: picker was opened for conn-a, then target changed.
  App.state.activeId = 'conn-a';
  const input = node('upload-input');
  input.files = [];
  await files.upload();
  assert.equal(files._uploadTarget.id, 'conn-a');
  files.resetTargetView();
  App.state.activeId = 'conn-b';
  input.files = [{ name: 'picked.txt', size: 1 }];
  await files.upload();
  assert.deepEqual(uploads, [], 'a file picked for conn-a never uploads to conn-b');

  // Rename guard failure resolves, keeps one toast and leaks no rejection.
  App.state.activeId = 'conn-a';
  App.state.cwd = '/home/a';
  App.state.selectedEntry = { __target: 'conn-a', path: '/home/a/x.txt', type: 'file' };
  App.state.selected = '/home/a/x.txt';
  let toasted = 0;
  App.guard = async (label, fn) => {
    try { return await fn(); }
    catch (error) {
      toasted += 1;
      toasts.push('guard');
      throw error;
    }
  };
  api.fs.rename = async () => { throw Object.assign(new Error('target exists'), { code: 'EEXIST' }); };
  await files.rename();
  assert.equal(toasted, 1);
  assert.deepEqual(renames, [], 'the failed rename never retried against another target');
});

test('local terminal links resolve Windows paths and honour the local target', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  const RemotePathLocal = require(path.join(SRC, 'remote-path.js'));
  sandbox.window.RemotePath = RemotePathLocal;
  const calls = [];
  sandbox.App.state = { localActive: true, activeId: null, appInfo: { platform: 'windows' } };
  sandbox.App.files = {
    targetId: () => (sandbox.App.state.localActive ? 'local' : sandbox.App.state.activeId),
    homePath: async (id) => { calls.push(['home', id]); return '/C:/Users/me'; },
    ensureLocal: async () => { calls.push(['ensure']); return true; },
    suspendFollow: (path) => calls.push(['suspend', path]),
    setCwd: async (path, options) => { calls.push(['setCwd', path, options]); return true; },
    focusCwd: () => calls.push(['focus']),
    isMarkdown: (path) => /\.md$/i.test(path),
    openFileByPath: async (path, options) => { calls.push(['openFile', path, options]); },
  };
  sandbox.App.switchTab = (name) => calls.push(['tab', name]);
  sandbox.api = {
    fs: {
      stat: async (id, filePath) => {
        calls.push(['stat', id, filePath]);
        return { type: /dir$/i.test(filePath) ? 'dir' : 'file' };
      },
    },
  };
  const pane = { hostId: 'local', localId: 'plocal', remoteCwd: '/C:/Users/me', statCache: null };
  terminal.panes = new Map([['plocal', pane]]);

  assert.equal(await terminal.resolveRemotePath(pane, 'C:\\Windows'), '/C:/Windows');
  assert.equal(await terminal.resolveRemotePath(pane, '~\\notes.md'), '/C:/Users/me/notes.md');
  assert.equal(await terminal.resolveRemotePath(pane, '.\\x.txt'), '/C:/Users/me/x.txt');
  assert.ok(calls.some((entry) => entry[0] === 'home' && entry[1] === 'local'));

  calls.length = 0;
  await terminal.openRemotePath(pane, 'C:\\Temp\\dir');
  assert.deepEqual(plain(calls), [
    ['stat', 'local', '/C:/Temp/dir'],
    ['ensure'],
    ['suspend', '/C:/Temp/dir'],
    ['tab', 'files'],
    ['setCwd', '/C:/Temp/dir', { follow: false, reveal: false, connId: 'local' }],
    ['focus'],
  ]);

  calls.length = 0;
  await terminal.openRemotePath(pane, 'C:\\Temp\\note.md');
  assert.ok(calls.some((entry) => entry[0] === 'openFile' && entry[1] === '/C:/Temp/note.md'));
  const opened = calls.find((entry) => entry[0] === 'openFile');
  assert.equal(opened[2].connId, 'local');
  assert.equal(opened[2].mode, 'preview');

  // Switching away from the local view aborts every follow-up.
  calls.length = 0;
  sandbox.App.state.localActive = false;
  sandbox.App.state.activeId = 'conn-a';
  await terminal.openRemotePath(pane, 'C:\\Temp\\dir');
  assert.deepEqual(calls, []);
});

test('terminal copy shortcuts copy selections without writing to the PTY', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const writes = [];
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-copy', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async (...args) => { writes.push(args); },
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  const pane = r.App.terminal.createActive();
  await flush();
  const term = instances[0];
  assert.equal(typeof term.customKeyHandler, 'function');

  const copied = [];
  r.context.navigator = { clipboard: { writeText: async (text) => { copied.push(text); } } };
  term.selection = true;
  term.selectionText = 'selected text';
  let prevented = 0;
  const ev = (over = {}) => ({
    key: 'c', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false,
    preventDefault() { prevented += 1; }, ...over,
  });

  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, shiftKey: true })), false);
  await flush();
  assert.deepEqual(copied, ['selected text']);
  assert.deepEqual(writes, [], 'copy must not send input to the shell');
  assert.equal(prevented, 1);

  assert.equal(term.customKeyHandler(ev({ metaKey: true })), false, 'Cmd+C copies');
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false, 'Ctrl+C with selection copies');
  term.selection = false;
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), true, 'plain Ctrl+C stays SIGINT');
  term.emitData('\u0003');
  await flush();
  assert.deepEqual(writes[0], ['term-copy', '\u0003']);

  // Clipboard unavailable: execCommand fallback.
  delete r.context.navigator.clipboard;
  let exec = 0;
  r.context.document.execCommand = () => { exec += 1; return true; };
  const appended = [];
  r.context.document.body.append = (node) => { node.parent = { children: [node] }; appended.push(node); };
  const ranges = [];
  const selections = [];
  r.context.document.createRange = () => {
    const range = { selectNodeContents(node) { range.node = node; } };
    ranges.push(range);
    return range;
  };
  r.context.window.getSelection = () => {
    const selection = {
      ranges: 0, removed: 0,
      addRange(range) { selection.ranges += 1; selection.added = range; },
      removeAllRanges() { selection.removed += 1; },
    };
    selections.push(selection);
    return selection;
  };
  term.selection = true;
  term.selectionText = 'fallback text';
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, shiftKey: true })), false);
  await flush();
  assert.equal(exec, 1);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].className, 'terminal-copy-buffer');
  assert.deepEqual(Object.keys(appended[0].style), [], 'fallback uses no inline style (CSP)');
  assert.equal(appended[0].focused, undefined, 'fallback never focuses the buffer');
  assert.equal(appended[0].selected, undefined, 'fallback never calls select()');
  assert.equal(appended[0].parent, null, 'buffer is detached');
  assert.equal(selections[0].ranges, 1);
  assert.equal(selections[0].added.node, appended[0]);
  assert.equal(selections[0].removed, 2, 'selection is cleared before and after');

  // Fallback failure shows the localized toast.
  const toasts = [];
  r.App.toast = (message) => toasts.push(message);
  r.context.document.execCommand = () => false;
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, shiftKey: true })), false);
  await flush();
  assert.deepEqual(toasts, [r.text('terminal.copyFailed')]);
});

test('terminal paste shortcuts read clipboard text instead of sending ^V', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const writes = [];
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-paste', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async (...args) => { writes.push(args); },
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  r.App.terminal.createActive();
  await flush();
  const term = instances[0];

  let text = 'echo hi';
  const reads = [];
  r.context.navigator = { clipboard: {
    readText: async () => { reads.push('readText'); return text; },
    read: async () => { reads.push('read'); return []; },
  } };
  const toasts = [];
  r.App.toast = (message) => toasts.push(message);
  let prevented = 0;
  const ev = (over = {}) => ({
    type: 'keydown', key: 'v', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false,
    preventDefault() { prevented += 1; }, ...over,
  });

  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false);
  await flush();
  assert.deepEqual(term.pasted, ['echo hi']);
  assert.deepEqual(writes, [], 'paste must not write the shortcut byte to the PTY');
  assert.deepEqual(reads, ['readText'], 'text paste needs no ClipboardItem read');
  assert.equal(prevented, 1);

  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, shiftKey: true })), false);
  await flush();
  assert.equal(term.customKeyHandler(ev({ metaKey: true })), false);
  await flush();
  assert.equal(term.customKeyHandler(ev({ key: 'insert', shiftKey: true })), false);
  await flush();
  assert.deepEqual(term.pasted, ['echo hi', 'echo hi', 'echo hi', 'echo hi']);
  assert.equal(prevented, 4);

  // Keyup and AltGr (Ctrl+Alt) must stay with xterm.
  const before = reads.length;
  assert.equal(term.customKeyHandler(ev({ type: 'keyup', ctrlKey: true })), true);
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, altKey: true })), true);
  await flush();
  assert.equal(reads.length, before);
  assert.equal(term.pasted.length, 4);

  // An empty clipboard is a no-op, not an error.
  text = '';
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false);
  await flush();
  assert.equal(term.pasted.length, 4);
  assert.deepEqual(toasts, []);
  assert.equal(reads[reads.length - 1], 'read');
});

test('terminal Ctrl+V uploads a clipboard image to the SSH host and pastes its remote path', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const writes = [];
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-image', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async (...args) => { writes.push(args); },
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  const pane = r.App.terminal.createActive();
  await flush();
  const term = instances[0];

  const uploads = [];
  const removes = [];
  r.api.fs = {
    upload: async (...args) => { uploads.push(args); return {}; },
    remove: async (...args) => { removes.push(args); return {}; },
  };
  const blob = { size: 148, type: 'image/png' };
  const requested = [];
  r.context.navigator = { clipboard: {
    readText: async () => '',
    read: async () => [{
      types: ['text/html', 'image/png'],
      getType: async (type) => { requested.push(type); return blob; },
    }],
  } };
  const toasts = [];
  r.App.toast = (message, options) => toasts.push([message, options && options.type]);
  let prevented = 0;
  const event = {
    type: 'keydown', key: 'v', ctrlKey: true, shiftKey: false, metaKey: false, altKey: false,
    preventDefault() { prevented += 1; },
  };

  assert.equal(term.customKeyHandler(event), false);
  await flush();
  assert.equal(prevented, 1);
  assert.equal(uploads.length, 1);
  const [connectionId, remotePath, uploaded, options] = uploads[0];
  assert.equal(connectionId, 'conn-1');
  assert.match(remotePath, /^\/tmp\/srs-clip-[0-9a-z]+-[0-9a-f]+\.png$/);
  assert.equal(uploaded, blob);
  assert.deepEqual(plain(options), { overwrite: false });
  assert.deepEqual(requested, ['image/png']);
  // xterm.paste adds bracketed paste when the remote CLI enabled it; the
  // renderer passes only the absolute path and no trailing newline.
  assert.deepEqual(term.pasted, [remotePath]);
  assert.deepEqual(writes, [], 'the path is pasted through xterm, not written raw');
  assert.deepEqual(toasts, [[r.text('terminal.imagePasted'), 'info']]);

  // Closing the pane removes the remote temporary image (best effort).
  r.App.terminal.removePane(pane, false);
  await flush();
  assert.deepEqual(removes, [['conn-1', remotePath]]);
});

test('terminal image paste reports upload failures without pasting a path', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-fail', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async () => {},
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  r.App.terminal.createActive();
  await flush();
  const term = instances[0];

  let uploads = 0;
  r.api.fs = {
    upload: async () => { uploads += 1; throw new Error('sftp write denied'); },
    remove: async () => {},
  };
  const blob = { size: 10, type: 'image/png' };
  r.context.navigator = { clipboard: {
    readText: async () => '',
    read: async () => [{ types: ['image/png'], getType: async () => blob }],
  } };
  const toasts = [];
  r.App.toast = (message, options) => toasts.push([message, options && options.type]);

  assert.equal(term.customKeyHandler({
    type: 'keydown', key: 'v', ctrlKey: true, altKey: false, preventDefault() {},
  }), false);
  await flush();
  assert.equal(uploads, 1);
  assert.equal(term.pasted, undefined, 'a failed upload must not paste a path');
  assert.deepEqual(toasts, [[
    r.text('terminal.pasteImageFailed', { error: 'sftp write denied' }),
    'error',
  ]]);
});

test('terminal image paste enforces its size limit and reports unreadable clipboards', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-edge', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async () => {},
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  r.App.terminal.createActive();
  await flush();
  const term = instances[0];

  let uploads = 0;
  r.api.fs = {
    upload: async () => { uploads += 1; return {}; },
    remove: async () => {},
  };
  const toasts = [];
  r.App.toast = (message, options) => toasts.push([message, options && options.type]);
  const press = () => term.customKeyHandler({
    type: 'keydown', key: 'v', ctrlKey: true, altKey: false, preventDefault() {},
  });

  const huge = { size: 20 * 1024 * 1024 + 1, type: 'image/png' };
  r.context.navigator = { clipboard: {
    readText: async () => '',
    read: async () => [{ types: ['image/png'], getType: async () => huge }],
  } };
  assert.equal(press(), false);
  await flush();
  assert.equal(uploads, 0);
  assert.equal(term.pasted, undefined);
  assert.deepEqual(toasts.pop(), [
    r.text('terminal.pasteImageTooLarge', { max: 20 }),
    'error',
  ]);

  r.context.navigator = { clipboard: {
    readText: async () => '',
    read: async () => { throw new Error('permission denied'); },
  } };
  assert.equal(press(), false);
  await flush();
  assert.equal(uploads, 0);
  assert.deepEqual(toasts.pop(), [r.text('terminal.pasteFailed'), 'error']);

  r.context.navigator = {};
  assert.equal(press(), false);
  await flush();
  assert.deepEqual(toasts.pop(), [r.text('terminal.pasteFailed'), 'error']);
  assert.equal(term.pasted, undefined);
});

test('terminal image paste keeps native Ctrl+V for local panes', async () => {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const writes = [];
  r.api.localTerminal = {
    open: async (cols, rows) => ({
      terminalId: 'local-1', cols, rows, shell: 'bash',
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
  };
  r.api.terminal = {
    write: async (...args) => { writes.push(args); },
    resize: async () => {},
    close: async () => {},
  };
  r.api.fs = {
    upload: async () => { throw new Error('local panes must not upload'); },
    remove: async () => {},
  };
  r.App.state.localActive = true;
  r.App.state.activeId = null;
  r.App.state.sessions = {};
  r.node('view-terminal').hidden = false;
  r.App.terminal.createActive();
  await flush();
  const term = instances[0];
  const blob = { size: 10, type: 'image/png' };
  r.context.navigator = { clipboard: {
    readText: async () => '',
    read: async () => [{ types: ['image/png'], getType: async () => blob }],
  } };

  assert.equal(term.customKeyHandler({
    type: 'keydown', key: 'v', ctrlKey: true, altKey: false, preventDefault() {},
  }), false);
  await flush();
  assert.equal(term.pasted, undefined, 'local image paste is left to the local CLI');
  assert.deepEqual(writes, [['local-1', '\u0016']]);
});

test('link provider uses local Windows extraction without changing SSH providers', () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  sandbox.window.RemotePath = require(path.join(SRC, 'remote-path.js'));
  let localProvider = null;
  let sshProvider = null;
  const line = { translateToString: () => 'PS C:\\Users\\me> C:\\Windows\\notepad.exe' };
  const makePane = (hostId, localId) => ({
    hostId,
    localId,
    linkDisposable: null,
    term: {
      buffer: { active: { getLine: () => line } },
      registerLinkProvider: (provider) => {
        if (hostId === 'local') localProvider = provider;
        else sshProvider = provider;
        return { dispose() {} };
      },
    },
  });
  const localPane = makePane('local', 'pl');
  const sshPane = makePane('conn-a', 'ps');
  terminal.panes = new Map([['pl', localPane], ['ps', sshPane]]);
  terminal.bindFileLinks(localPane);
  terminal.bindFileLinks(sshPane);

  let localLinks;
  localProvider.provideLinks(1, (links) => { localLinks = links; });
  assert.ok(localLinks && localLinks.some((link) => link.text === 'C:\\Windows\\notepad.exe'));

  let sshLinks;
  sshProvider.provideLinks(1, (links) => { sshLinks = links; });
  assert.equal(sshLinks, undefined, 'SSH links still ignore Windows drive paths');
});

test('terminal copy fallback uses the CSP-safe offscreen class', () => {
  const css = read('styles.css');
  const js = read('terminal.js');
  assert.match(css, /\.terminal-copy-buffer\s*\{[^}]*position:\s*fixed[^}]*left:\s*-9999px[^}]*opacity:\s*0[^}]*pointer-events:\s*none[^}]*user-select:\s*text[^}]*white-space:\s*pre/);
  assert.match(js, /className = 'terminal-copy-buffer'/);
  assert.doesNotMatch(js, /\.style\./);
});

async function terminalContextMenuScene() {
  const r = createRenderer();
  vm.runInContext(read('terminal.js'), r.context);
  const instances = installTerminalLibrary(r);
  const writes = [];
  r.api.terminal = {
    open: async (cols, rows) => ({
      terminalId: 'term-menu', cols, rows,
      onData: { cleanup() {} }, onControl: { cleanup() {} },
    }),
    write: async (...args) => { writes.push(args); },
    resize: async () => {},
    close: async () => {},
  };
  r.App.state.activeId = 'conn-1';
  r.App.state.sessions = { 'conn-1': { state: 'connected' } };
  r.node('view-terminal').hidden = false;
  const pane = r.App.terminal.createActive();
  await flush();
  const term = instances[0];
  const menu = r.node('terminal-context-menu');
  const openMenu = () => {
    const event = { prevented: 0, preventDefault() { this.prevented += 1; } };
    pane.el.listeners.contextmenu[0](event);
    return event;
  };
  return { r, pane, term, menu, writes, openMenu };
}

test('terminal context menu lists copy and paste before AI actions', async () => {
  const { r, term, menu, writes, openMenu } = await terminalContextMenuScene();
  const explained = [];
  const diagnosed = [];
  r.App.ai = {
    explainSelection: (value) => explained.push(value),
    diagnoseRecent: (value) => diagnosed.push(value),
  };
  const copied = [];
  r.context.navigator = { clipboard: { writeText: async (text) => { copied.push(text); } } };
  let focused = 0;
  term.focus = () => { focused += 1; };
  term.selection = true;
  term.selectionText = '  first line\nsecond line  ';

  const event = openMenu();
  assert.equal(event.prevented, 1, 'native context menu stays intercepted');
  assert.equal(menu.hidden, false);
  assert.equal(menu.children.length, 5, 'copy, paste, separator, explain, diagnose');
  const [copyBtn, pasteBtn, sep, explainBtn, diagnoseBtn] = menu.children;
  assert.equal(copyBtn.tagName, 'BUTTON');
  assert.equal(copyBtn.role, 'menuitem');
  assert.equal(copyBtn.textContent, r.text('terminal.copy'));
  assert.equal(pasteBtn.tagName, 'BUTTON');
  assert.equal(pasteBtn.role, 'menuitem');
  assert.equal(pasteBtn.textContent, r.text('terminal.paste'));
  assert.ok(hasClass(sep, 'term-ctx-sep'));
  assert.equal(sep.role, 'separator');
  assert.equal(explainBtn.textContent, r.text('ai.explainSelection'));
  assert.equal(diagnoseBtn.textContent, r.text('ai.diagnoseRecent'));
  assert.ok(!copyBtn.disabled, 'copy is enabled with a selection');
  assert.ok(!pasteBtn.disabled, 'paste is enabled on a ready pane');
  assert.ok(!explainBtn.disabled, 'AI explain is enabled with a selection');
  assert.deepEqual(copied, [], 'opening the menu never copies by itself');
  assert.deepEqual(explained, []);
  assert.deepEqual(diagnosed, []);

  copyBtn.listeners.click[0]();
  await flush();
  assert.deepEqual(copied, ['  first line\nsecond line  '], 'raw selection, whitespace and newlines kept');
  assert.deepEqual(writes, [], 'copy never writes to the PTY');
  assert.equal(menu.hidden, true);
  assert.equal(term.selection, true, 'selection stays after copying');
  assert.equal(term.selectionText, '  first line\nsecond line  ');
  assert.equal(focused, 1, 'focus returns to the terminal');
});

test('terminal context menu copy is disabled without a selection and never copies empty text', async () => {
  const { r, pane, term, menu, openMenu } = await terminalContextMenuScene();
  const copied = [];
  const toasts = [];
  r.context.navigator = { clipboard: { writeText: async (text) => { copied.push(text); } } };
  r.App.toast = (message) => toasts.push(message);
  term.selection = false;
  term.selectionText = '';

  openMenu();
  let [copyBtn, pasteBtn] = menu.children;
  assert.ok(copyBtn.disabled, 'copy disabled without a selection');
  assert.ok(!pasteBtn.disabled, 'paste enabled on a ready pane');

  copyBtn.listeners.click[0]();
  await flush();
  assert.deepEqual(copied, [], 'an empty selection never writes to the clipboard');
  assert.deepEqual(toasts, [], 'an empty selection reports no error');

  r.App.terminal.copyTerminalSelection(pane, '');
  await flush();
  assert.deepEqual(copied, [], 'empty override writes nothing');
  assert.deepEqual(toasts, [], 'empty override reports no error');

  pane.status = 'closed';
  openMenu();
  [copyBtn, pasteBtn] = menu.children;
  assert.ok(copyBtn.disabled);
  assert.ok(pasteBtn.disabled, 'paste disabled when the pane cannot accept input');
  pane.status = 'ready';
});

test('terminal context menu paste reuses the clipboard paste path without extra input', async () => {
  const { r, term, menu, writes, openMenu } = await terminalContextMenuScene();
  const reads = [];
  r.context.navigator = { clipboard: {
    readText: async () => { reads.push('readText'); return 'echo hi'; },
    read: async () => { reads.push('read'); return []; },
  } };
  let focused = 0;
  term.focus = () => { focused += 1; };
  term.selection = false;
  term.selectionText = '';

  openMenu();
  const pasteBtn = menu.children[1];
  assert.equal(pasteBtn.textContent, r.text('terminal.paste'));
  pasteBtn.listeners.click[0]();
  await flush();
  assert.deepEqual(reads, ['readText']);
  assert.deepEqual(term.pasted, ['echo hi'], 'text is pasted as-is with no Enter or ^V');
  assert.deepEqual(writes, [], 'paste does not write raw bytes to the PTY');
  assert.equal(menu.hidden, true);
  assert.equal(focused, 1, 'focus returns to the terminal');
});

test('terminal context menu keeps copy/paste without AI and appends AI items only when available', async () => {
  const { r, term, menu, openMenu } = await terminalContextMenuScene();
  r.context.navigator = { clipboard: { writeText: async () => {} } };
  term.selection = true;
  term.selectionText = 'hello';

  openMenu();
  assert.equal(menu.children.length, 2, 'copy and paste show without App.ai');
  assert.ok(menu.children.every((child) => child.tagName === 'BUTTON'));

  r.App.ai = {};
  openMenu();
  assert.equal(menu.children.length, 2, 'App.ai without callable methods adds no items or separator');

  const diagnosed = [];
  r.App.ai = { diagnoseRecent: (lines) => diagnosed.push(lines) };
  openMenu();
  assert.equal(menu.children.length, 4, 'separator plus the single available AI item');
  assert.ok(hasClass(menu.children[2], 'term-ctx-sep'));
  assert.equal(menu.children[3].textContent, r.text('ai.diagnoseRecent'));
  menu.children[3].listeners.click[0]();
  assert.equal(menu.hidden, true);
  assert.deepEqual(diagnosed, ['']);
});

test('terminal context menu AI explain and diagnose keep their existing inputs', async () => {
  const { r, term, menu, writes, openMenu } = await terminalContextMenuScene();
  r.context.navigator = { clipboard: { writeText: async () => {} } };
  const explained = [];
  const diagnosed = [];
  r.App.ai = {
    explainSelection: (value) => explained.push(value),
    diagnoseRecent: (value) => diagnosed.push(value),
  };
  const lines = ['line-a', 'line-b'];
  term.buffer = {
    active: {
      baseY: 0, cursorX: 0, cursorY: 1, length: 2,
      getLine: (i) => (i >= 0 && i < lines.length ? { translateToString: () => lines[i] } : null),
    },
  };
  term.selection = true;
  term.selectionText = '  explain me  ';

  openMenu();
  assert.ok(hasClass(menu.children[2], 'term-ctx-sep'));
  menu.children[3].listeners.click[0]();
  assert.equal(menu.hidden, true);
  assert.deepEqual(explained, ['explain me'], 'AI explain receives the trimmed selection');

  openMenu();
  menu.children[4].listeners.click[0]();
  assert.equal(menu.hidden, true);
  assert.deepEqual(diagnosed, ['line-a\nline-b'], 'AI diagnose receives the recent lines');
  assert.deepEqual(writes, [], 'AI menu actions never write to the PTY');
});

test('terminal context menu releases its outside listener across reopen and close', async () => {
  const { r, term, menu, openMenu } = await terminalContextMenuScene();
  r.context.navigator = { clipboard: { writeText: async () => {} } };
  const active = new Set();
  const added = [];
  const removed = [];
  r.context.document.addEventListener = (type, handler) => { added.push(type); active.add(handler); };
  r.context.document.removeEventListener = (type, handler) => { removed.push(type); active.delete(handler); };

  openMenu();
  await flush();
  assert.equal(active.size, 1, 'one pointerdown listener after opening');

  // Reopening before the pending registration runs must not stack listeners.
  openMenu();
  openMenu();
  await flush();
  assert.equal(active.size, 1, 'only the newest menu keeps a listener');

  const outside = [...active][0];
  outside({ target: {} });
  assert.equal(menu.hidden, true);
  assert.equal(active.size, 0, 'outside pointerdown removes the listener');

  term.selection = true;
  term.selectionText = 'selected';
  openMenu();
  await flush();
  assert.equal(active.size, 1);
  menu.children[0].listeners.click[0]();
  assert.equal(menu.hidden, true);
  assert.equal(active.size, 0, 'clicking a menu item removes the listener');

  assert.ok(added.length >= 2 && added.every((type) => type === 'pointerdown'));
  assert.ok(removed.length >= 2 && removed.every((type) => type === 'pointerdown'));
});

test('terminal context menu separator uses theme tokens', () => {
  const css = read('ai.css');
  assert.match(css, /\.term-ctx-menu\s+\.term-ctx-sep\s*\{[^}]*height:\s*1px[^}]*background:\s*var\(--border-soft\)/);
});

test('markdown code copy fallback uses Range without inline styles', async () => {
  const r = filesSandbox();
  const appended = [];
  const ranges = [];
  const selections = [];
  let execCalls = 0;
  let execResult = true;
  const doc = {
    createElement: () => ({
      className: '', textContent: '', parent: null,
      remove() { this.parent = null; },
    }),
    body: {
      append(node) { node.parent = { children: [node] }; appended.push(node); },
    },
    createRange: () => {
      const range = { selectNodeContents(node) { range.node = node; } };
      ranges.push(range);
      return range;
    },
    execCommand: () => { execCalls += 1; return execResult; },
  };
  r.sandbox.document = doc;
  r.sandbox.navigator = {};
  r.sandbox.window.getSelection = () => {
    const selection = {
      ranges: 0, removed: 0,
      addRange(range) { selection.ranges += 1; selection.added = range; },
      removeAllRanges() { selection.removed += 1; },
    };
    selections.push(selection);
    return selection;
  };

  assert.equal(await r.files.writeClipboard('copied code'), true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].className, 'terminal-copy-buffer');
  assert.equal(Object.prototype.hasOwnProperty.call(appended[0], 'style'), false);
  assert.equal(appended[0].parent, null);
  assert.equal(ranges[0].node, appended[0]);
  assert.equal(selections[0].ranges, 1);
  assert.equal(selections[0].removed, 2);
  assert.equal(execCalls, 1);

  execResult = false;
  assert.equal(await r.files.writeClipboard('again'), false);
  assert.equal(execCalls, 2);
  assert.equal(appended.length, 2);
  assert.equal(appended[1].parent, null);
});

test('local POSIX links open absolute and relative paths without activeId', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  sandbox.window.RemotePath = require(path.join(SRC, 'remote-path.js'));
  const calls = [];
  sandbox.App.state = { localActive: true, activeId: null, appInfo: { platform: 'linux' } };
  sandbox.App.files = {
    targetId: () => (sandbox.App.state.localActive ? 'local' : sandbox.App.state.activeId),
    homePath: async () => '/Users/u',
    ensureLocal: async () => { calls.push(['ensure']); return true; },
    suspendFollow: (p) => calls.push(['suspend', p]),
    setCwd: async (p, options) => { calls.push(['setCwd', p, options]); return true; },
    focusCwd: () => calls.push(['focus']),
    isMarkdown: (p) => /\.md$/i.test(p),
    openFileByPath: async (p, options) => { calls.push(['openFile', p, options]); },
  };
  sandbox.App.switchTab = (name) => calls.push(['tab', name]);
  sandbox.api = {
    fs: {
      stat: async (id, p) => {
        calls.push(['stat', id, p]);
        return { type: /dir$/i.test(p) ? 'dir' : 'file' };
      },
    },
  };
  const pane = { hostId: 'local', localId: 'posix', remoteCwd: '/Users/u', statCache: null };
  terminal.panes = new Map([['posix', pane]]);

  assert.equal(await terminal.resolveRemotePath(pane, '/Users/u/a.txt'), '/Users/u/a.txt');
  assert.equal(await terminal.resolveRemotePath(pane, 'notes.md'), '/Users/u/notes.md');
  calls.length = 0;
  await terminal.openRemotePath(pane, '/Users/u/dir');
  assert.deepEqual(plain(calls), [
    ['stat', 'local', '/Users/u/dir'],
    ['ensure'],
    ['suspend', '/Users/u/dir'],
    ['tab', 'files'],
    ['setCwd', '/Users/u/dir', { follow: false, reveal: false, connId: 'local' }],
    ['focus'],
  ]);
  calls.length = 0;
  await terminal.openRemotePath(pane, 'notes.md');
  const opened = calls.find((entry) => entry[0] === 'openFile');
  assert.ok(opened, 'relative POSIX file opens');
  assert.equal(opened[1], '/Users/u/notes.md');
  assert.equal(opened[2].connId, 'local');
});

test('local relative links without a shell cwd ask for cwd instead of using home', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  sandbox.window.RemotePath = require(path.join(SRC, 'remote-path.js'));
  const homes = [];
  const toasts = [];
  sandbox.App.state = { localActive: true, activeId: null, appInfo: { platform: 'linux' } };
  sandbox.App.files = {
    targetId: () => (sandbox.App.state.localActive ? 'local' : sandbox.App.state.activeId),
    homePath: async (id) => { homes.push(id); return '/Users/u'; },
  };
  sandbox.App.toast = (message, options) => toasts.push({ message, ...(options || {}) });
  const pane = { hostId: 'local', localId: 'no-cwd', remoteCwd: null, statCache: null };
  terminal.panes = new Map([['no-cwd', pane]]);

  assert.equal(await terminal.resolveRemotePath(pane, 'notes.md'), null);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'follow.needCwd');
  assert.deepEqual(homes, [], 'a relative token must not fall back to home');

  assert.equal(await terminal.resolveRemotePath(pane, '/Users/u/notes.md'), '/Users/u/notes.md');
  assert.deepEqual(homes, [], 'absolute POSIX paths need no home lookup');

  pane.remoteCwd = '/Users/u';
  assert.equal(await terminal.resolveRemotePath(pane, 'notes.md'), '/Users/u/notes.md');

  pane.remoteCwd = null;
  sandbox.App.state.appInfo = { platform: 'windows' };
  assert.equal(await terminal.resolveRemotePath(pane, 'C:\\Temp\\a.txt'), '/C:/Temp/a.txt');
  assert.deepEqual(homes, [], 'a drive path is absolute and needs no cwd');

  sandbox.App.state.appInfo = { platform: 'linux' };
  assert.equal(await terminal.resolveRemotePath(pane, '~/notes.md'), '/Users/u/notes.md');
  assert.deepEqual(homes, ['local']);
  assert.equal(toasts.length, 1, 'only the missing-cwd case toasts');
});

test('unknown local platform is not assumed to be Windows', () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  sandbox.App.state = { appInfo: null };
  class FakeTerminal {
    constructor() { this.buffer = {}; }
    loadAddon() {}
    onData() {}
    onResize() {}
    attachCustomKeyEventHandler() {}
  }
  sandbox.window.Terminal = FakeTerminal;
  sandbox.window.FitAddon = { FitAddon: class {} };
  const makePane = (localId) => {
    const pane = { localId, hostId: 'local', integration: false };
    terminal.panes.set(localId, pane);
    return pane;
  };

  const unknown = makePane('unknown');
  terminal.createTerm(unknown);
  assert.equal(unknown.integration, false, 'no platform must wait for the reported shell');

  const unix = makePane('unix');
  sandbox.App.state.appInfo = { platform: 'linux' };
  terminal.createTerm(unix);
  assert.equal(unix.integration, false, 'a Unix local shell is not Windows');

  const windows = makePane('windows');
  sandbox.App.state.appInfo = { platform: 'windows' };
  terminal.createTerm(windows);
  assert.equal(windows.integration, true, 'Windows keeps its preinstalled prompt hook');
});

test('local Unix bash/zsh follow injects OSC7 without exec; other shells stay unsupported', async () => {
  const sandbox = terminalSandbox();
  const terminal = sandbox.App.terminal;
  sandbox.$ = () => null;
  sandbox.App.state = { localActive: true, activeId: null, appInfo: { platform: 'linux' } };
  const writes = [];
  let execs = 0;
  sandbox.api = {
    terminal: { write: async (...args) => { writes.push(args); } },
    exec: () => { execs += 1; throw new Error('local must not exec'); },
  };
  sandbox.App.files = { followTerminal: true, targetId: () => 'local' };
  const makePane = (shell) => {
    const line = { translateToString: (trim, cursorX) => (cursorX !== undefined ? '' : '$ ') };
    const pane = {
      hostId: 'local', localId: 'p-' + shell, status: 'ready', backendId: 'local-1',
      shell, integration: false, integrationPending: false, followError: '', followDeferred: '',
      term: { buffer: { active: { type: 'normal', baseY: 0, cursorY: 0, cursorX: 2, getLine: () => line } } },
    };
    terminal.panes.set(pane.localId, pane);
    return pane;
  };

  const bash = makePane('bash');
  await terminal.ensureIntegration(bash);
  assert.equal(bash.integration, true);
  assert.equal(writes.length, 1);
  assert.match(writes[0][1], /__srs_osc7/);
  assert.equal(writes[0][0], 'local-1');
  assert.equal(execs, 0, 'local follow never probes with exec');

  const zsh = makePane('zsh');
  await terminal.ensureIntegration(zsh);
  assert.equal(zsh.integration, true);
  assert.equal(writes.length, 2);

  const fish = makePane('fish');
  await terminal.ensureIntegration(fish);
  assert.equal(fish.integration, false);
  assert.equal(fish.followError, 'follow.unsupported');
  assert.equal(writes.length, 2);

  // Disabled follow skips injection; enabling it later triggers the local pane.
  sandbox.App.files.followTerminal = false;
  const again = makePane('bash');
  await terminal.ensureIntegration(again);
  assert.equal(writes.length, 2);
  sandbox.App.files.followTerminal = true;
  terminal.hosts.set('local', { connectionId: 'local', ids: [again.localId], activeId: again.localId });
  terminal.onFollowChanged(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(writes.length, 3);
  assert.equal(execs, 0);
});

test('rail forward-count badge renders an inside-item pill with count, arrow and localized title', () => {
  const r = createRenderer();
  r.App.state.connections = [
    { id: 'conn-a', name: 'Alpha', username: 'u', host: 'a.example', port: 22 },
    { id: 'conn-b', name: 'Beta', username: 'u', host: 'b.example', port: 22 },
  ];
  r.App.state.sessions = { 'conn-a': { state: 'connected' }, 'conn-b': { state: 'connected' } };
  r.App.monitor.counts = { 'conn-a': 3, 'conn-b': 0 };
  r.App.connections.render();

  const [rowA, rowB] = r.node('conn-list').children;
  const chipsA = within(rowA, 'conn-fwd-chip');
  assert.equal(chipsA.length, 1);
  const chip = chipsA[0];
  assert.equal(chip.title, `3 ${r.text('mini.forwards')}`);
  assert.equal(chip.children[0], '3');
  const arrows = within(chip, 'conn-fwd-arrow');
  assert.equal(arrows.length, 1);
  assert.match(arrows[0].textContent, /⇄/);
  assert.equal(within(rowB, 'conn-fwd-chip').length, 0, 'no badge when the host has no active forwards');

  const css = read('styles.css');
  const railRule = css.match(/#sidebar\.rail \.conn-fwd-chip\s*\{([^}]*)\}/);
  assert.ok(railRule, 'missing rail badge rule');
  assert.match(railRule[1], /position:\s*absolute/);
  assert.match(railRule[1], /top:\s*1px/);
  assert.match(railRule[1], /right:\s*1px/);
  assert.match(railRule[1], /min-width:\s*14px/);
  assert.match(railRule[1], /height:\s*14px/);
  assert.match(railRule[1], /z-index:\s*2/);
  assert.doesNotMatch(railRule[1], /top:\s*-|right:\s*-/, 'badge must sit inside the rail item, not bleed over neighbours');
  const arrowRule = css.match(/#sidebar\.rail \.conn-fwd-chip \.conn-fwd-arrow\s*\{([^}]*)\}/);
  assert.ok(arrowRule && /display:\s*none/.test(arrowRule[1]), 'arrow must be hidden in the narrow rail pill');
  const baseRule = css.match(/(?:^|\n)\.conn-fwd-chip\s*\{([^}]*)\}/);
  assert.ok(baseRule, 'missing expanded sidebar chip base rule');
  assert.match(baseRule[1], /var\(--accent\)/);
  assert.match(baseRule[1], /var\(--accent-soft\)/);
  assert.doesNotMatch(baseRule[1], /position:\s*absolute/, 'expanded chip stays inline in the row');
});

test('narrow workspace tabbar wraps controls instead of clipping them and keeps labels single-line', () => {
  const css = read('styles.css');
  const workspaceRule = css.match(/#workspace\s*\{([^}]*)\}/);
  assert.ok(workspaceRule && /container:\s*workspace\s*\/\s*inline-size/.test(workspaceRule[1]), '#workspace must establish an inline-size container');

  const baseTabbar = css.match(/#tabbar\s*\{([^}]*)\}/);
  assert.ok(baseTabbar);
  assert.match(baseTabbar[1], /flex-wrap:\s*nowrap/);
  assert.match(baseTabbar[1], /overflow-x:\s*auto/);
  const baseTab = css.match(/(?:^|\n)\.tab\s*\{([^}]*)\}/);
  assert.ok(baseTab);
  assert.match(baseTab[1], /white-space:\s*nowrap/, 'tab labels must never break into vertical characters');

  const narrowStart = css.indexOf('@container workspace (max-width: 760px)');
  assert.ok(narrowStart > 0, 'missing narrow workspace container query');
  const narrow = css.slice(narrowStart, narrowStart + 700);
  assert.match(narrow, /#tabbar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(narrow, /#tabbar\s*\{[^}]*overflow:\s*visible/);
  assert.match(narrow, /#tabbar \.tabbar-right\s*\{[^}]*flex:\s*1 1 100%/);
  assert.match(narrow, /#tabbar \.conn-label\s*\{[^}]*max-width:\s*96px/);
});

test('narrow workspace keeps file preview/editor usable and toolbars wrap whole buttons', () => {
  const css = read('styles.css');
  const start = css.indexOf('@container workspace (max-width: 520px)');
  assert.ok(start > 0, 'missing narrow-workspace files container query');
  const narrow = css.slice(start, start + 1400);
  assert.match(narrow, /#tree-pane\s*\{[^}]*width:\s*132px/);
  assert.match(narrow, /#tree-pane \.tsize\s*\{[^}]*display:\s*none/);
  assert.match(narrow, /#tree-resizer\s*\{[^}]*display:\s*none/);
  assert.match(narrow, /#files-toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(narrow, /#files-toolbar button\s*\{[^}]*flex:\s*0 0 auto[^}]*white-space:\s*nowrap/);
  assert.match(narrow, /#files-toolbar \.follow-label\s*\{[^}]*position:\s*static/);
  assert.match(narrow, /#image-preview-toolbar button\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(narrow, /#image-preview-toolbar \.image-info\s*\{[^}]*flex:\s*1 1 100%/);
});
