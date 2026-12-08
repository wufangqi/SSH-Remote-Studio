'use strict';
// Pure helpers for the Markdown reading layer (outline / find / scroll sync).
// No DOM is touched here: files.js owns the DOM and uses these functions so the
// arithmetic stays unit-testable without a browser or a WebView2 window.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppMdReading = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const finite = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  // 0..1, with NaN/non-finite treated as the top of the document.
  function clampRatio(ratio) {
    const n = finite(ratio);
    if (n === null) return 0;
    return Math.min(1, Math.max(0, n));
  }

  // max(1, scrollHeight - clientHeight) keeps a short document (no scroll
  // range) from dividing by zero; its only valid position is the top.
  function scrollTopToRatio(scrollTop, scrollHeight, clientHeight) {
    const top = finite(scrollTop);
    if (top === null) return 0;
    const max = Math.max(1, (finite(scrollHeight) || 0) - (finite(clientHeight) || 0));
    return clampRatio(top / max);
  }

  function ratioToScrollTop(ratio, scrollHeight, clientHeight) {
    const max = Math.max(1, (finite(scrollHeight) || 0) - (finite(clientHeight) || 0));
    return clampRatio(ratio) * max;
  }

  // Literal find text: every regex metacharacter is escaped so the query is
  // never interpreted as a pattern.
  function escapeFindQuery(query) {
    return String(query == null ? '' : query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // smart-case: any ASCII uppercase letter in the query makes it sensitive.
  function smartCaseFlags(query) {
    return /[A-Z]/.test(String(query == null ? '' : query)) ? 'g' : 'gi';
  }

  // Heading indentation: relative to the shallowest heading in the document,
  // capped so a document that starts at h3 still has a usable outline.
  function outlineIndent(level, minLevel, maxIndent = 5) {
    const l = finite(level);
    const m = finite(minLevel);
    const max = finite(maxIndent);
    if (l === null || m === null) return 0;
    const cap = max === null ? 5 : Math.max(0, max);
    return Math.min(cap, Math.max(0, l - m));
  }

  // Map an absolute [start, end) range over ordered text segments to
  // node-local offsets ready for Range.setStart/setEnd.
  // segments: [{ node, start, length }] where start is the absolute index.
  // returns:  [{ node, start, end }] with node-local, clipped offsets.
  function mapRangeSegments(segments, start, end) {
    const from = finite(start);
    const to = finite(end);
    if (from === null || to === null || to <= from) return [];
    const out = [];
    for (const segment of segments || []) {
      if (!segment || !segment.node) continue;
      const segStart = finite(segment.start);
      const length = finite(segment.length);
      if (segStart === null || length === null || length <= 0) continue;
      const segEnd = segStart + length;
      const a = Math.max(from, segStart);
      const b = Math.min(to, segEnd);
      if (b <= a) continue;
      out.push({ node: segment.node, start: a - segStart, end: b - segStart });
    }
    return out;
  }

  return {
    clampRatio,
    scrollTopToRatio,
    ratioToScrollTop,
    escapeFindQuery,
    smartCaseFlags,
    outlineIndent,
    mapRangeSegments,
  };
});