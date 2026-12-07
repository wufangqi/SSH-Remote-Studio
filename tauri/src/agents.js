'use strict';
// M1b-5b: Agents page — task orchestration form, task list and log monitor.
//
// Every launch goes through the local bridge command `agent_start`; with the
// bridge policy set to ask the request waits in the approval bar (approvals.js)
// until a person decides. This page has no decision path at all: it never
// approves, never talks SSH itself, and never writes a task record.
//
// M1b-6 adds a stop button on the running task's detail: it calls
// `agent_task_cancel` and reports the bridge answer. Cancelling is not an
// approval decision either — the bridge applies the policy (read-only refuses,
// ask does not park a cancel), so this page never decides anything.
//
// M1b-7 keeps the open task across a reload: only its id is stored (never the
// prompt or any command text) under a prefixed key, and onShow restores that
// selection when the record is still in the list. A terminal task offers "run
// again", which only refills the compose form — host, agent, cwd and the
// optional adapter fields — clears the prompt and focuses it. It never starts
// a task on its own.
//
// Everything the backend returns (command, paths, error text, log tail) is
// inserted with textContent only. Polling exists only while the page is
// visible: onShow starts one interval, onHide clears it, and a hidden document
// skips the tick entirely, so nothing keeps running in the background.

(function () {
  const POLL_MS = 1000;
  const TASKS_LIMIT = 50;
  const LOG_MAX_BYTES = 65536;
  // The bridge refuses a prompt above 49152 UTF-8 bytes; counting bytes here
  // avoids a round-trip for an obviously oversized prompt.
  const PROMPT_MAX_BYTES = 49152;
  // The request line carries the JSON-escaped prompt, so quotes, backslashes
  // and control characters count double (or six times) against the bridge's
  // 64 KiB line and its 48 KiB escaped cap even when the raw text is small.
  const PROMPT_MAX_ESCAPED_BYTES = 49152;
  const AGENTS = ['pi', 'codex', 'custom'];
  const STATUSES = ['running', 'succeeded', 'failed', 'timeout', 'error', 'interrupted', 'cancelled'];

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

  // M1b-7: remember which task is open. Only the task id is stored — never the
  // prompt, the command text or any credential — so a reload or app restart can
  // restore the detail view while the prompt is entered fresh. The key is
  // prefixed to stay apart from the other pages' settings.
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

  // UTF-8 byte length without allocating a full buffer per keystroke when the
  // platform has no TextEncoder (older embedded webview).
  const utf8Length = (text) => {
    const value = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length;
    // encodeURIComponent leaves unreserved characters alone and encodes every
    // other byte as %XX, so replacing each escape with one character counts
    // exact UTF-8 bytes.
    return encodeURIComponent(value).replace(/%[0-9A-F]{2}/gi, 'x').length;
  };

  // One line, bounded, code-point safe: a surrogate pair is never split.
  const summarize = (text, max = 120) => {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const characters = Array.from(flat);
    if (characters.length <= max) return flat;
    return characters.slice(0, max).join('') + '…';
  };

  const nonEmpty = (value) => (typeof value === 'string' && value ? value : null);

  const optionLabel = (connection) => {
    const user = connection.username || '';
    const host = connection.host || '';
    const endpoint = host ? `${user ? user + '@' : ''}${host}` : (connection.name || connection.id);
    return connection.name ? `${connection.name} · ${endpoint}` : endpoint;
  };

  // A record's `host` is whatever the caller passed, and the form sends the
  // connection id, so a task started here stores `conn-…`. Resolve that id
  // against the live connection list to show the same label as the form; a
  // record whose connection is gone falls back to the text it stored.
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
      // M1b-7: optional run parameters a "run again" can put back into the
      // form. Records written before this milestone simply omit them, so each
      // stays null and the form leaves that field alone. Both the camelCase the
      // record uses and a snake_case spelling are accepted.
      model: nonEmpty(task.model),
      sandbox: nonEmpty(task.sandbox),
      shell: nonEmpty(task.shell),
      customCommand: nonEmpty(task.customCommand) || nonEmpty(task.custom_command),
      timeoutSec: Number.isInteger(task.timeoutSec) ? task.timeoutSec
        : Number.isInteger(task.timeout_sec) ? task.timeout_sec : null,
    };
  };

  const agents = {
    tasks: [],
    selectedId: null,
    _active: false,
    _timer: null,
    _tickInFlight: false,
    _starting: false,
    // M1b-6: one cancel request at a time; a second click is ignored until the
    // bridge answers, otherwise a double click would queue two cancels.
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

    // ---------- form ----------
    fillHosts() {
      const select = $('#agents-host');
      if (!select) return null;
      const connections = Array.isArray(App.state.connections) ? App.state.connections : [];
      const previous = select.value || null;
      select.innerHTML = '';
      for (const connection of connections) {
        if (!connection || !connection.id) continue;
        select.append(el('option', { value: connection.id }, optionLabel(connection)));
      }
      const ids = connections.filter((c) => c && c.id).map((c) => c.id);
      const wanted = [previous, App.state.activeId].find((id) => id && ids.includes(id));
      select.value = wanted || ids[0] || '';
      const noHost = $('#agents-no-host');
      if (noHost) noHost.hidden = ids.length > 0;
      select.disabled = ids.length === 0;
      this.syncStartState();
      return select.value || null;
    },

    renderAgentFields() {
      const agentSelect = $('#agents-agent');
      const agent = agentSelect ? agentSelect.value : 'codex';
      // codex is the only adapter that accepts a sandbox level; pi/codex both
      // run with the posix shell, so the shell picker only matters for custom.
      const sandboxField = $('#agents-sandbox-field');
      if (sandboxField) sandboxField.hidden = agent !== 'codex';
      const custom = agent === 'custom';
      const shellField = $('#agents-shell-field');
      if (shellField) shellField.hidden = !custom;
      const customField = $('#agents-custom-field');
      if (customField) customField.hidden = !custom;
    },

    updatePromptCount() {
      const prompt = $('#agents-prompt');
      const counter = $('#agents-prompt-count');
      if (!counter) return;
      const bytes = utf8Length(prompt ? prompt.value : '');
      counter.textContent = t('agents.bytes', { bytes, max: PROMPT_MAX_BYTES });
      counter.classList.toggle('warn', bytes > PROMPT_MAX_BYTES);
      if (prompt) prompt.setAttribute('aria-invalid', bytes > PROMPT_MAX_BYTES ? 'true' : 'false');
    },

    hasHosts() {
      return Array.isArray(App.state.connections) && App.state.connections.some((c) => c && c.id);
    },

    syncStartState() {
      const button = $('#agents-start');
      if (!button) return;
      button.disabled = this._starting || !this.hasHosts();
      button.setAttribute('aria-busy', this._starting ? 'true' : 'false');
    },

    setBusy(busy) {
      this._starting = !!busy;
      const label = $('#agents-start-label');
      if (label) label.textContent = busy ? t('agents.starting') : t('agents.start');
      const form = $('#agents-form');
      if (form) form.setAttribute('aria-busy', busy ? 'true' : 'false');
      this.syncStartState();
    },

    showError(message) {
      const slot = $('#agents-form-error');
      if (!slot) return;
      slot.textContent = message || '';
      slot.hidden = !message;
    },

    clearForm() {
      const setValue = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      setValue('agents-prompt', '');
      setValue('agents-cwd', '');
      setValue('agents-model', '');
      setValue('agents-timeout', '300');
      setValue('agents-custom-command', '');
      this.showError('');
      const status = $('#agents-form-status');
      if (status) status.textContent = '';
      this.updatePromptCount();
      const prompt = $('#agents-prompt');
      if (prompt && typeof prompt.focus === 'function') prompt.focus();
    },

    // ---------- selection persistence (M1b-7) ----------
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

    // Put a finished record back into the compose form. The prompt is always
    // cleared and focused: "run again" only re-arms the form, so the user
    // reviews the old run and writes the next prompt themselves.
    prefillForm(task) {
      if (!task) return null;
      const setValue = (id, value) => {
        const node = $('#' + id);
        if (node) node.value = value;
      };
      const hostSelect = $('#agents-host');
      if (hostSelect) {
        // `children` is an HTMLCollection in a real WebView, not an Array: it
        // has no `.map`, so copy it before looking at the option values.
        const options = Array.from(hostSelect.children || [], (option) => option && option.value)
          .filter(Boolean);
        // The form sends the connection id; an older record may only carry the
        // text it stored. Keep the current host if neither resolves.
        const wanted = [task.hostId, task.host].find((id) => id && options.includes(id));
        if (wanted) hostSelect.value = wanted;
        // The recorded host was deleted: leave the form without a host instead
        // of silently arming whichever server happens to be selected. Starting
        // then fails validation until the user picks one deliberately.
        else if (task.hostId || task.host) hostSelect.value = '';
      }
      const agentSelect = $('#agents-agent');
      if (agentSelect && AGENTS.includes(task.agent)) agentSelect.value = task.agent;
      // Re-show the fields the chosen adapter owns before filling them.
      this.renderAgentFields();
      setValue('agents-cwd', task.cwd || '');
      // Optional fields are only touched when the record carries them; an old
      // record must never blank whatever the user already typed.
      if (task.model) setValue('agents-model', task.model);
      if (task.sandbox === 'workspace-write' || task.sandbox === 'read-only') {
        setValue('agents-sandbox', task.sandbox);
      }
      if (task.customCommand) setValue('agents-custom-command', task.customCommand);
      if (task.shell === 'posix' || task.shell === 'cmd' || task.shell === 'powershell') {
        setValue('agents-shell', task.shell);
      }
      if (Number.isInteger(task.timeoutSec) && task.timeoutSec >= 0) {
        setValue('agents-timeout', String(task.timeoutSec));
      }
      // A prompt is never carried over, and nothing is started here.
      setValue('agents-prompt', '');
      this.showError('');
      const status = $('#agents-form-status');
      if (status) status.textContent = '';
      this.updatePromptCount();
      const prompt = $('#agents-prompt');
      if (prompt && typeof prompt.focus === 'function') prompt.focus();
      return task;
    },

    rerunTask() {
      const task = this.tasks.find((entry) => entry.id === this.selectedId);
      // A task that can still be stopped is not finished; only terminal records
      // (including succeeded) can be re-armed.
      if (!task || task.status === 'running' || task.status === 'cancel_requested') return null;
      return this.prefillForm(task);
    },

    // Build the backend request, or the first human-readable problem. The
    // prompt is sent exactly as typed (never trimmed); optional empty fields
    // are omitted instead of being sent as empty strings.
    validate() {
      // Keep the visible byte counter/aria state in step even when the value
      // was set programmatically (paste, restore, tests).
      this.updatePromptCount();
      const host = $('#agents-host') ? $('#agents-host').value : '';
      if (!host) return { error: t('agents.err.host') };
      const prompt = $('#agents-prompt') ? $('#agents-prompt').value : '';
      if (!String(prompt).trim()) return { error: t('agents.err.prompt') };
      const bytes = utf8Length(prompt);
      if (bytes > PROMPT_MAX_BYTES) {
        return { error: t('agents.err.promptBytes', { bytes, max: PROMPT_MAX_BYTES }) };
      }
      // The bridge bounds the escaped form too (the request line is JSON), so
      // a prompt of quotes can pass the raw check and still close the request
      // line. Refuse it here instead of after an approval wait.
      const escaped = JSON.stringify(String(prompt)).length - 2;
      if (escaped > PROMPT_MAX_ESCAPED_BYTES) {
        return { error: t('agents.err.promptEscaped', { bytes: escaped, max: PROMPT_MAX_ESCAPED_BYTES }) };
      }
      const agent = $('#agents-agent') ? $('#agents-agent').value : '';
      if (!AGENTS.includes(agent)) return { error: t('agents.err.agent') };

      const rawTimeout = String($('#agents-timeout') ? $('#agents-timeout').value : '').trim();
      let timeoutSec = null;
      if (rawTimeout !== '') {
        // The backend takes a u64; 0 explicitly means "no limit". Only whole,
        // non-negative seconds within the safe-integer range are meaningful.
        if (!/^\d+$/.test(rawTimeout)) return { error: t('agents.err.timeout') };
        const parsed = Number(rawTimeout);
        if (!Number.isSafeInteger(parsed)) return { error: t('agents.err.timeout') };
        timeoutSec = parsed;
      }

      const customCommand = String($('#agents-custom-command') ? $('#agents-custom-command').value : '').trim();
      if (agent === 'custom' && !customCommand) return { error: t('agents.err.custom') };

      const request = { host, agent, prompt };
      const cwd = String($('#agents-cwd') ? $('#agents-cwd').value : '').trim();
      if (cwd) request.cwd = cwd;
      const model = String($('#agents-model') ? $('#agents-model').value : '').trim();
      if (model) request.model = model;
      if (agent === 'codex') {
        request.sandbox = ($('#agents-sandbox') && $('#agents-sandbox').value) || 'workspace-write';
      }
      if (agent === 'custom') {
        request.shell = ($('#agents-shell') && $('#agents-shell').value) || 'posix';
        request.customCommand = customCommand;
      }
      if (timeoutSec !== null) request.timeoutSec = timeoutSec;
      return { request };
    },

    async start() {
      if (this._starting) return null;
      const status = $('#agents-form-status');
      if (status) status.textContent = '';
      this.showError('');
      const checked = this.validate();
      if (checked.error) {
        this.showError(checked.error);
        return null;
      }
      const api = agentsApi();
      if (!api || typeof api.start !== 'function') {
        this.showError(t('agents.err.unavailable'));
        return null;
      }
      this.setBusy(true);
      try {
        const record = await api.start(checked.request);
        const id = record && typeof record.id === 'string' ? record.id : null;
        if (status) status.textContent = t('agents.created', { id: id || '—' });
        // The task may already have failed; the list refresh shows its state.
        await this.refreshTasks();
        if (id) {
          // A just-started task belongs at the top even if the list call raced
          // the backend write or the row did not make the 50-task window.
          if (!this.tasks.some((entry) => entry.id === id)) {
            const normalized = normalizeTask(record);
            if (normalized) {
              this.tasks = [normalized, ...this.tasks];
              this._listKey = '';
              this.renderTasks();
            }
          }
          await this.selectTask(id);
        }
        return record;
      } catch (error) {
        this.showError(t('agents.errorPrefix', { message: errorText(error) }));
        return null;
      } finally {
        this.setBusy(false);
      }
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
      const rerun = $('#agents-rerun');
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
        if (rerun) {
          rerun.hidden = true;
          rerun.disabled = false;
          rerun.textContent = t('agents.rerun');
        }
        const meta = $('#agents-detail-meta');
        if (meta) meta.innerHTML = '';
        return;
      }
      detail.hidden = false;
      if (rerun) {
        // Only a terminal record can be re-armed. A running task (and a cancel
        // that is still in flight) shows Stop instead.
        const terminal = task.status !== 'running' && task.status !== 'cancel_requested';
        rerun.hidden = !terminal;
        rerun.disabled = !terminal;
        const rerunLabel = t('agents.rerun');
        if (rerun.textContent !== rerunLabel) rerun.textContent = rerunLabel;
      }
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
      } catch { /* keep the host list already in state */ }
      this.fillHosts();
      this.renderAgentFields();
      this.updatePromptCount();
      // A reload/restart has no in-memory selection; reopen the stored task
      // before the list refresh validates it and clears it when it is gone.
      this.restoreSelection();
      await this.refreshTasks();
      // Only follow a task that is actually in the list: a stale or failed
      // refresh must not read a log the detail view cannot show.
      if (this.selectedId && this.tasks.some((task) => task.id === this.selectedId)) {
        await this.loadLog();
      }
      // onHide may have run while the host/list refresh was in flight; never
      // leave an interval behind for a page that is already gone.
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
      this.fillHosts();
      this.renderAgentFields();
      this.updatePromptCount();
      this.renderTasks();
      this.renderDetail();
      if (this._starting) this.setBusy(true);
    },

    init() {
      const form = $('#agents-form');
      if (!form) return;
      form.addEventListener('submit', (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        this.start();
      });
      const agentSelect = $('#agents-agent');
      if (agentSelect) agentSelect.addEventListener('change', () => this.renderAgentFields());
      const prompt = $('#agents-prompt');
      if (prompt) prompt.addEventListener('input', () => this.updatePromptCount());
      const clear = $('#agents-clear');
      if (clear) clear.addEventListener('click', () => this.clearForm());
      const refresh = $('#agents-refresh');
      if (refresh) {
        refresh.addEventListener('click', () => {
          this.refreshTasks()
            .then(() => { if (this.selectedId) return this.loadLog(); })
            .catch(() => {});
        });
      }
      const newConn = $('#agents-new-conn');
      if (newConn) {
        newConn.addEventListener('click', () => {
          if (App.connections && typeof App.connections.openForm === 'function') {
            App.connections.openForm();
          }
        });
      }
      const log = $('#agents-log');
      if (log) log.addEventListener('scroll', () => { this._logAtBottom = this._isAtBottom(log); });
      const stop = $('#agents-stop');
      if (stop) stop.addEventListener('click', () => this.stopTask());
      const rerun = $('#agents-rerun');
      if (rerun) rerun.addEventListener('click', () => this.rerunTask());
      document.addEventListener('visibilitychange', () => {
        if (this._active && pageVisible()) this.tick().catch(() => {});
      });
      this.renderAgentFields();
      this.updatePromptCount();
      this.fillHosts();
    },
  };

  App.agents = agents;
  agents.init();
})();