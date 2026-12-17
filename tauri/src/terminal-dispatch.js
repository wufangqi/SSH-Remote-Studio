'use strict';
// Terminal page task dispatch composer.
//
// This is an app-owned form under the terminal host. It never writes to the
// PTY, never reads xterm's raw input and never concatenates a shell command:
// picking an agent sends a structured `agent_start` request through the same
// bridge used by the runtimes page. Candidates come from runtimes.js so the
// host's availability, cache state, detect-only filtering (gemini) and local
// host opt-in stay in one place.
App.terminalComposer = {
  PROMPT_MAX_BYTES: 49152,
  PROMPT_MAX_ESCAPED_BYTES: 49152,
  DEFAULT_TIMEOUT_SEC: 300,
  AGENTS: ['pi', 'codex', 'claude', 'cursor-agent', 'qoderclicn', 'custom'],

  _initialized: false,
  _hostId: null,
  _availability: null,
  _target: null,
  _menuOpen: false,
  _menuMode: null,
  _trigger: null,
  _query: '',
  _active: 0,
  _options: [],
  _busy: false,
  _error: '',
  _dataPromise: null,
  _probing: new Set(),

  // ---------- helpers ----------
  agentsApi() {
    return (window.api && window.api.agents) || null;
  },

  errorText(error) {
    if (typeof App.errFrom === 'function') {
      const detail = App.errFrom(error);
      if (detail && detail.message) return detail.message;
    }
    if (error && error.message != null) return String(error.message);
    return error == null ? '' : String(error);
  },

  utf8Length(text) {
    const value = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
    return encodeURIComponent(value).replace(/%[0-9A-F]{2}/gi, 'x').length;
  },

  normalizeCwd(cwd) {
    const runtimes = App.runtimes;
    if (runtimes && typeof runtimes.normalizeTerminalCwd === 'function') {
      return runtimes.normalizeTerminalCwd(cwd);
    }
    const text = String(cwd == null ? '' : cwd).trim();
    return /^\/[A-Za-z]:\//.test(text) ? text.slice(1) : text;
  },

  hostName(hostId) {
    const runtimes = App.runtimes;
    if (runtimes && typeof runtimes.hostName === 'function') {
      try {
        const name = runtimes.hostName(hostId);
        if (name) return name;
      } catch { /* fall through to the id */ }
    }
    if (hostId === 'local') return t('local.hostName');
    return hostId || '';
  },

  // The @ token under the caret, if any. Only an `@` at a word boundary opens
  // the candidate panel: an email, a path or an `@` inside an ASCII word never
  // triggers it, while line start, whitespace, punctuation and CJK text do.
  mentionQueryAt(text, caret) {
    const value = String(text == null ? '' : text);
    const pos = Number.isFinite(caret)
      ? Math.max(0, Math.min(value.length, caret))
      : value.length;
    const before = value.slice(0, pos);
    const match = /(^|[^A-Za-z0-9_.+\\/@-])@([^\s@]*)$/.exec(before);
    if (!match) return null;
    return { start: match.index + match[1].length, query: match[2] || '' };
  },

  filterCandidates(rows, query, hostLabel) {
    const needle = String(query == null ? '' : query).trim().toLowerCase();
    const list = Array.isArray(rows) ? rows : [];
    return list.filter((row) => {
      if (!row || row.dispatchable !== true) return false;
      if (!this.AGENTS.includes(row.kind)) return false;
      if (!needle) return true;
      const haystack = [
        hostLabel,
        row.name,
        row.kind,
        row.command,
        row.source,
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(needle);
    });
  },

  availabilityFor(hostId) {
    const hostName = hostId ? this.hostName(hostId) : '';
    if (!hostId) {
      return { ok: false, reason: 'noHost', hint: '', hostName: '' };
    }
    if (hostId === 'local') {
      const runtimes = App.runtimes;
      const enabled = runtimes && typeof runtimes.localHostEnabled === 'function'
        ? runtimes.localHostEnabled() === true
        : !!(App.state && App.state.localHostEnabled === true);
      if (!enabled) {
        return {
          ok: false,
          reason: 'localOff',
          hint: t('terminal.composer.localOff'),
          hostName,
          local: true,
        };
      }
      return { ok: true, reason: '', hint: '', hostName, local: true };
    }
    const terminal = App.terminal;
    const connected = !!(terminal && typeof terminal.connected === 'function'
      && terminal.connected(hostId));
    if (!connected) {
      return {
        ok: false,
        reason: 'disconnected',
        hint: t('terminal.composer.disconnected'),
        hostName,
        local: false,
      };
    }
    return { ok: true, reason: '', hint: '', hostName, local: false };
  },

  // Candidate rows for the current terminal host. Only rows that are
  // dispatchable on this host are offered: detect-only CLIs (gemini) and the
  // local host while its opt-in is off never appear.
  candidateRows(hostId) {
    const host = hostId || this._hostId;
    if (!host) return [];
    const availability = this.availabilityFor(host);
    if (!availability.ok) return [];
    const runtimes = App.runtimes;
    if (!runtimes || typeof runtimes.rows !== 'function') return [];
    let rows = [];
    try { rows = runtimes.rows(host); } catch { rows = []; }
    return this.filterCandidates(rows, '', availability.hostName);
  },

  // ---------- options ----------
  cacheMinutes(hostId) {
    const runtimes = App.runtimes;
    if (!runtimes || typeof runtimes.cacheFor !== 'function') return 0;
    const cache = runtimes.cacheFor(hostId);
    if (!cache || !Number.isFinite(cache.at)) return 0;
    return Math.max(0, Math.floor((Date.now() - cache.at) / 60000));
  },

  optionView(row, hostId) {
    const hostLabel = this.hostName(hostId);
    const name = row.name || row.kind || t('terminal.composer.agentUnknown');
    const view = {
      key: row.key,
      icon: 'terminal',
      tone: '',
      label: name,
      hostLabel,
      sub: '',
      badge: '',
      badgeClass: '',
    };
    if (row.kind === 'pi') {
      view.icon = 'spark';
      view.tone = 'alt';
    } else if (row.kind === 'codex') {
      view.icon = 'terminal';
      view.tone = 'green';
    } else if (row.kind === 'claude') {
      view.icon = 'cpu';
      view.tone = '';
    } else if (row.source === 'custom' || row.kind === 'custom') {
      view.icon = 'cmd';
      view.tone = 'warn';
    }
    if (row.source === 'builtin') {
      const minutes = this.cacheMinutes(hostId);
      if (minutes >= 1) {
        view.sub = t('terminal.mention.sub.builtinCached', { minutes });
        view.badge = t('terminal.mention.badge.cache');
        view.badgeClass = 'cache';
      } else {
        view.sub = t('terminal.mention.sub.builtin');
        view.badge = t('terminal.mention.badge.runtime');
        view.badgeClass = 'live';
      }
    } else if (row.source === 'custom') {
      view.sub = t('terminal.mention.sub.custom');
      view.badge = t('terminal.mention.badge.custom');
    } else {
      view.sub = t('terminal.mention.sub.detected');
      view.badge = t('terminal.mention.badge.cli');
    }
    return view;
  },

  // ---------- request validation (same rules as the runtimes dialog) ----------
  customCommandFor(row) {
    const args = Array.isArray(row && row.args) ? row.args : [];
    return [row && row.command, ...args, '"${SRS_AGENT_PROMPT_FILE}"']
      .filter(Boolean).join(' ');
  },

  cwdState(hostId) {
    const terminal = App.terminal;
    if (!terminal || typeof terminal.cwdStateFor !== 'function') return null;
    try { return terminal.cwdStateFor(hostId); } catch { return null; }
  },

  buildRequest(input) {
    const options = input || {};
    const hostId = options.hostId || '';
    const availability = options.availability || { ok: false, hint: t('agents.err.host') };
    if (!availability.ok) {
      return { error: availability.hint || t('agents.err.host') };
    }
    const row = options.row;
    if (!row || row.dispatchable !== true || !this.AGENTS.includes(row.kind)) {
      return { error: t('terminal.composer.noTarget') };
    }
    if (!hostId) return { error: t('agents.err.host') };
    const prompt = String(options.prompt == null ? '' : options.prompt);
    if (!prompt.trim()) return { error: t('terminal.composer.empty') };
    const bytes = this.utf8Length(prompt);
    if (bytes > this.PROMPT_MAX_BYTES) {
      return { error: t('agents.err.promptBytes', { bytes, max: this.PROMPT_MAX_BYTES }) };
    }
    // Rust checks the JSON-escaped prompt in UTF-8 bytes (`serde_json` output
    // without its surrounding quotes), so the front end uses the same unit.
    const encoded = JSON.stringify(prompt);
    const escaped = this.utf8Length(encoded.slice(1, -1));
    if (escaped > this.PROMPT_MAX_ESCAPED_BYTES) {
      return { error: t('agents.err.promptEscaped', { bytes: escaped, max: this.PROMPT_MAX_ESCAPED_BYTES }) };
    }
    const request = { host: hostId, agent: row.kind, prompt };
    const currentHost = options.currentHostId != null ? options.currentHostId : hostId;
    const cwdState = options.cwdState || null;
    // Follow the terminal's OSC 7 cwd only when the target is the terminal's
    // own remote host and the observation is settled. No extra probe or
    // command is ever issued to find a directory.
    if (hostId === currentHost && hostId !== 'local'
      && cwdState && cwdState.ok === true && cwdState.reason === '') {
      const cwd = this.normalizeCwd(cwdState.cwd);
      if (cwd) request.cwd = cwd;
    }
    if (row.kind === 'codex') request.sandbox = 'workspace-write';
    if (row.kind === 'custom') {
      if (!row.command || !String(row.command).trim()) return { error: t('agents.err.custom') };
      const customCommand = this.customCommandFor(row).trim();
      if (!customCommand) return { error: t('agents.err.custom') };
      request.shell = 'posix';
      request.customCommand = customCommand;
    }
    request.timeoutSec = Number.isInteger(row.timeoutSec)
      ? row.timeoutSec : this.DEFAULT_TIMEOUT_SEC;
    return { request };
  },

  // ---------- DOM ----------
  node(id) {
    return typeof $ === 'function' ? $('#' + id) : null;
  },

  input() { return this.node('composer-input'); },
  menu() { return this.node('mention-menu'); },

  init() {
    if (this._initialized) return;
    const input = this.input();
    const send = this.node('composer-send');
    const targetBtn = this.node('composer-target-btn');
    const clear = this.node('composer-target-clear');
    const search = this.node('mention-search');
    if (!input && !send && !targetBtn) return;
    this._initialized = true;
    if (input) {
      input.addEventListener('input', () => this.onInput());
      input.addEventListener('keydown', (event) => this.onInputKey(event));
      input.addEventListener('click', () => this.onInputCaretChange());
      input.addEventListener('focus', () => this.onInputFocus());
      input.addEventListener('keyup', (event) => {
        if (!event) return;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight'
          || event.key === 'Home' || event.key === 'End') {
          this.onInputCaretChange();
        }
      });
    }
    if (send) send.addEventListener('click', () => { this.submit().catch(() => {}); });
    if (targetBtn) targetBtn.addEventListener('click', () => this.toggleMenu());
    if (clear) clear.addEventListener('click', () => this.clearTarget());
    if (search) {
      search.addEventListener('input', () => this.onSearchInput());
      search.addEventListener('keydown', (event) => this.onSearchKey(event));
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', (event) => {
        if (!this._menuOpen) return;
        const target = event && event.target;
        const wrap = this.node('terminal-composer');
        if (wrap && this.contains(wrap, target)) return;
        this.closeMenu({ focusTextarea: false });
        this.sync();
      });
    }
    if (App.terminal && typeof App.terminal.onCwdChange === 'function') {
      App.terminal.onCwdChange(() => { this.sync(); });
    }
    this.sync();
  },

  contains(node, target) {
    if (!node || !target) return false;
    if (typeof node.contains === 'function') return node.contains(target);
    let walk = target;
    while (walk) {
      if (walk === node) return true;
      walk = walk.parent;
    }
    return false;
  },

  updateRows(input) {
    if (!input) return;
    const lines = String(input.value || '').split('\n').length;
    const rows = Math.min(4, Math.max(1, lines));
    if (typeof input.setAttribute === 'function') input.setAttribute('rows', String(rows));
  },

  resolveTargetRow(hostId) {
    const target = this._target;
    if (!target || target.hostId !== hostId) return null;
    const rows = this.candidateRows(hostId);
    const row = rows.find((item) => item && item.key === target.rowKey) || null;
    return row && row.dispatchable === true ? row : null;
  },

  // ---------- state sync ----------
  sync() {
    const wrap = this.node('terminal-composer');
    if (!wrap) return;
    const terminal = App.terminal;
    if (!terminal || typeof terminal.currentHostId !== 'function') return;
    const hostId = terminal.currentHostId() || null;
    const hostChanged = hostId !== this._hostId;
    if (hostChanged) {
      this._hostId = hostId;
      if (this._target && this._target.hostId !== hostId) this._target = null;
      this.closeMenu({ focusTextarea: false });
      this._error = '';
    }
    wrap.hidden = !hostId;
    if (!hostId) return;

    const availability = this.availabilityFor(hostId);
    this._availability = availability;
    if (!availability.ok) {
      this.closeMenu({ focusTextarea: false });
      if (availability.reason === 'localOff') this._target = null;
      this._error = '';
    } else if (this._target) {
      const rows = this.candidateRows(hostId);
      if (rows.length > 0) {
        const row = rows.find((item) => item && item.key === this._target.rowKey);
        if (!row || row.dispatchable !== true) this._target = null;
        else this._target = { ...this._target, name: row.name || this._target.name, kind: row.kind, row };
      }
    }

    const hostName = availability.hostName || this.hostName(hostId);
    const hostNameSlot = this.node('composer-host-name');
    if (hostNameSlot) hostNameSlot.textContent = hostName;
    const hostTag = this.node('composer-host-tag');
    if (hostTag) {
      const dot = hostTag.querySelector ? hostTag.querySelector('.dot') : null;
      if (dot && dot.classList) dot.classList.toggle('off', !availability.ok);
    }

    const target = this._target;
    if (hostTag) hostTag.hidden = !!target;
    const chip = this.node('composer-target-chip');
    if (chip) chip.hidden = !target;
    const clear = this.node('composer-target-clear');
    if (clear) clear.hidden = !target;
    if (clear) clear.disabled = !availability.ok || this._busy;
    if (target) {
      const targetHost = this.node('composer-target-host');
      if (targetHost) targetHost.textContent = hostName;
      const targetAgent = this.node('composer-target-agent');
      if (targetAgent) targetAgent.textContent = target.name || t('terminal.composer.agentUnknown');
    }

    const input = this.input();
    const send = this.node('composer-send');
    const targetBtn = this.node('composer-target-btn');
    const search = this.node('mention-search');
    const prompt = input ? String(input.value || '') : '';
    const ready = availability.ok && !this._busy && !!target && prompt.trim().length > 0;
    if (input) {
      input.disabled = !availability.ok || this._busy;
      this.updateRows(input);
      input.setAttribute('aria-invalid', this._error && !this._isHint() ? 'true' : 'false');
    }
    if (send) {
      send.disabled = !ready;
      send.classList.toggle('ready', ready);
      const label = t(this._busy ? 'terminal.composer.busy' : 'terminal.composer.send');
      send.title = label;
      send.setAttribute('aria-label', label);
    }
    if (targetBtn) {
      targetBtn.disabled = !availability.ok || this._busy;
      targetBtn.setAttribute('aria-expanded', String(this._menuOpen));
    }
    if (search) {
      search.disabled = !availability.ok;
      if (search.value !== this._query) search.value = this._query;
    }

    this.renderError(availability);
    const bytes = this.utf8Length(prompt);
    const count = this.node('composer-count');
    if (count) {
      count.textContent = t('terminal.composer.bytes', {
        bytes, max: this.PROMPT_MAX_BYTES,
      });
      count.classList.toggle('warn', bytes > this.PROMPT_MAX_BYTES);
    }
    const scope = this.node('composer-scope');
    const scopeText = this.node('composer-scope-text');
    if (scope && scopeText) {
      let text = '';
      let warn = false;
      if (!availability.ok) {
        text = t('terminal.composer.scopeHintShort');
        warn = true;
      } else if (target) {
        const state = this.cwdState(hostId);
        if (hostId !== 'local' && state && state.ok === true && state.reason === '') {
          const cwd = this.normalizeCwd(state.cwd);
          if (cwd) text = t('terminal.composer.followCwd', { cwd });
        }
        if (!text) text = t('terminal.composer.defaultCwd');
      } else {
        text = t('terminal.composer.scopeHint');
      }
      scopeText.textContent = text;
      scope.title = text;
      scope.classList.toggle('warn', warn);
    }
    const footHint = this.node('composer-foot-hint');
    if (footHint) footHint.hidden = !this._menuOpen;
    const sendHint = this.node('composer-send-hint');
    if (sendHint) sendHint.hidden = this._menuOpen || !availability.ok || this._busy;

    if (this._menuOpen) this.renderMenu(availability);
    else this.hideMenuDom();
  },

  _isHint() {
    return !!(this._availability && !this._availability.ok && this._error === this._availability.hint);
  },

  renderError(availability) {
    const slot = this.node('composer-error');
    if (!slot) return;
    let text = this._error || '';
    let hint = false;
    if (!text && availability && !availability.ok) {
      text = availability.hint || '';
      hint = true;
    }
    slot.textContent = text;
    slot.hidden = !text;
    slot.classList.toggle('hint', hint);
  },

  setError(message) {
    this._error = message || '';
    this.sync();
  },

  // ---------- menu ----------
  setAttrOrClear(node, name, value) {
    if (!node) return;
    if (value) {
      node.setAttribute(name, value);
      return;
    }
    if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
    else node.setAttribute(name, '');
  },

  // Both combobox inputs (the prompt textarea and the panel search box) point
  // at the option list with aria-expanded / aria-activedescendant.
  syncCombobox() {
    const available = !!(this._availability && this._availability.ok);
    const expanded = this._menuOpen && available;
    const activeId = expanded && this._active >= 0 && this._active < this._options.length
      ? 'mention-option-' + this._active : '';
    for (const id of ['composer-input', 'mention-search']) {
      const box = this.node(id);
      if (!box) continue;
      box.setAttribute('aria-expanded', String(expanded));
      this.setAttrOrClear(box, 'aria-activedescendant', activeId);
    }
  },

  hideMenuDom() {
    const menu = this.menu();
    if (menu) menu.hidden = true;
    const list = this.node('mention-list');
    if (list) list.innerHTML = '';
    const empty = this.node('mention-empty');
    if (empty) empty.hidden = true;
    const section = this.node('mention-section');
    if (section) section.textContent = '';
    const footHint = this.node('composer-foot-hint');
    if (footHint) footHint.hidden = true;
    const sendHint = this.node('composer-send-hint');
    if (sendHint) sendHint.hidden = false;
    const targetBtn = this.node('composer-target-btn');
    if (targetBtn) targetBtn.setAttribute('aria-expanded', 'false');
    this._options = [];
    this.syncCombobox();
  },

  renderMenu(availability) {
    const menu = this.menu();
    if (!menu) return;
    if (!this._menuOpen || !availability || !availability.ok) {
      this.hideMenuDom();
      return;
    }
    const hostId = this._hostId;
    const hostName = availability.hostName || this.hostName(hostId);
    const section = this.node('mention-section');
    if (section) section.textContent = t('terminal.mention.section', { host: hostName });
    const search = this.node('mention-search');
    if (search && search.value !== this._query) search.value = this._query;
    const rows = this.filterCandidates(this.candidateRows(hostId), this._query, hostName);
    this._options = rows;
    if (rows.length === 0) this._active = 0;
    else this._active = Math.max(0, Math.min(rows.length - 1, this._active));

    const list = this.node('mention-list');
    if (list) {
      list.innerHTML = '';
      rows.forEach((row, index) => {
        const view = this.optionView(row, hostId);
        const active = index === this._active;
        const option = el('button', {
          type: 'button',
          class: 'mention-option' + (active ? ' selected' : ''),
          role: 'option',
          id: 'mention-option-' + index,
          'data-key': row.key,
          'aria-selected': String(active),
          tabindex: '-1',
        },
          el('span', { class: 'opt-ic' + (view.tone ? ' ' + view.tone : ''), 'aria-hidden': 'true' },
            icon(view.icon)),
          el('span', { class: 'opt-main' },
            el('span', { class: 'opt-name' },
              el('span', { class: 'opt-host' }, view.hostLabel),
              el('span', { class: 'opt-at' }, '@'),
              el('span', { class: 'opt-agent' }, view.label)),
            el('span', { class: 'opt-sub' }, view.sub)),
          el('span', { class: 'opt-meta' },
            view.badge
              ? el('span', { class: 'opt-badge' + (view.badgeClass ? ' ' + view.badgeClass : '') }, view.badge)
              : null,
            active ? el('span', { class: 'opt-check', 'aria-hidden': 'true' }, icon('check')) : null));
        option.addEventListener('click', () => this.pick(index));
        list.append(option);
        if (active && typeof option.scrollIntoView === 'function') {
          try { option.scrollIntoView({ block: 'nearest' }); } catch { /* old webview */ }
        }
      });
    }
    const empty = this.node('mention-empty');
    if (empty) {
      empty.textContent = t('terminal.mention.empty');
      empty.hidden = rows.length > 0;
    }
    menu.hidden = false;
    const footHint = this.node('composer-foot-hint');
    if (footHint) footHint.hidden = false;
    const sendHint = this.node('composer-send-hint');
    if (sendHint) sendHint.hidden = true;
    const targetBtn = this.node('composer-target-btn');
    if (targetBtn) targetBtn.setAttribute('aria-expanded', 'true');
    this.syncCombobox();
  },

  openMenu(mode, trigger) {
    const availability = this.availabilityFor(this._hostId);
    if (!availability.ok || this._busy) return false;
    this._menuOpen = true;
    this._menuMode = mode === 'mention' ? 'mention' : 'button';
    this._trigger = this._menuMode === 'mention' && trigger
      ? { start: trigger.start, query: trigger.query || '' }
      : null;
    this._query = this._menuMode === 'mention' && trigger ? (trigger.query || '') : '';
    this._active = 0;
    this._error = '';
    this.sync();
    const search = this.node('mention-search');
    if (this._menuMode === 'button' && search && typeof search.focus === 'function') {
      try { search.focus(); } catch { /* not focusable */ }
    }
    const hostId = this._hostId;
    this.ensureData(hostId).then(() => {
      if (this._menuOpen && this._hostId === hostId) this.sync();
    }).catch(() => {});
    return true;
  },

  closeMenu({ focusTextarea = false } = {}) {
    const wasOpen = this._menuOpen;
    this._menuOpen = false;
    this._menuMode = null;
    this._trigger = null;
    this._query = '';
    this._active = 0;
    this.hideMenuDom();
    const search = this.node('mention-search');
    if (search && search.value !== '') search.value = '';
    if (wasOpen && focusTextarea) {
      const input = this.input();
      if (input && typeof input.focus === 'function') {
        try { input.focus(); } catch { /* not focusable */ }
      }
    }
  },

  toggleMenu() {
    if (this._busy) return;
    if (this._menuOpen) {
      this.closeMenu({ focusTextarea: true });
      this.sync();
      return;
    }
    this.openMenu('button');
  },

  moveActive(delta) {
    if (!this._menuOpen) return;
    const count = this._options.length;
    if (!count) return;
    this._active = ((this._active + delta) % count + count) % count;
    this.renderMenu(this._availability);
  },

  pick(index) {
    const row = this._options[index] || null;
    if (!row) return false;
    const hostId = this._hostId;
    if (!hostId || row.dispatchable !== true) return false;
    const target = {
      hostId,
      agentKey: row.kind,
      rowKey: row.key,
      name: row.name || row.kind || t('terminal.composer.agentUnknown'),
      kind: row.kind,
      source: row.source,
      row,
    };
    const input = this.input();
    if (this._menuMode === 'mention' && this._trigger && input) {
      const value = String(input.value || '');
      const start = Math.max(0, Math.min(value.length, this._trigger.start));
      const end = Math.max(start, Math.min(value.length, start + 1 + (this._trigger.query || '').length));
      input.value = value.slice(0, start) + value.slice(end);
      if (typeof input.setSelectionRange === 'function') {
        try { input.setSelectionRange(start, start); } catch { /* ignore */ }
      }
    }
    this._target = target;
    this._error = '';
    this.closeMenu({ focusTextarea: true });
    this.sync();
    return true;
  },

  clearTarget() {
    if (this._busy) return;
    this._target = null;
    this._error = '';
    this.closeMenu({ focusTextarea: true });
    this.sync();
  },

  // ---------- input / keyboard ----------
  onInput() {
    const input = this.input();
    if (!input) return;
    if (this._error) this._error = '';
    const trigger = this.mentionQueryAt(input.value, input.selectionStart);
    if (trigger) {
      if (!this._menuOpen || this._menuMode !== 'mention') {
        this.openMenu('mention', trigger);
        return;
      }
      this._trigger = { start: trigger.start, query: trigger.query };
      this._query = trigger.query;
      this._active = 0;
    } else if (this._menuOpen) {
      this.closeMenu({ focusTextarea: false });
    }
    this.sync();
  },

  // Moving the caret (mouse click or keyboard cursor keys) can leave the open
  // mention token behind; recompute it from the caret so Enter confirms the
  // token the user is actually on. A button-mode panel closes on input focus or
  // click instead of sitting over the prompt.
  onInputFocus() {
    this.onInputCaretChange();
  },

  onInputCaretChange() {
    if (!this._menuOpen) return;
    if (this._menuMode === 'button') {
      this.closeMenu({ focusTextarea: false });
      this.sync();
      return;
    }
    if (this._menuMode !== 'mention') return;
    const input = this.input();
    if (!input) return;
    const trigger = this.mentionQueryAt(input.value, input.selectionStart);
    if (!trigger) {
      this.closeMenu({ focusTextarea: false });
      this.sync();
      return;
    }
    this._trigger = { start: trigger.start, query: trigger.query };
    this._query = trigger.query;
    this._active = 0;
    this.sync();
  },

  onSearchInput() {
    if (!this._menuOpen) return;
    const search = this.node('mention-search');
    this._query = search ? String(search.value || '') : '';
    this._active = 0;
    this.renderMenu(this._availability);
  },

  onInputKey(event) {
    if (!event) return;
    if (event.isComposing || event.keyCode === 229) return;
    const key = event.key;
    if (this._menuOpen) {
      if (key === 'ArrowDown') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        this.moveActive(1);
        return;
      }
      if (key === 'ArrowUp') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        this.moveActive(-1);
        return;
      }
      if (key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        this.closeMenu({ focusTextarea: true });
        this.sync();
        return;
      }
      if (this._menuMode === 'mention') {
        if (key === 'Enter' && !event.shiftKey) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          this.pick(this._active);
          return;
        }
        if (key === 'Tab' && !event.shiftKey) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          this.pick(this._active);
          return;
        }
      } else if (this._menuMode === 'button') {
        if (key === 'Enter' && !event.shiftKey) {
          // Close the browse panel and continue with the normal Enter send
          // path (submit() validates the target and prompt).
          this.closeMenu({ focusTextarea: true });
          this.sync();
        } else if (key === 'Tab') {
          // Tab in button mode must never pick a candidate; let focus move.
          return;
        }
      }
    }
    if (key === 'Enter' && !event.shiftKey && !this._menuOpen) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.submit().catch(() => {});
    }
  },

  onSearchKey(event) {
    if (!event || !this._menuOpen) return;
    if (event.isComposing || event.keyCode === 229) return;
    const key = event.key;
    if (key === 'ArrowDown') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.moveActive(1);
      return;
    }
    if (key === 'ArrowUp') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.moveActive(-1);
      return;
    }
    if (key === 'Enter' || (key === 'Tab' && !event.shiftKey)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (this.pick(this._active)) return;
      return;
    }
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      this.closeMenu({ focusTextarea: true });
      this.sync();
    }
  },

  // ---------- runtimes data ----------
  async ensureData(hostId) {
    const runtimes = App.runtimes;
    if (!runtimes) return;
    if (!this._dataPromise) {
      const tasks = [];
      if (typeof runtimes.loadInventory === 'function'
        && (!Array.isArray(runtimes._inventory) || runtimes._inventory.length === 0)) {
        tasks.push(Promise.resolve(runtimes.loadInventory()).catch(() => {}));
      }
      if (typeof runtimes.loadCustom === 'function'
        && (!Array.isArray(runtimes.custom) || runtimes.custom.length === 0)) {
        tasks.push(Promise.resolve(runtimes.loadCustom()).catch(() => {}));
      }
      if (tasks.length > 0) {
        this._dataPromise = Promise.all(tasks).catch(() => {}).then(() => {
          this._dataPromise = null;
        });
      }
    }
    if (this._dataPromise) await this._dataPromise;
    if (!hostId || this._probing.has(hostId)) return;
    const canProbe = typeof runtimes.canProbe === 'function' ? runtimes.canProbe(hostId) : false;
    const fresh = typeof runtimes.cacheFresh === 'function' ? runtimes.cacheFresh(hostId) : true;
    const terminal = App.terminal;
    const connected = !!(terminal && typeof terminal.connected === 'function' && terminal.connected(hostId));
    if (canProbe && !fresh && connected && typeof runtimes.probe === 'function') {
      this._probing.add(hostId);
      try { await runtimes.probe(hostId, { force: false }); } catch { /* keep current rows */ }
      finally { this._probing.delete(hostId); }
      if (this._hostId === hostId) this.sync();
    }
  },

  // ---------- send ----------
  async submit() {
    if (this._busy) return null;
    const terminal = App.terminal;
    const hostId = this._hostId || (terminal && typeof terminal.currentHostId === 'function'
      ? terminal.currentHostId() : null);
    const availability = this.availabilityFor(hostId);
    if (!availability.ok) {
      this._error = availability.hint || t('agents.err.host');
      this.sync();
      return null;
    }
    const input = this.input();
    const prompt = input ? String(input.value || '') : '';
    const row = this.resolveTargetRow(hostId);
    const currentHost = terminal && typeof terminal.currentHostId === 'function'
      ? terminal.currentHostId() : hostId;
    const checked = this.buildRequest({
      hostId,
      availability,
      row,
      prompt,
      currentHostId: currentHost,
      cwdState: this.cwdState(hostId),
    });
    if (checked.error) {
      this._error = checked.error;
      this.sync();
      if (input && typeof input.focus === 'function') {
        try { input.focus(); } catch { /* not focusable */ }
      }
      return null;
    }
    const api = this.agentsApi();
    if (!api || typeof api.start !== 'function') {
      const message = t('agents.err.unavailable');
      this._error = message;
      this.sync();
      if (App.toast) App.toast(message, { type: 'error' });
      return null;
    }
    this._busy = true;
    this._error = '';
    this.sync();
    try {
      const record = await api.start(checked.request);
      const id = record && typeof record.id === 'string' ? record.id : null;
      const sameHost = (this._hostId || (App.terminal && typeof App.terminal.currentHostId === 'function'
        ? App.terminal.currentHostId() : null)) === hostId;
      // Success clears the task text but keeps the chosen target for a quick
      // follow-up; the terminal tab stays where it is. If the workspace moved
      // to another host while awaiting approval, leave that host's draft alone.
      if (input && sameHost) input.value = '';
      this._busy = false;
      this._error = '';
      if (sameHost) this.closeMenu({ focusTextarea: false });
      this.sync();
      if (App.toast) App.toast(t('agents.created', { id: id || '—' }), { type: 'success' });
      if (App.tasks) {
        try {
          if (typeof App.tasks.refresh === 'function') await App.tasks.refresh();
          if (id && typeof App.tasks.openTask === 'function') await App.tasks.openTask(id);
        } catch { /* the task center keeps its own list */ }
      }
      return record;
    } catch (error) {
      this._busy = false;
      const message = t('agents.errorPrefix', { message: this.errorText(error) });
      // A failure belongs to the host that sent it; another host's composer
      // keeps its own state and shows its own availability hint.
      const sameHost = (this._hostId || (App.terminal && typeof App.terminal.currentHostId === 'function'
        ? App.terminal.currentHostId() : null)) === hostId;
      if (sameHost) this._error = message;
      this.sync();
      if (App.toast) App.toast(message, { type: 'error' });
      return null;
    }
  },
};

App.terminalComposer.init();
