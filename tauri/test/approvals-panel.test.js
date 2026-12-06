'use strict';
// M1b-4b renderer checks for the in-app approvals bar: the real approvals.js
// runs in a vm context against a minimal DOM shim, driven through its own
// tick/render/decide entry points. No backend, no network, no timers.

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

const TEXTS = {
  'approvals.title': 'Agent approvals',
  'approvals.pending': '{count} task(s) waiting for your decision',
  'approvals.review': 'Review',
  'approvals.hide': 'Hide',
  'approvals.approve': 'Approve',
  'approvals.deny': 'Deny',
  'approvals.approveFailed': 'Approval failed',
  'approvals.denyFailed': 'Denial failed',
  'approvals.error': 'Could not read approvals: {message}',
  'approvals.retry': 'Retry',
  'approvals.dest': 'dest {dest}',
  'approvals.cwd': 'cwd {path}',
  'approvals.ttl': 'ttl {seconds}s',
  'approvals.request': 'request {id}',
  'approvals.createdAt': 'created {time}',
  'approvals.noHost': 'Unknown host',
  'approvals.display': 'Request details',
  'approvals.displayTruncated': 'Preview truncated: the first {limit} characters are shown; the full text stays in the pending approval file.',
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

function createRenderer(initialItems = []) {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, createNode(id));
    return nodes.get(id);
  };
  for (const id of [
    'approvals-bar', 'approvals-label', 'approvals-count', 'approvals-hint',
    'approvals-retry', 'approvals-toggle', 'approvals-panel', 'approvals-list',
  ]) node(id);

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

  const state = { items: initialItems.map((item) => ({ ...item })) };
  const calls = [];
  const toasts = [];
  const api = {
    approvals: {
      list: async () => state.items.map((item) => ({ ...item })),
      decide: async (id, allow, reason) => {
        calls.push([id, allow, reason]);
        state.items = state.items.filter((item) => item.id !== id);
      },
    },
  };
  const App = {
    errMsg: (error) => String((error && error.message) || error || ''),
    errFrom: (error) => ({
      code: (error && error.code) || null,
      message: String((error && error.message) || error || ''),
    }),
    toast: (message, options) => { toasts.push([message, options]); },
  };

  const t = (key, params) => {
    const template = TEXTS[key] || key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
    ));
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
    document: documentStub,
    App,
    api,
    t,
    fmtTime: (ms) => 'T' + ms,
    $: (selector) => documentStub.querySelector(selector),
    el: makeEl,
    icon: () => createNode(),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('approvals.js'), sandbox, { filename: 'approvals.js' });
  return {
    approvals: sandbox.App.approvals,
    App,
    api,
    calls,
    toasts,
    node,
    state,
    created,
    documentListeners,
  };
}

const pending = (id, createdAt, extra = {}) => ({
  id,
  method: 'ssh.exec',
  requestId: 'srs-12',
  hostId: 'conn-prod',
  host: 'Prod',
  command: 'rm -rf /tmp/x',
  cwd: '/srv/app',
  dest: 'db:5432',
  ttlSec: 600,
  createdAt,
  ...extra,
});

test('approvals entry lives in the main view and the script order is wired', () => {
  const html = read('index.html');
  for (const id of [
    'approvals-bar', 'approvals-label', 'approvals-count', 'approvals-hint',
    'approvals-retry', 'approvals-toggle', 'approvals-panel', 'approvals-list',
  ]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  const mainAt = html.indexOf('<main id="main">');
  const barAt = html.indexOf('id="approvals-bar"');
  const welcomeAt = html.indexOf('id="welcome"');
  assert.ok(barAt > mainAt, 'the bar is inside the main view');
  assert.ok(barAt < welcomeAt, 'the bar sits above the welcome/workspace content');
  assert.ok(html.indexOf('src="approvals.js"') > html.indexOf('src="ui.js"'));
  assert.ok(html.indexOf('src="approvals.js"') > html.indexOf('src="i18n.js"'));
  assert.ok(html.indexOf('src="approvals.js"') < html.indexOf('src="app.js"'));
  assert.doesNotMatch(html, /style="/);
  // No keyboard shortcut may decide a request: only click handlers exist.
  const source = read('approvals.js');
  assert.match(source, /POLL_MS = 1000/);
  assert.match(source, /setInterval\(/);
  assert.match(source, /visibilitychange/);
  assert.doesNotMatch(source, /console\./);
  assert.doesNotMatch(source, /localStorage\./);
  assert.doesNotMatch(source, /sessionStorage\./);
});

test('styles keep the bar, panel, scrolling command and error state', () => {
  const css = read('styles.css');
  for (const needle of [
    '.approvals-bar',
    '.approvals-bar[hidden]',
    '.approvals-bar[data-state="error"]',
    '.approvals-count',
    '.approvals-hint',
    '.approvals-panel',
    '.approvals-panel[hidden]',
    '.approval-row',
    '.approval-command',
    '.approval-meta',
    '.approval-row-error',
    '.approval-actions',
  ]) {
    assert.ok(css.includes(needle), needle);
  }
  assert.match(css, /\.approval-command[^}]*overflow-x:\s*auto/s);
});

test('both locales cover the approvals strings', () => {
  const sandbox = {
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: { documentElement: { dataset: {}, lang: '' } },
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  const keys = Object.keys(TEXTS).filter((key) => key !== 'approvals.approveFailed' && key !== 'approvals.denyFailed');
  for (const key of keys) assert.equal(context.hasText(key), true, key);
  assert.equal(context.hasText('approvals.approveFailed'), true);
  assert.equal(context.hasText('approvals.denyFailed'), true);
  const zh = vm.runInContext("setLang('zh'); t('approvals.title')", context);
  const en = vm.runInContext("setLang('en'); t('approvals.title')", context);
  assert.equal(zh, 'Agent 审批');
  assert.equal(en, 'Agent approvals');
});

test('pending approvals render in the bar, with full command and details', async () => {
  const r = createRenderer([
    pending('apr-100-1', 1000, { id: 'apr-100-1', dest: null }),
    pending('apr-200-1', 2000, { id: 'apr-200-1' }),
  ]);
  await r.approvals.tick();

  const bar = r.node('approvals-bar');
  assert.equal(bar.hidden, false);
  assert.equal(bar.dataset.state, 'pending');
  assert.equal(r.node('approvals-count').textContent, '2');
  assert.equal(r.node('approvals-count').hidden, false);
  assert.equal(r.node('approvals-toggle').hidden, false);
  assert.equal(r.node('approvals-retry').hidden, true);
  // The list does not pop open by itself.
  assert.equal(r.node('approvals-panel').hidden, true);
  assert.equal(r.approvals.open, false);

  r.node('approvals-toggle').listeners.click[0]();
  assert.equal(r.node('approvals-panel').hidden, false);
  const rows = within(r.node('approvals-list'), 'approval-row');
  assert.equal(rows.length, 2);

  const first = rows[0];
  assert.equal(within(first, 'approval-method')[0].textContent, 'ssh.exec');
  assert.equal(within(first, 'approval-host')[0].textContent, 'Prod');
  assert.equal(within(first, 'approval-request')[0].textContent, 'request srs-12');
  const command = within(first, 'approval-command')[0];
  assert.equal(command.textContent, 'rm -rf /tmp/x');
  assert.equal(command.title, 'rm -rf /tmp/x');
  const meta = within(first, 'approval-meta')[0].textContent;
  assert.match(meta, /cwd \/srv\/app/);
  assert.match(meta, /ttl 600s/);
  assert.match(within(first, 'approval-time')[0].textContent, /created T1000/);
  assert.equal(within(first, 'approval-approve')[0].disabled, false);
  assert.equal(within(first, 'approval-deny')[0].disabled, false);
  // Nothing is decided without an explicit click.
  assert.deepEqual(r.calls, []);
});

// M1b-5a: the bridge writes an agent prompt preview into `display`, because an
// agent.run command only names the prompt file.
test('a request with display shows the prompt preview as text with its line breaks', async () => {
  const display = 'Remote agent `codex` on Prod\ncwd: /srv/app\nmodel: gpt-5\nprompt (18 bytes):\nreview the diff';
  const r = createRenderer([pending('apr-1-1', 1000, {
    method: 'agent.run',
    command: 'SRS_AGENT_PROMPT_FILE=/tmp/p.md codex exec /tmp/p.md',
    display,
  })]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const row = within(r.node('approvals-list'), 'approval-row')[0];

  // The decision still shows method/host/command/cwd/dest/ttl.
  assert.equal(within(row, 'approval-method')[0].textContent, 'agent.run');
  assert.equal(within(row, 'approval-host')[0].textContent, 'Prod');
  assert.equal(within(row, 'approval-command')[0].textContent, 'SRS_AGENT_PROMPT_FILE=/tmp/p.md codex exec /tmp/p.md');
  // The meta line still carries cwd/dest/ttl (the preview label is its own
  // block, so every meta block on the row is joined here).
  const meta = within(row, 'approval-meta').map((node) => node.textContent).join(' | ');
  assert.match(meta, /cwd \/srv\/app/);
  assert.match(meta, /dest db:5432/);
  assert.match(meta, /ttl 600s/);

  // The preview is one text node with the exact display text (newlines kept),
  // labelled instead of being mistaken for the command.
  const block = within(row, 'approval-display');
  assert.equal(block.length, 1);
  assert.equal(within(block[0], 'approval-meta')[0].textContent, 'Request details');
  const preview = within(block[0], 'approval-display-text');
  assert.equal(preview.length, 1);
  assert.equal(preview[0].textContent, display);
  // Only the text node the shim created: no element was built from it.
  assert.deepEqual(preview[0].children, [display]);
  assert.equal(preview[0].innerHTML, '');
  // A short display is not announced as truncated.
  assert.equal(
    within(row, 'approval-meta-item').some((node) => node.textContent.startsWith('Preview truncated')),
    false,
  );

  // Approve/Deny are untouched by the extra text.
  await within(row, 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls, [['apr-1-1', true, null]]);
  assert.equal(r.node('approvals-bar').hidden, true);
});

test('display text is inert: markup stays text and never becomes nodes', async () => {
  const hostile = 'prompt:\n<img src=x onerror="globalThis.__pwned = 1">\n<script>alert(1)</script>';
  const r = createRenderer([pending('apr-3-1', 3000, { display: hostile })]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const row = within(r.node('approvals-list'), 'approval-row')[0];
  const preview = within(row, 'approval-display-text')[0];
  assert.equal(preview.textContent, hostile);
  // The shim keeps appended strings in `children`: only text, never elements.
  assert.equal(preview.children.every((child) => typeof child === 'string'), true,
    'no element may be built from the display text');
  assert.equal(preview.innerHTML, '', 'innerHTML is never used for the display text');
  assert.equal(r.node('approvals-list').innerHTML, '');
});

test('a display past 4000 characters is truncated with an explicit notice', async () => {
  const long = 'x'.repeat(4100);
  const r = createRenderer([pending('apr-4-1', 4000, { display: long })]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const row = within(r.node('approvals-list'), 'approval-row')[0];
  const preview = within(row, 'approval-display-text')[0];
  assert.equal(preview.textContent, long.slice(0, 4000));
  const note = within(row, 'approval-meta-item').find((node) => node.textContent.startsWith('Preview truncated'));
  assert.ok(note, 'a truncated preview must say so');
  assert.match(note.textContent, /4000/);
  // The dropped tail never reaches the DOM.
  assert.equal(row.textContent.includes(long), false);
  assert.equal(within(row, 'approval-approve')[0].disabled, false);
});

test('truncation counts characters, so a multi-byte preview is never split', async () => {
  const wide = '😀'.repeat(4001);
  const r = createRenderer([pending('apr-6-1', 6000, { display: wide })]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const row = within(r.node('approvals-list'), 'approval-row')[0];
  const preview = within(row, 'approval-display-text')[0];
  assert.equal(Array.from(preview.textContent).length, 4000);
  assert.equal(preview.textContent.endsWith('😀'), true, 'a surrogate pair must not be cut in half');
});

test('a request without a usable display keeps the command-only row', async () => {
  const r = createRenderer([
    pending('apr-5-1', 5000),
    // A malformed document must not render "undefined" or a number.
    pending('apr-5-2', 5001, { display: 42 }),
  ]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  const rows = within(r.node('approvals-list'), 'approval-row');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(within(row, 'approval-display').length, 0);
    assert.equal(within(row, 'approval-command').length, 1);
    assert.equal(within(row, 'approval-command')[0].textContent, 'rm -rf /tmp/x');
    assert.equal(row.textContent.includes('undefined'), false);
  }
});

test('Approve and Deny call approvalsDecide and drop the row', async () => {
  const r = createRenderer([
    pending('apr-1-1', 1000),
    pending('apr-2-1', 2000, { host: 'Staging' }),
  ]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();

  let rows = within(r.node('approvals-list'), 'approval-row');
  await within(rows[0], 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls, [['apr-1-1', true, null]]);
  rows = within(r.node('approvals-list'), 'approval-row');
  assert.equal(rows.length, 1);
  assert.equal(within(rows[0], 'approval-host')[0].textContent, 'Staging');

  await within(rows[0], 'approval-deny')[0].listeners.click[0]();
  assert.deepEqual(r.calls, [['apr-1-1', true, null], ['apr-2-1', false, null]]);
  // The bridge deletes the pending file; the UI hides itself once the list is
  // empty and never writes a decision on its own.
  assert.equal(r.node('approvals-bar').hidden, true);
  assert.equal(r.node('approvals-panel').hidden, true);
  assert.equal(r.approvals.open, false);
});

test('an answered request stays hidden until the bridge removes it', async () => {
  const r = createRenderer([pending('apr-1-1', 1000)]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  // The bridge removes the pending file on its own poll; until then it keeps
  // listing the request, which must not resurrect the answered row.
  r.api.approvals.decide = async (id, allow, reason) => { r.calls.push([id, allow, reason]); };
  const rows = within(r.node('approvals-list'), 'approval-row');
  await within(rows[0], 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls, [['apr-1-1', true, null]]);
  assert.equal(r.node('approvals-bar').hidden, true);
  await r.approvals.tick();
  assert.equal(r.node('approvals-bar').hidden, true);
  assert.equal(r.node('approvals-list').children.length, 0);

  r.state.items = [];
  await r.approvals.tick();
  assert.equal(r.approvals.decided.size, 0);
});

test('an empty pending list keeps the bar hidden', async () => {
  const r = createRenderer([]);
  await r.approvals.tick();
  assert.equal(r.node('approvals-bar').hidden, true);
  assert.equal(r.node('approvals-panel').hidden, true);
  assert.equal(r.node('approvals-toggle').hidden, true);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(r.toasts, []);
});

test('a list failure shows a retryable inline error without repeated toasts', async () => {
  const r = createRenderer([]);
  let failList = true;
  r.api.approvals.list = async () => {
    if (failList) throw new Error('approval store unavailable');
    return r.state.items.map((item) => ({ ...item }));
  };
  await r.approvals.tick();

  const bar = r.node('approvals-bar');
  assert.equal(bar.hidden, false);
  assert.equal(bar.dataset.state, 'error');
  assert.match(r.node('approvals-hint').textContent, /Could not read approvals: approval store unavailable/);
  assert.equal(r.node('approvals-retry').hidden, false);
  assert.equal(r.node('approvals-toggle').hidden, true);
  // Polling failures stay inline; they never toast once a second.
  assert.deepEqual(r.toasts, []);
  // A second failing poll changes nothing visible.
  await r.approvals.tick();
  assert.equal(bar.dataset.state, 'error');
  assert.deepEqual(r.toasts, []);

  r.state.items = [pending('apr-9-1', 9000)];
  failList = false;
  await r.node('approvals-retry').listeners.click[0]();
  assert.equal(bar.dataset.state, 'pending');
  assert.equal(bar.hidden, false);
  assert.equal(r.node('approvals-retry').hidden, true);
  assert.equal(r.node('approvals-toggle').hidden, false);
  assert.equal(r.node('approvals-count').textContent, '1');
  assert.match(r.node('approvals-hint').textContent, /1 task\(s\)/);
});

test('a failed decision keeps the row and can be retried', async () => {
  const r = createRenderer([pending('apr-1-1', 1000)]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();

  let attempts = 0;
  r.api.approvals.decide = async (id, allow, reason) => {
    attempts += 1;
    if (attempts === 1) throw new Error('bridge busy');
    r.calls.push([id, allow, reason]);
    r.state.items = [];
  };

  let rows = within(r.node('approvals-list'), 'approval-row');
  const approve = within(rows[0], 'approval-approve')[0];
  await approve.listeners.click[0]();
  rows = within(r.node('approvals-list'), 'approval-row');
  assert.equal(rows.length, 1);
  assert.equal(within(rows[0], 'approval-row-error')[0].textContent, 'bridge busy');
  assert.equal(within(rows[0], 'approval-approve')[0].disabled, false);
  assert.equal(r.toasts.length, 1);
  assert.equal(r.toasts[0][1].title, 'Approval failed');

  await within(rows[0], 'approval-approve')[0].listeners.click[0]();
  assert.deepEqual(r.calls, [['apr-1-1', true, null]]);
  assert.equal(within(r.node('approvals-list'), 'approval-row').length, 0);
  assert.equal(r.node('approvals-bar').hidden, true);
});

test('Escape only closes the list and never decides', async () => {
  const r = createRenderer([pending('apr-1-1', 1000)]);
  await r.approvals.tick();
  r.node('approvals-toggle').listeners.click[0]();
  assert.equal(r.node('approvals-panel').hidden, false);
  const keydown = r.documentListeners.keydown[0];
  assert.equal(typeof keydown, 'function');
  keydown({ key: 'Escape' });
  assert.equal(r.node('approvals-panel').hidden, true);
  assert.deepEqual(r.calls, []);
  // Still pending and still listed once reopened.
  assert.equal(r.node('approvals-bar').hidden, false);
});

test('bridge exposes the two approval commands', async () => {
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
  const context = vm.createContext(sandbox);
  vm.runInContext(read('bridge.js'), context, { filename: 'bridge.js' });
  const approvalsApi = sandbox.window.api.approvals;
  assert.equal(typeof approvalsApi.list, 'function');
  assert.equal(typeof approvalsApi.decide, 'function');

  const plain = (value) => JSON.parse(JSON.stringify(value));
  await approvalsApi.list();
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['approvals_list', {}]);
  await approvalsApi.decide('apr-1-1', true);
  assert.deepEqual(plain(invoked[invoked.length - 1]), [
    'approvals_decide',
    { id: 'apr-1-1', allow: true, reason: null },
  ]);
  await approvalsApi.decide('apr-2-1', false, 'not now');
  assert.deepEqual(plain(invoked[invoked.length - 1]), [
    'approvals_decide',
    { id: 'apr-2-1', allow: false, reason: 'not now' },
  ]);
});