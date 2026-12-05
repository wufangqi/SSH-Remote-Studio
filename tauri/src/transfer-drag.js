'use strict';
// Pointer-based internal drag controller for the transfer station.
//
// HTML5 dragstart/dataTransfer is deliberately not used: pointer events keep
// the same path on WebView2/WebKitGTK, let us hit-test folders and blank tree
// space, and avoid dropping into unrelated browser UI. Only external OS files
// use Tauri's native drag events (handled by transfer.js).
(function () {
  const THRESHOLD = 4;
  const state = {
    active: false,
    initialized: false,
    startX: 0,
    startY: 0,
    pointerId: null,
    kind: null,
    row: null,
    card: null,
    payload: null,
    target: null,
    suppressNextClickUntil: 0,
    listenersBound: false,
  };

  function point(event) {
    return { x: event.clientX, y: event.clientY };
  }

  function clearHighlights() {
    for (const row of $all('.tree-node.transfer-drop-hot, .tree-node.transfer-drop-disabled')) {
      row.classList.remove('transfer-drop-hot', 'transfer-drop-disabled');
    }
    const pane = $('#tree-pane');
    if (pane) pane.classList.remove('transfer-drop-cwd');
    for (const id of ['#transfer-drop', '#transfer-compact-drop']) {
      const node = $(id);
      if (node) node.classList.remove('drag-over');
    }
  }

  function label(text, x, y, warn) {
    const node = $('#transfer-drop-label');
    const textNode = $('#transfer-drop-label-text');
    if (!node || !textNode) return;
    node.hidden = false;
    node.classList.toggle('warn', !!warn);
    textNode.textContent = text;
    node.style.transform = `translate3d(${Math.round(x + 16)}px, ${Math.round(y + 20)}px, 0)`;
  }

  function clearLabel() {
    const node = $('#transfer-drop-label');
    if (node) node.hidden = true;
  }

  function ghost(visible, text, count, x, y) {
    const node = $('#transfer-drag-ghost');
    const textNode = $('#transfer-drag-ghost-text');
    const countNode = $('#transfer-drag-ghost-count');
    if (!node) return;
    node.hidden = !visible;
    if (textNode) textNode.textContent = text || '';
    if (countNode) countNode.textContent = count ? String(count) : '';
    if (visible) node.style.transform = `translate3d(${Math.round(x + 14)}px, ${Math.round(y + 14)}px, 0)`;
  }

  function cleanup() {
    if (!state.active && !state.payload) return;
    clearHighlights();
    clearLabel();
    ghost(false);
    document.body.classList.remove('transfer-dragging');
    for (const card of $all('.transfer-card.dragging')) card.classList.remove('dragging');
    state.active = false;
    state.payload = null;
    state.target = null;
    state.row = null;
    state.card = null;
    state.kind = null;
    state.pointerId = null;
  }

  function cancel() {
    if (!state.active && state.pointerId === null) return;
    state.suppressNextClickUntil = Date.now() + 400;
    cleanup();
    state.startX = 0;
    state.startY = 0;
    state.pointerId = null;
  }

  function sourcePayload(row) {
    if (!App.files || typeof App.files.entriesForDrag !== 'function') return null;
    const data = App.files.entriesForDrag(row);
    if (!data) return null;
    if (data.kind === 'dir') return { kind: 'dir' };
    if (!data.entries || !data.entries.length) return null;
    return { kind: 'source', entries: data.entries };
  }

  function trayPayload(card) {
    if (!App.transfer) return null;
    const ids = App.transfer.idsForCard(card) || [];
    const entries = App.transfer.entriesForIds(ids)
      .filter((entry) => entry.status === 'ready');
    if (!entries.length) return null;
    return { kind: 'tray', ids: entries.map((entry) => entry.id), entries };
  }

  function targetAt(x, y) {
    if (typeof document.elementFromPoint !== 'function') return null;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return null;
    if (state.payload && state.payload.kind === 'source') {
      const panel = $('#transfer-panel');
      if (panel && panel.contains(hit)) return { type: 'tray' };
      return null;
    }
    if (state.payload && state.payload.kind === 'tray') {
      if (!hit.closest || !hit.closest('#tree-pane')) return null;
      const activeId = App.files && typeof App.files.targetId === 'function'
        ? App.files.targetId() : App.state.activeId;
      if (!activeId) return null;
      const availability = App.transfer.targetAvailability(activeId);
      const folder = hit.closest('.tree-node[data-kind="dir"]');
      const dir = folder ? folder.dataset.path : App.state.cwd;
      if (!dir) return null;
      return {
        type: 'dir',
        connectionId: activeId,
        dir,
        folder,
        availability,
      };
    }
    return null;
  }

  function paintTarget(target, x, y) {
    clearHighlights();
    state.target = target;
    if (!target) {
      clearLabel();
      return;
    }
    if (target.type === 'tray') {
      for (const id of ['#transfer-drop', '#transfer-compact-drop']) {
        const node = $(id);
        if (node) node.classList.add('drag-over');
      }
      label(t('transfer.drop.release', { n: state.payload.entries.length }), x, y);
      return;
    }
    const available = target.availability && target.availability.ok;
    if (target.folder) {
      target.folder.classList.add(available ? 'transfer-drop-hot' : 'transfer-drop-disabled');
    } else {
      const pane = $('#tree-pane');
      if (pane) pane.classList.add('transfer-drop-cwd');
    }
    if (available) {
      label(t('transfer.target.uploadTo', { dir: target.dir }), x, y);
    } else {
      const name = target.availability ? target.availability.name : '';
      label(
        target.availability && target.availability.reason === 'local'
          ? t('transfer.target.local')
          : t('transfer.target.offline', { name }),
        x,
        y,
        true,
      );
    }
  }

  function activate(event) {
    let payload = null;
    if (state.kind === 'source') {
      payload = sourcePayload(state.row);
      if (payload && payload.kind === 'dir') {
        App.toast(t('transfer.drag.folder'), { type: 'warn' });
        state.suppressNextClickUntil = Date.now() + 400;
        detach();
        cleanup();
        return false;
      }
    } else if (state.kind === 'tray') {
      payload = trayPayload(state.card);
    }
    if (!payload) {
      detach();
      cancel();
      return false;
    }
    state.payload = payload;
    state.active = true;
    document.body.classList.add('transfer-dragging');
    if (state.kind === 'tray' && state.card) state.card.classList.add('dragging');
    const count = state.kind === 'source' ? payload.entries.length : payload.ids.length;
    const text = state.kind === 'source'
      ? t('transfer.drag.sourceCount', { n: count })
      : t('transfer.drag.trayCount', { n: count });
    ghost(true, text, count, event.clientX, event.clientY);
    paintTarget(targetAt(event.clientX, event.clientY), event.clientX, event.clientY);
    return true;
  }

  function onPointerMove(event) {
    if (state.pointerId === null) return;
    if (!state.active) {
      const distance = Math.abs(event.clientX - state.startX) + Math.abs(event.clientY - state.startY);
      if (distance < THRESHOLD) return;
      event.preventDefault();
      if (!activate(event)) return;
    }
    if (state.kind === 'tray' && state.card) {
      state.card.classList.add('dragging');
    }
    const count = state.kind === 'source' ? state.payload.entries.length : state.payload.ids.length;
    const text = state.kind === 'source'
      ? t('transfer.drag.sourceCount', { n: count })
      : t('transfer.drag.trayCount', { n: count });
    ghost(true, text, count, event.clientX, event.clientY);
    paintTarget(targetAt(event.clientX, event.clientY), event.clientX, event.clientY);
  }

  async function onPointerUp(event) {
    const wasActive = state.active;
    const target = state.target;
    const payload = state.payload;
    detach();
    if (!wasActive) {
      // The pointer started on a row/card and never crossed the threshold:
      // leave the original click intact.
      cleanup();
      return;
    }
    event.preventDefault();
    state.suppressNextClickUntil = Date.now() + 400;
    cleanup();
    if (!target || !payload) return;
    if (payload.kind === 'source' && target.type === 'tray') {
      await App.transfer.addFromFiles({
        targetId: App.files && typeof App.files.targetId === 'function'
          ? App.files.targetId() : App.state.activeId,
        entries: payload.entries,
      });
      return;
    }
    if (payload.kind === 'tray' && target.type === 'dir') {
      if (!target.availability || !target.availability.ok) {
        App.toast(
          target.availability && target.availability.reason === 'local'
            ? t('transfer.target.local')
            : t('transfer.target.offline', { name: target.availability ? target.availability.name : '' }),
          { type: 'warn' },
        );
        return;
      }
      await App.transfer.sendEntriesTo(target.connectionId, target.dir, payload.ids);
    }
  }

  function detach() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('blur', onBlur);
    state.startX = 0;
    state.startY = 0;
    state.pointerId = null;
  }

  function onPointerCancel() {
    detach();
    cancel();
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    if (!state.active && state.pointerId === null) return;
    event.preventDefault();
    event.stopPropagation();
    detach();
    cancel();
  }

  function onBlur() {
    if (state.pointerId === null) return;
    detach();
    cancel();
  }

  function onPointerDown(event) {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (state.active) return;
    const overlay = $('#modal-overlay');
    if (overlay && !overlay.hidden) return;
    if (event.target.closest('.transfer-menu')) return;
    if (event.target.closest('#transfer-list .transfer-card')) {
      const card = event.target.closest('.transfer-card');
      if (event.target.closest('button, input, label, .transfer-check')) return;
      start(event, 'tray', card);
      return;
    }
    const row = event.target.closest('#tree .tree-node');
    if (row) {
      if (event.target.closest('button, input, label, .twisty, .tree-check')) return;
      if (!App.files || !App.files.isTargetAlive || !App.files.isTargetAlive(App.files.targetId())) return;
      start(event, 'source', row);
    }
  }

  function start(event, kind, element) {
    state.startX = event.clientX;
    state.startY = event.clientY;
    state.pointerId = event.pointerId;
    state.kind = kind;
    if (kind === 'tray') state.card = element;
    else state.row = element;
    state.active = false;
    state.payload = null;
    state.target = null;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
  }

  function init() {
    if (state.initialized) return;
    state.initialized = true;
    document.addEventListener('pointerdown', onPointerDown);
    // A drag must never turn into the row's click action (open/expand/select).
    document.addEventListener('click', (event) => {
      const until = state.suppressNextClickUntil;
      if (!until || Date.now() >= until) return;
      // Only the row/card click that follows a drag is synthetic; a modal or
      // toolbar click made soon after must still work normally.
      if (!event.target || typeof event.target.closest !== 'function') return;
      if (!event.target.closest('#tree .tree-node, .transfer-card')) return;
      state.suppressNextClickUntil = 0;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  App.transferDrag = {
    init,
    cancel,
    isActive() { return state.active; },
  };
})();