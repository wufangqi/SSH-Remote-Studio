'use strict';
// Renderer checks for the unified Needs-you inbox (approvals.js).
//
// The inbox merges pending approvals with agent tasks whose status is
// failed/timeout/error/interrupted. Attention tasks come from the task center
// snapshot (or the agents API before its first poll), a task row only opens the
// task center drawer, and acknowledging a task is the task center's bounded
// read store (App.tasks.isRead/markRead) — there is no page navigation gate and
// no localStorage ack list here. The real approvals.js runs in a vm context
// with the real i18n dictionaries against a minimal DOM shim: no jsdom, no
// backend, no network; timers are captured instead of started.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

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

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
  };
}

const NODE_IDS = [
  'approvals-bar', 'approvals-label', 'approvals-count', 'approvals-hint',
  'approvals-retry', 'approvals-toggle', 'approvals-panel', 'approvals-list',
  'approvals-tasks', 'approvals-group-pending', 'approvals-group-pending-title',
  'approvals-group-tasks', 'approvals-group-tasks-title',
];

// A task center stub whose surface matches task-center.js. `options.center`
// overrides single members (a missing member is a fallback path);
// `options.center === null` means the module is not loaded at all.
function createRenderer(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  for (const id of NODE_IDS) node(id);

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

  const items = (options.items || []).map((item) => ({ ...item }));
  const tasks = (options.tasks || []).map((task) => ({ ...task }));
  const readIds = new Set(options.readIds || []);
  const calls = {
    list: 0,
    tasks: 0,
    taskLimit: null,
    decide: [],
    markRead: [],
    openTask: [],
    refresh: 0,
  };
  let failList = options.failList || null;
  let failTasks = options.failTasks || null;
  let tasksGate = null;

  const api = {
    approvals: {
      list: async () => {
        calls.list += 1;
        if (failList) throw new Error(failList);
        return items.map((item) => ({ ...item }));
      },
      decide: async (id, allow, reason) => {
        calls.decide.push([id, allow, reason]);
        const index = items.findIndex((item) => item.id === id);
        if (index >= 0) items.splice(index, 1);
      },
    },
    agents: {
      tasks: (limit) => {
        calls.tasks += 1;
        calls.taskLimit = limit;
        const snapshot = tasks.map((task) => ({ ...task }));
        if (failTasks) return Promise.reject(new Error(failTasks));
        if (tasksGate) return tasksGate.then(() => snapshot);
        return Promise.resolve(snapshot);
      },
    },
  };

  const toasts = [];
  const App = {
    state: { connections: [], activeId: null, ...(options.state || {}) },
    errMsg: (error) => String((error && error.message) || error || ''),
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    toast: (message, opts) => { toasts.push([message, opts]); },
  };

  const snapshotMode = options.snapshotMode || (options.center === null ? 'none' : 'array');
  const center = {
    taskSnapshot: () => (snapshotMode === 'array' ? tasks.map((task) => ({ ...task })) : null),
    isRead: (task) => { calls.isReadIds = (calls.isReadIds || []).concat(task && task.id); return readIds.has(task && task.id); },
    markRead: (id) => { calls.markRead.push(id); readIds.add(id); },
    openTask: async (id) => { calls.openTask.push(id); return true; },
    hostLabel: (task) => task.host || task.hostId || '—',
    statusText: (status) => ({
      failed: 'Failed', timeout: 'Timed out', error: 'Error', interrupted: 'Interrupted',
    })[status] || status,
    relativeTime: () => '',
    refresh: async () => { calls.refresh += 1; },
  };
  if (options.center !== null) {
    App.tasks = { ...center, ...(options.center || {}) };
    if (snapshotMode === 'none') delete App.tasks.taskSnapshot;
  }

  const storage = options.storage === undefined ? createStorage() : options.storage;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    document: documentStub,
    App,
    api,
    fmtTime: (ms) => 'T' + ms,
    $: (selector) => documentStub.querySelector(selector),
    el: makeEl,
    icon: () => createNode(),
    localStorage: storage || { getItem: () => null, setItem() {} },
  };
  if (options.storage === null) delete sandbox.localStorage;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  vm.runInContext("setLang('en')", sandbox);
  vm.runInContext(read('approvals.js'), sandbox, { filename: 'approvals.js' });

  return {
    approvals: sandbox.App.approvals,
    App,
    api,
    t: (key, params) => sandbox.t(key, params),
    node,
    created,
    calls,
    toasts,
    documentStub,
    items,
    tasks,
    readIds,
    setTasks(next) { tasks.splice(0, tasks.length, ...next.map((task) => ({ ...task }))); },
    setItems(next) { items.splice(0, items.length, ...next.map((item) => ({ ...item }))); },
    setFailTasks(message) { failTasks = message; },
    setFailList(message) { failList = message; },
    holdTasks() {
      let release = () => {};
      tasksGate = new Promise((resolve) => { release = resolve; });
      return () => { const gate = tasksGate; tasksGate = null; release(gate); };
    },
  };
}

const pending = (id, extra = {}) => ({
  id,
  method: 'ssh.exec',
  requestId: 'srs-12',
  hostId: 'conn-1',
  host: 'Prod',
  command: 'rm -rf /tmp/x',
  createdAt: 1000,
  ...extra,
});

const task = (id, status = 'failed', extra = {}) => ({
  id,
  hostId: 'conn-1',
  host: 'Prod',
  command: 'codex exec /tmp/prompt.md',
  agent: 'codex',
  status,
  startedAt: 1000,
  finishedAt: 4000,
  ...extra,
});

test('the entry, its two groups and the dictionaries are wired', () => {
  const html = read('index.html');
  for (const id of [
    'approvals-group-pending', 'approvals-group-pending-title',
    'approvals-group-tasks', 'approvals-group-tasks-title', 'approvals-tasks',
  ]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.equal((html.match(/id="approvals-bar"/g) || []).length, 1, 'one global entry');
  assert.match(html, /<span id="approvals-label" class="approvals-label" data-i18n="needsYou\.title">需要你<\/span>/);

  const css = read('styles.css');
  for (const needle of [
    '.approvals-group', '.approvals-group[hidden]', '.approvals-group-title',
    '.approval-task-row', '.approval-task', '.approval-task-command',
  ]) {
    assert.ok(css.includes(needle), needle);
  }

  const sandbox = {
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: { documentElement: { dataset: {}, lang: '' } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  for (const key of [
    'needsYou.title', 'needsYou.summary', 'needsYou.tasksOnly', 'needsYou.tasksError',
    'needsYou.group.approvals', 'needsYou.group.tasks', 'needsYou.openHint',
    'needsYou.openTitle', 'needsYou.taskTime',
  ]) {
    assert.equal(sandbox.hasText(key), true, key);
  }
  assert.equal(vm.runInContext("setLang('zh'); t('needsYou.title')", sandbox), '需要你');
  assert.equal(vm.runInContext("setLang('en'); t('needsYou.title')", sandbox), 'Needs you');

  // Both dictionaries stay symmetric.
  const source = read('i18n.js');
  const zhStart = source.indexOf('zh: {');
  const enStart = source.indexOf('en: {');
  const end = source.indexOf('\n  };', enStart);
  const keys = (block) => [...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]);
  assert.deepEqual(
    [...new Set(keys(source.slice(zhStart, enStart)))].sort(),
    [...new Set(keys(source.slice(enStart, end)))].sort(),
  );

  // The inbox never decides, cancels or acknowledges a task on its own.
  const sourceOfModule = read('approvals.js');
  assert.doesNotMatch(sourceOfModule, /\.cancel\(/);
  assert.doesNotMatch(sourceOfModule, /agent_task_cancel|agent_task_rerun/);
  assert.doesNotMatch(sourceOfModule, /localStorage\./);
  assert.doesNotMatch(sourceOfModule, /needsYou\.readTasks/);
});

test('the count adds both groups, dedupes and hides at zero', async () => {
  const r = createRenderer({
    items: [pending('apr-1'), pending('apr-1')],
    tasks: [
      task('t-failed', 'failed'),
      task('t-timeout', 'timeout'),
      task('t-error', 'error'),
      task('t-interrupted', 'interrupted'),
      task('t-failed', 'failed'),
      task('t-running', 'running'),
      task('t-succeeded', 'succeeded'),
      task('t-cancelled', 'cancelled'),
      task('t-cancel-requested', 'cancel_requested'),
    ],
  });
  await r.approvals.tick();

  const bar = r.node('approvals-bar');
  assert.equal(bar.hidden, false);
  assert.equal(bar.dataset.state, 'pending');
  assert.equal(r.node('approvals-label').textContent, 'Needs you');
  assert.equal(r.node('approvals-count').textContent, '5');
  assert.equal(r.node('approvals-hint').textContent, '1 pending approval(s) · 4 task(s) need attention');

  r.setItems([]);
  r.setTasks([task('t-running', 'running'), task('t-succeeded', 'succeeded')]);
  await r.approvals.tick();
  assert.equal(bar.hidden, true);
  assert.equal(r.node('approvals-toggle').hidden, true);
  assert.equal(r.node('approvals-count').hidden, true);
  assert.equal(r.node('approvals-panel').hidden, true);
  assert.equal(r.node('approvals-list').children.length, 0);
  assert.equal(r.node('approvals-tasks').children.length, 0);
  assert.deepEqual(r.calls.decide, []);
  assert.deepEqual(r.toasts, []);
});

test('the panel groups approvals and tasks and hides an empty group', async () => {
  const r = createRenderer({ items: [pending('apr-1')], tasks: [task('t-fail', 'failed')] });
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  assert.equal(r.node('approvals-panel').hidden, false);
  assert.equal(r.node('approvals-group-pending').hidden, false);
  assert.equal(r.node('approvals-group-tasks').hidden, false);
  assert.equal(r.node('approvals-group-pending-title').textContent, 'Pending approvals (1)');
  assert.equal(r.node('approvals-group-tasks-title').textContent, 'Tasks that need attention (1)');

  const approvalRows = within(r.node('approvals-list'), 'approval-row');
  assert.equal(approvalRows.length, 1);
  const taskRow = within(r.node('approvals-tasks'), 'approval-task-row')[0];
  assert.equal(taskRow['data-id'], 't-fail');
  assert.equal(within(taskRow, 'approval-approve').length, 0, 'a task row has no decision');
  assert.equal(within(taskRow, 'approval-deny').length, 0);

  await within(approvalRows[0], 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls.decide, [['apr-1', true, null]]);
  assert.equal(r.node('approvals-group-pending').hidden, true);
  assert.equal(r.node('approvals-group-tasks').hidden, false);
  assert.equal(r.node('approvals-count').textContent, '1');

  // A task that leaves the attention status empties the inbox entirely.
  r.setTasks([task('t-fail', 'cancelled')]);
  await r.approvals.tick();
  assert.equal(r.node('approvals-tasks').children.length, 0);
  assert.equal(r.node('approvals-bar').hidden, true);
});

test('task labels come from the task center and fall back to i18n', async () => {
  const r = createRenderer({ items: [], tasks: [task('t-fail', 'failed')] });
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const button = within(r.node('approvals-tasks'), 'approval-task')[0];
  assert.equal(within(button, 'approval-host')[0].textContent, 'Prod');
  assert.equal(within(button, 'agent-status')[0].textContent, 'Failed');
  assert.equal(button.title, r.t('needsYou.openTitle'));

  // A task center without the label helpers still renders: the inbox falls back
  // to the dictionaries and to the task's own host text.
  const bare = createRenderer({
    items: [],
    tasks: [task('t-timeout', 'timeout', { host: 'Staging' })],
    center: { hostLabel: undefined, statusText: undefined, relativeTime: undefined },
  });
  await bare.approvals.tick();
  bare.node('approvals-toggle').listeners.click[0]();
  const fallback = within(bare.node('approvals-tasks'), 'approval-task')[0];
  assert.equal(within(fallback, 'approval-host')[0].textContent, 'Staging');
  assert.equal(within(fallback, 'agent-status')[0].textContent, 'Timed out');
});

test('attention tasks come from the task center snapshot, already-read ones are dropped', async () => {
  const r = createRenderer({
    items: [],
    tasks: [task('t-api', 'failed')],
    readIds: ['t-read'],
    // The task center is loaded: its snapshot wins and the agents API is not
    // asked a second time.
    snapshotMode: 'array',
    center: undefined,
  });
  r.setTasks([task('t-page', 'interrupted'), task('t-read', 'failed'), task('t-running', 'running')]);
  await r.approvals.tick();
  assert.equal(r.calls.tasks, 0, 'no second list request while the task center polls');
  assert.deepEqual(Array.from(r.approvals.tasks, (entry) => entry.id), ['t-page']);
  assert.equal(r.node('approvals-count').textContent, '1');
  r.node('approvals-toggle').listeners.click[0]();
  assert.equal(within(r.node('approvals-tasks'), 'agent-status')[0].textContent, 'Interrupted');
});

test('without a snapshot the inbox reads the agents API with the task center page size', async () => {
  const r = createRenderer({
    items: [pending('apr-1')],
    tasks: [task('t-api', 'failed'), task('t-ok', 'succeeded')],
    snapshotMode: 'null',
  });
  await r.approvals.tick();
  assert.equal(r.calls.tasks, 1);
  assert.equal(r.calls.taskLimit, 50);
  assert.equal(r.approvals.tasks.length, 1);
  assert.equal(r.node('approvals-count').textContent, '2');

  // An older task center without taskSnapshot takes the same path.
  const legacy = createRenderer({
    items: [],
    tasks: [task('t-old', 'error')],
    snapshotMode: 'none',
  });
  await legacy.approvals.tick();
  assert.equal(legacy.calls.tasks, 1);
  assert.equal(legacy.node('approvals-count').textContent, '1');
});

test('a task click opens the task center drawer anywhere and acknowledges through markRead', async () => {
  // The welcome page: no connection, no workspace, no session.
  const r = createRenderer({
    items: [pending('apr-1')],
    tasks: [task('t-fail', 'failed'), task('t-timeout', 'timeout')],
  });
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  assert.equal(r.node('approvals-count').textContent, '3');

  const click = within(r.node('approvals-tasks'), 'approval-task')[0].listeners.click[0]();
  assert.deepEqual(r.calls.openTask, ['t-fail'], 'the task center owns the drawer');
  assert.equal(r.node('approvals-panel').hidden, true, 'the inbox closes behind the drawer');
  assert.equal(r.approvals.open, false);
  await click;

  // Acknowledged in the task center's read store, and only by task id.
  assert.deepEqual(r.calls.markRead, ['t-fail']);
  assert.equal(r.node('approvals-count').textContent, '2');
  assert.deepEqual(Array.from(r.approvals.tasks, (entry) => entry.id), ['t-timeout']);
  assert.deepEqual(r.calls.decide, [], 'opening is never a decision');
  assert.deepEqual(r.toasts, []);

  // The next poll keeps it out (the read store answers it).
  await r.approvals.tick();
  assert.deepEqual(Array.from(r.approvals.tasks, (entry) => entry.id), ['t-timeout']);
});

test('a refused or failed navigation keeps the row unread', async () => {
  const refusedOpens = [];
  const refused = createRenderer({
    items: [],
    tasks: [task('t-fail', 'failed')],
    center: { openTask: async (id) => { refusedOpens.push(id); return false; } },
  });
  await refused.approvals.tick();
  refused.node('approvals-toggle').listeners.click[0]();
  await within(refused.node('approvals-tasks'), 'approval-task')[0].listeners.click[0]();
  assert.deepEqual(refusedOpens, ['t-fail']);
  assert.deepEqual(refused.calls.markRead, [], 'a failed open is not an acknowledgement');
  await refused.approvals.tick();
  assert.equal(refused.approvals.tasks.length, 1);

  const brokenOpens = [];
  const broken = createRenderer({
    items: [],
    tasks: [task('t-fail', 'failed')],
    center: {
      openTask: async (id) => { brokenOpens.push(id); throw new Error('drawer unavailable'); },
    },
  });
  await broken.approvals.tick();
  broken.node('approvals-toggle').listeners.click[0]();
  await within(broken.node('approvals-tasks'), 'approval-task')[0].listeners.click[0]();
  assert.deepEqual(brokenOpens, ['t-fail']);
  assert.deepEqual(broken.calls.markRead, []);
  assert.deepEqual(broken.toasts, []);
  assert.equal(broken.approvals.tasks.length, 1, 'the row stays in the group');
});

test('a click without a task center still hides the row and never writes storage', async () => {
  const storage = createStorage();
  const r = createRenderer({
    items: [],
    tasks: [task('t-fail', 'failed')],
    center: null,
    storage,
  });
  await r.approvals.tick();
  assert.equal(r.calls.tasks, 1, 'the agents API is the only task source');
  r.node('approvals-toggle').listeners.click[0]();
  await within(r.node('approvals-tasks'), 'approval-task')[0].listeners.click[0]();
  assert.equal(r.approvals.tasks.length, 0);
  assert.equal(r.node('approvals-bar').hidden, true);
  assert.deepEqual(r.toasts, []);
  const ackKeys = Array.from(storage.map.keys()).filter((key) => key !== 'srs.lang');
  assert.deepEqual(ackKeys, [], 'the inbox keeps no ack store');
});

test('a decided approval stays out of the group until the bridge drops it', async () => {
  const r = createRenderer({ items: [pending('apr-1')], tasks: [] });
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  // The bridge keeps the pending file until its own poll observes the
  // decision, so the stub keeps listing it: the answered row must stay hidden.
  r.api.approvals.decide = async (id, allow, reason) => { r.calls.decide.push([id, allow, reason]); };
  await within(r.node('approvals-list'), 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls.decide, [['apr-1', true, null]]);
  // Nothing else is waiting, so the whole entry closes and drops its rows.
  assert.equal(r.node('approvals-bar').hidden, true);
  assert.equal(r.node('approvals-list').children.length, 0);

  await r.approvals.tick();
  assert.equal(r.approvals.items.length, 0, 'the grace period keeps it hidden');
  assert.equal(r.approvals.decided.size, 1);

  // Once the bridge no longer lists it, the grace entry is forgotten and a new
  // request with the same id is listed again.
  r.setItems([]);
  await r.approvals.tick();
  assert.equal(r.approvals.decided.size, 0);
  r.setItems([pending('apr-1')]);
  await r.approvals.tick();
  assert.equal(r.approvals.items.length, 1);
  assert.equal(r.node('approvals-bar').hidden, false);
});

test('a hidden document performs no requests and a tick never overlaps itself', async () => {
  // No snapshot yet, so both groups read their own source.
  const r = createRenderer({
    items: [pending('apr-1')],
    tasks: [task('t-1', 'failed')],
    snapshotMode: 'null',
  });
  r.documentStub.hidden = true;
  await r.approvals.tick();
  assert.equal(r.calls.list, 0);
  assert.equal(r.calls.tasks, 0);

  r.documentStub.hidden = false;
  const release = r.holdTasks();
  const first = r.approvals.tick();
  const second = r.approvals.tick();
  assert.equal(r.calls.list, 1, 'an in-flight poll is never duplicated');
  assert.equal(r.calls.tasks, 1);
  await Promise.resolve();
  release();
  await Promise.all([first, second]);
  assert.equal(r.calls.list, 1);
  assert.equal(r.calls.tasks, 1);
  assert.equal(r.node('approvals-bar').hidden, false);
});

test('a failed read is inline and retryable, never a toast loop', async () => {
  const list = createRenderer({ items: [pending('apr-1')], tasks: [], failList: 'bridge unavailable' });
  await list.approvals.tick();
  const bar = list.node('approvals-bar');
  assert.equal(bar.hidden, false);
  assert.equal(bar.dataset.state, 'error');
  assert.equal(list.node('approvals-hint').textContent, 'Could not read approvals: bridge unavailable');
  assert.equal(list.node('approvals-retry').hidden, false);
  await list.approvals.tick();
  assert.deepEqual(list.toasts, []);
  list.setFailList(null);
  await list.node('approvals-retry').listeners.click[0]();
  assert.equal(bar.dataset.state, 'pending');

  // The task list fails while its snapshot is not loaded yet: the approvals
  // group stays usable and the error is inline.
  const tasks = createRenderer({
    items: [pending('apr-1')],
    tasks: [],
    snapshotMode: 'null',
    failTasks: 'task store unavailable',
  });
  await tasks.approvals.tick();
  assert.equal(tasks.node('approvals-bar').dataset.state, 'error');
  assert.equal(tasks.node('approvals-hint').textContent, 'Could not read tasks: task store unavailable');
  tasks.node('approvals-toggle').listeners.click[0]();
  assert.equal(within(tasks.node('approvals-list'), 'approval-row').length, 1);
  assert.deepEqual(tasks.toasts, []);
});

test('task text stays inert and a long command is summarized', async () => {
  const hostile = 'deploy\n<img src=x onerror="globalThis.__pwned = 1">';
  const longCommand = 'run ' + 'x'.repeat(200);
  const r = createRenderer({
    items: [],
    tasks: [task('t-1', 'failed', { agent: hostile, host: hostile, command: longCommand })],
  });
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const button = within(r.node('approvals-tasks'), 'approval-task')[0];
  assert.equal(within(button, 'approval-method')[0].textContent, hostile);
  assert.equal(within(button, 'approval-method')[0].children.every((child) => typeof child === 'string'), true);

  const command = within(button, 'approval-task-command')[0];
  assert.equal(command.title, longCommand, 'the tooltip keeps the whole command');
  assert.equal(Array.from(command.textContent).length, 121);
  assert.equal(command.textContent.endsWith('…'), true);
  assert.equal(command.textContent.includes('\n'), false);
  assert.equal(r.node('approvals-tasks').innerHTML, '');
  assert.equal(button.textContent.includes('undefined'), false);
});
