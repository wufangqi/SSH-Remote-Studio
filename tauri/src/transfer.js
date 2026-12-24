'use strict';
// File transfer station: persistent panel, backend snapshot/events, file
// selection, staging, conflict resolution and settings. The backend owns all
// transfer state; localStorage stores only panel width/collapse preferences.
(function () {
  const api = window.api;
  const WIDTH_KEY = 'srs.transferWidth';
  const COLLAPSED_KEY = 'srs.transferCollapsed';
  const PLAIN_NOTICE_KEY = 'srs.transferPlainNotice';
  const MIN_WIDTH = 280;
  const MAX_WIDTH = 520;
  const DEFAULT_WIDTH = 320;
  const MAX_STAGE_BYTES = 512 * 1024 * 1024;

  const state = {
    settings: { stationDir: '', quotaBytes: 10 * 1024 * 1024 * 1024 },
    activeDir: '',
    fallback: false,
    degraded: false,
    initError: null,
    entries: [],
    jobs: new Map(),
    selected: new Set(),
    removed: new Set(), // tombstones for late events after an entry was removed
    anchor: null,
    width: DEFAULT_WIDTH,
    collapsed: false,
    drawerOpen: false,
    initialized: false,
    initializing: false,
    ready: false,
    pending: [],
    channel: null,
    snapshotSeq: 0,
    menuEntryId: null,
    lastTargets: new Map(), // entryId -> {connectionId, targetDir, targetPath}
    nativeActive: false,
    stagingSeq: 0,
  };

  function clampWidth(value) {
    const width = Number(value);
    if (!Number.isFinite(width)) return DEFAULT_WIDTH;
    return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
  }

  function readPref(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function writePref(key, value) {
    try { localStorage.setItem(key, String(value)); } catch { /* ignore */ }
  }

  function isDrawerMode() {
    return typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 1099px)').matches;
  }

  function connectionById(id) {
    return (App.state.connections || []).find((connection) => connection.id === id) || null;
  }

  function connectionLabel(id) {
    if (!id) return '';
    const connection = connectionById(id);
    return (connection && (connection.name || connection.username)) || id;
  }

  function sessionConnected(id) {
    if (!id) return false;
    const session = App.state.sessions && App.state.sessions[id];
    return !!session && session.state === 'connected';
  }

  function sourceLabel(entry) {
    return entry.connectionId ? connectionLabel(entry.connectionId) : t('transfer.local.badge');
  }

  function sourceKind(entry) {
    return entry.sourceKind || 'remote';
  }

  function isLocalSource(entry) {
    return sourceKind(entry) !== 'remote';
  }

  function errorText(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    const code = error.code || '';
    // The editor's ECONFLICT copy is about a stale save; transfer conflicts
    // carry their own target-path message and must not reuse it.
    if (code === 'ECONFLICT' && error.message) return error.message;
    if (code === 'ETOOLARGE' && !error.size && error.message) return error.message;
    if (code && hasText('err.' + code)) return t('err.' + code, error);
    return error.message || t('transfer.status.error');
  }

  function entryById(id) {
    return state.entries.find((entry) => entry.id === id) || null;
  }

  function jobsForEntry(entryId) {
    return [...state.jobs.values()].filter((job) => job.entryId === entryId);
  }

  function activeJob(entryId) {
    const jobs = jobsForEntry(entryId)
      .filter((job) => job.state === 'queued' || job.state === 'running')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return jobs[0] || null;
  }

  function jobPercent(job) {
    if (!job) return 0;
    const total = Number(job.total) || 0;
    const bytes = Number(job.bytes) || 0;
    if (total <= 0) return 0;
    return Math.min(100, Math.max(0, Math.round((bytes * 100) / total)));
  }

  function activeJobCount() {
    return [...state.jobs.values()].filter((job) => job.state === 'queued' || job.state === 'running').length;
  }

  function selectedEntriesForFiles() {
    if (App.files && typeof App.files.selectedEntries === 'function') {
      return App.files.selectedEntries();
    }
    return [];
  }

  function entryOrder() {
    return [...state.entries].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  function totalBytes() {
    return state.entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
  }

  function pruneSelection() {
    const ids = new Set(state.entries.map((entry) => entry.id));
    for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
    if (state.anchor && !ids.has(state.anchor)) state.anchor = null;
  }

  // ------ panel state / preference persistence ------
  function applyPanelState() {
    const drawer = isDrawerMode();
    if (!drawer) state.drawerOpen = false;
    const panel = $('#transfer-panel');
    const resizer = $('#transfer-resizer');
    const toggle = $('#btn-transfer-toggle');
    const collapse = $('#transfer-collapse');
    if (!panel) return;
    document.body.classList.toggle('transfer-drawer', drawer);
    document.body.classList.toggle('transfer-panel-open', !drawer && !state.collapsed);
    document.body.classList.toggle('transfer-drawer-open', drawer && state.drawerOpen);
    panel.classList.toggle('collapsed', !drawer && state.collapsed);
    panel.classList.toggle('open', drawer && state.drawerOpen);
    if (resizer) resizer.hidden = drawer || state.collapsed;
    const expanded = drawer ? state.drawerOpen : !state.collapsed;
    if (toggle) {
      toggle.classList.toggle('active', expanded);
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggle.title = t(expanded ? 'transfer.collapse' : 'transfer.expand');
      toggle.setAttribute('aria-label', toggle.title);
    }
    if (collapse) {
      collapse.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      const key = drawer ? (state.drawerOpen ? 'transfer.close' : 'transfer.expand')
        : (state.collapsed ? 'transfer.expand' : 'transfer.collapse');
      collapse.title = t(key);
      collapse.setAttribute('aria-label', collapse.title);
    }
    const offscreen = drawer && !state.drawerOpen;
    try { panel.inert = offscreen; } catch { /* older webview */ }
    panel.setAttribute('aria-hidden', offscreen ? 'true' : 'false');
    const scrim = $('#transfer-scrim');
    if (scrim) {
      scrim.hidden = !(drawer && state.drawerOpen);
      scrim.classList.toggle('open', drawer && state.drawerOpen);
    }
    document.documentElement.style.setProperty('--transfer-w', `${state.width}px`);
  }

  function togglePanel() {
    if (isDrawerMode()) state.drawerOpen = !state.drawerOpen;
    else state.collapsed = !state.collapsed;
    if (!isDrawerMode()) writePref(COLLAPSED_KEY, state.collapsed ? '1' : '0');
    applyPanelState();
    closeMenu();
    if (App.ai && typeof App.ai.notifyTransferManualToggle === 'function') {
      App.ai.notifyTransferManualToggle();
    }
  }

  // Programmatic collapse/restore (used by AI drawer space budgeting). Does
  // not persist user preference unless persist is explicitly requested.
  function setCollapsed(next, opts) {
    const persist = !opts || opts.persist !== false;
    const collapsed = !!next;
    if (isDrawerMode()) {
      state.drawerOpen = !collapsed;
    } else {
      state.collapsed = collapsed;
      if (persist) writePref(COLLAPSED_KEY, state.collapsed ? '1' : '0');
    }
    applyPanelState();
  }

  function closeDrawer() {
    if (!state.drawerOpen) return;
    state.drawerOpen = false;
    closeMenu();
    applyPanelState();
  }

  function bindResizer() {
    const resizer = $('#transfer-resizer');
    if (!resizer) return;
    let drag = null;
    const move = (event) => {
      if (!drag) return;
      state.width = clampWidth(drag.startWidth + (drag.startX - event.clientX));
      document.documentElement.style.setProperty('--transfer-w', `${state.width}px`);
    };
    const end = () => {
      if (!drag) return;
      drag = null;
      resizer.classList.remove('active');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      writePref(WIDTH_KEY, state.width);
    };
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || isDrawerMode()) return;
      event.preventDefault();
      drag = { startX: event.clientX, startWidth: state.width };
      resizer.classList.add('active');
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
    });
    resizer.addEventListener('dblclick', () => {
      state.width = DEFAULT_WIDTH;
      document.documentElement.style.setProperty('--transfer-w', `${state.width}px`);
      writePref(WIDTH_KEY, state.width);
    });
  }

  // ------ rendering ------
  function renderStorageWarning() {
    const warning = $('#transfer-init-warning');
    if (!warning) return;
    const visible = !!state.initError;
    warning.hidden = !visible;
    if (!visible) return;
    const title = $('#transfer-init-warning-title');
    const detail = $('#transfer-init-warning-detail');
    if (title) {
      title.textContent = t(state.degraded
        ? 'transfer.settings.degradedTitle'
        : 'transfer.settings.fallbackTitle');
    }
    if (detail) {
      detail.textContent = state.degraded
        ? t('transfer.settings.degradedDetail')
        : t('transfer.settings.fallbackDetail', { dir: state.activeDir || '—' });
    }
  }

  function renderHeader() {
    renderStorageWarning();
    const stats = $('#transfer-stats');
    if (stats) {
      stats.textContent = t('transfer.stats', {
        n: state.entries.length,
        size: fmtBytes(totalBytes()),
      });
    }
    const count = $('#transfer-count');
    if (count) {
      count.textContent = String(state.entries.length);
      count.hidden = state.entries.length === 0;
    }
    const clear = $('#transfer-clear');
    if (clear) clear.disabled = state.entries.length === 0;
    const drop = $('#transfer-drop');
    const compact = $('#transfer-compact-drop');
    const empty = state.entries.length === 0;
    if (drop) drop.hidden = !empty;
    if (compact) compact.hidden = empty;
  }

  function targetChips(entry) {
    const wrap = el('span', { class: 'transfer-targets' });
    const job = activeJob(entry.id);
    if (job && job.kind === 'send') {
      wrap.append(el('span', { class: 'transfer-target busy', title: job.connectionId || '' },
        `${connectionLabel(job.connectionId)} ${jobPercent(job)}%`));
    }
    const seen = new Set();
    for (const delivery of entry.deliveries || []) {
      if (!delivery || seen.has(delivery.connectionId)) continue;
      seen.add(delivery.connectionId);
      wrap.append(el('span', {
        class: 'transfer-target done',
        title: t('transfer.target.uploadTo', { dir: delivery.targetDir || '' }),
      }, `${connectionLabel(delivery.connectionId)} ✓`));
    }
    const failed = jobsForEntry(entry.id)
      .filter((candidate) => candidate.kind === 'send'
        && ['failed', 'interrupted', 'cancelled'].includes(candidate.state)
        && candidate.connectionId && !seen.has(candidate.connectionId))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    if (failed) {
      wrap.append(el('span', {
        class: 'transfer-target fail',
        title: failed.error ? errorText(failed.error) : t('transfer.entry.sendFailed'),
      }, `${connectionLabel(failed.connectionId)} ${t('transfer.target.failed')}`));
    }
    if (!wrap.children.length) {
      wrap.append(el('span', { class: 'transfer-target none' }, t('transfer.entry.noTargets')));
    }
    return wrap;
  }

  function retryAllowed(entry) {
    if (activeJob(entry.id)) return false;
    if (entry.status === 'error' || entry.status === 'missing') {
      return sourceKind(entry) !== 'localStaged';
    }
    const job = activeJob(entry.id);
    if (job && job.state === 'failed') return true;
    return !!(entry.error && state.lastTargets.has(entry.id));
  }

  function entryStatus(entry) {
    const job = activeJob(entry.id);
    if (job && job.kind === 'fetch') {
      const percent = jobPercent(job);
      const label = t(job.state === 'queued' ? 'transfer.status.queued' : 'transfer.status.fetching');
      return { text: t('transfer.status.percent', { status: label, percent }), busy: true, percent, job };
    }
    if (job && job.kind === 'send') {
      const percent = jobPercent(job);
      const label = t(job.state === 'queued' ? 'transfer.status.queued' : 'transfer.status.sending');
      return { text: `${t('transfer.status.percent', { status: label, percent })} · ${connectionLabel(job.connectionId)}`, busy: true, percent, job };
    }
    if (entry.status === 'fetching') {
      return { text: t('transfer.status.fetching'), busy: true, percent: 0, job: null };
    }
    if (entry.status === 'sending') {
      return { text: t('transfer.status.sending'), busy: true, percent: 0, job: null };
    }
    if (entry.status === 'error') {
      return { text: t('transfer.entry.fetchFailed'), error: true, percent: 0, job: null };
    }
    if (entry.status === 'missing') {
      return { text: t('transfer.status.missing'), error: true, percent: 0, job: null };
    }
    if (entry.error) {
      return { text: t('transfer.entry.sendFailed'), error: true, percent: 0, job: null };
    }
    return { text: t('transfer.status.ready'), ok: true, percent: 0, job: null };
  }

  function buildCard(entry) {
    const selected = state.selected.has(entry.id);
    const card = el('article', {
      class: 'transfer-card' + (selected ? ' selected' : '') + (entry.status === 'error' ? ' failed' : ''),
      'data-entry-id': entry.id,
      role: 'listitem',
      tabindex: '0',
      'aria-label': `${entry.name}, ${fmtBytes(entry.size)}`,
    });
    const checkbox = el('input', { type: 'checkbox', 'aria-label': t('transfer.select', { name: entry.name }) });
    checkbox.checked = selected;
    card.append(
      el('div', { class: 'transfer-card-top' },
        el('label', { class: 'transfer-check' }, checkbox),
        el('span', { class: 'transfer-file-icon' }, icon('file')),
        el('div', { class: 'transfer-card-title' },
          el('div', { class: 'transfer-card-name', title: entry.name }, entry.name),
          el('div', { class: 'transfer-card-sub', title: entry.sourcePath || '' }, entry.sourcePath || '')),
        el('button', {
          class: 'icon-btn transfer-card-more',
          type: 'button',
          'data-act': 'menu',
          title: t('transfer.menu.more'),
          'aria-label': t('transfer.menu.more'),
          'aria-haspopup': 'menu',
        }, icon('more'))),
      el('div', { class: 'transfer-card-meta' },
        el('span', { class: `transfer-src ${isLocalSource(entry) ? (entry.sourceKind === 'localStaged' ? 'staged' : 'local') : 'remote'}` },
          sourceLabel(entry)),
        el('span', { class: 'transfer-meta-text' }, fmtBytes(entry.size)),
        targetChips(entry)),
      el('div', { class: 'transfer-card-status' },
        el('span', { class: 'transfer-status-text', 'data-role': 'status' }),
        el('button', { class: 'link-btn', type: 'button', 'data-act': 'cancel-fetch', hidden: true }, t('transfer.cancel'))),
      el('progress', { class: 'transfer-progress', max: '100', value: '0', 'data-role': 'progress', hidden: true }),
      el('div', { class: 'transfer-card-error', 'data-role': 'error', hidden: true },
        icon('alert'),
        el('span', { 'data-role': 'error-text' }),
        el('button', { class: 'ghost small', type: 'button', 'data-act': 'retry', hidden: true }, t('transfer.retry'))));
    fillCard(card, entry);
    return card;
  }

  function fillCard(card, entry) {
    if (!card) return;
    const selected = state.selected.has(entry.id);
    card.classList.toggle('selected', selected);
    card.classList.toggle('failed', entry.status === 'error' || !!entry.error);
    card.setAttribute('aria-busy', (activeJob(entry.id) ? 'true' : 'false'));
    const checkbox = card.querySelector('input[type="checkbox"]');
    if (checkbox) checkbox.checked = selected;
    const status = card.querySelector('[data-role="status"]');
    const progress = card.querySelector('[data-role="progress"]');
    const cancel = card.querySelector('[data-act="cancel-fetch"]');
    const errorBox = card.querySelector('[data-role="error"]');
    const errorTextNode = card.querySelector('[data-role="error-text"]');
    const retry = card.querySelector('[data-act="retry"]');
    const targets = card.querySelector('.transfer-targets');
    const view = entryStatus(entry);

    if (status) {
      status.textContent = view.text;
      status.className = 'transfer-status-text' + (view.busy ? ' busy' : view.ok ? ' ok' : view.error ? ' err' : '');
    }
    if (progress) {
      progress.hidden = !view.busy;
      progress.value = String(view.percent || 0);
      progress.setAttribute('aria-valuenow', String(view.percent || 0));
    }
    if (cancel) cancel.hidden = !(view.job && view.job.kind === 'fetch' && (view.job.state === 'queued' || view.job.state === 'running'));
    const error = view.busy ? null : (entry.error || (view.job && view.job.error) || null);
    if (errorBox) errorBox.hidden = !error;
    if (errorTextNode) errorTextNode.textContent = error ? errorText(error) : '';
    if (retry) {
      retry.hidden = view.busy || !retryAllowed(entry);
      retry.textContent = t((entry.status === 'error' || entry.status === 'missing') ? 'transfer.retryFetch' : 'transfer.retrySend');
    }
    if (targets) {
      const next = targetChips(entry);
      targets.replaceWith(next);
    }
  }

  function refreshCard(entryId) {
    const entry = entryById(entryId);
    if (!entry) return;
    const card = $(`#transfer-list .transfer-card[data-entry-id="${entryId}"]`);
    if (card) fillCard(card, entry);
  }

  function renderList() {
    const list = $('#transfer-list');
    if (!list) return;
    pruneSelection();
    list.replaceChildren();
    for (const entry of entryOrder()) list.append(buildCard(entry));
    renderHeader();
    refreshSelectionClasses();
  }

  function refreshSelectionClasses() {
    for (const entry of state.entries) {
      const card = $(`#transfer-list .transfer-card[data-entry-id="${entry.id}"]`);
      if (!card) continue;
      card.classList.toggle('selected', state.selected.has(entry.id));
      const checkbox = card.querySelector('input[type="checkbox"]');
      if (checkbox) checkbox.checked = state.selected.has(entry.id);
    }
  }

  function upsertEntry(entry) {
    if (!entry || !entry.id) return;
    if (state.removed.has(entry.id)) return;
    const index = state.entries.findIndex((item) => item.id === entry.id);
    if (index >= 0 && (state.entries[index].updatedAt || 0) > (entry.updatedAt || 0)) return;
    if (index >= 0) {
      state.entries[index] = entry;
      refreshCard(entry.id);
      renderHeader();
    } else {
      state.entries.push(entry);
      renderList();
    }
  }

  function removeEntryLocal(entryId) {
    state.removed.add(entryId);
    const index = state.entries.findIndex((entry) => entry.id === entryId);
    if (index >= 0) state.entries.splice(index, 1);
    state.selected.delete(entryId);
    state.lastTargets.delete(entryId);
    for (const [jobId, job] of state.jobs) {
      if (job.entryId === entryId) state.jobs.delete(jobId);
    }
    const card = $(`#transfer-list .transfer-card[data-entry-id="${entryId}"]`);
    if (card) card.remove();
    renderHeader();
    refreshSelectionClasses();
  }

  // ------ card selection ------
  function selectCard(entryId, { ctrl = false, shift = false } = {}) {
    const ordered = entryOrder().map((entry) => entry.id);
    if (shift && state.anchor) {
      const from = ordered.indexOf(state.anchor);
      const to = ordered.indexOf(entryId);
      if (from >= 0 && to >= 0) {
        const [start, end] = from < to ? [from, to] : [to, from];
        for (let index = start; index <= end; index += 1) state.selected.add(ordered[index]);
      }
    } else if (ctrl) {
      if (state.selected.has(entryId)) state.selected.delete(entryId);
      else state.selected.add(entryId);
      state.anchor = entryId;
    } else {
      state.selected.clear();
      state.selected.add(entryId);
      state.anchor = entryId;
    }
    refreshSelectionClasses();
  }

  function idsForCard(card) {
    if (!card) return [];
    const id = card.dataset.entryId;
    if (state.selected.has(id) && state.selected.size > 1) return [...state.selected];
    return [id];
  }

  function entriesForIds(ids) {
    return ids.map((id) => entryById(id)).filter(Boolean);
  }

  // ------ popover menu ------
  function closeMenu() {
    const menu = $('#transfer-menu');
    if (menu) menu.hidden = true;
    state.menuEntryId = null;
  }

  function openMenu(entry, anchor) {
    const menu = $('#transfer-menu');
    if (!menu || !entry) return;
    closeMenu();
    state.menuEntryId = entry.id;
    const items = [];
    if (retryAllowed(entry)) {
      items.push({
        label: t(entry.status === 'error' || entry.status === 'missing' ? 'transfer.menu.retryFetch' : 'transfer.menu.retrySend'),
        icon: 'refresh',
        act: () => retryEntry(entry.id),
      });
    }
    const target = state.lastTargets.get(entry.id);
    if (target && entry.status === 'ready' && !retryAllowed(entry)) {
      items.push({
        label: t('transfer.retrySend'),
        icon: 'upload',
        act: () => sendEntriesTo(target.connectionId, target.targetDir, [entry.id]),
      });
    }
    const activeId = App.state.activeId;
    if (entry.status === 'ready' && activeId && sessionConnected(activeId) && App.state.cwd) {
      items.push({
        label: t('transfer.target.uploadTo', { dir: App.state.cwd }),
        icon: 'folder',
        act: () => sendEntriesTo(activeId, App.state.cwd, [entry.id]),
      });
    }
    if (items.length) items.push({ sep: true });
    items.push({
      label: t('transfer.menu.remove'),
      icon: 'trash',
      danger: true,
      act: () => removeEntry(entry.id),
    });

    menu.replaceChildren();
    menu.append(el('div', { class: 'transfer-menu-head', title: entry.name }, entry.name));
    for (const item of items) {
      if (item.sep) {
        menu.append(el('div', { class: 'transfer-menu-sep' }));
        continue;
      }
      menu.append(el('button', {
        class: 'transfer-menu-item' + (item.danger ? ' danger' : ''),
        type: 'button',
        role: 'menuitem',
        onclick: () => {
          closeMenu();
          item.act();
        },
      }, icon(item.icon), el('span', {}, item.label)));
    }
    menu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const left = Math.min(window.innerWidth - box.width - 8, Math.max(8, rect.right - box.width));
    let top = rect.bottom + 4;
    if (top + box.height > window.innerHeight - 8) top = Math.max(8, rect.top - box.height - 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  // ------ adding sources ------
  function notifyAddResult(result) {
    if (!result) return;
    const added = Array.isArray(result.added) ? result.added : [];
    const rejected = Array.isArray(result.rejected) ? result.rejected : [];
    for (const entry of added) upsertEntry(entry);
    if (added.length === 1) {
      App.toast(t('transfer.add.addedSingle', { name: added[0].name }), { type: 'success', timeout: 2600 });
    } else if (added.length > 1) {
      App.toast(t('transfer.add.added', { n: added.length }), { type: 'success' });
    }
    if (rejected.length) {
      const folderOnly = rejected.every((item) => /directory|文件夹/i.test(item.message || ''));
      const first = rejected[0];
      App.toast(folderOnly ? t('transfer.target.folder')
        : t('transfer.add.rejected', { n: rejected.length }),
      {
        type: 'warn',
        title: t('transfer.add.failed'),
        timeout: 5200,
      });
      if (!folderOnly && first) {
        App.toast(errorText(first), { type: 'error', title: first.path, timeout: 6000 });
      }
    }
    if (!added.length && !rejected.length) {
      App.toast(t('transfer.add.failed'), { type: 'warn' });
    }
  }

  async function addFromFiles({ targetId, entries }) {
    const list = Array.isArray(entries) ? entries.filter((entry) => entry && entry.path) : [];
    if (!list.length) {
      App.toast(t('transfer.add.noSelection'), { type: 'info' });
      return;
    }
    const local = !targetId || targetId === 'local';
    if (!local && !sessionConnected(targetId)) {
      App.toast(t('transfer.add.needSession', { name: connectionLabel(targetId) }), { type: 'warn' });
      return;
    }
    try {
      const result = local
        ? await api.transfer.addLocalVirtual(list.map((entry) => entry.path))
        : await api.transfer.addRemote(targetId, list.map((entry) => entry.path));
      notifyAddResult(result);
      if (result && Array.isArray(result.added) && result.added.length
        && App.files && typeof App.files.clearTransferSelection === 'function') {
        App.files.clearTransferSelection();
      }
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.add.failed'), timeout: 6000 });
    }
  }

  async function addNative(paths) {
    const list = Array.isArray(paths) ? paths.filter((path) => typeof path === 'string' && path) : [];
    if (!list.length) return;
    try {
      const result = await api.transfer.addLocalNative(list);
      notifyAddResult(result);
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.add.failed'), timeout: 6000 });
    }
  }

  async function addSelectedFromFiles() {
    if (!App.files || typeof App.files.selectedEntries !== 'function') return;
    const entries = selectedEntriesForFiles();
    if (!entries.length) {
      App.toast(t('transfer.add.noSelection'), { type: 'info' });
      return;
    }
    const targetId = typeof App.files.targetId === 'function' ? App.files.targetId() : App.state.activeId;
    await addFromFiles({ targetId, entries });
  }

  // ------ staging local <input type=file> ------
  function stagingRow(name) {
    const host = $('#transfer-staging');
    if (!host) return null;
    const bar = el('progress', { max: '100', value: '0' });
    const row = el('div', { class: 'transfer-stage-row', role: 'status' },
      icon('upload'),
      el('span', { class: 'transfer-stage-name', title: name }, name),
      bar);
    host.append(row);
    return { row, bar };
  }

  function clearStagingRows() {
    const host = $('#transfer-staging');
    if (host) host.replaceChildren();
  }

  async function stageFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (files.length > 1) App.toast(t('transfer.stage.queue', { n: files.length }), { type: 'info' });
    for (const file of files) {
      if (!file || typeof file.size !== 'number') continue;
      if (file.size > MAX_STAGE_BYTES) {
        App.toast(t('transfer.stage.tooLarge', { size: fmtBytes(file.size), max: fmtBytes(MAX_STAGE_BYTES) }), {
          type: 'warn',
          title: file.name,
        });
        continue;
      }
      const ui = stagingRow(file.name);
      try {
        const entry = await api.transfer.stageFile(file, {
          onProgress: (sent, total) => {
            if (!ui) return;
            const percent = total > 0 ? Math.round((sent * 100) / total) : 100;
            ui.bar.value = String(percent);
          },
        });
        if (entry && entry.id) upsertEntry(entry);
        if (ui) {
          ui.bar.value = '100';
          ui.row.remove();
        }
        App.toast(t('transfer.stage.done', { name: file.name }), { type: 'success', timeout: 2400 });
      } catch (error) {
        if (ui) ui.row.remove();
        App.toast(errorText(error), { type: 'error', title: t('transfer.stage.failed', { name: file.name }), timeout: 6000 });
      }
    }
    const input = $('#transfer-file-input');
    if (input) input.value = '';
  }

  // ------ native Tauri file drops ------
  function dropLabel(text, x, y, warn = false) {
    const label = $('#transfer-drop-label');
    const textNode = $('#transfer-drop-label-text');
    if (!label || !textNode) return;
    label.hidden = false;
    label.classList.toggle('warn', !!warn);
    textNode.textContent = text;
    label.style.transform = `translate3d(${Math.round(x + 16)}px, ${Math.round(y + 20)}px, 0)`;
  }

  function clearDropLabel() {
    const label = $('#transfer-drop-label');
    if (label) label.hidden = true;
  }

  function highlightNative(inside) {
    state.nativeActive = inside;
    for (const id of ['#transfer-drop', '#transfer-compact-drop']) {
      const node = $(id);
      if (node) node.classList.toggle('drag-over', inside);
    }
    if (!inside) clearDropLabel();
  }

  function nativePoint(payload) {
    const position = payload && payload.position;
    if (!position) return null;
    const ratio = (typeof window.devicePixelRatio === 'number' && window.devicePixelRatio) || 1;
    return { x: Number(position.x) / ratio, y: Number(position.y) / ratio };
  }

  function nativeInsidePanel(payload) {
    const point = nativePoint(payload);
    if (!point || typeof document.elementFromPoint !== 'function') return false;
    const hit = document.elementFromPoint(point.x, point.y);
    const panel = $('#transfer-panel');
    return !!(hit && panel && panel.contains(hit));
  }

  function bindNativeDrag() {
    if (!api || typeof api.on !== 'function') return;
    let paths = [];
    const over = (payload) => {
      const list = payload && Array.isArray(payload.paths) ? payload.paths : paths;
      if (payload && Array.isArray(payload.paths)) paths = payload.paths;
      const inside = nativeInsidePanel(payload);
      highlightNative(inside);
      if (inside) {
        const point = nativePoint(payload) || { x: 0, y: 0 };
        dropLabel(t('transfer.drop.release', { n: list.length || 1 }), point.x, point.y);
      }
    };
    api.on('tauri://drag-enter', over);
    api.on('tauri://drag-over', over);
    api.on('tauri://drag-leave', () => highlightNative(false));
    api.on('tauri://drag-drop', (payload) => {
      const inside = nativeInsidePanel(payload);
      const list = payload && Array.isArray(payload.paths) ? payload.paths : [];
      highlightNative(false);
      if (!inside || !list.length) return;
      addNative(list);
    });
  }

  // ------ send flow / conflicts ------
  function joinRemote(dir, name) {
    const base = String(dir || '/').replace(/\/+$/, '');
    return base ? `${base}/${name}` : `/${name}`;
  }

  function targetAvailability(connectionId) {
    if (!connectionId || connectionId === 'local') {
      return { ok: false, reason: 'local', name: t('transfer.local.badge') };
    }
    const connection = connectionById(connectionId);
    const name = (connection && (connection.name || connection.username)) || connectionId;
    if (!sessionConnected(connectionId)) {
      return { ok: false, reason: 'offline', name };
    }
    return { ok: true, reason: 'ok', name };
  }

  function conflictActionName(item, entry) {
    return item.targetPath || joinRemote('', entry.name);
  }

  function askConflict(item, entry) {
    return new Promise((resolve) => {
      const overlay = $('#modal-overlay');
      const modal = $('#modal');
      const previous = document.activeElement;
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        overlay.hidden = true;
        modal.replaceChildren();
        overlay.onclick = null;
        document.removeEventListener('keydown', onKey);
        if (previous && previous.isConnected && typeof previous.focus === 'function') {
          setTimeout(() => previous.focus(), 0);
        }
        resolve(value);
      };
      const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        finish({ cancel: true });
      };

      const overwriteAllowed = !!item.overwriteAllowed && item.kind !== 'dir';
      const skipInput = el('input', { type: 'radio', name: 'transfer-conflict-action', value: 'skip' });
      skipInput.checked = true;
      const overwriteInput = el('input', { type: 'radio', name: 'transfer-conflict-action', value: 'overwrite' });
      overwriteInput.disabled = !overwriteAllowed;
      const renameInputRadio = el('input', { type: 'radio', name: 'transfer-conflict-action', value: 'rename' });
      const renameName = el('input', {
        type: 'text',
        value: item.suggestedName || '',
        spellcheck: 'false',
        'aria-label': t('transfer.conflict.renameLabel'),
      });

      const choice = (input, title, desc, disabled = false) => {
        const label = el('label', { class: 'transfer-choice' + (input.checked ? ' checked' : '') + (disabled ? ' disabled' : '') },
          input,
          el('div', { class: 'transfer-choice-body' },
            el('div', { class: 'transfer-choice-title' }, title),
            el('div', { class: 'transfer-choice-desc' }, desc)));
        if (disabled) label.classList.add('disabled');
        return label;
      };

      const skipChoice = choice(skipInput, t('transfer.conflict.skip'), t('transfer.conflict.skipDesc'));
      const overwriteChoice = choice(
        overwriteInput,
        t('transfer.conflict.overwrite'),
        overwriteAllowed ? t('transfer.conflict.overwriteDesc') : t('transfer.conflict.dirOnly'),
        !overwriteAllowed,
      );
      const renameWrap = el('div', { class: 'transfer-rename-wrap', hidden: true }, renameName);
      const renameChoice = choice(renameInputRadio, t('transfer.conflict.rename'), t('transfer.conflict.renameDesc'));

      const applyAll = el('input', { type: 'checkbox' });
      const applyLabel = el('label', { class: 'transfer-apply-all' }, applyAll, t('transfer.conflict.applyAll'));

      const choices = el('div', { class: 'transfer-choice-list' },
        skipChoice, overwriteChoice, renameChoice, renameWrap);

      const sync = () => {
        const value = (choices.querySelector('input[name="transfer-conflict-action"]:checked') || {}).value || 'skip';
        for (const [input, node] of [
          [skipInput, skipChoice],
          [overwriteInput, overwriteChoice],
          [renameInputRadio, renameChoice],
        ]) {
          node.classList.toggle('checked', input.checked);
        }
        renameWrap.hidden = value !== 'rename';
        if (value === 'rename') setTimeout(() => renameName.focus(), 0);
      };
      choices.addEventListener('change', sync);

      const body = el('div', {},
        el('p', { class: 'modal-sub' }, t('transfer.conflict.sub')),
        el('dl', { class: 'transfer-conflict-grid' },
          el('dt', {}, t('transfer.conflict.source')),
          el('dd', {}, entry ? entry.sourcePath || entry.name : ''),
          el('dt', {}, t('transfer.conflict.target')),
          el('dd', {}, item.targetPath || conflictActionName(item, entry || {})),
          el('dt', {}, t('transfer.conflict.size')),
          el('dd', {}, fmtBytes(entry ? entry.size : item.size))),
        !overwriteAllowed
          ? el('div', { class: 'transfer-note' }, icon('alert'), el('span', {}, t('transfer.conflict.dirOnly')))
          : null,
        choices,
        applyLabel);

      const foot = el('div', { class: 'modal-foot' },
        el('button', {
          class: 'ghost',
          type: 'button',
          onclick: () => finish({ cancel: true }),
        }, t('transfer.conflict.cancel')),
        el('button', {
          class: 'primary',
          type: 'button',
          onclick: () => {
            const value = (choices.querySelector('input[name="transfer-conflict-action"]:checked') || {}).value || 'skip';
            let newName = null;
            if (value === 'rename') {
              newName = String(renameName.value || '').trim();
              if (!newName) {
                App.toast(t('transfer.conflict.renameRequired'), { type: 'warn' });
                renameName.focus();
                return;
              }
              if (/[\\/]/.test(newName)) {
                App.toast(t('transfer.conflict.renameRequired'), { type: 'warn' });
                renameName.focus();
                return;
              }
            }
            finish({ action: value, newName, applyAll: !!applyAll.checked });
          },
        }, t('transfer.conflict.continue')));

      modal.replaceChildren(
        el('div', { class: 'modal-head warn' }, icon('alert'), t('transfer.conflict.title')),
        el('div', { class: 'modal-body' }, body),
        foot);
      modal.style.width = '520px';
      overlay.hidden = false;
      overlay.onclick = (event) => {
        if (event.target === overlay) finish({ cancel: true });
      };
      document.addEventListener('keydown', onKey);
      setTimeout(() => skipInput.focus(), 20);
      sync();
    });
  }

  async function sendEntriesTo(connectionId, targetDir, ids) {
    closeMenu();
    const entryIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!entryIds.length) {
      App.toast(t('transfer.plan.empty'), { type: 'info' });
      return;
    }
    const availability = targetAvailability(connectionId);
    if (!availability.ok) {
      App.toast(availability.reason === 'local'
        ? t('transfer.target.local')
        : t('transfer.target.offline', { name: availability.name }), { type: 'warn' });
      return;
    }
    if (!targetDir) {
      App.toast(t('transfer.target.none'), { type: 'warn' });
      return;
    }
    let plan;
    try {
      plan = await api.transfer.planSend(connectionId, targetDir, entryIds);
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.plan.failed'), timeout: 6000 });
      return;
    }
    if (!plan || !Array.isArray(plan.items) || !plan.items.length) {
      App.toast(t('transfer.plan.empty'), { type: 'warn' });
      return;
    }
    const decisions = [];
    const plannedTargets = [];
    let applyAll = null;
    for (const item of plan.items) {
      const entry = entryById(item.entryId);
      if (!item.exists) {
        plannedTargets.push({ entryId: item.entryId, targetPath: item.targetPath });
        continue;
      }
      let action = null;
      let newName = null;
      const canApply = applyAll
        && (applyAll.action !== 'overwrite' || item.overwriteAllowed);
      if (canApply) {
        action = applyAll.action;
      } else {
        const answer = await askConflict(item, entry);
        if (answer.cancel) {
          App.toast(t('transfer.conflict.cancelled'), { type: 'warn' });
          return;
        }
        action = answer.action;
        newName = answer.newName;
        if (answer.applyAll) applyAll = { action };
      }
      if (action === 'skip') {
        decisions.push({ entryId: item.entryId, action: 'skip', newName: null });
        continue;
      }
      if (action === 'rename') {
        const name = newName || item.suggestedName;
        decisions.push({ entryId: item.entryId, action: 'rename', newName: name });
        plannedTargets.push({ entryId: item.entryId, targetPath: joinRemote(targetDir, name) });
      } else {
        decisions.push({ entryId: item.entryId, action: 'overwrite', newName: null });
        plannedTargets.push({ entryId: item.entryId, targetPath: item.targetPath });
      }
    }
    for (const target of plannedTargets) {
      state.lastTargets.set(target.entryId, {
        connectionId,
        targetDir,
        targetPath: target.targetPath,
      });
    }
    try {
      const started = await api.transfer.executeSend(plan.planId, decisions);
      if (started && Array.isArray(started.jobIds) && started.jobIds.length) {
        App.toast(t('transfer.batch.started', { n: started.jobIds.length }), { type: 'info', timeout: 2200 });
      }
    } catch (error) {
      for (const target of plannedTargets) state.lastTargets.delete(target.entryId);
      App.toast(errorText(error), { type: 'error', title: t('transfer.error'), timeout: 6000 });
    }
  }

  async function cancelFetch(entryId) {
    const job = activeJob(entryId);
    if (!job || job.kind !== 'fetch') return;
    try {
      await api.transfer.cancelJob(job.id);
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.error') });
      return;
    }
    // Product decision: a cancelled fetch removes the entry. cancel_job has
    // already marked the backend job terminal, so remove_entry cannot race it.
    try {
      await api.transfer.removeEntry(entryId);
      removeEntryLocal(entryId);
      App.toast(t('transfer.cancelFetchDone'), { type: 'info' });
    } catch {
      // A concurrent batch/queue may still be unwinding; keep the error entry
      // visible and let the next event/snapshot settle it.
      try { await refreshSnapshot(); } catch { /* keep the current view */ }
    }
  }

  async function retryEntry(entryId) {
    const entry = entryById(entryId);
    if (!entry) return;
    const target = state.lastTargets.get(entryId);
    if (entry.status === 'error' || entry.status === 'missing') {
      if (sourceKind(entry) === 'localStaged') {
        App.toast(t('transfer.retry.unavailable'), { type: 'warn' });
        return;
      }
      try {
        await api.transfer.retryFetch(entryId);
      } catch (error) {
        App.toast(errorText(error), { type: 'error', title: t('transfer.retryFetch') });
      }
      return;
    }
    if (target) {
      await sendEntriesTo(target.connectionId, target.targetDir, [entryId]);
      return;
    }
    App.toast(t('transfer.retry.unavailable'), { type: 'warn' });
  }

  async function removeEntry(entryId) {
    const entry = entryById(entryId);
    if (!entry) return;
    try {
      await api.transfer.removeEntry(entryId);
      removeEntryLocal(entryId);
      App.toast(t('transfer.removed', { name: entry.name }), { type: 'info' });
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.removedFailed') });
    }
  }

  // ------ settings / clear ------
  function openSettings() {
    closeMenu();
    const current = state.settings;
    const dirInput = el('input', { type: 'text', value: current.stationDir || '', spellcheck: 'false' });
    const quotaGb = (Number(current.quotaBytes) || 0) / (1024 * 1024 * 1024);
    const quotaInput = el('input', {
      type: 'number',
      value: String(Math.round(quotaGb * 100) / 100),
      min: '1',
      max: '1024',
      step: '0.1',
    });
    const usage = el('div', { class: 'transfer-usage' });
    const updateUsage = () => {
      const quota = Number(quotaInput.value) || 0;
      usage.textContent = t('transfer.settings.current', {
        size: fmtBytes(totalBytes()),
        quota: `${quota} GB`,
      });
    };
    quotaInput.addEventListener('input', updateUsage);
    updateUsage();

    let dialog = null;
    const clearButton = el('button', {
      class: 'ghost small danger',
      type: 'button',
      onclick: () => {
        if (dialog) dialog.close();
        confirmClear();
      },
    }, icon('trash'), t('transfer.clear'));

    const storageWarning = state.initError
      ? el('div', { class: 'transfer-warn', role: 'alert' },
        icon('alert'),
        el('span', {},
          t(state.degraded ? 'transfer.settings.degradedDetail' : 'transfer.settings.fallbackDetail',
            { dir: state.activeDir || '—' }),
          el('br'),
          el('span', { class: 'transfer-warning-error' }, state.initError)))
      : null;

    const body = el('div', {},
      storageWarning,
      el('div', { class: 'transfer-settings-section' },
        el('div', { class: 'transfer-settings-title' }, t('transfer.settings.storage')),
        el('div', { class: 'field' },
          el('label', {}, t('transfer.settings.dir')),
          dirInput,
          el('div', { class: 'field-hint' }, t('transfer.settings.dirHint'))),
        el('div', { class: 'field' },
          el('label', {}, t('transfer.settings.quota')),
          quotaInput,
          el('div', { class: 'field-hint' }, t('transfer.settings.quotaHint')),
          usage)),
      el('div', { class: 'transfer-settings-section' },
        el('div', { class: 'transfer-settings-title' }, t('transfer.settings.security')),
        el('div', { class: 'transfer-warn' }, icon('shield'), el('span', {}, t('transfer.settings.plain')))),
      el('div', { class: 'transfer-settings-section' },
        el('div', { class: 'transfer-settings-title' }, t('transfer.settings.danger')),
        el('div', { class: 'transfer-danger-zone' },
          el('div', { class: 'transfer-danger-row' },
            el('span', { class: 'transfer-danger-note' }, t('transfer.clear.msg', { n: state.entries.length, size: fmtBytes(totalBytes()) })),
            clearButton))));

    dialog = App.modal({
      title: t('transfer.settings.title'),
      width: 540,
      body,
      buttons: [
        { label: t('cancel'), class: 'ghost', onClick: (close) => close() },
        {
          label: t('transfer.settings.save'),
          class: 'primary',
          onClick: async (close) => {
            const dir = String(dirInput.value || '').trim();
            if (!dir) {
              App.toast(t('transfer.settings.dirRequired'), { type: 'warn' });
              dirInput.focus();
              return;
            }
            const gb = Number(quotaInput.value);
            if (!Number.isFinite(gb) || gb < 1 || gb > 1024) {
              App.toast(t('transfer.settings.invalidQuota'), { type: 'warn' });
              quotaInput.focus();
              return;
            }
            try {
              const saved = await api.transfer.settingsSet(dir, Math.round(gb * 1024 * 1024 * 1024));
              state.settings = saved || { ...current, stationDir: dir, quotaBytes: Math.round(gb * 1024 * 1024 * 1024) };
              close();
              App.toast(t('transfer.settings.saved'), { type: 'success' });
              await refreshSnapshot();
            } catch (error) {
              App.toast(errorText(error), { type: 'error', title: t('transfer.settings.title'), timeout: 6000 });
            }
          },
        },
      ],
    });
  }

  async function confirmClear() {
    if (!state.entries.length) {
      App.toast(t('transfer.clear.empty'), { type: 'info' });
      return;
    }
    const active = activeJobCount();
    const message = t('transfer.clear.msg', { n: state.entries.length, size: fmtBytes(totalBytes()) })
      + (active ? `\n${t('transfer.clear.running', { n: active })}` : '');
    const ok = await App.confirm({
      title: t('transfer.clear.title'),
      message,
      danger: true,
      okLabel: t('transfer.clear.ok'),
    });
    if (!ok) return;
    const removed = state.entries.length;
    try {
      await api.transfer.clear(active > 0);
      state.entries = [];
      state.jobs.clear();
      state.selected.clear();
      state.lastTargets.clear();
      clearStagingRows();
      renderList();
      App.toast(t('transfer.clear.done', { n: removed }), { type: 'success' });
      await refreshSnapshot();
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.clear.title'), timeout: 6000 });
    }
  }

  // ------ events / snapshot ------
  function applySnapshot(snapshot) {
    if (!snapshot) return;
    state.settings = snapshot.settings || state.settings;
    state.activeDir = snapshot.activeDir || '';
    state.fallback = !!snapshot.fallback;
    state.degraded = !!snapshot.degraded;
    state.initError = snapshot.initError || null;
    state.removed.clear();
    state.entries = Array.isArray(snapshot.entries) ? snapshot.entries : [];
    state.jobs = new Map((Array.isArray(snapshot.jobs) ? snapshot.jobs : []).map((job) => [job.id, job]));
    pruneSelection();
    for (const id of [...state.lastTargets.keys()]) {
      if (!state.entries.some((entry) => entry.id === id)) state.lastTargets.delete(id);
    }
    renderList();
    applyPanelState();
  }

  async function refreshSnapshot() {
    const seq = ++state.snapshotSeq;
    const snapshot = await api.transfer.snapshot();
    if (seq !== state.snapshotSeq) return;
    applySnapshot(snapshot);
  }

  function updateJob(job) {
    if (!job || !job.id) return false;
    const existing = state.jobs.get(job.id);
    if (existing && (existing.updatedAt || 0) > (job.updatedAt || 0)) return false;
    state.jobs.set(job.id, job);
    return true;
  }

  function handleEvent(event) {
    if (!event || !event.type) return;
    if (!state.ready) {
      state.pending.push(event);
      return;
    }
    switch (event.type) {
      case 'entryUpdated':
        if (event.entry) upsertEntry(event.entry);
        break;
      case 'entryRemoved':
        if (event.entryId) removeEntryLocal(event.entryId);
        break;
      case 'jobProgress':
      case 'jobState':
        if (event.job && updateJob(event.job)) refreshCard(event.job.entryId);
        break;
      case 'batchDone': {
        const summary = t('transfer.batch.summary', {
          sent: event.succeeded || 0,
          failed: event.failed || 0,
          cancelled: event.cancelled || 0,
          skipped: event.skipped || 0,
        });
        App.toast(summary, {
          type: event.failed ? 'warn' : (event.succeeded ? 'success' : 'info'),
          title: t('transfer.batch.done'),
          timeout: 5200,
        });
        break;
      }
      case 'settingsChanged':
        if (event.settings) {
          if (state.settings.stationDir && event.settings.stationDir !== state.settings.stationDir) {
            state.lastTargets.clear();
          }
          state.settings = event.settings;
        }
        refreshSnapshot().catch(() => {});
        break;
      case 'cleared':
        for (const entry of state.entries) state.removed.add(entry.id);
        state.entries = [];
        state.jobs.clear();
        state.selected.clear();
        state.lastTargets.clear();
        clearStagingRows();
        renderList();
        break;
      default:
        break;
    }
  }

  // ------ bindings / boot ------
  function bindPanel() {
    const toggle = $('#btn-transfer-toggle');
    if (toggle) toggle.addEventListener('click', togglePanel);
    const collapse = $('#transfer-collapse');
    if (collapse) collapse.addEventListener('click', togglePanel);
    const settings = $('#transfer-settings');
    if (settings) settings.addEventListener('click', openSettings);
    const initFix = $('#transfer-init-fix');
    if (initFix) initFix.addEventListener('click', openSettings);
    const clear = $('#transfer-clear');
    if (clear) clear.addEventListener('click', confirmClear);
    const input = $('#transfer-file-input');
    const pick = () => { if (input) input.click(); };
    for (const id of ['#transfer-add-local', '#transfer-add-local-empty', '#transfer-add-local-compact']) {
      const button = $(id);
      if (button) button.addEventListener('click', pick);
    }
    if (input) {
      input.addEventListener('change', () => {
        const files = Array.from(input.files || []);
        if (files.length) stageFiles(files);
        else input.value = '';
      });
    }
    const toolbarAdd = $('#btn-transfer-add');
    if (toolbarAdd) toolbarAdd.addEventListener('click', addSelectedFromFiles);
    bindResizer();

    const list = $('#transfer-list');
    if (list) {
      list.addEventListener('click', (event) => {
        const card = event.target.closest('.transfer-card');
        if (!card) return;
        const id = card.dataset.entryId;
        if (event.target.closest('.transfer-check')) return;
        const action = event.target.closest('[data-act]');
        if (action) {
          event.stopPropagation();
          switch (action.dataset.act) {
            case 'menu':
              openMenu(entryById(id), action);
              return;
            case 'cancel-fetch':
              cancelFetch(id);
              return;
            case 'retry':
              retryEntry(id);
              return;
            default:
              return;
          }
        }
        selectCard(id, { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey });
      });
      list.addEventListener('change', (event) => {
        const box = event.target.closest('input[type="checkbox"]');
        if (!box) return;
        const card = box.closest('.transfer-card');
        if (!card) return;
        const id = card.dataset.entryId;
        if (box.checked) state.selected.add(id); else state.selected.delete(id);
        state.anchor = id;
        refreshSelectionClasses();
      });
      list.addEventListener('keydown', (event) => {
        if (event.key !== ' ' && event.key !== 'Spacebar') return;
        if (event.target.closest('button, input')) return;
        const card = event.target.closest('.transfer-card');
        if (!card) return;
        event.preventDefault();
        selectCard(card.dataset.entryId, { ctrl: true });
      });
    }

    const scrim = $('#transfer-scrim');
    if (scrim) scrim.addEventListener('click', closeDrawer);

    document.addEventListener('pointerdown', (event) => {
      const menu = $('#transfer-menu');
      if (!menu || menu.hidden) return;
      if (!event.target.closest('#transfer-menu') && !event.target.closest('.transfer-card-more')) closeMenu();
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (App.transferDrag && App.transferDrag.isActive && App.transferDrag.isActive()) return;
      const overlay = $('#modal-overlay');
      if (overlay && !overlay.hidden) return;
      const menu = $('#transfer-menu');
      if (menu && !menu.hidden) {
        closeMenu();
        return;
      }
      if (isDrawerMode() && state.drawerOpen) closeDrawer();
    });

    const closeOnViewport = () => closeMenu();
    window.addEventListener('resize', () => {
      closeOnViewport();
      applyPanelState();
    });
    window.addEventListener('scroll', closeOnViewport, true);
  }

  function maybeShowPlainNotice() {
    if (readPref(PLAIN_NOTICE_KEY) === '1') return;
    writePref(PLAIN_NOTICE_KEY, '1');
    App.toast(t('transfer.settings.plain'), {
      type: 'warn',
      title: t('transfer.settings.plainTitle'),
      timeout: 12000,
    });
  }

  async function init() {
    if (state.initialized || state.initializing) return;
    state.initializing = true;
    state.width = clampWidth(readPref(WIDTH_KEY) || DEFAULT_WIDTH);
    state.collapsed = readPref(COLLAPSED_KEY) === '1';
    bindPanel();
    applyPanelState();
    renderList();
    if (App.transferDrag && typeof App.transferDrag.init === 'function') App.transferDrag.init();
    bindNativeDrag();
    try {
      state.channel = await api.transfer.subscribe((event) => handleEvent(event));
    } catch (error) {
      App.toast(errorText(error), { type: 'error', title: t('transfer.init.failed'), timeout: 6000 });
    }
    try {
      await refreshSnapshot();
    } catch (error) {
      state.initializing = false;
      App.toast(errorText(error), { type: 'error', title: t('transfer.init.failed'), timeout: 6000 });
      return;
    }
    state.ready = true;
    const pending = state.pending.splice(0);
    for (const event of pending) handleEvent(event);
    renderList();
    state.initialized = true;
    state.initializing = false;
    maybeShowPlainNotice();
  }

  App.transfer = {
    state,
    init,
    setCollapsed,
    addSelectedFromFiles,
    addFromFiles,
    addNative,
    sendEntriesTo,
    entriesForIds,
    idsForCard,
    selectedIds: () => [...state.selected],
    connectionLabel,
    targetAvailability,
    onWorkspaceChanged() { closeMenu(); },
    onSessionState() { /* target availability is read live by the drag controller */ },
    onLocaleChanged() {
      closeMenu();
      renderList();
      applyPanelState();
      if (App.files && typeof App.files.updateTransferButton === 'function') {
        App.files.updateTransferButton();
      }
    },
    hasActiveJobs: () => activeJobCount() > 0,
  };
})();