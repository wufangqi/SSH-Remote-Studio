'use strict';
// Pure helpers behind the read-only in-app PDF preview. These tests pin the
// size/extension gate, whitespace-tolerant base64 decoding, page clamping and
// the zoom/fit boundaries. No dependency, DOM or network is involved.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'src');

function loadPdfReading() {
  const context = vm.createContext({ window: {}, console, Uint8Array, Int16Array, Number, Math });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'pdf-reading.js'), 'utf8'), context, {
    filename: 'pdf-reading.js',
  });
  return context.window.AppPdfReading;
}

const pdf = loadPdfReading();
const LIMIT = 20 * 1024 * 1024;

test('pdf names match by final extension, case-insensitively', () => {
  assert.equal(pdf.isPdfName('/home/report.pdf'), true);
  assert.equal(pdf.isPdfName('/home/REPORT.PDF'), true);
  assert.equal(pdf.isPdfName('C:/docs/a.Pdf'), true);
  assert.equal(pdf.isPdfName('/home/report.pdf.txt'), false);
  assert.equal(pdf.isPdfName('/home/pdf'), false);
  assert.equal(pdf.isPdfName('/home/.pdf'), true);
  assert.equal(pdf.isPdfName(null), false);
  assert.equal(pdf.isPdfName(42), false);
});

test('only pdf entries within the 20 MiB cap are previewable', () => {
  assert.equal(pdf.canPreviewPdf({ path: '/a.pdf', size: 0 }), true);
  assert.equal(pdf.canPreviewPdf({ path: '/a.pdf', size: LIMIT }), true, 'the cap is inclusive');
  assert.equal(pdf.canPreviewPdf({ path: '/a.pdf', size: LIMIT + 1 }), false);
  assert.equal(pdf.canPreviewPdf({ path: '/a.txt', size: 10 }), false);
  assert.equal(pdf.canPreviewPdf(null), false);
  assert.equal(pdf.canPreviewPdf({ path: '/a.pdf' }), true, 'an unknown size defers to the backend');
});

test('base64 decoding tolerates wrapped whitespace', () => {
  const expected = Buffer.from('%PDF-1.7\n', 'utf8');
  const encoded = expected.toString('base64');
  const wrapped = `${encoded.slice(0, 4)}\r\n${encoded.slice(4, 8)}\t ${encoded.slice(8)}`;
  const bytes = pdf.base64ToBytes(wrapped);
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(bytes), expected);
});

test('base64 decoding handles padding, empty input and invalid characters', () => {
  assert.equal(pdf.base64ToBytes('').length, 0);
  assert.deepEqual([...pdf.base64ToBytes('QQ==')], [0x41]);
  assert.deepEqual([...pdf.base64ToBytes('QUI=')], [0x41, 0x42]);
  assert.deepEqual([...pdf.base64ToBytes('QUJD')], [0x41, 0x42, 0x43]);
  assert.deepEqual([...pdf.base64ToBytes('QUJD\n')], [0x41, 0x42, 0x43]);
  assert.equal(pdf.base64ToBytes('QU*D'), null, 'invalid characters reject the string');
  assert.equal(pdf.base64ToBytes('Q'), null, 'a lone character cannot form a byte');
  assert.equal(pdf.base64ToBytes('QQ==='), null, 'more than two padding characters is invalid');
  assert.equal(pdf.base64ToBytes('QQ=A'), null, 'padding is only valid at the end');
  assert.equal(pdf.base64ToBytes(null), null);
});

test('base64 decoding never throws on hostile input', () => {
  const samples = ['====', 'A===', 'AA=A', '\u0000', '😀', 'A'.repeat(1001), ' /+9'];
  for (const sample of samples) {
    assert.doesNotThrow(() => pdf.base64ToBytes(sample));
  }
});

test('page clamping stays inside 1..total', () => {
  assert.equal(pdf.clampPage(1, 5), 1);
  assert.equal(pdf.clampPage(0, 5), 1);
  assert.equal(pdf.clampPage(-3, 5), 1);
  assert.equal(pdf.clampPage(5, 5), 5);
  assert.equal(pdf.clampPage(9, 5), 5);
  assert.equal(pdf.clampPage(2.9, 5), 2);
  assert.equal(pdf.clampPage('3', '5'), 3);
  assert.equal(pdf.clampPage(NaN, 5), 1);
  assert.equal(pdf.clampPage(2, 0), 1, 'an unknown total still yields a safe page');
});

test('page labels normalize invalid documents', () => {
  const label = (page, total) => JSON.stringify(pdf.formatPageLabel(page, total));
  assert.equal(label(2, 7), JSON.stringify({ page: 2, total: 7 }));
  assert.equal(label(99, 7), JSON.stringify({ page: 7, total: 7 }));
  assert.equal(label(0, 0), JSON.stringify({ page: 0, total: 0 }));
  assert.equal(label(1, 'x'), JSON.stringify({ page: 0, total: 0 }));
});

test('fit-width computes a clamped page-to-container ratio', () => {
  assert.equal(pdf.fitWidthScale(600, 300), 0.5);
  assert.equal(pdf.fitWidthScale(600, 2400), 4, 'fit does not exceed the 400% ceiling');
  assert.equal(pdf.fitWidthScale(6000, 300), 0.25, 'fit does not go below the 25% floor');
  assert.equal(pdf.fitWidthScale(600, 300, 0.5, 2), 0.5);
  assert.equal(pdf.fitWidthScale(0, 300), 0.25);
  assert.equal(pdf.fitWidthScale(600, 0), 0.25);
  assert.equal(pdf.fitWidthScale(NaN, NaN), 0.25);
  assert.equal(pdf.fitWidthScale(700, 350), 0.5);
});

test('zoom multiplies and clamps to 0.25–4', () => {
  assert.equal(pdf.zoomScale(1, 1.25), 1.25);
  assert.equal(pdf.zoomScale(0.25, 0.5), 0.25);
  assert.equal(pdf.zoomScale(4, 2), 4);
  assert.equal(pdf.zoomScale(1, 0.8), 0.8);
  assert.equal(pdf.zoomScale(0.3, 0.5), 0.25, 'zoom-out stops at the floor');
  assert.equal(pdf.zoomScale(1, 0), 1, 'a zero factor is ignored');
  assert.equal(pdf.zoomScale('x', 1.25), 1.25);
  assert.equal(pdf.zoomScale(NaN, NaN), 1);
});

test('zoom output is rounded to three decimals', () => {
  assert.equal(pdf.zoomScale(0.3333, 1.25), 0.417);
  assert.equal(pdf.fitWidthScale(700, 333), 0.476);
});

test('helpers are pure: repeated calls and shared inputs stay unchanged', () => {
  const entry = { path: '/a.pdf', size: 123 };
  const before = JSON.stringify(entry);
  assert.equal(pdf.canPreviewPdf(entry), true);
  assert.equal(pdf.canPreviewPdf(entry), true);
  assert.equal(JSON.stringify(entry), before);

  const encoded = 'JVBERi0xLjc=';
  const first = pdf.base64ToBytes(encoded);
  const second = pdf.base64ToBytes(encoded);
  assert.notEqual(first, second, 'each call returns its own buffer');
  first[0] = 0;
  assert.notEqual(second[0], 0, 'mutating one result never affects another');
});

test('the module exports stable limits', () => {
  assert.equal(pdf.MAX_PDF_BYTES, LIMIT);
  assert.equal(pdf.MIN_SCALE, 0.25);
  assert.equal(pdf.MAX_SCALE, 4);
  assert.equal(pdf.ZOOM_STEP, 1.25);
});
