'use strict';
// Unit tests for the DOM-free Mermaid zoom geometry. The dialog wiring in
// files.js is covered separately in renderer-ui.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const zoom = require('../src/mermaid-zoom.js');

const close = (actual, expected, eps = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} ~= ${expected}`);
};

test('parseViewBox accepts space, comma, mixed separators and exponents', () => {
  assert.deepEqual(zoom.parseViewBox('0 0 100 50'), { x: 0, y: 0, w: 100, h: 50 });
  assert.deepEqual(zoom.parseViewBox('0,0,100,50'), { x: 0, y: 0, w: 100, h: 50 });
  assert.deepEqual(zoom.parseViewBox(' -12.5, 4 320\t200 '), { x: -12.5, y: 4, w: 320, h: 200 });
  assert.deepEqual(zoom.parseViewBox('0, 0, 10, 10,'), { x: 0, y: 0, w: 10, h: 10 });
  assert.deepEqual(zoom.parseViewBox('1e2 2.5e1 3E1 4e-1'), { x: 100, y: 25, w: 30, h: 0.4 });
});

test('parseViewBox rejects wrong counts, non-finite values and non-positive sizes', () => {
  assert.equal(zoom.parseViewBox(''), null);
  assert.equal(zoom.parseViewBox('0 0 100'), null);
  assert.equal(zoom.parseViewBox('0 0 100 50 1'), null);
  assert.equal(zoom.parseViewBox('0 0 NaN 50'), null);
  assert.equal(zoom.parseViewBox('0 0 Infinity 50'), null);
  assert.equal(zoom.parseViewBox('0 0 0 50'), null);
  assert.equal(zoom.parseViewBox('0 0 50 -1'), null);
  assert.equal(zoom.parseViewBox(null), null);
  assert.equal(zoom.parseViewBox(undefined), null);
});

test('clampScale keeps [0.25, 4] and treats garbage as 100%', () => {
  assert.equal(zoom.clampScale(1), 1);
  assert.equal(zoom.clampScale(0.1), 0.25);
  assert.equal(zoom.clampScale(9), 4);
  assert.equal(zoom.clampScale('2'), 2);
  assert.equal(zoom.clampScale(NaN), 1);
  assert.equal(zoom.clampScale(Infinity), 1);
  assert.equal(zoom.clampScale(undefined), 1);
});

test('scaleOf is stage width / view width and degrades to 1', () => {
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 400, h: 300 }, 800), 2);
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 200, h: 150 }, 800), 4);
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 1600, h: 1200 }, 800), 0.5);
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 0, h: 50 }, 800), 1);
  assert.equal(zoom.scaleOf(null, 800), 1);
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 400, h: 300 }, 0), 1);
  assert.equal(zoom.scaleOf({ x: 0, y: 0, w: 400, h: 300 }, Infinity), 1);
});

test('fitViewBox fits a wide diagram and keeps a stage-shaped window', () => {
  const base = { x: 10, y: 20, w: 800, h: 200 };
  const fit = zoom.fitViewBox(base, 1000, 600);
  assert.equal(fit.scale, 1.25, '1000 / 800 limits the fit');
  assert.equal(fit.viewBox.w, 1000 / 1.25);
  assert.equal(fit.viewBox.h, 600 / 1.25);
  assert.equal(fit.viewBox.w / fit.viewBox.h, 1000 / 600, 'the window matches the stage ratio');
  close(fit.viewBox.x + fit.viewBox.w / 2, base.x + base.w / 2);
  close(fit.viewBox.y + fit.viewBox.h / 2, base.y + base.h / 2);
});

test('fitViewBox fits a tall diagram by height with no padding', () => {
  const base = { x: 0, y: 0, w: 100, h: 400 };
  const fit = zoom.fitViewBox(base, 900, 500);
  assert.equal(fit.scale, 500 / 400);
  assert.equal(fit.viewBox.w, 900 / fit.scale);
  assert.equal(fit.viewBox.h, 500 / fit.scale);
  assert.equal(fit.viewBox.w / fit.viewBox.h, 900 / 500);
  close(fit.viewBox.x, base.x + (base.w - fit.viewBox.w) / 2);
  close(fit.viewBox.y, base.y + (base.h - fit.viewBox.h) / 2);
});

test('fitViewBox clamps the scale to 25%..400% and returns base on bad stages', () => {
  const huge = zoom.fitViewBox({ x: 0, y: 0, w: 10000, h: 10000 }, 100, 100);
  assert.equal(huge.scale, 0.25);
  assert.equal(huge.viewBox.w, 400);
  assert.equal(huge.viewBox.h, 400);
  const tiny = zoom.fitViewBox({ x: 0, y: 0, w: 10, h: 10 }, 1000, 1000);
  assert.equal(tiny.scale, 4);
  assert.equal(tiny.viewBox.w, 250);

  const base = { x: 3, y: 4, w: 30, h: 50 };
  const bad = zoom.fitViewBox(base, 0, 600);
  assert.deepEqual(bad, { viewBox: base, scale: 1 });
  assert.notEqual(bad.viewBox, base, 'the base is copied, never aliased');
  assert.deepEqual(zoom.fitViewBox(null, 100, 100), { viewBox: null, scale: 1 });
});

test('viewForScale centres a stage-shaped window on the diagram', () => {
  const base = { x: 100, y: 50, w: 800, h: 400 };
  const half = zoom.viewForScale(base, 800, 600, 0.5);
  assert.equal(half.w, 1600);
  assert.equal(half.h, 1200);
  assert.equal(half.w / half.h, 800 / 600);
  close(half.x, 100 + (800 - 1600) / 2);
  close(half.y, 50 + (400 - 1200) / 2);

  const actual = zoom.viewForScale(base, 800, 600, 1);
  assert.equal(actual.w, 800);
  assert.equal(actual.h, 600);
  assert.equal(actual.x, 100, '1:1 keeps one unit per CSS pixel');
  assert.equal(actual.y, -50);
});

test('viewForScale clamps 25%..400% and degrades safely', () => {
  const base = { x: 0, y: 0, w: 800, h: 400 };
  const min = zoom.viewForScale(base, 800, 600, 0.01);
  assert.equal(min.w, 3200);
  assert.equal(min.h, 2400);
  const max = zoom.viewForScale(base, 800, 600, 100);
  assert.equal(max.w, 200);
  assert.equal(max.h, 150);
  const badScale = zoom.viewForScale(base, 800, 600, NaN);
  assert.equal(badScale.w, 800, 'garbage scale means 100%');
  assert.equal(badScale.h, 600);
  assert.deepEqual(zoom.viewForScale(base, 0, 600, 1), base);
  assert.notEqual(zoom.viewForScale(base, 0, 600, 1), base);
  assert.equal(zoom.viewForScale(null, 800, 600, 1), null);
});

test('zoomViewBox keeps the anchored point fixed while scaling', () => {
  const view = { x: 100, y: 100, w: 800, h: 600 }; // 100% in an 800x600 stage
  const out = zoom.zoomViewBox(view, 800, 600, 1.5, 0.25, 0.75);
  assert.equal(zoom.scaleOf(out, 800), 1.5);
  assert.equal(out.w, 800 / 1.5);
  assert.equal(out.h, 600 / 1.5);
  close(out.x + 0.25 * out.w, 100 + 0.25 * 800);
  close(out.y + 0.75 * out.h, 100 + 0.75 * 600);
});

test('zoomViewBox centre anchor grows symmetrically', () => {
  const view = { x: 0, y: 0, w: 800, h: 600 };
  const out = zoom.zoomViewBox(view, 800, 600, 2, 0.5, 0.5);
  assert.equal(zoom.scaleOf(out, 800), 2);
  assert.equal(out.w, 400);
  assert.equal(out.h, 300);
  close(out.x, 200);
  close(out.y, 150);
});

test('zoomViewBox clamps to 25% and 400% and clamps the anchor', () => {
  const view = { x: 0, y: 0, w: 800, h: 600 };
  const tiny = zoom.zoomViewBox(view, 800, 600, 0.01, 0.5, 0.5);
  assert.equal(zoom.scaleOf(tiny, 800), 0.25);
  assert.equal(tiny.w, 3200);
  const huge = zoom.zoomViewBox(view, 800, 600, 100, 0.5, 0.5);
  assert.equal(zoom.scaleOf(huge, 800), 4);
  assert.equal(huge.w, 200);

  const low = zoom.zoomViewBox(view, 800, 600, 2, -3, 5);
  const edge = zoom.zoomViewBox(view, 800, 600, 2, 0, 1);
  assert.deepEqual(low, edge, 'out-of-range anchors clamp to the nearest edge');
  assert.equal(edge.x, 0);
  assert.equal(edge.y, 300);
});

test('zoomViewBox treats a missing anchor as the centre and bad input safely', () => {
  const view = { x: 0, y: 0, w: 800, h: 600 };
  const centre = zoom.zoomViewBox(view, 800, 600, 2);
  close(centre.x, 200);
  close(centre.y, 150);
  assert.equal(centre.w, 400);

  for (const factor of [NaN, Infinity, 0, -1]) {
    const copy = zoom.zoomViewBox(view, 800, 600, factor, 0.5, 0.5);
    assert.deepEqual(copy, view);
    assert.notEqual(copy, view, 'a copy is returned, not the input');
  }
  assert.deepEqual(zoom.zoomViewBox(view, 0, 600, 2, 0.5, 0.5), view);
  assert.equal(zoom.zoomViewBox(null, 800, 600, 2, 0, 0), null);
});

test('panViewBox moves by a fraction of the visible window', () => {
  const base = { x: 0, y: 0, w: 100, h: 100 };
  const view = { x: 10, y: 10, w: 50, h: 50 };
  const out = zoom.panViewBox(view, base, 0.1, -0.2);
  close(out.x, 5);
  close(out.y, 20);
  assert.equal(out.w, 50);
  assert.equal(out.h, 50);
});

test('panViewBox clamps a smaller window inside the diagram', () => {
  const base = { x: 0, y: 0, w: 100, h: 100 };
  const view = { x: 10, y: 10, w: 50, h: 50 };
  assert.equal(zoom.panViewBox(view, base, -10, 10).x, 50);
  assert.equal(zoom.panViewBox(view, base, -10, 10).y, 0);
  assert.equal(zoom.panViewBox(view, base, 10, -10).x, 0);
  assert.equal(zoom.panViewBox(view, base, 10, -10).y, 50);
});

test('panViewBox locks an oversized window on the diagram centre', () => {
  const base = { x: 0, y: 0, w: 100, h: 100 };
  const view = { x: -50, y: -25, w: 200, h: 150 };
  for (const [dx, dy] of [[10, 10], [-10, -10], [NaN, Infinity]]) {
    const out = zoom.panViewBox(view, base, dx, dy);
    assert.equal(out.x, -50, 'an oversized x window cannot be dragged away');
    assert.equal(out.y, -25, 'an oversized y window cannot be dragged away');
  }
  // One axis can still pan while the other is locked.
  const mixed = zoom.panViewBox({ x: -50, y: 10, w: 200, h: 50 }, base, 10, -10);
  assert.equal(mixed.x, -50);
  assert.equal(mixed.y, 50);
});

test('panViewBox ignores bad deltas and copies invalid input safely', () => {
  const base = { x: 0, y: 0, w: 100, h: 100 };
  const view = { x: 10, y: 10, w: 50, h: 50 };
  const noX = zoom.panViewBox(view, base, NaN, 0.1);
  assert.equal(noX.x, 10, 'an invalid x delta leaves x untouched');
  assert.equal(noX.y, 5, 'the valid y delta still applies');
  assert.deepEqual(zoom.panViewBox(view, base, Infinity, undefined), view);
  assert.deepEqual(zoom.panViewBox(view, null, 1, 1), view);
  assert.equal(zoom.panViewBox(null, base, 1, 1), null);
});

test('all helpers are pure: inputs are never mutated', () => {
  const base = Object.freeze({ x: 1, y: 2, w: 100, h: 50 });
  const view = Object.freeze({ x: 1, y: 2, w: 80, h: 60 });
  zoom.fitViewBox(base, 500, 400);
  zoom.viewForScale(base, 500, 400, 1.5);
  zoom.zoomViewBox(view, 500, 400, 1.5, 0.25, 0.75);
  zoom.panViewBox(view, base, 0.3, -0.4);
  assert.deepEqual(base, { x: 1, y: 2, w: 100, h: 50 });
  assert.deepEqual(view, { x: 1, y: 2, w: 80, h: 60 });
});
