'use strict';
// Focused renderer unit tests for Phase 1 + Phase 2 AI troubleshooting copilot:
// markup/script wiring, ZH/EN i18n symmetry, allowImages:false markdown safety,
// context capsules, ai_generate_forward draft prefill (never auto-starts),
// read-only computeLineDiff, and safe terminal insert stripping CR/LF.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');
const read = (name) => fs.readFileSync(path.join(SRC, name), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

function createEl(tag = 'div', id = '') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const node = {
    tagName: String(tag).toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    title: '',
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
    dataset: {},
    children: [],
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : !!force;
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    append: (...items) => {
      for (const item of items) {
        if (item == null || item === false) continue;
        node.children.push(typeof item === 'string' ? { textContent: item } : item);
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    remove: () => {},
  };
  return node;
}

function loadAiHarness({ openFile = null, editorValue = '', forwards = [], activeId = 'conn-1' } = {}) {
  const nodes = new Map();
  const ensure = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, createEl('div', sel.replace(/^#/, '')));
    return nodes.get(sel);
  };
  const editorNode = ensure('#editor-text');
  editorNode.value = editorValue;
  const redactNode = ensure('#ai-redact');
  redactNode.checked = true;

  const calls = { diagnose: [], generateForward: [], openForm: [], toasts: [] };
  const windowObj = {
    api: {
      ai: {
        saveProvider: async (input) => ({ ...input, hasApiKey: true }),
        setHostPolicy: async (_id, policy) => policy,
        checkCommandRisk: async () => ({ level: 'safe', reasons: [] }),
        cancel: async () => true,
        diagnose: async (request, onEvent) => {
          calls.diagnose.push(plain(request));
          onEvent({ kind: 'delta', text: 'looks fine' });
          onEvent({ kind: 'done', redactedCount: 0 });
          return { requestId: request.requestId, cancel: async () => true };
        },
        generateForward: async (input) => {
          calls.generateForward.push(plain(input));
          return {
            type: 'local',
            bindHost: '127.0.0.1',
            bindPort: 15432,
            destHost: '10.0.0.9',
            destPort: 5432,
            label: 'pg-dev',
          };
        },
      },
      settings: { get: async (_k, d) => d, set: async () => {} },
    },
    AppMarkdown: { render: (text) => String(text) },
  };

  const App = {
    state: { activeId, openFile, forwards },
    ports: { openForm: (prefill) => calls.openForm.push(plain(prefill)) },
    toast: (msg, opts) => calls.toasts.push({ msg, opts }),
    errMsg: (e) => String((e && e.message) || e || ''),
  };

  const sandbox = {
    window: windowObj,
    App,
    console,
    Date,
    Math,
    Uint16Array,
    Uint8Array,
    Array,
    String,
    Object,
    JSON,
    $: ensure,
    t: (key, params) => {
      if (!params) return key;
      return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), key);
    },
    el: (tag, attrs = {}, ...children) => {
      const node = createEl(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach((c) => node.classList.add(c));
        else if (k === 'onclick') node.onclick = v;
        else if (k in node) node[k] = v;
        else node.setAttribute(k, v);
      }
      node.append(...children);
      return node;
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('ai.js'), sandbox, { filename: 'ai.js' });
  App.ai.init();
  return { App, ai: App.ai, nodes, ensure, calls };
}

test('index.html wires AI stylesheet, drawer, context capsules, context menu and script order', () => {
  const html = read('index.html');
  for (const id of [
    'btn-ai-toggle',
    'ai-drawer',
    'ai-ctx-file',
    'ai-ctx-forwards',
    'ai-draft-forward',
    'terminal-context-menu',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in index.html`);
  }
  assert.ok(html.includes('href="ai.css"'), 'missing ai.css stylesheet link');
  const aiScript = html.indexOf('<script src="ai.js"></script>');
  const appScript = html.indexOf('<script src="app.js"></script>');
  assert.ok(aiScript > 0 && appScript > aiScript, 'ai.js must load before app.js');
});

test('i18n covers every ai.* key symmetrically in zh and en', () => {
  const sandbox = { window: {}, localStorage: { getItem: () => null, setItem: () => {} } };
  vm.createContext(sandbox);
  const src = read('i18n.js');
  const zhKeys = new Set([...src.slice(0, src.indexOf('en: {')).matchAll(/'(ai\.[^']+)'\s*:/g)].map((m) => m[1]));
  const enKeys = new Set([...src.slice(src.indexOf('en: {')).matchAll(/'(ai\.[^']+)'\s*:/g)].map((m) => m[1]));
  assert.ok(zhKeys.size >= 20, 'expected ai.* keys in zh locale');
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort());
});

test('AppMarkdown strips images when allowImages is false', () => {
  const sandbox = { window: {}, console, URL, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(read('markdown.js'), sandbox, { filename: 'markdown.js' });
  const md = 'Hello ![beacon](https://example.invalid/p.png) **world**';
  const safe = sandbox.window.AppMarkdown.render(md, { allowImages: false });
  assert.ok(!/<img\b/i.test(safe), 'expected <img> stripped when allowImages=false');
  assert.ok(safe.includes('world'));
});

test('context capsules disable when absent and attach active forwards + open file when toggled', async () => {
  const empty = loadAiHarness();
  assert.equal(empty.ensure('#ai-ctx-file').disabled, true);
  assert.equal(empty.ensure('#ai-ctx-forwards').disabled, true);

  const loaded = loadAiHarness({
    openFile: '/etc/nginx/nginx.conf',
    editorValue: 'worker_processes auto;',
    forwards: [
      { id: 'f1', type: 'local', bindHost: '127.0.0.1', bindPort: 8080, destHost: '127.0.0.1', destPort: 80, status: 'active' },
      { id: 'f2', type: 'remote', bindHost: '0.0.0.0', bindPort: 9000, destHost: '127.0.0.1', destPort: 9000, status: 'disconnected' },
    ],
  });
  assert.equal(loaded.ensure('#ai-ctx-file').disabled, false);
  assert.equal(loaded.ensure('#ai-ctx-forwards').disabled, false);

  loaded.ai.includeFile = true;
  loaded.ai.includeForwards = true;
  await loaded.ai.diagnose({ question: 'Why 502?', terminalExcerpt: null });

  assert.equal(loaded.calls.diagnose.length, 1);
  const req = loaded.calls.diagnose[0];
  assert.equal(req.filePath, '/etc/nginx/nginx.conf');
  assert.equal(req.fileContent, 'worker_processes auto;');
  assert.ok(req.forwardsSummary.includes('-L 127.0.0.1:8080 -> 127.0.0.1:80 (active)'));
  assert.ok(!req.forwardsSummary.includes('9000'), 'stopped forwards must not be included');
  assert.equal(req.redact, true);
});

test('generateForwardDraft renders a draft card and only prefills modal form on click', async () => {
  const h = loadAiHarness();
  await h.ai.generateForwardDraft();
  assert.equal(h.calls.generateForward.length, 0);
  assert.equal(h.calls.toasts.length, 1);

  h.ensure('#ai-input').value = 'forward remote 5432 to local 15432';
  await h.ai.generateForwardDraft();
  assert.equal(h.calls.generateForward.length, 1);
  assert.equal(h.calls.generateForward[0].request, 'forward remote 5432 to local 15432');
  assert.equal(h.calls.openForm.length, 0, 'must never auto-open or auto-start a forward');

  const draftMsg = h.ai.getMessages().find((m) => m.role === 'draft');
  assert.ok(draftMsg && draftMsg.draft);
  const card = h.ai.renderDraftCard(draftMsg);
  const actionsWrap = card.children.find((c) => c.classList && c.classList.contains('ai-draft-actions'));
  const applyBtn = actionsWrap.children[0];
  applyBtn.onclick();
  assert.equal(h.calls.openForm.length, 1);
  assert.equal(h.calls.openForm[0].bindPort, 15432);
  assert.equal(h.calls.openForm[0].destPort, 5432);
});

test('in-memory conversation history isolates hosts and passes prior turns only', async () => {
  const h = loadAiHarness({ activeId: 'host-a' });
  await h.ai.diagnose({ question: 'q1 on A', terminalExcerpt: null });
  assert.equal(h.calls.diagnose[0].history.length, 0);

  await h.ai.diagnose({ question: 'q2 on A', terminalExcerpt: null });
  assert.equal(h.calls.diagnose[1].history.length, 2);
  assert.equal(h.calls.diagnose[1].history[0].content, 'q1 on A');

  h.App.state.activeId = 'host-b';
  assert.equal(h.ai.getMessages().length, 0);
  await h.ai.diagnose({ question: 'q1 on B', terminalExcerpt: null });
  assert.equal(h.calls.diagnose[2].history.length, 0);

  h.ai.clearHistory();
  assert.equal(h.ai.getMessages().length, 0);
  h.App.state.activeId = 'host-a';
  assert.equal(h.ai.getMessages().length, 4);
});

test('multi-provider selection and creation switch form values cleanly', () => {
  const h = loadAiHarness();
  h.ai.providers = [
    { id: 'p1', displayName: 'Local Ollama', baseUrl: 'localhost:11434/v1', model: 'qwen2.5-coder:7b' },
    { id: 'p2', displayName: 'Cloud API', baseUrl: 'api.example.invalid/v1', model: 'gpt-4o-mini' },
  ];
  h.ai.selectProvider('p2');
  assert.equal(h.ai.providerId, 'p2');
  assert.equal(h.ensure('#ai-model').value, 'gpt-4o-mini');
  h.ai.newProvider();
  assert.ok(h.ai.providerId.startsWith('provider-'));
  assert.equal(h.ensure('#ai-model').value, '');
});

test('computeLineDiff marks line numbers and foldDiffRows collapses unchanged context', () => {
  const { ai } = loadAiHarness();
  const same = plain(ai.computeLineDiff('a\nb', 'a\nb'));
  assert.deepEqual(same, [
    { kind: 'ctx', line: 'a', oldLine: 1, newLine: 1 },
    { kind: 'ctx', line: 'b', oldLine: 2, newLine: 2 },
  ]);

  const diff = plain(ai.computeLineDiff('port 22\nPermitRootLogin yes', 'port 2222\nPermitRootLogin no'));
  assert.ok(diff.some((r) => r.kind === 'del' && r.line === 'port 22' && r.oldLine === 1 && r.newLine === null));
  assert.ok(diff.some((r) => r.kind === 'add' && r.line === 'port 2222' && r.oldLine === null && r.newLine === 1));

  const longBefore = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n');
  const longAfter = longBefore.replace('line-10', 'line-10-mod');
  const folded = plain(ai.foldDiffRows(ai.computeLineDiff(longBefore, longAfter), 2));
  assert.ok(folded.some((r) => r.kind === 'fold' && r.count > 0), 'expected unchanged context folded');
  assert.ok(folded.some((r) => r.kind === 'add' && r.line === 'line-10-mod'));
});

test('previewRedact button is wired and index.html exposes it cleanly', () => {
  const html = read('index.html');
  assert.ok(html.includes('id="ai-preview-redact"'), 'missing #ai-preview-redact in index.html');
  const { ai } = loadAiHarness();
  assert.equal(typeof ai.previewRedact, 'function');
});

test('terminal insertSafe strips CR/LF and never uses inline .style. in terminal.js', () => {
  const src = read('terminal.js');
  assert.ok(!/\.style\./.test(src), 'terminal.js must remain CSP-safe with no .style. access');
  assert.ok(/insertSafe\(/.test(src), 'missing insertSafe helper in terminal.js');
  assert.ok(/replace\(\/\[\\r\\n\]\+\/g/.test(src), 'insertSafe must strip CR/LF newlines');
});

test('ports.js openForm accepts AI draft prefill without auto-submitting', () => {
  const src = read('ports.js');
  assert.ok(/openForm\(prefill\)/.test(src), 'openForm must accept prefill parameter');
  assert.ok(/selectType\(tp\)/.test(src), 'openForm prefill must switch forward type');
  assert.ok(/prefill\.bindPort/.test(src) && /prefill\.destPort/.test(src), 'openForm must apply draft ports');
});
