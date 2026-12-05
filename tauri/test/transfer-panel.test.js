'use strict';
// Focused static/behaviour checks for the transfer-station UI slice. The real
// Tauri commands and drag events are exercised separately by transfer-smoke and
// a Chromium harness; these tests keep the renderer contract from drifting.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');

function classList(initial = []) {
  const classes = new Set(initial);
  return {
    toggle(name, force) {
      const on = force === undefined ? !classes.has(name) : !!force;
      if (on) classes.add(name); else classes.delete(name);
      return on;
    },
    add(name) { classes.add(name); },
    remove(name) { classes.delete(name); },
    contains(name) { return classes.has(name); },
  };
}

function filesSandbox() {
  const button = {
    disabled: true,
    title: '',
    label: { textContent: '' },
    classList: classList(),
    setAttribute() {},
    querySelector(selector) { return selector === 'span' ? this.label : null; },
  };
  const nodes = { '#btn-transfer-add': button };
  const App = {
    state: {
      localActive: true,
      activeId: null,
      sessions: {},
      connections: [],
      cwd: '/C:/Users/test',
      selected: null,
      selectedEntry: null,
    },
    toast() {},
    errMsg: (error) => String((error && error.message) || error || ''),
    setStatus() {},
    setStatusRight() {},
  };
  const rows = [];
  const makeRow = (name, size) => {
    const row = {
      dataset: {
        path: `/C:/Users/test/${name}`,
        kind: 'file',
        name,
        size: String(size),
      },
      classList: classList(),
      querySelector() { return null; },
      closest() { return null; },
    };
    rows.push(row);
    return row;
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    App,
    window: { api: { fs: {}, session: {} } },
    $: (selector) => nodes[selector] || null,
    $all: (selector) => (selector === '#tree .tree-node' ? rows : []),
    el: (tag, attrs = {}, ...children) => ({ tagName: String(tag).toUpperCase(), ...attrs, children }),
    icon: () => ({}),
    t: (key) => key,
    CSS: { escape: (value) => value },
    Map,
    Set,
    Promise,
    JSON,
  };
  sandbox.window.window = sandbox.window;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('remote-path.js'), context, { filename: 'remote-path.js' });
  sandbox.RemotePath = sandbox.window.RemotePath;
  vm.runInContext(read('files.js'), context, { filename: 'files.js' });
  return { files: sandbox.App.files, App, rows, makeRow, button };
}

test('transfer panel is app-level, outside the views, and script order is wired', () => {
  const html = read('index.html');
  assert.ok(html.includes('id="transfer-panel"'));
  assert.ok(html.includes('id="transfer-resizer"'));
  assert.ok(html.includes('id="btn-transfer-toggle"'));
  assert.ok(html.includes('id="btn-transfer-add"'));
  assert.ok(html.includes('id="transfer-file-input"'));
  assert.ok(html.includes('id="transfer-scrim"'));
  assert.ok(html.includes('id="transfer-menu"'));
  assert.ok(html.includes('id="transfer-drag-ghost"'));
  assert.ok(html.includes('id="transfer-drop-label"'));
  assert.ok(html.includes('id="transfer-init-warning"'));
  assert.ok(html.includes('id="transfer-init-fix"'));
  assert.ok(html.indexOf('id="transfer-init-warning"') > html.indexOf('</header>', html.indexOf('id="transfer-panel"')));
  const viewFiles = html.indexOf('id="view-files"');
  const mainEnd = html.indexOf('</main>', viewFiles);
  const panelAt = html.indexOf('id="transfer-panel"');
  assert.ok(panelAt > mainEnd, 'panel must be after the views/main');
  assert.ok(!html.slice(viewFiles, mainEnd).includes('id="transfer-panel"'));
  assert.ok(html.indexOf('id="transfer-resizer"') < panelAt);
  assert.ok(html.indexOf('src="transfer.js"') < html.indexOf('src="app.js"'));
  assert.ok(html.indexOf('src="transfer-drag.js"') < html.indexOf('src="app.js"'));
  assert.ok(html.indexOf('href="transfer.css"') < html.indexOf('src="bridge.js"'));
  assert.doesNotMatch(html, /style="/);
});

test('transfer implementation keeps the safety rails from the requirements', () => {
  const transfer = read('transfer.js');
  const drag = read('transfer-drag.js');
  assert.doesNotMatch(transfer, /deleteAfterSend/);
  assert.match(transfer, /skipInput\.checked = true/);
  assert.match(transfer, /overwriteInput\.disabled = !overwriteAllowed/);
  assert.match(transfer, /transfer-apply-all/);
  assert.match(transfer, /action === 'skip'/);
  assert.match(transfer, /stageFile/);
  assert.match(transfer, /snapshot\.activeDir/);
  assert.match(transfer, /snapshot\.initError/);
  assert.match(transfer, /PLAIN_NOTICE_KEY/);
  assert.match(transfer, /maybeShowPlainNotice/);
  assert.doesNotMatch(transfer, /localStorage\.setItem\([^)]*plainText/);
  assert.match(drag, /elementFromPoint/);
  assert.match(drag, /pointerdown/);
  assert.doesNotMatch(drag, /addEventListener\(['"]dragstart/);
  assert.doesNotMatch(drag, /dataTransfer\./);
});

test('transfer stylesheet keeps the panel, drawer, cards and drop targets', () => {
  const css = read('transfer.css');
  for (const needle of [
    '#transfer-panel',
    '#transfer-panel.collapsed',
    '--transfer-w',
    'body.transfer-drawer #transfer-panel',
    '#transfer-scrim',
    '.transfer-card',
    '.transfer-card.selected',
    '.transfer-progress',
    '.tree-node.multi-selected',
    '.tree-node.transfer-drop-hot',
    '.tree-node.transfer-drop-disabled',
    '#tree-pane.transfer-drop-cwd',
    '.transfer-drop.drag-over',
    '.transfer-drag-ghost',
    '.transfer-drop-label',
    '.transfer-conflict-grid',
    '.transfer-apply-all',
    '.transfer-init-warning',
    '@media (max-width: 1099px)',
  ]) {
    assert.ok(css.includes(needle), needle);
  }
});

test('transfer i18n covers both locales', () => {
  const sandbox = {
    console,
    localStorage: { getItem: () => null, setItem() {} },
    document: { documentElement: { dataset: {}, lang: '' } },
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), context, { filename: 'i18n.js' });
  const keys = [
    'transfer.title',
    'transfer.addLocal',
    'transfer.drop.title',
    'transfer.status.ready',
    'transfer.status.fetching',
    'transfer.status.sending',
    'transfer.conflict.title',
    'transfer.conflict.skip',
    'transfer.conflict.overwrite',
    'transfer.conflict.rename',
    'transfer.conflict.applyAll',
    'transfer.clear.title',
    'transfer.settings.title',
    'transfer.settings.plain',
    'transfer.settings.plainTitle',
    'transfer.settings.fallbackTitle',
    'transfer.settings.fallbackDetail',
    'transfer.settings.degradedTitle',
    'transfer.settings.degradedDetail',
    'transfer.settings.fix',
    'transfer.target.offline',
    'transfer.add.selected',
    'transfer.batch.done',
    'err.EQUOTA',
    'err.EBUSY',
  ];
  for (const key of keys) {
    assert.equal(context.hasText(key), true, key);
  }
  const zh = vm.runInContext("setLang('zh'); t('transfer.title')", context);
  const en = vm.runInContext("setLang('en'); t('transfer.title')", context);
  assert.notEqual(zh, en);
  assert.equal(vm.runInContext("t('transfer.conflict.skip')", context), 'Skip this file');
});

test('file multi-select supports ctrl, shift, single and drag groups', () => {
  const { files, makeRow, button } = filesSandbox();
  const names = (entries) => Array.from(entries, (entry) => entry.name);
  makeRow('one.txt', 10);
  makeRow('two.txt', 20);
  makeRow('three.txt', 30);
  files._treeTargetId = 'local';
  files.clearTransferSelection();
  files.multiClick({ path: '/C:/Users/test/one.txt', type: 'file' }, { ctrl: true });
  files.multiClick({ path: '/C:/Users/test/two.txt', type: 'file' }, { ctrl: true });
  assert.deepEqual(names(files.selectedEntries()), ['one.txt', 'two.txt']);
  assert.equal(button.disabled, false);
  assert.equal(button.label.textContent, 'transfer.add.selectedCount');

  files.multiClick({ path: '/C:/Users/test/three.txt', type: 'file' }, { shift: true });
  assert.deepEqual(names(files.selectedEntries()), ['one.txt', 'two.txt', 'three.txt']);

  const group = files.entriesForDrag({
    dataset: { path: '/C:/Users/test/two.txt', kind: 'file', name: 'two.txt', size: '20' },
  });
  assert.equal(group.kind, 'file');
  assert.deepEqual(names(group.entries), ['one.txt', 'two.txt', 'three.txt']);

  const single = files.entriesForDrag({
    dataset: { path: '/C:/Users/test/missing.txt', kind: 'file', name: 'missing.txt', size: '1' },
  });
  assert.deepEqual(names(single.entries), ['missing.txt']);

  files.setSingleTransferSelection({ path: '/C:/Users/test/three.txt', type: 'file' });
  assert.deepEqual(names(files.selectedEntries()), ['three.txt']);
  files.clearTransferSelection();
  assert.equal(files.selectedEntries().length, 0);
  assert.equal(button.disabled, true);
});

test('bridge exposes transfer commands and the event listener adapter', async () => {
  const invoked = [];
  const listeners = [];
  let callback = null;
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
      if (command === 'plugin:event|listen') return Promise.resolve(7);
      if (command === 'transfer_subscribe') {
        assert.ok(args.channel);
        return Promise.resolve();
      }
      return Promise.resolve({});
    },
    transformCallback(handler) {
      callback = handler;
      return 3;
    },
    unregisterCallback() {},
  };
  sandbox.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  const context = vm.createContext(sandbox);
  vm.runInContext(read('bridge.js'), context, { filename: 'bridge.js' });
  const transfer = sandbox.window.api.transfer;
  for (const name of [
    'snapshot', 'subscribe', 'settingsGet', 'settingsSet', 'addRemote',
    'addLocalNative', 'addLocalVirtual', 'stageFile', 'stageAbort',
    'planSend', 'executeSend', 'cancelJob', 'cancelBatch', 'retryFetch',
    'removeEntry', 'clear',
  ]) {
    assert.equal(typeof transfer[name], 'function', name);
  }
  const plain = (value) => JSON.parse(JSON.stringify(value));
  await transfer.snapshot();
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['transfer_snapshot', {}]);
  await transfer.addRemote('A', ['/a.txt']);
  assert.deepEqual(plain(invoked[invoked.length - 1]), ['transfer_add_remote', { connectionId: 'A', paths: ['/a.txt'] }]);
  const unlisten = sandbox.window.api.on('tauri://drag-enter', (payload) => listeners.push(payload));
  assert.equal(typeof unlisten, 'function');
  await Promise.resolve();
  assert.ok(invoked.some(([command]) => command === 'plugin:event|listen'));
  callback({ event: 'tauri://drag-enter', id: 1, payload: { paths: ['C:\\a.txt'] } });
  assert.deepEqual(listeners, [{ paths: ['C:\\a.txt'] }]);
});