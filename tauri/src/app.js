'use strict';
// Renderer bootstrap: wire DOM events, tab routing, shortcuts, theme/language
// controls, mini-mode and main-process event subscriptions. Loaded last.
(function () {
  const api = window.api;

  // Optional capabilities reported by the backend. Older backends and the
  // browser harness omit them, so an unknown capability stays enabled.
  App.can = (capability) => {
    const caps = App.state && App.state.appInfo && App.state.appInfo.capabilities;
    if (!caps || typeof caps[capability] !== 'boolean') return true;
    return caps[capability];
  };

  // Copy-only clipboard. HarmonyOS registers `window.srsOhos` in the shell
  // (ArkWeb's navigator.clipboard is not reliable there); the desktop keeps
  // using the async Clipboard API. Returns true only when a path succeeded.
  App.copyText = async (text) => {
    try {
      if (window.srsOhos && typeof window.srsOhos.copyText === 'function') {
        const ok = await window.srsOhos.copyText(text);
        if (ok) return true;
      }
    } catch { /* fall through to the web API */ }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* caller falls back to execCommand */ }
    return false;
  };

  function applyPlatformCapabilities() {
    if (!App.can('agent')) {
      const tab = document.querySelector('.tab[data-tab="agents"]');
      if (tab) tab.remove();
      for (const id of ['view-agents', 'approvals-bar', 'approvals-panel']) {
        const node = document.getElementById(id);
        if (node) node.hidden = true;
      }
      const settingsRow = document.getElementById('menu-settings');
      if (settingsRow) settingsRow.remove();
      for (const id of ['settings-dialog', 'settings-scrim']) {
        const node = document.getElementById(id);
        if (node) node.hidden = true;
      }
    }
    if (!App.can('local_terminal')) {
      const entry = document.getElementById('local-term-entry');
      if (entry) entry.hidden = true;
    }
    if (!App.can('mini_pin')) {
      const pin = document.getElementById('mini-pin');
      if (pin) pin.hidden = true;
    }
    // The OHOS window backend cannot resize, so mini mode would only change
    // the layout. Hide every entry instead of offering a broken control.
    if (!App.can('mini')) {
      const entry = document.getElementById('btn-mini');
      if (entry) entry.hidden = true;
    }
  }

  const THEMES = [
    { id: 'midnight', trio: ['#0a0e13', '#2ee6a8', '#38bdf8'] },
    { id: 'daylight', trio: ['#faf9f4', '#0e9f6e', '#0891b2'] },
    { id: 'phosphor', trio: ['#030905', '#46ff8a', '#b8ff5e'] },
    { id: 'nebula', trio: ['#0c0918', '#c084fc', '#f472b6'] },
  ];

  // ---------- tabs ----------
  function switchTab(name) {
    // Local has a terminal, a file page and the Agents page; port forwards
    // need an SSH host.
    if (App.state.localActive && name !== 'terminal' && name !== 'files' && name !== 'agents') return;
    const agentsView = $('#view-agents');
    const wasAgents = !!(agentsView && !agentsView.hidden);
    const filesView = $('#view-files');
    const wasFiles = !!(filesView && filesView.hidden === false);
    $all('.tab').forEach((tb) => tb.classList.toggle('active', tb.dataset.tab === name));
    if (filesView) filesView.hidden = name !== 'files';
    if (wasFiles && name !== 'files') hideFilesOverlays();
    $('#view-ports').hidden = name !== 'ports';
    $('#view-terminal').hidden = name !== 'terminal';
    // The Agents page is optional markup: an older harness may not load it.
    if (agentsView) agentsView.hidden = name !== 'agents';
    if (wasAgents && name !== 'agents') callAgents('onHide');
    if (name === 'ports') App.ports.refresh();
    if (name === 'files') showFilesView();
    if (name === 'files' && App.files) {
      if (App.state.localActive && typeof App.files.ensureLocal === 'function') {
        // First switch loads the local home; a later one keeps the live tree.
        Promise.resolve(App.files.ensureLocal())
          .then(() => { if (App.files.applyFollowCwd) App.files.applyFollowCwd(); })
          .catch(() => {});
      } else if (typeof App.files.applyFollowCwd === 'function') {
        App.files.applyFollowCwd();
      }
    }
    if (name === 'terminal' && App.terminal) App.terminal.onShow();
    // Polling belongs to the visible page only: onShow starts it and onHide
    // clears the interval again.
    if (name === 'agents') callAgents('onShow');
  }
  // agents.js loads before this file, but a browser test harness may not load
  // it at all: every call is optional and must never break tab switching.
  function callAgents(method) {
    if (!App.agents || typeof App.agents[method] !== 'function') return;
    try {
      const result = App.agents[method]();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* the page must not break on an agents error */ }
  }
  // The Files page owns layers that outlive a hidden view (diagram/picture
  // lightboxes, find bar, outline). Tab switches and mini mode ask it to drop
  // them without moving focus or resetting the reader's position.
  function hideFilesOverlays() {
    if (!App.files || typeof App.files.onViewHidden !== 'function') return;
    try { App.files.onViewHidden(); } catch { /* the page must not break */ }
  }
  // Coming back asks Files to repaint anything that was deferred while hidden
  // (a PDF staged or cancelled mid-frame); it schedules at most one frame.
  function showFilesView() {
    if (!App.files || typeof App.files.onViewShown !== 'function') return;
    try { App.files.onViewShown(); } catch { /* the page must not break */ }
  }
  // The terminal link provider needs a reliable entry point; simulating a tab
  // click would re-enter this closure from a different call stack.
  App.switchTab = switchTab;
  $all('.tab').forEach((tb) => tb.addEventListener('click', () => switchTab(tb.dataset.tab)));

  // ---------- sidebar / welcome ----------
  $('#btn-add-conn').addEventListener('click', () => App.connections.openForm());
  $('#btn-import-sshconfig').addEventListener('click', () => App.connections.importFromSshConfig());
  // Duplicated in the rail footer; the expanded header copies stay for width.
  const railAdd = $('#btn-add-conn-rail');
  if (railAdd) railAdd.addEventListener('click', () => App.connections.openForm());
  const railImport = $('#btn-import-sshconfig-rail');
  if (railImport) railImport.addEventListener('click', () => App.connections.importFromSshConfig());
  $('#btn-welcome-add').addEventListener('click', () => App.connections.openForm());
  $('#btn-disconnect').addEventListener('click', async () => {
    if (App.state.localActive) {
      await App.connections.closeLocal();
      return;
    }
    if (App.state.activeId) App.connections.disconnect(App.state.activeId);
  });
  const localEntry = $('#local-term-entry');
  if (localEntry) localEntry.addEventListener('click', () => App.connections.activateLocal());

  // ---------- files toolbar ----------
  $('#btn-home').addEventListener('click', async () => {
    try {
      const target = App.files.targetId ? App.files.targetId() : App.state.activeId;
      const h = await App.files.homePath(target);
      await App.files.navigate(h);
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('files.listFailed') });
    }
  });
  $('#btn-up').addEventListener('click', () => App.files.goUp());
  $('#btn-refresh').addEventListener('click', () => App.files.loadRoot());
  $('#path-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') App.files.navigate(e.target.value); });
  $('#btn-new-file').addEventListener('click', () => App.files.newFile());
  $('#btn-new-dir').addEventListener('click', () => App.files.newDir());
  $('#btn-upload').addEventListener('click', () => App.files.upload());
  $('#btn-download').addEventListener('click', () => App.files.download());
  $('#btn-rename').addEventListener('click', () => App.files.rename());
  $('#btn-delete').addEventListener('click', () => App.files.remove());
  // Uploads come from the renderer's hidden file input; the toolbar button
  // opens the picker and the change handler performs the transfer.
  $('#upload-input').addEventListener('change', () => App.files.upload());

  // ---------- terminal ----------
  $('#btn-terminal-new').addEventListener('click', () => App.terminal.createActive());
  $('#btn-terminal-empty-new').addEventListener('click', () => App.terminal.createActive());
  // M0 follow toggle. Persisted through Files so every pane sees one source
  // of truth, and enabling it only probes/injects when a terminal is ready.
  {
    const followBox = $('#chk-follow-terminal');
    if (followBox) followBox.addEventListener('change', () => App.files.setFollowTerminal(followBox.checked));
  }
  // Native checkboxes toggle with Space; Enter is the other expected key for
  // a focusable switch, so forward it to the same click path.
  $all('.switch input').forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      input.click();
    });
  });

  // ---------- editor ----------
  const editor = $('#editor');
  editor.addEventListener('input', () => App.files.onEditorInput());
  editor.addEventListener('scroll', () => App.files.syncGutter());
  window.addEventListener('resize', () => App.files.syncGutter());
  editor.addEventListener('keydown', (e) => {
    // Read-only keeps selection/copy; Tab must still move focus rather than
    // inserting indentation into a document that cannot be saved.
    if (e.key === 'Tab' && !editor.readOnly) {
      e.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
      App.files.onEditorInput();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); App.files.save(); }
  });
  $('#btn-save').addEventListener('click', () => App.files.save());
  const editorPath = $('#editor-path');
  if (editorPath) {
    const revealOpenFile = () => {
      const f = App.state.openFile;
      if (f && f.path) App.files.revealInTree(f.path);
    };
    editorPath.addEventListener('click', revealOpenFile);
    editorPath.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      revealOpenFile();
    });
  }
  $('#btn-md-mode').addEventListener('click', () => App.files.toggleMdMode());
  const encodingSelect = $('#editor-encoding');
  if (encodingSelect) {
    encodingSelect.addEventListener('change', async (event) => {
      try {
        // May await a discard confirmation; setting select.value never fires
        // another change event, so this cannot recurse.
        await App.files.setEditorEncoding(event.target.value);
      } catch (error) {
        App.toast(App.errMsg(error), { type: 'error' });
      }
    });
    // Probe decoder availability once at startup; openFile refreshes it again
    // for every document because unsupported choices stay disabled.
    if (typeof App.files.syncEncodingOptions === 'function') App.files.syncEncodingOptions();
  }
  $('#btn-recent-clear').addEventListener('click', () => App.files.clearRecent());
  $('#btn-close-file').addEventListener('click', async () => {
    const f = App.state.openFile;
    if (f && f.dirty) {
      const ok = await App.confirm({ title: t('discard.title'), message: t('discard.msg'), danger: true, okLabel: t('discard.ok') });
      if (!ok) return;
    }
    App.files.closeEditor();
  });

  // ---------- ports ----------
  $('#btn-add-forward').addEventListener('click', () => App.ports.openForm());
  $('#btn-add-forward-empty').addEventListener('click', () => App.ports.openForm());
  $('#btn-refresh-ports').addEventListener('click', () => App.ports.refresh());
  $('#fwd-group-filter').addEventListener('change', (e) => {
    App.ui.forwardGroupFilter = e.target.value;
    App.ui.selectedForwards.clear();
    App.ports.render();
  });
  $('#chk-select-all-forwards').addEventListener('change', (e) => {
    $all('#ports-body .fwd-check').forEach((box) => {
      box.checked = e.target.checked;
      if (box.checked) App.ui.selectedForwards.add(box.dataset.fid);
      else App.ui.selectedForwards.delete(box.dataset.fid);
    });
    App.ports.updateSelection();
  });
  $('#btn-fwd-start-selected').addEventListener('click', () => App.ports.runBatch('start', [...App.ui.selectedForwards]));
  $('#btn-fwd-stop-selected').addEventListener('click', () => App.ports.runBatch('stop', [...App.ui.selectedForwards]));
  $('#btn-fwd-start-group').addEventListener('click', () => App.ports.runBatch('start', null, App.ui.forwardGroupFilter));
  $('#btn-fwd-stop-group').addEventListener('click', () => App.ports.runBatch('stop', null, App.ui.forwardGroupFilter));
  // Restart recovery is a real per-connection setting: the backend restores a
  // profile's saved forwards after a connect when this switch is on. The
  // checkbox mirrors the active profile, stays disabled without one, and writes
  // through to config.json.
  App.syncRestoreForwards = () => {
    const box = $('#chk-restore-forwards');
    if (!box) return;
    const id = App.state.activeId;
    const c = id && App.state.connections.find((x) => x.id === id);
    box.disabled = !c;
    if (c && typeof c.restoreForwards === 'boolean') box.checked = c.restoreForwards;
    else box.checked = App.state.legacyRestoreForwards !== false;
  };
  App.setRestoreForwards = async (enabled) => {
    const id = App.state.activeId;
    const c = id && App.state.connections.find((x) => x.id === id);
    if (!c) {
      App.syncRestoreForwards();
      return false;
    }
    const box = $('#chk-restore-forwards');
    if (box) box.disabled = true;
    try {
      await api.connections.setRestoreForwards(id, enabled);
      c.restoreForwards = enabled;
      App.toast(t(enabled ? 'toast.restoreOn' : 'toast.restoreOff'), { type: 'success', timeout: 1800 });
      return true;
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('ports.restore') });
      return false;
    } finally {
      App.syncRestoreForwards();
    }
  };
  {
    const box = $('#chk-restore-forwards');
    if (box) {
      box.addEventListener('change', () => App.setRestoreForwards(box.checked));
    }
  }

  // ---------- reconnect diagnostics ----------
  App.renderReconnect = () => {
    const banner = $('#conn-reconnect');
    const id = App.state.activeId;
    const session = id && App.state.sessions[id];
    const reconnect = session && session.reconnect;
    // A retry started from the banner keeps the session in 'connecting' until
    // the bridge answers (it emits no state event on this path). Show that as
    // an in-flight retry with a locked button instead of hiding the banner.
    const retrying = !!session && (session.state === 'connecting'
      || !!(App.connections.pending && App.connections.pending.has(id)));
    if (retrying) {
      banner.hidden = false;
      banner.dataset.state = 'connecting';
      $('#reconnect-text').textContent = t('reconnect.manualConnecting');
      $('#btn-reconnect-now').disabled = true;
      return;
    }
    if (!reconnect || !['waiting', 'connecting', 'failed'].includes(reconnect.state)) {
      // No automatic retry is running. The Tauri bridge emits no reconnect
      // event, so a dropped or failed active session would otherwise have no
      // recovery path at all: show the banner with a manual retry instead.
      const dropped = !!session && ['disconnected', 'error'].includes(session.state);
      if (!dropped) {
        banner.hidden = true;
        // A finished retry must not leave the (hidden) button locked.
        $('#btn-reconnect-now').disabled = false;
        return;
      }
      banner.hidden = false;
      banner.dataset.state = 'failed';
      $('#reconnect-text').textContent = t('reconnect.disconnected');
      $('#btn-reconnect-now').disabled = false;
      return;
    }
    banner.hidden = false;
    banner.dataset.state = reconnect.state;
    const seconds = Math.max(0, Math.ceil((reconnect.nextRetryAt ? reconnect.nextRetryAt - Date.now() : reconnect.delayMs || 0) / 1000));
    const key = reconnect.state === 'waiting' ? 'reconnect.waiting'
      : reconnect.state === 'connecting' ? 'reconnect.connecting' : 'reconnect.failed';
    let text = t(key, { attempt: reconnect.attempt || 1, seconds });
    if (reconnect.lastError && reconnect.lastError.message) {
      text += ' · ' + t('reconnect.lastError', { error: reconnect.lastError.message });
    }
    $('#reconnect-text').textContent = text;
    $('#btn-reconnect-now').disabled = reconnect.state === 'connecting';
  };
  $('#btn-reconnect-now').addEventListener('click', async () => {
    const id = App.state.activeId;
    if (!id) return;
    const pending = App.connections.pending;
    const session = App.state.sessions[id];
    // A second click must not open a parallel session_connect: the backend
    // reports only connected/disconnected, so an in-flight retry is tracked
    // here (and while the automatic retry owns the transport).
    if (pending && pending.has(id)) return;
    if (session && session.state === 'connecting') return;
    if (session && session.reconnect && ['waiting', 'connecting'].includes(session.reconnect.state)) return;
    if (pending) pending.add(id);
    App.connections.setState(id, 'connecting');
    $('#btn-reconnect-now').disabled = true;
    // A retry authenticates again, so the old PTY channels are gone: remember
    // the tab layout and rebuild it once the new session is ready.
    if (App.terminal) App.terminal.drop(id);
    try {
      await api.session.reconnect(id);
      // No 'ready' event reaches the renderer on this path, so the manual
      // retry has to land the session state itself or the banner would stay.
      // Refresh the way the ready handler does and keep unsaved editor content.
      App.connections.setReconnect(id, null);
      App.connections.setState(id, 'connected');
      if (App.terminal) App.terminal.onSessionReady(id);
      try { await App.files.loadRoot(); } catch { /* tree reload is best-effort */ }
      await App.ports.refresh(id);
      App.setStatus(App.state.localActive ? t('local.status.ready') : t('status.connected'));
    } catch (e) {
      App.connections.setState(id, 'error');
      App.toast(App.errMsg(e), { type: 'error', title: t('reconnect.failedTitle') });
    } finally {
      if (pending) pending.delete(id);
      App.renderReconnect();
    }
  });

  // ---------- theme ----------
  function renderThemeButton() {
    const th = THEMES.find((x) => x.id === App.ui.theme) || THEMES[0];
    $('#theme-swatch').style.background = `linear-gradient(135deg, ${th.trio[1]}, ${th.trio[2]})`;
    $('#theme-name').textContent = t('theme.' + th.id);
  }
  function buildThemeMenu() {
    const menu = $('#theme-menu');
    if (!menu) return;
    menu.innerHTML = '';
    for (const th of THEMES) {
      const opt = el('button', {
        class: 'theme-option' + (th.id === App.ui.theme ? ' current' : ''),
        role: 'menuitemradio',
        'aria-checked': String(th.id === App.ui.theme),
        onclick: () => App.setTheme(th.id),
      },
        el('span', { class: 'trio' }, th.trio.map((c) => el('i', { style: `background:${c}` }))),
        el('span', { class: 't-name' }, t('theme.' + th.id)),
        th.id === App.ui.theme ? icon('check') : null);
      menu.append(opt);
    }
  }
  function closeThemeMenu() {
    const menu = $('#theme-menu');
    if (menu) menu.hidden = true;
    const btn = $('#theme-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function openThemeMenu() {
    buildThemeMenu();
    const menu = $('#theme-menu');
    if (menu) menu.hidden = false;
    const btn = $('#theme-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
  $('#theme-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#theme-menu');
    if (!menu) return;
    if (menu.hidden) openThemeMenu();
    else closeThemeMenu();
  });

  // ---------- application menu (titlebar) ----------
  function triggerVisible(el) {
    if (!el) return false;
    // display:none (mini mode / hidden rail footer) has no client rects.
    if (typeof el.getClientRects === 'function') return el.getClientRects().length > 0;
    return el.offsetParent !== null && el.offsetParent !== undefined;
  }
  function closeAppMenu({ restoreFocus = true } = {}) {
    const menu = $('#app-menu');
    const active = document.activeElement;
    const focusInside = !!(menu && active && menu.contains && menu.contains(active));
    if (menu) menu.hidden = true;
    const btn = $('#app-menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    // Escape/trigger/mini return focus to the opener; an outside click keeps
    // the focus it just moved to the clicked element.
    if (restoreFocus && focusInside && menuTrigger && triggerVisible(menuTrigger)
      && typeof menuTrigger.focus === 'function') {
      menuTrigger.focus();
    }
  }
  let menuTrigger = null;
  function positionAppMenu(trigger) {
    const menu = $('#app-menu');
    if (!menu || !trigger || typeof trigger.getBoundingClientRect !== 'function') return;
    const r = trigger.getBoundingClientRect();
    const mw = menu.offsetWidth || 250;
    const mh = menu.offsetHeight || 300;
    // Open up and to the right of the trigger; fall back to the other side /
    // below when the window is too small.
    let left = r.right + 8;
    if (left + mw > window.innerWidth - 8) left = Math.max(8, r.left - mw - 8);
    let top = r.top - mh - 6;
    if (top < 8) top = Math.min(window.innerHeight - mh - 8, r.bottom + 6);
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  }
  function openAppMenu(trigger) {
    const menu = $('#app-menu');
    if (!menu) return;
    menuTrigger = trigger;
    menu.hidden = false;
    openThemeMenu();
    const btn = $('#app-menu-btn');
    if (btn) btn.setAttribute('aria-expanded', String(btn === trigger));
    positionAppMenu(trigger);
    // Keyboard entry point: the first actionable control inside the popup.
    const first = $('#theme-btn');
    if (first && typeof first.focus === 'function') first.focus();
  }
  function toggleAppMenu(trigger) {
    const menu = $('#app-menu');
    if (!menu) return;
    if (menu.hidden || menuTrigger !== trigger) openAppMenu(trigger);
    else closeAppMenu();
  }
  const menuBtn = $('#app-menu-btn');
  if (menuBtn) menuBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleAppMenu(menuBtn); });
  document.addEventListener('click', (e) => {
    const menu = $('#app-menu');
    const inMenu = !!(menu && !menu.hidden && menu.contains && menu.contains(e.target));
    // Outside click: do not pull focus back to the trigger.
    if (menu && !menu.hidden && !inMenu) closeAppMenu({ restoreFocus: false });
    // Clicks inside the menu (language, mini) keep the theme list open.
    if (inMenu) return;
    const picker = $('#theme-picker');
    if (picker && picker.contains && !picker.contains(e.target)) closeThemeMenu();
  });
  window.addEventListener('resize', () => closeAppMenu({ restoreFocus: false }));

  // ---------- custom titlebar ----------
  function renderTitlebarConn() {
    const wrap = $('#tb-conn');
    const name = $('#tb-conn-name');
    if (!wrap || !name) return;
    let label = '';
    let tone = '';
    if (App.state.localActive) {
      label = t('local.name');
    } else if (App.state.activeId) {
      const conn = (App.state.connections || []).find((c) => c.id === App.state.activeId);
      if (conn) {
        label = conn.username ? `${conn.name} · ${conn.username}@${conn.host}` : conn.name;
        wrap.title = label;
      }
      const session = App.state.sessions && App.state.sessions[App.state.activeId];
      const state = session && session.state;
      if (state === 'connecting') tone = 'busy';
      else if (state && state !== 'connected') tone = 'err';
    }
    name.textContent = label;
    wrap.hidden = !label;
    const dot = $('#tb-conn .tb-dot');
    if (dot) dot.className = 'tb-dot' + (tone ? ' ' + tone : '');
  }
  // Every existing connection/local transition already reports through
  // setStatus, so mirroring it here keeps the titlebar in sync without adding
  // hooks to each call site.
  const baseSetStatus = App.setStatus;
  App.setStatus = (text) => {
    baseSetStatus(text);
    renderTitlebarConn();
  };

  function wireTitlebar() {
    const guard = (fn) => (event) => {
      if (event) event.stopPropagation();
      Promise.resolve(fn()).catch((error) => {
        App.toast(App.errMsg(error), { type: 'error', title: t('window.controlFailed') });
      });
    };
    const min = $('#win-min');
    if (min) min.addEventListener('click', guard(() => api.window.minimize()));
    const max = $('#win-max');
    if (max) max.addEventListener('click', guard(() => api.window.toggleMaximize()));
    const close = $('#win-close');
    if (close) close.addEventListener('click', guard(() => api.window.close()));
    renderTitlebarConn();
  }

  App.setTheme = async (id) => {
    if (!THEMES.some((x) => x.id === id)) return;
    App.ui.theme = id;
    document.documentElement.dataset.theme = id;
    try { localStorage.setItem('srs.theme', id); } catch { /* ignore */ }
    renderThemeButton();
    buildThemeMenu();
    if (App.ui.mini) App.mini.drawSpark();
    if (App.files && !$('#markdown-preview').hidden) App.files.renderMarkdownPreview();
    if (App.terminal) App.terminal.applyTheme();
    try { await api.settings.set('ui.theme', id); } catch { /* non-fatal */ }
  };

  // ---------- language ----------
  function renderLangSeg() {
    $all('#lang-switch .seg-btn').forEach((b) => {
      const active = b.dataset.lang === getLang();
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    });
  }
  function renderEncState() {
    if (!App.state.appInfo) return;
    const enc = App.state.appInfo.encryptionAvailable;
    const encEl = $('#enc-state');
    encEl.textContent = (enc ? '🔒 ' : '🔓 ') + t(enc ? 'enc.encrypted' : 'enc.plain');
    encEl.title = t(enc ? 'enc.encrypted.title' : 'enc.plain.title');
    encEl.className = 'enc-chip ' + (enc ? 'ok' : 'bad');
  }
  App.setLang = async (l) => {
    setLang(l);
    applyI18n();
    if (App.transfer && App.transfer.onLocaleChanged) App.transfer.onLocaleChanged();
    if (App.approvals && App.approvals.onLocaleChanged) App.approvals.onLocaleChanged();
    if (App.agents && App.agents.onLocaleChanged) App.agents.onLocaleChanged();
    if (App.files && App.files.onLocaleChanged) App.files.onLocaleChanged();
    if (App.files && App.files.syncTargetChrome) App.files.syncTargetChrome();
    renderLangSeg();
    renderThemeButton();
    buildThemeMenu();
    renderEncState();
    App.connections.render();
    App.ports.render();
    App.renderReconnect();
    if (App.terminal) App.terminal.render();
    if (App.ui.mini) App.mini.render();
    App.setStatus(App.state.localActive ? t('local.status.ready') : undefined);
    try { await api.settings.set('ui.lang', getLang()); } catch { /* non-fatal */ }
    try { await api.app.rebuildMenu(); } catch { /* non-fatal */ }
  };
  $all('#lang-switch .seg-btn').forEach((b) => b.addEventListener('click', () => App.setLang(b.dataset.lang)));

  // ---------- mini mode ----------
  function renderPinBtn() {
    const btn = $('#mini-pin');
    btn.classList.toggle('pinned', App.ui.pinned);
    btn.title = App.ui.pinned ? t('mini.pin') : t('mini.pin.off');
  }
  App.setMini = async (mini) => {
    if (!App.can('mini')) return;
    let st;
    try { st = await api.window.setMini(mini, App.ui.pinned); }
    catch { st = { mini: false }; }
    App.ui.mini = !!st.mini;
    document.body.classList.toggle('mini', App.ui.mini);
    $('#mini').hidden = !App.ui.mini;
    closeAppMenu();
    closeThemeMenu();
    if (App.ui.mini) {
      hideFilesOverlays();
      // Seed fresh counters before the first render so a just-added forward
      // never shows an empty panel while waiting for the next monitor tick.
      try { await App.monitor.tick(); } catch { /* non-fatal */ }
      App.mini.enter();
      renderPinBtn();
    } else {
      showFilesView();
      App.ports.updateLive();
    }
  };
  $('#btn-mini').addEventListener('click', () => App.setMini(true));
  $('#mini-expand').addEventListener('click', () => App.setMini(false));
  $('#mini-pin').addEventListener('click', async () => {
    App.ui.pinned = !App.ui.pinned;
    renderPinBtn();
    if (App.ui.mini) { try { await api.window.setMini(true, App.ui.pinned); } catch { /* ignore */ } }
  });
  $('#mini-connect').addEventListener('click', async () => {
    const id = $('#mini-conn-select').value;
    if (!id) return;
    App.mini.selId = id;
    await App.connections.connect(id);
    if (App.ui.mini) App.mini.render();
  });
  $('#mini-add-fwd').addEventListener('click', async () => {
    if (App.state.localActive) {
      App.toast(t('local.mini.forward'), { type: 'info' });
      return;
    }
    await App.setMini(false);
    App.ports.openForm();
  });
  $('#mini-new-conn').addEventListener('click', async () => {
    await App.setMini(false);
    App.connections.openForm();
  });

  // ---------- global shortcuts ----------
  document.addEventListener('keydown', (e) => {
    // A focused terminal owns every key, including Ctrl+C; only the app-wide
    // shortcuts are withheld while xterm has focus.
    const inTerminal = e.target && typeof e.target.closest === 'function'
      && e.target.closest('#terminal-host');
    // The image/diagram viewers are modal: they own the keyboard while they
    // are up, so the three app-wide shortcuts must not fire behind them.
    // Escape still reaches their capture handler; other keys pass through.
    const inZoomLayer = (() => {
      const image = $('#md-lightbox');
      const diagram = $('#md-mermaid-dialog');
      return !!((image && image.hidden === false) || (diagram && diagram.hidden === false));
    })();
    if (!inTerminal && !inZoomLayer && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); App.connections.openForm(); }
    if (!inTerminal && !inZoomLayer && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'm') { e.preventDefault(); App.setMini(!App.ui.mini); }
    // Follow-terminal shortcut stays outside the terminal: while xterm has
    // focus, Ctrl/Cmd+Shift+F belongs to the remote shell.
    if (!inTerminal && !inZoomLayer && (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      App.files.setFollowTerminal(!App.files.followTerminal);
    }
    if (e.key === 'Escape') { closeAppMenu(); closeThemeMenu(); }
  });

  // ---------- main-process events ----------
  api.on('state', ({ id, state }) => App.connections.setState(id, state));
  api.on('ready', async ({ id }) => {
    App.connections.setState(id, 'connected');
    if (App.terminal) App.terminal.onSessionReady(id);
    if (App.state.activeId === id) {
      // Keep unsaved editor content; only refresh the remote tree and tunnels.
      try { await App.files.loadRoot(); } catch { /* reconnect banner carries session diagnostics */ }
      await App.ports.refresh(id);
    }
  });
  api.on('close', ({ id }) => {
    App.connections.setState(id, 'disconnected');
    if (App.terminal) App.terminal.drop(id);
    if (App.state.activeId === id) {
      // The reconnect event follows close; defer so an expected automatic retry
      // is reported as recovery rather than a terminal disconnection.
      setTimeout(() => {
        const r = App.state.sessions[id] && App.state.sessions[id].reconnect;
        if (r && ['waiting', 'connecting'].includes(r.state)) {
          App.toast(t('toast.connRecovering'), { type: 'info', title: t('toast.connClosed.title') });
        } else {
          App.toast(t('toast.connClosed'), { type: 'warn', title: t('toast.connClosed.title') });
        }
      }, 0);
    }
  });
  api.on('reconnect', ({ id, ...reconnect }) => App.connections.setReconnect(id, reconnect));
  api.on('session-error', ({ error }) => App.toast(App.errMsg(error), { type: 'error', title: t('toast.sessionError') }));
  api.on('hostkey-new', ({ host, port, fingerprint }) => {
    App.toast(t('toast.hostkeyNew', { host: `${host}:${port}`, fp: fingerprint }), { type: 'info', title: t('toast.hostkeyNew.title'), timeout: 6000 });
  });
  api.on('hostkey-mismatch', ({ host, port }) => {
    App.toast(t('toast.hostkeyMismatch', { host: `${host}:${port}` }), { type: 'error', title: t('toast.hostkeyMismatch.title'), timeout: 12000 });
  });
  api.on('forward-added', () => App.ports.refresh());
  api.on('forward-removed', () => App.ports.refresh());
  api.on('forward-changed', () => App.ports.refresh());
  api.on('forward-error', ({ error }) => {
    App.toast(App.errMsg(error) || t('fwd.startFailed'), { type: 'error', title: t('fwd.errorTitle') });
    App.ports.refresh();
  });
  api.on('menu-new-connection', () => App.connections.openForm());
  api.on('menu-toggle-mini', () => App.setMini(!App.ui.mini));

  // ---------- startup workspace ----------
  // SSH restore has priority: a pending recovered session may still be
  // connecting, so opening local first would hand focus to a shell and then
  // yank it away. `attempts`/`delayMs` are injectable for tests.
  async function startupWorkspace({ resumeIds = [], attempts = 24, delayMs = 250 } = {}) {
    const pending = Array.isArray(resumeIds) && resumeIds.length > 0;
    if (pending) {
      for (let i = 0; i < attempts && !App.state.activeId; i += 1) {
        // The user explicitly opened the local shell while SSH was still
        // connecting: local owns the workspace, so stop waiting for SSH.
        if (App.state.localActive) break;
        const first = App.state.connections.find((c) => App.state.sessions[c.id]
          && App.state.sessions[c.id].state === 'connected');
        if (first) {
          if (App.state.localActive) break;
          await App.connections.setActive(first.id, { background: true });
          break;
        }
        if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!App.state.activeId && !App.state.localActive && !App.ui.mini
      && App.can('local_terminal')) {
      try { await App.connections.activateLocal({ force: true }); } catch { /* non-fatal */ }
    }
  }
  App.startupWorkspace = startupWorkspace;

  // ---------- boot ----------
  async function boot() {
    try {
      App.state.appInfo = await api.app.info();
      $('#app-version').textContent = 'v' + App.state.appInfo.version;
      document.documentElement.dataset.platform = App.state.appInfo.platform || '';
      applyPlatformCapabilities();
      renderEncState();
      // A previous renderer (reload) may have left terminal shells registered.
      if (App.terminal) await App.terminal.resetBackend();

      // Reconcile persisted UI settings (store is authoritative over the
      // localStorage cache applied before first paint).
      const [theme, lang] = await Promise.all([
        api.settings.get('ui.theme', App.ui.theme),
        api.settings.get('ui.lang', getLang()),
      ]);
      if (THEMES.some((x) => x.id === theme)) {
        App.ui.theme = theme;
        document.documentElement.dataset.theme = theme;
        try { localStorage.setItem('srs.theme', theme); } catch { /* ignore */ }
      }
      setLang(lang === 'en' ? 'en' : 'zh');
      applyI18n();
      renderThemeButton();
      buildThemeMenu();
      renderLangSeg();
      renderPinBtn();

      // HarmonyOS boots with a memory-only localStorage shim. Restore the
      // panel layout from the Rust settings store once the bridge is ready;
      // the first paint uses defaults and this call re-applies the widths.
      if (window.__srsLocalStoreShim) {
        try {
          const layoutKeys = ['srs.sidebarWidth', 'srs.treeWidth', 'srs.sidebarCollapsed', 'srs.treeCollapsed'];
          const saved = await Promise.all(
            layoutKeys.map((key) => api.settings.get('ui.local.' + key, null)));
          const mirror = window.__srsLocalMirror;
          window.__srsLocalMirror = false;
          layoutKeys.forEach((key, index) => {
            const value = saved[index];
            if (value !== null && value !== undefined) {
              localStorage.setItem(key, String(value));
            }
          });
          window.__srsLocalMirror = mirror;
          if (App.layout && typeof App.layout.restore === 'function') App.layout.restore();
        } catch { /* defaults remain usable for this run */ }
      }

      // M0: follow-terminal is off unless the user enabled it in a previous
      // run. This happens before any session restores so panes inherit it.
      await App.files.loadFollowTerminal();

      await App.files.ensureRecent();
      App.files.renderRecent();
      await App.connections.refresh();

      if (App.transfer && typeof App.transfer.init === 'function') {
        try { await App.transfer.init(); }
        catch (error) {
          App.toast(App.errMsg(error), { type: 'error', title: t('transfer.init.failed'), timeout: 6000 });
        }
      }

      // Restore mini state if the window was reloaded while compact.
      try {
        const ws = await api.window.state();
        App.ui.pinned = ws.pinned !== false;
        renderPinBtn();
        if (ws.mini && App.can('mini')) {
          App.ui.mini = true;
          document.body.classList.add('mini');
          $('#mini').hidden = false;
          try { await App.monitor.tick(); } catch { /* non-fatal */ }
          App.mini.enter();
        }
      } catch { /* window API unavailable — stay full */ }

      App.monitor.start();

      // M1b-4b: poll the bridge's pending approvals once a second. No-op when
      // the bridge exposes no approvals API (older backend / browser harness).
      if (App.approvals && App.can('agent')) App.approvals.start();

      // Launch lands on the local shell by default. Saved SSH sessions still
      // reconnect in the background, but they no longer take the workspace at
      // startup; startupWorkspace() stops waiting as soon as local is active.
      const resumeIds = await api.settings.get('activeSessions', []);
      if (!App.ui.mini && !App.state.localActive && !App.state.activeId
        && App.can('local_terminal')) {
        try { await App.connections.activateLocal({ force: true }); } catch { /* non-fatal */ }
      }
      await App.startupWorkspace({ resumeIds });
      App.state.legacyRestoreForwards = (await api.settings.get('restoreForwards', true)) !== false;
      App.syncRestoreForwards();
      App.setStatus(App.state.localActive ? t('local.status.ready') : undefined);
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('init.failed') });
    }
  }
  wireTitlebar();
  boot();
})();
