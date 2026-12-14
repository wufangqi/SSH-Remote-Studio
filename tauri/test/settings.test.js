'use strict';
// P0.2 renderer check for the Settings dialog's "allow this machine as an
// execution host" switch. The real module runs in a vm context against a small
// DOM shim: `settings.localHost` must be persisted, the shared
// App.state.localHostEnabled flag must follow the store (it is what the
// runtimes page and the dispatch form read), the runtimes page must be asked to
// repaint, and a refused write must put the switch back with a toast instead of
// claiming a value that was never saved.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

function createNode(id = '') {
  return {
    id,
    hidden: false,
    disabled: false,
    focused: false,
    attrs: {},
    listeners: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
    getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; },
    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
    click() {
      for (const handler of [...(this.listeners.click || [])]) handler({});
    },
    focus() { this.focused = true; },
  };
}

const NODE_IDS = [
  'settings-dialog', 'settings-scrim', 'settings-close', 'app-menu', 'app-menu-btn',
  'menu-settings', 'svc-card', 'svc-state', 'svc-owner', 'svc-address', 'svc-pid',
  'svc-auto', 'svc-mcp', 'svc-mcp-copy', 'svc-action', 'svc-action-box',
  'svc-action-title', 'svc-action-desc', 'svc-confirm', 'svc-confirm-cancel',
  'svc-confirm-stop', 'svc-error', 'local-host',
];

function createSettings(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  for (const id of NODE_IDS) node(id);

  const stored = new Map(Object.entries(options.settings || {}));
  const writes = [];
  const toasts = [];
  let refreshes = 0;

  const api = {
    agentService: { status: async () => ({ state: 'stopped', pid: null, autoStart: true }) },
    settings: {
      get: async (key, fallback) => {
        if (options.readError) throw new Error(String(options.readError));
        return stored.has(key) ? stored.get(key) : fallback;
      },
      set: async (key, value) => {
        if (options.writeError) throw new Error(String(options.writeError));
        writes.push([key, value]);
        stored.set(key, value);
        return value;
      },
    },
  };

  const documentStub = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    documentElement: { dataset: {}, lang: '' },
    body: { classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
    getElementById: (id) => node(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => createNode(),
  };

  const App = {
    state: { localHostEnabled: options.localHost === true },
    errMsg: (error) => String((error && error.message) || error || ''),
    toast: (message, extra = {}) => { toasts.push({ message, ...extra }); },
    runtimes: { refresh: () => { refreshes += 1; } },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    document: documentStub,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    App,
    api,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  vm.runInContext("setLang('en')", sandbox);
  vm.runInContext(read('settings.js'), sandbox, { filename: 'settings.js' });

  return {
    settings: sandbox.App.settings,
    App,
    api,
    node,
    writes,
    toasts,
    stored,
    refreshes: () => refreshes,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('opening Settings starts the local-host switch from the store, off by default', async () => {
  const fresh = createSettings();
  fresh.settings.open();
  await flush();
  assert.equal(fresh.node('local-host').getAttribute('aria-checked'), 'false');
  assert.equal(fresh.App.state.localHostEnabled, false);

  const enabled = createSettings({ settings: { localHost: true } });
  enabled.settings.open();
  await flush();
  assert.equal(enabled.node('local-host').getAttribute('aria-checked'), 'true');
  assert.equal(enabled.App.state.localHostEnabled, true);

  // A read failure keeps the documented default instead of guessing.
  const broken = createSettings({ readError: 'store unavailable' });
  broken.settings.open();
  await flush();
  assert.equal(broken.node('local-host').getAttribute('aria-checked'), 'false');
  assert.equal(broken.App.state.localHostEnabled, false);
});

test('the switch persists localHost, updates App.state and repaints the runtimes page', async () => {
  const r = createSettings();
  r.settings.open();
  await flush();

  r.node('local-host').click();
  await flush();
  assert.deepEqual(r.writes, [['localHost', true]]);
  assert.equal(r.App.state.localHostEnabled, true);
  assert.equal(r.node('local-host').getAttribute('aria-checked'), 'true');
  assert.equal(r.refreshes(), 1, 'the host list is rebuilt without reopening the page');

  r.node('local-host').click();
  await flush();
  assert.deepEqual(r.writes, [['localHost', true], ['localHost', false]]);
  assert.equal(r.App.state.localHostEnabled, false);
  assert.equal(r.node('local-host').getAttribute('aria-checked'), 'false');
  assert.equal(r.refreshes(), 2);
});

test('a refused write rolls the switch back, keeps the state and reports the error', async () => {
  const r = createSettings({
    settings: { localHost: true },
    writeError: 'settings store is read-only',
  });
  r.settings.open();
  await flush();
  assert.equal(r.node('local-host').getAttribute('aria-checked'), 'true');

  r.node('local-host').click();
  await flush();
  assert.equal(r.node('local-host').getAttribute('aria-checked'), 'true', 'the switch goes back');
  assert.equal(r.App.state.localHostEnabled, true, 'the page never sees a value that was not saved');
  assert.equal(r.refreshes(), 0);
  assert.equal(r.toasts.length, 1);
  assert.equal(r.toasts[0].type, 'error');
  assert.match(r.toasts[0].message, /read-only/);
});
