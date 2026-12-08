'use strict';
// Pure contract for the optional fenced-code highlighter helper. The vendored
// highlight.js is only used here to prove the escaping baseline; everything
// else runs against injected fakes, so these checks need no DOM or network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ch = require('../src/code-highlight.js');

const VENDOR = path.join(__dirname, '..', 'src', 'vendor', 'highlight', 'highlight.min.js');

function realHighlighter() {
  const context = vm.createContext({ window: {}, self: {}, console });
  vm.runInContext(fs.readFileSync(VENDOR, 'utf8'), context, { filename: 'highlight.min.js' });
  return context.hljs;
}

test('code highlight: aliases map common fence labels to highlight.js names', () => {
  const expected = {
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    ts: 'typescript', tsx: 'typescript',
    sh: 'bash', zsh: 'bash', shell: 'bash',
    yml: 'yaml', py: 'python', rs: 'rust', md: 'markdown', markdown: 'markdown',
    'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', cs: 'csharp',
    htm: 'xml', html: 'xml',
    text: null, txt: null, plain: null,
  };
  for (const [label, target] of Object.entries(expected)) {
    assert.equal(ch.ALIASES[label], target, label);
    assert.equal(ch.resolveLanguage(label), target, label);
  }
});

test('code highlight: resolveLanguage trims and lowercases without guessing', () => {
  assert.equal(ch.resolveLanguage('  JS  '), 'javascript');
  assert.equal(ch.resolveLanguage('Python'), 'python');
  // Unknown labels are passed through lowercased so the highlighter decides.
  assert.equal(ch.resolveLanguage('  FooBar '), 'foobar');
  assert.equal(ch.resolveLanguage('c++'), 'cpp');
});

test('code highlight: empty and plain labels are never highlighted', () => {
  for (const value of [undefined, null, '', '   ', 'text', 'TXT', 'plain']) {
    assert.equal(ch.resolveLanguage(value), null, String(value));
  }
});

test('code highlight: the single-block cap is exactly 64 KiB', () => {
  assert.equal(ch.withinLimits(65536, 65536), true);
  assert.equal(ch.withinLimits(65537, 65537), false);
  assert.equal(ch.withinLimits(0, 0), true);
});

test('code highlight: the document cap is exactly 256 KiB', () => {
  assert.equal(ch.withinLimits(1024, 262144), true);
  assert.equal(ch.withinLimits(1024, 262145), false);
  assert.equal(ch.withinLimits(65536, 262144), true);
});

test('code highlight: custom limits apply and junk input is rejected', () => {
  assert.equal(ch.withinLimits(10, 20, { blockChars: 10, totalChars: 20 }), true);
  assert.equal(ch.withinLimits(11, 20, { blockChars: 10, totalChars: 20 }), false);
  assert.equal(ch.withinLimits(10, 21, { blockChars: 10, totalChars: 20 }), false);
  assert.equal(ch.withinLimits(NaN, 1), false);
  assert.equal(ch.withinLimits(1, Infinity), false);
  assert.equal(ch.withinLimits(-1, 1), false);
});

test('code highlight: highlightWith resolves the alias and forwards the options', () => {
  const calls = [];
  const highlighter = {
    getLanguage: (language) => { calls.push(['getLanguage', language]); return { name: language }; },
    highlight: (text, options) => { calls.push(['highlight', text, options]); return { value: '<span>x</span>' }; },
  };
  assert.deepEqual(ch.highlightWith(highlighter, 'const x = 1;', 'JS'), {
    html: '<span>x</span>', language: 'javascript',
  });
  assert.deepEqual(calls, [
    ['getLanguage', 'javascript'],
    ['highlight', 'const x = 1;', { language: 'javascript', ignoreIllegals: true }],
  ]);
});

test('code highlight: highlightWith accepts a string result as html', () => {
  const highlighter = {
    getLanguage: () => ({}),
    highlight: () => '<span class="hljs-keyword">if</span>',
  };
  assert.deepEqual(ch.highlightWith(highlighter, 'if', 'js'), {
    html: '<span class="hljs-keyword">if</span>', language: 'javascript',
  });
});

test('code highlight: an unknown language returns null without highlighting', () => {
  let highlighted = 0;
  const highlighter = {
    getLanguage: () => undefined,
    highlight: () => { highlighted += 1; return { value: 'x' }; },
  };
  assert.equal(ch.highlightWith(highlighter, 'x', 'not-a-language'), null);
  assert.equal(highlighted, 0);
  assert.equal(ch.highlightWith(highlighter, 'x', 'text'), null);
});

test('code highlight: a missing API or malformed result degrades to null', () => {
  assert.equal(ch.highlightWith(null, 'x', 'js'), null);
  assert.equal(ch.highlightWith({}, 'x', 'js'), null);
  assert.equal(ch.highlightWith({ getLanguage: () => ({}), highlight: () => ({}) }, 'x', 'js'), null);
  assert.equal(ch.highlightWith({ getLanguage: () => ({}), highlight: () => 42 }, 'x', 'js'), null);
});

test('code highlight: a throwing highlighter is contained', () => {
  const highlighter = {
    getLanguage: () => { throw new Error('boom'); },
    highlight: () => { throw new Error('boom'); },
  };
  assert.doesNotThrow(() => ch.highlightWith(highlighter, 'x', 'js'));
  assert.equal(ch.highlightWith(highlighter, 'x', 'js'), null);
});

test('code highlight: the real highlighter keeps code text escaped', () => {
  const hljs = realHighlighter();
  const result = ch.highlightWith(hljs, 'const x = "<script>alert(1)</script>";', 'js');
  assert.ok(result, 'javascript is a known language');
  assert.match(result.html, /hljs-/);
  assert.match(result.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(result.html, /<script/);
});

test('code highlight: every alias target is a language the vendor bundle knows', () => {
  const hljs = realHighlighter();
  for (const target of new Set(Object.values(ch.ALIASES).filter(Boolean))) {
    assert.ok(hljs.getLanguage(target), target);
  }
});

test('code highlight: highlighting never mutates the input text or highlighter', () => {
  const hljs = realHighlighter();
  const source = 'let s = "中文 <tag>";';
  const version = hljs.versionString;
  const highlight = hljs.highlight;
  const getLanguage = hljs.getLanguage;
  assert.ok(ch.highlightWith(hljs, source, 'js'));
  assert.equal(source, 'let s = "中文 <tag>";');
  assert.equal(hljs.versionString, version);
  assert.equal(hljs.highlight, highlight);
  assert.equal(hljs.getLanguage, getLanguage);
  assert.equal(ch.highlightWith(hljs, source, 'js').html, ch.highlightWith(hljs, source, 'js').html);
});
