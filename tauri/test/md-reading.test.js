'use strict';
// Unit tests for the DOM-free reading helpers. The DOM wiring in files.js is
// covered separately in renderer-ui.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const reading = require('../src/md-reading.js');

test('clampRatio: clamps, treats NaN as top and keeps the bounds', () => {
  assert.equal(reading.clampRatio(0.25), 0.25);
  assert.equal(reading.clampRatio(-2), 0);
  assert.equal(reading.clampRatio(3), 1);
  assert.equal(reading.clampRatio(0), 0);
  assert.equal(reading.clampRatio(1), 1);
  assert.equal(reading.clampRatio(NaN), 0);
  assert.equal(reading.clampRatio(undefined), 0);
  assert.equal(reading.clampRatio('0.5'), 0.5);
});

test('scrollTopToRatio: normal range, short document and zero height', () => {
  assert.equal(reading.scrollTopToRatio(0, 1000, 200), 0);
  assert.equal(reading.scrollTopToRatio(400, 1000, 200), 0.5);
  assert.equal(reading.scrollTopToRatio(800, 1000, 200), 1);
  assert.equal(reading.scrollTopToRatio(900, 1000, 200), 1, 'overscroll clamps');
  // No scroll range (scrollHeight <= clientHeight) divides by 1.
  assert.equal(reading.scrollTopToRatio(0, 50, 50), 0);
  assert.equal(reading.scrollTopToRatio(10, 50, 50), 1);
  assert.equal(reading.scrollTopToRatio(NaN, 1000, 200), 0);
});

test('ratioToScrollTop: inverse mapping and clamping', () => {
  assert.equal(reading.ratioToScrollTop(0, 1000, 200), 0);
  assert.equal(reading.ratioToScrollTop(0.5, 1000, 200), 400);
  assert.equal(reading.ratioToScrollTop(1, 1000, 200), 800);
  assert.equal(reading.ratioToScrollTop(-1, 1000, 200), 0);
  assert.equal(reading.ratioToScrollTop(2, 1000, 200), 800);
  assert.equal(reading.ratioToScrollTop(0.5, 50, 50), 0.5);
});

test('escapeFindQuery escapes every regex metacharacter', () => {
  assert.equal(reading.escapeFindQuery('a.b*c?'), 'a\\.b\\*c\\?');
  assert.equal(reading.escapeFindQuery('[x](y){z}+'), '\\[x\\]\\(y\\)\\{z\\}\\+');
  assert.equal(reading.escapeFindQuery('a\\b^c$d|e'), 'a\\\\b\\^c\\$d\\|e');
  assert.equal(reading.escapeFindQuery('中文'), '中文');
  assert.equal(reading.escapeFindQuery(null), '');
});

test('smartCaseFlags: uppercase ASCII turns case sensitivity on', () => {
  assert.equal(reading.smartCaseFlags('abc'), 'gi');
  assert.equal(reading.smartCaseFlags('Abc'), 'g');
  assert.equal(reading.smartCaseFlags('ABC'), 'g');
  assert.equal(reading.smartCaseFlags('中文'), 'gi');
  assert.equal(reading.smartCaseFlags(''), 'gi');
});

test('outlineIndent: normalizes to the shallowest level and caps depth', () => {
  assert.equal(reading.outlineIndent(1, 1), 0);
  assert.equal(reading.outlineIndent(2, 1), 1);
  assert.equal(reading.outlineIndent(6, 1), 5);
  assert.equal(reading.outlineIndent(4, 2), 2);
  assert.equal(reading.outlineIndent(3, 3), 0);
  assert.equal(reading.outlineIndent(6, 1, 3), 3);
  assert.equal(reading.outlineIndent(6, 1, 0), 0);
  assert.equal(reading.outlineIndent(-1, 2), 0);
  assert.equal(reading.outlineIndent(NaN, 1), 0);
  assert.equal(reading.outlineIndent(3, NaN), 0);
  assert.equal(reading.outlineIndent(8, 1, NaN), 5);
});

test('mapRangeSegments: splits a range across text nodes', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  const segments = [
    { node: a, start: 0, length: 5 },
    { node: b, start: 5, length: 3 },
  ];
  assert.deepEqual(reading.mapRangeSegments(segments, 3, 7), [
    { node: a, start: 3, end: 5 },
    { node: b, start: 0, end: 2 },
  ]);
  assert.deepEqual(reading.mapRangeSegments(segments, 0, 8), [
    { node: a, start: 0, end: 5 },
    { node: b, start: 0, end: 3 },
  ]);
  assert.deepEqual(reading.mapRangeSegments(segments, 5, 6), [
    { node: b, start: 0, end: 1 },
  ]);
});

test('mapRangeSegments: empty, invalid and out-of-range input is ignored', () => {
  const node = { id: 'n' };
  const segments = [{ node, start: 10, length: 5 }];
  assert.deepEqual(reading.mapRangeSegments(segments, 0, 5), []);
  assert.deepEqual(reading.mapRangeSegments(segments, 20, 30), []);
  assert.deepEqual(reading.mapRangeSegments(segments, 5, 5), []);
  assert.deepEqual(reading.mapRangeSegments(segments, 10, 10), []);
  assert.deepEqual(reading.mapRangeSegments(segments, NaN, 12), []);
  assert.deepEqual(reading.mapRangeSegments(null, 0, 5), []);
  assert.deepEqual(reading.mapRangeSegments([{ node: null, start: 0, length: 5 }], 0, 5), []);
  assert.deepEqual(reading.mapRangeSegments([{ node, start: 0, length: 0 }], 0, 5), []);
  // Negative offsets clip against the segment, never producing negative ones.
  assert.deepEqual(reading.mapRangeSegments(segments, -5, 12), [
    { node, start: 0, end: 2 },
  ]);
});