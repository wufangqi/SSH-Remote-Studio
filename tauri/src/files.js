'use strict';
// Remote file tree + text editor + file operations.
App.files = {
  _mdToken: 0,
  _recent: [],
  _recentLoaded: false,
  _revealToken: 0,
  _imageScales: ['fit', '50', '100', '150', '200', '400'],
  _imageScale: 'fit',
  _imageStatus: null,
  _imageError: null,
  IMAGE_MAX_BYTES: 20 * 1024 * 1024,
  RECENT_LIMIT: 40,
  // M0: persisted in the store under the followTerminal key. Manual tree or
  // path-box navigation suspends syncing; only a different OSC 7 path,
  // re-enabling follow, or connection initialization resumes it. Switching to
  // the terminal tab deliberately does not resume.
  followTerminal: false,
  _followLoaded: false,
  // Which target the visible tree belongs to ('local' or an SSH id); prevents
  // a local tree from being reused by an SSH host (and vice versa).
  _treeTargetId: null,
  // Monotonic target generation; any switch invalidates pending pickers,
  // prompts and confirmations even if the same target id is active again.
  _targetEpoch: 0,
  _uploadTarget: null,
  _cwdToken: 0,
  // Multi-select for the transfer station. This is deliberately separate from
  // App.state.selected (the editor's single open file).
  _transferSelection: new Set(),
  _transferAnchor: null,
  _followEpoch: 0,
  join(dir, name) { return dir.endsWith('/') ? dir + name : dir + '/' + name; },
  dirname(p) { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); },
  basename(p) { return p.slice(p.lastIndexOf('/') + 1); },
  isMarkdown(p) { return /\.(md|markdown|mdown|mkd)$/i.test(String(p || '')); },

  normalizeRemote(p) {
    const out = [];
    for (const seg of String(p || '/').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    return '/' + out.join('/');
  },

  targetId() {
    return App.state.localActive ? 'local' : App.state.activeId;
  },

  isLocalTarget(id = this.targetId()) {
    return id === 'local';
  },

  isTargetAlive(id) {
    if (!id) return false;
    if (id === 'local') return App.state.localActive === true;
    return App.state.localActive !== true && App.state.activeId === id;
  },

  localWindows() {
    const platform = (App.state.appInfo && App.state.appInfo.platform) || '';
    if (platform) return /^win/i.test(platform);
    return typeof navigator !== 'undefined'
      && /win/i.test(navigator.platform || navigator.userAgent || '');
  },

  // Display-only virtual path: Windows local roots drop the leading slash
  // (C:/Users), while /C: itself becomes C:. SSH paths stay POSIX.
  displayPathFor(target, path) {
    const value = String(path || '');
    if (target !== 'local' || !this.localWindows() || !value) return value;
    const normalized = this.normalizeRemote(value);
    return /^\/[A-Za-z]:/.test(normalized) ? normalized.slice(1) : normalized;
  },

  displayPath(path) {
    return this.displayPathFor(this.targetId(), path);
  },

  samePath(left, right) {
    const a = this.normalizeRemote(left || '/');
    const b = this.normalizeRemote(right || '/');
    return (this.isLocalTarget() && this.localWindows()) ? a.toLowerCase() === b.toLowerCase() : a === b;
  },

  // User input: accept C:\Users, C:/Users and /C:/Users for a Windows local
  // target and normalize to the virtual /C:/Users. SSH input is unchanged.
  inputToVirtual(raw) {
    const original = String(raw == null ? '' : raw);
    // SSH paths (and Unix local names) may legitimately contain leading or
    // trailing spaces; only the Windows local drive input is trimmed.
    if (!this.isLocalTarget() || !this.localWindows()) return original;
    let text = original.trim().replace(/\\/g, '/');
    if (/^[A-Za-z]:($|\/)/.test(text)) text = '/' + text;
    return text;
  },

  setPathInput(path) {
    const input = $('#path-input');
    if (input) input.value = this.displayPath(path);
  },

  // A target switch must invalidate the old view synchronously: the tree,
  // selection and editor belong to the previous target and must not be able to
  // issue reads/writes/deletes against the new one while a home/listing await
  // is still in flight.
  resetTargetView() {
    this._treeTargetId = null;
    this._targetEpoch += 1;
    this._cwdToken += 1;
    this._revealToken += 1;
    App.state.openFile = null;
    App.state.selected = null;
    App.state.selectedEntry = null;
    App.state.cwd = null;
    this.clearTransferSelection();
    this.closeEditor();
    const tree = $('#tree');
    if (tree) {
      tree.innerHTML = '';
      tree.append(el('li', { class: 'tree-loading' }, t('files.loading')));
    }
    const input = $('#path-input');
    if (input) {
      input.value = '';
      input.placeholder = t(this.isLocalTarget() ? 'files.path.localPlaceholder' : 'files.path.placeholder');
    }
  },

  clearSelection() {
    App.state.selected = null;
    App.state.selectedEntry = null;
    $all('.tree-node.selected').forEach((node) => node.classList.remove('selected'));
  },

  // ---- transfer-station multi-select ----
  visibleSelectableRows() {
    return $all('#tree .tree-node')
      .filter((row) => row.dataset && row.dataset.kind && row.dataset.kind !== 'dir')
      .filter((row) => !row.closest || !row.closest('ul[hidden]'));
  },

  rowToEntry(row) {
    if (!row || !row.dataset) return null;
    return {
      path: row.dataset.path || '',
      name: row.dataset.name || '',
      size: Number(row.dataset.size) || 0,
      type: row.dataset.kind || 'file',
    };
  },

  selectedEntries() {
    const id = this.targetId();
    if (!this.isTargetAlive(id)) return [];
    const entries = [];
    for (const row of $all('#tree .tree-node')) {
      if (!row.dataset || !this._transferSelection.has(row.dataset.path)) continue;
      if (row.dataset.kind === 'dir') continue;
      entries.push(this.rowToEntry(row));
    }
    return entries;
  },

  entriesForDrag(row) {
    if (!row || !row.dataset) return null;
    if (row.dataset.kind === 'dir') return { kind: 'dir', entries: [] };
    const path = row.dataset.path;
    if (this._transferSelection.has(path) && this._transferSelection.size > 1) {
      const selected = this.selectedEntries();
      const byPath = new Map(selected.map((entry) => [entry.path, entry]));
      const ordered = this.visibleSelectableRows()
        .filter((r) => this._transferSelection.has(r.dataset.path))
        .map((r) => byPath.get(r.dataset.path))
        .filter(Boolean);
      return { kind: 'file', entries: ordered.length ? ordered : selected };
    }
    const one = this.rowToEntry(row);
    return one ? { kind: 'file', entries: [one] } : null;
  },

  clearTransferSelection() {
    this._transferSelection.clear();
    this._transferAnchor = null;
    this.syncTransferSelection();
  },

  setSingleTransferSelection(entry) {
    if (!entry || entry.type === 'dir') return;
    this._transferSelection.clear();
    this._transferSelection.add(entry.path);
    this._transferAnchor = entry.path;
    this.syncTransferSelection();
  },

  toggleTransferSelection(entry) {
    if (!entry || entry.type === 'dir') return;
    if (this._transferSelection.has(entry.path)) this._transferSelection.delete(entry.path);
    else this._transferSelection.add(entry.path);
    this._transferAnchor = entry.path;
    this.syncTransferSelection();
  },

  multiClick(entry, { shift = false, ctrl = false } = {}) {
    if (!entry || entry.type === 'dir') return;
    if (shift && this._transferAnchor) {
      const paths = this.visibleSelectableRows().map((row) => row.dataset.path);
      const from = paths.indexOf(this._transferAnchor);
      const to = paths.indexOf(entry.path);
      if (from >= 0 && to >= 0) {
        const [start, end] = from < to ? [from, to] : [to, from];
        for (let index = start; index <= end; index += 1) this._transferSelection.add(paths[index]);
      } else {
        this._transferSelection.add(entry.path);
      }
    } else if (ctrl) {
      this.toggleTransferSelection(entry);
      return;
    } else {
      this._transferSelection.clear();
      this._transferSelection.add(entry.path);
    }
    this._transferAnchor = entry.path;
    this.syncTransferSelection();
  },

  onTransferCheckbox(entry, checked) {
    if (!entry || entry.type === 'dir') return;
    if (checked) this._transferSelection.add(entry.path);
    else this._transferSelection.delete(entry.path);
    this._transferAnchor = entry.path;
    this.syncTransferSelection();
  },

  syncTransferSelection() {
    for (const row of $all('#tree .tree-node')) {
      if (!row.dataset) continue;
      const on = this._transferSelection.has(row.dataset.path);
      row.classList.toggle('multi-selected', on);
      const box = row.querySelector && row.querySelector('.tree-check input');
      if (box) box.checked = on;
    }
    this.updateTransferButton();
  },

  updateTransferButton() {
    const button = $('#btn-transfer-add');
    if (!button) return;
    const count = this._transferSelection.size;
    button.disabled = count === 0;
    const label = button.querySelector && button.querySelector('span');
    if (label) {
      label.textContent = count ? t('transfer.add.selectedCount', { n: count })
        : t('transfer.add.selected');
    }
    button.title = t('transfer.add.selectedTitle');
    if (button.setAttribute) button.setAttribute('aria-label', button.title);
  },

  // Snapshot before the first await/picker. All toolbar operations use the
  // captured id/cwd and abort if the target changed while waiting.
  captureTarget() {
    return {
      id: this.targetId(),
      cwd: App.state.cwd,
      epoch: this._targetEpoch,
    };
  },

  targetUnchanged(snapshot) {
    return !!snapshot
      && snapshot.epoch === this._targetEpoch
      && snapshot.id === this.targetId()
      && this.isTargetAlive(snapshot.id);
  },

  selectedForTarget() {
    const sel = App.state.selectedEntry;
    const id = this.targetId();
    if (!sel || !this.isTargetAlive(id)) return null;
    if (sel.__target && sel.__target !== id) {
      this.clearSelection();
      return null;
    }
    return sel;
  },

  // Target-dependent labels: local placeholder and the download button hint
  // ("copy to the download directory").
  syncTargetChrome() {
    const local = this.isLocalTarget();
    const input = $('#path-input');
    if (input) {
      input.placeholder = t(local ? 'files.path.localPlaceholder' : 'files.path.placeholder');
      if (App.state.cwd) input.value = this.displayPath(App.state.cwd);
    }
    const download = $('#btn-download');
    if (download) download.title = t(local ? 'files.downloadLocal.title' : 'files.download.title');
    const editorPath = $('#editor-path');
    if (editorPath && App.state.openFile) {
      editorPath.textContent = this.displayPath(App.state.openFile.path);
    }
  },

  async goUp() {
    const cwd = this.normalizeRemote(App.state.cwd || '/');
    if (cwd === '/') return;
    await this.navigate(this.dirname(cwd));
  },

  // First entry into the local files page (or after an SSH host owned the
  // tree) loads the local home once; later tab switches keep the live tree.
  async ensureLocal() {
    if (!App.state.localActive) return false;
    if (this._treeTargetId === 'local' && App.state.cwd) {
      this.syncTargetChrome();
      return true;
    }
    // Old local/SSH tree and selection are invalid from here on.
    this.resetTargetView();
    let home = null;
    try { home = await this.homePath('local'); }
    catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('files.listFailed') });
      return false;
    }
    if (!this.isTargetAlive('local')) return false;
    App.state.cwd = home || '/';
    this.syncTargetChrome();
    const loaded = await this.loadRoot('local', App.state.cwd);
    this.syncTargetChrome();
    return loaded;
  },

  resolveRemoteImage(mdPath, src) {
    let s = String(src || '').trim().split('#')[0].split('?')[0];
    if (!s) return null;
    try { s = decodeURIComponent(s); } catch { /* keep raw */ }
    if (this.isLocalTarget() && this.localWindows()) {
      // Windows markdown links may use backslashes, and C:/foo must be treated
      // as an absolute disk path rather than a URL scheme.
      s = s.replace(/\\/g, '/');
      if (/^[A-Za-z]:\//.test(s)) return this.normalizeRemote('/' + s);
      if (/^\/[A-Za-z]:\//.test(s)) return this.normalizeRemote(s);
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
    if (s.startsWith('/')) return this.normalizeRemote(s);
    return this.normalizeRemote(this.dirname(mdPath) + '/' + s);
  },

  mimeFor(p) {
    const ext = String(p || '').toLowerCase().split('.').pop();
    return ({
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
    })[ext] || null;
  },

  // The per-connection home directory wins; ~ is expanded against the real
  // server home. Invalid/non-directory paths fall back to the server home so
  // a stale setting never leaves the file panel unusable.
  async homePath(id) {
    const c = App.state.connections.find((x) => x.id === id);
    const configured = c && c.homeDir ? String(c.homeDir).trim() : '';
    if (!configured) return window.api.fs.home(id);
    try {
      let p = configured;
      if (p === '~' || p.startsWith('~/')) {
        const remote = await window.api.fs.home(id);
        p = p === '~' ? remote : remote.replace(/\/$/, '') + p.slice(1);
      }
      const real = await window.api.fs.realpath(id, p);
      const st = await window.api.fs.stat(id, real);
      if (!st || st.type !== 'dir') throw new Error('not a directory');
      return real;
    } catch {
      App.toast(t('files.homeFailed', { path: configured }), { type: 'warn', title: t('files.listFailed') });
      return window.api.fs.home(id);
    }
  },

  async ensureRecent() {
    if (this._recentLoaded) return;
    this._recentLoaded = true;
    try {
      const list = await window.api.settings.get('recentFiles', []);
      this._recent = Array.isArray(list) ? list.filter((item) => item && item.connId && item.path) : [];
    } catch {
      this._recent = [];
    }
  },

  recentUri(item) {
    const path = String(item.path || '').startsWith('/') ? item.path : `/${item.path || ''}`;
    if (item.connId === 'local') return `file://${path}`;
    return `ssh://${item.connId}${path}`;
  },

  recentConn(item) {
    if (item.connId === 'local') {
      return { local: true, name: t('recent.local'), host: '' };
    }
    const c = (App.state.connections || []).find((x) => x.id === item.connId);
    if (!c) return null;
    return {
      name: c.name || `${c.username}@${c.host}`,
      host: `${c.username}@${c.host}:${c.port || 22}`,
    };
  },

  async rememberRecent(entry) {
    const id = this.targetId();
    if (!entry || !entry.path || !this.isTargetAlive(id)) return;
    await this.ensureRecent();
    const item = {
      connId: id,
      path: entry.path,
      name: entry.name || this.basename(entry.path),
      at: Date.now(),
    };
    this._recent = [item, ...this._recent.filter((x) => !(x.connId === item.connId && x.path === item.path))];
    if (this._recent.length > this.RECENT_LIMIT) this._recent.length = this.RECENT_LIMIT;
    try { await window.api.settings.set('recentFiles', this._recent); } catch { /* keep the in-memory list */ }
  },

  renderRecent() {
    const list = $('#recent-list');
    const empty = $('#recent-empty');
    if (!list) return;
    list.innerHTML = '';
    const items = this._recent || [];
    if (empty) empty.hidden = items.length > 0;
    for (const item of items) {
      const name = item.name || this.basename(item.path);
      const conn = this.recentConn(item);
      const mark = conn
        ? el('span', { class: 'recent-conn' + (conn.local ? ' local' : '') },
            el('span', { class: 'recent-conn-name' }, conn.name),
            conn.host ? el('span', { class: 'recent-conn-host' }, conn.host) : null)
        : el('span', { class: 'recent-conn missing' }, t('recent.connMissing'));
      list.append(el('li', {},
        el('button', {
          type: 'button',
          class: 'recent-item',
          title: this.recentUri(item),
          onclick: () => this.openRecent(item),
        },
          el('span', { class: 'recent-name' }, name),
          mark,
          el('span', { class: 'recent-path' }, this.displayPathFor(item.connId, item.path)))));
    }
  },

  async clearRecent() {
    this._recent = [];
    this._recentLoaded = true;
    try { await window.api.settings.set('recentFiles', []); } catch { /* still clear the view */ }
    this.renderRecent();
  },

  async forgetConnection(connId) {
    await this.ensureRecent();
    const next = this._recent.filter((item) => item.connId !== connId);
    if (next.length === this._recent.length) return;
    this._recent = next;
    try { await window.api.settings.set('recentFiles', this._recent); } catch { /* ignore */ }
    this.renderRecent();
  },

  async retargetRecent(connId, fromPath, toPath) {
    await this.ensureRecent();
    let changed = false;
    this._recent = this._recent.map((item) => {
      if (item.connId !== connId || item.path !== fromPath) return item;
      changed = true;
      return { ...item, path: toPath, name: this.basename(toPath) };
    });
    if (!changed) return;
    try { await window.api.settings.set('recentFiles', this._recent); } catch { /* ignore */ }
    this.renderRecent();
  },

  async openRecent(item) {
    if (item.connId === 'local') {
      // The local view must own the workspace before opening its file.
      if (!App.state.localActive
        && !(await App.connections.activateLocal({ force: true }))) return;
      if (App.switchTab) App.switchTab('files');
      if (this.ensureLocal && !(await this.ensureLocal())) return;
      if (!this.isTargetAlive('local')) return;
      const entry = { __target: 'local', path: item.path, name: item.name || this.basename(item.path), type: 'file' };
      await this.openFile(entry);
      await this.revealInTree(entry.path);
      return;
    }
    const conn = App.state.connections.find((c) => c.id === item.connId);
    if (!conn) {
      App.toast(t('recent.missing'), { type: 'warn' });
      return;
    }
    const state = App.state.sessions[item.connId] && App.state.sessions[item.connId].state;
    if (state !== 'connected') await App.connections.connect(item.connId);
    else if (App.state.activeId !== item.connId || $('#workspace').hidden) await App.connections.setActive(item.connId);
    if (App.state.activeId !== item.connId) return;
    const session = App.state.sessions[item.connId];
    if (!session || session.state !== 'connected') return;
    // Activating a host now lands on the terminal. A recent file must be
    // visible on the files page before it opens, especially across hosts.
    if (App.switchTab) App.switchTab('files');
    const entry = { __target: item.connId, path: item.path, name: item.name || this.basename(item.path), type: 'file' };
    await this.openFile(entry);
    await this.revealInTree(entry.path);
  },

  isUnder(root, filePath) {
    let base = this.normalizeRemote(root || '/');
    let file = this.normalizeRemote(filePath || '/');
    if (this.isLocalTarget() && this.localWindows()) {
      base = base.toLowerCase();
      file = file.toLowerCase();
    }
    if (base === '/') return file.startsWith('/');
    return file === base || file.startsWith(base + '/');
  },

  // Expand every parent of filePath under the current tree root, select the
  // file, and scroll the tree pane so that row is in view. A file outside the
  // current root moves the root to the home directory when the file lives
  // there, otherwise to the file's parent folder.
  async revealInTree(filePath) {
    const token = ++this._revealToken;
    const id = this.targetId();
    if (!id || !filePath || !this.isTargetAlive(id)) return;
    const alive = () => token === this._revealToken && this.isTargetAlive(id);
    let target = this.normalizeRemote(filePath);
    try {
      const real = await window.api.fs.realpath(id, filePath);
      if (!alive()) return;
      if (real) target = this.normalizeRemote(real);
    } catch { /* a missing path still gets one attempt against the tree */ }
    if (!alive()) return;
    if (!this.isUnder(App.state.cwd || '/', target)) {
      let root = this.dirname(target);
      try {
        const home = await this.homePath(id);
        if (!alive()) return;
        if (home && this.isUnder(home, target)) root = home;
      } catch { /* keep the parent directory */ }
      if (this.normalizeRemote(App.state.cwd || '/') !== this.normalizeRemote(root)) {
        await this.navigate(root);
        if (!alive()) return;
      }
      if (!this.isUnder(App.state.cwd || '/', target)) return;
    }
    const found = await this.expandTo(target, alive);
    if (alive() && !found) App.toast(t('files.reveal.missing'), { type: 'warn' });
  },

  async expandTo(filePath, alive) {
    const cwd = this.normalizeRemote(App.state.cwd || '/');
    const target = this.normalizeRemote(filePath);
    if (!this.isUnder(cwd, target) || target === cwd) return false;
    const rest = cwd === '/' ? target.slice(1) : target.slice(cwd.length + 1);
    const parts = rest.split('/').filter(Boolean);
    let dir = cwd;
    for (let i = 0; i < parts.length; i++) {
      if (alive && !alive()) return false;
      const full = dir === '/' ? '/' + parts[i] : dir + '/' + parts[i];
      const row = $('#tree') && $('#tree').querySelector(`.tree-node[data-path="${CSS.escape(full)}"]`);
      if (!row || !row.isConnected) return false;
      const last = i === parts.length - 1;
      if (last) {
        this.select({ path: full, name: parts[i], type: 'file' }, row);
        row.classList.remove('located');
        void row.offsetWidth;
        row.classList.add('located');
        this.scrollTreeTo(row);
        return true;
      }
      if (typeof row._setExpanded !== 'function') return false;
      await row._setExpanded(true);
      if (alive && !alive()) return false;
      dir = full;
    }
    return false;
  },

  scrollTreeTo(row) {
    const pane = $('#tree-pane');
    if (!pane || !row) return;
    if (App.layout && App.layout.state.treeCollapsed) App.layout.toggleTree(false);
    const align = () => {
      if (!row.isConnected) return;
      const paneRect = pane.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const top = pane.scrollTop + (rowRect.top - paneRect.top) - (pane.clientHeight - rowRect.height) / 2;
      pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    };
    requestAnimationFrame(align);
  },

  async init(id) {
    // Everything that can still reference the previous target is cleared
    // before the first await.
    this.resetTargetView();
    if (!this.isTargetAlive(id)) return;
    await this.ensureRecent();
    if (!this.isTargetAlive(id)) return;
    this.resumeFollow();
    const home = await this.homePath(id);
    if (!this.isTargetAlive(id)) return;
    App.state.cwd = home || '/';
    this.syncTargetChrome();
    await this.loadRoot(id, App.state.cwd);
    this.syncTargetChrome();
  },

  // ---------- follow terminal (M0) ----------
  async loadFollowTerminal() {
    if (this._followLoaded) return this.followTerminal;
    let value = false;
    try { value = (await window.api.settings.get('followTerminal', false)) === true; } catch { value = false; }
    this._followLoaded = true;
    this.followTerminal = value;
    App.state.followTerminal = value;
    this.renderFollowUI();
    return value;
  },

  async setFollowTerminal(enabled) {
    const next = !!enabled;
    this.followTerminal = next;
    this._followLoaded = true;
    App.state.followTerminal = next;
    if (next) this.resumeFollow();
    else {
      // Cancel background follow syncing only; a manual navigation that is
      // already in flight must still be allowed to land.
      this._followEpoch += 1;
      App.state.followSuspended = false;
      App.state.followSuspendedPath = null;
    }
    this.renderFollowUI();
    if (App.terminal) App.terminal.onFollowChanged(next);
    try {
      await window.api.settings.set('followTerminal', next);
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('follow.saveFailed') });
    }
    return next;
  },

  renderFollowUI() {
    const box = $('#chk-follow-terminal');
    if (box) box.checked = this.followTerminal;
    if (App.terminal) App.terminal.renderFollow();
  },

  suspendFollow(path, { advance = true } = {}) {
    // Manual navigation invalidates any in-flight background cwd load.
    if (advance) this._cwdToken += 1;
    App.state.followSuspended = true;
    App.state.followSuspendedPath = path ? this.normalizeRemote(path) : null;
  },

  resumeFollow() {
    App.state.followSuspended = false;
    App.state.followSuspendedPath = null;
  },

  // Called by terminal.js for every OSC 7 update on the active pane. A manual
  // directory survives its own OSC 7 echo; any different PWD resumes following.
  followCwd(cwd) {
    if (!this.followTerminal || !cwd) return false;
    const path = this.normalizeRemote(cwd);
    if (!path) return false;
    if (App.state.followSuspended) {
      if (App.state.followSuspendedPath === path) return false;
      this.resumeFollow();
    }
    if (this.samePath(App.state.cwd || '/', path)) return false;
    this.setCwd(path, { follow: true, stat: true }).catch(() => {});
    return true;
  },

  // Applied when the user opens the files tab: only move the tree when the
  // followed PWD actually differs, so tab switching is not a reload loop.
  applyFollowCwd() {
    if (!this.followTerminal || App.state.followSuspended) return;
    const pane = App.terminal && App.terminal.activePane ? App.terminal.activePane() : null;
    const target = pane && pane.remoteCwd;
    if (!target) return;
    if (this.samePath(App.state.cwd || '/', target)) return;
    this.setCwd(target, { follow: true, stat: true }).catch(() => {});
  },

  // Background sync target. Manual callers (link clicks, tree navigation) pass
  // follow=false so the shell cannot immediately pull the panel elsewhere.
  // connId pins every fs/UI write to the connection that initiated the call;
  // a tab switch to another host aborts instead of cross-writing.
  async setCwd(path, { follow = false, reveal = false, stat = false, connId = null } = {}) {
    const id = connId || this.targetId();
    const abs = this.normalizeRemote(path);
    if (!id || !abs || !this.isTargetAlive(id)) return false;
    const token = ++this._cwdToken;
    const followEpoch = this._followEpoch;
    const followStale = () => follow && followEpoch !== this._followEpoch;
    if (!follow) this.suspendFollow(abs, { advance: false });
    if (stat) {
      let st = null;
      try { st = await window.api.fs.stat(id, abs); }
      catch { st = null; }
      // A newer navigation, a connection switch, or follow being disabled wins.
      if (token !== this._cwdToken || !this.isTargetAlive(id) || followStale()) return false;
      if (!st || st.type !== 'dir') {
        App.toast(t('files.cwdMissing', { path: abs }), { type: 'warn', title: t('files.listFailed') });
        return false;
      }
    }
    const loaded = await this.loadRoot(id, abs, token, followStale);
    if (!loaded || token !== this._cwdToken || !this.isTargetAlive(id) || followStale()) return false;
    App.state.cwd = abs;
    this.setPathInput(abs);
    this.syncTargetChrome();
    if (reveal) await this.revealInTree(abs);
    return true;
  },

  focusCwd() {
    const input = $('#path-input');
    if (input && typeof input.focus === 'function') input.focus();
  },

  // Resolve one remote path and open it in the existing editor/preview. The
  // optional stat lets the terminal reuse its 5s cache; scrollToLine is used by
  // the deferred M4 search but stays dormant here. connId guards every await.
  async openFileByPath(path, { mode = null, scrollToLine = 0, stat = null, connId = null } = {}) {
    const id = connId || this.targetId();
    const raw = String(path || '').trim();
    if (!id || !raw || !this.isTargetAlive(id)) return false;
    let home = null;
    if (raw === '~' || raw.startsWith('~/')) {
      try { home = await this.homePath(id); } catch { home = null; }
      if (!this.isTargetAlive(id)) return false;
    }
    const abs = RemotePath.resolve(raw, { cwd: App.state.cwd || '/', home });
    if (!abs) return false;
    let info = stat;
    if (!info) {
      try { info = await window.api.fs.stat(id, abs); }
      catch { return false; }
      if (!this.isTargetAlive(id)) return false;
    }
    if (info.type === 'dir') {
      const ok = await this.setCwd(abs, { connId: id });
      if (ok && this.isTargetAlive(id)) this.focusCwd();
      return ok;
    }
    if (!this.isUnder(App.state.cwd || '/', abs)) {
      const ok = await this.setCwd(this.dirname(abs), { connId: id });
      if (!ok || !this.isTargetAlive(id)) return false;
    }
    await this.openFile({ __target: id, path: abs, name: this.basename(abs), type: 'file' });
    if (!this.isTargetAlive(id)) return false;
    const opened = App.state.openFile;
    if (!opened || opened.path !== abs) return false;
    if (mode === 'edit' && opened.markdown) this.setMdMode('edit');
    else if (mode === 'preview' && opened.markdown) this.setMdMode('preview');
    if (scrollToLine > 0 && opened.mdMode !== 'preview') this.scrollEditorToLine(scrollToLine);
    if (!this.isTargetAlive(id)) return false;
    await this.revealInTree(abs);
    return true;
  },

  scrollEditorToLine(line) {
    const editor = $('#editor');
    const f = App.state.openFile;
    if (!editor || !f || f.binary) return;
    const lines = String(editor.value).split('\n');
    const target = Math.max(1, Math.min(Number(line) || 1, lines.length));
    let start = 0;
    for (let i = 0; i < target - 1; i += 1) start += lines[i].length + 1;
    const end = start + lines[target - 1].length;
    editor.focus();
    editor.setSelectionRange(start, end);
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 20;
    editor.scrollTop = Math.max(0, (target - 3) * lineHeight);
    this.syncGutter();
  },

  async navigate(path, options = {}) {
    const id = this.targetId();
    if (!id || !this.isTargetAlive(id)) return;
    const requested = this.inputToVirtual(path || '/');
    if (this._treeTargetId && this._treeTargetId !== id) {
      // The visible tree still belongs to another target. Loading the target's
      // home is safe; the requested path may belong to the old target, so it is
      // deliberately not followed in this branch.
      if (this.isLocalTarget(id) && this.ensureLocal) {
        await this.ensureLocal();
      }
      return;
    }
    // Manual navigation (or any explicit jump) invalidates background loads.
    if (!options.follow) this.suspendFollow(requested);
    else this._cwdToken += 1;
    try {
      // Windows local "/" is the drive list, not a canonicalizable path.
      const abs = (this.isLocalTarget(id) && this.localWindows()
        && this.normalizeRemote(requested) === '/')
        ? '/'
        : await window.api.fs.realpath(id, requested);
      if (!this.isTargetAlive(id)) return;
      if (!options.follow) this.suspendFollow(abs);
      const token = ++this._cwdToken;
      const loaded = await this.loadRoot(id, abs, token);
      if (!loaded || token !== this._cwdToken || !this.isTargetAlive(id)) return;
      App.state.cwd = abs;
      this.setPathInput(abs);
      this.syncTargetChrome();
    } catch (e) {
      if (this.isTargetAlive(id)) {
        App.toast(App.errMsg(e), { type: 'error', title: t('files.jumpFailed') });
      }
    }
  },

  async loadRoot(id = this.targetId(), cwd = App.state.cwd, token = null, guard = null) {
    if (!id || !cwd) return false;
    const stale = () => !this.isTargetAlive(id)
      || (token !== null && token !== this._cwdToken)
      || (typeof guard === 'function' && guard());
    if (stale()) return false;
    // Show the requested path immediately: a slow listing must not leave the
    // path box pointing at the previous host/directory. The success branch
    // writes it again after the listing lands.
    this._treeTargetId = null;
    this.clearTransferSelection();
    this.setPathInput(cwd);
    const tree = $('#tree');
    if (!tree) return false;
    tree.innerHTML = '';
    tree.append(el('li', { class: 'tree-loading' }, t('files.loading')));
    try {
      const res = await window.api.fs.list(id, cwd);
      // A slow listing must not paint over a newer navigation or the workspace
      // of the connection the user switched to while it was in flight.
      if (stale()) return false;
      tree.innerHTML = '';
      if (!res.entries.length) tree.append(el('li', { class: 'tree-loading' }, t('files.emptyDir')));
      for (const entry of res.entries) {
        entry.__target = id;
        tree.append(this.makeNode(entry, id));
      }
      this._treeTargetId = id;
      this.setPathInput(cwd);
      App.setStatusRight(t('files.items', { n: res.entries.length, cwd: this.displayPath(cwd) }));
      return true;
    } catch (e) {
      if (stale()) return false;
      tree.innerHTML = '';
      tree.append(el('li', { class: 'tree-loading' }, t('files.loadFailed')));
      App.toast(App.errMsg(e), { type: 'error', title: t('files.listFailed') });
      return false;
    }
  },

  makeNode(entry, id = this.targetId()) {
    entry.__target = id;
    const isDir = entry.type === 'dir';
    const twisty = el('span', { class: 'twisty' }, isDir ? icon('chev-r') : null);
    const iconCls = isDir ? 'dir' : entry.type === 'symlink' ? 'link' : 'file';
    const iconNode = el('span', { class: 'ticon ' + iconCls }, icon(isDir ? 'folder' : entry.type === 'symlink' ? 'link' : 'file'));
    const name = el('span', { class: 'tname', title: this.displayPathFor(id, entry.path) }, entry.name);
    const size = el('span', { class: 'tsize' }, isDir ? '' : fmtBytes(entry.size));
    const selected = !isDir && this._transferSelection.has(entry.path);
    const row = el('div', {
      class: 'tree-node' + (selected ? ' multi-selected' : ''),
      'data-path': entry.path,
      'data-kind': entry.type,
      'data-name': entry.name,
      'data-size': String(entry.size || 0),
    }, twisty, iconNode, name, size);
    if (isDir) {
      row.insertBefore(el('span', { class: 'tree-check-spacer', 'aria-hidden': 'true' }), twisty);
    } else {
      const checkbox = el('input', { type: 'checkbox', 'aria-label': entry.name });
      checkbox.checked = selected;
      const label = el('label', { class: 'tree-check' }, checkbox);
      label.addEventListener('click', (e) => e.stopPropagation());
      row.insertBefore(label, twisty);
      checkbox.addEventListener('change', () => {
        this.onTransferCheckbox(entry, checkbox.checked);
      });
    }
    const li = el('li', {}, row);

    if (isDir) {
      const childUl = el('ul', { hidden: true });
      li.append(childUl);
      const state = { loaded: false, expanded: false };
      let pending = null;
      const setExpanded = async (open) => {
        state.expanded = !!open;
        twisty.classList.toggle('open', state.expanded);
        childUl.hidden = !state.expanded;
        if (!state.expanded || state.loaded) return;
        if (!pending) {
          pending = (async () => {
            childUl.append(el('li', { class: 'tree-loading' }, t('files.loading')));
            try {
              const res = await window.api.fs.list(id, entry.path);
              if (!this.isTargetAlive(id)) return;
              childUl.innerHTML = '';
              if (!res.entries.length) childUl.append(el('li', { class: 'tree-loading' }, t('files.empty')));
              for (const ch of res.entries) {
                ch.__target = id;
                childUl.append(this.makeNode(ch, id));
              }
              state.loaded = true;
            } catch (err) {
              childUl.innerHTML = '';
              childUl.append(el('li', { class: 'tree-loading' }, t('files.loadFailed')));
              if (this.isTargetAlive(id)) App.toast(App.errMsg(err), { type: 'error' });
              state.loaded = false;
              state.expanded = false;
              twisty.classList.remove('open');
              childUl.hidden = true;
            } finally {
              pending = null;
            }
          })();
        }
        await pending;
      };
      row._setExpanded = setExpanded;
      row.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (e.target && e.target.closest && e.target.closest('.tree-check')) return;
        this.clearTransferSelection();
        this.select(entry, row);
        await setExpanded(!state.expanded);
      });
    } else {
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target && e.target.closest && e.target.closest('.tree-check')) return;
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          e.preventDefault();
          this.multiClick(entry, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
          return;
        }
        this.setSingleTransferSelection(entry);
        this.select(entry, row);
        this.openFile(entry);
      });
    }
    return li;
  },

  select(entry, row) {
    if (!entry) return;
    const id = this.targetId();
    if (entry.__target && entry.__target !== id) return;
    if (!this.isTargetAlive(id)) return;
    entry.__target = id;
    App.state.selected = entry.path;
    App.state.selectedEntry = entry;
    $all('.tree-node.selected').forEach((n) => n.classList.remove('selected'));
    if (row) row.classList.add('selected');
    else {
      const n = $(`.tree-node[data-path="${CSS.escape(entry.path)}"]`);
      if (n) n.classList.add('selected');
    }
  },

  async openFile(entry) {
    const id = this.targetId();
    if (!entry || (entry.__target && entry.__target !== id) || !this.isTargetAlive(id)) return;
    entry.__target = id;
    const mime = this.mimeFor(entry.path);
    if (mime) return this.openImageFile(entry, mime);
    try {
      App.setStatus(t('status.opening'));
      const data = await window.api.fs.read(id, entry.path);
      App.setStatus();
      // The user may have switched connections while the read was in flight;
      // opening the old session's file would mislabel the new workspace.
      if (!this.isTargetAlive(id)) return;
      if (data.binary) {
        App.toast(t('files.binary', { name: entry.name, size: fmtBytes(data.size) }), { type: 'warn', title: t('files.binary.title') });
        return;
      }
      const markdown = this.isMarkdown(entry.path);
      // Drop the previous document's preview before anything of the new file
      // is shown: the old tree can hold megabytes of image data URLs, and the
      // token bump invalidates SFTP reads that are still in flight for it.
      // Done after the read succeeds so a failed open never blanks the view.
      this._mdToken++;
      this.closeImagePreview();
      this.resetImageFilePreview();
      $('#markdown-preview').innerHTML = '';
      App.state.openFile = {
        __target: id,
        path: entry.path, content: data.content, original: data.content,
        binary: false, size: data.size, mtime: data.mtime, mode: data.mode, dirty: false,
        markdown, mdMode: markdown ? 'preview' : 'edit',
      };
      $('#editor-empty').hidden = true;
      $('#editor-header').hidden = false;
      $('#editor-wrap').hidden = false;
      $('#markdown-preview').hidden = true;
      $('#btn-md-mode').hidden = !markdown;
      $('#btn-save').hidden = false;
      $('#editor-path').textContent = this.displayPath(entry.path);
      $('#editor-path').title = t('files.reveal.title');
      $('#editor-info').textContent = `${fmtBytes(data.size)} · ${fmtTime(data.mtime)} · UTF-8`;
      $('#editor-modified').hidden = true;
      const editor = $('#editor');
      editor.value = data.content;
      editor.disabled = false;
      this.updateGutter();
      if (markdown) this.setMdMode('preview');
      else editor.focus();
      await this.rememberRecent(entry);
    } catch (e) {
      App.setStatus();
      App.toast(App.errMsg(e), { type: 'error', title: t('files.openFailed') });
    }
  },

  async openImageFile(entry, mime) {
    const id = this.targetId();
    if (!entry || (entry.__target && entry.__target !== id) || !this.isTargetAlive(id)) return;
    entry.__target = id;
    const token = ++this._mdToken;
    this.closeImagePreview();
    this.resetImageFilePreview();

    const fileState = {
      __target: id,
      path: entry.path,
      binary: true,
      image: true,
      size: 0,
      mtime: 0,
      mode: 0,
      dirty: false,
      markdown: false,
    };
    App.state.openFile = fileState;

    $('#editor-empty').hidden = true;
    $('#editor-header').hidden = false;
    $('#editor-wrap').hidden = true;
    $('#markdown-preview').hidden = true;
    $('#markdown-preview').innerHTML = '';
    $('#image-preview').hidden = false;
    $('#btn-md-mode').hidden = true;
    $('#btn-save').hidden = true;
    $('#editor-path').textContent = this.displayPath(entry.path);
    $('#editor-path').title = t('files.reveal.title');
    $('#editor-info').textContent = '';
    $('#editor-modified').hidden = true;

    const img = $('#image-preview-img');
    this.setImageScale('fit');
    img.hidden = true;
    img.alt = entry.name || this.basename(entry.path);
    this._imageStatus = 'loading';
    this._imageError = null;
    this.setImageStatusText(t('files.imgLoading'), false);

    try {
      App.setStatus(t('files.imgLoading'));
      const data = await window.api.fs.read(id, entry.path, {
        encoding: 'base64',
        maxBytes: this.IMAGE_MAX_BYTES,
      });
      App.setStatus();
      if (token !== this._mdToken || App.state.openFile !== fileState || !this.isTargetAlive(id)) return;
      fileState.size = data.size || 0;
      fileState.mtime = data.mtime || 0;
      fileState.mode = data.mode || 0;

      img.onload = () => {
        if (token !== this._mdToken || App.state.openFile !== fileState) return;
        this._imageStatus = null;
        this._imageError = null;
        const status = $('#image-preview-status');
        if (status) status.hidden = true;
        img.hidden = false;
        this.updateImageInfo();
      };
      img.onerror = () => {
        if (token !== this._mdToken || App.state.openFile !== fileState) return;
        this._imageStatus = 'decodeError';
        this._imageError = null;
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        img.hidden = true;
        this.setImageStatusText(t('files.imgLoadFailed'), true);
      };
      img.src = `data:${mime};base64,${data.content || ''}`;
      await this.rememberRecent(entry);
    } catch (e) {
      App.setStatus();
      if (token !== this._mdToken || App.state.openFile !== fileState || !this.isTargetAlive(id)) return;
      this._imageStatus = 'readError';
      this._imageError = e;
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
      img.hidden = true;
      this.setImageStatusText(App.errMsg(e), true);
    }
  },

  setImageStatusText(text, showRetry = false) {
    const status = $('#image-preview-status');
    if (status) status.hidden = false;
    const label = $('#image-preview-status-text');
    if (label) label.textContent = String(text || '');
    const retry = $('#btn-img-retry');
    if (retry) retry.hidden = !showRetry;
  },

  syncImageScaleButtons(scale = this._imageScale || 'fit') {
    const fit = $('#btn-img-fit');
    if (fit) fit.classList.toggle('active', scale === 'fit');
    const actual = $('#btn-img-1x');
    if (actual) actual.classList.toggle('active', scale === '100');
  },

  setImageScale(scale) {
    const next = this._imageScales.includes(String(scale)) ? String(scale) : 'fit';
    this._imageScale = next;
    const box = $('#image-preview');
    if (box) box.setAttribute('data-scale', next);
    this.syncImageScaleButtons(next);
    const stage = typeof document !== 'undefined' && document.querySelector
      ? document.querySelector('.image-preview-stage')
      : null;
    if (stage) { stage.scrollTop = 0; stage.scrollLeft = 0; }
  },

  fitImagePreview() {
    this.setImageScale('fit');
  },

  actualImagePreview() {
    this.setImageScale('100');
  },

  stepImageZoom(direction) {
    const current = this._imageScales.includes(this._imageScale) ? this._imageScale : 'fit';
    if (current === 'fit') {
      this.setImageScale(direction > 0 ? '100' : '50');
      return;
    }
    const order = this._imageScales.filter((scale) => scale !== 'fit');
    const index = order.indexOf(current);
    const next = Math.max(0, Math.min(order.length - 1, index + (direction > 0 ? 1 : -1)));
    this.setImageScale(order[next]);
  },

  updateImageInfo() {
    const f = App.state.openFile;
    const info = $('#image-info');
    if (!info) return;
    if (!f || !f.image) { info.textContent = ''; return; }
    const img = $('#image-preview-img');
    const dims = img && img.naturalWidth > 0 && img.naturalHeight > 0
      ? `${img.naturalWidth} × ${img.naturalHeight} · `
      : '';
    info.textContent = `${dims}${fmtBytes(f.size || 0)}`;
  },

  refreshImagePreviewLocale() {
    const box = $('#image-preview');
    if (!box || box.hidden) return;
    if (this._imageStatus === 'loading') this.setImageStatusText(t('files.imgLoading'), false);
    else if (this._imageStatus === 'decodeError') this.setImageStatusText(t('files.imgLoadFailed'), true);
    else if (this._imageStatus === 'readError') this.setImageStatusText(App.errMsg(this._imageError), true);
    this.updateImageInfo();
  },

  retryImagePreview() {
    const f = App.state.openFile;
    if (!f || !f.image || !f.path) return;
    const id = f.__target || this.targetId();
    if (id !== this.targetId() || !this.isTargetAlive(id)) return;
    const mime = this.mimeFor(f.path);
    if (!mime) return;
    this.openImageFile({
      __target: id,
      path: f.path,
      name: this.basename(f.path),
      type: 'file',
    }, mime);
  },

  resetImageFilePreview() {
    const img = $('#image-preview-img');
    if (img) {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
      img.alt = '';
      img.hidden = true;
    }
    const box = $('#image-preview');
    if (box) {
      box.hidden = true;
      box.setAttribute('data-scale', 'fit');
    }
    const status = $('#image-preview-status');
    if (status) status.hidden = true;
    const statusText = $('#image-preview-status-text');
    if (statusText) statusText.textContent = '';
    const retry = $('#btn-img-retry');
    if (retry) retry.hidden = true;
    const info = $('#image-info');
    if (info) info.textContent = '';
    this._imageScale = 'fit';
    this._imageStatus = null;
    this._imageError = null;
    this.syncImageScaleButtons('fit');
  },

  onImagePreviewKey(e) {
    if (!e || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const box = $('#image-preview');
    if (!box || box.hidden) return;
    const lightbox = $('#md-lightbox');
    if (lightbox && !lightbox.hidden) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName || '')) return;
    const key = e.key;
    if (key === '+' || key === '=') this.stepImageZoom(1);
    else if (key === '-' || key === '_') this.stepImageZoom(-1);
    else if (key === '0') this.fitImagePreview();
    else if (key === '1') this.actualImagePreview();
    else if (key === 'Escape') this.closeEditor();
    else return;
    if (e.preventDefault) e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
  },

  setMdMode(mode) {
    const f = App.state.openFile;
    if (!f || !f.markdown) return;
    f.mdMode = mode === 'preview' ? 'preview' : 'edit';
    const preview = f.mdMode === 'preview';
    $('#editor-wrap').hidden = preview;
    $('#markdown-preview').hidden = !preview;
    $('#btn-save').hidden = preview;
    const btn = $('#btn-md-mode');
    if (btn) {
      const label = btn.querySelector('span');
      const use = btn.querySelector('use');
      if (label) {
        label.textContent = t(preview ? 'md.edit' : 'md.preview');
        label.setAttribute('data-i18n', preview ? 'md.edit' : 'md.preview');
      }
      if (use) use.setAttribute('href', preview ? '#i-edit' : '#i-eye');
    }
    if (preview) {
      this.renderMarkdownPreview();
      const box = $('#markdown-preview');
      if (box && typeof box.focus === 'function') box.focus();
    } else {
      this.closeImagePreview();
      this.updateGutter();
      $('#editor').focus();
    }
  },

  toggleMdMode() {
    const f = App.state.openFile;
    if (!f || !f.markdown) return;
    this.setMdMode(f.mdMode === 'preview' ? 'edit' : 'preview');
  },

  renderMarkdownPreview() {
    const f = App.state.openFile;
    if (!f || !f.markdown) return;
    const box = $('#markdown-preview');
    const token = ++this._mdToken;
    this.closeImagePreview();
    box.innerHTML = AppMarkdown.render($('#editor').value);
    // The renderer only emits markup + data-i18n* hooks; labels live in the
    // dictionary, so they must be applied before the enhancements are wired.
    applyI18n(box);
    this.enhancePreview(box);
    this.loadMarkdownImages(box, token);
    this.renderMermaid(box, token);
  },

  loadMermaid() {
    if (window.mermaid && typeof window.mermaid.render === 'function') return Promise.resolve(window.mermaid);
    if (this._mermaidLoading) return this._mermaidLoading;
    this._mermaidLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/mermaid.min.js';
      s.async = true;
      s.onload = () => (window.mermaid && window.mermaid.render) ? resolve(window.mermaid) : reject(new Error('mermaid'));
      s.onerror = () => reject(new Error('mermaid'));
      document.head.append(s);
    });
    return this._mermaidLoading;
  },

  mermaidConfig() {
    const cs = getComputedStyle(document.documentElement);
    const pick = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
    const dark = document.documentElement.dataset.theme !== 'daylight';
    const fg = pick('--fg', '#dce6f2');
    const bg = pick('--bg', '#0a0e13');
    const surface = pick('--surface-2', '#1c2430');
    const accent = pick('--accent', '#2ee6a8');
    const border = pick('--border', '#2a3544');
    return {
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      suppressErrorRendering: true,
      logLevel: 'fatal',
      fontFamily: pick('--sans', 'sans-serif'),
      theme: 'base',
      themeVariables: {
        darkMode: dark,
        background: bg,
        primaryColor: surface,
        primaryTextColor: fg,
        primaryBorderColor: accent,
        secondaryColor: pick('--surface-3', '#242d3b'),
        secondaryTextColor: fg,
        tertiaryColor: pick('--surface', '#141a22'),
        tertiaryTextColor: fg,
        lineColor: pick('--fg-muted', '#93a0b4'),
        textColor: fg,
        mainBkg: surface,
        nodeBorder: accent,
        clusterBkg: pick('--surface', '#141a22'),
        clusterBorder: border,
        titleColor: fg,
        edgeLabelBackground: bg,
        actorBkg: surface,
        actorBorder: accent,
        actorTextColor: fg,
        signalColor: fg,
        signalTextColor: fg,
        noteBkgColor: pick('--surface-3', '#242d3b'),
        noteTextColor: fg,
        noteBorderColor: border,
      },
      flowchart: { htmlLabels: false, useMaxWidth: true },
      sequence: { useMaxWidth: true },
    };
  },

  // Mermaid's SVG is drawn from untrusted remote text. Keep the picture, drop
  // anything that could run or navigate: scripts, event handlers, and foreign
  // HTML. Fragment links inside the SVG stay so arrow markers still resolve.
  adoptMermaidSvg(svgText) {
    const doc = new DOMParser().parseFromString(String(svgText || ''), 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.localName !== 'svg' || doc.querySelector('parsererror')) throw new Error('bad svg');
    const drop = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'link']);
    const cleanStyle = (value) => String(value || '').replace(/url\s*\(\s*(['"]?)(?!#)[^)'"]*\1\s*\)/gi, 'none');
    const walk = (el) => {
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();
        if (name.startsWith('on')) { el.removeAttribute(attr.name); continue; }
        if (name === 'href' || name.endsWith(':href')) {
          if (value && !value.startsWith('#') && !/^https?:/i.test(value)) el.removeAttribute(attr.name);
        }
        if (name === 'style') el.setAttribute(attr.name, cleanStyle(value));
      }
      for (const child of [...el.children]) {
        if (drop.has(child.localName.toLowerCase())) { child.remove(); continue; }
        if (child.localName === 'style') child.textContent = cleanStyle(child.textContent);
        walk(child);
      }
    };
    walk(root);
    return document.importNode(root, true);
  },

  showMermaidError(block) {
    const view = block.querySelector('.md-mermaid-view');
    const err = block.querySelector('.md-mermaid-error');
    const pre = block.querySelector('pre');
    if (view) { view.hidden = true; view.replaceChildren(); }
    if (pre) pre.hidden = false;
    if (err) { err.hidden = false; err.textContent = t('md.mermaidFailed'); }
  },

  async renderMermaid(box, token) {
    const blocks = [...box.querySelectorAll('.md-mermaid')];
    if (!blocks.length) return;
    let api;
    try { api = await this.loadMermaid(); }
    catch {
      if (token !== this._mdToken) return;
      blocks.forEach((block) => this.showMermaidError(block));
      return;
    }
    if (token !== this._mdToken) return;
    api.initialize(this.mermaidConfig());
    let n = 0;
    for (const block of blocks) {
      if (token !== this._mdToken) return;
      const code = block.querySelector('code');
      const src = code ? code.textContent : '';
      const view = block.querySelector('.md-mermaid-view');
      if (!view || src.length > 48 * 1024) { this.showMermaidError(block); continue; }
      const id = `mmd${token}x${n++}`;
      try {
        const { svg } = await api.render(id, src);
        if (token !== this._mdToken || !view.isConnected) return;
        // render() also stamps this id onto the <svg> and scopes its generated
        // stylesheet to it (e.g. `#mmd... .node rect { ... }`). Drop any
        // scratch node mermaid left in <body>, but keep the id on the adopted
        // SVG: stripping it makes the theme rules miss and paints every shape
        // in the SVG default black.
        const scratch = document.getElementById(id);
        if (scratch && !view.contains(scratch)) scratch.remove();
        const node = this.adoptMermaidSvg(svg);
        view.replaceChildren(node);
        view.hidden = false;
        const pre = block.querySelector('pre');
        const err = block.querySelector('.md-mermaid-error');
        if (pre) pre.hidden = true;
        if (err) { err.hidden = true; err.textContent = ''; }
      } catch {
        if (token !== this._mdToken) return;
        this.showMermaidError(block);
      }
    }
  },

  // ---- preview reading aids (copy / zoom / anchors) ----
  // CSP is `script-src 'self'`, so the renderer never emits inline handlers:
  // every interaction here goes through one delegated pair of listeners on
  // the preview container, which survives innerHTML re-renders.
  enhancePreview(box) {
    for (const img of box.querySelectorAll('img.md-img')) {
      img.setAttribute('role', 'button');
      if (!img.hasAttribute('tabindex')) img.setAttribute('tabindex', '0');
    }
    if (box.__mdEnhanced) return;
    box.__mdEnhanced = true;
    box.addEventListener('click', (e) => this.onPreviewClick(e));
    box.addEventListener('keydown', (e) => this.onPreviewKeyDown(e));
    const lb = $('#md-lightbox');
    if (lb) lb.addEventListener('click', (e) => {
      // The scrim and the close button dismiss; a click on the picture itself
      // does not, so zooming can't be lost by an over-eager click.
      if (e.target === lb || (e.target.closest && e.target.closest('.md-lightbox-close'))) this.closeImagePreview();
    });
  },

  onPreviewClick(e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const btn = t.closest('.md-code-copy');
    if (btn) { e.preventDefault(); this.copyCodeBlock(btn); return; }
    const anchor = t.closest('a.md-anchor');
    if (anchor) { e.preventDefault(); this.scrollToHeading(anchor); return; }
    const img = t.closest('img.md-img');
    if (img) { e.preventDefault(); this.openImagePreview(img); }
  },

  onPreviewKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    const img = e.target && e.target.closest && e.target.closest('img.md-img');
    if (img && e.target === img) { e.preventDefault(); this.openImagePreview(img); }
  },

  // Clipboard on a file:// window needs both paths: the async API is the
  // polite one but rejects while the window is unfocused, and execCommand is
  // the only thing left there. Neither failure is fatal.
  async writeClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall back to execCommand */ }
    return this.copyTextWithSelection(text);
  },

  // Same CSP-safe Range copy as the terminal fallback: no inline styles and no
  // focus/select() that could disturb the WebView or xterm.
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

  async copyCodeBlock(btn) {
    const block = btn.closest('.md-code, .md-mermaid');
    const code = block && block.querySelector('pre code');
    if (!code) return;
    if (await this.writeClipboard(code.textContent)) this.markCopied(btn);
    else App.toast(t('md.copyFailed'), { type: 'error', timeout: 2600 });
  },

  // In-button feedback instead of a toast: the copied text is right there and
  // a popup would cover the next block.
  markCopied(btn) {
    if (btn.__mdCopyTimer) clearTimeout(btn.__mdCopyTimer);
    const label = btn.querySelector('[data-i18n="md.copy"]');
    const use = btn.querySelector('use');
    btn.classList.add('copied');
    // Restored through t() rather than a cached string, so a language switch
    // while the button reads "Copied" still puts back the right words.
    if (label) label.textContent = t('md.copied');
    if (use) use.setAttribute('href', '#i-check');
    btn.__mdCopyTimer = setTimeout(() => {
      btn.__mdCopyTimer = null;
      if (!btn.isConnected) return;
      btn.classList.remove('copied');
      if (label) label.textContent = t('md.copy');
      if (use) use.setAttribute('href', '#i-copy');
    }, 1600);
  },

  scrollToHeading(anchor) {
    const heading = anchor.parentElement;
    if (!heading || !heading.id) return;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    heading.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    // replaceState keeps the anchor shareable without pushing a history entry.
    try { history.replaceState(null, '', '#' + heading.id); } catch { /* non-fatal */ }
  },

  openImagePreview(img) {
    const box = $('#md-lightbox');
    const big = $('#md-lightbox-img');
    if (!box || !big || !img) return;
    // Only an image that actually resolved can be zoomed: loadMarkdownImages
    // assigns src after the SFTP read succeeds, so a missing src means the
    // picture is still loading or failed (then it is a .md-img-error span).
    const src = img.getAttribute('src');
    if (!src) return;
    this.__mdLbTrigger = img;
    big.src = src;
    big.alt = img.alt || '';
    box.hidden = false;
    if (!this.__mdLbKey) this.__mdLbKey = (e) => this.onLightboxKey(e);
    document.addEventListener('keydown', this.__mdLbKey, true);
    const closeBtn = $('#md-lightbox-close');
    if (closeBtn) closeBtn.focus();
  },

  onLightboxKey(e) {
    if (e.key === 'Tab') {
      // The zoom dialog has exactly one control, so the tab ring stays inside
      // it instead of wandering through the document behind the scrim.
      e.preventDefault();
      const btn = $('#md-lightbox-close');
      if (btn) btn.focus();
      return;
    }
    if (e.key !== 'Escape') return;
    // Capture + stop: the zoom layer is on top, so Esc must not also close the
    // theme menu or a modal underneath it.
    e.preventDefault();
    e.stopPropagation();
    this.closeImagePreview();
  },

  closeImagePreview() {
    const box = $('#md-lightbox');
    if (this.__mdLbKey) document.removeEventListener('keydown', this.__mdLbKey, true);
    if (box && box.hidden) return;
    const big = $('#md-lightbox-img');
    // Drop the (possibly 20 MiB) data URL as soon as the layer is hidden.
    if (big) { big.removeAttribute('src'); big.alt = ''; }
    if (box) box.hidden = true;
    const trigger = this.__mdLbTrigger;
    this.__mdLbTrigger = null;
    if (trigger && trigger.isConnected) trigger.focus();
  },

  async loadMarkdownImages(box, token) {
    const f = App.state.openFile;
    const id = this.targetId();
    if (!f || !id || !this.isTargetAlive(id)) return;
    const imgs = Array.from(box.querySelectorAll('img[data-md-src]'));
    await Promise.all(imgs.map(async (img) => {
      const raw = img.getAttribute('data-md-src') || '';
      if (/^data:image\//i.test(raw)) { img.removeAttribute('data-md-src'); img.src = raw; return; }
      if (/^https?:\/\//i.test(raw)) { img.removeAttribute('data-md-src'); img.src = raw; return; }
      const remote = this.resolveRemoteImage(f.path, raw);
      const mime = remote && this.mimeFor(remote);
      if (!remote || !mime) { this.markImageError(img, raw); return; }
      try {
        const data = await window.api.fs.read(id, remote, { encoding: 'base64', maxBytes: 20 * 1024 * 1024 });
        if (token !== this._mdToken || App.state.openFile !== f || !this.isTargetAlive(id)) return;
        img.removeAttribute('data-md-src');
        img.src = `data:${mime};base64,${data.content}`;
      } catch (e) {
        if (token !== this._mdToken) return;
        this.markImageError(img, raw, e);
      }
    }));
  },

  markImageError(img, raw, err) {
    const span = document.createElement('span');
    span.className = 'md-img-error';
    span.textContent = err ? `${t('md.imageFailed', { path: raw })} (${App.errMsg(err)})` : t('md.imageFailed', { path: raw });
    img.replaceWith(span);
  },

  closeEditor() {
    App.state.openFile = null;
    this._gutterLines = 0;
    this._mdToken = (this._mdToken || 0) + 1;
    this.closeImagePreview();
    this.resetImageFilePreview();
    $('#editor-header').hidden = true;
    $('#editor-wrap').hidden = true;
    $('#markdown-preview').hidden = true;
    $('#markdown-preview').innerHTML = '';
    $('#btn-md-mode').hidden = true;
    $('#btn-save').hidden = false;
    $('#editor-empty').hidden = false;
    $('#editor').value = '';
    $('#gutter').textContent = '';
    this.renderRecent();
  },

  async save({ force = false } = {}) {
    const f = App.state.openFile;
    if (!f || f.binary) return;
    const id = f.__target || this.targetId();
    if (id !== this.targetId() || !this.isTargetAlive(id)) return;
    try {
      App.setStatus(t('status.saving'));
      const content = $('#editor').value;
      const res = await window.api.fs.write(id, f.path, content, {
        mode: f.mode,
        expectedMtime: force ? undefined : f.mtime,
      });
      // Do not write the old target's response into a newer editor.
      if (!this.isTargetAlive(id) || App.state.openFile !== f) return;
      f.original = content; f.content = content; f.dirty = false;
      f.size = res.size; f.mtime = res.mtime; f.mode = res.mode;
      $('#editor-modified').hidden = true;
      $('#editor-info').textContent = `${fmtBytes(res.size)} · ${fmtTime(res.mtime)} · UTF-8`;
      App.setStatus(t('status.saved'));
      App.toast(t('toast.fileSaved', { name: this.basename(f.path) }), { type: 'success', timeout: 2200 });
    } catch (e) {
      App.setStatus();
      if (App.errCode(e) === 'ECONFLICT' && !force) {
        const ok = await App.confirm({
          title: t('files.conflict.title'),
          message: t('files.conflict.msg', { name: this.basename(f.path) }),
          danger: true,
          okLabel: t('files.conflict.ok'),
        });
        if (ok) await this.save({ force: true });
        return;
      }
      App.toast(App.errMsg(e), { type: 'error', title: t('files.saveFailed') });
    }
  },

  onEditorInput() {
    const f = App.state.openFile;
    if (!f) return;
    const dirty = $('#editor').value !== f.original;
    f.dirty = dirty;
    $('#editor-modified').hidden = !dirty;
    this.updateGutter();
  },

  updateGutter() {
    const v = $('#editor').value;
    let n = 1;
    let i = -1;
    while ((i = v.indexOf('\n', i + 1)) !== -1) n++;
    this._gutterLines = n;
    this.syncGutter();
  },

  // Only the visible slice of line numbers is materialized: rebuilding the
  // whole gutter on every keystroke stalls on files near the 8 MiB default
  // text-read cap (Markdown images may request up to 20 MiB separately).
  syncGutter() {
    const editor = $('#editor');
    const gutter = $('#gutter');
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 20;
    const total = this._gutterLines || 1;
    const start = Math.max(0, Math.floor(editor.scrollTop / lh));
    const end = Math.min(total, start + Math.ceil(editor.clientHeight / lh) + 2);
    let s = '';
    for (let i = start + 1; i <= end; i++) s += i + '\n';
    gutter.textContent = s;
    gutter.scrollTop = editor.scrollTop - start * lh;
  },

  // ---- toolbar operations ----
  async newFile() {
    const snapshot = this.captureTarget();
    if (!this.targetUnchanged(snapshot) || !snapshot.cwd) return;
    const name = await App.prompt({ title: t('newFile.title'), label: t('newFile.label'), placeholder: t('newFile.ph') });
    if (!name || !this.targetUnchanged(snapshot)) return;
    const p = this.join(snapshot.cwd, name);
    try {
      await App.guard(t('newFile.title'), () => window.api.fs.write(snapshot.id, p, ''));
    } catch {
      return; // App.guard already showed the error
    }
    if (!this.targetUnchanged(snapshot)) return;
    await this.loadRoot(snapshot.id, snapshot.cwd);
    await this.openFile({ __target: snapshot.id, path: p, name, type: 'file' });
  },

  async newDir() {
    const snapshot = this.captureTarget();
    if (!this.targetUnchanged(snapshot) || !snapshot.cwd) return;
    const name = await App.prompt({ title: t('newDir.title'), label: t('newDir.label'), placeholder: t('newDir.ph') });
    if (!name || !this.targetUnchanged(snapshot)) return;
    try {
      await App.guard(t('newDir.title'), () => window.api.fs.mkdir(snapshot.id, this.join(snapshot.cwd, name)));
    } catch {
      return;
    }
    if (!this.targetUnchanged(snapshot)) return;
    await this.loadRoot(snapshot.id, snapshot.cwd);
  },

  // The toolbar button opens the hidden picker; the change handler calls back
  // here with a populated FileList. Files are uploaded one by one into the
  // current cwd, and an existing target asks once before overwriting.
  async upload() {
    const input = $('#upload-input');
    if (!input) return;
    if (this._uploading) return;
    const files = Array.from(input.files || []);
    if (!files.length) {
      // Remember the target that opened the picker; a later change event must
      // not upload into whatever target happens to be active then.
      this._uploadTarget = this.captureTarget();
      input.value = '';
      input.click();
      return;
    }
    const snapshot = this._uploadTarget || this.captureTarget();
    this._uploadTarget = null;
    if (!this.targetUnchanged(snapshot) || !snapshot.cwd) {
      input.value = '';
      return;
    }
    const id = snapshot.id;
    const cwd = snapshot.cwd;
    const total = files.length;
    const progress = $('#upload-progress');
    const progressText = $('#upload-progress-text');
    const progressBar = $('#upload-progress-bar');
    const failed = [];
    let ok = 0;
    let skipped = 0;
    let interrupted = false;
    this._uploading = true;
    if (progress) progress.hidden = false;
    try {
      for (let index = 0; index < files.length; index++) {
        if (!this.isTargetAlive(id)) { interrupted = true; break; }
        const file = files[index];
        const remote = this.join(cwd, file.name);
        const paint = (sent, size) => {
          const percent = size > 0 ? Math.min(100, Math.floor((sent / size) * 100)) : 100;
          if (progressText) progressText.textContent = t('upload.progress', { name: file.name, percent, index: index + 1, total });
          if (progressBar) progressBar.value = percent;
        };
        const send = (overwrite) => window.api.fs.upload(id, remote, file, {
          overwrite,
          onProgress: (sent, size) => { if (this.isTargetAlive(id)) paint(sent, size); },
        });
        paint(0, file.size);
        try {
          await send(false);
          ok++;
        } catch (e) {
          if (!this.isTargetAlive(id)) { interrupted = true; break; }
          if (App.errCode(e) !== 'EEXIST') { failed.push({ name: file.name, error: e }); continue; }
          const overwrite = await App.confirm({
            title: t('upload.conflict.title'),
            message: t('upload.conflict.msg', { name: file.name }),
            danger: true,
            okLabel: t('upload.conflict.ok'),
          });
          if (!this.targetUnchanged(snapshot)) { interrupted = true; break; }
          if (!overwrite) { skipped++; continue; }
          try { await send(true); ok++; }
          catch (retryError) { failed.push({ name: file.name, error: retryError }); }
        }
      }
    } finally {
      this._uploading = false;
      if (progress) progress.hidden = true;
      if (progressText) progressText.textContent = '';
      if (progressBar) progressBar.value = 0;
      input.value = '';
    }
    const stillTarget = this.targetUnchanged(snapshot);
    if (ok && stillTarget) await this.loadRoot(id, snapshot.cwd || App.state.cwd);
    if (!stillTarget) return;
    for (const failure of failed) {
      App.toast(App.errMsg(failure.error), { type: 'error', title: t('upload.failed', { name: failure.name }) });
    }
    if (interrupted) {
      App.toast(t('upload.interrupted', { done: ok }), { type: 'warn' });
      return;
    }
    if (failed.length || skipped) {
      App.toast(t('upload.partial', { ok, failed: failed.length, skipped }), {
        type: failed.length ? 'error' : 'warn',
        title: t('upload.title'),
      });
    } else if (ok) {
      App.toast(t('upload.done', { n: ok }), { type: 'success' });
    }
  },

  // Downloads land in the backend download directory; the caller confirms an
  // EEXIST once and then retries with overwrite. The returned dir is surfaced
  // in the status bar so the user can find the file.
  async download() {
    const sel = this.selectedForTarget();
    if (!sel) { App.toast(t('files.selectFirst'), { type: 'warn' }); return; }
    if (sel.type === 'dir') { App.toast(t('download.selectFile'), { type: 'warn' }); return; }
    const snapshot = this.captureTarget();
    if (!this.targetUnchanged(snapshot)) { App.toast(t('files.noConnection'), { type: 'warn' }); return; }
    const id = snapshot.id;
    const run = (overwrite) => window.api.fs.download(id, sel.path, { fileName: sel.name, overwrite });
    App.setStatus(t('download.guard') + '…');
    try {
      let result;
      try {
        result = await run(false);
      } catch (e) {
        if (App.errCode(e) !== 'EEXIST') throw e;
        const overwrite = await App.confirm({
          title: t('download.conflict.title'),
          message: t('download.conflict.msg', { name: sel.name }),
          danger: true,
          okLabel: t('download.conflict.ok'),
        });
        if (!this.targetUnchanged(snapshot)) { App.setStatus(); return; }
        if (!overwrite) { App.setStatus(); return; }
        result = await run(true);
      }
      App.setStatus();
      if (!this.targetUnchanged(snapshot)) return;
      App.setStatusRight(t('download.dir', { dir: result.dir }));
      App.toast(t('toast.downloaded', { path: result.localPath }), {
        type: 'success',
        title: t('toast.downloaded.title', { size: fmtBytes(result.size) }),
      });
    } catch (e) {
      App.setStatus();
      App.toast(App.errMsg(e), { type: 'error', title: t('download.failed') });
    }
  },

  async rename() {
    const sel = this.selectedForTarget();
    if (!sel) { App.toast(t('files.selectFirst'), { type: 'warn' }); return; }
    const snapshot = this.captureTarget();
    if (!this.targetUnchanged(snapshot)) return;
    const newName = await App.prompt({ title: t('rename.title'), label: t('rename.label'), value: sel.name });
    if (!newName || newName === sel.name || !this.targetUnchanged(snapshot)) return;
    const newPath = this.join(this.dirname(sel.path), newName);
    try {
      await App.guard(t('rename.guard'), () => window.api.fs.rename(snapshot.id, sel.path, newPath));
    } catch {
      return; // App.guard already toasted; never leak an unhandled rejection
    }
    if (!this.targetUnchanged(snapshot)) return;
    await this.retargetRecent(snapshot.id, sel.path, newPath);
    if (App.state.openFile && App.state.openFile.path === sel.path) this.closeEditor();
    App.state.selected = null; App.state.selectedEntry = null;
    await this.loadRoot(snapshot.id, App.state.cwd);
  },

  async remove() {
    const sel = this.selectedForTarget();
    if (!sel) { App.toast(t('files.selectFirst'), { type: 'warn' }); return; }
    // Removing a symlink unlinks the link itself; say so explicitly so nobody
    // expects the target to go away too.
    const dirHint = sel.type === 'symlink' ? t('files.symlink.removeHint')
      : sel.type === 'dir' ? t('remove.dirPart') : '';
    const snapshot = this.captureTarget();
    const ok = await App.confirm({
      title: t('remove.title'), danger: true, okLabel: t('conn.delete.ok'),
      message: t('remove.msg', { name: sel.name, dir: dirHint }),
    });
    if (!ok) return;
    const current = this.selectedForTarget();
    if (!current || current.path !== sel.path || current.__target !== sel.__target
      || !this.targetUnchanged(snapshot)) return;
    const id = current.__target || snapshot.id;
    try {
      await App.guard(t('remove.guard'), () => window.api.fs.remove(id, current.path, { recursive: true }));
    } catch {
      return; // App.guard already toasted
    }
    if (!this.targetUnchanged(snapshot)) return;
    if (App.state.openFile && App.state.openFile.path === current.path) this.closeEditor();
    App.state.selected = null; App.state.selectedEntry = null;
    await this.loadRoot(id, App.state.cwd);
    App.toast(t('toast.removed'), { type: 'success' });
  },
};
