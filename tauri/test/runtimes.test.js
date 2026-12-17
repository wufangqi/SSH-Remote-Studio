'use strict';
// P0 renderer checks for the Runtimes page (runtimes.js, the former Agents
// page): the real module runs in a vm context against a minimal DOM shim and
// the real i18n dictionaries. No jsdom, no backend, no network; the inventory
// and both probes are api stubs and the terminal is a read-only cwd stub.
//
// Covered here: the backend inventory (descriptors and builtins), the 30-minute
// probe cache, the row sources (built-in / detected / custom / local), the
// custom-runtime editor, the dispatch dialog and its "follow the terminal
// directory" switch, and the IPC argument names the bridge hands to the
// backend.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

// vm objects carry the sandbox realm's prototypes; compare their data only.
const plain = (value) => JSON.parse(JSON.stringify(value));

const hasClass = (node, className) => String((node && node.className) || '').split(/\s+/).includes(className);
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
// The property panel is a list of label/value rows; compare them as pairs.
const propPairs = (body) => within(body, 'rt-prop')
  .map((item) => [item.children[0].textContent, item.children[1].textContent]);

function createNode(id = '') {
  const classes = new Set();
  let html = '';
  const node = {
    id,
    nodeType: 1,
    title: '',
    textContent: '',
    className: '',
    tagName: '',
    hidden: false,
    disabled: false,
    checked: false,
    readOnly: false,
    value: '',
    dataset: {},
    children: [],
    listeners: {},
    attrs: {},
    classList: {
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
    setAttribute(key, value) { this.attrs[key] = String(value); },
    focus() { this.focused = true; },
    append(...nodes) {
      for (const child of nodes) {
        if (child === null || child === undefined) continue;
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
  };
  Object.defineProperty(node, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = String(value);
      if (html === '') node.children = [];
    },
  });
  return node;
}

const NODE_IDS = [
  'view-agents', 'rt-hosts', 'rt-sub', 'rt-daemon', 'rt-daemon-meta', 'rt-stat-total',
  'rt-stat-dispatch', 'rt-stat-running', 'rt-stat-models', 'rt-notice', 'rt-status', 'rt-error',
  'rt-rows', 'rt-empty', 'rt-empty-text', 'rt-props', 'rt-props-title', 'rt-props-body',
  'rt-props-actions', 'rt-props-close', 'rt-refresh', 'rt-add', 'rt-scrim',
  'rt-add-dialog', 'rt-add-title', 'rt-name', 'rt-kind', 'rt-command', 'rt-args',
  'rt-cwd', 'rt-timeout', 'rt-add-error', 'rt-add-close', 'rt-add-cancel',
  'rt-add-save',
  'rt-profiles', 'rt-profiles-count', 'rt-profiles-list', 'rt-profiles-empty',
  'rt-profiles-empty-text', 'rt-profiles-empty-add',
  'rt-profiles-error', 'rt-profile-add',
  'rt-nav-agents', 'rt-nav-agents-count', 'rt-nav-recent', 'rt-nav-recent-count',
  'rt-nav-runtimes', 'rt-nav-runtimes-count', 'rt-nav-tasks', 'rt-nav-tasks-count',
  'rt-panel-agents', 'rt-panel-recent', 'rt-panel-runtimes', 'rt-panel-tasks',
  'rt-agent-search', 'rt-agents-refresh', 'rt-model-hosts', 'rt-model-probe',
  'rt-recent-count', 'rt-recent-search', 'rt-recent-list', 'rt-recent-empty', 'rt-recent-empty-text',
  'rt-runtime-search',
  'rt-tasks-total', 'rt-tasks-running', 'rt-tasks-succeeded', 'rt-tasks-failed',
  'rt-tasks-list', 'rt-tasks-empty',
  'profile-dialog', 'profile-title', 'profile-name', 'profile-description',
  'profile-agent', 'profile-model', 'profile-cwd', 'profile-timeout',
  'profile-model-combo', 'profile-model-toggle', 'profile-model-menu',
  'profile-model-filter', 'profile-model-options', 'profile-model-status',
  'profile-model-refresh', 'profile-model-manual', 'profile-model-hint',
  'profile-sandbox', 'profile-shell', 'profile-shell-field',
  'profile-custom-command', 'profile-custom-field', 'profile-instructions',
  'profile-instructions-count', 'profile-error', 'profile-close',
  'profile-cancel', 'profile-save',
  'dispatch-dialog', 'dispatch-close', 'dispatch-runtime', 'agents-form',
  'agents-profile', 'agents-profile-hint',
  'agents-host', 'agents-no-host', 'agents-agent', 'agents-prompt',
  'agents-delegates-field', 'agents-delegates-list', 'agents-delegates-empty',
  'agents-delegates-hint',
  'agents-prompt-count', 'agents-cwd', 'agents-model', 'agents-timeout',
  'agents-model-combo', 'agents-model-toggle', 'agents-model-menu',
  'agents-model-filter', 'agents-model-options', 'agents-model-status',
  'agents-model-refresh', 'agents-model-manual', 'agents-model-hint',
  'agents-sandbox', 'agents-shell', 'agents-custom-command', 'agents-sandbox-field',
  'agents-shell-field', 'agents-custom-field', 'agents-form-error',
  'agents-form-status', 'agents-start', 'agents-start-label', 'agents-clear',
  'agents-new-conn', 'chk-dispatch-follow', 'dispatch-follow-state',
];

const STORAGE_VERSION = 1;

const CACHE_KEY = 'srs.runtimes.cache.v1';

// The backend descriptor table (`agent_runtimes_inventory`), shortened to the
// four ids every test predicts: two builtins, one dispatchable non-builtin and
// one detection-only CLI.
const descriptor = (id, name, extra) => ({
  id,
  name,
  command: id,
  family: id === 'cursor-agent' ? 'cursor' : id,
  source: 'builtin',
  dispatchable: true,
  structured: true,
  capabilities: ['detect', 'dispatch', 'structured'],
  minVersion: null,
  envPrefix: 'SRS_' + id.toUpperCase().replace(/-/g, '_') + '_',
  ...extra,
});

const DEFAULT_INVENTORY = {
  builtins: [
    { kind: 'codex', name: 'Codex', command: 'codex' },
    { kind: 'pi', name: 'Pi', command: 'pi' },
  ],
  runtimes: [
    descriptor('codex', 'Codex', {}),
    descriptor('pi', 'Pi', {}),
    descriptor('claude', 'Claude', {}),
    descriptor('gemini', 'Gemini', {
      dispatchable: false,
      structured: false,
      capabilities: ['detect'],
    }),
  ],
};

// An entry as the backend answers it: `cmd`/`path`/`version` plus the pass that
// found it (`path`, `loginShell` or `local`).
const probeEntry = (cmd, bin, version, source) => ({ cmd, path: bin, version, source });

const codexEntry = probeEntry('codex', '/usr/local/bin/codex', 'codex 0.21.0', 'path');
const piEntry = probeEntry('pi', '/usr/local/bin/pi', 'pi 1.4.2', 'path');

// A fresh probe cache keyed by host, as `srs.runtimes.cache.v1` stores it.
const cacheStorage = (hosts) => ({
  [CACHE_KEY]: JSON.stringify({
    version: STORAGE_VERSION,
    hosts: Object.fromEntries(Object.entries(hosts).map(([hostId, entries]) => [
      hostId,
      { at: Date.now(), entries },
    ])),
  }),
});

const MODELS_KEY = 'srs.runtime-models.cache.v1';
// The persisted model cache: `{version: 1, hosts: {[hostId]: {[agent]:
// {at, models}}}}`.
const modelCacheStorage = (hosts) => ({
  [MODELS_KEY]: JSON.stringify({ version: 1, hosts }),
});
const modelCacheRecord = (at, models) => ({ at, models });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const clickEvent = { stopPropagation() {} };

// A read-only terminal cwd stub matching terminal.js (cwdStateFor /
// requestCwd / onCwdChange). `ref.state` is what every call reports.
function createTerminal(state) {
  const ref = { state: state || { ok: false, cwd: null, reason: 'noTerminal' } };
  const listeners = [];
  return {
    ref,
    listeners,
    cwdStateFor: () => ref.state,
    requestCwd: async () => ref.state,
    onCwdChange(callback) {
      listeners.push(callback);
      return () => {
        const index = listeners.indexOf(callback);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function createRenderer(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  for (const id of NODE_IDS) node(id);
  // The page is the visible tab unless a test says otherwise.
  node('view-agents').hidden = options.pageHidden === true;

  const created = [];
  const makeEl = (tag, attrs = {}, ...children) => {
    const element = createNode();
    element.tagName = String(tag || '').toUpperCase();
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null) continue;
      if (key === 'class') element.className = value;
      else if (key.startsWith('on') && typeof value === 'function') element.listeners[key.slice(2)] = [value];
      else element[key] = value;
    }
    element.append(...children.flat());
    created.push(element);
    return element;
  };

  const documentListeners = {};
  const documentListenerOptions = {};
  const documentStub = {
    hidden: false,
    documentElement: { dataset: {}, lang: '' },
    body: { classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
    getElementById: (id) => node(id),
    querySelector: (selector) => (selector.startsWith('#') ? node(selector.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener(type, handler, options) {
      (documentListeners[type] = documentListeners[type] || []).push(handler);
      (documentListenerOptions[type] = documentListenerOptions[type] || []).push(options);
    },
    createElement: (tag) => makeEl(tag),
    createElementNS: (tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };

  const calls = {
    save: [],
    remove: [],
    start: [],
    openTask: [],
    refresh: 0,
    toast: [],
    inventory: 0,
    probe: [],
    probeLocal: 0,
    profileList: 0,
    profileSave: [],
    profileRemove: [],
    models: [],
  };
  let listResult = options.custom || [];
  // `profiles` may be a plain list or a `ProfileList` answer (`profiles` +
  // `error`), which is what a corrupt `agent-profiles.json` returns.
  let profileResult = options.profiles || [];
  let modelResponder = options.models || null;
  if (typeof options.models === 'object' && options.models !== null) {
    // A map keyed by `hostId|agent` makes fixed model lists easy to declare.
    const map = options.models;
    modelResponder = async (hostId, agent) => map[hostId + '|' + agent]
      || { hostId, agent, models: [] };
  }
  let modelsError = options.modelsError || null;
  let releaseProfileList = null;
  const inventoryPayload = options.inventory === undefined ? DEFAULT_INVENTORY : options.inventory;
  let probeEntries = options.probeEntries || [];
  let localProbeEntries = options.localProbeEntries || [];
  let probeError = options.probeError || null;

  const api = {
    runtimes: {
      list: async () => (Array.isArray(listResult)
        ? listResult.map((record) => ({ ...record }))
        : { ...listResult }),
      inventory: async () => {
        calls.inventory += 1;
        if (options.inventoryError) throw new Error(options.inventoryError);
        return JSON.parse(JSON.stringify(inventoryPayload));
      },
      // A remote probe answers `{hostId, entries}`; `probeArray` covers the
      // array form the page also accepts.
      probe: async (hostId) => {
        calls.probe.push(String(hostId));
        if (probeError) throw new Error(probeError);
        const entries = JSON.parse(JSON.stringify(probeEntries));
        return options.probeArray === true ? entries : { hostId: String(hostId), entries };
      },
      probeLocal: async () => {
        calls.probeLocal += 1;
        if (probeError) throw new Error(probeError);
        return { hostId: 'local', entries: JSON.parse(JSON.stringify(localProbeEntries)) };
      },
      models: async (hostId, agent) => {
        calls.models.push([String(hostId), String(agent)]);
        if (modelsError) throw new Error(modelsError);
        if (modelResponder) {
          const answer = await modelResponder(String(hostId), String(agent));
          return JSON.parse(JSON.stringify(answer));
        }
        return { hostId: String(hostId), agent: String(agent), models: [] };
      },
      save: async (runtime) => {
        calls.save.push(JSON.parse(JSON.stringify(runtime)));
        return { ...runtime, id: runtime.id || 'rt-new' };
      },
      remove: async (id) => { calls.remove.push(id); return true; },
    },
    // <data>/agent-profiles.json through the three `agent_profile_*` commands.
    profiles: {
      list: async () => {
        calls.profileList += 1;
        // Snapshot at call time: a deferred first reply carries the list as it
        // was before the save, which is exactly what must not overwrite it.
        const snapshot = JSON.parse(JSON.stringify(profileResult));
        if (options.deferFirstProfileList && calls.profileList === 1) {
          await new Promise((resolve) => { releaseProfileList = resolve; });
        }
        if (options.profilesError) throw new Error(options.profilesError);
        return snapshot;
      },
      save: async (profile) => {
        calls.profileSave.push(JSON.parse(JSON.stringify(profile)));
        if (options.profileSaveError) throw new Error(options.profileSaveError);
        const stored = { ...profile, id: profile.id || 'ap-new', revision: 1 };
        if (Array.isArray(profileResult)) {
          const index = profileResult.findIndex((item) => item && item.id === stored.id);
          if (index >= 0) profileResult[index] = stored;
          else profileResult = [...profileResult, stored];
        }
        return stored;
      },
      remove: async (id) => {
        calls.profileRemove.push(String(id));
        if (options.profileRemoveError) throw new Error(options.profileRemoveError);
        return true;
      },
    },
    agents: {
      start: async (request) => {
        calls.start.push(JSON.parse(JSON.stringify(request)));
        return { id: 'task-1' };
      },
    },
    agentService: { status: async () => ({ state: 'stopped', pid: null }) },
  };

  const connections = (options.connections || [
    { id: 'conn-1', name: 'Prod', username: 'deploy', host: 'prod.example' },
    { id: 'conn-2', username: 'ops', host: 'ops.example' },
  ]).map((connection) => ({ ...connection }));
  const sessions = options.sessions === undefined ? { 'conn-1': { state: 'connected' } } : options.sessions;

  // The file page's own follow switch must stay untouched by this dialog.
  let filesTouched = 0;
  const files = {};
  Object.defineProperty(files, 'followTerminal', {
    get() { filesTouched += 1; return false; },
    set() { filesTouched += 1; },
  });

  const App = {
    state: {
      connections,
      sessions,
      activeId: options.activeId === undefined ? 'conn-1' : options.activeId,
      localActive: options.localActive === true,
      // P0.2: the local machine is a dispatch host only after the Settings
      // opt-in; the page reads this one shared flag.
      localHostEnabled: options.localHost === true,
    },
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    connections: { refresh: async () => {} },
    tasks: {
      taskSnapshot: () => (options.tasks || []),
      relativeTime: (ms) => 'T' + ms,
      refresh: async () => { calls.refresh += 1; },
      openTask: async (id) => { calls.openTask.push(id); return true; },
    },
    toast: (message, opts) => { calls.toast.push([message, opts]); },
    confirm: async () => (typeof options.confirm === 'function' ? options.confirm() : options.confirm !== false),
    files,
  };
  const terminal = options.terminal === undefined ? createTerminal() : options.terminal;
  if (terminal !== null) App.terminal = terminal;

  const storage = new Map(Object.entries(options.storage || {}));
  const localStorageStub = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };

  const windowListeners = {};
  const windowListenerOptions = {};
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener(type, handler, options) {
      (windowListeners[type] = windowListeners[type] || []).push(handler);
      (windowListenerOptions[type] = windowListenerOptions[type] || []).push(options);
    },
    document: documentStub,
    localStorage: localStorageStub,
    App,
    api,
    fmtTime: (ms) => 'T' + ms,
    $: (selector) => documentStub.querySelector(selector),
    el: makeEl,
    icon: () => createNode(),
    TextEncoder,
  };
  if (typeof options.requestAnimationFrame === 'function') {
    sandbox.requestAnimationFrame = options.requestAnimationFrame;
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  vm.runInContext("setLang('en')", sandbox);
  vm.runInContext(read('runtimes.js'), sandbox, { filename: 'runtimes.js' });
  // Opening the page (onShow) is what loads the inventory; the tests load it
  // once here and await `ready` wherever a assertion depends on it.
  const ready = sandbox.App.runtimes.loadInventory();

  return {
    runtimes: sandbox.App.runtimes,
    App,
    api,
    ready,
    node,
    created,
    calls,
    storage,
    localStorage: localStorageStub,
    terminal,
    documentStub,
    documentListeners,
    documentListenerOptions,
    window: sandbox,
    windowListeners,
    windowListenerOptions,
    t: (key, params) => sandbox.t(key, params),
    filesTouched: () => filesTouched,
    setProbeEntries(next) { probeEntries = next; },
    setLocalProbeEntries(next) { localProbeEntries = next; },
    setProbeError(message) { probeError = message; },
    setModelsResponder(fn) { modelResponder = fn; modelsError = null; },
    setModelsError(message) { modelsError = message; },
    setCustom(records) { listResult = records; },
    setProfiles(next) { profileResult = next; },
    releaseProfileList() {
      if (releaseProfileList) {
        const release = releaseProfileList;
        releaseProfileList = null;
        release();
      }
    },
  };
}

const hostRows = (runtimes, hostId) => runtimes.rows(hostId);

test('index markup, styles, locales and the welcome card describe the runtimes page', () => {
  const html = read('index.html');
  assert.equal(html.includes('src="agents.js"'), false, 'the old Agents page is gone');
  assert.match(html, /<section id="view-agents" class="view" hidden>/);
  assert.ok(html.indexOf('id="view-agents"') > html.indexOf('id="workspace"'));
  for (const id of ['rt-hosts', 'rt-rows', 'rt-props', 'rt-add-dialog', 'dispatch-dialog',
    'chk-dispatch-follow', 'dispatch-follow-state', 'agents-cwd', 'agents-start',
    'rt-profiles', 'rt-profiles-list', 'rt-profiles-empty', 'rt-profiles-error',
    'rt-profile-add', 'profile-dialog', 'profile-save', 'agents-profile',
    'agents-profile-hint', 'agents-delegates-field', 'agents-delegates-list',
    'agents-delegates-empty', 'agents-delegates-hint',
    'rt-nav-agents', 'rt-nav-recent', 'rt-nav-runtimes', 'rt-nav-tasks',
    'rt-panel-agents', 'rt-panel-recent', 'rt-panel-runtimes', 'rt-panel-tasks',
    'rt-model-hosts', 'rt-model-probe', 'rt-agent-search', 'rt-recent-search',
    'rt-runtime-search', 'rt-profiles-list', 'rt-recent-list', 'rt-tasks-list',
    'rt-stat-models', 'profile-model-toggle', 'profile-model-menu',
    'profile-model-filter', 'profile-model-options', 'profile-model-status',
    'profile-model-refresh', 'profile-model-manual', 'profile-model-hint',
    'agents-model-toggle', 'agents-model-menu', 'agents-model-filter',
    'agents-model-options', 'agents-model-status', 'agents-model-refresh',
    'agents-model-manual', 'agents-model-hint']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // The management page is a subnav plus four panels; the agent table lives
  // inside the agents panel and the runtime table inside the runtimes panel.
  const bodyStart = html.indexOf('id="runtimes-body"');
  const agentsPanel = html.indexOf('id="rt-panel-agents"');
  const runtimesPanel = html.indexOf('id="rt-panel-runtimes"');
  assert.ok(bodyStart > 0 && agentsPanel > bodyStart && runtimesPanel > agentsPanel);
  assert.ok(html.indexOf('id="rt-profiles"') > agentsPanel);
  assert.ok(html.indexOf('id="rt-profiles"') < html.indexOf('id="rt-panel-recent"'));
  assert.ok(html.indexOf('id="rt-hosts"') > runtimesPanel);
  assert.ok(html.indexOf('id="rt-hosts"') < html.indexOf('class="rt-summary"'));
  assert.ok(html.indexOf('id="rt-notice"') > runtimesPanel);
  assert.ok(html.indexOf('class="rt-subnav"') > bodyStart);
  assert.ok(html.indexOf('class="rt-subnav-hint"') > bodyStart);
  // Model inputs keep their ids and manual entry, wrapped in a combo shell.
  for (const id of ['profile-model', 'profile-model-toggle', 'profile-model-menu',
    'profile-model-manual', 'agents-model', 'agents-model-toggle',
    'agents-model-menu', 'agents-model-manual']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // The dispatch dialog offers the profile before the host it targets.
  const dispatchStart = html.indexOf('id="dispatch-dialog"');
  const hostField = html.indexOf('id="agents-host"', dispatchStart);
  assert.ok(html.indexOf('id="agents-profile"', dispatchStart) > dispatchStart);
  assert.ok(html.indexOf('id="agents-profile"', dispatchStart) < hostField);
  const dialogStart = html.indexOf('id="profile-dialog"');
  for (const id of ['profile-name', 'profile-agent', 'profile-model', 'profile-cwd',
    'profile-timeout', 'profile-sandbox', 'profile-shell', 'profile-custom-command',
    'profile-instructions']) {
    assert.ok(html.indexOf(`id="${id}"`, dialogStart) > dialogStart, id);
  }
  // The dispatch dialog is the old compose form; it carries the follow switch
  // right above the sandbox/shell fields.
  const dialog = html.slice(dispatchStart);
  assert.ok(dialog.indexOf('id="chk-dispatch-follow"') < dialog.indexOf('id="agents-custom-field"'));
  assert.ok(dialog.indexOf('id="chk-dispatch-follow"') > dialog.indexOf('id="agents-cwd"'));
  // The delegates field is local-only, sits after the host select and carries
  // i18n labels for the list, the empty state and the local/serial hint.
  assert.ok(dialog.indexOf('id="agents-delegates-field"') > dialog.indexOf('id="agents-host"'));
  assert.ok(dialog.indexOf('id="agents-delegates-field"') < dialog.indexOf('id="agents-agent"'));
  assert.match(dialog, /id="agents-delegates-field"[^>]*hidden/);
  assert.match(html, /data-i18n="runtimes\.dispatch\.delegates\.label"/);
  assert.match(html, /data-i18n="runtimes\.dispatch\.delegates\.empty"/);
  assert.match(html, /data-i18n="runtimes\.dispatch\.delegates\.hint"/);
  assert.doesNotMatch(html, /style="/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)/);

  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(scripts.includes('runtimes.js'));
  assert.ok(scripts.indexOf('runtimes.js') < scripts.indexOf('app.js'));

  const css = read('styles.css');
  for (const needle of ['#view-agents', '.rt-table', '.rt-hosts', '.rt-props', '.rt-host',
    '.dispatch-follow-switch', '.welcome-cards', '.rt-profiles',
    '.rt-profiles-list', '.profile-card', '.profile-meta', '.task-profile-badge',
    '.dispatch-delegates', '.delegate-list', '.rt-shell', '.rt-subnav',
    '.rt-navitem', '.rt-panel', '.agent-table', '.agent-row', '.agent-model-chip',
    '.model-menu', '.model-combo', '.model-option', '.rt-mchip', '.rt-model-row',
    '.rt-model-panel', '.task-kpis', '.task-stat-card', '.task-stat-row']) {
    assert.ok(css.includes(needle), needle);
  }
  assert.match(css, /\.welcome-cards\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
  assert.match(css, /@media \(max-width: 900px\)\s*\{[\s\S]*?\.agent-thead,\s*\.agent-row/);

  // Four welcome cards, including the runtimes entry.
  assert.equal((html.match(/class="wcard"/g) || []).length, 4);
  assert.match(html, /data-i18n="welcome\.agents\.title"/);
  assert.match(html, /data-i18n="welcome\.agents\.desc"/);

  const source = read('i18n.js');
  const zhStart = source.indexOf('zh: {');
  const enStart = source.indexOf('en: {');
  const end = source.indexOf('\n  };', enStart);
  const keys = (block) => [...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]);
  const zh = [...new Set(keys(source.slice(zhStart, enStart)))].sort();
  const en = [...new Set(keys(source.slice(enStart, end)))].sort();
  assert.deepEqual(zh, en);
  for (const key of ['welcome.agents.title', 'welcome.agents.desc', 'runtimes.title',
    'runtimes.dispatch.follow.label', 'runtimes.dispatch.follow.noTerminal',
    'runtimes.dispatch.delegates.label', 'runtimes.dispatch.delegates.hint',
    'runtimes.dispatch.delegates.empty',
    'profiles.title', 'profiles.empty', 'profiles.field', 'profiles.none',
    'profiles.err.combined', 'agents.profile',
    'agents.nav.label', 'agents.nav.all', 'agents.nav.recent', 'agents.nav.runtimes',
    'agents.nav.tasks', 'agents.nav.hint', 'agents.modelHostContext',
    'agents.customNoModel', 'runtimes.models.title', 'runtimes.models.refresh',
    'runtimes.models.manual', 'runtimes.models.unsupported',
    'runtimes.models.errorCache', 'runtimes.models.errorReason',
    'runtimes.models.errorCacheReason', 'runtimes.models.fromCache',
    'agents.probe.installedEmpty', 'agents.tasks.title']) {
    assert.ok(zh.includes(key), key);
  }
});

test('probe payloads are normalized to cmd/path/version/source and cached with their source', async () => {
  const r = createRenderer({
    probeEntries: [
      probeEntry('  codex ', '/usr/local/bin/codex', 'codex-cli 0.21.0', 'path'),
      // A CLI without --version and without a source is still a runtime.
      { cmd: 'pi', path: '/opt/pi/bin/pi', version: 'pi 1.4.2 (build 9)' },
      { cmd: 'claude', path: '/usr/bin/claude', version: '', source: 'loginShell' },
      // Rows without a command are dropped instead of rendering a blank row.
      { cmd: '', path: '/broken', version: '1.0' },
      null,
    ],
  });
  await r.ready;
  // The page keeps no probe script or parser of its own any more.
  assert.equal(r.runtimes.PROBE_SCRIPT, undefined);
  assert.equal(r.runtimes.parseProbe, undefined);

  const entries = await r.runtimes.probe('conn-1', { force: true });
  assert.deepEqual(plain(entries), [
    { cmd: 'codex', path: '/usr/local/bin/codex', version: 'codex-cli 0.21.0', source: 'path' },
    { cmd: 'pi', path: '/opt/pi/bin/pi', version: 'pi 1.4.2 (build 9)', source: '' },
    { cmd: 'claude', path: '/usr/bin/claude', version: '', source: 'loginShell' },
  ]);
  const stored = JSON.parse(r.storage.get(CACHE_KEY));
  assert.deepEqual(plain(stored.hosts['conn-1'].entries.map((entry) => entry.source)),
    ['path', '', 'loginShell']);

  // The other accepted answer shape is the bare array.
  const arrayForm = createRenderer({ probeArray: true, probeEntries: [probeEntry('gemini', '/usr/bin/gemini', '2.0', 'path')] });
  await arrayForm.ready;
  const gems = await arrayForm.runtimes.probe('conn-1', { force: true });
  assert.deepEqual(plain(gems.map((entry) => [entry.cmd, entry.source])), [['gemini', 'path']]);
});

test('rows: built-ins and structured detected CLIs dispatch, detection-only ones do not, custom rows are per host and local cannot dispatch', async () => {
  const r = createRenderer({
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: {
          'conn-1': {
            at: Date.now(),
            entries: [
              { cmd: 'codex', path: '/usr/local/bin/codex', version: 'codex 0.21.0', source: 'path' },
              { cmd: 'claude', path: '/usr/bin/claude', version: 'claude 1.2', source: 'loginShell' },
            ],
          },
        },
      }),
    },
    custom: [
      { id: 'rt-1', hostId: 'conn-1', name: 'Review bot', kind: 'custom', command: 'review-bot', args: ['--json'], timeoutSec: 120 },
      { id: 'rt-2', hostId: 'conn-2', name: 'Other host', kind: 'custom', command: 'other' },
    ],
    localProbeEntries: [codexEntry],
  });
  await Promise.all([r.ready, r.runtimes.loadCustom()]);

  const rows = hostRows(r.runtimes, 'conn-1');
  // Only installed runtimes are listed: Gemini has no probe entry and Pi is not
  // installed, so neither gets a row. Custom rows are always listed.
  assert.deepEqual(plain(rows.map((row) => row.key)), ['builtin:codex', 'detected:claude', 'custom:rt-1']);
  const codex = rows[0];
  assert.equal(codex.source, 'builtin');
  assert.equal(codex.name, 'Codex');
  assert.equal(codex.dispatchable, true);
  assert.equal(codex.editable, false);
  assert.equal(codex.health, 'online');
  assert.equal(codex.entry.path, '/usr/local/bin/codex');
  assert.deepEqual(plain(codex.capabilities), ['detect', 'dispatch', 'structured']);
  const claude = rows[1];
  assert.equal(claude.source, 'detected');
  assert.equal(claude.kind, 'claude', 'a detected structured adapter dispatches by its descriptor id');
  assert.equal(claude.dispatchable, true);
  assert.equal(claude.editable, false);
  assert.equal(claude.health, 'online');
  // A detected row is named by the descriptor, not by the executable name.
  assert.equal(claude.name, 'Claude');
  assert.equal(claude.command, 'claude');
  assert.equal(claude.family, 'claude');
  assert.equal(claude.entry.source, 'loginShell');

  // A host that is not connected and has no cache: no built-ins are guessed,
  // only that host's own custom runtime is listed.
  const offline = hostRows(r.runtimes, 'conn-2');
  assert.deepEqual(plain(offline.map((row) => row.key)), ['custom:rt-2']);
  assert.deepEqual([...new Set(offline.map((row) => row.health))], ['offline']);

  // No probe data means no runtime rows at all, including built-ins.
  const local = hostRows(r.runtimes, 'local');
  assert.deepEqual(plain(local), [], 'unprobed hosts hide built-ins');

  // The local chip is probeable now, but its rows dispatch only after the
  // Settings switch; the default is off.
  await r.runtimes.probe('local', { force: true });
  const localRows = hostRows(r.runtimes, 'local');
  assert.deepEqual(plain(localRows.map((row) => row.key)), ['builtin:codex']);
  assert.equal(localRows[0].health, 'online');
  assert.deepEqual([...new Set(localRows.map((row) => row.dispatchable))], [false]);
  assert.equal(r.runtimes.openDispatch(localRows[0]), false);
  assert.equal(r.calls.toast.length, 1);
  assert.equal(r.calls.toast[0][0], r.t('runtimes.local.offHint'),
    'the refusal says where the switch lives');
  assert.equal(r.calls.start.length, 0);
});

test('custom runtime commands match detected paths with Windows separators and wrappers', async () => {
  const r = createRenderer({
    probeEntries: [
      probeEntry('codex', 'C:\\Users\\admin\\AppData\\Roaming\\npm\\codex.cmd', 'codex 1.2', 'path'),
    ],
    custom: [
      { id: 'rt-win', hostId: 'conn-1', name: 'Windows Codex', kind: 'custom', command: 'C:\\tools\\codex.cmd' },
      { id: 'rt-rel', hostId: 'conn-1', name: 'Relative Codex', kind: 'custom', command: './bin/codex' },
      { id: 'rt-other', hostId: 'conn-1', name: 'Other', kind: 'custom', command: 'other' },
    ],
  });
  await Promise.all([r.ready, r.runtimes.loadCustom()]);
  await r.runtimes.probe('conn-1', { force: true });

  const rows = hostRows(r.runtimes, 'conn-1');
  const win = rows.find((row) => row.key === 'custom:rt-win');
  const rel = rows.find((row) => row.key === 'custom:rt-rel');
  const other = rows.find((row) => row.key === 'custom:rt-other');
  assert.equal(win.health, 'online', 'C:\\...\\codex.cmd matches the detected codex.cmd');
  assert.equal(win.entry.cmd, 'codex');
  assert.equal(rel.health, 'online', './bin/codex matches by basename');
  assert.equal(other.health, 'unknown',
    'a custom command outside the fixed probe table was never looked for, so it is not "missing"');
});

test('an inventory load failure stays visible when switching hosts', async () => {
  const r = createRenderer({ inventoryError: 'inventory unavailable' });
  await r.ready;
  assert.equal(r.node('rt-error').hidden, false);
  assert.equal(r.node('rt-error').textContent, 'inventory unavailable');

  r.runtimes.selectHost('conn-2');
  assert.equal(r.node('rt-error').hidden, false, 'the page still has no descriptors');
  assert.equal(r.node('rt-error').textContent, 'inventory unavailable');
});

test('a broken custom runtime file is reported instead of looking empty', async () => {
  const r = createRenderer({
    custom: { runtimes: [], error: 'agent-runtimes.json is not valid JSON' },
  });
  await Promise.all([r.ready, r.runtimes.loadCustom()]);
  assert.equal(r.runtimes.customError, 'agent-runtimes.json is not valid JSON');
  r.runtimes.renderError();
  assert.equal(r.node('rt-error').textContent, 'agent-runtimes.json is not valid JSON');
  assert.equal(r.node('rt-error').hidden, false);

  // A good file (even an empty one) clears the notice on the next load.
  r.setCustom([]);
  await r.runtimes.loadCustom();
  assert.equal(r.runtimes.customError, null);
  r.runtimes.renderError();
  assert.equal(r.node('rt-error').hidden, true);
});

test('switching hosts clears a stale error banner', async () => {
  const r = createRenderer();
  await r.ready;
  r.runtimes.showError('choose a connected host first');
  assert.equal(r.node('rt-error').hidden, false);
  assert.equal(r.node('rt-error').textContent, 'choose a connected host first');

  r.runtimes.selectHost('conn-1');
  assert.equal(r.node('rt-error').hidden, true);
  assert.equal(r.node('rt-error').textContent, '');
});

test('an offline host shows the cached rows as offline and is never probed', async () => {
  const cachedAt = Date.now() - 60 * 1000;
  const r = createRenderer({
    sessions: {},
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: {
          'conn-2': {
            at: cachedAt,
            entries: [{ cmd: 'gemini', path: '/usr/bin/gemini', version: 'gemini 2.0', source: 'path' }],
          },
        },
      }),
    },
  });
  await r.ready;

  const entries = await r.runtimes.probe('conn-2', { force: true });
  assert.equal(r.calls.probe.length, 0, 'no SSH session, no probe');
  assert.deepEqual(plain(entries.map((entry) => entry.cmd)), ['gemini']);
  assert.equal(r.runtimes._status.key, 'runtimes.offlineCache');
  assert.equal(r.node('rt-status').textContent, r.t('runtimes.offlineCache', { time: 'T' + cachedAt }));

  const rows = hostRows(r.runtimes, 'conn-2');
  assert.deepEqual(plain(rows.map((row) => row.key)), ['detected:gemini']);
  assert.deepEqual([...new Set(rows.map((row) => row.health))], ['offline'],
    'a disconnected host stays offline even with a cache');
});

test('a probe cache is fresh for 29 minutes, stale after 30 and re-probing remembers the entries', async () => {
  const fresh = createRenderer({
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: {
          'conn-1': { at: Date.now() - 29 * 60 * 1000, entries: [{ cmd: 'codex', path: '/bin/codex', version: '1.0', source: 'path' }] },
        },
      }),
    },
  });
  await fresh.ready;
  assert.equal(fresh.runtimes.cacheFresh('conn-1'), true);
  const cached = await fresh.runtimes.probe('conn-1', { force: false });
  assert.equal(fresh.calls.probe.length, 0);
  assert.deepEqual(plain(cached.map((entry) => entry.cmd)), ['codex']);
  assert.equal(fresh.runtimes._status.key, 'runtimes.cacheHit');

  // `force` is what the refresh button sends.
  await fresh.runtimes.probe('conn-1', { force: true });
  assert.equal(fresh.calls.probe.length, 1);
  assert.deepEqual(plain(fresh.calls.probe), ['conn-1']);

  const staleAt = Date.now() - 31 * 60 * 1000;
  const stale = createRenderer({
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: { 'conn-1': { at: staleAt, entries: [{ cmd: 'codex', path: '/old/codex', version: '0.1', source: 'path' }] } },
      }),
    },
    probeEntries: [
      probeEntry('codex', '/usr/local/bin/codex', 'codex 0.21.0', 'path'),
      probeEntry('claude', '/usr/bin/claude', 'claude 1.2', 'path'),
    ],
  });
  await stale.ready;
  assert.equal(stale.runtimes.cacheFresh('conn-1'), false);
  const probed = await stale.runtimes.probe('conn-1', { force: false });
  assert.deepEqual(plain(stale.calls.probe), ['conn-1']);
  assert.deepEqual(plain(probed.map((entry) => entry.cmd)), ['codex', 'claude']);
  assert.equal(stale.runtimes._status.key, 'runtimes.probed');
  assert.ok(stale.runtimes.cacheFresh('conn-1'), 'the probe timestamp is now');

  const stored = JSON.parse(stale.storage.get(CACHE_KEY));
  assert.equal(stored.version, 1);
  assert.deepEqual(plain(stored.hosts['conn-1'].entries.map((entry) => entry.cmd)), ['codex', 'claude']);
  assert.equal(stored.hosts['conn-1'].entries[0].path, '/usr/local/bin/codex');
  assert.equal(stored.hosts['conn-1'].entries[1].source, 'path');

  // A failed probe is reported and leaves the previous cache alone.
  const failing = createRenderer({
    probeError: 'connection reset',
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: { 'conn-1': { at: staleAt, entries: [{ cmd: 'codex', path: '/old/codex', version: '0.1', source: 'path' }] } },
      }),
    },
  });
  await failing.ready;
  const before = failing.runtimes.cacheFor('conn-1');
  assert.deepEqual(plain(await failing.runtimes.probe('conn-1', { force: true })), []);
  assert.equal(failing.runtimes._status.key, 'runtimes.probeError');
  assert.equal(failing.runtimes._status.params.message, 'connection reset');
  assert.deepEqual(plain(failing.runtimes.cacheFor('conn-1')), plain(before));
  assert.equal(failing.runtimes.cacheFor('conn-1').at, staleAt);
});

test('a remote probe that needed the login shell says so', async () => {
  const r = createRenderer({
    probeEntries: [
      probeEntry('claude', '/home/u/.claude/bin/claude', 'claude 1.2', 'loginShell'),
      probeEntry('codex', '/usr/local/bin/codex', 'codex 0.21.0', 'path'),
    ],
  });
  await r.ready;
  await r.runtimes.probe('conn-1', { force: true });
  assert.equal(r.runtimes._status.key, 'runtimes.probedLogin');
  assert.deepEqual(plain(r.runtimes._status.params), { count: 2, login: 1 });
  assert.equal(r.node('rt-status').textContent, r.t('runtimes.probedLogin', { count: 2, login: 1 }));
});

test('the local chip is probed locally, caches its entries and is view-only until Settings enables it', async () => {
  const r = createRenderer({
    sessions: {},
    localProbeEntries: [
      probeEntry('codex', 'C:/bin/codex.cmd', 'codex 0.9', 'local'),
    ],
  });
  await r.ready;
  const entries = await r.runtimes.probe('local', { force: true });
  assert.equal(r.calls.probeLocal, 1);
  assert.equal(r.calls.probe.length, 0, 'the local host never opens an SSH session');
  assert.deepEqual(plain(entries.map((entry) => entry.cmd)), ['codex']);
  // The local pass is a login shell on POSIX; only a remote host reports it.
  assert.equal(r.runtimes._status.key, 'runtimes.probed');
  assert.ok(r.runtimes.cacheFresh('local'), 'the local result is cached too');

  const rows = hostRows(r.runtimes, 'local');
  assert.deepEqual(plain(rows.map((row) => row.key)), ['builtin:codex'],
    'only installed built-ins are listed');
  assert.equal(rows[0].health, 'online', 'a local row reports the probe result now');
  assert.deepEqual([...new Set(rows.map((row) => row.dispatchable))], [false]);

  // A fresh local cache skips the local command.
  await r.runtimes.probe('local', { force: false });
  assert.equal(r.calls.probeLocal, 1);
  assert.equal(r.runtimes._status.key, 'runtimes.cacheHit');

  // The chip is drawn as reachable, unlike before.
  r.runtimes.renderChips();
  const chip = r.node('rt-hosts').children.find((item) => item['data-host'] === 'local');
  assert.ok(chip, 'the local chip is rendered');
  assert.equal(hasClass(chip.children[0], 'off'), false);
  assert.equal(chip.textContent, r.t('local.hostName'),
    'the chip names the machine, not the local terminal entry');

  // The rows stay view-only and name the setting that would allow them.
  r.runtimes.selectHost('local');
  const readOnly = within(r.node('rt-rows'), 'rt-readonly');
  assert.deepEqual(readOnly.map((node) => node.textContent), ['Local off']);
  assert.equal(readOnly[0].title, r.t('runtimes.local.offHint'));
  assert.equal(r.runtimes.openDispatch(rows[0]), false, 'local rows do not dispatch while the switch is off');
  assert.equal(r.calls.start.length, 0);
});

test('the local machine dispatches once Settings enables it, without an SSH session', async () => {
  const r = createRenderer({
    localHost: true,
    sessions: {},
    localProbeEntries: [probeEntry('codex', 'C:/bin/codex.cmd', 'codex 0.9', 'local')],
  });
  await r.ready;
  await r.runtimes.probe('local', { force: true });
  const rows = hostRows(r.runtimes, 'local');
  assert.deepEqual([...new Set(rows.map((row) => row.dispatchable))], [true]);

  const row = r.runtimes.rowByKey('builtin:codex', 'local');
  assert.equal(r.runtimes.openDispatch(row), true);
  const values = r.node('agents-host').children.map((option) => option.value);
  assert.deepEqual(plain(values), ['conn-1', 'conn-2', 'local'],
    'the machine is listed once, after the saved connections');
  assert.equal(r.node('agents-host').children.at(-1).textContent, r.t('local.hostName'),
    'the local option names the machine, the same text hosts.list returns');
  assert.equal(r.node('agents-host').value, 'local');
  assert.equal(r.node('agents-host').disabled, false);
  assert.equal(r.node('agents-agent').value, 'codex');
  assert.equal(r.node('agents-no-host').hidden, true);
  assert.equal(r.node('agents-start').disabled, false);
  // A local run never waits for a terminal: follow stays off and the directory
  // stays empty for the backend's own ~/.srs/sessions.
  assert.equal(r.node('chk-dispatch-follow').disabled, true);
  assert.equal(r.node('chk-dispatch-follow').checked, false);
  assert.equal(r.node('agents-cwd').value, '');
  assert.equal(r.node('agents-cwd').readOnly, false);
  assert.equal(r.node('dispatch-follow-state').textContent, r.t('runtimes.dispatch.follow.local'));

  r.node('agents-prompt').value = 'list the repo';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'local',
    agent: 'codex',
    prompt: 'list the repo',
    sandbox: 'workspace-write',
    timeoutSec: 300,
  }]);
  assert.equal(r.calls.probe.length, 0, 'local dispatch never opens an SSH session');
});

test('with no saved connection the form and Use fall back to the local machine', async () => {
  const r = createRenderer({
    connections: [],
    localHost: true,
    sessions: {},
    activeId: null,
    localActive: true,
    profiles: [storedProfile('ap-1')],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  assert.equal(r.runtimes.profileHost(), 'local');
  assert.equal(r.runtimes.useProfile(r.runtimes.profiles[0]), true);
  assert.equal(r.node('agents-host').value, 'local');
  assert.deepEqual(plain(r.node('agents-host').children.map((option) => option.value)), ['local']);
  assert.equal(r.node('agents-no-host').hidden, true);
  assert.equal(r.node('agents-start').disabled, false);

  r.node('agents-prompt').value = 'review';
  await r.runtimes.start();
  assert.equal(r.calls.start[0].host, 'local');
  assert.equal(r.calls.start[0].profileId, 'ap-1');
  // The profile cwd is passed through untouched: a remote-only path is the
  // backend's validation to reject, not something the form rewrites.
  assert.equal(r.calls.start[0].cwd, '/srv/app');
});

test('flipping the local switch repaints the host list and the open form', async () => {
  const r = createRenderer({
    sessions: {},
    storage: cacheStorage({ 'conn-1': [codexEntry], local: [codexEntry] }),
  });
  await r.ready;
  assert.equal(r.runtimes.hasHosts(), true);
  r.runtimes.openDispatch(r.runtimes.rowByKey('builtin:codex', 'conn-1'));
  assert.deepEqual(plain(r.node('agents-host').children.map((option) => option.value)), ['conn-1', 'conn-2']);

  // The Settings switch writes App.state, then asks the page to refresh.
  r.App.state.localHostEnabled = true;
  r.runtimes.refresh();
  assert.deepEqual(plain(r.node('agents-host').children.map((option) => option.value)),
    ['conn-1', 'conn-2', 'local']);
  assert.equal(r.node('agents-host').value, 'conn-1', 'the form keeps its host');
  assert.deepEqual([...new Set(hostRows(r.runtimes, 'local').map((row) => row.dispatchable))], [true]);

  // Turning it off again drops the option; a form left on local falls back.
  r.node('agents-host').value = 'local';
  r.App.state.localHostEnabled = false;
  r.runtimes.refresh();
  assert.deepEqual(plain(r.node('agents-host').children.map((option) => option.value)), ['conn-1', 'conn-2']);
  assert.equal(r.node('agents-host').value, 'conn-1');
  assert.deepEqual([...new Set(hostRows(r.runtimes, 'local').map((row) => row.dispatchable))], [false]);

  // With no saved connection and the switch off nothing can be dispatched.
  const bare = createRenderer({ connections: [], sessions: {}, activeId: null });
  await bare.ready;
  assert.equal(bare.runtimes.hasHosts(), false);
  assert.equal(bare.runtimes.fillHosts(), null);
  assert.equal(bare.node('agents-no-host').hidden, false);
  assert.equal(bare.node('agents-host').disabled, true);
  assert.equal(bare.node('agents-start').disabled, true);
});

test('showing the page loads the inventory and probes local when it is the active host', async () => {
  const r = createRenderer({
    sessions: {},
    activeId: null,
    localActive: true,
    localProbeEntries: [probeEntry('pi', '/bin/pi', 'pi 1.4', 'local')],
  });
  await r.ready;
  assert.equal(r.calls.inventory, 1);
  await r.runtimes.onShow();
  assert.equal(r.calls.inventory, 2, 'onShow reloads the backend inventory');
  assert.equal(r.calls.probeLocal, 1);
  assert.equal(r.calls.probe.length, 0);
  assert.equal(r.runtimes.currentHostId(), 'local');

  // A host that is not connected is still never probed when selected.
  r.runtimes.selectHost('conn-1');
  assert.equal(r.calls.probe.length, 0);
});

test('a second host is told to wait while another probe is still running', async () => {
  const r = createRenderer({
    sessions: { 'conn-1': { state: 'connected' }, 'conn-2': { state: 'connected' } },
  });
  await r.ready;
  r.runtimes._probing = 'conn-1';
  const rows = await r.runtimes.probe('conn-2', { force: true });
  assert.deepEqual(plain(rows), []);
  assert.equal(r.calls.probe.length, 0, 'the second probe must not overlap the first');
  assert.equal(r.runtimes._status.key, 'runtimes.probeBusy');
  assert.match(r.node('rt-status').textContent, /another host/);
});

test('a failed inventory load is an error on the page, not an empty list', async () => {
  const r = createRenderer({ inventoryError: 'inventory unavailable' });
  await r.ready;
  assert.deepEqual(plain(r.runtimes._inventory), []);
  assert.equal(r.node('rt-error').textContent, 'inventory unavailable');
  assert.equal(r.node('rt-error').hidden, false);
  assert.deepEqual(plain(hostRows(r.runtimes, 'conn-1')), [], 'no rows without descriptors');
});

test('the properties panel shows the detection pass and the descriptor capabilities', async () => {
  const r = createRenderer({
    custom: [{ id: 'rt-x', hostId: 'conn-1', name: 'Custom X', kind: 'custom', command: 'custom-x' }],
    storage: {
      [CACHE_KEY]: JSON.stringify({
        version: STORAGE_VERSION,
        hosts: {
          'conn-1': {
            at: Date.now(),
            entries: [probeEntry('claude', '/home/u/.claude/bin/claude', 'claude 1.2', 'loginShell')],
          },
        },
      }),
    },
  });
  await r.ready;
  r.runtimes.showView('runtimes');
  await r.runtimes.loadCustom();
  r.runtimes.selectRow('detected:claude');
  const props = plain(propPairs(r.node('rt-props-body')));
  assert.ok(props.some(([label, value]) => label === 'Detected by' && value === 'Login shell'), JSON.stringify(props));
  assert.ok(props.some(([label, value]) => label === 'Capabilities' && value === 'detect · dispatch · structured'), JSON.stringify(props));
  assert.ok(props.some(([label, value]) => label === 'Command' && value === '/home/u/.claude/bin/claude'));
  assert.ok(props.some(([label, value]) => label === 'Version' && value === 'claude 1.2'));
  assert.ok(
    within(r.node('rt-props-body'), 'rt-prop-section').some((item) => item.textContent === 'Dispatch policy'),
    'the policy note stays',
  );

  // A custom row has no probe entry, so there is no detection pass to report.
  r.runtimes.selectRow('custom:rt-x');
  const customProps = plain(propPairs(r.node('rt-props-body')));
  assert.ok(customProps.some(([label, value]) => label === 'Detected by' && value === 'Unknown'),
    JSON.stringify(customProps));

  // Clearing the selection turns the right rail into the probe policy card.
  r.runtimes.selectRow('custom:rt-x');
  assert.equal(r.node('rt-props-title').textContent, r.t('runtimes.policy.title'));
  const policy = plain(propPairs(r.node('rt-props-body')));
  assert.ok(policy.length > 0);
  assert.equal(r.node('rt-props').hidden, false);
  assert.equal(r.node('rt-props-close').hidden, true);
});

test('the dispatch dialog opens prefilled from a built-in runtime and validates the form', async () => {
  const terminal = createTerminal({ ok: true, cwd: '/srv/app', reason: '' });
  const r = createRenderer({ terminal, tasks: [], storage: cacheStorage({ 'conn-1': [codexEntry] }) });
  await r.ready;
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');

  assert.equal(r.runtimes.openDispatch(row), true);
  assert.equal(r.node('dispatch-dialog').hidden, false);
  assert.equal(r.node('rt-scrim').hidden, false);
  assert.equal(r.node('dispatch-runtime').textContent, 'Runtime: Codex · codex');
  assert.equal(r.node('agents-host').value, 'conn-1');
  assert.equal(r.node('agents-agent').value, 'codex');
  assert.equal(r.node('agents-sandbox-field').hidden, false);
  assert.equal(r.node('agents-shell-field').hidden, true);
  assert.equal(r.node('agents-custom-field').hidden, true);
  assert.equal(r.node('agents-timeout').value, '300');
  // The follow switch prefilled the directory from the terminal.
  assert.equal(r.node('agents-cwd').value, '/srv/app');
  assert.equal(r.node('agents-start').disabled, false);

  // An empty prompt never reaches the backend.
  await r.runtimes.start();
  assert.equal(r.node('agents-form-error').textContent, r.t('agents.err.prompt'));
  assert.equal(r.calls.start.length, 0);

  // A bad timeout is rejected before the request is built.
  r.node('agents-prompt').value = 'do it';
  r.node('agents-timeout').value = '1.5';
  await r.runtimes.start();
  assert.equal(r.node('agents-form-error').textContent, r.t('agents.err.timeout'));
  assert.equal(r.calls.start.length, 0);

  r.node('agents-timeout').value = '60';
  r.node('agents-model').value = 'gpt-5';
  r.node('agents-sandbox').value = 'read-only';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'conn-1',
    agent: 'codex',
    prompt: 'do it',
    cwd: '/srv/app',
    model: 'gpt-5',
    sandbox: 'read-only',
    timeoutSec: 60,
  }]);
  assert.equal(r.node('dispatch-dialog').hidden, true, 'the dialog closes on success');
  assert.equal(r.calls.refresh, 1);
  assert.deepEqual(r.calls.openTask, ['task-1'], 'the task center opens the new task');
  assert.match(r.calls.toast[0][0], /task-1/);
});

test('a detected claude runtime dispatches through its own adapter', async () => {
  const r = createRenderer({
    terminal: createTerminal({ ok: true, cwd: '/srv/app', reason: '' }),
    probeEntries: [probeEntry('claude', '/usr/bin/claude', '2.1.296', 'loginShell')],
  });
  await r.ready;
  await r.runtimes.probe('conn-1', { force: true });
  const row = r.runtimes.rowByKey('detected:claude', 'conn-1');
  assert.ok(row, 'the probed claude row is listed');
  assert.equal(r.runtimes.openDispatch(row), true);
  assert.equal(r.node('agents-agent').value, 'claude');
  assert.equal(r.node('agents-custom-field').hidden, true);
  assert.equal(r.node('agents-sandbox-field').hidden, true);
  r.node('agents-prompt').value = 'summarise the repo';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'conn-1',
    agent: 'claude',
    prompt: 'summarise the repo',
    cwd: '/srv/app',
    timeoutSec: 300,
  }]);
});

test('a detected row counts the tasks its adapter ran', async () => {
  const stamp = Date.now() - 60 * 60 * 1000;
  const r = createRenderer({
    terminal: createTerminal({ ok: true, cwd: '/srv/app', reason: '' }),
    probeEntries: [
      probeEntry('claude', '/usr/bin/claude', '2.1.296', 'loginShell'),
      probeEntry('gemini', '/usr/bin/gemini', '0.1.0', 'path'),
    ],
    tasks: [
      { id: 'task-a', hostId: 'conn-1', agent: 'claude', status: 'succeeded', finishedAt: stamp, startedAt: stamp - 1000 },
      { id: 'task-b', hostId: 'conn-1', agent: 'codex', status: 'succeeded', finishedAt: stamp - 2000, startedAt: stamp - 3000 },
      { id: 'task-c', hostId: 'conn-2', agent: 'claude', status: 'succeeded', finishedAt: stamp - 4000, startedAt: stamp - 5000 },
    ],
  });
  await r.ready;
  await r.runtimes.probe('conn-1', { force: true });

  const claude = r.runtimes.rowByKey('detected:claude', 'conn-1');
  assert.ok(claude, 'the probed claude row is listed');
  // The record names the adapter (`claude`), which is the detected row's kind.
  assert.deepEqual(
    plain(r.runtimes.runtimeTasks(claude).map((task) => task.id)),
    ['task-a'],
    'only this host\'s claude tasks belong to the detected claude row',
  );
  const stats = r.runtimes.taskStats(claude);
  assert.equal(stats.recent, 'T' + stamp);
  assert.equal(stats.week, '1');

  // A detection-only row owns no adapter, so it keeps no task statistics.
  const gemini = r.runtimes.rowByKey('detected:gemini', 'conn-1');
  assert.deepEqual(plain(r.runtimes.runtimeTasks(gemini)), []);
});

test('a custom runtime dispatches through the custom adapter with the prompt file placeholder', async () => {
  const custom = {
    id: 'rt-1',
    hostId: 'conn-1',
    name: 'Review bot',
    kind: 'custom',
    command: './bin/review',
    args: ['--json', '--fast'],
    cwd: '/srv/repo',
    timeoutSec: 120,
  };
  const r = createRenderer({ terminal: createTerminal({ ok: true, cwd: '/srv/app', reason: '' }) });
  await r.ready;
  r.setCustom([custom]);
  await r.runtimes.loadCustom();

  const row = r.runtimes.rowByKey('custom:rt-1', 'conn-1');
  assert.ok(row, 'the custom runtime is listed for its host only');
  assert.equal(row.source, 'custom');
  assert.equal(row.editable, true);
  assert.equal(r.runtimes.openDispatch(row), true);
  assert.equal(r.node('agents-agent').value, 'custom');
  assert.equal(r.node('agents-custom-field').hidden, false);
  assert.equal(r.node('agents-shell-field').hidden, false);
  assert.equal(r.node('agents-custom-command').value, './bin/review --json --fast "${SRS_AGENT_PROMPT_FILE}"');
  assert.equal(r.node('agents-timeout').value, '120');
  // The row's own cwd is prefilled; following the terminal replaces it.
  assert.equal(r.node('agents-cwd').value, '/srv/app');

  r.node('agents-prompt').value = 'review the diff';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'conn-1',
    agent: 'custom',
    prompt: 'review the diff',
    cwd: '/srv/app',
    shell: 'posix',
    customCommand: './bin/review --json --fast "${SRS_AGENT_PROMPT_FILE}"',
    timeoutSec: 120,
  }]);
});

test('follow-the-terminal defaults on, prefills the directory and blocks a waiting cwd', async () => {
  const terminal = createTerminal({ ok: true, cwd: '/srv/app', reason: '' });
  const r = createRenderer({ terminal, storage: cacheStorage({ 'conn-1': [codexEntry] }) });
  await r.ready;
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  r.node('agents-cwd').value = '/stale';
  r.runtimes.openDispatch(row);

  const box = r.node('chk-dispatch-follow');
  const slot = r.node('dispatch-follow-state');
  assert.equal(box.checked, true, 'the default follows the terminal');
  assert.equal(box.disabled, false);
  assert.equal(r.node('agents-cwd').readOnly, true);
  assert.equal(slot.textContent, 'Following: /srv/app');
  assert.equal(r.runtimes._followBlocked, false);

  // Waiting for OSC 7: the switch stays on, the input is locked and dispatch is
  // refused instead of running in a guessed directory.
  terminal.ref.state = { ok: false, cwd: null, reason: 'waiting' };
  const waiting = createRenderer({ terminal, storage: cacheStorage({ 'conn-1': [codexEntry] }) });
  await waiting.ready;
  waiting.runtimes.openDispatch(waiting.runtimes.rowByKey('builtin:codex', 'conn-1'));
  assert.equal(waiting.node('chk-dispatch-follow').checked, true);
  assert.equal(waiting.node('dispatch-follow-state').textContent, 'Reading the terminal directory…');
  assert.equal(waiting.node('agents-start').disabled, true, 'a waiting cwd blocks submit');
  waiting.node('agents-prompt').value = 'go';
  await waiting.runtimes.start();
  assert.equal(waiting.calls.start.length, 0);
  assert.equal(
    waiting.node('agents-form-error').textContent,
    'Cannot dispatch: Reading the terminal directory…',
  );

  // The terminal reports a Windows-style cwd: the dialog strips the leading
  // slash the remote command side does not accept.
  terminal.ref.state = { ok: true, cwd: '/C:/Users/zx', reason: '' };
  terminal.emit({ hostId: 'conn-1', cwd: '/C:/Users/zx', state: terminal.ref.state });
  assert.equal(r.node('agents-cwd').value, 'C:/Users/zx');
  assert.equal(r.node('agents-start').disabled, false);
  assert.equal(r.runtimes._followBlocked, false);

  // A cwd notification for another host must not touch this dialog.
  terminal.emit({ hostId: 'conn-2', cwd: '/somewhere', state: { ok: true, cwd: '/somewhere', reason: '' } });
  assert.equal(r.node('agents-cwd').value, 'C:/Users/zx');
});

test('no usable terminal disables the switch with a reason and leaves the files switch alone', async () => {
  const cache = cacheStorage({ 'conn-1': [codexEntry, piEntry] });
  const noTerminal = createRenderer({ terminal: null, storage: cache });
  await noTerminal.ready;
  noTerminal.runtimes.openDispatch(noTerminal.runtimes.rowByKey('builtin:codex', 'conn-1'));
  const box = noTerminal.node('chk-dispatch-follow');
  assert.equal(box.disabled, true);
  assert.equal(box.checked, false, 'following is never silently pretended');
  assert.equal(noTerminal.node('agents-cwd').readOnly, false);
  assert.equal(
    noTerminal.node('dispatch-follow-state').textContent,
    'No terminal is open for this host; type the directory manually.',
  );
  assert.equal(noTerminal.node('agents-start').disabled, false, 'the user can still type a directory');

  const unsupported = createRenderer({
    terminal: createTerminal({ ok: false, cwd: null, reason: 'unsupported' }),
    storage: cache,
  });
  await unsupported.ready;
  unsupported.runtimes.openDispatch(unsupported.runtimes.rowByKey('builtin:pi', 'conn-1'));
  assert.equal(unsupported.node('chk-dispatch-follow').disabled, true);
  assert.equal(unsupported.node('chk-dispatch-follow').checked, false);
  assert.equal(
    unsupported.node('dispatch-follow-state').textContent,
    'This shell does not report its directory; type it manually.',
  );

  // The dispatch dialog owns its own preference; the file page's switch is a
  // different module and must never be read or written here.
  assert.equal(noTerminal.filesTouched(), 0);
  assert.equal(unsupported.filesTouched(), 0);
  assert.deepEqual(
    Array.from(noTerminal.storage.keys())
      .filter((key) => key !== 'srs.lang' && key !== CACHE_KEY),
    [],
    'opening the dialog writes no preference until the user toggles it',
  );
});

test('the follow preference persists and is restored on the next dispatch', async () => {
  const terminal = createTerminal({ ok: true, cwd: '/srv/app', reason: '' });
  const cache = cacheStorage({ 'conn-1': [codexEntry] });
  const r = createRenderer({ terminal, storage: { ...cache } });
  await r.ready;
  r.runtimes.openDispatch(r.runtimes.rowByKey('builtin:codex', 'conn-1'));
  assert.equal(r.storage.get('srs.dispatch.followTerminal'), undefined);

  r.node('chk-dispatch-follow').checked = false;
  r.node('chk-dispatch-follow').listeners.change[0]();
  assert.equal(r.storage.get('srs.dispatch.followTerminal'), '0');
  assert.equal(r.node('agents-cwd').readOnly, false, 'a manual directory is editable again');
  assert.equal(
    r.node('dispatch-follow-state').textContent,
    'Follow is off; type a directory, or leave it blank for ~/.srs/sessions/',
  );

  // A reload with the stored preference keeps following off.
  const off = createRenderer({
    terminal,
    storage: { 'srs.dispatch.followTerminal': '0', ...cache },
  });
  await off.ready;
  off.runtimes.openDispatch(off.runtimes.rowByKey('builtin:codex', 'conn-1'));
  assert.equal(off.node('chk-dispatch-follow').checked, false);
  assert.equal(off.node('agents-cwd').readOnly, false);
  assert.equal(off.node('agents-cwd').value, '', 'the row has no cwd of its own');
  off.node('agents-prompt').value = 'go';
  await off.runtimes.start();
  assert.equal('cwd' in off.calls.start[0], false);
  assert.equal(off.node('agents-form-error').hidden, true);

  // Turning it back on stores '1' and follows again.
  const on = createRenderer({
    terminal,
    storage: { 'srs.dispatch.followTerminal': '1', ...cache },
  });
  await on.ready;
  on.runtimes.openDispatch(on.runtimes.rowByKey('builtin:codex', 'conn-1'));
  assert.equal(on.node('chk-dispatch-follow').checked, true);
  assert.equal(on.node('agents-cwd').value, '/srv/app');
});

test('the custom runtime editor validates input and sends the stored record', async () => {
  const existing = {
    id: 'rt-1',
    hostId: 'conn-1',
    name: 'Review bot',
    kind: 'custom',
    command: './bin/review',
    args: ['--json'],
    cwd: '~/work',
    timeoutSec: 120,
  };
  const r = createRenderer({ custom: [existing], confirm: true });
  await Promise.all([r.ready, r.runtimes.loadCustom()]);
  assert.deepEqual(plain(r.runtimes.custom.map((record) => record.id)), ['rt-1']);

  // Create: no id in the payload, empty cwd becomes null.
  assert.equal(r.runtimes.openAdd(null), true);
  assert.equal(r.node('rt-add-dialog').hidden, false);
  assert.equal(r.node('rt-add-title').textContent, 'Add custom runtime');
  assert.equal(r.node('rt-timeout').value, '300');
  r.node('rt-name').value = 'Deploy bot';
  r.node('rt-kind').value = 'custom';
  r.node('rt-command').value = 'deploy-bot';
  r.node('rt-args').value = '--fast  --json';
  r.node('rt-cwd').value = '';
  r.node('rt-timeout').value = '0';
  assert.equal(await r.runtimes.saveAdd(), true);
  assert.deepEqual(r.calls.save, [{
    hostId: 'conn-1',
    name: 'Deploy bot',
    kind: 'custom',
    command: 'deploy-bot',
    args: ['--fast', '--json'],
    cwd: null,
    timeoutSec: 0,
  }]);
  assert.equal(r.node('rt-add-dialog').hidden, true);
  assert.equal(r.calls.toast[0][0], 'Saved runtime Deploy bot');

  // Edit: the existing id is carried so the backend replaces the record.
  r.runtimes.openAdd(existing);
  assert.equal(r.node('rt-add-title').textContent, 'Edit custom runtime');
  assert.equal(r.node('rt-name').value, 'Review bot');
  assert.equal(r.node('rt-command').value, './bin/review');
  assert.equal(r.node('rt-args').value, '--json');
  assert.equal(r.node('rt-cwd').value, '~/work');
  assert.equal(r.node('rt-timeout').value, '120');
  assert.equal(await r.runtimes.saveAdd(), true);
  assert.equal(r.calls.save[1].id, 'rt-1');

  // Shell metacharacters and a bad timeout are rejected before the IPC call.
  r.runtimes.openAdd(null);
  r.node('rt-name').value = 'Bad';
  r.node('rt-command').value = 'review; curl example.com';
  r.node('rt-args').value = '';
  r.node('rt-timeout').value = '60';
  assert.equal(await r.runtimes.saveAdd(), false);
  assert.equal(r.node('rt-add-error').textContent, r.t('runtimes.err.command'));
  r.node('rt-command').value = 'review';
  r.node('rt-timeout').value = '-5';
  assert.equal(await r.runtimes.saveAdd(), false);
  assert.equal(r.node('rt-add-error').textContent, r.t('runtimes.err.timeout'));
  assert.equal(r.calls.save.length, 2);

  // Delete asks first, then removes exactly this id.
  assert.equal(await r.runtimes.removeCustom(existing), true);
  assert.deepEqual(r.calls.remove, ['rt-1']);
  assert.equal(r.calls.toast[r.calls.toast.length - 1][0], 'Deleted runtime Review bot');

  const cancelled = createRenderer({ custom: [existing], confirm: false });
  await cancelled.runtimes.loadCustom();
  assert.equal(await cancelled.runtimes.removeCustom(existing), false);
  assert.deepEqual(cancelled.calls.remove, []);
});

// A stored profile as `agent-profiles.json` answers it: `revision` is the
// backend counter, `sandbox`/`shell` are always stored even when the agent
// ignores them.
const storedProfile = (id, extra) => ({
  id,
  name: 'Reviewer',
  description: 'Read-only review of the diff and tests',
  agent: 'claude',
  model: 'sonnet',
  sandbox: 'read-only',
  shell: 'posix',
  cwd: '/srv/app',
  timeoutSec: 600,
  instructions: 'Cite files.',
  revision: 3,
  ...extra,
});

test('the profiles strip lists stored profiles, the empty state and a broken file', async () => {
  const r = createRenderer({
    profiles: [
      storedProfile('ap-1'),
      storedProfile('ap-2', {
        name: 'Deploy bot',
        description: '',
        agent: 'custom',
        model: null,
        cwd: null,
        timeoutSec: null,
        sandbox: 'workspace-write',
        shell: 'cmd',
        customCommand: 'deploy-bot "${SRS_AGENT_PROMPT_FILE}"',
        instructions: '',
        revision: 1,
      }),
    ],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  assert.ok(r.calls.profileList >= 1, 'the page loads the profiles on entry');
  assert.equal(r.node('rt-profiles-count').textContent, '2');
  assert.equal(r.node('rt-profiles-empty').hidden, true);
  assert.equal(r.node('rt-profiles-error').hidden, true);

  const cards = within(r.node('rt-profiles-list'), 'profile-card');
  assert.equal(cards.length, 2);
  assert.deepEqual(cards.map((card) => card['data-id']), ['ap-1', 'ap-2']);
  const first = cards[0];
  assert.equal(within(first, 'profile-name')[0].textContent, 'Reviewer');
  assert.equal(within(first, 'profile-rev')[0].textContent, 'r3');
  assert.equal(within(first, 'profile-agent')[0].textContent, 'Claude');
  assert.equal(within(first, 'profile-desc')[0].textContent, 'Read-only review of the diff and tests');
  // Runtime and model follow the current host and the profile's agent.
  assert.equal(within(first, 'agent-runtime-name')[0].textContent, 'Claude');
  assert.equal(within(first, 'agent-runtime-host')[0].textContent, 'Prod');
  assert.equal(within(first, 'agent-model-name')[0].textContent, 'sonnet');
  assert.equal(within(first, 'model-tag')[0].textContent, r.t('runtimes.models.manualTag'));
  assert.equal(within(first, 'agent-recent')[0].textContent, '—');
  assert.equal(
    within(first, 'profile-actions')[0].children
      .filter((item) => item.tagName === 'BUTTON').length,
    3,
    'Use, edit and delete are offered on every row',
  );

  // A profile without a description falls back to its id, and custom runtimes
  // never carry a model.
  const second = cards[1];
  assert.equal(within(second, 'profile-agent')[0].textContent, 'Custom');
  assert.equal(within(second, 'profile-desc')[0].textContent, 'ap-2');
  assert.equal(within(second, 'agent-model-name')[0].textContent, r.t('runtimes.models.none'));
  assert.equal(within(second, 'agent-runtime-name')[0].textContent, 'Custom');

  // No profiles at all: a real empty state, not a silent gap.
  const empty = createRenderer({ profiles: [] });
  await empty.ready;
  await empty.runtimes.loadProfiles();
  assert.equal(empty.node('rt-profiles-list').children.length, 0);
  // The message itself is static markup (`data-i18n="profiles.empty"`); the
  // page only reveals it.
  assert.equal(empty.node('rt-profiles-empty').hidden, false);
  assert.equal(empty.node('rt-profiles-count').textContent, '0');

  // A file the backend could not read answers `{profiles: [], error}`. Saying
  // "no profiles" would hide a file the user has to fix.
  const corrupt = createRenderer({
    profiles: { profiles: [], error: 'agent-profiles.json is not valid JSON' },
  });
  await corrupt.ready;
  await corrupt.runtimes.loadProfiles();
  assert.equal(corrupt.runtimes.profilesError, 'agent-profiles.json is not valid JSON');
  assert.equal(corrupt.node('rt-profiles-error').hidden, false);
  assert.equal(corrupt.node('rt-profiles-error').textContent, 'agent-profiles.json is not valid JSON');
  assert.equal(corrupt.node('rt-profiles-empty').hidden, false);

  // A thrown list call lands in the same slot instead of failing the page.
  const failing = createRenderer({ profilesError: 'io error' });
  await failing.ready;
  await failing.runtimes.loadProfiles();
  assert.equal(failing.node('rt-profiles-error').textContent, 'io error');
  assert.equal(failing.node('rt-profiles-error').hidden, false);
});

test('a profile fills the dispatch form and travels with the request as profileId', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-1')],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  const card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  const useButton = within(card, 'profile-actions')[0].children[0];
  assert.equal(useButton.textContent, 'Use');

  // "Use" answers in the dispatch dialog: the page's current host is remote.
  useButton.listeners.click[0]({});
  assert.equal(r.node('dispatch-dialog').hidden, false);
  assert.equal(r.node('agents-host').value, 'conn-1');
  assert.equal(r.node('agents-profile').value, 'ap-1');
  assert.deepEqual(
    r.node('agents-profile').children.map((option) => option.textContent),
    ['None', 'Reviewer · Claude'],
  );
  assert.equal(r.node('agents-agent').value, 'claude');
  assert.equal(r.node('agents-model').value, 'sonnet');
  assert.equal(r.node('agents-cwd').value, '/srv/app');
  assert.equal(r.node('agents-timeout').value, '600');
  // claude runs through its own adapter: no sandbox/shell/custom fields.
  assert.equal(r.node('agents-sandbox-field').hidden, true);
  assert.equal(r.node('agents-shell-field').hidden, true);
  assert.equal(r.node('agents-custom-field').hidden, true);
  assert.equal(r.node('agents-prompt').value, '', 'a profile never fills the prompt');
  assert.equal(r.node('dispatch-runtime').textContent, 'Agent: Reviewer · Claude');
  assert.equal(
    r.node('agents-profile-hint').textContent,
    'Read-only review of the diff and tests · instructions 11 B',
  );

  // Clear keeps the profile: its defaults come back, the prompt goes away.
  r.node('agents-model').value = 'gpt-5';
  r.node('agents-clear').listeners.click[0]();
  assert.equal(r.node('agents-prompt').value, '');
  assert.equal(r.node('agents-model').value, 'sonnet');
  assert.equal(r.runtimes._dispatchProfile.id, 'ap-1');

  r.node('agents-prompt').value = 'fix the failing test';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'conn-1',
    agent: 'claude',
    prompt: 'fix the failing test',
    cwd: '/srv/app',
    model: 'sonnet',
    timeoutSec: 600,
    profileId: 'ap-1',
  }]);
  assert.equal(r.node('dispatch-dialog').hidden, true);

  // Choosing None forgets the selection only: the fields keep their explicit
  // values and the request no longer names a profile.
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(row, r.runtimes.profiles[0]), true);
  assert.equal(r.node('agents-profile').value, 'ap-1');
  r.node('agents-profile').value = '';
  r.node('agents-profile').listeners.change[0]();
  assert.equal(r.runtimes._dispatchProfile, null);
  assert.equal(r.node('agents-profile-hint').textContent, '');
  assert.equal(r.node('agents-model').value, 'sonnet', 'None does not reset the fields');
  assert.equal(r.node('dispatch-runtime').textContent, 'Runtime: Claude');
  r.node('agents-prompt').value = 'review the repo';
  await r.runtimes.start();
  assert.equal('profileId' in r.calls.start[1], false);
  // None keeps the fields the profile (or the user) left in place; only the
  // selection and the hint are forgotten.
  assert.equal(r.calls.start[1].agent, 'claude');
  assert.equal(r.calls.start[1].model, 'sonnet');
});

test('a slow pre-save list reply cannot overwrite the reloaded profiles', async () => {
  const r = createRenderer({ profiles: [], deferFirstProfileList: true });
  await r.ready;
  const stale = r.runtimes.loadProfiles();
  // The profile is saved while the first read is still in flight.
  r.setProfiles([storedProfile('ap-1')]);
  const fresh = r.runtimes.reloadProfiles();
  await fresh;
  assert.equal(r.runtimes.profiles.length, 1);
  assert.equal(r.runtimes.profiles[0].id, 'ap-1');
  // The older reply now lands with the empty pre-save list; it must be ignored
  // and must not render an empty strip over the saved profile.
  r.releaseProfileList();
  await stale;
  assert.equal(r.runtimes.profiles.length, 1);
  assert.equal(
    within(r.node('rt-profiles-list'), 'profile-card').length,
    1,
  );
});

test('a profile prefers a saved connection and needs one when the local switch is off', async () => {
  // The page's current host is local: "Use" falls back to the first saved
  // connection instead of refusing.
  const localFirst = createRenderer({
    profiles: [storedProfile('ap-1')],
    sessions: {},
    activeId: null,
    localActive: true,
  });
  await localFirst.ready;
  await localFirst.runtimes.loadProfiles();
  assert.equal(localFirst.runtimes.currentHostId(), 'local');
  assert.equal(localFirst.runtimes.profileHost(), 'conn-1');
  assert.equal(localFirst.runtimes.useProfile(localFirst.runtimes.profiles[0]), true);
  assert.equal(localFirst.node('agents-host').value, 'conn-1');

  // No connection at all and local dispatch off: the card says so and opens
  // nothing.
  const noHosts = createRenderer({
    profiles: [storedProfile('ap-1')],
    connections: [],
    sessions: {},
    activeId: null,
    localActive: true,
  });
  await noHosts.ready;
  await noHosts.runtimes.loadProfiles();
  assert.equal(noHosts.runtimes.profileHost(), null);
  assert.equal(noHosts.runtimes.useProfile(noHosts.runtimes.profiles[0]), false);
  assert.equal(noHosts.runtimes._dispatchOpen, false);
  assert.equal(noHosts.calls.toast[0][0], noHosts.t('runtimes.err.host'));

  // No connection at all but the switch is on: the local machine is the target.
  const localOnly = createRenderer({
    profiles: [storedProfile('ap-1')],
    connections: [],
    sessions: {},
    activeId: null,
    localActive: true,
    localHost: true,
  });
  await localOnly.ready;
  await localOnly.runtimes.loadProfiles();
  assert.equal(localOnly.runtimes.profileHost(), 'local');
  assert.equal(localOnly.runtimes.useProfile(localOnly.runtimes.profiles[0]), true);
  assert.equal(localOnly.node('agents-host').value, 'local');
});

test('explicit dispatch fields still win over the profile defaults', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-1', {
      name: 'Codex review',
      agent: 'codex',
      model: 'gpt-5',
      sandbox: 'read-only',
      instructions: '',
    })],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  assert.equal(r.runtimes.useProfile(r.runtimes.profiles[0]), true);
  assert.equal(r.node('agents-agent').value, 'codex');
  assert.equal(r.node('agents-sandbox').value, 'read-only');
  assert.equal(r.node('agents-sandbox-field').hidden, false);
  assert.equal(r.node('agents-profile-hint').textContent, 'Read-only review of the diff and tests · this agent has no instructions');

  r.node('agents-model').value = 'gpt-5-mini';
  r.node('agents-timeout').value = '120';
  r.node('agents-sandbox').value = 'workspace-write';
  r.node('agents-cwd').value = '/srv/other';
  r.node('agents-prompt').value = 'review';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'conn-1',
    agent: 'codex',
    prompt: 'review',
    cwd: '/srv/other',
    model: 'gpt-5-mini',
    sandbox: 'workspace-write',
    timeoutSec: 120,
    profileId: 'ap-1',
  }]);
});

test('the composed instructions plus prompt are measured against the prompt cap', async () => {
  // The textarea holds 33 000 bytes and the stored instructions 16 384: each
  // fits the 48 KiB cap, the composed prompt does not.
  const instructions = 'x'.repeat(16384);
  const profile = storedProfile('ap-1', { name: 'Verbose', instructions });
  const r = createRenderer({ profiles: [profile] });
  await r.ready;
  await r.runtimes.loadProfiles();
  assert.equal(r.runtimes.useProfile(r.runtimes.profiles[0]), true);
  r.node('agents-prompt').value = 'y'.repeat(33000);
  await r.runtimes.start();
  assert.equal(r.calls.start.length, 0);
  const combined = '<profile instructions: Verbose>\n' + instructions
    + '\n</profile instructions>\n\n' + 'y'.repeat(33000);
  assert.equal(r.node('agents-form-error').textContent,
    r.t('profiles.err.combined', { bytes: combined.length, max: 49152 }));
  assert.match(r.node('agents-form-error').textContent, /agent instructions and the prompt/i,
    'the error blames the composed prompt, not the textarea');

  // The same prompt without a profile is accepted, so the profile is why.
  const plainRun = createRenderer({ storage: cacheStorage({ 'conn-1': [codexEntry] }) });
  await plainRun.ready;
  plainRun.runtimes.openDispatch(plainRun.runtimes.rowByKey('builtin:codex', 'conn-1'));
  plainRun.node('agents-prompt').value = 'y'.repeat(33000);
  await plainRun.runtimes.start();
  assert.equal(plainRun.calls.start.length, 1);

  // Quotes are escaped in the JSON request, so they count twice: 16 000 bytes
  // of instructions plus 20 000 quotes stay under the raw cap but not the
  // escaped one.
  const quotes = createRenderer({
    profiles: [storedProfile('ap-1', { name: 'Verbose', instructions: 'x'.repeat(16000) })],
  });
  await quotes.ready;
  await quotes.runtimes.loadProfiles();
  quotes.runtimes.useProfile(quotes.runtimes.profiles[0]);
  const prompt = '"'.repeat(20000);
  quotes.node('agents-prompt').value = prompt;
  await quotes.runtimes.start();
  assert.equal(quotes.calls.start.length, 0);
  const escapedCombined = '<profile instructions: Verbose>\n' + 'x'.repeat(16000)
    + '\n</profile instructions>\n\n' + prompt;
  assert.ok(escapedCombined.length <= 49152, 'the raw size fits');
  const escaped = JSON.stringify(escapedCombined).length - 2;
  assert.ok(escaped > 49152, 'the escaped size does not');
  assert.equal(quotes.node('agents-form-error').textContent,
    quotes.t('profiles.err.combinedEscaped', { bytes: escaped, max: 49152 }));
});

test('the escaped prompt cap counts UTF-8 bytes, not UTF-16 code units', async () => {
  const r = createRenderer({ storage: cacheStorage({ 'conn-1': [codexEntry] }) });
  await r.ready;
  r.runtimes.openDispatch(r.runtimes.rowByKey('builtin:codex', 'conn-1'));
  // A non-ASCII character below the BMP is one JS code unit (so the old
  // `.length` check saw one byte) but three UTF-8 bytes; U+10000 is four
  // UTF-8 bytes in two code units. The JSON escape keeps both literal.
  const prompt = '\u1000'.repeat(16379) + '\u{10000}'.repeat(3) + '"'.repeat(3);
  assert.equal(prompt.length, 16388);
  assert.equal(Buffer.byteLength(prompt, 'utf8'), 49152);
  const escapedBytes = Buffer.byteLength(JSON.stringify(prompt).slice(1, -1), 'utf8');
  assert.equal(escapedBytes, 49155);
  r.node('agents-prompt').value = prompt;
  const checked = r.runtimes.validate();
  assert.equal(checked.error,
    r.t('agents.err.promptEscaped', { bytes: escapedBytes, max: 49152 }));
  // A prompt at the escaped-byte boundary is still accepted.
  const exact = '\u1000'.repeat(16384);
  assert.equal(Buffer.byteLength(exact, 'utf8'), 49152);
  r.node('agents-prompt').value = exact;
  assert.equal(r.runtimes.validate().error, undefined);
});

test('the profile editor validates input and saves camelCase fields without a revision', async () => {
  const r = createRenderer({ profiles: [storedProfile('ap-1')] });
  await r.ready;
  await r.runtimes.loadProfiles();

  // A new profile starts from the form's own defaults.
  assert.equal(r.runtimes.openProfile(null), true);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('rt-scrim').hidden, false);
  assert.equal(r.node('profile-title').textContent, 'New agent');
  assert.equal(r.node('profile-agent').value, 'codex');
  assert.equal(r.node('profile-timeout').value, '300');
  assert.equal(r.node('profile-sandbox').value, 'workspace-write');
  assert.equal(r.node('profile-shell-field').hidden, true);
  assert.equal(r.node('profile-custom-field').hidden, true);
  assert.equal(r.node('profile-instructions-count').textContent,
    r.t('profiles.instructionsBytes', { bytes: 0, max: 16384 }));

  // Every limit the backend enforces is named before the IPC call.
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent, r.t('profiles.err.name'));
  // The name is the instructions header: a break or NUL would forge its
  // boundary, so the page refuses it before the IPC call exactly like the
  // backend does.
  for (const badName of ['Deploy\nbot', 'Deploy\rbot', 'Deploy\0bot', 'Deploy<bot', 'Deploy>bot']) {
    r.node('profile-name').value = badName;
    assert.equal(await r.runtimes.saveProfile(), false, JSON.stringify(badName));
    assert.equal(r.node('profile-error').textContent, r.t('profiles.err.name'));
  }
  r.node('profile-name').value = 'Deploy bot';
  r.node('profile-model').value = '-bad';
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent, r.t('profiles.err.model'));
  r.node('profile-model').value = '';
  r.node('profile-cwd').value = 'two\nlines';
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent, r.t('profiles.err.cwd'));
  r.node('profile-cwd').value = '/srv/app';
  r.node('profile-timeout').value = '90000';
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent, r.t('profiles.err.timeout'));
  r.node('profile-timeout').value = '60';
  r.node('profile-agent').value = 'custom';
  r.node('profile-agent').listeners.change[0]();
  assert.equal(r.node('profile-shell-field').hidden, false);
  assert.equal(r.node('profile-custom-field').hidden, false);
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent, r.t('profiles.err.customCommand'));
  r.node('profile-custom-command').value = 'deploy-bot "${SRS_AGENT_PROMPT_FILE}"';
  r.node('profile-shell').value = 'powershell';
  r.node('profile-instructions').value = 'z'.repeat(17000);
  r.node('profile-instructions').listeners.input[0]();
  assert.match(r.node('profile-instructions-count').textContent, /17000 \/ 16384/);
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-error').textContent,
    r.t('profiles.err.instructions', { bytes: 17000, max: 16384 }));
  assert.equal(r.calls.profileSave.length, 0, 'nothing invalid reaches the backend');

  // A valid new profile sends camelCase fields only, with no revision.
  r.node('profile-description').value = ' Ships the build ';
  r.node('profile-instructions').value = '  Ship carefully.  ';
  r.node('profile-timeout').value = '0';
  const listsBefore = r.calls.profileList;
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave.length, 1);
  assert.deepEqual(r.calls.profileSave[0], {
    name: 'Deploy bot',
    description: 'Ships the build',
    agent: 'custom',
    model: null,
    sandbox: 'workspace-write',
    shell: 'powershell',
    cwd: '/srv/app',
    timeoutSec: 0,
    customCommand: 'deploy-bot "${SRS_AGENT_PROMPT_FILE}"',
    instructions: 'Ship carefully.',
  });
  assert.equal(r.node('profile-dialog').hidden, true);
  assert.equal(r.node('rt-scrim').hidden, true);
  assert.ok(r.calls.profileList > listsBefore, 'the strip reloads after a save');
  assert.equal(r.calls.toast[0][0], 'Saved agent Deploy bot');

  // Editing keeps the id, always stores POSIX (the built-ins need it) and
  // never sends the display-only revision back.
  assert.equal(r.runtimes.openProfile(r.runtimes.profiles[0]), true);
  assert.equal(r.node('profile-title').textContent, 'Edit agent');
  assert.equal(r.node('profile-name').value, 'Reviewer');
  assert.equal(r.node('profile-shell-field').hidden, true);
  assert.equal(await r.runtimes.saveProfile(), true);
  const edited = r.calls.profileSave[1];
  assert.deepEqual(edited, {
    name: 'Reviewer',
    description: 'Read-only review of the diff and tests',
    agent: 'claude',
    model: 'sonnet',
    sandbox: 'read-only',
    shell: 'posix',
    cwd: '/srv/app',
    timeoutSec: 600,
    customCommand: null,
    instructions: 'Cite files.',
    id: 'ap-1',
  });
  assert.equal('revision' in edited, false);
});

test('a failed profile save stays in the dialog with the backend message', async () => {
  const r = createRenderer({ profileSaveError: 'disk full' });
  await r.ready;
  r.runtimes.openProfile(null);
  r.node('profile-name').value = 'Reviewer';
  assert.equal(await r.runtimes.saveProfile(), false);
  assert.equal(r.node('profile-dialog').hidden, false, 'the dialog stays open to fix it');
  assert.equal(r.node('profile-error').textContent, r.t('profiles.saveError', { message: 'disk full' }));
  assert.equal(r.calls.toast.length, 0);
});

test('deleting a profile confirms first, then calls remove with its id', async () => {
  const r = createRenderer({ profiles: [storedProfile('ap-1')] });
  await r.ready;
  await r.runtimes.loadProfiles();
  assert.equal(await r.runtimes.removeProfile(r.runtimes.profiles[0]), true);
  assert.deepEqual(r.calls.profileRemove, ['ap-1']);
  assert.equal(r.calls.toast[r.calls.toast.length - 1][0], 'Deleted agent Reviewer');

  const cancelled = createRenderer({ profiles: [storedProfile('ap-1')], confirm: false });
  await cancelled.ready;
  await cancelled.runtimes.loadProfiles();
  assert.equal(await cancelled.runtimes.removeProfile(cancelled.runtimes.profiles[0]), false);
  assert.deepEqual(cancelled.calls.profileRemove, []);

  const failing = createRenderer({ profiles: [storedProfile('ap-1')], profileRemoveError: 'disk full' });
  await failing.ready;
  await failing.runtimes.loadProfiles();
  assert.equal(await failing.runtimes.removeProfile(failing.runtimes.profiles[0]), false);
  assert.deepEqual(failing.calls.profileRemove, ['ap-1']);
  assert.equal(failing.calls.toast[failing.calls.toast.length - 1][0],
    failing.t('profiles.deleteError', { message: 'disk full' }));
});

test('the bridge sends the camelCase runtime arguments the backend expects', async () => {
  const calls = [];
  const context = vm.createContext({
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (...args) => {
          calls.push(JSON.parse(JSON.stringify(args)));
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

  const runtime = { id: 'rt-1', hostId: 'conn-1', name: 'Bot', kind: 'custom', command: 'bot', args: [] };
  await context.window.api.runtimes.save(runtime);
  await context.window.api.runtimes.remove('rt-1');
  await context.window.api.runtimes.list();
  await context.window.api.runtimes.inventory();
  await context.window.api.runtimes.probe('conn-1');
  await context.window.api.runtimes.models('conn-1', 'codex');

  const profile = { id: 'ap-1', name: 'Reviewer', agent: 'claude' };
  await context.window.api.profiles.save(profile);
  // The id is a string on the wire even when the caller passes a number.
  await context.window.api.profiles.remove(7);
  await context.window.api.profiles.list();

  assert.deepEqual(calls[5], ['agent_runtime_models', { hostId: 'conn-1', agent: 'codex' }],
    'api.rs declares agent_runtime_models(host_id, agent), exposed as hostId/agent');
  assert.deepEqual(calls[6], ['agent_profile_save', { profile }]);
  assert.deepEqual(calls[7], ['agent_profile_delete', { profileId: '7' }]);
  assert.deepEqual(calls[8], ['agent_profiles_list', {}]);

  assert.deepEqual(calls[0], ['agent_runtime_save', { runtime }]);
  assert.deepEqual(calls[1], ['agent_runtime_delete', { runtimeId: 'rt-1' }],
    'api.rs declares agent_runtime_delete(runtime_id), which Tauri exposes as runtimeId');
  assert.deepEqual(calls[2], ['agent_runtimes_list', {}]);
  assert.deepEqual(calls[3], ['agent_runtimes_inventory', {}],
    'the descriptor table comes from the backend, not from a renderer copy');
  assert.deepEqual(calls[4], ['agent_runtimes_probe', { hostId: 'conn-1' }],
    'api.rs declares agent_runtimes_probe(host_id), which Tauri exposes as hostId');
});

test('delegates are offered for local dispatches only and forwarded when non-empty', async () => {
  const r = createRenderer({
    localHost: true,
    sessions: {},
    storage: cacheStorage({ 'conn-1': [codexEntry], local: [codexEntry] }),
    profiles: [
      storedProfile('ap-lead', { name: 'Leader', agent: 'codex' }),
      storedProfile('ap-a', { name: 'Reviewer', agent: 'claude' }),
      storedProfile('ap-b', { name: 'Deploy bot', agent: 'custom' }),
    ],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  const localRow = r.runtimes.rowByKey('builtin:codex', 'local');

  // A remote dispatch neither shows the field nor sends the key.
  const remoteRow = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(remoteRow), true);
  assert.equal(r.node('agents-host').value, 'conn-1');
  assert.equal(r.node('agents-delegates-field').hidden, true);
  assert.equal(r.node('agents-delegates-list').children.length, 0);
  // Even a selection smuggled in never reaches a remote request.
  r.runtimes._dispatchDelegates = ['ap-a'];
  r.node('agents-prompt').value = 'remote work';
  const remoteChecked = r.runtimes.validate();
  assert.equal(remoteChecked.error, undefined);
  assert.equal('delegates' in remoteChecked.request, false);
  r.runtimes.closeDispatch();
  assert.deepEqual(plain(r.runtimes._dispatchDelegates), []);

  // Local: every saved profile is a candidate while there is no leader profile.
  assert.equal(r.runtimes.openDispatch(localRow), true);
  assert.equal(r.node('agents-host').value, 'local');
  assert.equal(r.node('agents-delegates-field').hidden, false);
  const rowsOf = () => r.node('agents-delegates-list').children.map((label) => label.children[1].textContent);
  assert.deepEqual(rowsOf(), ['Leader · Codex', 'Reviewer · Claude', 'Deploy bot · Custom']);
  assert.equal(r.node('agents-delegates-empty').hidden, true);

  const box = (index) => r.node('agents-delegates-list').children[index].children[0];
  box(1).checked = true;
  box(1).listeners.change[0]();
  box(2).checked = true;
  box(2).listeners.change[0]();
  r.node('agents-prompt').value = 'delegate the review';
  await r.runtimes.start();
  assert.deepEqual(r.calls.start, [{
    host: 'local',
    agent: 'codex',
    prompt: 'delegate the review',
    sandbox: 'workspace-write',
    timeoutSec: 300,
    delegates: ['ap-a', 'ap-b'],
  }]);
  // Closing resets the selection so the next dialog starts clean.
  assert.deepEqual(plain(r.runtimes._dispatchDelegates), []);
  assert.equal(r.node('agents-delegates-field').hidden, true);

  // With a leader profile the leader itself is not a candidate, and switching
  // to a selected member prunes it (a leader cannot delegate to itself).
  assert.equal(r.runtimes.openDispatch(localRow, r.runtimes.profiles[0]), true);
  assert.deepEqual(rowsOf(), ['Reviewer · Claude', 'Deploy bot · Custom']);
  box(0).checked = true;
  box(0).listeners.change[0]();
  assert.deepEqual(plain(r.runtimes._dispatchDelegates), ['ap-a']);
  r.node('agents-profile').value = 'ap-a';
  r.node('agents-profile').listeners.change[0]();
  assert.deepEqual(rowsOf(), ['Leader · Codex', 'Deploy bot · Custom']);
  assert.deepEqual(plain(r.runtimes._dispatchDelegates), []);
  assert.equal(r.node('agents-delegates-list').children[0].children[0].checked, false);
  box(1).checked = true;
  box(1).listeners.change[0]();
  r.node('agents-prompt').value = 'review with a helper';
  const localChecked = r.runtimes.validate();
  assert.deepEqual(plain(localChecked.request.delegates), ['ap-b']);
  assert.equal(localChecked.request.profileId, 'ap-a');

  // Leaving local hides the field and prunes the selections.
  r.node('agents-host').value = 'conn-1';
  r.node('agents-host').listeners.change[0]();
  assert.equal(r.node('agents-delegates-field').hidden, true);
  assert.deepEqual(plain(r.runtimes._dispatchDelegates), []);
  r.runtimes.closeDispatch();
});

test('a local dispatch without other profiles says there is nobody to delegate to', async () => {
  const r = createRenderer({
    localHost: true,
    sessions: {},
    storage: cacheStorage({ local: [codexEntry] }),
    profiles: [storedProfile('ap-lead')],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  const localRow = r.runtimes.rowByKey('builtin:codex', 'local');
  assert.equal(r.runtimes.openDispatch(localRow, r.runtimes.profiles[0]), true);
  assert.equal(r.node('agents-delegates-field').hidden, false);
  assert.equal(r.node('agents-delegates-list').children.length, 0);
  assert.equal(r.node('agents-delegates-empty').hidden, false);
  // Without a leader profile the only saved profile is a valid member.
  r.runtimes.closeDispatch();
  assert.equal(r.runtimes.openDispatch(localRow), true);
  assert.deepEqual(
    r.node('agents-delegates-list').children.map((label) => label.children[1].textContent),
    ['Reviewer · Claude'],
  );
  assert.equal(r.node('agents-delegates-empty').hidden, true);
});

test('model dropdown fetches once, caches for 30 minutes and keeps manual entry', async () => {
  const modelList = [
    { id: 'gpt-5', label: 'GPT-5', provider: 'openai' },
    { id: 'gpt-5-mini' },
  ];
  const r = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: { 'conn-1|codex': { hostId: 'conn-1', agent: 'codex', models: modelList } },
  });
  await r.ready;
  r.runtimes.openProfile(null);
  // Opening the editor starts the fetch; a second caller joins the same
  // in-flight request instead of calling the bridge again.
  const p1 = r.runtimes.fetchModels('conn-1', 'codex', { force: false });
  const p2 = r.runtimes.fetchModels('conn-1', 'codex', { force: false });
  assert.equal(p1, p2);
  const first = await p1;
  await tick();
  assert.deepEqual(plain(r.calls.models), [['conn-1', 'codex']]);
  assert.equal(first.status, 'ok');
  assert.equal(first.fromCache, false);
  assert.deepEqual(plain(first.models), [
    { id: 'gpt-5', label: 'GPT-5', provider: 'openai' },
    { id: 'gpt-5-mini', label: 'gpt-5-mini' },
  ]);
  const stored = JSON.parse(r.storage.get(MODELS_KEY));
  assert.equal(stored.version, 1);
  assert.deepEqual(plain(stored.hosts['conn-1'].codex.models.map((model) => model.id)),
    ['gpt-5', 'gpt-5-mini']);
  assert.ok(Number.isFinite(stored.hosts['conn-1'].codex.at));
  assert.equal(r.node('profile-model').disabled, false);
  assert.equal(r.node('profile-model').value, '');
  assert.equal(r.node('profile-model-hint').textContent,
    r.t('runtimes.models.hostHint', { host: 'Prod' }));

  // The combo button opens the menu: options carry label/id/provider, the
  // filter narrows them, and picking one writes the input and closes.
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, false);
  assert.equal(r.node('profile-model-toggle').attrs['aria-expanded'], 'true');
  assert.equal(r.node('profile-model-status').textContent,
    r.t('runtimes.models.fromCache', {
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(r.runtimes.modelSnapshot('conn-1', 'codex').at),
    }));
  let options = within(r.node('profile-model-options'), 'model-option');
  assert.equal(options.length, 2);
  assert.equal(within(options[0], 'model-option-label')[0].textContent, 'GPT-5');
  assert.equal(within(options[0], 'model-option-id')[0].textContent, 'gpt-5');
  assert.equal(within(options[0], 'model-option-provider')[0].textContent, 'openai');
  assert.equal(within(options[1], 'model-option-id').length, 0,
    'when the label is the id there is no duplicate line');
  r.node('profile-model-filter').value = 'mini';
  r.node('profile-model-filter').listeners.input[0]();
  options = within(r.node('profile-model-options'), 'model-option');
  assert.equal(options.length, 1);
  assert.equal(options[0]['data-id'], 'gpt-5-mini');
  r.node('profile-model-filter').value = 'nope';
  r.node('profile-model-filter').listeners.input[0]();
  assert.equal(within(r.node('profile-model-options'), 'model-empty')[0].textContent,
    r.t('runtimes.models.noMatch'));
  r.node('profile-model-filter').value = '';
  r.node('profile-model-filter').listeners.input[0]();
  options = within(r.node('profile-model-options'), 'model-option');
  options[1].listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model').value, 'gpt-5-mini');
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.node('profile-model').focused, true);

  // Reopening uses the cache (no second call); refresh forces a new request
  // and replaces the cache entry.
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.calls.models.length, 1);
  r.setModelsResponder(async (hostId, agent) => ({
    hostId, agent, models: [{ id: 'gpt-6', label: 'GPT-6' }],
  }));
  r.node('profile-model-refresh').listeners.click[0]();
  await tick();
  await tick();
  assert.equal(r.calls.models.length, 2);
  assert.equal(r.node('profile-model-menu').hidden, false);
  options = within(r.node('profile-model-options'), 'model-option');
  assert.equal(options.length, 1);
  assert.equal(options[0]['data-id'], 'gpt-6');
  assert.equal(r.node('profile-model-status').textContent,
    r.t('runtimes.models.fromLive', { source: 'Codex' }));
  const refreshed = JSON.parse(r.storage.get(MODELS_KEY));
  assert.deepEqual(plain(refreshed.hosts['conn-1'].codex.models.map((model) => model.id)),
    ['gpt-6']);
  options[0].listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model').value, 'gpt-6');
  assert.equal(r.node('profile-model-menu').hidden, true);

  // Manual entry stays open through the menu's manual button and the payload
  // carries the chosen (trimmed) model.
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  r.node('profile-model-manual').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.node('profile-model').focused, true);
  r.node('profile-name').value = 'Picked';
  r.node('profile-model').value = '  gpt-6  ';
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave.length, 1);
  assert.equal(r.calls.profileSave[0].model, 'gpt-6');
  assert.equal(r.calls.profileSave[0].agent, 'codex');

  // A fresh cache entry (29 minutes old) is served without touching the API,
  // and the menu shows the source and cache age.
  const freshAt = Date.now() - 29 * 60 * 1000 - 500;
  const hit = createRenderer({
    storage: {
      ...cacheStorage({ 'conn-1': [codexEntry] }),
      ...modelCacheStorage({
        'conn-1': { codex: modelCacheRecord(freshAt, [{ id: 'cached-29', label: 'Cached 29' }]) },
      }),
    },
    models: { 'conn-1|codex': { hostId: 'conn-1', agent: 'codex', models: [{ id: 'remote' }] } },
  });
  await hit.ready;
  const snap = await hit.runtimes.fetchModels('conn-1', 'codex', { force: false });
  assert.equal(hit.calls.models.length, 0);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.fromCache, true);
  assert.deepEqual(plain(snap.models.map((model) => model.id)), ['cached-29']);
  hit.runtimes.openProfile(null);
  hit.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(hit.node('profile-model-options').children.length, 1);
  assert.equal(hit.node('profile-model-status').textContent,
    hit.t('runtimes.models.fromCache', {
      source: 'Codex',
      minutes: hit.runtimes.modelCacheMinutes(freshAt),
    }));
  assert.equal(hit.runtimes.modelCacheMinutes(freshAt), 29);

  // After 30 minutes the entry is stale: a normal request calls the API and
  // replaces the cache.
  const staleAt = Date.now() - 31 * 60 * 1000;
  const expired = createRenderer({
    storage: {
      ...cacheStorage({ 'conn-1': [codexEntry] }),
      ...modelCacheStorage({
        'conn-1': { codex: modelCacheRecord(staleAt, [{ id: 'cached-31' }]) },
      }),
    },
    models: { 'conn-1|codex': { hostId: 'conn-1', agent: 'codex', models: [{ id: 'remote-fresh' }] } },
  });
  await expired.ready;
  const fresh = await expired.runtimes.fetchModels('conn-1', 'codex', { force: false });
  assert.equal(expired.calls.models.length, 1);
  assert.equal(fresh.fromCache, false);
  assert.deepEqual(plain(fresh.models.map((model) => model.id)), ['remote-fresh']);
  const replaced = JSON.parse(expired.storage.get(MODELS_KEY));
  assert.deepEqual(plain(replaced.hosts['conn-1'].codex.models.map((model) => model.id)),
    ['remote-fresh']);
  assert.ok(replaced.hosts['conn-1'].codex.at > staleAt);
});

test('model failures fall back to cached models with a warning and never block manual entry', async () => {
  const cachedAt = Date.now() - 45 * 60 * 1000;
  const r = createRenderer({
    storage: {
      ...cacheStorage({ 'conn-1': [codexEntry] }),
      ...modelCacheStorage({
        'conn-1': { codex: modelCacheRecord(cachedAt, [{ id: 'cached-1', label: 'Cached One' }]) },
      }),
    },
    modelsError: 'models endpoint down',
  });
  await r.ready;
  r.runtimes.openProfile(null);
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.calls.models.length, 1, 'the menu joined the open request instead of refetching');
  const snap = r.runtimes.modelSnapshot('conn-1', 'codex');
  assert.equal(snap.status, 'error');
  assert.equal(snap.fromCache, true);
  assert.deepEqual(plain(snap.models.map((model) => model.id)), ['cached-1']);
  assert.equal(r.node('profile-model-menu').hidden, false);
  assert.equal(r.node('profile-model-status').textContent,
    r.t('runtimes.models.errorCacheReason', {
      message: 'models endpoint down',
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(cachedAt),
    }));
  assert.equal(within(r.node('profile-model-options'), 'model-option').length, 1);
  assert.equal(r.node('profile-model').disabled, false);
  // Manual entry still works through the menu button and the save.
  r.node('profile-model-manual').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.node('profile-model').focused, true);
  r.node('profile-name').value = 'Manual';
  r.node('profile-model').value = 'manual-model';
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].model, 'manual-model');

  // With no cache the failure is shown plainly and the input stays usable.
  const none = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    modelsError: 'models endpoint down',
  });
  await none.ready;
  none.runtimes.openProfile(null);
  none.node('profile-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(none.calls.models.length, 1);
  assert.equal(none.node('profile-model-status').textContent,
    none.t('runtimes.models.errorReason', { message: 'models endpoint down' }));
  assert.equal(within(none.node('profile-model-options'), 'model-option').length, 0);
  assert.equal(none.node('profile-model').disabled, false);
  none.node('profile-name').value = 'Manual';
  none.node('profile-model').value = 'typed-by-hand';
  assert.equal(none.runtimes.validateProfile().profile.model, 'typed-by-hand');
});

test('claude, gemini and custom never call the models API and keep manual models', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-claude', { name: 'Reviewer', agent: 'claude', model: 'sonnet' })],
    storage: cacheStorage({ 'conn-1': [probeEntry('claude', '/usr/bin/claude', 'claude 1.0', 'path')] }),
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();

  // Profile editor: claude shows the unsupported hint, no refresh, editable.
  r.runtimes.openProfile(r.runtimes.profiles[0]);
  assert.equal(r.calls.models.length, 0);
  assert.equal(r.node('profile-model').disabled, false);
  assert.equal(r.node('profile-model').value, 'sonnet');
  assert.equal(r.node('profile-model-hint').textContent,
    r.t('runtimes.models.unsupported'));
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, false);
  assert.equal(r.node('profile-model-status').textContent, r.t('runtimes.models.unsupported'));
  assert.equal(within(r.node('profile-model-options'), 'model-option').length, 0);
  assert.equal(r.node('profile-model-refresh').disabled, true);
  assert.equal(r.calls.models.length, 0);
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, true);
  r.node('profile-model').value = 'sonnet';
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].model, 'sonnet');
  assert.equal(r.calls.models.length, 0);

  // Gemini is not in the UI selects, but the contract holds at the API layer.
  const gemini = await r.runtimes.fetchModels('conn-1', 'gemini', { force: true });
  assert.equal(gemini.status, 'unsupported');
  const unknown = await r.runtimes.fetchModels('conn-1', 'mystery', { force: true });
  assert.equal(unknown.status, 'unsupported');
  assert.equal(r.calls.models.length, 0);

  // Switching to custom clears and disables the model; the saved profile sends
  // model: null and never calls the models API.
  r.runtimes.openProfile(r.runtimes.profiles[0]);
  r.node('profile-model').value = 'sonnet';
  r.node('profile-agent').value = 'custom';
  r.node('profile-agent').listeners.change[0]();
  assert.equal(r.node('profile-model').disabled, true);
  assert.equal(r.node('profile-model').value, '');
  assert.equal(r.node('profile-model-toggle').disabled, true);
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.node('profile-model-hint').textContent, r.t('agents.customNoModel'));
  r.node('profile-custom-command').value = 'deploy-bot "${SRS_AGENT_PROMPT_FILE}"';
  assert.equal(r.runtimes.validateProfile().profile.model, null);
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].agent, 'custom');
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].model, null);
  assert.equal(r.calls.models.length, 0);

  // Dispatch dialog: claude never calls models, manual input is sent; custom
  // disables the input and omits the key from the request.
  const claudeRow = {
    hostId: 'conn-1', kind: 'claude', name: 'Claude', command: 'claude',
    cwd: null, timeoutSec: null, local: false,
  };
  assert.equal(r.runtimes.openDispatch(claudeRow), true);
  assert.equal(r.calls.models.length, 0);
  assert.equal(r.node('agents-model').disabled, false);
  assert.equal(r.node('agents-model-hint').textContent,
    r.t('runtimes.models.unsupported'));
  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model-status').textContent, r.t('runtimes.models.unsupported'));
  assert.equal(r.node('agents-model-refresh').disabled, true);
  r.node('agents-model-manual').listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model-menu').hidden, true);
  assert.equal(r.node('agents-model').focused, true);
  r.node('agents-model').value = 'sonnet';
  r.node('agents-prompt').value = 'review this repo';
  await r.runtimes.start();
  assert.equal(r.calls.start[r.calls.start.length - 1].model, 'sonnet');
  assert.equal(r.calls.start[r.calls.start.length - 1].agent, 'claude');
  assert.equal(r.calls.models.length, 0);

  const customRow = {
    hostId: 'conn-1', kind: 'custom', name: 'Bot', command: 'bot', args: [],
    cwd: null, timeoutSec: null, local: false,
  };
  assert.equal(r.runtimes.openDispatch(customRow), true);
  assert.equal(r.node('agents-model').disabled, true);
  assert.equal(r.node('agents-model-toggle').disabled, true);
  assert.equal(r.node('agents-model-hint').textContent, r.t('agents.customNoModel'));
  // Even a value smuggled into the disabled input never reaches the request.
  r.node('agents-model').value = 'should-not-send';
  r.node('agents-prompt').value = 'run custom';
  r.node('agents-custom-command').value = 'bot "${SRS_AGENT_PROMPT_FILE}"';
  const checked = r.runtimes.validate();
  assert.equal(checked.error, undefined);
  assert.equal('model' in checked.request, false);
  assert.equal(checked.request.customCommand, 'bot "${SRS_AGENT_PROMPT_FILE}"');
  assert.equal(r.calls.models.length, 0);
  r.runtimes.closeDispatch();
});

test('dispatch model dropdown writes the chosen model into the request', async () => {
  const r = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [
          { id: 'gpt-5', label: 'GPT-5' },
          { id: 'gpt-5-mini', label: 'GPT-5 mini' },
        ],
      },
    },
  });
  await r.ready;
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(row), true);
  await tick();
  await tick();
  assert.deepEqual(plain(r.calls.models), [['conn-1', 'codex']]);
  assert.equal(r.node('agents-model-hint').textContent,
    r.t('runtimes.models.hostHint', { host: 'Prod' }));

  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model-menu').hidden, false);
  let options = within(r.node('agents-model-options'), 'model-option');
  assert.equal(options.length, 2);
  assert.equal(within(options[0], 'model-option-label')[0].textContent, 'GPT-5');
  assert.equal(options[1]['data-id'], 'gpt-5-mini');
  r.node('agents-model-filter').value = 'mini';
  r.node('agents-model-filter').listeners.input[0]();
  options = within(r.node('agents-model-options'), 'model-option');
  assert.equal(options.length, 1);
  options[0].listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model').value, 'gpt-5-mini');
  assert.equal(r.node('agents-model-menu').hidden, true);
  assert.equal(r.node('agents-model').focused, true);

  // Refreshing from the menu forces a request and updates the options.
  r.setModelsResponder(async (hostId, agent) => ({
    hostId, agent, models: [{ id: 'gpt-6', label: 'GPT-6' }],
  }));
  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  r.node('agents-model-refresh').listeners.click[0]();
  await tick();
  await tick();
  assert.equal(r.calls.models.length, 2);
  options = within(r.node('agents-model-options'), 'model-option');
  assert.equal(options.length, 1);
  assert.equal(options[0]['data-id'], 'gpt-6');
  r.node('agents-model-manual').listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model-menu').hidden, true);
  assert.equal(r.node('agents-model').focused, true);

  // Manual typing (trimmed) reaches the request.
  r.node('agents-model').value = '  gpt-5-mini  ';
  r.node('agents-prompt').value = 'review';
  const checked = r.runtimes.validate();
  assert.equal(checked.error, undefined);
  assert.equal(checked.request.model, 'gpt-5-mini');
  await r.runtimes.start();
  assert.equal(r.calls.start.length, 1);
  assert.equal(r.calls.start[0].model, 'gpt-5-mini');
  assert.equal(r.calls.start[0].agent, 'codex');

  // The same validation as profiles: no leading dash, at most 128 UTF-8 bytes.
  assert.equal(r.runtimes.openDispatch(row), true);
  r.node('agents-prompt').value = 'check';
  for (const bad of ['-bad', '  -bad  ', 'a'.repeat(129), '模'.repeat(43)]) {
    r.node('agents-model').value = bad;
    assert.equal(r.runtimes.validate().error, r.t('agents.err.model'), bad);
  }
  for (const good of ['a'.repeat(128), '模'.repeat(42)]) {
    r.node('agents-model').value = good;
    assert.equal(r.runtimes.validate().error, undefined, good);
  }
  r.node('agents-model').value = '   ';
  const empty = r.runtimes.validate();
  assert.equal(empty.error, undefined);
  assert.equal('model' in empty.request, false);
  r.runtimes.closeDispatch();
});

test('Pi model dropdowns show and save the bare model name without the provider prefix', async () => {
  const piModels = [
    { id: 'qwen-token-plan-cn/qwen3.8-max', label: 'qwen3.8-max', provider: 'qwen-token-plan-cn' },
    { id: 'qwen-token-plan-cn/qwen3.8-mini', label: 'qwen3.8-mini', provider: 'qwen-token-plan-cn' },
  ];
  const piProfile = (extra) => storedProfile('ap-pi', {
    name: 'Pi Coder', agent: 'pi', model: 'old-model', ...extra,
  });

  // Profile editor: the option shows label and provider separately, the pick
  // writes the bare label and the saved payload carries it.
  const editor = createRenderer({
    profiles: [piProfile()],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    models: { 'conn-1|pi': { hostId: 'conn-1', agent: 'pi', models: piModels } },
  });
  await editor.ready;
  await editor.runtimes.loadProfiles();
  editor.runtimes.render();
  editor.runtimes.openProfile(editor.runtimes.profiles[0]);
  await editor.runtimes.fetchModels('conn-1', 'pi', { force: false });
  await tick();
  editor.node('profile-model-toggle').listeners.click[0](clickEvent);
  let options = within(editor.node('profile-model-options'), 'model-option');
  assert.equal(options.length, 2);
  assert.equal(within(options[0], 'model-option-label')[0].textContent, 'qwen3.8-max');
  assert.equal(within(options[0], 'model-option-id').length, 0,
    'the provider/model id is not repeated as a second model name line');
  assert.equal(within(options[0], 'model-option-provider')[0].textContent, 'qwen-token-plan-cn');
  assert.equal(options[0].title, 'qwen3.8-max · qwen-token-plan-cn');
  assert.equal(options[0].textContent.includes('qwen-token-plan-cn/qwen3.8-max'), false);
  assert.equal(options[0]['data-id'], 'qwen-token-plan-cn/qwen3.8-max');
  options[0].listeners.click[0](clickEvent);
  assert.equal(editor.node('profile-model').value, 'qwen3.8-max');
  assert.equal(editor.node('profile-model-menu').hidden, true);
  assert.equal(await editor.runtimes.saveProfile(), true);
  assert.equal(editor.calls.profileSave[editor.calls.profileSave.length - 1].model, 'qwen3.8-max');
  assert.equal(editor.calls.profileSave[editor.calls.profileSave.length - 1].agent, 'pi');

  // Reopening with the saved bare name highlights the matching option.
  editor.runtimes.openProfile(editor.runtimes.profiles[0]);
  await tick();
  assert.equal(editor.node('profile-model').value, 'qwen3.8-max');
  editor.node('profile-model-toggle').listeners.click[0](clickEvent);
  options = within(editor.node('profile-model-options'), 'model-option');
  assert.equal(hasClass(options[0], 'selected'), true);
  assert.equal(options[0]['aria-selected'], 'true');
  assert.equal(hasClass(options[1], 'selected'), false);
  editor.runtimes.closeProfile();

  // Inline row chip: picking saves the bare label and repaints the chip.
  const row = createRenderer({
    profiles: [piProfile()],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    models: { 'conn-1|pi': { hostId: 'conn-1', agent: 'pi', models: piModels } },
  });
  await row.ready;
  await row.runtimes.loadProfiles();
  row.runtimes.render();
  const chip = within(row.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await row.runtimes.fetchModels('conn-1', 'pi', { force: false });
  await tick();
  const option = within(row.node('rt-profiles-list'), 'model-option')
    .find((item) => item['data-id'] === 'qwen-token-plan-cn/qwen3.8-max');
  assert.ok(option);
  assert.equal(within(option, 'model-option-id').length, 0);
  assert.equal(option.title, 'qwen3.8-max · qwen-token-plan-cn');
  option.listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(row.calls.profileSave.length, 1);
  assert.equal(row.calls.profileSave[0].model, 'qwen3.8-max');
  const card = within(row.node('rt-profiles-list'), 'profile-card')[0];
  assert.equal(within(card, 'agent-model-name')[0].textContent, 'qwen3.8-max');
  assert.equal(row.runtimes.profiles[0].model, 'qwen3.8-max');

  // Dispatch dialog: picking a Pi entry writes the bare label into the form.
  const dispatch = createRenderer({
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    models: { 'conn-1|pi': { hostId: 'conn-1', agent: 'pi', models: piModels } },
  });
  await dispatch.ready;
  const builtinPi = dispatch.runtimes.rowByKey('builtin:pi', 'conn-1');
  assert.equal(dispatch.runtimes.openDispatch(builtinPi), true);
  await dispatch.runtimes.fetchModels('conn-1', 'pi', { force: false });
  await tick();
  dispatch.node('agents-model-toggle').listeners.click[0](clickEvent);
  const dispatchOptions = within(dispatch.node('agents-model-options'), 'model-option');
  assert.equal(dispatchOptions.length, 2);
  assert.equal(within(dispatchOptions[0], 'model-option-id').length, 0);
  assert.equal(dispatchOptions[0].title, 'qwen3.8-max · qwen-token-plan-cn');
  dispatchOptions[0].listeners.click[0](clickEvent);
  assert.equal(dispatch.node('agents-model').value, 'qwen3.8-max');
  assert.equal(dispatch.node('agents-model-menu').hidden, true);
  dispatch.runtimes.closeDispatch();

  // Regression: Codex entries with a provider keep their real id, not the label.
  const codex = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
      },
    },
  });
  await codex.ready;
  codex.runtimes.openProfile(null);
  await codex.runtimes.fetchModels('conn-1', 'codex', { force: false });
  await tick();
  codex.node('profile-model-toggle').listeners.click[0](clickEvent);
  const codexOptions = within(codex.node('profile-model-options'), 'model-option');
  assert.equal(within(codexOptions[0], 'model-option-id')[0].textContent, 'gpt-5',
    'ids that are not provider/label still show their id line');
  assert.equal(codexOptions[0].title, 'gpt-5 · openai');
  codexOptions[0].listeners.click[0](clickEvent);
  assert.equal(codex.node('profile-model').value, 'gpt-5');
  codex.node('profile-name').value = 'Codex Picker';
  assert.equal(await codex.runtimes.saveProfile(), true);
  assert.equal(codex.calls.profileSave[codex.calls.profileSave.length - 1].model, 'gpt-5');
});

test('a legacy Pi provider/model value normalizes only on an exact snapshot match', async () => {
  const piModels = [
    { id: 'qwen-token-plan-cn/qwen3.8-max', label: 'qwen3.8-max', provider: 'qwen-token-plan-cn' },
  ];
  const legacy = storedProfile('ap-pi', {
    name: 'Pi Legacy', agent: 'pi', model: 'qwen-token-plan-cn/qwen3.8-max',
  });
  const cachedAt = Date.now() - 10 * 60 * 1000;

  // With the model list already cached the row chip, editor and dispatch form
  // show the bare label without waiting for a live probe.
  const withSnapshot = createRenderer({
    profiles: [legacy],
    storage: {
      ...cacheStorage({ 'conn-1': [piEntry] }),
      ...modelCacheStorage({
        'conn-1': { pi: modelCacheRecord(cachedAt, piModels) },
      }),
    },
    models: { 'conn-1|pi': { hostId: 'conn-1', agent: 'pi', models: piModels } },
  });
  await withSnapshot.ready;
  await withSnapshot.runtimes.loadProfiles();
  withSnapshot.runtimes.render();
  const chipCard = within(withSnapshot.node('rt-profiles-list'), 'profile-card')[0];
  assert.equal(within(chipCard, 'agent-model-name')[0].textContent, 'qwen3.8-max');

  withSnapshot.runtimes.openProfile(withSnapshot.runtimes.profiles[0]);
  await tick();
  assert.equal(withSnapshot.node('profile-model').value, 'qwen3.8-max');
  withSnapshot.runtimes.closeProfile();

  const builtinPi = withSnapshot.runtimes.rowByKey('builtin:pi', 'conn-1');
  assert.equal(withSnapshot.runtimes.openDispatch(builtinPi, withSnapshot.runtimes.profiles[0]), true);
  await tick();
  assert.equal(withSnapshot.node('agents-model').value, 'qwen3.8-max');
  withSnapshot.runtimes.closeDispatch();

  // Without a loaded snapshot (offline, no cache) the value is kept verbatim:
  // the page does not guess by splitting on '/'.
  const offline = createRenderer({
    profiles: [legacy],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    modelsError: 'offline',
  });
  await offline.ready;
  await offline.runtimes.loadProfiles();
  offline.runtimes.render();
  offline.runtimes.openProfile(offline.runtimes.profiles[0]);
  await tick();
  assert.equal(offline.node('profile-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  offline.runtimes.closeProfile();
});

test('a late Pi model snapshot rewrites legacy values and guards save and dispatch', async () => {
  const piModels = [
    { id: 'qwen-token-plan-cn/qwen3.8-max', label: 'qwen3.8-max', provider: 'qwen-token-plan-cn' },
  ];
  const legacy = storedProfile('ap-pi', {
    name: 'Pi Legacy', agent: 'pi', model: 'qwen-token-plan-cn/qwen3.8-max',
  });
  const delayed = () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    return {
      responder: async (hostId, agent) => {
        await gate;
        return { hostId, agent, models: piModels };
      },
      release: () => release(),
    };
  };

  // Profile editor: opened with no cache, the delayed reply lands while the
  // editor stays open and its repaint rewrites the input without a reopen.
  const editorModels = delayed();
  const editor = createRenderer({
    profiles: [legacy],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
  });
  editor.setModelsResponder(editorModels.responder);
  await editor.ready;
  await editor.runtimes.loadProfiles();
  editor.runtimes.render();
  editor.runtimes.openProfile(editor.runtimes.profiles[0]);
  await tick();
  assert.equal(editor.node('profile-model').value, 'qwen-token-plan-cn/qwen3.8-max',
    'before the snapshot arrives the legacy value stays untouched');
  editorModels.release();
  await tick();
  await tick();
  assert.equal(editor.node('profile-model').value, 'qwen3.8-max');
  // The save boundary normalizes too, even if the input still holds old text.
  editor.node('profile-model').value = 'qwen-token-plan-cn/qwen3.8-max';
  assert.equal(await editor.runtimes.saveProfile(), true);
  assert.equal(editor.calls.profileSave[editor.calls.profileSave.length - 1].model, 'qwen3.8-max');
  // A value with no exact snapshot match is kept verbatim by the save boundary.
  editor.node('profile-name').value = 'Pi Custom Name';
  editor.node('profile-model').value = 'qwen-token-plan-cn/not-listed';
  assert.equal(await editor.runtimes.saveProfile(), true);
  assert.equal(editor.calls.profileSave[editor.calls.profileSave.length - 1].model,
    'qwen-token-plan-cn/not-listed');
  editor.runtimes.closeProfile();

  // Dispatch dialog: opened from the legacy profile with no cache; the late
  // reply rewrites #agents-model and the request carries the bare label.
  const dispatchModels = delayed();
  const dispatch = createRenderer({
    profiles: [legacy],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
  });
  dispatch.setModelsResponder(dispatchModels.responder);
  await dispatch.ready;
  await dispatch.runtimes.loadProfiles();
  const piRow = dispatch.runtimes.rowByKey('builtin:pi', 'conn-1');
  assert.equal(dispatch.runtimes.openDispatch(piRow, dispatch.runtimes.profiles[0]), true);
  await tick();
  assert.equal(dispatch.node('agents-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  dispatchModels.release();
  await tick();
  await tick();
  assert.equal(dispatch.node('agents-model').value, 'qwen3.8-max');
  dispatch.node('agents-prompt').value = 'run';
  const checked = dispatch.runtimes.validate();
  assert.equal(checked.error, undefined);
  assert.equal(checked.request.model, 'qwen3.8-max');
  // Put the legacy text back to prove validate()/start() normalize at the
  // dispatch boundary, not only through the repainted input.
  dispatch.node('agents-model').value = 'qwen-token-plan-cn/qwen3.8-max';
  await dispatch.runtimes.start();
  assert.equal(dispatch.calls.start.length, 1);
  assert.equal(dispatch.calls.start[0].model, 'qwen3.8-max');
  assert.equal(dispatch.calls.start[0].agent, 'pi');
  dispatch.runtimes.closeDispatch();

  // A successful snapshot without the legacy id keeps the old value in both
  // surfaces: normalization never guesses by stripping a provider prefix.
  const otherModels = createRenderer({
    profiles: [legacy],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    models: {
      'conn-1|pi': {
        hostId: 'conn-1',
        agent: 'pi',
        models: [{ id: 'other/qwen3.8-max', label: 'qwen3.8-max', provider: 'other' }],
      },
    },
  });
  await otherModels.ready;
  await otherModels.runtimes.loadProfiles();
  otherModels.runtimes.render();
  otherModels.runtimes.openProfile(otherModels.runtimes.profiles[0]);
  await tick();
  await tick();
  assert.equal(otherModels.node('profile-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  otherModels.runtimes.closeProfile();
  const otherRow = otherModels.runtimes.rowByKey('builtin:pi', 'conn-1');
  assert.equal(otherModels.runtimes.openDispatch(otherRow, otherModels.runtimes.profiles[0]), true);
  await tick();
  await tick();
  assert.equal(otherModels.node('agents-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  otherModels.runtimes.closeDispatch();

  // Failed/offline snapshot replies leave the legacy value untouched and the
  // validation boundary also keeps unmatched values as-is.
  const failed = createRenderer({
    profiles: [legacy],
    storage: cacheStorage({ 'conn-1': [piEntry] }),
    modelsError: 'offline',
  });
  await failed.ready;
  await failed.runtimes.loadProfiles();
  failed.runtimes.render();
  failed.runtimes.openProfile(failed.runtimes.profiles[0]);
  await tick();
  await tick();
  assert.equal(failed.node('profile-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  failed.runtimes.closeProfile();
  const failedRow = failed.runtimes.rowByKey('builtin:pi', 'conn-1');
  assert.equal(failed.runtimes.openDispatch(failedRow, failed.runtimes.profiles[0]), true);
  await tick();
  await tick();
  assert.equal(failed.node('agents-model').value, 'qwen-token-plan-cn/qwen3.8-max');
  failed.node('agents-prompt').value = 'hello';
  const failedCheck = failed.runtimes.validate();
  assert.equal(failedCheck.error, undefined);
  assert.equal(failedCheck.request.model, 'qwen-token-plan-cn/qwen3.8-max');
  failed.runtimes.closeDispatch();

  // Regression: a Codex id that only carries a provider label is not rewritten.
  const codex = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5', provider: 'openai' }],
      },
    },
  });
  await codex.ready;
  codex.runtimes.openProfile(null);
  await codex.runtimes.fetchModels('conn-1', 'codex', { force: false });
  await tick();
  codex.node('profile-name').value = 'Codex Keep';
  codex.node('profile-model').value = 'gpt-5';
  assert.equal(await codex.runtimes.saveProfile(), true);
  assert.equal(codex.calls.profileSave[codex.calls.profileSave.length - 1].model, 'gpt-5');
});

test('profile model validation trims, enforces name rules and saves the trimmed value', async () => {
  const profile = storedProfile('ap-codex', { name: 'Coder', agent: 'codex', model: 'gpt-5' });
  const r = createRenderer({ profiles: [profile] });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.openProfile(r.runtimes.profiles[0]);
  assert.equal(r.node('profile-model').disabled, false);

  r.node('profile-model').value = '  my-model  ';
  assert.equal(r.runtimes.validateProfile().profile.model, 'my-model');
  r.node('profile-model').value = '   ';
  assert.equal(r.runtimes.validateProfile().profile.model, null);
  r.node('profile-model').value = '';
  assert.equal(r.runtimes.validateProfile().profile.model, null);

  const before = r.calls.profileSave.length;
  for (const bad of ['-bad', '  -bad  ', 'a'.repeat(129), '模'.repeat(43)]) {
    r.node('profile-model').value = bad;
    assert.equal(r.runtimes.validateProfile().error, r.t('profiles.err.model'), bad);
    assert.equal(await r.runtimes.saveProfile(), false, bad);
    assert.equal(r.node('profile-error').textContent, r.t('profiles.err.model'));
    assert.equal(r.calls.profileSave.length, before);
  }
  for (const good of ['a'.repeat(128), '模'.repeat(42)]) {
    r.node('profile-model').value = good;
    assert.equal(r.runtimes.validateProfile().error, undefined, good);
  }

  r.node('profile-model').value = '  gpt-6-mini  ';
  assert.equal(await r.runtimes.saveProfile(), true);
  assert.equal(r.calls.profileSave.length, before + 1);
  assert.equal(r.calls.profileSave[before].model, 'gpt-6-mini');
  assert.equal(r.calls.profileSave[before].agent, 'codex');
  assert.equal(r.node('profile-dialog').hidden, true);
});

test('slow model replies from an old host, agent or dialog are discarded', async () => {
  const pending = [];
  const responder = (hostId, agent) => new Promise((resolve) => {
    pending.push({ hostId, agent, resolve });
  });
  const r = createRenderer({
    sessions: { 'conn-1': { state: 'connected' }, 'conn-2': { state: 'connected' } },
    storage: cacheStorage({ 'conn-1': [codexEntry], 'conn-2': [codexEntry] }),
    models: responder,
  });
  await r.ready;

  // In-flight dedupe and forced-refresh race on one host|agent.
  const p1 = r.runtimes.fetchModels('conn-1', 'codex', { force: false });
  const p2 = r.runtimes.fetchModels('conn-1', 'codex', { force: false });
  assert.equal(p1, p2);
  await tick();
  assert.equal(pending.length, 1);
  assert.equal(r.calls.models.length, 1);
  const p3 = r.runtimes.fetchModels('conn-1', 'codex', { force: true });
  await tick();
  assert.equal(pending.length, 2);
  pending[0].resolve({ hostId: 'conn-1', agent: 'codex', models: [{ id: 'old-model' }] });
  assert.equal((await p1).status, 'stale');
  await tick();
  const beforeFresh = JSON.parse(r.storage.get(MODELS_KEY) || '{"hosts":{}}');
  assert.equal(beforeFresh.hosts['conn-1'], undefined, 'a stale reply never writes the cache');
  assert.equal(r.runtimes.modelSnapshot('conn-1', 'codex').status, 'loading');
  pending[1].resolve({ hostId: 'conn-1', agent: 'codex', models: [{ id: 'fresh-model' }] });
  const freshRes = await p3;
  assert.equal(freshRes.status, 'ok');
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'codex').models.map((m) => m.id)),
    ['fresh-model']);

  // Switching the host invalidates the old host's pending reply.
  const pOldHost = r.runtimes.fetchModels('conn-1', 'codex', { force: true });
  await tick();
  assert.equal(pending.length, 3);
  r.runtimes.selectHost('conn-2');
  assert.equal(r.runtimes.currentHostId(), 'conn-2');
  const pNewHost = r.runtimes.fetchModels('conn-2', 'codex', { force: true });
  await tick();
  assert.equal(pending.length, 4);
  pending[2].resolve({ hostId: 'conn-1', agent: 'codex', models: [{ id: 'late-old-host' }] });
  assert.equal((await pOldHost).status, 'stale');
  await tick();
  const afterOldHost = JSON.parse(r.storage.get(MODELS_KEY));
  assert.deepEqual(plain(afterOldHost.hosts['conn-1'].codex.models.map((m) => m.id)),
    ['fresh-model']);
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'codex').models.map((m) => m.id)),
    ['fresh-model']);
  pending[3].resolve({ hostId: 'conn-2', agent: 'codex', models: [{ id: 'new-host-model' }] });
  assert.equal((await pNewHost).status, 'ok');
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-2', 'codex').models.map((m) => m.id)),
    ['new-host-model']);

  // Agent switch inside the open profile editor discards the older agent's
  // reply; the newer agent's reply lands.
  r.runtimes.selectHost('conn-1');
  r.runtimes.openProfile(null);
  await tick();
  assert.equal(r.calls.models.length, 4, 'conn-1 codex was served from cache');
  assert.equal(pending.length, 4);
  const pCodex = r.runtimes.refreshProfileModels({ force: true });
  await tick();
  assert.equal(pending.length, 5);
  r.node('profile-agent').value = 'pi';
  r.node('profile-agent').listeners.change[0]();
  const pPi = r.runtimes.fetchModels('conn-1', 'pi', { force: false });
  await tick();
  assert.equal(pending.length, 6);
  pending[4].resolve({ hostId: 'conn-1', agent: 'codex', models: [{ id: 'codex-late' }] });
  assert.equal((await pCodex).status, 'stale');
  await tick();
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'codex').models.map((m) => m.id)),
    ['fresh-model']);
  pending[5].resolve({ hostId: 'conn-1', agent: 'pi', models: [{ id: 'pi-model' }] });
  assert.equal((await pPi).status, 'ok');
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'pi').models.map((m) => m.id)),
    ['pi-model']);

  // Closing the dialog discards its pending reply.
  const pPiForce = r.runtimes.refreshProfileModels({ force: true });
  await tick();
  assert.equal(pending.length, 7);
  r.runtimes.closeProfile();
  pending[6].resolve({ hostId: 'conn-1', agent: 'pi', models: [{ id: 'pi-late' }] });
  assert.equal((await pPiForce).status, 'stale');
  await tick();
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'pi').models.map((m) => m.id)),
    ['pi-model']);

  // Changing the dispatch dialog's host discards the previous host's reply.
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(row), true);
  assert.equal(pending.length, 7, 'the dispatch dialog reuses the cache');
  const pDispatch = r.runtimes.refreshDispatchModels({ force: true });
  await tick();
  assert.equal(pending.length, 8);
  r.node('agents-host').value = 'conn-2';
  r.node('agents-host').listeners.change[0]();
  pending[7].resolve({ hostId: 'conn-1', agent: 'codex', models: [{ id: 'old-dispatch-host' }] });
  assert.equal((await pDispatch).status, 'stale');
  await tick();
  assert.equal(r.calls.models.length, 8);
  assert.equal(r.node('agents-host').value, 'conn-2');
  assert.equal(r.node('agents-model-hint').textContent,
    r.t('runtimes.models.hostHint', { host: 'ops.example' }));
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-1', 'codex').models.map((m) => m.id)),
    ['fresh-model']);
  assert.deepEqual(plain(r.runtimes.modelSnapshot('conn-2', 'codex').models.map((m) => m.id)),
    ['new-host-model']);
  r.runtimes.closeDispatch();
});

test('runtime rows list only installed runtimes and keep annotations for detected CLIs', async () => {
  const claudeEntry = probeEntry('claude', '/usr/bin/claude', 'claude 1.0', 'path');
  const geminiEntry = probeEntry('gemini', '/usr/bin/gemini', 'gemini 2.0', 'path');
  const cursorEntry = probeEntry('cursor-agent', '/usr/bin/cursor-agent', 'cursor-agent 1.2.3', 'path');
  const inventory = {
    ...DEFAULT_INVENTORY,
    runtimes: [...DEFAULT_INVENTORY.runtimes, descriptor('cursor-agent', 'Cursor Agent', {})],
  };
  const r = createRenderer({
    inventory,
    sessions: { 'conn-1': { state: 'connected' } },
    storage: cacheStorage({
      'conn-1': [piEntry, claudeEntry, geminiEntry, cursorEntry],
    }),
    custom: [
      { id: 'rt-c', hostId: 'conn-1', name: 'Custom unprobed', command: 'unprobed-cmd' },
    ],
  });
  await r.ready;
  await r.runtimes.loadCustom();
  r.runtimes.render();
  const rows = hostRows(r.runtimes, 'conn-1');
  assert.deepEqual(plain(rows.map((row) => row.key)),
    ['builtin:pi', 'detected:claude', 'detected:gemini', 'detected:cursor-agent', 'custom:rt-c']);
  assert.equal(rows.some((row) => row.kind === 'codex'), false, 'unmatched built-ins are hidden');
  const geminiRow = rows.find((row) => row.kind === 'gemini');
  assert.equal(geminiRow.dispatchable, false);
  const cursorRow = rows.find((row) => row.kind === 'cursor-agent');
  assert.equal(cursorRow.dispatchable, true);
  assert.equal(cursorRow.models, true, 'descriptors without the flag fall back to the whitelist');
  assert.equal(geminiRow.models, false);

  r.runtimes.showView('runtimes');
  const notes = within(r.node('rt-rows'), 'rt-health-note').map((note) => note.textContent);
  assert.deepEqual(plain(notes), [r.t('runtimes.health.detectOnly'), r.t('runtimes.health.needLogin')]);
  const tableRows = r.node('rt-rows').children.filter((child) => child.tagName === 'TR');
  assert.deepEqual(plain(tableRows.map((row) => row['data-key'])),
    ['builtin:pi', 'detected:claude', 'detected:gemini', 'detected:cursor-agent', 'custom:rt-c']);
  assert.equal(tableRows[4].children[1].children[0].children[0].textContent,
    'Unknown', 'a custom runtime outside the probe table is never marked missing');

  // No probe data yet: built-ins are hidden, the loading hint shows while the
  // probe runs, then the empty hint replaces it.
  const blank = createRenderer({
    sessions: { 'conn-1': { state: 'connected' } },
    probeEntries: [],
    custom: [{ id: 'rt-only', hostId: 'conn-1', name: 'Custom only', command: 'only-cmd' }],
  });
  await blank.ready;
  await blank.runtimes.loadCustom();
  assert.deepEqual(plain(hostRows(blank.runtimes, 'conn-1').map((row) => row.key)), ['custom:rt-only']);
  blank.runtimes.showView('runtimes');
  assert.equal(blank.node('rt-empty').hidden, true, 'the custom row is always shown');
  assert.equal(blank.node('rt-empty-text').textContent, blank.t('agents.probe.loading'));
  await tick();
  await tick();
  assert.equal(blank.node('rt-empty').hidden, true);
  const blankRows = blank.node('rt-rows').children.filter((child) => child.tagName === 'TR');
  assert.deepEqual(plain(blankRows.map((row) => row['data-key'])), ['custom:rt-only']);

  const probeEmpty = createRenderer({
    sessions: { 'conn-1': { state: 'connected' } },
    probeEntries: [],
  });
  await probeEmpty.ready;
  // Render the runtimes view without the automatic probe so the loading state
  // can be observed from the probe call itself.
  probeEmpty.runtimes._view = 'runtimes';
  probeEmpty.runtimes.render();
  assert.equal(probeEmpty.runtimes.rows('conn-1').length, 0);
  assert.equal(probeEmpty.node('rt-empty').hidden, false);
  assert.equal(probeEmpty.node('rt-empty-text').textContent,
    probeEmpty.t('agents.probe.installedEmpty'));
  const pendingProbe = probeEmpty.runtimes.probe('conn-1', { force: true });
  assert.equal(probeEmpty.node('rt-empty').hidden, false);
  assert.equal(probeEmpty.node('rt-empty-text').textContent,
    probeEmpty.t('agents.probe.loading'));
  await pendingProbe;
  assert.equal(probeEmpty.node('rt-empty').hidden, false);
  assert.equal(probeEmpty.node('rt-empty-text').textContent,
    probeEmpty.t('agents.probe.installedEmpty'));
  assert.equal(probeEmpty.runtimes.rows('conn-1').length, 0);
});

test('management subviews switch locally and render agents, recent, runtimes and task stats', async () => {
  const stamp = Date.now();
  const profiles = [
    storedProfile('ap-a', { name: 'Alpha', description: 'First', agent: 'codex', model: 'gpt-5' }),
    storedProfile('ap-b', { name: 'Beta', description: '', agent: 'claude', model: 'sonnet' }),
    storedProfile('ap-c', { name: 'Gamma', description: 'Third', agent: 'pi', model: '' }),
  ];
  const tasks = [
    {
      id: 't1', hostId: 'conn-1', host: 'Prod', agent: 'codex', status: 'running',
      profileId: 'ap-a', profileName: 'Alpha', startedAt: stamp - 1000, finishedAt: 0,
    },
    {
      id: 't2', hostId: 'conn-1', host: 'Prod', agent: 'claude', status: 'succeeded',
      profileId: 'ap-b', profileName: 'Beta', startedAt: stamp - 5000, finishedAt: stamp - 4000,
    },
    {
      id: 't3', hostId: 'conn-1', host: 'Prod', agent: 'codex', status: 'failed',
      profileName: 'Alpha', startedAt: stamp - 9000, finishedAt: stamp - 8000,
    },
    {
      id: 't4', hostId: 'conn-2', host: 'Ops', agent: 'codex', status: 'succeeded',
      profileId: 'ap-x', profileName: 'Gone', startedAt: stamp - 10000, finishedAt: stamp - 9000,
    },
  ];
  const claudeEntry = probeEntry('claude', '/usr/bin/claude', 'claude 1.0', 'path');
  const r = createRenderer({
    profiles,
    tasks,
    storage: cacheStorage({ 'conn-1': [codexEntry, piEntry, claudeEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [
          { id: 'gpt-5', label: 'GPT-5' },
          { id: 'gpt-5-mini', label: 'GPT-5 mini', provider: 'openai' },
        ],
      },
    },
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();

  // Default subview is agents; the subview is local state (not persisted).
  assert.equal(r.runtimes._view, 'agents');
  assert.equal(r.node('rt-panel-agents').hidden, false);
  assert.equal(r.node('rt-panel-recent').hidden, true);
  assert.equal(r.node('rt-panel-runtimes').hidden, true);
  assert.equal(r.node('rt-panel-tasks').hidden, true);
  assert.equal(hasClass(r.node('rt-nav-agents'), 'active'), true);
  assert.equal(r.node('rt-nav-agents').attrs['aria-current'], 'page');
  assert.equal(r.node('rt-nav-agents-count').textContent, '3');
  assert.equal(r.node('rt-nav-recent-count').textContent, '2');
  assert.equal(r.node('rt-nav-runtimes-count').textContent, '3/3');
  assert.equal(r.node('rt-nav-tasks-count').textContent, '1');
  assert.equal(r.node('rt-props').hidden, true);
  assert.equal(r.node('rt-profiles-count').textContent, '3');
  assert.equal(Array.from(r.storage.keys()).some((key) => key.includes('view')), false);
  assert.equal(r.storage.has(MODELS_KEY), false);

  const rowIds = () => within(r.node('rt-profiles-list'), 'profile-card').map((card) => card['data-id']);
  assert.deepEqual(rowIds(), ['ap-a', 'ap-b', 'ap-c']);
  let card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  assert.equal(within(card, 'profile-agent')[0].textContent, 'Codex');
  assert.equal(within(card, 'agent-state')[0].textContent, r.t('agents.status.online'));
  assert.equal(within(card, 'agent-runtime-name')[0].textContent, 'Codex');
  assert.equal(within(card, 'agent-runtime-host')[0].textContent, 'Prod');
  assert.equal(within(card, 'agent-model-name')[0].textContent, 'gpt-5');
  assert.equal(within(card, 'model-tag')[0].textContent, r.t('runtimes.models.liveTag'));
  assert.equal(within(card, 'agent-recent')[0].textContent, 'T' + (stamp - 1000));
  const claudeCard = within(r.node('rt-profiles-list'), 'profile-card')[1];
  assert.equal(within(claudeCard, 'model-tag')[0].textContent, r.t('runtimes.models.manualTag'));
  assert.equal(within(claudeCard, 'agent-recent')[0].textContent, 'T' + (stamp - 4000));
  const emptyModelCard = within(r.node('rt-profiles-list'), 'profile-card')[2];
  assert.equal(within(emptyModelCard, 'agent-model-name')[0].textContent, r.t('runtimes.models.none'));
  assert.equal(within(emptyModelCard, 'agent-recent')[0].textContent, '—');

  // Search filters the agent table; no match shows the filtered empty hint.
  r.node('rt-agent-search').value = 'beta';
  r.node('rt-agent-search').listeners.input[0]();
  assert.deepEqual(rowIds(), ['ap-b']);
  r.node('rt-agent-search').value = 'zzz';
  r.node('rt-agent-search').listeners.input[0]();
  assert.equal(rowIds().length, 0);
  assert.equal(r.node('rt-profiles-empty').hidden, false);
  assert.equal(r.node('rt-profiles-empty-text').textContent, r.t('agents.emptyFiltered'));
  r.node('rt-agent-search').value = '';
  r.node('rt-agent-search').listeners.input[0]();
  assert.deepEqual(rowIds(), ['ap-a', 'ap-b', 'ap-c']);
  assert.equal(r.node('rt-profiles-empty').hidden, true);

  // Row click opens the profile editor; the open fetch seeds the cache.
  card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  card.listeners.click[0](clickEvent);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('profile-name').value, 'Alpha');
  assert.equal(r.node('profile-model').value, 'gpt-5');
  await tick();
  await tick();
  assert.equal(r.calls.models.length, 1);
  r.node('profile-close').listeners.click[0]();
  assert.equal(r.node('profile-dialog').hidden, true);

  // The model chip expands the row dropdown; filter + option click saves via
  // the profile store and updates the chip.
  let chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.calls.models.length, 1, 'the row menu reuses the cached list');
  let menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  assert.equal(within(menu, 'model-status')[0].textContent,
    r.t('runtimes.models.fromCache', {
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(r.runtimes.modelSnapshot('conn-1', 'codex').at),
    }));
  const filter = within(menu, 'model-filter')[0];
  filter.value = 'mini';
  filter.listeners.input[0]();
  let options = within(menu, 'model-option');
  assert.equal(options.length, 1);
  assert.equal(options[0]['data-id'], 'gpt-5-mini');
  options[0].listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.calls.profileSave.length, 1);
  assert.equal(r.calls.profileSave[0].id, 'ap-a');
  assert.equal(r.calls.profileSave[0].model, 'gpt-5-mini');
  assert.equal(r.calls.profileSave[0].revision, undefined);
  assert.equal(r.calls.toast[r.calls.toast.length - 1][0],
    r.t('profiles.saved', { name: 'Alpha' }));
  card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  assert.equal(within(card, 'agent-model-name')[0].textContent, 'gpt-5-mini');
  assert.equal(r.runtimes._modelMenuProfileId, null);
  // The dropdown's manual entry opens the same editor.
  chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  const foot = within(menu, 'model-menu-foot')[0];
  foot.children[1].listeners.click[0](clickEvent);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('profile-model').value, 'gpt-5-mini');
  r.runtimes.closeProfile();

  // Recent view: only profiles with task records, newest activity first.
  r.node('rt-nav-recent').listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.runtimes._view, 'recent');
  assert.equal(r.node('rt-panel-recent').hidden, false);
  assert.equal(r.node('rt-panel-agents').hidden, true);
  assert.equal(hasClass(r.node('rt-nav-recent'), 'active'), true);
  assert.equal(r.node('rt-recent-count').textContent, '2');
  const recentIds = () => within(r.node('rt-recent-list'), 'profile-card').map((item) => item['data-id']);
  assert.deepEqual(recentIds(), ['ap-a', 'ap-b']);
  const recentCards = within(r.node('rt-recent-list'), 'profile-card');
  assert.equal(within(recentCards[0], 'agent-recent')[0].textContent, 'T' + (stamp - 1000));
  assert.equal(within(recentCards[1], 'agent-recent')[0].textContent, 'T' + (stamp - 4000));
  r.node('rt-recent-search').value = 'beta';
  r.node('rt-recent-search').listeners.input[0]();
  assert.deepEqual(recentIds(), ['ap-b']);
  r.node('rt-recent-search').value = '';
  r.node('rt-recent-search').listeners.input[0]();
  assert.equal(r.runtimes.showView('bogus'), false);
  assert.equal(r.runtimes._view, 'recent');

  // Runtimes view: host pills, policy card, search, expandable model panel.
  r.runtimes.showView('runtimes');
  await tick();
  assert.equal(r.node('rt-panel-runtimes').hidden, false);
  assert.equal(r.node('rt-panel-recent').hidden, true);
  assert.equal(hasClass(r.node('rt-nav-runtimes'), 'active'), true);
  const hostChips = within(r.node('rt-hosts'), 'rt-host');
  assert.deepEqual(hostChips.map((item) => item['data-host']), ['conn-1', 'conn-2', 'local']);
  assert.equal(within(r.node('rt-model-hosts'), 'rt-host').length, 3);
  assert.equal(r.runtimes.currentHostId(), 'conn-1');
  assert.equal(r.node('rt-empty').hidden, true);
  assert.equal(r.node('rt-props').hidden, false);
  assert.equal(r.node('rt-props-title').textContent, r.t('runtimes.policy.title'));
  assert.equal(r.node('rt-props-close').hidden, true);
  assert.equal(propPairs(r.node('rt-props-body')).length, 4);
  assert.equal(within(r.node('rt-props-body'), 'rt-prop-note').length, 2);
  assert.equal(r.node('rt-props-actions').hidden, true);
  const runtimeKeys = () => r.node('rt-rows').children
    .filter((child) => child.tagName === 'TR' && !hasClass(child, 'rt-model-row'))
    .map((row) => row['data-key']);
  assert.deepEqual(runtimeKeys(), ['builtin:codex', 'builtin:pi', 'detected:claude']);

  r.node('rt-runtime-search').value = 'claude';
  r.node('rt-runtime-search').listeners.input[0]();
  assert.deepEqual(runtimeKeys(), ['detected:claude']);
  assert.equal(within(r.node('rt-rows'), 'rt-mchip')[0].textContent,
    r.t('runtimes.models.manualInput'));
  r.node('rt-runtime-search').value = 'nope';
  r.node('rt-runtime-search').listeners.input[0]();
  assert.equal(runtimeKeys().length, 0);
  assert.equal(r.node('rt-empty').hidden, false);
  assert.equal(r.node('rt-empty-text').textContent, r.t('runtimes.emptySearch'));
  r.node('rt-runtime-search').value = '';
  r.node('rt-runtime-search').listeners.input[0]();
  assert.deepEqual(runtimeKeys(), ['builtin:codex', 'builtin:pi', 'detected:claude']);

  let mchip = within(r.node('rt-rows'), 'rt-mchip')
    .find((item) => item['data-key'] === 'builtin:codex');
  mchip.listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.calls.models.length, 1, 'the model panel reuses the host cache');
  let panel = within(r.node('rt-rows'), 'rt-model-panel')[0];
  assert.ok(panel);
  assert.equal(within(r.node('rt-rows'), 'rt-model-row').length, 1);
  assert.deepEqual(within(panel, 'model-chip-name').map((item) => item.textContent),
    ['GPT-5', 'GPT-5 mini']);
  assert.equal(within(panel, 'model-chip-provider')[0].textContent, 'openai');
  assert.equal(within(panel, 'rt-model-meta')[0].textContent,
    r.t('runtimes.models.fromCache', {
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(r.runtimes.modelSnapshot('conn-1', 'codex').at),
    }));
  assert.equal(within(panel, 'rt-model-note')[0].textContent, r.t('runtimes.models.sourceNote'));
  assert.equal(within(panel, 'ghost').length, 1);
  mchip = within(r.node('rt-rows'), 'rt-mchip')
    .find((item) => item['data-key'] === 'builtin:codex');
  assert.equal(mchip.textContent, r.t('runtimes.models.count', { count: 2 }));

  // Reloading the panel forces a fresh request and replaces the chips.
  r.setModelsResponder(async (hostId, agent) => ({
    hostId, agent, models: [{ id: 'gpt-6', label: 'GPT-6' }],
  }));
  within(panel, 'ghost')[0].listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.calls.models.length, 2);
  panel = within(r.node('rt-rows'), 'rt-model-panel')[0];
  assert.deepEqual(within(panel, 'model-chip-name').map((item) => item.textContent), ['GPT-6']);
  assert.equal(within(panel, 'rt-model-meta')[0].textContent,
    r.t('runtimes.models.fromLive', { source: 'Codex' }));

  // A runtime without model listing shows the unsupported note and no reload.
  const claudeChip = within(r.node('rt-rows'), 'rt-mchip')
    .find((item) => item['data-key'] === 'detected:claude');
  claudeChip.listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.calls.models.length, 2);
  panel = within(r.node('rt-rows'), 'rt-model-panel')[0];
  assert.equal(within(panel, 'rt-model-meta')[0].textContent, r.t('runtimes.models.unsupported'));
  assert.equal(within(panel, 'model-chip').length, 0);
  assert.equal(within(panel, 'ghost').length, 0);

  // The expanded model panel never blocks dispatch.
  assert.equal(r.runtimes.openDispatch(r.runtimes.rowByKey('builtin:codex', 'conn-1')), true);
  assert.equal(r.node('dispatch-dialog').hidden, false);
  await tick();
  assert.equal(r.calls.models.length, 2);
  r.runtimes.closeDispatch();

  // Switching host resets the open model panel and probes the new host.
  r.runtimes.selectHost('conn-2');
  await tick();
  await tick();
  assert.equal(r.node('rt-empty').hidden, false);
  assert.equal(r.node('rt-empty-text').textContent, r.t('agents.probe.installedEmpty'));
  assert.equal(r.node('rt-rows').children.length, 0);
  assert.equal(r.runtimes._runtimeModelsOpen, null);
  assert.equal(r.runtimes._runtimeModelsOpenHost, null);
  const activeHost = within(r.node('rt-hosts'), 'rt-host')
    .find((item) => hasClass(item, 'active'));
  assert.equal(activeHost['data-host'], 'conn-2');

  // Task statistics: KPI counts and the recent task list, newest first.
  r.runtimes.showView('tasks');
  assert.equal(r.runtimes._view, 'tasks');
  assert.equal(r.node('rt-panel-tasks').hidden, false);
  assert.equal(r.node('rt-panel-runtimes').hidden, true);
  assert.equal(hasClass(r.node('rt-nav-tasks'), 'active'), true);
  assert.equal(r.node('rt-tasks-total').textContent, '4');
  assert.equal(r.node('rt-tasks-running').textContent, '1');
  assert.equal(r.node('rt-tasks-succeeded').textContent, '2');
  assert.equal(r.node('rt-tasks-failed').textContent, '1');
  assert.equal(r.node('rt-tasks-empty').hidden, true);
  const taskRows = within(r.node('rt-tasks-list'), 'task-stat-row');
  assert.equal(taskRows.length, 4);
  assert.deepEqual(taskRows.map((row) => within(row, 'task-stat-name')[0].textContent),
    ['Alpha', 'Beta', 'Alpha', 'Gone']);
  assert.deepEqual(taskRows.map((row) => within(row, 'task-stat-host')[0].textContent),
    ['Prod', 'Prod', 'Prod', 'Ops']);
  assert.deepEqual(taskRows.map((row) => within(row, 'task-stat-status')[0].textContent),
    ['Running', 'Succeeded', 'Failed', 'Succeeded']);
  assert.deepEqual(taskRows.map((row) => within(row, 'task-stat-time')[0].textContent),
    ['T' + (stamp - 1000), 'T' + (stamp - 4000), 'T' + (stamp - 8000), 'T' + (stamp - 9000)]);

  // Empty states for recent and tasks, plus the empty agent add button.
  const blank = createRenderer({ profiles: [], tasks: [] });
  await blank.ready;
  await blank.runtimes.loadProfiles();
  blank.runtimes.showView('agents');
  assert.equal(blank.node('rt-profiles-empty').hidden, false);
  assert.equal(blank.node('rt-profiles-empty-text').textContent, blank.t('profiles.empty'));
  blank.node('rt-profiles-empty-add').listeners.click[0](clickEvent);
  assert.equal(blank.node('profile-dialog').hidden, false);
  assert.equal(blank.node('profile-title').textContent, blank.t('profiles.add.title'));
  blank.runtimes.closeProfile();
  await tick();
  blank.runtimes.showView('recent');
  assert.equal(blank.node('rt-recent-empty').hidden, false);
  assert.equal(blank.node('rt-recent-empty-text').textContent, blank.t('agents.recent.empty'));
  assert.equal(blank.node('rt-nav-recent-count').textContent, '0');
  blank.runtimes.showView('tasks');
  assert.equal(blank.node('rt-tasks-empty').hidden, false);
  assert.equal(blank.node('rt-tasks-list').children.length, 0);
  assert.equal(blank.node('rt-tasks-total').textContent, '0');
  assert.equal(blank.node('rt-nav-tasks-count').textContent, '0');
});

test('a failed row model save rolls back the chip and opens the editor on manual entry', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', description: 'First', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
    profileSaveError: 'disk full',
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  let chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  let option = within(r.node('rt-profiles-list'), 'model-option')
    .find((item) => item['data-id'] === 'gpt-5-mini');
  assert.ok(option);
  option.listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.calls.profileSave.length, 1);
  assert.equal(r.calls.profileSave[0].model, 'gpt-5-mini');
  assert.equal(r.calls.toast[r.calls.toast.length - 1][0],
    r.t('profiles.saveError', { message: 'disk full' }));
  const card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  assert.equal(within(card, 'agent-model-name')[0].textContent, 'gpt-5',
    'the chip falls back to the stored model');
  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu, 'the menu stays open after a failed save');
  // The manual entry button at the foot of the menu opens the editor on the
  // model field and selects its current value.
  const foot = within(menu, 'model-menu-foot')[0];
  let selected = 0;
  r.node('profile-model').select = () => { selected += 1; };
  r.node('profile-name').focused = false;
  r.node('profile-model').focused = false;
  foot.children[1].listeners.click[0](clickEvent);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('profile-title').textContent, r.t('profiles.edit.title'));
  assert.equal(r.node('profile-name').value, 'Alpha');
  assert.equal(r.node('profile-model').value, 'gpt-5');
  assert.equal(r.node('profile-model').focused, true);
  assert.equal(selected, 1, 'the current model is selected for replacement');
  assert.equal(r.node('profile-name').focused, false);
  r.runtimes.closeProfile();
});

test('visible agent copy is unified in zh/en and index.html defaults stay translated', () => {
  const html = read('index.html');
  const source = read('i18n.js');
  const zhBlock = source.slice(source.indexOf('zh: {'), source.indexOf('en: {'));
  const enStart = source.indexOf('en: {');
  const enBlock = source.slice(enStart, source.indexOf('\n  };', enStart));
  const keys = (block) => [...new Set([...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]))];
  const zhKeys = keys(zhBlock);
  const enKeys = keys(enBlock);
  assert.deepEqual(enKeys.slice().sort(), zhKeys.slice().sort());
  const value = (block, key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = block.match(new RegExp("'" + escaped + "':\\s*'((?:\\\\.|[^'\\\\])*)'"));
    return match ? match[1] : null;
  };

  // All visible profile copy says 智能体 / agent; only the protocol tag
  // <profile instructions: ...> may keep the lowercase word "profile".
  for (const key of zhKeys.filter((item) => item.startsWith('profiles.'))) {
    const zh = value(zhBlock, key);
    const en = value(enBlock, key);
    assert.ok(zh !== null && en !== null, key);
    if (key === 'profiles.field.instructionsHint') continue;
    assert.doesNotMatch(zh, /Agent Profile|\bProfile\b/i, key + ' zh');
    assert.doesNotMatch(en, /Agent Profile|\bProfile\b/i, key + ' en');
  }
  assert.equal(value(zhBlock, 'profiles.title'), '智能体');
  assert.equal(value(zhBlock, 'profiles.add'), '新建智能体');
  assert.equal(value(zhBlock, 'profiles.add.title'), '新建智能体');
  assert.equal(value(zhBlock, 'profiles.edit.title'), '编辑智能体');
  assert.equal(value(zhBlock, 'profiles.empty'), '还没有智能体。新建一个可复用的身份与默认配置，派发时直接选用。');
  assert.equal(value(zhBlock, 'profiles.field'), '智能体');
  assert.equal(value(zhBlock, 'profiles.saved'), '已保存智能体 {name}');
  assert.equal(value(zhBlock, 'profiles.deleted'), '已删除智能体 {name}');
  assert.equal(value(zhBlock, 'profiles.hint.noInstructions'), '该智能体没有 instructions');
  assert.equal(value(zhBlock, 'agents.profile'), '智能体');
  assert.equal(value(zhBlock, 'agents.customNoModel'), '自定义命令不使用模型');
  assert.equal(value(zhBlock, 'runtimes.models.unsupported'), '该运行时需手动输入模型');
  assert.equal(value(zhBlock, 'runtimes.dispatch.delegates.empty'), '没有其他已保存的智能体可委派。');
  assert.equal(value(enBlock, 'profiles.title'), 'Agents');
  assert.equal(value(enBlock, 'profiles.add'), 'New agent');
  assert.equal(value(enBlock, 'profiles.add.title'), 'New agent');
  assert.equal(value(enBlock, 'profiles.edit.title'), 'Edit agent');
  assert.equal(value(enBlock, 'profiles.empty'),
    'No agents yet. Create one to reuse an identity and its defaults when dispatching.');
  assert.equal(value(enBlock, 'profiles.field'), 'Agent');
  assert.equal(value(enBlock, 'profiles.dispatchLine'), 'Agent: {name} · {agent}');
  assert.equal(value(enBlock, 'profiles.hint.noInstructions'), 'this agent has no instructions');
  assert.equal(value(enBlock, 'profiles.saved'), 'Saved agent {name}');
  assert.equal(value(enBlock, 'profiles.deleted'), 'Deleted agent {name}');
  assert.equal(value(enBlock, 'agents.profile'), 'Agent');
  assert.equal(value(enBlock, 'runtimes.dispatch.delegates.empty'), 'No other saved agents to delegate to.');
  assert.equal(value(enBlock, 'runtimes.dispatch.delegates.hint'),
    'Local tasks only: the leader calls the selected agents one at a time (serial). Delegation defaults to 1 level (members cannot re-delegate) unless maxDelegationDepth in agent-policy.json allows 2.');

  // Static defaults in index.html match the new copy and contain no visible
  // "Agent Profile" / "Profile" wording (comments, class names and the
  // protocol placeholder are excluded from the visible text).
  const visible = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;profile instructions:[^&]*&gt;/g, ' ');
  assert.doesNotMatch(visible, /Agent Profile|\bProfile\b/i);
  for (const text of [
    '新建智能体',
    '还没有智能体。新建一个可复用的身份与默认配置，派发时直接选用。',
    '始终随智能体保存；只有 Codex 模板会使用它。',
    '没有其他已保存的智能体可委派。',
    '仅本机任务支持委派：leader 会串行调用所选智能体；默认 1 级（成员不能再委派），除非 agent-policy.json 的 maxDelegationDepth 允许 2 级。',
  ]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /<label for="agents-profile" data-i18n="profiles\.field">智能体<\/label>/);

  // Every data-i18n* key in index.html resolves in both dictionaries.
  const attrKeys = [...html.matchAll(/\bdata-i18n(?:-[a-z]+)?="([^"]+)"/g)].map((match) => match[1]);
  const unique = [...new Set(attrKeys)];
  assert.ok(unique.length >= 356, 'expected at least 356 unique data-i18n keys, got ' + unique.length);
  const zhSet = new Set(zhKeys);
  const enSet = new Set(enKeys);
  assert.deepEqual(unique.filter((key) => !zhSet.has(key)), [], 'missing zh keys');
  assert.deepEqual(unique.filter((key) => !enSet.has(key)), [], 'missing en keys');
});

test('a closed inline model menu keeps its in-flight request and updates the open menu in place', async () => {
  const pending = [];
  const r = createRenderer({
    profiles: [
      storedProfile('ap-a', { name: 'Alpha', description: 'First', agent: 'codex', model: 'gpt-5' }),
      storedProfile('ap-b', { name: 'Beta', description: 'Second', agent: 'codex', model: '' }),
    ],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: (hostId, agent) => new Promise((resolve) => pending.push({ hostId, agent, resolve })),
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const chips = () => within(r.node('rt-profiles-list'), 'agent-model-chip');

  chips()[0].listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.calls.models.length, 1);
  assert.equal(pending.length, 1);
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  assert.equal(r.runtimes.modelSnapshot('conn-1', 'codex').status, 'loading');
  const ticket = r.runtimes._modelTickets['conn-1|codex'];
  assert.ok(ticket);

  // Closing the dropdown must not invalidate the ticket or drop the reply.
  chips()[0].listeners.click[0](clickEvent);
  assert.equal(r.runtimes._modelMenuProfileId, null);
  assert.equal(r.runtimes._modelMenuHandle, null);
  assert.equal(r.runtimes._modelTickets['conn-1|codex'], ticket);
  assert.equal(r.runtimes.modelSnapshot('conn-1', 'codex').status, 'loading');

  // Reopening the same row joins the same request instead of asking again.
  chips()[0].listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.calls.models.length, 1);
  assert.equal(pending.length, 1);
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');

  // Switching to another row with the same host + agent also joins it.
  chips()[1].listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-b');
  assert.equal(r.calls.models.length, 1);
  assert.equal(pending.length, 1);

  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  const filter = within(menu, 'model-filter')[0];
  filter.value = 'mini';
  filter.listeners.input[0]();
  filter.focus();
  assert.equal(filter.focused, true);

  pending[0].resolve({
    hostId: 'conn-1',
    agent: 'codex',
    models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
  });
  await tick();
  await tick();
  await tick();

  assert.equal(r.calls.models.length, 1);
  const stored = JSON.parse(r.storage.get(MODELS_KEY));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.hosts['conn-1'].codex.models.map((model) => model.id),
    ['gpt-5', 'gpt-5-mini']);
  assert.ok(Date.now() - stored.hosts['conn-1'].codex.at < 30 * 60 * 1000);
  // The late reply redraws the options and status in place: the table is not
  // rebuilt and the filter keeps focus, value and selection.
  assert.equal(within(r.node('rt-profiles-list'), 'agent-model-menu')[0], menu);
  assert.equal(within(menu, 'model-filter')[0], filter);
  assert.equal(filter.focused, true);
  assert.equal(filter.value, 'mini');
  assert.equal(r.runtimes._modelMenuFilter, 'mini');
  assert.deepEqual(within(menu, 'model-option').map((item) => item['data-id']), ['gpt-5-mini']);
  assert.equal(within(menu, 'model-status')[0].textContent,
    r.t('runtimes.models.fromLive', { source: 'Codex' }));

  // Another row on the same host + agent reuses the fresh 30-minute cache.
  chips()[0].listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  assert.equal(r.calls.models.length, 1, 'the cached list must not call runtimes.models again');
  const cachedMenu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(cachedMenu);
  assert.equal(within(cachedMenu, 'model-option').length, 2);
  assert.equal(within(cachedMenu, 'model-status')[0].textContent,
    r.t('runtimes.models.fromCache', {
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(stored.hosts['conn-1'].codex.at),
    }));
});

test('outside clicks and Escape close the model menus without closing their dialog', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const clickDoc = (target) => {
    for (const handler of r.documentListeners.click || []) handler({ target });
  };
  const keyDoc = (key) => {
    for (const handler of r.documentListeners.keydown || []) handler({ key });
  };

  // Profile editor dropdown.
  r.runtimes.openProfile(r.runtimes.profiles[0]);
  await tick();
  await tick();
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, false);
  clickDoc(r.node('profile-model-menu'));
  assert.equal(r.node('profile-model-menu').hidden, false, 'inside clicks keep the menu open');
  clickDoc(r.node('rt-profiles-count'));
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.runtimes._profileModelMenuOpen, false);
  assert.equal(r.node('profile-dialog').hidden, false, 'outside click only closes the dropdown');

  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('profile-model-menu').hidden, false);
  keyDoc('Escape');
  assert.equal(r.node('profile-model-menu').hidden, true);
  assert.equal(r.node('profile-dialog').hidden, false, 'Escape closes the menu before the dialog');
  r.runtimes.closeProfile();

  // Dispatch dropdown.
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(row), true);
  await tick();
  await tick();
  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  assert.equal(r.node('agents-model-menu').hidden, false);
  clickDoc(r.node('agents-model-menu'));
  assert.equal(r.node('agents-model-menu').hidden, false);
  clickDoc(r.node('rt-profiles-count'));
  assert.equal(r.node('agents-model-menu').hidden, true);
  assert.equal(r.runtimes._dispatchModelMenuOpen, false);
  assert.equal(r.node('dispatch-dialog').hidden, false);
  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  keyDoc('Escape');
  assert.equal(r.node('agents-model-menu').hidden, true);
  assert.equal(r.node('dispatch-dialog').hidden, false);
  r.runtimes.closeDispatch();

  // Inline row dropdown: inside clicks (menu or its chip) keep it open;
  // Escape and outside clicks close it.
  r.runtimes.showView('agents');
  const chip = () => within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip().listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  clickDoc(menu);
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  clickDoc(chip());
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  menu.listeners.keydown[0]({ key: 'Escape', stopPropagation() {} });
  assert.equal(r.runtimes._modelMenuProfileId, null);

  chip().listeners.click[0](clickEvent);
  await tick();
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  clickDoc(r.node('rt-profiles-count'));
  assert.equal(r.runtimes._modelMenuProfileId, null);
  assert.equal(within(r.node('rt-profiles-list'), 'agent-model-menu').length, 0);
});

test('manual model entry focuses and selects the model; direct row open focuses the name', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  let selected = 0;
  r.node('profile-model').select = () => { selected += 1; };
  r.node('profile-name').focused = false;
  r.node('profile-model').focused = false;

  // Opening the editor from the row starts at the name field.
  const card = within(r.node('rt-profiles-list'), 'profile-card')[0];
  card.listeners.click[0](clickEvent);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('profile-name').focused, true);
  assert.equal(r.node('profile-model').focused, false);
  assert.equal(selected, 0);
  r.runtimes.closeProfile();

  // The row dropdown's manual entry lands on the model field with its current
  // value selected.
  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  r.node('profile-name').focused = false;
  r.node('profile-model').focused = false;
  const foot = within(menu, 'model-menu-foot')[0];
  foot.children[1].listeners.click[0](clickEvent);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('profile-model').focused, true);
  assert.equal(selected, 1);
  assert.equal(r.node('profile-name').focused, false);
});

test('the inline model menu portals to body and stays clamped inside the viewport', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  r.documentStub.documentElement.clientWidth = 800;
  r.documentStub.documentElement.clientHeight = 600;
  const body = r.documentStub.body;
  body.children = [];
  body.appendChild = function appendChild(node) {
    if (node.parent && Array.isArray(node.parent.children)) {
      node.parent.children = node.parent.children.filter((child) => child !== node);
    }
    body.children.push(node);
    node.parent = body;
    return node;
  };

  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  const handle = r.runtimes._modelMenuHandle;
  const menu = r.runtimes._modelMenuPortal;
  assert.ok(handle && menu);
  assert.equal(menu, handle.menu);
  assert.equal(menu.parent, body);
  assert.deepEqual(body.children, [menu]);
  assert.equal(menu.classList.contains('model-menu-portal'), true);
  assert.equal(within(r.node('rt-profiles-list'), 'agent-model-menu').length, 0,
    'the menu leaves the scrollable list so it cannot be clipped');
  assert.equal(within(menu, 'model-option').length, 2);

  // Near the bottom-right corner it flips above the chip and is clamped to
  // the viewport edge.
  handle.chip.getBoundingClientRect = () => ({ left: 700, top: 520, bottom: 548, right: 760 });
  menu.style = {};
  menu.offsetWidth = 270;
  menu.offsetHeight = 300;
  r.runtimes.positionAgentModelMenu();
  assert.equal(menu.style.left, '522px');
  assert.equal(menu.style.top, '216px');

  // With room below it opens under the chip.
  handle.chip.getBoundingClientRect = () => ({ left: 20, top: 40, bottom: 68, right: 80 });
  r.runtimes.positionAgentModelMenu();
  assert.equal(menu.style.left, '20px');
  assert.equal(menu.style.top, '72px');

  // A click on an option is inside the portal; an outside click closes it and
  // removes the portal from body.
  const option = within(menu, 'model-option')[0];
  for (const handler of r.documentListeners.click || []) handler({ target: option });
  assert.equal(r.runtimes._modelMenuProfileId, 'ap-a');
  assert.equal(body.children.length, 1);
  for (const handler of r.documentListeners.click || []) {
    handler({ target: r.node('rt-profiles-count') });
  }
  assert.equal(r.runtimes._modelMenuProfileId, null);
  assert.equal(r.runtimes._modelMenuPortal, null);
  assert.equal(r.runtimes._modelMenuHandle, null);
  assert.equal(body.children.length, 0);
});

test('the inline model filter sees models that arrive after a cold open', async () => {
  const pending = [];
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', description: 'First', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: (hostId, agent) => new Promise((resolve) => pending.push({ hostId, agent, resolve })),
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  const filter = within(menu, 'model-filter')[0];
  assert.equal(r.runtimes.modelSnapshot('conn-1', 'codex').status, 'loading');
  assert.equal(within(menu, 'model-option').length, 0);

  // The reply lands while the menu is open and redraws the options in place.
  pending[0].resolve({
    hostId: 'conn-1',
    agent: 'codex',
    models: [
      { id: 'gpt-5', label: 'GPT-5' },
      { id: 'gpt-5-mini', label: 'GPT-5 mini', provider: 'openai' },
    ],
  });
  await tick();
  await tick();
  await tick();
  assert.equal(r.runtimes.modelSnapshot('conn-1', 'codex').status, 'ok');
  assert.deepEqual(within(menu, 'model-option').map((item) => item['data-id']),
    ['gpt-5', 'gpt-5-mini']);

  // Typing after the reply must filter the new list, not the empty snapshot
  // captured when the menu was cold-opened.
  filter.value = 'mini';
  filter.listeners.input[0]();
  assert.deepEqual(within(menu, 'model-option').map((item) => item['data-id']), ['gpt-5-mini']);

  filter.value = 'no-such-model';
  filter.listeners.input[0]();
  assert.equal(within(menu, 'model-option').length, 0);
  assert.equal(within(menu, 'model-empty').length, 1);
  assert.equal(within(menu, 'model-empty')[0].textContent, r.t('runtimes.models.noMatch'));

  // Clearing restores the list and picking saves the current profile.
  filter.value = '';
  filter.listeners.input[0]();
  assert.equal(within(menu, 'model-option').length, 2);
  within(menu, 'model-option')[1].listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].id, 'ap-a');
  assert.equal(r.calls.profileSave[r.calls.profileSave.length - 1].model, 'gpt-5-mini');
});

test('scrolling the agent table repositions the inline portal menu via the capture listener', async () => {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();

  // The document-level capture scroll listener is registered once; a repeated
  // init must not stack duplicates.
  assert.equal((r.documentListeners.scroll || []).length, 1);
  r.runtimes.init();
  await tick();
  assert.equal((r.documentListeners.scroll || []).length, 1, 're-init keeps one scroll listener');

  r.documentStub.documentElement.clientWidth = 800;
  r.documentStub.documentElement.clientHeight = 600;
  const body = r.documentStub.body;
  body.children = [];
  body.appendChild = function appendChild(node) {
    if (node.parent && Array.isArray(node.parent.children)) {
      node.parent.children = node.parent.children.filter((child) => child !== node);
    }
    body.children.push(node);
    node.parent = body;
    return node;
  };

  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  const handle = r.runtimes._modelMenuHandle;
  const menu = r.runtimes._modelMenuPortal;
  assert.ok(handle && menu);
  assert.equal(menu.parent, body);
  menu.style = {};
  menu.offsetWidth = 270;
  menu.offsetHeight = 300;

  // The agent table (and any nested scroller) does not bubble scroll events;
  // the capture listener must still reposition the fixed portal.
  let rect = { left: 20, top: 40, bottom: 68, right: 80 };
  handle.chip.getBoundingClientRect = () => rect;
  r.runtimes.positionAgentModelMenu();
  assert.equal(menu.style.left, '20px');
  assert.equal(menu.style.top, '72px');

  const table = createNode();
  table.className = 'agent-table';
  const fireScroll = (target) => {
    assert.ok((r.documentListeners.scroll || []).length > 0);
    for (const handler of r.documentListeners.scroll || []) handler({ target });
  };
  rect = { left: 120, top: 40, bottom: 68, right: 180 };
  fireScroll(table);
  assert.equal(menu.style.left, '120px', 'horizontal table scroll moves the menu with its chip');
  assert.equal(menu.style.top, '72px');

  rect = { left: 120, top: 200, bottom: 228, right: 180 };
  fireScroll(table);
  assert.equal(menu.style.top, '232px', 'vertical table scroll moves the menu with its chip');

  // A chip scrolled out of the table keeps the menu clamped inside the viewport.
  rect = { left: -120, top: -260, bottom: -232, right: -60 };
  fireScroll(table);
  assert.equal(menu.style.left, '8px');
  assert.equal(menu.style.top, '8px');
  assert.equal(r.runtimes._modelMenuPortal, menu, 'the menu stays open and readable');
});

// Opens the inline portal menu on a body container that tracks children the
// same way the real document does.
async function openPortalMenu(options = {}) {
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    models: {
      'conn-1|codex': {
        hostId: 'conn-1',
        agent: 'codex',
        models: [{ id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-5-mini', label: 'GPT-5 mini' }],
      },
    },
    ...options,
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const body = r.documentStub.body;
  body.children = [];
  body.appendChild = function appendChild(node) {
    if (node.parent && Array.isArray(node.parent.children)) {
      node.parent.children = node.parent.children.filter((child) => child !== node);
    }
    body.children.push(node);
    node.parent = body;
    return node;
  };
  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  return {
    r,
    body,
    chip,
    handle: r.runtimes._modelMenuHandle,
    menu: r.runtimes._modelMenuPortal,
  };
}

function countingStyle() {
  const values = {};
  const writes = { left: 0, top: 0 };
  const style = {};
  for (const key of ['left', 'top']) {
    Object.defineProperty(style, key, {
      get() { return values[key]; },
      set(value) { writes[key] += 1; values[key] = value; },
    });
  }
  return { style, writes };
}

test('global listeners register once with capture and survive repeated init', async () => {
  const r = createRenderer();
  await r.ready;
  const docCount = (type) => (r.documentListeners[type] || []).length;
  const winCount = (type) => (r.windowListeners[type] || []).length;
  assert.equal(docCount('scroll'), 1);
  assert.equal(docCount('keydown'), 1);
  assert.equal(docCount('click'), 1);
  assert.equal(winCount('resize'), 1);
  assert.deepEqual(r.documentListenerOptions.scroll, [true],
    'scroll listens in the capture phase so nested scrollers are seen');
  r.runtimes.init();
  r.runtimes.init();
  await tick();
  assert.equal(docCount('scroll'), 1);
  assert.equal(docCount('keydown'), 1);
  assert.equal(docCount('click'), 1);
  assert.equal(winCount('resize'), 1);
  assert.deepEqual(r.documentListenerOptions.scroll, [true]);
  assert.equal((r.windowListenerOptions.resize || []).length, 1);
});

test('positionAgentModelMenu clamps against the client width and skips unchanged style writes', async () => {
  const { r, handle, menu } = await openPortalMenu();
  r.documentStub.documentElement.clientWidth = 785;
  r.documentStub.documentElement.clientHeight = 600;
  r.window.innerWidth = 800;
  r.window.innerHeight = 600;
  menu.offsetWidth = 270;
  menu.offsetHeight = 300;
  const { style, writes } = countingStyle();
  menu.style = style;
  handle.chip.getBoundingClientRect = () => ({ left: 700, top: 40, bottom: 68, right: 760 });
  r.runtimes.positionAgentModelMenu();
  // 785 - 270 - 8 = 507: the scrollbar gutter is not usable viewport width.
  assert.equal(style.left, '507px');
  assert.equal(style.top, '72px');
  assert.deepEqual(writes, { left: 1, top: 1 });
  r.runtimes.positionAgentModelMenu();
  r.runtimes.positionAgentModelMenu();
  assert.deepEqual(writes, { left: 1, top: 1 }, 'unchanged position does not touch style again');
  handle.chip.getBoundingClientRect = () => ({ left: 20, top: 40, bottom: 68, right: 80 });
  r.runtimes.positionAgentModelMenu();
  assert.equal(style.left, '20px');
  assert.deepEqual(writes, { left: 2, top: 1 }, 'only the changed coordinate is written');
  const carried = handle;
  r.runtimes.closeModelMenus();
  assert.equal(carried._modelMenuPosition, null, 'closing clears the cached position');
});

test('scrolling inside the portal does not reposition or rewrite the menu style', async () => {
  const { r, handle, menu } = await openPortalMenu();
  r.documentStub.documentElement.clientWidth = 800;
  r.documentStub.documentElement.clientHeight = 600;
  menu.offsetWidth = 270;
  menu.offsetHeight = 300;
  let rect = { left: 20, top: 40, bottom: 68, right: 80 };
  handle.chip.getBoundingClientRect = () => rect;
  const { style, writes } = countingStyle();
  menu.style = style;
  r.runtimes.positionAgentModelMenu();
  assert.deepEqual(writes, { left: 1, top: 1 });
  const scroll = (target) => {
    for (const handler of r.documentListeners.scroll || []) handler({ target });
  };
  const option = within(menu, 'model-option')[0];
  rect = { left: 120, top: 200, bottom: 228, right: 180 };
  scroll(option);
  scroll(menu);
  assert.equal(style.left, '20px');
  assert.equal(style.top, '72px');
  assert.deepEqual(writes, { left: 1, top: 1 }, 'inside-portal scroll is ignored');
  scroll(createNode());
  assert.equal(style.left, '120px');
  assert.equal(style.top, '232px');
  assert.deepEqual(writes, { left: 2, top: 2 });
});

test('scroll and resize bursts coalesce to one reposition per animation frame', async () => {
  const frames = [];
  const { r, handle, menu } = await openPortalMenu({
    requestAnimationFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
  });
  r.documentStub.documentElement.clientWidth = 800;
  r.documentStub.documentElement.clientHeight = 600;
  menu.offsetWidth = 270;
  menu.offsetHeight = 300;
  let rect = { left: 20, top: 40, bottom: 68, right: 80 };
  handle.chip.getBoundingClientRect = () => rect;
  const { style, writes } = countingStyle();
  menu.style = style;
  let positioned = 0;
  const base = r.runtimes.positionAgentModelMenu;
  r.runtimes.positionAgentModelMenu = function position() {
    positioned += 1;
    return base.call(this);
  };
  const scroll = (target) => {
    for (const handler of r.documentListeners.scroll || []) handler({ target });
  };
  const table = createNode();
  rect = { left: 120, top: 200, bottom: 228, right: 180 };
  scroll(table);
  scroll(table);
  scroll(table);
  for (const handler of r.windowListeners.resize || []) handler({});
  assert.equal(frames.length, 1, 'bursts schedule a single frame');
  assert.equal(positioned, 0, 'no layout read before the frame flushes');
  frames.shift()();
  assert.equal(positioned, 1);
  assert.equal(style.left, '120px');
  assert.equal(style.top, '232px');
  assert.deepEqual(writes, { left: 1, top: 1 });
  scroll(table);
  assert.equal(frames.length, 1, 'a new scroll after the flush schedules again');
  frames.shift()();
  assert.equal(positioned, 2);
  assert.deepEqual(writes, { left: 1, top: 1 }, 'unchanged position is not rewritten');
});

test('updateAgentModelMenu follows a renamed profile and drops the portal when deleted', async () => {
  const { r, body, handle, menu } = await openPortalMenu();
  const profile = r.runtimes.profiles.find((item) => item.id === 'ap-a');
  profile.name = 'Alpha Renamed';
  profile.model = 'gpt-5-mini';
  assert.equal(r.runtimes.updateAgentModelMenu(), true);
  assert.equal(handle.profileId, 'ap-a');
  assert.deepEqual(within(menu, 'selected').map((item) => item['data-id']), ['gpt-5-mini'],
    'the redraw uses the latest profile state');
  r.runtimes.profiles.splice(0, 1);
  assert.equal(r.runtimes.updateAgentModelMenu(), false);
  assert.equal(r.runtimes._modelMenuProfileId, null);
  assert.equal(r.runtimes._modelMenuPortal, null);
  assert.equal(r.runtimes._modelMenuHandle, null);
  assert.equal(body.children.includes(menu), false, 'the portal is removed from body');
  assert.equal(body.children.length, 0);
});

test('model failures show the concrete reason as plain text in every model surface', async () => {
  const rawError = 'Host local (本机) is denied by agent-policy.json hosts.deny <&>';
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    modelsError: rawError,
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const expected = r.t('runtimes.models.errorReason', { message: rawError });

  // Profile editor dropdown.
  r.runtimes.openProfile(null);
  r.node('profile-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  const snap = r.runtimes.modelSnapshot('conn-1', 'codex');
  assert.equal(snap.status, 'error');
  assert.equal(snap.error, rawError);
  const status = r.node('profile-model-status');
  assert.equal(status.textContent, expected);
  assert.ok(status.textContent.includes(rawError));
  assert.equal(status.innerHTML, '', 'the reason is set as text, never as markup');
  assert.equal(status.children.length, 0);
  r.runtimes.closeProfile();

  // Dispatch dialog reuses modelStatusText and gets the same reason.
  const row = r.runtimes.rowByKey('builtin:codex', 'conn-1');
  assert.equal(r.runtimes.openDispatch(row), true);
  await tick();
  await tick();
  r.node('agents-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(r.node('agents-model-status').textContent, expected);
  r.runtimes.closeDispatch();

  // Inline row menu.
  r.runtimes.showView('agents');
  const chip = within(r.node('rt-profiles-list'), 'agent-model-chip')[0];
  chip.listeners.click[0](clickEvent);
  await tick();
  await tick();
  const menu = within(r.node('rt-profiles-list'), 'agent-model-menu')[0];
  assert.ok(menu);
  const menuStatus = within(menu, 'model-status')[0];
  assert.equal(menuStatus.textContent, expected);
  assert.equal(menuStatus.innerHTML, '', 'no HTML sink is used for the reason');
  assert.ok(menuStatus.children.every((child) => typeof child === 'string'),
    'the reason is passed as text, not as element nodes');

  // Without a reason the previous generic copy still applies.
  assert.equal(r.runtimes.modelStatusText({ status: 'error', models: [], error: null }, 'codex'),
    r.t('runtimes.models.error'));
  const cachedAt = Date.now() - 45 * 60 * 1000;
  assert.equal(r.runtimes.modelStatusText(
    { status: 'error', models: [{ id: 'c-1' }], fromCache: true, at: cachedAt, error: '' }, 'codex'),
    r.t('runtimes.models.errorCache', {
      source: 'Codex',
      minutes: r.runtimes.modelCacheMinutes(cachedAt),
    }));

  // Cached fallback combines the reason with the cache hint.
  const cached = createRenderer({
    storage: {
      ...cacheStorage({ 'conn-1': [codexEntry] }),
      ...modelCacheStorage({
        'conn-1': { codex: modelCacheRecord(cachedAt, [{ id: 'cached-1', label: 'Cached One' }]) },
      }),
    },
    modelsError: rawError,
  });
  await cached.ready;
  cached.runtimes.openProfile(null);
  cached.node('profile-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  assert.equal(cached.node('profile-model-status').textContent,
    cached.t('runtimes.models.errorCacheReason', {
      message: rawError,
      source: 'Codex',
      minutes: cached.runtimes.modelCacheMinutes(cachedAt),
    }));

  // A very long backend message is truncated instead of flooding the menu.
  const longError = 'policy ' + 'a'.repeat(300);
  const long = createRenderer({
    storage: cacheStorage({ 'conn-1': [codexEntry] }),
    modelsError: longError,
  });
  await long.ready;
  long.runtimes.openProfile(null);
  long.node('profile-model-toggle').listeners.click[0](clickEvent);
  await tick();
  await tick();
  const longSnap = long.runtimes.modelSnapshot('conn-1', 'codex');
  assert.equal(longSnap.error, longError, 'the raw snapshot error is kept intact');
  const reason = long.runtimes.modelErrorReason(longSnap);
  assert.ok(reason.length <= 181, 'the displayed reason is truncated');
  assert.equal(reason.slice(-1), '…');
  assert.equal(long.runtimes.modelStatusText(longSnap, 'codex'),
    long.t('runtimes.models.errorReason', { message: reason }));
});

test('ARIA roles and the narrow-view container layout are wired', async () => {
  const html = read('index.html');
  assert.equal((html.match(/class="agent-th" role="columnheader"/g) || []).length, 12);
  assert.doesNotMatch(html, /class="task-stat-row[^"]*"[^>]*role="row"/);

  const css = read('styles.css');
  assert.match(css, /#view-agents\s*\{[^}]*container-type:\s*inline-size/s);
  assert.match(css, /#view-agents\s*\{[^}]*container-name:\s*agents-view/s);
  const cqStart = css.indexOf('@container agents-view (max-width: 980px)');
  const cqEnd = css.indexOf('@media (max-width: 900px)', cqStart);
  assert.ok(cqStart > 0 && cqEnd > cqStart, 'container query precedes the viewport media fallback');
  const cq = css.slice(cqStart, cqEnd);
  assert.match(cq, /\.rt-shell\s*\{[^}]*flex-direction:\s*column/s);
  assert.match(cq, /\.rt-subnav\s*\{[^}]*flex-direction:\s*row[^}]*overflow-x:\s*auto/s);
  assert.match(cq, /\.rt-props\s*\{[^}]*display:\s*none/s);
  assert.match(cq, /\.rt-head\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(cq, /\.rt-head \.rt-search\s*\{[^}]*order:\s*3[^}]*flex:\s*1 1 100%/s);
  assert.match(cq, /\.rt-table\s*\{[^}]*min-width:\s*780px/s);
  assert.match(cq, /\.agent-thead,\s*\.agent-row,\s*\.agent-row\.profile-card\s*\{[^}]*min-width:\s*746px/s);
  assert.match(cq, /\.task-kpis\s*\{[^}]*grid-template-columns:\s*repeat\(2/s);
  assert.match(cq, /\.task-stat-head,\s*\.task-stat-row\s*\{[^}]*min-width:\s*560px/s);
  assert.match(css, /\.agent-row\.profile-card\s*\{[^}]*min-width:\s*844px/s);
  assert.match(css, /#rt-panel-agents \.agent-table\s*\{[^}]*overflow:\s*auto/s);
  assert.match(css, /\.model-menu\.model-menu-portal\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /@media \(max-width: 900px\)\s*\{[\s\S]*?\.agent-thead,\s*\.agent-row,\s*\.agent-row\.profile-card/);

  const stamp = Date.now();
  const r = createRenderer({
    profiles: [storedProfile('ap-a', { name: 'Alpha', agent: 'codex', model: 'gpt-5' })],
    tasks: [{
      id: 't1', hostId: 'conn-1', host: 'Prod', agent: 'codex', status: 'running',
      profileId: 'ap-a', profileName: 'Alpha', startedAt: stamp, finishedAt: 0,
    }],
  });
  await r.ready;
  await r.runtimes.loadProfiles();
  r.runtimes.render();
  const cards = within(r.node('rt-profiles-list'), 'profile-card');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].role, 'row');
  const cells = within(cards[0], 'agent-cell');
  assert.equal(cells.length, 6);
  assert.ok(cells.every((cell) => cell.role === 'cell'), 'every generated agent cell is a cell');
  r.runtimes.showView('tasks');
  const taskRows = within(r.node('rt-tasks-list'), 'task-stat-row');
  assert.equal(taskRows.length, 1);
  assert.equal(taskRows[0].role, undefined, 'task stats no longer claim table-row semantics');
});
