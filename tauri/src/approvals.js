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
//
// M2-1a: the same bar is the global "Needs you" inbox. Besides pending
// approvals it lists agent tasks that need attention — a task whose status is
// failed, timeout, error or interrupted. Task rows are navigation only: a click
// opens the statusbar task drawer on that task. Nothing here cancels, retries or
// approves a task, and a task leaves the group as soon as its status changes.
//
// A finished task never changes status again, so opening it is also the user's
// acknowledgement: the task center's bounded read store hides it from the group
// from then on.

(function () {
  const POLL_MS = 1000;
  // A decision the bridge has not observed yet must not reappear on the next
  // poll: remember it until the bridge removes the pending file.
  const DECIDED_GRACE_MS = 10 * 60 * 1000;
  // The bridge caps its own preview, but `display` comes from a user-writable
  // file: bound what the panel lays out and say when the text was cut.
  const DISPLAY_PREVIEW_CHARS = 4000;
  // Same page size the task center asks for; the inbox reads the same list.
  const TASKS_LIMIT = 50;
  // Only finished tasks the user still has to look at belong in the inbox.
  // running, succeeded, cancelled and cancel_requested never do.
  const ATTENTION_STATUSES = new Set(['failed', 'timeout', 'error', 'interrupted']);
  const TASK_SUMMARY_CHARS = 120;
  const approvalsApi = () => (window.api && window.api.approvals) || null;
  const agentsApi = () => (window.api && window.api.agents) || null;

  // A task that needs attention never changes status again, so the inbox would
  // count it forever. The task center owns the read state (it also shows the
  // same tasks in the statusbar and the drawer), so opening a row delegates the
  // acknowledgement there rather than keeping a second store. A hidden or
  // unloaded task center means "nothing read yet" and never stops the inbox.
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

  // A task row navigates to the statusbar task drawer, which works with or
  // without a live session. The inbox itself has no navigation gate: an
  // attention task is a local record.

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

  // One line, bounded, code-point safe: a task command is summarized in the
  // inbox row, never laid out whole (the task drawer keeps the full command).
  function summarize(text, max = TASK_SUMMARY_CHARS) {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    if (characters.length <= max) return flat;
    return characters.slice(0, max).join('') + '…';
  }

  // Keep only finished tasks that need attention. The id check and the Set
  // make sure one task never appears twice even if a page hands the list over
  // twice (the inbox count must match the number of rows).
  function normalizeTasks(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const tasks = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) continue;
      const status = typeof entry.status === 'string' ? entry.status : '';
      if (!ATTENTION_STATUSES.has(status)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      tasks.push({
        id: entry.id,
        agent: typeof entry.agent === 'string' && entry.agent ? entry.agent : null,
        host: typeof entry.host === 'string' ? entry.host : '',
        hostId: typeof entry.hostId === 'string' ? entry.hostId : '',
        command: typeof entry.command === 'string' ? entry.command : '',
        status,
        startedAt: Number.isFinite(entry.startedAt) ? entry.startedAt
          : Number.isFinite(entry.started_at) ? entry.started_at : 0,
        finishedAt: Number.isFinite(entry.finishedAt) ? entry.finishedAt
          : Number.isFinite(entry.finished_at) ? entry.finished_at : null,
      });
    }
    return tasks;
  }

  // Reuse the task center's label helpers: the inbox row and the drawer it
  // opens must name the same host and status. The fallbacks keep this module
  // readable when it runs alone (test harness).
  function taskHostLabel(task) {
    if (App.tasks && typeof App.tasks.hostLabel === 'function') return App.tasks.hostLabel(task);
    return task.host || task.hostId || t('approvals.noHost');
  }

  function taskStatusText(status) {
    if (App.tasks && typeof App.tasks.statusText === 'function') return App.tasks.statusText(status);
    const key = 'agents.status.' + status;
    return typeof hasText === 'function' && hasText(key) ? t(key) : status;
  }

  const approvals = {
    items: [],
    // Attention tasks shown in the second group; refreshed with every poll.
    tasks: [],
    lastError: null,
    _tasksError: null,
    open: false,
    pendingIds: new Set(),
    rowErrors: {},
    decided: new Map(),
    timer: null,
    _started: false,
    _inFlight: false,
    _listKey: '',

    // The acknowledged tasks are the task center's read set (the same one the
    // statusbar unread dot uses). A task center that is not loaded yet means
    // "nothing read", so a row is still listed once and the click works.
    filterRead(tasks) {
      const center = App.tasks;
      if (!center || typeof center.isRead !== 'function') return tasks;
      return tasks.filter((task) => !center.isRead(task));
    },

    // An opened task is acknowledged, not decided: no approve, no cancel, no
    // retry and no status change. The task center owns the bounded store.
    markTaskRead(id) {
      if (!id) return;
      const center = App.tasks;
      if (center && typeof center.markRead === 'function') center.markRead(id);
      this.tasks = this.tasks.filter((task) => task.id !== id);
      this.render();
    },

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
      // The inbox needs the approvals API (it stays off when the bridge has
      // none); tasks are read from the task center snapshot or the agents API.
      if (!approvalsApi()) return;
      this._inFlight = true;
      try {
        await this.refresh();
      } finally {
        this._inFlight = false;
      }
    },

    // Re-read the pending directory and the attention tasks. A failure is
    // rendered inline (the bar stays visible with a Retry button) instead of
    // toasting once a second. Both reads run together so one failing store
    // never stops the other group from updating.
    async refresh() {
      const bridge = approvalsApi();
      const tasksRead = this.loadAttentionTasks();
      if (bridge && typeof bridge.list === 'function') {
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
      }
      await tasksRead;
      this.render();
    },

    // The attention group. The task center polls the same list once a second
    // for the statusbar, so its snapshot is reused instead of asking the bridge
    // a second time; before that poll lands the inbox reads the list itself.
    // Reading tasks never decides anything.
    async loadAttentionTasks() {
      const snapshot = App.tasks && typeof App.tasks.taskSnapshot === 'function'
        ? App.tasks.taskSnapshot()
        : null;
      if (Array.isArray(snapshot)) {
        this.tasks = this.filterRead(normalizeTasks(snapshot));
        this._tasksError = null;
        return;
      }
      const agents = agentsApi();
      if (!agents || typeof agents.tasks !== 'function') {
        this.tasks = [];
        this._tasksError = null;
        return;
      }
      try {
        this.tasks = this.filterRead(normalizeTasks(await agents.tasks(TASKS_LIMIT)));
        this._tasksError = null;
      } catch (error) {
        // Keep the approvals group usable: the inbox says the task list could
        // not be read instead of dropping a stale attention group.
        this.tasks = [];
        this._tasksError = errorText(error);
      }
    },

    async retry() {
      this.lastError = null;
      this._tasksError = null;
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
      const approvalsCount = this.items.length;
      const tasksCount = this.tasks.length;
      // The entry counts both groups: everything the user still has to look at.
      const count = approvalsCount + tasksCount;
      const error = this.lastError || this._tasksError;
      const visible = count > 0 || !!error;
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
        const hiddenTasks = $('#approvals-tasks');
        if (hiddenTasks) hiddenTasks.innerHTML = '';
        this._listKey = '';
        return;
      }

      bar.dataset.state = error ? 'error' : 'pending';
      const label = $('#approvals-label');
      if (label && label.textContent !== t('needsYou.title')) label.textContent = t('needsYou.title');
      const badge = $('#approvals-count');
      if (badge) {
        const text = String(count);
        if (badge.textContent !== text) badge.textContent = text;
        badge.hidden = count === 0;
      }
      const hint = $('#approvals-hint');
      if (hint) {
        const text = error
          ? t(this.lastError ? 'approvals.error' : 'needsYou.tasksError', { message: error })
          : this.summaryText(approvalsCount, tasksCount);
        // A live region must not re-announce the same sentence every second.
        if (hint.textContent !== text) hint.textContent = text;
        hint.title = text;
      }
      const retry = $('#approvals-retry');
      if (retry) retry.hidden = !error;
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
        const hiddenTasks = $('#approvals-tasks');
        if (hiddenTasks) hiddenTasks.innerHTML = '';
        this._listKey = '';
        return;
      }
      this.renderList();
    },

    // One sentence for the bar: keep the approvals wording when there is
    // nothing else, so an approvals-only inbox reads exactly as before.
    summaryText(approvalsCount, tasksCount) {
      if (approvalsCount > 0 && tasksCount > 0) {
        return t('needsYou.summary', { approvals: approvalsCount, tasks: tasksCount });
      }
      if (tasksCount > 0) return t('needsYou.tasksOnly', { count: tasksCount });
      return t('approvals.pending', { count: approvalsCount });
    },

    // The inbox is one panel with two groups. A group without rows is hidden
    // entirely (title included), and the rows carry text only — never markup.
    renderList() {
      const list = $('#approvals-list');
      if (!list) return;
      const taskList = $('#approvals-tasks');
      const key = JSON.stringify({
        items: this.items,
        tasks: this.tasks,
        errors: this.rowErrors,
        pending: [...this.pendingIds],
      });
      // The poll re-renders every second; keep the user's scroll position when
      // nothing changed by skipping the rebuild.
      if (key === this._listKey) return;
      this._listKey = key;

      const pendingGroup = $('#approvals-group-pending');
      if (pendingGroup) pendingGroup.hidden = this.items.length === 0;
      const tasksGroup = $('#approvals-group-tasks');
      if (tasksGroup) tasksGroup.hidden = this.tasks.length === 0;
      const pendingTitle = $('#approvals-group-pending-title');
      if (pendingTitle) {
        pendingTitle.textContent = t('needsYou.group.approvals', { count: this.items.length });
      }
      const tasksTitle = $('#approvals-group-tasks-title');
      if (tasksTitle) {
        tasksTitle.textContent = t('needsYou.group.tasks', { count: this.tasks.length });
      }

      list.innerHTML = '';
      for (const item of this.items) list.append(this.renderRow(item));
      if (taskList) {
        taskList.innerHTML = '';
        for (const task of this.tasks) taskList.append(this.renderTaskRow(task));
      }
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

    // A task that needs attention. The whole row is one button: a click only
    // opens the task drawer with this task selected — the inbox has no
    // cancel, retry or approve action for tasks. Every field is backend text
    // and goes in with textContent.
    renderTaskRow(task) {
      const command = summarize(task.command);
      const when = fmtTime(task.finishedAt || task.startedAt);
      const meta = [el('span', { class: 'approval-meta-item' }, t('needsYou.openHint'))];
      if (when) meta.push(el('span', { class: 'approval-meta-item' }, t('needsYou.taskTime', { time: when })));
      const open = el('button', {
        type: 'button',
        class: 'approval-task',
        title: t('needsYou.openTitle'),
        onclick: () => this.openTask(task.id),
      },
        el('div', { class: 'approval-head' },
          el('span', { class: 'approval-method' }, task.agent || t('agents.agentUnknown')),
          el('span', { class: 'approval-host' }, taskHostLabel(task)),
          el('span', { class: 'spacer' }),
          el('span', { class: 'agent-status', 'data-status': task.status }, taskStatusText(task.status))),
        el('code', { class: 'approval-command approval-task-command', title: task.command || task.id },
          command || '—'),
        el('div', { class: 'approval-meta' }, meta));
      return el('div', { class: 'approval-row approval-task-row', 'data-id': task.id, role: 'listitem' }, open);
    },

    // Navigation only: close the panel, then let the task center open the
    // drawer. The drawer is a body-level layer, so it works on the welcome page
    // too; nothing about the task is decided.
    openTask(id) {
      if (!id) return;
      this.open = false;
      this.render();
      // Acknowledged only after the task center accepted the task, so a failed
      // navigation keeps the row. Nothing about the task is decided.
      const settle = (pending) => {
        if (!pending || typeof pending.then !== 'function') {
          this.markTaskRead(id);
          return pending;
        }
        return pending.then(
          (value) => { if (value !== false) this.markTaskRead(id); return value; },
          () => { /* navigation failed: the row stays unread */ },
        );
      };
      if (App.tasks && typeof App.tasks.openTask === 'function') {
        // The promise is returned so a caller (or a test) can wait for it.
        return settle(App.tasks.openTask(id));
      }
      return settle(null);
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