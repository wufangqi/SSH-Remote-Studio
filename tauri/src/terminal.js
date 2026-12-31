'use strict';
// Interactive SSH terminals. Each host owns a tab set (up to MAX terminals);
// switching hosts swaps the visible set and keeps every host's scrollback.
// xterm.js is vendored and loaded on first use (no bundler).
App.terminal = {
  MAX: 8,
  // The local shell is its own host. It never enters App.state.sessions and
  // keeps panes while an SSH host owns the workspace.
  LOCAL_HOST: 'local',
  // localId -> pane. The backend terminal id only exists after open resolves.
  panes: new Map(),
  // connectionId -> { ids, activeId, nextSeq, lastCount, lastActiveIndex,
  //                   needsRestore, generation }
  hosts: new Map(),
  _libPromise: null,
  _observer: null,
  _resizeTimer: null,
  _homeCache: new Map(),
  SCROLLBACK: 5000,
  // Clipboard image formats that coding CLIs (Claude Code, Codex, Antigravity
  // CLI) attach when a path is pasted as media. Chromium exposes screenshots
  // as PNG; the rest cover copied image files on other WebViews.
  PASTE_IMAGE_EXTENSIONS: {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
  },
  PASTE_IMAGE_MAX: 20 * 1024 * 1024,

  // ---------- library / theme ----------
  ensureLibrary() {
    if (window.Terminal && window.FitAddon && window.FitAddon.FitAddon) return Promise.resolve();
    if (this._libPromise) return this._libPromise;
    const load = (src) => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.onload = () => resolve(undefined);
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

  isLocal(connectionId) {
    return connectionId === this.LOCAL_HOST;
  },

  // Ownership check for link/follow work. Local panes never rely on activeId
  // (that field stays SSH-only); the files target must still be local.
  hostIdActive(connectionId) {
    if (!connectionId) return false;
    if (this.isLocal(connectionId)) {
      return App.state.localActive === true
        && !!(App.files && App.files.targetId && App.files.targetId() === 'local');
    }
    return App.state.localActive !== true && App.state.activeId === connectionId;
  },

  hostActive(pane) {
    return !!pane
      && this.panes.get(pane.localId) === pane
      && this.hostIdActive(pane.hostId);
  },

  // Workspace owner: the local view wins while localActive, otherwise the
  // active SSH id. `App.state.activeId` stays SSH-only.
  currentHostId() {
    return App.state.localActive ? this.LOCAL_HOST : App.state.activeId;
  },

  currentHost() {
    const id = this.currentHostId();
    // Read-only: closing the local host must not resurrect it by rendering.
    return id ? this.hosts.get(id) || null : null;
  },

  activePane() {
    const host = this.currentHost();
    return host && host.activeId ? this.panes.get(host.activeId) || null : null;
  },

  connected(connectionId) {
    if (this.isLocal(connectionId)) return true;
    const session = App.state.sessions[connectionId];
    return !!session && session.state === 'connected';
  },

  visible() {
    const view = $('#view-terminal');
    return !!view && !view.hidden;
  },

  // ---------- host lifecycle ----------
  onConnection(connectionId) {
    // A slow caller may resolve after the workspace moved to another host or
    // to the local shell; never show/create panes for a host that lost focus.
    if (connectionId && connectionId !== this.currentHostId()) {
      this.render();
      return;
    }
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
    const connectionId = this.currentHostId();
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
    if (pane && App.files && App.files.followTerminal) {
      this.ensureIntegration(pane);
    }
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
    this._homeCache.delete(connectionId);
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
    this._homeCache.delete(connectionId);
    host.generation += 1;
    this.detachHostPanes(host, true);
    this.hosts.delete(connectionId);
    this.render();
  },

  // Close every local pane and forget the local host. SSH panes are untouched.
  closeAllLocal() {
    const host = this.hosts.get(this.LOCAL_HOST);
    if (host) this.detachHostPanes(host, true);
    this.hosts.delete(this.LOCAL_HOST);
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
    if (host.connectionId === this.currentHostId()) this.showActivePane(host);
    else this.syncActive();
    this.render();
  },

  createActive() {
    const connectionId = this.currentHostId();
    if (!connectionId || !this.connected(connectionId)) return null;
    return this.createTerminal(connectionId, { activate: true, updateCount: true });
  },

  createTerminal(connectionId, { activate = true, updateCount = true, quiet = false } = {}) {
    const host = this.host(connectionId);
    if (host.ids.length >= this.MAX) {
      if (!quiet) {
        const key = this.isLocal(connectionId) ? 'local.limit' : 'terminal.limit';
        App.toast(t(key, { max: this.MAX }), { type: 'warn' });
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
    if (activate && this.visible() && connectionId === this.currentHostId()) {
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
    if (!this.isLocal(pane.hostId) && App.files && App.files.followTerminal) {
      this.ensureIntegration(pane);
    }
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
    if (!host || !this.visible() || host.connectionId !== this.currentHostId()) return;
    if (!this.connected(host.connectionId)) return;
    const pane = host.activeId ? this.panes.get(host.activeId) : null;
    if (!pane) return;
    if (pane.status === 'idle') this.openPane(pane);
    else if (pane.status === 'opening' || pane.status === 'ready') this.focus(pane);
  },

  // ---------- PTY open / events ----------
  async openPane(pane) {
    const host = this.hosts.get(pane.hostId);
    if (!host || !this.visible() || host.connectionId !== this.currentHostId()) return;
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
    // A fresh PTY means a new remote shell: old hooks and cwd are gone.
    pane.remoteCwd = null;
    pane.shell = null;
    pane.integration = false;
    pane.integrationPending = false;
    pane.followError = '';
    pane.followDeferred = '';
    pane.retryAt = 0;
    if (pane.retryTimer) clearTimeout(pane.retryTimer);
    pane.retryTimer = null;
    if (pane.statCache) pane.statCache.clear();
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

      const channels = {
        onData: (message) => {
          if (pane.token !== token || !pane.term) return;
          const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
          pane.term.write(bytes);
        },
        onControl: (event) => {
          if (pane.token !== token) return;
          this.onControl(pane, event);
        },
      };
      const result = this.isLocal(host.connectionId)
        ? await window.api.localTerminal.open(pane.cols, pane.rows, channels)
        : await window.api.terminal.open(host.connectionId, pane.cols, pane.rows, channels);
      if (!this.paneCurrent(pane, token, host, generation)) {
        // Closed/replaced while the channel was opening.
        try { await window.api.terminal.close(result.terminalId); } catch { /* already gone */ }
        return;
      }
      pane.channels = { onData: result.onData, onControl: result.onControl };
      pane.backendId = result.terminalId;
      pane.shell = result.shell || null;
      // The Windows backend installs its OSC7 hook before the first prompt;
      // this also covers reopening an existing local pane.
      if (this.isLocal(host.connectionId) && pane.shell === 'powershell') pane.integration = true;
      if (pane.status === 'opening') pane.status = 'ready';
      pane.cols = result.cols || pane.cols;
      pane.rows = result.rows || pane.rows;
      this.flushInput(pane);
      this.render();
      this.fit(pane);
      this.focus(pane);
      if (App.files && App.files.followTerminal) {
        this.ensureIntegration(pane);
      }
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
      // M0/M1 state: OSC 7 cwd, shell integration and the per-pane stat cache.
      remoteCwd: null,
      shell: null,
      integration: false,
      integrationPending: false,
      followError: '',
      followDeferred: '',
      retryTimer: null,
      retryAt: 0,
      statCache: window.RemotePath ? window.RemotePath.createStatCache() : null,
      oscDisposable: null,
      linkDisposable: null,
      writeParsedDisposable: null,
      bufferDisposable: null,
      // Remote temp files uploaded for pasted clipboard images; removed when
      // the pane closes.
      clipboardFiles: [],
      pastePending: false,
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
    if (typeof term.attachCustomKeyEventHandler === 'function') {
      term.attachCustomKeyEventHandler((event) => this.handleTerminalKey(pane, event));
    }
    pane.term = term;
    pane.fit = fit;
    // OSC 7 is emitted by the local PowerShell prompt hook too, so follow works
    // for both providers. Link providers are installed for both; extraction
    // differs (local supports Windows drive paths). The SSH shell integration
    // probe never runs for the local PTY.
    this.bindOsc7(pane);
    this.bindFileLinks(pane);
    this.bindIntegrationRetry(pane);
    this.bindContextMenu(pane);
    if (this.isLocal(pane.hostId)) {
      const platform = (App.state.appInfo && App.state.appInfo.platform) || '';
      if (platform && /^win/i.test(platform)) {
        // The Windows backend installs its prompt hook before the first prompt.
        // Unknown platform stays unintegrated until local_terminal_open reports
        // the actual shell, so Unix is never mistaken for Windows.
        pane.integration = true;
      }
    }
    this.observe();
  },

  // ---------- copy selection / paste clipboard ----------
  // Returns false to stop xterm from sending the key to the shell.
  handleTerminalKey(pane, event) {
    if (!pane || !pane.term || !event) return true;
    // xterm calls this for keydown, keyup and keypress; acting on all three
    // would copy or paste twice for one keystroke.
    if (event.type && event.type !== 'keydown') return true;
    if (this.handleTerminalCopyKey(pane, event) === false) return false;
    const key = String(event.key || '').toLowerCase();
    // Ctrl+V / Ctrl+Shift+V / Cmd+V / Shift+Insert paste from the local
    // clipboard. xterm would otherwise encode Ctrl+V as ^V (0x16) and the
    // remote shell would print it instead of pasting. AltGr arrives as
    // Ctrl+Alt on Windows layouts, so keep Alt out.
    const pasteShortcut = (key === 'v' && (event.ctrlKey || event.metaKey) && !event.altKey)
      || (key === 'insert' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey);
    if (!pasteShortcut) return true;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    this.pasteFromClipboard(pane).catch(() => {});
    return false;
  },

  handleTerminalCopyKey(pane, event) {
    if (!pane || !pane.term || !event) return true;
    const key = String(event.key || '').toLowerCase();
    const hasSelection = typeof pane.term.hasSelection === 'function' && pane.term.hasSelection();
    const ctrlC = event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey && key === 'c';
    if (ctrlC && !hasSelection) return true; // plain Ctrl+C stays SIGINT
    const copyShortcut = (event.ctrlKey && event.shiftKey && key === 'c')
      || (event.metaKey && !event.ctrlKey && key === 'c')
      || (event.ctrlKey && key === 'insert')
      || (ctrlC && hasSelection);
    if (!copyShortcut) return true;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (hasSelection) this.copyTerminalSelection(pane);
    return false;
  },

  // CSP-safe fallback: select the offscreen container with a Range instead of
  // textarea.select(), so xterm keeps focus and does not rewrite inline styles.
  copyTextWithSelection(text) {
    let box = null;
    let selection = null;
    try {
      box = document.createElement('div');
      box.className = 'terminal-copy-buffer';
      box.textContent = text;
      document.body.append(box);
      selection = typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (!selection || typeof document.createRange !== 'function') {
        box.remove();
        return false;
      }
      const range = document.createRange();
      range.selectNodeContents(box);
      selection.removeAllRanges();
      selection.addRange(range);
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      selection.removeAllRanges();
      box.remove();
      return !!ok;
    } catch {
      try { if (selection) selection.removeAllRanges(); } catch { /* ignore */ }
      try { if (box) box.remove(); } catch { /* ignore */ }
      return false;
    }
  },

  copyTerminalSelection(pane, textOverride) {
    // The context menu passes the selection captured when it opened, so a
    // click on the menu cannot lose the text to a focus/selection change.
    let text = '';
    if (typeof textOverride === 'string') {
      text = textOverride;
    } else {
      try { text = pane && pane.term && pane.term.getSelection ? pane.term.getSelection() : ''; }
      catch { text = ''; }
    }
    if (!text) return;
    const failed = () => {
      if (App.toast) App.toast(t('terminal.copyFailed'), { type: 'error', timeout: 3200 });
    };
    const fallback = () => {
      if (!this.copyTextWithSelection(text)) failed();
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard
        && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).catch(fallback);
        return;
      }
    } catch { /* fall through to execCommand */ }
    fallback();
  },

  pasteTarget(pane) {
    return !!pane && this.panes.get(pane.localId) === pane && !!pane.term
      && (pane.status === 'ready' || pane.status === 'opening');
  },

  pasteText(pane, text) {
    if (!pane || !pane.term || typeof pane.term.paste !== 'function') return;
    try { pane.term.paste(text); } catch { /* xterm refused the text */ }
  },

  async pasteFromClipboard(pane) {
    if (!pane || !pane.term || pane.pastePending) return;
    pane.pastePending = true;
    try {
      await this.pasteClipboardToPane(pane);
    } catch {
      if (this.panes.get(pane.localId) === pane && App.toast) {
        App.toast(t('terminal.pasteFailed'), { type: 'error', timeout: 3200 });
      }
    } finally {
      pane.pastePending = false;
    }
  },

  async pasteClipboardToPane(pane) {
    if (!this.pasteTarget(pane)) return;
    const clipboard = typeof navigator !== 'undefined' && navigator ? navigator.clipboard : null;
    if (!clipboard) throw new Error('clipboard unavailable');
    let text = '';
    let textReadable = false;
    if (typeof clipboard.readText === 'function') {
      try {
        const value = await clipboard.readText();
        if (typeof value === 'string') { text = value; textReadable = true; }
      } catch { /* read() may still expose an image */ }
    }
    if (!this.pasteTarget(pane)) return;
    // Text wins when a clipboard carries both, matching native copy/paste.
    if (text) {
      this.pasteText(pane, text);
      return;
    }
    if (typeof clipboard.read !== 'function') {
      if (!textReadable) throw new Error('clipboard unavailable');
      return;
    }
    let items;
    try {
      items = await clipboard.read();
    } catch {
      throw new Error('clipboard read failed');
    }
    if (!this.pasteTarget(pane)) return;
    const image = await this.clipboardImage(items);
    if (!image || !this.pasteTarget(pane)) return;
    if (image.tooLarge) {
      if (App.toast) {
        const max = Math.round(this.PASTE_IMAGE_MAX / (1024 * 1024));
        App.toast(t('terminal.pasteImageTooLarge', { max }), { type: 'error', timeout: 3600 });
      }
      return;
    }
    if (this.isLocal(pane.hostId)) {
      // A local CLI reads this machine's clipboard itself on Ctrl+V (0x16);
      // keep that native path instead of uploading a file it does not need.
      if (this.pasteTarget(pane)) this.write(pane, '\u0016');
      return;
    }
    await this.pasteRemoteImage(pane, image);
  },

  async clipboardImage(items) {
    const extensions = this.PASTE_IMAGE_EXTENSIONS;
    for (const item of items || []) {
      if (!item || typeof item.getType !== 'function') continue;
      const types = Array.from(item.types || []);
      const type = Object.keys(extensions).find((candidate) => types.includes(candidate));
      if (!type) continue;
      let blob = null;
      try { blob = await item.getType(type); } catch { continue; }
      if (!blob || !(blob.size > 0)) continue;
      if (blob.size > this.PASTE_IMAGE_MAX) return { tooLarge: true };
      return { blob, type, ext: extensions[type] };
    }
    return null;
  },

  clipboardRemotePath(ext) {
    let id = '';
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
        const bytes = new Uint8Array(8);
        crypto.getRandomValues(bytes);
        id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      }
    } catch { id = ''; }
    if (!id) id = Math.random().toString(16).slice(2, 10) + Date.now().toString(16);
    return `/tmp/srs-clip-${Date.now().toString(36)}-${id}${ext}`;
  },

  async pasteRemoteImage(pane, image) {
    // The remote CLI cannot read this machine's clipboard, so upload the
    // image through SFTP and paste its absolute path inside bracketed paste
    // (xterm adds the brackets when the program enabled bracketed paste).
    // Antigravity CLI, Claude Code and Codex attach the file as media.
    const connectionId = pane.hostId;
    const path = this.clipboardRemotePath(image.ext);
    try {
      await window.api.fs.upload(connectionId, path, image.blob, { overwrite: false });
    } catch (error) {
      if (this.panes.get(pane.localId) === pane && App.toast) {
        const detail = App.errMsg ? App.errMsg(error) : String(error || '');
        App.toast(t('terminal.pasteImageFailed', { error: detail }), { type: 'error', timeout: 4200 });
      }
      return;
    }
    // The pane may have closed while the upload was in flight; never leave
    // the temporary file behind or paste into a disposed terminal.
    if (!this.pasteTarget(pane)) {
      try { window.api.fs.remove(connectionId, path).catch(() => {}); } catch { /* best-effort cleanup */ }
      return;
    }
    if (!Array.isArray(pane.clipboardFiles)) pane.clipboardFiles = [];
    pane.clipboardFiles.push(path);
    this.pasteText(pane, path);
    if (App.toast) App.toast(t('terminal.imagePasted'), { type: 'info', timeout: 1800 });
  },

  // ---------- M0: shell integration / OSC 7 ----------
  async detectShell(connectionId) {
    const shellName = (text) => String(text || '').trim().split(/\s+/)[0].split('/').pop().replace(/^-/, '');
    try {
      const result = await window.api.exec(connectionId, 'printf %s "$SHELL"', { timeoutMs: 3000, maxBytes: 4096 });
      const name = shellName(result && result.stdout);
      if (name) return name;
    } catch { /* fall through to ps */ }
    try {
      const result = await window.api.exec(connectionId, 'ps -p $$ -o comm=', { timeoutMs: 3000, maxBytes: 4096 });
      return shellName(result && result.stdout) || null;
    } catch { return null; }
  },

  // Hooks print OSC 7 on every prompt and keep any existing user hook. The
  // script is a single line so the remote shell evaluates it atomically.
  integrationScript(shell) {
    if (shell === 'bash') {
      return `if ! declare -F __srs_osc7 >/dev/null 2>&1; then __srs_osc7(){ printf '\\033]7;file://%s%s\\007' "\${HOSTNAME:-localhost}" "$PWD"; }; fi; case "\${PROMPT_COMMAND:-}" in *__srs_osc7*) ;; *) PROMPT_COMMAND="__srs_osc7\${PROMPT_COMMAND:+;$PROMPT_COMMAND}";; esac`;
    }
    if (shell === 'zsh') {
      return `if ! typeset -f __srs_osc7 >/dev/null 2>&1; then __srs_osc7(){ printf '\\033]7;file://%s%s\\007' "\${HOST:-$\{HOSTNAME:-localhost\}}" "$PWD"; }; autoload -Uz add-zsh-hook; add-zsh-hook precmd __srs_osc7; fi`;
    }
    return null;
  },

  async ensureIntegration(pane) {
    if (!pane) return;
    if (!App.files || !App.files.followTerminal) return;
    if (pane.status !== 'ready' || !pane.backendId) return;
    if (pane.integration || pane.integrationPending) return;
    if (this.panes.get(pane.localId) !== pane) return;
    pane.integrationPending = true;
    try {
      const local = this.isLocal(pane.hostId);
      if (!pane.shell && local) {
        // The backend reports the fixed local shell; never exec a local probe.
        pane.followError = t('follow.unsupported');
        pane.followDeferred = '';
        this.renderFollow();
        return;
      }
      if (!pane.shell) pane.shell = await this.detectShell(pane.hostId);
      if (this.panes.get(pane.localId) !== pane || pane.status !== 'ready') return;
      if (pane.shell !== 'bash' && pane.shell !== 'zsh') {
        pane.followError = t('follow.unsupported');
        pane.followDeferred = '';
        this.renderFollow();
        return;
      }
      if (!App.files.followTerminal) return;
      const script = this.integrationScript(pane.shell);
      if (!script) {
        pane.followError = t('follow.unsupported');
        pane.followDeferred = '';
        this.renderFollow();
        return;
      }
      // Never submit a half-typed command or write into a full-screen app.
      // The gate either proves a clean prompt, clears the line with Ctrl-U
      // (only when a prompt boundary is visible), or defers until the shell
      // prints its next prompt.
      const gate = this.injectionState(pane);
      if (!gate.ok) {
        pane.followError = '';
        pane.followDeferred = gate.reason;
        this.renderFollow();
        return;
      }
      pane.followDeferred = '';
      await window.api.terminal.write(pane.backendId, (gate.clearInput ? '\x15' : '') + script + '\r');
      pane.integration = true;
      pane.followError = '';
      if (gate.clearInput && gate.hadInput && App.toast) {
        App.toast(t('follow.clearedInput'), { type: 'info', timeout: 2600 });
      }
    } catch {
      pane.followError = t('follow.failed');
      pane.followDeferred = '';
    } finally {
      pane.integrationPending = false;
      this.renderFollow();
    }
  },

  // Pure decision used by ensureIntegration (and unit tests). A terminal line is
  // safe to type into only when a prompt boundary is visible:
  //   clean     -> line is just a prompt (possibly with trailing spaces)
  //   pending   -> text follows the prompt token, or the token has no prompt
  //                shape; Ctrl-U clears the line first
  //   alternate -> full-screen app owns the buffer; never write
  //   cursor    -> non-whitespace remains right of the cursor; Ctrl-U would
  //                leave it behind, so wait for a clean line
  //   unknown   -> no prompt boundary (process output/password); wait
  injectionGate({ bufferType = 'normal', line = '', previous = [], cursorAtEnd = true } = {}) {
    if (bufferType !== 'normal') return { ok: false, clearInput: false, hadInput: false, reason: 'alternate' };
    // Ctrl-U only kills to the left. Anything visible to the right of the
    // cursor would be concatenated with the integration script.
    if (!cursorAtEnd) return { ok: false, clearInput: false, hadInput: false, reason: 'cursor' };
    const text = String(line == null ? '' : line);
    const boundary = /([$#%❯➜λ])(?=\s|$)/.exec(text);
    const isPromptPrefix = (prefix) => {
      const value = String(prefix || '').trim();
      if (!value) return true;
      return /[@:~/\\()[\]<>]/.test(value);
    };
    const cleanPrompt = (value) => {
      const source = String(value || '');
      const match = /([$#%❯➜λ])(?=\s|$)/.exec(source);
      if (!match || !isPromptPrefix(source.slice(0, match.index))) return false;
      return source.slice(match.index + 1).trim() === '';
    };
    if (!text.trim()) {
      // A multi-line prompt may wrap onto the cursor line; only accept a
      // previous line that is itself a clean prompt (not a PS2 continuation).
      for (const item of (previous || []).slice(0, 3)) {
        if (cleanPrompt(item)) return { ok: true, clearInput: false, hadInput: false, reason: '' };
      }
      return { ok: false, clearInput: false, hadInput: false, reason: 'unknown' };
    }
    if (!boundary) return { ok: false, clearInput: false, hadInput: false, reason: 'unknown' };
    const tail = text.slice(boundary.index + 1);
    const hadInput = tail.trim().length > 0;
    return {
      ok: true,
      clearInput: hadInput || !isPromptPrefix(text.slice(0, boundary.index)),
      hadInput,
      reason: '',
    };
  },

  // Read the active xterm buffer non-destructively. Buffer APIs are optional so
  // an older vendored bundle degrades to "wait for a prompt" instead of
  // executing whatever happens to be on the line.
  injectionState(pane) {
    try {
      const buffer = pane.term && pane.term.buffer && pane.term.buffer.active;
      if (!buffer || typeof buffer.getLine !== 'function') {
        return { ok: false, clearInput: false, hadInput: false, reason: 'unknown' };
      }
      const index = (buffer.baseY || 0) + (buffer.cursorY || 0);
      const current = buffer.getLine(index);
      let cursorAtEnd = true;
      if (current) {
        const cursorX = Number.isFinite(buffer.cursorX) ? buffer.cursorX : null;
        // No cursor API: do not assume the line can be cleared safely.
        cursorAtEnd = cursorX !== null
          ? String(current.translateToString(true, cursorX)).trim() === ''
          : false;
      }
      const previous = [];
      for (let i = 1; i <= 3; i += 1) {
        const line = buffer.getLine(index - i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text) previous.push(text);
      }
      return this.injectionGate({
        bufferType: buffer.type || 'normal',
        line: current ? current.translateToString(true) : '',
        previous,
        cursorAtEnd,
      });
    } catch {
      return { ok: false, clearInput: false, hadInput: false, reason: 'unknown' };
    }
  },

  bindIntegrationRetry(pane) {
    if (!pane.term) return;
    try {
      if (typeof pane.term.onWriteParsed === 'function') {
        pane.writeParsedDisposable = pane.term.onWriteParsed(() => this.maybeRetryIntegration(pane));
      }
      const bufferApi = pane.term.buffer;
      if (bufferApi && typeof bufferApi.onBufferChange === 'function') {
        pane.bufferDisposable = bufferApi.onBufferChange(() => this.maybeRetryIntegration(pane));
      }
    } catch { /* retry is best-effort */ }
  },

  maybeRetryIntegration(pane) {
    if (!pane || !App.files || !App.files.followTerminal) return;
    if (pane.integration || pane.integrationPending || pane.status !== 'ready') return;
    if (!pane.followDeferred) return;
    const now = Date.now();
    if (now - (pane.retryAt || 0) < 400) return;
    pane.retryAt = now;
    if (pane.retryTimer) clearTimeout(pane.retryTimer);
    pane.retryTimer = setTimeout(() => {
      pane.retryTimer = null;
      this.ensureIntegration(pane);
    }, 250);
  },

  onFollowChanged(enabled) {
    if (enabled) {
      const pane = this.activePane();
      if (pane) this.ensureIntegration(pane);
    } else {
      for (const pane of this.panes.values()) {
        pane.followError = '';
        pane.followDeferred = '';
        pane.retryAt = 0;
        if (pane.retryTimer) clearTimeout(pane.retryTimer);
        pane.retryTimer = null;
        // Keep pane.integration: the hooks stay installed for this PTY and a
        // disable/enable cycle must not inject them a second time.
      }
    }
    this.renderFollow();
  },

  bindOsc7(pane) {
    if (!pane.term || pane.oscDisposable || !window.RemotePath) return;
    try {
      pane.oscDisposable = pane.term.parser.registerOscHandler(7, (data) => {
        const parsed = window.RemotePath.parseOsc7(data);
        if (!parsed) return false;
        this.onOscCwd(pane, parsed.path);
        return true;
      });
    } catch { /* an older bundle without OSC handlers keeps the terminal usable */ }
  },

  onOscCwd(pane, path) {
    if (!path || this.panes.get(pane.localId) !== pane) return;
    pane.remoteCwd = path;
    if (!App.files || !App.files.followTerminal) { this.renderFollow(); return; }
    // Sync only while the terminal is the visible view; opening the files tab
    // applies the latest cwd through Files.applyFollowCwd().
    if (!this.visible() || this.activePane() !== pane) { this.renderFollow(); return; }
    App.files.followCwd(path);
    this.renderFollow();
  },

  // ---------- M1: clickable remote paths ----------
  // Map UTF-16 [start, end) indices from translateToString() to 1-based xterm
  // cell columns. Wide CJK cells occupy two columns while contributing one (or
  // more) UTF-16 units, so the raw string index cannot be used as x.
  mapCellRange(line, start, end) {
    if (!line || typeof line.getCell !== 'function') return { startX: start + 1, endX: end };
    let units = 0;
    let startX = null;
    let endX = null;
    const limit = line.length || 0;
    for (let x = 0; x < limit; x += 1) {
      let cell = null;
      try { cell = line.getCell(x); } catch { break; }
      if (!cell) continue;
      const chars = typeof cell.getChars === 'function' ? cell.getChars() : '';
      const width = typeof cell.getWidth === 'function' ? cell.getWidth() : 1;
      if (!chars) {
        // A width-0 cell is the continuation of the previous wide character:
        // translateToString() already skipped it when advancing by width 2.
        if (width === 0) continue;
        // A NULL cell (TAB gap / erased cell) renders as one space, so it
        // contributes one UTF-16 unit even though getChars() is empty.
        const nullEnd = units + 1;
        if (startX === null && start < nullEnd) startX = x + 1;
        if (startX !== null && end <= nullEnd) {
          endX = x + Math.max(1, width);
          break;
        }
        units = nullEnd;
        continue;
      }
      const cellEnd = units + chars.length;
      if (startX === null && start < cellEnd) startX = x + 1;
      if (startX !== null && end <= cellEnd) {
        endX = x + Math.max(1, width);
        break;
      }
      units = cellEnd;
    }
    if (startX === null || endX === null || endX < startX) return null;
    return { startX, endX };
  },

  bindFileLinks(pane) {
    if (!pane.term || pane.linkDisposable || !window.RemotePath) return;
    if (typeof pane.term.registerLinkProvider !== 'function') return;
    const provider = {
      provideLinks: (bufferLineNumber, callback) => {
        if (this.panes.get(pane.localId) !== pane) { callback(undefined); return; }
        try {
          // xterm passes a 1-based buffer line; getLine() is 0-based.
          const line = pane.term.buffer.active.getLine(bufferLineNumber - 1);
          if (!line) { callback(undefined); return; }
          const lineText = line.translateToString(true);
          const hits = (this.isLocal(pane.hostId) && window.RemotePath.extractLocal)
            ? window.RemotePath.extractLocal(lineText)
            : window.RemotePath.extract(lineText);
          if (!hits.length) { callback(undefined); return; }
          const links = [];
          for (const hit of hits) {
            const range = this.mapCellRange(line, hit.index, hit.end);
            if (!range) continue;
            links.push({
              range: {
                // xterm treats end.x as the last 1-based cell: hit testing uses
                // r <= end.x and underline rendering uses end.x - 1.
                start: { x: range.startX, y: bufferLineNumber },
                end: { x: range.endX, y: bufferLineNumber },
              },
              text: hit.text,
              activate: (event, text) => {
                if (!event || !(event.ctrlKey || event.metaKey)) return;
                this.openRemotePath(pane, text || hit.text).catch(() => {});
              },
            });
          }
          callback(links.length ? links : undefined);
        } catch {
          callback(undefined);
        }
      },
    };
    try { pane.linkDisposable = pane.term.registerLinkProvider(provider); }
    catch { /* hover links are an enhancement, never fatal */ }
  },

  async homeFor(connectionId) {
    const cached = this._homeCache.get(connectionId);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.path;
    let home = null;
    try { home = await App.files.homePath(connectionId); } catch { home = null; }
    // A slow home lookup must not be used after the user switched hosts.
    if (!this.hostIdActive(connectionId)) return null;
    if (home) this._homeCache.set(connectionId, { path: home, at: Date.now() });
    return home;
  },

  async resolveRemotePath(pane, raw) {
    if (!window.RemotePath || !pane || !this.hostActive(pane)) return null;
    const value = String(raw == null ? '' : raw).trim();
    if (!value) return null;
    const local = this.isLocal(pane.hostId);
    if (local && window.RemotePath.resolveLocal) {
      const platform = (App.state.appInfo && App.state.appInfo.platform) || '';
      const windows = /^win/i.test(platform);
      const homeToken = value === '~' || value.startsWith('~/') || value.startsWith('~\\');
      const absolute = value.startsWith('/')
        || homeToken
        || /^[A-Za-z]:[\\/]/.test(value);
      // Relative local tokens need the shell cwd; never fall back to home.
      if (!absolute && !pane.remoteCwd) {
        if (App.toast) App.toast(t('follow.needCwd'), { type: 'warn', timeout: 3200 });
        return null;
      }
      let home = null;
      if (homeToken) {
        home = await this.homeFor(this.LOCAL_HOST);
        if (!this.hostActive(pane)) return null;
        if (!home) return null;
      }
      return window.RemotePath.resolveLocal(value, {
        cwd: pane.remoteCwd || null,
        home,
        windows,
      });
    }
    const relative = !value.startsWith('/') && value !== '~' && !value.startsWith('~/');
    // A relative token cannot be resolved without the shell's PWD; the file
    // page cwd belongs to a different navigation context.
    if (relative && !pane.remoteCwd) {
      if (App.toast) App.toast(t('follow.needCwd'), { type: 'warn', timeout: 3200 });
      return null;
    }
    let home = null;
    if (value === '~' || value.startsWith('~/')) {
      home = await this.homeFor(pane.hostId);
      if (!this.hostActive(pane)) return null;
      if (!home) return null;
    }
    return window.RemotePath.resolve(value, { cwd: pane.remoteCwd || null, home });
  },

  async statCached(pane, path) {
    if (!this.hostActive(pane)) return null;
    if (pane.statCache) {
      const hit = pane.statCache.get(path);
      if (hit) return hit;
    }
    const info = await window.api.fs.stat(pane.hostId, path);
    // The target may have changed while the stat was in flight.
    if (!this.hostActive(pane)) return null;
    if (pane.statCache && info) pane.statCache.set(path, info);
    return info;
  },

  async openRemotePath(pane, raw) {
    const connId = pane && pane.hostId;
    if (!App.files || !this.hostActive(pane)) return;
    let abs;
    try { abs = await this.resolveRemotePath(pane, raw); }
    catch (e) {
      if (App.toast) App.toast(`${raw}: ${App.errMsg(e)}`, { type: 'error', timeout: 3200 });
      return;
    }
    if (!abs || !this.hostActive(pane)) return;
    let info;
    try { info = await this.statCached(pane, abs); }
    catch (e) {
      if (App.toast) App.toast(`${abs}: ${App.errMsg(e)}`, { type: 'error', timeout: 3200 });
      return;
    }
    if (!info || !this.hostActive(pane)) return;
    if (this.isLocal(pane.hostId) && App.files.ensureLocal) {
      await App.files.ensureLocal();
      if (!this.hostActive(pane)) return;
    }
    // Opening a path is an explicit navigation: suspend the background sync
    // first so the files-tab cwd application cannot race this target.
    if (App.files.suspendFollow) App.files.suspendFollow(abs);
    if (App.switchTab) App.switchTab('files');
    if (info.type === 'dir') {
      const ok = await App.files.setCwd(abs, { follow: false, reveal: false, connId });
      if (ok && this.hostActive(pane) && typeof App.files.focusCwd === 'function') {
        App.files.focusCwd();
      }
      return;
    }
    await App.files.openFileByPath(abs, {
      mode: App.files.isMarkdown(abs) ? 'preview' : 'edit',
      stat: info,
      connId,
    });
  },

  renderFollow() {
    const box = $('#chk-follow-terminal');
    const follow = !!(App.files && App.files.followTerminal);
    if (box) box.checked = follow;
    const state = $('#follow-state');
    if (!state) return;
    let text = '';
    let warn = false;
    if (follow) {
      const pane = this.activePane();
      if (!pane) text = t('follow.noSession');
      else if (pane.followError) { text = pane.followError; warn = true; }
      else if (pane.followDeferred === 'alternate') text = t('follow.alternate');
      else if (pane.followDeferred === 'cursor') text = t('follow.cursor');
      else if (pane.followDeferred === 'unknown') text = t('follow.waitPrompt');
      else if (pane.status === 'ready' && !pane.integration) text = t('follow.probing');
      else if (pane.integration) text = t('follow.active');
    }
    state.hidden = !text;
    state.textContent = text;
    state.classList.toggle('warn', warn);
    state.title = text || '';
    // Below 1240px the status text collapses to free toolbar width; mirror it
    // into the visible switch so the live state stays discoverable on hover.
    if (box && typeof box.closest === 'function') {
      const label = box.closest('label');
      if (label) label.title = text ? `${t('follow.title')} · ${text}` : t('follow.title');
    }
  },

  removePane(pane, closeBackend) {
    pane.token += 1;
    this.panes.delete(pane.localId);
    if (Array.isArray(pane.clipboardFiles) && pane.clipboardFiles.length) {
      const hostId = pane.hostId;
      for (const path of pane.clipboardFiles) {
        try {
          if (window.api && window.api.fs && typeof window.api.fs.remove === 'function') {
            window.api.fs.remove(hostId, path).catch(() => {});
          }
        } catch { /* ignore */ }
      }
      pane.clipboardFiles = [];
    }
    if (pane.channels) {
      try { pane.channels.onData.cleanup(); } catch { /* ignore */ }
      try { pane.channels.onControl.cleanup(); } catch { /* ignore */ }
    }
    if (pane.term) {
      try { pane.term.dispose(); } catch { /* ignore */ }
    }
    if (pane.oscDisposable) {
      try { pane.oscDisposable.dispose(); } catch { /* ignore */ }
      pane.oscDisposable = null;
    }
    if (pane.linkDisposable) {
      try { pane.linkDisposable.dispose(); } catch { /* ignore */ }
      pane.linkDisposable = null;
    }
    if (pane.writeParsedDisposable) {
      try { pane.writeParsedDisposable.dispose(); } catch { /* ignore */ }
      pane.writeParsedDisposable = null;
    }
    if (pane.bufferDisposable) {
      try { pane.bufferDisposable.dispose(); } catch { /* ignore */ }
      pane.bufferDisposable = null;
    }
    if (pane.retryTimer) clearTimeout(pane.retryTimer);
    pane.retryTimer = null;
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

  // Read up to the last `maxLines` lines from the active xterm buffer for AI
  // troubleshooting context. Never executes anything on the remote host.
  getRecentLines(pane, maxLines = 80) {
    if (!pane || !pane.term || !pane.term.buffer || !pane.term.buffer.active) return '';
    const buf = pane.term.buffer.active;
    const end = Math.max(0, (buf.baseY || 0) + (buf.cursorY || 0) + 1);
    const total = Math.max(end, buf.length || 0);
    const start = Math.max(0, total - maxLines);
    const lines = [];
    for (let i = start; i < total; i += 1) {
      const line = buf.getLine(i);
      if (line && typeof line.translateToString === 'function') {
        lines.push(line.translateToString(true));
      }
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.join('\n');
  },

  // Safely insert text into the active terminal input buffer WITHOUT CR/LF.
  // The user MUST review the command and press Enter manually.
  insertSafe(text) {
    const pane = this.activePane();
    if (!pane || pane.status !== 'ready' || !pane.backendId) {
      App.toast(t('ai.emptyTerminal'), { type: 'warn', title: t('ai.title') });
      return false;
    }
    const safe = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ').trim();
    if (!safe) return false;
    this.write(pane, safe);
    this.focus(pane);
    App.toast(t('ai.insertedSafe'), { type: 'info', title: t('ai.title'), timeout: 1800 });
    return true;
  },

  bindContextMenu(pane) {
    if (!pane || !pane.el || typeof pane.el.addEventListener !== 'function') return;
    pane.el.addEventListener('contextmenu', (e) => {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      const menu = $('#terminal-context-menu');
      if (!menu) return;
      // Reopening replaces the previous menu and releases its listener instead
      // of stacking a second document pointerdown handler.
      if (typeof pane._closeContextMenu === 'function') pane._closeContextMenu();
      const rawSel = (pane.term && typeof pane.term.getSelection === 'function')
        ? String(pane.term.getSelection() || '')
        : '';
      const sel = rawSel.trim();
      menu.innerHTML = '';
      let closed = false;
      let timer = null;
      const onOutside = (ev) => {
        if (!ev || typeof menu.contains !== 'function' || !menu.contains(ev.target)) close();
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('pointerdown', onOutside);
        }
        menu.hidden = true;
        if (pane._closeContextMenu === close) pane._closeContextMenu = null;
      };
      pane._closeContextMenu = close;
      const copyBtn = el('button', {
        type: 'button',
        role: 'menuitem',
        disabled: rawSel ? null : 'disabled',
        onclick: () => {
          close();
          this.copyTerminalSelection(pane, rawSel);
          this.focus(pane);
        },
      }, t('terminal.copy'));
      const pasteBtn = el('button', {
        type: 'button',
        role: 'menuitem',
        disabled: this.pasteTarget(pane) ? null : 'disabled',
        onclick: () => {
          close();
          this.pasteFromClipboard(pane).catch(() => {});
          this.focus(pane);
        },
      }, t('terminal.paste'));
      menu.append(copyBtn, pasteBtn);
      const hasExplain = !!(App.ai && typeof App.ai.explainSelection === 'function');
      const hasDiagnose = !!(App.ai && typeof App.ai.diagnoseRecent === 'function');
      if (hasExplain || hasDiagnose) {
        menu.append(el('div', { class: 'term-ctx-sep', role: 'separator' }));
      }
      if (hasExplain) {
        menu.append(el('button', {
          type: 'button',
          role: 'menuitem',
          disabled: sel ? null : 'disabled',
          onclick: () => { close(); App.ai.explainSelection(sel); },
        }, t('ai.explainSelection')));
      }
      if (hasDiagnose) {
        menu.append(el('button', {
          type: 'button',
          role: 'menuitem',
          onclick: () => { close(); App.ai.diagnoseRecent(this.getRecentLines(pane, 80)); },
        }, t('ai.diagnoseRecent')));
      }
      menu.hidden = false;
      timer = setTimeout(() => {
        timer = null;
        if (closed || typeof document.addEventListener !== 'function') return;
        document.addEventListener('pointerdown', onOutside);
      }, 0);
    });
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
      const local = this.isLocal(pane.hostId);
      return errorMessage
        ? t(local ? 'local.failed' : 'terminal.failed', { message: errorMessage })
        : t(local ? 'local.failed.generic' : 'terminal.failed.generic');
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
        closedText = t(this.isLocal(pane.hostId) ? 'local.closed' : 'terminal.closed.local');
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
      this.renderFollow();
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
      add.title = t(this.isLocal(host.connectionId) ? 'local.new.title' : 'terminal.new.title', { max: this.MAX });
    }
    if (hint) {
      hint.hidden = !atLimit;
      hint.textContent = atLimit ? t('terminal.limit.hint', { max: this.MAX }) : '';
    }
    this.renderFollow();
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
    const local = !!host && this.isLocal(host.connectionId);
    const pane = this.activePane();
    const title = $('#terminal-empty-title');
    const hint = $('#terminal-empty-hint');
    const newButton = $('#btn-terminal-empty-new');
    if (title) {
      title.textContent = local ? t('local.empty.title')
        : connected ? t('terminal.empty.title') : t('terminal.empty.noSession');
    }
    if (hint) {
      hint.textContent = local ? t('local.empty.hint')
        : connected ? t('terminal.empty.hint') : t('terminal.empty.noSessionHint');
    }
    if (newButton) {
      newButton.hidden = !connected;
      newButton.textContent = local ? t('local.empty.new') : t('terminal.empty.new');
    }
    if (App.connections && App.connections.updateLocalEntry) App.connections.updateLocalEntry();
    this.renderTabs();
    if (!pane) {
      this.showEmpty(true);
      return;
    }
    this.showEmpty(false);
    this.renderNotice(pane);
  },
};