'use strict';
// Settings dialog (UI option A): the application menu opens this panel, and the
// Agent service section is the one place the local bridge can be stopped now
// and configured for the next launch. Classic script; hangs off window.App.
(function () {
  const api = window.api;
  const $ = (sel) => document.querySelector(sel);
  let opener = null;
  let poll = null;
  let busy = false;
  let lastStatus = null;
  // P0.2: "this machine" as an execution host is opt-in. The persisted key is
  // `localHost`; App.state.localHostEnabled is the one shared copy the runtimes
  // page and the dispatch form read, so the switch and the host list cannot
  // disagree.
  const LOCAL_HOST_KEY = 'localHost';
  let localBusy = false;

  function el(id) { return document.getElementById(id); }

  function setHidden(node, hidden) {
    if (node) node.hidden = hidden;
  }

  function localEnabled() {
    return !!(App.state && App.state.localHostEnabled === true);
  }

  function renderLocalHost(enabled) {
    const toggle = el('local-host');
    if (!toggle) return;
    toggle.setAttribute('aria-checked', String(!!enabled));
  }

  // The switch reflects the store, which is the truth. A read failure keeps it
  // off (the default) rather than claiming a value the panel could not read.
  async function refreshLocalHost() {
    renderLocalHost(localEnabled());
    if (!api || !api.settings) return;
    try {
      const stored = await api.settings.get(LOCAL_HOST_KEY, false);
      const enabled = stored === true;
      App.state.localHostEnabled = enabled;
      renderLocalHost(enabled);
    } catch {
      App.state.localHostEnabled = false;
      renderLocalHost(false);
    }
  }

  async function toggleLocalHost() {
    const toggle = el('local-host');
    if (!toggle || localBusy) return;
    const next = toggle.getAttribute('aria-checked') !== 'true';
    localBusy = true;
    renderLocalHost(next);
    try {
      await api.settings.set(LOCAL_HOST_KEY, next);
      App.state.localHostEnabled = next;
    } catch (error) {
      // Nothing was persisted: put the switch back and say why.
      renderLocalHost(!next);
      App.toast(App.errMsg(error), { type: 'error', title: t('settings.localHost.failed') });
      return;
    } finally {
      localBusy = false;
    }
    // The runtimes page owns the host list: repaint it so the local entry
    // appears (or disappears) without reopening the page.
    if (App.runtimes && typeof App.runtimes.refresh === 'function') {
      try { App.runtimes.refresh(); } catch { /* the page keeps its last render */ }
    }
    if (App.terminalComposer && typeof App.terminalComposer.sync === 'function') {
      try { App.terminalComposer.sync(); } catch { /* the composer keeps its last render */ }
    }
  }

  function renderAutoStart(enabled) {
    const toggle = el('svc-auto');
    if (!toggle) return;
    toggle.setAttribute('aria-checked', String(enabled));
  }

  function renderStatus(status) {
    lastStatus = status;
    const running = status && status.state === 'running';
    const unavailable = status && status.state === 'unavailable';
    const card = el('svc-card');
    if (card) {
      card.classList.toggle('stopped', !running && !unavailable);
      card.classList.toggle('unavailable', unavailable);
    }
    if (el('svc-state')) {
      el('svc-state').textContent = running
        ? t('settings.agent.running')
        : unavailable
          ? t('settings.agent.unavailable')
          : t('settings.agent.stopped');
    }
    if (el('svc-owner')) {
      el('svc-owner').textContent = !status
        ? ''
        : running
          ? (status.owner === 'srsd'
            ? t('settings.agent.ownerSrsd')
            : t('settings.agent.ownerApp'))
          : t('settings.agent.ownerNone');
    }
    if (el('svc-address')) el('svc-address').textContent = (running && status.address) || '—';
    if (el('svc-pid')) el('svc-pid').textContent = (running && status.pid) || '—';

    // The MCP snippet only exists while the bridge is running: a stopped
    // service has no endpoint to point a client at.
    const mcp = el('svc-mcp');
    const mcpReady = !!(running && status && status.mcpConfig);
    if (mcp) mcp.hidden = !mcpReady;
    const mcpCopy = el('svc-mcp-copy');
    if (mcpCopy) mcpCopy.disabled = !mcpReady || busy;

    const box = el('svc-action-box');
    if (box) box.classList.toggle('stopped', !running);
    if (el('svc-action-title')) {
      el('svc-action-title').textContent = running
        ? t('settings.agent.stopTitle')
        : t('settings.agent.startTitle');
    }
    if (el('svc-action-desc')) {
      el('svc-action-desc').textContent = running
        ? t('settings.agent.stopDesc')
        : t('settings.agent.startDesc');
    }
    const action = el('svc-action');
    if (action) {
      action.textContent = running ? t('settings.agent.stop') : t('settings.agent.start');
      action.classList.toggle('danger', running);
      action.classList.toggle('start', !running);
      action.disabled = busy;
    }
    if (!running) setHidden(el('svc-confirm'), true);
    if (status) renderAutoStart(status.autoStart !== false);
  }

  function showError(error) {
    const box = el('svc-error');
    if (!box) return;
    box.textContent = error ? App.errMsg(error) : '';
    box.hidden = !error;
  }

  async function refresh() {
    if (!api || !api.agentService) return;
    try {
      const status = await api.agentService.status();
      renderStatus(status);
      showError(null);
    } catch (error) {
      // A status read must not spam toasts while polling; keep it in the panel.
      showError(error);
    }
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    const actionBtn = el('svc-action');
    if (actionBtn) actionBtn.disabled = true;
    const mcpCopy = el('svc-mcp-copy');
    if (mcpCopy) mcpCopy.disabled = true;
    showError(null);
    try {
      const status = await action();
      renderStatus(status);
      App.toast(
        status && status.state === 'running'
          ? t('settings.agent.started')
          : t('settings.agent.stoppedToast'),
        { type: 'success', title: t('settings.agent.title') });
    } catch (error) {
      showError(error);
      App.toast(App.errMsg(error), { type: 'error', title: t('settings.agent.title'), timeout: 6000 });
    } finally {
      busy = false;
      if (lastStatus) renderStatus(lastStatus);
      else if (actionBtn) actionBtn.disabled = false;
    }
  }

  function stop() {
    return run(() => api.agentService.stop());
  }

  function start() {
    return run(() => api.agentService.start());
  }

  // Clipboard with the same fallback the rest of the UI uses; the MCP snippet
  // is plain JSON, so it never contains a token or an endpoint credential.
  async function copyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard
        && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through to the selection fallback */ }
    try {
      const box = document.createElement('textarea');
      box.className = 'mcp-copy-buffer';
      box.value = text;
      box.setAttribute('readonly', 'readonly');
      document.body.append(box);
      box.focus();
      box.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      box.remove();
      return !!ok;
    } catch {
      return false;
    }
  }

  async function copyMcpConfig() {
    const config = lastStatus && lastStatus.mcpConfig;
    if (!config) return;
    const ok = await copyText(JSON.stringify(config, null, 2));
    App.toast(
      ok ? t('settings.agent.mcpCopied') : t('settings.agent.mcpCopyFailed'),
      { type: ok ? 'success' : 'error', timeout: ok ? 1800 : 3200 });
  }

  function onAction() {
    if (!lastStatus || lastStatus.state === 'running') {
      // Interrupting running tasks is destructive, so ask first. The confirm
      // strip is inline (not a nested modal) and keeps the button reachable.
      setHidden(el('svc-confirm'), false);
      return;
    }
    start();
  }

  async function toggleAutoStart() {
    const toggle = el('svc-auto');
    if (!toggle || busy) return;
    const next = toggle.getAttribute('aria-checked') !== 'true';
    renderAutoStart(next);
    try {
      await api.settings.set('agentAutoStart', next);
    } catch (error) {
      renderAutoStart(!next);
      App.toast(App.errMsg(error), { type: 'error', title: t('settings.agent.title') });
    }
  }

  function open(trigger) {
    opener = trigger || document.activeElement;
    const dialog = el('settings-dialog');
    if (!dialog) return;
    setHidden(el('settings-scrim'), false);
    dialog.hidden = false;
    showError(null);
    // The menu click that opened us already bubbled; close the popover here so
    // the dialog is not visually stacked under it.
    const menu = el('app-menu');
    if (menu) menu.hidden = true;
    const menuBtn = el('app-menu-btn');
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    refresh();
    refreshLocalHost();
    if (poll) clearInterval(poll);
    poll = setInterval(refresh, 2000);
    const close = el('settings-close');
    if (close) setTimeout(() => close.focus(), 20);
  }

  function close() {
    const dialog = el('settings-dialog');
    if (!dialog) return;
    dialog.hidden = true;
    setHidden(el('settings-scrim'), true);
    setHidden(el('svc-confirm'), true);
    showError(null);
    if (poll) { clearInterval(poll); poll = null; }
    if (opener && typeof opener.focus === 'function') {
      try { opener.focus(); } catch { /* opener is gone */ }
    }
  }

  function isOpen() {
    const dialog = el('settings-dialog');
    return !!dialog && !dialog.hidden;
  }

  function wire() {
    const menuBtn = el('app-menu-btn');
    const menuRow = el('menu-settings');
    if (menuRow) menuRow.addEventListener('click', (e) => { e.stopPropagation(); open(menuBtn || menuRow); });
    if (menuBtn) menuBtn.addEventListener('click', () => { opener = menuBtn; });
    const closeBtn = el('settings-close');
    if (closeBtn) closeBtn.addEventListener('click', close);
    const scrim = el('settings-scrim');
    if (scrim) scrim.addEventListener('click', close);
    const auto = el('svc-auto');
    if (auto) auto.addEventListener('click', toggleAutoStart);
    const localHost = el('local-host');
    if (localHost) localHost.addEventListener('click', () => { toggleLocalHost().catch(() => {}); });
    const mcpCopy = el('svc-mcp-copy');
    if (mcpCopy) mcpCopy.addEventListener('click', copyMcpConfig);
    const action = el('svc-action');
    if (action) action.addEventListener('click', onAction);
    const cancel = el('svc-confirm-cancel');
    if (cancel) cancel.addEventListener('click', () => setHidden(el('svc-confirm'), true));
    const confirm = el('svc-confirm-stop');
    if (confirm) confirm.addEventListener('click', () => { setHidden(el('svc-confirm'), true); stop(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); close(); }
    });
  }

  App.settings = { open, close, refresh };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
