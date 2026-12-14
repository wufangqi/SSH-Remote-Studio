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
  'view-agents',
  'rt-hosts', 'rt-sub', 'rt-daemon', 'rt-daemon-meta', 'rt-stat-total',
  'rt-stat-dispatch', 'rt-stat-running', 'rt-notice', 'rt-status', 'rt-error',
  'rt-rows', 'rt-empty', 'rt-props', 'rt-props-title', 'rt-props-body',
  'rt-props-actions', 'rt-props-close', 'rt-refresh', 'rt-add', 'rt-scrim',
  'rt-add-dialog', 'rt-add-title', 'rt-name', 'rt-kind', 'rt-command', 'rt-args',
  'rt-cwd', 'rt-timeout', 'rt-add-error', 'rt-add-close', 'rt-add-cancel',
  'rt-add-save',
  'rt-profiles', 'rt-profiles-count', 'rt-profiles-list', 'rt-profiles-empty',
  'rt-profiles-error', 'rt-profile-add',
  'profile-dialog', 'profile-title', 'profile-name', 'profile-description',
  'profile-agent', 'profile-model', 'profile-cwd', 'profile-timeout',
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
  const documentStub = {
    hidden: false,
    documentElement: { dataset: {}, lang: '' },
    body: { classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
    getElementById: (id) => node(id),
    querySelector: (selector) => (selector.startsWith('#') ? node(selector.slice(1)) : null),
    querySelectorAll: () => [],
    addEventListener(type, handler) {
      (documentListeners[type] = documentListeners[type] || []).push(handler);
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
  };
  let listResult = options.custom || [];
  // `profiles` may be a plain list or a `ProfileList` answer (`profiles` +
  // `error`), which is what a corrupt `agent-profiles.json` returns.
  let profileResult = options.profiles || [];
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
        return { ...profile, id: profile.id || 'ap-new', revision: 1 };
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

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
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
    t: (key, params) => sandbox.t(key, params),
    filesTouched: () => filesTouched,
    setProbeEntries(next) { probeEntries = next; },
    setLocalProbeEntries(next) { localProbeEntries = next; },
    setProbeError(message) { probeError = message; },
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
    'agents-delegates-empty', 'agents-delegates-hint']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // The profiles strip sits between the runtime summary and the detection note.
  assert.ok(html.indexOf('id="rt-profiles"') > html.indexOf('class="rt-summary"'));
  assert.ok(html.indexOf('id="rt-profiles"') < html.indexOf('id="rt-notice"'));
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
    '.dispatch-delegates', '.delegate-list']) {
    assert.ok(css.includes(needle), needle);
  }
  assert.match(css, /\.welcome-cards\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);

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
    'profiles.err.combined', 'agents.profile']) {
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
  });
  await Promise.all([r.ready, r.runtimes.loadCustom()]);

  const rows = hostRows(r.runtimes, 'conn-1');
  // Inventory order decides the order; gemini has no probe entry, so no row.
  assert.deepEqual(plain(rows.map((row) => row.key)), ['builtin:codex', 'builtin:pi', 'detected:claude', 'custom:rt-1']);
  const codex = rows[0];
  assert.equal(codex.source, 'builtin');
  assert.equal(codex.name, 'Codex');
  assert.equal(codex.dispatchable, true);
  assert.equal(codex.editable, false);
  assert.equal(codex.health, 'online');
  assert.equal(codex.entry.path, '/usr/local/bin/codex');
  assert.deepEqual(plain(codex.capabilities), ['detect', 'dispatch', 'structured']);
  const pi = rows[1];
  assert.equal(pi.health, 'missing', 'a built-in that is not installed is still dispatchable');
  assert.equal(pi.dispatchable, true);
  const claude = rows[2];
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

  // A host that is not connected and has no cache: built-ins are offline and
  // only that host's own custom runtime is listed.
  const offline = hostRows(r.runtimes, 'conn-2');
  assert.deepEqual(plain(offline.map((row) => row.key)), ['builtin:codex', 'builtin:pi', 'custom:rt-2']);
  assert.deepEqual([...new Set(offline.map((row) => row.health))], ['offline']);

  // The local chip is probeable now, but its rows dispatch only after the
  // Settings switch; the default is off.
  const local = hostRows(r.runtimes, 'local');
  assert.deepEqual([...new Set(local.map((row) => row.dispatchable))], [false]);
  assert.deepEqual([...new Set(local.map((row) => row.health))], ['unknown'],
    'nothing is known before the local probe runs');
  assert.equal(r.runtimes.openDispatch(local[0]), false);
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
  assert.deepEqual(plain(rows.map((row) => row.key)), ['builtin:codex', 'builtin:pi', 'detected:gemini']);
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
  assert.deepEqual(plain(rows.map((row) => row.key)), ['builtin:codex', 'builtin:pi']);
  assert.equal(rows[0].health, 'online', 'a local row reports the probe result now');
  assert.equal(rows[1].health, 'missing');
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
  assert.deepEqual(readOnly.map((node) => node.textContent), ['Local off', 'Local off']);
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
  const r = createRenderer({ sessions: {} });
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

  // A row without a probe entry has no detection pass to report.
  r.runtimes.selectRow('builtin:pi');
  const builtinProps = plain(propPairs(r.node('rt-props-body')));
  assert.ok(builtinProps.some(([label, value]) => label === 'Detected by' && value === 'Unknown'),
    JSON.stringify(builtinProps));
});

test('the dispatch dialog opens prefilled from a built-in runtime and validates the form', async () => {
  const terminal = createTerminal({ ok: true, cwd: '/srv/app', reason: '' });
  const r = createRenderer({ terminal, tasks: [] });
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
  const r = createRenderer({ terminal });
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
  const waiting = createRenderer({ terminal });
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
  const noTerminal = createRenderer({ terminal: null });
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
    Array.from(noTerminal.storage.keys()).filter((key) => key !== 'srs.lang'),
    [],
    'opening the dialog writes no preference until the user toggles it',
  );
});

test('the follow preference persists and is restored on the next dispatch', async () => {
  const terminal = createTerminal({ ok: true, cwd: '/srv/app', reason: '' });
  const r = createRenderer({ terminal });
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
    storage: { 'srs.dispatch.followTerminal': '0' },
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
  const on = createRenderer({ terminal, storage: { 'srs.dispatch.followTerminal': '1' } });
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
  assert.deepEqual(
    within(first, 'profile-meta')[0].children.map((item) => item.textContent),
    ['model sonnet', 'cwd /srv/app', 'timeout 600s', 'instructions 11 B'],
  );
  assert.deepEqual(
    within(first, 'profile-actions')[0].children
      .filter((item) => item.tagName === 'BUTTON').length,
    3,
    'Use, edit and delete are offered on every card',
  );

  // A profile without description, model, cwd or timeout shows only what it set.
  const second = cards[1];
  assert.equal(within(second, 'profile-agent')[0].textContent, 'Custom');
  assert.equal(within(second, 'profile-desc').length, 0);
  assert.deepEqual(
    within(second, 'profile-meta')[0].children.map((item) => item.textContent),
    ['instructions 0 B'],
  );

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
  const r = createRenderer({ profiles: [storedProfile('ap-1')] });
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
  assert.equal(r.node('dispatch-runtime').textContent, 'Profile: Reviewer · Claude');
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
  assert.equal(r.node('agents-profile-hint').textContent, 'Read-only review of the diff and tests · this profile has no instructions');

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
  assert.match(r.node('agents-form-error').textContent, /profile instructions and the prompt/i,
    'the error blames the composed prompt, not the textarea');

  // The same prompt without a profile is accepted, so the profile is why.
  const plainRun = createRenderer();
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

test('the profile editor validates input and saves camelCase fields without a revision', async () => {
  const r = createRenderer({ profiles: [storedProfile('ap-1')] });
  await r.ready;
  await r.runtimes.loadProfiles();

  // A new profile starts from the form's own defaults.
  assert.equal(r.runtimes.openProfile(null), true);
  assert.equal(r.node('profile-dialog').hidden, false);
  assert.equal(r.node('rt-scrim').hidden, false);
  assert.equal(r.node('profile-title').textContent, 'New agent profile');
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
  assert.equal(r.calls.toast[0][0], 'Saved profile Deploy bot');

  // Editing keeps the id, always stores POSIX (the built-ins need it) and
  // never sends the display-only revision back.
  assert.equal(r.runtimes.openProfile(r.runtimes.profiles[0]), true);
  assert.equal(r.node('profile-title').textContent, 'Edit agent profile');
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
  assert.equal(r.calls.toast[r.calls.toast.length - 1][0], 'Deleted profile Reviewer');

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

  const profile = { id: 'ap-1', name: 'Reviewer', agent: 'claude' };
  await context.window.api.profiles.save(profile);
  // The id is a string on the wire even when the caller passes a number.
  await context.window.api.profiles.remove(7);
  await context.window.api.profiles.list();

  assert.deepEqual(calls[5], ['agent_profile_save', { profile }]);
  assert.deepEqual(calls[6], ['agent_profile_delete', { profileId: '7' }]);
  assert.deepEqual(calls[7], ['agent_profiles_list', {}]);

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
