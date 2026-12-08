'use strict';
// Pure geometry for the Mermaid diagram zoom lightbox. Nothing here touches
// the DOM: files.js owns the <svg> and feeds these functions the diagram's
// base viewBox plus the stage's pixel size. Keeping the arithmetic separate
// makes containment, anchoring and pan clamping unit-testable without a
// browser (see test/mermaid-zoom.test.js).
//
// Model: the SVG's viewBox is always stage-shaped (`view.w / view.h` equals
// `stageW / stageH`). The stage letterbox therefore never moves as the user
// zooms, one viewBox unit is `100 / scale` CSS pixels, and the anchored point
// stays under the pointer at every scale.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AppMermaidZoom = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MIN_SCALE = 0.25;
  const MAX_SCALE = 4;

  const finite = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const validRect = (rect) => {
    if (!rect || typeof rect !== 'object') return false;
    const x = finite(rect.x);
    const y = finite(rect.y);
    const w = finite(rect.w);
    const h = finite(rect.h);
    return x !== null && y !== null && w !== null && h !== null && w > 0 && h > 0;
  };

  const copyRect = (rect) => ({ x: rect.x, y: rect.y, w: rect.w, h: rect.h });

  // An SVG viewBox is four numbers separated by whitespace and/or commas.
  // Number() accepts exponent forms (1e2) just like SVG parsing does. Anything
  // other than four finite numbers with a positive size is unusable.
  function parseViewBox(str) {
    if (str === null || str === undefined) return null;
    const parts = String(str).trim().split(/[\s,]+/).filter(Boolean);
    if (parts.length !== 4) return null;
    const nums = parts.map((part) => finite(part));
    if (nums.some((n) => n === null)) return null;
    const [x, y, w, h] = nums;
    if (w <= 0 || h <= 0) return null;
    return { x, y, w, h };
  }

  // The dialog never goes below 25% or above 400% of the diagram's own size.
  function clampScale(scale) {
    const n = finite(scale);
    if (n === null) return 1;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, n));
  }

  // Scale is stage pixels per viewBox unit. The stage always fills the
  // viewBox, so it only depends on the window width. Invalid input degrades to
  // 100% (the safe initial state).
  function scaleOf(view, stageW) {
    if (!validRect(view)) return 1;
    const sw = finite(stageW);
    if (sw === null || sw <= 0) return 1;
    return sw / view.w;
  }

  // A stage-shaped window showing the diagram at `scale`, centred on the
  // diagram's own centre. 1:1 therefore means 1 viewBox unit = 1 CSS pixel.
  function viewForScale(base, stageW, stageH, scale) {
    if (!validRect(base)) return null;
    const sw = finite(stageW);
    const sh = finite(stageH);
    if (sw === null || sh === null || sw <= 0 || sh <= 0) return copyRect(base);
    const s = clampScale(scale);
    const w = sw / s;
    const h = sh / s;
    return {
      x: base.x + (base.w - w) / 2,
      y: base.y + (base.h - h) / 2,
      w,
      h,
    };
  }

  // Fit the diagram inside the stage (contain) without padding. The returned
  // window is stage-shaped and centred on the diagram, so its aspect ratio
  // matches the stage exactly and anchored zoom has no dead bands.
  function fitViewBox(base, stageW, stageH) {
    if (!validRect(base)) {
      return { viewBox: base ? copyRect(base) : null, scale: 1 };
    }
    const sw = finite(stageW);
    const sh = finite(stageH);
    if (sw === null || sh === null || sw <= 0 || sh <= 0) {
      return { viewBox: copyRect(base), scale: 1 };
    }
    const scale = clampScale(Math.min(sw / base.w, sh / base.h));
    return {
      viewBox: viewForScale(base, sw, sh, scale),
      scale,
    };
  }

  // Zoom around a stage-relative anchor (0..1). The anchor keeps its screen
  // position; an invalid anchor zooms around the centre. Position is not
  // clamped here so anchored zooming stays natural; dragging is clamped by
  // panViewBox and the fit/actual buttons re-centre.
  function zoomViewBox(view, stageW, stageH, factor, anchorX, anchorY) {
    if (!validRect(view)) return null;
    const sw = finite(stageW);
    const sh = finite(stageH);
    const f = finite(factor);
    if (sw === null || sh === null || sw <= 0 || sh <= 0 || f === null || f <= 0) {
      return copyRect(view);
    }
    const clampAnchor = (value) => {
      const n = finite(value);
      if (n === null) return 0.5;
      return Math.min(1, Math.max(0, n));
    };
    const ax = clampAnchor(anchorX);
    const ay = clampAnchor(anchorY);
    const scale = clampScale(scaleOf(view, sw) * f);
    const w = sw / scale;
    const h = sh / scale;
    const anchorViewX = view.x + ax * view.w;
    const anchorViewY = view.y + ay * view.h;
    return {
      x: anchorViewX - ax * w,
      y: anchorViewY - ay * h,
      w,
      h,
    };
  }

  // Translate the visible window by a fraction of its own size. A positive
  // ratio moves the window right/down (the picture appears to move left/up),
  // so a pointer drag passes dxPx / stageWidth without negating it. The window
  // can never leave the diagram: when it is smaller than the base it stays
  // inside, and when it is at least as large it is locked on the diagram's
  // centre (so an oversized picture cannot be dragged into a corner).
  function panViewBox(view, base, dxRatio, dyRatio) {
    if (!validRect(view)) return null;
    if (!validRect(base)) return copyRect(view);
    const dx = finite(dxRatio);
    const dy = finite(dyRatio);
    const x = view.x - (dx === null ? 0 : dx) * view.w;
    const y = view.y - (dy === null ? 0 : dy) * view.h;
    const axis = (value, start, span, size) => {
      if (size >= span) return start + (span - size) / 2;
      return Math.min(start + span - size, Math.max(start, value));
    };
    return {
      x: axis(x, base.x, base.w, view.w),
      y: axis(y, base.y, base.h, view.h),
      w: view.w,
      h: view.h,
    };
  }

  return {
    MIN_SCALE,
    MAX_SCALE,
    parseViewBox,
    clampScale,
    scaleOf,
    viewForScale,
    fitViewBox,
    zoomViewBox,
    panViewBox,
  };
});
