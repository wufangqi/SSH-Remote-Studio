'use strict';
// Task center: the statusbar task/notification entry, the task popover, the
// notification popover and the task detail drawer.
//
// P0 moved task history out of the Agents page: this module owns the one global
// task poll (1 s while the document is visible and the window is not in mini
// mode), so the runtime page has no task list and a second poller never runs.
//
// Everything here is local:
//   * delete removes the local record/log only (`agent_task_delete`); a running
//     task must be cancelled first, and a second click confirms.
//   * notifications are derived, not stored: attention tasks (failed, timeout,
//     error, interrupted) plus pending approvals. Read state is the set of
//     attention tasks the user already opened, keyed by id and finishedAt and
//     capped at 200 entries, under `srs.taskCenter.read.v1`.
//   * approvals.js keeps the decision path: a notification click only opens the
//     approval panel or the task drawer, it never approves anything.
//
// All backend text (command, host, cwd, error, log tail) goes in with
// textContent only.

(function () {
  const POLL_MS = 1000;
  const TASKS_LIMIT = 50;
  const LOG_MAX_BYTES = 65536;
  const READ_KEY = 'srs.taskCenter.read.v1';
  const READ_LIMIT = 200;
  // Statuses a task can be deleted from. `cancel_requested` still owns a live
  // child, so it is treated like running.
  const TERMINAL = new Set(['succeeded', 'failed', 'timeout', 'error', 'interrupted', 'cancelled']);
  // The notification scope (locked in the design): a succeeded or cancelled
  // task is history, not something that needs a look.
  const ATTENTION = new Set(['failed', 'timeout', 'error', 'interrupted']);

  const agentsApi = () => (window.api && window.api.agents) || null;
  const storage = () => {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    } catch { /* storage disabled by the platform */ }
    return null;
  };
  const pageVisible = () => !(document && document.hidden === true);
  const isMini = () => {
    const body = document && document.body;
    return !!(body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini'));
  };
  const pollingAllowed = () => pageVisible() && !isMini();

  const errorText = (error) => {
    if (typeof App.errFrom === 'function') {
      const detail = App.errFrom(error);
      if (detail && detail.message) return detail.message;
    }
    if (error && error.message != null) return String(error.message);
    return error == null ? '' : String(error);
  };
  const errorCode = (error) => {
    if (typeof App.errFrom !== 'function') return null;
    const detail = App.errFrom(error);
    return detail && detail.code ? detail.code : null;
  };

  // One line, bounded, code-point safe: a surrogate pair is never split.
  const summarize = (text, max = 120) => {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    if (characters.length <= max) return flat;
    return characters.slice(0, max).join('') + '…';
  };

  // events.jsonl keeps one line per delta (structured consumers read it), but a
  // reader wants the answer as the CLI wrote it: adjacent `message` events are
  // shown as one row, their text joined verbatim. Any other kind of event ends
  // the group, so a `[tool]` row never swallows the text around it.
  const mergeMessageEvents = (events) => {
    const rows = [];
    for (const event of events) {
      if (!event || typeof event !== 'object') continue;
      const kind = typeof event.kind === 'string' && event.kind ? event.kind : 'event';
      const text = typeof event.text === 'string' ? event.text : '';
      const last = rows[rows.length - 1];
      if (kind === 'message' && last && last.kind === 'message') {
        last.text += text;
        continue;
      }
      rows.push({ kind, text, at: event.at, data: event.data && typeof event.data === 'object' ? event.data : null });
    }
    return rows;
  };

  // Key steps for the collapsed "process" view: tool calls, assistant text,
  // errors, the final result and notices. Reasoning/usage/raw deltas stay out
  // of the summary; they remain available under "raw events".
  const STEP_KINDS = new Set(['tool', 'message', 'error', 'result', 'notice']);
  const STEP_LIMIT = 80;
  const deriveSteps = (events) => {
    const steps = [];
    for (const row of mergeMessageEvents(events)) {
      if (!STEP_KINDS.has(row.kind)) continue;
      const text = typeof row.text === 'string' ? row.text.trim() : '';
      if (!text) continue;
      const data = row.data;
      let name = '';
      let tone = '';
      if (row.kind === 'tool') {
        name = data ? String(data.name || data.tool || data.command || '').trim() : '';
        const status = data && typeof data.status === 'string' ? data.status.toLowerCase() : '';
        const exitCode = data && Number.isInteger(data.exitCode) ? data.exitCode : null;
        tone = (status === 'error' || status === 'failed' || (exitCode !== null && exitCode !== 0))
          ? 'warn' : 'ok';
      } else if (row.kind === 'error') {
        tone = 'warn';
      } else if (row.kind === 'result') {
        tone = data && data.isError === true ? 'warn' : 'ok';
      }
      steps.push({ kind: row.kind, tone, name, text, at: row.at });
    }
    const total = steps.length;
    return {
      steps: total > STEP_LIMIT ? steps.slice(-STEP_LIMIT) : steps,
      total,
    };
  };

  const contains = (node, target) => {
    if (!node || !target) return false;
    if (typeof node.contains === 'function') return node.contains(target);
    let walk = target;
    while (walk) {
      if (walk === node) return true;
      walk = walk.parent;
    }
    return false;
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
    const remotePid = Number.isInteger(task.remotePid) ? task.remotePid
      : Number.isInteger(task.remote_pid) ? task.remote_pid : null;
    const remoteDir = typeof task.remoteDir === 'string' && task.remoteDir ? task.remoteDir
      : typeof task.remote_dir === 'string' && task.remote_dir ? task.remote_dir : null;
    const lastCheckedAt = Number.isFinite(task.lastCheckedAt) ? task.lastCheckedAt
      : Number.isFinite(task.last_checked_at) ? task.last_checked_at : null;
    // The Agent Profile a task ran with (P0): the id, the display name and the
    // revision it used. All three are optional, so a pre-profile record (or a
    // dispatch without a profile) simply has none.
    const profileId = typeof task.profileId === 'string' && task.profileId ? task.profileId
      : typeof task.profile_id === 'string' && task.profile_id ? task.profile_id : null;
    const profileRevision = Number.isInteger(task.profileRevision) ? task.profileRevision
      : Number.isInteger(task.profile_revision) ? task.profile_revision : null;
    const profileName = typeof task.profileName === 'string' && task.profileName ? task.profileName
      : typeof task.profile_name === 'string' && task.profile_name ? task.profile_name : null;
    // Delegation (P1 Squad-lite): a delegated child records its parent, the
    // root leader and its depth; a leader records the member ids it may
    // delegate to and, once finished, a summary of its children. All optional,
    // so a record written before delegation simply has none.
    const parentTaskId = typeof task.parentTaskId === 'string' && task.parentTaskId ? task.parentTaskId
      : typeof task.parent_task_id === 'string' && task.parent_task_id ? task.parent_task_id : null;
    const rootTaskId = typeof task.rootTaskId === 'string' && task.rootTaskId ? task.rootTaskId
      : typeof task.root_task_id === 'string' && task.root_task_id ? task.root_task_id : null;
    const delegationDepth = Number.isInteger(task.delegationDepth) ? task.delegationDepth
      : Number.isInteger(task.delegation_depth) ? task.delegation_depth : null;
    const delegates = Array.isArray(task.delegates)
      ? task.delegates
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
      : null;
    const rawChildren = Array.isArray(task.childSummary) ? task.childSummary
      : Array.isArray(task.child_summary) ? task.child_summary : null;
    const childSummary = rawChildren
      ? rawChildren
        .filter((child) => child && typeof child === 'object'
          && typeof child.id === 'string' && child.id)
        .map((child) => ({
          id: child.id,
          profileId: typeof child.profileId === 'string' && child.profileId ? child.profileId
            : typeof child.profile_id === 'string' && child.profile_id ? child.profile_id : null,
          profileName: typeof child.profileName === 'string' && child.profileName ? child.profileName
            : typeof child.profile_name === 'string' && child.profile_name ? child.profile_name : null,
          status: typeof child.status === 'string' && child.status ? child.status : 'error',
          exitCode: Number.isInteger(child.exitCode) ? child.exitCode
            : Number.isInteger(child.exit_code) ? child.exit_code : null,
        }))
      : null;
    return {
      id: task.id,
      hostId: typeof task.hostId === 'string' ? task.hostId : '',
      host: typeof task.host === 'string' ? task.host : '',
      command: typeof task.command === 'string' ? task.command : '',
      cwd: typeof task.cwd === 'string' && task.cwd ? task.cwd : null,
      agent: typeof task.agent === 'string' && task.agent ? task.agent : null,
      status: typeof task.status === 'string' && task.status ? task.status : 'error',
      exitCode,
      signal: typeof task.signal === 'string' && task.signal ? task.signal : null,
      startedAt,
      finishedAt,
      error: typeof task.error === 'string' && task.error ? task.error : null,
      detached: task.detached === true,
      runtime: typeof task.runtime === 'string' && task.runtime ? task.runtime : null,
      remotePid,
      remoteDir,
      lastCheckedAt,
      profileId,
      profileRevision,
      profileName,
      parentTaskId,
      rootTaskId,
      delegationDepth,
      delegates,
      childSummary,
    };
  };

  // Read state: id -> finishedAt marker. A marker (not a bare id) means a
  // retried task that fails again under the same id shows up as new.
  const loadRead = () => {
    const store = storage();
    const read = {};
    if (!store) return read;
    let raw;
    try { raw = store.getItem(READ_KEY); } catch { return read; }
    if (typeof raw !== 'string' || !raw) return read;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return read; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return read;
    for (const [id, marker] of Object.entries(parsed)) {
      if (!id || !Number.isFinite(marker)) continue;
      read[id] = marker;
    }
    return read;
  };

  const tasks = {
    tasks: [],
    _started: false,
    _loaded: false,
    _timer: null,
    _tickInFlight: false,
    _listError: null,
    _filter: 'all',
    _notifyFilter: 'all',
    _open: null,
    _lastTrigger: null,
    _read: loadRead(),
    _readLoaded: false,
    _drawerId: null,
    _confirm: null,
    _deleting: null,
    _cancelPending: new Set(),
    _logAtBottom: true,
    // Structured-event timeline (stage 2). `_eventsAvailable` is tri-state:
    // null = not asked yet, true = events.jsonl exists, false = this task
    // predates it (or the backend cannot serve it), so the section stays hidden.
    _eventsTaskId: null,
    _events: [],
    _eventsSince: 0,
    _eventsAvailable: null,
    _eventsSettled: false,
    _eventsTruncated: false,
    _eventsDropped: false,
    _eventsError: '',
    _eventsKey: '',
    _rawOpen: false,
    _acc: { process: false, log: false, info: false },
    _listKey: '',
    _notifyKey: '',
    _detailKey: '',

    // ---------- read state ----------
    read() {
      if (!this._readLoaded) {
        this._read = loadRead();
        this._readLoaded = true;
      }
      return this._read;
    },

    persistRead() {
      const store = storage();
      if (!store) return;
      const entries = Object.entries(this.read())
        .filter(([id, marker]) => id && Number.isFinite(marker))
        .sort((a, b) => a[1] - b[1])
        .slice(-READ_LIMIT);
      const trimmed = {};
      for (const [id, marker] of entries) trimmed[id] = marker;
      this._read = trimmed;
      try { store.setItem(READ_KEY, JSON.stringify(trimmed)); } catch { /* quota or disabled storage */ }
    },

    isRead(task) {
      if (!task) return false;
      const marker = this.read()[task.id];
      if (!Number.isFinite(marker)) return false;
      return marker >= (task.finishedAt || 0);
    },

    isUnreadTask(task) {
      return !!(task && ATTENTION.has(task.status) && !this.isRead(task));
    },

    markRead(id) {
      const task = this.tasks.find((entry) => entry.id === id);
      if (!task) return;
      const marker = task.finishedAt || Date.now();
      if (Number.isFinite(this.read()[id]) && this.read()[id] >= marker) return;
      this.read()[id] = marker;
      this.persistRead();
      this.render();
    },

    markAllRead() {
      for (const task of this.tasks) {
        if (!ATTENTION.has(task.status)) continue;
        const marker = task.finishedAt || Date.now();
        if (!Number.isFinite(this.read()[task.id]) || this.read()[task.id] < marker) {
          this.read()[task.id] = marker;
        }
      }
      this.persistRead();
      this.render();
    },

    forgetRead(id) {
      if (!id || !(id in this.read())) return;
      delete this.read()[id];
      this.persistRead();
    },

    // ---------- derived counts ----------
    runningTasks() {
      return this.tasks.filter((task) => task.status === 'running'
        || task.status === 'cancel_requested');
    },

    finishedTasks() {
      return this.tasks.filter((task) => TERMINAL.has(task.status));
    },

    attentionTasks() {
      return this.tasks.filter((task) => ATTENTION.has(task.status));
    },

    unreadTasks() {
      return this.tasks.filter((task) => this.isUnreadTask(task));
    },

    // Pending approvals are owned by approvals.js; the notification entry only
    // reads its current list (no second IPC, no decision path).
    pendingApprovals() {
      const approvals = App.approvals;
      if (!approvals || !Array.isArray(approvals.items)) return [];
      return approvals.items.map((item) => ({
        id: item.id,
        method: item.method || '',
        hostId: item.hostId || '',
        host: item.host || item.hostId || '',
        command: item.command || '',
        createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      }));
    },

    unreadCount() {
      return this.unreadTasks().length + this.pendingApprovals().length;
    },

    // ---------- labels ----------
    statusText(status) {
      const key = 'agents.status.' + status;
      return typeof hasText === 'function' && hasText(key) ? t(key) : status;
    },

    hostLabel(task) {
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
      // P0.2: a task dispatched to this machine records hostId "local" and no
      // connection matches it; show the host name the runtimes page and
      // `hosts.list` use ("本机" / "This machine"), not the terminal label.
      if (task.hostId === 'local') return t('local.hostName');
      return task.host || task.hostId || '—';
    },

    runtimeText(runtime) {
      if (!runtime) return '';
      const key = 'agents.runtime.' + runtime;
      return typeof hasText === 'function' && hasText(key) ? t(key) : runtime;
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

    relativeTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '';
      const delta = Math.max(0, Date.now() - ms);
      const minutes = Math.floor(delta / 60000);
      if (minutes < 1) return t('tasks.ago.now');
      if (minutes < 60) return t('tasks.ago.minutes', { count: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('tasks.ago.hours', { count: hours });
      return t('tasks.ago.days', { count: Math.floor(hours / 24) });
    },

    // ---------- data ----------
    taskSnapshot() {
      if (!this._loaded || this._listError) return null;
      return this.tasks;
    },

    taskById(id) {
      return this.tasks.find((task) => task.id === id) || null;
    },

    async refresh() {
      const api = agentsApi();
      if (!api || typeof api.tasks !== 'function') {
        this._listError = t('agents.err.unavailable');
        this.render();
        return;
      }
      try {
        const listed = await api.tasks(TASKS_LIMIT);
        this.tasks = (Array.isArray(listed) ? listed : []).map(normalizeTask).filter(Boolean);
        this._listError = null;
        this._loaded = true;
        // A cancel request ends when its record leaves running.
        for (const id of [...this._cancelPending]) {
          const task = this.taskById(id);
          if (!task || (task.status !== 'running' && task.status !== 'cancel_requested')) {
            this._cancelPending.delete(id);
          }
        }
        // A task that fell out of the list (deleted elsewhere) cannot stay open.
        if (this._drawerId && !this.taskById(this._drawerId)) this.closeDrawer();
      } catch (error) {
        this._listError = errorText(error);
      }
      this.render();
    },

    // ---------- rendering: statusbar ----------
    renderStatusbar() {
      const running = this.runningTasks().length;
      const badge = $('#task-badge');
      if (badge) {
        const text = String(running);
        if (badge.textContent !== text) badge.textContent = text;
        badge.hidden = running === 0;
      }
      const unread = this.unreadCount();
      const dot = $('#notify-dot');
      if (dot) dot.hidden = unread === 0;
      const notify = $('#notify-btn');
      if (notify) notify.setAttribute('aria-label', t('notify.open') + (unread ? ' · ' + unread : ''));
    },

    // ---------- rendering: task popover ----------
    filteredTasks() {
      if (this._filter === 'running') return this.runningTasks();
      if (this._filter === 'finished') return this.finishedTasks();
      return this.tasks;
    },

    renderTasks() {
      const running = this.runningTasks().length;
      const finished = this.finishedTasks().length;
      const sub = $('#task-pop-sub');
      if (sub) {
        sub.textContent = this._listError
          ? ''
          : t('tasks.summary', { running, finished });
      }
      this.renderFilterChips('#task-filters', this._filter, [
        ['all', 'tasks.filter.all', this.tasks.length],
        ['running', 'tasks.filter.running', running],
        ['finished', 'tasks.filter.finished', finished],
      ]);
      const clear = $('#task-clear-finished');
      if (clear) clear.disabled = finished === 0;

      const list = $('#task-list');
      const rows = this.filteredTasks();
      const key = JSON.stringify({
        tasks: this.tasks,
        filter: this._filter,
        error: this._listError,
        confirm: this._confirm,
        pending: [...this._cancelPending],
        read: this.read(),
      });
      if (list && key !== this._listKey) {
        this._listKey = key;
        list.innerHTML = '';
        for (const task of rows) list.append(this.taskRow(task));
      }
      const empty = $('#task-empty');
      if (empty) {
        empty.hidden = rows.length > 0 || !!this._listError;
        empty.textContent = this.tasks.length === 0 ? t('tasks.empty') : t('tasks.emptyFiltered');
      }
      const error = $('#task-list-error');
      if (error) {
        error.textContent = this._listError || '';
        error.hidden = !this._listError;
      }
      this.renderConfirm();
    },

    renderFilterChips(selector, active, entries) {
      const wrap = $(selector);
      if (!wrap) return;
      const chips = Array.from(wrap.children || []);
      entries.forEach(([filter, key, count], index) => {
        const chip = chips[index];
        if (!chip) return;
        const label = t(key, { count });
        if (chip.textContent !== label) chip.textContent = label;
        const on = filter === active;
        chip.classList.toggle('active', on);
        chip.setAttribute('aria-pressed', String(on));
      });
    },

    stateTone(status) {
      if (status === 'running') return 'running';
      if (status === 'cancel_requested') return 'running';
      if (status === 'succeeded') return 'ok';
      if (status === 'failed' || status === 'timeout' || status === 'error') return 'err';
      return '';
    },

    // A delegated child is a task with a parent or a depth of at least 1; a
    // directly dispatched leader (depth 0/None, no parent) is an ordinary row.
    taskDepth(task) {
      if (Number.isInteger(task.delegationDepth) && task.delegationDepth > 0) {
        return task.delegationDepth;
      }
      return task.parentTaskId ? 1 : 0;
    },

    taskRow(task) {
      const pending = this._cancelPending.has(task.id);
      const terminal = TERMINAL.has(task.status);
      const tone = this.stateTone(task.status);
      const unread = this.isUnreadTask(task);
      const when = this.relativeTime(task.finishedAt || task.startedAt);
      const depth = this.taskDepth(task);
      const meta = [];
      const push = (value) => { if (value) meta.push(el('span', {}, value)); };
      push(this.hostLabel(task));
      push(task.agent || t('agents.agentUnknown'));
      // A task that ran with a profile says so beside its agent; the drawer
      // carries the revision and the id.
      if (task.profileName) {
        meta.push(el('span', { class: 'task-profile-badge', title: task.profileId || task.profileName },
          task.profileName));
      }
      if (depth > 0) {
        meta.push(el('span', {
          class: 'task-delegated-badge',
          title: task.parentTaskId ? t('tasks.parentRef', { id: task.parentTaskId }) : t('tasks.delegated'),
        }, t('tasks.delegated')));
      }
      if (when) push(when);
      if (task.exitCode !== null) push(t('agents.exit', { code: task.exitCode }));

      const actions = [];
      actions.push(el('button', {
        class: 'icon-btn tiny',
        type: 'button',
        title: t('tasks.log'),
        'aria-label': t('tasks.log'),
        onclick: (event) => { if (event && event.stopPropagation) event.stopPropagation(); this.openTask(task.id); },
      }, icon('terminal')));
      // Only a task the backend still calls running can be cancelled. Once it
      // reports cancel_requested there is nothing useful left to press, even
      // after a restart dropped the in-memory "pending" marker.
      if (task.status === 'running') {
        actions.push(el('button', {
          class: 'icon-btn tiny',
          type: 'button',
          title: t('tasks.cancel'),
          'aria-label': t('tasks.cancel'),
          disabled: pending,
          onclick: (event) => { if (event && event.stopPropagation) event.stopPropagation(); this.cancelTask(task.id); },
        }, icon('x-circle')));
      }
      if (terminal) {
        actions.push(el('button', {
          class: 'icon-btn tiny danger',
          type: 'button',
          title: t('tasks.delete'),
          'aria-label': t('tasks.delete'),
          disabled: this._deleting === task.id,
          onclick: (event) => { if (event && event.stopPropagation) event.stopPropagation(); this.deleteTask(task.id); },
        }, icon('trash')));
      }

      return el('div', {
        class: 'task-row'
          + (depth > 0 ? ' task-child task-depth-' + Math.min(depth, 2) : ''),
        role: 'listitem',
        'data-id': task.id,
        onclick: () => this.openTask(task.id),
      },
        el('span', {
          class: 'task-state' + (tone ? ' ' + tone : ''),
          'aria-hidden': 'true',
        }, icon(tone === 'err' ? 'x-circle' : tone === 'ok' ? 'check' : 'activity')),
        el('div', { class: 'task-body' },
          el('div', { class: 'task-cmd', title: task.command || task.id }, summarize(task.command) || '—'),
          el('div', { class: 'task-meta' }, ...meta)),
        el('div', { class: 'task-side' },
          el('span', { class: 'agent-status', 'data-status': task.status }, this.statusText(task.status)),
          el('div', { class: 'task-actions' },
            unread ? el('span', { class: 'task-unread', title: t('notify.title') }) : null,
            ...actions)));
    },

    renderConfirm() {
      const box = $('#task-confirm');
      const confirm = this._confirm;
      if (!box) return;
      box.hidden = !confirm;
      if (!confirm) return;
      const q = $('#task-confirm-q');
      const body = $('#task-confirm-body');
      if (q) {
        q.textContent = confirm.kind === 'clear'
          ? t('tasks.clearConfirm', { count: confirm.count })
          : t('tasks.deleteConfirm', { id: confirm.id });
      }
      if (body) body.textContent = confirm.kind === 'clear' ? t('tasks.clearBody') : t('tasks.deleteBody');
    },

    // ---------- rendering: notifications ----------
    notificationEntries() {
      const entries = [];
      for (const approval of this.pendingApprovals()) {
        entries.push({
          kind: 'approval',
          id: approval.id,
          method: approval.method,
          host: approval.host,
          createdAt: approval.createdAt,
        });
      }
      for (const task of this.attentionTasks()) {
        entries.push({
          kind: 'task',
          id: task.id,
          task,
          createdAt: task.finishedAt || task.startedAt || 0,
          unread: this.isUnreadTask(task),
        });
      }
      entries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      if (this._notifyFilter === 'unread') return entries.filter((entry) => entry.kind === 'task' ? entry.unread : true);
      if (this._notifyFilter === 'approvals') return entries.filter((entry) => entry.kind === 'approval');
      return entries;
    },

    renderNotify() {
      const approvals = this.pendingApprovals().length;
      const unread = this.unreadTasks().length + approvals;
      const sub = $('#notify-pop-sub');
      if (sub) sub.textContent = unread > 0 ? t('notify.unread', { count: unread }) : t('notify.allRead');
      this.renderFilterChips('#notify-filters', this._notifyFilter, [
        ['all', 'notify.filter.all', approvals + this.attentionTasks().length],
        ['unread', 'notify.filter.unread', unread],
        ['approvals', 'notify.filter.approvals', approvals],
      ]);
      const markRead = $('#notify-mark-read');
      if (markRead) markRead.disabled = this.unreadTasks().length === 0;

      const list = $('#notify-list');
      const entries = this.notificationEntries();
      const key = JSON.stringify({ entries, filter: this._notifyFilter, unread });
      if (list && key !== this._notifyKey) {
        this._notifyKey = key;
        list.innerHTML = '';
        for (const entry of entries) list.append(this.notificationRow(entry));
      }
      const empty = $('#notify-empty');
      if (empty) empty.hidden = entries.length > 0;
    },

    notificationRow(entry) {
      if (entry.kind === 'approval') {
        return el('button', {
          class: 'notify-row',
          type: 'button',
          role: 'listitem',
          onclick: () => this.openApprovals(),
        },
          el('span', { class: 'notify-ico approve', 'aria-hidden': 'true' }, icon('alert')),
          el('span', { class: 'notify-text' },
            el('span', { class: 'notify-title' }, t('notify.approvalTitle', { method: entry.method || '—' })),
            el('span', { class: 'notify-sub' }, t('notify.approvalBody', { host: entry.host || '—' }))),
          el('span', { class: 'notify-time' }, this.relativeTime(entry.createdAt)));
      }
      const task = entry.task;
      const key = 'notify.task.' + task.status;
      const titleKey = typeof hasText === 'function' && hasText(key) ? key : 'notify.task.failed';
      const body = task.exitCode !== null
        ? t('notify.taskBody', { code: task.exitCode, id: task.id })
        : t('notify.taskBodyNoExit', { id: task.id });
      return el('button', {
        class: 'notify-row' + (entry.unread ? ' unread' : ''),
        type: 'button',
        role: 'listitem',
        onclick: () => this.openTask(task.id),
      },
        el('span', { class: 'notify-ico fail', 'aria-hidden': 'true' }, icon('x-circle')),
        el('span', { class: 'notify-text' },
          el('span', { class: 'notify-title' }, t(titleKey, {
            host: this.hostLabel(task),
            agent: task.agent || t('agents.agentUnknown'),
          })),
          el('span', { class: 'notify-sub' }, body)),
        el('span', { class: 'notify-time' }, this.relativeTime(entry.createdAt)));
    },

    // ---------- rendering: drawer ----------
    renderDrawer() {
      const drawer = $('#task-drawer');
      const scrim = $('#task-drawer-scrim');
      const task = this._drawerId ? this.taskById(this._drawerId) : null;
      if (!task) {
        if (drawer) drawer.hidden = true;
        if (scrim) scrim.hidden = true;
        this._detailKey = '';
        return;
      }
      if (drawer) drawer.hidden = false;
      if (scrim) scrim.hidden = false;

      const title = $('#task-drawer-title');
      if (title) title.textContent = summarize(task.command, 80) || t('tasks.details', { id: task.id });
      const status = $('#task-drawer-status');
      if (status) {
        status.textContent = this.statusText(task.status);
        status.setAttribute('data-status', task.status);
      }
      const subline = $('#task-drawer-subline');
      if (subline) {
        const parts = [this.hostLabel(task) + '@' + (task.agent || t('agents.agentUnknown'))];
        const duration = this.durationText(task);
        if (duration) parts.push(duration);
        subline.textContent = parts.join(' · ');
      }
      const headIcon = $('#task-drawer-icon');
      if (headIcon) {
        const failed = task.status === 'failed' || task.status === 'timeout'
          || task.status === 'error' || task.status === 'interrupted';
        headIcon.classList.toggle('error', failed);
      }
      const pending = this._cancelPending.has(task.id);
      const cancel = $('#task-drawer-cancel');
      if (cancel) {
        // Once the backend acknowledged the cancel there is nothing left to
        // press: wait for the terminal state instead of offering a dead button.
        cancel.hidden = task.status !== 'running';
        cancel.disabled = pending;
        const label = pending ? t('tasks.cancelling') : t('tasks.cancel');
        if (cancel.textContent !== label) cancel.textContent = label;
      }
      const remove = $('#task-drawer-delete');
      if (remove) {
        remove.hidden = !TERMINAL.has(task.status);
        remove.disabled = this._deleting === task.id;
      }
      this.renderResult();
      this.applyAccordion();

      const key = JSON.stringify({
        id: task.id,
        status: task.status,
        finishedAt: task.finishedAt,
        pending,
        deleting: this._deleting,
        notice: this._detailNotice || null,
        error: task.error,
        exit: task.exitCode,
        started: task.startedAt,
        checked: task.lastCheckedAt,
        agent: task.agent,
        host: task.hostId,
        hostText: task.host,
        command: task.command,
        cwd: task.cwd,
        runtime: [task.runtime, task.detached],
        remote: [task.remotePid, task.remoteDir],
        profile: [task.profileId, task.profileRevision, task.profileName],
        delegation: [task.parentTaskId, task.rootTaskId, task.delegationDepth,
          task.delegates, task.childSummary],
      });
      if (key === this._detailKey) return;
      this._detailKey = key;
      const meta = $('#task-drawer-meta');
      if (meta) {
        meta.innerHTML = '';
        const rows = [
          this.metaRow(t('agents.id'), task.id),
          this.metaRow(t('agents.status'), this.statusText(task.status)),
        ];
        if (task.detached || task.runtime) {
          rows.push(this.metaRow(t('agents.runtime'),
            task.runtime ? this.runtimeText(task.runtime) : t('agents.detached')));
        }
        rows.push(
          this.metaRow(t('agents.host'), this.hostLabel(task)),
          this.metaRow(t('agents.agent'), task.agent || t('agents.agentUnknown')));
        if (task.profileId || task.profileName) {
          rows.push(this.metaRow(t('agents.profile'), this.profileText(task)));
        }
        if (task.parentTaskId) rows.push(this.metaRow(t('agents.parentTask'), task.parentTaskId));
        if (task.rootTaskId) rows.push(this.metaRow(t('agents.rootTask'), task.rootTaskId));
        if (task.delegationDepth !== null) {
          rows.push(this.metaRow(t('agents.delegationDepth'), String(task.delegationDepth)));
        }
        if (task.delegates && task.delegates.length > 0) {
          rows.push(this.metaRow(t('agents.delegates'), this.delegatesText(task)));
        }
        if (task.childSummary && task.childSummary.length > 0) {
          rows.push(this.metaRow(t('agents.children'), this.childList(task.childSummary)));
        }
        rows.push(this.metaRow(t('agents.command'), task.command || '—'));
        if (task.cwd) rows.push(this.metaRow(t('agents.cwd'), task.cwd));
        if (task.remotePid !== null) rows.push(this.metaRow(t('agents.remotePid'), String(task.remotePid)));
        if (task.remoteDir) rows.push(this.metaRow(t('agents.remoteDir'), task.remoteDir));
        if (task.startedAt) rows.push(this.metaRow(t('agents.started'), fmtTime(task.startedAt)));
        if (task.finishedAt) rows.push(this.metaRow(t('agents.finished'), fmtTime(task.finishedAt)));
        if (task.lastCheckedAt) rows.push(this.metaRow(t('agents.lastChecked'), fmtTime(task.lastCheckedAt)));
        if (task.exitCode !== null) rows.push(this.metaRow(t('agents.exitCode'), String(task.exitCode)));
        if (task.error) rows.push(this.metaRow(t('agents.detail.error'), task.error));
        meta.append(...rows);
        const infoSub = $('#task-drawer-info-sub');
        if (infoSub) infoSub.textContent = t('tasks.infoSummary', { count: rows.length });
      }
      this.renderDetailNotice();
    },

    metaRow(label, value) {
      return el('div', { class: 'task-drawer-meta-row' },
        el('span', { class: 'task-drawer-meta-label' }, label),
        el('span', { class: 'task-drawer-meta-value' }, value));
    },

    // `名称 · r{revision}` when the record kept them, the bare id otherwise: a
    // task never invents a name for a profile it cannot see any more.
    profileText(task) {
      const name = task.profileName || task.profileId;
      if (!name) return '—';
      return Number.isInteger(task.profileRevision) ? `${name} · r${task.profileRevision}` : name;
    },

    // A task record stores member ids only; a child summary that kept the
    // profile name for the same id is the one place a name survives a rename.
    delegatesText(task) {
      const names = new Map();
      for (const child of task.childSummary || []) {
        if (child && child.profileId && child.profileName) names.set(child.profileId, child.profileName);
      }
      return (task.delegates || []).map((id) => names.get(id) || id).join(', ');
    },

    // One line per delegated child: profile name (or id), status and exit code.
    childList(children) {
      const rows = children.map((child) => {
        const parts = [
          child.profileName || child.profileId || child.id,
          this.statusText(child.status),
        ];
        if (child.exitCode !== null) parts.push(t('agents.exit', { code: child.exitCode }));
        return el('div', {
          class: 'task-drawer-child',
          'data-id': child.id,
          title: child.id,
        }, parts.join(' · '));
      });
      return el('div', { class: 'task-drawer-children' }, ...rows);
    },

    // The drawer's feedback is kept as a key + params so a locale switch
    // re-renders it in the new language.
    setDetailNotice(key, params, options = {}) {
      this._detailNotice = key
        ? { key, params: params || null, kind: options.kind || null }
        : null;
      this._detailKey = '';
      this.renderDrawer();
    },

    renderDetailNotice() {
      const slot = $('#task-drawer-notice');
      if (!slot) return;
      const notice = this._detailNotice;
      if (!notice) {
        if (slot.textContent !== '') slot.textContent = '';
        slot.hidden = true;
        return;
      }
      const text = t(notice.key, notice.params || {});
      if (slot.textContent !== text) slot.textContent = text;
      slot.hidden = false;
    },

    // ---------- result summary ----------
    // Prefer the final `result` event, then the last assistant message, then an
    // error event / the task record's error. A non-terminal task never pretends
    // to have finished; a finished task without a result says so and points at
    // the log.
    resultState(task) {
      const events = Array.isArray(this._events) ? this._events : [];
      const merged = mergeMessageEvents(events);
      let resultText = '';
      let lastMessage = '';
      let errorEvent = '';
      for (const row of merged) {
        const text = typeof row.text === 'string' ? row.text.trim() : '';
        if (!text) continue;
        if (row.kind === 'result') resultText = text;
        else if (row.kind === 'message') lastMessage = text;
        else if (row.kind === 'error') errorEvent = text;
      }
      const status = task ? task.status : '';
      const metaError = task && task.error ? String(task.error) : '';
      const terminal = TERMINAL.has(status);
      // The drawer renders before the event page resolves; while a terminal
      // task still has events in flight, an empty result is "loading", not
      // "missing". A read error or an unavailable timeline settles it.
      const eventsPending = this._eventsAvailable !== false
        && !this._eventsSettled && !this._eventsError;
      let tone = 'running';
      if (status === 'succeeded') tone = 'done';
      else if (status === 'failed' || status === 'timeout' || status === 'error' || status === 'interrupted') tone = 'error';
      else if (status === 'cancelled') tone = 'warn';

      let text = '';
      let errorLine = '';
      let missing = false;
      let loading = false;
      let copyText = '';
      let copyLabelKey = 'tasks.copyResult';

      if (!terminal) {
        // Running or waiting on a cancel acknowledgement: show the latest
        // message or a neutral progress placeholder, never a fake result.
        text = status === 'cancel_requested'
          ? t('tasks.result.cancelling')
          : (lastMessage || t('tasks.result.running'));
        copyText = lastMessage;
        copyLabelKey = 'tasks.copyProgress';
      } else if (status === 'succeeded') {
        text = resultText || lastMessage;
        if (!text) {
          if (eventsPending) {
            loading = true;
            text = t('tasks.result.loading');
          } else {
            missing = true;
            text = t('tasks.result.missing');
          }
        }
        copyText = (missing || loading) ? '' : text;
      } else if (status === 'cancelled') {
        const candidate = resultText || lastMessage || errorEvent || metaError;
        if (!candidate && eventsPending) {
          loading = true;
          text = t('tasks.result.loading');
        } else {
          text = candidate || t('tasks.result.cancelledFallback');
        }
        copyText = loading ? '' : candidate;
      } else {
        const errorCandidate = errorEvent || metaError;
        text = resultText || lastMessage || errorCandidate;
        if (!text) {
          if (eventsPending) {
            loading = true;
            text = t('tasks.result.loading');
          } else {
            const fallbackKey = 'tasks.result.' + status + 'Fallback';
            text = typeof hasText === 'function' && hasText(fallbackKey)
              ? t(fallbackKey) : t('tasks.result.failedFallback');
          }
        }
        if (errorCandidate && errorCandidate !== text) errorLine = errorCandidate;
        copyLabelKey = errorCandidate ? 'tasks.copyError' : 'tasks.copyResult';
        copyText = loading ? ''
          : (!resultText && !lastMessage && !errorCandidate ? '' : (errorLine || errorCandidate || text));
      }

      const exitText = task && task.exitCode !== null ? t('agents.exit', { code: task.exitCode }) : '';
      const durationText = task ? this.durationText(task) : '';
      return {
        tone,
        terminal,
        text,
        errorLine,
        missing,
        loading,
        copyText,
        copyLabelKey,
        canCopy: !!copyText,
        exitText,
        durationText,
      };
    },

    renderResult() {
      const task = this._drawerId ? this.taskById(this._drawerId) : null;
      const card = $('#task-drawer-result');
      if (!task || !card) return;
      const state = this.resultState(task);
      card.classList.toggle('error', state.tone === 'error');
      card.classList.toggle('warn', state.tone === 'warn');
      card.classList.toggle('running', state.tone === 'running');
      card.classList.toggle('missing', state.missing);
      const iconName = state.tone === 'done' ? 'check'
        : state.tone === 'error' ? 'alert'
          : state.tone === 'warn' ? 'x-circle' : 'activity';
      const title = $('#task-drawer-result-title');
      if (title) {
        title.innerHTML = '';
        title.append(icon(iconName), el('span', {},
          t(state.terminal ? 'tasks.result.title' : 'tasks.result.progressTitle')));
      }
      const exit = $('#task-drawer-exit');
      if (exit) {
        exit.textContent = state.exitText;
        exit.hidden = !state.exitText;
      }
      const duration = $('#task-drawer-duration');
      if (duration) {
        duration.textContent = state.durationText;
        duration.hidden = !state.durationText;
      }
      const text = $('#task-drawer-result-text');
      if (text) {
        text.textContent = state.text;
        text.classList.toggle('missing', state.missing);
      }
      const errorLine = $('#task-drawer-error-line');
      if (errorLine) {
        errorLine.textContent = state.errorLine;
        errorLine.hidden = !state.errorLine;
      }
      const copy = $('#task-drawer-copy');
      if (copy) copy.disabled = !state.canCopy;
      const copyLabel = $('#task-drawer-copy-label');
      if (copyLabel) copyLabel.textContent = t(state.copyLabelKey);
      const viewLog = $('#task-drawer-view-log');
      if (viewLog) viewLog.hidden = false;
    },

    // ---------- collapsible detail sections ----------
    accordionMap() {
      return {
        process: {
          section: '#task-drawer-steps-section',
          head: '#task-drawer-steps-toggle',
          panel: '#task-drawer-steps-panel',
          label: '#task-drawer-steps-toggle-label',
        },
        log: {
          section: '#task-drawer-log-section',
          head: '#task-drawer-log-toggle',
          panel: '#task-drawer-log-panel',
          label: '#task-drawer-log-toggle-label',
        },
        info: {
          section: '#task-drawer-info-section',
          head: '#task-drawer-info-toggle',
          panel: '#task-drawer-meta',
          label: '#task-drawer-info-toggle-label',
        },
      };
    },

    applyAccordion() {
      const map = this.accordionMap();
      const state = this._acc || {};
      for (const name of Object.keys(map)) {
        const entry = map[name];
        const open = state[name] === true;
        const section = $(entry.section);
        if (section) section.classList.toggle('open', open);
        const head = $(entry.head);
        if (head) head.setAttribute('aria-expanded', String(open));
        const panel = $(entry.panel);
        if (panel) panel.hidden = !open;
        const label = $(entry.label);
        if (label) label.textContent = t(open ? 'tasks.collapse' : 'tasks.expand');
      }
    },

    toggleAccordion(name) {
      if (!this._acc) this._acc = { process: false, log: false, info: false };
      if (!(name in this._acc)) return;
      this._acc[name] = !this._acc[name];
      this.applyAccordion();
      // The log is loaded on open and only refreshed while its section is
      // visible; expanding it later must fetch what changed while collapsed.
      if (name === 'log' && this._acc[name]) this.loadLog().catch(() => {});
    },

    // "View log" unfolds the log section and puts focus on the tail so keyboard
    // and screen-reader users land on the log itself.
    viewLog() {
      if (!this._acc) this._acc = { process: false, log: false, info: false };
      this._acc.log = true;
      this.applyAccordion();
      this.loadLog().catch(() => {});
      const pre = $('#task-drawer-log');
      if (!pre) return;
      if (typeof pre.focus === 'function') pre.focus();
      pre.scrollTop = pre.scrollHeight;
      this._logAtBottom = true;
    },

    // CSP-safe clipboard fallback, same offscreen-selection pattern as the
    // terminal and file viewers (no inline style, no textarea.select()).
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

    async copyResult() {
      const task = this._drawerId ? this.taskById(this._drawerId) : null;
      if (!task) return false;
      const state = this.resultState(task);
      if (!state.canCopy || !state.copyText) return false;
      const text = state.copyText;
      const done = () => {
        if (App.toast) App.toast(t('tasks.copied'), { type: 'success' });
        return true;
      };
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard
          && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          return done();
        }
      } catch { /* fall through to the selection fallback */ }
      if (this.copyTextWithSelection(text)) return done();
      if (App.toast) App.toast(t('tasks.copyFailed'), { type: 'error' });
      return false;
    },

    // ---------- log (tail + follow, migrated from the old Agents page) ----------
    _isAtBottom(pre) {
      if (!pre || typeof pre.scrollTop !== 'number') return true;
      const height = typeof pre.clientHeight === 'number' ? pre.clientHeight : 0;
      const total = typeof pre.scrollHeight === 'number' ? pre.scrollHeight : 0;
      return total - pre.scrollTop - height <= 8;
    },

    async loadLog() {
      const id = this._drawerId;
      const pre = $('#task-drawer-log');
      if (!id || !pre) return;
      const api = agentsApi();
      if (!api || typeof api.log !== 'function') {
        this.showLogError(t('agents.err.unavailable'));
        return;
      }
      try {
        const result = await api.log(id, LOG_MAX_BYTES);
        if (id !== this._drawerId) return;
        const text = result && typeof result.text === 'string' ? result.text : '';
        // Keep a paused reader where they were; follow the tail otherwise.
        const follow = this._logAtBottom || this._isAtBottom(pre);
        const previousTop = pre.scrollTop;
        if (pre.textContent !== text) pre.textContent = text;
        if (follow) pre.scrollTop = pre.scrollHeight;
        else if (previousTop) pre.scrollTop = previousTop;
        this._logAtBottom = follow;
        const empty = $('#task-drawer-log-empty');
        if (empty) empty.hidden = text.length > 0;
        const truncated = $('#task-drawer-log-truncated');
        if (truncated) truncated.hidden = !(result && result.truncated === true);
        this.showLogError('');
      } catch (error) {
        if (id !== this._drawerId) return;
        this.showLogError(errorText(error));
      }
    },

    showLogError(message) {
      const slot = $('#task-drawer-log-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    // ---------- structured events (stage 2) ----------
    resetEvents(id) {
      this._eventsTaskId = id || null;
      this._events = [];
      this._eventsSince = 0;
      this._eventsAvailable = null;
      this._eventsSettled = false;
      this._eventsTruncated = false;
      // True once the local 400-event window dropped events: the file keeps the
      // full record, so the note stays up even when the last page is complete.
      this._eventsDropped = false;
      this._eventsError = '';
      this._eventsKey = '';
    },

    // Poll pages of `events.jsonl` through the bridge. The drawer calls this
    // next to `loadLog`; a running task keeps polling, while a finished task
    // stays settled only after a page says nothing was cut off. A finished
    // task with more events than one page is drained here (a few pages per
    // tick) so its final result/error events are visible, not just the oldest
    // page. A backend without the command, or a task that was not structured,
    // answers `available: false` and the section stays hidden.
    async loadEvents() {
      const id = this._drawerId;
      if (!id) return;
      if (this._eventsTaskId !== id) this.resetEvents(id);
      if (this._eventsSettled) return;
      const api = agentsApi();
      if (!api || typeof api.events !== 'function') {
        this._eventsAvailable = false;
        this._eventsSettled = true;
        this.renderEvents();
        return;
      }
      const task = this.taskById(id);
      const live = !!(task && (task.status === 'running' || task.status === 'cancel_requested'));
      try {
        // A terminal task that still has pages left would otherwise stop at
        // the first 200 events; `tick()` calls this again for the next batch.
        for (let page = 0; page < 5; page += 1) {
          const before = this._eventsSince;
          const result = await api.events(id, before || null);
          if (id !== this._drawerId) return;
          if (!result || result.available !== true) {
            this._events = [];
            this._eventsAvailable = false;
            this._eventsSettled = true;
            this._eventsError = '';
            this.renderEvents();
            return;
          }
          this._eventsAvailable = true;
          this._eventsError = '';
          const events = Array.isArray(result.events) ? result.events : [];
          for (const event of events) {
            if (!event || typeof event !== 'object') continue;
            // `since` is the last seq, so a page cannot repeat an event; the
            // guard only protects the list if a backend answers an overlapping
            // page.
            if (this._events.length && Number(event.seq) <= this._events[this._events.length - 1].seq) continue;
            this._events.push(event);
          }
          // A drawer can stay open for a long task; keep the DOM bounded by
          // dropping the oldest events (the file remains the full record).
          if (this._events.length > 400) {
            this._events = this._events.slice(-400);
            this._eventsDropped = true;
          }
          if (Number.isFinite(result.next)) this._eventsSince = result.next;
          // The last page is the truth about the file: a finished task drains
          // every page, so an early `truncated` page must not stick. Only the
          // local window above keeps its own flag.
          this._eventsTruncated = result.truncated === true;
          const settled = !live && result.truncated !== true;
          this._eventsSettled = settled;
          this.renderEvents();
          // Running tasks poll from `tick()`; a terminal task keeps draining
          // while pages are cut off, so `[result]` and final errors arrive.
          if (live || settled || events.length === 0 || this._eventsSince === before) return;
        }
      } catch (error) {
        if (id !== this._drawerId) return;
        // An older backend rejects the unknown command; that is "no timeline",
        // not an error banner over a task that reads fine.
        if (this.isMissingCommand(error)) {
          this._eventsAvailable = false;
          this._eventsSettled = true;
          this._eventsError = '';
        } else {
          this._eventsError = errorText(error);
          this._eventsSettled = !live;
          if (this._acc) this._acc.process = true;
          this.applyAccordion();
        }
        this.renderEvents();
      }
    },

    renderEvents() {
      // The result card reads the same events, so refresh it even when the raw
      // timeline is collapsed or unchanged.
      this.renderResult();
      const section = $('#task-drawer-events');
      const toggle = $('#task-drawer-raw-toggle');
      const available = this._eventsAvailable === true;
      const error = this._eventsError || '';
      const derived = available ? deriveSteps(this._events) : { steps: [], total: 0 };
      const steps = derived.steps;
      const totalSteps = derived.total;
      const tools = available
        ? this._events.filter((event) => event && event.kind === 'tool').length : 0;

      const key = JSON.stringify({
        id: this._eventsTaskId,
        seqs: this._events.map((event) => event.seq),
        truncated: this._eventsTruncated,
        dropped: this._eventsDropped,
        error: this._eventsError,
        available: this._eventsAvailable,
        rawOpen: this._rawOpen,
        steps: steps.length,
        totalSteps,
      });
      if (key === this._eventsKey) return;
      this._eventsKey = key;

      // Steps summary + empty state (the panel is collapsed by default but the
      // one-line summary is always visible).
      const sub = $('#task-drawer-steps-sub');
      if (sub) {
        let label;
        if (error) label = t('tasks.stepsError');
        else if (this._eventsAvailable === null) label = t('tasks.stepsLoading');
        else if (!available) label = t('tasks.stepsUnavailable');
        else if (this._events.length === 0) label = t('tasks.stepsEmpty');
        else label = t('tasks.stepsSummary', {
          steps: totalSteps, events: this._events.length, tools,
        });
        sub.textContent = label;
      }
      const empty = $('#task-drawer-steps-empty');
      if (empty) {
        let label = '';
        if (!error) {
          if (this._eventsAvailable === false) label = t('tasks.stepsUnavailable');
          else if (this._eventsAvailable === null) label = t('tasks.stepsLoading');
          else if (steps.length === 0) label = t('tasks.stepsEmpty');
        }
        empty.textContent = label;
        empty.hidden = !label;
      }
      const stepsList = $('#task-drawer-steps');
      if (stepsList) {
        stepsList.innerHTML = '';
        for (const step of steps) {
          const tone = step.tone === 'warn' ? 'warn' : step.tone === 'ok' ? 'ok' : '';
          stepsList.append(el('li', { class: 'td-step', 'data-kind': step.kind },
            el('span', {
              class: 'td-step-node' + (tone ? ' ' + tone : ''),
              'aria-hidden': 'true',
            }, icon(step.tone === 'warn' ? 'alert' : step.tone === 'ok' ? 'check' : 'activity')),
            el('div', { class: 'td-step-main' },
              el('div', { class: 'td-step-row' },
                el('span', { class: 'td-step-title' },
                  t('tasks.step.' + step.kind, { name: summarize(step.name, 48) || t('tasks.step.toolUnknown') })),
                Number.isFinite(step.at) ? el('span', { class: 'td-step-time' }, fmtTime(step.at)) : null),
              el('div', { class: 'td-step-sub' }, summarize(step.text, 240)))));
        }
      }
      const truncatedHint = $('#task-drawer-steps-truncated');
      if (truncatedHint) {
        const cut = totalSteps > steps.length;
        truncatedHint.textContent = cut
          ? t('tasks.stepsTruncated', { shown: steps.length, total: totalSteps })
          : '';
        truncatedHint.hidden = !cut;
      }

      // Raw events stay collapsed behind the toggle. Zero events has nothing
      // to show, and a read error forces the error region open without a toggle
      // that could not collapse it.
      if (toggle) toggle.setAttribute('aria-expanded', String(!!error || (available && this._rawOpen)));
      if (!available && !error) {
        if (section) section.hidden = true;
        if (toggle) toggle.hidden = true;
        const errorSlot = $('#task-drawer-events-error');
        if (errorSlot) {
          errorSlot.textContent = '';
          errorSlot.hidden = true;
        }
        return;
      }
      if (error) {
        if (toggle) toggle.hidden = true;
        if (section) section.hidden = false;
      } else if (this._events.length === 0) {
        if (toggle) toggle.hidden = true;
        if (section) section.hidden = true;
      } else {
        const expanded = this._rawOpen;
        if (toggle) {
          toggle.hidden = false;
          toggle.textContent = t(expanded ? 'tasks.rawEventsHide' : 'tasks.rawEvents', {
            count: this._events.length,
          });
          toggle.setAttribute('aria-expanded', String(expanded));
        }
        if (section) section.hidden = !expanded;
      }
      const list = $('#task-drawer-event-list');
      if (list) {
        list.innerHTML = '';
        for (const row of mergeMessageEvents(this._events)) {
          list.append(el('li', { class: 'task-event', 'data-kind': row.kind },
            el('span', { class: 'task-event-kind' }, row.kind),
            el('span', { class: 'task-event-text' }, row.text),
            Number.isFinite(row.at) ? el('span', { class: 'task-event-time' }, fmtTime(row.at)) : null));
        }
      }
      const count = $('#task-drawer-events-count');
      if (count) count.textContent = t('tasks.eventsCount', { count: this._events.length });
      const eventsEmpty = $('#task-drawer-events-empty');
      if (eventsEmpty) eventsEmpty.hidden = !available || this._events.length > 0 || !!this._eventsError;
      const note = $('#task-drawer-events-note');
      if (note) note.hidden = !available || !(this._eventsTruncated || this._eventsDropped);
      const errorSlot = $('#task-drawer-events-error');
      if (errorSlot) {
        errorSlot.textContent = this._eventsError || '';
        errorSlot.hidden = !this._eventsError;
      }
    },

    // ---------- popovers ----------
    openPopover(name) {
      if (name !== 'tasks' && name !== 'notify') return;
      const wasOpen = this._open === name;
      this._open = wasOpen ? null : name;
      this.syncPopovers();
      if (this._open === 'tasks') this.renderTasks();
      if (this._open === 'notify') this.renderNotify();
      if (this._open && this._lastTrigger && typeof this._lastTrigger.focus === 'function') {
        const wrap = this._open === 'tasks' ? $('#task-filters') : $('#notify-filters');
        const first = wrap && wrap.children ? wrap.children[0] : null;
        if (first && typeof first.focus === 'function') first.focus();
      }
    },

    closePopover() {
      if (!this._open) return;
      this._open = null;
      this.syncPopovers();
    },

    syncPopovers() {
      const taskPop = $('#task-popover');
      const notifyPop = $('#notify-popover');
      if (taskPop) taskPop.hidden = this._open !== 'tasks';
      if (notifyPop) notifyPop.hidden = this._open !== 'notify';
      const taskBtn = $('#task-center-btn');
      if (taskBtn) taskBtn.setAttribute('aria-expanded', String(this._open === 'tasks'));
      const notifyBtn = $('#notify-btn');
      if (notifyBtn) notifyBtn.setAttribute('aria-expanded', String(this._open === 'notify'));
    },

    openApprovals() {
      this.closePopover();
      const approvals = App.approvals;
      if (!approvals || typeof approvals.render !== 'function') return;
      approvals.open = true;
      approvals.render();
    },

    // ---------- navigation ----------
    async openTask(id) {
      if (!id) return false;
      this.closePopover();
      let task = this.taskById(id);
      if (!task) {
        await this.refresh();
        task = this.taskById(id);
      }
      if (!task) return false;
      this._drawerId = id;
      this._logAtBottom = true;
      this._detailNotice = null;
      this._detailKey = '';
      this._acc = { process: false, log: false, info: false };
      this._rawOpen = false;
      this.resetEvents(id);
      const pre = $('#task-drawer-log');
      if (pre) pre.textContent = '';
      const empty = $('#task-drawer-log-empty');
      if (empty) empty.hidden = false;
      const truncated = $('#task-drawer-log-truncated');
      if (truncated) truncated.hidden = true;
      this.showLogError('');
      if (ATTENTION.has(task.status)) {
        const marker = task.finishedAt || Date.now();
        this.read()[id] = marker;
        this.persistRead();
      }
      this.render();
      await Promise.all([this.loadLog(), this.loadEvents()]);
      return true;
    },

    closeDrawer() {
      if (!this._drawerId) return;
      this._drawerId = null;
      this._detailNotice = null;
      this._detailKey = '';
      this._logAtBottom = true;
      this._acc = { process: false, log: false, info: false };
      this._rawOpen = false;
      this.resetEvents(null);
      const pre = $('#task-drawer-log');
      if (pre) pre.textContent = '';
      this.renderDrawer();
      // Return focus to the statusbar entry the drawer was opened from so the
      // keyboard never lands on a hidden region.
      const btn = $('#task-center-btn');
      if (btn && typeof btn.focus === 'function') btn.focus();
    },

    // ---------- mutation ----------
    isMissingCommand(error) {
      const code = errorCode(error);
      if (code === 'EUNSUPPORTED' || code === 'ENOSYS') return true;
      return /agent_task_delete|not found|unknown command|unsupported/i.test(errorText(error));
    },

    async cancelTask(id) {
      const task = this.taskById(id);
      if (!task || task.status !== 'running') return null;
      if (this._cancelPending.has(id)) return null;
      const api = agentsApi();
      if (!api || typeof api.cancel !== 'function') {
        this.setDetailNotice('agents.err.unavailable', null, { kind: 'error' });
        return null;
      }
      this._cancelPending.add(id);
      this.render();
      try {
        const result = await api.cancel(id);
        const taskId = result && typeof result.id === 'string' && result.id ? result.id : id;
        if (this._drawerId === id) this.setDetailNotice('tasks.cancelled', { id: taskId });
        await this.refresh();
        return result;
      } catch (error) {
        // The bridge refused: release the guard so the user can retry.
        this._cancelPending.delete(id);
        if (this._drawerId === id) {
          this.setDetailNotice('tasks.cancelError', { message: errorText(error) }, { kind: 'error' });
        }
        return null;
      } finally {
        this.render();
      }
    },

    // A second confirmation is required. Inside the open task popover it is the
    // inline block from the design; from the drawer (popover closed) the shared
    // modal asks instead, so the confirmation is never invisible.
    async deleteTask(id) {
      const task = this.taskById(id);
      if (!task) return false;
      if (!TERMINAL.has(task.status)) {
        App.toast(t('tasks.deleteRunning'), { type: 'warn', title: t('tasks.deleteTitle') });
        return false;
      }
      if (this._open === 'tasks') {
        this._confirm = { kind: 'delete', id };
        this._listKey = '';
        this.renderConfirm();
        return true;
      }
      const ok = await App.confirm({
        title: t('tasks.deleteTitle'),
        message: t('tasks.deleteConfirm', { id }) + '\n' + t('tasks.deleteBody'),
        danger: true,
        okLabel: t('tasks.confirmOk'),
      });
      if (!ok) return false;
      return this.deleteConfirmed(id);
    },

    beginClearFinished() {
      const finished = this.finishedTasks();
      if (finished.length === 0) return false;
      this._confirm = { kind: 'clear', count: finished.length };
      this._listKey = '';
      this.renderConfirm();
      return true;
    },

    cancelConfirm() {
      this._confirm = null;
      this._listKey = '';
      this.renderConfirm();
    },

    async confirm() {
      const confirm = this._confirm;
      if (!confirm) return;
      this._confirm = null;
      if (confirm.kind === 'delete') await this.deleteConfirmed(confirm.id);
      else await this.clearConfirmed();
      this._listKey = '';
      this.render();
    },

    dropLocal(id) {
      this.tasks = this.tasks.filter((task) => task.id !== id);
      this.forgetRead(id);
      this._cancelPending.delete(id);
      if (this._drawerId === id) {
        this._drawerId = null;
        this._detailNotice = null;
        this._detailKey = '';
        this.renderDrawer();
      }
    },

    async deleteConfirmed(id) {
      const api = agentsApi();
      if (!api || typeof api.deleteTask !== 'function') {
        App.toast(t('tasks.unavailable'), { type: 'error', title: t('tasks.deleteTitle') });
        return false;
      }
      const task = this.taskById(id);
      if (task && !TERMINAL.has(task.status)) return false;
      this._deleting = id;
      this.render();
      try {
        await api.deleteTask(id);
        this.dropLocal(id);
        App.toast(t('tasks.deleted', { id }), { type: 'success' });
        return true;
      } catch (error) {
        if (this.isMissingCommand(error)) {
          App.toast(t('tasks.unavailable'), { type: 'error', title: t('tasks.deleteTitle') });
        } else {
          App.toast(t('tasks.deleteError', { message: errorText(error) }), { type: 'error', title: t('tasks.deleteTitle') });
        }
        return false;
      } finally {
        this._deleting = null;
        this.render();
      }
    },

    async clearConfirmed() {
      const api = agentsApi();
      if (!api || typeof api.deleteTask !== 'function') {
        App.toast(t('tasks.unavailable'), { type: 'error', title: t('tasks.deleteTitle') });
        return false;
      }
      const finished = this.finishedTasks();
      if (finished.length === 0) return false;
      let done = 0;
      let failed = 0;
      let lastError = '';
      for (const task of finished) {
        this._deleting = task.id;
        try {
          await api.deleteTask(task.id);
          done += 1;
          this.dropLocal(task.id);
        } catch (error) {
          failed += 1;
          lastError = this.isMissingCommand(error) ? t('tasks.unavailable') : errorText(error);
        }
      }
      this._deleting = null;
      if (failed === 0) {
        App.toast(t('tasks.clearDone', { count: done }), { type: 'success' });
      } else {
        App.toast(t('tasks.clearPartial', { done, failed, message: lastError }), { type: 'error' });
      }
      return failed === 0;
    },

    // ---------- lifecycle ----------
    start() {
      if (this._started) return;
      this._started = true;
      this._timer = setInterval(() => { this.tick().catch(() => {}); }, POLL_MS);
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', () => {
          if (pollingAllowed()) this.tick().catch(() => {});
        });
      }
      this.tick().catch(() => {});
    },

    stop() {
      if (this._timer) clearInterval(this._timer);
      this._timer = null;
      this._started = false;
    },

    async tick() {
      if (!pollingAllowed()) return;
      if (this._tickInFlight) return;
      this._tickInFlight = true;
      try {
        await this.refresh();
        if (this._drawerId) {
          // The result card and process steps read events; the full log is
          // collapsed by default, so a hidden 64 KiB tail is not fetched on
          // every tick. An open log section is refreshed as before.
          const work = [this.loadEvents()];
          if (this._acc && this._acc.log) work.push(this.loadLog());
          await Promise.all(work);
        }
        // Pending approvals can change between task polls: keep the
        // notification dot and an open panel in step without a second timer.
        if (this._open === 'notify') this.renderNotify();
      } finally {
        this._tickInFlight = false;
      }
    },

    render() {
      this.renderStatusbar();
      this.renderTasks();
      this.renderNotify();
      this.renderDrawer();
      this.renderEvents();
    },

    onLocaleChanged() {
      this._listKey = '';
      this._notifyKey = '';
      this._detailKey = '';
      this._eventsKey = '';
      this.render();
      this.renderEvents();
    },

    init() {
      const taskBtn = $('#task-center-btn');
      if (taskBtn) {
        taskBtn.addEventListener('click', (event) => {
          if (event && event.stopPropagation) event.stopPropagation();
          this._lastTrigger = taskBtn;
          this.openPopover('tasks');
        });
      }
      const notifyBtn = $('#notify-btn');
      if (notifyBtn) {
        notifyBtn.addEventListener('click', (event) => {
          if (event && event.stopPropagation) event.stopPropagation();
          this._lastTrigger = notifyBtn;
          this.openPopover('notify');
        });
      }
      for (const chip of Array.from(($('#task-filters') || {}).children || [])) {
        chip.addEventListener('click', () => {
          this._filter = chip.dataset && chip.dataset.filter ? chip.dataset.filter : 'all';
          this._listKey = '';
          this.renderTasks();
        });
      }
      for (const chip of Array.from(($('#notify-filters') || {}).children || [])) {
        chip.addEventListener('click', () => {
          this._notifyFilter = chip.dataset && chip.dataset.filter ? chip.dataset.filter : 'all';
          this._notifyKey = '';
          this.renderNotify();
        });
      }
      const clear = $('#task-clear-finished');
      if (clear) clear.addEventListener('click', () => this.beginClearFinished());
      const markRead = $('#task-mark-read');
      if (markRead) markRead.addEventListener('click', () => this.markAllRead());
      const notifyRead = $('#notify-mark-read');
      if (notifyRead) notifyRead.addEventListener('click', () => this.markAllRead());
      const confirmCancel = $('#task-confirm-cancel');
      if (confirmCancel) confirmCancel.addEventListener('click', () => this.cancelConfirm());
      const confirmOk = $('#task-confirm-ok');
      if (confirmOk) confirmOk.addEventListener('click', () => { this.confirm().catch(() => {}); });
      const openTasks = $('#notify-open-tasks');
      if (openTasks) {
        openTasks.addEventListener('click', () => {
          this._open = null;
          this.openPopover('tasks');
        });
      }
      const drawerClose = $('#task-drawer-close');
      if (drawerClose) drawerClose.addEventListener('click', () => this.closeDrawer());
      const drawerScrim = $('#task-drawer-scrim');
      if (drawerScrim) drawerScrim.addEventListener('click', () => this.closeDrawer());
      const drawerCancel = $('#task-drawer-cancel');
      if (drawerCancel) drawerCancel.addEventListener('click', () => { this.cancelTask(this._drawerId).catch(() => {}); });
      const drawerDelete = $('#task-drawer-delete');
      if (drawerDelete) {
        drawerDelete.addEventListener('click', () => {
          const id = this._drawerId;
          if (!id) return;
          this.deleteTask(id);
        });
      }
      const pre = $('#task-drawer-log');
      if (pre) pre.addEventListener('scroll', () => { this._logAtBottom = this._isAtBottom(pre); });
      const stepsToggle = $('#task-drawer-steps-toggle');
      if (stepsToggle) stepsToggle.addEventListener('click', () => this.toggleAccordion('process'));
      const logToggle = $('#task-drawer-log-toggle');
      if (logToggle) logToggle.addEventListener('click', () => this.toggleAccordion('log'));
      const infoToggle = $('#task-drawer-info-toggle');
      if (infoToggle) infoToggle.addEventListener('click', () => this.toggleAccordion('info'));
      const rawToggle = $('#task-drawer-raw-toggle');
      if (rawToggle) {
        rawToggle.addEventListener('click', () => {
          this._rawOpen = !this._rawOpen;
          this.renderEvents();
        });
      }
      const viewLog = $('#task-drawer-view-log');
      if (viewLog) viewLog.addEventListener('click', () => this.viewLog());
      const copyResult = $('#task-drawer-copy');
      if (copyResult) copyResult.addEventListener('click', () => { this.copyResult().catch(() => {}); });

      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('click', (event) => {
          if (!this._open) return;
          const target = event && event.target;
          const taskPop = $('#task-popover');
          const notifyPop = $('#notify-popover');
          if (contains(taskPop, target) || contains(notifyPop, target)) return;
          if (target === $('#task-center-btn') || target === $('#notify-btn')) return;
          this.closePopover();
        });
        document.addEventListener('keydown', (event) => {
          if (!event || event.key !== 'Escape') return;
          if (this._open) {
            this.closePopover();
            if (this._lastTrigger && typeof this._lastTrigger.focus === 'function') this._lastTrigger.focus();
            return;
          }
          if (this._drawerId) this.closeDrawer();
        });
      }
      this.render();
    },
  };

  App.tasks = tasks;
  tasks.init();
})();
