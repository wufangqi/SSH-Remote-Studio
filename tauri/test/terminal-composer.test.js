'use strict';
// Renderer checks for the terminal page task-dispatch composer. The real
// terminal-dispatch.js runs in a vm context against a minimal DOM shim and the
// real i18n dictionaries. No backend, no PTY, no network, no credentials.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

// Strips // and /* */ comments while leaving string and regex literals alone,
// so source guards only inspect executable code and never trip on comments
// that explain what the module deliberately does not touch.
const stripComments = (source) => {
  let out = '';
  let i = 0;
  let quote = null;
  let regex = false;
  let inClass = false;
  const canStartRegex = (text) => {
    const trimmed = text.replace(/\s+$/, '');
    if (!trimmed) return true;
    if (/[=(:,!&|?{};+\-*%^~<>]$/.test(trimmed)) return true;
    return /(?:^|[^\w$])(?:return|typeof|case|in|of|new|delete|void|throw|yield|await|else|do)$/.test(trimmed);
  };
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) { out += next; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (regex) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) { out += next; i += 2; continue; }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) regex = false;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '/' && canStartRegex(out)) { regex = true; inClass = false; }
    out += ch;
    i += 1;
  }
  return out;
};

const hasClass = (node, className) => {
  if (!node) return false;
  if (node.classes && node.classes.has(className)) return true;
  return String(node.className || '').split(/\s+/).includes(className);
};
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
const textOf = (node) => {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  let text = '';
  for (const child of node.children || []) text += textOf(child);
  return text || node.textContent || '';
};

function createNode(id = '') {
  const classes = new Set();
  let className = '';
  let html = '';
  const children = [];
  const node = {
    id,
    nodeType: 1,
    title: '',
    textContent: '',
    tagName: '',
    hidden: false,
    disabled: false,
    value: '',
    selectionStart: 0,
    scrollTop: 0,
    scrollHeight: 0,
    dataset: {},
    attrs: {},
    listeners: {},
    classes,
    children,
    parent: null,
    classList: {
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        className = [...classes].join(' ');
        return on;
      },
      add(name) { classes.add(name); className = [...classes].join(' '); },
      remove(name) { classes.delete(name); className = [...classes].join(' '); },
      contains(name) { return classes.has(name); },
    },
    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    },
    setAttribute(key, value) {
      const text = String(value);
      this.attrs[key] = text;
      // Reflect the attributes the real app reads back as DOM properties.
      if (key === 'class') { this.className = text; return; }
      if (key === 'id') this.id = text;
      else if (key === 'type') this.type = text;
      else if (key === 'title') this.title = text;
      else if (key === 'value') this.value = text;
      else if (key === 'tabindex') this.tabIndex = Number(text);
      else if (key === 'disabled' || key === 'hidden') {
        // HTML boolean attributes: presence means true whatever the text is.
        this[key] = true;
      }
      if (key.startsWith('aria-') || key.startsWith('data-')) this[key] = text;
    },
    getAttribute(key) { return this.attrs[key]; },
    removeAttribute(key) {
      delete this.attrs[key];
      if (key.startsWith('aria-') || key.startsWith('data-')) delete this[key];
    },
    contains(other) {
      let walk = other;
      while (walk) {
        if (walk === this) return true;
        walk = walk.parent;
      }
      return false;
    },
    focus() { this.focused = true; },
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    scrollIntoView() {},
    querySelector(selector) {
      if (selector === '.dot') return this._dot || null;
      return null;
    },
    append(...items) {
      for (const child of items) {
        if (child === null || child === undefined || child === false) continue;
        if (typeof child === 'object' && child.parent) {
          child.parent.children.splice(child.parent.children.indexOf(child), 1);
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
  Object.defineProperty(node, 'className', {
    get() { return className; },
    set(value) {
      className = String(value == null ? '' : value);
      node.attrs.class = className;
      classes.clear();
      for (const name of className.split(/\s+/)) if (name) classes.add(name);
    },
  });
  Object.defineProperty(node, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = String(value);
      if (html === '') {
        children.length = 0;
        node.textContent = '';
      }
    },
  });
  return node;
}

const builtin = (kind, name, command) => ({
  key: 'builtin:' + kind,
  source: 'builtin',
  kind,
  name,
  command,
  args: [],
  timeoutSec: null,
  dispatchable: true,
  models: true,
});
const detected = (kind, name, command, dispatchable = true) => ({
  key: 'detected:' + kind,
  source: 'detected',
  kind,
  name,
  command,
  args: [],
  timeoutSec: null,
  dispatchable,
  models: false,
});
const custom = (overrides = {}) => ({
  key: 'custom:c1',
  id: 'c1',
  source: 'custom',
  kind: 'custom',
  name: 'Review Bot',
  command: './bin/review',
  args: ['--fast'],
  timeoutSec: 90,
  dispatchable: true,
  models: false,
  ...overrides,
});
const defaultRows = () => [
  builtin('pi', 'Pi', 'pi'),
  builtin('codex', 'Codex', 'codex'),
  detected('claude', 'Claude Code', 'claude'),
  detected('gemini', 'Gemini CLI', 'gemini', true),
  custom(),
];

function createComposer(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };

  const created = [];
  // Mirrors ui.js `el()`: only `class`, `style` and `on*` handlers are handled
  // specially; every other non-null attribute goes through setAttribute, so
  // getAttribute() sees the same values as in the real DOM.
  const makeEl = (tag, attrs = {}, ...children) => {
    const element = createNode();
    element.tagName = String(tag || '').toUpperCase();
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'class') element.className = String(value);
      else if (key === 'style') element.style = Object.assign(element.style || {}, { cssText: String(value) });
      else if (key.startsWith('on') && typeof value === 'function') {
        element.addEventListener(key.slice(2), value);
      } else if (value !== undefined && value !== null) {
        element.setAttribute(key, value);
      }
    }
    element.append(...children.flat());
    created.push(element);
    return element;
  };

  // Static markup mirrored from index.html, including the parent-child tree,
  // the initial hidden and disabled states the module relies on during its
  // first sync(), and the wrapper the outside-click guard checks with contains().
  const wrap = node('terminal-composer');
  wrap.hidden = true;
  const menu = node('mention-menu');
  menu.hidden = true;
  const search = node('mention-search');
  search.tagName = 'INPUT';
  const menuEmpty = node('mention-empty');
  menuEmpty.hidden = true;
  menu.append(
    search,
    node('mention-section'),
    node('mention-list'),
    menuEmpty,
  );

  const input = node('composer-input');
  input.tagName = 'TEXTAREA';
  const send = node('composer-send');
  send.tagName = 'BUTTON';
  send.disabled = true;
  const targetBtn = node('composer-target-btn');
  targetBtn.tagName = 'BUTTON';
  const hostTag = node('composer-host-tag');
  const dot = createNode();
  dot.className = 'dot';
  hostTag._dot = dot;
  hostTag.append(dot);
  const chip = node('composer-target-chip');
  chip.hidden = true;
  chip.append(node('composer-target-host'), node('composer-target-agent'));
  targetBtn.append(hostTag, chip);
  const clear = node('composer-target-clear');
  clear.hidden = true;
  const targetWrap = createNode();
  targetWrap.append(targetBtn, clear);
  const row = createNode();
  row.append(targetWrap, input, send);

  const error = node('composer-error');
  error.hidden = true;
  const scope = node('composer-scope');
  scope.append(node('composer-scope-text'));
  const footHint = node('composer-foot-hint');
  footHint.hidden = true;
  const foot = createNode();
  foot.append(scope, node('composer-count'), footHint, node('composer-send-hint'));

  const card = createNode();
  card.append(row, error, foot);
  wrap.append(menu, card);

  const bodyClasses = new Set();
  const documentListeners = {};
  const documentStub = {
    hidden: false,
    documentElement: { dataset: {}, lang: '' },
    body: {
      classList: {
        contains: (name) => bodyClasses.has(name),
        add: (name) => bodyClasses.add(name),
        remove: (name) => bodyClasses.delete(name),
        toggle: (name, force) => {
          const on = force === undefined ? !bodyClasses.has(name) : !!force;
          if (on) bodyClasses.add(name); else bodyClasses.delete(name);
          return on;
        },
      },
    },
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

  const state = {
    hostId: options.hostId !== undefined ? options.hostId : 'conn-1',
    connected: new Set(options.connected || ['conn-1']),
    localEnabled: options.localEnabled === true,
    rowsByHost: options.rowsByHost || {
      'conn-1': defaultRows(),
      'conn-2': [builtin('codex', 'Codex', 'codex')],
      local: [builtin('pi', 'Pi', 'pi')],
    },
    cwdByHost: options.cwdByHost || {
      'conn-1': { ok: true, reason: '', cwd: '/srv/app' },
    },
    hostNames: { 'conn-1': 'Prod', 'conn-2': 'Ops', local: 'This machine' },
    cacheAt: options.cacheAt !== undefined ? options.cacheAt : Date.now(),
    fresh: options.fresh !== false,
    loadInventoryCalls: 0,
    loadCustomCalls: 0,
    probeCalls: [],
    cwdListeners: [],
  };

  const runtimes = {
    _inventory: [],
    custom: [],
    rows(host) {
      return (state.rowsByHost[host] || []).map((row) => ({ ...row }));
    },
    hostName(host) { return state.hostNames[host] || host || ''; },
    localHostEnabled() { return state.localEnabled; },
    cacheFor(host) {
      if (!state.cacheAt) return null;
      return { at: state.cacheAt };
    },
    async loadInventory() {
      state.loadInventoryCalls += 1;
      runtimes._inventory = [{ id: 'pi' }, { id: 'codex' }];
      return runtimes._inventory;
    },
    async loadCustom() {
      state.loadCustomCalls += 1;
      runtimes.custom = [{ id: 'c1' }];
      return runtimes.custom;
    },
    canProbe(host) { return host !== 'local'; },
    cacheFresh() { return state.fresh; },
    async probe(host, opts) {
      state.probeCalls.push([host, opts]);
      return [];
    },
    normalizeTerminalCwd(cwd) {
      const text = String(cwd == null ? '' : cwd).trim();
      return /^\/[A-Za-z]:\//.test(text) ? text.slice(1) : text;
    },
  };

  const terminal = {
    currentHostId: () => state.hostId,
    connected: (id) => state.connected.has(id),
    cwdStateFor: (id) => state.cwdByHost[id] || { ok: false, reason: 'pending', cwd: '' },
    onCwdChange(fn) {
      state.cwdListeners.push(fn);
      return () => {
        const at = state.cwdListeners.indexOf(fn);
        if (at >= 0) state.cwdListeners.splice(at, 1);
      };
    },
  };

  const taskCalls = [];
  const tasks = {
    async refresh() { taskCalls.push('refresh'); },
    async openTask(id) { taskCalls.push(['openTask', id]); },
  };

  const toasts = [];
  const App = {
    terminal,
    runtimes,
    tasks,
    state: { localHostEnabled: state.localEnabled },
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    toast: (message, extra = {}) => { toasts.push({ message, ...extra }); },
  };

  const startCalls = [];
  const requests = [];
  let startMode = 'ok';
  let startError = 'boom';
  let startPromise = null;
  const api = {
    agents: {
      start: async (request) => {
        requests.push(plain(request));
        startCalls.push(plain(request));
        if (startMode === 'missing') throw new Error('unreachable');
        if (startMode === 'fail') throw new Error(startError);
        if (startMode === 'deferred') {
          await startPromise;
          return { id: 'task-deferred' };
        }
        return { id: 'task-9' };
      },
    },
  };

  const localStorageStub = {
    getItem: () => null,
    setItem() {},
    removeItem() {},
  };

  const sandbox = {
    console,
    TextEncoder,
    setTimeout,
    clearTimeout,
    document: documentStub,
    localStorage: localStorageStub,
    App,
    api,
    fmtTime: (ms) => 'T' + ms,
    $: (selector) => documentStub.querySelector(selector),
    el: makeEl,
    icon: (name) => {
      const svg = createNode();
      svg.tagName = 'SVG';
      svg.iconName = name;
      return svg;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  vm.runInContext("setLang('en')", sandbox);
  vm.runInContext(read('terminal-dispatch.js'), sandbox, { filename: 'terminal-dispatch.js' });

  const composer = sandbox.App.terminalComposer;
  return {
    composer,
    App,
    api,
    terminal,
    runtimes,
    state,
    node,
    created,
    documentStub,
    documentListeners,
    taskCalls,
    toasts,
    requests,
    startCalls,
    setStartMode(mode, error) { startMode = mode; if (error) startError = error; },
    setDeferred(promise) { startPromise = promise; },
    type(value, caret = String(value).length) {
      input.value = value;
      input.selectionStart = caret;
      input.selectionEnd = caret;
      input.listeners.input[0]();
    },
    clickInput() {
      if (typeof input.listeners.click[0] === 'function') input.listeners.click[0]({});
    },
    focusInput() {
      if (typeof input.listeners.focus[0] === 'function') input.listeners.focus[0]({});
    },
    key(key, extra = {}, target = input) {
      const event = { key, shiftKey: false, isComposing: false, prevented: false, ...extra };
      event.preventDefault = () => { event.prevented = true; };
      target.listeners.keydown[0](event);
      return event;
    },
  };
}

const flush = async (times = 4) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('the @ mention parser only triggers on a boundary token under the caret', () => {
  const r = createComposer();
  const c = r.composer;
  assert.deepEqual(plain(c.mentionQueryAt('@', 1)), { start: 0, query: '' });
  assert.deepEqual(plain(c.mentionQueryAt('@co', 3)), { start: 0, query: 'co' });
  assert.deepEqual(plain(c.mentionQueryAt('fix bug @cl', 11)), { start: 8, query: 'cl' });
  assert.deepEqual(plain(c.mentionQueryAt('a @pi more', 5)), { start: 2, query: 'pi' });
  assert.equal(c.mentionQueryAt('a @pi more', 6), null,
    'a caret behind the space after the token does not match');
  assert.equal(c.mentionQueryAt('a @pi more', 10), null,
    'text after the caret never turns an older token into a mention');
  assert.equal(c.mentionQueryAt('foo@bar', 7), null, 'an email is not a mention');
  assert.equal(c.mentionQueryAt('fix bug @cl more', 14), null,
    'a completed token no longer matches once the caret moves into the next word');
  assert.equal(c.mentionQueryAt('@', 0), null);
  assert.deepEqual(plain(c.mentionQueryAt('line\n@ex', 8)), { start: 5, query: 'ex' });

  // Chinese punctuation and CJK text after are valid boundaries.
  assert.deepEqual(plain(c.mentionQueryAt('中文@pi', 6)), { start: 2, query: 'pi' });
  assert.deepEqual(plain(c.mentionQueryAt('，@pi', 4)), { start: 1, query: 'pi' });
  assert.deepEqual(plain(c.mentionQueryAt('。@cl', 4)), { start: 1, query: 'cl' });
  assert.deepEqual(plain(c.mentionQueryAt('(@pi', 4)), { start: 1, query: 'pi' });
  assert.deepEqual(plain(c.mentionQueryAt('中@pi', 4)), { start: 1, query: 'pi' });
  // Emails, ASCII words, paths and nested @ never trigger.
  assert.equal(c.mentionQueryAt('a@b.com', 7), null);
  assert.equal(c.mentionQueryAt('foo@bar', 7), null);
  assert.equal(c.mentionQueryAt('abc@def', 7), null);
  assert.equal(c.mentionQueryAt('first.last@host', 15), null);
  assert.equal(c.mentionQueryAt('x/@y', 4), null);
  assert.equal(c.mentionQueryAt('x\\@y', 4), null);
  assert.equal(c.mentionQueryAt('@a@b', 4), null);
});

test('candidate rows keep only dispatchable agents and honour search, cache and source labels', () => {
  const r = createComposer();
  const c = r.composer;
  const rows = c.candidateRows('conn-1');
  assert.deepEqual(rows.map((row) => row.kind), ['pi', 'codex', 'claude', 'custom'],
    'gemini is detect-only and never offered');

  assert.deepEqual(c.filterCandidates(rows, 'gemini', 'Prod').map((row) => row.kind), []);
  assert.deepEqual(c.filterCandidates(rows, 'codex', 'Prod').map((row) => row.kind), ['codex']);
  assert.deepEqual(c.filterCandidates(rows, 'claude', 'Prod').map((row) => row.kind), ['claude']);
  assert.deepEqual(c.filterCandidates(rows, 'review', 'Prod').map((row) => row.kind), ['custom']);
  assert.deepEqual(c.filterCandidates(rows, 'prod', 'Prod').map((row) => row.kind),
    ['pi', 'codex', 'claude', 'custom'], 'host label is searchable');
  assert.deepEqual(c.filterCandidates([
    { ...rows[0], dispatchable: false },
    { ...rows[1], kind: 'gemini', dispatchable: true },
    { ...rows[2], kind: 'claude', dispatchable: true },
  ], '', 'Prod').map((row) => row.kind), ['claude']);
  assert.equal(c.candidateRows('local').length, 0, 'local host rows stay hidden while the opt-in is off');
  r.state.localEnabled = true;
  assert.deepEqual(c.candidateRows('local').map((row) => row.kind), ['pi']);
  assert.equal(c.candidateRows('conn-2').length, 0, 'a disconnected host has no candidates');

  // Option views reuse the runtime rows and label their source/availability.
  const recent = c.optionView(rows[0], 'conn-1');
  assert.equal(recent.label, 'Pi');
  assert.equal(recent.hostLabel, 'Prod');
  assert.equal(recent.icon, 'spark');
  assert.equal(recent.tone, 'alt');
  assert.equal(recent.badge, 'Runtime');
  assert.equal(recent.sub, 'Built-in runtime · detected');

  r.state.cacheAt = Date.now() - 5 * 60000;
  const cached = c.optionView(rows[0], 'conn-1');
  assert.equal(cached.badge, 'Cache');
  assert.equal(cached.badgeClass, 'cache');
  assert.equal(cached.sub, 'Built-in runtime · cached 5 min ago');

  const detectedView = c.optionView(rows[2], 'conn-1');
  assert.equal(detectedView.icon, 'cpu');
  assert.equal(detectedView.badge, 'CLI');
  assert.equal(detectedView.sub, 'Detected CLI · login state comes from the remote CLI');

  const customView = c.optionView(rows[3], 'conn-1');
  assert.equal(customView.icon, 'cmd');
  assert.equal(customView.tone, 'warn');
  assert.equal(customView.badge, 'Custom');
  assert.equal(customView.sub, 'Custom runtime · command template configured');

  assert.equal(c.customCommandFor(rows[3]), './bin/review --fast "${SRS_AGENT_PROMPT_FILE}"');
});

test('buildRequest sends structured host/agent/prompt parameters and validates size limits', () => {
  const r = createComposer();
  const c = r.composer;
  const rows = defaultRows();
  const rowByKind = (kind) => {
    const found = rows.find((row) => row.kind === kind);
    assert.ok(found, 'missing fixture row: ' + kind);
    return found;
  };
  const piRow = rowByKind('pi');
  const codexRow = rowByKind('codex');
  const customRow = rowByKind('custom');
  const availability = { ok: true, hint: '', hostName: 'Prod', reason: '' };
  const base = {
    hostId: 'conn-1',
    availability,
    row: codexRow,
    prompt: 'fix the tests',
    currentHostId: 'conn-1',
    cwdState: { ok: true, reason: '', cwd: '/srv/app' },
  };

  const ok = plain(c.buildRequest(base));
  assert.deepEqual(ok.request, {
    host: 'conn-1',
    agent: 'codex',
    prompt: 'fix the tests',
    cwd: '/srv/app',
    sandbox: 'workspace-write',
    timeoutSec: 300,
  });

  // cwd follows only the same remote host with a settled observation.
  assert.deepEqual(plain(c.buildRequest({ ...base, currentHostId: 'conn-2' })).request.cwd, undefined);
  assert.deepEqual(plain(c.buildRequest({
    ...base, hostId: 'local', currentHostId: 'local',
    availability: { ok: true, hint: '', hostName: 'This machine', reason: '' },
  })).request.cwd, undefined);
  assert.deepEqual(plain(c.buildRequest({ ...base, cwdState: { ok: false, reason: 'pending', cwd: '/x' } })).request.cwd, undefined);
  assert.deepEqual(plain(c.buildRequest({ ...base, cwdState: { ok: true, reason: 'stale', cwd: '/x' } })).request.cwd, undefined);
  assert.equal(plain(c.buildRequest({
    ...base, cwdState: { ok: true, reason: '', cwd: '/C:/repo' },
  })).request.cwd, 'C:/repo', 'cwd is normalized like the runtimes dialog');
  assert.equal(plain(c.buildRequest({ ...base, cwdState: null })).request.cwd, undefined);

  // pi has no sandbox flag; custom carries the command template and timeout.
  const pi = plain(c.buildRequest({ ...base, row: piRow })).request;
  assert.equal(pi.sandbox, undefined);
  assert.equal(pi.shell, undefined);
  assert.equal(pi.timeoutSec, 300);
  const customReq = plain(c.buildRequest({ ...base, row: customRow })).request;
  assert.equal(customReq.agent, 'custom');
  assert.equal(customReq.shell, 'posix');
  assert.equal(customReq.customCommand, './bin/review --fast "${SRS_AGENT_PROMPT_FILE}"');
  assert.equal(customReq.timeoutSec, 90);
  assert.equal(customReq.sandbox, undefined);
  assert.equal(plain(c.buildRequest({ ...base, row: piRow, currentHostId: 'conn-2' })).request.timeoutSec, 300);
  assert.equal(plain(c.buildRequest({
    ...base, row: { ...codexRow, timeoutSec: 45 },
  })).request.timeoutSec, 45);

  // Validation mirrors agents_start and never guesses a target or prompt.
  assert.equal(c.buildRequest({ ...base, availability: { ok: false, hint: 'offline' } }).error, 'offline');
  assert.equal(c.buildRequest({ ...base, row: null }).error,
    'Pick an agent first (type @ or click the target entry).');
  assert.equal(c.buildRequest({ ...base, row: customRow, hostId: '' }).error, 'Choose a target host.');
  assert.equal(c.buildRequest({ ...base, row: { ...customRow, command: '' } }).error,
    'A custom agent needs a custom command.');
  assert.equal(c.buildRequest({ ...base, row: { ...codexRow, dispatchable: false } }).error,
    'Pick an agent first (type @ or click the target entry).');
  assert.equal(c.buildRequest({ ...base, row: { ...codexRow, kind: 'gemini' } }).error,
    'Pick an agent first (type @ or click the target entry).');
  assert.equal(c.buildRequest({ ...base, prompt: '' }).error, 'Enter a task prompt.');
  assert.equal(c.buildRequest({ ...base, prompt: '  \n\t ' }).error, 'Enter a task prompt.');
  assert.match(c.buildRequest({ ...base, prompt: 'a'.repeat(49153) }).error,
    /exceeds the UTF-8 limit \(49153 \/ 49152 bytes\)/);
  assert.match(c.buildRequest({ ...base, prompt: '你'.repeat(16385) }).error,
    /exceeds the UTF-8 limit \(49155 \/ 49152 bytes\)/);
  assert.match(c.buildRequest({ ...base, prompt: 'a\n'.repeat(16385) }).error,
    /JSON-escaped prompt exceeds 49152 bytes \(49155 bytes\)/);
  assert.equal(plain(c.buildRequest({ ...base, prompt: 'a'.repeat(49152) })).request.prompt.length, 49152,
    'exactly the byte limit is accepted');

  // The escaped limit counts UTF-8 bytes of the JSON-escaped text, matching
  // the Rust side: 16000 CJK chars are 48000 raw bytes, and each quote adds
  // two escaped bytes while only one raw byte.
  const escapedOver = '拒'.repeat(16000) + '"'.repeat(1152);
  assert.equal(c.utf8Length(escapedOver), 49152, 'raw text is exactly at the raw limit');
  assert.match(c.buildRequest({ ...base, prompt: escapedOver }).error,
    /JSON-escaped prompt exceeds 49152 bytes \(50304 bytes\)/);
  const escapedExact = '拒'.repeat(16000) + '"'.repeat(576);
  assert.equal(c.utf8Length(escapedExact), 48576);
  assert.equal(plain(c.buildRequest({ ...base, prompt: escapedExact })).request.prompt.length,
    escapedExact.length, 'exactly 49152 escaped bytes is accepted');
  const escapedOneOver = '拒'.repeat(16000) + '"'.repeat(577);
  assert.match(c.buildRequest({ ...base, prompt: escapedOneOver }).error,
    /JSON-escaped prompt exceeds 49152 bytes \(49154 bytes\)/);
  // A quote-heavy ASCII prompt is still caught by the same UTF-8 byte rule.
  assert.match(c.buildRequest({ ...base, prompt: '"'.repeat(24577) }).error,
    /JSON-escaped prompt exceeds 49152 bytes \(49154 bytes\)/);
});

test('sync reflects host, availability, target and send readiness without crashing', () => {
  const r = createComposer();
  const c = r.composer;
  assert.equal(r.node('terminal-composer').hidden, false);
  assert.equal(r.node('composer-host-name').textContent, 'Prod');
  assert.equal(hasClass(r.node('composer-host-tag')._dot, 'off'), false);
  assert.equal(r.node('composer-target-chip').hidden, true);
  assert.equal(r.node('composer-host-tag').hidden, false);
  assert.equal(r.node('composer-target-clear').hidden, true);
  assert.equal(r.node('composer-input').disabled, false);
  assert.equal(r.node('composer-send').disabled, true);
  assert.equal(r.node('composer-count').textContent, '0 / 49152');
  assert.equal(r.node('composer-scope-text').textContent,
    'Tasks go only to the chosen agent; never written to the terminal');
  assert.equal(r.node('composer-send-hint').hidden, false);
  assert.equal(r.node('composer-foot-hint').hidden, true);
  assert.equal(r.node('composer-error').hidden, true);

  // A disconnected host disables the composer with an inline hint.
  r.state.connected.clear();
  c.sync();
  assert.equal(r.node('terminal-composer').hidden, false);
  assert.equal(r.node('composer-input').disabled, true);
  assert.equal(r.node('composer-target-btn').disabled, true);
  assert.equal(r.node('composer-send').disabled, true);
  assert.equal(r.node('composer-error').hidden, false);
  assert.equal(r.node('composer-error').textContent,
    'The current host is not connected; dispatch is unavailable.');
  assert.equal(r.node('composer-error').classList.contains('hint'), true);
  assert.equal(r.node('composer-input').getAttribute('aria-invalid'), 'false');
  assert.equal(hasClass(r.node('composer-host-tag')._dot, 'off'), true);
  assert.equal(r.node('composer-scope').classList.contains('warn'), true);
  assert.equal(r.node('composer-scope-text').textContent, 'Never written to the terminal');
  // Clicking the target or typing @ while offline is a no-op, not a crash.
  r.node('composer-target-btn').listeners.click[0]();
  assert.equal(r.node('mention-menu').hidden, true);
  r.composer._hostId = 'conn-1';
  r.state.hostId = 'conn-1';
  c.openMenu('button');
  assert.equal(r.node('mention-menu').hidden, true);

  // Local host with the opt-in off explains where to enable it.
  r.state.hostId = 'local';
  r.state.connected.add('local');
  c.sync();
  assert.equal(r.node('composer-host-name').textContent, 'This machine');
  assert.equal(r.node('composer-error').textContent, 'Local dispatch is off; enable it in Settings.');
  assert.equal(r.node('composer-input').disabled, true);
  assert.equal(r.node('composer-target-btn').disabled, true);

  // No current host hides the composer entirely.
  r.state.hostId = null;
  c.sync();
  assert.equal(r.node('terminal-composer').hidden, true);
});

test('typing @ opens the current-host panel, filters, navigates, confirms and clears the token', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  r.type('fix bug @', 9);
  await flush();
  const menu = r.node('mention-menu');
  assert.equal(menu.hidden, false);
  assert.equal(r.node('mention-section').textContent, 'Available agents · host Prod');
  assert.equal(r.node('composer-target-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(r.node('composer-foot-hint').hidden, false);
  assert.equal(r.node('composer-send-hint').hidden, true);
  assert.equal(r.node('composer-input').getAttribute('aria-expanded'), 'true');
  assert.equal(r.node('mention-search').getAttribute('aria-expanded'), 'true');
  assert.equal(r.node('composer-input').getAttribute('aria-activedescendant'), 'mention-option-0');
  assert.equal(r.node('mention-search').getAttribute('aria-activedescendant'), 'mention-option-0');
  let options = r.node('mention-list').children;
  assert.equal(options.length, 4, 'only the four dispatchable agents on this host');
  assert.deepEqual(options.map((o) => o.getAttribute('data-key')),
    ['builtin:pi', 'builtin:codex', 'detected:claude', 'custom:c1']);
  assert.equal(options[0].getAttribute('role'), 'option');
  assert.equal(options[0].getAttribute('aria-selected'), 'true');
  assert.equal(options[1].getAttribute('aria-selected'), 'false');
  assert.equal(hasClass(options[0], 'selected'), true);
  assert.equal(textOf(options[0]), 'Prod@PiBuilt-in runtime · detectedRuntime');
  assert.equal(textOf(options[2]), 'Prod@Claude CodeDetected CLI · login state comes from the remote CLICLI');
  assert.equal(textOf(options[3]), 'Prod@Review BotCustom runtime · command template configuredCustom');
  assert.deepEqual(within(options[0], 'opt-badge').map((b) => b.textContent), ['Runtime']);
  assert.equal(within(options[0], 'opt-check').length, 1);
  assert.equal(within(options[1], 'opt-check').length, 0);

  // Arrow keys move the active option and wrap; aria-selected follows.
  let ev = r.key('ArrowDown');
  assert.equal(ev.prevented, true);
  assert.equal(r.node('mention-list').children[1].getAttribute('aria-selected'), 'true');
  assert.equal(r.node('composer-input').getAttribute('aria-activedescendant'), 'mention-option-1');
  assert.equal(r.node('mention-search').getAttribute('aria-activedescendant'), 'mention-option-1');
  ev = r.key('ArrowUp');
  assert.equal(r.node('mention-list').children[0].getAttribute('aria-selected'), 'true');
  ev = r.key('ArrowUp');
  assert.equal(r.node('mention-list').children[3].getAttribute('aria-selected'), 'true',
    'ArrowUp wraps to the last option');
  ev = r.key('ArrowDown');
  assert.equal(r.node('mention-list').children[0].getAttribute('aria-selected'), 'true');

  // Typing narrows the query and resets the active row.
  r.type('fix bug @cl', 11);
  options = r.node('mention-list').children;
  assert.equal(options.length, 1);
  assert.equal(options[0].getAttribute('data-key'), 'detected:claude');
  assert.equal(r.node('composer-error').hidden, true);

  // Enter confirms the active mention: the token is removed, the target chip
  // shows host@agent, and focus returns to the textarea for the prompt.
  ev = r.key('Enter');
  assert.equal(ev.prevented, true);
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(input.value, 'fix bug ');
  assert.equal(input.selectionStart, 8);
  assert.equal(input.focused, true);
  assert.equal(r.node('composer-target-chip').hidden, false);
  assert.equal(r.node('composer-host-tag').hidden, true);
  assert.equal(r.node('composer-target-host').textContent, 'Prod');
  assert.equal(r.node('composer-target-agent').textContent, 'Claude Code');
  assert.equal(r.node('composer-target-clear').hidden, false);
  assert.equal(r.node('composer-target-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(r.node('composer-input').getAttribute('aria-expanded'), 'false');
  assert.equal(r.node('mention-search').getAttribute('aria-expanded'), 'false');
  assert.equal(r.node('composer-input').getAttribute('aria-activedescendant'), undefined);
  assert.equal(r.node('mention-search').getAttribute('aria-activedescendant'), undefined);
  assert.equal(c._target.hostId, 'conn-1');
  assert.equal(c._target.agentKey, 'claude');
  assert.equal(r.startCalls.length, 0, 'picking an agent never sends anything');

  // A prompt makes the send button ready and the scope follows the terminal cwd.
  r.type('fix bug now', 11);
  assert.equal(r.node('composer-send').disabled, false);
  assert.equal(r.node('composer-send').classList.contains('ready'), true);
  assert.equal(r.node('composer-scope-text').textContent, 'Following terminal directory · /srv/app');
  assert.equal(r.node('composer-count').textContent, '11 / 49152');

  // Clear removes the target and disables send again.
  r.node('composer-target-clear').listeners.click[0]();
  assert.equal(c._target, null);
  assert.equal(r.node('composer-target-chip').hidden, true);
  assert.equal(r.node('composer-host-tag').hidden, false);
  assert.equal(r.node('composer-target-clear').hidden, true);
  assert.equal(r.node('composer-send').disabled, true);
  assert.equal(input.focused, true);

  // Clicking the target button opens the panel in browse mode and focuses the
  // search box; typing there filters the list; Tab confirms.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  assert.equal(r.node('mention-search').focused, true);
  assert.equal(r.node('mention-list').children.length, 4);
  r.node('mention-search').value = 'codex';
  r.node('mention-search').listeners.input[0]();
  assert.equal(r.node('mention-list').children.length, 1);
  assert.equal(r.node('mention-list').children[0].getAttribute('data-key'), 'builtin:codex');
  ev = r.key('Tab', {}, r.node('mention-search'));
  assert.equal(ev.prevented, true);
  assert.equal(c._target.agentKey, 'codex');
  assert.equal(r.node('composer-target-agent').textContent, 'Codex');
  assert.equal(input.value, 'fix bug now', 'browse-mode selection never edits the prompt');

  // Search with no match shows the empty hint; Escape closes and focuses back.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  r.node('mention-search').value = 'zzz';
  r.node('mention-search').listeners.input[0]();
  assert.equal(r.node('mention-list').children.length, 0);
  assert.equal(r.node('mention-empty').hidden, false);
  assert.equal(r.node('mention-empty').textContent, 'No dispatchable agents on this host.');
  ev = r.key('Escape', {}, r.node('mention-search'));
  assert.equal(ev.prevented, true);
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(input.focused, true);
  assert.equal(c._target.agentKey, 'codex', 'closing the panel keeps the chosen target');
});

test('mouse selection, outside click, Esc and host changes keep the target state consistent', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  r.type('@', 1);
  await flush();
  r.node('mention-list').children[1].listeners.click[0]();
  assert.equal(c._target.agentKey, 'codex');
  assert.equal(input.value, '');
  assert.equal(r.node('composer-target-agent').textContent, 'Codex');

  // Escape during mention input closes the panel without remembering an @.
  input.value = 'hello @p';
  input.selectionStart = 9;
  input.listeners.input[0]();
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  const ev = r.key('Escape');
  assert.equal(ev.prevented, true);
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(input.value, 'hello @p');
  assert.equal(input.focused, true);

  // Escape in the panel keeps the existing target; an outside document click
  // closes the panel too.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  const docClick = r.documentListeners.click[0];
  docClick({ target: r.node('composer-error') });
  assert.equal(r.node('mention-menu').hidden, false, 'clicks inside the composer keep it open');
  docClick({ target: createNode('elsewhere') });
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(c._target.agentKey, 'codex');

  // A host switch drops a target that does not belong to the new terminal.
  r.state.hostId = 'conn-2';
  r.state.connected.add('conn-2');
  c.sync();
  assert.equal(c._target, null);
  assert.equal(r.node('composer-host-name').textContent, 'Ops');
  assert.equal(r.node('composer-target-chip').hidden, true);

  // Selecting on the new host then losing the row clears the stale target.
  r.type('@', 1);
  await flush();
  r.node('mention-list').children[0].listeners.click[0]();
  assert.equal(c._target.agentKey, 'codex');
  r.state.rowsByHost['conn-2'] = [builtin('pi', 'Pi', 'pi')];
  c.sync();
  assert.equal(c._target, null, 'a target that is no longer dispatchable is cleared');

  // Switching to local with the opt-in off also clears the target.
  r.state.hostId = 'conn-1';
  c.sync();
  r.type('@', 1);
  await flush();
  r.node('mention-list').children[0].listeners.click[0]();
  assert.equal(c._target.agentKey, 'pi');
  r.state.localEnabled = false;
  r.state.hostId = 'local';
  c.sync();
  assert.equal(c._target, null);
});

test('candidate data comes from runtimes loading/probe and never probes a disconnected host', async () => {
  const r = createComposer({ fresh: false });
  const c = r.composer;
  r.type('@', 1);
  await flush(8);
  assert.equal(r.state.loadInventoryCalls, 1);
  assert.equal(r.state.loadCustomCalls, 1);
  assert.deepEqual(plain(r.state.probeCalls), [['conn-1', { force: false }]]);
  assert.equal(r.node('mention-list').children.length, 4);

  // A second panel open reuses the loaded data and fresh probe guard.
  r.node('composer-target-btn').listeners.click[0]();
  await flush(8);
  assert.equal(r.state.loadInventoryCalls, 1);
  assert.equal(r.state.loadCustomCalls, 1);
  assert.equal(r.state.probeCalls.length, 1);

  // Disconnected host: opening is refused and no probe is attempted.
  r.state.connected.clear();
  c.sync();
  r.node('composer-target-btn').listeners.click[0]();
  await flush(4);
  assert.equal(r.state.probeCalls.length, 1);
  assert.equal(r.node('mention-menu').hidden, true);
});

test('submit sends the structured request, clears the prompt, keeps the target and opens the task', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');

  // No target: inline validation, no API call, input keeps focus.
  r.type('do the thing', 12);
  assert.equal(await c.submit(), null);
  assert.equal(r.startCalls.length, 0);
  assert.equal(r.node('composer-error').hidden, false);
  assert.equal(r.node('composer-error').textContent,
    'Pick an agent first (type @ or click the target entry).');
  assert.equal(r.node('composer-error').classList.contains('hint'), false);
  assert.equal(input.focused, true);
  assert.equal(input.getAttribute('aria-invalid'), 'true');

  // Empty prompt and byte limit validation keep the prompt and never call start.
  c._target = { hostId: 'conn-1', agentKey: 'pi', rowKey: 'builtin:pi', name: 'Pi', kind: 'pi' };
  input.value = '   ';
  assert.equal(await c.submit(), null);
  assert.equal(r.node('composer-error').textContent, 'Enter a task prompt.');
  input.value = 'a'.repeat(49153);
  assert.equal(await c.submit(), null);
  assert.match(r.node('composer-error').textContent, /exceeds the UTF-8 limit/);
  assert.equal(r.startCalls.length, 0);
  assert.equal(input.value.length, 49153);

  // A valid pi dispatch includes the settled cwd and uses the structured API.
  input.value = 'do the thing';
  const record = await c.submit();
  assert.equal(record.id, 'task-9');
  assert.deepEqual(r.startCalls, [{
    host: 'conn-1',
    agent: 'pi',
    prompt: 'do the thing',
    cwd: '/srv/app',
    timeoutSec: 300,
  }]);
  assert.equal(input.value, '', 'a successful send clears the input');
  assert.equal(c._busy, false);
  assert.equal(r.node('composer-error').hidden, true);
  assert.equal(r.node('composer-send').disabled, true);
  assert.equal(r.node('composer-target-chip').hidden, false, 'target stays for a follow-up');
  assert.equal(r.node('composer-target-agent').textContent, 'Pi');
  assert.equal(r.node('composer-count').textContent, '0 / 49152');
  assert.equal(r.toasts[r.toasts.length - 1].message, 'Task created: task-9');
  assert.equal(r.toasts[r.toasts.length - 1].type, 'success');
  assert.deepEqual(r.taskCalls, ['refresh', ['openTask', 'task-9']]);
  assert.equal(r.App.state.activeView, undefined, 'the terminal tab is never switched');

  // An unsettled cwd state omits cwd instead of guessing.
  r.state.cwdByHost['conn-1'] = { ok: true, reason: 'pending', cwd: '/srv/other' };
  input.value = 'second task';
  await c.submit();
  assert.equal(r.startCalls[r.startCalls.length - 1].cwd, undefined);
  assert.equal(r.startCalls[r.startCalls.length - 1].host, 'conn-1');
  assert.equal(r.startCalls[r.startCalls.length - 1].agent, 'pi');

  // codex adds the workspace sandbox; custom adds the template and timeout.
  c._target = { hostId: 'conn-1', agentKey: 'codex', rowKey: 'builtin:codex', name: 'Codex', kind: 'codex' };
  input.value = 'codex task';
  await c.submit();
  const codex = r.startCalls[r.startCalls.length - 1];
  assert.deepEqual(codex, {
    host: 'conn-1', agent: 'codex', prompt: 'codex task', sandbox: 'workspace-write', timeoutSec: 300,
  });
  c._target = { hostId: 'conn-1', agentKey: 'custom', rowKey: 'custom:c1', name: 'Review Bot', kind: 'custom' };
  input.value = 'custom task';
  await c.submit();
  const customReq = r.startCalls[r.startCalls.length - 1];
  assert.deepEqual(customReq, {
    host: 'conn-1',
    agent: 'custom',
    prompt: 'custom task',
    shell: 'posix',
    customCommand: './bin/review --fast "${SRS_AGENT_PROMPT_FILE}"',
    timeoutSec: 90,
  });
  assert.equal(c._target.kind, 'custom');
});

test('a failed start keeps the input, reports inline and through the toast, and missing start degrades cleanly', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  r.type('@', 1);
  await flush();
  r.node('mention-list').children[0].listeners.click[0]();
  input.value = 'keep me';
  r.setStartMode('fail', 'remote rejected request');
  assert.equal(await c.submit(), null);
  assert.equal(input.value, 'keep me', 'a failed send keeps the prompt');
  assert.equal(c._target.agentKey, 'pi', 'a failed send keeps the target');
  assert.equal(input.disabled, false);
  assert.equal(c._busy, false);
  assert.equal(r.node('composer-error').hidden, false);
  assert.equal(r.node('composer-error').textContent,
    'Could not start the task: remote rejected request');
  assert.equal(r.node('composer-error').classList.contains('hint'), false);
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(r.toasts[r.toasts.length - 1].message,
    'Could not start the task: remote rejected request');
  assert.equal(r.toasts[r.toasts.length - 1].type, 'error');
  assert.deepEqual(r.taskCalls, [], 'no task drawer opens without a created task');

  // While a request is in flight the composer is busy and refuses a second send.
  r.setStartMode('deferred');
  let release;
  r.setDeferred(new Promise((resolve) => { release = resolve; }));
  input.value = 'slow task';
  const pending = c.submit();
  await flush(2);
  assert.equal(c._busy, true);
  assert.equal(input.disabled, true);
  assert.equal(r.node('composer-send').disabled, true);
  assert.equal(r.node('composer-send').title, 'Sending…');
  assert.equal(r.node('composer-target-btn').disabled, true);
  assert.equal(r.node('composer-target-clear').disabled, true);
  const inFlightTarget = c._target;
  r.node('composer-target-clear').listeners.click[0]();
  assert.equal(c._target, inFlightTarget, 'the target cannot be cleared while sending');
  assert.equal(await c.submit(), null, 'a second submit during flight is ignored');
  assert.equal(r.startCalls.length, 2);
  release();
  const done = await pending;
  assert.equal(done.id, 'task-deferred');
  assert.equal(c._busy, false);
  assert.equal(input.disabled, false);
  assert.equal(input.value, '');
  assert.equal(r.node('composer-target-clear').disabled, false, 'clear works again after the send settles');
  assert.equal(c._target.agentKey, 'pi', 'the target stays for a follow-up');

  // A backend without agents.start reports it instead of throwing.
  r.setStartMode('ok');
  r.api.agents.start = undefined;
  input.value = 'no backend';
  assert.equal(await c.submit(), null);
  assert.equal(input.value, 'no backend');
  assert.equal(r.node('composer-error').textContent,
    'This backend does not support agent tasks; update the app.');
  assert.equal(r.toasts[r.toasts.length - 1].type, 'error');
});

test('a send finishing after a host switch never clears or errors the new host composer', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  r.state.connected.add('conn-2');
  r.state.rowsByHost['conn-2'] = [builtin('codex', 'Codex', 'codex')];
  r.state.hostId = 'conn-2';
  c.sync();
  assert.equal(c._target, null);

  // Start a send on conn-1 and keep it pending while the workspace moves to
  // conn-2 and the user starts drafting there.
  r.state.hostId = 'conn-1';
  c.sync();
  c._target = { hostId: 'conn-1', agentKey: 'pi', rowKey: 'builtin:pi', name: 'Pi', kind: 'pi' };
  input.value = 'send to conn-1';
  input.selectionStart = input.selectionEnd = input.value.length;
  input.listeners.input[0]();
  r.setStartMode('deferred');
  let release;
  r.setDeferred(new Promise((resolve) => { release = resolve; }));
  const pending = c.submit();
  await flush(2);
  assert.equal(r.startCalls.length, 1, 'the conn-1 send is in flight');
  r.state.hostId = 'conn-2';
  c.sync();
  assert.equal(c._target, null, 'the other host has no chosen target');
  input.value = 'draft for conn-2';
  input.selectionStart = input.selectionEnd = input.value.length;
  input.listeners.input[0]();
  release();
  const record = await pending;
  assert.equal(record.id, 'task-deferred');
  assert.equal(c._busy, false);
  assert.equal(c._hostId, 'conn-2');
  assert.equal(input.value, 'draft for conn-2', 'the conn-1 completion must not clear conn-2 draft');
  assert.equal(r.node('composer-error').hidden, true);
  assert.equal(r.node('composer-input').disabled, false);

  // A failure belonging to the old host is still reported by toast but not
  // painted over the new host's composer.
  r.state.hostId = 'conn-1';
  c.sync();
  r.setStartMode('deferred');
  let rejectStart;
  r.setDeferred(new Promise((_, reject) => { rejectStart = reject; }));
  c._target = { hostId: 'conn-1', agentKey: 'pi', rowKey: 'builtin:pi', name: 'Pi', kind: 'pi' };
  input.value = 'old host fails';
  const failing = c.submit();
  await flush(2);
  assert.equal(r.startCalls.length, 2, 'the old-host failure is in flight');
  r.state.hostId = 'conn-2';
  c.sync();
  input.value = 'new host draft';
  input.listeners.input[0]();
  rejectStart(new Error('old host refused'));
  assert.equal(await failing, null);
  assert.equal(input.value, 'new host draft');
  assert.equal(r.node('composer-error').hidden, true);
  assert.equal(r.toasts[r.toasts.length - 1].message, 'Could not start the task: old host refused');
});

test('keyboard Enter sends only when the menu is closed and Shift+Enter never sends', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  c._target = { hostId: 'conn-1', agentKey: 'pi', rowKey: 'builtin:pi', name: 'Pi', kind: 'pi' };
  input.value = 'send by enter';
  input.listeners.input[0]();
  await flush();

  const shift = r.key('Enter', { shiftKey: true });
  assert.equal(shift.prevented, false, 'Shift+Enter keeps the textarea newline');
  await flush();
  assert.equal(r.startCalls.length, 0);

  const composing = r.key('Enter', { isComposing: true });
  assert.equal(composing.prevented, false, 'IME composition Enter never sends');
  await flush();
  assert.equal(r.startCalls.length, 0);

  const enter = r.key('Enter');
  assert.equal(enter.prevented, true);
  await flush(6);
  assert.equal(r.startCalls.length, 1);
  assert.equal(r.startCalls[0].prompt, 'send by enter');

  // When the mention panel is open, Enter confirms the candidate instead of
  // sending; the same is true for Tab and for the search box.
  r.type('next @', 6);
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  const confirm = r.key('Enter');
  assert.equal(confirm.prevented, true);
  await flush(4);
  assert.equal(r.startCalls.length, 1, 'Enter on an open panel never submits');
  assert.equal(c._target.agentKey, 'pi');
  assert.equal(input.value, 'next ');
  assert.equal(r.node('mention-menu').hidden, true);

  // An @ inside a word never opens the panel or blocks sending.
  input.value = 'email me at a@b.co';
  input.selectionStart = input.value.length;
  input.listeners.input[0]();
  await flush();
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(r.node('composer-send').disabled, false);

  // The send button click shares the same submit path.
  r.node('composer-send').listeners.click[0]();
  await flush(6);
  assert.equal(r.startCalls.length, 2);
  assert.equal(r.startCalls[1].prompt, 'email me at a@b.co');
});

test('the browse panel closes on prompt focus/click and button-mode Enter sends instead of picking', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  const menu = r.node('mention-menu');

  // Clicking the prompt closes a button-mode panel without touching the target.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  assert.equal(menu.hidden, false);
  assert.equal(c._menuMode, 'button');
  assert.equal(r.node('composer-input').getAttribute('aria-expanded'), 'true');
  r.clickInput();
  assert.equal(menu.hidden, true);
  assert.equal(r.node('composer-input').getAttribute('aria-expanded'), 'false');
  assert.equal(r.node('composer-input').getAttribute('aria-activedescendant'), undefined);
  assert.equal(c._target, null);

  // Focus on the prompt closes it as well.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  r.focusInput();
  assert.equal(menu.hidden, true);
  assert.equal(c._target, null);

  // Typing without an @ closes any open panel, including button mode.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  assert.equal(menu.hidden, false);
  r.type('plain prompt', 12);
  assert.equal(menu.hidden, true);

  // Tab in button mode never picks a candidate and leaves focus traversal alone.
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  const tab = r.key('Tab');
  assert.equal(tab.prevented, false);
  assert.equal(c._target, null);
  assert.equal(menu.hidden, false, 'Tab does not close or pick from the browse panel');
  const esc = r.key('Escape');
  assert.equal(esc.prevented, true);
  assert.equal(menu.hidden, true);

  // Button-mode Enter closes the panel and continues through the normal send
  // path, so a chosen target and prompt are submitted.
  r.type('@', 1);
  await flush();
  r.node('mention-list').children[0].listeners.click[0]();
  assert.equal(c._target.agentKey, 'pi');
  r.type('button send', 11);
  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  assert.equal(menu.hidden, false);
  const enter = r.key('Enter');
  assert.equal(enter.prevented, true);
  assert.equal(menu.hidden, true);
  await flush(6);
  assert.equal(r.startCalls.length, 1);
  assert.equal(r.startCalls[0].prompt, 'button send');
  assert.equal(c._target.agentKey, 'pi');
  assert.equal(input.focused, true);
});

test('clicking the prompt recomputes an open mention token from the new caret', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');

  r.type('x @cl y @pi', 11);
  await flush();
  assert.equal(c._trigger.start, 8);
  assert.equal(c._query, 'pi');
  assert.deepEqual(r.node('mention-list').children.map((o) => o.getAttribute('data-key')), ['builtin:pi']);

  // Move the caret behind the earlier @cl token: the panel re-queries it.
  input.selectionStart = 5;
  input.selectionEnd = 5;
  r.clickInput();
  assert.deepEqual(plain(c._trigger), { start: 2, query: 'cl' });
  assert.equal(c._query, 'cl');
  assert.equal(r.node('mention-search').value, 'cl');
  assert.deepEqual(r.node('mention-list').children.map((o) => o.getAttribute('data-key')), ['detected:claude']);
  assert.equal(r.node('composer-input').getAttribute('aria-activedescendant'), 'mention-option-0');

  // Leaving the token closes the panel and clears combobox state.
  input.selectionStart = 1;
  input.selectionEnd = 1;
  r.clickInput();
  assert.equal(c._trigger, null);
  assert.equal(c._query, '');
  assert.equal(r.node('mention-menu').hidden, true);
  assert.equal(r.node('mention-search').value, '');
  assert.equal(r.node('composer-input').getAttribute('aria-expanded'), 'false');

  // Keyboard cursor movement ending outside the token closes it too.
  r.type('x @pi', 5);
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  input.selectionStart = 1;
  input.selectionEnd = 1;
  input.listeners.keyup[0]({ key: 'ArrowLeft' });
  assert.equal(r.node('mention-menu').hidden, true);
});

test('search box and prompt IME composition never confirms, closes or sends', async () => {
  const r = createComposer();
  const c = r.composer;
  const input = r.node('composer-input');
  const search = r.node('mention-search');

  r.node('composer-target-btn').listeners.click[0]();
  await flush();
  search.value = 'codex';
  search.listeners.input[0]();
  assert.equal(r.node('mention-list').children.length, 1);

  // Composing Enter / Tab in the search box are left to the IME.
  let ev = r.key('Enter', { isComposing: true }, search);
  assert.equal(ev.prevented, false);
  assert.equal(c._target, null);
  assert.equal(r.node('mention-menu').hidden, false);
  ev = r.key('Tab', { keyCode: 229 }, search);
  assert.equal(ev.prevented, false);
  assert.equal(c._target, null);
  assert.equal(r.node('mention-menu').hidden, false);

  // A normal Enter still confirms.
  ev = r.key('Enter', {}, search);
  assert.equal(ev.prevented, true);
  assert.equal(c._target.agentKey, 'codex');
  assert.equal(r.node('mention-menu').hidden, true);

  // Composing keys in the prompt do not pick the mention candidate either.
  r.type('next @', 6);
  await flush();
  assert.equal(r.node('mention-menu').hidden, false);
  ev = r.key('Enter', { keyCode: 229 });
  assert.equal(ev.prevented, false);
  assert.equal(c._target.agentKey, 'codex');
  assert.equal(r.node('mention-menu').hidden, false);
  assert.equal(r.startCalls.length, 0);
});

test('the composer source and markup stay app-owned and never touch PTY input or shell strings', () => {
  const source = read('terminal-dispatch.js');
  const code = stripComments(source);
  const html = read('index.html');
  const css = read('styles.css');
  const i18n = read('i18n.js');

  // The safety note above the module stays; the guards below read only code.
  assert.match(source, /never reads xterm's raw input/);
  assert.ok(code.includes('App.terminalComposer'), 'comment stripping kept the module body');

  const writes = [...code.matchAll(/innerHTML\s*=\s*([^;]+)/g)].map((match) => match[1].trim());
  assert.ok(writes.length > 0);
  assert.deepEqual([...new Set(writes)], ["''"], 'innerHTML is only used to clear a container');
  assert.doesNotMatch(code, /console\./);
  assert.doesNotMatch(code, /sessionStorage|localStorage/);
  assert.doesNotMatch(code, /style\s*=/);
  assert.doesNotMatch(code, /url\(/);
  assert.doesNotMatch(code, /srs agent run/i);
  assert.doesNotMatch(code, /requestCwd/);
  assert.doesNotMatch(code, /App\.terminal\.write|terminal\.write|paste\(/);
  assert.doesNotMatch(code, /xterm|onData|pty_write|write_pty/i);
  assert.match(code, /PROMPT_MAX_BYTES:\s*49152/);
  assert.match(code, /PROMPT_MAX_ESCAPED_BYTES:\s*49152/);
  assert.match(code, /api\.start\(checked\.request\)/);

  // Markup: composer sits under the terminal host, the menu is above the input
  // inside the same wrapper, and all controls are static (no inline styles).
  for (const id of [
    'terminal-composer', 'mention-menu', 'mention-search', 'mention-section',
    'mention-list', 'mention-empty', 'composer-target-btn', 'composer-host-tag',
    'composer-host-name', 'composer-target-chip', 'composer-target-host',
    'composer-target-agent', 'composer-target-clear', 'composer-input',
    'composer-send', 'composer-error', 'composer-scope', 'composer-scope-text',
    'composer-foot-hint', 'composer-count', 'composer-send-hint',
  ]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  const terminalView = html.slice(html.indexOf('id="view-terminal"'), html.indexOf('</section>', html.indexOf('id="view-terminal"')));
  assert.ok(terminalView.indexOf('id="terminal-host"') < terminalView.indexOf('id="terminal-composer"'));
  assert.ok(terminalView.indexOf('id="mention-menu"') < terminalView.indexOf('id="composer-input"'));
  assert.doesNotMatch(html, /id="mention-menu"[^>]*role="listbox"/);
  assert.doesNotMatch(html, /id="mention-menu"[^>]*aria-label=/);
  assert.match(html, /id="mention-list"[^>]*role="listbox"[^>]*data-i18n-aria="terminal\.mention\.label"/);
  assert.match(html, /id="composer-target-btn"[^>]*aria-controls="mention-list"/);
  assert.match(html, /id="composer-input"[^>]*role="combobox"[^>]*aria-autocomplete="list"[^>]*aria-expanded="false"[^>]*aria-controls="mention-list"[^>]*aria-activedescendant=""[^>]*data-i18n-aria="terminal\.composer\.inputLabel"/);
  assert.match(html, /id="mention-search"[^>]*role="combobox"[^>]*aria-autocomplete="list"[^>]*aria-expanded="false"[^>]*aria-controls="mention-list"[^>]*aria-activedescendant=""/);
  assert.match(html, /id="composer-error"[^>]*role="alert"/);
  assert.doesNotMatch(html, /style="/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)/);

  for (const selector of [
    '.composer-wrap', '.composer-card', '.composer-row', '.composer-textarea',
    '.send-btn', '.composer-error', '.composer-foot', '.kbd-hint', '.scope-hint',
    '.host-tag', '.target-chip', '.chip-x', '.mention-menu', '.mention-search',
    '.mention-list', '.mention-option', '.mention-empty', '.opt-badge', '.opt-check',
  ]) {
    assert.ok(css.includes(selector), selector);
  }
  assert.doesNotMatch(css, /url\(/);

  // Both locales carry the new keys symmetrically and use no placeholder text.
  const zhStart = i18n.indexOf('zh: {');
  const enStart = i18n.indexOf('en: {');
  const end = i18n.indexOf('\n  };', enStart);
  const keys = (block) => [...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]);
  assert.deepEqual([...new Set(keys(i18n.slice(zhStart, enStart)))].sort(),
    [...new Set(keys(i18n.slice(enStart, end)))].sort());
  const used = [
    'terminal.composer.placeholder', 'terminal.composer.inputLabel',
    'terminal.composer.send', 'terminal.composer.sendHint',
    'terminal.composer.newlineHint', 'terminal.composer.pickHint', 'terminal.composer.closeHint',
    'terminal.composer.clearTarget', 'terminal.composer.disconnected', 'terminal.composer.localOff',
    'terminal.composer.noTarget', 'terminal.composer.empty', 'terminal.composer.busy',
    'terminal.composer.followCwd', 'terminal.composer.defaultCwd', 'terminal.composer.scopeHint',
    'terminal.composer.scopeHintShort', 'terminal.composer.bytes', 'terminal.composer.agentUnknown',
    'terminal.mention.label', 'terminal.mention.search', 'terminal.mention.currentHost',
    'terminal.mention.empty', 'terminal.mention.section', 'terminal.mention.keysSelect',
    'terminal.mention.keysConfirm', 'terminal.mention.keysClose', 'terminal.mention.scope',
    'terminal.mention.sub.builtin', 'terminal.mention.sub.builtinCached',
    'terminal.mention.sub.detected', 'terminal.mention.sub.custom',
    'terminal.mention.badge.runtime', 'terminal.mention.badge.cache',
    'terminal.mention.badge.cli', 'terminal.mention.badge.custom',
    'agents.err.host', 'agents.err.promptBytes', 'agents.err.promptEscaped',
    'agents.err.custom', 'agents.err.unavailable', 'agents.created', 'agents.errorPrefix',
  ];
  for (const key of used) {
    assert.ok(i18n.includes(`'${key}':`), key);
  }
});
