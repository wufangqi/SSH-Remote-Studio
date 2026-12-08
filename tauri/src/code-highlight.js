'use strict';
// Pure helpers for optional fenced-code highlighting. No DOM is touched and no
// highlighter is required here: files.js injects the vendored highlight.js and
// passes it in, so the mapping and the safety limits stay unit-testable.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppCodeHighlight = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // Fence labels a reader types are not always highlight.js language names.
  // null means "deliberately plain": the block keeps its text and is never
  // auto-detected, because guessing from content is not worth the risk/CPU.
  const ALIASES = Object.freeze({
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    sh: 'bash',
    zsh: 'bash',
    shell: 'bash',
    yml: 'yaml',
    py: 'python',
    rs: 'rust',
    md: 'markdown',
    markdown: 'markdown',
    'c++': 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    htm: 'xml',
    html: 'xml',
    text: null,
    txt: null,
    plain: null,
  });

  // Character counts are UTF-16 code units (String#length), the same unit the
  // DOM and the reading layer already use. The caps are hard: an adversarial
  // remote document must stay cheap to render.
  const LIMITS = Object.freeze({
    blockChars: 64 * 1024,
    totalChars: 256 * 1024,
  });

  // Resolve a fence label to the highlight.js language name, or null when the
  // block must stay plain. Unknown labels are passed through lowercased so the
  // caller can ask the highlighter whether it actually supports them.
  function resolveLanguage(lang) {
    const raw = String(lang == null ? '' : lang).trim().toLowerCase();
    if (!raw) return null;
    if (Object.prototype.hasOwnProperty.call(ALIASES, raw)) return ALIASES[raw];
    return raw;
  }

  // blockChars is this block's length; totalChars is the running document
  // total *including* this block. Both must stay inside the caps.
  function withinLimits(blockChars, totalChars, limits) {
    const block = Number(blockChars);
    const total = Number(totalChars);
    const maxBlock = limits && limits.blockChars != null ? Number(limits.blockChars) : LIMITS.blockChars;
    const maxTotal = limits && limits.totalChars != null ? Number(limits.totalChars) : LIMITS.totalChars;
    if (![block, total, maxBlock, maxTotal].every(Number.isFinite)) return false;
    if (block < 0 || total < 0) return false;
    return block <= maxBlock && total <= maxTotal;
  }

  // Injected highlighter: files.js owns the vendor script lifetime, this only
  // calls the public API. Any shape mismatch or thrown error degrades to null,
  // so a failed highlight can never break the preview or the copy path.
  function highlightWith(highlighter, text, lang) {
    const language = resolveLanguage(lang);
    if (!language || !highlighter) return null;
    try {
      if (typeof highlighter.getLanguage !== 'function'
        || typeof highlighter.highlight !== 'function') return null;
      if (!highlighter.getLanguage(language)) return null;
      const source = String(text == null ? '' : text);
      const result = highlighter.highlight(source, { language, ignoreIllegals: true });
      const html = typeof result === 'string'
        ? result
        : (result && typeof result.value === 'string' ? result.value : null);
      if (typeof html !== 'string') return null;
      return { html, language };
    } catch {
      return null;
    }
  }

  return {
    ALIASES,
    LIMITS,
    resolveLanguage,
    withinLimits,
    highlightWith,
  };
});
