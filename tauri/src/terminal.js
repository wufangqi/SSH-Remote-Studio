'use strict';
// Interactive SSH terminals. Each host owns a tab set (up to MAX terminals);
// switching hosts swaps the visible set and keeps every host's scrollback.
// xterm.js is vendored and loaded on first use (no bundler).
App.terminal = {
  MAX: 8,
  // localId -> pane. The backend terminal id only exists after open resolves.
  panes: new Map(),
  // connectionId -> { ids, activeId, nextSeq, lastCount, lastActiveIndex,
  //                   needsRestore, generation }
  hosts: new Map(),
  _libPromise: null,
  _observer: null,
  _resizeTimer: null,
  SCROLLBACK: 5000,

  // ---------- library / theme ----------
  ensureLibrary() {
    if (window.Terminal && window.FitAddon && window.FitAddon.FitAddon) return Promise.resolve();
    if (this._libPromise) return this._libPromise;
    const load = (src) => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error(src));
      (document.head || document.body).append(script);
    });
    this._libPromise = load('vendor/xterm/xterm.js')
      .then(() => load('vendor/xterm/addon-fit.js'))
      .catch((error) => {
        this._libPromise = null;
        throw error;
      });
    return this._libPromise;
  },

  theme() {
    if (typeof getComputedStyle !== 'function') return undefined;
    const cs = getComputedStyle(document.documentElement);
    const pick = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
    const bg = pick('--bg', '#0a0e13');
    const fg = pick('--fg', '#dce6f2');
    const surface = pick('--surface-2', '#1c2430');
    const accent = pick('--accent', '#2ee6a8');
    const danger = pick('--danger', '#f87171');
    const warn = pick('--warn', '#fbbf24');
    const info = pick('--info', '#38bdf8');
    const dim = pick('--fg-dim', '#7d8b9c');
    return {
      background: bg,
      foreground: fg,
      cursor: accent,
      cursorAccent: bg,
      selectionBackground: surface,
      black: bg,
      red: danger,
      green: accent,
      yellow: warn,
      blue: info,
      magenta: '#c084fc',
      cyan: '#22d3ee',
      white: fg,
      brightBlack: dim,
      brightRed: danger,
      brightGreen: accent,
      brightYellow: warn,
      brightBlue: info,
      brightMagenta: '#e879f9',
      brightCyan: '#67e8f9',
      brightWhite: '#ffffff',
    };
  },

  applyTheme() {
    const theme = this.theme();
    if (!theme) return;
    for (const pane of this.panes.values()) {
      if (pane.term) pane.term.options.theme = theme;
    }
  },

  // ---------- host / pane state ----------
  host(connectionId) {
    let host = this.hosts.get(connectionId);
    if (!host) {
      host = {
        connectionId,
        ids: [],
        activeId: null,
        nextSeq: 0,
        lastCount: 0,
        lastActiveIndex: 0,
        needsRestore: false,
        initialized: false,
        generation: 0,
      };
      this.hosts.set(connectionId, host);
    }
    return host;
  },

  currentHost() {
    const id = App.state.activeId;
    return id ? this.host(id) : null;
  },

  activePane() {
    const host = this.currentHost();
    return host && host.activeId ? this.panes.get(host.activeId) || null : null;
  },

  connected(connectionId) {
    const session = App.state.sessions[connectionId];
    return !!session && session.state === 'connected';
  },

  visible() {
    const view = $('#view-terminal');
    return !!view && !view.hidden;
  },

  // ---------- host lifecycle ----------
  onConnection(connectionId) {
    const host = this.host(connectionId);
    this.syncActive();
    if (!connectionId || !this.visible() || !this.connected(connectionId)) {
      this.render();
      return;
    }
    if (host.ids.length === 0) {
      let desired = 0;
      if (host.needsRestore) desired = Math.min(host.lastCount, this.MAX);
      else if (!host.initialized) desired = 1;
      if (desired > 0) this.buildPanes(host, desired, host.needsRestore ? host.lastActiveIndex : 0);
    }
    this.showActivePane(host);
    this.openActive(host);
    this.render();
  },

  onShow() {
    const connectionId = App.state.activeId;
    if (!connectionId) {
      this.render();
      return;
    }
    const host = this.host(connectionId);
    this.syncActive();
    if (!this.connected(connectionId)) {
      this.render();
      return;
    }
    if (host.ids.length === 0) {
      let desired = 0;
      if (host.needsRestore) desired = Math.min(host.lastCount, this.MAX);
      else if (!host.initialized) desired = 1;
      if (desired > 0) this.buildPanes(host, desired, host.needsRestore ? host.lastActiveIndex : 0);
    }
    this.showActivePane(host);
    this.openActive(host);
    const pane = host.activeId ? this.panes.get(host.activeId) : null;
    if (pane && pane.term) setTimeout(() => this.fit(pane), 0);
    this.render();
  },

  // A new SSH session replaced the old one. Rebuild the same number of tabs,
  // keeping the active index when possible. Duplicate calls (manual retry +
  // status poll) do not rebuild twice because `needsRestore` is consumed.
  onSessionReady(connectionId) {
    const host = this.host(connectionId);
    if (host.ids.length > 0 && !host.needsRestore) {
      if (this.visible() && connectionId === App.state.activeId) {
        this.showActivePane(host);
        this.openActive(host);
      }
      this.render();
      return;
    }
    const savedCount = host.needsRestore ? host.lastCount : 0;
    // Rebuild exactly the pre-disconnect count. Zero tabs stays on the empty
    // state with its New-terminal button; only a never-initialized host gets
    // the automatic first tab elsewhere.
    let desired = host.needsRestore
      ? Math.min(savedCount, this.MAX)
      : (this.visible() && connectionId === App.state.activeId && !host.initialized ? 1 : 0);
    host.needsRestore = false;
    host.generation += 1;
    this.detachHostPanes(host, true);
    if (desired > 0) this.buildPanes(host, desired, host.lastActiveIndex);
    if (this.visible() && connectionId === App.state.activeId) {
      this.showActivePane(host);
      this.openActive(host);
    }
    this.render();
  },

  // Disconnect: close every pane but remember how many tabs and which one was
  // active so a successful reconnect can rebuild them.
  drop(connectionId) {
    const host = this.hosts.get(connectionId);
    if (!host) return;
    this.rememberOrder(host);
    host.generation += 1;
    this.detachHostPanes(host, true);
    host.needsRestore = true;
    this.render();
  },

  // Connection deletion: forget the host and its remembered layout.
  forget(connectionId) {
    const host = this.hosts.get(connectionId);
    if (!host) return;
    host.generation += 1;
    this.detachHostPanes(host, true);
    this.hosts.delete(connectionId);
    this.render();
  },

  rememberOrder(host) {
    if (!host.ids.length) return;
    host.lastCount = host.ids.length;
    const index = host.ids.indexOf(host.activeId);
    host.lastActiveIndex = index >= 0 ? index : 0;
  },

  detachHostPanes(host, closeBackend) {
    const ids = [...host.ids];
    for (const localId of ids) {
      const pane = this.panes.get(localId);
      if (pane) this.removePane(pane, closeBackend);
    }
    host.ids = [];
    host.activeId = null;
  },

  // ---------- tab actions ----------
  buildPanes(host, count, activeIndex) {
    host.ids = [];
    host.activeId = null;
    host.nextSeq = 0;
    const total = Math.min(count, this.MAX);
    for (let index = 0; index < total; index += 1) {
      this.createTerminal(host.connectionId, { activate: false, updateCount: false, quiet: true });
    }
    host.lastCount = total;
    if (total > 0) {
      const index = Math.min(Math.max(activeIndex, 0), total - 1);
      host.activeId = host.ids[index];
      host.lastActiveIndex = index;
    }
    // Rebuilding a background host must not steal the visible panes/tabs from
    // the active host (NEW-2).
    if (host.connectionId === App.state.activeId) this.showActivePane(host);
    else this.syncActive();
    this.render();
  },

  createActive() {
    const connectionId = App.state.activeId;
    if (!connectionId || !this.connected(connectionId)) return null;
    return this.createTerminal(connectionId, { activate: true, updateCount: true });
  },

  createTerminal(connectionId, { activate = true, updateCount = true, quiet = false } = {}) {
    const host = this.host(connectionId);
    if (host.ids.length >= this.MAX) {
      if (!quiet) {
        App.toast(t('terminal.limit', { max: this.MAX }), { type: 'warn' });
        this.render();
      }
      return null;
    }
    if (!this.connected(connectionId)) return null;
    host.nextSeq += 1;
    const localId = `${connectionId}::${host.nextSeq}`;
    const pane = this.createPane(localId, connectionId, host.nextSeq);
    host.ids.push(localId);
    if (activate || !host.activeId) host.activeId = localId;
    host.lastActiveIndex = Math.max(0, host.ids.indexOf(host.activeId));
    host.initialized = true;
    if (updateCount) host.lastCount = host.ids.length;
    host.needsRestore = false;
    if (!quiet) {
      this.showActivePane(host);
      this.render();
    }
    if (activate && this.visible() && connectionId === App.state.activeId) {
      this.openPane(pane);
    }
    return pane;
  },

  selectPane(localId, { open = true } = {}) {
    const pane = this.panes.get(localId);
    if (!pane) return;
    const host = this.hosts.get(pane.hostId);
    if (!host || !host.ids.includes(localId)) return;
    host.activeId = localId;
    host.lastActiveIndex = host.ids.indexOf(localId);
    this.showActivePane(host);
    if (open) this.openActive(host);
    this.render();
  },

  // Close one tab. The active tab moves to its right neighbour, else its left.
  closeTerminal(localId) {
    const pane = this.panes.get(localId);
    if (!pane) return;
    const host = this.hosts.get(pane.hostId);
    const index = host ? host.ids.indexOf(localId) : -1;
    const wasActive = !!host && host.activeId === localId;
    this.removePane(pane, true);
    if (!host || index < 0) return;
    host.ids.splice(index, 1);
    if (wasActive) {
      host.activeId = host.ids[index] || host.ids[index - 1] || null;
    }
    if (!host.activeId && host.ids.length) host.activeId = host.ids[0];
    host.lastCount = host.ids.length;
    const activeIndex = host.activeId ? host.ids.indexOf(host.activeId) : -1;
    host.lastActiveIndex = activeIndex >= 0 ? activeIndex : 0;
    this.showActivePane(host);
    this.openActive(host);
    this.render();
  },

  showActivePane(host) {
    const activeHost = host ? host.connectionId : null;
    const activeLocal = host ? host.activeId : null;
    let visible = null;
    for (const pane of this.panes.values()) {
      const show = pane.hostId === activeHost && pane.localId === activeLocal;
      pane.el.hidden = !show;
      if (show) visible = pane;
    }
    this.showEmpty(!visible);
    if (visible && visible.term) setTimeout(() => this.fit(visible), 0);
  },

  syncActive() {
    this.showActivePane(this.currentHost());
  },

  openActive(host) {
    if (!host || !this.visible() || host.connectionId !== App.state.activeId) return;
    if (!this.connected(host.connectionId)) return;
    const pane = host.activeId ? this.panes.get(host.activeId) : null;
    if (!pane) return;
    if (pane.status === 'idle') this.openPane(pane);
    else if (pane.status === 'opening' || pane.status === 'ready') this.focus(pane);
  },

  // ---------- PTY open / events ----------
  async openPane(pane) {
    const host = this.hosts.get(pane.hostId);
    if (!host || !this.visible() || host.connectionId !== App.state.activeId) return;
    if (!this.connected(host.connectionId)) {
      this.render();
      return;
    }
    if (pane.status === 'opening' || pane.status === 'ready') return;
    const token = ++pane.token;
    const generation = host.generation;
    pane.status = 'opening';
    pane.error = null;
    pane.closeInfo = null;
    pane.exit = null;
    pane.backendId = null;
    pane.pendingInput = '';
    this.render();
    try {
      await this.ensureLibrary();
      if (!this.paneCurrent(pane, token, host, generation)) return;
      if (!pane.term) this.createTerm(pane);
      else {
        try { pane.term.reset(); } catch { /* not opened yet */ }
      }
      pane.el.hidden = !(host.activeId === pane.localId);
      if (!pane.opened) {
        pane.term.open(pane.surface);
        pane.opened = true;
      }
      this.fit(pane);
      const dims = (pane.fit && pane.fit.proposeDimensions()) || { cols: 80, rows: 24 };
      pane.cols = Math.max(1, dims.cols || 80);
      pane.rows = Math.max(1, dims.rows || 24);

      const result = await window.api.terminal.open(host.connectionId, pane.cols, pane.rows, {
        onData: (message) => {
          if (pane.token !== token || !pane.term) return;
          const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
          pane.term.write(bytes);
        },
        onControl: (event) => {
          if (pane.token !== token) return;
          this.onControl(pane, event);
        },
      });
      if (!this.paneCurrent(pane, token, host, generation)) {
        // Closed/replaced while the channel was opening.
        try { await window.api.terminal.close(result.terminalId); } catch { /* already gone */ }
        return;
      }
      pane.channels = { onData: result.onData, onControl: result.onControl };
      pane.backendId = result.terminalId;
      if (pane.status === 'opening') pane.status = 'ready';
      pane.cols = result.cols || pane.cols;
      pane.rows = result.rows || pane.rows;
      this.flushInput(pane);
      this.render();
      this.fit(pane);
      this.focus(pane);
    } catch (error) {
      if (!this.paneCurrent(pane, token, host, generation)) return;
      this.fail(pane, error);
    }
  },

  paneCurrent(pane, token, host, generation) {
    return this.panes.has(pane.localId)
      && pane.token === token
      && this.hosts.get(pane.hostId) === host
      && host.generation === generation;
  },

  onControl(pane, event) {
    if (!event || typeof event !== 'object') return;
    if (event.terminalId && pane.backendId && event.terminalId !== pane.backendId) return;
    switch (event.type) {
      case 'started':
        // A local close can win the race with the `started` publish; never
        // revive a pane that already reached a terminal state.
        if (pane.status === 'closed' || pane.status === 'error') break;
        pane.backendId = event.terminalId;
        if (pane.status === 'opening') pane.status = 'ready';
        this.flushInput(pane);
        this.render();
        break;
      case 'exit':
        pane.exit = event;
        break;
      case 'closed':
        pane.status = 'closed';
        pane.closeInfo = event;
        if (!pane.backendId && event.terminalId) pane.backendId = event.terminalId;
        // P3: a prior `error` (for example a rejected PTY/shell) stays visible.
        if (pane.backendId) {
          try { window.api.terminal.close(pane.backendId).catch(() => {}); } catch { /* ignore */ }
        }
        this.render();
        break;
      case 'error':
        pane.status = 'error';
        pane.error = event;
        if (!pane.backendId && event.terminalId) pane.backendId = event.terminalId;
        this.render();
        break;
      default:
        break;
    }
  },

  fail(pane, error) {
    pane.status = 'error';
    pane.error = { message: App.errMsg ? App.errMsg(error) : String(error) };
    this.render();
  },

  reopenPane(pane) {
    const host = this.hosts.get(pane.hostId);
    if (!host || !this.connected(host.connectionId)) {
      this.render();
      return;
    }
    pane.status = 'idle';
    pane.error = null;
    pane.closeInfo = null;
    pane.exit = null;
    pane.backendId = null;
    pane.pendingInput = '';
    this.openPane(pane);
  },

  // ---------- pane DOM / xterm ----------
  createPane(localId, connectionId, seq) {
    const hostEl = $('#terminal-host');
    const pane = {
      localId,
      hostId: connectionId,
      seq,
      token: 0,
      status: 'idle',
      backendId: null,
      channels: null,
      term: null,
      fit: null,
      opened: false,
      cols: 80,
      rows: 24,
      pendingInput: '',
      exit: null,
      closeInfo: null,
      error: null,
    };
    const root = el('div', { class: 'terminal-pane', 'data-terminal-id': localId });
    root.hidden = true;
    const notice = el('div', { class: 'terminal-notice' });
    notice.hidden = true;
    const surface = el('div', { class: 'terminal-surface' });
    root.append(notice, surface);
    if (hostEl) hostEl.append(root);
    pane.el = root;
    pane.notice = notice;
    pane.surface = surface;
    this.panes.set(localId, pane);
    return pane;
  },

  createTerm(pane) {
    const term = new window.Terminal({
      scrollback: this.SCROLLBACK,
      fontFamily: '"Cascadia Mono", "JetBrains Mono", Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.2,
      cursorBlink: true,
      allowTransparency: true,
      theme: this.theme(),
      convertEol: false,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.onData((data) => this.write(pane, data));
    term.onResize(({ cols, rows }) => {
      if (pane.status !== 'ready' || !pane.backendId) return;
      window.api.terminal.resize(pane.backendId, cols, rows).catch(() => {});
    });
    pane.term = term;
    pane.fit = fit;
    this.observe();
  },

  removePane(pane, closeBackend) {
    pane.token += 1;
    this.panes.delete(pane.localId);
    if (pane.channels) {
      try { pane.channels.onData.cleanup(); } catch { /* ignore */ }
      try { pane.channels.onControl.cleanup(); } catch { /* ignore */ }
    }
    if (pane.term) {
      try { pane.term.dispose(); } catch { /* ignore */ }
    }
    if (pane.el && typeof pane.el.remove === 'function') pane.el.remove();
    if (closeBackend && pane.backendId) {
      try { window.api.terminal.close(pane.backendId).catch(() => {}); } catch { /* ignore */ }
    }
    if (this.activePane() === pane) this.showEmpty(true);
  },

  write(pane, data) {
    if (!data) return;
    if (pane.status === 'ready' && pane.backendId) {
      window.api.terminal.write(pane.backendId, data).catch((error) => this.fail(pane, error));
      return;
    }
    // Opening is the only state that buffers input; closed/error discard it.
    if (pane.status === 'opening' && pane.pendingInput.length < 4096) {
      pane.pendingInput += data;
    }
  },

  flushInput(pane) {
    if (!pane.pendingInput || !pane.backendId || pane.status !== 'ready') return;
    const data = pane.pendingInput;
    pane.pendingInput = '';
    window.api.terminal.write(pane.backendId, data).catch((error) => this.fail(pane, error));
  },

  focus(pane) {
    if (!pane || !pane.term || pane.el.hidden) return;
    try { pane.term.focus(); } catch { /* hidden terminal */ }
  },

  // ---------- sizing ----------
  observe() {
    if (this._observer || typeof ResizeObserver === 'undefined') return;
    const host = $('#terminal-host');
    if (!host) return;
    this._observer = new ResizeObserver(() => {
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => {
        const pane = this.activePane();
        if (pane && !pane.el.hidden) this.fit(pane);
      }, 80);
    });
    this._observer.observe(host);
  },

  fit(pane) {
    if (!pane || !pane.fit || !pane.term || pane.el.hidden) return;
    let dims;
    try { dims = pane.fit.proposeDimensions(); } catch { dims = null; }
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
    pane.fit.fit();
    pane.cols = dims.cols;
    pane.rows = dims.rows;
  },

  // Called at boot: a renderer reload leaves no panes, so any terminal still
  // registered in the backend belongs to a dead view.
  async resetBackend() {
    try { await window.api.terminal.closeAll(); } catch { /* backend not ready */ }
  },

  // ---------- rendering ----------
  showEmpty(show) {
    const empty = $('#terminal-empty');
    if (empty) empty.hidden = !show;
  },

  statusText(pane) {
    if (!pane) return '';
    if (pane.status === 'opening') return t('terminal.opening');
    const errorMessage = pane.error && pane.error.message ? pane.error.message : '';
    if (pane.status === 'error') {
      return errorMessage
        ? t('terminal.failed', { message: errorMessage })
        : t('terminal.failed.generic');
    }
    if (pane.status === 'closed') {
      const info = pane.closeInfo || {};
      let closedText;
      if (info.reason === 'rejected') {
        closedText = t('terminal.closed.rejected');
        if (info.message && !errorMessage) closedText += ' · ' + info.message;
      } else if (info.reason === 'replaced') {
        closedText = t('terminal.closed.replaced');
      } else if (info.reason === 'remote') {
        closedText = t('terminal.closed.remote');
      } else if (info.reason === 'transport') {
        closedText = t('terminal.closed.transport');
      } else {
        closedText = t('terminal.closed.local');
      }
      if (pane.exit) {
        if (pane.exit.signal) closedText += ' · ' + t('terminal.exit.signal', { signal: pane.exit.signal });
        else if (typeof pane.exit.code === 'number') closedText += ' · ' + t('terminal.exit.code', { code: pane.exit.code });
      }
      if (errorMessage) {
        return t('terminal.failed', { message: errorMessage }) + ' · ' + closedText;
      }
      return closedText;
    }
    return '';
  },

  renderTabs() {
    const bar = $('#terminal-tabs');
    const list = $('#terminal-tab-list');
    const add = $('#btn-terminal-new');
    const hint = $('#terminal-limit-hint');
    const host = this.currentHost();
    const connected = !!host && this.connected(host.connectionId);
    if (!connected) {
      if (bar) bar.hidden = true;
      return;
    }
    if (bar) bar.hidden = false;
    if (list) {
      list.innerHTML = '';
      host.ids.forEach((localId, index) => {
        const pane = this.panes.get(localId);
        if (!pane) return;
        const label = t('terminal.tab', { n: index + 1 });
        const tab = el('div', {
          class: 'terminal-tab' + (host.activeId === localId ? ' active' : ''),
          role: 'tab',
          'data-terminal-id': localId,
          title: label,
        });
        tab.addEventListener('click', () => this.selectPane(localId));
        const close = el('button', {
          type: 'button',
          class: 'terminal-tab-close',
          title: t('terminal.close'),
          'aria-label': t('terminal.close'),
        }, '×');
        close.addEventListener('click', (event) => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
          this.closeTerminal(localId);
        });
        tab.append(el('span', { class: 'terminal-tab-label' }, label), close);
        list.append(tab);
      });
    }
    const atLimit = host.ids.length >= this.MAX;
    if (add) {
      add.disabled = atLimit;
      add.title = t('terminal.new.title', { max: this.MAX });
    }
    if (hint) {
      hint.hidden = !atLimit;
      hint.textContent = atLimit ? t('terminal.limit.hint', { max: this.MAX }) : '';
    }
  },

  renderNotice(pane) {
    if (!pane) return;
    const text = this.statusText(pane);
    pane.notice.innerHTML = '';
    if (!text) {
      pane.notice.hidden = true;
      return;
    }
    pane.notice.hidden = false;
    pane.notice.className = 'terminal-notice ' + (pane.error || pane.status === 'error' ? 'error' : 'info');
    pane.notice.append(el('span', { class: 'terminal-notice-text' }, text));
    if (pane.status === 'closed' || pane.status === 'error') {
      pane.notice.append(el('button', {
        class: 'ghost small',
        type: 'button',
        onclick: () => this.reopenPane(pane),
      }, t('terminal.reopen')));
    }
  },

  render() {
    const host = this.currentHost();
    const connected = !!host && this.connected(host.connectionId);
    const pane = this.activePane();
    const title = $('#terminal-empty-title');
    const hint = $('#terminal-empty-hint');
    const newButton = $('#btn-terminal-empty-new');
    if (title) title.textContent = connected ? t('terminal.empty.title') : t('terminal.empty.noSession');
    if (hint) hint.textContent = connected ? t('terminal.empty.hint') : t('terminal.empty.noSessionHint');
    if (newButton) newButton.hidden = !connected;
    this.renderTabs();
    if (!pane) {
      this.showEmpty(true);
      return;
    }
    this.showEmpty(false);
    this.renderNotice(pane);
  },
};