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
// The renderer now reads raw bytes; text fixtures become UTF-8 base64.
const b64 = (value) => Buffer.from(String(value), 'utf8').toString('base64');
const b64Bytes = (bytes) => Buffer.from(bytes).toString('base64');

function loadTextCodec() {
  const context = vm.createContext({
    window: {},
    console,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
  });
  vm.runInContext(read('text-codec.js'), context);
  return context.window.AppTextCodec;
}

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
    listeners: {},
    getElementById: (id) => node(id),
    querySelector: (selector) => (selector.startsWith('#') ? node(selector.slice(1)) : null),
    querySelectorAll: (selector) => (selector === '[data-i18n-title]' ? titled : []),
    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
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
    document: documentStub,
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

test('read-only editor lets Tab move focus without inserting spaces', () => {
  const r = createRenderer();
  const editor = r.node('editor');
  editor.value = 'fixed';
  editor.readOnly = true;
  editor.selectionStart = 2;
  editor.selectionEnd = 2;
  let inserted = false;
  editor.setRangeText = () => { inserted = true; };
  r.App.state.openFile = { readOnly: true, dirty: false, content: 'fixed', original: 'fixed' };

  let prevented = false;
  editor.listeners.keydown[0]({ key: 'Tab', preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'Tab must move focus out of a read-only editor');
  assert.equal(inserted, false);
  assert.equal(editor.value, 'fixed');
  assert.equal(r.App.state.openFile.dirty, false);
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

test('bridge base64 decoding keeps bytes and has a fast fallback path', async () => {
  const text = '中文abc';
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  const makeContext = (TypedArray) => {
    const context = vm.createContext({
      window: {
        __TAURI_INTERNALS__: {
          invoke: async (command) => (command === 'sftp_read'
            ? { base64: encoded, bytes: 9, totalSize: 9, mtime: 1, mode: 0 }
            : (command === 'local_fs_read' ? {} : {})),
        },
      },
      TextEncoder,
      TextDecoder,
      Uint8Array: TypedArray,
      atob,
      btoa,
    });
    vm.runInContext(read('bridge.js'), context);
    return context;
  };

  const native = makeContext(Uint8Array);
  const result = await native.window.api.fs.read('conn-1', '/中文.md', {});
  assert.equal(result.content, text);
  assert.deepEqual(Array.from(native.window.SrsBase64.decode(encoded)), Array.from(Buffer.from(text, 'utf8')));

  // WebViews without Uint8Array.fromBase64 take the plain assignment loop.
  const Legacy = new Proxy(Uint8Array, {
    get(target, property, receiver) {
      if (property === 'fromBase64') return undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  const legacy = makeContext(Legacy);
  assert.deepEqual(Array.from(legacy.window.SrsBase64.decode(encoded)), Array.from(Buffer.from(text, 'utf8')));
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
    write(data) { this.writes.push(data); }
    paste(data) { this.pasted = this.pasted || []; this.pasted.push(data); }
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

test('bridge detects a UTF-8 BOM without changing binary or base64 reads', async () => {
  const bomBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63]);
  const binaryBytes = Buffer.from([0, 1, 2]);
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command, args) => ({
          bytes: 3,
          mtime: 1,
          mode: null,
          base64: (args.path === '/bin.dat' ? binaryBytes : bomBytes).toString('base64'),
        }),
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

  const text = await fs.read('conn-1', '/bom.txt');
  assert.equal(text.content, 'abc');
  assert.equal(text.binary, false);
  assert.equal(text.bom, true);

  const binary = await fs.read('conn-1', '/bin.dat');
  assert.equal(binary.binary, true);

  const raw = await fs.read('conn-1', '/bom.txt', { encoding: 'base64' });
  assert.equal(raw.bom, false);
  assert.equal(raw.encoding, 'base64');
});

test('bridge forwards truncate and maps total size, bytes and a cut UTF-8 tail', async () => {
  const calls = [];
  const cut = Buffer.from([0x41, 0xe4, 0xb8]).toString('base64');
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(plain(args));
          if (args[0] === 'local_fs_read') {
            return { bytes: 3, mtime: 1, mode: null, base64: 'YWJj' };
          }
          if (args[1].path === '/cut.txt') {
            return {
              bytes: 3,
              totalSize: 100,
              truncated: args[1].truncate === true,
              mtime: 2,
              mode: 0,
              base64: cut,
            };
          }
          return { bytes: 4, totalSize: 100, truncated: true, mtime: 2, mode: 0, base64: 'YWJjZA==' };
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    atob,
    btoa,
  });
  vm.runInContext(read('bridge.js'), context);
  const fs = context.window.api.fs;

  const old = await fs.read('local', '/C:/old.txt', { maxBytes: 9, truncate: true });
  assert.deepEqual(calls[0], ['local_fs_read', { path: '/C:/old.txt', maxBytes: 9, truncate: true }]);
  assert.equal(old.size, 3, 'a legacy response without totalSize falls back to bytes');
  assert.equal(old.totalSize, 3);
  assert.equal(old.bytes, 3);
  assert.equal(old.truncated, false);

  const bounded = await fs.read('conn-1', '/big.txt', { maxBytes: 4, truncate: true });
  assert.deepEqual(calls[1], ['sftp_read', {
    connectionId: 'conn-1', path: '/big.txt', maxBytes: 4, truncate: true,
  }]);
  assert.equal(bounded.size, 100, 'size is the full opened file size');
  assert.equal(bounded.totalSize, 100);
  assert.equal(bounded.bytes, 4);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.content, 'abcd');

  const raw = await fs.read('conn-1', '/big.txt', { encoding: 'base64', maxBytes: 4, truncate: true });
  assert.deepEqual(calls[2], ['sftp_read', {
    connectionId: 'conn-1', path: '/big.txt', maxBytes: 4, truncate: true,
  }]);
  assert.equal(raw.encoding, 'base64');
  assert.equal(raw.size, 100);
  assert.equal(raw.totalSize, 100);
  assert.equal(raw.bytes, 4);
  assert.equal(raw.truncated, true);
  assert.equal(raw.content, 'YWJjZA==');

  // A bounded read may end inside a multi-byte character: drop only the
  // incomplete tail and keep the readable prefix instead of calling it binary.
  const repaired = await fs.read('conn-1', '/cut.txt', { maxBytes: 3, truncate: true });
  assert.equal(repaired.binary, false);
  assert.equal(repaired.content, 'A');
  assert.equal(repaired.truncatedChar, true);
  assert.equal(repaired.size, 100);

  // Without the truncate flag an invalid UTF-8 payload still stays binary.
  const invalid = await fs.read('conn-1', '/cut.txt', { maxBytes: 3 });
  assert.equal(invalid.binary, true);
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

test('the sidebar shows the whole jump chain and the welcome copy describes the runtime page', async () => {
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

  // The welcome copy describes the current product: AI runtimes are dispatched
  // from the terminal directory and progress lives in the status bar.
  assert.doesNotMatch(r.text('welcome.sub'), /ProxyJump|延期|deferred/i);
  assert.match(r.text('welcome.sub'), /AI 运行时/);
  assert.match(r.text('welcome.sub'), /终端目录/);
  assert.match(r.text('sshconfig.hint', { path: '~/.ssh/config' }), /凭据/);

  await App.setLang('en');
  assert.doesNotMatch(r.text('welcome.sub'), /deferred|ProxyJump/i);
  assert.match(r.text('welcome.sub'), /AI runtimes/);
  assert.match(r.text('welcome.sub'), /terminal directory/);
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

test('remote-path keeps CJK file names clickable without changing ASCII rules', () => {
  const texts = (line) => RemotePath.extract(line).map((hit) => hit.text);
  assert.deepEqual(texts('cat 中文笔记.md'), ['中文笔记.md']);
  assert.deepEqual(texts('cat docs/中文笔记.md'), ['docs/中文笔记.md']);
  assert.deepEqual(texts('cat 中文目录/笔记.txt'), ['中文目录/笔记.txt']);
  assert.deepEqual(texts('/tmp/中文笔记.md ./中文笔记.md'), ['/tmp/中文笔记.md', './中文笔记.md']);
  const suffixed = RemotePath.extract('cat 笔记.md:3');
  assert.deepEqual(suffixed.map((hit) => [hit.text, hit.line]), [['笔记.md', 3]]);
  // Adjacent CJK punctuation is stripped, not treated as part of the name.
  assert.deepEqual(texts('cat 中文.md，然后'), ['中文.md']);
  // URLs and Windows separators stay out.
  assert.equal(RemotePath.extract('https://例子.测试/中文.md').length, 0);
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

// ---------- files.js cwd guards ----------
function filesSandbox({ locale = false } = {}) {
  const toasts = [];
  const nodes = new Map();
  const scripts = [];
  const makeNode = () => {
    const classes = new Set();
    const created = {
      value: '', hidden: false, textContent: '', children: [], focused: false, _html: '',
      append(...items) {
        for (const item of items) {
          if (typeof item === 'string') this.textContent += item;
          else if (item) {
            this.children.push(item);
            if (item.textContent) this.textContent += item.textContent;
          }
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.textContent = '';
        this.append(...items);
      },
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        contains(name) { return classes.has(name); },
      },
      addEventListener() {}, remove() {}, querySelector(selector) {
        const sel = String(selector || '');
        const matches = (child) => {
          if (!child || typeof child !== 'object') return false;
          if (sel === 'span') return child.tagName === 'SPAN';
          if (sel === 'use') return child.tagName === 'USE';
          if (sel.startsWith('.')) {
            return String(child.className || '').split(/\s+/).includes(sel.slice(1));
          }
          return false;
        };
        const walk = (root) => {
          for (const child of root.children || []) {
            if (matches(child)) return child;
            const found = walk(child);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      click() { this.clicked = (this.clicked || 0) + 1; },
      focus() { this.focused = true; },
    };
    // A minimal attribute store, so an <img> behaves like the real element:
    // `src` reflects the attribute (empty once it is removed), every `src`
    // assignment is recorded, and every load/error handler that was ever
    // attached is kept so a test can replay a late event from an older render.
    const attrs = {};
    const removedAttributes = [];
    const srcAssignments = [];
    const loadHandlers = [];
    const errorHandlers = [];
    created.setAttribute = (name, value) => { attrs[String(name)] = String(value); };
    created.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(attrs, String(name))
      ? attrs[String(name)] : null);
    created.removeAttribute = (name) => {
      delete attrs[String(name)];
      removedAttributes.push(String(name));
    };
    let onloadValue = null;
    let onerrorValue = null;
    Object.defineProperty(created, 'src', {
      enumerable: false,
      get() { return Object.prototype.hasOwnProperty.call(attrs, 'src') ? attrs.src : ''; },
      set(value) {
        srcAssignments.push(String(value));
        attrs.src = String(value);
      },
    });
    Object.defineProperty(created, 'onload', {
      enumerable: false,
      get() { return onloadValue; },
      set(value) {
        onloadValue = value;
        if (typeof value === 'function') loadHandlers.push(value);
      },
    });
    Object.defineProperty(created, 'onerror', {
      enumerable: false,
      get() { return onerrorValue; },
      set(value) {
        onerrorValue = value;
        if (typeof value === 'function') errorHandlers.push(value);
      },
    });
    Object.defineProperty(created, 'innerHTML', {
      get() { return created._html; },
      set(value) { created._html = String(value); if (created._html === '') created.children = []; },
    });
    Object.defineProperty(created, 'removedAttributes', { enumerable: false, get() { return removedAttributes; } });
    Object.defineProperty(created, 'srcAssignments', { enumerable: false, get() { return srcAssignments; } });
    Object.defineProperty(created, 'loadHandlers', { enumerable: false, get() { return loadHandlers; } });
    Object.defineProperty(created, 'errorHandlers', { enumerable: false, get() { return errorHandlers; } });
    created.attrs = attrs;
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
    errCode: (error) => (error && error.code) || null,
    confirm: async () => true,
    setStatus() {}, setStatusRight() {},
  };
  const sandbox = {
    App, console, setTimeout, clearTimeout, Map, Promise, window: { api },
    TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, atob, URL,
    document: {
      documentElement: { lang: '', dataset: {} },
      body: { classList: { contains: () => false, add() {}, remove() {} } },
      querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
      // Lazy vendor injection: scripts are recorded so a test can replay
      // load/error exactly once, like the real <head> append.
      createElement(tag) {
        const created = makeNode();
        created.tagName = String(tag || '').toUpperCase();
        if (created.tagName === 'SCRIPT') scripts.push(created);
        return created;
      },
      head: { append() {} },
      // Mermaid SVG adoption imports a parsed node; the renderer test uses a
      // fake parser, so a pass-through import is enough.
      importNode: (node) => node,
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.$ = (selector) => node(String(selector).replace(/^#/, ''));
  sandbox.$all = () => [];
  sandbox.el = (tag, attrs = {}, ...children) => {
    const created = Object.assign(makeNode(), { tagName: String(tag || '').toUpperCase() });
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'class') created.className = String(value);
      else if (key === 'style') created.style = { cssText: String(value) };
      else if (value !== null && value !== undefined) created.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      created.append(child);
    }
    return created;
  };
  sandbox.icon = () => ({});
  sandbox.t = (key, params) => {
    if (!params) return key;
    return `${key} ${JSON.stringify(params)}`;
  };
  sandbox.CSS = { escape: (value) => value };
  sandbox.getComputedStyle = () => ({ lineHeight: '20px' });
  sandbox.fmtBytes = (n) => `${n} B`;
  sandbox.fmtTime = (ms) => `t${ms}`;
  // Mirror the static header markup: the view toggle owns one label and one
  // sprite <use>, which syncFileViewButton() updates in place.
  const viewToggle = node('btn-file-view');
  viewToggle.append(sandbox.el('span'));
  viewToggle.append(sandbox.el('use'));
  const context = vm.createContext(sandbox);
  vm.runInContext(read('remote-path.js'), context, { filename: 'remote-path.js' });
  sandbox.RemotePath = sandbox.window.RemotePath;
  if (locale) {
    vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
    // i18n writes t/setLang onto `window`; files.js reads the global t.
    sandbox.t = sandbox.window.t;
  }
  vm.runInContext(read('text-codec.js'), context, { filename: 'text-codec.js' });
  sandbox.AppTextCodec = sandbox.window.AppTextCodec;
  vm.runInContext(read('file-views.js'), context, { filename: 'file-views.js' });
  sandbox.AppFileViews = sandbox.window.AppFileViews;
  vm.runInContext(read('pdf-reading.js'), context, { filename: 'pdf-reading.js' });
  sandbox.AppPdfReading = sandbox.window.AppPdfReading;
  vm.runInContext(read('md-reading.js'), context, { filename: 'md-reading.js' });
  sandbox.AppMdReading = sandbox.window.AppMdReading;
  vm.runInContext(read('code-highlight.js'), context, { filename: 'code-highlight.js' });
  sandbox.AppCodeHighlight = sandbox.window.AppCodeHighlight;
  vm.runInContext(read('mermaid-zoom.js'), context, { filename: 'mermaid-zoom.js' });
  sandbox.AppMermaidZoom = sandbox.window.AppMermaidZoom;
  vm.runInContext(read('files.js'), context, { filename: 'files.js' });
  return { files: sandbox.App.files, App: sandbox.App, api, calls, node, toasts, sandbox, scripts };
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

// ---------- optional fenced-code highlighting ----------
function highlightCode(text, lang) {
  const classes = new Set();
  const removed = [];
  const code = {
    tagName: 'CODE',
    textContent: String(text),
    isConnected: true,
    _html: null,
    classList: {
      add(name) { classes.add(name); },
      contains(name) { return classes.has(name); },
    },
    getAttribute(name) { return String(name) === 'data-md-lang' ? lang : null; },
    removeAttribute(name) { removed.push(String(name)); },
    closest() { return null; },
  };
  Object.defineProperty(code, 'innerHTML', {
    get() { return this._html; },
    set(value) { this._html = String(value); },
  });
  code.classes = classes;
  code.removed = removed;
  return code;
}

function codeBox(codes) {
  return {
    querySelectorAll: (selector) => (selector === 'pre > code[data-md-lang]' ? codes : []),
  };
}

const flushHighlight = () => new Promise((resolve) => setTimeout(resolve, 0));

function highlightLib(languages) {
  return {
    getLanguage: (language) => (languages.includes(language) ? { name: language } : undefined),
    highlight: (text, options) => ({ value: `<span class="hljs-${options.language}">${text}</span>` }),
  };
}

test('code highlighting: known languages are coloured in place, unknown stays plain', async () => {
  const { files, App } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true };
  files._mdToken = 4;
  files.loadCodeHighlight = () => Promise.resolve(highlightLib(['javascript', 'python']));

  const js = highlightCode('const x = 1;', 'js');
  const py = highlightCode('print(1)', 'py');
  const unknown = highlightCode('???', 'mystery');
  const unlabelled = highlightCode('no label', null);
  files.enhanceCodeBlocks(codeBox([js, py, unknown, unlabelled]), 4);
  await flushHighlight();

  assert.equal(js._html, '<span class="hljs-javascript">const x = 1;</span>');
  assert.equal(py._html, '<span class="hljs-python">print(1)</span>');
  assert.ok(js.classes.has('hljs') && py.classes.has('hljs'));
  assert.deepEqual(js.removed, ['data-md-lang']);
  assert.equal(unknown._html, null, 'an unsupported language is left alone');
  assert.deepEqual(unknown.removed, []);
  assert.equal(unlabelled._html, null, 'a block without a label is never guessed');
  assert.deepEqual(unlabelled.removed, []);
});

test('code highlighting: block and document budgets stop further colouring', async () => {
  const { files, App } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true };
  files._mdToken = 5;
  files.loadCodeHighlight = () => Promise.resolve(highlightLib(['javascript']));

  // A single block over 64 KiB is skipped, but it does not stop later blocks.
  const huge = highlightCode('x'.repeat(65537), 'js');
  const afterHuge = highlightCode('after', 'js');
  files.enhanceCodeBlocks(codeBox([huge, afterHuge]), 5);
  await flushHighlight();
  assert.equal(huge._html, null);
  assert.deepEqual(huge.removed, []);
  assert.notEqual(afterHuge._html, null, 'an oversized block is skipped on its own');

  // Five 60k blocks: the first four fit the 256 KiB document budget, the fifth
  // crosses it and stays plain.
  const blocks = Array.from({ length: 5 }, () => highlightCode('y'.repeat(60000), 'js'));
  files.enhanceCodeBlocks(codeBox(blocks), 5);
  await flushHighlight();
  for (const block of blocks.slice(0, 4)) assert.notEqual(block._html, null);
  assert.equal(blocks[4]._html, null);
  assert.deepEqual(blocks[4].removed, []);
});

test('code highlighting: a stale token or switched file never writes', async () => {
  const { files, App } = filesSandbox();
  const owner = { path: '/a.md', markdown: true };
  App.state.openFile = owner;
  files._mdToken = 7;
  files.loadCodeHighlight = () => Promise.resolve(highlightLib(['javascript']));

  const stale = highlightCode('const a = 1;', 'js');
  files.enhanceCodeBlocks(codeBox([stale]), 7);
  files._mdToken = 8; // a newer render owns the preview now
  await flushHighlight();
  assert.equal(stale._html, null);
  assert.deepEqual(stale.removed, []);

  const fresh = highlightCode('const b = 2;', 'js');
  files.enhanceCodeBlocks(codeBox([fresh]), 8);
  await flushHighlight();
  assert.notEqual(fresh._html, null);

  const switched = highlightCode('const c = 3;', 'js');
  App.state.openFile = owner;
  files.enhanceCodeBlocks(codeBox([switched]), 8);
  App.state.openFile = { path: '/b.md', markdown: true };
  await flushHighlight();
  assert.equal(switched._html, null, 'a switched file must not receive old output');
});

test('code highlighting: the vendor script is injected once and its load is cached', async () => {
  const { files, sandbox, scripts } = filesSandbox();
  assert.equal(scripts.length, 0);
  const first = files.loadCodeHighlight();
  const second = files.loadCodeHighlight();
  assert.equal(first, second, 'concurrent renders share one promise');
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].src, 'vendor/highlight/highlight.min.js');
  assert.equal(scripts[0].async, true);

  const lib = highlightLib(['javascript']);
  sandbox.window.hljs = lib;
  scripts[0].onload();
  assert.equal(await first, lib);
  assert.equal(await files.loadCodeHighlight(), lib, 'a loaded library is reused');
  assert.equal(scripts.length, 1);
});

test('code highlighting: a failed vendor load keeps plain text and never retries', async () => {
  const { files, App, scripts } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true };
  files._mdToken = 11;

  const code = highlightCode('const x = 1;', 'js');
  files.enhanceCodeBlocks(codeBox([code]), 11);
  assert.equal(scripts.length, 1);
  scripts[0].onerror();
  await flushHighlight();
  assert.equal(code._html, null, 'the escaped source stays as-is');
  assert.deepEqual(code.removed, []);

  files.enhanceCodeBlocks(codeBox([code]), 11);
  await flushHighlight();
  assert.equal(scripts.length, 1, 'a failed load is cached, not retried');
  assert.equal(code._html, null);
});

test('text codec detects UTF-8, UTF-16 and UTF-32 byte order marks', () => {
  const codec = loadTextCodec();
  const utf8 = codec.decode(new TextEncoder().encode('中文'));
  assert.equal(utf8.text, '中文');
  assert.equal(utf8.encoding, 'utf-8');
  assert.equal(utf8.bom, false);
  assert.equal(utf8.binary, false);
  assert.equal(utf8.supported, true);
  assert.equal(utf8.truncatedChar, false);
  assert.equal(utf8.unsupported, false);

  const withBom = codec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]));
  assert.equal(withBom.text, 'hi');
  assert.equal(withBom.bom, true);
  assert.equal(withBom.encoding, 'utf-8');

  // Only the detected BOM is removed; a second one stays as text.
  const twice = codec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x68]));
  assert.equal(twice.text, '\uFEFFh');
  assert.equal(twice.bom, true);

  const le = codec.decode(new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]));
  assert.equal(le.text, 'Hi');
  assert.equal(le.encoding, 'utf-16le');
  assert.equal(le.bom, false);
  assert.notEqual(le.text.charCodeAt(0), 0xfeff);
  assert.equal(le.supported, true);

  const be = codec.decode(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]));
  assert.equal(be.text, 'Hi');
  assert.equal(be.encoding, 'utf-16be');
  assert.equal(be.bom, false);

  const guessedLe = codec.decode(new Uint8Array([0x48, 0x00, 0x69, 0x00, 0x21, 0x00]));
  assert.equal(guessedLe.text, 'Hi!');
  assert.equal(guessedLe.encoding, 'utf-16le');
  const guessedBe = codec.decode(new Uint8Array([0x00, 0x48, 0x00, 0x69, 0x00, 0x21]));
  assert.equal(guessedBe.text, 'Hi!');
  assert.equal(guessedBe.encoding, 'utf-16be');

  for (const utf32 of [
    [0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00],
    [0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41],
  ]) {
    const decoded = codec.decode(new Uint8Array(utf32));
    assert.equal(decoded.encoding, 'unknown');
    assert.equal(decoded.unsupported, true);
    assert.equal(decoded.binary, false);
  }

  const empty = codec.decode(new Uint8Array(0));
  assert.equal(empty.text, '');
  assert.equal(empty.encoding, 'utf-8');
  assert.equal(empty.binary, false);
});

test('text codec keeps GB18030 manual, flags binary and truncated UTF-8', () => {
  const codec = loadTextCodec();
  const supported = codec.supportedEncodings();
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be', 'gb18030']) {
    assert.equal(typeof supported[encoding], 'boolean', `${encoding} support is probed`);
  }
  assert.equal(supported['utf-8'], true);

  // A WebView without TextDecoder must report no support instead of throwing.
  const bareContext = vm.createContext({ window: {}, Uint8Array, ArrayBuffer });
  vm.runInContext(read('text-codec.js'), bareContext);
  const bareCodec = bareContext.window.AppTextCodec;
  assert.equal(bareCodec.supportedEncodings()['utf-8'], false);
  const bare = bareCodec.decode(new Uint8Array([0x41]));
  assert.equal(bare.encoding, 'unknown');
  assert.equal(bare.supported, false);

  const gbBytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
  const manual = codec.decode(gbBytes, { encoding: 'gb18030' });
  assert.equal(manual.encoding, 'gb18030');
  if (supported['gb18030']) {
    assert.equal(manual.text, '中文');
    assert.equal(manual.supported, true);
  } else {
    assert.equal(manual.supported, false);
    assert.equal(manual.unsupported, true);
  }
  // Automatic detection must not guess GB18030 from invalid UTF-8 bytes.
  const automatic = codec.decode(gbBytes);
  assert.equal(automatic.encoding, 'unknown');
  assert.notEqual(automatic.text, '中文');
  assert.equal(automatic.binary, false);

  // NUL-heavy bytes are binary even if their parity could look like UTF-16.
  const binary = codec.decode(new Uint8Array([0x00, 0x01, 0x00, 0x02]));
  assert.equal(binary.binary, true);
  assert.equal(binary.text, '');

  const broken = codec.decode(new Uint8Array([0x80, 0x81, 0x82]));
  assert.equal(broken.encoding, 'unknown');
  assert.equal(broken.binary, false);
  assert.equal(broken.supported, false);
  assert.equal(broken.unsupported, true);

  // The same incomplete tail is only repairable when the read itself was
  // truncated. A complete file must not drop those bytes as "truncated".
  const incomplete = new Uint8Array([0x41, 0xe4, 0xb8]);
  const completeRead = codec.decode(incomplete);
  assert.equal(completeRead.encoding, 'unknown');
  assert.equal(completeRead.binary, false);
  assert.equal(completeRead.lossy, true);
  assert.equal(completeRead.unsupported, true);
  assert.equal(completeRead.truncatedChar, false);
  assert.notEqual(completeRead.text, 'A', 'a complete read must not silently drop its tail');
  assert.match(completeRead.text, /\uFFFD/);

  const truncated = codec.decode(incomplete, { truncated: true });
  assert.equal(truncated.text, 'A');
  assert.equal(truncated.encoding, 'utf-8');
  assert.equal(truncated.binary, false);
  assert.equal(truncated.lossy, false);
  assert.equal(truncated.truncatedChar, true);
});

test('text codec honours manual encodings, lossy flags and empty input', () => {
  const codec = loadTextCodec();
  const supported = codec.supportedEncodings();

  const utf8Bom = codec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]), { encoding: 'utf-8' });
  assert.equal(utf8Bom.text, 'hi');
  assert.equal(utf8Bom.encoding, 'utf-8');
  assert.equal(utf8Bom.bom, true);
  assert.equal(utf8Bom.lossy, false);

  // Explicit UTF-8 must not silently fall back to another encoding.
  const brokenUtf8 = codec.decode(new Uint8Array([0x80, 0x81]), { encoding: 'utf-8' });
  assert.equal(brokenUtf8.encoding, 'utf-8');
  assert.equal(brokenUtf8.lossy, true);
  assert.equal(brokenUtf8.binary, false);

  // NUL is valid UTF-8, so explicit UTF-8 needs a binary guard of its own.
  const nulUtf8 = codec.decode(new Uint8Array([0x41, 0x00, 0x42]), { encoding: 'utf-8' });
  assert.equal(nulUtf8.binary, true);
  assert.equal(nulUtf8.lossy, true);
  assert.equal(nulUtf8.unsupported, true);
  assert.equal(nulUtf8.text, '');

  const le = codec.decode(new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]), { encoding: 'utf-16le' });
  assert.equal(le.text, 'Hi');
  assert.equal(le.encoding, 'utf-16le');
  assert.equal(le.bom, false);
  assert.equal(le.lossy, false);
  assert.equal(le.supported, supported['utf-16le']);

  const be = codec.decode(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]), { encoding: 'utf-16be' });
  assert.equal(be.text, 'Hi');
  assert.equal(be.encoding, 'utf-16be');
  assert.equal(be.lossy, false);

  const gbBytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
  const gb = codec.decode(gbBytes, { encoding: 'gb18030' });
  assert.equal(gb.encoding, 'gb18030');
  if (supported['gb18030']) {
    assert.equal(gb.text, '中文');
    assert.equal(gb.lossy, false);
  } else {
    assert.equal(gb.lossy, true);
    assert.equal(gb.unsupported, true);
  }

  const emptyAuto = codec.decode(new Uint8Array(0));
  assert.equal(emptyAuto.encoding, 'utf-8');
  assert.equal(emptyAuto.text, '');
  assert.equal(emptyAuto.lossy, false);
  const emptyLe = codec.decode(new Uint8Array(0), { encoding: 'utf-16le' });
  assert.equal(emptyLe.encoding, 'utf-16le');
  assert.equal(emptyLe.lossy, false);
  const emptyGb = codec.decode(new Uint8Array(0), { encoding: 'gb18030' });
  assert.equal(emptyGb.encoding, 'gb18030');

  // Binary and undetectable bytes never claim a clean decode.
  assert.equal(codec.decode(new Uint8Array([0x00, 0x01, 0x00, 0x02])).lossy, true);
  const utf32 = codec.decode(new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]));
  assert.equal(utf32.encoding, 'unknown');
  assert.equal(utf32.unsupported, true);
  assert.equal(utf32.lossy, false);
});

test('text preview preserves the dominant EOL and UTF-8 BOM on save', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  const writes = [];
  const bodies = {
    '/home/crlf.txt': { content: b64('\uFEFFone\r\ntwo\r\n'), size: 8, bom: true },
    '/home/lf.txt': { content: b64('one\ntwo\n'), size: 8, bom: false },
    '/home/cr.txt': { content: b64('one\rtwo\r'), size: 8, bom: false },
  };
  api.fs.read = async (id, path) => {
    reads.push([id, path]);
    return { ...bodies[path], mtime: 7, mode: 0, binary: false };
  };
  api.fs.write = async (...args) => {
    writes.push(args);
    return { size: args[2].length, mtime: 9, mode: 0 };
  };

  await files.openFile({ __target: 'conn-a', path: '/home/crlf.txt', name: 'crlf.txt', type: 'file' });
  assert.equal(node('editor').value, 'one\ntwo\n');
  assert.equal(App.state.openFile.dirty, false);
  assert.equal(App.state.openFile.eol, 'crlf');
  assert.equal(App.state.openFile.mixedEol, false);
  assert.equal(App.state.openFile.bom, true);
  assert.equal(App.state.openFile.encoding, 'utf-8');
  assert.equal(App.state.openFile.encodingSource, 'bom');
  assert.equal(node('editor-encoding').value, 'auto');
  assert.match(node('editor-info').textContent, /files\.encoding\.utf8 BOM · CRLF$/);

  node('editor').value = 'one\ntwo\nthree\n';
  files.onEditorInput();
  assert.equal(App.state.openFile.dirty, true);
  await files.save();
  assert.deepEqual(writes[0].slice(0, 3), ['conn-a', '/home/crlf.txt', '\uFEFFone\r\ntwo\r\nthree\r\n']);
  assert.equal(App.state.openFile.original, 'one\ntwo\nthree\n');
  assert.equal(App.state.openFile.dirty, false);
  assert.equal(App.state.openFile.bom, true);
  assert.equal(App.state.openFile.eol, 'crlf');

  await files.openFile({ __target: 'conn-a', path: '/home/lf.txt', name: 'lf.txt', type: 'file' });
  assert.equal(App.state.openFile.eol, 'lf');
  assert.equal(node('editor').value, 'one\ntwo\n');
  node('editor').value = 'one\ntwo\nthree\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes[1][2], 'one\ntwo\nthree\n');
  assert.match(node('editor-info').textContent, /files\.encoding\.utf8 · LF$/);

  await files.openFile({ __target: 'conn-a', path: '/home/cr.txt', name: 'cr.txt', type: 'file' });
  assert.equal(App.state.openFile.eol, 'cr');
  assert.equal(node('editor').value, 'one\ntwo\n');
  node('editor').value = 'one\ntwo\nthree\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes[2][2], 'one\rtwo\rthree\r');
  assert.match(node('editor-info').textContent, /files\.encoding\.utf8 · CR$/);

  const crlfInfo = files.detectEol('a\r\nb\r\nc\n');
  assert.equal(crlfInfo.eol, 'crlf');
  assert.equal(crlfInfo.mixedEol, true);
  assert.equal(files.serializeText('a\r\nb\r', { eol: 'lf', bom: true }), '\uFEFFa\nb\n');
});

test('opening another file guards unsaved changes and reloads only after confirmation', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  let confirms = 0;
  let mode = 'cancel';
  let readFails = false;
  App.confirm = async () => {
    confirms += 1;
    if (mode === 'switch') App.state.activeId = 'conn-b';
    return mode !== 'cancel';
  };
  api.fs.read = async (id, path) => {
    reads.push([id, path]);
    if (readFails) throw new Error('boom');
    return { content: b64('fresh\n'), size: 6, mtime: 2, mode: 0, binary: false, bom: false };
  };
  const old = {
    __target: 'conn-a', path: '/home/a.txt', content: 'old\n', original: 'old\n',
    eol: 'lf', bom: false, mixedEol: false, dirty: true, binary: false, markdown: false,
  };
  App.state.openFile = old;
  node('editor').value = 'old edited\n';

  await files.openFile({ __target: 'conn-a', path: '/home/b.txt', name: 'b.txt', type: 'file' });
  assert.equal(confirms, 1);
  assert.equal(App.state.openFile, old, 'cancel keeps the current document');
  assert.equal(node('editor').value, 'old edited\n');
  assert.deepEqual(reads, [], 'the new file is not read before confirmation');

  await files.openFile({ __target: 'conn-a', path: '/home/a.txt', name: 'a.txt', type: 'file' });
  assert.equal(confirms, 1, 'reopening the same dirty file does not prompt');
  assert.deepEqual(reads, []);

  readFails = true;
  mode = 'ok';
  await files.openFile({ __target: 'conn-a', path: '/home/b.txt', name: 'b.txt', type: 'file' });
  assert.equal(confirms, 2);
  assert.deepEqual(reads, [['conn-a', '/home/b.txt']]);
  assert.equal(App.state.openFile, old, 'a failed read keeps the old document');
  assert.equal(node('editor').value, 'old edited\n');

  readFails = false;
  reads.length = 0;
  mode = 'switch';
  await files.openFile({ __target: 'conn-a', path: '/home/b.txt', name: 'b.txt', type: 'file' });
  assert.equal(confirms, 3);
  assert.equal(App.state.activeId, 'conn-b');
  assert.deepEqual(reads, [], 'a target switch during confirmation aborts the open');
  assert.equal(App.state.openFile, old);
  App.state.activeId = 'conn-a';

  mode = 'ok';
  await files.openFile({ __target: 'conn-a', path: '/home/b.txt', name: 'b.txt', type: 'file' });
  assert.equal(confirms, 4);
  assert.deepEqual(reads, [['conn-a', '/home/b.txt']]);
  assert.equal(App.state.openFile.path, '/home/b.txt');
  assert.equal(node('editor').value, 'fresh\n');
});

test('large files open a bounded read-only preview with a full-size banner', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  const downloads = [];
  files.download = (payload) => downloads.push(payload);
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return {
      content: b64('prefix\n'),
      size: 9 * 1024 * 1024,
      totalSize: 9 * 1024 * 1024,
      bytes: 2 * 1024 * 1024,
      truncated: true,
      mtime: 5,
      mode: 0,
      binary: false,
      bom: false,
    };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/big.txt', name: 'big.txt', type: 'file',
    size: 9 * 1024 * 1024,
  });

  assert.deepEqual(plain(reads[0][2]), {
    encoding: 'base64', maxBytes: 2 * 1024 * 1024, truncate: true,
  });
  const f = App.state.openFile;
  assert.equal(f.readOnly, true);
  assert.equal(f.truncated, true);
  assert.equal(f.totalSize, 9 * 1024 * 1024);
  assert.equal(f.size, 9 * 1024 * 1024);
  assert.equal(f.bytes, 2 * 1024 * 1024);
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.lossy, false);
  assert.equal(f.unsupported, false);
  assert.ok(f.rawBytes instanceof Uint8Array);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('editor').disabled, false, 'readOnly keeps selection/copy available');
  assert.equal(node('editor').focused, false, 'a read-only preview must not steal focus');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('editor-encoding').hidden, false);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.equal(node('editor-banner').hidden, false);
  assert.equal(node('editor-banner').title, 'files.truncated.title');
  assert.match(node('editor-banner-text').textContent, /9437184 B/);
  assert.match(node('editor-banner-text').textContent, /2097152 B/);
  assert.equal(node('editor-banner-download').hidden, false);
  node('editor-banner-download').onclick();
  assert.deepEqual(plain(downloads), [{
    __target: 'conn-a', path: '/home/big.txt', name: 'big.txt', type: 'file',
  }]);
  assert.match(node('editor-info').textContent, /files\.readOnly/);

  // The text lives in the status span; the action is a static sibling.
  const html = read('index.html');
  assert.doesNotMatch(html, /id="editor-banner"[^>]*role="status"/);
  assert.match(html, /<span id="editor-banner-text" role="status"><\/span>/);
  assert.match(html, /<button id="editor-banner-download"[^>]*\bhidden\b/);
});

test('small files stay editable and hide the truncation banner', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return {
      content: b64('small\n'), size: 1024, totalSize: 1024, bytes: 6,
      truncated: false, mtime: 3, mode: 0, binary: false, bom: false,
    };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/small.txt', name: 'small.txt', type: 'file', size: 1024,
  });

  assert.deepEqual(plain(reads[0][2]), {
    encoding: 'base64', maxBytes: 8 * 1024 * 1024, truncate: true,
  });
  const f = App.state.openFile;
  assert.equal(f.readOnly, false);
  assert.equal(f.truncated, false);
  assert.equal(f.size, 1024);
  assert.equal(f.encoding, 'utf-8');
  assert.equal(node('editor').readOnly, false);
  assert.equal(node('editor').focused, true);
  assert.equal(node('btn-save').hidden, false);
  assert.equal(node('editor-banner').hidden, true);
  assert.equal(node('editor-banner-download').hidden, true);
  assert.equal(node('editor-encoding').hidden, false);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.doesNotMatch(node('editor-info').textContent, /files\.readOnly/);
});

test('openFile asks stat when the entry has no size and falls back to 8 MiB on failure', async () => {
  const { files, api } = filesSandbox();
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return { content: b64(''), size: 1, totalSize: 1, bytes: 0, truncated: false, binary: false };
  };
  api.fs.stat = async () => ({ type: 'file', size: 9 * 1024 * 1024 });
  await files.openFile({ __target: 'conn-a', path: '/home/stat.txt', name: 'stat.txt', type: 'file' });
  assert.deepEqual(plain(reads[0][2]), {
    encoding: 'base64', maxBytes: 2 * 1024 * 1024, truncate: true,
  });

  api.fs.stat = async () => { throw new Error('stat failed'); };
  await files.openFile({ __target: 'conn-a', path: '/home/unknown.txt', name: 'unknown.txt', type: 'file' });
  assert.deepEqual(plain(reads[1][2]), {
    encoding: 'base64', maxBytes: 8 * 1024 * 1024, truncate: true,
  });
});

test('read-only preview keeps Save hidden in both Markdown modes and close clears it', async () => {
  const { files, App, api, node } = filesSandbox();
  let writes = 0;
  api.fs.read = async () => ({
    content: b64('# big\n'),
    size: 9 * 1024 * 1024,
    totalSize: 9 * 1024 * 1024,
    bytes: 2 * 1024 * 1024,
    truncated: true,
    mtime: 4,
    mode: 0,
    binary: false,
    bom: false,
  });
  api.fs.write = async () => { writes += 1; return { size: 1, mtime: 5, mode: 0 }; };
  files.renderMarkdownPreview = () => {};

  await files.openFile({
    __target: 'conn-a', path: '/home/big.md', name: 'big.md', type: 'file',
    size: 9 * 1024 * 1024,
  });
  const f = App.state.openFile;
  assert.equal(App.state.openFile.mdMode, 'preview');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('btn-md-mode').hidden, false);
  assert.equal(node('editor-banner').hidden, false);

  files.setMdMode('edit');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);
  files.setMdMode('preview');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);

  node('editor').value = '# changed\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes, 0, 'Ctrl+S on a truncated preview must not overwrite the file');

  files.closeEditor();
  assert.equal(App.state.openFile, null);
  assert.equal(f.rawBytes, null);
  assert.equal(f.saving, false);
  assert.equal(node('editor-banner').hidden, true);
  assert.equal(node('editor-banner-download').hidden, true);
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.equal(node('editor').readOnly, false);
  assert.equal(node('btn-save').hidden, true);
});

test('UTF-8 BOM opens editable and saves the BOM back', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  api.fs.read = async () => ({
    content: b64('\uFEFFhello\n'), size: 9, totalSize: 9, bytes: 9,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async (...args) => {
    writes.push(args);
    return { size: args[2].length, mtime: 2, mode: 0 };
  };

  await files.openFile({ __target: 'conn-a', path: '/home/bom.txt', name: 'bom.txt', type: 'file', size: 9 });
  const f = App.state.openFile;
  assert.equal(node('editor').value, 'hello\n');
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.encodingSource, 'bom');
  assert.equal(f.bom, true);
  assert.equal(f.lossy, false);
  assert.equal(f.readOnly, false);
  assert.equal(node('btn-save').hidden, false);
  assert.equal(node('editor-banner').hidden, true);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.match(node('editor-info').textContent, /files\.encoding\.utf8 BOM/);

  node('editor').value = 'hello\nworld\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes[0][2], '\uFEFFhello\nworld\n');
  assert.equal(f.rawBytes[0], 0xef);
  assert.equal(f.rawBytes[1], 0xbb);
  assert.equal(f.rawBytes[2], 0xbf);
});

test('UTF-16 BOM files stay read-only and expose the detected encoding', async () => {
  const { files, App, api, node } = filesSandbox();
  const bodies = {
    '/home/le.txt': b64Bytes([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]),
    '/home/be.txt': b64Bytes([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]),
  };
  let reads = 0;
  let writes = 0;
  api.fs.read = async (id, path, options) => {
    reads += 1;
    return {
      content: bodies[path], size: 6, totalSize: 6, bytes: 6,
      truncated: false, mtime: 1, mode: 0, binary: false, bom: false, options,
    };
  };
  api.fs.write = async () => { writes += 1; return { size: 1, mtime: 2, mode: 0 }; };

  await files.openFile({ __target: 'conn-a', path: '/home/le.txt', name: 'le.txt', type: 'file', size: 6 });
  let f = App.state.openFile;
  assert.equal(node('editor').value, 'Hi');
  assert.equal(f.encoding, 'utf-16le');
  assert.equal(f.encodingSource, 'bom');
  assert.equal(f.readOnly, true);
  assert.equal(f.lossy, false);
  assert.equal(f.unsupported, false);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('editor').focused, false, 'read-only decoding must not steal focus');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-encoding').hidden, false);
  assert.equal(node('editor-encoding').value, 'auto', 'automatic decoding displays auto');
  assert.match(node('editor-info').textContent, /files\.encoding\.utf16le/);
  assert.match(node('editor-info').textContent, /files\.readOnly/);
  assert.equal(node('editor-banner').hidden, false);
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.readOnly/);
  assert.match(node('editor-banner-text').textContent, /utf16le/);
  assert.equal(node('editor-banner-download').hidden, true, 'only truncated reads show the banner action');

  node('editor').value = 'changed\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes, 0, 'UTF-16 must never be written back');

  await files.setEditorEncoding('utf-16le');
  assert.equal(reads, 1, 'changing encoding must not re-read the file');
  f = App.state.openFile;
  assert.equal(f.encoding, 'utf-16le');
  assert.equal(f.encodingSource, 'manual');
  assert.equal(node('editor-encoding').value, 'utf-16le');
  assert.equal(node('editor').value, 'Hi');
  assert.equal(f.readOnly, true);

  await files.openFile({ __target: 'conn-a', path: '/home/be.txt', name: 'be.txt', type: 'file', size: 6 });
  f = App.state.openFile;
  assert.equal(node('editor').value, 'Hi');
  assert.equal(f.encoding, 'utf-16be');
  assert.equal(f.encodingSource, 'bom');
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-encoding').value, 'auto');
  await files.setEditorEncoding('utf-16be');
  assert.equal(node('editor-encoding').value, 'utf-16be');
  assert.equal(reads, 2);
});

test('language changes refresh the open editor banner and info', async () => {
  const { files, App, api, node, sandbox } = filesSandbox({ locale: true });
  api.fs.read = async () => ({
    content: b64Bytes([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]),
    size: 6, totalSize: 6, bytes: 6,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  await files.openFile({ __target: 'conn-a', path: '/home/le.txt', name: 'le.txt', type: 'file', size: 6 });
  assert.equal(App.state.openFile.encoding, 'utf-16le');
  assert.match(node('editor-banner-text').textContent, /只读预览/);
  assert.match(node('editor-info').textContent, /只读/);

  sandbox.window.setLang('en');
  files.onLocaleChanged();
  assert.match(node('editor-banner-text').textContent, /read-only/);
  assert.match(node('editor-info').textContent, /read-only/);
  assert.doesNotMatch(node('editor-info').textContent, /只读/);

  sandbox.window.setLang('zh');
  files.onLocaleChanged();
  assert.match(node('editor-banner-text').textContent, /只读预览/);
  assert.match(node('editor-info').textContent, /只读/);
});

test('App.setLang notifies the open editor locale hook', async () => {
  const r = createRenderer();
  let calls = 0;
  r.App.files.onLocaleChanged = () => { calls += 1; };
  await r.App.setLang('en');
  assert.equal(calls, 1);
  await r.App.setLang('zh');
  assert.equal(calls, 2);
});

test('undetectable Markdown opens as read-only source and hides preview', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: b64Bytes([0xd6, 0xd0, 0xce, 0xc4]), size: 4, totalSize: 4, bytes: 4,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });

  await files.openFile({ __target: 'conn-a', path: '/home/gbk.md', name: 'gbk.md', type: 'file', size: 4 });
  const f = App.state.openFile;
  assert.equal(f.encoding, 'unknown');
  assert.equal(f.lossy, true);
  assert.equal(f.unsupported, true);
  assert.equal(f.readOnly, true);
  assert.equal(f.mdMode, 'edit');
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-wrap').hidden, false);
  assert.equal(node('markdown-preview').hidden, true);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('editor').focused, false);
  assert.equal(node('editor-banner').hidden, false);
  assert.equal(node('editor-banner').title, 'files.readOnly');
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.unknown/);
  assert.match(node('editor-info').textContent, /files\.encoding\.unknownLabel/);
  assert.equal(node('editor-encoding').value, 'auto');

  // Even a direct mode switch cannot preview bytes the decoder did not trust.
  files.setMdMode('preview');
  assert.equal(f.mdMode, 'edit');
  assert.equal(node('editor-wrap').hidden, false);
});

test('UTF-32 BOM is read-only with an unsupported-encoding banner', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: b64Bytes([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]),
    size: 8, totalSize: 8, bytes: 8,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });

  await files.openFile({ __target: 'conn-a', path: '/home/u32.txt', name: 'u32.txt', type: 'file', size: 8 });
  const f = App.state.openFile;
  assert.equal(f.encoding, 'unknown');
  assert.equal(f.unsupported, true);
  assert.equal(f.lossy, false);
  assert.equal(f.readOnly, true);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.unsupported/);
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.unknownLabel/);
  assert.match(node('editor-info').textContent, /files\.encoding\.unknownLabel/);
  assert.equal(node('editor-encoding').value, 'auto');
});

test('manual GB18030 re-decodes in memory, stays read-only and auto restores', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  const gbSupported = sandbox.AppTextCodec.supportedEncodings()['gb18030'];
  let reads = 0;
  api.fs.read = async () => {
    reads += 1;
    return {
      content: b64Bytes([0xd6, 0xd0, 0xce, 0xc4]), size: 4, totalSize: 4, bytes: 4,
      truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
    };
  };
  api.fs.write = async () => { throw new Error('read-only files must not write'); };

  await files.openFile({ __target: 'conn-a', path: '/home/gbk.txt', name: 'gbk.txt', type: 'file', size: 4 });
  const f = App.state.openFile;
  const autoContent = f.content;
  assert.equal(f.encoding, 'unknown');
  assert.equal(f.lossy, true);

  files.setEditorEncoding('gb18030');
  assert.equal(reads, 1, 'manual decoding never re-reads');
  assert.equal(f.encoding, 'gb18030');
  assert.equal(f.encodingSource, 'manual');
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-encoding').value, 'gb18030');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);
  if (gbSupported) {
    assert.equal(node('editor').value, '中文');
    assert.equal(f.lossy, false);
  } else {
    assert.equal(f.unsupported, true);
    assert.match(node('editor-banner-text').textContent, /files\.encoding\.unsupported/);
  }

  files.setEditorEncoding('auto');
  assert.equal(reads, 1);
  assert.equal(f.encoding, 'unknown');
  assert.equal(f.encodingSource, 'detected');
  assert.equal(f.lossy, true);
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.equal(node('editor').value, autoContent);
  assert.equal(f.dirty, false);
});

test('dirty encoding switches confirm before discarding edits', async () => {
  const { files, App, api, node } = filesSandbox();
  let reads = 0;
  const prompts = [];
  let answer = false;
  api.fs.read = async () => {
    reads += 1;
    return {
      content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6,
      truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
    };
  };
  App.confirm = async (options) => { prompts.push(options); return answer; };

  await files.openFile({ __target: 'conn-a', path: '/home/edit.txt', name: 'edit.txt', type: 'file', size: 6 });
  let f = App.state.openFile;
  node('editor').value = 'edited\n';
  files.onEditorInput();
  assert.equal(f.dirty, true);
  assert.equal(node('editor-modified').hidden, false);

  // Cancel: the document, dirty flag and selector all stay as they were.
  assert.equal(await files.setEditorEncoding('utf-16le'), false);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].title, 'files.encoding.switchTitle');
  assert.match(prompts[0].message, /files\.encoding\.switchMsg/);
  assert.equal(prompts[0].danger, true);
  assert.equal(node('editor').value, 'edited\n');
  assert.equal(f.dirty, true);
  assert.equal(node('editor-modified').hidden, false);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.equal(f.encoding, 'utf-8');
  assert.equal(reads, 1);

  // Confirm: the bytes are re-decoded and the unsaved text is gone.
  answer = true;
  assert.equal(await files.setEditorEncoding('utf-16le'), true);
  assert.equal(prompts.length, 2);
  f = App.state.openFile;
  assert.equal(f.encoding, 'utf-16le');
  assert.equal(f.encodingSource, 'manual');
  assert.equal(f.dirty, false);
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-modified').hidden, true);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('editor-encoding').value, 'utf-16le');
  assert.equal(node('btn-save').hidden, true);
  assert.equal(reads, 1, 'switching encoding never re-reads the file');

  // A clean document switches without another prompt and restores auto.
  assert.equal(await files.setEditorEncoding('auto'), true);
  assert.equal(prompts.length, 2);
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.encodingSource, 'detected');
  assert.equal(f.dirty, false);
  assert.equal(f.readOnly, false);
  assert.equal(node('editor-encoding').value, 'auto');
  assert.equal(node('editor').value, 'hello\n');
  assert.equal(node('btn-save').hidden, false);
  assert.equal(reads, 1);
});

test('encoding changes are blocked while a save is in flight', async () => {
  const { files, App, api, node } = filesSandbox();
  let reads = 0;
  let resolveWrite;
  const writes = [];
  api.fs.read = async () => {
    reads += 1;
    return {
      content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6,
      truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
    };
  };
  api.fs.write = async (...args) => {
    writes.push(args);
    return new Promise((resolve) => { resolveWrite = resolve; });
  };

  await files.openFile({ __target: 'conn-a', path: '/home/saving.txt', name: 'saving.txt', type: 'file', size: 6 });
  const f = App.state.openFile;
  node('editor').value = 'edited\n';
  files.onEditorInput();
  const saving = files.save();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(f.saving, true);
  assert.equal(node('editor-encoding').disabled, true, 'the selector is locked during a write');
  assert.equal(await files.setEditorEncoding('utf-16le'), false);
  assert.equal(node('editor-encoding').value, 'auto', 'the selector snaps back to the saved view');
  assert.equal(node('editor').value, 'edited\n');
  assert.equal(f.dirty, true);
  assert.equal(f.encoding, 'utf-8');
  assert.equal(reads, 1);
  assert.equal(writes.length, 1);

  resolveWrite({ size: 7, mtime: 9, mode: 0 });
  await saving;
  assert.equal(f.saving, false);
  assert.equal(node('editor-encoding').disabled, false);
  assert.equal(f.original, 'edited\n');
  assert.equal(f.content, 'edited\n');
  assert.equal(new TextDecoder().decode(f.rawBytes), 'edited\n');
  assert.equal(node('editor').value, 'edited\n');
  assert.equal(f.dirty, false);
  assert.equal(writes[0][2], 'edited\n');
});

test('a second save while the first write is in flight is ignored', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  let resolveWrite;
  let confirms = 0;
  App.confirm = async () => { confirms += 1; return true; };
  api.fs.read = async () => ({
    content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async (...args) => {
    writes.push(args);
    return new Promise((resolve) => { resolveWrite = resolve; });
  };

  await files.openFile({ __target: 'conn-a', path: '/home/racing.txt', name: 'racing.txt', type: 'file', size: 6 });
  const f = App.state.openFile;
  node('editor').value = 'edited\n';
  files.onEditorInput();
  const saving = files.save();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(f.saving, true);
  assert.equal(node('btn-save').hidden, true, 'Save is hidden while the write is in flight');
  assert.equal(node('editor-encoding').disabled, true);

  // The second Ctrl+S returns immediately: no write, no conflict prompt.
  await files.save();
  assert.equal(writes.length, 1, 'a second save must not start another write');
  assert.equal(confirms, 0, 'the ignored save must not ask about a conflict');
  assert.equal(f.saving, true);

  resolveWrite({ size: 7, mtime: 9, mode: 0 });
  await saving;
  assert.equal(f.saving, false);
  assert.equal(f.dirty, false);
  assert.equal(node('btn-save').hidden, false, 'Save returns after the write settles');
  assert.equal(writes.length, 1, 'the ignored save never reached the backend');
  assert.equal(writes[0][2], 'edited\n');
});

test('typing during a save keeps the document dirty and persists on the next save', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  const resolvers = [];
  api.fs.read = async () => ({
    content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async (...args) => {
    writes.push(args);
    return new Promise((resolve) => { resolvers.push(resolve); });
  };

  await files.openFile({ __target: 'conn-a', path: '/home/typing.txt', name: 'typing.txt', type: 'file', size: 6 });
  const f = App.state.openFile;
  node('editor').value = 'edited\n';
  files.onEditorInput();
  const first = files.save();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(writes.length, 1);

  // Type while the first write is still pending. The response only describes
  // the text captured at write time, so the new line must remain dirty.
  node('editor').value = 'edited\nmore\n';
  files.onEditorInput();
  resolvers[0]({ size: 7, mtime: 9, mode: 0 });
  await first;

  assert.equal(f.saving, false);
  assert.equal(f.dirty, true);
  assert.equal(node('editor-modified').hidden, false, 'the typed tail keeps the modified marker');
  assert.equal(node('editor').value, 'edited\nmore\n', 'typing is never rolled back');
  assert.equal(f.original, 'edited\n', 'original is the text the backend accepted');
  assert.equal(f.content, 'edited\n');
  assert.equal(f.mtime, 9, 'the next save must use the new mtime');
  assert.equal(node('btn-save').hidden, false);

  const second = files.save();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(writes.length, 2);
  assert.equal(writes[1][2], 'edited\nmore\n', 'the next save persists the typed tail');
  assert.equal(writes[1][3].expectedMtime, 9);
  resolvers[1]({ size: 12, mtime: 10, mode: 0 });
  await second;

  assert.equal(f.dirty, false);
  assert.equal(node('editor-modified').hidden, true);
  assert.equal(f.original, 'edited\nmore\n');
  assert.equal(f.mtime, 10);
});

test('non-truncated incomplete UTF-8 opens read-only and cannot save', async () => {
  const { files, App, api, node } = filesSandbox();
  const body = b64Bytes([0x41, 0xe4, 0xb8]);
  let writes = 0;
  api.fs.read = async (id, path) => ({
    content: body,
    size: path === '/home/cut.txt' ? 100 : 3,
    totalSize: path === '/home/cut.txt' ? 100 : 3,
    bytes: 3,
    truncated: path === '/home/cut.txt',
    mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async () => { writes += 1; return { size: 1, mtime: 2, mode: 0 }; };

  await files.openFile({ __target: 'conn-a', path: '/home/full.txt', name: 'full.txt', type: 'file', size: 3 });
  let f = App.state.openFile;
  assert.equal(f.encoding, 'unknown', 'a complete read must not claim clean UTF-8');
  assert.equal(f.lossy, true);
  assert.equal(f.unsupported, true);
  assert.equal(f.truncatedChar, false);
  assert.equal(f.readOnly, true);
  assert.notEqual(node('editor').value, 'A', 'the incomplete tail must not disappear silently');
  assert.match(node('editor').value, /\uFFFD/);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('btn-save').hidden, true);
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.unknown/);

  node('editor').value = 'A changed\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes, 0, 'a complete read with a broken tail must never be written back');

  // The same bytes are safe only when the caller says the read was truncated.
  await files.openFile({ __target: 'conn-a', path: '/home/cut.txt', name: 'cut.txt', type: 'file', size: 100 });
  f = App.state.openFile;
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.lossy, false);
  assert.equal(f.truncated, true);
  assert.equal(f.truncatedChar, true);
  assert.equal(f.readOnly, true);
  assert.equal(node('editor').value, 'A');
  assert.equal(node('btn-save').hidden, true);
  assert.match(node('editor-banner-text').textContent, /files\.truncated\.banner/);
});

test('manual UTF-8 on NUL bytes is refused and stays read-only', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  const utf16le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
  const manual = sandbox.AppTextCodec.decode(utf16le, { encoding: 'utf-8' });
  assert.equal(manual.binary, true, 'explicit UTF-8 must not accept NUL-laden bytes');
  assert.equal(manual.text, '');

  let reads = 0;
  let writes = 0;
  api.fs.read = async () => {
    reads += 1;
    return {
      content: b64Bytes(Array.from(utf16le)), size: 6, totalSize: 6, bytes: 6,
      truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
    };
  };
  api.fs.write = async () => { writes += 1; return { size: 1, mtime: 2, mode: 0 }; };

  await files.openFile({ __target: 'conn-a', path: '/home/nul.txt', name: 'nul.txt', type: 'file', size: 6 });
  const f = App.state.openFile;
  assert.equal(f.encoding, 'utf-16le');
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-encoding').value, 'auto');

  assert.equal(await files.setEditorEncoding('utf-8'), false);
  assert.equal(f.encoding, 'utf-16le', 'a refused decode leaves the document untouched');
  assert.equal(f.encodingSource, 'bom');
  assert.equal(f.readOnly, true);
  assert.equal(node('editor-encoding').value, 'auto', 'the selector is restored after refusal');
  assert.equal(reads, 1, 'the refusal does not re-read the file');

  node('editor').value = 'changed\n';
  files.onEditorInput();
  await files.save();
  assert.equal(writes, 0, 'read-only UTF-16 bytes must never be saved as UTF-8');
  assert.equal(node('btn-save').hidden, true);
});

test('manual UTF-8 with invalid bytes shows the invalid-UTF-8 banner', async () => {
  const { files, App, api, node } = filesSandbox();
  let writes = 0;
  api.fs.read = async () => ({
    content: b64Bytes([0xd6, 0xd0, 0xce, 0xc4]), size: 4, totalSize: 4, bytes: 4,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async () => { writes += 1; return { size: 1, mtime: 2, mode: 0 }; };

  await files.openFile({ __target: 'conn-a', path: '/home/gbk.txt', name: 'gbk.txt', type: 'file', size: 4 });
  assert.equal(App.state.openFile.encoding, 'unknown');
  assert.equal(await files.setEditorEncoding('utf-8'), true);

  const f = App.state.openFile;
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.encodingSource, 'manual');
  assert.equal(f.lossy, true);
  assert.equal(f.unsupported, false);
  assert.equal(f.readOnly, true);
  assert.equal(node('btn-save').hidden, true);
  assert.match(node('editor-banner-text').textContent, /files\.encoding\.invalidUtf8/);
  assert.doesNotMatch(node('editor-banner-text').textContent, /files\.encoding\.unknown/);

  await files.save();
  assert.equal(writes, 0);
});

test('unsupported encoding options are disabled without throwing', () => {
  const { files, node, sandbox } = filesSandbox();
  const select = node('editor-encoding');
  const auto = { tagName: 'OPTION', value: 'auto', disabled: false };
  const utf8 = { tagName: 'OPTION', value: 'utf-8', disabled: false };
  const gb = { tagName: 'OPTION', value: 'gb18030', disabled: false };
  select.children = [auto, utf8, gb];
  sandbox.AppTextCodec = Object.assign({}, sandbox.AppTextCodec, {
    supportedEncodings: () => ({
      'utf-8': true, 'utf-16le': false, 'utf-16be': false, gb18030: false,
    }),
  });
  assert.doesNotThrow(() => files.syncEncodingOptions());
  assert.equal(auto.disabled, false);
  assert.equal(utf8.disabled, false);
  assert.equal(gb.disabled, true);
});

test('truncated UTF-8 and UTF-16 prefixes open read-only without crashing', async () => {
  const { files, App, api, node } = filesSandbox();
  const bodies = {
    '/home/tr.txt': b64Bytes([0x41, 0xe4, 0xb8]),
    '/home/tr16.txt': b64Bytes([0xff, 0xfe, 0x48, 0x00, 0x69]),
  };
  api.fs.read = async (id, path) => ({
    content: bodies[path], size: 100, totalSize: 100, bytes: 3,
    truncated: true, mtime: 1, mode: 0, binary: false, bom: false,
  });

  await files.openFile({ __target: 'conn-a', path: '/home/tr.txt', name: 'tr.txt', type: 'file', size: 100 });
  let f = App.state.openFile;
  assert.equal(node('editor').value, 'A');
  assert.equal(f.encoding, 'utf-8');
  assert.equal(f.truncatedChar, true);
  assert.equal(f.lossy, false);
  assert.equal(f.readOnly, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);
  assert.match(node('editor-banner-text').textContent, /files\.truncated\.banner/);

  await files.openFile({ __target: 'conn-a', path: '/home/tr16.txt', name: 'tr16.txt', type: 'file', size: 100 });
  f = App.state.openFile;
  assert.equal(f.encoding, 'utf-16le');
  assert.equal(f.readOnly, true);
  assert.match(node('editor').value, /^H/);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-banner').hidden, false);
});

test('binary files open a read-only hex view instead of a toast', async () => {
  const { files, App, api, node, toasts } = filesSandbox();
  api.fs.read = async () => ({
    content: b64Bytes([0x00, 0x01, 0x00, 0x02]), size: 4, totalSize: 4, bytes: 4,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });

  await files.openFile({ __target: 'conn-a', path: '/home/bin.dat', name: 'bin.dat', type: 'file', size: 4 });
  const f = App.state.openFile;
  assert.equal(f.binary, true);
  assert.equal(f.viewMode, 'hex');
  assert.equal(f.readOnly, true);
  assert.equal(node('structured-view').hidden, false);
  assert.equal(node('editor-wrap').hidden, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('btn-file-view').hidden, true);
  assert.equal(toasts.length, 0, 'binary files no longer stop at a toast');
});

test('a stale read cannot replace a newer opened document', async () => {
  const { files, App, api, node } = filesSandbox();
  let resolveA;
  api.fs.read = async (id, path) => {
    if (path === '/home/a.txt') return new Promise((resolve) => { resolveA = resolve; });
    return {
      content: b64('B\n'), size: 2, totalSize: 2, bytes: 2,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };
  const openingA = files.openFile({
    __target: 'conn-a', path: '/home/a.txt', name: 'a.txt', type: 'file', size: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await files.openFile({
    __target: 'conn-a', path: '/home/b.txt', name: 'b.txt', type: 'file', size: 1,
  });
  assert.equal(App.state.openFile.path, '/home/b.txt');

  resolveA({
    content: b64('A\n'), size: 1, totalSize: 1, bytes: 1,
    truncated: false, mtime: 1, mode: 0, binary: false, bom: false,
  });
  await openingA;
  assert.equal(App.state.openFile.path, '/home/b.txt', 'the stale read must not win');
  assert.equal(node('editor').value, 'B\n');
});

test('typing in the old document while a read is in flight blocks the stale result', async () => {
  const { files, App, api, node } = filesSandbox();
  let resolveRead;
  api.fs.read = () => new Promise((resolve) => { resolveRead = resolve; });
  const old = {
    __target: 'conn-a', path: '/home/old.txt', content: 'old\n', original: 'old\n',
    eol: 'lf', bom: false, mixedEol: false, dirty: false, binary: false, markdown: false,
    size: 4, mtime: 1, mode: 0,
  };
  App.state.openFile = old;
  node('editor').value = 'old\n';

  const opening = files.openFile({
    __target: 'conn-a', path: '/home/new.txt', name: 'new.txt', type: 'file', size: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  node('editor').value = 'old edited\n';
  files.onEditorInput();
  assert.equal(old.dirty, true);

  resolveRead({
    content: b64('fresh\n'), size: 6, totalSize: 6, bytes: 6,
    truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
  });
  await opening;
  assert.equal(App.state.openFile, old, 'the dirty document must stay open');
  assert.equal(node('editor').value, 'old edited\n');
  assert.equal(old.dirty, true);
});

test('a clean same-path reopen reloads an externally changed file', async () => {
  const { files, App, api, node } = filesSandbox();
  let confirms = 0;
  let version = 'first\n';
  let mtime = 1;
  App.confirm = async () => { confirms += 1; return true; };
  api.fs.stat = async () => ({ type: 'file', size: Buffer.byteLength(version), mtime, mode: 0 });
  api.fs.read = async () => ({
    content: b64(version), size: version.length, totalSize: version.length, bytes: Buffer.byteLength(version),
    truncated: false, mtime, mode: 0, binary: false, bom: false,
  });
  const entry = { __target: 'conn-a', path: '/home/reload.txt', name: 'reload.txt', type: 'file', size: 6 };
  await files.openFile(entry);
  assert.equal(node('editor').value, 'first\n');

  version = 'second\n';
  mtime = 2;
  await files.openFile(entry);
  assert.equal(node('editor').value, 'second\n');
  assert.equal(App.state.openFile.dirty, false);
  assert.equal(confirms, 0, 'a clean same-path reload does not ask to discard');
});

test('an unchanged same-path reopen does not re-read the file', async () => {
  const { files, App, api, node } = filesSandbox();
  let reads = 0;
  api.fs.stat = async () => ({ type: 'file', size: 5, mtime: 7, mode: 0 });
  api.fs.read = async () => {
    reads += 1;
    return {
      content: b64('same\n'), size: 5, totalSize: 5, bytes: 5,
      truncated: false, mtime: 7, mode: 0, binary: false, bom: false,
    };
  };
  const entry = { __target: 'conn-a', path: '/home/同.txt', name: '同.txt', type: 'file', size: 5 };
  await files.openFile(entry);
  await files.openFile(entry);
  assert.equal(reads, 1, 're-clicking the same unchanged file must not re-read it');
  assert.equal(node('editor').value, 'same\n');
  assert.equal(App.state.openFile.path, '/home/同.txt');

  // A failed stat falls back to the existing reload-to-pick-up-edits path.
  api.fs.stat = async () => { throw new Error('stat failed'); };
  await files.openFile(entry);
  assert.equal(reads, 2);
});

test('cancelling the discard prompt in newFile creates no file', async () => {
  const { files, App, api, calls } = filesSandbox();
  let writes = 0;
  App.prompt = async () => 'new.txt';
  App.guard = async (_title, fn) => fn();
  App.confirm = async () => false;
  App.state.openFile = {
    __target: 'conn-a', path: '/home/old.txt', content: 'old\n', original: 'old\n',
    dirty: true, binary: false,
  };
  api.fs.write = async () => { writes += 1; };

  await files.newFile();
  assert.equal(writes, 0);
  assert.equal(calls.some((entry) => entry[0] === 'list'), false);
});

test('download uses an explicitly supplied entry instead of the tree selection', async () => {
  const { files, App, api } = filesSandbox();
  const downloads = [];
  api.fs.download = async (id, path, options) => {
    downloads.push([id, path, options]);
    return { localPath: 'C:\\downloads\\big.txt', size: 9, dir: 'C:\\downloads' };
  };
  App.state.selectedEntry = {
    __target: 'conn-a', path: '/home/other.txt', name: 'other.txt', type: 'file',
  };
  await files.download({
    __target: 'conn-a', path: '/home/big.txt', name: 'big.txt', type: 'file',
  });
  assert.deepEqual(plain(downloads), [['conn-a', '/home/big.txt', { fileName: 'big.txt', overwrite: false }]]);
  assert.equal(App.state.selectedEntry.path, '/home/other.txt');
});

test('mixed line endings require one confirmation before normalizing on save', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  const prompts = [];
  let answer = false;
  App.confirm = async (options) => { prompts.push(options); return answer; };
  api.fs.read = async () => ({
    content: b64('a\r\nb\nc\r\n'), size: 10, totalSize: 10, bytes: 9,
    mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async (...args) => {
    writes.push(args);
    return { size: args[2].length, mtime: 2, mode: 0 };
  };

  await files.openFile({ __target: 'conn-a', path: '/home/mixed.txt', name: 'mixed.txt', type: 'file' });
  assert.equal(App.state.openFile.eol, 'crlf');
  assert.equal(App.state.openFile.mixedEol, true);
  assert.equal(node('editor').value, 'a\nb\nc\n');
  assert.equal(App.state.openFile.dirty, false);

  node('editor').value = 'a\nb\nc\nd\n';
  files.onEditorInput();
  await files.save();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].title, 'files.mixedEol.title');
  assert.match(prompts[0].message, /CRLF/);
  assert.deepEqual(writes, [], 'cancelling the prompt must not write');

  answer = true;
  await files.save();
  assert.equal(prompts.length, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][2], 'a\r\nb\r\nc\r\nd\r\n');
  assert.equal(App.state.openFile.mixedEol, false);
  assert.equal(App.state.openFile.eol, 'crlf');
  assert.equal(App.state.openFile.dirty, false);
});

test('saving an unmodified file does not write, and preview keeps the save button', async () => {
  const { files, App, api, node } = filesSandbox();
  let writes = 0;
  api.fs.read = async () => ({
    content: b64('same\n'), size: 5, totalSize: 5, bytes: 5,
    mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async () => { writes += 1; return { size: 5, mtime: 2, mode: 0 }; };

  await files.openFile({ __target: 'conn-a', path: '/home/same.txt', name: 'same.txt', type: 'file' });
  assert.equal(App.state.openFile.dirty, false);
  await files.save();
  assert.equal(writes, 0);

  files.renderMarkdownPreview = () => {};
  App.state.openFile = {
    __target: 'conn-a', path: '/a.md', content: 'same\n', original: 'same\n',
    eol: 'lf', bom: false, mixedEol: false, dirty: true, binary: false, markdown: true,
    mdMode: 'edit', mode: 0, mtime: 1,
    encoding: 'utf-8', encodingSource: 'detected', lossy: false, unsupported: false,
    truncated: false, readOnly: false, rawBytes: new TextEncoder().encode('same\n'),
  };
  node('editor').value = 'same\n\n';
  node('btn-save').hidden = true;
  files.setMdMode('preview');
  assert.equal(node('btn-save').hidden, false);
  assert.equal(node('editor-wrap').hidden, true);
  await files.save();
  assert.equal(writes, 1, 'preview mode can save without leaving the preview');
  assert.equal(App.state.openFile.dirty, false);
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
  assert.deepEqual(order, ['terminal', 'files', 'ports', 'agents']);
  assert.match(html, /class="tab active" data-tab="terminal"/);
  assert.match(html, /<section id="view-terminal" class="view">/);
  assert.match(html, /<section id="view-files" class="view" hidden>/);
  // The Runtimes page (formerly Agents) loads after approvals (it never
  // decides) and before the bootstrap that wires tab switching.
  assert.match(html, /<section id="view-agents" class="view" hidden>/);
  assert.equal(html.includes('src="agents.js"'), false, 'the old Agents module is gone');
  assert.ok(html.indexOf('src="runtimes.js"') > html.indexOf('src="approvals.js"'));
  assert.ok(html.indexOf('src="runtimes.js"') < html.indexOf('src="app.js"'));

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

test('titlebar menu opens the body-level menu and syncs aria-expanded', () => {
  const r = createRenderer();
  const press = (node, type = 'click') => {
    for (const handler of node.listeners[type] || []) handler({ stopPropagation() {}, target: node });
  };
  const menu = r.node('app-menu');
  const trigger = r.node('app-menu-btn');
  const themeMenu = r.node('theme-menu');

  // The shim does not parse HTML attributes; mirror hidden on both layers.
  menu.hidden = true;
  themeMenu.hidden = true;
  assert.equal(menu.hidden, true);
  assert.equal(themeMenu.hidden, true);

  press(trigger);
  assert.equal(menu.hidden, false);
  assert.equal(trigger.attrs['aria-expanded'], 'true');
  assert.equal(themeMenu.hidden, false, 'opening the menu reveals the theme choices');
  assert.equal(themeMenu.children.length, 4);
  assert.match(themeMenu.children[0].className, /theme-option/);

  press(trigger);
  assert.equal(menu.hidden, true);
  assert.equal(trigger.attrs['aria-expanded'], 'false');

  // The theme row collapses just the theme list, not the whole menu.
  press(trigger);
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
  for (const id of ['theme-btn', 'theme-menu', 'theme-swatch', 'theme-name', 'lang-switch', 'menu-settings', 'btn-mini', 'app-version']) {
    assert.ok(menu.includes('id="' + id + '"'), id + ' lives in the application menu');
  }
  assert.match(menu, /id="lang-switch"[\s\S]*data-lang="zh"[\s\S]*data-lang="en"/);

  // UI option A: one trigger in the custom titlebar; the rail keeps its
  // add/import shortcuts but no longer carries a menu button.
  assert.match(html, /id="titlebar"[\s\S]*id="app-menu-btn"[\s\S]*aria-haspopup="menu"/);
  assert.doesNotMatch(html, /id="app-menu-btn-rail"/);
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

test('terminal paste shortcuts read the clipboard instead of sending ^V', async () => {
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
  const pane = r.App.terminal.createActive();
  await flush();
  const term = instances[0];
  assert.equal(typeof term.customKeyHandler, 'function');

  let prevented = 0;
  const ev = (over = {}) => ({
    type: 'keydown', key: 'v', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false,
    preventDefault() { prevented += 1; }, ...over,
  });
  r.context.navigator = { clipboard: { readText: async () => 'echo pasted\ntext' } };

  // Ctrl+V must consume the key and hand the text to xterm's paste path; a raw
  // write would bypass bracketed-paste handling, and letting the key through
  // makes the shell print ^V.
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false);
  await flush();
  assert.deepEqual(term.pasted, ['echo pasted\ntext']);
  assert.deepEqual(writes, [], 'paste goes through term.paste, not a raw write');
  assert.equal(prevented, 1);

  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, shiftKey: true })), false);
  await flush();
  assert.equal(term.customKeyHandler(ev({ key: 'insert', shiftKey: true })), false);
  await flush();
  assert.deepEqual(term.pasted, ['echo pasted\ntext', 'echo pasted\ntext', 'echo pasted\ntext']);

  // xterm also asks about keyup/keypress; one keystroke must paste only once.
  assert.equal(term.customKeyHandler(ev({ type: 'keyup', ctrlKey: true })), true);
  await flush();
  assert.equal(term.pasted.length, 3);

  // AltGr arrives as Ctrl+Alt on Windows layouts and must stay a normal key.
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true, altKey: true })), true);

  // An empty clipboard is a no-op; a denied read surfaces one localized toast.
  r.context.navigator = { clipboard: { readText: async () => '' } };
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false);
  await flush();
  assert.equal(term.pasted.length, 3);
  const toasts = [];
  r.App.toast = (message) => toasts.push(message);
  r.context.navigator = { clipboard: { readText: async () => { throw new Error('denied'); } } };
  assert.equal(term.customKeyHandler(ev({ ctrlKey: true })), false);
  await flush();
  assert.deepEqual(toasts, [r.text('terminal.pasteFailed')]);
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

test('titlebar option A, rail badge removal and Agent service settings stay wired', () => {
  const html = read('index.html');
  const css = read('styles.css');

  // Custom titlebar owns the menu and the three window actions; no native
  // decoration means the drag region must stay marked.
  const titlebar = html.slice(html.indexOf('id="titlebar"'), html.indexOf('<div id="app">'));
  assert.ok(titlebar.length > 0, 'titlebar markup exists');
  assert.match(titlebar, /data-tauri-drag-region/);
  for (const id of ['app-menu-btn', 'win-min', 'win-max', 'win-close', 'tb-conn']) {
    assert.ok(titlebar.includes(`id="${id}"`), `${id} lives in the titlebar`);
  }
  // Every <use> in the titlebar must resolve to a sprite symbol; a missing
  // symbol renders as an empty button (regression: minimized/maximize glyphs).
  for (const [, symbol] of titlebar.matchAll(/<use href="#([\w-]+)"\/>/g)) {
    assert.ok(html.includes(`id="${symbol}"`), `${symbol} symbol exists`);
  }
  assert.match(css, /#app\s*\{\s*display:\s*flex;\s*height:\s*calc\(100vh - var\(--titlebar-h\) - var\(--statusbar-h\)\)/);

  // Rail: icon-only, so the forwarding counter is hidden; the expanded list
  // keeps rendering it.
  assert.match(css, /#sidebar\.rail \.conn-fwd-chip\s*\{\s*display:\s*none/);
  assert.match(read('connections.js'), /conn-fwd-chip/);

  // Settings → Agent service: status, auto-start, MCP copy and one stop/start
  // action.
  for (const id of ['settings-dialog', 'settings-scrim', 'menu-settings', 'svc-card',
    'svc-state', 'svc-owner', 'svc-address', 'svc-pid', 'svc-auto', 'svc-mcp',
    'svc-mcp-copy', 'svc-action', 'svc-confirm', 'svc-confirm-stop']) {
    assert.ok(html.includes(`id="${id}"`), `${id} is present`);
  }
  assert.match(html, /id="svc-auto" class="svc-switch" role="switch" aria-checked="true"/);
  // P0.2: the local machine is an execution host only after this switch.
  assert.match(html, /id="local-host" class="svc-switch" type="button" role="switch" aria-checked="false"/);
  assert.match(html, /data-i18n="settings\.localHost\.title"/);
  assert.match(html, /data-i18n-aria="settings\.localHost\.title"/);
  assert.match(html, /id="svc-mcp"[^>]*hidden/);
  assert.match(html, /id="svc-mcp-copy"[^>]*type="button"/);
  assert.match(html, /id="svc-action"[^>]*class="svc-action danger"/);
  assert.ok(html.indexOf('src="settings.js"') > 0);
  assert.ok(html.indexOf('src="settings.js"') < html.indexOf('src="app.js"'));
  const settings = read('settings.js');
  assert.match(settings, /agentService\.status\(\)/);
  assert.match(settings, /agentAutoStart/);
  assert.match(settings, /setInterval\(refresh, 2000\)/);
  assert.match(settings, /mcpConfig/);
  assert.match(settings, /copyMcpConfig/);
  assert.match(settings, /navigator\.clipboard/);
  // The local-host switch persists `localHost`, keeps App.state in sync and
  // rolls the visual state back when the write fails.
  assert.match(settings, /LOCAL_HOST_KEY = 'localHost'/);
  assert.match(settings, /App\.state\.localHostEnabled = next/);
  assert.match(settings, /renderLocalHost\(!next\)/);
  assert.match(css, /#svc-mcp\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(css, /\.svc-mcp-copy\s*\{[^}]*display:\s*inline-flex/s);
  const i18n = read('i18n.js');
  for (const key of ['settings.agent.mcpTitle', 'settings.agent.mcpDesc',
    'settings.agent.mcpCopy', 'settings.agent.mcpCopied',
    'settings.agent.mcpCopyFailed', 'settings.localHost.title',
    'settings.localHost.desc']) {
    assert.equal(i18n.match(new RegExp(`'${key.replace(/\./g, '\\.')}':`, 'g'))?.length, 2, key);
  }
});

// ---------- Standalone image preview (batch 3) ----------
const IMAGE_LIMIT = 20 * 1024 * 1024;

test('image preview panel, styles and both locale dictionaries are wired', () => {
  const html = read('index.html');
  const css = read('styles.css');
  const start = html.indexOf('<div id="image-preview"');
  const end = html.indexOf('<div id="editor-empty"');
  assert.ok(start > 0, 'the panel sits after #markdown-preview');
  assert.ok(end > start, 'the panel sits before #editor-empty');
  const panel = html.slice(start, end);
  assert.match(html, /<div id="image-preview" class="image-preview fit" hidden>/);
  assert.match(panel, /<span class="spacer"><\/span>/);
  for (const id of ['image-preview-info', 'image-preview-stage', 'image-preview-img',
    'image-preview-state', 'image-fit', 'image-original', 'image-download']) {
    assert.ok(panel.includes(`id="${id}"`), `${id} is present`);
  }
  assert.match(panel, /id="image-preview-stage" class="image-preview-stage fit"/);
  assert.match(panel, /<img id="image-preview-img" alt="" decoding="async" \/>/);
  assert.match(panel, /id="image-preview-state" class="image-preview-state" role="status" hidden/);
  for (const [id, key] of [['image-fit', 'files.image.fit'],
    ['image-original', 'files.image.original'], ['image-download', 'files.image.download']]) {
    assert.match(panel, new RegExp(`id="${id}"[^>]*data-i18n="${key}"`));
    assert.match(panel, new RegExp(`id="${id}"[^>]*type="button"`));
  }
  assert.doesNotMatch(panel, /\sstyle=/, 'no inline styles');
  assert.doesNotMatch(panel, /\son(?:click|load|error)=/, 'no inline handlers');

  assert.match(css, /\.image-preview-stage\.fit img\s*\{[^}]*max-width:\s*100%;[^}]*max-height:\s*100%;[^}]*object-fit:\s*contain/);
  assert.match(css, /\.image-preview-stage\.original\s*\{[^}]*overflow:\s*auto/);
  assert.match(css, /\.image-preview-stage\.original img\s*\{[^}]*max-width:\s*none;[^}]*max-height:\s*none/);

  const { sandbox } = filesSandbox({ locale: true });
  const zh = {
    'files.image.dimensions': '{w} × {h}',
    'files.image.tooLarge': '图片过大，无法预览：{name}（{size}，上限 {limit}）',
    'files.image.readFailed': '读取图片失败：{name}（{message}）',
    'files.image.decodeFailed': '无法解码图片：{name}',
    'files.image.fit': '适应窗口',
    'files.image.original': '原始尺寸',
    'files.image.download': '下载',
  };
  for (const [key, text] of Object.entries(zh)) assert.equal(sandbox.window.t(key), text);
  assert.equal(sandbox.window.t('files.image.tooLarge', { name: 'a.png', size: '1 B', limit: '2 B' }),
    '图片过大，无法预览：a.png（1 B，上限 2 B）');
  assert.equal(sandbox.window.t('files.image.dimensions', { w: 800, h: 600 }), '800 × 600');

  sandbox.window.setLang('en');
  const en = {
    'files.image.dimensions': '{w} × {h}',
    'files.image.tooLarge': 'Image too large to preview: {name} ({size}, limit {limit})',
    'files.image.readFailed': 'Failed to read image: {name} ({message})',
    'files.image.decodeFailed': 'Unable to decode image: {name}',
    'files.image.fit': 'Fit to window',
    'files.image.original': 'Actual size',
    'files.image.download': 'Download',
  };
  for (const [key, text] of Object.entries(en)) {
    const value = sandbox.window.t(key);
    assert.notEqual(value, key, `${key} does not fall back to the key`);
    assert.equal(value, text);
  }
});

test('png files open as a read-only image panel with one bounded base64 read', async () => {
  const { files, App, api, node } = filesSandbox();
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return { content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0 };
  };
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });

  assert.equal(reads.length, 1);
  assert.equal(reads[0][0], 'conn-a');
  assert.equal(reads[0][1], '/home/pic.png');
  assert.deepEqual(plain(reads[0][2]), { encoding: 'base64', maxBytes: IMAGE_LIMIT });
  assert.equal(Object.prototype.hasOwnProperty.call(reads[0][2], 'truncate'), false,
    'a truncated image is not decodable, so truncate must not be sent');

  const f = App.state.openFile;
  assert.equal(f.isImage, true);
  assert.equal(f.readOnly, true);
  assert.equal(f.totalSize, 1024);
  assert.equal(node('image-preview').hidden, false);
  assert.equal(node('image-preview-stage').hidden, false);
  assert.equal(node('editor-wrap').hidden, true);
  assert.equal(node('markdown-preview').hidden, true);
  assert.equal(node('editor-empty').hidden, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('editor').readOnly, true);
  assert.equal(node('editor').value, '');
  assert.ok(node('image-preview-img').src.startsWith('data:image/png;base64,'),
    'the read bytes become a png data URL');
  assert.equal(node('image-preview-img').alt, 'pic.png');
  assert.equal(node('image-preview-state').hidden, true);
});

test('image load reports dimensions in both the panel info line and the header', async () => {
  const { files, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 2048, totalSize: 2048, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 2048 });
  const img = node('image-preview-img');
  img.naturalWidth = 800;
  img.naturalHeight = 600;
  img.onload();

  assert.match(node('image-preview-info').textContent, /pic\.png · 2048 B/);
  assert.match(node('image-preview-info').textContent, /files\.image\.dimensions/);
  assert.match(node('image-preview-info').textContent, /800/);
  assert.match(node('image-preview-info').textContent, /600/);
  assert.equal(node('editor-info').textContent, node('image-preview-info').textContent);
});

test('fit and actual-size toggles only swap the className', async () => {
  const { files, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });
  const panel = node('image-preview');
  const stage = node('image-preview-stage');
  assert.equal(panel.className, 'image-preview fit');
  assert.equal(stage.className, 'image-preview-stage fit');

  node('image-original').onclick();
  assert.equal(panel.className, 'image-preview original');
  assert.equal(stage.className, 'image-preview-stage original');
  node('image-fit').onclick();
  assert.equal(panel.className, 'image-preview fit');
  assert.equal(stage.className, 'image-preview-stage fit');

  // Layout mode is carried entirely by the class names; no inline styles.
  assert.equal(panel.style, undefined);
  assert.equal(stage.style, undefined);
});

test('oversize images open as an error state without reading bytes and stay downloadable', async () => {
  const { files, api, node } = filesSandbox();
  const reads = [];
  api.fs.read = async (...args) => { reads.push(args); return { content: '', size: 0 }; };
  const downloads = [];
  files.download = (payload) => downloads.push(payload);
  const size = IMAGE_LIMIT + 1;
  await files.openFile({ path: '/home/huge.png', name: 'huge.png', type: 'file', size });

  assert.deepEqual(reads, [], 'an oversize image is rejected before any SFTP read');
  assert.equal(node('image-preview').hidden, false);
  assert.equal(node('image-preview-stage').hidden, true);
  assert.equal(node('image-preview-state').hidden, false);
  const state = node('image-preview-state').textContent;
  assert.match(state, /files\.image\.tooLarge/);
  assert.match(state, /huge\.png/);
  assert.match(state, new RegExp(`${size} B`));
  assert.match(state, new RegExp(`${IMAGE_LIMIT} B`));
  assert.equal(node('image-fit').hidden, true);
  assert.equal(node('image-original').hidden, true);
  assert.equal(node('image-download').hidden, false);

  node('image-download').onclick();
  assert.deepEqual(plain(downloads), [{
    __target: 'conn-a', path: '/home/huge.png', name: 'huge.png', type: 'file',
  }]);
});

test('undecodable image bytes clear the element and surface a decode error', async () => {
  const { files, api, node } = filesSandbox();
  const downloads = [];
  files.download = (payload) => downloads.push(payload);
  api.fs.read = async () => ({
    content: 'AAAA', size: 4, totalSize: 4, bytes: 4, mtime: 1, mode: 0,
  });
  await files.openFile({ path: '/home/broken.png', name: 'broken.png', type: 'file', size: 4 });
  const img = node('image-preview-img');
  assert.ok(img.src.startsWith('data:image/png;base64,'));
  img.onerror();

  assert.equal(img.src, '');
  assert.equal(node('image-preview-stage').hidden, true);
  assert.equal(node('image-preview-state').hidden, false);
  assert.match(node('image-preview-state').textContent, /files\.image\.decodeFailed/);
  assert.match(node('image-preview-state').textContent, /broken\.png/);
  assert.equal(node('image-fit').hidden, true);
  assert.equal(node('image-download').hidden, false);
  node('image-download').onclick();
  assert.deepEqual(plain(downloads), [{
    __target: 'conn-a', path: '/home/broken.png', name: 'broken.png', type: 'file',
  }]);
});

test('closing an image restores the text editor and image saves never write', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  api.fs.write = async (...args) => { writes.push(args); return { size: 0, mtime: 0, mode: 0 }; };
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });
  assert.equal(App.state.openFile.isImage, true);

  await files.save();
  assert.deepEqual(writes, [], 'Ctrl+S on an image must not reach fs.write');

  files.closeEditor();
  assert.equal(App.state.openFile, null);
  assert.equal(node('image-preview').hidden, true);
  assert.equal(node('image-preview-img').src, '');
  assert.equal(node('editor-empty').hidden, false);
  assert.equal(node('editor-header').hidden, true);

  api.fs.read = async () => ({
    content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6, truncated: false,
    mtime: 7, mode: 0, binary: false, bom: false,
  });
  await files.openFile({ path: '/home/note.txt', name: 'note.txt', type: 'file', size: 6 });
  assert.equal(node('image-preview').hidden, true);
  assert.equal(node('editor-wrap').hidden, false);
  assert.equal(node('editor').readOnly, false);
  assert.equal(node('editor').value, 'hello\n');
  assert.equal(node('btn-save').hidden, false);
  assert.equal(node('editor-encoding').hidden, false);
});

test('language switches re-render the image panel state and info', async () => {
  const { files, App, api, node, sandbox } = filesSandbox({ locale: true });
  api.fs.read = async () => ({ content: '', size: 0 });
  await files.openFile({ path: '/home/big.png', name: 'big.png', type: 'file', size: IMAGE_LIMIT + 1 });
  assert.equal(App.state.openFile.imageError, 'tooLarge');
  assert.match(node('image-preview-state').textContent, /图片过大/);
  assert.match(node('image-preview-state').textContent, /big\.png/);
  assert.match(node('image-preview-info').textContent, /big\.png/);

  // Blank both lines: only applyImageFileChrome() can bring them back.
  node('image-preview-info').textContent = '';
  node('editor-info').textContent = '';

  sandbox.window.setLang('en');
  files.onLocaleChanged();
  assert.match(node('image-preview-state').textContent, /Image too large to preview/);
  assert.doesNotMatch(node('image-preview-state').textContent, /图片过大/);
  assert.match(node('image-preview-info').textContent, /big\.png/);
  assert.match(node('editor-info').textContent, /big\.png/);

  sandbox.window.setLang('zh');
  files.onLocaleChanged();
  assert.match(node('image-preview-state').textContent, /图片过大/);
});

// ---------- Late load/error events must never rewrite an error state ----------
// A real WebView2 fires `error` asynchronously when an <img> src is dropped.
// Assigning `img.src = ''` used to request the document URL and overwrite an
// oversize/read error with 'decode', which no sandbox test could see.

test('an oversize image keeps its error state when a late error event arrives', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  // A healthy image first: these are the handlers a late event would carry.
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });
  const img = node('image-preview-img');
  assert.equal(typeof img.onload, 'function');
  assert.equal(typeof img.onerror, 'function');

  await files.openFile({ path: '/home/huge.png', name: 'huge.png', type: 'file', size: IMAGE_LIMIT + 1 });
  const f = App.state.openFile;
  assert.equal(f.imageError, 'tooLarge');
  // No handler at all for a document that never gets a data URL, and no src.
  assert.equal(img.onload, null);
  assert.equal(img.onerror, null);
  assert.equal(img.getAttribute('src'), null);
  assert.equal(img.src, '');

  // Replay every handler this element ever had, the way a queued event would.
  for (const handler of [...img.errorHandlers, ...img.loadHandlers]) handler();
  assert.equal(f.imageError, 'tooLarge', 'a late event must not rewrite the state');
  assert.match(node('image-preview-state').textContent, /files\.image\.tooLarge/);
  assert.doesNotMatch(node('image-preview-state').textContent, /decodeFailed/);
  assert.equal(node('image-preview-stage').hidden, true);
  assert.equal(img.getAttribute('src'), null);
});

test('a failed image read keeps its error state and attaches no handlers', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });
  const img = node('image-preview-img');

  api.fs.read = async () => {
    const error = new Error('sftp read failed');
    error.code = 'EIO';
    throw error;
  };
  await files.openFile({ path: '/home/lost.png', name: 'lost.png', type: 'file', size: 1024 });
  let f = App.state.openFile;
  assert.equal(f.imageError, 'read');
  assert.equal(f.imageErrorMessage, 'sftp read failed');
  assert.equal(img.onload, null);
  assert.equal(img.onerror, null);
  assert.equal(img.getAttribute('src'), null);
  assert.match(node('image-preview-state').textContent, /files\.image\.readFailed/);
  for (const handler of [...img.errorHandlers, ...img.loadHandlers]) handler();
  assert.equal(f.imageError, 'read', 'a late event must not rewrite a read failure');
  assert.match(node('image-preview-state').textContent, /files\.image\.readFailed/);

  api.fs.read = async () => {
    const error = new Error('file is too large');
    error.code = 'ETOOLARGE';
    throw error;
  };
  await files.openFile({ path: '/home/big.png', name: 'big.png', type: 'file', size: 1024 });
  f = App.state.openFile;
  assert.equal(f.imageError, 'tooLarge', 'ETOOLARGE from the backend maps to tooLarge');
  assert.equal(img.onload, null);
  assert.equal(img.onerror, null);
  assert.equal(img.getAttribute('src'), null);
  for (const handler of [...img.errorHandlers, ...img.loadHandlers]) handler();
  assert.equal(f.imageError, 'tooLarge');
  assert.match(node('image-preview-state').textContent, /files\.image\.tooLarge/);
});

test('clearing the image preview removes the src attribute and never assigns an empty one', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'AAAA', size: 4, totalSize: 4, bytes: 4, mtime: 1, mode: 0,
  });
  await files.openFile({ path: '/home/broken.png', name: 'broken.png', type: 'file', size: 4 });
  const img = node('image-preview-img');
  img.onerror();
  assert.equal(App.state.openFile.imageError, 'decode');

  await files.openFile({ path: '/home/huge.png', name: 'huge.png', type: 'file', size: IMAGE_LIMIT + 1 });
  assert.equal(App.state.openFile.imageError, 'tooLarge');
  files.closeEditor();

  assert.ok(img.srcAssignments.length > 0, 'the data URL assignments are recorded');
  assert.deepEqual(img.srcAssignments.filter((value) => value === ''), [],
    'an empty src assignment would fire a late error event in a real browser');
  for (const value of img.srcAssignments) assert.match(value, /^data:image\//);
  assert.ok(img.removedAttributes.includes('src'), 'the attribute is removed instead');
  assert.equal(img.getAttribute('src'), null);
  assert.equal(img.src, '');
});

test('a stale handler from a previous image cannot touch the current document', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/a.png', name: 'a.png', type: 'file', size: 1024 });
  const img = node('image-preview-img');
  const staleError = img.onerror;
  const staleLoad = img.onload;

  await files.openFile({ path: '/home/b.png', name: 'b.png', type: 'file', size: 1024 });
  const f = App.state.openFile;
  assert.equal(f.path, '/home/b.png');
  assert.notEqual(staleError, img.onerror);

  img.naturalWidth = 800;
  img.naturalHeight = 600;
  staleError();
  assert.equal(f.imageError, null, 'the previous document error must not land on the new one');
  assert.equal(img.getAttribute('src'), f.imageDataUrl);
  staleLoad();
  assert.equal(f.imageWidth, 0, 'the previous document load must not write dimensions');
  assert.equal(f.imageHeight, 0);

  // The current document's own handlers still work.
  img.onload();
  assert.equal(f.imageWidth, 800);
  assert.equal(f.imageHeight, 600);
});

test('a stale image handler cannot touch a text document opened afterwards', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({
    content: 'iVBORw0KGgo=', size: 1024, totalSize: 1024, bytes: 8, mtime: 5, mode: 0,
  });
  await files.openFile({ path: '/home/pic.png', name: 'pic.png', type: 'file', size: 1024 });
  const img = node('image-preview-img');
  const staleError = img.onerror;

  api.fs.read = async () => ({
    content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6, truncated: false,
    mtime: 7, mode: 0, binary: false, bom: false,
  });
  await files.openFile({ path: '/home/note.txt', name: 'note.txt', type: 'file', size: 6 });
  const f = App.state.openFile;
  assert.equal(f.isImage, undefined);
  assert.equal(img.onload, null);
  assert.equal(img.onerror, null);

  staleError();
  assert.equal(f.imageError, undefined, 'a text document has no image state to rewrite');
  assert.equal(node('image-preview').hidden, true);
  assert.equal(node('editor').value, 'hello\n');
  assert.equal(img.getAttribute('src'), null);
  assert.deepEqual(img.srcAssignments.filter((value) => value === ''), []);
});

// ---------- Narrow-pane overflow regressions (file header + image toolbar) ----------
// At the default window width the docked transfer panel leaves #editor-pane
// only ~201px, less than the header/toolbar contents need. Both rows used to
// spill to the right, where the transfer panel (z-index: 4) painted over
// #btn-close-file so a real mouse click never reached it. These static checks
// pin the fix: the rows wrap, shrinkable text gives way, buttons keep their
// size, and nothing clips the buttons or their focus rings.
const cssRule = (css, selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `${selector} rule exists`);
  return match[1];
};

test('narrow file header wraps instead of overflowing and never clips its buttons', () => {
  const css = read('styles.css');

  const header = cssRule(css, '#editor-header');
  assert.match(header, /flex-wrap:\s*wrap/, 'the header row wraps');
  assert.match(header, /row-gap:\s*6px/);
  assert.match(header, /min-width:\s*0/);
  assert.doesNotMatch(header, /overflow:\s*(?:hidden|clip)/,
    'clipping the header would cut off the buttons and their focus rings');

  const path = cssRule(css, '.editor-path');
  assert.match(path, /flex:\s*1 1 120px/, 'the path absorbs the free space');
  assert.match(path, /min-width:\s*0/);
  assert.match(path, /text-overflow:\s*ellipsis/);

  const info = cssRule(css, '.editor-info');
  assert.match(info, /min-width:\s*0/, 'the info chip may shrink');
  assert.match(info, /overflow:\s*hidden/);
  assert.match(info, /text-overflow:\s*ellipsis/);
  assert.match(info, /white-space:\s*nowrap/);

  const encoding = cssRule(css, '.editor-encoding');
  assert.match(encoding, /min-width:\s*0/);
  assert.match(encoding, /flex:\s*0 1 auto/);

  // Save / Markdown toggle / close stay rigid: they wrap onto the next row
  // instead of being squeezed or painted over.
  const rigid = [...css.matchAll(/([^{}]*#editor-header[^{}]*)\{([^}]*)\}/g)]
    .filter(([, , body]) => /flex:\s*0 0 auto/.test(body))
    .map(([, selector]) => selector)
    .join(' ');
  for (const cls of ['.icon-btn', '.primary', '.ghost']) {
    assert.match(rigid, new RegExp(`#editor-header\\s*>\\s*${cls.replace('.', '\\.')}\\b`),
      `${cls} buttons inside the header never shrink`);
  }
});

test('image preview toolbar wraps and keeps its three buttons on one line each', () => {
  const css = read('styles.css');

  const toolbar = cssRule(css, '.image-preview-toolbar');
  assert.match(toolbar, /flex-wrap:\s*wrap/, 'the toolbar wraps');
  assert.match(toolbar, /row-gap:\s*6px/);

  const button = cssRule(css, '.image-preview-toolbar .ghost.small');
  assert.match(button, /white-space:\s*nowrap/, 'labels never stack vertically');
  assert.match(button, /flex:\s*0 0 auto/);

  const info = cssRule(css, '.image-preview-info');
  assert.match(info, /min-width:\s*0/);
  assert.match(info, /text-overflow:\s*ellipsis/);
});

// ---------- Structured JSON/CSV and hex previews (batch 3, part 2) ----------
const walkNodes = (root, visit) => {
  for (const child of root.children || []) {
    visit(child);
    walkNodes(child, visit);
  }
};

test('structured preview markup, styles, script order and locales are wired', () => {
  const html = read('index.html');
  const css = read('styles.css');
  for (const id of ['btn-file-view', 'structured-view', 'structured-info',
    'structured-body', 'structured-state', 'structured-download']) {
    assert.ok(html.includes(`id="${id}"`), `${id} is present`);
  }
  assert.ok(html.indexOf('id="btn-file-view"') < html.indexOf('id="btn-md-mode"'),
    'the view toggle sits before the Markdown toggle');
  assert.ok(html.indexOf('src="file-views.js"') < html.indexOf('src="files.js"'));
  assert.ok(html.indexOf('src="text-codec.js"') < html.indexOf('src="file-views.js"'));
  const panelStart = html.indexOf('<div id="structured-view"');
  const panelEnd = html.indexOf('<div id="editor-empty"', panelStart);
  assert.ok(panelStart > 0 && panelEnd > panelStart, 'the panel sits before #editor-empty');
  const panel = html.slice(panelStart, panelEnd);
  assert.match(panel, /<div id="structured-body" class="structured-body" tabindex="0"><\/div>/);
  assert.match(panel, /id="structured-state" class="structured-state" role="status" hidden/);
  assert.ok(panel.indexOf('id="structured-state"') < panel.indexOf('id="structured-body"'),
    'the structured state message sits above the body inside #structured-view');
  assert.doesNotMatch(panel, /\sstyle=/, 'no inline styles');
  assert.doesNotMatch(panel, /\son(?:click|load|error)=/, 'no inline handlers');

  assert.match(cssRule(css, '.structured-view'), /flex:\s*1[^}]*min-height:\s*0/);
  assert.match(cssRule(css, '.structured-toolbar'), /flex-wrap:\s*wrap/);
  assert.match(cssRule(css, '.structured-toolbar .ghost.small'), /white-space:\s*nowrap/);
  assert.match(cssRule(css, '.structured-body'), /overflow:\s*auto/);
  assert.match(cssRule(css, '.structured-body'), /user-select:\s*text/,
    'structured content can be selected even though the page body cannot');
  assert.match(cssRule(css, '.structured-body:focus-visible'),
    /outline:\s*2px solid var\(--accent\)[^}]*outline-offset:\s*-2px/);
  assert.match(cssRule(css, '.json-tree summary'), /user-select:\s*none/);
  assert.match(cssRule(css, '.json-tree'), /font-family:\s*var\(--mono\)/);
  assert.match(cssRule(css, '.csv-table thead th'), /position:\s*sticky;[^}]*top:\s*0/);
  assert.match(cssRule(css, '.csv-table .csv-rownum'), /position:\s*sticky;[^}]*left:\s*0/);
  assert.match(cssRule(css, '.hex-dump'), /white-space:\s*pre/);

  const { sandbox } = filesSandbox({ locale: true });
  const keys = [
    'files.view.toggle', 'files.view.preview', 'files.view.source', 'files.view.json',
    'files.view.csv', 'files.view.jsonError', 'files.view.jsonErrorAt', 'files.view.empty',
    'files.view.tooDeep', 'files.view.tooComplex', 'files.view.treeCapped',
    'files.view.csvInfo', 'files.view.rowsCapped', 'files.view.colsCapped',
    'files.view.cellsCapped', 'files.view.delimiterComma', 'files.view.delimiterSemicolon',
    'files.view.delimiterTab', 'files.view.hintToSource', 'files.hex.info',
    'files.hex.infoTruncated', 'files.hex.download', 'files.hex.empty',
  ];
  const zh = {};
  for (const key of keys) {
    zh[key] = sandbox.window.t(key);
    assert.notEqual(zh[key], key, `${key} exists in zh`);
  }
  sandbox.window.setLang('en');
  for (const key of keys) {
    const en = sandbox.window.t(key);
    assert.notEqual(en, key, `${key} exists in en`);
    assert.notEqual(en, zh[key], `${key} differs between locales`);
  }
});

test('structured kinds dispatch by extension and only for clean UTF-8', () => {
  const { files } = filesSandbox();
  assert.equal(files.structuredKind('/home/a.json'), 'json');
  assert.equal(files.structuredKind('/home/A.JSON'), 'json');
  assert.equal(files.structuredKind('/home/a.csv'), 'csv');
  assert.equal(files.structuredKind('/home/a.tsv'), 'csv');
  assert.equal(files.structuredKind('/home/a.txt'), null);
  assert.equal(files.structuredKind('/home/json'), null);

  const base = { path: '/home/a.json', encoding: 'utf-8' };
  assert.equal(files.canStructure(base), true);
  for (const patch of [{ truncated: true }, { lossy: true }, { unsupported: true },
    { truncatedChar: true }, { encoding: 'utf-16le' }, { binary: true }, { isImage: true }]) {
    assert.equal(files.canStructure({ ...base, ...patch }), false, JSON.stringify(patch));
  }
  assert.equal(files.canStructure({ ...base, path: '/home/a.txt' }), false);
});

test('json files open read-only as a tree and toggling keeps the live editor text', async () => {
  const { files, App, api, node } = filesSandbox();
  const source = '{"a":[1,true,null,"x"],"b":{"c":"d"}}';
  api.fs.read = async () => ({
    content: b64(source), size: source.length, totalSize: source.length,
    bytes: source.length, truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/data.json', name: 'data.json', type: 'file', size: source.length,
  });

  const f = App.state.openFile;
  assert.equal(f.viewMode, 'json');
  assert.equal(node('structured-view').hidden, false);
  assert.equal(node('structured-view').className, 'structured-view json');
  assert.equal(node('editor-wrap').hidden, true);
  assert.equal(node('markdown-preview').hidden, true);
  assert.equal(node('btn-file-view').hidden, false);
  assert.equal(node('btn-file-view').querySelector('span').textContent, 'files.view.source');
  assert.equal(node('btn-file-view').querySelector('use').attrs.href, '#i-edit');
  assert.equal(node('btn-save').hidden, true, 'a clean preview does not offer Save');
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('editor').readOnly, false, 'the hidden textarea stays editable');

  const body = node('structured-body');
  const tree = body.children[0];
  assert.equal(tree.tagName, 'UL');
  assert.equal(tree.className, 'json-tree');
  const branches = [];
  const classes = new Set();
  walkNodes(tree, (child) => {
    if (child.tagName === 'DETAILS') branches.push(child);
    for (const name of String(child.className || '').split(/\s+/)) {
      if (name.startsWith('json-')) classes.add(name);
    }
  });
  assert.ok(branches.length >= 2, 'objects and arrays become details');
  assert.ok('open' in branches[0].attrs, 'the first level is expanded');
  assert.ok('open' in branches[1].attrs, 'the second level is expanded');
  for (const name of ['json-key', 'json-string', 'json-number', 'json-boolean', 'json-null']) {
    assert.ok(classes.has(name), `${name} is rendered`);
  }
  assert.match(body.textContent, /"x"/);

  // Source toggle: the textarea is restored untouched and gains focus.
  node('btn-file-view').onclick();
  assert.equal(f.viewMode, 'source');
  assert.equal(node('structured-view').hidden, true);
  assert.equal(node('editor-wrap').hidden, false);
  assert.equal(node('editor').value, source);
  assert.equal(f.dirty, false);
  assert.equal(node('btn-file-view').querySelector('span').textContent, 'files.view.preview');
  assert.equal(node('btn-file-view').querySelector('use').attrs.href, '#i-eye');
  assert.equal(node('btn-save').hidden, false);

  // Editing in source then previewing renders the new value, not the old one.
  node('editor').value = '{"fresh": 42}';
  files.onEditorInput();
  assert.equal(f.dirty, true);
  node('btn-file-view').onclick();
  assert.equal(f.viewMode, 'json');
  assert.match(node('structured-body').textContent, /fresh: 42/);
  assert.doesNotMatch(node('structured-body').textContent, /a: \[/);
  assert.equal(node('btn-save').hidden, false, 'a dirty preview can still be saved');

  // Returning to source keeps the edited text.
  node('btn-file-view').onclick();
  assert.equal(node('editor').value, '{"fresh": 42}');
});

test('invalid json shows a located error and clears the previous tree', async () => {
  const { files, App, api, node } = filesSandbox();
  const bodies = {
    '/home/ok.json': '{"ok":1}',
    '/home/bad.json': '{"a":1,}',
    '/home/empty.json': '',
  };
  api.fs.read = async (id, path) => {
    const text = bodies[path];
    return {
      content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/ok.json', name: 'ok.json', type: 'file', size: 9,
  });
  assert.equal(node('structured-body').children.length, 1);

  await files.openFile({
    __target: 'conn-a', path: '/home/bad.json', name: 'bad.json', type: 'file', size: 9,
  });
  assert.equal(App.state.openFile.viewMode, 'json');
  assert.equal(node('structured-body').children.length, 0, 'the old tree is gone');
  assert.equal(node('structured-state').hidden, false);
  assert.match(node('structured-state').textContent, /files\.view\.jsonErrorAt/);
  assert.match(node('structured-state').textContent, /"line":1/);
  assert.match(node('structured-state').textContent, /"column":8/);

  await files.openFile({
    __target: 'conn-a', path: '/home/empty.json', name: 'empty.json', type: 'file', size: 0,
  });
  assert.equal(node('structured-state').textContent, 'files.view.empty');
});

test('csv and tsv files render a header row, line numbers and sniffed delimiters', async () => {
  const { files, App, api, node } = filesSandbox();
  const bodies = {
    '/home/table.csv': 'name,age\n"a,b",3\nc,4\n',
    '/home/table.tsv': 'x\ty\n1\t2\n',
    '/home/comma.tsv': 'a,b\n1,2\n',
    '/home/semi.csv': 'a;b\n1;2\n',
  };
  api.fs.read = async (id, path) => {
    const text = bodies[path];
    return {
      content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/table.csv', name: 'table.csv', type: 'file', size: 20,
  });
  assert.equal(App.state.openFile.viewMode, 'csv');
  const table = node('structured-body').children[0];
  assert.equal(table.tagName, 'TABLE');
  assert.equal(table.className, 'csv-table');
  const headRow = table.children[0].children[0];
  assert.equal(headRow.children[0].textContent, '1', 'the header row is line 1');
  assert.equal(headRow.children[1].textContent, 'name');
  assert.equal(headRow.children[2].textContent, 'age');
  const rows = table.children[1].children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].textContent, '2');
  assert.equal(rows[0].children[1].textContent, 'a,b', 'quoted delimiters stay inside the cell');
  assert.equal(rows[1].children[0].textContent, '3');
  assert.match(node('structured-info').textContent, /files\.view\.csvInfo/);
  assert.match(node('structured-info').textContent, /files\.view\.delimiterComma/);

  await files.openFile({
    __target: 'conn-a', path: '/home/table.tsv', name: 'table.tsv', type: 'file', size: 10,
  });
  assert.match(node('structured-info').textContent, /files\.view\.delimiterTab/);

  // A .tsv stays tab-separated even when its contents would sniff as comma.
  await files.openFile({
    __target: 'conn-a', path: '/home/comma.tsv', name: 'comma.tsv', type: 'file', size: 10,
  });
  assert.match(node('structured-info').textContent, /files\.view\.delimiterTab/);
  assert.match(node('structured-info').textContent, /"cols":1/);
  const commaHead = node('structured-body').children[0].children[0].children[0];
  assert.equal(commaHead.children[1].textContent, 'a,b', 'the comma stays inside the cell');

  await files.openFile({
    __target: 'conn-a', path: '/home/semi.csv', name: 'semi.csv', type: 'file', size: 10,
  });
  assert.match(node('structured-info').textContent, /files\.view\.delimiterSemicolon/);
});

test('truncated, lossy and non-UTF-8 documents keep the source path without a toggle', async () => {
  const { files, App, api, node } = filesSandbox();
  const bodies = {
    '/home/trunc.json': {
      content: b64('{"a":1}'), size: 100, totalSize: 100, bytes: 7,
      truncated: true, binary: false, bom: false,
    },
    '/home/lossy.json': {
      content: b64Bytes([0x7b, 0xff, 0x7d]), size: 3, totalSize: 3, bytes: 3,
      truncated: false, binary: false, bom: false,
    },
    '/home/u16.json': {
      content: b64Bytes(Buffer.from('\uFEFF{"a":1}', 'utf16le')), size: 16,
      totalSize: 16, bytes: 16, truncated: false, binary: false, bom: false,
    },
  };
  api.fs.read = async (id, path) => ({ ...bodies[path], mtime: 1, mode: 0 });
  for (const path of Object.keys(bodies)) {
    await files.openFile({
      __target: 'conn-a', path, name: path.split('/').pop(), type: 'file', size: bodies[path].size,
    });
    assert.equal(App.state.openFile.viewMode, 'source', path);
    assert.equal(node('btn-file-view').hidden, true, path);
    assert.equal(node('structured-view').hidden, true, path);
    assert.equal(node('editor-wrap').hidden, false, path);
    assert.equal(node('btn-save').hidden, true, path);
  }
});

test('binary files render a bounded hex dump with a working download', async () => {
  const { files, App, api, node } = filesSandbox();
  const downloads = [];
  files.download = (payload) => downloads.push(payload);
  const bytes = Uint8Array.from([0x00, 0x01, 0x41, 0x7f, 0x80, 0xff]);
  api.fs.read = async () => ({
    content: b64Bytes(bytes), size: 6, totalSize: 6, bytes: 6, truncated: false,
    mtime: 3, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/blob.bin', name: 'blob.bin', type: 'file', size: 6,
  });
  const f = App.state.openFile;
  assert.equal(f.binary, true);
  assert.equal(f.viewMode, 'hex');
  assert.equal(f.encoding, 'binary');
  assert.equal(node('structured-view').className, 'structured-view hex');
  assert.equal(node('structured-body').children.length, 1);
  const pre = node('structured-body').children[0];
  assert.equal(pre.tagName, 'PRE');
  assert.equal(pre.className, 'hex-dump');
  assert.ok(pre.textContent.startsWith('00000000  00 01 41 7f 80 ff'), pre.textContent);
  assert.match(pre.textContent, /\|\.\.A\.\.\.\|/);
  assert.match(node('structured-info').textContent, /files\.hex\.info/);
  assert.match(node('structured-info').textContent, /6 B/);
  assert.equal(node('editor-info').textContent, node('structured-info').textContent);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('btn-file-view').hidden, true);
  assert.equal(node('structured-download').hidden, false);
  node('structured-download').onclick();
  assert.deepEqual(plain(downloads), [{
    __target: 'conn-a', path: '/home/blob.bin', name: 'blob.bin', type: 'file',
  }]);

  // A larger file whose read was already truncated reports only what is shown.
  api.fs.read = async () => ({
    content: b64Bytes(bytes), size: 100000, totalSize: 100000, bytes: 6,
    truncated: true, mtime: 3, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/big.bin', name: 'big.bin', type: 'file', size: 100000,
  });
  assert.match(node('structured-info').textContent, /files\.hex\.infoTruncated/);
  assert.match(node('structured-info').textContent, /6 B/);

  await files.openHexFile(
    { path: '/home/empty.bin', name: 'empty.bin' }, 'conn-a', new Uint8Array(0), { totalSize: 0 },
  );
  assert.equal(node('structured-body').children.length, 0);
  assert.equal(node('structured-state').hidden, false);
  assert.equal(node('structured-state').textContent, 'files.hex.empty');
});

test('binary extensions open hex even when the bytes decode as text', async () => {
  const { files, App, api, node } = filesSandbox();
  const text = 'plain text, no NUL bytes\n';
  api.fs.read = async () => ({
    content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
    truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/random.bin', name: 'random.bin', type: 'file', size: text.length,
  });
  const f = App.state.openFile;
  assert.equal(f.binary, true);
  assert.equal(f.viewMode, 'hex');
  const pre = node('structured-body').children[0];
  assert.equal(pre.tagName, 'PRE');
  assert.equal(pre.className, 'hex-dump');
  assert.ok(pre.textContent.startsWith('00000000  70 6c 61 69 6e 20 74 65 78 74 2c 20 6e 6f 20 4e'),
    pre.textContent);

  // A 0-byte .bin opens the hex empty state instead of an empty editor.
  api.fs.read = async () => ({
    content: '', size: 0, totalSize: 0, bytes: 0, truncated: false,
    mtime: 2, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/empty.bin', name: 'empty.bin', type: 'file', size: 0,
  });
  assert.equal(App.state.openFile.viewMode, 'hex');
  assert.equal(node('structured-body').children.length, 0);
  assert.equal(node('structured-state').textContent, 'files.hex.empty');

  // The info line uses totalSize, so a truncated read still reports the file
  // size rather than the length of the prefix in memory.
  api.fs.read = async () => ({
    content: b64(text), size: 9000000, totalSize: 9000000, bytes: text.length,
    truncated: true, mtime: 2, mode: 0, binary: false, bom: false,
  });
  await files.openFile({
    __target: 'conn-a', path: '/home/BIG.BIN', name: 'BIG.BIN', type: 'file', size: 9000000,
  });
  assert.equal(App.state.openFile.viewMode, 'hex');
  assert.match(node('structured-info').textContent, /files\.hex\.infoTruncated/);
  assert.match(node('structured-info').textContent, /9000000 B/);
});

test('structured views cap rows, columns, cells and nodes with explicit notices', async () => {
  const { files, App, api, node } = filesSandbox();
  const rows = ['h1,h2'];
  for (let i = 0; i < 501; i += 1) rows.push(`${i},x`);
  const bodies = {
    '/home/rows.csv': rows.join('\n') + '\n',
    '/home/wide.csv': `${Array.from({ length: 51 }, (_, i) => `c${i}`).join(',')}\n${'y'.repeat(2001)}\n`,
    '/home/big.json': `[${Array.from({ length: 6000 }, (_, i) => i).join(',')}]`,
  };
  api.fs.read = async (id, path) => {
    const text = bodies[path];
    return {
      content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };

  await files.openFile({
    __target: 'conn-a', path: '/home/rows.csv', name: 'rows.csv', type: 'file', size: 1,
  });
  assert.match(node('structured-state').textContent, /files\.view\.rowsCapped/);
  assert.match(node('structured-state').textContent, /"n":500/);
  assert.match(node('structured-state').textContent, /"total":502/);

  await files.openFile({
    __target: 'conn-a', path: '/home/wide.csv', name: 'wide.csv', type: 'file', size: 1,
  });
  assert.match(node('structured-state').textContent, /files\.view\.colsCapped/);
  assert.match(node('structured-state').textContent, /files\.view\.cellsCapped/);
  const wideTable = node('structured-body').children[0];
  const wideHead = wideTable.children[0].children[0];
  assert.equal(wideHead.children.length, 51, '50 columns plus the line-number cell');

  await files.openFile({
    __target: 'conn-a', path: '/home/big.json', name: 'big.json', type: 'file', size: 1,
  });
  const body = node('structured-body');
  assert.equal(body.children.length, 2, 'the tree plus the capped notice');
  assert.equal(body.children[1].className, 'structured-note');
  assert.match(body.children[1].textContent, /files\.view\.treeCapped/);
  let rendered = 0;
  walkNodes(body.children[0], (child) => { if (child.tagName === 'LI') rendered += 1; });
  assert.equal(rendered, 5000);
});

test('the JSON node cap only warns when a node was actually dropped', async () => {
  const { files, App, api, node } = filesSandbox();
  const array = (length) => `[${Array.from({ length }, (_, i) => i).join(',')}]`;
  const bodies = {
    '/home/exact.json': array(4999),
    '/home/over.json': array(5000),
  };
  api.fs.read = async (id, path) => {
    const text = bodies[path];
    return {
      content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };

  await files.openFile({
    __target: 'conn-a', path: '/home/exact.json', name: 'exact.json', type: 'file', size: 1,
  });
  // Root array plus 4999 leaves is exactly 5000 rendered nodes: no notice.
  assert.equal(App.state.openFile.path, '/home/exact.json');
  assert.equal(node('structured-body').children.length, 1,
    'exactly 5000 nodes fit without a capped notice');
  let rendered = 0;
  walkNodes(node('structured-body').children[0], (child) => {
    if (child.tagName === 'LI') rendered += 1;
  });
  assert.equal(rendered, 5000);

  await files.openFile({
    __target: 'conn-a', path: '/home/over.json', name: 'over.json', type: 'file', size: 1,
  });
  const body = node('structured-body');
  assert.equal(body.children.length, 2, 'one dropped node adds the capped notice');
  assert.equal(body.children[1].className, 'structured-note');
  assert.match(body.children[1].textContent, /files\.view\.treeCapped/);
  assert.match(body.children[1].textContent, /"n":5000/);
  rendered = 0;
  walkNodes(body.children[0], (child) => { if (child.tagName === 'LI') rendered += 1; });
  assert.equal(rendered, 5000);
});

test('locale switches re-render structured labels and content, and close clears it', async () => {
  const { files, App, api, node, sandbox } = filesSandbox({ locale: true });
  api.fs.read = async (id, path) => {
    const text = path.endsWith('.csv') ? 'a,b\n1,2\n' : (path.endsWith('.bin') ? '\u0000\u0001' : '{"a":1}');
    return {
      content: b64(text), size: text.length, totalSize: text.length, bytes: text.length,
      truncated: false, mtime: 2, mode: 0, binary: false, bom: false,
    };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/locale.json', name: 'locale.json', type: 'file', size: 7,
  });
  assert.equal(node('structured-info').textContent, 'JSON 只读视图');
  assert.equal(node('btn-file-view').querySelector('span').textContent, '源码');

  sandbox.window.setLang('en');
  files.onLocaleChanged();
  assert.equal(node('structured-info').textContent, 'JSON read-only view');
  assert.equal(node('btn-file-view').querySelector('span').textContent, 'Source');

  await files.openFile({
    __target: 'conn-a', path: '/home/locale.csv', name: 'locale.csv', type: 'file', size: 8,
  });
  assert.match(node('structured-info').textContent, /2 rows × 2 columns/);
  sandbox.window.setLang('zh');
  files.onLocaleChanged();
  assert.match(node('structured-info').textContent, /2 行 × 2 列/);

  await files.openFile({
    __target: 'conn-a', path: '/home/locale.bin', name: 'locale.bin', type: 'file', size: 2,
  });
  assert.match(node('structured-info').textContent, /二进制文件/);
  sandbox.window.setLang('en');
  files.onLocaleChanged();
  assert.match(node('structured-info').textContent, /Binary file/);

  files.closeEditor();
  assert.equal(node('structured-view').hidden, true);
  assert.equal(node('structured-body').children.length, 0);
  assert.equal(node('structured-info').textContent, '');
  assert.equal(node('structured-state').textContent, '');
  assert.equal(node('btn-file-view').hidden, true);
});

test('saving from a dirty structured preview rewrites and re-renders the tree', async () => {
  const { files, App, api, node } = filesSandbox();
  const writes = [];
  api.fs.read = async () => ({
    content: b64('{"a":1}'), size: 7, totalSize: 7, bytes: 7, truncated: false,
    mtime: 1, mode: 0, binary: false, bom: false,
  });
  api.fs.write = async (...args) => {
    writes.push(args);
    return { size: args[2].length, mtime: 2, mode: 0 };
  };
  await files.openFile({
    __target: 'conn-a', path: '/home/save.json', name: 'save.json', type: 'file', size: 7,
  });
  assert.equal(node('btn-save').hidden, true, 'a clean preview has no Save');

  node('editor').value = '{"a": 2}';
  files.onEditorInput();
  assert.equal(node('btn-save').hidden, false, 'a dirty preview can be saved in place');
  assert.equal(node('editor-encoding').hidden, true);

  await files.save();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][2], '{"a": 2}');
  assert.match(node('structured-body').textContent, /a: 2/);
  assert.equal(App.state.openFile.dirty, false);
  assert.equal(node('btn-save').hidden, true);
});

test('opening an image or a plain text file clears a previous structured panel', async () => {
  const { files, api, node } = filesSandbox();
  api.fs.read = async (id, path) => {
    if (path.endsWith('.png')) {
      return { content: 'iVBORw0KGgo=', size: 8, totalSize: 8, bytes: 8, mtime: 1, mode: 0 };
    }
    if (path.endsWith('.json')) {
      const text = '{"a":1}';
      return {
        content: b64(text), size: 7, totalSize: 7, bytes: 7, truncated: false,
        mtime: 1, mode: 0, binary: false, bom: false,
      };
    }
    return {
      content: b64('hi\n'), size: 3, totalSize: 3, bytes: 3, truncated: false,
      mtime: 1, mode: 0, binary: false, bom: false,
    };
  };

  await files.openFile({
    __target: 'conn-a', path: '/home/a.json', name: 'a.json', type: 'file', size: 7,
  });
  assert.equal(node('structured-view').hidden, false);

  await files.openFile({
    __target: 'conn-a', path: '/home/pic.png', name: 'pic.png', type: 'file', size: 8,
  });
  assert.equal(node('structured-view').hidden, true, 'the hex/structured panel never overlaps an image');
  assert.equal(node('image-preview').hidden, false);
  assert.equal(node('btn-file-view').hidden, true);
  assert.equal(node('structured-info').textContent, '');

  await files.openFile({
    __target: 'conn-a', path: '/home/a.json', name: 'a.json', type: 'file', size: 7,
  });
  assert.equal(node('structured-view').hidden, false);

  await files.openFile({
    __target: 'conn-a', path: '/home/note.txt', name: 'note.txt', type: 'file', size: 3,
  });
  assert.equal(node('structured-view').hidden, true);
  assert.equal(node('structured-body').children.length, 0);
  assert.equal(node('structured-info').textContent, '');
  assert.equal(node('editor-wrap').hidden, false);
  assert.equal(node('editor').value, 'hi\n');
});



test('markdown frontmatter card and in-site file links have themed styles', () => {
  const css = read('styles.css');

  const card = cssRule(css, '#markdown-preview .md-frontmatter');
  assert.match(card, /border:\s*1px solid var\(--border\)/);
  assert.match(card, /background:\s*var\(--surface-2\)/);
  assert.match(card, /border-radius/);

  const row = cssRule(css, '#markdown-preview .md-fm-row');
  assert.match(row, /display:\s*grid/, 'key/value rows line up without inline styles');

  const key = cssRule(css, '#markdown-preview .md-fm-key');
  assert.match(key, /font-family:\s*var\(--mono\)/);
  assert.match(key, /color:\s*var\(--accent-2\)/);

  const val = cssRule(css, '#markdown-preview .md-fm-val');
  assert.match(val, /color:\s*var\(--fg\)/);
  assert.match(val, /overflow-wrap:\s*anywhere/);

  const link = cssRule(css, '#markdown-preview .md-file-link');
  assert.match(link, /color:\s*var\(--accent-2\)/);
  assert.match(link, /cursor:\s*pointer/);
});

test('markdown renderer never emits a script-bearing link', () => {
  const src = read('markdown.js');
  assert.doesNotMatch(src, /href\s*=\s*["'`]\s*javascript:/i);
  assert.match(src, /class="md-file-link" data-md-href="\$\{escapeHtml\(link\.target\)\}"/);
  assert.match(src, /class="md-inpage-link"/);
  assert.match(src, /function classifyLink/);
});

test('code highlighting is lazy, ordered after the outline and before mermaid', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /vendor\/highlight\/highlight\.min\.js/,
    'the vendor bundle must be injected by files.js, not loaded with the page');
  const lib = html.indexOf('src="code-highlight.js"');
  const filesScript = html.indexOf('src="files.js"');
  assert.ok(lib > 0 && filesScript > lib, 'code-highlight.js loads before files.js');

  const src = read('files.js');
  const render = src.indexOf('renderMarkdownPreview() {');
  const outline = src.indexOf('this.buildOutline(box);', render);
  const enhance = src.indexOf('this.enhanceCodeBlocks(box, token);', render);
  const mermaid = src.indexOf('this.renderMermaid(box, token);', render);
  assert.ok(render > 0 && outline > render && enhance > outline && mermaid > enhance,
    'highlighting runs after the outline and never blocks mermaid');
  assert.match(src, /vendor\/highlight\/highlight\.min\.js/);
  assert.match(src, /pre > code\[data-md-lang\]/);
  assert.match(src, /App\.state\.openFile === owner/);
  assert.match(src, /removeAttribute\('data-md-lang'\)/);
  assert.match(src, /api\.withinLimits/);
  assert.match(src, /api\.highlightWith/);
});

test('code highlighting styles are scoped, themed and inline-style free', () => {
  const css = read('styles.css');
  const cssBlockFor = (selector) => {
    const start = css.indexOf(selector);
    assert.ok(start >= 0, `${selector} exists`);
    const open = css.indexOf('{', start);
    const close = css.indexOf('}', open);
    return css.slice(open + 1, close);
  };
  const pairs = [
    ['.hljs-comment', /var\(--fg-dim\)/],
    ['.hljs-keyword', /var\(--accent\)/],
    ['.hljs-string', /var\(--ok\)/],
    ['.hljs-number', /var\(--warn\)/],
    ['.hljs-built_in', /var\(--info\)/],
    ['.hljs-variable', /var\(--accent-2\)/],
    ['.hljs-meta', /var\(--fg-muted\)/],
    ['.hljs-section', /var\(--accent-2\)/],
    ['.hljs-addition', /var\(--ok\)/],
    ['.hljs-deletion', /var\(--danger\)/],
    ['.hljs-emphasis', /font-style:\s*italic/],
    ['.hljs-strong', /font-weight:\s*700/],
    ['.hljs-link', /text-decoration:\s*underline/],
  ];
  for (const [selector, expected] of pairs) {
    const block = cssBlockFor(`#markdown-preview ${selector}`);
    assert.match(block, expected, selector);
    assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b|rgba?\(/i, `${selector} uses theme tokens only`);
  }
  for (const cls of ['comment', 'quote', 'keyword', 'selector-tag', 'literal', 'string',
    'attr', 'selector-attr', 'regexp', 'number', 'symbol', 'bullet', 'built_in', 'type',
    'title', 'class_', 'function_', 'variable', 'template-variable', 'params', 'property',
    'meta', 'doctag', 'section', 'name', 'tag', 'addition', 'deletion', 'emphasis',
    'strong', 'link']) {
    assert.ok(css.includes(`.hljs-${cls}`), `.hljs-${cls} is covered`);
  }
});

test('preview click and keyboard both route in-site links', () => {
  const src = read('files.js');
  const clickStart = src.indexOf('  onPreviewClick(e) {');
  const keyStart = src.indexOf('  onPreviewKeyDown(e) {');
  const keyEnd = src.indexOf('  async writeClipboard(', keyStart);
  assert.ok(clickStart > 0 && keyStart > clickStart && keyEnd > keyStart);

  const click = src.slice(clickStart, keyStart);
  assert.match(click, /a\.md-inpage-link/);
  assert.match(click, /a\.md-file-link/);

  const keyboard = src.slice(keyStart, keyEnd);
  assert.match(keyboard, /a\.md-file-link/);
  assert.match(keyboard, /openMarkdownFileLink/);

  const navStart = src.indexOf('  scrollPreviewToId(rawId) {');
  const navEnd = src.indexOf('  openImagePreview(', navStart);
  assert.ok(navStart > keyEnd && navEnd > navStart);
  const nav = src.slice(navStart, navEnd);
  assert.match(nav, /resolveRemoteImage\(f\.path, pathPart\)/);
  assert.match(nav, /opened\.__target !== target \|\| opened\.path !== path/,
    'a late open must not steal the fragment scroll');
});

test('in-preview anchor scrolling only matches ids inside the preview', () => {
  const { files, node } = filesSandbox();
  const box = node('markdown-preview');
  box.id = 'markdown-preview';
  const heading = { id: 'editor', hits: 0, scrollIntoView() { this.hits += 1; } };
  const outside = { id: 'outside', hits: 0, scrollIntoView() { this.hits += 1; } };
  // Simulate a collision: the preview holds a heading whose id equals the
  // editor's, and the pane itself is returned first. The global id must not
  // win, and neither the pane nor an out-of-preview node may be scrolled.
  box.querySelectorAll = (selector) => (selector === '[id]' ? [box, outside, heading] : []);
  box.contains = (el) => el === heading;

  assert.equal(files.scrollPreviewToId('editor'), true);
  assert.equal(heading.hits, 1);
  assert.equal(outside.hits, 0);
  assert.equal(files.scrollPreviewToId('markdown-preview'), false,
    'the preview container itself is never a scroll target');
  assert.equal(files.scrollPreviewToId('missing'), false);
});
// ---------- Markdown reading layer (batch 5) ----------
const READING_KEYS = [
  'md.reading.tools', 'md.outline', 'md.outline.title', 'md.outline.close',
  'md.outline.empty', 'md.outline.untitled', 'md.outline.capped',
  'md.find.title', 'md.find.placeholder', 'md.find.prev',
  'md.find.next', 'md.find.close', 'md.find.none', 'md.find.capped',
  'md.find.noHighlight',
];

test('markdown reading toolbar is static, accessible and CSP-safe', () => {
  const html = read('index.html');
  const start = html.indexOf('id="markdown-host"');
  const end = html.indexOf('id="image-preview"', start);
  assert.ok(start > 0 && end > start);
  const host = html.slice(start, end);

  for (const id of ['markdown-host', 'md-reading-toolbar', 'btn-md-outline', 'btn-md-find',
    'md-findbar', 'md-find-input', 'md-find-count', 'md-find-prev', 'md-find-next',
    'md-find-close', 'markdown-preview', 'md-outline', 'md-outline-list',
    'md-outline-empty', 'md-outline-capped']) {
    assert.match(host, new RegExp(`id="${id}"`), id);
  }
  assert.match(host, /id="markdown-host" class="markdown-host" hidden/);
  assert.match(host, /id="md-outline".*aria-labelledby="md-outline-title"/);
  assert.match(host, /id="btn-md-outline"[^>]*aria-expanded="false"[^>]*aria-controls="md-outline"/);
  assert.match(host, /id="btn-md-find"[^>]*aria-expanded="false"[^>]*aria-controls="md-findbar"/);
  assert.match(host, /id="md-find-input"[^>]*aria-controls="markdown-preview"/);
  assert.match(host, /data-i18n-aria="md\.reading\.tools"/);
  assert.match(host, /data-i18n-placeholder="md\.find\.placeholder"/);
  assert.doesNotMatch(host, /\sstyle\s*=|\son[a-z]+\s*=/i, 'no inline style or handlers');

  const md = html.indexOf('src="markdown.js"');
  const reading = html.indexOf('src="md-reading.js"');
  const filesScript = html.indexOf('src="files.js"');
  assert.ok(md > 0 && reading > md && filesScript > reading,
    'md-reading loads after markdown.js and before files.js');
});

test('markdown reading styles keep the toolbar, drawer and highlights external', () => {
  const css = read('styles.css');
  assert.match(css, /\.markdown-host\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/);
  assert.match(css, /\.md-reading-toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.md-outline\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0[^}]*width:\s*min\(280px,\s*100%\)/);
  assert.match(css, /\.md-outline-item\[aria-current="location"\]/);
  assert.match(css, /::highlight\(md-find\)/);
  assert.match(css, /::highlight\(md-find-current\)/);
  assert.match(css, /\.markdown-host\.find-open #btn-md-outline/);
  assert.match(css, /\.markdown-host\.find-open #btn-md-find/);
  const host = cssRule(css, '.markdown-host');
  assert.match(host, /position:\s*relative/);

  const findbar = cssRule(css, '.md-findbar');
  assert.match(findbar, /flex-wrap:\s*wrap/);
  assert.match(findbar, /row-gap:\s*4px/);
  const count = cssRule(css, '.md-find-count');
  assert.match(count, /order:\s*10/, 'the count wraps after the controls');
  assert.match(count, /flex:\s*0 1 auto/);
  assert.match(count, /max-width:\s*100%/);
  assert.match(count, /white-space:\s*normal/);
  assert.match(count, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(count, /flex:\s*0 0 auto/);
  assert.doesNotMatch(count, /max-width:\s*none/);
  const input = cssRule(css, '.md-findbar input');
  assert.match(input, /flex:\s*1 1 40px/);
  assert.match(input, /min-width:\s*0/);
  const controls = cssRule(css, '.md-findbar .icon-btn');
  assert.match(controls, /flex:\s*0 0 auto/);
  const cell = cssRule(css, '.md-outline-cell');
  assert.match(cell, /list-style:\s*none/);
});

test('markdown reading i18n keys exist symmetrically in zh and en', () => {
  const c = createUiContext();
  c.setLang('zh');
  const zh = READING_KEYS.map((key) => {
    assert.equal(c.hasText(key), true, key);
    const text = c.t(key);
    assert.notEqual(text, key, key);
    return text;
  });
  c.setLang('en');
  const en = READING_KEYS.map((key) => {
    assert.equal(c.hasText(key), true, key);
    const text = c.t(key);
    assert.notEqual(text, key, key);
    return text;
  });
  for (let i = 0; i < READING_KEYS.length; i += 1) {
    assert.notEqual(zh[i], en[i], `${READING_KEYS[i]} must be translated in both locales`);
  }
  assert.match(en[0], /Reading tools/i);
  assert.match(en[6], /\{n\}/);
});

function fakeRafSandbox(sandbox) {
  let seq = 0;
  const queue = new Map();
  sandbox.window.requestAnimationFrame = (callback) => {
    seq += 1;
    queue.set(seq, callback);
    return seq;
  };
  sandbox.window.cancelAnimationFrame = (id) => { queue.delete(id); };
  return {
    flush() {
      const pending = [...queue.values()];
      queue.clear();
      for (const callback of pending) callback();
    },
    count: () => queue.size,
  };
}

test('host and preview visibility stay in sync and hiding tears down find', () => {
  const { files, App, node } = filesSandbox();
  files.renderMarkdownPreview = () => {};
  App.state.openFile = {
    __target: 'conn-a', path: '/a.md', markdown: true, mdMode: 'edit',
    content: '', binary: false, encoding: 'utf-8', readOnly: false, viewMode: 'source',
  };
  files.setMdMode('preview');
  assert.equal(node('markdown-host').hidden, false);
  assert.equal(node('markdown-preview').hidden, false);

  files.openFind();
  assert.equal(node('md-findbar').hidden, false);
  assert.ok(files._mdFind, 'find state is created when the bar opens');
  files.closeFind(false);

  files.setMdMode('edit');
  assert.equal(node('markdown-host').hidden, true);
  assert.equal(node('markdown-preview').hidden, true);
  assert.equal(node('md-findbar').hidden, true);
  assert.equal(files._mdFind, null);
});

test('outline extracts headings, normalizes indents and caps at 500', () => {
  const { files, node } = filesSandbox();
  const box = node('markdown-preview');
  const makeHeading = (tag, id, text, top = 0) => {
    const heading = {
      id,
      tagName: tag.toUpperCase(),
      textContent: text,
      top,
      cloneNode() {
        return { textContent: text, querySelectorAll: () => [] };
      },
      getBoundingClientRect() { return { top: heading.top }; },
    };
    return heading;
  };
  const headings = [
    makeHeading('h1', 'one', 'One', -200),
    makeHeading('h3', 'two', 'Two', -10),
  ];
  box.getBoundingClientRect = () => ({ top: 0 });
  box.querySelectorAll = (selector) => (selector === 'h1,h2,h3,h4,h5,h6' ? headings : []);

  files.buildOutline(box);
  assert.equal(files._mdOutlineItems.length, 2);
  assert.equal(files._mdOutlineItems[0].indent, 0);
  assert.equal(files._mdOutlineItems[1].indent, 2);
  assert.equal(files._mdOutlineItems[1].text, 'Two');
  const list = node('md-outline-list');
  assert.equal(list.children.length, 2);
  assert.equal(list.children[0].className, 'md-outline-cell', 'li wraps the button');
  assert.equal(list.children[0].children[0], files._mdOutlineItems[0].button);
  assert.equal(node('md-outline-empty').hidden, true);
  assert.equal(node('md-outline-capped').hidden, true);
  assert.equal(files._mdOutlineItems[1].button.attrs['aria-current'], 'location',
    'the last heading above the viewport is active');

  const many = [];
  for (let i = 0; i < 501; i += 1) many.push(makeHeading('h2', `h${i}`, `H ${i}`));
  const bigBox = node('markdown-preview-big');
  bigBox.getBoundingClientRect = () => ({ top: 0 });
  bigBox.querySelectorAll = (selector) => (selector === 'h1,h2,h3,h4,h5,h6' ? many : []);
  files.buildOutline(bigBox);
  assert.equal(files._mdOutlineItems.length, 500);
  assert.equal(node('md-outline-capped').hidden, false);
  assert.match(node('md-outline-capped').textContent, /md\.outline\.capped/);

  const emptyBox = node('markdown-preview-empty');
  emptyBox.getBoundingClientRect = () => ({ top: 0 });
  emptyBox.querySelectorAll = () => [];
  files.buildOutline(emptyBox);
  assert.equal(files._mdOutlineItems.length, 0);
  assert.equal(node('md-outline-empty').hidden, false);
});

test('find counts matches per block, cycles and clears on Escape', () => {
  const { files, App, node, sandbox } = filesSandbox();
  const box = node('markdown-preview');
  const textNode = (value) => ({ nodeType: 3, nodeValue: value, textContent: value });
  const block = (tag, value) => {
    const b = { nodeType: 1, tagName: tag, parentElement: box, childNodes: [] };
    b.childNodes.push(textNode(value));
    return b;
  };
  const blocks = [block('P', 'alpha beta alpha'), block('P', 'beta alpha')];
  box.querySelectorAll = (selector) => (selector === 'p,li,td,th,h1,h2,h3,h4,h5,h6,pre,dt,dd,.md-fm-row' ? blocks : []);
  box.getBoundingClientRect = () => ({ top: 0 });
  box.clientHeight = 300;
  box.scrollTop = 0;
  box.hidden = false;
  const host = node('markdown-host');
  host.hidden = false;
  App.state.openFile = { markdown: true, mdMode: 'preview', path: '/a.md' };

  const highlights = new Map();
  sandbox.CSS.highlights = {
    set: (key, value) => highlights.set(key, value),
    delete: (key) => highlights.delete(key),
    get: (key) => highlights.get(key),
  };
  sandbox.Highlight = function Highlight(...ranges) { this.ranges = ranges; };
  sandbox.document.createRange = () => ({
    setStart(nodeArg, offset) { this.node = nodeArg; this.start = offset; },
    setEnd(nodeArg, offset) { this.end = offset; },
    getBoundingClientRect: () => ({ top: 20 }),
  });

  files.openFind();
  node('md-find-input').value = 'alpha';
  files.runMarkdownFind('alpha');
  assert.equal(files._mdFind.matches.length, 3);
  assert.equal(node('md-find-count').textContent, '1/3');
  assert.equal(highlights.get('md-find').ranges.length, 2, 'current match is excluded from md-find');
  assert.equal(highlights.get('md-find-current').ranges.length, 1);

  files.stepFind(1);
  files.stepFind(1);
  assert.equal(node('md-find-count').textContent, '3/3');
  files.stepFind(1);
  assert.equal(node('md-find-count').textContent, '1/3', 'next wraps');
  files.onFindKeyDown({ key: 'Enter', shiftKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(node('md-find-count').textContent, '3/3', 'Shift+Enter goes backwards');

  // Without the Custom Highlight API the count and navigation still work and
  // the title explains why nothing is painted.
  highlights.clear();
  delete sandbox.CSS.highlights;
  files.runMarkdownFind('alpha');
  assert.equal(node('md-find-count').textContent, '1/3');
  assert.match(node('md-find-count').title, /md\.find\.noHighlight/);
  assert.equal(highlights.size, 0, 'no highlight registration is attempted');

  files.onFindKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(node('md-findbar').hidden, true);
  assert.equal(node('md-find-count').textContent, '');
  assert.equal(node('md-find-input').value, '');
  assert.equal(highlights.size, 0);
  assert.equal(files._mdFind.query, '');
});

test('scroll ratios are captured, restored and cancellable', () => {
  const { files, App, node, sandbox } = filesSandbox();
  const raf = fakeRafSandbox(sandbox);
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  const editor = node('editor');
  const box = node('markdown-preview');
  box.querySelectorAll = () => [];
  box.hidden = false;
  editor.scrollTop = 100;
  editor.scrollHeight = 1000;
  editor.clientHeight = 200;
  box.scrollTop = 400;
  box.scrollHeight = 1000;
  box.clientHeight = 200;

  files.captureSourceScroll();
  files.capturePreviewScroll();
  assert.equal(App.state.openFile.mdScroll.sourceRatio, 0.125);
  assert.equal(App.state.openFile.mdScroll.previewRatio, 0.5);

  editor.scrollTop = 100;
  files.restoreEditorScroll();
  assert.equal(raf.count(), 1);
  files.cancelScrollRestore();
  raf.flush();
  assert.equal(editor.scrollTop, 100, 'a cancelled restore must not move the editor');

  files.restoreEditorScroll();
  raf.flush();
  assert.equal(editor.scrollTop, 400);
});

test('lazy images load only when visible, with concurrency capped at three', async () => {
  const { files, App, node, sandbox, api } = filesSandbox();
  const box = node('markdown-preview');
  const images = [];
  const makeImage = (raw) => {
    const attrs = { 'data-md-src': raw };
    const img = {
      attrs,
      src: '',
      isConnected: true,
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      setAttribute: (name, value) => { attrs[name] = String(value); },
      removeAttribute: (name) => { delete attrs[name]; },
    };
    images.push(img);
    return img;
  };
  for (let i = 0; i < 5; i += 1) makeImage(`img${i}.png`);
  box.querySelectorAll = (selector) => (selector === 'img[data-md-src]' ? images : []);
  App.state.openFile = { __target: 'conn-a', path: '/docs/a.md', markdown: true, mdMode: 'preview' };

  let observer = null;
  class FakeObserver {
    constructor(callback) { this.callback = callback; observer = this; }
    observe(img) { this.observed = (this.observed || []).concat(img); }
    unobserve() {}
    disconnect() {}
  }
  sandbox.window.IntersectionObserver = FakeObserver;

  const pending = [];
  api.fs.read = (id, path) => new Promise((resolve) => {
    pending.push({ path, resolve });
  });

  files.loadMarkdownImages(box, files._mdToken);
  assert.equal(observer.observed.length, 5);
  observer.callback([{ isIntersecting: false, target: images[0] }]);
  assert.equal(pending.length, 0, 'offscreen images are not read');

  observer.callback(images.map((img) => ({ isIntersecting: true, target: img })));
  assert.equal(pending.length, 3, 'at most three reads run at once');

  pending[0].resolve({ content: 'QUJD' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 4, 'a finished read starts the next queued one');

  for (const item of pending.slice(1)) item.resolve({ content: 'QUJD' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(images[0].src, /^data:image\/png;base64,QUJD$/);
  assert.equal(images[0].attrs['data-md-src'], undefined);
});

test('a stale lazy-image token discards the read', async () => {
  const { files, App, node, sandbox, api } = filesSandbox();
  const box = node('markdown-preview');
  const attrs = { 'data-md-src': 'a.png' };
  const img = {
    attrs,
    src: '',
    isConnected: true,
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    setAttribute: (name, value) => { attrs[name] = String(value); },
    removeAttribute: (name) => { delete attrs[name]; },
  };
  box.querySelectorAll = (selector) => (selector === 'img[data-md-src]' ? [img] : []);
  App.state.openFile = { __target: 'conn-a', path: '/docs/a.md', markdown: true, mdMode: 'preview' };
  sandbox.window.IntersectionObserver = undefined;
  let resolveRead;
  api.fs.read = () => new Promise((resolve) => { resolveRead = resolve; });

  files.loadMarkdownImages(box, files._mdToken);
  assert.equal(typeof resolveRead, 'function',
    'without IntersectionObserver the image is queued immediately');
  files._mdToken += 1; // a newer render invalidated this batch
  resolveRead({ content: 'QUJD' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(img.src, '');
  assert.equal(attrs['data-md-src'], 'a.png', 'the source stays for the newer render');
});

test('source-to-preview restores the source ratio once', () => {
  const { files, App, node } = filesSandbox();
  const box = node('markdown-preview');
  box.scrollHeight = 1000;
  box.clientHeight = 200;
  box.querySelectorAll = () => [];
  box.getBoundingClientRect = () => ({ top: 0 });
  App.state.openFile = {
    path: '/a.md', markdown: true, mdMode: 'preview',
    mdScroll: { fromSource: true, sourceRatio: 0.5, previewRatio: 0.1, anchorId: 'heading' },
  };

  box.scrollTop = 0;
  files.restorePreviewScroll();
  assert.equal(box.scrollTop, 400, 'sourceRatio wins on the first preview restore');
  assert.equal(Object.prototype.hasOwnProperty.call(App.state.openFile.mdScroll, 'fromSource'), false,
    'the one-shot source flag is cleared');

  App.state.openFile.mdScroll = { fromSource: false, previewRatio: 0.25 };
  box.scrollTop = 0;
  files.restorePreviewScroll();
  assert.equal(box.scrollTop, 200, 'previewRatio is the fallback');

  const heading = { id: 'heading', getBoundingClientRect: () => ({ top: 100 }) };
  box.querySelectorAll = (selector) => (selector === '[id]' ? [heading] : []);
  box.contains = (target) => target === heading;
  App.state.openFile.mdScroll = {
    fromSource: false, sourceRatio: 0.5, previewRatio: 0.25, anchorId: 'heading', anchorOffset: 20,
  };
  box.scrollTop = 0;
  files.restorePreviewScroll();
  assert.equal(box.scrollTop, 72, 'anchor offset beats both ratios');
});

test('reading host Escape closes find/outline and the lightbox blocks shortcuts', () => {
  const { files, App, node, sandbox } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  const box = node('markdown-preview');
  box.hidden = false;
  node('markdown-host').hidden = false;
  node('md-lightbox').hidden = true;
  const highlights = new Map();
  sandbox.CSS.highlights = {
    set: (key, value) => highlights.set(key, value),
    delete: (key) => highlights.delete(key),
    get: (key) => highlights.get(key),
  };
  sandbox.Highlight = function Highlight() {};
  highlights.set('md-find', {});
  highlights.set('md-find-current', {});

  files.openFind();
  assert.equal(node('md-findbar').hidden, false);
  files.onReadingHostKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(node('md-findbar').hidden, true);
  assert.equal(highlights.size, 0, 'Escape clears both highlight registrations');
  assert.equal(node('btn-md-find').focused, true, 'focus returns to the find button');

  files.openOutline();
  const outline = node('md-outline');
  const outlineBtn = node('btn-md-outline');
  assert.equal(outline.hidden, false);
  assert.equal(outlineBtn.attrs['aria-expanded'], 'true');
  files.onReadingHostKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(outline.hidden, true);
  assert.equal(outlineBtn.attrs['aria-expanded'], 'false');
  assert.equal(outlineBtn.focused, true);

  // A visible lightbox owns the shortcuts; the find bar must stay closed.
  node('md-lightbox').hidden = false;
  node('md-findbar').hidden = true;
  files.onReadingShortcut({ key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(node('md-findbar').hidden, true, 'no find bar behind the lightbox');
  node('md-lightbox').hidden = true;
  files.onReadingShortcut({ key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(node('md-findbar').hidden, false, 'the shortcut works once the lightbox closes');
});test('IME composition never steps, closes or starts a search', () => {
  const { files, App, node } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  node('markdown-preview').hidden = false;
  node('view-files').hidden = false;
  node('md-lightbox').hidden = true;
  files._mdFind = {
    query: 'x', matches: [{ ranges: [] }], current: 0, token: 0, timer: 0,
    cappedReason: null, queryTooLong: false, noHighlight: false,
  };
  let stepped = 0;
  let closed = 0;
  let ran = 0;
  files.stepFind = () => { stepped += 1; };
  files.closeFind = () => { closed += 1; };
  files.runMarkdownFind = () => { ran += 1; };

  files.onFindKeyDown({ key: 'Enter', isComposing: true, preventDefault() {}, stopPropagation() {} });
  files.onFindKeyDown({ key: 'Enter', keyCode: 229, preventDefault() {}, stopPropagation() {} });
  assert.equal(stepped, 0);
  files.onFindKeyDown({ key: 'Escape', isComposing: true, preventDefault() {}, stopPropagation() {} });
  files.onReadingHostKeyDown({ key: 'Escape', keyCode: 229, preventDefault() {}, stopPropagation() {} });
  assert.equal(closed, 0);

  files.onFindInput({ isComposing: true });
  files.onFindInput({ keyCode: 229 });
  assert.equal(files._mdFind.timer, 0, 'composing input schedules no debounce');
  assert.equal(ran, 0);
});

test('find reports long queries and scan caps explicitly', () => {
  const { files, App, node, sandbox } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  node('markdown-preview').hidden = false;
  node('view-files').hidden = false;
  node('md-lightbox').hidden = true;
  const box = node('markdown-preview');
  box.querySelectorAll = () => [];
  sandbox.document.createRange = () => ({
    setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ top: 20 }),
  });

  files.runMarkdownFind('x'.repeat(201));
  assert.equal(node('md-find-count').textContent, 'md.find.queryTooLong');

  // A scan cap with zero hits is "incomplete", not "no matches".
  files._mdFind = {
    query: 'abc', matches: [], current: -1, token: 0, timer: 0,
    cappedReason: 'nodes', queryTooLong: false, noHighlight: false,
  };
  files.setFindCount();
  assert.equal(node('md-find-count').textContent, 'md.find.scanCapped');

  files._mdFind.matches = [{ ranges: [], node: {} }];
  files._mdFind.current = 0;
  files.setFindCount();
  assert.equal(node('md-find-count').textContent, '1/1');
  assert.equal(node('md-find-count').title, 'md.find.scanCapped');

  files._mdFind.matches = [{ ranges: [] }, { ranges: [] }];
  files._mdFind.current = 0;
  files._mdFind.cappedReason = 'matches';
  files.setFindCount();
  assert.equal(node('md-find-count').textContent, '1/2+');
  assert.match(node('md-find-count').title, /md\.find\.capped/);
});

test('hidden views and zero-sized panes neither shortcut nor overwrite scroll state', () => {
  const { files, App, node } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  const box = node('markdown-preview');
  box.hidden = false;
  node('markdown-host').hidden = false;
  node('md-lightbox').hidden = true;
  const view = node('view-files');
  view.hidden = false;
  assert.equal(files.isPreviewVisible(), true);
  view.hidden = true;
  assert.equal(files.isPreviewVisible(), false);
  let opened = 0;
  files.openFind = () => { opened += 1; };
  files.onReadingShortcut({ key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(opened, 0, 'Ctrl+F on another view is not swallowed');

  view.hidden = false;
  const f = App.state.openFile;
  box.querySelectorAll = () => [];
  box.scrollTop = 100;
  box.scrollHeight = 1000;
  box.clientHeight = 0;
  f.mdScroll = { previewRatio: 0.5, anchorId: 'h' };
  files.capturePreviewScroll();
  assert.equal(f.mdScroll.previewRatio, 0.5, 'a zero-height pane does not record a fake ratio');
  assert.equal(f.mdScroll.anchorId, 'h');
  box.clientHeight = 200;
  box.offsetParent = null;
  files.capturePreviewScroll();
  assert.equal(f.mdScroll.previewRatio, 0.5, 'a hidden pane (offsetParent null) is skipped');

  const editor = node('editor');
  editor.scrollTop = 50;
  editor.scrollHeight = 1000;
  editor.clientHeight = 0;
  f.mdScroll = { sourceRatio: 0.2 };
  files.captureSourceScroll();
  assert.equal(f.mdScroll.sourceRatio, 0.2, 'a zero-height editor does not record a fake ratio');
});

test('Enter searches the pending input value instead of stepping stale results', () => {
  const { files, App, node, sandbox } = filesSandbox();
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  node('markdown-preview').hidden = false;
  node('view-files').hidden = false;
  node('md-lightbox').hidden = true;
  const box = node('markdown-preview');
  const textNode = (value) => ({ nodeType: 3, nodeValue: value, textContent: value });
  const block = (value) => {
    const b = { nodeType: 1, tagName: 'P', parentElement: box, childNodes: [textNode(value)] };
    return b;
  };
  const blocks = [block('alpha beta alpha'), block('beta alpha')];
  box.querySelectorAll = (selector) => (selector === 'p,li,td,th,h1,h2,h3,h4,h5,h6,pre,dt,dd,.md-fm-row' ? blocks : []);
  box.getBoundingClientRect = () => ({ top: 0 });
  box.clientHeight = 300;
  sandbox.document.createRange = () => ({
    setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ top: 20 }),
  });

  files.openFind();
  const input = node('md-find-input');
  input.value = 'alpha';
  files.runMarkdownFind('alpha');
  files.stepFind(1);
  files.stepFind(1);
  assert.equal(node('md-find-count').textContent, '3/3');

  input.value = 'beta';
  files.onFindKeyDown({
    key: 'Enter', target: { id: 'md-find-input' }, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(files._mdFind.query, 'beta');
  assert.equal(node('md-find-count').textContent, '1/2',
    'the new query runs from its first match, not a step of the old set');

  files.stepFind(1);
  assert.equal(node('md-find-count').textContent, '2/2');
  files.openFind();
  assert.equal(files._mdFind.current, 1, 'reopening with the same query keeps the current match');
  assert.equal(node('md-find-count').textContent, '2/2');
});

test('resolved image data URLs are reused per open document', async () => {
  const { files, App, node, sandbox, api } = filesSandbox();
  const box = node('markdown-preview');
  const makeImage = (raw) => {
    const attrs = { 'data-md-src': raw };
    return {
      attrs,
      src: '',
      isConnected: true,
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      setAttribute: (name, value) => { attrs[name] = String(value); },
      removeAttribute: (name) => { delete attrs[name]; },
    };
  };
  const first = makeImage('a.png');
  box.querySelectorAll = (selector) => (selector === 'img[data-md-src]' ? [first] : []);
  App.state.openFile = {
    __target: 'conn-a', path: '/docs/a.md', markdown: true, mdMode: 'preview', mdImageCache: new Map(),
  };
  sandbox.window.IntersectionObserver = undefined;
  let reads = 0;
  api.fs.read = async () => {
    reads += 1;
    return { content: 'QUJD' };
  };

  files.loadMarkdownImages(box, files._mdToken);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reads, 1);
  assert.match(first.src, /^data:image\/png;base64,QUJD$/);
  assert.equal(App.state.openFile.mdImageCache.size, 1);

  const second = makeImage('a.png');
  const miss = makeImage('b.png');
  box.querySelectorAll = (selector) => (selector === 'img[data-md-src]' ? [second, miss] : []);
  files.loadMarkdownImages(box, files._mdToken);
  assert.equal(second.attrs['data-md-src'], undefined, 'cache hit paints immediately');
  assert.equal(second.src, first.src);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(reads, 2, 'cache misses still read');
  assert.match(miss.src, /^data:image\/png;base64,QUJD$/);
});

// ---------- Mermaid diagram zoom lightbox ----------
function mermaidFixture() {
  const r = filesSandbox();
  const { files, App, node } = r;
  const parent = {
    children: [],
    insertBefore(child, ref) {
      const at = ref ? this.children.indexOf(ref) : -1;
      if (at >= 0) this.children.splice(at, 0, child);
      else this.children.push(child);
      child.parentNode = this;
    },
  };
  const svg = {
    attrs: { viewBox: '0 0 800 400' },
    parentNode: parent,
    nextSibling: null,
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    removeAttribute(name) { delete this.attrs[name]; },
  };
  parent.children.push(svg);
  const view = node('mermaid-view-1');
  view.hidden = false;
  view.querySelector = (selector) => (selector === 'svg' ? svg : null);
  const stage = node('md-mermaid-stage');
  stage.clientWidth = 800;
  stage.clientHeight = 600;
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
  const preview = node('markdown-preview');
  const replaceChildren = stage.replaceChildren.bind(stage);
  // Moving the SVG out of the preview can shrink its range and clamp
  // scrollTop in WebView2; mimic that so the capture timing is exercised.
  stage.replaceChildren = (...items) => {
    replaceChildren(...items);
    if (items.length) preview.scrollTop = 0;
  };
  node('md-lightbox').hidden = true;
  node('md-mermaid-dialog').hidden = true;
  App.state.openFile = { path: '/a.md', markdown: true, mdMode: 'preview' };
  files._mdToken = 7;
  return { ...r, view, svg, parent, stage };
}

test('mermaid viewer markup, styles and script order stay CSP-safe', () => {
  const html = read('index.html');
  const css = read('styles.css');
  const start = html.indexOf('id="md-mermaid-dialog"');
  const end = html.indexOf('<div id="toasts"', start);
  assert.ok(start > 0 && end > start, 'the dialog sits before the toast layer');
  const dialog = html.slice(start, end);

  assert.match(dialog,
    /id="md-mermaid-dialog" hidden role="dialog" aria-modal="true" aria-labelledby="md-mermaid-title"/);
  for (const id of ['md-mermaid-title', 'md-mermaid-stage', 'md-mermaid-zoom-out',
    'md-mermaid-percent', 'md-mermaid-zoom-in', 'md-mermaid-fit', 'md-mermaid-actual',
    'md-mermaid-reset', 'md-mermaid-close']) {
    assert.match(dialog, new RegExp(`id="${id}"`), id);
  }
  assert.match(dialog, /id="md-mermaid-stage"[^>]*tabindex="0"/);
  assert.match(dialog, /href="#i-minus"/);
  assert.match(dialog, /href="#i-plus"/);
  assert.match(dialog, /href="#i-x"/);
  assert.match(dialog, /data-i18n-aria="md\.mermaidStage"/);
  assert.match(dialog, /id="md-mermaid-percent"[^>]*data-i18n-title="md\.mermaidPercentHint"/);
  assert.doesNotMatch(dialog, /\sstyle\s*=|\son[a-z]+\s*=/i, 'no inline styles or handlers');

  const { sandbox } = filesSandbox({ locale: true });
  const keys = ['md.mermaidView', 'md.mermaidStage', 'md.mermaidZoom', 'md.mermaidTools',
    'md.mermaidZoomIn', 'md.mermaidZoomOut', 'md.mermaidFit', 'md.mermaidActual',
    'md.mermaidReset', 'md.mermaidClose', 'md.mermaidPercentHint'];
  const zh = {};
  for (const key of keys) {
    zh[key] = sandbox.window.t(key);
    assert.notEqual(zh[key], key, `${key} exists in zh`);
  }
  sandbox.window.setLang('en');
  for (const key of keys) {
    const en = sandbox.window.t(key);
    assert.notEqual(en, key, `${key} exists in en`);
    assert.notEqual(en, zh[key], `${key} differs between locales`);
  }

  assert.ok(html.indexOf('id="md-lightbox"') < start, 'the diagram layer renders after the image layer');
  const reading = html.indexOf('src="md-reading.js"');
  const zoom = html.indexOf('src="mermaid-zoom.js"');
  const filesScript = html.indexOf('src="files.js"');
  assert.ok(reading > 0 && zoom > reading && filesScript > zoom,
    'mermaid-zoom loads after md-reading and before files.js');

  assert.match(cssRule(css, '#md-mermaid-dialog'), /z-index:\s*1010/);
  assert.match(cssRule(css, '#md-lightbox'), /z-index:\s*1000/,
    'the diagram dialog paints above the image lightbox');
  const panel = cssRule(css, '.md-mermaid-panel');
  assert.match(panel, /width:\s*92vw/);
  assert.match(panel, /height:\s*86vh/);
  assert.match(cssRule(css, '.md-mermaid-toolbar'), /flex-wrap:\s*wrap/);
  assert.match(cssRule(css, '.md-mermaid-percent'), /font-family:\s*var\(--mono\)/);
  const stage = cssRule(css, '.md-mermaid-stage');
  assert.match(stage, /overflow:\s*hidden/);
  assert.match(stage, /cursor:\s*grab/);
  assert.match(stage, /touch-action:\s*none/);
  assert.match(cssRule(css, '.md-mermaid-stage.is-grabbing'), /cursor:\s*grabbing/);
  assert.match(cssRule(css, '.md-mermaid-stage:focus-visible'),
    /outline:\s*2px solid var\(--accent\)/);
  const svgRule = cssRule(css, '.md-mermaid-stage svg');
  assert.match(svgRule, /width:\s*100%/);
  assert.match(svgRule, /height:\s*100%/);
  assert.match(svgRule, /max-width:\s*none/);
  assert.match(cssRule(css, '#markdown-preview .md-mermaid-view.md-mermaid-zoomable'),
    /cursor:\s*zoom-in/);

  assert.doesNotMatch(read('files.js'), /setAttribute\(\s*['"]style['"]/,
    'the viewer never writes a style attribute');
});

test('adoptMermaidSvg keeps scoped ids, rewrites markers and drops active content', () => {
  const r = filesSandbox();
  const make = (localName, attrs = {}, children = []) => {
    const el = {
      localName,
      children,
      attributes: Object.entries(attrs).map(([name, value]) => ({ name, value: String(value) })),
      textContent: '',
      parentNode: null,
      setAttribute(name, value) {
        const attr = this.attributes.find((candidate) => candidate.name === name);
        if (attr) attr.value = String(value);
        else this.attributes.push({ name, value: String(value) });
      },
      getAttribute(name) {
        const attr = this.attributes.find((candidate) => candidate.name === name);
        return attr ? attr.value : null;
      },
      removeAttribute(name) {
        this.attributes = this.attributes.filter((candidate) => candidate.name !== name);
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
        }
        this.parentNode = null;
      },
    };
    for (const child of children) child.parentNode = el;
    return el;
  };
  const attr = (el, name) => {
    const found = el.attributes.find((candidate) => candidate.name === name);
    return found ? found.value : null;
  };
  const style = make('style');
  style.textContent = '#mmd9x0 .node rect{fill:#112233;background:url(https://evil.example/bg.png)} #A text{fill:url(#grad)}';
  const marker = make('marker', { id: 'arrow' }, [make('path', { d: 'M0 0L10 5' })]);
  const gradient = make('linearGradient', { id: 'grad' }, [make('stop', { offset: '0' })]);
  const defs = make('defs', {}, [marker, gradient]);
  const label = make('text', { id: 'label', fill: 'url(#grad)' });
  const node = make('g', { id: 'A', class: 'node' }, [
    make('rect', { fill: 'url(#grad)', style: 'stroke:url(#grad)' }),
    label,
  ]);
  const edge = make('path', { id: 'edge', 'marker-end': 'url(#arrow)', onclick: 'alert(1)' });
  const use = make('use', { href: '#A' });
  const link = make('a', { 'xlink:href': '#label' });
  const image = make('image', {
    href: 'https://evil.example/x.png',
    'xlink:href': 'https://evil.example/x.png',
  });
  const script = make('script');
  script.textContent = 'alert(1)';
  const foreign = make('foreignObject');
  const root = make('svg', { id: 'mmd9x0' }, [
    style, defs, node, edge, use, link, image, script, foreign,
  ]);
  r.sandbox.DOMParser = class {
    parseFromString() { return { documentElement: root, querySelector: () => null }; }
  };

  const out = r.files.adoptMermaidSvg('<svg/>', 'mmd7x0');

  assert.equal(attr(out, 'id'), 'mmd9x0', 'the Mermaid root id stays as the style scope');
  assert.equal(attr(marker, 'id'), 'mmd7x0--arrow');
  assert.equal(attr(gradient, 'id'), 'mmd7x0--grad');
  assert.equal(attr(node, 'id'), 'mmd7x0--A');
  assert.equal(attr(label, 'id'), 'mmd7x0--label');
  assert.equal(attr(edge, 'marker-end'), 'url(#mmd7x0--arrow)', 'the arrow keeps pointing at its marker');
  assert.equal(attr(edge, 'onclick'), null, 'event handlers are removed');
  assert.equal(attr(use, 'href'), '#mmd7x0--A');
  assert.equal(attr(link, 'xlink:href'), '#mmd7x0--label');
  assert.equal(attr(image, 'href'), null, 'external links are removed');
  assert.equal(attr(image, 'xlink:href'), null);
  assert.equal(attr(node.children[0], 'fill'), 'url(#mmd7x0--grad)');
  assert.equal(attr(node.children[0], 'style'), 'stroke:url(#mmd7x0--grad)');

  assert.match(style.textContent, /#mmd9x0 \.node rect/, 'the root selector is untouched');
  assert.match(style.textContent, /#mmd7x0--A text/);
  assert.match(style.textContent, /url\(#mmd7x0--grad\)/);
  assert.doesNotMatch(style.textContent, /evil\.example/, 'external CSS urls are neutralized');

  assert.equal(script.parentNode, null, 'scripts are dropped');
  assert.equal(foreign.parentNode, null, 'foreignObject is dropped');
  const all = [];
  const collect = (el) => {
    all.push(el);
    for (const child of el.children) collect(child);
  };
  collect(out);
  assert.equal(all.some((el) => el.localName.toLowerCase() === 'script'), false);
  assert.equal(all.some((el) => el.localName.toLowerCase() === 'foreignobject'), false);
  for (const el of all) {
    for (const candidate of el.attributes) {
      assert.equal(candidate.name.toLowerCase().startsWith('on'), false, `${candidate.name} is not an event handler`);
    }
  }
  const ids = all.map((el) => attr(el, 'id')).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, 'all ids in the adopted tree are unique');
  assert.ok(ids.includes('mmd9x0') && ids.includes('mmd7x0--arrow') && ids.includes('mmd7x0--grad'));

  // A second diagram reusing the same internal ids gets its own scope.
  const secondNode = make('g', { id: 'A' });
  const secondRoot = make('svg', { id: 'mmd8x0' }, [secondNode]);
  r.sandbox.DOMParser = class {
    parseFromString() {
      return { documentElement: secondRoot, querySelector: () => null };
    }
  };
  r.files.adoptMermaidSvg('<svg/>', 'mmd8x0');
  assert.equal(attr(secondNode, 'id'), 'mmd8x0--A');
  assert.notEqual(attr(secondNode, 'id'), attr(node, 'id'), 'two diagrams never share a descendant id');
});

test('mermaid viewer opens, fits, zooms, pans and restores the SVG in place', () => {
  const r = mermaidFixture();
  const { files, node, view, svg, parent, stage, sandbox } = r;
  const percent = node('md-mermaid-percent');
  const parse = sandbox.AppMermaidZoom.parseViewBox;
  node('markdown-preview').scrollTop = 120;

  files.openMermaidPreview(view);
  assert.equal(node('md-mermaid-dialog').hidden, false);
  assert.equal(stage.children[0], svg, 'the original SVG node is moved, not cloned');
  assert.equal(svg.attrs.preserveAspectRatio, 'xMidYMid meet');
  assert.equal(node('md-mermaid-close').focused, true, 'focus lands on the close button');
  const fit = parse(svg.attrs.viewBox);
  assert.ok(fit, 'a viewBox was written');
  assert.equal(Math.round((800 / fit.w) * 100), 100, '800x400 in an 800x600 stage fits to 100%');
  assert.equal(fit.w / fit.h, 800 / 600, 'the fitted window is stage-shaped');
  assert.equal(percent.textContent, '100%');

  files.zoomMermaid(1.25, 0.5, 0.5);
  assert.equal(percent.textContent, '125%');
  assert.equal(files._mmd.fit, false);

  files.actualMermaidSize();
  assert.equal(percent.textContent, '100%');
  const actual = parse(svg.attrs.viewBox);
  assert.equal(actual.w, 800, '1:1 keeps one viewBox unit per CSS pixel');
  assert.equal(actual.h, 600);

  files.onMermaidKey({ key: '+', preventDefault() {}, stopPropagation() {} });
  assert.equal(percent.textContent, '125%');
  files.onMermaidKey({ key: '0', preventDefault() {}, stopPropagation() {} });
  assert.equal(percent.textContent, '100%', '0 resets to fit');

  const wheelEvent = {
    ctrlKey: true, deltaY: -1, clientX: 400, clientY: 300,
    preventDefault() { wheelEvent.prevented = true; },
  };
  files.onMermaidWheel(wheelEvent);
  assert.equal(wheelEvent.prevented, true);
  assert.equal(percent.textContent, '110%', 'wheel zoom steps by ~1.1 at the pointer');

  files.zoomMermaid(1.25, 0.5, 0.5);
  const before = parse(svg.attrs.viewBox).x;
  files.onMermaidPointerDown({
    button: 0, pointerId: 3, clientX: 100, clientY: 100, preventDefault() {},
  });
  assert.equal(stage.classList.contains('is-grabbing'), true);
  files.onMermaidPointerMove({ pointerId: 3, clientX: 0, clientY: 100 });
  assert.ok(parse(svg.attrs.viewBox).x > before, 'dragging moves the visible window');
  files.onMermaidPointerUp({ pointerId: 3 });
  assert.equal(stage.classList.contains('is-grabbing'), false);

  files.closeMermaidPreview(true);
  assert.equal(node('md-mermaid-dialog').hidden, true);
  assert.equal(stage.children.length, 0);
  assert.equal(parent.children[0], svg, 'the SVG returns to its original slot');
  assert.equal(svg.parentNode, parent);
  assert.equal(svg.attrs.viewBox, '0 0 800 400', 'the authored viewBox is restored verbatim');
  assert.equal(svg.getAttribute('preserveAspectRatio'), null, 'the injected PAR is removed again');
  assert.equal(node('markdown-preview').scrollTop, 120, 'the reader keeps their place');
  assert.equal(view.focused, true, 'focus returns to the diagram');
  assert.equal(files._mmd, null);
});

test('mermaid close restores authored attributes so reopen keeps the same fit', () => {
  const r = mermaidFixture();
  const { files, node, view, svg, sandbox } = r;
  svg.attrs.preserveAspectRatio = 'xMinYMin slice';
  files.openMermaidPreview(view);
  files.zoomMermaid(2, 0.5, 0.5);
  files.closeMermaidPreview(false);
  assert.equal(svg.attrs.viewBox, '0 0 800 400');
  assert.equal(svg.attrs.preserveAspectRatio, 'xMinYMin slice',
    'a pre-existing preserveAspectRatio returns byte-for-byte');

  files.openMermaidPreview(view);
  const again = sandbox.AppMermaidZoom.parseViewBox(svg.attrs.viewBox);
  assert.equal(Math.round(sandbox.AppMermaidZoom.scaleOf(again, 800) * 100), 100,
    'reopening starts from the authored base, not the zoomed view');
  assert.equal(node('md-mermaid-percent').textContent, '100%');
  files.closeMermaidPreview(false);
});

test('onViewHidden drops files layers without hiding the preview or moving focus', () => {
  const r = mermaidFixture();
  const { files, node, view } = r;
  const preview = node('markdown-preview');
  preview.scrollTop = 55;
  files.openMermaidPreview(view);
  node('md-findbar').hidden = false;
  node('md-outline').hidden = false;
  node('md-lightbox').hidden = false;
  const trigger = { isConnected: true, focused: false, focus() { this.focused = true; } };
  files.__mdLbTrigger = trigger;

  files.onViewHidden();

  assert.equal(node('md-mermaid-dialog').hidden, true);
  assert.equal(node('md-lightbox').hidden, true);
  assert.equal(node('md-findbar').hidden, true);
  assert.equal(node('md-outline').hidden, true);
  assert.equal(preview.hidden, false, 'the preview itself stays visible');
  assert.equal(node('markdown-host').hidden, false);
  assert.equal(r.App.state.openFile.mdMode, 'preview', 'reading mode is untouched');
  assert.equal(preview.scrollTop, 55, 'the restored reading position is kept');
  assert.equal(view.focused, false, 'closing for a tab switch does not steal focus');
  assert.equal(trigger.focused, false, 'the image layer does not steal focus either');
});

test('mermaid key handler ignores a hidden viewer and mini mode', () => {
  const r = mermaidFixture();
  const { files, node, view, sandbox } = r;
  let prevented = 0;
  const press = (key) => {
    files.onMermaidKey({
      key,
      preventDefault() { prevented += 1; },
      stopPropagation() {},
    });
  };
  files.openMermaidPreview(view);
  const dialog = node('md-mermaid-dialog');
  dialog.hidden = true;
  press('Escape');
  press('Tab');
  assert.equal(prevented, 0, 'a hidden dialog must not swallow keys');
  assert.ok(files._mmd, 'the viewer state is left alone');

  dialog.hidden = false;
  const body = sandbox.document.body;
  sandbox.document.body = { classList: { contains: (name) => name === 'mini' } };
  press('Escape');
  press('Tab');
  assert.equal(prevented, 0, 'mini mode must not swallow page keys');
  assert.ok(files._mmd);

  sandbox.document.body = body;
  press('Escape');
  assert.equal(prevented, 1, 'Escape is handled again once the viewer is real');
  assert.equal(dialog.hidden, true);
});

test('mermaid viewer Escape outranks find and stale callbacks close it', () => {
  const r = mermaidFixture();
  const { files, App, node, view } = r;

  files.openMermaidPreview(view);
  node('md-findbar').hidden = false;
  let stopped = false;
  files.onReadingHostKeyDown({
    key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; },
  });
  assert.equal(node('md-mermaid-dialog').hidden, true, 'the diagram closes first');
  assert.equal(node('md-findbar').hidden, false, 'find stays open underneath');
  assert.equal(stopped, true, 'the event does not reach the app menu');

  // While open, reading shortcuts are ignored instead of opening tools behind.
  files.openMermaidPreview(view);
  node('md-findbar').hidden = true;
  files.onReadingShortcut({
    key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(node('md-findbar').hidden, true, 'Ctrl+F is owned by the viewer');
  files.onMermaidKey({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  files.onReadingShortcut({
    key: 'f', ctrlKey: true, preventDefault() {}, stopPropagation() {},
  });
  assert.equal(node('md-findbar').hidden, false, 'shortcuts resume after closing');

  // A re-render/open-file switch bumps the token; a late resize must not keep
  // driving the old SVG.
  files.openMermaidPreview(view);
  files._mdToken += 1;
  files.onMermaidResize();
  assert.equal(files._mmd, null);
  assert.equal(node('md-mermaid-dialog').hidden, true);

  App.state.openFile = { path: '/b.md', markdown: true, mdMode: 'preview' };
  files._mdToken += 1;
  assert.equal(files.mermaidOwnerCurrent({ token: files._mdToken - 1, file: null }), false);
  assert.equal(files.mermaidOwnerCurrent({ token: files._mdToken, file: App.state.openFile }), true);
});

test('mermaid resize fits again from the settled stage and coalesces bursts', () => {
  const r = mermaidFixture();
  const { files, node, svg, stage, sandbox } = r;
  const raf = fakeRafSandbox(sandbox);
  const originalFit = files.applyMermaidFit;
  let fits = 0;
  files.applyMermaidFit = function fitSpy() { fits += 1; return originalFit.call(this); };

  files.openMermaidPreview(r.view);
  assert.equal(fits, 1, 'opening fits once');

  // The resize event fires while the stage still reports its old box; the
  // deferred pass must read the settled width, not the stale one.
  files.onMermaidResize();
  files.onMermaidResize();
  files.onMermaidResize();
  assert.equal(raf.count(), 1, 'a burst coalesces into one pending frame chain');
  stage.clientWidth = 1200;
  stage.clientHeight = 600;
  raf.flush();
  assert.equal(raf.count(), 1, 'the second frame is still waiting for layout');
  raf.flush();

  assert.equal(fits, 2, 'the whole burst produces exactly one new fit');
  const view = sandbox.AppMermaidZoom.parseViewBox(svg.attrs.viewBox);
  assert.equal(Math.round((1200 / view.w) * 100), 150, 'the fit follows the 1200px stage');
  assert.equal(view.w / view.h, 2, 'the fitted window is shaped like the new stage');
  assert.equal(node('md-mermaid-percent').textContent, '150%');
  files.closeMermaidPreview(false);
});

test('mermaid resize while zoomed keeps the viewBox and only refreshes the percent', () => {
  const r = mermaidFixture();
  const { files, node, svg, stage, sandbox } = r;
  const raf = fakeRafSandbox(sandbox);
  files.openMermaidPreview(r.view);
  files.actualMermaidSize();
  const before = svg.attrs.viewBox;
  assert.equal(node('md-mermaid-percent').textContent, '100%');

  files.onMermaidResize();
  stage.clientWidth = 600;
  stage.clientHeight = 600;
  raf.flush();
  raf.flush();

  assert.equal(svg.attrs.viewBox, before, 'the zoomed window is not rewritten');
  assert.equal(files._mmd.fit, false);
  assert.equal(node('md-mermaid-percent').textContent, '75%', '600 / 800 viewBox units');
  files.closeMermaidPreview(false);
});

test('mermaid pending resize work is cancelled on close and never writes for a stale owner', () => {
  const r = mermaidFixture();
  const { files, node, svg, stage, sandbox } = r;
  const raf = fakeRafSandbox(sandbox);
  const originalFit = files.applyMermaidFit;
  let fits = 0;
  files.applyMermaidFit = function fitSpy() { fits += 1; return originalFit.call(this); };

  files.openMermaidPreview(r.view);
  assert.equal(fits, 1);
  stage.clientWidth = 1200;
  files.onMermaidResize();
  assert.equal(raf.count(), 1);
  files.closeMermaidPreview(false);
  assert.equal(raf.count(), 0, 'closing cancels the queued frame chain');
  raf.flush();
  assert.equal(files._mmd, null);
  assert.equal(fits, 1, 'the cancelled pass never fits');
  assert.equal(svg.attrs.viewBox, '0 0 800 400');
  assert.equal(node('md-mermaid-percent').textContent, '100%');

  files.openMermaidPreview(r.view);
  assert.equal(fits, 2);
  files.onMermaidResize();
  files._mdToken += 1;
  raf.flush();
  assert.equal(fits, 2, 'a stale owner never reaches the fit');
  raf.flush();
  assert.equal(files._mmd, null, 'the stale viewer closes instead of writing');
  assert.equal(node('md-mermaid-dialog').hidden, true);
});

test('mermaid and image viewers are mutually exclusive', () => {
  const r = mermaidFixture();
  const { files, node, view } = r;
  node('md-lightbox').hidden = true;

  files.openMermaidPreview(view);
  assert.equal(node('md-mermaid-dialog').hidden, false);
  const img = {
    alt: '',
    isConnected: true,
    focus() {},
    getAttribute: (name) => (name === 'src' ? 'data:image/png;base64,AA' : null),
  };
  files.openImagePreview(img);
  assert.equal(node('md-mermaid-dialog').hidden, true, 'the picture closes the diagram');
  assert.equal(node('md-lightbox').hidden, false);

  files.openMermaidPreview(view);
  assert.equal(node('md-lightbox').hidden, true, 'the diagram closes the picture');
  assert.equal(node('md-mermaid-dialog').hidden, false);
});

test('failed diagrams expose no zoom entry', () => {
  const { files, node } = filesSandbox();
  const view = node('failed-mermaid');
  files.markMermaidEntry(view);
  assert.equal(view.attrs.tabindex, '0');
  assert.equal(view.attrs.role, 'button');
  assert.equal(view.classList.contains('md-mermaid-zoomable'), true);

  const pre = node('failed-pre');
  const err = node('failed-err');
  const block = {
    querySelector(selector) {
      if (selector === '.md-mermaid-view') return view;
      if (selector === 'pre') return pre;
      if (selector === '.md-mermaid-error') return err;
      return null;
    },
  };
  files.showMermaidError(block);
  assert.equal(view.hidden, true);
  assert.equal(view.classList.contains('md-mermaid-zoomable'), false);
  assert.equal(view.getAttribute('tabindex'), null);
  assert.equal(view.getAttribute('role'), null);
  assert.equal(err.hidden, false);
  assert.equal(pre.hidden, false);
});

test('app drops files layers on tab/mini changes and skips shortcuts behind a zoom layer', async () => {
  const r = createRenderer();
  const hidden = [];
  const shown = [];
  r.App.files.onViewHidden = () => hidden.push('hidden');
  r.App.files.onViewShown = () => shown.push('shown');

  r.node('view-files').hidden = false;
  r.App.switchTab('terminal');
  assert.deepEqual(hidden, ['hidden'], 'leaving Files closes its layers');
  assert.equal(r.node('view-files').hidden, true);
  r.App.switchTab('ports');
  assert.deepEqual(hidden, ['hidden'], 'switching between other tabs does not repeat it');
  assert.deepEqual(shown, [], 'other tabs never wake the Files page');

  r.App.switchTab('files');
  assert.deepEqual(shown, ['shown'], 'entering Files asks it to repaint missed work');
  r.App.switchTab('agents');
  assert.deepEqual(hidden, ['hidden', 'hidden']);
  assert.deepEqual(shown, ['shown']);

  r.api.window.setMini = async () => ({ mini: true });
  r.App.mini.enter = () => {};
  await r.App.setMini(true);
  assert.deepEqual(hidden, ['hidden', 'hidden', 'hidden'], 'mini mode closes them too');
  assert.deepEqual(shown, ['shown'], 'entering mini is not a Files return');
  r.api.window.setMini = async () => ({ mini: false });
  await r.App.setMini(false);
  assert.deepEqual(shown, ['shown', 'shown'], 'leaving mini counts as returning to the page');

  const actions = [];
  r.App.connections.openForm = () => actions.push('new');
  r.App.files.followTerminal = false;
  r.App.files.setFollowTerminal = (value) => {
    actions.push(value ? 'follow-on' : 'follow-off');
    r.App.files.followTerminal = value;
  };
  r.App.setMini = async (value) => { actions.push(value ? 'mini-on' : 'mini-off'); r.App.ui.mini = value; };
  const fire = (key, extra = {}) => {
    const event = {
      key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
      target: null, prevented: false,
      preventDefault() { this.prevented = true; },
      ...extra,
    };
    for (const handler of r.document.listeners.keydown || []) handler(event);
    return event;
  };

  const image = r.node('md-lightbox');
  const diagram = r.node('md-mermaid-dialog');
  image.hidden = true;
  diagram.hidden = true;
  assert.equal(fire('n', { ctrlKey: true }).prevented, true);
  fire('m', { ctrlKey: true });
  fire('F', { ctrlKey: true, shiftKey: true });
  assert.deepEqual(actions, ['new', 'mini-on', 'follow-on'], 'closed layers leave shortcuts alone');

  actions.length = 0;
  image.hidden = false;
  let event = fire('n', { ctrlKey: true });
  assert.equal(event.prevented, false);
  fire('m', { ctrlKey: true });
  fire('F', { ctrlKey: true, shiftKey: true });
  assert.deepEqual(actions, [], 'the image lightbox owns the shortcuts');
  assert.equal(fire('F1').prevented, false, 'unrelated keys still pass through');

  image.hidden = true;
  diagram.hidden = false;
  fire('n', { ctrlKey: true });
  fire('m', { ctrlKey: true });
  fire('F', { ctrlKey: true, shiftKey: true });
  assert.deepEqual(actions, [], 'the diagram viewer owns the shortcuts');

  diagram.hidden = true;
  event = fire('n', { ctrlKey: true });
  assert.deepEqual(actions, ['new']);
  assert.equal(event.prevented, true, 'shortcuts resume when both layers are hidden');

  // The terminal task composer is outside #terminal-host but still belongs to
  // the terminal workspace: typing there must not trigger the app shortcuts.
  actions.length = 0;
  const composerTarget = { closest: (selector) => (String(selector).includes('#terminal-composer') ? {} : null) };
  event = fire('n', { ctrlKey: true, target: composerTarget });
  assert.equal(event.prevented, false);
  fire('m', { ctrlKey: true, target: composerTarget });
  fire('F', { ctrlKey: true, shiftKey: true, target: composerTarget });
  assert.deepEqual(actions, [], 'the task composer owns its editing shortcuts');
});
// ---------- Read-only in-app PDF preview ----------
const PDF_LIMIT = 20 * 1024 * 1024;

function pdfFixture({
  pages = 3, fail = null, password = false, pageWidth = 600, pageHeight = 800,
} = {}) {
  const calls = {
    options: null, renders: [], getPages: [], cancels: 0, taskDestroys: 0, docDestroys: 0,
  };
  const module = {
    GlobalWorkerOptions: {},
    getDocument(options) {
      calls.options = options;
      const task = {
        onPassword: null,
        destroy() { calls.taskDestroys += 1; return Promise.resolve(); },
      };
      task.promise = Promise.resolve().then(() => {
        if (password) {
          if (typeof task.onPassword === 'function') task.onPassword(() => {}, 1);
          const error = new Error('password required');
          error.name = 'PasswordException';
          throw error;
        }
        if (fail) throw fail;
        return {
          numPages: pages,
          destroy() { calls.docDestroys += 1; return Promise.resolve(); },
          getPage(page) {
            calls.getPages.push(page);
            return Promise.resolve({
              getViewport({ scale }) {
                return { width: pageWidth * scale, height: pageHeight * scale };
              },
              render({ canvasContext, viewport, transform }) {
                calls.renders.push({ page, viewport, transform, canvasContext });
                return { cancel() { calls.cancels += 1; }, promise: Promise.resolve() };
              },
            });
          },
        };
      });
      return task;
    },
  };
  return { module, calls };
}

function preparePdfCanvas(node) {
  const canvas = node('pdf-canvas');
  canvas.style = {};
  canvas.getContext = () => ({});
  node('pdf-stage').clientWidth = 624;
  return canvas;
}

test('pdf preview markup, styles, script order, locale symmetry and CSP are wired', () => {
  const html = read('index.html');
  const css = read('styles.css');
  const start = html.indexOf('<div id="pdf-view"');
  const end = html.indexOf('<div id="editor-empty"');
  assert.ok(start > 0, 'the panel exists after #structured-view');
  assert.ok(end > start, 'the panel sits before #editor-empty');
  const panel = html.slice(start, end);
  assert.match(panel, /<div id="pdf-view" class="pdf-view" hidden>/);
  for (const id of ['pdf-info', 'pdf-prev', 'pdf-page', 'pdf-next', 'pdf-zoom-out',
    'pdf-zoom', 'pdf-zoom-in', 'pdf-fit', 'pdf-actual', 'pdf-download',
    'pdf-state', 'pdf-stage', 'pdf-canvas']) {
    assert.ok(panel.includes(`id="${id}"`), `${id} is present`);
  }
  assert.match(panel, /id="pdf-state" class="pdf-state" role="status" hidden/);
  assert.match(panel, /<canvas id="pdf-canvas" role="img"/);
  assert.match(panel, /class="pdf-toolbar" role="toolbar"/);
  for (const [id, key] of [['pdf-prev', 'pdf.prev'], ['pdf-next', 'pdf.next'],
    ['pdf-zoom-out', 'pdf.zoomOut'], ['pdf-zoom-in', 'pdf.zoomIn']]) {
    assert.match(panel, new RegExp(`id="${id}"[^>]*data-i18n-aria="${key}"`));
    assert.match(panel, new RegExp(`id="${id}"[^>]*type="button"`));
  }
  assert.doesNotMatch(panel, /\sstyle=/, 'no inline styles');
  assert.doesNotMatch(panel, /\son(?:click|load|error)=/, 'no inline handlers');

  const pdfScript = html.indexOf('src="pdf-reading.js"');
  assert.ok(html.indexOf('src="file-views.js"') < pdfScript, 'pdf-reading loads after file-views');
  assert.ok(pdfScript < html.indexOf('src="files.js"'), 'pdf-reading loads before files');

  assert.match(cssRule(css, '.pdf-view'), /flex:\s*1[^}]*min-height:\s*0/);
  assert.match(cssRule(css, '.pdf-toolbar'), /flex-wrap:\s*wrap/);
  assert.match(cssRule(css, '.pdf-toolbar .ghost.small'), /white-space:\s*nowrap/);
  const pdfStage = cssRule(css, '.pdf-stage');
  assert.match(pdfStage, /overflow:\s*auto/);
  // `center` on a flex scroll container loses the negative start side in
  // Chromium; safe centring keeps a page wider than the pane reachable.
  assert.match(pdfStage, /justify-content:\s*flex-start/,
    'older engines fall back to left alignment');
  assert.match(pdfStage, /justify-content:\s*safe center/,
    'newer engines centre only while the page fits');
  assert.ok(pdfStage.indexOf('justify-content: flex-start')
    < pdfStage.indexOf('justify-content: safe center'),
    'the plain fallback must come before safe center');
  assert.doesNotMatch(pdfStage, /margin:\s*auto/,
    'margin:auto reintroduces the unreachable negative start side');
  assert.match(cssRule(css, '.pdf-stage:focus-visible'), /outline:\s*2px solid var\(--accent\)/);
  assert.match(cssRule(css, '.pdf-toolbar .icon-btn:disabled'), /opacity/);

  const conf = JSON.parse(fs.readFileSync(path.join(SRC, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  assert.equal(conf.app.security.csp,
    "default-src 'self'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'self'; img-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    'the PDF preview needs no new CSP token');

  const { sandbox } = filesSandbox({ locale: true });
  const zh = {
    'pdf.loading': '正在加载 PDF…', 'pdf.prev': '上一页', 'pdf.next': '下一页',
    'pdf.fit': '适应宽度', 'pdf.actual': '100%', 'pdf.zoomIn': '放大', 'pdf.zoomOut': '缩小',
    'pdf.download': '下载', 'pdf.canvas': 'PDF 页面',
  };
  for (const [key, text] of Object.entries(zh)) assert.equal(sandbox.window.t(key), text);
  assert.equal(sandbox.window.t('pdf.page', { page: 2, total: 7 }), '第 2 / 7 页');
  assert.equal(sandbox.window.t('pdf.tooLarge', { name: 'a.pdf', size: '1 B', limit: '2 B' }),
    'PDF 过大，无法预览：a.pdf（1 B，上限 2 B）');
  sandbox.window.setLang('en');
  const en = {
    'pdf.loading': 'Loading PDF…', 'pdf.prev': 'Previous page', 'pdf.next': 'Next page',
    'pdf.fit': 'Fit width', 'pdf.actual': '100%', 'pdf.zoomIn': 'Zoom in', 'pdf.zoomOut': 'Zoom out',
    'pdf.download': 'Download', 'pdf.canvas': 'PDF page',
  };
  for (const [key, text] of Object.entries(en)) assert.equal(sandbox.window.t(key), text);
  assert.equal(sandbox.window.t('pdf.page', { page: 2, total: 7 }), 'Page 2 of 7');
  assert.match(sandbox.window.t('pdf.password', { name: 'a.pdf' }), /password-protected/);
});

test('a pdf opens a canvas preview with one bounded read and no text controls', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  const reads = [];
  api.fs.read = async (id, path, options) => {
    reads.push([id, path, options]);
    return { content: 'JVBERi0xLjc=', size: 9, totalSize: 9, bytes: 9, mtime: 5, mode: 0 };
  };
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  const canvas = preparePdfCanvas(node);
  sandbox.window.devicePixelRatio = 2;

  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });

  assert.equal(reads.length, 1);
  assert.deepEqual(plain(reads[0][2]), { encoding: 'base64', maxBytes: PDF_LIMIT });
  assert.equal(Object.prototype.hasOwnProperty.call(reads[0][2], 'truncate'), false);
  assert.match(fixture.calls.options.cMapUrl, /vendor\/pdfjs\/cmaps\/$/);
  assert.match(fixture.calls.options.standardFontDataUrl, /vendor\/pdfjs\/standard_fonts\/$/);
  assert.match(fixture.calls.options.wasmUrl, /vendor\/pdfjs\/wasm\/$/);
  assert.equal(fixture.calls.options.useWasm, false);
  assert.equal(fixture.calls.options.useWorkerFetch, true);
  assert.equal(Object.prototype.hasOwnProperty.call(fixture.calls.options, 'isEvalSupported'), false,
    'v6 removed isEvalSupported');

  const f = App.state.openFile;
  assert.equal(f.isPdf, true);
  assert.equal(f.viewMode, 'pdf');
  assert.equal(f.readOnly, true);
  assert.equal(f.totalPages, 3);
  assert.equal(f.page, 1);
  assert.equal(node('pdf-view').hidden, false);
  assert.equal(node('pdf-stage').hidden, false);
  assert.equal(node('pdf-state').hidden, true);
  assert.equal(node('pdf-page').textContent, 'pdf.page {"page":1,"total":3}');
  assert.equal(node('editor-wrap').hidden, true);
  assert.equal(node('editor-empty').hidden, true);
  assert.equal(node('btn-save').hidden, true);
  assert.equal(node('editor-encoding').hidden, true);
  assert.equal(node('btn-md-mode').hidden, true);
  assert.equal(node('btn-file-view').hidden, true);
  assert.equal(node('pdf-prev').disabled, true);
  assert.equal(node('pdf-next').disabled, false);
  assert.equal(canvas.width, 1200, 'DPR is capped at 2 for the backing store');
  assert.equal(canvas.height, 1600);
  assert.equal(canvas.style.width, '600px', 'CSS size stays at one CSS pixel per point');
  assert.equal(fixture.calls.renders[0].transform[0], 2);
  assert.match(canvas.attrs['aria-label'], /doc\.pdf/);
});

test('oversize pdfs never read bytes and stay downloadable', async () => {
  const { files, api, node } = filesSandbox();
  const reads = [];
  api.fs.read = async (...args) => { reads.push(args); return { content: '' }; };
  const downloads = [];
  files.download = (payload) => downloads.push(payload);

  await files.openFile({ path: '/home/huge.pdf', name: 'huge.pdf', type: 'file', size: PDF_LIMIT + 1 });

  assert.deepEqual(reads, [], 'the cap is enforced before any SFTP read');
  assert.equal(node('pdf-view').hidden, false);
  assert.equal(node('pdf-stage').hidden, true);
  assert.equal(node('pdf-state').hidden, false);
  const state = node('pdf-state').textContent;
  assert.match(state, /pdf\.tooLarge/);
  assert.match(state, /huge\.pdf/);
  assert.match(state, new RegExp(`${PDF_LIMIT} B`));
  assert.match(state, /pdf\.downloadHint/);
  assert.equal(node('pdf-prev').disabled, true);
  assert.equal(node('pdf-next').disabled, true);
  node('pdf-download').onclick();
  assert.deepEqual(plain(downloads), [{
    __target: 'conn-a', path: '/home/huge.pdf', name: 'huge.pdf', type: 'file',
  }]);
});

test('pdf read failures and ETOOLARGE map to stable error states', async () => {
  const first = filesSandbox();
  first.api.fs.read = async () => {
    const error = new Error('sftp read failed');
    error.code = 'EIO';
    throw error;
  };
  await first.files.openFile({ path: '/home/lost.pdf', name: 'lost.pdf', type: 'file', size: 10 });
  assert.equal(first.App.state.openFile.pdfError, 'read');
  assert.match(first.node('pdf-state').textContent, /pdf\.readFailed/);
  assert.match(first.node('pdf-state').textContent, /sftp read failed/);
  assert.equal(first.node('pdf-stage').hidden, true);

  const second = filesSandbox();
  second.api.fs.read = async () => {
    const error = new Error('too large');
    error.code = 'ETOOLARGE';
    throw error;
  };
  await second.files.openFile({ path: '/home/big.pdf', name: 'big.pdf', type: 'file', size: 10 });
  assert.equal(second.App.state.openFile.pdfError, 'tooLarge');
  assert.match(second.node('pdf-state').textContent, /pdf\.tooLarge/);
});

test('password-protected and corrupt pdfs show an error instead of hanging', async () => {
  const locked = filesSandbox();
  locked.api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const passwordFixture = pdfFixture({ password: true });
  locked.files.pdfImport = async () => passwordFixture.module;
  preparePdfCanvas(locked.node);
  await locked.files.openFile({ path: '/home/locked.pdf', name: 'locked.pdf', type: 'file', size: 9 });
  assert.equal(locked.App.state.openFile.pdfError, 'password');
  assert.match(locked.node('pdf-state').textContent, /pdf\.password/);
  assert.equal(locked.node('pdf-state').hidden, false);
  assert.equal(locked.node('pdf-stage').hidden, true);

  const broken = filesSandbox();
  broken.api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const brokenFixture = pdfFixture({ fail: new Error('Invalid PDF structure') });
  broken.files.pdfImport = async () => brokenFixture.module;
  preparePdfCanvas(broken.node);
  await broken.files.openFile({ path: '/home/broken.pdf', name: 'broken.pdf', type: 'file', size: 9 });
  assert.equal(broken.App.state.openFile.pdfError, 'invalid');
  assert.match(broken.node('pdf-state').textContent, /pdf\.invalid/);

  const empty = filesSandbox();
  empty.api.fs.read = async () => ({ content: '', size: 0, totalSize: 0 });
  await empty.files.openFile({ path: '/home/empty.pdf', name: 'empty.pdf', type: 'file', size: 0 });
  assert.equal(empty.App.state.openFile.pdfError, 'invalid');
});

test('pdf error states release the previous canvas backing store', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  const fixture = pdfFixture();
  const canvas = preparePdfCanvas(node);
  const readOk = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });

  const openGood = async (name = 'doc.pdf') => {
    files.pdfImport = async () => fixture.module;
    files._pdfModulePromise = null;
    api.fs.read = readOk;
    await files.openFile({ path: `/home/${name}`, name, type: 'file', size: 9 });
    assert.equal(App.state.openFile.pdfError, null, 'the good render has no error');
    assert.equal(canvas.width, 600, 'a normal render keeps its backing store');
    assert.equal(canvas.height, 800);
    assert.equal(canvas.style.width, '600px', 'a normal render keeps its CSS size');
    assert.equal(canvas.style.height, '800px');
  };
  const expectCleared = (label, code) => {
    assert.equal(canvas.width, 0, `${label}: backing-store width is released`);
    assert.equal(canvas.height, 0, `${label}: backing-store height is released`);
    assert.equal(canvas.style.width, '', `${label}: CSS width is cleared`);
    assert.equal(canvas.style.height, '', `${label}: CSS height is cleared`);
    assert.equal(node('pdf-stage').hidden, true, `${label}: the stage is hidden`);
    assert.equal(node('pdf-state').hidden, false, `${label}: the error stays visible`);
    assert.match(node('pdf-state').textContent, new RegExp(`pdf\\.${code}`));
    assert.equal(node('pdf-download').hidden, false, `${label}: download stays offered`);
  };

  await openGood();
  await files.openFile({ path: '/home/huge.pdf', name: 'huge.pdf', type: 'file', size: PDF_LIMIT + 1 });
  assert.equal(App.state.openFile.pdfError, 'tooLarge');
  expectCleared('tooLarge', 'tooLarge');

  await openGood();
  api.fs.read = async () => {
    const error = new Error('read boom');
    error.code = 'EIO';
    throw error;
  };
  await files.openFile({ path: '/home/lost.pdf', name: 'lost.pdf', type: 'file', size: 10 });
  assert.equal(App.state.openFile.pdfError, 'read');
  expectCleared('read', 'readFailed');

  await openGood();
  api.fs.read = async () => ({ content: '', size: 0, totalSize: 0 });
  await files.openFile({ path: '/home/empty.pdf', name: 'empty.pdf', type: 'file', size: 0 });
  assert.equal(App.state.openFile.pdfError, 'invalid');
  expectCleared('invalid', 'invalid');

  await openGood();
  const passwordFixture = pdfFixture({ password: true });
  files.pdfImport = async () => passwordFixture.module;
  files._pdfModulePromise = null;
  api.fs.read = readOk;
  await files.openFile({ path: '/home/locked.pdf', name: 'locked.pdf', type: 'file', size: 9 });
  assert.equal(App.state.openFile.pdfError, 'password');
  expectCleared('password', 'password');

  await openGood();
  files.pdfImport = async () => ({
    GlobalWorkerOptions: {},
    getDocument() {
      return {
        onPassword: null,
        destroy() {},
        promise: Promise.resolve({
          numPages: 1,
          destroy() {},
          getPage() { return Promise.reject(new Error('render boom')); },
        }),
      };
    },
  });
  files._pdfModulePromise = null;
  await files.openFile({ path: '/home/bad.pdf', name: 'bad.pdf', type: 'file', size: 9 });
  assert.equal(App.state.openFile.pdfError, 'render');
  expectCleared('render', 'renderFailed');
  files.closeEditor();
});

test('page navigation and zoom stay inside their boundaries', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  preparePdfCanvas(node);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });

  files.gotoPdfPage(-1);
  assert.equal(App.state.openFile.page, 1, 'the first page cannot go back');
  files.gotoPdfPage(1);
  assert.equal(App.state.openFile.page, 2);
  files.gotoPdfPage(1);
  assert.equal(App.state.openFile.page, 3);
  files.gotoPdfPage(1);
  assert.equal(App.state.openFile.page, 3, 'the last page cannot go forward');
  assert.equal(node('pdf-next').disabled, true);
  assert.deepEqual(fixture.calls.getPages, [1, 2, 3]);

  const fitScale = App.state.openFile.scale;
  assert.equal(fitScale, 1, 'stage 624 minus padding fits a 600pt page at 100%');
  files.zoomPdf(1.25);
  assert.equal(App.state.openFile.scale, 1.25);
  assert.equal(node('pdf-zoom').textContent, '125%');
  for (let i = 0; i < 20; i += 1) files.zoomPdf(0.8);
  assert.equal(App.state.openFile.scale, 0.25, 'zoom-out stops at 25%');
  for (let i = 0; i < 40; i += 1) files.zoomPdf(1.25);
  assert.equal(App.state.openFile.scale, 4, 'zoom-in stops at 400%');
  files.actualPdfSize();
  assert.equal(App.state.openFile.scale, 1);
  files.fitPdfWidth();
  assert.equal(App.state.openFile.scale, 1);
  assert.equal(App.state.openFile.pdfFitWidth, true);
});

test('closing or switching files destroys the pdf document and clears the canvas', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  sandbox.window.devicePixelRatio = 2;
  const canvas = preparePdfCanvas(node);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  assert.equal(canvas.width, 1200);

  files.closeEditor();
  assert.equal(App.state.openFile, null);
  assert.equal(node('pdf-view').hidden, true);
  assert.equal(canvas.width, 0);
  assert.equal(canvas.style.width, '');
  assert.ok(fixture.calls.taskDestroys >= 1, 'the loading task is destroyed');

  api.fs.read = async () => ({ content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6, truncated: false });
  await files.openFile({ path: '/home/note.txt', name: 'note.txt', type: 'file', size: 6 });
  assert.equal(node('pdf-view').hidden, true);
  assert.equal(node('editor-wrap').hidden, false);
  assert.equal(App.state.openFile.isPdf, undefined);
});

test('a stale pdf read never paints over a newer document', async () => {
  const { files, App, api, node } = filesSandbox();
  let resolveRead;
  api.fs.read = () => new Promise((resolve) => { resolveRead = resolve; });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  preparePdfCanvas(node);

  const pending = files.openFile({ path: '/home/slow.pdf', name: 'slow.pdf', type: 'file', size: 9 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  api.fs.read = async () => ({ content: b64('fresh\n'), size: 6, totalSize: 6, bytes: 6, truncated: false });
  await files.openFile({ path: '/home/fresh.txt', name: 'fresh.txt', type: 'file', size: 6 });
  resolveRead({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  await pending;

  assert.equal(App.state.openFile.path, '/home/fresh.txt', 'the stale PDF read is dropped');
  assert.equal(node('pdf-view').hidden, true);
  assert.equal(node('pdf-stage').hidden, true);
  assert.equal(fixture.calls.getPages.length, 0, 'no pdf.js work survives the switch');
});

test('a pdf opened while files is hidden defers painting and repaints on show', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture({ pageWidth: 1000, pageHeight: 1200 });
  files.pdfImport = async () => fixture.module;
  const canvas = preparePdfCanvas(node);
  node('pdf-stage').clientWidth = 0;
  const raf = fakeRafSandbox(sandbox);

  await files.openFile({ path: '/home/wide.pdf', name: 'wide.pdf', type: 'file', size: 9 });

  const f = App.state.openFile;
  assert.equal(f.totalPages, 3);
  assert.equal(node('pdf-state').hidden, true, 'a hidden stage is not an error');
  assert.equal(f.scale, 1, 'the 25% fit floor is never written for a 0-width stage');
  assert.equal(fixture.calls.getPages.length, 0, 'no page is even fetched while hidden');
  assert.ok(!(canvas.width > 0), 'the blank backing store stays released');
  assert.equal(files._pdf.paintInterrupted, true);

  node('pdf-stage').clientWidth = 624;
  files.onViewShown();
  assert.equal(raf.count(), 1, 'show schedules exactly one paint frame');
  raf.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(fixture.calls.getPages[0], 1);
  assert.equal(f.scale, 0.6, 'fit is recomputed from the settled stage width');
  assert.equal(canvas.width, 600);
  assert.equal(canvas.style.width, '600px');
  assert.equal(files._pdf.paintInterrupted, false, 'a completed paint clears the flag');
});

test('hiding files mid-paint repaints the same page when it returns', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  preparePdfCanvas(node);
  const raf = fakeRafSandbox(sandbox);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  files.gotoPdfPage(1);
  files.zoomPdf(1.25);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(App.state.openFile.page, 2);
  assert.equal(App.state.openFile.scale, 1.25);
  const renders = fixture.calls.renders.length;

  let cancelled = 0;
  files._pdf.renderTask = { cancel() { cancelled += 1; } };
  files.onViewHidden();
  assert.equal(cancelled, 1, 'the in-flight paint is cancelled');
  assert.equal(files._pdf.paintInterrupted, true, 'a cancelled paint leaves a hole');

  files.onViewShown();
  raf.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(App.state.openFile.page, 2, 'the reader page is kept');
  assert.equal(App.state.openFile.scale, 1.25, 'a manual zoom keeps its scale');
  assert.equal(fixture.calls.renders.length, renders + 1, 'the interrupted page repaints');
  assert.equal(fixture.calls.renders.at(-1).viewport.width, 750);
  assert.equal(files._pdf.paintInterrupted, false);
});

test('returning to files keeps a manual zoom and refreshes fit width', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  const canvas = preparePdfCanvas(node);
  const raf = fakeRafSandbox(sandbox);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });

  files.zoomPdf(1.25);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const f = App.state.openFile;
  assert.equal(f.scale, 1.25);
  assert.equal(f.pdfFitWidth, false);
  const manualRenders = fixture.calls.renders.length;
  node('pdf-stage').clientWidth = 300;
  files.onViewShown();
  assert.equal(raf.count(), 0, 'a manual zoom is not redrawn just because the tab returned');
  assert.equal(f.scale, 1.25);
  assert.equal(canvas.style.width, '750px');

  files.fitPdfWidth();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.scale, 0.46, 'fit uses the narrow stage it was switched on under');
  assert.equal(fixture.calls.renders.length, manualRenders + 1);

  node('pdf-stage').clientWidth = 624;
  files.onViewShown();
  raf.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.scale, 1, 'fit is recomputed against the restored width');
  assert.equal(canvas.style.width, '600px');
  assert.equal(fixture.calls.renders.length, manualRenders + 2);
});

test('closing or switching files cancels a pending pdf repaint', async () => {
  const { files, App, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  const canvas = preparePdfCanvas(node);
  const raf = fakeRafSandbox(sandbox);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  const renders = fixture.calls.renders.length;

  files.onViewShown();
  assert.equal(raf.count(), 1);
  files.closeEditor();
  raf.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(App.state.openFile, null);
  assert.equal(fixture.calls.renders.length, renders, 'a closed document never repaints');
  assert.equal(canvas.width, 0);

  api.fs.read = async () => ({ content: b64('hello\n'), size: 6, totalSize: 6, bytes: 6, truncated: false });
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  files.onViewShown();
  assert.equal(raf.count(), 1);
  await files.openFile({ path: '/home/note.txt', name: 'note.txt', type: 'file', size: 6 });
  raf.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(App.state.openFile.path, '/home/note.txt');
  assert.equal(node('pdf-view').hidden, true, 'the stale frame never reopens the panel');
});

test('reopening the same pdf keeps page and zoom without a second read and retries errors', async () => {
  const { files, App, api, node } = filesSandbox();
  let reads = 0;
  api.fs.read = async () => {
    reads += 1;
    return { content: 'JVBERi0xLjc=', size: 9, totalSize: 9 };
  };
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  preparePdfCanvas(node);
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  files.gotoPdfPage(1);
  files.zoomPdf(1.25);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const first = App.state.openFile;
  assert.equal(first.page, 2);
  assert.equal(first.scale, 1.25);
  const renders = fixture.calls.renders.length;

  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  assert.equal(reads, 1, 'a loaded pdf is not read twice');
  assert.equal(App.state.openFile, first, 'the document object and its state survive');
  assert.equal(first.page, 2);
  assert.equal(first.scale, 1.25);
  assert.equal(fixture.calls.renders.length, renders, 'no repaint either');

  // An error state stays retryable: the same row must re-read and reload.
  api.fs.read = async () => {
    const error = new Error('read boom');
    error.code = 'EIO';
    throw error;
  };
  await files.openFile({ path: '/home/lost.pdf', name: 'lost.pdf', type: 'file', size: 10 });
  const failed = App.state.openFile;
  assert.equal(failed.pdfError, 'read');
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  await files.openFile({ path: '/home/lost.pdf', name: 'lost.pdf', type: 'file', size: 10 });
  assert.notEqual(App.state.openFile, failed, 'the retry builds a fresh document');
  assert.equal(App.state.openFile.pdfError, null);
  assert.equal(App.state.openFile.page, 1);

  files.closeEditor();
  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  assert.equal(App.state.openFile.page, 1, 'closing and reopening starts at page 1');
  assert.equal(App.state.openFile.pdfFitWidth, true);
});

test('a superseded page render never resizes or repaints the canvas', async () => {
  const { files, App, api, node } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const rendered = [];
  const held = [];
  const makePage = (page) => ({
    getViewport({ scale }) {
      return { width: (page === 1 ? 100 : 300) * scale, height: 500 * scale };
    },
    render() {
      rendered.push(page);
      return { cancel() {}, promise: Promise.resolve() };
    },
  });
  files.pdfImport = async () => ({
    GlobalWorkerOptions: {},
    getDocument() {
      return {
        onPassword: null,
        destroy() {},
        promise: Promise.resolve({
          numPages: 2,
          destroy() {},
          getPage(page) {
            if (page === 2) {
              return new Promise((resolve) => { held.push(() => resolve(makePage(page))); });
            }
            return Promise.resolve(makePage(page));
          },
        }),
      };
    },
  });
  const canvas = preparePdfCanvas(node);
  await files.openFile({ path: '/home/two.pdf', name: 'two.pdf', type: 'file', size: 9 });
  assert.equal(canvas.width, 400, 'page 1 fits the stage at the 4x ceiling');

  files.gotoPdfPage(1);
  assert.equal(App.state.openFile.page, 2, 'the page request is pending');
  files.gotoPdfPage(-1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(canvas.width, 400, 'page 1 is painted again');

  held.forEach((release) => release());
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(canvas.width, 400, 'the stale page-2 chain never resizes the canvas');
  assert.equal(App.state.openFile.scale, 4, 'the stale chain never overwrites the scale');
  assert.equal(rendered.includes(2), false, 'page 2 never reaches render');
});

test('pdf canvas size uses a constructed stylesheet instead of a style attribute', async () => {
  const { files, api, node, sandbox } = filesSandbox();
  api.fs.read = async () => ({ content: 'JVBERi0xLjc=', size: 9, totalSize: 9 });
  const fixture = pdfFixture();
  files.pdfImport = async () => fixture.module;
  const canvas = preparePdfCanvas(node);
  class FakeStyleSheet {
    constructor() { this.rules = []; }
    replaceSync(text) { this.rules = [text]; }
  }
  sandbox.CSSStyleSheet = FakeStyleSheet;
  sandbox.document.adoptedStyleSheets = [];

  await files.openFile({ path: '/home/doc.pdf', name: 'doc.pdf', type: 'file', size: 9 });
  const adopted = sandbox.document.adoptedStyleSheets;
  assert.equal(adopted.length, 1, 'one constructed sheet is adopted');
  assert.ok(adopted[0] instanceof FakeStyleSheet);
  assert.match(adopted[0].rules[0], /#pdf-canvas \{ width: 600px; height: 800px; \}/);
  assert.equal(canvas.width, 600);
  assert.equal(canvas.style.width, undefined, 'the element never gains an inline size');

  files.closeEditor();
  assert.match(adopted[0].rules[0], /#pdf-canvas \{ width: 0; height: 0; \}/);
  assert.equal(sandbox.document.adoptedStyleSheets.length, 1, 'the sheet is reused, not re-adopted');
});
