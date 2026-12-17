'use strict';
// P0 renderer checks for the statusbar task center: the real task-center.js
// runs in a vm context against a minimal DOM shim, with the real i18n
// dictionaries. No jsdom, no backend, no network; timers are captured instead
// of started.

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
    getAttribute(key) { return this.attrs[key]; },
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

function createRenderer(options = {}) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };

  const created = [];  const makeEl = (tag, attrs = {}, ...children) => {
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

  // index.html ships the filter chips; mirror them so the module's init() can
  // wire one listener per chip.
  const addChip = (parentId, filter) => {
    const chip = createNode();
    chip.tagName = 'BUTTON';
    chip.dataset = { filter };
    chip.classList.add('pop-chip');
    node(parentId).append(chip);
    return chip;
  };
  for (const filter of ['all', 'running', 'finished']) addChip('task-filters', filter);
  for (const filter of ['all', 'unread', 'approvals']) addChip('notify-filters', filter);

  // index.html ships these hidden; the shim has to agree or an overlay looks
  // open before the module ever touches it.
  for (const id of [
    'task-popover', 'notify-popover', 'task-confirm', 'task-badge', 'notify-dot',
    'task-empty', 'task-list-error', 'task-drawer', 'task-drawer-scrim',
    'task-drawer-cancel', 'task-drawer-delete', 'task-drawer-notice',
    'task-drawer-log-truncated', 'task-drawer-log-error',
    'task-drawer-events', 'task-drawer-events-note', 'task-drawer-events-error',
    'task-drawer-steps-panel', 'task-drawer-log-panel', 'task-drawer-meta',
    'task-drawer-error-line', 'task-drawer-exit', 'task-drawer-duration',
    'task-drawer-steps-empty', 'task-drawer-steps-truncated', 'task-drawer-raw-toggle',
  ]) {
    node(id).hidden = true;
  }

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

  const listed = (options.tasks || []).map((task) => ({ ...task }));
  const taskCalls = [];
  const logCalls = [];
  const eventCalls = [];
  const cancelCalls = [];
  const deleteCalls = [];
  const toasts = [];
  const confirmCalls = [];
  const approvalRenders = [];
  let failTasks = null;
  let failLog = null;
  let failEvents = null;
  let failCancel = null;
  let failDelete = null;
  let failDeleteCode = null;
  let confirmAnswer = true;
  let logImpl = async (id) => ({ text: 'line for ' + id, truncated: false });
  let eventsImpl = async (id, since) => ({
    events: [], next: since == null ? 0 : Number(since), truncated: false, available: true,
  });

  const api = {
    agents: {
      cancel: async (id) => {
        cancelCalls.push(id);
        if (failCancel) throw new Error(failCancel);
        return { id, status: 'cancel_requested' };
      },
      tasks: async (limit) => {
        taskCalls.push(limit);
        if (failTasks) throw new Error(failTasks);
        return listed.map((task) => ({ ...task }));
      },
      log: async (id, maxBytes) => {
        logCalls.push([id, maxBytes]);
        if (failLog) throw new Error(failLog);
        return logImpl(id, maxBytes);
      },
      events: async (id, since) => {
        eventCalls.push([id, since]);
        if (failEvents) throw new Error(failEvents);
        return eventsImpl(id, since);
      },
      deleteTask: async (id) => {
        deleteCalls.push(id);
        if (failDelete) {
          const error = new Error(failDelete);
          if (failDeleteCode) error.code = failDeleteCode;
          throw error;
        }
        return { id };
      },
    },
  };

  const approvals = {
    open: false,
    items: (options.approvals || []).map((item) => ({ ...item })),
    render() { approvalRenders.push(true); },
  };

  const App = {
    state: {
      connections: (options.connections || []).map((connection) => ({ ...connection })),
      activeId: options.activeId || null,
      sessions: options.sessions || {},
      localActive: false,
    },
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    toast: (message, extra = {}) => { toasts.push({ message, ...extra }); },
    confirm: async (opts) => { confirmCalls.push(opts); return confirmAnswer; },
    approvals,
  };

  const storage = new Map(Object.entries(options.storage || {}));
  const localStorageStub = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };

  const intervals = [];
  const copies = [];
  let clipboardFail = null;
  const clipboard = options.clipboard === false ? undefined : {
    writeText: async (text) => {
      if (clipboardFail) throw new Error(clipboardFail);
      copies.push(text);
    },
  };
  const sandbox = {
    console,
    navigator: clipboard ? { clipboard } : {},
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
  vm.runInContext(read('task-center.js'), sandbox, { filename: 'task-center.js' });

  return {
    tasks: sandbox.App.tasks,
    App,
    api,
    approvals,
    node,
    created,
    documentStub,
    documentListeners,
    bodyClasses,
    intervals,
    storage,
    taskCalls,
    logCalls,
    eventCalls,
    cancelCalls,
    deleteCalls,
    toasts,
    confirmCalls,
    approvalRenders,
    copies,
    setClipboardFail(message) { clipboardFail = message; },
    setTasks(next) { listed.splice(0, listed.length, ...next.map((task) => ({ ...task }))); },
    setFailTasks(message) { failTasks = message; },
    setFailLog(message) { failLog = message; },
    setFailEvents(message) { failEvents = message; },
    setFailCancel(message) { failCancel = message; },
    setFailDelete(message, code) { failDelete = message; failDeleteCode = code || null; },
    setLog(fn) { logImpl = fn; },
    setEvents(fn) { eventsImpl = fn; },
    setConfirm(answer) { confirmAnswer = answer; },
    setApprovals(items) { approvals.items = items.map((item) => ({ ...item })); },
    tick: () => sandbox.App.tasks.tick(),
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
  logPath: '/tmp/tasks/x/output.log',
  ...overrides,
});

const hosts = [
  { id: 'conn-1', name: 'Prod', username: 'deploy', host: 'prod.example', port: 22 },
  { id: 'conn-2', username: 'ops', host: 'ops.example', port: 22 },
];

test('the statusbar keeps #status-right and wires the task and notification entries', () => {
  const html = read('index.html');
  for (const id of [
    'status-tasks', 'task-center-btn', 'task-badge', 'notify-btn', 'notify-dot',
    'status-right', 'task-popover', 'task-filters', 'task-list', 'task-empty',
    'task-list-error', 'task-confirm', 'task-confirm-q', 'task-confirm-cancel',
    'task-confirm-ok', 'task-clear-finished', 'task-mark-read', 'notify-popover',
    'notify-list', 'notify-empty', 'notify-mark-read', 'notify-open-tasks',
    'task-drawer', 'task-drawer-scrim', 'task-drawer-title', 'task-drawer-status',
    'task-drawer-cancel', 'task-drawer-delete', 'task-drawer-meta',
    'task-drawer-notice', 'task-drawer-log', 'task-drawer-log-empty',
    'task-drawer-log-truncated', 'task-drawer-log-error', 'task-drawer-close',
    'task-drawer-events', 'task-drawer-event-list', 'task-drawer-events-empty',
    'task-drawer-events-note', 'task-drawer-events-error',
    'task-drawer-icon', 'task-drawer-subline', 'task-drawer-result',
    'task-drawer-result-title', 'task-drawer-exit', 'task-drawer-duration',
    'task-drawer-result-text', 'task-drawer-error-line', 'task-drawer-copy',
    'task-drawer-copy-label', 'task-drawer-view-log', 'task-drawer-steps-section',
    'task-drawer-steps-toggle', 'task-drawer-steps-sub', 'task-drawer-steps-toggle-label',
    'task-drawer-steps-panel', 'task-drawer-steps-empty', 'task-drawer-steps-truncated',
    'task-drawer-steps', 'task-drawer-raw-toggle', 'task-drawer-log-section', 'task-drawer-log-toggle',
    'task-drawer-log-toggle-label', 'task-drawer-log-panel', 'task-drawer-info-section',
    'task-drawer-info-toggle', 'task-drawer-info-sub', 'task-drawer-info-toggle-label',
  ]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  // Files still appends its counter into the shared right slot, and the task
  // entries sit before it so the slot stays last.
  const statusbar = html.slice(html.indexOf('id="statusbar"'), html.indexOf('id="task-popover"'));
  assert.ok(statusbar.indexOf('id="status-tasks"') > statusbar.indexOf('id="status-text"'));
  assert.ok(statusbar.indexOf('id="status-tasks"') < statusbar.indexOf('id="status-right"'));
  assert.ok(statusbar.indexOf('id="task-center-btn"') < statusbar.indexOf('id="notify-btn"'));
  assert.ok(statusbar.indexOf('id="notify-btn"') < statusbar.indexOf('id="status-right"'));
  // Popovers and the drawer live at body level, outside the statusbar.
  assert.ok(html.indexOf('id="task-popover"') > html.indexOf('</footer>'));
  assert.ok(html.indexOf('id="notify-popover"') > html.indexOf('</footer>'));
  assert.ok(html.indexOf('id="task-drawer"') > html.indexOf('</footer>'));
  assert.match(html, /id="task-list"[^>]*role="list"/);
  assert.match(html, /id="task-drawer-log"[^>]*role="log"/);
  assert.match(html, /id="task-drawer"[^>]*role="dialog"/);
  // Each collapsible section header points at its panel and starts collapsed.
  for (const pair of [
    ['task-drawer-steps-toggle', 'task-drawer-steps-panel'],
    ['task-drawer-log-toggle', 'task-drawer-log-panel'],
    ['task-drawer-info-toggle', 'task-drawer-meta'],
  ]) {
    const tag = new RegExp(`id="${pair[0]}"[^>]*aria-expanded="false"[^>]*aria-controls="${pair[1]}"`).exec(html);
    assert.ok(tag, `${pair[0]} controls ${pair[1]} and starts collapsed`);
    assert.match(html, new RegExp(`id="${pair[1]}"[^>]*hidden`), pair[1]);
  }
  assert.match(html, /id="task-drawer-raw-toggle"[^>]*aria-controls="task-drawer-events"/);
  assert.match(html, /id="task-drawer-events"[^>]*hidden/);
  assert.ok(html.indexOf('src="runtimes.js"') < html.indexOf('src="terminal-dispatch.js"'));
  assert.ok(html.indexOf('src="terminal-dispatch.js"') < html.indexOf('src="app.js"'));
  // One global poller: task-center loads after approvals (the decision owner)
  // and before the runtimes page and app.js.
  assert.ok(html.indexOf('src="task-center.js"') > html.indexOf('src="approvals.js"'));
  assert.ok(html.indexOf('src="task-center.js"') < html.indexOf('src="runtimes.js"'));
  assert.ok(html.indexOf('src="runtimes.js"') < html.indexOf('src="app.js"'));
  assert.equal(html.includes('src="agents.js"'), false, 'the old agents page is gone');
  assert.doesNotMatch(html, /style="/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)/);
});

test('styles place the popovers above toasts, the drawer above them and hide the centre in mini mode', () => {
  const css = read('styles.css');
  for (const needle of [
    '.status-tasks', '.status-item', '.status-badge', '.status-ping',
    '.status-popover', '.pop-head', '.pop-chip', '.pop-confirm',
    '.task-list', '.task-row', '.task-state', '.task-unread',
    '.task-delegated-badge', '.task-child', '.task-depth-2', '.task-drawer-child',
    '.notify-list', '.notify-row', '.notify-ico',
    '.drawer-scrim', '.task-drawer', '.task-drawer-log',
    '.task-drawer-events', '.task-event', '.task-event-kind', '.task-event-text',
    'body.mini #task-popover', 'body.mini #task-drawer',
  ]) {
    assert.ok(css.includes(needle), needle);
  }
  const z = (selector) => {
    const match = new RegExp(selector.replace(/[.#]/g, '\\$&') + '[^{]*\\{[^}]*z-index:\\s*(\\d+)', 's').exec(css);
    return match ? Number(match[1]) : null;
  };
  assert.ok(z('.status-popover') >= 96, 'popovers sit above toasts');
  assert.ok(z('.drawer-scrim') > z('.status-popover'));
  assert.ok(z('.task-drawer') > z('.drawer-scrim'));
  // Mini mode has no statusbar: the centre is hidden with the rest of it.
  assert.match(css, /body\.mini[^{]*#task-popover/);
  assert.match(css, /body\.mini[^{]*#notify-popover/);
  assert.match(css, /body\.mini[^{]*#task-drawer/);
});

test('both locales carry every tasks/notify key and stay symmetric', () => {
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
  const keysUsed = [
    'tasks.label', 'tasks.open', 'tasks.title', 'tasks.list', 'tasks.filters',
    'tasks.summary', 'tasks.filter.all', 'tasks.filter.running', 'tasks.filter.finished',
    'tasks.clearFinished', 'tasks.markAllRead', 'tasks.empty', 'tasks.emptyFiltered',
    'tasks.log', 'tasks.cancel', 'tasks.cancelling', 'tasks.delete', 'tasks.deleteTitle',
    'tasks.deleteRunning', 'tasks.deleteConfirm', 'tasks.deleteBody', 'tasks.clearConfirm',
    'tasks.clearBody', 'tasks.confirmOk', 'tasks.deleted', 'tasks.deleteError',
    'tasks.clearDone', 'tasks.clearPartial', 'tasks.unavailable', 'tasks.cancelled',
    'tasks.cancelError', 'tasks.details', 'tasks.close', 'tasks.ago.now',
    'tasks.events', 'tasks.eventsCount', 'tasks.eventsEmpty', 'tasks.eventsTruncated',
    'tasks.eventsError',
    'tasks.ago.minutes', 'tasks.ago.hours', 'tasks.ago.days',
    'notify.title', 'notify.open', 'notify.list', 'notify.filters', 'notify.unread',
    'notify.allRead', 'notify.filter.all', 'notify.filter.unread', 'notify.filter.approvals',
    'notify.markAllRead', 'notify.task.failed', 'notify.task.timeout', 'notify.task.error',
    'notify.task.interrupted', 'notify.taskBody', 'notify.taskBodyNoExit',
    'notify.approvalTitle', 'notify.approvalBody', 'notify.empty', 'notify.hint',
    'notify.openTasks', 'agents.status.running', 'agents.exit', 'agents.started',
    'agents.finished', 'tab.agents',
    'tasks.delegated', 'tasks.parentRef', 'agents.parentTask', 'agents.rootTask',
    'agents.delegationDepth', 'agents.delegates', 'agents.children',
    'tasks.result.loading', 'tasks.copyProgress', 'tasks.step.toolUnknown',
    'tasks.stepsTruncated',
  ];
  for (const key of keysUsed) {
    assert.equal(sandbox.hasText(key), true, key);
    assert.notEqual(vm.runInContext(`setLang('en'); t(${JSON.stringify(key)})`, sandbox), key, key);
    assert.notEqual(vm.runInContext(`setLang('zh'); t(${JSON.stringify(key)})`, sandbox), key, key);
  }
  assert.equal(vm.runInContext("setLang('zh'); t('tab.agents')", sandbox), '运行时');
  assert.equal(vm.runInContext("setLang('en'); t('tab.agents')", sandbox), 'Runtimes');
  assert.equal(vm.runInContext("setLang('zh'); t('tasks.label')", sandbox), '任务');
  assert.equal(vm.runInContext("setLang('en'); t('tasks.label')", sandbox), 'Tasks');
  // Placeholders the module passes are interpolated, not left as {name}.
  assert.equal(vm.runInContext("setLang('en'); t('tasks.summary', { running: 2, finished: 1 })", sandbox),
    '2 running · 1 finished');
});

test('the badge counts running tasks and the dot counts attention tasks plus approvals', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('run-1', { status: 'running', finishedAt: undefined }),
      task('run-2', { status: 'cancel_requested', finishedAt: undefined }),
      task('done-1'),
      task('fail-1', { status: 'failed', exitCode: 1 }),
    ],
    approvals: [{ id: 'ap-1', method: 'fs.write', host: 'Prod', createdAt: 9000 }],
  });
  await r.tasks.refresh();
  const badge = r.node('task-badge');
  const dot = r.node('notify-dot');
  assert.equal(badge.textContent, '2', 'only running/cancel_requested count as running');
  assert.equal(badge.hidden, false);
  assert.equal(dot.hidden, false, 'a failed task plus a pending approval is unread');
  assert.match(r.node('notify-btn').attrs['aria-label'], /2/);
  assert.equal(r.tasks.unreadCount(), 2);

  // Reading the failure leaves the approval, which is still unread.
  r.tasks.markAllRead();
  assert.equal(r.tasks.unreadTasks().length, 0);
  assert.equal(dot.hidden, false, 'the pending approval still needs a look');
  assert.equal(r.tasks.unreadCount(), 1);
  await r.tasks.refresh();
  assert.equal(r.node('task-badge').textContent, '2', 'reading never changes the running count');
  r.setApprovals([]);
  await r.tasks.refresh();
  assert.equal(r.tasks.unreadCount(), 0, 'a read failure is never unread again');
  assert.equal(dot.hidden, true);
});

test('rows show the resolved host, agent, time and exit code, and only terminal rows offer delete', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-1'),
      task('task-run', { status: 'running', finishedAt: undefined, exitCode: undefined, agent: undefined }),
      task('task-gone', { hostId: 'conn-gone', host: 'legacy.example' }),
      task('task-id-only', { hostId: 'conn-gone', host: '' }),
      // P0.2: a task dispatched to this machine records hostId "local".
      task('task-local', { hostId: 'local', host: 'local' }),
    ],
  });
  await r.tasks.refresh();
  const rows = within(r.node('task-list'), 'task-row');
  assert.equal(rows.length, 5);
  assert.equal(r.node('task-empty').hidden, true);

  const meta = within(rows[0], 'task-meta')[0];
  const metaText = meta.children.map((child) => child.textContent).join(' · ');
  assert.match(metaText, /Prod/);
  assert.match(metaText, /codex/);
  assert.match(metaText, /exit 0/);
  assert.equal(within(rows[1], 'agent-status')[0].textContent, 'Running');
  assert.equal(within(rows[1], 'agent-status')[0]['data-status'], 'running');
  assert.equal(within(rows[1], 'task-meta')[0].textContent.includes('undefined'), false);
  assert.equal(within(rows[2], 'task-meta')[0].textContent.includes('legacy.example'), true,
    'an unknown id keeps the stored host text');
  assert.equal(within(rows[3], 'task-meta')[0].textContent.includes('conn-gone'), true);
  assert.equal(within(rows[4], 'task-meta')[0].textContent.includes('This machine'), true,
    'a local task shows the host name of this machine, not the terminal label or the raw hostId');

  const buttons = (row) => within(row, 'task-actions')[0].children
    .filter((child) => child.tagName === 'BUTTON');
  assert.deepEqual(buttons(rows[0]).map((button) => button.title), ['Log', 'Delete']);
  assert.deepEqual(buttons(rows[1]).map((button) => button.title), ['Log', 'Cancel']);
  // Clicking a row opens the drawer with details and the log as text.
  await rows[0].listeners.click[0]();
  assert.equal(r.tasks._drawerId, 'task-1');
  assert.equal(r.node('task-drawer').hidden, false);
  const metaRows = within(r.node('task-drawer-meta'), 'task-drawer-meta-row')
    .map((row) => row.textContent);
  assert.ok(metaRows.some((text) => /Task IDtask-1/.test(text)));
  assert.ok(metaRows.some((text) => /Target hostProd/.test(text)));
  assert.ok(metaRows.some((text) => /StartedT1000/.test(text)));
  assert.ok(metaRows.some((text) => /FinishedT4000/.test(text)));
  assert.deepEqual(r.logCalls, [['task-1', 65536]]);
  assert.equal(r.node('task-drawer-log').textContent, 'line for task-1');
});

test('a task names the Agent Profile it ran with, in the drawer and on its row', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-camel', { profileId: 'ap-1', profileRevision: 3, profileName: 'Reviewer' }),
      task('task-snake', { profile_id: 'ap-2', profile_revision: 1, profile_name: 'Deploy bot' }),
      task('task-plain'),
      task('task-orphan', { profileId: 'ap-gone' }),
    ],
  });
  await r.tasks.refresh();
  const rows = within(r.node('task-list'), 'task-row');

  // The row badge is optional but the name is what it shows.
  assert.equal(within(rows[0], 'task-profile-badge')[0].textContent, 'Reviewer');
  assert.equal(within(rows[0], 'task-profile-badge')[0].title, 'ap-1');
  assert.equal(within(rows[1], 'task-profile-badge')[0].textContent, 'Deploy bot');
  assert.equal(within(rows[2], 'task-profile-badge').length, 0, 'a plain task keeps no badge');

  const open = async (row) => {
    await row.listeners.click[0]();
    return within(r.node('task-drawer-meta'), 'task-drawer-meta-row').map((item) => item.textContent);
  };

  // The drawer is the mandatory place: `name · rN`, right after the Agent row.
  const camel = await open(rows[0]);
  const agentAt = camel.findIndex((text) => text.startsWith('Agent'));
  assert.equal(camel[agentAt + 1], 'AgentReviewer · r3');
  // snake_case payloads normalize to the same fields.
  const snake = await open(rows[1]);
  assert.ok(snake.includes('AgentDeploy bot · r1'), JSON.stringify(snake));
  // Without a stored name the id is shown, so an orphaned record still says what ran.
  const orphan = await open(rows[3]);
  assert.ok(orphan.includes('Agentap-gone'), JSON.stringify(orphan));
  // A task the backend recorded without a profile has no profile row at all.
  const plain = await open(rows[2]);
  assert.equal(plain.some((text) => /^Agent.+ · r\d+$/.test(text)), false, JSON.stringify(plain));
});

test('delegated child tasks indent by depth with a badge and normalize both field spellings', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('leader', { delegates: ['ap-reviewer'], childSummary: [] }),
      task('child-1', { parentTaskId: 'leader', rootTaskId: 'leader', delegationDepth: 1 }),
      task('child-snake', {
        parent_task_id: 'leader', root_task_id: 'leader', delegation_depth: 2,
        profile_id: 'ap-deploy', profile_name: 'Deploy bot',
      }),
      task('child-parent-only', { parent_task_id: 'leader' }),
      task('plain'),
    ],
  });
  await r.tasks.refresh();
  const rows = within(r.node('task-list'), 'task-row');
  assert.equal(rows.length, 5);

  // Leader and plain tasks stay ordinary rows.
  assert.equal(hasClass(rows[0], 'task-child'), false);
  assert.equal(within(rows[0], 'task-delegated-badge').length, 0);
  assert.equal(hasClass(rows[4], 'task-child'), false);
  assert.equal(within(rows[4], 'task-delegated-badge').length, 0);

  // A depth-1 child carries the child class, the depth class and the badge;
  // its title names the parent, and the profile badge stays intact.
  assert.equal(hasClass(rows[1], 'task-child'), true);
  assert.equal(hasClass(rows[1], 'task-depth-1'), true);
  assert.equal(hasClass(rows[1], 'task-depth-2'), false);
  const badge = within(rows[1], 'task-delegated-badge')[0];
  assert.equal(badge.textContent, 'Delegated');
  assert.equal(badge.title, 'Parent leader');

  // snake_case depth 2 normalizes to the deeper class and the existing
  // snake_case profile fields keep their badge.
  assert.equal(hasClass(rows[2], 'task-child'), true);
  assert.equal(hasClass(rows[2], 'task-depth-2'), true);
  assert.equal(within(rows[2], 'task-profile-badge')[0].textContent, 'Deploy bot');

  // A parent alone (no depth field) still reads as a depth-1 child.
  assert.equal(hasClass(rows[3], 'task-child'), true);
  assert.equal(hasClass(rows[3], 'task-depth-1'), true);
  assert.equal(within(rows[3], 'task-delegated-badge')[0].title, 'Parent leader');

  // Normalized records carry the camelCase fields even from snake_case input.
  const snake = r.tasks.taskById('child-snake');
  assert.equal(snake.parentTaskId, 'leader');
  assert.equal(snake.rootTaskId, 'leader');
  assert.equal(snake.delegationDepth, 2);
  const plain = r.tasks.taskById('plain');
  assert.equal(plain.parentTaskId, null);
  assert.equal(plain.rootTaskId, null);
  assert.equal(plain.delegationDepth, null);
  assert.equal(plain.delegates, null);
  assert.equal(plain.childSummary, null);
});

test('the drawer shows parent, root, depth, delegates and the children summary', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('leader', {
        delegates: ['ap-reviewer', 'ap-deploy', 'ap-gone'],
        childSummary: [
          { id: 'child-1', profileId: 'ap-reviewer', profileName: 'Reviewer', status: 'succeeded', exitCode: 0 },
          { id: 'child-2', profileId: 'ap-deploy', status: 'failed', exitCode: 2 },
          { id: 'child-3', profileName: 'Orphan', status: 'timeout' },
        ],
      }),
      task('child-1', { parentTaskId: 'leader', rootTaskId: 'leader', delegationDepth: 1 }),
      task('child-snake', {
        parent_task_id: 'leader', root_task_id: 'leader', delegation_depth: 2,
        delegates: [],
      }),
    ],
  });
  await r.tasks.refresh();
  const rows = within(r.node('task-list'), 'task-row');
  const open = async (row) => {
    await row.listeners.click[0]();
    return within(r.node('task-drawer-meta'), 'task-drawer-meta-row').map((item) => item.textContent);
  };

  // Leader: delegate ids resolve to the name a child summary kept for the same
  // id and stay bare ids otherwise; the children list shows profile, status
  // and exit code (none when the child has no exit code).
  const leader = await open(rows[0]);
  assert.ok(leader.includes('DelegatesReviewer, ap-deploy, ap-gone'), JSON.stringify(leader));
  assert.ok(leader.some((text) => text.startsWith('Child tasks')), JSON.stringify(leader));
  const children = within(r.node('task-drawer-meta'), 'task-drawer-child').map((item) => item.textContent);
  assert.deepEqual(children, [
    'Reviewer · Succeeded · exit 0',
    'ap-deploy · Failed · exit 2',
    'Orphan · Timed out',
  ]);
  assert.equal(within(r.node('task-drawer-meta'), 'task-drawer-children').length, 1);
  assert.equal(leader.some((text) => text.startsWith('Parent task')), false);
  assert.equal(leader.some((text) => text.startsWith('Delegation depth')), false);

  // A child shows parent, root and depth, and no delegates/children rows.
  const child = await open(rows[1]);
  assert.ok(child.includes('Parent taskleader'), JSON.stringify(child));
  assert.ok(child.includes('Root taskleader'), JSON.stringify(child));
  assert.ok(child.includes('Delegation depth1'), JSON.stringify(child));
  assert.equal(child.some((text) => text.startsWith('Delegates')), false, JSON.stringify(child));
  assert.equal(child.some((text) => text.startsWith('Child tasks')), false, JSON.stringify(child));
  assert.equal(within(r.node('task-drawer-meta'), 'task-drawer-child').length, 0);

  // snake_case fields normalize the same way; an empty delegates array adds no row.
  const snake = await open(rows[2]);
  assert.ok(snake.includes('Parent taskleader'), JSON.stringify(snake));
  assert.ok(snake.includes('Root taskleader'), JSON.stringify(snake));
  assert.ok(snake.includes('Delegation depth2'), JSON.stringify(snake));
  assert.equal(snake.some((text) => text.startsWith('Delegates')), false, JSON.stringify(snake));
});

test('the structured-event timeline polls by seq, appends, and stays text-only', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-e', { status: 'running', finishedAt: null })] });
  let page = 0;
  r.setEvents(async (id, since) => {
    page += 1;
    if (page === 1) {
      return {
        events: [
          { seq: 1, at: 10, kind: 'session', text: 'thread t1' },
          { seq: 2, at: 20, kind: 'message', text: '<img src=x onerror="globalThis.__pwned = 1">' },
        ],
        next: 2,
        truncated: false,
        available: true,
      };
    }
    return {
      events: [{ seq: 3, at: 30, kind: 'tool', text: 'ran ls' }],
      next: 3,
      truncated: true,
      available: true,
    };
  });
  await r.tasks.refresh();
  await r.tasks.openTask('task-e');
  assert.deepEqual(r.eventCalls, [['task-e', null]]);
  // Raw events are collapsed by default behind their toggle; expanding it
  // reveals the same paged, merged-event list.
  const section = r.node('task-drawer-events');
  assert.equal(section.hidden, true, 'raw events start collapsed');
  const rawToggle = r.node('task-drawer-raw-toggle');
  assert.equal(rawToggle.hidden, false);
  assert.equal(rawToggle.getAttribute('aria-expanded'), 'false');
  assert.match(rawToggle.textContent, /2/);
  rawToggle.listeners.click[0]();
  assert.equal(section.hidden, false, 'the toggle expands raw events');
  assert.equal(rawToggle.getAttribute('aria-expanded'), 'true');
  assert.match(rawToggle.textContent, /Hide/);
  const items = within(r.node('task-drawer-event-list'), 'task-event');
  assert.equal(items.length, 2);
  assert.equal(items[1].children.find((child) => hasClass(child, 'task-event-text')).textContent,
    '<img src=x onerror="globalThis.__pwned = 1">');
  assert.equal(r.node('task-drawer-event-list').innerHTML, '', 'events never go through innerHTML');
  assert.equal(r.node('task-drawer-events-empty').hidden, true);

  await r.tasks.loadEvents();
  assert.deepEqual(r.eventCalls[1], ['task-e', 2], 'the next poll resumes after the last seq');
  assert.equal(within(r.node('task-drawer-event-list'), 'task-event').length, 3);
  assert.equal(r.node('task-drawer-events-note').hidden, false, 'a truncated page is announced');

  // A task that predates events.jsonl hides the section instead of showing an
  // empty panel.
  const old = createRenderer({ connections: hosts, tasks: [task('task-old')] });
  old.setEvents(async () => ({ events: [], next: 0, truncated: false, available: false }));
  await old.tasks.refresh();
  await old.tasks.openTask('task-old');
  assert.equal(old.node('task-drawer-events').hidden, true);
});

test('adjacent message deltas read as one row, another kind ends the group', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-delta')] });
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'session', text: 'session started' },
      { seq: 2, at: 20, kind: 'message', text: 'SRS-' },
      { seq: 3, at: 21, kind: 'message', text: 'DELTA-' },
      { seq: 4, at: 22, kind: 'message', text: 'OK' },
      { seq: 5, at: 30, kind: 'tool', text: 'ran ls' },
      { seq: 6, at: 31, kind: 'message', text: 'done' },
    ],
    next: 6,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-delta');
  const items = within(r.node('task-drawer-event-list'), 'task-event');
  // A delta stream is one answer for a reader: the three `message` deltas are
  // one row, and the `tool` row between the groups stays its own row.
  assert.deepEqual(items.map((item) => item['data-kind']), ['session', 'message', 'tool', 'message']);
  assert.deepEqual(
    items.map((item) => item.children.find((child) => hasClass(child, 'task-event-text')).textContent),
    ['session started', 'SRS-DELTA-OK', 'ran ls', 'done'],
  );
  // The count and the paging still speak in events, not in rendered rows.
  assert.match(r.node('task-drawer-events-count').textContent, /6/);
  assert.equal(r.tasks._events.length, 6);
});

test('a finished task drains all event pages before it settles', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-many')] });
  const pages = [
    { events: [{ seq: 1, at: 10, kind: 'message', text: 'one' }], next: 1, truncated: true, available: true },
    { events: [{ seq: 2, at: 20, kind: 'tool', text: 'two' }], next: 2, truncated: true, available: true },
    { events: [{ seq: 3, at: 30, kind: 'result', text: 'three' }], next: 3, truncated: false, available: true },
  ];
  r.setEvents(async (id, since) => pages[Number(since) || 0]);
  await r.tasks.refresh();
  await r.tasks.openTask('task-many');
  assert.deepEqual(r.eventCalls, [['task-many', null], ['task-many', 1], ['task-many', 2]]);
  assert.equal(within(r.node('task-drawer-event-list'), 'task-event').length, 3);
  // Settled only when the backend said nothing was cut off; a `tick()` no
  // longer asks, so the final result stays visible without one page per second.
  assert.equal(r.tasks._eventsSettled, true);
  // The last page had `truncated: false`, and nothing was dropped by the local
  // 400-event window, so the note must not stick from the earlier pages.
  assert.equal(r.node('task-drawer-events-note').hidden, true);
  await r.tasks.loadEvents();
  assert.equal(r.eventCalls.length, 3);
});

test('a backend without the events command hides the timeline; a real read error is inline', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-a')] });
  r.api.agents.events = undefined;
  await r.tasks.refresh();
  await r.tasks.openTask('task-a');
  assert.equal(r.node('task-drawer-events').hidden, true);

  const broken = createRenderer({ connections: hosts, tasks: [task('task-b')] });
  broken.setFailEvents('events.jsonl is unreadable');
  await broken.tasks.refresh();
  await broken.tasks.openTask('task-b');
  assert.equal(broken.node('task-drawer-events').hidden, false);
  assert.equal(broken.node('task-drawer-events-error').hidden, false);
  assert.equal(broken.node('task-drawer-events-error').textContent, 'events.jsonl is unreadable');
});

test('the log is text only, announces truncation, follows the tail and reports failures inline', async () => {
  const hostile = 'prompt\n<img src=x onerror="globalThis.__pwned = 1">\n<script>alert(1)</script>';
  const r = createRenderer({ connections: hosts, tasks: [task('task-x')] });
  r.setLog(async () => ({ text: hostile, truncated: true }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-x');
  const log = r.node('task-drawer-log');
  assert.equal(log.textContent, hostile);
  assert.equal(log.innerHTML, '', 'the log never goes through innerHTML');
  assert.equal(log.children.every((child) => typeof child === 'string'), true);
  assert.equal(r.node('task-drawer-log-truncated').hidden, false);
  assert.equal(r.node('task-drawer-log-empty').hidden, true);
  // Opening reads the log once; expanding the collapsed section refreshes it.
  const opened = r.logCalls.length;
  assert.equal(opened, 1);
  r.tasks.toggleAccordion('log');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.logCalls.length, opened + 1);
  assert.equal(r.logCalls[0][0], 'task-x');
  r.tasks.toggleAccordion('log');

  // A failed read is inline and leaves the drawer usable.
  r.setFailLog('log file unavailable');
  await r.tasks.loadLog();
  assert.equal(r.node('task-drawer-log-error').hidden, false);
  assert.equal(r.node('task-drawer-log-error').textContent, 'log file unavailable');

  // Scroll policy: a paused reader keeps their offset; at the bottom the view
  // follows the new tail.
  r.setFailLog(null);
  r.setLog(async () => ({ text: 'line one', truncated: false }));
  log.scrollHeight = 100;
  log.clientHeight = 20;
  log.scrollTop = 50;
  r.tasks._logAtBottom = false;
  await r.tasks.loadLog();
  assert.equal(log.textContent, 'line one');
  assert.equal(log.scrollTop, 50, 'a paused reader is not moved');

  r.setLog(async () => ({ text: 'line one\nline two', truncated: false }));
  log.scrollHeight = 100;
  log.scrollTop = 80; // 100 - 80 - 20 = 0: at the bottom
  await r.tasks.loadLog();
  assert.equal(log.scrollTop, log.scrollHeight, 'a reader at the bottom follows the tail');
});

test('delete asks twice and only then calls the local delete command', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1'), task('task-2')] });
  await r.tasks.refresh();
  r.tasks.openPopover('tasks');
  assert.equal(r.node('task-popover').hidden, false);

  // First click: an inline confirmation, no IPC yet.
  const rows = within(r.node('task-list'), 'task-row');
  const del = within(rows[0], 'task-actions')[0].children
    .find((child) => child.title === 'Delete');
  await del.listeners.click[0]();
  assert.deepEqual(r.deleteCalls, []);
  assert.equal(r.node('task-confirm').hidden, false);
  assert.match(r.node('task-confirm-q').textContent, /task-1/);
  assert.match(r.node('task-confirm-body').textContent, /Only the local record/);

  // Cancelling the inline block keeps the task.
  r.node('task-confirm-cancel').listeners.click[0]();
  assert.equal(r.node('task-confirm').hidden, true);
  assert.deepEqual(r.deleteCalls, []);

  // Confirm deletes only that task and drops its row.
  del.listeners.click[0]();
  await r.tasks.confirm();
  assert.deepEqual(r.deleteCalls, ['task-1']);
  assert.equal(r.tasks.taskById('task-1'), null);
  assert.equal(within(r.node('task-list'), 'task-row').length, 1);
  assert.match(r.toasts[r.toasts.length - 1].message, /task-1/);
  assert.equal(r.toasts[r.toasts.length - 1].type, 'success');
  // A deleted task forgets its read marker, so a new task reusing the id is new.
  assert.equal(Object.prototype.hasOwnProperty.call(r.tasks.read(), 'task-1'), false);
});

test('a running task cannot be deleted and never reaches the backend', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-run', { status: 'running', finishedAt: undefined })],
  });
  await r.tasks.refresh();
  r.tasks.openPopover('tasks');
  const ok = await r.tasks.deleteTask('task-run');
  assert.equal(ok, false);
  assert.deepEqual(r.deleteCalls, []);
  assert.equal(r.node('task-confirm').hidden, true, 'no confirmation for a refusal');
  assert.equal(r.toasts.length, 1);
  assert.equal(r.toasts[0].type, 'warn');
  assert.match(r.toasts[0].message, /cannot be deleted/i);
});

test('deleting from the drawer uses the shared confirmation instead of the hidden popover', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1')] });
  await r.tasks.refresh();
  await r.tasks.openTask('task-1');
  assert.equal(r.node('task-popover').hidden, true);

  r.setConfirm(false);
  assert.equal(await r.tasks.deleteTask('task-1'), false);
  assert.equal(r.confirmCalls.length, 1);
  assert.match(r.confirmCalls[0].message, /task-1/);
  assert.deepEqual(r.deleteCalls, []);

  r.setConfirm(true);
  assert.equal(await r.tasks.deleteTask('task-1'), true);
  assert.deepEqual(r.deleteCalls, ['task-1']);
  assert.equal(r.node('task-drawer').hidden, true, 'the drawer closes with its task');
});

test('a backend without the delete command reports it instead of a generic error', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1')] });
  await r.tasks.refresh();
  r.setFailDelete('agent_task_delete not found in this backend');
  assert.equal(await r.tasks.deleteConfirmed('task-1'), false);
  assert.equal(r.tasks.taskById('task-1') !== null, true, 'the row stays after a failure');
  assert.equal(r.toasts.length, 1);
  assert.match(r.toasts[0].message, /cannot delete tasks/i);
  assert.equal(r.tasks._deleting, null, 'the in-flight marker is cleared');
});

test('batch clear deletes finished tasks and leaves running ones alone', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('run-1', { status: 'running', finishedAt: undefined }),
      task('done-1'),
      task('fail-1', { status: 'failed', exitCode: 1 }),
      task('cancel-1', { status: 'cancelled', exitCode: null, finishedAt: 5000 }),
    ],
  });
  await r.tasks.refresh();
  r.tasks.openPopover('tasks');
  assert.equal(r.tasks.beginClearFinished(), true);
  assert.match(r.node('task-confirm-q').textContent, /3/);

  await r.tasks.confirm();
  assert.deepEqual(r.deleteCalls.sort(), ['cancel-1', 'done-1', 'fail-1']);
  assert.deepEqual(r.tasks.tasks.map((entry) => entry.id), ['run-1']);
  assert.match(r.toasts[r.toasts.length - 1].message, /3/);

  // Nothing finished left: the button refuses a second clear.
  assert.equal(r.tasks.beginClearFinished(), false);
  assert.equal(r.node('task-clear-finished').disabled, true);
});

test('cancel is offered for a running task, reports the answer in the drawer and refreshes', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-run', { status: 'running', finishedAt: undefined, exitCode: undefined })],
  });
  await r.tasks.refresh();
  await r.tasks.openTask('task-run');
  assert.equal(r.node('task-drawer-cancel').hidden, false);
  assert.equal(r.node('task-drawer-delete').hidden, true, 'a running task offers no delete');

  await r.tasks.cancelTask('task-run');
  assert.deepEqual(r.cancelCalls, ['task-run']);
  assert.equal(r.node('task-drawer-notice').hidden, false);
  assert.match(r.node('task-drawer-notice').textContent, /task-run/);
  // The record still says running until the next poll: a second cancel is
  // refused instead of queueing another request.
  assert.equal(r.tasks._cancelPending.has('task-run'), true);
  await r.tasks.cancelTask('task-run');
  assert.deepEqual(r.cancelCalls, ['task-run']);

  // A task the backend is already stopping offers no second cancel.
  r.setTasks([task('task-run', { status: 'cancel_requested', finishedAt: undefined, exitCode: undefined })]);
  await r.tasks.refresh();
  assert.equal(r.node('task-drawer-cancel').hidden, true);
  const stoppingRow = within(r.node('task-list'), 'task-row')[0];
  const stoppingButtons = within(stoppingRow, 'task-actions')[0].children
    .filter((child) => child.tagName === 'BUTTON').map((button) => button.title);
  assert.deepEqual(stoppingButtons, ['Log'],
    'a restart drops the pending marker, so a cancel_requested row must not offer a dead cancel button');

  // A finished task offers neither action.
  r.setTasks([task('task-run', { status: 'succeeded' })]);
  await r.tasks.refresh();
  assert.equal(r.tasks._cancelPending.has('task-run'), false);
  assert.equal(r.node('task-drawer-cancel').hidden, true);
  assert.equal(r.node('task-drawer-delete').hidden, false);
});

test('a failed cancel is shown inline and the panel keeps the approvals decision', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-run', { status: 'running', finishedAt: undefined })],
  });
  await r.tasks.refresh();
  await r.tasks.openTask('task-run');
  r.setFailCancel('read-only policy refuses cancellation');
  await r.tasks.cancelTask('task-run');
  assert.equal(r.node('task-drawer-notice').hidden, false);
  assert.match(r.node('task-drawer-notice').textContent, /read-only policy refuses cancellation/);
  assert.equal(r.tasks._cancelPending.has('task-run'), false, 'the guard is released');
  // Cancel never decides an approval.
  assert.deepEqual(r.approvalRenders, []);
  assert.equal(r.approvals.open, false);
});

test('notifications list failures and pending approvals, and open the right surface', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('fail-1', { status: 'failed', exitCode: 1 }),
      task('timeout-1', { status: 'timeout', exitCode: null }),
      task('error-1', { status: 'error', exitCode: null }),
      task('interrupt-1', { status: 'interrupted', exitCode: null }),
      task('done-1'),
      task('cancel-1', { status: 'cancelled', exitCode: null }),
    ],
    approvals: [{ id: 'ap-1', method: 'fs.write', host: 'Prod', createdAt: 9000 }],
  });
  await r.tasks.refresh();
  r.tasks.openPopover('notify');
  assert.equal(r.node('notify-popover').hidden, false);

  const rows = within(r.node('notify-list'), 'notify-row');
  assert.equal(rows.length, 5, 'four attention tasks plus one approval');
  assert.equal(rows[0].textContent.includes('fs.write'), true, 'the approval is newest');
  const titles = rows.map((row) => within(row, 'notify-title')[0].textContent);
  assert.equal(titles.some((text) => /failed/.test(text)), true);
  assert.equal(titles.some((text) => /timed out/.test(text)), true);
  assert.equal(titles.some((text) => /errored/.test(text)), true);
  assert.equal(titles.some((text) => /interrupted/.test(text)), true);
  assert.equal(titles.some((text) => /succeeded|Cancelled/.test(text)), false,
    'success and cancellation are history, not notifications');
  assert.equal(rows[0].textContent.includes('undefined'), false);

  // The approval row opens the approvals panel; it never decides anything.
  await rows[0].listeners.click[0]();
  assert.equal(r.node('notify-popover').hidden, true);
  assert.equal(r.approvals.open, true);
  assert.deepEqual(r.approvalRenders, [true]);
  assert.equal(r.tasks._drawerId, null, 'an approval is not a task');

  // A task row opens the task drawer and marks it read.
  const taskRow = rows.find((row) => row.textContent.includes('fail-1'));
  await taskRow.listeners.click[0]();
  assert.equal(r.tasks._drawerId, 'fail-1');
  assert.equal(r.tasks.isRead({ id: 'fail-1', finishedAt: 4000 }), true);
  assert.equal(r.node('notify-dot').hidden, false, 'the pending approval still needs a look');
});

test('notification filters split unread from approvals and mark-all-read clears the dot', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('fail-1', { status: 'failed', exitCode: 1 })],
    approvals: [{ id: 'ap-1', method: 'fs.write', host: 'Prod', createdAt: 9000 }],
  });
  await r.tasks.refresh();
  r.tasks.openPopover('notify');
  const chips = r.node('notify-filters').children;
  assert.equal(chips[0].textContent, 'All 2');
  assert.equal(chips[1].textContent, 'Unread 2');
  assert.equal(chips[2].textContent, 'Approvals 1');

  chips[2].listeners.click[0]();
  assert.equal(within(r.node('notify-list'), 'notify-row').length, 1);
  assert.match(r.node('notify-list').children[0].textContent, /fs\.write/);

  chips[1].listeners.click[0]();
  assert.equal(within(r.node('notify-list'), 'notify-row').length, 2);
  chips[0].listeners.click[0]();

  // Mark all read only clears tasks; the approval stays until it is decided.
  r.node('notify-mark-read').listeners.click[0]();
  assert.equal(r.tasks.unreadTasks().length, 0);
  assert.equal(r.node('notify-dot').hidden, false, 'the approval is still pending');
  assert.equal(r.node('notify-mark-read').disabled, true);
  assert.equal(within(r.node('notify-list'), 'notify-row').length, 2);
});

test('read state is keyed by id and finish time, so a retried task shows up again', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-1', { status: 'failed', exitCode: 1, finishedAt: 4000 })],
  });
  await r.tasks.refresh();
  assert.equal(r.tasks.unreadTasks().length, 1);
  r.tasks.markAllRead();
  const stored = JSON.parse(r.storage.get('srs.taskCenter.read.v1'));
  assert.deepEqual(stored, { 'task-1': 4000 });
  assert.equal(r.tasks.unreadTasks().length, 0);

  // The same task failing again later is a new notification.
  r.setTasks([task('task-1', { status: 'failed', exitCode: 2, finishedAt: 9000 })]);
  await r.tasks.refresh();
  assert.equal(r.tasks.unreadTasks().length, 1);
  assert.equal(r.tasks.isRead({ id: 'task-1', finishedAt: 8000 }), false);

  // A reload keeps the markers.
  const second = createRenderer({
    connections: hosts,
    tasks: [task('task-1', { status: 'failed', exitCode: 1, finishedAt: 4000 })],
    storage: { 'srs.taskCenter.read.v1': JSON.stringify({ 'task-1': 4000 }) },
  });
  await second.tasks.refresh();
  assert.equal(second.tasks.unreadTasks().length, 0);
  assert.equal(second.node('notify-dot').hidden, true);
});

test('the read store keeps the 200 newest markers and drops malformed entries', async () => {
  const tasks = [];
  for (let i = 0; i < 250; i += 1) {
    tasks.push(task('t' + i, { status: 'failed', exitCode: 1, finishedAt: 1000 + i }));
  }
  const r = createRenderer({ connections: hosts, tasks });
  await r.tasks.refresh();
  r.tasks.markAllRead();
  const stored = JSON.parse(r.storage.get('srs.taskCenter.read.v1'));
  assert.equal(Object.keys(stored).length, 200);
  assert.equal(stored.t249, 1249, 'the newest marker is kept');
  assert.equal(stored.t0, undefined, 'the oldest marker is dropped');

  const malformed = createRenderer({
    connections: hosts,
    tasks: [],
    storage: { 'srs.taskCenter.read.v1': '{"a":"nope","b":5}' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(malformed.tasks.read())), { b: 5 });
});

test('an empty or failing list stays usable and never fakes a snapshot', async () => {
  const r = createRenderer({ connections: hosts, tasks: [] });
  await r.tasks.refresh();
  assert.equal(r.node('task-empty').hidden, false);
  assert.equal(r.node('task-list').children.length, 0);
  assert.equal(r.node('task-badge').hidden, true);
  assert.equal(r.tasks.taskSnapshot().length, 0);

  r.setFailTasks('bridge offline');
  await r.tasks.refresh();
  assert.equal(r.node('task-list-error').hidden, false);
  assert.equal(r.node('task-list-error').textContent, 'bridge offline');
  assert.equal(r.node('task-empty').hidden, true);
  assert.equal(r.tasks.taskSnapshot(), null, 'a failed list is never handed over as fresh');
});

test('one 1s poll runs only while the document is visible and the window is not mini', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1')] });
  r.tasks.start();
  assert.equal(r.intervals.length, 1);
  assert.equal(r.intervals[0].ms, 1000);

  r.documentStub.hidden = true;
  const before = r.taskCalls.length;
  await r.tasks.tick();
  assert.equal(r.taskCalls.length, before, 'a hidden document performs no IPC');
  r.documentStub.hidden = false;

  r.bodyClasses.add('mini');
  await r.tasks.tick();
  assert.equal(r.taskCalls.length, before, 'mini mode has no statusbar, so no polling');
  r.bodyClasses.delete('mini');

  await r.tasks.tick();
  assert.equal(r.taskCalls.length, before + 1);
  assert.equal(r.taskCalls[r.taskCalls.length - 1], 50);

  // The tick follows an open drawer's events without a second timer. Its log
  // section starts collapsed, so the full 64 KiB log is not fetched per tick.
  await r.tasks.openTask('task-1');
  const logs = r.logCalls.length;
  await r.tasks.tick();
  assert.equal(r.logCalls.length, logs, 'a collapsed log is not polled every second');
  r.tasks.toggleAccordion('log');
  assert.equal(r.logCalls.length, logs + 1, 'expanding the log fetches the current tail');
  await r.tasks.tick();
  assert.equal(r.logCalls.length, logs + 2, 'an open log is refreshed on each tick');

  r.tasks.stop();
  assert.equal(r.intervals[0].cleared, true);
});

test('a task deleted elsewhere closes its drawer and the entry points share one state', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-1'), task('task-2')] });
  await r.tasks.refresh();
  await r.tasks.openTask('task-1');
  r.setTasks([task('task-2')]);
  await r.tasks.refresh();
  assert.equal(r.node('task-drawer').hidden, true, 'a vanished task cannot stay open');
  assert.equal(r.tasks.taskSnapshot().length, 1);
});

test('the result card prefers the final result event, then the last message, then errors', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [
      task('task-result', {
        status: 'succeeded',
        finishedAt: 4000,
      }),
    ],
  });
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'message', text: 'still working' },
      { seq: 2, at: 20, kind: 'tool', text: 'ran tests', data: { name: 'bash' } },
      { seq: 3, at: 30, kind: 'result', text: 'final answer' },
    ],
    next: 3,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-result');
  const card = r.node('task-drawer-result');
  const resultTitle = () => {
    const children = r.node('task-drawer-result-title').children.filter((c) => c && c.tagName === 'SPAN');
    return children[children.length - 1].textContent;
  };
  assert.equal(resultTitle(), 'Result');
  assert.equal(r.node('task-drawer-status').getAttribute('data-status'), 'succeeded');
  assert.match(r.node('task-drawer-subline').textContent, /Prod@codex/);
  assert.equal(r.node('task-drawer-result-text').textContent, 'final answer');
  assert.equal(r.node('task-drawer-result-text').classList.contains('missing'), false);
  assert.equal(r.node('task-drawer-exit').hidden, false);
  assert.equal(r.node('task-drawer-exit').textContent, 'exit 0');
  assert.equal(r.node('task-drawer-duration').hidden, false);
  assert.equal(r.node('task-drawer-error-line').hidden, true);
  assert.equal(r.node('task-drawer-copy-label').textContent, 'Copy result');
  assert.equal(r.node('task-drawer-copy').disabled, false);
  assert.equal(card.classList.contains('running'), false);
  assert.equal(card.classList.contains('error'), false);
  assert.equal(card.classList.contains('warn'), false);

  // Copy uses the existing clipboard path and reports through the shared toast.
  const copyBtn = r.node('task-drawer-copy');
  await r.tasks.copyResult();
  assert.deepEqual(r.copies, ['final answer']);
  assert.equal(r.toasts[r.toasts.length - 1].message, 'Copied to clipboard');
  assert.equal(r.toasts[r.toasts.length - 1].type, 'success');
  assert.ok(copyBtn.listeners.click.length > 0);

  // Without a result event, the last assistant message (merged deltas) wins.
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'message', text: 'hel' },
      { seq: 2, at: 11, kind: 'message', text: 'lo' },
      { seq: 3, at: 12, kind: 'reasoning', text: 'hidden reasoning' },
    ],
    next: 3,
    truncated: false,
    available: true,
  }));
  await r.tasks.openTask('task-result');
  assert.equal(r.node('task-drawer-result-text').textContent, 'hello');

  // A failure keeps the result prominent and shows the recorded error inline.
  r.setTasks([task('task-result', { status: 'failed', exitCode: 2 })]);
  await r.tasks.refresh();
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'message', text: 'assistant text' },
      { seq: 2, at: 20, kind: 'error', text: 'permission denied' },
      { seq: 3, at: 30, kind: 'result', text: 'could not finish' },
    ],
    next: 3,
    truncated: false,
    available: true,
  }));
  await r.tasks.openTask('task-result');
  assert.equal(resultTitle(), 'Result');
  assert.equal(r.node('task-drawer-result-text').textContent, 'could not finish');
  assert.equal(r.node('task-drawer-error-line').hidden, false);
  assert.equal(r.node('task-drawer-error-line').textContent, 'permission denied');
  assert.equal(r.node('task-drawer-copy-label').textContent, 'Copy error');
  assert.equal(r.node('task-drawer-copy').disabled, false);
  assert.equal(r.node('task-drawer-exit').textContent, 'exit 2');
  assert.equal(card.classList.contains('error'), true);
  await r.tasks.copyResult();
  assert.equal(r.copies[r.copies.length - 1], 'permission denied', 'an error copy prefers the error line');

  // A failed task with no event text falls back to the record error, then to a
  // neutral fallback; it never fakes success.
  r.setTasks([task('task-result', { status: 'failed', exitCode: 1, error: 'meta error' })]);
  await r.tasks.refresh();
  r.setEvents(async () => ({ events: [], next: 0, truncated: false, available: true }));
  await r.tasks.openTask('task-result');
  assert.equal(r.node('task-drawer-error-line').hidden, true);
  assert.ok(r.tasks.resultState(r.tasks.taskById('task-result')).text.includes('meta error'));
});

test('a succeeded task without any result is honest, copy stays disabled and the log is one click away', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-empty-result', { status: 'succeeded', exitCode: 0 })],
  });
  r.setEvents(async () => ({
    events: [{ seq: 1, at: 10, kind: 'session', text: 'started' }],
    next: 1,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-empty-result');
  const card = r.node('task-drawer-result');
  assert.equal(r.node('task-drawer-result-text').textContent,
    'No final result recorded — open the log for details.');
  assert.equal(r.node('task-drawer-result-text').classList.contains('missing'), true);
  assert.equal(card.classList.contains('missing'), true);
  assert.equal(r.node('task-drawer-copy').disabled, true);
  assert.equal(await r.tasks.copyResult(), false);
  assert.equal(r.copies.length, 0, 'nothing is copied when there is no result');

  // "View log" unfolds the log section, focuses the log and follows its tail.
  const log = r.node('task-drawer-log');
  log.scrollHeight = 300;
  log.scrollTop = 0;
  log.focused = false;
  r.node('task-drawer-view-log').listeners.click[0]();
  assert.equal(r.node('task-drawer-log-panel').hidden, false);
  assert.equal(r.node('task-drawer-log-section').classList.contains('open'), true);
  assert.equal(r.node('task-drawer-log-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(log.focused, true);
  assert.equal(log.scrollTop, 300);
  assert.equal(r.tasks._logAtBottom, true);
});

test('a running task shows progress, never a fake result, and cancel_requested says stopping', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-live', { status: 'running', startedAt: 1000 })],
  });
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 20, kind: 'message', text: 'working on it' },
      { seq: 2, at: 21, kind: 'tool', text: 'running tests', data: { name: 'npm' } },
    ],
    next: 2,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-live');
  const card = r.node('task-drawer-result');
  const resultTitle = () => {
    const children = r.node('task-drawer-result-title').children.filter((c) => c && c.tagName === 'SPAN');
    return children[children.length - 1].textContent;
  };
  assert.equal(resultTitle(), 'Progress');
  assert.equal(r.node('task-drawer-result-text').textContent, 'working on it');
  assert.equal(r.node('task-drawer-result-text').classList.contains('missing'), false);
  assert.equal(card.classList.contains('running'), true);
  assert.equal(card.classList.contains('error'), false);
  assert.equal(r.node('task-drawer-copy').disabled, false, 'a recent message remains copyable');

  r.setTasks([task('task-live', { status: 'cancel_requested', startedAt: 1000 })]);
  await r.tasks.refresh();
  assert.equal(r.node('task-drawer-result-text').textContent, 'Stopping…');
  assert.equal(card.classList.contains('running'), true);

  // No recent message: a neutral placeholder, never a fabricated success.
  r.setTasks([task('task-live', { status: 'running', startedAt: 1000 })]);
  await r.tasks.refresh();
  r.setEvents(async () => ({
    events: [{ seq: 1, at: 10, kind: 'reasoning', text: 'thinking' }],
    next: 1,
    truncated: false,
    available: true,
  }));
  await r.tasks.openTask('task-live');
  assert.equal(r.node('task-drawer-result-text').textContent, 'Running…');
  assert.equal(r.node('task-drawer-copy').disabled, true);
});

test('the three detail sections start collapsed with accessible toggles and keep all meta fields', async () => {
  const r = createRenderer({
    connections: hosts,
    tasks: [task('task-acc')],
  });
  await r.tasks.refresh();
  await r.tasks.openTask('task-acc');
  assert.deepEqual(JSON.parse(JSON.stringify(r.tasks._acc)), { process: false, log: false, info: false });
  for (const pair of [
    ['task-drawer-steps-section', 'task-drawer-steps-toggle', 'task-drawer-steps-panel', 'task-drawer-steps-toggle-label'],
    ['task-drawer-log-section', 'task-drawer-log-toggle', 'task-drawer-log-panel', 'task-drawer-log-toggle-label'],
    ['task-drawer-info-section', 'task-drawer-info-toggle', 'task-drawer-meta', 'task-drawer-info-toggle-label'],
  ]) {
    const [sectionId, toggleId, panelId, labelId] = pair;
    assert.equal(r.node(panelId).hidden, true, panelId + ' starts collapsed');
    assert.equal(r.node(sectionId).classList.contains('open'), false);
    assert.equal(r.node(toggleId).getAttribute('aria-expanded'), 'false');
    assert.equal(r.node(labelId).textContent, 'Expand');
  }
  assert.equal(r.node('task-drawer-info-sub').textContent,
    'Task ID, command, host, timing and 9 items');

  // Toggling unfolds the panel, updates aria-expanded and the label, and a
  // second toggle collapses it again.
  r.node('task-drawer-steps-toggle').listeners.click[0]();
  assert.equal(r.node('task-drawer-steps-panel').hidden, false);
  assert.equal(r.node('task-drawer-steps-section').classList.contains('open'), true);
  assert.equal(r.node('task-drawer-steps-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(r.node('task-drawer-steps-toggle-label').textContent, 'Collapse');
  r.node('task-drawer-steps-toggle').listeners.click[0]();
  assert.equal(r.node('task-drawer-steps-panel').hidden, true);
  assert.equal(r.node('task-drawer-steps-toggle-label').textContent, 'Expand');

  r.node('task-drawer-info-toggle').listeners.click[0]();
  assert.equal(r.node('task-drawer-meta').hidden, false);
  const metaRows = within(r.node('task-drawer-meta'), 'task-drawer-meta-row').map((row) => row.textContent);
  for (const needle of [
    'Task IDtask-acc', 'StatusSucceeded', 'Target hostProd', 'Agentcodex',
    'Commandcodex exec /tmp/prompt.md', 'Working directory (optional)/srv/app', 'StartedT1000',
    'FinishedT4000', 'Exit code0',
  ]) {
    assert.ok(metaRows.includes(needle), needle);
  }

  // Reopening resets the sections to collapsed.
  await r.tasks.openTask('task-acc');
  assert.deepEqual(JSON.parse(JSON.stringify(r.tasks._acc)), { process: false, log: false, info: false });
  assert.equal(r.node('task-drawer-meta').hidden, true);
  assert.equal(r.node('task-drawer-info-toggle-label').textContent, 'Expand');
});

test('process steps hide reasoning/usage/raw, merge messages and keep raw events available on demand', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-steps')] });
  r.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'session', text: 'session started' },
      { seq: 2, at: 20, kind: 'reasoning', text: 'secret chain of thought' },
      { seq: 3, at: 21, kind: 'message', text: 'Hel' },
      { seq: 4, at: 22, kind: 'message', text: 'lo' },
      { seq: 5, at: 30, kind: 'tool', text: 'ran npm test', data: { name: 'npm test', status: 'error', exitCode: 1 } },
      { seq: 6, at: 40, kind: 'error', text: 'tests failed' },
      { seq: 7, at: 50, kind: 'result', text: 'final report' },
      { seq: 8, at: 60, kind: 'usage', text: '{"tokens":123}' },
      { seq: 9, at: 70, kind: 'raw', text: 'raw provider payload' },
    ],
    next: 9,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-steps');
  assert.equal(r.node('task-drawer-steps-sub').textContent,
    '4 key steps · 9 events · 1 tool calls');
  const steps = within(r.node('task-drawer-steps'), 'td-step');
  assert.deepEqual(steps.map((step) => step['data-kind']), ['message', 'tool', 'error', 'result']);
  const titles = steps.map((step) => within(step, 'td-step-title')[0].textContent);
  assert.deepEqual(titles, ['Assistant message', 'Tool call · npm test', 'Error', 'Final result']);
  const subs = steps.map((step) => within(step, 'td-step-sub')[0].textContent);
  assert.deepEqual(subs, ['Hello', 'ran npm test', 'tests failed', 'final report']);
  assert.equal(hasClass(within(steps[1], 'td-step-node')[0], 'warn'), true);
  assert.equal(hasClass(within(steps[3], 'td-step-node')[0], 'ok'), true);
  const stepsText = steps.map((step) => step.textContent).join(' ');
  assert.equal(stepsText.includes('secret chain of thought'), false);
  assert.equal(stepsText.includes('tokens'), false);
  assert.equal(stepsText.includes('raw provider payload'), false);

  // Raw events are hidden until requested, then include all kinds without
  // dropping reasoning/usage (adjacent message deltas still group).
  assert.equal(r.node('task-drawer-events').hidden, true);
  assert.equal(r.node('task-drawer-raw-toggle').textContent, 'Show raw events (9)');
  r.node('task-drawer-raw-toggle').listeners.click[0]();
  assert.equal(r.node('task-drawer-events').hidden, false);
  assert.equal(r.node('task-drawer-raw-toggle').textContent, 'Hide raw events (9)');
  const raw = within(r.node('task-drawer-event-list'), 'task-event');
  assert.deepEqual(raw.map((row) => row['data-kind']),
    ['session', 'reasoning', 'message', 'tool', 'error', 'result', 'usage', 'raw']);
  assert.deepEqual(raw.map((row) => row.children.find((c) => hasClass(c, 'task-event-text')).textContent),
    ['session started', 'secret chain of thought', 'Hello', 'ran npm test', 'tests failed',
      'final report', '{"tokens":123}', 'raw provider payload']);
  assert.equal(r.node('task-drawer-events-count').textContent, '9');

  // A failed copy reports inline through the shared toast and stays local.
  r.setClipboardFail('clipboard unavailable');
  const originalFallback = r.tasks.copyTextWithSelection;
  r.tasks.copyTextWithSelection = () => false;
  assert.equal(await r.tasks.copyResult(), false);
  assert.equal(r.toasts[r.toasts.length - 1].message, 'Copy failed — select the text and copy manually');
  assert.equal(r.toasts[r.toasts.length - 1].type, 'error');
  r.tasks.copyTextWithSelection = originalFallback;
});

test('a successful task shows loading instead of missing until its events arrive', async () => {
  const r = createRenderer({ connections: hosts, tasks: [task('task-wait')] });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  r.setEvents(() => gate);
  await r.tasks.refresh();

  // openTask renders the drawer before awaiting the event page: the result
  // card must say "loading", not "no final result".
  const opening = r.tasks.openTask('task-wait');
  assert.equal(r.node('task-drawer-result-text').textContent, 'Loading result…');
  assert.equal(r.node('task-drawer-result-text').classList.contains('missing'), false);
  assert.equal(r.node('task-drawer-result').classList.contains('missing'), false);
  assert.equal(r.node('task-drawer-copy').disabled, true);
  assert.equal(r.node('task-drawer-copy-label').textContent, 'Copy result');
  const pendingState = r.tasks.resultState(r.tasks.taskById('task-wait'));
  assert.equal(pendingState.loading, true);
  assert.equal(pendingState.missing, false);
  assert.equal(pendingState.canCopy, false);

  release({
    events: [{ seq: 1, at: 10, kind: 'result', text: 'real answer' }],
    next: 1,
    truncated: false,
    available: true,
  });
  await opening;
  assert.equal(r.node('task-drawer-result-text').textContent, 'real answer');
  assert.equal(r.node('task-drawer-copy').disabled, false);
  const settledState = r.tasks.resultState(r.tasks.taskById('task-wait'));
  assert.equal(settledState.loading, false);
  assert.equal(settledState.missing, false);
});

test('zero events hide the raw toggle and an events read error stays open without a toggle', async () => {
  const empty = createRenderer({ connections: hosts, tasks: [task('task-zero')] });
  empty.setEvents(async () => ({ events: [], next: 0, truncated: false, available: true }));
  await empty.tasks.refresh();
  await empty.tasks.openTask('task-zero');
  assert.equal(empty.node('task-drawer-raw-toggle').hidden, true,
    'there is no "Show raw events (0)" affordance');
  assert.equal(empty.node('task-drawer-events').hidden, true);
  assert.equal(empty.node('task-drawer-events-error').hidden, true);

  const broken = createRenderer({ connections: hosts, tasks: [task('task-broken')] });
  broken.setFailEvents('events.jsonl is unreadable');
  await broken.tasks.refresh();
  await broken.tasks.openTask('task-broken');
  assert.equal(broken.node('task-drawer-raw-toggle').hidden, true,
    'an error section is forced open, so there is no toggle to flip');
  assert.equal(broken.node('task-drawer-events').hidden, false);
  assert.equal(broken.node('task-drawer-events-error').hidden, false);
  assert.equal(broken.node('task-drawer-events-error').textContent, 'events.jsonl is unreadable');
});

test('copy labels name the actual source for progress, failed results and errors', async () => {
  const live = createRenderer({
    connections: hosts,
    tasks: [task('task-live-copy', { status: 'running', finishedAt: undefined, exitCode: undefined })],
  });
  live.setEvents(async () => ({
    events: [{ seq: 1, at: 10, kind: 'message', text: 'step output' }],
    next: 1,
    truncated: false,
    available: true,
  }));
  await live.tasks.refresh();
  await live.tasks.openTask('task-live-copy');
  assert.equal(live.node('task-drawer-copy-label').textContent, 'Copy current output');
  assert.equal(live.node('task-drawer-copy').disabled, false);
  await live.tasks.copyResult();
  assert.deepEqual(live.copies, ['step output']);

  live.setTasks([task('task-live-copy', { status: 'cancel_requested', startedAt: 1000, finishedAt: undefined })]);
  await live.tasks.refresh();
  assert.equal(live.node('task-drawer-copy-label').textContent, 'Copy current output',
    'cancel_requested copies the latest output, not a result');

  const failed = createRenderer({
    connections: hosts,
    tasks: [task('task-failed-copy', { status: 'failed', exitCode: 1 })],
  });
  failed.setEvents(async () => ({
    events: [
      { seq: 1, at: 10, kind: 'message', text: 'assistant text' },
      { seq: 2, at: 20, kind: 'result', text: 'final report' },
    ],
    next: 2,
    truncated: false,
    available: true,
  }));
  await failed.tasks.refresh();
  await failed.tasks.openTask('task-failed-copy');
  assert.equal(failed.node('task-drawer-copy-label').textContent, 'Copy result',
    'a failed task with only a result has no error to copy');
  assert.equal(failed.node('task-drawer-copy').disabled, false);
  await failed.tasks.copyResult();
  assert.deepEqual(failed.copies, ['final report']);

  // A real error candidate (event or task record) keeps the error label and
  // the error-priority copy content.
  failed.setTasks([task('task-failed-copy', { status: 'failed', exitCode: 1, error: 'meta error' })]);
  await failed.tasks.refresh();
  await failed.tasks.openTask('task-failed-copy');
  assert.equal(failed.node('task-drawer-copy-label').textContent, 'Copy error');
  assert.equal(failed.node('task-drawer-error-line').hidden, false);
  assert.equal(failed.node('task-drawer-error-line').textContent, 'meta error');
  await failed.tasks.copyResult();
  assert.deepEqual(failed.copies, ['final report', 'meta error']);
});

test('process steps report the true total, truncate the list and label unknown tools', async () => {
  const events = [];
  for (let i = 1; i <= 85; i += 1) {
    events.push({
      seq: i,
      at: i,
      kind: 'tool',
      text: 'run ' + i,
      data: { name: i === 85 ? '' : 'tool-' + i },
    });
  }
  const r = createRenderer({ connections: hosts, tasks: [task('task-many-steps')] });
  r.setEvents(async () => ({
    events,
    next: 85,
    truncated: false,
    available: true,
  }));
  await r.tasks.refresh();
  await r.tasks.openTask('task-many-steps');
  assert.equal(r.node('task-drawer-steps-sub').textContent,
    '85 key steps · 85 events · 85 tool calls');
  const steps = within(r.node('task-drawer-steps'), 'td-step');
  assert.equal(steps.length, 80, 'the DOM stays bounded to the newest 80 steps');
  const subs = steps.map((step) => within(step, 'td-step-sub')[0].textContent);
  assert.equal(subs[0], 'run 6', 'truncation keeps the newest steps');
  assert.equal(subs[subs.length - 1], 'run 85');
  const hint = r.node('task-drawer-steps-truncated');
  assert.equal(hint.hidden, false);
  assert.equal(hint.textContent, 'Showing the latest 80 key steps (85 total).');
  const titles = steps.map((step) => within(step, 'td-step-title')[0].textContent);
  assert.equal(titles[titles.length - 1], 'Tool call · Unknown tool');

  // Without truncation the hint stays hidden.
  const small = createRenderer({ connections: hosts, tasks: [task('task-small-steps')] });
  small.setEvents(async () => ({
    events: [{ seq: 1, at: 1, kind: 'tool', text: 'run 1', data: { name: 'npm' } }],
    next: 1,
    truncated: false,
    available: true,
  }));
  await small.tasks.refresh();
  await small.tasks.openTask('task-small-steps');
  assert.equal(small.node('task-drawer-steps-truncated').hidden, true);
  assert.equal(small.node('task-drawer-steps-truncated').textContent, '');
});

test('the task centre never decides an approval and writes only its own read key', () => {
  const source = read('task-center.js');
  assert.doesNotMatch(source, /approvals_decide|approvals\.decide|decide\(/);
  const writes = [...source.matchAll(/innerHTML\s*=\s*([^;]+)/g)].map((match) => match[1].trim());
  assert.ok(writes.length > 0);
  assert.deepEqual([...new Set(writes)], ["''"], 'innerHTML is only used to clear a container');
  assert.doesNotMatch(source, /console\./);
  assert.doesNotMatch(source, /sessionStorage/);
  assert.match(source, /'srs\.taskCenter\.read\.v1'/);
  assert.doesNotMatch(source, /setItem\([^)]*prompt/i);
  assert.match(source, /POLL_MS = 1000/);
  // The popover state and the drawer are the only navigation the module owns.
  assert.match(source, /openTask\(/);
  assert.match(source, /openApprovals\(/);
});
