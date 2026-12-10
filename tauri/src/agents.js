'use strict';
// Agents page — read-only task monitor with stop.
//
// Tasks are started elsewhere: the srs CLI, the srs-mcp stdio server and any
// other caller go through the local bridge command `agent_start`. This page has
// no dispatch form and no decision path: it never approves, never starts a task,
// never talks SSH itself, and never writes a task record. It only lists the
// bridge's tasks, shows one task's detail and log tail, and asks the bridge to
// stop a running task through `agent_task_cancel`. Cancelling is not an
// approval decision either — the bridge applies the policy (read-only refuses,
// ask does not park a cancel), so this page never decides anything.
//
// The open task survives a reload: only its id is stored (never the prompt or
// any command text) under a prefixed key, and onShow restores that selection
// when the record is still in the list.
//
// Everything the backend returns (command, paths, error text, log tail) is
// inserted with textContent only. Polling exists only while the page is
// visible: onShow starts one interval, onHide clears it, and a hidden document
// skips the tick entirely, so nothing keeps running in the background.

(function () {
  const POLL_MS = 1000;
  const TASKS_LIMIT = 50;
  const LOG_MAX_BYTES = 65536;

  const agentsApi = () => (window.api && window.api.agents) || null;
  const pageVisible = () => !(document && document.hidden === true);
  // A poll is pointless while the page is not on screen: the document can be
  // hidden, mini mode replaces #app, the workspace has no session, or another
  // tab was chosen. Check every layer instead of relying on onHide alone.
  const pageShown = () => {
    if (!pageVisible()) return false;
    const view = $('#view-agents');
    if (view && view.hidden) return false;
    const workspace = $('#workspace');
    if (workspace && workspace.hidden) return false;
    const body = document && document.body;
    if (body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini')) return false;
    return true;
  };

  // Remember which task is open. Only the task id is stored — never the prompt,
  // the command text or any credential — so a reload or app restart can restore
  // the detail view. The key is prefixed to stay apart from the other pages'
  // settings.
  const SELECTION_KEY = 'srs.agents.selectedTask';
  const storage = () => {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch { /* storage disabled by the platform */ }
    return null;
  };
  const readSelection = () => {
    const store = storage();
    if (!store) return null;
    try {
      const value = store.getItem(SELECTION_KEY);
      return typeof value === 'string' && value ? value : null;
    } catch { return null; }
  };
  const writeSelection = (id) => {
    const store = storage();
    if (!store) return;
    try {
      if (id) store.setItem(SELECTION_KEY, id);
      else if (typeof store.removeItem === 'function') store.removeItem(SELECTION_KEY);
    } catch { /* quota or disabled storage */ }
  };

  const errorText = (error) => {
    if (typeof App.errFrom === 'function') {
      const detail = App.errFrom(error);
      if (detail && detail.message) return detail.message;
    }
    if (error && error.message != null) return String(error.message);
    return error == null ? '' : String(error);
  };

  // One line, bounded, code-point safe: a surrogate pair is never split.
  const summarize = (text, max = 120) => {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    if (characters.length <= max) return flat;
    return characters.slice(0, max).join('') + '…';
  };

  // A record's `hostId` is the connection id the caller passed (the CLI/MCP
  // bridge resolves the host before it starts a task). Resolve that id against
  // the live connection list to show the connection name; a record whose
  // connection is gone falls back to the text it stored.
  const hostLabel = (task) => {
    if (!task) return '—';
    const connections = App.state && Array.isArray(App.state.connections) ? App.state.connections : [];
    const match = task.hostId
      ? connections.find((connection) => connection && connection.id === task.hostId)
      : null;
    if (match) {
      const user = match.username || '';
      const endpoint = match.host ? `${user ? user + '@' : ''}${match.host}` : '';
      const label = match.name || endpoint;
      if (label) return label;
    }
    return task.host || task.hostId || '—';
  };

  const normalizeTask = (task) => {
    if (!task || typeof task !== 'object') return null;
    if (typeof task.id !== 'string' || !task.id) return null;
    const exitCode = Number.isInteger(task.exitCode) ? task.exitCode
      : Number.isInteger(task.exit_code) ? task.exit_code : null;
    const startedAt = Number.isFinite(task.startedAt) ? task.startedAt
      : Number.isFinite(task.started_at) ? task.started_at : 0;
    const finishedAt = Number.isFinite(task.finishedAt) ? task.finishedAt
      : Number.isFinite(task.finished_at) ? task.finished_at : null;
    return {
      id: task.id,
      hostId: typeof task.hostId === 'string' ? task.hostId : '',
      host: typeof task.host === 'string' ? task.host : '',
      command: typeof task.command === 'string' ? task.command : '',
      cwd: typeof task.cwd === 'string' && task.cwd ? task.cwd : null,
      // The adapter name is optional on older records; the row then says "task".
      agent: typeof task.agent === 'string' && task.agent ? task.agent : null,
      status: typeof task.status === 'string' && task.status ? task.status : 'error',
      exitCode,
      signal: typeof task.signal === 'string' && task.signal ? task.signal : null,
      startedAt,
      finishedAt,
      error: typeof task.error === 'string' && task.error ? task.error : null,
    };
  };

  const agents = {
    tasks: [],
    selectedId: null,
    _active: false,
    _timer: null,
    _tickInFlight: false,
    // One cancel request at a time; a second click is ignored until the bridge
    // answers, otherwise a double click would queue two cancels.
    // _stoppingId keeps the "stopping" label and the feedback on the task the
    // request belongs to, even if the user selects another row meanwhile.
    _stopping: false,
    _stoppingId: null,
    // Tasks whose cancel was admitted but whose record still says running. The
    // list polls once a second, so without this a second click in that gap
    // would reach the bridge as an already-stopped task and show a red error.
    _stopPending: new Set(),
    // The detail notice is stored as a key + params (not as finished text) so a
    // locale switch re-renders the same feedback in the new language.
    _detailNotice: null,
    _listKey: '',
    _listError: null,
    _logAtBottom: true,
    // Running durations are refreshed in place every poll; rebuilding the row
    // would steal keyboard focus from the task button once a second.
    _durationNodes: new Map(),

    // ---------- selection persistence ----------
    // Only an id is persisted, so a reload/restart can reopen the same task
    // without ever keeping a prompt or command text on disk.
    restoreSelection() {
      if (this.selectedId) return this.selectedId;
      const stored = readSelection();
      if (stored) this.selectedId = stored;
      return this.selectedId;
    },

    persistSelection() {
      writeSelection(this.selectedId);
    },

    // Stop the selected task. The bridge records the request and answers at
    // once; the task turns `cancelled` later, so the list/log stay on the same
    // poll they already follow. Read-only policy is refused by the bridge and
    // surfaces here as an ordinary error — the page never decides approvals
    // and never asks for a confirmation of its own.
    async stopTask() {
      if (this._stopping) return null;
      const task = this.tasks.find((entry) => entry.id === this.selectedId);
      if (!task || task.status !== 'running') return null;
      if (this._stopPending.has(task.id)) return null;
      const api = agentsApi();
      if (!api || typeof api.cancel !== 'function') {
        this.setDetailNotice('agents.err.unavailable', null, { kind: 'error' });
        return null;
      }
      this._stopping = true;
      this._stoppingId = task.id;
      const sameSelection = () => this.selectedId === task.id;
      // Render before the round-trip: the button must show "stopping" and
      // refuse a second click while the bridge is busy.
      this.renderDetail();
      try {
        const result = await api.cancel(task.id);
        const id = result && typeof result.id === 'string' && result.id ? result.id : task.id;
        const status = result && typeof result.status === 'string' && result.status
          ? result.status : 'cancel_requested';
        this._stopPending.add(task.id);
        if (sameSelection()) this.setDetailNotice('agents.stopRequested', { id }, { status });
        await this.refreshTasks();
        if (this.selectedId) await this.loadLog();
        return result;
      } catch (error) {
        // A failure belongs to the task that was on screen when it was asked
        // for; never borrow another task's detail line.
        if (sameSelection()) {
          this.setDetailNotice('agents.stopError', { message: errorText(error) }, { kind: 'error' });
        }
        return null;
      } finally {
        this._stopping = false;
        this._stoppingId = null;
        this.renderDetail();
      }
    },

    // ---------- task list ----------
    async refreshTasks() {
      const api = agentsApi();
      if (!api || typeof api.tasks !== 'function') return;
      try {
        const listed = await api.tasks(TASKS_LIMIT);
        this.tasks = (Array.isArray(listed) ? listed : []).map(normalizeTask).filter(Boolean);
        // A pending stop ends when its record leaves running (or disappears).
        for (const id of [...this._stopPending]) {
          const task = this.tasks.find((entry) => entry.id === id);
          if (!task || task.status !== 'running') this._stopPending.delete(id);
        }
        this._listError = null;
        if (this.selectedId && !this.tasks.some((task) => task.id === this.selectedId)) {
          // The open task fell out of the list (finished and pruned, or the
          // bridge lost it): drop the selection and forget the stored id.
          this.selectedId = null;
          this.persistSelection();
        }
      } catch (error) {
        this._listError = errorText(error);
      }
      this.renderTasks();
      this.renderDetail();
    },

    statusText(status) {
      const key = 'agents.status.' + status;
      return typeof hasText === 'function' && hasText(key) ? t(key) : status;
    },

    durationText(task) {
      const started = task.startedAt || 0;
      const finished = task.finishedAt || (task.status === 'running' ? Date.now() : 0);
      if (!started || !finished || finished < started) return '';
      const seconds = Math.round((finished - started) / 1000);
      return task.status === 'running'
        ? t('agents.running', { seconds })
        : t('agents.duration', { seconds });
    },

    renderTasks() {
      const list = $('#agents-list');
      if (!list) return;
      const key = JSON.stringify({ tasks: this.tasks, selected: this.selectedId, error: this._listError });
      if (key === this._listKey) {
        // Same rows: only elapsed time may have moved.
        this.updateDurations();
        return;
      }
      this._listKey = key;
      this._durationNodes.clear();
      list.innerHTML = '';
      list.hidden = this.tasks.length === 0;
      for (const task of this.tasks) list.append(this.taskRow(task));

      const count = $('#agents-count');
      if (count) {
        count.textContent = String(this.tasks.length);
        count.hidden = this.tasks.length === 0;
      }
      const empty = $('#agents-empty');
      if (empty) empty.hidden = this.tasks.length > 0 || !!this._listError;
      const listError = $('#agents-list-error');
      if (listError) {
        listError.textContent = this._listError || '';
        listError.hidden = !this._listError;
      }
    },

    taskRow(task) {
      const selected = task.id === this.selectedId;
      const status = this.statusText(task.status);
      const row = el('div', {
        class: 'agent-task' + (selected ? ' selected' : ''),
        role: 'listitem',
      });
      row.dataset.id = task.id;

      const duration = this.durationText(task);
      const durationNode = duration ? el('span', { class: 'agent-task-duration' }, duration) : null;
      if (durationNode) this._durationNodes.set(task.id, { node: durationNode, task });

      const metaParts = [];
      const pushPart = (value) => {
        if (!value) return;
        if (metaParts.length) metaParts.push(' · ');
        metaParts.push(value);
      };
      if (task.startedAt) pushPart(fmtTime(task.startedAt));
      if (durationNode) pushPart(durationNode);
      if (task.exitCode !== null) pushPart(t('agents.exit', { code: task.exitCode }));

      const button = el('button', {
        type: 'button',
        class: 'agent-task-btn',
        'aria-pressed': selected ? 'true' : 'false',
        title: task.command || task.id,
        onclick: () => this.selectTask(task.id),
      },
        el('div', { class: 'agent-task-head' },
          el('span', { class: 'agent-task-agent' }, task.agent || t('agents.agentUnknown')),
          el('span', { class: 'agent-task-host' }, hostLabel(task)),
          el('span', { class: 'spacer' }),
          el('span', { class: 'agent-status', 'data-status': task.status }, status)),
        el('div', { class: 'agent-task-command' }, summarize(task.command) || '—'),
        metaParts.length ? el('div', { class: 'agent-task-meta' }, metaParts) : null);
      row.append(button);
      return row;
    },

    // Advance only the elapsed-time text of running rows; untouched rows (and
    // keyboard focus) stay exactly where they are.
    updateDurations() {
      for (const entry of this._durationNodes.values()) {
        const text = this.durationText(entry.task);
        if (entry.node.textContent !== text) entry.node.textContent = text;
      }
    },

    // ---------- detail + log ----------
    renderDetail() {
      const detail = $('#agents-detail');
      if (!detail) return;
      const stop = $('#agents-stop');
      const task = this.tasks.find((entry) => entry.id === this.selectedId);
      if (!task) {
        detail.hidden = true;
        // A hidden detail keeps no stale cancel feedback.
        this._detailNotice = null;
        this.renderDetailStatus();
        if (stop) {
          stop.hidden = true;
          stop.disabled = false;
          stop.textContent = t('agents.stop');
          stop.setAttribute('aria-busy', 'false');
        }
        const meta = $('#agents-detail-meta');
        if (meta) meta.innerHTML = '';
        return;
      }
      detail.hidden = false;
      if (stop) {
        // Only a task the bridge still reports as running can be stopped.
        const running = task.status === 'running';
        const pending = this._stopPending.has(task.id);
        const stopping = (this._stopping && this._stoppingId === task.id) || pending;
        const label = stopping ? t('agents.stopping') : t('agents.stop');
        stop.hidden = !running;
        stop.disabled = running && (this._stopping || pending);
        // The list polls every second; do not churn the button's text node.
        if (stop.textContent !== label) stop.textContent = label;
        stop.setAttribute('aria-busy', stopping ? 'true' : 'false');
      }
      this.renderDetailStatus();
      const meta = $('#agents-detail-meta');
      if (meta) {
        meta.innerHTML = '';
        const rows = [
          this.metaRow(t('agents.id'), task.id),
          this.metaRow(t('agents.status'), this.statusText(task.status)),
          this.metaRow(t('agents.host'), hostLabel(task)),
          this.metaRow(t('agents.agent'), task.agent || t('agents.agentUnknown')),
          // The list row summarizes the command; the detail keeps it whole so
          // a long adapter invocation can still be read (or copied).
          this.metaRow(t('agents.command'), task.command || '—'),
        ];
        if (task.cwd) rows.push(this.metaRow(t('agents.cwd'), task.cwd));
        if (task.exitCode !== null) rows.push(this.metaRow(t('agents.exitCode'), String(task.exitCode)));
        if (task.error) rows.push(this.metaRow(t('agents.detail.error'), task.error));
        meta.append(...rows);
      }
    },

    metaRow(label, value) {
      return el('div', { class: 'agent-meta-row' },
        el('span', { class: 'agent-meta-label' }, label),
        el('span', { class: 'agent-meta-value' }, value));
    },

    // Cancel feedback lives under the detail meta. The message is kept as a key
    // + params (not as finished text) so a locale switch re-renders it in the
    // new language; the raw status is translated at render time for the same
    // reason.
    setDetailNotice(key, params, options = {}) {
      this._detailNotice = key
        ? { key, params: params || null, status: options.status || null, kind: options.kind || null }
        : null;
      this.renderDetailStatus();
    },

    renderDetailStatus() {
      const slot = $('#agents-detail-status');
      if (!slot) return;
      const notice = this._detailNotice;
      if (!notice) {
        if (slot.textContent !== '') slot.textContent = '';
        slot.hidden = true;
        if (slot.classList && typeof slot.classList.toggle === 'function') {
          slot.classList.toggle('danger', false);
        }
        return;
      }
      const params = { ...(notice.params || {}) };
      if (notice.status) params.status = this.statusText(notice.status);
      const text = t(notice.key, params);
      if (slot.textContent !== text) slot.textContent = text;
      slot.hidden = false;
      if (slot.classList && typeof slot.classList.toggle === 'function') {
        slot.classList.toggle('danger', notice.kind === 'error');
      }
    },

    _isAtBottom(pre) {
      if (!pre || typeof pre.scrollTop !== 'number') return true;
      const height = typeof pre.clientHeight === 'number' ? pre.clientHeight : 0;
      const total = typeof pre.scrollHeight === 'number' ? pre.scrollHeight : 0;
      return total - pre.scrollTop - height <= 8;
    },

    async selectTask(id) {
      if (!id) return;
      const changed = this.selectedId !== id;
      this.selectedId = id;
      this.persistSelection();
      if (changed) {
        // Do not leave the previous task's log or truncation notice on screen
        // while the new tail is loading. The cancel feedback belongs to one
        // task as well, so it goes with the old selection.
        this.setDetailNotice(null);
        this._logAtBottom = true;
        const pre = $('#agents-log');
        if (pre) pre.textContent = '';
        const truncated = $('#agents-log-truncated');
        if (truncated) truncated.hidden = true;
        const empty = $('#agents-log-empty');
        if (empty) empty.hidden = false;
        this.showLogError('');
      }
      this.renderTasks();
      this.renderDetail();
      await this.loadLog();
    },

    async loadLog() {
      const id = this.selectedId;
      const pre = $('#agents-log');
      if (!id || !pre) return;
      const api = agentsApi();
      if (!api || typeof api.log !== 'function') {
        this.showLogError(t('agents.err.unavailable'));
        return;
      }
      try {
        const result = await api.log(id, LOG_MAX_BYTES);
        // The selection may have moved while the IPC round-trip was running.
        if (id !== this.selectedId) return;
        const text = result && typeof result.text === 'string' ? result.text : '';
        // The user scrolled up: keep their position instead of yanking the
        // view to the tail on every poll. At the bottom (or on first load)
        // follow the tail. Replacing textContent can reset scrollTop, so a
        // paused reader gets the old offset back.
        const follow = this._logAtBottom || this._isAtBottom(pre);
        const previousTop = pre.scrollTop;
        if (pre.textContent !== text) pre.textContent = text;
        if (follow) pre.scrollTop = pre.scrollHeight;
        else if (previousTop) pre.scrollTop = previousTop;
        this._logAtBottom = follow;
        const empty = $('#agents-log-empty');
        if (empty) empty.hidden = text.length > 0;
        const truncated = $('#agents-log-truncated');
        if (truncated) truncated.hidden = !(result && result.truncated === true);
        const logError = $('#agents-log-error');
        if (logError) {
          logError.textContent = '';
          logError.hidden = true;
        }
      } catch (error) {
        if (id !== this.selectedId) return;
        this.showLogError(errorText(error));
      }
    },

    showLogError(message) {
      const slot = $('#agents-log-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    // ---------- lifecycle ----------
    async onShow() {
      this._active = true;
      try {
        if (App.connections && typeof App.connections.refresh === 'function') {
          await App.connections.refresh();
        }
      } catch { /* keep the connection list already in state */ }
      // A reload/restart has no in-memory selection; reopen the stored task
      // before the list refresh validates it and clears it when it is gone.
      this.restoreSelection();
      await this.refreshTasks();
      // Only follow a task that is actually in the list: a stale or failed
      // refresh must not read a log the detail view cannot show.
      if (this.selectedId && this.tasks.some((task) => task.id === this.selectedId)) {
        await this.loadLog();
      }
      // onHide may have run while the list refresh was in flight; never leave
      // an interval behind for a page that is already gone.
      if (this._active) this.startPolling();
    },

    onHide() {
      this._active = false;
      this.stopPolling();
    },

    startPolling() {
      if (this._timer || !this._active) return;
      // The expression body returns the tick promise, so a test harness that
      // owns setInterval can await one full poll; the browser ignores it.
      this._timer = setInterval(() => this.tick().catch(() => {}), POLL_MS);
    },

    stopPolling() {
      if (this._timer) clearInterval(this._timer);
      this._timer = null;
    },

    async tick() {
      if (!this._active || !pageShown()) return;
      if (this._tickInFlight) return;
      this._tickInFlight = true;
      try {
        await this.refreshTasks();
        // An unselected task only needs the list row; a selected one follows
        // its log every second.
        if (this.selectedId) await this.loadLog();
      } finally {
        this._tickInFlight = false;
      }
    },

    onLocaleChanged() {
      // Dynamic text is not covered by data-i18n: rebuild it once.
      // renderDetail also re-labels the stop button and re-renders the cancel
      // notice from its key, so a language switch never freezes old text.
      this._listKey = '';
      this.renderTasks();
      this.renderDetail();
    },

    init() {
      const refresh = $('#agents-refresh');
      if (refresh) {
        refresh.addEventListener('click', () => {
          this.refreshTasks()
            .then(() => { if (this.selectedId) return this.loadLog(); })
            .catch(() => {});
        });
      }
      const log = $('#agents-log');
      if (log) log.addEventListener('scroll', () => { this._logAtBottom = this._isAtBottom(log); });
      const stop = $('#agents-stop');
      if (stop) stop.addEventListener('click', () => this.stopTask());
      document.addEventListener('visibilitychange', () => {
        if (this._active && pageVisible()) this.tick().catch(() => {});
      });
    },
  };

  App.agents = agents;
  agents.init();
})();