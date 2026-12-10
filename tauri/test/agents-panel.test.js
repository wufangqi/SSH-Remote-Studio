'use strict';
// M1b-5b renderer checks for the Agents page (plus M1b-6 cancellation): the
// real agents.js runs in a vm context against a minimal DOM shim, with the real
// i18n dictionaries. No jsdom, no backend, no network; timers are captured
// instead of started.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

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
    value: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    dataset: {},
    children: [],
    listeners: {},
    attrs: {},
    classes,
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
    addEventListener(type, handler) { (this.listeners[type] = this.listeners[type] || []).push(handler); },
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

const AGENT_NODE_IDS = [
  'agents-body', 'agents-monitor', 'agents-count', 'agents-refresh',
  'agents-list-error', 'agents-empty', 'agents-list', 'agents-detail',
  'agents-detail-meta', 'agents-detail-status', 'agents-stop',
  'agents-log', 'agents-log-empty', 'agents-log-truncated', 'agents-log-error',
];

function createRenderer(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  for (const id of AGENT_NODE_IDS) node(id);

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
    body: { classList: { toggle() {}, add() {}, remove() {} } },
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

  const tasks = (options.tasks || []).map((task) => ({ ...task }));
  const taskCalls = [];
  const logCalls = [];
  const cancelCalls = [];
  const approvalCalls = [];
  const refreshCalls = [];
  let failTasks = options.failTasks || null;
  let failLog = options.failLog || null;
  let failCancel = options.failCancel || null;
  let logImpl = options.log || (async (id) => ({ text: 'line for ' + id, truncated: false }));
  let cancelImpl = options.cancel || (async (id) => ({ id, status: 'cancel_requested' }));

  const api = {
    agents: {
      cancel: (id) => {
        cancelCalls.push(id);
        return Promise.resolve().then(() => {
          if (failCancel) throw new Error(failCancel);
          return cancelImpl(id);
        });
      },
      tasks: async (limit) => {
        taskCalls.push(limit);
        if (failTasks) throw new Error(failTasks);
        return tasks.map((task) => ({ ...task }));
      },
      log: async (id, maxBytes) => {
        logCalls.push([id, maxBytes]);
        if (failLog) throw new Error(failLog);
        return logImpl(id, maxBytes);
      },
    },
    // A page that decided an approval on its own would call this.
    approvals: {
      decide: async (...args) => { approvalCalls.push(args); },
    },
  };

  const App = {
    state: {
      connections: (options.connections || []).map((connection) => ({ ...connection })),
      activeId: options.activeId || null,
    },
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    connections: {
      refresh: async () => { refreshCalls.push(true); },
    },
    toast() {},
  };

  // M1b-7 stores the selected task id here; the Map lets a test seed a stored
  // value (simulating a reload) and read back what the page wrote.
  const storage = new Map(Object.entries(options.storage || {}));
  const localStorageStub = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };

  const intervals = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: (fn, ms) => {
      const id = intervals.length + 1;
      intervals.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearInterval: (id) => {
      const entry = intervals.find((item) => item.id === id);
      if (entry) entry.cleared = true;
    },
    document: documentStub,
    localStorage: localStorageStub,
    App,
    api,
    fmtTime: (ms) => 'T' + ms,
    $: (selector) => documentStub.querySelector(selector),
    el: makeEl,
    icon: () => createNode(),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  vm.runInContext("setLang('en')", sandbox);
  vm.runInContext(read('agents.js'), sandbox, { filename: 'agents.js' });

  return {
    agents: sandbox.App.agents,
    App,
    api,
    node,
    created,
    documentStub,
    documentListeners,
    intervals,
    storage,
    localStorage: localStorageStub,
    taskCalls,
    logCalls,
    cancelCalls,
    approvalCalls,
    refreshCalls,
    setTasks(next) { tasks.splice(0, tasks.length, ...next.map((task) => ({ ...task }))); },
    setFailTasks(message) { failTasks = message; },
    setFailLog(message) { failLog = message; },
    setFailCancel(message) { failCancel = message; },
    setLog(fn) { logImpl = fn; },
    setCancel(fn) { cancelImpl = fn; },
  };
}

const task = (id, overrides = {}) => ({
  id,
  hostId: 'conn-1',
  host: 'Prod',
  command: 'codex exec /tmp/prompt.md',
  cwd: '/srv/app',
  agent: 'codex',
  status: 'succeeded',
  exitCode: 0,
  startedAt: 1000,
  finishedAt: 4000,
  stdoutPath: '/tmp/tasks/x/stdout.log',
  stderrPath: '/tmp/tasks/x/stderr.log',
  logPath: '/tmp/tasks/x/output.log',
  ...overrides,
});

const hosts = [
  { id: 'conn-1', name: 'Prod', username: 'deploy', host: 'prod.example', port: 22 },
  { id: 'conn-2', username: 'ops', host: 'ops.example', port: 22 },
];

test('index markup wires the fourth tab, the read-only monitor and the script order', () => {
  const html = read('index.html');
  assert.match(html, /data-tab="agents"><svg class="ic"><use href="#i-activity"\/><\/svg><span data-i18n="tab\.agents">Agents<\/span><\/button>/);
  const order = [...html.matchAll(/data-tab="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(order, ['terminal', 'files', 'ports', 'agents']);
  assert.match(html, /<section id="view-agents" class="view" hidden>/);
  assert.ok(html.indexOf('id="view-agents"') > html.indexOf('id="workspace"'));
  assert.ok(html.indexOf('id="view-agents"') < html.indexOf('</main>'));
  for (const id of AGENT_NODE_IDS) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // Tasks are dispatched by the CLI/MCP bridge, so the page has no manual form
  // and no "run again" shortcut.
  assert.equal(html.includes('id="agents-form"'), false, 'no manual dispatch form');
  assert.equal(html.includes('id="agents-rerun"'), false, 'no run-again button');
  assert.match(html, /<span class="agents-monitor-title" data-i18n="agents\.title">Agent 任务<\/span>/);
  assert.match(html, /<p class="agents-intro muted" data-i18n="agents\.intro">[^<]+<\/p>/);
  assert.ok(html.indexOf('id="agents-refresh"') < html.indexOf('class="agents-intro'));
  assert.ok(html.indexOf('class="agents-intro') < html.indexOf('id="agents-list"'));
  // The stop button belongs to the detail head and is a real button; the
  // feedback line follows the detail meta.
  assert.match(html, /class="agents-detail-head"[\s\S]*?<button id="agents-stop" type="button" class="ghost small" data-i18n="agents\.stop"[^>]*hidden>停止<\/button>/);
  assert.ok(html.indexOf('id="agents-stop"') < html.indexOf('id="agents-detail-meta"'));
  assert.match(html, /<p id="agents-detail-status" class="agents-status" role="status" hidden><\/p>/);
  assert.ok(html.indexOf('id="agents-detail-meta"') < html.indexOf('id="agents-detail-status"'));
  assert.ok(html.indexOf('id="agents-detail-status"') < html.indexOf('id="agents-log"'));
  assert.match(html, /id="agents-log"[^>]*role="log"/);
  assert.match(html, /id="agents-list"[^>]*role="list"/);
  // Load order: after approvals (the decision owner) and before app.js.
  assert.ok(html.indexOf('src="agents.js"') > html.indexOf('src="approvals.js"'));
  assert.ok(html.indexOf('src="agents.js"') < html.indexOf('src="app.js"'));
  assert.doesNotMatch(html, /style="/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)/);
});

test('styles cover the single-column monitor, list, log and narrow rules', () => {
  const css = read('styles.css');
  for (const needle of [
    '#view-agents',
    '#agents-body',
    '.agents-monitor',
    '.agents-monitor-title',
    '.agents-intro',
    '.agents-list',
    '.agents-detail',
    '.agents-detail-head',
    '#agents-stop',
    '#agents-detail-status[hidden]',
    '.agents-log',
    '.agent-task',
    '.agent-status',
    '.agent-task-btn',
    '@media (max-width: 900px)',
  ]) {
    assert.ok(css.includes(needle), needle);
  }
  // The launch form and its "run again" button are gone with their styles.
  assert.equal(css.includes('.agents-form'), false);
  assert.equal(css.includes('#agents-rerun'), false);
  // One full-width column: the monitor fills the page instead of sharing it.
  assert.match(css, /#agents-body\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s);
  assert.match(css, /\.agents-monitor\s*\{[^}]*width:\s*100%/s);
  assert.match(css, /\.agents-intro\s*\{[^}]*padding:\s*7px 12px/s);
  assert.match(css, /\.agents-log\s*\{[^}]*white-space:\s*pre-wrap/s);
  assert.match(css, /\.agents-log\s*\{[^}]*overflow:\s*auto/s);
  // Narrow windows keep the list and detail usable and wrap the meta rows.
  assert.match(css, /@media \(max-width: 900px\)\s*\{[\s\S]*?\.agents-list\s*\{/s);
  assert.match(css, /@media \(max-width: 900px\)\s*\{[\s\S]*?\.agent-meta-row\s*\{[^}]*flex-direction:\s*column/s);
  // The stop button is pushed right inside the detail head and the cancelled
  // badge stays muted like interrupted.
  assert.match(css, /\.agents-detail-head\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /#agents-stop\s*\{[^}]*margin-left:\s*auto/s);
  assert.match(css, /\.agent-status\[data-status="interrupted"\][^{]*\{[^}]*color:\s*var\(--fg-muted\)/s);
  assert.match(css, /\.agent-status\[data-status="cancelled"\][^{]*\{[^}]*color:\s*var\(--fg-muted\)/s);
});

test('both locales carry every agents key and stay symmetric', () => {
  const source = read('i18n.js');
  const zhStart = source.indexOf('zh: {');
  const enStart = source.indexOf('en: {');
  const end = source.indexOf('\n  };', enStart);
  const keys = (block) => [...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]);
  const zh = keys(source.slice(zhStart, enStart));
  const en = keys(source.slice(enStart, end));
  assert.deepEqual([...new Set(zh)].sort(), [...new Set(en)].sort());

  const sandbox = {
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: { documentElement: { dataset: {}, lang: '' } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  for (const key of [
    'tab.agents', 'agents.title', 'agents.intro', 'agents.host', 'agents.agent',
    'agents.agentUnknown', 'agents.cwd', 'agents.command', 'agents.id',
    'agents.status', 'agents.detail', 'agents.detail.error', 'agents.refresh',
    'agents.refreshTitle', 'agents.empty', 'agents.tasks', 'agents.status.running',
    'agents.status.succeeded', 'agents.status.failed', 'agents.status.timeout',
    'agents.status.error', 'agents.status.interrupted', 'agents.running',
    'agents.duration', 'agents.exit', 'agents.exitCode', 'agents.log',
    'agents.logEmpty', 'agents.logTruncated', 'agents.stop', 'agents.stopping',
    'agents.stopTitle', 'agents.stopRequested', 'agents.stopError',
    'agents.status.cancelled', 'agents.status.cancel_requested',
    'agents.err.unavailable',
  ]) {
    assert.equal(sandbox.hasText(key), true, key);
    assert.equal(vm.runInContext(`setLang('en'); t(${JSON.stringify(key)})`, sandbox) === key, false, key);
    assert.equal(vm.runInContext(`setLang('zh'); t(${JSON.stringify(key)})`, sandbox) === key, false, key);
  }
  assert.equal(vm.runInContext("setLang('zh'); t('tab.agents')", sandbox), 'Agents');
  assert.equal(vm.runInContext("setLang('en'); t('tab.agents')", sandbox), 'Agents');
});

test('the host column resolves the connection id, falling back to the record text', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-named', { hostId: 'conn-1', host: 'conn-1' }),
      task('task-endpoint', { hostId: 'conn-2', host: 'conn-2' }),
      task('task-gone', { hostId: 'conn-gone', host: 'legacy.example' }),
      task('task-id-only', { hostId: 'conn-gone', host: '' }),
    ],
  });
  await r.agents.refreshTasks();
  const rows = within(r.node('agents-list'), 'agent-task');
  const label = (index) => within(rows[index], 'agent-task-host')[0].textContent;
  // The bridge records the connection id, so the stored host is `conn-…`; the
  // row must show the connection's name instead.
  assert.equal(label(0), 'Prod', 'the saved name wins over the stored connection id');
  assert.equal(label(1), 'ops@ops.example', 'a nameless connection falls back to user@host');
  assert.equal(label(2), 'legacy.example', 'an unknown id keeps the stored host text');
  assert.equal(label(3), 'conn-gone', 'an unknown id with no host text still shows the id');

  await r.agents.selectTask('task-gone');
  const detail = within(r.node('agents-detail-meta'), 'agent-meta-row')
    .map((row) => row.textContent).join(' | ');
  assert.match(detail, /Target hostlegacy\.example/);
});

test('tasks render as rows and a click selects, details and loads the log as text', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-1'),
      task('task-2', {
        agent: undefined, status: 'running', startedAt: Date.now() - 5000,
        finishedAt: undefined, exitCode: undefined, command: 'pi run\nwith   spacing',
      }),
    ],
  });
  await r.agents.refreshTasks();
  const list = r.node('agents-list');
  const rows = within(list, 'agent-task');
  assert.equal(rows.length, 2);
  assert.equal(r.node('agents-empty').hidden, true);
  assert.equal(r.node('agents-count').textContent, '2');
  assert.equal(r.node('agents-count').hidden, false);

  const first = rows[0];
  assert.equal(within(first, 'agent-task-agent')[0].textContent, 'codex');
  assert.equal(within(first, 'agent-task-host')[0].textContent, 'Prod');
  assert.equal(within(first, 'agent-task-command')[0].textContent, 'codex exec /tmp/prompt.md');
  assert.equal(within(first, 'agent-status')[0].textContent, 'Succeeded');
  assert.equal(within(first, 'agent-status')[0]['data-status'], 'succeeded');
  assert.match(within(first, 'agent-task-meta')[0].textContent, /T1000 · Took 3s · exit 0/);

  const second = rows[1];
  assert.equal(within(second, 'agent-task-agent')[0].textContent, 'Task', 'an unknown agent never renders "undefined"');
  assert.equal(within(second, 'agent-task-command')[0].textContent, 'pi run with spacing');
  assert.equal(within(second, 'agent-status')[0].textContent, 'Running');
  assert.match(within(second, 'agent-task-meta')[0].textContent, /Running ·/);
  assert.equal(second.textContent.includes('undefined'), false);

  // Selecting row one fills the detail and loads the tail as text only.
  await within(first, 'agent-task-btn')[0].listeners.click[0]();
  assert.equal(r.agents.selectedId, 'task-1');
  assert.equal(hasClass(within(list, 'agent-task')[0], 'selected'), true);
  assert.equal(r.node('agents-detail').hidden, false);
  const meta = within(r.node('agents-detail-meta'), 'agent-meta-row');
  const metaText = meta.map((row) => row.textContent).join(' | ');
  assert.match(metaText, /Task IDtask-1/);
  assert.match(metaText, /Succeeded/);
  assert.match(metaText, /Prod/);
  assert.match(metaText, /codex/);
  assert.match(metaText, /Commandcodex exec \/tmp\/prompt\.md/, 'the detail keeps the whole command');
  assert.match(metaText, /Working directory \(optional\)\/srv\/app/);
  assert.match(metaText, /Exit code0/);
  assert.deepEqual(r.logCalls, [['task-1', 65536]]);
  assert.equal(r.node('agents-log').textContent, 'line for task-1');
  assert.equal(r.node('agents-log-empty').hidden, true);
  assert.equal(r.node('agents-log-truncated').hidden, true);
});

test('the log is inserted as text, never markup, and truncation is announced', async () => {
  const hostile = 'prompt\n<img src=x onerror="globalThis.__pwned = 1">\n<script>alert(1)</script>';
  const r = createRenderer({ connections: hosts, tasks: [task('task-x')] });
  r.setLog(async () => ({ text: hostile, truncated: true }));
  await r.agents.refreshTasks();
  await r.agents.selectTask('task-x');
  const log = r.node('agents-log');
  assert.equal(log.textContent, hostile);
  assert.equal(log.innerHTML, '', 'the log never goes through innerHTML');
  assert.equal(log.children.every((child) => typeof child === 'string'), true);
  assert.equal(r.node('agents-log-truncated').hidden, false);
  assert.match(read('index.html'), /id="agents-log-truncated"[^>]*data-i18n="agents\.logTruncated"/);

  // A failed log read is inline and leaves the row selectable.
  r.setFailLog('log file unavailable');
  await r.agents.loadLog();
  assert.equal(r.node('agents-log-error').hidden, false);
  assert.equal(r.node('agents-log-error').textContent, 'log file unavailable');

  // Scroll policy: a reader paused above the tail keeps their offset; at the
  // bottom the view follows the new tail.
  r.setFailLog(null);
  r.setLog(async () => ({ text: 'line one', truncated: false }));
  const logNode = r.node('agents-log');
  logNode.scrollHeight = 100;
  logNode.clientHeight = 20;
  logNode.scrollTop = 50;
  r.agents._logAtBottom = false;
  await r.agents.loadLog();
  assert.equal(logNode.textContent, 'line one');
  assert.equal(logNode.scrollTop, 50, 'a paused reader is not moved');

  r.setLog(async () => ({ text: 'line one\nline two', truncated: false }));
  logNode.scrollHeight = 100;
  logNode.scrollTop = 80; // 100 - 80 - 20 = 0: at the bottom
  await r.agents.loadLog();
  assert.equal(logNode.scrollTop, logNode.scrollHeight, 'a reader at the bottom follows the tail');
});

test('refresh keeps the selected id and polling skips hidden pages', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1'), task('task-2')] });
  await r.agents.onShow();
  assert.deepEqual(r.refreshCalls, [true], 'onShow refreshes the host list');
  assert.equal(r.intervals.length, 1);
  assert.equal(r.intervals[0].ms, 1000);

  await r.agents.selectTask('task-1');
  const logCalls = r.logCalls.length;
  r.setTasks([task('task-2'), task('task-1', { status: 'running', finishedAt: undefined })]);
  await r.intervals[0].fn();
  assert.equal(r.agents.selectedId, 'task-1', 'polling never drops the selection');
  assert.equal(r.logCalls.length, logCalls + 1, 'a selected task refreshes its log each tick');
  assert.equal(within(r.node('agents-list'), 'agent-task').length, 2);

  // No selection: only the list is refreshed.
  r.agents.selectedId = null;
  r.agents.renderDetail();
  const listOnlyCalls = r.logCalls.length;
  await r.agents.tick();
  assert.equal(r.logCalls.length, listOnlyCalls);

  // A hidden document performs no IPC at all.
  r.documentStub.hidden = true;
  const taskCalls = r.taskCalls.length;
  await r.agents.tick();
  assert.equal(r.taskCalls.length, taskCalls);
  r.documentStub.hidden = false;

  // The workspace/view being hidden (no session, another tab) also stops it.
  const workspace = r.node('workspace');
  workspace.hidden = true;
  await r.agents.tick();
  assert.equal(r.taskCalls.length, taskCalls);
  workspace.hidden = false;
  r.node('view-agents').hidden = true;
  await r.agents.tick();
  assert.equal(r.taskCalls.length, taskCalls);
  r.node('view-agents').hidden = false;

  // Switching away stops the interval; switching back starts a new one.
  r.agents.onHide();
  assert.equal(r.intervals[0].cleared, true);
  assert.equal(r.agents._timer, null);
  await r.agents.onShow();
  assert.equal(r.intervals.length, 2);
});

test('the refresh button reloads the list and the selected log', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1')] });
  await r.agents.onShow();
  await r.agents.selectTask('task-1');
  const beforeTasks = r.taskCalls.length;
  const beforeLogs = r.logCalls.length;
  r.node('agents-refresh').listeners.click[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(r.taskCalls.length, beforeTasks + 1);
  assert.equal(r.taskCalls[r.taskCalls.length - 1], 50);
  assert.equal(r.logCalls.length, beforeLogs + 1, 'the selected task refreshes its log');
  assert.equal(r.agents.selectedId, 'task-1');
});

test('an empty or failing task list stays usable', async () => {
  const r = createRenderer({ connections: hosts, tasks: [] });
  await r.agents.refreshTasks();
  assert.equal(r.node('agents-empty').hidden, false);
  assert.equal(r.node('agents-count').hidden, true);
  assert.equal(r.node('agents-list').children.length, 0);
  assert.equal(r.node('agents-list').hidden, true, 'the empty state replaces the list');

  r.setFailTasks('bridge offline');
  await r.agents.refreshTasks();
  assert.equal(r.node('agents-list-error').hidden, false);
  assert.equal(r.node('agents-list-error').textContent, 'bridge offline');
  assert.equal(r.node('agents-empty').hidden, true);
  assert.deepEqual(r.approvalCalls, []);
});

test('stop is offered only for a running task and reports the bridge answer', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-run', { status: 'running', finishedAt: undefined }),
      task('task-done'),
      task('task-cancel', { status: 'cancelled', exitCode: null, finishedAt: 5000 }),
    ],
  });
  await r.agents.refreshTasks();
  const stop = r.node('agents-stop');
  const detailStatus = r.node('agents-detail-status');

  // No selection: the detail is hidden and so is the stop button.
  stop.hidden = false;
  r.agents.renderDetail();
  assert.equal(r.node('agents-detail').hidden, true);
  assert.equal(stop.hidden, true);
  assert.equal(detailStatus.hidden, true);

  await r.agents.selectTask('task-run');
  assert.equal(stop.hidden, false, 'a running task can be stopped');
  assert.equal(stop.disabled, false);
  assert.equal(stop.textContent, 'Stop task');
  assert.equal(detailStatus.hidden, true);

  // A pending request disables the button, labels it "Stopping…" and refuses a
  // second click instead of queueing another cancel.
  let resolveCancel;
  r.setCancel((id) => new Promise((resolve) => { resolveCancel = resolve; }));
  const click = r.node('agents-stop').listeners.click[0];
  const pending = click();
  assert.deepEqual(r.cancelCalls, ['task-run'], 'the selected id is sent');
  assert.equal(stop.disabled, true);
  assert.equal(stop.textContent, 'Stopping…');
  assert.equal(stop.attrs['aria-busy'], 'true');
  assert.equal(await click(), null, 'the in-flight guard drops a double click');
  assert.deepEqual(r.cancelCalls, ['task-run'], 'cancel is called exactly once');
  resolveCancel({ id: 'task-run', status: 'cancel_requested' });
  await pending;

  // The bridge answered, but its record can still say running until the next
  // poll. Keep the button disabled so a second click cannot become a red
  // task_not_running error.
  assert.equal(stop.disabled, true);
  assert.equal(stop.textContent, 'Stopping…');
  assert.equal(stop.attrs['aria-busy'], 'true');
  assert.equal(detailStatus.hidden, false);
  assert.equal(detailStatus.textContent, 'Stop requested for task task-run (Cancel requested)');
  assert.ok(r.logCalls.some(([id]) => id === 'task-run'), 'the still-selected log is refreshed');
  assert.deepEqual(r.approvalCalls, [], 'cancelling never decides an approval');

  // Once the record leaves running, the pending stop and the button go away.
  r.setTasks([
    task('task-run', { status: 'cancelled', exitCode: null, finishedAt: 6000 }),
    task('task-done'),
    task('task-cancel', { status: 'cancelled', exitCode: null, finishedAt: 5000 }),
  ]);
  await r.agents.refreshTasks();
  assert.equal(r.agents._stopPending.has('task-run'), false);
  assert.equal(stop.hidden, true);

  // A finished task offers no stop button, and neither does a cancelled one.
  await r.agents.selectTask('task-done');
  assert.equal(stop.hidden, true);
  assert.equal(await r.agents.stopTask(), null);
  await r.agents.selectTask('task-cancel');
  assert.equal(stop.hidden, true);
  assert.deepEqual(r.cancelCalls, ['task-run'], 'a non-running task never reaches the bridge');

  // Selecting another task clears the previous feedback.
  assert.equal(detailStatus.hidden, true);
});

test('a cancelled record renders its label and never offers Stop', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-c', { status: 'cancelled', exitCode: null, finishedAt: 5000 })],
  });
  await r.agents.refreshTasks();
  const status = within(r.node('agents-list'), 'agent-status')[0];
  assert.equal(status.textContent, 'Cancelled');
  assert.equal(status['data-status'], 'cancelled');

  await r.agents.selectTask('task-c');
  assert.equal(r.node('agents-detail').hidden, false);
  assert.equal(r.node('agents-stop').hidden, true);
  const meta = within(r.node('agents-detail-meta'), 'agent-meta-row')
    .map((row) => row.textContent).join(' | ');
  assert.match(meta, /StatusCancelled/);
  assert.deepEqual(r.cancelCalls, []);
  assert.deepEqual(r.approvalCalls, []);
});

test('a failed stop is shown inline and leaves the button usable', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-run', { status: 'running', finishedAt: undefined }),
      task('task-run-2', { status: 'running', finishedAt: undefined }),
    ],
  });
  await r.agents.refreshTasks();
  await r.agents.selectTask('task-run');

  r.setFailCancel('read-only policy refuses cancellation');
  await r.agents.stopTask();
  const detailStatus = r.node('agents-detail-status');
  const stop = r.node('agents-stop');
  assert.equal(detailStatus.hidden, false);
  assert.equal(detailStatus.textContent, 'Could not stop the task: read-only policy refuses cancellation');
  assert.equal(hasClass(detailStatus, 'danger'), true);
  assert.equal(stop.hidden, false);
  assert.equal(stop.disabled, false, 'the user can try again');
  assert.equal(stop.textContent, 'Stop task');
  assert.deepEqual(r.cancelCalls, ['task-run']);
  assert.deepEqual(r.approvalCalls, []);

  // A different selection drops the previous task's error.
  await r.agents.selectTask('task-run-2');
  assert.equal(detailStatus.hidden, true);

  // A backend without the command reports the existing "unsupported" error in
  // the same line instead of silently doing nothing.
  r.api.agents.cancel = undefined;
  await r.agents.stopTask();
  assert.equal(detailStatus.hidden, false);
  assert.equal(detailStatus.textContent, 'This backend does not support agent tasks; update the app.');
  assert.equal(hasClass(detailStatus, 'danger'), true);
  assert.equal(r.node('agents-stop').disabled, false);
  assert.deepEqual(r.cancelCalls, ['task-run'], 'nothing is sent when the bridge lacks cancel');
  assert.deepEqual(r.approvalCalls, []);
});

test('the selected task id is remembered and restored after a reload', async () => {
  const tasks = [task('task-1'), task('task-2', { status: 'running', finishedAt: undefined })];
  const first = createRenderer({ connections: hosts, tasks });
  await first.agents.refreshTasks();
  await first.agents.selectTask('task-2');
  assert.equal(first.storage.get('srs.agents.selectedTask'), 'task-2',
    'only the selected id is stored');

  // A reload is a fresh renderer that still sees the same storage.
  const second = createRenderer({
    connections: hosts,
    tasks,
    storage: { 'srs.agents.selectedTask': 'task-2' },
  });
  assert.equal(second.agents.selectedId, null, 'a fresh page starts unselected');
  await second.agents.onShow();
  assert.equal(second.agents.selectedId, 'task-2', 'the stored id is restored when it still exists');
  assert.equal(second.node('agents-detail').hidden, false, 'the restored task renders its detail');
  const rows = within(second.node('agents-list'), 'agent-task');
  assert.equal(hasClass(rows[1], 'selected'), true, 'the restored row is marked selected');
  assert.ok(second.logCalls.some(([id]) => id === 'task-2'), 'the restored task loads its log');
  assert.equal(second.intervals.length, 1, 'restoring never starts a second poll timer');
});

test('a stored selection that is gone is ignored and cleared', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-1')],
    storage: { 'srs.agents.selectedTask': 'task-gone' },
  });
  await r.agents.onShow();
  assert.equal(r.agents.selectedId, null, 'a missing task is not selected');
  assert.equal(r.node('agents-detail').hidden, true);
  assert.equal(r.storage.has('srs.agents.selectedTask'), false, 'the stale id is cleared');
  assert.deepEqual(r.logCalls, [], 'nothing is read for a task that is not there');
});

test('the per-second refresh keeps the restored selection and follows a running log', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-1'),
      task('task-run', { status: 'running', finishedAt: undefined, startedAt: Date.now() - 3000 }),
    ],
    storage: { 'srs.agents.selectedTask': 'task-run' },
  });
  r.setLog(async (id) => ({ text: 'tail for ' + id, truncated: false }));
  await r.agents.onShow();
  assert.equal(r.agents.selectedId, 'task-run');

  // A reader at the bottom of the log continues to follow the tail.
  const logNode = r.node('agents-log');
  logNode.scrollHeight = 200;
  logNode.clientHeight = 20;
  logNode.scrollTop = 180;
  const before = r.logCalls.length;
  r.setTasks([
    task('task-run', { status: 'running', finishedAt: undefined, startedAt: Date.now() - 4000 }),
    task('task-1'),
  ]);
  await r.intervals[0].fn();
  assert.equal(r.agents.selectedId, 'task-run', 'refreshing the list keeps the selection');
  assert.equal(r.logCalls.length, before + 1, 'a selected running task still reads its log every tick');
  assert.equal(logNode.textContent, 'tail for task-run');
  assert.equal(logNode.scrollTop, logNode.scrollHeight, 'the restored running task follows the tail');
  assert.equal(r.intervals.length, 1, 'polling never duplicates its timer');
});

test('the page has no manual dispatch form and never decides an approval', () => {
  const html = read('index.html');
  assert.equal(html.includes('id="agents-form"'), false, 'tasks are dispatched by the CLI/MCP bridge');
  assert.equal(html.includes('data-i18n="agents.ask"'), false, 'no approval hint of its own');
  const source = read('agents.js');
  assert.doesNotMatch(source, /approvals_decide|approvals\.decide|decide\(/);
  const writes = [...source.matchAll(/innerHTML\s*=\s*([^;]+)/g)].map((match) => match[1].trim());
  assert.ok(writes.length > 0);
  assert.deepEqual([...new Set(writes)], ["''"], 'innerHTML is only used to clear a container');
  assert.doesNotMatch(source, /console\./);
  // Storage only remembers the open task id under a prefixed key; it never
  // stores the prompt or reads session storage.
  assert.match(source, /'srs\.agents\.selectedTask'/);
  assert.doesNotMatch(source, /sessionStorage/);
  assert.doesNotMatch(source, /setItem\([^)]*prompt/i);
  // One interval guarded by onShow/onHide, never a load-time global poll.
  assert.match(source, /POLL_MS = 1000/);
  assert.match(source, /startPolling\(\)/);
  assert.match(source, /stopPolling\(\)/);
});

test('bridge exposes agent_start, agent_task_cancel, agent_tasks_list and agent_task_log', async () => {
  const invoked = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    TextEncoder,
    Uint8Array,
    ArrayBuffer,
    JSON,
    Promise,
    Object,
    String,
    Number,
    Error,
    window: null,
    document: { createElement: () => ({ style: {}, dataset: {}, setAttribute() {}, append() {}, addEventListener() {} }) },
  };
  sandbox.window = sandbox;
  sandbox.window.__TAURI_INTERNALS__ = {
    invoke(command, args) {
      invoked.push([command, args]);
      return Promise.resolve([]);
    },
    transformCallback() { return 1; },
    unregisterCallback() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(read('bridge.js'), sandbox, { filename: 'bridge.js' });
  const api = sandbox.window.api.agents;
  assert.equal(typeof api.start, 'function');
  assert.equal(typeof api.cancel, 'function');
  assert.equal(typeof api.tasks, 'function');
  assert.equal(typeof api.log, 'function');

  const plain = (value) => JSON.parse(JSON.stringify(value));
  const request = { host: 'conn-1', agent: 'codex', prompt: 'p', sandbox: 'read-only' };
  await api.start(request);
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_start', { request }]);
  await api.cancel('task-1');
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_task_cancel', { taskId: 'task-1' }]);
  await api.cancel(7);
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_task_cancel', { taskId: '7' }],
    'the id is coerced to the string the backend expects');
  await api.tasks();
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_tasks_list', { limit: 50 }]);
  await api.tasks(10);
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_tasks_list', { limit: 10 }]);
  await api.log('task-1');
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_task_log', { taskId: 'task-1', maxBytes: 65536 }]);
  await api.log('task-1', 4096);
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['agent_task_log', { taskId: 'task-1', maxBytes: 4096 }]);
});