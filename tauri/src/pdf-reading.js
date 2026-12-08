'use strict';
// Dependency-free helpers for the read-only in-app PDF preview. The module
// never touches the DOM, never throws and stays usable from a Node unit test:
// files.js owns pdf.js, the canvas and every token/identity guard. Loaded
// before files.js and mirrors file-views.js / text-codec.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppPdfReading = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  // The backend refuses reads above 20 MiB on both the local and the SFTP
  // path; the panel rejects the same size before issuing a read.
  const MAX_PDF_BYTES = 20 * 1024 * 1024;
  // Manual zoom is 0.25–4. "Fit width" clamps to the same floor, so a very
  // narrow editor pane keeps horizontal scrolling instead of an unreadable
  // sub-quarter page.
  const MIN_SCALE = 0.25;
  const MAX_SCALE = 4;
  const ZOOM_STEP = 1.25;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const round3 = (value) => Math.round(value * 1000) / 1000;

  // Only the text after the final dot is the extension: "report.pdf" matches,
  // "pdf" and "report.pdf.txt" do not.
  function isPdfName(path) {
    if (typeof path !== 'string') return false;
    const dot = path.lastIndexOf('.');
    if (dot < 0) return false;
    return path.slice(dot + 1).toLowerCase() === 'pdf';
  }

  // A missing/unknown size is not a rejection: let the backend enforce its own
  // cap and map ETOOLARGE. A known size over the cap is rejected before any
  // read so a huge remote file is never fetched.
  function canPreviewPdf(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (!isPdfName(entry.path)) return false;
    const size = Number(entry.size);
    if (!Number.isFinite(size) || size < 0) return true;
    return size <= MAX_PDF_BYTES;
  }

  // Standard base64 with an optional missing "=" tail. Whitespace (a wrapped
  // backend response) is ignored; any other invalid character rejects the
  // whole string so a corrupted read becomes an explicit error state instead
  // of silently decoding into a broken PDF.
  const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_VALUES = (() => {
    const table = new Int16Array(128).fill(-1);
    for (let i = 0; i < B64_ALPHABET.length; i += 1) table[B64_ALPHABET.charCodeAt(i)] = i;
    return table;
  })();

  function base64ToBytes(input) {
    if (typeof input !== 'string') return null;
    let text = '';
    for (let i = 0; i < input.length; i += 1) {
      const code = input.charCodeAt(i);
      // space, tab, CR, LF and the other ASCII whitespace are layout noise.
      if (code === 32 || code === 9 || code === 10 || code === 13
        || code === 11 || code === 12) continue;
      text += input[i];
    }
    if (text.length === 0) return new Uint8Array(0);
    let padding = 0;
    while (text.length - padding > 0 && text[text.length - 1 - padding] === '=') {
      padding += 1;
    }
    if (padding > 2) return null;
    const body = text.slice(0, text.length - padding);
    if (body.length % 4 === 1) return null;
    // "=" may only appear at the very end; an inner "=" is invalid.
    if (body.indexOf('=') !== -1) return null;
    if (padding > 0 && text.length % 4 !== 0) return null;
    const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
    let byteIndex = 0;
    for (let i = 0; i < body.length; i += 4) {
      const remaining = body.length - i;
      const c0 = B64_VALUES[body.charCodeAt(i)] ?? -1;
      const c1 = B64_VALUES[body.charCodeAt(i + 1)] ?? -1;
      if (c0 < 0 || c1 < 0) return null;
      const c2 = remaining > 2 ? (B64_VALUES[body.charCodeAt(i + 2)] ?? -1) : 0;
      const c3 = remaining > 3 ? (B64_VALUES[body.charCodeAt(i + 3)] ?? -1) : 0;
      if ((remaining > 2 && c2 < 0) || (remaining > 3 && c3 < 0)) return null;
      bytes[byteIndex] = (c0 << 2) | (c1 >> 4);
      byteIndex += 1;
      if (remaining > 2) {
        bytes[byteIndex] = ((c1 & 15) << 4) | (c2 >> 2);
        byteIndex += 1;
      }
      if (remaining > 3) {
        bytes[byteIndex] = ((c2 & 3) << 6) | c3;
        byteIndex += 1;
      }
    }
    return byteIndex === bytes.length ? bytes : bytes.slice(0, byteIndex);
  }

  function pageTotal(total) {
    const value = Number(total);
    if (!Number.isFinite(value) || value < 1) return 0;
    return Math.floor(value);
  }

  function clampPage(page, total) {
    const count = pageTotal(total);
    if (count === 0) return 1;
    const value = Number(page);
    if (!Number.isFinite(value)) return 1;
    return clamp(Math.floor(value), 1, count);
  }

  function fitWidthScale(pageWidth, containerWidth, min = MIN_SCALE, max = MAX_SCALE) {
    const width = Number(pageWidth);
    const container = Number(containerWidth);
    const floor = Number.isFinite(min) ? Number(min) : MIN_SCALE;
    const ceiling = Number.isFinite(max) ? Number(max) : MAX_SCALE;
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(container) || container <= 0) {
      return round3(clamp(MIN_SCALE, floor, ceiling));
    }
    return round3(clamp(container / width, floor, ceiling));
  }

  function zoomScale(current, factor, min = MIN_SCALE, max = MAX_SCALE) {
    const base = Number.isFinite(Number(current)) && Number(current) > 0 ? Number(current) : 1;
    const step = Number.isFinite(Number(factor)) && Number(factor) > 0 ? Number(factor) : 1;
    const floor = Number.isFinite(min) ? Number(min) : MIN_SCALE;
    const ceiling = Number.isFinite(max) ? Number(max) : MAX_SCALE;
    return round3(clamp(base * step, floor, ceiling));
  }

  // The panel formats the label through i18n; this returns the validated pair
  // ("第 {page} / {total} 页") so the caller never prints NaN or a zero total.
  function formatPageLabel(page, total) {
    const count = pageTotal(total);
    if (count === 0) return { page: 0, total: 0 };
    return { page: clampPage(page, count), total: count };
  }

  return {
    MAX_PDF_BYTES,
    MIN_SCALE,
    MAX_SCALE,
    ZOOM_STEP,
    isPdfName,
    canPreviewPdf,
    base64ToBytes,
    clampPage,
    fitWidthScale,
    zoomScale,
    formatPageLabel,
  };
});
