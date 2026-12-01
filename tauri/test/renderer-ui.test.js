'use strict';
// Focused renderer checks for behaviour the Tauri smoke bin cannot reach: the
// pending-B2 toolbar titles across language switches, the manual reconnect
// banner (the bridge emits no reconnect event) and sidebar recovery after the
// server drops the active session. The real i18n/app/connections sources run
// in a vm context against a minimal DOM shim; no dependencies are installed.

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

test('pending-B2 toolbar titles follow the current language without duplicating the hint', async () => {
  const r = createRenderer();
  const upload = r.node('btn-upload');

  await r.App.setLang('en');
  assert.equal(upload.title, `${r.text('files.upload.title')} · ${r.text('pending.b2')}`);
  assert.match(upload.title, /Upload a file to the current directory/);

  await r.App.setLang('zh');
  assert.equal(upload.title, `${r.text('files.upload.title')} · ${r.text('pending.b2')}`);
  assert.match(upload.title, /上传文件到当前目录/);

  await r.App.setLang('en');
  assert.equal(upload.title, `${r.text('files.upload.title')} · ${r.text('pending.b2')}`);

  for (const [id] of TITLED_BUTTONS) {
    const button = r.node(id);
    const base = r.text(button.dataset.i18nTitle);
    assert.equal(button.title, `${base} · ${r.text('pending.b2')}`, id);
    assert.equal((button.title.match(/B2/g) || []).length, 1, id);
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