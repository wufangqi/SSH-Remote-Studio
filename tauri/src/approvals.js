'use strict';
// M1b-4b: in-app approvals for the local agent bridge.
//
// M1b-5a: a pending request may also carry `display`, the bridge's
// human-readable admission text (agent.run puts the agent, host, a prompt
// preview, then cwd/model/sandbox there, because its command only names the
// prompt file).
// The row shows it below the command, as text with its line breaks, truncated
// with an explicit notice; requests without it keep the command-only view.
//
// The bridge/CLI writes one pending file per request and waits for a decision
// file; this module only lists what is pending and answers one after an
// explicit click. It never approves on its own, exposes no shortcut that could
// approve by accident, and keeps command text in the DOM only (no logging, no
// localStorage, no automatic decision). Loading it also wires the static bar
// and panel from index.html; app.js boot calls start().

(function () {
  const POLL_MS = 1000;
  // A decision the bridge has not observed yet must not reappear on the next
  // poll: remember it until the bridge removes the pending file.
  const DECIDED_GRACE_MS = 10 * 60 * 1000;
  // The bridge caps its own preview, but `display` comes from a user-writable
  // file: bound what the panel lays out and say when the text was cut.
  const DISPLAY_PREVIEW_CHARS = 4000;
  const approvalsApi = () => (window.api && window.api.approvals) || null;
  // A hidden window has nothing to show; skip the IPC round-trip until the
  // document is visible again (visibilitychange triggers an immediate refresh).
  const pageVisible = () => !(document && document.hidden === true);
  const errorText = (error) => {
    // Keep the specific backend message: the shared `err.not_found` text talks
    // about sessions/terminals, which would misdescribe a finished approval.
    if (typeof App.errFrom === 'function') {
      const detail = App.errFrom(error);
      if (detail && detail.message) return detail.message;
    }
    const raw = error && error.message != null ? String(error.message) : '';
    if (raw) return raw;
    return typeof App.errMsg === 'function' ? App.errMsg(error) : String(error || '');
  };

  // Accept only rows that can actually be decided: the backend already
  // filters, but a stray entry must not create a button without an id.
  function normalizeItems(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const items = [];
    for (const entry of list) {
      if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      items.push({
        id: entry.id,
        method: entry.method || '',
        requestId: entry.requestId || null,
        hostId: entry.hostId || null,
        host: entry.host || null,
        command: entry.command || null,
        // Human-readable admission text the bridge wrote (agent.run: agent,
        // host, a prompt preview, then cwd/model/sandbox). Optional: an older or
        // non-agent request carries only the command. Anything that is not a
        // non-empty string is treated as absent, so the row never renders
        // "undefined" or a number.
        display: typeof entry.display === 'string' && entry.display.trim() ? entry.display : null,
        cwd: entry.cwd || null,
        dest: entry.dest || null,
        ttlSec: typeof entry.ttlSec === 'number' ? entry.ttlSec : null,
        createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : 0,
      });
    }
    return items;
  }

  // Keep the first DISPLAY_PREVIEW_CHARS code points and report whether anything
  // was dropped. Counting code points (not UTF-16 units) never splits an emoji or
  // other surrogate pair in half.
  function previewOf(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const characters = Array.from(text);
    if (characters.length <= DISPLAY_PREVIEW_CHARS) return { text, truncated: false };
    return {
      text: characters.slice(0, DISPLAY_PREVIEW_CHARS).join(''),
      truncated: true,
    };
  }

  const approvals = {
    items: [],
    lastError: null,
    open: false,
    pendingIds: new Set(),
    rowErrors: {},
    decided: new Map(),
    timer: null,
    _started: false,
    _inFlight: false,
    _listKey: '',

    start() {
      if (this._started) return;
      if (!approvalsApi()) return;
      this._started = true;
      // One second is short enough to feel live and cheap enough to leave on:
      // the poll is skipped while hidden and never overlaps itself.
      this.timer = setInterval(() => { this.tick().catch(() => {}); }, POLL_MS);
      window.addEventListener('visibilitychange', () => {
        if (pageVisible()) this.tick().catch(() => {});
      });
      this.tick().catch(() => {});
    },

    stop() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this._started = false;
    },

    async tick() {
      if (!pageVisible()) return;
      if (this._inFlight) return;
      if (!approvalsApi()) return;
      this._inFlight = true;
      try {
        await this.refresh();
      } finally {
        this._inFlight = false;
      }
    },

    // Re-read the pending directory. A failure is rendered inline (the bar
    // stays visible with a Retry button) instead of toasting once a second.
    async refresh() {
      const bridge = approvalsApi();
      if (!bridge || typeof bridge.list !== 'function') return;
      try {
        const listed = normalizeItems(await bridge.list());
        // The bridge polls for the decision on its own schedule; until it
        // removes the pending file, a row we already answered stays hidden.
        const now = Date.now();
        for (const [id, at] of this.decided) {
          if (now - at > DECIDED_GRACE_MS) this.decided.delete(id);
        }
        this.items = listed.filter((item) => !this.decided.has(item.id));
        for (const id of [...this.decided.keys()]) {
          if (!listed.some((item) => item.id === id)) this.decided.delete(id);
        }
        this.lastError = null;
        for (const id of Object.keys(this.rowErrors)) {
          if (!this.items.some((item) => item.id === id)) delete this.rowErrors[id];
        }
      } catch (error) {
        this.lastError = errorText(error);
      }
      this.render();
    },

    async retry() {
      this.lastError = null;
      this.render();
      await this.refresh();
    },

    toggle(force) {
      this.open = typeof force === 'boolean' ? force : !this.open;
      this.render();
    },

    // An explicit Approve/Deny click. The id is checked again here so a stale
    // row (the bridge already removed it) cannot send a decision.
    async decide(id, allow) {
      const bridge = approvalsApi();
      if (!bridge || typeof bridge.decide !== 'function') return;
      if (!id || this.pendingIds.has(id)) return;
      if (!this.items.some((item) => item.id === id)) return;
      this.pendingIds.add(id);
      delete this.rowErrors[id];
      this.render();
      try {
        await bridge.decide(id, allow, null);
        this.decided.set(id, Date.now());
        // Remove it immediately; the refresh below reconciles with the bridge
        // (which may have removed the pending file or added another request).
        this.items = this.items.filter((item) => item.id !== id);
        this.render();
        await this.refresh();
      } catch (error) {
        this.rowErrors[id] = errorText(error);
        App.toast(this.rowErrors[id], {
          type: 'error',
          title: t(allow ? 'approvals.approveFailed' : 'approvals.denyFailed'),
        });
      } finally {
        this.pendingIds.delete(id);
        this.render();
      }
    },

    render() {
      const bar = $('#approvals-bar');
      if (!bar) return;
      const count = this.items.length;
      const visible = count > 0 || !!this.lastError;
      bar.hidden = !visible;
      if (!visible) {
        this.open = false;
        const hiddenPanel = $('#approvals-panel');
        if (hiddenPanel) hiddenPanel.hidden = true;
        const hiddenToggle = $('#approvals-toggle');
        if (hiddenToggle) hiddenToggle.hidden = true;
        const hiddenRetry = $('#approvals-retry');
        if (hiddenRetry) hiddenRetry.hidden = true;
        const hiddenBadge = $('#approvals-count');
        if (hiddenBadge) hiddenBadge.hidden = true;
        // Drop the rendered rows so hidden markup never retains a command.
        const hiddenList = $('#approvals-list');
        if (hiddenList) hiddenList.innerHTML = '';
        this._listKey = '';
        return;
      }

      bar.dataset.state = this.lastError ? 'error' : 'pending';
      const label = $('#approvals-label');
      if (label && label.textContent !== t('approvals.title')) label.textContent = t('approvals.title');
      const badge = $('#approvals-count');
      if (badge) {
        const text = String(count);
        if (badge.textContent !== text) badge.textContent = text;
        badge.hidden = count === 0;
      }
      const hint = $('#approvals-hint');
      if (hint) {
        const text = this.lastError
          ? t('approvals.error', { message: this.lastError })
          : t('approvals.pending', { count });
        // A live region must not re-announce the same sentence every second.
        if (hint.textContent !== text) hint.textContent = text;
        hint.title = text;
      }
      const retry = $('#approvals-retry');
      if (retry) retry.hidden = !this.lastError;
      const toggle = $('#approvals-toggle');
      if (toggle) {
        toggle.hidden = count === 0;
        const text = t(this.open ? 'approvals.hide' : 'approvals.review');
        if (toggle.textContent !== text) toggle.textContent = text;
        toggle.setAttribute('aria-expanded', String(this.open));
      }

      const panel = $('#approvals-panel');
      if (!panel) return;
      panel.hidden = !(this.open && count > 0);
      if (panel.hidden) {
        // Keep command text out of the DOM while the list is collapsed; the
        // rows are cheap to rebuild when it is reopened.
        const hiddenList = $('#approvals-list');
        if (hiddenList) hiddenList.innerHTML = '';
        this._listKey = '';
        return;
      }
      this.renderList();
    },

    renderList() {
      const list = $('#approvals-list');
      if (!list) return;
      const key = JSON.stringify({
        items: this.items,
        errors: this.rowErrors,
        pending: [...this.pendingIds],
      });
      // The poll re-renders every second; keep the user's scroll position when
      // nothing changed by skipping the rebuild.
      if (key === this._listKey) return;
      this._listKey = key;
      list.innerHTML = '';
      for (const item of this.items) list.append(this.renderRow(item));
    },

    renderRow(item) {
      const busy = this.pendingIds.has(item.id);
      const host = item.host || item.hostId || t('approvals.noHost');
      const preview = previewOf(item.display);
      const head = el('div', { class: 'approval-head' },
        el('span', { class: 'approval-method' }, item.method),
        el('span', { class: 'approval-host' }, host),
        item.requestId
          ? el('span', { class: 'approval-request' }, t('approvals.request', { id: item.requestId }))
          : null,
        el('span', { class: 'spacer' }),
        el('time', { class: 'approval-time' }, t('approvals.createdAt', { time: fmtTime(item.createdAt) })));

      const meta = [];
      if (item.cwd) meta.push(el('span', { class: 'approval-meta-item' }, t('approvals.cwd', { path: item.cwd })));
      if (item.dest) meta.push(el('span', { class: 'approval-meta-item' }, t('approvals.dest', { dest: item.dest })));
      if (item.ttlSec != null) {
        meta.push(el('span', { class: 'approval-meta-item' }, t('approvals.ttl', { seconds: item.ttlSec })));
      }

      const approve = el('button', {
        class: 'primary small approval-approve',
        type: 'button',
        onclick: () => this.decide(item.id, true),
      }, icon('check'), el('span', {}, t('approvals.approve')));
      const deny = el('button', {
        class: 'ghost small danger approval-deny',
        type: 'button',
        onclick: () => this.decide(item.id, false),
      }, icon('x'), el('span', {}, t('approvals.deny')));
      approve.disabled = busy;
      deny.disabled = busy;

      return el('div', { class: 'approval-row', 'data-id': item.id, role: 'listitem' },
        head,
        item.command
          // The command can be long: one scrolling line, with the full text as
          // the tooltip so it can always be read without widening the panel.
          ? el('code', { class: 'approval-command', title: item.command }, item.command)
          : null,
        // The bridge's own admission text (agent.run: agent, host, a prompt
        // preview, then cwd/model/sandbox) sits below the command it explains. It is set as
        // text only — never as markup — because it is read from a user-writable
        // file, and the scrolling code box keeps its line breaks readable
        // without new CSS.
        preview
          ? el('div', { class: 'approval-display' },
            el('div', { class: 'approval-meta' },
              el('span', { class: 'approval-meta-item' }, t('approvals.display'))),
            el('code', { class: 'approval-command approval-display-text' }, preview.text),
            preview.truncated
              ? el('div', { class: 'approval-meta' },
                el('span', { class: 'approval-meta-item' },
                  t('approvals.displayTruncated', { limit: DISPLAY_PREVIEW_CHARS })))
              : null)
          : null,
        meta.length ? el('div', { class: 'approval-meta' }, meta) : null,
        this.rowErrors[item.id]
          ? el('div', { class: 'approval-row-error', role: 'alert' }, this.rowErrors[item.id])
          : null,
        el('div', { class: 'approval-actions' }, approve, deny));
    },

    onLocaleChanged() {
      this._listKey = '';
      this.render();
    },
  };

  App.approvals = approvals;

  // Static markup in index.html: wiring lives here so the module owns the
  // behaviour and the page keeps no inline script.
  const toggle = $('#approvals-toggle');
  if (toggle) toggle.addEventListener('click', () => approvals.toggle());
  const retry = $('#approvals-retry');
  if (retry) retry.addEventListener('click', () => approvals.retry());
  // Escape only closes the list; it can never decide anything.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && approvals.open) {
      approvals.open = false;
      approvals.render();
    }
  });
})();