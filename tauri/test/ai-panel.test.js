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

function loadAiHarness({ openFile = null, editorValue = '', forwards = [], activeId = 'conn-1', riskLevel = 'safe', translate = null } = {}) {
  const nodes = new Map();
  const ensure = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, createEl('div', sel.replace(/^#/, '')));
    return nodes.get(sel);
  };
  const editorNode = ensure('#editor');
  editorNode.value = editorValue;
  const openFileState = typeof openFile === 'string'
    ? { __target: activeId, path: openFile, content: editorValue, binary: false, markdown: false }
    : openFile;
  const redactNode = ensure('#ai-redact');
  redactNode.checked = true;

  const calls = { diagnose: [], generateForward: [], openForm: [], toasts: [], insertSafe: [], copied: [] };
  const windowObj = {
    api: {
      ai: {
        saveProvider: async (input) => ({ ...input, hasApiKey: true }),
        setHostPolicy: async (_id, policy) => policy,
        checkCommandRisk: async () => ({ level: riskLevel, reasons: [] }),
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
    state: { activeId, openFile: openFileState, forwards },
    ports: { openForm: (prefill) => calls.openForm.push(plain(prefill)) },
    terminal: {
      insertSafe: (text) => {
        const clean = String(text).replace(/[\r\n]+/g, ' ').trim();
        calls.insertSafe.push({ raw: String(text), clean });
        return true;
      },
    },
    files: {
      writeClipboard: async (text) => { calls.copied.push(String(text)); return true; },
    },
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
    t: translate || ((key, params) => {
      if (!params) return key;
      return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), key);
    }),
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
  return { App, ai: App.ai, nodes, ensure, calls, windowObj };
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

// ---------------- Redesign regression tests (Phase 3) ----------------

function hexLum(hex) {
  const h = hex.replace('#', '');
  const ch = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function contrastRatio(a, b) {
  const l1 = hexLum(a);
  const l2 = hexLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function loadRealI18n() {
  const sandbox = {
    window: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { lang: '' }, querySelectorAll: () => [] },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('i18n.js'), sandbox, { filename: 'i18n.js' });
  return sandbox.window;
}

test('Decision A: drawer defaults to 480px and supports compact/narrow layout without horizontal overflow', () => {
  const css = read('ai.css');
  const layoutMatch = css.match(/\.ai-drawer\s*\{([^}]*position:\s*relative[^}]*)\}/);
  assert.ok(layoutMatch, 'missing .ai-drawer layout rule');
  const body = layoutMatch[1];
  assert.ok(/width:\s*480px\b/.test(body), 'drawer default width must be 480px');
  assert.ok(/flex:\s*0 1 480px\b/.test(body), 'drawer flex basis must be 480px and allowed to shrink');
  const minW = body.match(/min-width:\s*(\d+)px/);
  assert.ok(minW && Number(minW[1]) <= 340, 'min-width must stay <= 340px');
  assert.ok(/\.ai-drawer\.compact\b/.test(css), 'expected explicit .ai-drawer.compact narrow-state rules');
  assert.ok(/@container\s*\(max-width:\s*390px\)/.test(css), 'expected narrow container-query rules');
  assert.ok(/flex-wrap:\s*wrap/.test(css), 'bars and action rows must wrap rather than overflow');
});

test('ai.css never references undefined/bogus global tokens and component rules have no hardcoded colors', () => {
  const css = read('ai.css');
  const globalCss = read('styles.css');
  const defined = new Set([...(globalCss + '\n' + css).matchAll(/(--[A-Za-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const refs = [...css.matchAll(/var\(\s*(--[A-Za-z0-9-]+)/g)].map((m) => m[1]);
  assert.ok(refs.length > 50, 'expected semantic var() references in ai.css');
  const missing = [...new Set(refs.filter((v) => !defined.has(v)))];
  assert.deepEqual(missing, [], `ai.css references undefined CSS variables: ${missing.join(', ')}`);
  for (const bad of ['--text', '--muted', '--panel', '--bg']) {
    assert.ok(!refs.includes(bad), `ai.css must not reference bogus token ${bad}`);
  }

  const endMark = css.indexOf('/* @ai-tokens-end */');
  assert.ok(endMark > 0, 'missing @ai-tokens-end marker');
  const componentCss = css.slice(endMark);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(componentCss), 'component rules must not contain hex colors');
  assert.ok(!/\brgba?\s*\(/.test(componentCss), 'component rules must not contain rgb()/rgba() colors');

  const stripped = componentCss.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rawRule of stripped.split('}')) {
    const brace = rawRule.lastIndexOf('{');
    if (brace < 0) continue;
    const selectorPart = rawRule.slice(0, brace);
    // Ignore @container prelude text before the inner selector.
    const innerSelectors = selectorPart.split('@container').pop().replace(/\([^)]*\)/g, ' ').split(',');
    for (const sel of innerSelectors) {
      if (sel.includes('.md-code')) {
        assert.ok(sel.includes('.ai-drawer'), `.md-code selector not scoped to drawer: ${sel.trim()}`);
      }
    }
  }
  assert.ok(css.includes('.ai-drawer .md-code'), 'drawer-scoped .md-code rules required');
});

test('all 4 theme token palettes meet WCAG AA >= 4.5 contrast for every component text/background pair', () => {
  const css = read('ai.css');
  const tokenSection = css.slice(css.indexOf('/* @ai-tokens-start */'), css.indexOf('/* @ai-tokens-end */'));
  const pairs = [
    ['text-primary', ['bg-canvas', 'bg-surface', 'bg-elevated', 'bg-subtle', 'bg-hover', 'bg-user', 'btn-secondary-bg', 'btn-secondary-hover']],
    ['text-secondary', ['bg-canvas', 'bg-surface', 'bg-elevated', 'bg-subtle', 'bg-input', 'bg-user', 'btn-secondary-bg']],
    ['accent-fg', ['accent-bg', 'accent-bg-hover']],
    ['accent-text', ['bg-canvas', 'bg-surface', 'bg-elevated', 'bg-subtle', 'bg-user', 'accent-soft', 'accent-soft-hover', 'inline-code-bg']],
    ['btn-secondary-fg', ['btn-secondary-bg', 'btn-secondary-hover']],
    ['btn-danger-fg', ['btn-danger-bg']],
    ['btn-danger-soft-fg', ['btn-danger-soft-bg']],
    ['code-fg', ['code-bg', 'code-header-bg', 'code-foot-bg', 'code-hover-bg']],
    ['code-muted', ['code-bg', 'code-header-bg', 'code-foot-bg', 'code-gutter-bg', 'code-hover-bg']],
    ['code-btn-disabled-fg', ['code-btn-disabled-bg']],
    ['inline-code-fg', ['inline-code-bg']],
    ['diff-add-fg', ['diff-add-bg']],
    ['diff-del-fg', ['diff-del-bg']],
    ['diff-fold-fg', ['diff-fold-bg']],
    ['success-fg', ['success-bg']],
    ['warning-fg', ['warning-bg']],
    ['danger-fg', ['danger-bg']],
    ['info-fg', ['info-bg']],
  ];
  let minRatio = 99;
  for (const theme of ['midnight', 'daylight', 'phosphor', 'nebula']) {
    const re = new RegExp(`html\\[data-theme="${theme}"\\]\\s*\\.ai-drawer\\s*\\{([^}]+)\\}`);
    const m = tokenSection.match(re);
    assert.ok(m, `missing token block for theme ${theme}`);
    const tokens = Object.fromEntries([...m[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((x) => [x[1].slice(2), x[2].trim()]));
    for (const [fg, bgs] of pairs) {
      assert.ok(tokens[fg] && tokens[fg].startsWith('#'), `${theme} missing fg token ${fg}`);
      for (const bg of bgs) {
        assert.ok(tokens[bg] && tokens[bg].startsWith('#'), `${theme} missing bg token ${bg}`);
        const ratio = contrastRatio(tokens[fg], tokens[bg]);
        minRatio = Math.min(minRatio, ratio);
        assert.ok(ratio >= 4.5, `${theme}: --${fg} (${tokens[fg]}) on --${bg} (${tokens[bg]}) = ${ratio.toFixed(2)} < 4.5`);
      }
    }
  }
  assert.ok(minRatio >= 4.5);
});

test('index.html AI drawer keeps unique contract IDs, CSP-safe markup and valid sprite icons', () => {
  const html = read('index.html');
  assert.doesNotMatch(html, /style="/);
  assert.doesNotMatch(read('ai.js'), /\.style\./);
  const ids = [
    'ai-drawer', 'ai-clear-chat', 'ai-settings-btn', 'ai-close', 'ai-provider-select',
    'ai-host-policy', 'ai-settings', 'ai-provider-new', 'ai-provider-name', 'ai-base-url',
    'ai-model', 'ai-api-key', 'ai-test-provider', 'ai-delete-provider', 'ai-save-provider',
    'ai-messages', 'ai-ctx-file', 'ai-ctx-forwards', 'ai-draft-forward', 'ai-input',
    'ai-redact', 'ai-preview-redact', 'ai-stop', 'ai-send',
  ];
  for (const id of ids) {
    const count = html.split(`id="${id}"`).length - 1;
    assert.equal(count, 1, `expected exactly one #${id}, got ${count}`);
  }
  const start = html.indexOf('id="ai-drawer"');
  const end = html.indexOf('id="terminal-context-menu"');
  const drawerHtml = html.slice(start, end);
  const symbols = new Set([...html.matchAll(/<symbol\s+id="([^"]+)"/g)].map((m) => m[1]));
  for (const m of drawerHtml.matchAll(/<use\s+href="#([^"]+)"/g)) {
    assert.ok(symbols.has(m[1]), `unknown SVG sprite symbol #${m[1]} in AI drawer`);
  }
});

test('Decision B/C i18n strings: confirm-and-insert wording and high-risk manual-only hints in zh/en', () => {
  const i18n = loadRealI18n();
  i18n.setLang('zh');
  assert.equal(i18n.t('ai.insertSafe'), '确认并填入终端');
  assert.ok(i18n.t('ai.riskHigh.hint').includes('禁用填入终端'));
  assert.ok(i18n.t('ai.riskHigh.hint').includes('复制'));
  i18n.setLang('en');
  assert.match(i18n.t('ai.insertSafe'), /confirm.*insert/i);
  assert.match(i18n.t('ai.riskHigh.hint'), /insert.*disabled|inserting.*disabled/i);
});

// Minimal DOM tree for testing enhanceCodeBlocks() without a browser.
function makeFakeNode(tag = 'div', cls = '') {
  const classes = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentNode: null,
    disabled: false,
    hidden: false,
    title: '',
    dataset: {},
    onclick: null,
    ariaDisabled: undefined,
    _ownText: '',
    classList: {
      add: (...ns) => ns.forEach((n) => classes.add(n)),
      remove: (...ns) => ns.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle: (n, force) => {
        const next = force === undefined ? !classes.has(n) : !!force;
        if (next) classes.add(n); else classes.delete(n);
        return next;
      },
    },
    setAttribute(k, v) { if (k === 'aria-disabled') node.ariaDisabled = String(v); },
    get textContent() {
      return node.children.length ? node.children.map((c) => c.textContent).join('') : node._ownText;
    },
    set textContent(v) { node.children = []; node._ownText = String(v); },
    append(...items) {
      for (const it of items) {
        if (it == null || it === false) continue;
        const child = typeof it === 'string'
          ? { tagName: '#TEXT', textContent: it, children: [], parentNode: null }
          : it;
        if (child.parentNode && child.parentNode.children) {
          child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
        }
        child.parentNode = node;
        node.children.push(child);
      }
      node._ownText = '';
    },
    insertBefore(newNode, refNode) {
      if (newNode.parentNode && newNode.parentNode.children) {
        newNode.parentNode.children = newNode.parentNode.children.filter((c) => c !== newNode);
      }
      newNode.parentNode = node;
      const idx = refNode ? node.children.indexOf(refNode) : -1;
      if (idx < 0) node.children.push(newNode);
      else node.children.splice(idx, 0, newNode);
    },
    remove() {
      if (node.parentNode && node.parentNode.children) {
        node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
      }
      node.parentNode = null;
    },
  };
  return node;
}

function matchSimpleSelector(node, compound) {
  if (!node || !node.tagName || node.tagName === '#TEXT') return false;
  const m = compound.match(/^([a-zA-Z0-9-]*)((?:\.[a-zA-Z0-9_-]+)*)$/);
  if (!m) return false;
  if (m[1] && node.tagName !== m[1].toUpperCase()) return false;
  const cls = (m[2] || '').split('.').filter(Boolean);
  return cls.every((c) => node.classList.contains(c));
}

function queryAllIn(root, selector, includeSelf = false) {
  const parts = selector.trim().split(/\s+/);
  const out = [];
  const visit = (n, isSelf) => {
    if (!isSelf || includeSelf) {
      if (matchSimpleSelector(n, parts[parts.length - 1])) {
        let anc = n.parentNode;
        let ok = true;
        for (let p = parts.length - 2; p >= 0; p -= 1) {
          while (anc && !matchSimpleSelector(anc, parts[p])) anc = anc.parentNode;
          if (!anc) { ok = false; break; }
          anc = anc.parentNode;
        }
        if (ok && !out.includes(n)) out.push(n);
      }
    }
    for (const c of (n.children || [])) if (c.tagName && c.tagName !== '#TEXT') visit(c, false);
  };
  visit(root, true);
  return out;
}

function textOf(node) {
  if (!node) return '';
  if (node.children && node.children.length) return node.children.map((c) => textOf(c)).join('');
  return String(node.textContent || '');
}

function attachFakeQuery(root) {
  root.querySelector = (sel) => queryAllIn(root, sel, false)[0] || null;
  root.querySelectorAll = (sel) => queryAllIn(root, sel, false);
  for (const c of root.children || []) {
    if (c.tagName && c.tagName !== '#TEXT') attachFakeQuery(c);
  }
  return root;
}

function buildCodeCard(commandText, { mermaid = false } = {}) {
  const block = makeFakeNode('div', mermaid ? 'md-code md-mermaid' : 'md-code');
  const head = makeFakeNode('div', 'md-code-head');
  head.append(makeFakeNode('span', 'md-code-lang'));
  head.children[0].textContent = 'bash';
  const copyBtn = makeFakeNode('button', 'md-code-copy');
  const copyLabel = makeFakeNode('span');
  copyLabel.textContent = '';
  copyBtn.append(copyLabel);
  head.append(copyBtn);
  const pre = makeFakeNode('pre');
  const code = makeFakeNode('code');
  code.textContent = commandText;
  pre.append(code);
  block.append(head);
  block.append(pre);
  attachFakeQuery(block);
  // Delegate text-bearing leaf lookup helper for assertions.
  block.allNodes = () => {
    const list = [];
    const walk = (n) => { list.push(n); for (const c of n.children || []) if (c.tagName && c.tagName !== '#TEXT') walk(c); };
    walk(block);
    return list;
  };
  return block;
}

test('Decision B: safe/warning code blocks label primary action "确认并填入终端" and only insert safely (no Enter)', async () => {
  const zhI18n = loadRealI18n();
  zhI18n.setLang('zh');
  for (const riskLevel of ['safe', 'warning']) {
    const h = loadAiHarness({ riskLevel });
    const block = buildCodeCard('systemctl status nginx\nss -lntp');
    h.ensure('#ai-messages').querySelectorAll = (sel) => (sel === '.md-code' ? [block] : []);
    await h.ai.enhanceCodeBlocks();

    const buttons = block.allNodes().filter((n) => n.tagName === 'BUTTON');
    const insertBtn = buttons.find((b) => b.classList.contains('ai-insert-btn') && !b.classList.contains('ai-diff-btn'));
    assert.ok(insertBtn, 'insert button rendered');
    assert.equal(textOf(insertBtn), 'ai.insertSafe');
    assert.equal(zhI18n.t('ai.insertSafe'), '确认并填入终端');
    assert.equal(insertBtn.disabled, false);
    assert.ok(!block.classList.contains('ai-code-danger'));

    // Header order: badge before copy button; copy button has localized text.
    const head = block.querySelector('.md-code-head');
    const copyIdx = head.children.indexOf(block.querySelector('.md-code-copy'));
    const badge = block.allNodes().find((n) => n.classList.contains('ai-risk-badge'));
    assert.ok(badge, 'risk badge rendered in header');
    assert.ok(head.children.indexOf(badge) < copyIdx, 'risk badge sits next to language before copy button');
    assert.equal(textOf(block.querySelector('.md-code-copy')), 'ai.copy');
    assert.ok(block.allNodes().some((n) => n.classList.contains('ai-code-gutter') && textOf(n) === '1\n2'));

    insertBtn.onclick();
    assert.equal(h.calls.insertSafe.length, 1);
    assert.equal(h.calls.insertSafe[0].clean, 'systemctl status nginx ss -lntp');
    assert.ok(!/[\r\n]/.test(h.calls.insertSafe[0].clean), 'insertSafe payload must not carry newlines/Enter');
  }
});

test('Decision C: high-risk commands disable terminal insert (even on direct handler call) and allow copy only', async () => {
  const h = loadAiHarness({ riskLevel: 'high', openFile: '/etc/nginx/nginx.conf', editorValue: 'a' });
  const cmd = 'rm -rf /tmp/important';
  const block = buildCodeCard(cmd);
  h.ensure('#ai-messages').querySelectorAll = (sel) => (sel === '.md-code' ? [block] : []);
  await h.ai.enhanceCodeBlocks();

  assert.equal(block.classList.contains('ai-code-danger'), true);
  assert.ok(block.allNodes().some((n) => n.classList.contains('ai-risk-high') && n.classList.contains('ai-risk-badge')));
  assert.ok(block.allNodes().some((n) => n.classList.contains('ai-risk-banner')), 'visible high-risk banner required');

  const insertBtn = block.allNodes().find((n) => n.tagName === 'BUTTON' && n.classList.contains('ai-insert-btn'));
  assert.ok(insertBtn, 'insert button present but disabled');
  assert.equal(insertBtn.disabled, true);
  assert.equal(insertBtn.getAttribute('aria-disabled'), 'true');
  const result = insertBtn.onclick();
  assert.equal(result, false);
  assert.equal(h.calls.insertSafe.length, 0, 'high-risk click must never call insertSafe');

  // No diff/apply write path on high-risk command; copy remains the manual path.
  assert.ok(!block.allNodes().some((n) => n.classList.contains('ai-diff-btn')));
  const copyBtn = block.querySelector('.md-code-copy');
  await copyBtn.onclick();
  assert.deepEqual(h.calls.copied, [cmd]);
  assert.ok(h.calls.toasts.some((t) => t.msg === 'ai.copied'));

  // Re-rendering messages and re-enhancing must not duplicate or re-enable controls.
  await h.ai.enhanceCodeBlocks();
  const inserts = block.allNodes().filter((n) => n.tagName === 'BUTTON' && n.classList.contains('ai-insert-btn'));
  assert.equal(inserts.length, 1);
});

test('enhanceCodeBlocks skips mermaid source blocks for terminal insertion and preserves read-only diff preview', async () => {
  const h = loadAiHarness({
    riskLevel: 'safe',
    openFile: '/etc/nginx/nginx.conf',
    editorValue: 'port 22\nPermitRootLogin yes',
  });
  const mermaidBlock = buildCodeCard('graph TD; A-->B;', { mermaid: true });
  const diffBlock = buildCodeCard('port 2222\nPermitRootLogin no');
  h.ensure('#ai-messages').querySelectorAll = (sel) => (sel === '.md-code' ? [mermaidBlock, diffBlock] : []);
  await h.ai.enhanceCodeBlocks();

  assert.ok(!mermaidBlock.allNodes().some((n) => n.classList.contains('ai-insert-btn')), 'mermaid source must not get terminal insert');
  await mermaidBlock.querySelector('.md-code-copy').onclick();
  assert.deepEqual(h.calls.copied, ['graph TD; A-->B;']);

  const diffBtn = diffBlock.allNodes().find((n) => n.classList.contains('ai-diff-btn'));
  assert.ok(diffBtn, 'diff button available for non-high-risk code when a file is open');
  diffBtn.onclick();
  const panel = diffBlock.allNodes().find((n) => n.classList.contains('ai-diff-view'));
  assert.ok(panel, 'diff panel opens inside code card');
  assert.ok(panel.children.length > 0);
  const lines = queryAllIn(panel, '.ai-diff-line');
  assert.ok(lines.some((l) => l.classList.contains('ai-diff-add')));
  assert.ok(lines.some((l) => l.classList.contains('ai-diff-del')));
  assert.equal(h.calls.insertSafe.length, 0, 'previewing diff never touches terminal');
});

// ---------------- Follow-up fixes regression tests ----------------

function buildEnhancedCard({ high = true, withDiff = false } = {}) {
  const block = makeFakeNode('div', high ? 'md-code ai-code-danger' : 'md-code');
  block.dataset = { aiEnhanced: '1', aiRisk: high ? 'high' : 'safe' };
  const head = makeFakeNode('div', 'md-code-head');
  const lang = makeFakeNode('span', 'md-code-lang');
  lang.textContent = 'bash';
  const badge = makeFakeNode('span', `ai-risk-badge ${high ? 'ai-risk-high' : 'ai-risk-safe'}`);
  badge.textContent = 'risk-badge';
  const copyBtn = makeFakeNode('button', 'md-code-copy');
  const copyLabel = makeFakeNode('span');
  copyLabel.textContent = 'copy-label';
  copyBtn.append(copyLabel);
  head.append(lang, badge, copyBtn);

  const pre = makeFakeNode('pre');
  const code = makeFakeNode('code');
  code.textContent = 'ls -la';
  pre.append(code);

  const actions = makeFakeNode('span', 'ai-code-actions');
  let diffBtn = null;
  if (withDiff) {
    diffBtn = makeFakeNode('button', 'ai-insert-btn ai-diff-btn');
    diffBtn.textContent = 'diff-label';
    actions.append(diffBtn);
  }
  const insertBtn = makeFakeNode('button', 'ai-insert-btn ai-btn-primary');
  insertBtn.textContent = 'insert-label';
  insertBtn.title = 'insert-title';
  insertBtn.disabled = high;
  actions.append(insertBtn);

  const hint = makeFakeNode('div', 'ai-code-hint');
  hint.textContent = 'hint-label';

  block.append(head, pre, actions, hint);
  if (high) {
    const banner = makeFakeNode('div', 'ai-risk-banner');
    banner.textContent = 'banner-label';
    block.insertBefore(banner, pre);
  }
  attachFakeQuery(block);
  return { block, badge, copyLabel, insertBtn, diffBtn, hint, banner: high ? block.querySelector('.ai-risk-banner') : null };
}

test('P2 layout: transfer panel auto-collapse only when main would drop below 340px, then restores', () => {
  const h = loadAiHarness({ activeId: 'conn-1' });
  const calls = [];
  const transfer = {
    state: { collapsed: false, width: 320 },
    setCollapsed(next, opts) {
      calls.push([!!next, opts || null]);
      transfer.state.collapsed = !!next;
    },
  };
  h.App.transfer = transfer;
  h.windowObj.innerWidth = 1100;
  h.ensure('#sidebar').offsetWidth = 264;
  h.ensure('#sidebar-resizer').offsetWidth = 6;
  h.ensure('#transfer-panel').offsetWidth = 320;
  h.ensure('#transfer-resizer').offsetWidth = 6;

  // Pure decision boundaries: sidebar 270 + drawer 480 + transfer 326.
  const baseInput = {
    open: true, drawerMode: false, windowWidth: 1100, sidebarWidth: 270,
    drawerWidth: 480, transferOuterWidth: 326, transferCollapsed: false,
    savedCollapsed: false, aiCollapsed: false, userTouched: false,
  };
  assert.equal(h.ai.computeTransferAutoAction(baseInput), 'collapse');
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, windowWidth: 1300 }), 'collapse');
  // 270 + 480 + 326 + 340 = 1416 is the minimum safe width while expanded.
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, windowWidth: 1415 }), 'collapse');
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, windowWidth: 1416 }), null);
  // Restore needs >= minMain + 16 headroom.
  const restoreInput = {
    ...baseInput, transferCollapsed: true, aiCollapsed: true, savedCollapsed: false,
  };
  assert.equal(h.ai.computeTransferAutoAction({ ...restoreInput, windowWidth: 1431 }), null);
  assert.equal(h.ai.computeTransferAutoAction({ ...restoreInput, windowWidth: 1432 }), 'restore');
  // Guards: drawer overlay, manually collapsed before opening, user touches toggle.
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, drawerMode: true }), null);
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, savedCollapsed: true, transferCollapsed: true, aiCollapsed: true }), null);
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, userTouched: true }), null);
  assert.equal(h.ai.computeTransferAutoAction({ ...baseInput, open: false }), null);

  // Real open at 1100x780 collapses programmatically without persisting.
  h.ai.setOpen(true);
  assert.deepEqual(plain(calls), [[true, { persist: false }]]);
  assert.equal(h.ai.transferAuto.aiCollapsed, true);
  h.ai.syncTransferAutoLayout(); // idempotent
  assert.equal(calls.length, 1);

  // Widening restores the inline panel immediately and clears ownership.
  h.windowObj.innerWidth = 1600;
  assert.equal(h.ai.syncTransferAutoLayout(), 'restore');
  assert.deepEqual(plain(calls[1]), [false, { persist: false }]);
  assert.equal(h.ai.transferAuto.aiCollapsed, false);
  // Closing after already-restored must not call setCollapsed again.
  h.ai.setOpen(false);
  assert.equal(calls.length, 2);
  assert.deepEqual(plain(h.ai.transferAuto), { savedCollapsed: null, aiCollapsed: false, userTouched: false });

  // Closing while auto-collapsed restores when inline at desktop width.
  h.windowObj.innerWidth = 1100;
  transfer.state.collapsed = false;
  h.ai.setOpen(true);
  assert.equal(calls.length, 3);
  assert.equal(transfer.state.collapsed, true);
  h.ai.setOpen(false);
  assert.deepEqual(plain(calls[3]), [false, { persist: false }]);
  assert.equal(transfer.state.collapsed, false);

  // A manual toggle during the session wins: closing must not override it.
  transfer.state.collapsed = false;
  h.ai.setOpen(true);
  assert.equal(calls.length, 5);
  h.ai.notifyTransferManualToggle();
  transfer.state.collapsed = false;
  h.ai.setOpen(false);
  assert.equal(calls.length, 5, 'manual toggle suppresses automatic restore');

  // A panel the user had already collapsed before opening stays collapsed.
  transfer.state.collapsed = true;
  calls.length = 0;
  h.ai.setOpen(true);
  assert.equal(calls.length, 0, 'already-collapsed panel needs no action');
  h.ai.setOpen(false);
  assert.equal(calls.length, 0, 'pre-existing collapse must not be expanded on close');
});

test('P2 layout: below 1100px the transfer panel is an overlay drawer and is never auto-restored', () => {
  const h = loadAiHarness({ activeId: 'conn-1' });
  const calls = [];
  const transfer = {
    state: { collapsed: false, width: 320 },
    setCollapsed(next, opts) { calls.push([!!next, opts || null]); transfer.state.collapsed = !!next; },
  };
  h.App.transfer = transfer;
  h.windowObj.innerWidth = 1000;
  h.windowObj.matchMedia = (query) => ({ matches: query.includes('1099') });
  h.ensure('#sidebar').offsetWidth = 264;
  h.ensure('#sidebar-resizer').offsetWidth = 6;
  h.ensure('#transfer-panel').offsetWidth = 320;
  h.ensure('#transfer-resizer').offsetWidth = 6;

  h.ai.setOpen(true);
  assert.equal(calls.length, 0, 'overlay mode never auto-collapses');
  // Even if an inline auto-collapse had been recorded, closing in overlay mode
  // must not pop the overlay drawer open.
  h.ai.transferAuto = { savedCollapsed: false, aiCollapsed: true, userTouched: false };
  h.ai.setOpen(false);
  assert.equal(calls.length, 0);
  assert.deepEqual(plain(h.ai.transferAuto), { savedCollapsed: null, aiCollapsed: false, userTouched: false });
});

test('P3 context: open file object reads live editor content and rejects stale/foreign targets', () => {
  const h = loadAiHarness({ activeId: 'conn-1' });
  h.App.files.isTargetAlive = (target) => target === 'conn-1' || target === 'local';
  h.App.state.openFile = {
    __target: 'conn-1', path: '/etc/nginx/conf.d/site.conf', binary: false, content: 'stale content',
  };
  h.ensure('#editor').value = 'server { listen 80; }';

  assert.deepEqual(plain(h.ai.getOpenFileContext()), {
    path: '/etc/nginx/conf.d/site.conf',
    name: 'site.conf',
    content: 'server { listen 80; }',
  });
  h.ai.syncContextChips();
  assert.equal(h.ensure('#ai-ctx-file').disabled, false);
  assert.equal(h.ensure('#ai-ctx-file').title, '/etc/nginx/conf.d/site.conf');

  // Different active host: never leak the previous host's file.
  h.App.state.activeId = 'conn-2';
  h.App.files.isTargetAlive = () => true;
  assert.equal(h.ai.getOpenFileContext(), null);
  h.ai.syncContextChips();
  assert.equal(h.ensure('#ai-ctx-file').disabled, true);
  assert.equal(h.ai.includeFile, false);

  // Local target works with non-ASCII names.
  h.App.state.localActive = true;
  h.App.state.openFile = { __target: 'local', path: 'C:\\work\\中文说明.txt', content: 'hello' };
  assert.equal(h.ai.getOpenFileContext().name, '中文说明.txt');

  // Dead target and binary/image files are not attachable.
  h.App.files.isTargetAlive = () => false;
  assert.equal(h.ai.getOpenFileContext(), null);
  h.App.files.isTargetAlive = () => true;
  h.App.state.openFile = { __target: 'local', path: 'C:\\work\\pic.png', content: 'x', image: true };
  assert.equal(h.ai.getOpenFileContext(), null);
  h.App.state.openFile = { __target: 'local', path: 'C:\\work\\bin.dat', content: 'x', binary: true };
  assert.equal(h.ai.getOpenFileContext(), null);
});

test('P1 fail-closed: unreadable or invalid host policy disables the selector and warns once', async () => {
  const h = loadAiHarness({ activeId: 'conn-1' });
  let mode = 'reject';
  h.windowObj.api.settings.get = async (key) => {
    if (key !== 'ai.hostPolicies') return {};
    if (mode === 'reject') throw new Error('policy store unavailable');
    if (mode === 'invalid') return { 'conn-1': 'allow_everything' };
    return { 'conn-1': 'local_only' };
  };
  await h.ai.refreshContext({ reason: 'init' });
  const sel = h.ensure('#ai-host-policy');
  assert.equal(sel.value, 'disabled');
  assert.equal(sel.disabled, true);
  assert.equal(sel.classList.contains('ai-policy-error'), true);
  assert.equal(h.calls.toasts.filter((t) => t.msg.includes('ai.policyLoadFailed')).length, 1);

  // Same failure on re-render must not spam duplicate error toasts.
  await h.ai.refreshContext({ reason: 'rerender' });
  assert.equal(h.calls.toasts.filter((t) => t.msg.includes('ai.policyLoadFailed')).length, 1);

  mode = 'invalid';
  await h.ai.refreshContext({ reason: 'invalid' });
  assert.equal(sel.value, 'disabled');
  assert.equal(sel.disabled, true);
  assert.equal(sel.classList.contains('ai-policy-error'), true);

  mode = 'ok';
  await h.ai.refreshContext({ reason: 'recovered' });
  assert.equal(sel.value, 'local_only');
  assert.equal(sel.disabled, false);
  assert.equal(sel.classList.contains('ai-policy-error'), false);
});

test('P1 fail-closed: corrupted or unreadable provider config is emptied with an error toast', async () => {
  const h = loadAiHarness();
  h.windowObj.api.settings.get = async (key) => {
    if (key === 'ai.providers') throw new Error('settings corrupt');
    return {};
  };
  await h.ai.loadSavedMeta();
  assert.equal(h.ai._providersLoadError, true);
  assert.deepEqual(plain(h.ai.providers), []);
  assert.ok(h.calls.toasts.some((t) => t.msg.includes('ai.settingsLoadFailed') && t.msg.includes('settings corrupt')));

  h.windowObj.api.settings.get = async () => ({ not: 'an array' });
  await h.ai.loadSavedMeta();
  assert.equal(h.ai._providersLoadError, true);
  assert.deepEqual(plain(h.ai.providers), []);

  h.windowObj.api.settings.get = async () => ([
    { id: 'p1', displayName: 'Local', baseUrl: 'localhost:11434/v1', model: 'qwen' },
  ]);
  await h.ai.loadSavedMeta();
  assert.equal(h.ai._providersLoadError, false);
  assert.equal(h.ai.providers.length, 1);
  assert.equal(h.ai.providerId, 'p1');
});

test('P4 refreshContext: host switch stops the old request and refreshes messages, session and policy', async () => {
  const translate = (key, params = {}) => {
    if (key === 'ai.sessionBound') return `Bound to ${params.name} (max ${params.max})`;
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), key);
  };
  const h = loadAiHarness({ activeId: 'host-a', translate });
  h.App.state.connections = [
    { id: 'host-a', name: 'Alpha' },
    { id: 'host-b', name: 'Beta' },
  ];
  h.ai.setOpen(true);
  h.ai.histories.set('host-a', [
    { role: 'user', text: 'alpha question' },
    { role: 'assistant', text: 'alpha answer' },
  ]);
  h.ai.histories.set('host-b', [{ role: 'user', text: 'beta question' }]);
  h.windowObj.api.settings.get = async (key) => {
    if (key === 'ai.hostPolicies') return { 'host-a': 'local_only', 'host-b': 'allow_cloud' };
    return {};
  };

  await h.ai.refreshContext({ reason: 'init' });
  const wrap = h.ensure('#ai-messages');
  let rendered = wrap.children.map((c) => c.innerHTML || c.textContent || (c.children || []).map((cc) => cc.textContent || '').join('')).join('|');
  assert.ok(rendered.includes('alpha answer'));
  assert.equal(h.ensure('#ai-session-info').textContent, 'Bound to Alpha (max 12)');
  assert.equal(h.ensure('#ai-host-policy').value, 'local_only');

  let cancelled = 0;
  const handle = { requestId: 'r1', cancel: async () => { cancelled += 1; } };
  h.ai.busy = true;
  h.ai.activeRequest = handle;
  h.App.state.activeId = 'host-b';
  await h.ai.refreshContext({ reason: 'switch' });

  assert.equal(cancelled, 1, 'host switch stops the in-flight request');
  assert.equal(h.ai.busy, false);
  assert.equal(h.ai.activeRequest, null);
  rendered = wrap.children.map((c) => c.innerHTML || c.textContent || (c.children || []).map((cc) => cc.textContent || '').join('')).join('|');
  assert.ok(rendered.includes('beta question'), 'new host history rendered');
  assert.ok(!rendered.includes('alpha answer'), 'old host DOM messages removed');
  assert.equal(h.ensure('#ai-session-info').textContent, 'Bound to Beta (max 12)');
  assert.equal(h.ensure('#ai-host-policy').value, 'allow_cloud');
  assert.equal(h.ensure('#ai-host-policy').disabled, false);
});

test('P5 live locale switch relabels already-rendered code cards without touching composer or busy state', async () => {
  const dict = {
    zh: {
      'ai.insertSafe': '确认并填入终端',
      'ai.insertSafe.title': '只填入终端输入行',
      'ai.riskHigh': '高风险',
      'ai.copy': '复制',
      'ai.riskHigh.hint': '禁用填入终端，仅可复制',
      'ai.riskHigh.footHint': '请手动复制',
      'ai.riskHigh.banner': '高风险命令',
      'ai.diff.preview': '预览改动',
    },
    en: {
      'ai.insertSafe': 'Confirm & insert',
      'ai.insertSafe.title': 'Fill terminal input only',
      'ai.riskHigh': 'High risk',
      'ai.copy': 'Copy',
      'ai.riskHigh.hint': 'Insert disabled; copy only',
      'ai.riskHigh.footHint': 'Copy manually',
      'ai.riskHigh.banner': 'High-risk command',
      'ai.diff.preview': 'Preview diff',
    },
  };
  let lang = 'zh';
  const translate = (key) => dict[lang][key] ?? key;
  const h = loadAiHarness({ activeId: 'conn-1', translate });
  h.ai.setOpen(true);
  const risky = buildEnhancedCard({ high: true });
  const safe = buildEnhancedCard({ high: false, withDiff: true });
  h.ensure('#ai-messages').querySelectorAll = (sel) => (sel === '.md-code' ? [risky.block, safe.block] : []);
  h.ensure('#ai-input').value = 'draft question';
  const active = { requestId: 'live' };
  h.ai.busy = true;
  h.ai.activeRequest = active;

  assert.equal(risky.insertBtn.textContent, 'insert-label');
  lang = 'en';
  await h.ai.refreshLocale();

  assert.equal(risky.badge.textContent, 'High risk');
  assert.equal(risky.copyLabel.textContent, 'Copy');
  assert.equal(risky.insertBtn.textContent, 'Confirm & insert');
  assert.equal(risky.insertBtn.title, 'Insert disabled; copy only');
  assert.equal(risky.insertBtn.disabled, true, 'high-risk insert remains disabled after relabel');
  assert.equal(risky.hint.textContent, 'Copy manually');
  assert.equal(risky.banner.textContent, 'High-risk command');

  assert.equal(safe.badge.textContent, 'ai.riskSafe', 'safe block falls back to key when not in mini dict');
  assert.equal(safe.diffBtn.textContent, 'Preview diff');
  assert.equal(safe.insertBtn.textContent, 'Confirm & insert');
  assert.equal(safe.insertBtn.disabled, false);
  assert.equal(h.ensure('#ai-input').value, 'draft question', 'composer draft must survive locale switch');
  assert.equal(h.ai.busy, true, 'in-flight busy flag untouched');
  assert.equal(h.ai.activeRequest, active, 'in-flight request handle untouched');

  lang = 'zh';
  await h.ai.refreshLocale();
  assert.equal(risky.insertBtn.textContent, '确认并填入终端');
  assert.equal(risky.banner.textContent, '高风险命令');
  assert.equal(safe.diffBtn.textContent, '预览改动');
});
