'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const views = require('../src/file-views.js');

test('file-views: LIMITS exposes the documented caps', () => {
  assert.equal(views.LIMITS.JSON_DEPTH, 64);
  assert.equal(views.LIMITS.JSON_NODES, 20000);
  assert.equal(views.LIMITS.CSV_ROWS, 500);
  assert.equal(views.LIMITS.CSV_COLS, 50);
  assert.equal(views.LIMITS.CSV_CELL_CHARS, 2000);
  assert.equal(views.LIMITS.CSV_SNIFF_LINES, 20);
  assert.equal(views.LIMITS.HEX_BYTES, 65536);
  assert.equal(views.LIMITS.HEX_COLS, 16);
});

test('isBinaryName: known binary extensions open the hex view regardless of content', () => {
  assert.equal(views.isBinaryName('/home/a.bin'), true);
  assert.equal(views.isBinaryName('/home/a.BIN'), true);
  assert.equal(views.isBinaryName('/a/b/archive.tar.gz'), true);
  assert.equal(views.isBinaryName('/home/blob.exe'), true);
  assert.equal(views.isBinaryName('/home/report.pdf'), true);
  assert.equal(views.isBinaryName('/home/app.wasm'), true);
  assert.equal(views.isBinaryName('C:\\Users\\me\\data.sqlite3'), true);
});

test('isBinaryName: text, extensionless, trailing-dot and image names stay text', () => {
  assert.equal(views.isBinaryName('/home/report.json'), false);
  assert.equal(views.isBinaryName('/home/notes'), false);
  assert.equal(views.isBinaryName('/home/file.'), false);
  assert.equal(views.isBinaryName('/home/a.png'), false);
  assert.equal(views.isBinaryName(''), false);
  assert.equal(views.isBinaryName(null), false);
  assert.equal(views.isBinaryName(undefined), false);
});

test('parseJson: parses valid nested JSON', () => {
  const result = views.parseJson('{"a":[1,{"b":"x"}],"c":null}');
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { a: [1, { b: 'x' }], c: null });
});

test('parseJson: valid scalar root values', () => {
  assert.deepEqual(views.parseJson('42'), { ok: true, value: 42 });
  assert.deepEqual(views.parseJson('null'), { ok: true, value: null });
  assert.deepEqual(views.parseJson('"text"'), { ok: true, value: 'text' });
});

test('parseJson: reports 1-based line and column for a trailing comma', () => {
  const result = views.parseJson('{"a":1,}');
  assert.equal(result.ok, false);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0);
  assert.equal(result.line, 1);
  assert.equal(result.column, 8);
});

test('parseJson: reports position on later lines', () => {
  const result = views.parseJson('{\n  "a": 1\n  "b": 2\n}');
  assert.equal(result.ok, false);
  assert.equal(result.line, 3);
  assert.equal(result.column, 3);
});

test('parseJson: missing value fails without throwing', () => {
  const result = views.parseJson('{"a":}');
  assert.equal(result.ok, false);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0);
  assert.equal(result.line, null);
  assert.equal(result.column, null);
});

test('parseJson: empty and whitespace-only fail with message empty', () => {
  for (const input of ['', '   ', '\n\t\r\n']) {
    assert.deepEqual(views.parseJson(input), {
      ok: false,
      message: 'empty',
      line: null,
      column: null,
    });
  }
});

test('parseJson: non-string input fails with empty', () => {
  assert.equal(views.parseJson(null).message, 'empty');
  assert.equal(views.parseJson(undefined).message, 'empty');
});

test('parseJson: too-deep nesting fails without throwing', () => {
  const deep = '['.repeat(100) + '0' + ']'.repeat(100);
  const result = views.parseJson(deep);
  assert.equal(result.ok, false);
  assert.equal(result.message, 'too-deep');
});

test('parseJson: extremely deep nesting is caught as RangeError', () => {
  const deep = '['.repeat(200000) + '0' + ']'.repeat(200000);
  assert.doesNotThrow(() => views.parseJson(deep));
  assert.equal(views.parseJson(deep).ok, false);
});

test('parseJson: a large flat array parses', () => {
  const large = JSON.stringify(Array.from({ length: 20000 }, (value, index) => index));
  const result = views.parseJson(large);
  assert.equal(result.ok, true);
  assert.equal(result.value.length, 20000);
  assert.equal(result.value[19999], 19999);
});

test('parseDelimited: LF rows', () => {
  const result = views.parseDelimited('a,b\n1,2');
  assert.equal(result.ok, true);
  assert.equal(result.delimiter, ',');
  assert.deepEqual(result.rows, [['a', 'b'], ['1', '2']]);
  assert.equal(result.totalRows, 2);
  assert.equal(result.totalCols, 2);
  assert.equal(result.rowsTruncated, false);
});

test('parseDelimited: CRLF rows', () => {
  const result = views.parseDelimited('a,b\r\n1,2\r\n');
  assert.deepEqual(result.rows, [['a', 'b'], ['1', '2']]);
  assert.equal(result.totalRows, 2);
});

test('parseDelimited: quoted comma is a cell character', () => {
  const result = views.parseDelimited('"a,b",c');
  assert.deepEqual(result.rows, [['a,b', 'c']]);
});

test('parseDelimited: quoted newline stays inside the cell', () => {
  const result = views.parseDelimited('"line1\nline2",b\nx,y');
  assert.equal(result.totalRows, 2);
  assert.equal(result.rows[0][0], 'line1\nline2');
  assert.deepEqual(result.rows[1], ['x', 'y']);
});

test('parseDelimited: doubled quotes become one quote', () => {
  const result = views.parseDelimited('"say ""hi""",b');
  assert.deepEqual(result.rows, [['say "hi"', 'b']]);
});

test('parseDelimited: trailing newline does not add an empty row', () => {
  assert.equal(views.parseDelimited('a,b\n').totalRows, 1);
  assert.equal(views.parseDelimited('a,b\r\n').totalRows, 1);
  assert.equal(views.parseDelimited('a,b\n\n').totalRows, 2);
});

test('parseDelimited: empty text is rejected', () => {
  assert.deepEqual(views.parseDelimited(''), { ok: false, reason: 'empty' });
  assert.deepEqual(views.parseDelimited(null), { ok: false, reason: 'empty' });
});

test('parseDelimited: auto sniff picks comma', () => {
  const result = views.parseDelimited('a,b,c\n1,2,3\n4,5,6');
  assert.equal(result.delimiter, ',');
  assert.deepEqual(result.rows[1], ['1', '2', '3']);
});

test('parseDelimited: auto sniff picks semicolon', () => {
  const result = views.parseDelimited('a;b;c\n1;2;3');
  assert.equal(result.delimiter, ';');
  assert.deepEqual(result.rows[1], ['1', '2', '3']);
});

test('parseDelimited: auto sniff picks tab', () => {
  const result = views.parseDelimited('a\tb\tc\n1\t2\t3');
  assert.equal(result.delimiter, '\t');
  assert.deepEqual(result.rows[1], ['1', '2', '3']);
});

test('parseDelimited: sniff ignores delimiters inside quotes', () => {
  const result = views.parseDelimited('"a,b";c\n"1,2";3');
  assert.equal(result.delimiter, ';');
  assert.deepEqual(result.rows[0], ['a,b', 'c']);
});

test('sniff: a quoted newline keeps the record together and picks semicolon', () => {
  const result = views.parseDelimited('a;b\n"x,y\nz,w";c');
  assert.equal(result.delimiter, ';');
  assert.equal(result.totalCols, 2);
  assert.deepEqual(result.rows[0], ['a', 'b']);
  assert.deepEqual(result.rows[1], ['x,y\nz,w', 'c']);
});

test('sniff: a comma file with a quoted newline keeps comma', () => {
  const result = views.parseDelimited('"a\nb",c\nx,y');
  assert.equal(result.delimiter, ',');
  assert.equal(result.totalCols, 2);
  assert.equal(result.rows[0][0], 'a\nb');
  assert.deepEqual(result.rows[1], ['x', 'y']);
});

test('sniff: a tab file with quoted commas and newlines keeps tab', () => {
  const result = views.parseDelimited('a\tb\n"x,y\nz"\tw');
  assert.equal(result.delimiter, '\t');
  assert.equal(result.totalCols, 2);
  assert.deepEqual(result.rows[0], ['a', 'b']);
  assert.deepEqual(result.rows[1], ['x,y\nz', 'w']);
});

test('sniff: CRLF records resolve across a quoted newline', () => {
  const result = views.parseDelimited('a;b\r\n"x,y\r\nz,w";c');
  assert.equal(result.delimiter, ';');
  assert.equal(result.totalCols, 2);
  assert.deepEqual(result.rows[1], ['x,y\r\nz,w', 'c']);
});

test('sniff: blank records neither vote nor consume the sniff window', () => {
  const text = '\n'.repeat(30) + 'a;b;c\n1;2;3';
  const result = views.parseDelimited(text);
  assert.equal(result.delimiter, ';');
  assert.equal(result.totalRows, 32, 'the parser still keeps the blank rows');
  assert.deepEqual(result.rows[30], ['a', 'b', 'c']);
});

test('sniff: escaped quotes do not close a field early', () => {
  const result = views.parseDelimited('"say ""a;b""";c\n1;2');
  assert.equal(result.delimiter, ';');
  assert.deepEqual(result.rows[0], ['say "a;b"', 'c']);
});

test('parseDelimited: single column falls back to comma', () => {
  const result = views.parseDelimited('alpha\nbeta\ngamma');
  assert.equal(result.delimiter, ',');
  assert.deepEqual(result.rows, [['alpha'], ['beta'], ['gamma']]);
  assert.equal(result.totalCols, 1);
});

test('parseDelimited: explicit delimiter overrides sniffing', () => {
  const result = views.parseDelimited('a;b,c\n1;2,3', { delimiter: ';' });
  assert.equal(result.delimiter, ';');
  assert.deepEqual(result.rows[0], ['a', 'b,c']);
});

test('parseDelimited: ragged rows are padded to the widest row', () => {
  const result = views.parseDelimited('a,b,c\n1\n2,3');
  assert.deepEqual(result.rows, [['a', 'b', 'c'], ['1', '', ''], ['2', '3', '']]);
  assert.equal(result.totalCols, 3);
});

test('parseDelimited: rows beyond the row cap are counted but not stored', () => {
  const lines = [];
  for (let i = 0; i < 600; i += 1) lines.push(i + ',x');
  const result = views.parseDelimited(lines.join('\n'));
  assert.equal(result.rows.length, 500);
  assert.equal(result.totalRows, 600);
  assert.equal(result.rowsTruncated, true);
  assert.deepEqual(result.rows[499], ['499', 'x']);
});

test('parseDelimited: columns beyond the column cap are reported and dropped', () => {
  const cells = [];
  for (let i = 0; i < 60; i += 1) cells.push('c' + i);
  const result = views.parseDelimited(cells.join(','));
  assert.equal(result.rows[0].length, 50);
  assert.equal(result.rows[0][49], 'c49');
  assert.equal(result.totalCols, 50);
  assert.equal(result.colsTruncated, true);
});

test('parseDelimited: overlength cells are truncated and flagged', () => {
  const long = 'a'.repeat(2005);
  const result = views.parseDelimited(long + ',b');
  assert.equal(result.rows[0][0].length, 2000);
  assert.equal(result.rows[0][1], 'b');
  assert.equal(result.cellsTruncated, true);
});

test('parseDelimited: normal cells do not set the truncation flag', () => {
  const result = views.parseDelimited('a,b\n1,2');
  assert.equal(result.cellsTruncated, false);
});

test('formatHex: zero bytes yields no lines', () => {
  const result = views.formatHex(new Uint8Array(0));
  assert.deepEqual(result.lines, []);
  assert.equal(result.shownBytes, 0);
  assert.equal(result.totalBytes, 0);
  assert.equal(result.truncated, false);
});

test('formatHex: exactly 16 bytes fills one aligned line', () => {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = i;
  const result = views.formatHex(bytes);
  assert.equal(result.lines.length, 1);
  assert.equal(
    result.lines[0],
    '00000000  00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f  |................|',
  );
  assert.equal(result.shownBytes, 16);
  assert.equal(result.totalBytes, 16);
  assert.equal(result.truncated, false);
});

test('formatHex: 17 bytes renders a short, padded second line', () => {
  const bytes = new Uint8Array(17);
  for (let i = 0; i < 17; i += 1) bytes[i] = i;
  const result = views.formatHex(bytes);
  assert.equal(result.lines.length, 2);
  assert.ok(result.lines[0].endsWith('|................|'));
  assert.ok(result.lines[1].startsWith('00000010  10'));
  assert.ok(result.lines[1].endsWith('|.|'));
  // The hex panel must stay the same width so the ASCII column aligns.
  assert.equal(result.lines[1].indexOf('|'), result.lines[0].indexOf('|'));
  assert.equal(result.shownBytes, 17);
});

test('formatHex: printable ASCII kept, others become dots', () => {
  const bytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x20, 0x7e, 0x7f, 0x41]);
  const result = views.formatHex(bytes);
  assert.ok(result.lines[0].endsWith('|MZ.. ~.A|'));
});

test('formatHex: offset only moves the address label', () => {
  const bytes = new Uint8Array([0x41, 0x42]);
  const result = views.formatHex(bytes, { offset: 0x100 });
  assert.ok(result.lines[0].startsWith('00000100  41 42'));
  assert.equal(result.totalBytes, 2);
  assert.equal(result.shownBytes, 2);
});

test('formatHex: limit truncates output and keeps totalBytes', () => {
  const bytes = new Uint8Array(20);
  const result = views.formatHex(bytes, { limit: 16 });
  assert.equal(result.lines.length, 1);
  assert.equal(result.shownBytes, 16);
  assert.equal(result.totalBytes, 20);
  assert.equal(result.truncated, true);
});

test('formatHex: limit larger than input is not truncated', () => {
  const result = views.formatHex(new Uint8Array(4), { limit: 1024 });
  assert.equal(result.shownBytes, 4);
  assert.equal(result.lines.length, 1);
  assert.equal(result.truncated, false);
});

test('formatHex: accepts plain arrays', () => {
  const result = views.formatHex([0x4d, 0x5a]);
  assert.ok(result.lines[0].startsWith('00000000  4d 5a'));
});
