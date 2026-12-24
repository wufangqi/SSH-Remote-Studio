'use strict';
// Connection sidebar + connection editor + connect/disconnect orchestration.
App.connections = {
  // Session ids with a manual reconnect in flight. The backend reports only
  // connected/disconnected, so the renderer has to remember the attempts it
  // started itself until the bridge answers.
  pending: new Set(),

  notifyAiContext(reason) {
    if (App.ai && typeof App.ai.refreshContext === 'function') {
      try { Promise.resolve(App.ai.refreshContext({ reason })).catch(() => {}); } catch { /* AI drawer not ready */ }
    }
  },

  async refresh() {
    App.state.connections = await window.api.connections.list();
    this.render();
  },

  // Rail avatar helpers. The backend profile has no colour/avatar field, so a
  // stable per-id palette index and the first letter of the display name are
  // derived locally (no schema change).
  tone(id) {
    let hash = 0;
    for (const ch of String(id || '')) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return hash % 6;
  },

  initial(c) {
    const source = String((c && (c.name || c.username || c.host)) || '?').trim();
    const first = Array.from(source)[0];
    return first ? first.toUpperCase() : '?';
  },

  // The backend owns the actual shell; the renderer only labels it.
  localShell() {
    const platform = (App.state.appInfo && App.state.appInfo.platform) || '';
    const windows = platform
      ? /^win/i.test(platform)
      : (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent || ''));
    return t(windows ? 'local.shell.powershell' : 'local.shell.unix');
  },

  async confirmDiscard() {
    const f = App.state.openFile;
    if (!f || !f.dirty) return true;
    return App.confirm({ title: t('discard.title'), message: t('discard.msg'), danger: true, okLabel: t('discard.ok') });
  },

  // Live state of the local tab set (not just "a tab exists"): a shell that
  // exited or failed must not leave a green dot behind.
  localStateClass() {
    const host = App.terminal && App.terminal.hosts ? App.terminal.hosts.get('local') : null;
    const panes = host && App.terminal.panes
      ? host.ids.map((id) => App.terminal.panes.get(id)).filter(Boolean)
      : [];
    const states = panes.map((pane) => pane.status);
    if (states.includes('ready')) return 'connected';
    if (states.includes('opening')) return 'connecting';
    if (states.includes('error')) return 'error';
    return '';
  },

  // Fixed local entry above the connection list. Badge mirrors the tab count;
  // the dot mirrors the live pane state. The entry is active only while the
  // local view owns the workspace (activeId stays null in that state).
  updateLocalEntry() {
    const entry = $('#local-term-entry');
    if (!entry) return;
    const host = App.terminal && App.terminal.hosts ? App.terminal.hosts.get('local') : null;
    const count = host ? host.ids.length : 0;
    const shell = this.localShell();
    const stateClass = this.localStateClass();
    const sub = $('#local-sub');
    if (sub) sub.textContent = t('local.entry.sub', { shell });
    const badge = $('#local-tab-count');
    if (badge) {
      badge.hidden = count === 0;
      badge.textContent = String(count);
    }
    const dot = $('#local-state-dot');
    if (dot) dot.className = 'dot' + (stateClass ? ' ' + stateClass : '');
    if (App.state.localActive) {
      const stateDot = $('#conn-state');
      if (stateDot) {
        const state = stateClass === 'ready' ? 'connected' : stateClass;
        stateDot.className = 'state-dot' + (state === 'connected' || state === 'connecting' ? ' ' + state : '');
      }
    }
    entry.title = t('local.entry.title');
    entry.setAttribute('aria-label', t('local.entry.aria', { shell, count }));
  },

  // Single place for the workspace chrome that differs between SSH and local.
  renderLocalChrome() {
    const local = !!App.state.localActive;
    const ws = $('#workspace');
    if (ws) ws.classList.toggle('local', local);
    const entry = $('#local-term-entry');
    if (entry) {
      entry.classList.toggle('active', local);
      entry.setAttribute('aria-current', local ? 'true' : 'false');
    }
    const btnLabel = $('#btn-disconnect-label');
    const btnIcon = $('#btn-disconnect-icon');
    if (btnIcon) btnIcon.setAttribute('href', local ? '#i-x' : '#i-power');
    if (local) {
      const label = $('#conn-label');
      if (label) label.textContent = t('local.label', { shell: this.localShell() });
      if (btnLabel) btnLabel.textContent = t('local.close');
    } else if (btnLabel) {
      btnLabel.textContent = t('workspace.disconnect');
    }
    this.updateLocalEntry();
  },

  async activateLocal({ force = false } = {}) {
    if (App.state.localActive && !$('#workspace').hidden && !force) {
      if (App.terminal) App.terminal.onConnection('local');
      return true;
    }
    if (!(await this.confirmDiscard())) return false;
    if (App.files && App.files.closeEditor) App.files.closeEditor();
    App.state.selected = null;
    App.state.selectedEntry = null;
    App.state.localActive = true;
    App.state.activeId = null;
    this.notifyAiContext('activateLocal');
    $('#welcome').hidden = true;
    $('#workspace').hidden = false;
    if (App.switchTab) App.switchTab('terminal');
    if (App.renderReconnect) App.renderReconnect();
    this.render();
    App.setStatus(t('local.status.ready'));
    if (App.setStatusRight) App.setStatusRight('');
    if (App.terminal) App.terminal.onConnection('local');
    this.render();
    if (App.transfer && App.transfer.onWorkspaceChanged) App.transfer.onWorkspaceChanged();
    return true;
  },

  // Close every local tab and return to the welcome page. SSH sessions stay
  // untouched (the backend keeps their panes while the local view runs).
  async closeLocal() {
    if (!App.state.localActive) return;
    if (!(await this.confirmDiscard())) return;
    App.state.localActive = false;
    this.notifyAiContext('closeLocal');
    if (App.terminal) App.terminal.closeAllLocal();
    $('#workspace').hidden = true;
    $('#welcome').hidden = false;
    if (App.files) {
      if (App.files.resetTargetView) {
        // Increments the target generation so pending prompts/pickers from
        // this local session cannot resume after reopening it.
        App.files.resetTargetView();
      } else {
        App.files.closeEditor();
        App.files._treeTargetId = null;
        App.state.cwd = null;
        App.state.selected = null;
        App.state.selectedEntry = null;
      }
    }
    if (App.renderReconnect) App.renderReconnect();
    App.setStatus(t('status.ready'));
    if (App.setStatusRight) App.setStatusRight('');
    this.render();
  },

  render() {
    this.renderLocalChrome();
    const list = $('#conn-list');
    list.innerHTML = '';
    if (!App.state.connections.length) {
      list.append(el('li', { class: 'sidebar-empty' }, t('sidebar.empty')));
      return;
    }
    const counts = (App.monitor && App.monitor.counts) || {};
    for (const c of App.state.connections) {
      const session = App.state.sessions[c.id] || {};
      const st = session.state || 'disconnected';
      const reconnecting = session.reconnect && ['waiting', 'connecting'].includes(session.reconnect.state);
      const dotClass = st === 'connected' ? 'connected' : st === 'connecting' || reconnecting ? 'connecting' : st === 'error' ? 'error' : '';
      const nFwd = counts[c.id] || 0;
      const name = c.name || `${c.username}@${c.host}`;
      const endpoint = `${c.username}@${c.host}:${c.port}`;
      const item = el('li', {
        class: 'conn-item' + (App.state.activeId === c.id ? ' active' : ''),
        'data-conn-id': c.id,
        title: `${name} · ${endpoint}`,
        'aria-label': `${name}, ${endpoint}`,
        tabindex: '0',
        onclick: () => this.onItemClick(c.id),
        onkeydown: (e) => {
          // Only the row itself activates; keys bubbling from the edit/delete
          // buttons must not connect or switch the host.
          if (e.target !== item) return;
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          this.onItemClick(c.id);
        },
      },
        el('span', { class: 'conn-avatar tone-' + this.tone(c.id), 'aria-hidden': 'true' }, this.initial(c)),
        el('span', { class: 'dot ' + dotClass }),
        el('div', { class: 'conn-meta' },
          el('div', { class: 'conn-name' }, c.name || `${c.username}@${c.host}`),
          el('div', { class: 'conn-sub' },
            `${c.username}@${c.host}:${c.port}`,
            Array.isArray(c.jump) && c.jump.length
              ? ` · ${t('conn.via', { host: c.jump.map((hop) => hop.host).join(' → ') })}`
              : '')),
        nFwd > 0 ? el('span', { class: 'conn-fwd-chip', title: `${nFwd} ${t('mini.forwards')}` }, `${nFwd}`, el('span', { class: 'conn-fwd-arrow' }, ' ⇄')) : null,
        el('div', { class: 'conn-actions' },
          el('button', { class: 'icon-btn', title: t('sidebar.edit'), onclick: (e) => { e.stopPropagation(); this.openForm(c); } }, icon('edit')),
          el('button', { class: 'icon-btn danger', title: t('sidebar.delete'), onclick: (e) => { e.stopPropagation(); this.remove(c.id); } }, icon('trash'))));
      list.append(item);
    }
    if (App.files && App.files.renderRecent) App.files.renderRecent();
  },

  async onItemClick(id) {
    const st = App.state.sessions[id] && App.state.sessions[id].state;
    // Only a live session that is already on screen is a no-op. A session the
    // server dropped (or a failed attempt) still points at the same activeId,
    // so it must be rebuilt instead of being treated as "already open".
    if (id === App.state.activeId && !$('#workspace').hidden && st === 'connected') return;
    if (st === 'connected' || st === 'connecting') await this.setActive(id);
    else await this.connect(id, { force: true });
  },

  setState(id, state) {
    App.state.sessions[id] = { ...(App.state.sessions[id] || {}), state };
    this.render();
    if (App.state.activeId === id) {
      const session = App.state.sessions[id];
      const reconnecting = session.reconnect && ['waiting', 'connecting'].includes(session.reconnect.state);
      const dot = $('#conn-state');
      dot.className = 'state-dot ' + (state === 'connected' ? 'connected' : state === 'connecting' || reconnecting ? 'connecting' : '');
    }
    if (App.renderReconnect) App.renderReconnect();
    if (App.ui.mini && App.mini) App.mini.render();
    if (App.transfer && App.transfer.onSessionState) App.transfer.onSessionState(id, state);
  },

  setReconnect(id, reconnect) {
    // `null` clears a stale automatic-retry record (for example after a
    // successful manual retry on a connection that had failed before).
    const next = reconnect && reconnect.state ? reconnect : null;
    App.state.sessions[id] = { ...(App.state.sessions[id] || { state: 'disconnected' }), reconnect: next };
    this.render();
    if (App.state.activeId === id) {
      const session = App.state.sessions[id];
      const reconnecting = !!(next && ['waiting', 'connecting'].includes(next.state));
      $('#conn-state').className = 'state-dot ' + (session.state === 'connected' ? 'connected'
        : session.state === 'connecting' || reconnecting ? 'connecting' : '');
    }
    if (App.renderReconnect) App.renderReconnect();
    if (App.ui.mini && App.mini) App.mini.render();
  },

  // Activate a session AND switch the whole workspace (file tree, editor,
  // forwards panel) to it. Guards against losing unsaved editor changes.
  async setActive(id, { force = false, background = false } = {}) {
    // Startup restore must never steal the workspace from a local shell the
    // user opened while the SSH session was still connecting.
    if (background && App.state.localActive) return;
    if (App.state.activeId === id && !App.state.localActive && !$('#workspace').hidden && !force) {
      this.render();
      return;
    }
    if (!(await this.confirmDiscard())) return;
    if (background && App.state.localActive) return;
    // An SSH host owns the workspace again: local panes stay alive in the
    // background, only the chrome/tabs switch back.
    App.state.localActive = false;
    const ws = $('#workspace');
    if (ws) ws.classList.remove('local');
    App.state.activeId = id;
    this.notifyAiContext('setActive');
    const c = App.state.connections.find((x) => x.id === id);
    $('#welcome').hidden = true;
    $('#workspace').hidden = false;
    // Terminal is the primary pane: activating a host lands there so the first
    // terminal is created for it. Explicit switchTab('files') callers (link
    // navigation, tree) are unaffected.
    if (App.switchTab) App.switchTab('terminal');
    $('#conn-label').textContent = c ? `${c.username}@${c.host}:${c.port}` : id;
    const st = (App.state.sessions[id] && App.state.sessions[id].state) || 'connected';
    $('#conn-state').className = 'state-dot ' + (st === 'connected' ? 'connected' : '');
    this.render();
    if (st === 'connected') {
      try { await App.files.init(id); } catch (e) { App.toast(App.errMsg(e), { type: 'error', title: t('files.listFailed') }); }
      await App.ports.refresh(id);
      if (App.state.activeId === id && !App.state.localActive) this.notifyAiContext('setActive:loaded');
    }
    App.syncRestoreForwards();
    if (App.renderReconnect) App.renderReconnect();
    // Each host keeps its own terminal pane; only the terminal tab actually
    // creates/opens it (a hidden xterm cannot be measured). The async tail may
    // finish after the user switched to local, so re-check ownership.
    if (App.state.activeId === id && !App.state.localActive && App.terminal) {
      App.terminal.onConnection(id);
    }
    if (App.transfer && App.transfer.onWorkspaceChanged) App.transfer.onWorkspaceChanged();
  },

  async connect(id, { force = false } = {}) {
    if (force) {
      // "Save & connect" must authenticate with the freshly saved profile. An
      // active handle would short-circuit the backend, so tear it down first;
      // a missing session (already closed) is fine to ignore. Either way the
      // old terminal panes must be retired (P5).
      try {
        await window.api.session.disconnect(id);
      } catch (e) {
        if (App.errCode(e) !== 'not_found') {
          this.setState(id, 'error');
          App.setStatus(t('status.connectFailed'));
          App.toast(App.errMsg(e), { type: 'error', title: t('status.connectFailed'), timeout: 7000 });
          return;
        }
      }
      if (App.terminal) App.terminal.drop(id);
      this.setState(id, 'disconnected');
    }
    this.setState(id, 'connecting');
    App.setStatus(t('status.connecting'));
    try {
      await window.api.session.connect(id);
      this.setState(id, 'connected');
      // Explicitly rebuild the per-host tab set before the workspace switches,
      // so a forced reconnect restores the same terminal count.
      if (App.terminal) App.terminal.onSessionReady(id);
      // Force a workspace refresh: reconnecting the already-active session
      // must still reload its saved forwards and file tree.
      await this.setActive(id, { force: true });
      App.setStatus(t('status.connected'));
      App.toast(t('toast.connectOk'), { type: 'success', title: 'SSH' });
    } catch (e) {
      this.setState(id, 'error');
      App.setStatus(t('status.connectFailed'));
      const errMsg = String(App.errFrom(e).message || '');
      const conn = App.state.connections.find((c) => c.id === id);
      if (App.errCode(e) === 'host_key' && /changed|mismatch/i.test(errMsg) && conn && window.api.hostkey) {
        await this.promptHostkeyReset({ id, host: conn.host, port: Number(conn.port) || 22 });
        return;
      }
      App.toast(App.errMsg(e), { type: 'error', title: t('status.connectFailed'), timeout: 7000 });
    }
  },

  async promptHostkeyReset({ id, host, port }) {
    const label = `${host}:${port}`;
    const ok = await App.confirm({
      title: t('hostkey.reset.title'),
      message: t('hostkey.reset.msg', { host: label }),
      danger: true,
      okLabel: t('hostkey.reset.ok'),
    });
    if (!ok) return false;
    try {
      await window.api.hostkey.reset(host, Number(port) || 22);
      App.toast(t('hostkey.reset.done', { host: label }), { type: 'info', title: t('hostkey.reset.title') });
      if (id) await this.connect(id);
      return true;
    } catch (err) {
      App.toast(App.errMsg(err), { type: 'error', title: t('hostkey.reset.title'), timeout: 7000 });
      return false;
    }
  },

  async disconnect(id) {
    try {
      await window.api.session.disconnect(id);
    } catch (e) {
      // A session already reaped by the status poll is effectively disconnected:
      // still drop the terminal panes and leave the workspace.
      if (App.errCode(e) !== 'not_found') {
        App.toast(App.errMsg(e), { type: 'error' });
        return;
      }
    }
    this.setState(id, 'disconnected');
    if (App.terminal) App.terminal.drop(id);
    if (App.state.activeId === id) {
      App.state.activeId = null;
      App.state.openFile = null;
      App.state.forwards = [];
      $('#workspace').hidden = true;
      $('#welcome').hidden = false;
      if (App.syncRestoreForwards) App.syncRestoreForwards();
    }
    // A background SSH disconnect must not overwrite the local shell status.
    if (!App.state.localActive) App.setStatus(t('status.disconnected'));
    this.notifyAiContext('disconnect');
    if (App.transfer && App.transfer.onWorkspaceChanged) App.transfer.onWorkspaceChanged();
  },

  async remove(id) {
    const ok = await App.confirm({ title: t('conn.delete.title'), message: t('conn.delete.msg'), danger: true, okLabel: t('conn.delete.ok') });
    if (!ok) return;
    try {
      await window.api.connections.delete(id);
      await App.files.forgetConnection(id);
      if (App.terminal) App.terminal.forget(id);
      delete App.state.sessions[id];
      this.pending.delete(id);
      if (App.state.activeId === id) {
        App.state.activeId = null;
        $('#workspace').hidden = true;
        $('#welcome').hidden = false;
        if (App.syncRestoreForwards) App.syncRestoreForwards();
      }
      await this.refresh();
      this.notifyAiContext('remove');
      App.toast(t('toast.connDeleted'), { type: 'success' });
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('conn.delete.title') });
    }
  },

  async importFromSshConfig() {
    let res;
    try {
      res = await window.api.sshconfig.preview();
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('sshconfig.title') });
      return;
    }
    if (!res || !res.exists) {
      App.toast(t('sshconfig.missing', { path: res ? res.path : '~/.ssh/config' }), { type: 'warn', title: t('sshconfig.title') });
      return;
    }
    if (!res.hosts.length) {
      App.toast(t('sshconfig.empty'), { type: 'warn', title: t('sshconfig.title') });
      return;
    }

    const selected = new Set();
    const rows = [];
    const list = el('div', { class: 'sshconfig-list' });
    for (const h of res.hosts) {
      selected.add(h.name);
      const cb = el('input', { type: 'checkbox' });
      cb.checked = true;
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(h.name);
        else selected.delete(h.name);
      });
      const meta = [`${h.username}@${h.host}:${h.port}`];
      if (h.hasKey) meta.push(t('sshconfig.key'));
      if (h.jump && h.jump.length) {
        meta.push(t('sshconfig.jump', { host: h.jump.map((j) => `${j.username}@${j.host}:${j.port}`).join(' → ') }));
      }
      if (h.forwards) meta.push(t('sshconfig.forwards', { n: h.forwards }));
      rows.push({ cb, name: h.name });
      list.append(el('label', { class: 'sshconfig-row' },
        cb,
        el('div', { class: 'sshconfig-meta' },
          el('div', { class: 'sshconfig-name' }, h.name),
          el('div', { class: 'sshconfig-sub' }, meta.join(' · ')))));
    }

    const selectAll = el('input', { type: 'checkbox' });
    selectAll.checked = true;
    selectAll.addEventListener('change', () => {
      for (const r of rows) {
        r.cb.checked = selectAll.checked;
        if (selectAll.checked) selected.add(r.name);
        else selected.delete(r.name);
      }
    });

    const body = el('div', {},
      el('div', { class: 'field-hint' }, t('sshconfig.hint', { path: res.path })),
      res.warnings && res.warnings.length
        ? el('div', { class: 'field-hint warn' }, res.warnings.join(' · '))
        : null,
      el('label', { class: 'check-row' }, selectAll, el('span', {}, t('sshconfig.selectAll'))),
      list);

    App.modal({
      title: t('sshconfig.title'),
      width: 620,
      body,
      buttons: [
        { label: t('cancel'), class: 'ghost', onClick: (close) => close() },
        {
          label: t('sshconfig.import'),
          class: 'primary',
          onClick: async (close) => {
            const names = [...selected];
            if (!names.length) { App.toast(t('sshconfig.none'), { type: 'warn' }); return; }
            try {
              const saved = await window.api.sshconfig.import(names);
              await this.refresh();
              close();
              App.toast(t('sshconfig.imported', { n: saved.length }), { type: 'success' });
            } catch (e) {
              App.toast(App.errMsg(e), { type: 'error', title: t('sshconfig.title') });
            }
          },
        },
      ],
    });
  },

  openForm(existing = null) {
    const isEdit = !!existing;
    const c = existing || {};
    const host = el('input', { type: 'text', value: c.host || '', placeholder: t('ph.host') });
    const port = el('input', { type: 'number', value: c.port || 22, min: '1', max: '65535' });
    const username = el('input', { type: 'text', value: c.username || '', placeholder: t('ph.username') });
    const homeDir = el('input', { type: 'text', value: c.homeDir || '', placeholder: t('ph.homeDir') });
    const name = el('input', { type: 'text', value: c.name || '', placeholder: t('ph.name') });

    // Jump chain editor. Rows are ordered outermost-first (row 1 connects
    // first), each hop owns its own credentials and a hop matches its stored
    // secrets by identity on the backend, so blank fields keep them and the
    // per-field clear checkboxes are the only way to drop one.
    const MAX_JUMPS = 4;
    const jumps = Array.isArray(c.jump) ? c.jump : [];
    const jumpRows = [];
    const jumpList = el('div', { class: 'jump-list' });
    const jumpRoute = el('div', { class: 'field-hint jump-route' });
    const addJumpBtn = el('button', {
      type: 'button', class: 'ghost jump-add', onclick: () => addJump(),
    }, t('conn.jump.add'));

    const jumpSection = el('div', { class: 'field jump-section' },
      el('label', {}, t('conn.jump')),
      el('div', { class: 'field-hint' }, t('conn.jump.order')),
      jumpList,
      el('div', { class: 'jump-actions' }, addJumpBtn),
      jumpRoute);
    host.addEventListener('input', updateJumpRoute);
    port.addEventListener('input', updateJumpRoute);

    // Hop credentials are stored against (host, port, username) on the backend.
    // Editing any of them creates a new identity whose old secret is removed on
    // save, so the row must stop advertising the saved credential and ask for it
    // again instead of succeeding with a blank field.
    const jumpHostKey = (value) => {
      const trimmed = String(value == null ? '' : value).trim();
      const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']')
        ? trimmed.slice(1, -1)
        : trimmed;
      return unbracketed.toLowerCase();
    };
    const jumpIdentity = (hostValue, portValue, usernameValue) =>
      `${jumpHostKey(hostValue)}\u0000${Number(portValue) || 22}\u0000${String(usernameValue == null ? '' : usernameValue).trim().toLowerCase()}`;
    const rowIdentity = (row) => jumpIdentity(row.host.value, row.port.value, row.username.value);
    const savedRowIdentity = (row) => jumpIdentity(row.initial.host, row.initial.port, row.initial.username);

    function forgetSavedJumpSecrets(row) {
      if (row.identityChanged || rowIdentity(row) === savedRowIdentity(row)) return;
      row.identityChanged = true;
      row.hasSavedPassword = false;
      row.hasSavedPassphrase = false;
      row.hasSavedPrivateKey = false;
      row.password.placeholder = t('ph.password');
      row.passphrase.placeholder = t('ph.passphrase');
      for (const [checkbox, field, clearRow] of [
        [row.clearPwd, row.password, row.clearPwdRow],
        [row.clearPass, row.passphrase, row.clearPassRow],
        [row.clearKey, row.keyPath, row.clearKeyRow],
      ]) {
        checkbox.checked = false;
        field.disabled = false;
        if (clearRow) clearRow.hidden = true;
      }
    }

    function updateJumpRoute() {
      const parts = jumpRows.map((row) => {
        const hopHost = row.host.value.trim() || '…';
        const hopPort = String(row.port.value).trim() || '22';
        const hopUser = row.username.value.trim();
        return `${hopUser ? `${hopUser}@` : ''}${hopHost}:${hopPort}`;
      });
      parts.push(`${host.value.trim() || '…'}:${String(port.value).trim() || '22'}`);
      jumpRoute.textContent = t('conn.jump.route', { route: parts.join(' → ') });
    }

    function updateJumpActions() {
      addJumpBtn.disabled = jumpRows.length >= MAX_JUMPS;
      jumpRows.forEach((row, index) => {
        row.title.textContent = `${t('conn.jump')} ${index + 1}`;
        row.up.disabled = index === 0;
        row.down.disabled = index === jumpRows.length - 1;
      });
    }

    function placeJumpRows() {
      // append() moves an already-attached node, so replaying the array in
      // order is the reorder operation in the real DOM.
      for (const row of jumpRows) jumpList.append(row.root);
    }

    function moveJump(row, delta) {
      const index = jumpRows.indexOf(row);
      const next = index + delta;
      if (index < 0 || next < 0 || next >= jumpRows.length) return;
      [jumpRows[index], jumpRows[next]] = [jumpRows[next], jumpRows[index]];
      placeJumpRows();
      updateJumpActions();
      updateJumpRoute();
    }

    function removeJump(row) {
      const index = jumpRows.indexOf(row);
      if (index < 0) return;
      jumpRows.splice(index, 1);
      if (typeof row.root.remove === 'function') row.root.remove();
      updateJumpActions();
      updateJumpRoute();
    }

    function selectJumpAuth(row, type) {
      row.authType = type;
      for (const k of Object.keys(row.sections)) {
        row.sections[k].hidden = k !== type;
        row.radios[k].classList.toggle('checked', k === type);
      }
    }

    function addJump(initial = null) {
      // Imported chains above the cap still render (so a hop can be removed),
      // but the add button never grows one past four.
      if (!initial && jumpRows.length >= MAX_JUMPS) { errLine.textContent = t('conn.jump.max'); return; }
      const hop = initial || {};
      const row = { initial: hop, authType: ['password', 'key', 'agent'].includes(hop.authType) ? hop.authType : 'password' };
      row.identityChanged = false;
      row.hasSavedPassword = !!hop.has_password;
      row.hasSavedPassphrase = !!hop.has_passphrase;
      row.hasSavedPrivateKey = !!hop.has_private_key;
      row.host = el('input', { type: 'text', class: 'jump-host', value: hop.host || '', placeholder: t('ph.host') });
      row.port = el('input', { type: 'number', class: 'jump-port', value: String(hop.port || 22), min: '1', max: '65535' });
      row.username = el('input', { type: 'text', class: 'jump-username', value: hop.username || '', placeholder: t('ph.username') });
      row.password = el('input', {
        type: 'password', class: 'jump-password', value: '',
        placeholder: hop.has_password ? t('ph.password.saved') : t('ph.password'),
      });
      row.keyPath = el('input', { type: 'text', class: 'jump-keypath', value: hop.privateKeyPath || '', placeholder: t('ph.keyPath') });
      row.passphrase = el('input', {
        type: 'password', class: 'jump-passphrase', value: '',
        placeholder: hop.has_passphrase ? t('ph.passphrase.saved') : t('ph.passphrase'),
      });
      row.clearPwd = el('input', { type: 'checkbox', class: 'jump-clear-password' });
      row.clearPass = el('input', { type: 'checkbox', class: 'jump-clear-passphrase' });
      row.clearKey = el('input', { type: 'checkbox', class: 'jump-clear-key' });
      row.clearPwd.addEventListener('change', () => {
        row.password.disabled = row.clearPwd.checked;
        if (row.clearPwd.checked) row.password.value = '';
      });
      row.clearPass.addEventListener('change', () => {
        row.passphrase.disabled = row.clearPass.checked;
        if (row.clearPass.checked) row.passphrase.value = '';
      });
      row.clearKey.addEventListener('change', () => {
        row.keyPath.disabled = row.clearKey.checked;
      });
      row.error = el('div', { class: 'form-error jump-error' });
      row.setError = (message) => { row.error.textContent = message || ''; };

      const title = el('span', { class: 'jump-row-title' });
      row.title = title;
      row.up = el('button', {
        type: 'button', class: 'icon-btn jump-up', title: t('conn.jump.up'), onclick: () => moveJump(row, -1),
      }, '↑');
      row.down = el('button', {
        type: 'button', class: 'icon-btn jump-down', title: t('conn.jump.down'), onclick: () => moveJump(row, 1),
      }, '↓');
      const removeBtn = el('button', {
        type: 'button', class: 'icon-btn danger jump-remove', title: t('conn.jump.remove'), onclick: () => removeJump(row),
      }, icon('trash'));
      const head = el('div', { class: 'jump-row-head' },
        title,
        el('div', { class: 'jump-row-actions' }, row.up, row.down, removeBtn));

      row.clearPwdRow = hop.has_password
        ? el('label', { class: 'check-row' }, row.clearPwd, el('span', {}, t('conn.clearPassword')))
        : null;
      row.clearPassRow = hop.has_passphrase
        ? el('label', { class: 'check-row' }, row.clearPass, el('span', {}, t('conn.clearPassphrase')))
        : null;
      row.clearKeyRow = hop.has_private_key
        ? el('label', { class: 'check-row' }, row.clearKey, el('span', {}, t('conn.clearPrivateKey')))
        : null;
      const passwordSection = el('div', { class: 'field' },
        el('label', {}, t('conn.jump.password')),
        row.password,
        row.clearPwdRow);
      const keySection = el('div', {},
        el('div', { class: 'field' }, el('label', {}, t('conn.jump.keyPath')), row.keyPath),
        el('div', { class: 'field' },
          el('label', {}, t('conn.jump.passphrase')),
          row.passphrase,
          row.clearPassRow),
        row.clearKeyRow);
      const agentSection = el('div', { class: 'field-hint', style: 'margin-bottom:9px' }, t('agent.hint'));
      row.sections = { password: passwordSection, key: keySection, agent: agentSection };
      row.radios = {};
      const radioRow = el('div', { class: 'radio-row' });
      const authLabels = { password: t('auth.password'), key: t('auth.key'), agent: t('conn.jump.agent') };
      for (const k of ['password', 'key', 'agent']) {
        const label = el('label', { class: `jump-auth jump-auth-${k}` }, authLabels[k]);
        label.addEventListener('click', () => selectJumpAuth(row, k));
        row.radios[k] = label;
        radioRow.append(label);
      }

      const body = el('div', {},
        el('div', { class: 'field-row' },
          el('div', { class: 'field', style: 'flex:2' }, el('label', {}, t('conn.jump.host')), row.host),
          el('div', { class: 'field' }, el('label', {}, t('conn.jump.port')), row.port)),
        el('div', { class: 'field' }, el('label', {}, t('conn.jump.username')), row.username),
        el('div', { class: 'field' }, el('label', {}, t('conn.jump.auth')), radioRow),
        passwordSection, keySection, agentSection,
        row.error);
      row.root = el('div', { class: 'jump-row' }, head, body);

      row.host.addEventListener('input', () => { forgetSavedJumpSecrets(row); updateJumpRoute(); });
      row.port.addEventListener('input', () => { forgetSavedJumpSecrets(row); updateJumpRoute(); });
      row.username.addEventListener('input', () => { forgetSavedJumpSecrets(row); updateJumpRoute(); });
      selectJumpAuth(row, row.authType);
      jumpRows.push(row);
      jumpList.append(row.root);
      updateJumpActions();
      updateJumpRoute();
    }

    const authType = c.authType || 'password';
    const password = el('input', { type: 'password', value: '', placeholder: c.has_password ? t('ph.password.saved') : t('ph.password') });
    const keyPath = el('input', { type: 'text', value: c.privateKeyPath || '', placeholder: t('ph.keyPath') });
    const keyContent = el('textarea', { class: 'mono', rows: '4', placeholder: t('ph.keyContent'), spellcheck: 'false' });
    const keyFile = el('input', { type: 'file', hidden: true });
    // Browsing may only load the key *content*. Persisting the picked file's
    // basename as privateKeyPath would store a path that does not exist, and a
    // later unchanged save would then clear the inline key because the path
    // "changed" — leaving the profile unable to authenticate.
    const keyFileHint = el('div', { class: 'field-hint' });
    keyFile.addEventListener('change', async () => {
      const file = keyFile.files && keyFile.files[0];
      if (!file) return;
      if (file.size > 1024 * 1024) { errLine.textContent = t('err.keyTooLarge'); return; }
      try {
        keyContent.value = await file.text();
        keyFileHint.textContent = t('conn.browse.loaded', { name: file.name });
      } catch {
        keyFileHint.textContent = '';
        errLine.textContent = t('err.keyReadFailed');
      }
    });
    const browseBtn = el('button', { class: 'ghost', type: 'button', onclick: () => keyFile.click() }, t('conn.browse'));
    const clearKeyChk = el('input', { type: 'checkbox' });
    const clearKeyRow = c.has_private_key
      ? el('label', { class: 'check-row' }, clearKeyChk, el('span', {}, t('conn.clearPrivateKey')))
      : null;
    clearKeyChk.addEventListener('change', () => {
      keyContent.disabled = clearKeyChk.checked;
      keyPath.disabled = clearKeyChk.checked;
      if (clearKeyChk.checked) { keyContent.value = ''; keyPath.value = ''; keyFileHint.textContent = ''; }
    });
    const passphrase = el('input', { type: 'password', value: '', placeholder: c.has_passphrase ? t('ph.passphrase.saved') : t('ph.passphrase') });

    // A saved secret can only be removed by an explicit opt-in; leaving the
    // field blank means "keep the stored value".
    const clearPwdChk = el('input', { type: 'checkbox' });
    const clearPwdRow = c.has_password
      ? el('label', { class: 'check-row' }, clearPwdChk, el('span', {}, t('conn.clearPassword')))
      : null;
    const clearPassChk = el('input', { type: 'checkbox' });
    const clearPassRow = c.has_passphrase
      ? el('label', { class: 'check-row' }, clearPassChk, el('span', {}, t('conn.clearPassphrase')))
      : null;
    clearPwdChk.addEventListener('change', () => {
      password.disabled = clearPwdChk.checked;
      if (clearPwdChk.checked) password.value = '';
    });
    clearPassChk.addEventListener('change', () => {
      passphrase.disabled = clearPassChk.checked;
      if (clearPassChk.checked) passphrase.value = '';
    });

    const hostKeyPolicy = el('select', {},
      el('option', { value: 'tofu' }, t('hostkey.tofu')),
      el('option', { value: 'strict' }, t('hostkey.strict')),
      el('option', { value: 'accept' }, t('hostkey.accept')));
    hostKeyPolicy.value = ['tofu', 'strict', 'accept'].includes(c.hostKeyPolicy) ? c.hostKeyPolicy : 'tofu';

    const pwdSection = el('div', { class: 'field' }, el('label', {}, t('conn.password')), password, clearPwdRow);
    const keySection = el('div', {},
      el('div', { class: 'field' }, el('label', {}, t('conn.keyFile')), el('div', { class: 'input-with-btn' }, keyPath, browseBtn), keyFile, keyFileHint),
      el('div', { class: 'field' }, el('label', {}, t('conn.keyContent')), keyContent, clearKeyRow),
      el('div', { class: 'field' }, el('label', {}, t('conn.passphrase')), passphrase, clearPassRow));
    const agentSection = el('div', { class: 'field-hint', style: 'margin-bottom:12px' }, t('agent.hint'));

    const radios = {};
    const radioRow = el('div', { class: 'radio-row' });
    const sections = { password: pwdSection, key: keySection, agent: agentSection };
    const labels = { password: t('auth.password'), key: t('auth.key'), agent: t('auth.agent') };
    const selectAuth = (type) => {
      for (const k of Object.keys(sections)) {
        sections[k].hidden = k !== type;
        radios[k].classList.toggle('checked', k === type);
      }
    };
    for (const k of ['password', 'key', 'agent']) {
      const lbl = el('label', {}, labels[k]);
      radios[k] = lbl;
      lbl.addEventListener('click', () => selectAuth(k));
      radioRow.append(lbl);
    }

    const errLine = el('div', { class: 'form-error conn-form-error' });
    // Imported hops become editable rows; a profile above the cap still opens
    // (so the user can delete one) but every save is rejected until it fits.
    jumps.forEach((hop) => addJump(hop));
    updateJumpActions();
    if (jumps.length > MAX_JUMPS) errLine.textContent = t('conn.jump.max');

    const body = el('div', {},
      el('div', { class: 'field' }, el('label', {}, t('conn.name')), name),
      el('div', { class: 'field-row' },
        el('div', { class: 'field', style: 'flex:2' }, el('label', {}, t('conn.host')), host),
        el('div', { class: 'field' }, el('label', {}, t('conn.port')), port)),
      el('div', { class: 'field' }, el('label', {}, t('conn.username')), username),
      el('div', { class: 'field' }, el('label', {}, t('conn.homeDir')), homeDir,
        el('div', { class: 'field-hint' }, t('conn.homeDir.hint'))),
      jumpSection,
      el('div', { class: 'field' }, el('label', {}, t('conn.auth')), radioRow),
      pwdSection, keySection, agentSection,
      el('div', { class: 'field' }, el('label', {}, t('conn.hostKeyPolicy')), hostKeyPolicy,
        el('div', { class: 'field-hint' }, t('conn.hostKeyPolicy.hint'))),
      errLine);
    selectAuth(authType);

    const gatherJump = (row) => {
      const hop = {
        host: row.host.value.trim(),
        port: Number(row.port.value) || 22,
        username: row.username.value.trim(),
        authType: row.authType,
        privateKeyPath: row.keyPath.value.trim(),
      };
      // Undefined keeps the stored credential, null (bridge: clear*) removes
      // it and a string replaces it.
      if (row.authType === 'password') {
        if (row.clearPwd.checked) hop.password = null;
        else if (row.password.value) hop.password = row.password.value;
      } else if (row.clearPwd.checked) hop.password = null;
      if (row.authType === 'key') {
        if (row.clearPass.checked) hop.passphrase = null;
        else if (row.passphrase.value) hop.passphrase = row.passphrase.value;
      } else if (row.clearPass.checked) hop.passphrase = null;
      if (row.clearKey.checked) hop.privateKey = null;
      return hop;
    };

    const gather = () => {
      const type = Object.keys(radios).find((k) => radios[k].classList.contains('checked')) || 'password';
      const conn = {
        id: c.id, name: name.value.trim(), host: host.value.trim(),
        port: Number(port.value) || 22, username: username.value.trim(), authType: type,
        homeDir: homeDir.value.trim() || null,
        hostKeyPolicy: hostKeyPolicy.value,
      };
      if (jumpRows.length) conn.jump = jumpRows.map(gatherJump);
      if (type === 'password') {
        if (clearPwdChk.checked) conn.password = null;
        else if (password.value) conn.password = password.value;
      }
      if (type === 'key') {
        // The path only decides whether a previously stored inline key has to
        // go when it actually changed. Re-saving the same profile verbatim (a
        // renamed connection, a different port) must keep the inline key.
        const nextPath = keyPath.value.trim();
        if (nextPath) conn.privateKeyPath = nextPath;
        if (clearKeyChk.checked) conn.privateKey = null;
        else if (keyContent.value) conn.privateKey = keyContent.value;
        else if (nextPath && c.has_private_key && nextPath !== (c.privateKeyPath || '').trim()) conn.privateKey = null;
        if (clearPassChk.checked) conn.passphrase = null;
        else if (passphrase.value) conn.passphrase = passphrase.value;
      }
      return conn;
    };

    const validateJumpRows = () => {
      if (jumpRows.length > MAX_JUMPS) return t('conn.jump.max');
      const targetHost = jumpHostKey(host.value);
      const targetPort = Number(port.value);
      for (let i = 0; i < jumpRows.length; i += 1) {
        const row = jumpRows[i];
        const previous = i > 0 ? jumpRows[i - 1] : null;
        const hopHost = row.host.value.trim();
        const hopPort = Number(row.port.value);
        // A saved credential belongs to the row's original (host, port, user).
        // Compare current values, not just the imported flags, so a row edited
        // without firing an input event still cannot save with a blank secret.
        // Once an edit did change the identity, re-entry stays required even if
        // the user types the original values back.
        const identityKept = !row.identityChanged
          && jumpIdentity(hopHost, hopPort, row.username.value)
            === jumpIdentity(row.initial.host, row.initial.port, row.initial.username);
        const keepsPassword = identityKept && row.initial.has_password && !row.clearPwd.checked;
        const keepsKey = identityKept && row.initial.has_private_key && !row.clearKey.checked;
        row.setError('');
        if (!hopHost) row.setError(t('conn.jump.error.host'));
        else if (!row.username.value.trim()) row.setError(t('conn.jump.error.username'));
        else if (!Number.isInteger(hopPort) || hopPort < 1 || hopPort > 65535) row.setError(t('conn.jump.error.port'));
        else if (row.authType === 'password' && !row.password.value && !keepsPassword) row.setError(t('conn.jump.error.password'));
        else if (row.authType === 'key' && !row.keyPath.value.trim() && !keepsKey) row.setError(t('conn.jump.error.key'));
        if (!row.error.textContent) {
          const sameTarget = jumpHostKey(hopHost) === targetHost && hopPort === targetPort;
          // Adjacent duplicates are repeated logins, not merely repeated
          // endpoints: the same host/port under another user is a valid hop.
          const samePrevious = previous
            && jumpHostKey(hopHost) === jumpHostKey(previous.host.value)
            && hopPort === Number(previous.port.value)
            && row.username.value.trim().toLowerCase() === previous.username.value.trim().toLowerCase();
          if (sameTarget || samePrevious) row.setError(t('conn.jump.loop'));
        }
        if (row.error.textContent) return row.error.textContent;
      }
      return null;
    };

    const save = async (close, thenConnect) => {
      errLine.textContent = '';
      const targetPort = Number(port.value);
      if (!host.value.trim()) { errLine.textContent = t('err.host'); return; }
      if (!username.value.trim()) { errLine.textContent = t('err.username'); return; }
      if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        errLine.textContent = t('err.port');
        return;
      }
      const jumpProblem = validateJumpRows();
      if (jumpProblem) { errLine.textContent = jumpProblem; return; }
      const conn = gather();
      try {
        const saved = await window.api.connections.save(conn);
        await App.connections.refresh();
        close();
        App.toast(isEdit ? t('toast.connUpdated') : t('toast.connSaved'), { type: 'success' });
        if (thenConnect) await App.connections.connect(saved.id, { force: true });
      } catch (e) {
        errLine.textContent = App.errMsg(e);
      }
    };

    App.modal({
      title: isEdit ? t('conn.edit') : t('conn.new'),
      body,
      width: 560,
      buttons: [
        { label: t('cancel'), class: 'ghost', onClick: (close) => close() },
        { label: t('conn.save'), class: 'ghost', onClick: (close) => save(close, false) },
        { label: t('conn.saveConnect'), class: 'primary', onClick: (close) => save(close, true) },
      ],
    });
  },
};
