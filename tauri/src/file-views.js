'use strict';
// Dependency-free parsing helpers for the read-only structured and hex file
// previews (JSON tree, CSV/TSV table, hex dump). The module never touches the
// DOM, never throws, and never escapes HTML: callers render every string with
// textContent. It is loaded before files.js and mirrors text-codec.js.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppFileViews = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const LIMITS = {
    JSON_DEPTH: 64,
    JSON_NODES: 20000,
    CSV_ROWS: 500,
    CSV_COLS: 50,
    CSV_CELL_CHARS: 2000,
    CSV_SNIFF_LINES: 20,
    HEX_BYTES: 65536,
    HEX_COLS: 16,
  };

  // Extensions that always open the read-only hex view. Random bytes can slip
  // past the text heuristics (NUL/control-ratio), so the name is a predictable
  // fallback: a .bin file is hex even when its content looks like text.
  const BINARY_EXTENSIONS = new Set([
    'bin', 'exe', 'dll', 'so', 'dylib', 'o', 'obj', 'a', 'lib', 'class', 'jar',
    'war', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst', 'tar', 'wasm',
    'pdf', 'sqlite', 'sqlite3', 'db', 'msi', 'cab', 'iso', 'dmg', 'pyc', 'pdb',
    'node',
  ]);

  // Only the text after the final dot is the extension. Paths without a dot
  // and names that end in a bare dot have no extension and are not binary.
  // Image extensions stay out: openFile handles them in an earlier branch.
  function isBinaryName(path) {
    if (typeof path !== 'string') return false;
    const dot = path.lastIndexOf('.');
    if (dot < 0) return false;
    return BINARY_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
  }

  function toBytes(input) {
    if (input == null) return new Uint8Array(0);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (Array.isArray(input)) return new Uint8Array(input);
    return new Uint8Array(0);
  }

  // V8 reports syntax positions as "at position N"; older/other engines may
  // omit it, so an unknown location stays null instead of a guessed one.
  function locateJsonError(text, message) {
    const match = /position\s+(\d+)/i.exec(message);
    if (!match) return { line: null, column: null };
    let position = Number(match[1]);
    if (!Number.isFinite(position) || position < 0) return { line: null, column: null };
    if (position > text.length) position = text.length;
    let line = 1;
    let lastBreak = -1;
    for (let i = 0; i < position; i += 1) {
      if (text[i] === '\n') {
        line += 1;
        lastBreak = i;
      }
    }
    return { line, column: position - lastBreak };
  }

  // Iterative walk so the guards can never overflow the stack themselves. Every
  // value below the root counts as one node, primitives included: a huge flat
  // array would hang the tree renderer even though its depth is fine.
  function valueStats(value) {
    if (value === null || typeof value !== 'object') return { depth: 0, nodes: 0 };
    const stack = [[value, 1]];
    let depth = 0;
    let nodes = 0;
    while (stack.length) {
      const entry = stack.pop();
      const node = entry[0];
      const level = entry[1];
      if (level > depth) depth = level;
      if (depth > LIMITS.JSON_DEPTH) return { depth, nodes };
      let count;
      if (Array.isArray(node)) {
        count = node.length;
        for (let i = 0; i < node.length; i += 1) {
          const child = node[i];
          if (child !== null && typeof child === 'object') stack.push([child, level + 1]);
        }
      } else {
        const keys = Object.keys(node);
        count = keys.length;
        for (let i = 0; i < keys.length; i += 1) {
          const child = node[keys[i]];
          if (child !== null && typeof child === 'object') stack.push([child, level + 1]);
        }
      }
      nodes += count;
      if (nodes > LIMITS.JSON_NODES) return { depth, nodes };
    }
    return { depth, nodes };
  }

  function parseJson(text) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, message: 'empty', line: null, column: null };
    }
    let value;
    try {
      // JSON.parse may raise RangeError ("Maximum call stack size exceeded")
      // for pathological nesting, long before the explicit depth walk runs.
      value = JSON.parse(text);
    } catch (error) {
      const message = error && typeof error.message === 'string' ? error.message : 'parse-error';
      const located = locateJsonError(text, message);
      return { ok: false, message, line: located.line, column: located.column };
    }
    try {
      const stats = valueStats(value);
      if (stats.nodes > LIMITS.JSON_NODES) {
        return { ok: false, message: 'too-complex', line: null, column: null };
      }
      if (stats.depth > LIMITS.JSON_DEPTH) {
        return { ok: false, message: 'too-deep', line: null, column: null };
      }
    } catch {
      return { ok: false, message: 'too-deep', line: null, column: null };
    }
    return { ok: true, value };
  }

  // Single pass over the text with one small state machine per candidate
  // delimiter. Quote state survives physical lines, so a quoted newline never
  // splits a logical record, and `""` is an escaped quote. A quote only opens
  // at a field start (the current field has no characters yet), matching the
  // RFC4180 parser. Empty/whitespace-only records are skipped: they neither
  // vote nor count toward the sniff window. Each candidate's score is the
  // highest number of records that share the same field count (> 1); ties keep
  // the fixed ',', ';', '\t' order by only replacing on a strictly higher
  // score, and an all-zero result falls back to comma.
  function sniffDelimiter(text) {
    const candidates = [',', ';', '\t'];
    const states = candidates.map(() => ({
      inQuotes: false,
      // The next character is the second half of an escaped `""` pair and is
      // consumed as content instead of being treated as a closing quote.
      skipQuote: false,
      fieldStart: true,
      fields: 1,
      hasContent: false,
      records: 0,
      counts: new Map(),
      score: 0,
      done: false,
    }));

    const endRecord = (state) => {
      const empty = !state.hasContent;
      const fields = state.fields;
      state.fields = 1;
      state.fieldStart = true;
      state.hasContent = false;
      if (empty) return;
      if (fields > 1) {
        const frequency = (state.counts.get(fields) || 0) + 1;
        state.counts.set(fields, frequency);
        if (frequency > state.score) state.score = frequency;
      }
      state.records += 1;
      if (state.records >= LIMITS.CSV_SNIFF_LINES) state.done = true;
    };

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      for (let c = 0; c < candidates.length; c += 1) {
        const state = states[c];
        if (state.done) continue;
        if (state.skipQuote) {
          state.skipQuote = false;
          state.fieldStart = false;
          state.hasContent = true;
          continue;
        }
        if (state.inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') state.skipQuote = true;
            else state.inQuotes = false;
          }
          state.fieldStart = false;
          state.hasContent = true;
          continue;
        }
        if (ch === '"' && state.fieldStart) {
          state.inQuotes = true;
          state.fieldStart = false;
          state.hasContent = true;
          continue;
        }
        if (ch === candidates[c]) {
          state.fields += 1;
          state.fieldStart = true;
          state.hasContent = true;
          continue;
        }
        // A lone \r and the \r\n pair both end a record. Treating the \r and
        // the following \n separately only yields an extra empty record,
        // which is skipped and never votes.
        if (ch === '\n' || ch === '\r') {
          endRecord(state);
          continue;
        }
        state.fieldStart = false;
        if (ch.trim().length > 0) state.hasContent = true;
      }
    }
    for (const state of states) {
      if (!state.done && state.hasContent) endRecord(state);
    }

    let chosen = ',';
    let bestScore = 0;
    for (let c = 0; c < candidates.length; c += 1) {
      if (states[c].score > bestScore) {
        chosen = candidates[c];
        bestScore = states[c].score;
      }
    }
    return chosen;
  }

  function parseDelimited(text, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, reason: 'empty' };
    }
    const requested = options.delimiter;
    const delimiter = requested === ',' || requested === ';' || requested === '\t'
      ? requested
      : sniffDelimiter(text);

    const rows = [];
    let totalRows = 0;
    let maxCols = 0;
    let colsTruncated = false;
    let cellsTruncated = false;
    let rowsTruncated = false;

    let field = '';
    let fieldOpen = false;
    let inQuotes = false;
    let rowFields = [];
    let fieldIndex = 0;
    let dirty = false;
    let i = 0;

    const storeField = () => {
      let value = field;
      if (value.length > LIMITS.CSV_CELL_CHARS) {
        value = value.slice(0, LIMITS.CSV_CELL_CHARS);
        cellsTruncated = true;
      }
      if (rowFields.length < LIMITS.CSV_COLS) rowFields.push(value);
      fieldIndex += 1;
      field = '';
      fieldOpen = false;
    };

    const endRow = () => {
      storeField();
      if (fieldIndex > maxCols) maxCols = fieldIndex;
      if (fieldIndex > LIMITS.CSV_COLS) colsTruncated = true;
      totalRows += 1;
      if (rows.length < LIMITS.CSV_ROWS) rows.push(rowFields);
      else rowsTruncated = true;
      rowFields = [];
      fieldIndex = 0;
      dirty = false;
    };

    while (i < text.length) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            fieldOpen = true;
            dirty = true;
            i += 2;
            continue;
          }
          inQuotes = false;
          fieldOpen = true;
          dirty = true;
          i += 1;
          continue;
        }
        field += ch;
        fieldOpen = true;
        dirty = true;
        i += 1;
        continue;
      }
      if (ch === delimiter) {
        fieldOpen = true;
        dirty = true;
        storeField();
        i += 1;
        continue;
      }
      if (ch === '\n') {
        dirty = true;
        endRow();
        i += 1;
        continue;
      }
      if (ch === '\r') {
        dirty = true;
        if (text[i + 1] === '\n') i += 1;
        endRow();
        i += 1;
        continue;
      }
      if (ch === '"' && !fieldOpen && field.length === 0) {
        inQuotes = true;
        fieldOpen = true;
        dirty = true;
        i += 1;
        continue;
      }
      field += ch;
      fieldOpen = true;
      dirty = true;
      i += 1;
    }
    if (dirty) endRow();

    const totalCols = Math.min(maxCols, LIMITS.CSV_COLS);
    for (const row of rows) {
      while (row.length < totalCols) row.push('');
    }
    return {
      ok: true,
      delimiter,
      rows,
      totalRows,
      totalCols,
      rowsTruncated,
      colsTruncated,
      cellsTruncated,
    };
  }

  function formatHex(bytes, opts) {
    const source = toBytes(bytes);
    const options = opts && typeof opts === 'object' ? opts : {};
    const totalBytes = source.length;
    // The offset only moves the address label: bytes always start at index 0
    // of the supplied chunk, which is what totalBytes reports.
    const offset = Number.isFinite(options.offset) && options.offset > 0
      ? Math.floor(options.offset)
      : 0;
    const limit = Number.isFinite(options.limit) && options.limit >= 0
      ? Math.floor(options.limit)
      : LIMITS.HEX_BYTES;
    const end = Math.min(totalBytes, limit);

    const lines = [];
    for (let start = 0; start < end; start += LIMITS.HEX_COLS) {
      const stop = Math.min(start + LIMITS.HEX_COLS, end);
      let hex = '';
      let ascii = '';
      for (let column = 0; column < LIMITS.HEX_COLS; column += 1) {
        if (column > 0) hex += ' ';
        const position = start + column;
        if (position < stop) {
          const byte = source[position];
          hex += byte.toString(16).padStart(2, '0');
          ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
        } else {
          // Missing bytes keep the same two-character slot so the ASCII
          // column stays aligned on the short last row.
          hex += '  ';
        }
      }
      const address = (offset + start).toString(16).padStart(8, '0');
      lines.push(address + '  ' + hex + '  |' + ascii + '|');
    }
    return {
      lines,
      shownBytes: end,
      totalBytes,
      truncated: end < totalBytes,
    };
  }

  return {
    LIMITS,
    isBinaryName,
    parseJson,
    parseDelimited,
    formatHex,
  };
});
