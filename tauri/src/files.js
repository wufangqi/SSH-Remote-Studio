'use strict';
// Remote file tree + text editor + file operations.
// Above 8 MiB a text file is opened as a 2 MiB read-only prefix; the backend
// caps every request independently and reports the full size for the banner.
const FULL_TEXT_READ_BYTES = 8 * 1024 * 1024;
const TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
// Reading-layer limits. They are deliberately hard caps: a remote document can
// be adversarial and the preview must stay responsive.
const MD_OUTLINE_MAX = 500;
const MD_FIND_MAX_QUERY = 200;
const MD_FIND_MAX_MATCHES = 1000;
const MD_FIND_MAX_NODES = 20000;
const MD_FIND_MAX_CHARS = 2000000;
const MD_IMAGE_CONCURRENCY = 3;
const MD_HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6';
const MD_BLOCK_SELECTOR = 'p,li,td,th,h1,h2,h3,h4,h5,h6,pre,dt,dd,.md-fm-row';
const MD_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
const MD_SKIP_CLASSES = new Set(['md-anchor', 'md-code-copy', 'md-code-lang', 'md-mermaid-view']);
// Prefer the shared fast decoder from bridge.js; the fallback keeps this file
// usable in harnesses that load it without the bridge.
const decodeBase64Bytes = (text) => (window.SrsBase64 && typeof window.SrsBase64.decode === 'function')
  ? window.SrsBase64.decode(text)
  : Uint8Array.from(atob(String(text || '')), (character) => character.charCodeAt(0));
App.files = {
  _mdToken: 0,
  _mdOutlineItems: [],
  _mdScrollRaf: 0,
  _mdRestoreRaf: 0,
  _mdFind: null,
  _mdImages: null,
  _mdChromeBound: false,
  _mdShortcutBound: false,
  _mmdBound: false,
  _mmd: null,
  __mmdKey: null,
  _hljsLoading: null,
  // Read-only PDF preview: one lazily imported pdf.js module, one runtime
  // document per token. The token/invalidate rules mirror _mdToken: a stale
  // read/render must never write into a newer file or target.
  _pdf: null,
  _pdfToken: 0,
  _pdfModulePromise: null,
  _pdfSheet: null,
  _pdfPaintRaf: 0,
  _recent: [],
  _recentLoaded: false,
  _revealToken: 0,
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

  // Text fidelity helpers. The textarea always holds LF; the original file's
  // dominant EOL and UTF-8 BOM are reapplied only when writing.
  normalizeEol(text) {
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  },

  detectEol(text) {
    const value = String(text == null ? '' : text);
    const crlf = (value.match(/\r\n/g) || []).length;
    const cr = (value.match(/\r/g) || []).length - crlf;
    const lf = (value.match(/\n/g) || []).length - crlf;
    const counts = { crlf, lf, cr };
    let eol = 'lf';
    let best = lf;
    if (crlf > best) { eol = 'crlf'; best = crlf; }
    if (cr > best) { eol = 'cr'; best = cr; }
    const present = Object.values(counts).filter((count) => count > 0).length;
    return { eol, mixedEol: present > 1 };
  },

  serializeText(text, { eol = 'lf', bom = false } = {}) {
    let value = this.normalizeEol(text);
    if (eol === 'crlf') value = value.replace(/\n/g, '\r\n');
    else if (eol === 'cr') value = value.replace(/\n/g, '\r');
    return (bom ? '\uFEFF' : '') + value;
  },

  hasBytesPrefix(bytes, prefix) {
    if (!bytes || bytes.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i += 1) {
      if (bytes[i] !== prefix[i]) return false;
    }
    return true;
  },

  encodingLabel({ encoding, bom } = {}) {
    if (encoding === 'utf-16le') return t('files.encoding.utf16le');
    if (encoding === 'utf-16be') return t('files.encoding.utf16be');
    if (encoding === 'gb18030') return t('files.encoding.gb18030');
    if (encoding === 'utf-8' || !encoding) {
      return `${t('files.encoding.utf8')}${bom ? ' BOM' : ''}`;
    }
    return t('files.encoding.unknownLabel');
  },

  // Automatic decoding hides the chosen option (the selector shows "auto");
  // knowing whether the detector saw a BOM only matters for the source field.
  encodingSourceForBytes(bytes, decoded) {
    const encoding = decoded && decoded.encoding;
    if (encoding === 'utf-8' && this.hasBytesPrefix(bytes, [0xef, 0xbb, 0xbf])) return 'bom';
    if (encoding === 'utf-16le' && this.hasBytesPrefix(bytes, [0xff, 0xfe])
      && !(this.hasBytesPrefix(bytes, [0xff, 0xfe, 0x00, 0x00]))) return 'bom';
    if (encoding === 'utf-16be' && this.hasBytesPrefix(bytes, [0xfe, 0xff])) return 'bom';
    return 'detected';
  },

  canPreview(f = App.state.openFile) {
    return !!f && f.binary !== true && f.markdown === true
      && f.lossy !== true && f.unsupported !== true && f.encoding !== 'unknown';
  },

  // Structured views are only offered for .json and .csv/.tsv documents whose
  // text round-trips exactly: truncated, lossy or non-UTF-8 bytes must stay on
  // the existing source + read-only banner path instead.
  structuredKind(path) {
    const match = /\.([a-z0-9]+)$/i.exec(String(path || ''));
    if (!match) return null;
    const ext = match[1].toLowerCase();
    if (ext === 'json') return 'json';
    if (ext === 'csv' || ext === 'tsv') return 'csv';
    return null;
  },

  canStructure(f = App.state.openFile) {
    if (!f || f.binary === true || f.isImage === true || f.isPdf === true) return false;
    if (!this.structuredKind(f.path)) return false;
    return f.encoding === 'utf-8' && f.lossy !== true && f.unsupported !== true
      && f.truncated !== true && f.truncatedChar !== true;
  },

  // The header toggle mirrors the Markdown one: preview state offers "source",
  // source state offers "preview". Keeping it here means a language switch and
  // a view switch always produce the same label/icon.
  syncFileViewButton(f = App.state.openFile) {
    const btn = $('#btn-file-view');
    if (!btn) return;
    const available = this.canStructure(f);
    btn.hidden = !available;
    btn.onclick = available ? () => this.toggleFileView() : null;
    if (!available) return;
    const preview = f.viewMode === 'json' || f.viewMode === 'csv';
    const label = btn.querySelector('span');
    const use = btn.querySelector('use');
    const key = preview ? 'files.view.source' : 'files.view.preview';
    if (label) {
      label.textContent = t(key);
      label.setAttribute('data-i18n', key);
    }
    if (use) use.setAttribute('href', preview ? '#i-edit' : '#i-eye');
  },

  encodingBanner(f) {
    if (f.truncated === true) {
      return {
        title: t('files.truncated.title'),
        text: t('files.truncated.banner', {
          size: fmtBytes(f.totalSize ?? f.size),
          // Normally this is TEXT_PREVIEW_BYTES; an unknown-size fallback may
          // have read the 8 MiB cap instead, so report what was returned.
          limit: fmtBytes(f.bytes || TEXT_PREVIEW_BYTES),
        }),
      };
    }
    const label = this.encodingLabel(f);
    if (f.unsupported === true && (f.lossy !== true || f.encoding !== 'unknown')) {
      return { title: t('files.readOnly'), text: t('files.encoding.unsupported', { encoding: label }) };
    }
    // A manual UTF-8 selection on invalid bytes is lossy but still identifies
    // the encoding; say what is wrong instead of claiming it is unknown.
    if (f.encoding === 'utf-8' && f.lossy === true) {
      return { title: t('files.readOnly'), text: t('files.encoding.invalidUtf8') };
    }
    if (f.encoding === 'unknown' || f.lossy === true) {
      return { title: t('files.readOnly'), text: t('files.encoding.unknown') };
    }
    return { title: t('files.readOnly'), text: t('files.encoding.readOnly', { encoding: label }) };
  },

  // Unsupported decoders are disabled in the selector; "auto" always works.
  // The options are static markup, so this only flips their disabled flag.
  syncEncodingOptions() {
    const select = $('#editor-encoding');
    if (!select) return;
    const supported = (typeof AppTextCodec !== 'undefined' && AppTextCodec
      && typeof AppTextCodec.supportedEncodings === 'function')
      ? AppTextCodec.supportedEncodings() : {};
    for (const option of Array.from(select.children || [])) {
      if (!option || option.tagName !== 'OPTION') continue;
      if (option.value === 'auto') option.disabled = false;
      else option.disabled = supported[option.value] !== true;
    }
  },

  editorInfoText(f = {}) {
    if (f.isPdf === true) return this.pdfInfoText(f);
    if (f.isImage === true) return this.imageInfoText(f);
    const { size, mtime, bom, eol, readOnly, encoding } = f;
    const eolLabel = String(eol || 'lf').toUpperCase();
    const label = this.encodingLabel({ encoding: encoding || 'utf-8', bom });
    const text = `${fmtBytes(size)} · ${fmtTime(mtime)} · ${label} · ${eolLabel}`;
    return readOnly ? `${text} · ${t('files.readOnly')}` : text;
  },

  // The save, Markdown and encoding controls plus the read-only banner all
  // depend on the open document. Keeping the rules in one place prevents a
  // stale close or preview toggle from re-enabling them.
  refreshEditorActions() {
    const f = App.state.openFile;
    // An image has no text document: keep Save, encoding, Markdown and the
    // read-only text banner out of the way; the image panel owns its state.
    // A PDF has no text document either: Save, encoding, Markdown, the view
    // toggle and the read-only text banner all stay hidden; the PDF toolbar
    // owns its state.
    const open = !!f && f.binary !== true && f.isImage !== true && f.isPdf !== true;
    const readOnly = open && (f.readOnly === true || f.truncated === true);
    const saving = open && f.saving === true;
    // In a structured preview the textarea still holds the source of truth,
    // so an edit made before switching can be saved without returning to it.
    const structured = open && (f.viewMode === 'json' || f.viewMode === 'csv');
    const save = $('#btn-save');
    if (save) save.hidden = !open || readOnly || saving || (structured && f.dirty !== true);
    const select = $('#editor-encoding');
    if (select) {
      select.hidden = !open || structured;
      select.disabled = open && f.saving === true;
      if (open) {
        this.syncEncodingOptions();
        select.value = f.encodingSource === 'manual' ? f.encoding : 'auto';
      } else {
        select.value = 'auto';
      }
    }
    const md = $('#btn-md-mode');
    if (md) {
      md.hidden = !open || !this.canPreview(f);
      // A manual encoding can invalidate an already open preview (for example
      // GB18030 on a Markdown document). Fall back to source without recursing
      // through setMdMode(), which calls this function again.
      if (md.hidden && f && f.mdMode === 'preview') {
        f.mdMode = 'edit';
        const wrap = $('#editor-wrap');
        if (wrap) wrap.hidden = false;
        this.setMarkdownVisible(false);
      }
    }
    this.syncFileViewButton(f);
    const banner = $('#editor-banner');
    if (!banner) return;
    const bannerText = $('#editor-banner-text');
    const download = $('#editor-banner-download');
    if (!readOnly) {
      banner.hidden = true;
      banner.title = '';
      if (bannerText) bannerText.textContent = '';
      if (download) {
        download.hidden = true;
        download.onclick = null;
      }
      return;
    }
    const notice = this.encodingBanner(f);
    banner.hidden = false;
    banner.title = notice.title;
    if (bannerText) bannerText.textContent = notice.text;
    if (download) {
      download.hidden = f.truncated !== true;
      // Assign instead of addEventListener so repeated refreshes never stack
      // handlers or capture a stale document.
      download.onclick = download.hidden ? null : () => this.download({
        __target: f.__target,
        path: f.path,
        name: this.basename(f.path),
        type: 'file',
      });
    }
  },

  // Static labels are handled by applyI18n(); the banner and info line carry
  // runtime text, so a language switch must re-render them explicitly.
  onLocaleChanged() {
    const f = App.state.openFile;
    if (!f) return;
    // An image panel carries its own info line and error/oversize state, so a
    // language switch must re-render both from the stored dimensions/error.
    if (f.isImage === true) {
      this.applyImageFileChrome(f);
      return;
    }
    if (f.isPdf === true) {
      this.applyPdfChrome(f);
      return;
    }
    $('#editor-info').textContent = this.editorInfoText(f);
    this.refreshEditorActions();
    this.refreshFindText();
    if (typeof applyI18n === 'function') {
      const host = $('#markdown-host');
      if (host) applyI18n(host);
      // Diagram entries carry a runtime aria-label that static i18n misses.
      if (host && typeof host.querySelectorAll === 'function') {
        for (const view of host.querySelectorAll('.md-mermaid-view')) {
          if (view && view.getAttribute && view.getAttribute('role') === 'button') {
            view.setAttribute('aria-label', t('md.mermaidZoom'));
          }
        }
      }
    }
    if (f.viewMode === 'json' || f.viewMode === 'csv') {
      // The parse result and the capped-row notices are runtime text; the tree
      // itself is rebuilt from the live editor value so a locale switch never
      // mixes old and new labels.
      this.renderStructuredView();
    } else if (f.viewMode === 'hex') {
      this.applyStructuredChrome(f);
    }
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

  imageInfoText(f) {
    if (!f) return '';
    const name = f.name || this.basename(f.path);
    const totalSize = f.totalSize ?? f.size ?? 0;
    const parts = [name, fmtBytes(totalSize)];
    if (f.imageWidth > 0 && f.imageHeight > 0) {
      parts.push(t('files.image.dimensions', { w: f.imageWidth, h: f.imageHeight }));
    }
    return parts.filter(Boolean).join(' · ');
  },

  imageStateText(f) {
    const name = f.name || this.basename(f.path);
    if (f.imageError === 'tooLarge') {
      return t('files.image.tooLarge', {
        name,
        size: fmtBytes(f.totalSize ?? f.size ?? 0),
        limit: fmtBytes(IMAGE_PREVIEW_MAX_BYTES),
      });
    }
    if (f.imageError === 'read') {
      return t('files.image.readFailed', { name, message: f.imageErrorMessage || '' });
    }
    if (f.imageError === 'decode') return t('files.image.decodeFailed', { name });
    return '';
  },

  setImageFileMode(mode) {
    const f = App.state.openFile;
    if (!f || f.isImage !== true) return;
    f.imageMode = mode === 'original' ? 'original' : 'fit';
    const panel = $('#image-preview');
    if (panel) panel.className = `image-preview ${f.imageMode}`;
    const stage = $('#image-preview-stage');
    if (stage) stage.className = `image-preview-stage ${f.imageMode}`;
  },

  // The panel carries its own error/loading state; the shared header info is
  // kept in sync so a language switch or a late image load updates both.
  applyImageFileChrome(f) {
    if (!f || f.isImage !== true) return;
    const failed = !!f.imageError;
    const info = $('#image-preview-info');
    if (info) info.textContent = this.imageInfoText(f);
    const header = $('#editor-info');
    if (header) header.textContent = this.imageInfoText(f);
    const stage = $('#image-preview-stage');
    if (stage) stage.hidden = failed;
    const state = $('#image-preview-state');
    if (state) {
      state.hidden = !failed;
      state.textContent = failed ? this.imageStateText(f) : '';
    }
    const fit = $('#image-fit');
    if (fit) fit.hidden = failed;
    const original = $('#image-original');
    if (original) original.hidden = failed;
    const download = $('#image-download');
    if (download) download.hidden = false;
  },

  renderImageFilePreview(f) {
    const panel = $('#image-preview');
    const stage = $('#image-preview-stage');
    const img = $('#image-preview-img');
    if (!panel || !stage || !img) return;
    const fit = $('#image-fit');
    if (fit) fit.onclick = () => this.setImageFileMode('fit');
    const original = $('#image-original');
    if (original) original.onclick = () => this.setImageFileMode('original');
    const download = $('#image-download');
    if (download) {
      download.onclick = () => {
        const current = App.state.openFile;
        if (!current || current.isImage !== true) return;
        this.download({
          __target: current.__target,
          path: current.path,
          name: current.name || this.basename(current.path),
          type: 'file',
        });
      };
    }
    panel.hidden = false;
    img.alt = f.name || this.basename(f.path);
    // Never keep the previous document's bytes in the element while the new
    // state is rendered. The attribute is removed before any handler is
    // attached, and an empty string is never assigned: `img.src = ''` makes a
    // real browser request the current document URL and fire a late error
    // event, which used to overwrite an oversize/read error with 'decode'.
    img.onload = null;
    img.onerror = null;
    img.removeAttribute('src');
    const expected = f.imageDataUrl;
    // Handlers exist only for a document that actually gets a data URL, so an
    // error/oversize state can never be rewritten by a late load/error event.
    if (!f.imageError && expected) {
      img.onload = () => {
        if (App.state.openFile !== f) return;
        if (img.getAttribute('src') !== expected) return;
        f.imageWidth = img.naturalWidth || 0;
        f.imageHeight = img.naturalHeight || 0;
        f.imageError = null;
        f.imageErrorMessage = '';
        this.applyImageFileChrome(f);
      };
      img.onerror = () => {
        if (App.state.openFile !== f) return;
        if (img.getAttribute('src') !== expected) return;
        f.imageError = 'decode';
        f.imageErrorMessage = '';
        img.onload = null;
        img.onerror = null;
        img.removeAttribute('src');
        this.applyImageFileChrome(f);
      };
      img.src = expected;
    }
    this.setImageFileMode(f.imageMode);
    this.applyImageFileChrome(f);
  },

  clearImageFilePreview() {
    const img = $('#image-preview-img');
    if (img) {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
      img.alt = '';
    }
    for (const id of ['image-fit', 'image-original', 'image-download']) {
      const button = $('#' + id);
      if (button) {
        button.onclick = null;
        button.hidden = false;
      }
    }
    const state = $('#image-preview-state');
    if (state) {
      state.textContent = '';
      state.hidden = true;
    }
    const info = $('#image-preview-info');
    if (info) info.textContent = '';
    const stage = $('#image-preview-stage');
    if (stage) {
      stage.className = 'image-preview-stage fit';
      stage.hidden = false;
    }
    const panel = $('#image-preview');
    if (panel) {
      panel.className = 'image-preview fit';
      panel.hidden = true;
    }
  },

  activateImageFilePreview(f) {
    this._mdToken = (this._mdToken || 0) + 1;
    this.clearPdfView();
    this.closeImagePreview();
    this.clearImageFilePreview();
    this.resetStructuredView();
    this.setMarkdownVisible(false);
    $('#markdown-preview').innerHTML = '';
    $('#editor-wrap').hidden = true;
    $('#editor-empty').hidden = true;
    $('#editor-header').hidden = false;
    $('#editor-path').textContent = this.displayPath(f.path);
    $('#editor-path').title = t('files.reveal.title');
    $('#editor-modified').hidden = true;
    $('#gutter').textContent = '';
    const editor = $('#editor');
    editor.value = '';
    editor.disabled = false;
    editor.readOnly = true;
    App.state.openFile = f;
    this.renderImageFilePreview(f);
    this.refreshEditorActions();
  },

  async openImageFile(entry, id, size, imageMime, snapshot) {
    const current = snapshot && snapshot.current;
    const numericSize = Number(size);
    const totalSize = Number.isFinite(numericSize) && numericSize >= 0 ? numericSize : 0;
    const f = {
      __target: id,
      path: entry.path,
      name: entry.name || this.basename(entry.path),
      isImage: true,
      binary: false,
      readOnly: true,
      imageMime,
      imageDataUrl: '',
      imageWidth: 0,
      imageHeight: 0,
      imageMode: 'fit',
      imageError: null,
      imageErrorMessage: '',
      size: totalSize,
      totalSize,
      bytes: totalSize,
      mtime: entry.mtime,
      mode: entry.mode,
      dirty: false,
      saving: false,
    };
    if (App.state.openFile !== current) return;
    this.clearImageFilePreview();
    if (totalSize > IMAGE_PREVIEW_MAX_BYTES) {
      f.imageError = 'tooLarge';
      this.activateImageFilePreview(f);
      return;
    }
    let data;
    try {
      App.setStatus(t('status.opening'));
      // A truncated image is not decodable, so truncate is deliberately absent.
      data = await window.api.fs.read(id, entry.path, {
        encoding: 'base64',
        maxBytes: IMAGE_PREVIEW_MAX_BYTES,
      });
      App.setStatus();
    } catch (e) {
      App.setStatus();
      if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
      if (App.state.openFile !== current) return;
      f.imageError = App.errCode(e) === 'ETOOLARGE' ? 'tooLarge' : 'read';
      f.imageErrorMessage = App.errMsg(e);
      this.activateImageFilePreview(f);
      return;
    }
    if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
    if (App.state.openFile !== current) return;
    if (current && current.dirty
      && (!snapshot.dirtyBeforeRead || snapshot.editorBeforeRead !== $('#editor').value)) return;
    const writtenSize = data.totalSize ?? data.size ?? totalSize;
    f.totalSize = writtenSize;
    f.size = writtenSize;
    f.bytes = data.bytes ?? writtenSize;
    f.mtime = data.mtime ?? entry.mtime;
    f.mode = data.mode ?? entry.mode;
    f.imageDataUrl = `data:${imageMime};base64,${String(data.content || data.base64 || '')}`;
    this.activateImageFilePreview(f);
    try {
      await this.rememberRecent(entry);
    } catch { /* recent files are best-effort */ }
  },

  // ---- read-only in-app PDF preview ----
  // pdf.js is vendored under vendor/pdfjs and imported lazily, so opening any
  // other file never parses the 474 KiB module. The worker and the cMap/font/
  // wasm asset URLs are absolute against document.baseURI; CSP stays 'self'.
  pdfReading() {
    return typeof AppPdfReading !== 'undefined' ? AppPdfReading : null;
  },

  pdfAssetUrl(relative) {
    const base = (typeof document !== 'undefined' && document.baseURI)
      ? document.baseURI
      : 'http://localhost/';
    return new URL(`vendor/pdfjs/${relative}`, base).href;
  },

  // Injectable for the renderer test (a vm context has no dynamic import).
  pdfImport(url) {
    return import(url);
  },

  loadPdfModule() {
    if (this._pdfModulePromise) return this._pdfModulePromise;
    const attempt = this.pdfImport(this.pdfAssetUrl('pdf.min.mjs')).then((mod) => {
      if (!mod || typeof mod.getDocument !== 'function') {
        throw new Error('pdf.js module unavailable');
      }
      if (mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = this.pdfAssetUrl('pdf.worker.min.mjs');
      }
      return mod;
    });
    this._pdfModulePromise = attempt;
    attempt.catch(() => {
      // A failed import is retried on the next open instead of being cached.
      if (this._pdfModulePromise === attempt) this._pdfModulePromise = null;
    });
    return attempt;
  },

  pdfInfoText(f) {
    if (!f) return '';
    const name = f.name || this.basename(f.path);
    return `${name} · ${fmtBytes(f.totalSize ?? f.size ?? 0)}`;
  },

  pdfStateText(f) {
    if (!f || !f.pdfError) return '';
    const name = f.name || this.basename(f.path);
    const limit = this.pdfReading() ? AppPdfReading.MAX_PDF_BYTES : 0;
    let message;
    if (f.pdfError === 'tooLarge') {
      message = t('pdf.tooLarge', {
        name,
        size: fmtBytes(f.totalSize ?? f.size ?? 0),
        limit: fmtBytes(limit),
      });
    } else if (f.pdfError === 'password') {
      message = t('pdf.password', { name });
    } else if (f.pdfError === 'read') {
      message = t('pdf.readFailed', { name, message: f.pdfErrorMessage || '' });
    } else if (f.pdfError === 'render') {
      message = t('pdf.renderFailed', { name, message: f.pdfErrorMessage || '' });
    } else {
      message = t('pdf.invalid', { name });
    }
    return `${message}\n${t('pdf.downloadHint')}`;
  },

  pdfDownload(f) {
    if (!f || f.isPdf !== true) return;
    this.download({
      __target: f.__target,
      path: f.path,
      name: f.name || this.basename(f.path),
      type: 'file',
    });
  },

  bindPdfToolbar() {
    const set = (id, handler) => {
      const button = $('#' + id);
      if (button) button.onclick = handler;
    };
    set('pdf-prev', () => this.gotoPdfPage(-1));
    set('pdf-next', () => this.gotoPdfPage(1));
    set('pdf-zoom-out', () => this.zoomPdf(1 / AppPdfReading.ZOOM_STEP));
    set('pdf-zoom-in', () => this.zoomPdf(AppPdfReading.ZOOM_STEP));
    set('pdf-fit', () => this.fitPdfWidth());
    set('pdf-actual', () => this.actualPdfSize());
    set('pdf-download', () => this.pdfDownload(App.state.openFile));
  },

  // The canvas is displayed at CSS pixels while the backing store keeps the
  // capped device resolution. A constructed stylesheet carries the size so the
  // element never gains a style attribute (no style-src-attr traffic); the
  // element-style fallback only serves environments without constructable
  // stylesheets (the vm-based renderer tests).
  pdfCanvasSheet() {
    if (this._pdfSheet) return this._pdfSheet;
    if (typeof CSSStyleSheet !== 'function') return null;
    try {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync !== 'function') return null;
      sheet.replaceSync('#pdf-canvas { width: 0; height: 0; }');
      const adopted = Array.from((typeof document !== 'undefined' && document.adoptedStyleSheets) || []);
      document.adoptedStyleSheets = adopted.concat(sheet);
      this._pdfSheet = sheet;
      return sheet;
    } catch {
      return null;
    }
  },

  setPdfCanvasSize(width, height) {
    const cssWidth = `${Math.round(width * 100) / 100}px`;
    const cssHeight = `${Math.round(height * 100) / 100}px`;
    const sheet = this.pdfCanvasSheet();
    if (sheet) {
      sheet.replaceSync(`#pdf-canvas { width: ${cssWidth}; height: ${cssHeight}; }`);
      return;
    }
    const canvas = $('#pdf-canvas');
    if (canvas && canvas.style) {
      canvas.style.width = cssWidth;
      canvas.style.height = cssHeight;
    }
  },

  clearPdfCanvasSize() {
    if (this._pdfSheet) {
      this._pdfSheet.replaceSync('#pdf-canvas { width: 0; height: 0; }');
      return;
    }
    const canvas = $('#pdf-canvas');
    if (canvas && canvas.style) {
      canvas.style.width = '';
      canvas.style.height = '';
    }
  },

  // Releasing the backing store is what actually frees the pixels; the CSSOM
  // size only keeps the element from reserving an empty box.
  clearPdfCanvasPixels() {
    const canvas = $('#pdf-canvas');
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
    this.clearPdfCanvasSize();
  },

  // Visibility, labels and disabled states are derived from the open document
  // only; renderPdfPage and the toolbar handlers never write stale flags.
  applyPdfChrome(f) {
    if (!f || f.isPdf !== true) return;
    const failed = !!f.pdfError;
    const loading = f.pdfLoading === true && !failed;
    const total = Number.isFinite(f.totalPages) ? f.totalPages : 0;
    const info = $('#pdf-info');
    if (info) info.textContent = this.pdfInfoText(f);
    const header = $('#editor-info');
    if (header) header.textContent = this.pdfInfoText(f);
    const state = $('#pdf-state');
    if (state) {
      state.hidden = !failed && !loading;
      state.textContent = failed ? this.pdfStateText(f) : loading ? t('pdf.loading') : '';
    }
    const stage = $('#pdf-stage');
    if (stage) stage.hidden = failed || loading || total < 1;
    const page = $('#pdf-page');
    if (page) {
      page.textContent = total > 0
        ? t('pdf.page', { page: AppPdfReading.clampPage(f.page, total), total })
        : '';
    }
    const zoom = $('#pdf-zoom');
    if (zoom) zoom.textContent = `${Math.round((Number(f.scale) || 1) * 100)}%`;
    const prev = $('#pdf-prev');
    if (prev) prev.disabled = failed || loading || total < 1 || f.page <= 1;
    const next = $('#pdf-next');
    if (next) next.disabled = failed || loading || total < 1 || f.page >= total;
    for (const id of ['pdf-zoom-out', 'pdf-zoom-in', 'pdf-fit', 'pdf-actual']) {
      const button = $('#' + id);
      if (button) button.disabled = failed || loading || total < 1;
    }
    const download = $('#pdf-download');
    if (download) {
      download.hidden = false;
      download.onclick = () => this.pdfDownload(App.state.openFile);
    }
    const canvas = $('#pdf-canvas');
    if (failed) {
      // A failed document must not leave the previous page's backing store
      // resident behind the hidden stage (a 750x1000 canvas stayed alive until
      // the next open). Loading may keep the old pixels; any error releases
      // both the backing store and the constructed CSS size.
      this.clearPdfCanvasPixels();
    }
    if (canvas && total > 0 && !failed) {
      canvas.setAttribute('aria-label', t('pdf.canvasLabel', {
        name: f.name || this.basename(f.path),
        page: AppPdfReading.clampPage(f.page, total),
        total,
      }));
    }
  },

  // Returning to Files only schedules one paint frame; a newer show/hide or a
  // closed document cancels it so a stale callback can never resize the canvas.
  cancelPdfPaintFrame() {
    const id = this._pdfPaintRaf;
    this._pdfPaintRaf = 0;
    if (id) this.mdCancelRaf(id);
  },

  // Cancelling the render is enough when only the page is replaced; the parsed
  // document survives a tab switch so returning to Files keeps the page.
  cancelPdfRender() {
    const runtime = this._pdf;
    if (!runtime || !runtime.renderTask) return;
    const task = runtime.renderTask;
    runtime.renderTask = null;
    try { task.cancel(); } catch { /* an already-finished task is fine */ }
  },

  // invalidate=false lets openPdfFile keep the token it is about to use while
  // still destroying the previous document synchronously.
  destroyPdfDocument(invalidate = true) {
    const runtime = this._pdf;
    this._pdf = null;
    if (invalidate) this._pdfToken = (this._pdfToken || 0) + 1;
    if (!runtime) return;
    if (runtime.renderTask) {
      try { runtime.renderTask.cancel(); } catch { /* already finished */ }
    }
    const task = runtime.loadingTask;
    try {
      if (task && typeof task.destroy === 'function') task.destroy();
      else if (runtime.doc && typeof runtime.doc.destroy === 'function') runtime.doc.destroy();
    } catch { /* a destroyed document must not break the next open */ }
  },

  // Drop every pixel and label so a closed/oversized PDF never leaves the
  // previous document's canvas visible behind a new panel state.
  clearPdfView() {
    this.cancelPdfPaintFrame();
    this.destroyPdfDocument();
    const panel = $('#pdf-view');
    if (panel) panel.hidden = true;
    const stage = $('#pdf-stage');
    if (stage) stage.hidden = true;
    const state = $('#pdf-state');
    if (state) {
      state.hidden = true;
      state.textContent = '';
    }
    for (const id of ['pdf-info', 'pdf-page', 'pdf-zoom']) {
      const node = $('#' + id);
      if (node) node.textContent = '';
    }
    const canvas = $('#pdf-canvas');
    if (canvas) {
      // CSSOM only: the backing store is freed without a style attribute.
      this.clearPdfCanvasPixels();
      canvas.setAttribute('aria-label', t('pdf.canvas'));
    }
  },

  activatePdfView(f) {
    this._mdToken = (this._mdToken || 0) + 1;
    this.closeImagePreview();
    this.clearImageFilePreview();
    this.resetStructuredView();
    this.setMarkdownVisible(false);
    $('#markdown-preview').innerHTML = '';
    $('#editor-wrap').hidden = true;
    $('#editor-empty').hidden = true;
    $('#editor-header').hidden = false;
    $('#editor-path').textContent = this.displayPath(f.path);
    $('#editor-path').title = t('files.reveal.title');
    $('#editor-modified').hidden = true;
    $('#gutter').textContent = '';
    const editor = $('#editor');
    editor.value = '';
    editor.disabled = false;
    editor.readOnly = true;
    App.state.openFile = f;
    const panel = $('#pdf-view');
    if (panel) panel.hidden = false;
    this.bindPdfToolbar();
    this.applyPdfChrome(f);
    this.refreshEditorActions();
  },

  async openPdfFile(entry, id, size, snapshot) {
    const current = snapshot && snapshot.current;
    const numericSize = Number(size);
    const totalSize = Number.isFinite(numericSize) && numericSize >= 0 ? numericSize : 0;
    const f = {
      __target: id,
      path: entry.path,
      name: entry.name || this.basename(entry.path),
      isPdf: true,
      binary: false,
      isImage: false,
      viewMode: 'pdf',
      readOnly: true,
      size: totalSize,
      totalSize,
      bytes: totalSize,
      page: 1,
      totalPages: 0,
      scale: 1,
      pdfFitWidth: true,
      pdfLoading: false,
      pdfError: null,
      pdfErrorMessage: '',
      mtime: entry.mtime,
      mode: entry.mode,
      dirty: false,
      saving: false,
    };
    // Invalidate the previous document before the read: its render callbacks
    // must be no-ops even while the new bytes are still in flight.
    const token = (this._pdfToken = (this._pdfToken || 0) + 1);
    this.cancelPdfPaintFrame();
    this.destroyPdfDocument(false);
    this.cancelPdfRender();
    if (App.state.openFile !== current) return;
    if (totalSize > AppPdfReading.MAX_PDF_BYTES) {
      f.pdfError = 'tooLarge';
      this.activatePdfView(f);
      return;
    }
    let data;
    try {
      App.setStatus(t('status.opening'));
      // A truncated PDF is not decodable, so truncate is deliberately absent.
      data = await window.api.fs.read(id, entry.path, {
        encoding: 'base64',
        maxBytes: AppPdfReading.MAX_PDF_BYTES,
      });
      App.setStatus();
    } catch (e) {
      App.setStatus();
      if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
      if (App.state.openFile !== current || token !== this._pdfToken) return;
      f.pdfError = App.errCode(e) === 'ETOOLARGE' ? 'tooLarge' : 'read';
      f.pdfErrorMessage = App.errMsg(e);
      this.activatePdfView(f);
      return;
    }
    if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
    if (App.state.openFile !== current || token !== this._pdfToken) return;
    if (current && current.dirty
      && (!snapshot.dirtyBeforeRead || snapshot.editorBeforeRead !== $('#editor').value)) return;
    const writtenSize = data.totalSize ?? data.size ?? totalSize;
    f.totalSize = writtenSize;
    f.size = writtenSize;
    f.bytes = data.bytes ?? writtenSize;
    f.mtime = data.mtime ?? entry.mtime;
    f.mode = data.mode ?? entry.mode;
    const bytes = AppPdfReading.base64ToBytes(String(data.content || data.base64 || ''));
    if (!bytes || bytes.length === 0) {
      f.pdfError = 'invalid';
      this.activatePdfView(f);
      return;
    }
    this.activatePdfView(f);
    await this.loadPdfDocument(f, bytes, token);
    try {
      await this.rememberRecent(entry);
    } catch { /* recent files are best-effort */ }
  },

  async loadPdfDocument(f, bytes, token) {
    f.pdfLoading = true;
    this.applyPdfChrome(f);
    let module;
    try {
      module = await this.loadPdfModule();
    } catch (e) {
      if (token !== this._pdfToken || App.state.openFile !== f) return;
      f.pdfLoading = false;
      f.pdfError = 'invalid';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
      return;
    }
    if (token !== this._pdfToken || App.state.openFile !== f) return;
    let task;
    try {
      task = module.getDocument({
        data: bytes,
        cMapUrl: this.pdfAssetUrl('cmaps/'),
        cMapPacked: true,
        standardFontDataUrl: this.pdfAssetUrl('standard_fonts/'),
        wasmUrl: this.pdfAssetUrl('wasm/'),
        // v6 bundles a JS fallback for JPEG2000/JBIG2; keeping wasm off avoids
        // any wasm-src CSP dependency. `isEvalSupported` was removed in v6.
        useWasm: false,
        useWorkerFetch: true,
      });
    } catch (e) {
      if (token !== this._pdfToken || App.state.openFile !== f) return;
      f.pdfLoading = false;
      f.pdfError = 'invalid';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
      return;
    }
    const runtime = {
      token, loadingTask: task, doc: null, renderTask: null, paintInterrupted: false,
    };
    this._pdf = runtime;
    let passwordRequested = false;
    task.onPassword = (updatePassword) => {
      passwordRequested = true;
      // Rejecting the callback settles the loading promise instead of leaving
      // an invisible native password prompt (or a hang) in the app.
      updatePassword(new Error('password-required'));
    };
    try {
      const doc = await task.promise;
      if (token !== this._pdfToken || App.state.openFile !== f) {
        try { if (doc && typeof doc.destroy === 'function') doc.destroy(); } catch { /* stale */ }
        return;
      }
      if (passwordRequested) {
        try { doc.destroy(); } catch { /* best effort */ }
        f.pdfLoading = false;
        f.pdfError = 'password';
        this.applyPdfChrome(f);
        return;
      }
      runtime.doc = doc;
      f.totalPages = Number.isFinite(doc.numPages) ? doc.numPages : 0;
      f.page = AppPdfReading.clampPage(1, f.totalPages);
      f.pdfLoading = false;
      this.applyPdfChrome(f);
      await this.renderPdfPage(f, token);
    } catch (e) {
      if (token !== this._pdfToken || App.state.openFile !== f) return;
      f.pdfLoading = false;
      f.pdfError = passwordRequested || (e && e.name === 'PasswordException')
        ? 'password' : 'invalid';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
    }
  },

  async renderPdfPage(f, token) {
    const runtime = this._pdf;
    const canvas = $('#pdf-canvas');
    if (!runtime || runtime.token !== token || !runtime.doc || !canvas) return;
    if (token !== this._pdfToken || App.state.openFile !== f) return;
    const stage = $('#pdf-stage');
    // A hidden Files page has a 0-width stage. Fitting against it would clamp
    // to the 25% floor and report nothing, so defer instead; onViewShown
    // repaints once the tab is laid out again.
    if (!stage || !(Number(stage.clientWidth) > 0)) {
      runtime.paintInterrupted = true;
      return;
    }
    this.cancelPdfRender();
    // Page/zoom presses can stack: each call supersedes the previous chain.
    // The serial guard stops a slower getPage() from resizing or repainting the
    // canvas after a newer render already owns it (the token only covers file
    // switches, not page switches within one document).
    const serial = (runtime.renderSerial || 0) + 1;
    runtime.renderSerial = serial;
    const current = () => runtime === this._pdf && runtime.renderSerial === serial
      && token === this._pdfToken && App.state.openFile === f;
    let page;
    try {
      page = await runtime.doc.getPage(f.page);
    } catch (e) {
      if (!current()) return;
      f.pdfError = 'render';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
      return;
    }
    if (!current()) return;
    // The tab can be hidden while getPage() is pending; resizing the canvas
    // now would blank it behind the terminal and repaint at a stale width.
    const stageWidth = Number(stage.clientWidth);
    if (!(stageWidth > 0)) {
      runtime.paintInterrupted = true;
      return;
    }
    const outer = page.getViewport({ scale: 1 });
    const pageWidth = outer && outer.width > 0 ? outer.width : 0;
    const usableWidth = Math.max(1, stageWidth - 24);
    const scale = f.pdfFitWidth
      ? AppPdfReading.fitWidthScale(pageWidth, usableWidth)
      : AppPdfReading.zoomScale(Number(f.scale) || 1, 1);
    f.scale = scale;
    const viewport = page.getViewport({ scale });
    const dpr = Math.min(Math.max(Number(typeof window !== 'undefined' && window.devicePixelRatio) || 1, 1), 2);
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    // CSSOM sizing only: the canvas is displayed at its CSS pixel size while
    // the backing store keeps the capped device-pixel resolution.
    this.setPdfCanvasSize(viewport.width, viewport.height);
    if (stage) stage.hidden = false;
    let context = null;
    try { context = canvas.getContext('2d'); } catch { context = null; }
    if (!context) {
      f.pdfError = 'render';
      f.pdfErrorMessage = 'canvas 2d unavailable';
      this.applyPdfChrome(f);
      return;
    }
    let task;
    try {
      task = page.render({
        canvasContext: context,
        viewport,
        transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      });
    } catch (e) {
      if (!current()) return;
      f.pdfError = 'render';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
      return;
    }
    runtime.renderTask = task;
    try {
      await task.promise;
      if (runtime.renderTask === task) runtime.renderTask = null;
      if (!current()) return;
      runtime.paintInterrupted = false;
      this.applyPdfChrome(f);
    } catch (e) {
      if (runtime.renderTask === task) runtime.renderTask = null;
      if (!current()) return;
      if (e && e.name === 'RenderingCancelledException') return;
      f.pdfError = 'render';
      f.pdfErrorMessage = App.errMsg(e);
      this.applyPdfChrome(f);
    }
  },

  gotoPdfPage(delta) {
    const f = App.state.openFile;
    const runtime = this._pdf;
    if (!f || f.isPdf !== true || !runtime || !runtime.doc) return;
    const next = AppPdfReading.clampPage((Number(f.page) || 1) + Number(delta || 0), f.totalPages);
    if (next === f.page) return;
    f.page = next;
    this.applyPdfChrome(f);
    this.renderPdfPage(f, runtime.token);
  },

  zoomPdf(factor) {
    const f = App.state.openFile;
    const runtime = this._pdf;
    if (!f || f.isPdf !== true || !runtime || !runtime.doc) return;
    f.pdfFitWidth = false;
    f.scale = AppPdfReading.zoomScale(Number(f.scale) || 1, factor);
    this.applyPdfChrome(f);
    this.renderPdfPage(f, runtime.token);
  },

  fitPdfWidth() {
    const f = App.state.openFile;
    const runtime = this._pdf;
    if (!f || f.isPdf !== true || !runtime || !runtime.doc) return;
    f.pdfFitWidth = true;
    this.renderPdfPage(f, runtime.token);
  },

  actualPdfSize() {
    const f = App.state.openFile;
    const runtime = this._pdf;
    if (!f || f.isPdf !== true || !runtime || !runtime.doc) return;
    f.pdfFitWidth = false;
    f.scale = 1;
    this.applyPdfChrome(f);
    this.renderPdfPage(f, runtime.token);
  },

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
    // The common case is a row that is already on screen (terminal link into
    // the current directory). Flash it without a realpath round trip; a
    // collapsed subtree or an unknown path still takes the full path below.
    const visible = this._treeTargetId === id && $('#tree')
      && $('#tree').querySelector(`.tree-node[data-path="${CSS.escape(target)}"]`);
    if (visible && visible.isConnected && visible.offsetParent !== null) {
      this.select({ path: target, name: this.basename(target), type: 'file' }, visible);
      visible.classList.remove('located');
      void visible.offsetWidth;
      visible.classList.add('located');
      this.scrollTreeTo(visible);
      return;
    }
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
    await this.openFile({ __target: id, path: abs, name: this.basename(abs), type: 'file', size: info.size });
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
    this.cancelScrollRestore();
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

  async confirmDiscardCurrent() {
    const f = App.state.openFile;
    if (!f || !f.dirty) return true;
    return App.confirm({
      title: t('discard.title'),
      message: t('discard.msg'),
      danger: true,
      okLabel: t('discard.ok'),
    });
  },

  async _sizeForOpen(id, entry) {
    const raw = entry && entry.size;
    const candidate = raw === '' || raw == null ? NaN : Number(raw);
    if (Number.isFinite(candidate) && candidate >= 0) return candidate;
    try {
      const info = await window.api.fs.stat(id, entry.path);
      const size = Number(info && info.size);
      if (Number.isFinite(size) && size >= 0) return size;
    } catch { /* an unreadable stat still gets one bounded full-size read */ }
    return FULL_TEXT_READ_BYTES;
  },

  async openFile(entry) {
    const id = this.targetId();
    if (!entry || (entry.__target && entry.__target !== id) || !this.isTargetAlive(id)) return;
    entry.__target = id;
    const current = App.state.openFile;
    // Reopening a dirty visible document stays a no-op. A clean document is
    // reloaded so an external edit can be picked up without closing the tab.
    if (current && current.__target === id && current.path === entry.path) {
      if (current.dirty) return;
      // A PDF keeps its own page/zoom and its bytes are read-only: clicking
      // the same row again must neither reset the view nor issue a second
      // bounded read. An error state stays retryable, and a close/reopen
      // builds a fresh document that starts at page 1 again.
      if (current.isPdf === true && AppPdfReading.isPdfName(entry.path)
        && !current.pdfError) return;
      // Re-clicking an unchanged document must not re-read it: on a slow link
      // a multi-megabyte file otherwise freezes the click. One stat is cheap
      // and still detects external edits through mtime + size; anything
      // uncertain falls through to the existing reload path.
      if (current.isPdf !== true && current.isImage !== true
        && current.mtime != null && current.totalSize != null) {
        let info = null;
        try { info = await window.api.fs.stat(id, entry.path); } catch { info = null; }
        if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
        if (info && info.type === 'file'
          && Number(info.mtime) === Number(current.mtime)
          && Number(info.size) === Number(current.totalSize)) return;
      }
    } else if (current && current.dirty) {
      if (!(await this.confirmDiscardCurrent())) return;
      // Switching target while the confirmation was open invalidates this open.
      if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
    }
    const size = await this._sizeForOpen(id, entry);
    if (entry.__target !== id || this.targetId() !== id || !this.isTargetAlive(id)) return;
    // Capture the pre-read state after any discard confirmation. A dirty
    // document that the user explicitly discarded must still be replaceable,
    // while new typing during the read has to win over the stale response.
    const dirtyBeforeRead = current ? current.dirty === true : false;
    const editorBeforeRead = current ? $('#editor').value : null;
    const imageMime = this.mimeFor(entry.path);
    if (imageMime) {
      await this.openImageFile(entry, id, size, imageMime, {
        current, dirtyBeforeRead, editorBeforeRead,
      });
      return;
    }
    // PDFs are read-only canvas previews, never hex dumps. The branch sits in
    // front of the shared text/hex read so isBinaryName() keeps its meaning for
    // every other caller.
    if (AppPdfReading.isPdfName(entry.path)) {
      await this.openPdfFile(entry, id, size, {
        current, dirtyBeforeRead, editorBeforeRead,
      });
      return;
    }
    // Read the raw bytes so the renderer, not the bridge, owns decoding. That
    // lets the user switch encodings without another SFTP round trip.
    const options = {
      encoding: 'base64',
      maxBytes: size > FULL_TEXT_READ_BYTES ? TEXT_PREVIEW_BYTES : FULL_TEXT_READ_BYTES,
      truncate: true,
    };
    try {
      App.setStatus(t('status.opening'));
      const data = await window.api.fs.read(id, entry.path, options);
      App.setStatus();
      // The user may have switched connections while the read was in flight;
      // opening the old session's file would mislabel the new workspace.
      if (entry.__target !== id || !this.isTargetAlive(id)) return;
      // A newer document won the race, or the previous document gained edits
      // after the snapshot above. Never replace either with this stale read.
      if (App.state.openFile !== current) return;
      if (current && current.dirty
        && (!dirtyBeforeRead || editorBeforeRead !== $('#editor').value)) return;
      const rawBytes = decodeBase64Bytes(String(data.content || data.base64 || ''));
      const decoded = AppTextCodec.decode(rawBytes, { truncated: data.truncated === true });
      const totalSize = data.totalSize ?? data.size ?? rawBytes.length;
      // Binary files used to stop at a toast. They now open a read-only hex
      // dump of the leading 64 KiB with a download escape hatch; Save and the
      // encoding/Markdown controls are hidden by refreshEditorActions().
      // A known binary extension wins even when the bytes happen to look like
      // text, so the view stays predictable; a 0-byte .bin therefore shows the
      // hex empty state (files.hex.empty) instead of an empty editor.
      if (decoded.binary || AppFileViews.isBinaryName(entry.path)) {
        await this.openHexFile(entry, id, rawBytes, {
          totalSize,
          mtime: data.mtime,
          mode: data.mode,
          truncated: data.truncated === true,
        });
        return;
      }
      const markdown = this.isMarkdown(entry.path);
      const eolInfo = this.detectEol(decoded.text);
      const content = this.normalizeEol(decoded.text);
      const truncated = data.truncated === true;
      const lossy = decoded.lossy === true;
      const unsupported = decoded.unsupported === true;
      const encoding = decoded.encoding;
      // Only clean UTF-8 can be written back. UTF-16, GB18030 and damaged
      // text remain readable in the textarea but never reach save().
      const editable = encoding === 'utf-8' && !lossy && !unsupported
        && !truncated && decoded.truncatedChar !== true;
      const readOnly = !editable;
      const canPreview = markdown && !lossy && !unsupported && encoding !== 'unknown';
      // Drop the previous document's preview before anything of the new file
      // is shown: the old tree can hold megabytes of image data URLs, and the
      // token bump invalidates SFTP reads that are still in flight for it.
      // Done after the read succeeds so a failed open never blanks the view.
      this._mdToken++;
      this.clearPdfView();
      this.closeImagePreview();
      this.clearImageFilePreview();
      this.resetStructuredView();
      this.setMarkdownVisible(false);
      $('#markdown-preview').innerHTML = '';
      App.state.openFile = {
        __target: id,
        path: entry.path, content, original: content,
        binary: false, size: totalSize, totalSize, bytes: data.bytes ?? rawBytes.length,
        truncated, readOnly,
        encoding, encodingSource: this.encodingSourceForBytes(rawBytes, decoded),
        lossy, unsupported, truncatedChar: decoded.truncatedChar === true,
        rawBytes, viewMode: 'source',
        mtime: data.mtime, mode: data.mode, dirty: false, saving: false,
        markdown, mdMode: canPreview ? 'preview' : 'edit',
        // Per-document image data URLs; released with the openFile object.
        mdImageCache: new Map(),
        eol: eolInfo.eol, mixedEol: eolInfo.mixedEol, bom: decoded.bom === true,
      };
      $('#editor-empty').hidden = true;
      $('#editor-header').hidden = false;
      $('#editor-wrap').hidden = false;
      $('#editor-path').textContent = this.displayPath(entry.path);
      $('#editor-path').title = t('files.reveal.title');
      $('#editor-info').textContent = this.editorInfoText(App.state.openFile);
      $('#editor-modified').hidden = true;
      const editor = $('#editor');
      editor.value = content;
      editor.disabled = false;
      // readOnly (not disabled) keeps selection/copy available; Save and the
      // Markdown toggle are handled centrally by refreshEditorActions().
      editor.readOnly = readOnly;
      this.refreshEditorActions();
      this.updateGutter();
      // JSON/CSV open in the read-only structured view, mirroring Markdown's
      // preview-first default. The editor stays loaded underneath so a toggle
      // to source can never lose text.
      const structured = this.canStructure(App.state.openFile)
        ? this.structuredKind(entry.path) : null;
      if (structured) this.setFileViewMode(structured);
      else if (this.canPreview(App.state.openFile)) this.setMdMode('preview');
      else if (!markdown && !readOnly) editor.focus();
      await this.rememberRecent(entry);
    } catch (e) {
      App.setStatus();
      App.toast(App.errMsg(e), { type: 'error', title: t('files.openFailed') });
    }
  },

  // Re-decode the bytes already in memory; the file is never re-read here.
  // Manual UTF-16/GB18030 choices (and lossy UTF-8) stay read-only because
  // save() only writes UTF-8. Replacing the textarea discards unsaved edits, so
  // a dirty document needs explicit confirmation first. The selector is
  // restored on cancel or on a decode that cannot be applied.
  async setEditorEncoding(value) {
    const f = App.state.openFile;
    const select = $('#editor-encoding');
    const previous = f && f.encodingSource === 'manual' ? f.encoding : 'auto';
    if (!f || f.binary || f.isImage === true || !f.rawBytes || typeof AppTextCodec === 'undefined') {
      if (select) select.value = previous;
      return false;
    }
    // A write in flight has already snapshotted the old text. Re-decoding now
    // would make the editor and disk disagree, so reject the switch.
    if (f.saving === true) {
      if (select) select.value = previous;
      return false;
    }
    const target = value && value !== 'auto' ? value : 'auto';
    if (target === previous) {
      if (select) select.value = previous;
      return false;
    }
    if (f.dirty) {
      const ok = await App.confirm({
        title: t('files.encoding.switchTitle'),
        message: t('files.encoding.switchMsg', { name: this.basename(f.path) }),
        danger: true,
        okLabel: t('files.encoding.switchOk'),
      });
      if (!ok) {
        if (App.state.openFile === f && select) select.value = previous;
        return false;
      }
      // The file may have been closed or replaced while the dialog was open;
      // never apply this decode to the new document or its selector.
      if (App.state.openFile !== f) return false;
    }
    const manual = target !== 'auto';
    let decoded;
    try {
      decoded = AppTextCodec.decode(f.rawBytes, {
        encoding: manual ? target : 'auto',
        truncated: f.truncated === true,
      });
    } catch {
      if (select) select.value = previous;
      return false;
    }
    if (decoded.binary) {
      if (select) select.value = previous;
      return false;
    }
    f.encoding = decoded.encoding;
    f.encodingSource = manual ? 'manual' : this.encodingSourceForBytes(f.rawBytes, decoded);
    f.lossy = decoded.lossy === true;
    f.unsupported = decoded.unsupported === true;
    f.truncatedChar = decoded.truncatedChar === true;
    f.bom = decoded.bom === true;
    const content = this.normalizeEol(decoded.text);
    f.content = content;
    f.original = content;
    f.dirty = false;
    const eolInfo = this.detectEol(decoded.text);
    f.eol = eolInfo.eol;
    f.mixedEol = eolInfo.mixedEol;
    f.readOnly = !(f.encoding === 'utf-8' && !f.lossy && !f.unsupported
      && !f.truncated && !f.truncatedChar);
    const editor = $('#editor');
    editor.value = content;
    editor.readOnly = f.readOnly;
    $('#editor-modified').hidden = true;
    $('#editor-info').textContent = this.editorInfoText(f);
    const wasPreview = f.mdMode === 'preview';
    if (f.markdown && wasPreview && this.canPreview(f)) this.setMdMode('preview');
    else if (f.markdown && wasPreview) this.setMdMode('edit');
    else {
      this.refreshEditorActions();
      this.updateGutter();
    }
    // A manual encoding can make the bytes ineligible for a structured view
    // (UTF-16/GB18030/lossy). Fall back to the source textarea instead of
    // leaving a stale tree over a document that can no longer be parsed.
    if (f.viewMode === 'json' || f.viewMode === 'csv') {
      if (this.canStructure(f)) this.renderStructuredView();
      else this.setFileViewMode('source');
    }
    return true;
  },

  setMdMode(mode) {
    const f = App.state.openFile;
    if (!f || f.isImage === true || !f.markdown) return;
    if (!this.canPreview(f)) mode = 'edit';
    const wasPreview = f.mdMode === 'preview';
    const preview = mode === 'preview';
    // Remember where the reader was before swapping which surface owns the
    // viewport; restorePreviewScroll/renderMarkdownPreview apply it afterwards.
    if (preview && !wasPreview) {
      this.captureSourceScroll();
      // The next restore must start from the source position. Re-renders while
      // already in preview never set this flag.
      f.mdScroll = { ...(f.mdScroll || {}), fromSource: true };
    } else if (!preview && wasPreview) {
      this.capturePreviewScroll();
    }
    f.mdMode = preview ? 'preview' : 'edit';
    $('#editor-wrap').hidden = preview;
    this.setMarkdownVisible(preview);
    // Saving stays available in preview for editable documents; the centralized
    // action refresh hides it again for read-only/truncated files.
    this.refreshEditorActions();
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
      this.restoreEditorScroll();
      if (!f.readOnly) $('#editor').focus();
    }
  },

  toggleMdMode() {
    const f = App.state.openFile;
    if (!f || !f.markdown) return;
    this.setMdMode(f.mdMode === 'preview' ? 'edit' : 'preview');
  },

  // ---- read-only structured (JSON/CSV) and hex views ----
  // Every mode is derived from the open document; nothing is persisted. The
  // textarea keeps the live text even while a preview hides it, so toggling
  // back to source never loses edits.
  setFileViewMode(mode) {
    const f = App.state.openFile;
    if (!f || f.isImage === true || f.isPdf === true) return;
    let next = mode;
    if (next === 'json' || next === 'csv') {
      if (!this.canStructure(f) || this.structuredKind(f.path) !== next) next = 'source';
    } else if (next === 'hex') {
      if (f.binary !== true) next = 'source';
    } else {
      next = 'source';
    }
    f.viewMode = next;
    const preview = next !== 'source';
    const wrap = $('#editor-wrap');
    if (wrap) wrap.hidden = preview;
    this.setMarkdownVisible(false);
    const panel = $('#structured-view');
    if (panel) panel.hidden = !preview;
    this.refreshEditorActions();
    if (next === 'json' || next === 'csv') this.renderStructuredView();
    else if (next === 'hex') this.renderHexView(f);
    if (!preview) {
      this.updateGutter();
      if (!f.readOnly) $('#editor').focus();
    }
  },

  toggleFileView() {
    const f = App.state.openFile;
    if (!f || !this.canStructure(f)) return;
    if (f.viewMode === 'source') this.setFileViewMode(this.structuredKind(f.path));
    else this.setFileViewMode('source');
  },

  resetStructuredView() {
    const panel = $('#structured-view');
    if (panel) {
      panel.hidden = true;
      panel.className = 'structured-view';
    }
    const body = $('#structured-body');
    if (body) body.replaceChildren();
    const info = $('#structured-info');
    if (info) info.textContent = '';
    const state = $('#structured-state');
    if (state) {
      state.textContent = '';
      state.hidden = true;
    }
    const download = $('#structured-download');
    if (download) {
      download.hidden = true;
      download.onclick = null;
    }
  },

  // The live textarea value is the source of truth, exactly like Markdown.
  // A failed parse clears the old tree first and explains the problem in the
  // status line instead of leaving stale content behind.
  renderStructuredView() {
    const f = App.state.openFile;
    const body = $('#structured-body');
    if (!f || !body || (f.viewMode !== 'json' && f.viewMode !== 'csv')) return;
    this.applyStructuredChrome(f);
    body.replaceChildren();
    const state = $('#structured-state');
    if (state) {
      state.hidden = true;
      state.textContent = '';
    }
    const panel = $('#structured-view');
    if (panel) panel.hidden = false;
    const text = $('#editor').value;
    if (f.viewMode === 'json') {
      const parsed = AppFileViews.parseJson(text);
      if (!parsed.ok) {
        this.showStructuredError(parsed);
        return;
      }
      const tree = el('ul', { class: 'json-tree' });
      // `skipped` is only set when a child is actually dropped because the
      // budget ran out, so exactly 5000 rendered nodes never warn.
      const budget = { left: 5000, skipped: false };
      tree.append(this.renderJsonNode(parsed.value, null, 1, budget));
      body.append(tree);
      if (budget.skipped) {
        body.append(el('p', { class: 'structured-note' },
          t('files.view.treeCapped', { n: 5000 })));
      }
      return;
    }
    // A .tsv file is tab-separated by definition; other delimited files keep
    // auto-sniffing so a misnamed .csv still renders as its real shape.
    const parsed = AppFileViews.parseDelimited(
      text,
      /\.tsv$/i.test(f.path || '') ? { delimiter: '\t' } : undefined,
    );
    if (!parsed.ok) {
      this.showStructuredError(parsed);
      return;
    }
    body.append(this.renderCsvTable(parsed));
    const info = $('#structured-info');
    if (info) {
      const delimiter = parsed.delimiter === ';' ? 'files.view.delimiterSemicolon'
        : parsed.delimiter === '\t' ? 'files.view.delimiterTab' : 'files.view.delimiterComma';
      info.textContent = `${t('files.view.csvInfo', { rows: parsed.totalRows, cols: parsed.totalCols })} · ${t(delimiter)}`;
    }
    if (state) {
      const notices = [];
      if (parsed.rowsTruncated) {
        notices.push(t('files.view.rowsCapped', {
          n: AppFileViews.LIMITS.CSV_ROWS, total: parsed.totalRows,
        }));
      }
      if (parsed.colsTruncated) {
        notices.push(t('files.view.colsCapped', { n: AppFileViews.LIMITS.CSV_COLS }));
      }
      if (parsed.cellsTruncated) notices.push(t('files.view.cellsCapped'));
      state.hidden = notices.length === 0;
      state.textContent = notices.join('\n');
    }
  },

  showStructuredError(result) {
    const state = $('#structured-state');
    if (!state) return;
    let text;
    if (result && result.reason === 'empty') text = t('files.view.empty');
    else if (result && result.message === 'empty') text = t('files.view.empty');
    else if (result && result.message === 'too-deep') text = t('files.view.tooDeep');
    else if (result && result.message === 'too-complex') text = t('files.view.tooComplex');
    else if (result && result.line != null && result.column != null) {
      text = t('files.view.jsonErrorAt', {
        line: result.line, column: result.column, message: result.message || '',
      });
    } else {
      text = t('files.view.jsonError', { message: (result && result.message) || '' });
    }
    state.hidden = false;
    state.textContent = text;
  },

  // Each rendered value (branch or leaf) consumes one unit of the 5000-node
  // budget. The parser already rejects deeper/huger documents, so this walk is
  // bounded in both dimensions.
  renderJsonNode(value, key, depth, budget) {
    const li = el('li', { class: 'json-node' });
    if (value !== null && typeof value === 'object') {
      budget.left -= 1;
      const isArray = Array.isArray(value);
      const entries = isArray
        ? value.map((child, index) => [String(index), child])
        : Object.keys(value).map((name) => [name, value[name]]);
      const details = el('details', { class: 'json-branch' });
      if (depth <= 2) details.setAttribute('open', '');
      const summary = el('summary', {});
      if (key !== null) summary.append(el('span', { class: 'json-key' }, `${key}: `));
      summary.append(el('span', { class: 'json-shape' },
        isArray ? `[${entries.length}]` : `{${entries.length}}`));
      details.append(summary);
      const list = el('ul', { class: 'json-tree' });
      for (const [childKey, child] of entries) {
        if (budget.left <= 0) {
          budget.skipped = true;
          break;
        }
        list.append(this.renderJsonNode(child, childKey, depth + 1, budget));
      }
      details.append(list);
      li.append(details);
      return li;
    }
    budget.left -= 1;
    if (key !== null) li.append(el('span', { class: 'json-key' }, `${key}: `));
    let cls = 'json-null';
    let text = 'null';
    if (typeof value === 'string') {
      cls = 'json-string';
      text = JSON.stringify(value);
    } else if (typeof value === 'number') {
      cls = 'json-number';
      text = String(value);
    } else if (typeof value === 'boolean') {
      cls = 'json-boolean';
      text = String(value);
    }
    li.append(el('span', { class: cls }, text));
    return li;
  },

  // The first physical row is the header and counts as line 1; data rows are
  // numbered from 2 so the gutter matches a text editor's line numbers.
  renderCsvTable(parsed) {
    const table = el('table', { class: 'csv-table' });
    const rows = parsed.rows || [];
    const cols = parsed.totalCols || 0;
    const thead = el('thead', {});
    const headRow = el('tr', {});
    headRow.append(el('th', { class: 'csv-rownum', scope: 'col' }, '1'));
    const header = rows[0] || [];
    for (let c = 0; c < cols; c += 1) {
      headRow.append(el('th', { scope: 'col' }, header[c] ?? ''));
    }
    thead.append(headRow);
    table.append(thead);
    const tbody = el('tbody', {});
    for (let r = 1; r < rows.length; r += 1) {
      const tr = el('tr', {});
      tr.append(el('th', { class: 'csv-rownum', scope: 'row' }, String(r + 1)));
      for (let c = 0; c < cols; c += 1) tr.append(el('td', {}, rows[r][c] ?? ''));
      tbody.append(tr);
    }
    table.append(tbody);
    return table;
  },

  renderHexView(f = App.state.openFile) {
    const body = $('#structured-body');
    if (!f || !body || f.viewMode !== 'hex') return;
    this.applyStructuredChrome(f);
    body.replaceChildren();
    const bytes = f.rawBytes || new Uint8Array(0);
    const formatted = AppFileViews.formatHex(bytes, {
      limit: AppFileViews.LIMITS.HEX_BYTES,
    });
    if (!formatted.lines.length) return;
    const pre = el('pre', { class: 'hex-dump' });
    pre.textContent = formatted.lines.join('\n');
    body.append(pre);
  },

  // Binary documents never enter the textarea path: there is no decoding and
  // no save. The shared header and the structured panel carry all state.
  async openHexFile(entry, id, rawBytes, meta = {}) {
    const bytes = rawBytes instanceof Uint8Array ? rawBytes : Uint8Array.from(rawBytes || []);
    const totalSize = Number.isFinite(Number(meta.totalSize))
      ? Number(meta.totalSize) : bytes.length;
    const f = {
      __target: id,
      path: entry.path,
      name: entry.name || this.basename(entry.path),
      binary: true,
      isImage: false,
      viewMode: 'hex',
      readOnly: true,
      size: totalSize,
      totalSize,
      bytes: bytes.length,
      mtime: meta.mtime ?? entry.mtime,
      mode: meta.mode ?? entry.mode,
      truncated: meta.truncated === true,
      rawBytes: bytes,
      encoding: 'binary',
      encodingSource: 'detected',
      lossy: false,
      unsupported: false,
      truncatedChar: false,
      markdown: false,
      mdMode: 'edit',
      dirty: false,
      saving: false,
      bom: false,
      eol: 'lf',
      mixedEol: false,
    };
    this._mdToken++;
    this.clearPdfView();
    this.closeImagePreview();
    this.clearImageFilePreview();
    this.resetStructuredView();
    this.setMarkdownVisible(false);
    $('#markdown-preview').innerHTML = '';
    $('#editor-wrap').hidden = true;
    $('#editor-empty').hidden = true;
    $('#editor-header').hidden = false;
    $('#editor-path').textContent = this.displayPath(f.path);
    $('#editor-path').title = t('files.reveal.title');
    $('#editor-modified').hidden = true;
    $('#gutter').textContent = '';
    const editor = $('#editor');
    editor.value = '';
    editor.disabled = false;
    editor.readOnly = true;
    App.state.openFile = f;
    const panel = $('#structured-view');
    if (panel) panel.hidden = false;
    this.applyStructuredChrome(f);
    this.renderHexView(f);
    this.refreshEditorActions();
    await this.rememberRecent(entry);
  },

  // Owns the panel chrome only: kind class, info line and download visibility.
  // The body is rendered separately so the parse result can add notices.
  applyStructuredChrome(f) {
    if (!f) return;
    const kind = f.viewMode === 'hex' ? 'hex'
      : (f.viewMode === 'json' || f.viewMode === 'csv') ? f.viewMode : null;
    const panel = $('#structured-view');
    if (panel) panel.className = kind ? `structured-view ${kind}` : 'structured-view';
    const info = $('#structured-info');
    const state = $('#structured-state');
    const download = $('#structured-download');
    if (kind === 'hex') {
      const bytes = f.rawBytes || new Uint8Array(0);
      const limit = AppFileViews.LIMITS.HEX_BYTES;
      const shown = Math.min(bytes.length, limit);
      const total = Number.isFinite(f.totalSize) ? f.totalSize : bytes.length;
      const truncated = total > shown;
      if (info) {
        info.textContent = truncated
          ? t('files.hex.infoTruncated', { size: fmtBytes(total), shown: fmtBytes(shown) })
          : t('files.hex.info', { size: fmtBytes(total) });
      }
      if (download) {
        download.hidden = false;
        // Assign instead of addEventListener so refreshes never stack handlers.
        download.onclick = () => this.download({
          __target: f.__target,
          path: f.path,
          name: f.name || this.basename(f.path),
          type: 'file',
        });
      }
      if (state) {
        const empty = bytes.length === 0;
        state.hidden = !empty;
        state.textContent = empty ? t('files.hex.empty') : '';
      }
      const header = $('#editor-info');
      if (header && info) header.textContent = info.textContent;
      return;
    }
    if (kind === 'json' || kind === 'csv') {
      if (info) info.textContent = t(kind === 'json' ? 'files.view.json' : 'files.view.csv');
      if (download) {
        download.hidden = true;
        download.onclick = null;
      }
    }
  },

  // ---- Markdown reading layer: host visibility, scroll sync, outline, find ----
  mdReading() {
    return typeof AppMdReading !== 'undefined' ? AppMdReading : null;
  },

  // rAF with a timeout fallback; tests and older WebViews can still drive the
  // same coalescing path.
  mdRaf(callback) {
    const w = typeof window !== 'undefined' ? window : null;
    if (w && typeof w.requestAnimationFrame === 'function') return w.requestAnimationFrame(callback);
    return setTimeout(callback, 0);
  },

  mdCancelRaf(id) {
    if (!id) return;
    const w = typeof window !== 'undefined' ? window : null;
    if (w && typeof w.cancelAnimationFrame === 'function') w.cancelAnimationFrame(id);
    else clearTimeout(id);
  },

  isPreviewVisible() {
    const view = $('#view-files');
    if (view && view.hidden) return false;
    const body = typeof document !== 'undefined' ? document.body : null;
    if (body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini')) return false;
    const f = App.state.openFile;
    const box = $('#markdown-preview');
    return !!(f && f.mdMode === 'preview' && box && box.hidden !== true);
  },

  // The preview and its host are shown/hidden together. Hiding also tears down
  // the reading layer (find highlights, outline listeners state, image queue).
  setMarkdownVisible(visible) {
    const show = !!visible;
    const host = $('#markdown-host');
    const preview = $('#markdown-preview');
    if (host) host.hidden = !show;
    if (preview) preview.hidden = !show;
    if (!show) this.resetReadingState();
  },

  findPreviewNode(box, rawId) {
    if (!box || typeof box.querySelectorAll !== 'function' || !rawId) return null;
    const raw = String(rawId);
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
    const wanted = decoded === raw ? [raw] : [decoded, raw];
    const elements = box.querySelectorAll('[id]');
    for (const candidate of wanted) {
      for (const node of elements) {
        if (!node || node === box) continue;
        if (typeof box.contains === 'function' && !box.contains(node)) continue;
        if (node.id === candidate) return node;
      }
    }
    return null;
  },

  cancelScrollRestore() {
    if (!this._mdRestoreRaf) return;
    this.mdCancelRaf(this._mdRestoreRaf);
    this._mdRestoreRaf = 0;
  },

  captureSourceScroll() {
    const f = App.state.openFile;
    const editor = $('#editor');
    if (!f || !editor || editor.clientHeight <= 0) return;
    const reading = this.mdReading();
    const ratio = reading
      ? reading.scrollTopToRatio(editor.scrollTop, editor.scrollHeight, editor.clientHeight)
      : 0;
    f.mdScroll = { ...(f.mdScroll || {}), sourceRatio: ratio };
  },

  capturePreviewScroll() {
    const f = App.state.openFile;
    const box = $('#markdown-preview');
    if (!f || !box || typeof box.querySelectorAll !== 'function') return;
    // A hidden pane has a fake 0-sized viewport (and offsetParent is null);
    // capturing then would overwrite the real reading position with 0.
    if (box.clientHeight <= 0 || box.offsetParent === null) return;
    const reading = this.mdReading();
    const ratio = reading
      ? reading.scrollTopToRatio(box.scrollTop, box.scrollHeight, box.clientHeight)
      : 0;
    let anchorId = null;
    let anchorOffset = 0;
    const headings = Array.from(box.querySelectorAll(MD_HEADING_SELECTOR)).filter((node) => node && node.id);
    if (typeof box.getBoundingClientRect === 'function' && headings.length) {
      const viewTop = box.getBoundingClientRect().top + 8;
      for (const heading of headings) {
        if (typeof heading.getBoundingClientRect !== 'function') continue;
        const top = heading.getBoundingClientRect().top;
        if (top <= viewTop) {
          anchorId = heading.id;
          anchorOffset = top - viewTop;
        } else break;
      }
    }
    f.mdScroll = {
      ...(f.mdScroll || {}),
      previewRatio: ratio,
      anchorId,
      anchorOffset,
    };
  },

  restorePreviewScroll() {
    const f = App.state.openFile;
    const box = $('#markdown-preview');
    const saved = f && f.mdScroll;
    if (!box || !saved) return;
    const reading = this.mdReading();
    // Entering preview from the source: the editor position wins. The flag is
    // one-shot so later re-renders (save, encoding switch) use the preview
    // anchor/ratio instead.
    if (saved.fromSource) {
      if (reading && Number.isFinite(saved.sourceRatio)) {
        box.scrollTop = reading.ratioToScrollTop(saved.sourceRatio, box.scrollHeight, box.clientHeight);
        delete saved.fromSource;
        return;
      }
      delete saved.fromSource;
    }
    if (saved.anchorId) {
      const node = this.findPreviewNode(box, saved.anchorId);
      if (node && typeof node.getBoundingClientRect === 'function'
        && typeof box.getBoundingClientRect === 'function') {
        const viewTop = box.getBoundingClientRect().top + 8;
        const offset = Number.isFinite(saved.anchorOffset) ? saved.anchorOffset : 0;
        const delta = (node.getBoundingClientRect().top - viewTop) - offset;
        box.scrollTop = Math.max(0, (Number(box.scrollTop) || 0) + delta);
        return;
      }
    }
    if (reading && Number.isFinite(saved.previewRatio)) {
      box.scrollTop = reading.ratioToScrollTop(saved.previewRatio, box.scrollHeight, box.clientHeight);
    }
  },

  restoreEditorScroll() {
    const f = App.state.openFile;
    const saved = f && f.mdScroll;
    if (!f || !saved || !Number.isFinite(saved.previewRatio)) return;
    this.cancelScrollRestore();
    this._mdRestoreRaf = this.mdRaf(() => {
      this._mdRestoreRaf = 0;
      if (App.state.openFile !== f) return;
      const editor = $('#editor');
      if (!editor) return;
      const reading = this.mdReading();
      if (reading) {
        editor.scrollTop = reading.ratioToScrollTop(saved.previewRatio, editor.scrollHeight, editor.clientHeight);
      }
      this.syncGutter();
    });
  },

  writePreviewAnchor(id) {
    const f = App.state.openFile;
    if (!f || !id) return;
    f.mdScroll = { ...(f.mdScroll || {}), anchorId: id, anchorOffset: 0 };
  },

  onPreviewScroll() {
    if (this._mdScrollRaf) return;
    this._mdScrollRaf = this.mdRaf(() => {
      this._mdScrollRaf = 0;
      this.capturePreviewScroll();
      this.syncOutlineActive();
    });
  },

  // ---- outline ----
  buildOutline(box) {
    let headings = [];
    try {
      headings = box && typeof box.querySelectorAll === 'function'
        ? Array.from(box.querySelectorAll(MD_HEADING_SELECTOR)) : [];
    } catch { headings = []; }
    const items = [];
    let capped = false;
    for (const el of headings) {
      if (!el || !el.id) continue;
      if (items.length >= MD_OUTLINE_MAX) { capped = true; break; }
      let text = '';
      try {
        const clone = typeof el.cloneNode === 'function' ? el.cloneNode(true) : el;
        const anchors = clone && typeof clone.querySelectorAll === 'function'
          ? clone.querySelectorAll('.md-anchor') : [];
        for (const anchor of anchors) {
          if (anchor && typeof anchor.remove === 'function') anchor.remove();
        }
        text = String((clone && (clone.textContent || clone.text)) || '');
      } catch {
        text = String(el.textContent || '');
      }
      text = text.replace(/\s+/g, ' ').trim() || t('md.outline.untitled');
      const tag = String(el.tagName || el.localName || '').toLowerCase();
      const match = /^h([1-6])$/.exec(tag);
      const level = match ? Number(match[1]) : 6;
      items.push({ el, id: el.id, level, text });
    }
    const reading = this.mdReading();
    const minLevel = items.length ? Math.min(...items.map((item) => item.level)) : 1;
    for (const item of items) {
      item.indent = reading ? reading.outlineIndent(item.level, minLevel) : 0;
    }
    this._mdOutlineItems = items;

    const list = $('#md-outline-list');
    if (list) {
      if (typeof list.replaceChildren === 'function') list.replaceChildren();
      else list.innerHTML = '';
      for (const item of items) {
        const cell = el('li', { class: 'md-outline-cell' });
        const button = el('button', {
          class: `md-outline-item md-indent-${item.indent}`,
          type: 'button',
          'data-md-id': item.id,
          title: item.text,
        }, item.text);
        item.button = button;
        cell.append(button);
        list.append(cell);
      }
    }
    const empty = $('#md-outline-empty');
    if (empty) empty.hidden = items.length > 0;
    const cappedEl = $('#md-outline-capped');
    if (cappedEl) {
      cappedEl.hidden = !capped;
      cappedEl.textContent = capped ? t('md.outline.capped', { n: MD_OUTLINE_MAX }) : '';
    }
    this.syncOutlineActive();
  },

  syncOutlineActive() {
    const box = $('#markdown-preview');
    const items = this._mdOutlineItems;
    if (!box || !items || !items.length || typeof box.getBoundingClientRect !== 'function') return;
    if (box.clientHeight <= 0) return;
    const viewTop = box.getBoundingClientRect().top + 8;
    // Binary search for the last heading whose top is at/above the viewport.
    let lo = 0;
    let hi = items.length - 1;
    let active = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const node = items[mid].el;
      if (!node || typeof node.getBoundingClientRect !== 'function') return;
      if (node.getBoundingClientRect().top <= viewTop) {
        active = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      const button = items[i].button;
      if (!button || typeof button.setAttribute !== 'function') continue;
      if (i === active) button.setAttribute('aria-current', 'location');
      else if (typeof button.removeAttribute === 'function') button.removeAttribute('aria-current');
    }
  },

  openOutline() {
    if (!this.isPreviewVisible()) return;
    const nav = $('#md-outline');
    if (!nav) return;
    this.closeFind(false);
    nav.hidden = false;
    const btn = $('#btn-md-outline');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    this.syncOutlineActive();
    const list = $('#md-outline-list');
    const first = list && typeof list.querySelector === 'function'
      ? list.querySelector('.md-outline-item') : (list && list.children && list.children[0]);
    const target = first || $('#md-outline-close');
    if (target && typeof target.focus === 'function') target.focus();
  },

  closeOutline(restoreFocus) {
    const nav = $('#md-outline');
    if (nav) nav.hidden = true;
    const btn = $('#btn-md-outline');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && btn && typeof btn.focus === 'function') btn.focus();
  },

  toggleOutline() {
    const nav = $('#md-outline');
    if (!nav) return;
    if (nav.hidden) this.openOutline();
    else this.closeOutline(true);
  },

  outlineJump(button) {
    if (!button || typeof button.getAttribute !== 'function') return;
    const id = button.getAttribute('data-md-id');
    if (!id) return;
    this.cancelScrollRestore();
    if (!this.scrollPreviewToId(id)) return;
    this.closeOutline(true);
  },

  onOutlineKeyDown(e) {
    if (!e) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.closeOutline(true);
      return;
    }
    const list = $('#md-outline-list');
    if (!list || typeof list.querySelectorAll !== 'function') return;
    const buttons = Array.from(list.querySelectorAll('.md-outline-item'));
    if (!buttons.length) return;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const index = buttons.indexOf(activeEl);
    if (e.key === 'Enter') {
      if (index < 0) return;
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.outlineJump(buttons[index]);
      return;
    }
    let next = null;
    if (e.key === 'ArrowDown') next = index < 0 ? 0 : Math.min(buttons.length - 1, index + 1);
    else if (e.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : Math.max(0, index - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = buttons.length - 1;
    if (next === null) return;
    e.preventDefault();
    if (e.stopPropagation) e.stopPropagation();
    if (typeof buttons[next].focus === 'function') buttons[next].focus();
  },

  // ---- find ----
  ensureFindState() {
    if (!this._mdFind) {
      this._mdFind = {
        query: '', matches: [], current: -1, token: 0, timer: 0,
        cappedReason: null, queryTooLong: false, noHighlight: false,
      };
    }
    return this._mdFind;
  },

  openFind() {
    if (!this.isPreviewVisible()) return;
    const bar = $('#md-findbar');
    if (!bar) return;
    this.closeOutline(false);
    const st = this.ensureFindState();
    bar.hidden = false;
    const btn = $('#btn-md-find');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    const host = $('#markdown-host');
    if (host && host.classList) host.classList.add('find-open');
    const input = $('#md-find-input');
    if (input) {
      if (typeof input.focus === 'function') input.focus();
      if (typeof input.select === 'function') input.select();
      // Reopening with the current query only brings focus back; re-running
      // would reset the selected match to the first result.
      if (input.value !== st.query) this.runMarkdownFind(input.value);
    }
  },

  toggleFind() {
    const bar = $('#md-findbar');
    if (!bar) return;
    if (bar.hidden) this.openFind();
    else this.closeFind(true);
  },

  closeFind(restoreFocus) {
    const st = this._mdFind;
    if (st) {
      if (st.timer) clearTimeout(st.timer);
      st.timer = 0;
      st.token += 1;
      st.matches = [];
      st.current = -1;
      st.query = '';
      st.cappedReason = null;
      st.queryTooLong = false;
      st.noHighlight = false;
    }
    this.clearFindHighlights();
    const bar = $('#md-findbar');
    if (bar) bar.hidden = true;
    const entry = $('#btn-md-find');
    if (entry) entry.setAttribute('aria-expanded', 'false');
    const host = $('#markdown-host');
    if (host && host.classList) host.classList.remove('find-open');
    const count = $('#md-find-count');
    if (count) { count.textContent = ''; count.title = ''; }
    const input = $('#md-find-input');
    if (input) input.value = '';
    if (restoreFocus) {
      const btn = $('#btn-md-find');
      if (btn && typeof btn.focus === 'function') btn.focus();
    }
  },

  clearFindHighlights() {
    const registry = typeof CSS !== 'undefined' && CSS && CSS.highlights ? CSS.highlights : null;
    if (!registry || typeof registry.delete !== 'function') return;
    try {
      registry.delete('md-find');
      registry.delete('md-find-current');
    } catch { /* highlight registry unavailable */ }
  },

  applyFindHighlights() {
    const st = this._mdFind;
    if (!st) return;
    this.clearFindHighlights();
    st.noHighlight = false;
    if (!st.matches.length) return;
    const registry = typeof CSS !== 'undefined' && CSS && CSS.highlights ? CSS.highlights : null;
    const HighlightCtor = typeof Highlight === 'function' ? Highlight : null;
    if (!registry || typeof registry.set !== 'function' || !HighlightCtor) {
      st.noHighlight = true;
      return;
    }
    const current = st.current >= 0 ? st.matches[st.current] : null;
    const currentRanges = current ? current.ranges.slice() : [];
    const currentSet = new Set(currentRanges);
    const rest = [];
    for (const match of st.matches) {
      for (const range of match.ranges) {
        if (!currentSet.has(range)) rest.push(range);
      }
    }
    try {
      if (rest.length) registry.set('md-find', new HighlightCtor(...rest));
      if (currentRanges.length) registry.set('md-find-current', new HighlightCtor(...currentRanges));
    } catch {
      st.noHighlight = true;
    }
  },

  setFindCount() {
    const st = this._mdFind;
    const count = $('#md-find-count');
    if (!count) return;
    count.title = '';
    if (!st || !st.query) { count.textContent = ''; return; }
    if (st.queryTooLong) {
      count.textContent = t('md.find.queryTooLong');
      return;
    }
    if (st.cappedReason === 'matches' && st.matches.length) {
      count.textContent = `${st.current + 1}/${st.matches.length}+`;
      count.title = t('md.find.capped', { n: st.matches.length });
      if (st.noHighlight) count.title = `${count.title} · ${t('md.find.noHighlight')}`;
      return;
    }
    if (st.cappedReason === 'nodes' || st.cappedReason === 'chars') {
      // The scan stopped early; a zero result is "incomplete", not "none".
      count.textContent = st.matches.length
        ? `${st.current + 1}/${st.matches.length}` : t('md.find.scanCapped');
      count.title = t('md.find.scanCapped');
      if (st.noHighlight) count.title = `${count.title} · ${t('md.find.noHighlight')}`;
      return;
    }
    if (!st.matches.length) {
      count.textContent = t('md.find.none');
      if (st.noHighlight) count.title = t('md.find.noHighlight');
      return;
    }
    count.textContent = `${st.current + 1}/${st.matches.length}`;
    if (st.noHighlight) count.title = t('md.find.noHighlight');
  },

  refreshFindText() {
    this.setFindCount();
    const cappedEl = $('#md-outline-capped');
    if (cappedEl && !cappedEl.hidden) {
      cappedEl.textContent = t('md.outline.capped', { n: MD_OUTLINE_MAX });
    }
  },

  // A block owns only the text that is not inside another selected block; this
  // stops a list item and its paragraph from reporting the same match twice.
  isMdBlockElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || node.localName || '').toUpperCase();
    if (['P', 'LI', 'TD', 'TH', 'PRE', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'].includes(tag)) return true;
    const cls = typeof node.className === 'string'
      ? node.className : (typeof node.getAttribute === 'function' ? node.getAttribute('class') : '') || '';
    return String(cls).split(/\s+/).includes('md-fm-row');
  },

  isSkippedMdElement(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || node.localName || '').toUpperCase();
    if (MD_SKIP_TAGS.has(tag)) return true;
    if (node.hidden === true) return true;
    if (typeof node.hasAttribute === 'function' && node.hasAttribute('hidden')) return true;
    const cls = typeof node.className === 'string'
      ? node.className : (typeof node.getAttribute === 'function' ? node.getAttribute('class') : '') || '';
    for (const token of String(cls).split(/\s+/)) {
      if (token && MD_SKIP_CLASSES.has(token)) return true;
    }
    return false;
  },

  isSkippedBlock(block, box) {
    let node = block;
    while (node && node !== box) {
      if (this.isSkippedMdElement(node)) return true;
      node = node.parentElement;
    }
    return false;
  },

  collectFindSegments(block, counters) {
    const segments = [];
    let text = '';
    let cappedReason = null;
    const visit = (node) => {
      if (!node || cappedReason) return;
      if (node.nodeType === 3) {
        const value = String(node.nodeValue != null ? node.nodeValue : (node.textContent || ''));
        if (!value) return;
        if (counters.nodes >= MD_FIND_MAX_NODES) {
          cappedReason = 'nodes';
          return;
        }
        if (counters.chars + value.length > MD_FIND_MAX_CHARS) {
          cappedReason = 'chars';
          return;
        }
        counters.nodes += 1;
        counters.chars += value.length;
        segments.push({ node, start: text.length, length: value.length });
        text += value;
        return;
      }
      if (node.nodeType !== 1) return;
      if (node !== block && this.isMdBlockElement(node)) return;
      if (this.isSkippedMdElement(node)) return;
      const children = node.childNodes;
      if (!children) return;
      for (let i = 0; i < children.length; i += 1) visit(children[i]);
    };
    visit(block);
    return { segments, text, cappedReason };
  },

  createFindRange(piece) {
    if (!piece || !piece.node || typeof document.createRange !== 'function') return null;
    try {
      const range = document.createRange();
      range.setStart(piece.node, piece.start);
      range.setEnd(piece.node, piece.end);
      return range;
    } catch {
      return null;
    }
  },

  runMarkdownFind(rawQuery) {
    const st = this.ensureFindState();
    const box = $('#markdown-preview');
    const reading = this.mdReading();
    const query = String(rawQuery == null ? '' : rawQuery);
    st.token += 1;
    st.query = query;
    st.matches = [];
    st.current = -1;
    st.cappedReason = null;
    st.queryTooLong = false;
    st.noHighlight = false;
    this.clearFindHighlights();
    if (!query.trim()) {
      this.setFindCount();
      return;
    }
    if (query.length > MD_FIND_MAX_QUERY) {
      st.queryTooLong = true;
      this.setFindCount();
      return;
    }
    if (!box || typeof box.querySelectorAll !== 'function' || !this.isPreviewVisible() || !reading) {
      this.setFindCount();
      return;
    }
    let regex;
    try {
      regex = new RegExp(reading.escapeFindQuery(query), reading.smartCaseFlags(query));
    } catch {
      this.setFindCount();
      return;
    }
    let blocks = [];
    try { blocks = Array.from(box.querySelectorAll(MD_BLOCK_SELECTOR)); } catch { blocks = []; }
    const counters = { nodes: 0, chars: 0 };
    let stop = false;
    for (const block of blocks) {
      if (stop) break;
      if (!block || this.isSkippedBlock(block, box)) continue;
      const collected = this.collectFindSegments(block, counters);
      if (collected.cappedReason) st.cappedReason = st.cappedReason || collected.cappedReason;
      if (!collected.text) {
        if (collected.cappedReason) break;
        continue;
      }
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(collected.text)) !== null) {
        if (st.matches.length >= MD_FIND_MAX_MATCHES) {
          st.cappedReason = st.cappedReason || 'matches';
          stop = true;
          break;
        }
        const pieces = reading.mapRangeSegments(collected.segments, match.index, match.index + match[0].length);
        const ranges = [];
        for (const piece of pieces) {
          const range = this.createFindRange(piece);
          if (range) ranges.push(range);
        }
        if (ranges.length && match[0].length > 0) {
          // Keep the block as the fallback geometry owner: a Range may exist
          // without getBoundingClientRect in test/embedded environments.
          st.matches.push({ ranges, node: block });
        }
        if (match[0].length === 0) regex.lastIndex += 1;
      }
      if (collected.cappedReason) break;
    }
    st.current = st.matches.length ? 0 : -1;
    this.applyFindHighlights();
    this.setFindCount();
    if (st.current >= 0) this.scrollFindCurrent();
  },

  scrollFindCurrent() {
    const st = this._mdFind;
    const box = $('#markdown-preview');
    const match = st && st.matches[st.current];
    if (!box || !match || !match.ranges.length) return;
    const range = match.ranges[0];
    let rect = null;
    try { rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null; } catch { rect = null; }
    if (!rect && match.node && typeof match.node.getBoundingClientRect === 'function') {
      rect = match.node.getBoundingClientRect();
    }
    if (!rect || typeof box.getBoundingClientRect !== 'function') return;
    const top = (Number(box.scrollTop) || 0)
      + (rect.top - box.getBoundingClientRect().top)
      - Math.max(0, (Number(box.clientHeight) || 0) / 3);
    box.scrollTop = Math.max(0, top);
  },

  stepFind(direction) {
    const st = this._mdFind;
    if (!st || !st.matches.length) return;
    const step = direction < 0 ? -1 : 1;
    const total = st.matches.length;
    st.current = (st.current + step + total) % total;
    this.applyFindHighlights();
    this.setFindCount();
    this.scrollFindCurrent();
  },

  onFindInput(e) {
    if (e && (e.isComposing === true || e.keyCode === 229)) return;
    const st = this.ensureFindState();
    if (st.timer) clearTimeout(st.timer);
    const input = $('#md-find-input');
    const value = input ? input.value : '';
    st.timer = setTimeout(() => {
      st.timer = 0;
      this.runMarkdownFind(value);
    }, 150);
  },

  onFindKeyDown(e) {
    if (!e || e.isComposing === true || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.closeFind(true);
      return;
    }
    if (e.key === 'Enter') {
      // Enter belongs to the input (next/Shift+Enter previous). On the arrow
      // buttons the browser's native click must keep its own direction.
      const target = e.target;
      if (target && target.id && target.id !== 'md-find-input' && target.id !== 'md-findbar') return;
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      const st = this._mdFind;
      if (st) {
        // Enter while a debounce is pending must search the current input
        // value, not step through the previous result set.
        if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
        const input = $('#md-find-input');
        const value = input ? input.value : '';
        if (value !== st.query) {
          this.runMarkdownFind(value);
          return;
        }
      }
      this.stepFind(e.shiftKey ? -1 : 1);
    }
  },

  // Escape anywhere inside the reading host closes the topmost reading layer.
  // The find bar has its own keydown handler that stops propagation; this is
  // the fallback for events that bubble from other host children, and for the
  // outline when focus is not on one of its buttons.
  onReadingHostKeyDown(e) {
    if (!e || e.isComposing === true || e.keyCode === 229) return;
    if (e.key !== 'Escape') return;
    // The Mermaid viewer sits above the reading layers; Escape closes it and
    // must not also dismiss find/outline underneath.
    const mermaid = $('#md-mermaid-dialog');
    if (this._mmd && mermaid && mermaid.hidden === false) {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.closeMermaidPreview(true);
      return;
    }
    const bar = $('#md-findbar');
    if (bar && !bar.hidden) {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.closeFind(true);
      return;
    }
    const nav = $('#md-outline');
    if (nav && !nav.hidden) {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      this.closeOutline(true);
    }
  },

  bindReadingChrome() {
    if (this._mdChromeBound) return;
    this._mdChromeBound = true;
    this.bindMermaidZoom();
    const bind = (id, type, handler) => {
      const node = $(`#${id}`);
      if (node && typeof node.addEventListener === 'function') node.addEventListener(type, handler);
    };
    bind('btn-md-outline', 'click', () => this.toggleOutline());
    bind('btn-md-find', 'click', () => this.toggleFind());
    bind('md-outline-close', 'click', () => this.closeOutline(true));
    bind('md-outline-list', 'click', (e) => {
      const target = e && e.target;
      const button = target && typeof target.closest === 'function'
        ? target.closest('.md-outline-item') : null;
      if (button) this.outlineJump(button);
    });
    bind('md-outline', 'keydown', (e) => this.onOutlineKeyDown(e));
    bind('markdown-host', 'keydown', (e) => this.onReadingHostKeyDown(e));
    bind('md-find-prev', 'click', () => this.stepFind(-1));
    bind('md-find-next', 'click', () => this.stepFind(1));
    bind('md-find-close', 'click', () => this.closeFind(true));
    bind('md-find-input', 'input', (e) => this.onFindInput(e));
    bind('md-findbar', 'keydown', (e) => this.onFindKeyDown(e));
    if (!this._mdShortcutBound && typeof document !== 'undefined'
      && typeof document.addEventListener === 'function') {
      this._mdShortcutBound = true;
      document.addEventListener('keydown', (e) => this.onReadingShortcut(e));
    }
  },

  onReadingShortcut(e) {
    if (!e || !this.isPreviewVisible()) return;
    // The image lightbox owns Escape and all shortcuts while it is open; do
    // not open reading tools behind it.
    const lightbox = $('#md-lightbox');
    if (lightbox && lightbox.hidden === false) return;
    // The diagram viewer owns every shortcut while it is open.
    const mermaid = $('#md-mermaid-dialog');
    if (this._mmd && mermaid && mermaid.hidden === false) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = String(e.key || '').toLowerCase();
    if (key === 'f' && !e.shiftKey) {
      e.preventDefault();
      this.openFind();
      return;
    }
    if (key === 'o' && e.shiftKey) {
      e.preventDefault();
      this.toggleOutline();
    }
  },

  resetReadingState() {
    this.closeMermaidPreview(false);
    this.cancelScrollRestore();
    if (this._mdScrollRaf) {
      this.mdCancelRaf(this._mdScrollRaf);
      this._mdScrollRaf = 0;
    }
    this._mdOutlineItems = [];
    this.clearFindHighlights();
    if (this._mdFind && this._mdFind.timer) clearTimeout(this._mdFind.timer);
    this._mdFind = null;
    const bar = $('#md-findbar');
    if (bar) bar.hidden = true;
    const entry = $('#btn-md-find');
    if (entry) entry.setAttribute('aria-expanded', 'false');
    const host = $('#markdown-host');
    if (host && host.classList) host.classList.remove('find-open');
    const count = $('#md-find-count');
    if (count) { count.textContent = ''; count.title = ''; }
    const input = $('#md-find-input');
    if (input) input.value = '';
    const nav = $('#md-outline');
    if (nav) nav.hidden = true;
    const btn = $('#btn-md-outline');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    const list = $('#md-outline-list');
    if (list) {
      if (typeof list.replaceChildren === 'function') list.replaceChildren();
      else list.innerHTML = '';
    }
    const empty = $('#md-outline-empty');
    if (empty) empty.hidden = true;
    const capped = $('#md-outline-capped');
    if (capped) { capped.hidden = true; capped.textContent = ''; }
    this.resetMarkdownImages();
  },

  // ---- lazy Markdown images ----
  resetMarkdownImages() {
    const state = this._mdImages;
    if (state && state.observer && typeof state.observer.disconnect === 'function') {
      try { state.observer.disconnect(); } catch { /* already gone */ }
    }
    if (state) state.queue.length = 0;
    this._mdImages = null;
  },

  loadMarkdownImages(box, token) {
    this.resetMarkdownImages();
    const f = App.state.openFile;
    const id = f && f.__target;
    if (!f || !id || !box || typeof box.querySelectorAll !== 'function' || !this.isTargetAlive(id)) return;
    let images = [];
    try { images = Array.from(box.querySelectorAll('img[data-md-src]')); } catch { images = []; }
    if (!images.length) return;
    const state = {
      observer: null, queue: [], active: 0, token, f, id, box,
    };
    this._mdImages = state;
    const Observer = typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
      ? window.IntersectionObserver : null;
    if (Observer) {
      try {
        state.observer = new Observer((entries) => {
          for (const entry of entries || []) {
            if (!entry || !entry.isIntersecting) continue;
            const img = entry.target;
            if (state.observer && typeof state.observer.unobserve === 'function') {
              try { state.observer.unobserve(img); } catch { /* gone */ }
            }
            this.enqueueMarkdownImage(state, img);
          }
        }, { root: box, rootMargin: '480px 0px', threshold: 0 });
      } catch {
        state.observer = null;
      }
    }
    for (const img of images) {
      if (!img || typeof img.getAttribute !== 'function') continue;
      const raw = img.getAttribute('data-md-src') || '';
      if (/^data:image\//i.test(raw) || /^https?:\/\//i.test(raw)) {
        img.removeAttribute('data-md-src');
        img.src = raw;
        continue;
      }
      // A re-render of the same document keeps resolved data URLs per file;
      // a cache hit is painted immediately and never enters the observer.
      const remote = this.resolveRemoteImage(f.path, raw);
      const mime = remote && this.mimeFor(remote);
      const cache = f.mdImageCache;
      if (remote && mime && cache && typeof cache.has === 'function' && cache.has(remote)) {
        img.removeAttribute('data-md-src');
        if (typeof img.removeAttribute === 'function') img.removeAttribute('aria-busy');
        img.src = cache.get(remote);
        continue;
      }
      if (typeof img.setAttribute === 'function') img.setAttribute('aria-busy', 'true');
      if (state.observer && typeof state.observer.observe === 'function') {
        try { state.observer.observe(img); } catch { this.enqueueMarkdownImage(state, img); }
      } else {
        this.enqueueMarkdownImage(state, img);
      }
    }
  },

  enqueueMarkdownImage(state, img) {
    if (!state || this._mdImages !== state || !img || state.queue.includes(img)) return;
    state.queue.push(img);
    this.pumpMarkdownImages(state);
  },

  pumpMarkdownImages(state) {
    if (!state || this._mdImages !== state) return;
    while (state.active < MD_IMAGE_CONCURRENCY && state.queue.length) {
      const img = state.queue.shift();
      state.active += 1;
      Promise.resolve(this.loadMarkdownImage(state, img))
        .catch(() => { /* a failed read is already rendered as an error span */ })
        .then(() => {
          state.active -= 1;
          if (this._mdImages !== state) return;
          this.pumpMarkdownImages(state);
          this.syncOutlineActive();
        });
    }
  },

  async loadMarkdownImage(state, img) {
    if (!state || this._mdImages !== state || !img || typeof img.getAttribute !== 'function') return;
    const valid = () => this._mdImages === state
      && state.token === this._mdToken
      && App.state.openFile === state.f
      && this.isTargetAlive(state.id)
      && img.isConnected !== false
      && !!img.getAttribute('data-md-src');
    if (!valid()) return;
    const raw = img.getAttribute('data-md-src') || '';
    const remote = this.resolveRemoteImage(state.f.path, raw);
    const mime = remote && this.mimeFor(remote);
    if (!remote || !mime) {
      if (valid()) this.markImageError(img, raw);
      return;
    }
    try {
      const data = await window.api.fs.read(state.id, remote, {
        encoding: 'base64',
        maxBytes: IMAGE_PREVIEW_MAX_BYTES,
      });
      if (!valid()) return;
      const dataUrl = `data:${mime};base64,${data.content}`;
      img.removeAttribute('data-md-src');
      if (typeof img.removeAttribute === 'function') img.removeAttribute('aria-busy');
      img.src = dataUrl;
      const cache = state.f && state.f.mdImageCache;
      if (cache && typeof cache.set === 'function') cache.set(remote, dataUrl);
    } catch (e) {
      if (!valid()) return;
      this.markImageError(img, raw, e);
    }
  },

  renderMarkdownPreview() {
    const f = App.state.openFile;
    if (!f || !f.markdown) return;
    const box = $('#markdown-preview');
    // A re-render (encoding switch, save, theme) must keep the reader in
    // place. Close the diagram first so its restored scroll position is what
    // gets captured, then save before the DOM is replaced.
    this.closeMermaidPreview(false);
    if (box && !box.hidden) this.capturePreviewScroll();
    const token = ++this._mdToken;
    this.closeImagePreview();
    this.resetReadingState();
    box.innerHTML = AppMarkdown.render($('#editor').value);
    // The renderer only emits markup + data-i18n* hooks; labels live in the
    // dictionary, so they must be applied before the enhancements are wired.
    applyI18n(box);
    this.enhancePreview(box);
    this.buildOutline(box);
    this.enhanceCodeBlocks(box, token);
    this.loadMarkdownImages(box, token);
    this.renderMermaid(box, token);
    this.restorePreviewScroll();
    this.syncOutlineActive();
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

  // Optional fenced-code colouring. The vendored highlight.js is injected on
  // first use only; loading it never blocks the Markdown markup. A failed load
  // is cached (no retry storm) and simply leaves every block as escaped text.
  loadCodeHighlight() {
    const w = typeof window !== 'undefined' ? window : null;
    if (w && w.hljs && typeof w.hljs.highlight === 'function') return Promise.resolve(w.hljs);
    if (this._hljsLoading) return this._hljsLoading;
    this._hljsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/highlight/highlight.min.js';
      s.async = true;
      s.onload = () => {
        const lib = w && w.hljs;
        if (lib && typeof lib.highlight === 'function') resolve(lib);
        else reject(new Error('highlight'));
      };
      s.onerror = () => reject(new Error('highlight'));
      document.head.append(s);
    });
    // The rejection is final for this session; this no-op handler also keeps
    // an unattended promise from surfacing as an unhandled rejection.
    this._hljsLoading.catch(() => {});
    return this._hljsLoading;
  },

  // A token or open-file change while the vendor script loads discards the
  // whole batch. Blocks are coloured in place; copy, find and scroll read the
  // same text nodes, so no DOM is rebuilt and the copied text stays verbatim.
  enhanceCodeBlocks(box, token) {
    const api = typeof AppCodeHighlight !== 'undefined' ? AppCodeHighlight : null;
    if (!api || !box || typeof box.querySelectorAll !== 'function') return;
    let codes;
    try { codes = Array.from(box.querySelectorAll('pre > code[data-md-lang]')); } catch { return; }
    if (!codes.length) return;
    const owner = App.state.openFile;
    const valid = () => token === this._mdToken
      && !!owner && App.state.openFile === owner;
    const run = (highlighter) => {
      if (!highlighter || !valid()) return;
      let total = 0;
      for (const code of codes) {
        if (!valid()) return;
        if (!code || typeof code.getAttribute !== 'function' || code.isConnected === false) continue;
        // Mermaid keeps its escaped source for the diagram renderer; the fence
        // renderer never marks it anyway, so this is only a safety net.
        if (typeof code.closest === 'function' && code.closest('.md-mermaid')) continue;
        const lang = code.getAttribute('data-md-lang');
        if (!lang) continue;
        const text = String(code.textContent == null ? '' : code.textContent);
        total += text.length;
        if (!api.withinLimits(text.length, total)) {
          // A single oversized block is skipped on its own; once the running
          // document budget is spent, every remaining block stays plain.
          if (api.withinLimits(text.length, text.length)) break;
          continue;
        }
        const result = api.highlightWith(highlighter, text, lang);
        if (!result) continue;
        code.innerHTML = result.html;
        if (code.classList && typeof code.classList.add === 'function') code.classList.add('hljs');
        if (typeof code.removeAttribute === 'function') code.removeAttribute('data-md-lang');
      }
    };
    let pending;
    try { pending = this.loadCodeHighlight(); } catch { return; }
    Promise.resolve(pending).then(run, () => { /* plain text stays */ });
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
  // anything that could run or navigate: scripts, event handlers, foreign HTML
  // and external links. Fragment links stay so internal targets still resolve.
  // Ids are kept (and namespaced below): Mermaid scopes its own <style> and
  // marker/filter urls with them, so removing them turns labels into black
  // blocks and breaks arrows.
  adoptMermaidSvg(svgText, prefix) {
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
          // Only in-document fragments are safe. This also drops https/data
          // links Mermaid may emit for clickable nodes.
          if (!value.startsWith('#')) el.removeAttribute(attr.name);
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
    this.namespaceMermaidIds(root, prefix);
    return document.importNode(root, true);
  },

  // Every diagram keeps its own root id (Mermaid's style scope). Descendant ids
  // are rewritten under that scope and all internal references follow, so two
  // diagrams in one preview can never share an id (and can never steal each
  // other's marker, gradient or clip path). Only ids are touched: classes,
  // security filtering and the drawing itself stay byte-for-byte.
  namespaceMermaidIds(root, prefix) {
    const rootId = root && typeof root.getAttribute === 'function' ? root.getAttribute('id') : null;
    const scope = String(prefix || rootId || 'mmd').replace(/[^A-Za-z0-9_-]/g, '-');
    const elements = [];
    const collect = (el) => {
      elements.push(el);
      for (const child of [...(el.children || [])]) collect(child);
    };
    collect(root);
    const used = new Set();
    if (rootId) used.add(rootId);
    const map = new Map();
    for (const el of elements) {
      if (el === root || !el.getAttribute) continue;
      const old = el.getAttribute('id');
      if (!old) continue;
      const base = `${scope}--${old}`;
      let next = base;
      let n = 1;
      while (used.has(next)) next = `${base}-${++n}`;
      used.add(next);
      if (!map.has(old)) map.set(old, next);
      if (old !== next) el.setAttribute('id', next);
    }
    if (!map.size) return map;
    const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rewriteCss = (value) => {
      let out = String(value || '');
      for (const [old, next] of map) {
        out = out.replace(new RegExp(`#${escapeRe(old)}(?![\\w-])`, 'g'), `#${next}`);
      }
      return out;
    };
    const rewriteUrl = (value) => String(value || '').replace(
      /url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/gi,
      (match, quote, id) => (map.has(id) ? `url(${quote}#${map.get(id)}${quote})` : match),
    );
    for (const el of elements) {
      if (el.localName === 'style') {
        const next = rewriteCss(el.textContent);
        if (next !== el.textContent) el.textContent = next;
      }
      for (const attr of [...(el.attributes || [])]) {
        if (attr.name === 'id') continue;
        let next = rewriteUrl(attr.value);
        if (attr.name === 'style') next = rewriteCss(next);
        if (attr.name === 'href' || attr.name.endsWith(':href')) {
          if (next.startsWith('#') && map.has(next.slice(1))) next = `#${map.get(next.slice(1))}`;
        }
        if (attr.name === 'aria-labelledby' || attr.name === 'aria-describedby') {
          next = next.split(/\s+/).map((id) => map.get(id) || id).join(' ');
        }
        if (attr.name === 'begin' || attr.name === 'end') {
          for (const [old, mapped] of map) {
            next = next.replace(new RegExp(`(^|[\\s;])${escapeRe(old)}\\.`, 'g'), `$1${mapped}.`);
          }
        }
        if (next !== attr.value) el.setAttribute(attr.name, next);
      }
    }
    return map;
  },

  showMermaidError(block) {
    const view = block.querySelector('.md-mermaid-view');
    const err = block.querySelector('.md-mermaid-error');
    const pre = block.querySelector('pre');
    if (view) {
      this.clearMermaidEntry(view);
      view.hidden = true;
      view.replaceChildren();
    }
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
        // render() also stamps this id onto the <svg>. Drop any scratch node
        // mermaid left in <body> first. Keep the id on the inserted picture:
        // Mermaid's <style> is scoped by it, and adoptMermaidSvg namespaces the
        // descendants so successive diagrams cannot collide.
        const scratch = document.getElementById(id);
        if (scratch && !view.contains(scratch)) scratch.remove();
        const node = this.adoptMermaidSvg(svg, id);
        view.replaceChildren(node);
        view.hidden = false;
        this.markMermaidEntry(view);
        const pre = block.querySelector('pre');
        const err = block.querySelector('.md-mermaid-error');
        if (pre) pre.hidden = true;
        if (err) { err.hidden = true; err.textContent = ''; }
      } catch {
        if (token !== this._mdToken) return;
        this.showMermaidError(block);
      }
    }
    // A drawn diagram changes the heading geometry, so refresh the active
    // outline entry without forcing a scroll restore.
    this.syncOutlineActive();
  },

  // ---- preview reading aids (copy / zoom / anchors) ----
  // CSP is `script-src 'self'`, so the renderer never emits inline handlers:
  // every interaction here goes through one delegated pair of listeners on
  // the preview container, which survives innerHTML re-renders.
  enhancePreview(box) {
    this.bindReadingChrome();
    for (const img of box.querySelectorAll('img.md-img')) {
      img.setAttribute('role', 'button');
      if (!img.hasAttribute('tabindex')) img.setAttribute('tabindex', '0');
    }
    if (box.__mdEnhanced) return;
    box.__mdEnhanced = true;
    box.addEventListener('click', (e) => this.onPreviewClick(e));
    box.addEventListener('keydown', (e) => this.onPreviewKeyDown(e));
    // One passive listener per preview element (the node survives innerHTML
    // updates); rAF coalesces captures while the reader scrolls.
    if (!box.__mdScrollBound) {
      box.__mdScrollBound = true;
      box.addEventListener('scroll', () => this.onPreviewScroll(), { passive: true });
    }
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
    const inpage = t.closest('a.md-inpage-link');
    if (inpage) { e.preventDefault(); this.scrollToInpageLink(inpage); return; }
    const fileLink = t.closest('a.md-file-link');
    if (fileLink) { e.preventDefault(); this.openMarkdownFileLink(fileLink); return; }
    // A rendered diagram is one large zoom trigger; links inside the SVG keep
    // their own behaviour and never open the viewer.
    const mermaid = t.closest('.md-mermaid-view');
    if (mermaid) {
      if (t.closest('a')) return;
      e.preventDefault();
      this.openMermaidPreview(mermaid);
      return;
    }
    const img = t.closest('img.md-img');
    if (img) { e.preventDefault(); this.openImagePreview(img); }
  },

  onPreviewKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    const t = e.target;
    if (!t || !t.closest) return;
    // In-page links are real anchors and activate natively; a .md-file-link has
    // no href, so Enter is routed to the same handler the click uses.
    const fileLink = e.key === 'Enter' ? t.closest('a.md-file-link') : null;
    if (fileLink && t === fileLink) {
      e.preventDefault();
      this.openMarkdownFileLink(fileLink);
      return;
    }
    const img = t.closest('img.md-img');
    if (img && t === img) { e.preventDefault(); this.openImagePreview(img); return; }
    const mermaid = t.closest('.md-mermaid-view');
    if (mermaid && t === mermaid) {
      e.preventDefault();
      this.openMermaidPreview(mermaid);
    }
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
    this.cancelScrollRestore();
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    heading.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    this.writePreviewAnchor(heading.id);
    // replaceState keeps the anchor shareable without pushing a history entry.
    try { history.replaceState(null, '', '#' + heading.id); } catch { /* non-fatal */ }
  },

  // Scroll to an id inside the Markdown pane only. The id comes from file
  // content, so a same-named node elsewhere in the app must never be targeted.
  scrollPreviewToId(rawId) {
    const box = $('#markdown-preview');
    const raw = String(rawId == null ? '' : rawId);
    if (!box || !raw || typeof box.querySelectorAll !== 'function') return false;
    // Only nodes inside the preview may be targeted. A global lookup would let
    // a heading id equal to "editor" (or the pane's own id) scroll the wrong
    // element, so scan the pane's [id] descendants and skip the pane itself.
    const node = this.findPreviewNode(box, raw);
    if (!node) return false;
    this.cancelScrollRestore();
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    this.writePreviewAnchor(node.id);
    return true;
  },

  scrollToInpageLink(link) {
    const href = String(link.getAttribute('href') || '');
    if (!href.startsWith('#')) return;
    this.scrollPreviewToId(href.slice(1));
  },

  // A relative link in a rendered document stays inside the app. The target is
  // resolved by the same helper images use (Windows drive paths, .. folding,
  // scheme rejection), then opened through openFile so target/liveness guards
  // are not duplicated. A #fragment is applied only if that exact document is
  // still the open one and is showing a Markdown preview.
  async openMarkdownFileLink(link) {
    const f = App.state.openFile;
    const raw = String(link.getAttribute('data-md-href') || '').trim();
    if (!f || !raw) return;
    const hashAt = raw.indexOf('#');
    const pathPart = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
    const fragment = hashAt >= 0 ? raw.slice(hashAt + 1) : '';
    if (!pathPart) {
      if (fragment) this.scrollPreviewToId(fragment);
      return;
    }
    const path = this.resolveRemoteImage(f.path, pathPart);
    if (!path) {
      App.toast(t('files.openFailed'), { type: 'error' });
      return;
    }
    const target = f.__target;
    await this.openFile({ __target: target, path, name: this.basename(path), type: 'file' });
    const opened = App.state.openFile;
    if (!opened || opened.__target !== target || opened.path !== path) return;
    if (!fragment || opened.mdMode !== 'preview') return;
    this.scrollPreviewToId(fragment);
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
    // The two zoom layers are mutually exclusive; opening the picture drops
    // the diagram viewer (and puts its SVG back) first.
    this.closeMermaidPreview(true);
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

  closeImagePreview(restoreFocus) {
    const box = $('#md-lightbox');
    if (this.__mdLbKey) document.removeEventListener('keydown', this.__mdLbKey, true);
    if (box && box.hidden) return;
    const big = $('#md-lightbox-img');
    // Drop the (possibly 20 MiB) data URL as soon as the layer is hidden.
    if (big) { big.removeAttribute('src'); big.alt = ''; }
    if (box) box.hidden = true;
    const trigger = this.__mdLbTrigger;
    this.__mdLbTrigger = null;
    if (restoreFocus !== false && trigger && trigger.isConnected) trigger.focus();
  },

  // Leaving the Files page (tab switch or mini mode) tears down the layers
  // that belong to it. Focus stays where the caller put it, and the reading
  // position, preview visibility and find/outline DOM state are untouched.
  onViewHidden() {
    // The PDF document is kept: a tab switch must not lose the reader's page.
    // Only an in-flight paint is dropped, and the token still guards any
    // callback that was already queued. A cancelled paint leaves a blank or
    // partial canvas behind, so the next show has to redraw it.
    this.cancelPdfPaintFrame();
    const runtime = this._pdf;
    if (runtime && runtime.renderTask) runtime.paintInterrupted = true;
    this.cancelPdfRender();
    this.closeMermaidPreview(false);
    this.closeImagePreview(false);
    this.closeFind(false);
    this.closeOutline(false);
  },

  // Entering Files again (tab switch or leaving mini mode): the PDF document
  // survived, but its canvas may have been deferred behind a hidden stage,
  // cancelled mid-paint, or fitted to the old pane width. One rAF after layout
  // settles repaints only when a paint was missed or fit-width is active; a
  // manual zoom keeps its scale. The frame checks the open file, token and
  // stage again so a close/switch before it runs cannot write stale pixels.
  onViewShown() {
    this.cancelPdfPaintFrame();
    const view = $('#view-files');
    if (view && view.hidden) return;
    const body = typeof document !== 'undefined' ? document.body : null;
    if (body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini')) return;
    const f = App.state.openFile;
    const runtime = this._pdf;
    if (!f || f.isPdf !== true || !runtime || !runtime.doc || f.pdfError) return;
    if (!runtime.paintInterrupted && f.pdfFitWidth !== true) return;
    const token = runtime.token;
    this._pdfPaintRaf = this.mdRaf(() => {
      this._pdfPaintRaf = 0;
      const opened = App.state.openFile;
      const live = this._pdf;
      if (!opened || opened !== f || opened.pdfError || !live || live !== runtime
        || live.token !== token || token !== this._pdfToken || !live.doc) return;
      const stage = $('#pdf-stage');
      if (!stage || !(Number(stage.clientWidth) > 0)) {
        live.paintInterrupted = true;
        return;
      }
      if (!live.paintInterrupted && opened.pdfFitWidth !== true) return;
      this.renderPdfPage(opened, token);
    });
  },

  // ---- Mermaid diagram zoom lightbox ----
  // The rendered SVG is moved (not cloned) into the static dialog so arrow
  // marker ids stay unique, then moved back to its old sibling on close. Only
  // viewBox/preserveAspectRatio attributes and classes are written: the CSP
  // forbids inline style, and the CSS owns sizing.
  mermaidZoom() {
    return typeof AppMermaidZoom !== 'undefined' ? AppMermaidZoom : null;
  },

  markMermaidEntry(view) {
    if (!view || typeof view.setAttribute !== 'function') return;
    view.setAttribute('tabindex', '0');
    view.setAttribute('role', 'button');
    view.setAttribute('aria-label', t('md.mermaidZoom'));
    if (view.classList && typeof view.classList.add === 'function') {
      view.classList.add('md-mermaid-zoomable');
    }
  },

  clearMermaidEntry(view) {
    if (!view || typeof view.setAttribute !== 'function') return;
    view.removeAttribute('tabindex');
    view.removeAttribute('role');
    view.removeAttribute('aria-label');
    if (view.classList && typeof view.classList.remove === 'function') {
      view.classList.remove('md-mermaid-zoomable');
    }
  },

  bindMermaidZoom() {
    if (this._mmdBound) return;
    this._mmdBound = true;
    const bind = (id, handler) => {
      const node = $(`#${id}`);
      if (node && typeof node.addEventListener === 'function') node.addEventListener('click', handler);
    };
    bind('md-mermaid-zoom-in', () => this.zoomMermaid(1.25, 0.5, 0.5));
    bind('md-mermaid-zoom-out', () => this.zoomMermaid(0.8, 0.5, 0.5));
    bind('md-mermaid-fit', () => this.applyMermaidFit());
    bind('md-mermaid-actual', () => this.actualMermaidSize());
    bind('md-mermaid-reset', () => this.applyMermaidFit());
    bind('md-mermaid-close', () => this.closeMermaidPreview(true));
    const stage = $('#md-mermaid-stage');
    if (stage && typeof stage.addEventListener === 'function') {
      // Ctrl/Cmd+wheel needs preventDefault, so the wheel listener cannot be
      // passive. Pointer capture keeps a drag alive when it leaves the stage.
      stage.addEventListener('wheel', (e) => this.onMermaidWheel(e), { passive: false });
      stage.addEventListener('pointerdown', (e) => this.onMermaidPointerDown(e));
      stage.addEventListener('pointermove', (e) => this.onMermaidPointerMove(e));
      stage.addEventListener('pointerup', (e) => this.onMermaidPointerUp(e));
      stage.addEventListener('pointercancel', (e) => this.onMermaidPointerUp(e));
      stage.addEventListener('dblclick', () => this.applyMermaidFit());
    }
    // One app-lifetime listener; it exits immediately unless a fitted viewer
    // is open.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => this.onMermaidResize());
    }
  },

  mermaidOwnerCurrent(state) {
    if (!state) return false;
    if (state.token !== this._mdToken) return false;
    if (state.file && state.file !== App.state.openFile) return false;
    return true;
  },

  openMermaidPreview(view) {
    if (!view || view.hidden === true || view.isConnected === false) return;
    const svg = typeof view.querySelector === 'function' ? view.querySelector('svg') : null;
    if (!svg || typeof svg.getAttribute !== 'function') return;
    const dialog = $('#md-mermaid-dialog');
    const stage = $('#md-mermaid-stage');
    if (!dialog || !stage) return;
    // Opening either zoom layer closes the other; the picture layer focuses
    // its own trigger, which the dialog close button then replaces.
    this.closeImagePreview();
    if (this._mmd) this.closeMermaidPreview(false);
    const zoom = this.mermaidZoom();
    // Capture the authored attributes once. The base geometry every reopen
    // starts from is the original viewBox, never the zoomed one; close puts
    // both attributes back verbatim before the SVG returns to the document.
    const originalViewBox = typeof svg.getAttribute === 'function'
      ? svg.getAttribute('viewBox') : null;
    const originalPAR = typeof svg.getAttribute === 'function'
      ? svg.getAttribute('preserveAspectRatio') : null;
    let base = zoom ? zoom.parseViewBox(originalViewBox) : null;
    if (!base) {
      // Older/hand-written diagrams may only carry width/height attributes.
      const w = parseFloat(svg.getAttribute('width'));
      const h = parseFloat(svg.getAttribute('height'));
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) base = { x: 0, y: 0, w, h };
    }
    if (!base) base = { x: 0, y: 0, w: 800, h: 600 };
    const parent = svg.parentNode || null;
    const nextSibling = svg.nextSibling || null;
    const previewBox = $('#markdown-preview');
    // Removing the picture can shrink the preview and clamp its scroll
    // range. Read the position before the move, not after the clamp.
    const scrollTop = previewBox ? previewBox.scrollTop : 0;
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    if (typeof stage.replaceChildren === 'function') stage.replaceChildren(svg);
    else if (typeof stage.append === 'function') stage.append(svg);
    this._mmd = {
      svg,
      parent,
      nextSibling,
      trigger: view,
      base,
      view: { ...base },
      fit: true,
      token: this._mdToken,
      file: App.state.openFile,
      drag: null,
      originalViewBox,
      originalPAR,
      scrollTop,
      resizeGen: 0,
      resizeRaf: 0,
      resizeRaf2: 0,
    };
    dialog.hidden = false;
    // Capture so Escape and the zoom keys never reach the reading layer or an
    // app menu underneath the dialog.
    if (!this.__mmdKey) this.__mmdKey = (e) => this.onMermaidKey(e);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', this.__mmdKey, true);
    }
    this.applyMermaidFit();
    const closeBtn = $('#md-mermaid-close');
    if (closeBtn && typeof closeBtn.focus === 'function') closeBtn.focus();
  },

  closeMermaidPreview(restoreFocus) {
    if (this.__mmdKey && typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', this.__mmdKey, true);
    }
    const state = this._mmd;
    const dialog = $('#md-mermaid-dialog');
    const stage = $('#md-mermaid-stage');
    // A queued window-resize pass must never write into a closed (or next)
    // viewer; drop both frames before the state detaches.
    this.cancelMermaidResize(state);
    this._mmd = null;
    if (stage && state && state.drag && typeof stage.releasePointerCapture === 'function') {
      try { stage.releasePointerCapture(state.drag.pointerId); } catch { /* already released */ }
    }
    if (stage && stage.classList && typeof stage.classList.remove === 'function') {
      stage.classList.remove('is-grabbing');
    }
    // Restore the authored attributes before the SVG returns to the preview:
    // the next open must parse the same base geometry, and inline viewBox /
    // preserveAspectRatio must match the document byte for byte. An attribute
    // that was absent originally is removed, not replaced with a guess.
    if (state && state.svg) {
      const { svg } = state;
      if (typeof svg.setAttribute === 'function') {
        if (state.originalViewBox === null || state.originalViewBox === undefined) {
          if (typeof svg.removeAttribute === 'function') svg.removeAttribute('viewBox');
        } else svg.setAttribute('viewBox', state.originalViewBox);
        if (state.originalPAR === null || state.originalPAR === undefined) {
          if (typeof svg.removeAttribute === 'function') svg.removeAttribute('preserveAspectRatio');
        } else svg.setAttribute('preserveAspectRatio', state.originalPAR);
      }
      // Put the picture back where it came from. Re-rendering the preview may
      // already have dropped that parent; then the SVG is simply detached.
      const { parent, nextSibling } = state;
      if (parent && typeof parent.insertBefore === 'function') {
        if (nextSibling && nextSibling.parentNode === parent) parent.insertBefore(svg, nextSibling);
        else if (typeof parent.appendChild === 'function') parent.appendChild(svg);
        else parent.insertBefore(svg, null);
      }
    }
    if (stage && typeof stage.replaceChildren === 'function') stage.replaceChildren();
    // Focus first (without scrolling), then put the reader back. The second
    // write on the next frame covers a WebView clamping the range again after
    // the reinserted SVG finished laying out.
    if (restoreFocus !== false && state && state.trigger
      && state.trigger.isConnected !== false && typeof state.trigger.focus === 'function') {
      try { state.trigger.focus({ preventScroll: true }); } catch { state.trigger.focus(); }
    }
    if (state && Number.isFinite(state.scrollTop)) {
      const preview = $('#markdown-preview');
      if (preview) preview.scrollTop = state.scrollTop;
      const file = state.file;
      const token = state.token;
      this.mdRaf(() => {
        if (App.state.openFile !== file || this._mdToken !== token) return;
        if (!this.isPreviewVisible()) return;
        const box = $('#markdown-preview');
        if (box) box.scrollTop = state.scrollTop;
      });
    }
    if (dialog) dialog.hidden = true;
    const percent = $('#md-mermaid-percent');
    if (percent) percent.textContent = '100%';
  },

  applyMermaidFit() {
    const state = this._mmd;
    if (!state) return;
    if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
    const zoom = this.mermaidZoom();
    const stage = $('#md-mermaid-stage');
    const sw = stage ? Number(stage.clientWidth) : 0;
    const sh = stage ? Number(stage.clientHeight) : 0;
    if (!zoom) { state.view = { ...state.base }; state.fit = true; this.applyMermaidView(); return; }
    const fit = zoom.fitViewBox(state.base, sw, sh);
    if (fit.viewBox) state.view = fit.viewBox;
    state.fit = true;
    this.applyMermaidView();
  },

  actualMermaidSize() {
    const state = this._mmd;
    if (!state) return;
    if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
    // 100%: one viewBox unit is one CSS pixel, centred in the stage-shaped
    // window. Fit may be a different percentage (contain scales wide/tall
    // diagrams as needed).
    const zoom = this.mermaidZoom();
    const stage = $('#md-mermaid-stage');
    const sw = stage ? Number(stage.clientWidth) : 0;
    const sh = stage ? Number(stage.clientHeight) : 0;
    const view = zoom ? zoom.viewForScale(state.base, sw, sh, 1) : null;
    state.view = view || { ...state.base };
    state.fit = false;
    this.applyMermaidView();
  },

  applyMermaidView() {
    const state = this._mmd;
    if (!state || !state.svg) return;
    const v = state.view;
    if (typeof state.svg.setAttribute === 'function'
      && v && Number.isFinite(v.x) && Number.isFinite(v.y)
      && Number.isFinite(v.w) && Number.isFinite(v.h)) {
      state.svg.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
    }
    this.updateMermaidPercent();
  },

  updateMermaidPercent() {
    const el = $('#md-mermaid-percent');
    if (!el) return;
    const state = this._mmd;
    const zoom = this.mermaidZoom();
    if (!state || !zoom) { el.textContent = '100%'; return; }
    const stage = $('#md-mermaid-stage');
    const sw = stage ? Number(stage.clientWidth) : 0;
    const scale = zoom.clampScale(zoom.scaleOf(state.view, sw));
    el.textContent = `${Math.round(scale * 100)}%`;
  },

  zoomMermaid(factor, anchorX, anchorY) {
    const state = this._mmd;
    if (!state) return;
    if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
    const zoom = this.mermaidZoom();
    if (!zoom) return;
    const stage = $('#md-mermaid-stage');
    const sw = stage ? Number(stage.clientWidth) : 0;
    const sh = stage ? Number(stage.clientHeight) : 0;
    const next = zoom.zoomViewBox(state.view, sw, sh, factor, anchorX, anchorY);
    if (!next) return;
    state.view = next;
    state.fit = false;
    this.applyMermaidView();
  },

  onMermaidWheel(e) {
    if (!this._mmd || !e) return;
    // Plain wheel does nothing inside the stage; only Ctrl/Cmd zooms.
    if (!(e.ctrlKey || e.metaKey)) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    let ax = 0.5;
    let ay = 0.5;
    const stage = $('#md-mermaid-stage');
    if (stage && typeof stage.getBoundingClientRect === 'function') {
      const rect = stage.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0
        && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
        ax = (e.clientX - rect.left) / rect.width;
        ay = (e.clientY - rect.top) / rect.height;
      }
    }
    this.zoomMermaid(e.deltaY < 0 ? 1.1 : 1 / 1.1, ax, ay);
  },

  onMermaidPointerDown(e) {
    const state = this._mmd;
    if (!state || !e) return;
    if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
    if (e.button !== undefined && e.button !== 0) return;
    const stage = $('#md-mermaid-stage');
    if (!stage) return;
    state.drag = { pointerId: e.pointerId, x: e.clientX, y: e.clientY };
    if (typeof stage.setPointerCapture === 'function' && e.pointerId !== undefined) {
      try { stage.setPointerCapture(e.pointerId); } catch { /* capture is best effort */ }
    }
    if (stage.classList && typeof stage.classList.add === 'function') stage.classList.add('is-grabbing');
  },

  onMermaidPointerMove(e) {
    const state = this._mmd;
    if (!state || !state.drag || !e) return;
    if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
    if (e.pointerId !== undefined && state.drag.pointerId !== undefined
      && e.pointerId !== state.drag.pointerId) return;
    const stage = $('#md-mermaid-stage');
    const sw = stage ? Number(stage.clientWidth) : 0;
    const sh = stage ? Number(stage.clientHeight) : 0;
    if (!(sw > 0) || !(sh > 0)) return;
    const dx = (e.clientX - state.drag.x) / sw;
    const dy = (e.clientY - state.drag.y) / sh;
    state.drag.x = e.clientX;
    state.drag.y = e.clientY;
    // Cancel text selection while dragging without cancelling the pointerdown
    // (which would also suppress the double-click reset).
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const zoom = this.mermaidZoom();
    if (!zoom) return;
    // Dragging the picture right moves the camera window left by the same
    // fraction; panViewBox owns that sign and the containment clamp.
    const next = zoom.panViewBox(state.view, state.base, dx, dy);
    if (!next) return;
    state.view = next;
    state.fit = false;
    this.applyMermaidView();
  },

  onMermaidPointerUp(e) {
    const state = this._mmd;
    if (!state || !state.drag) return;
    if (e && e.pointerId !== undefined && state.drag.pointerId !== undefined
      && e.pointerId !== state.drag.pointerId) return;
    const stage = $('#md-mermaid-stage');
    if (stage && typeof stage.releasePointerCapture === 'function'
      && state.drag.pointerId !== undefined) {
      try { stage.releasePointerCapture(state.drag.pointerId); } catch { /* already released */ }
    }
    if (stage && stage.classList && typeof stage.classList.remove === 'function') {
      stage.classList.remove('is-grabbing');
    }
    state.drag = null;
  },

  onMermaidKey(e) {
    // A hidden viewer or mini mode must never swallow Tab/Escape: in those
    // states the key belongs to the page, not to the (invisible) dialog.
    const dialog = $('#md-mermaid-dialog');
    if (!dialog || dialog.hidden === true) return;
    const body = typeof document !== 'undefined' ? document.body : null;
    if (body && body.classList && typeof body.classList.contains === 'function'
      && body.classList.contains('mini')) return;
    if (!e || !this._mmd) return;
    if (e.isComposing === true || e.keyCode === 229) return;
    const key = String(e.key || '');
    if (key === 'Tab') {
      // Keep the tab ring inside the modal toolbar/stage.
      if (typeof dialog.querySelectorAll !== 'function') return;
      const focusable = Array.from(dialog.querySelectorAll('button, [tabindex="0"]'))
        .filter((el) => el && el.disabled !== true && el.hidden !== true);
      if (!focusable.length) return;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      let index = focusable.indexOf(active);
      if (index < 0) index = e.shiftKey ? 0 : -1;
      const step = e.shiftKey ? -1 : 1;
      const next = (index + step + focusable.length) % focusable.length;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (focusable[next] && typeof focusable[next].focus === 'function') focusable[next].focus();
      return;
    }
    if (key === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      this.closeMermaidPreview(true);
      return;
    }
    let factor = 0;
    if (key === '+' || key === '=') factor = 1.25;
    else if (key === '-') factor = 1 / 1.25;
    if (factor) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      this.zoomMermaid(factor, 0.5, 0.5);
      return;
    }
    if (key === '0') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      this.applyMermaidFit();
    }
  },

  onMermaidResize() {
    const state = this._mmd;
    if (!state) return;
    if (!this.mermaidOwnerCurrent(state)) {
      this.cancelMermaidResize(state);
      this.closeMermaidPreview(false);
      return;
    }
    // The window resize event fires before the stage has been laid out at its
    // new size, so a synchronous fit reads the old box (the 301% vs 297%
    // defect). Recompute two animation frames later, once layout has settled,
    // and coalesce a resize burst into one pass.
    this.scheduleMermaidResize();
  },

  cancelMermaidResize(state = this._mmd) {
    if (!state) return;
    state.resizeGen = (state.resizeGen || 0) + 1;
    if (state.resizeRaf) {
      this.mdCancelRaf(state.resizeRaf);
      state.resizeRaf = 0;
    }
    if (state.resizeRaf2) {
      this.mdCancelRaf(state.resizeRaf2);
      state.resizeRaf2 = 0;
    }
  },

  scheduleMermaidResize() {
    const state = this._mmd;
    if (!state) return;
    this.cancelMermaidResize(state);
    const gen = state.resizeGen;
    // Two frames: the first runs before the resized box is laid out, the
    // second after it has been committed. ResizeObserver would also fire
    // post-layout, but it would add an observer lifecycle to every open; the
    // existing single window listener plus the rAF helper already has a test
    // hook and needs no extra global registration.
    state.resizeRaf = this.mdRaf(() => {
      state.resizeRaf = 0;
      if (this._mmd !== state || state.resizeGen !== gen) return;
      state.resizeRaf2 = this.mdRaf(() => {
        state.resizeRaf2 = 0;
        if (this._mmd !== state || state.resizeGen !== gen) return;
        if (!this.mermaidOwnerCurrent(state)) { this.closeMermaidPreview(false); return; }
        // A fitted view follows the new stage; a zoomed/actual view keeps its
        // viewBox and only the percentage label depends on the stage width.
        if (state.fit) this.applyMermaidFit();
        else this.updateMermaidPercent();
      });
    });
  },

  markImageError(img, raw, err) {
    if (!img || img.isConnected === false) return;
    const span = document.createElement('span');
    span.className = 'md-img-error';
    span.textContent = err ? `${t('md.imageFailed', { path: raw })} (${App.errMsg(err)})` : t('md.imageFailed', { path: raw });
    img.replaceWith(span);
  },

  closeEditor() {
    const previous = App.state.openFile;
    App.state.openFile = null;
    if (previous) {
      previous.rawBytes = null;
      previous.saving = false;
    }
    this._gutterLines = 0;
    this._mdToken = (this._mdToken || 0) + 1;
    this.clearPdfView();
    this.closeImagePreview();
    this.clearImageFilePreview();
    this.resetStructuredView();
    $('#editor-header').hidden = true;
    $('#editor-wrap').hidden = true;
    this.setMarkdownVisible(false);
    $('#markdown-preview').innerHTML = '';
    $('#editor-empty').hidden = false;
    const editor = $('#editor');
    editor.value = '';
    editor.readOnly = false;
    const encoding = $('#editor-encoding');
    if (encoding) {
      encoding.hidden = true;
      encoding.value = 'auto';
    }
    this.refreshEditorActions();
    $('#gutter').textContent = '';
    this.renderRecent();
  },

  async save({ force = false, mixedConfirmed = false } = {}) {
    const f = App.state.openFile;
    if (!f || f.binary) return;
    // Images and PDFs have no editable text buffer; Ctrl+S must never reach
    // fs.write.
    if (f.isImage === true || f.isPdf === true) return;
    // A second Ctrl+S while the first write is still in flight must not race
    // that write and turn its mtime refresh into a bogus ECONFLICT prompt.
    if (f.saving === true) return;
    // A truncated preview is only a bounded prefix. Writing it back would
    // replace the rest of the remote file with nothing.
    if (f.readOnly || f.truncated || f.truncatedChar) return;
    // Only clean UTF-8 can round-trip: UTF-16/GB18030 are read-only previews,
    // and a lossy decode would replace bytes that were never understood.
    if (f.encoding !== 'utf-8' || f.lossy || f.unsupported) return;
    // An unmodified file is not rewritten: this preserves mtime and the exact
    // bytes on disk (including BOM/EOL) when the user only presses Ctrl+S.
    if (f.dirty === false) return;
    const id = f.__target || this.targetId();
    if (id !== this.targetId() || !this.isTargetAlive(id)) return;
    const normalized = this.normalizeEol($('#editor').value);
    if (f.mixedEol && !mixedConfirmed) {
      const eolLabel = String(f.eol || 'lf').toUpperCase();
      const ok = await App.confirm({
        title: t('files.mixedEol.title'),
        message: t('files.mixedEol.msg', { name: this.basename(f.path), eol: eolLabel }),
        danger: true,
        okLabel: t('files.mixedEol.ok', { eol: eolLabel }),
      });
      if (!ok) return;
      mixedConfirmed = true;
    }
    if (id !== this.targetId() || !this.isTargetAlive(id) || App.state.openFile !== f) return;
    const content = this.serializeText(normalized, { eol: f.eol || 'lf', bom: f.bom === true });
    const valueAtWrite = $('#editor').value;
    f.saving = true;
    this.refreshEditorActions();
    let conflict = false;
    try {
      App.setStatus(t('status.saving'));
      const res = await window.api.fs.write(id, f.path, content, {
        mode: f.mode,
        expectedMtime: force ? undefined : f.mtime,
      });
      // Do not write the old target's response into a newer editor.
      if (!this.isTargetAlive(id) || App.state.openFile !== f) return;
      const currentValue = $('#editor').value;
      f.original = normalized; f.content = normalized;
      f.mixedEol = false;
      f.size = res.size; f.totalSize = res.size; f.mtime = res.mtime; f.mode = res.mode;
      // Keep later encoding switches in this session consistent with the file
      // that was just written instead of the bytes read before the edit.
      f.rawBytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(content) : null;
      f.bytes = f.rawBytes ? f.rawBytes.length : f.bytes;
      f.truncatedChar = false;
      if (currentValue === valueAtWrite) {
        f.dirty = false;
        $('#editor-modified').hidden = true;
      } else {
        // The write response describes only valueAtWrite. Keep what the user
        // typed meanwhile and recompute dirty against the text just persisted.
        this.onEditorInput();
      }
      $('#editor-info').textContent = this.editorInfoText(f);
      // A save can happen from the structured preview (dirty-only Save). Keep
      // the panel in sync with what was just written without forcing a toggle.
      if (f.viewMode === 'json' || f.viewMode === 'csv') this.renderStructuredView();
      App.setStatus(t('status.saved'));
      App.toast(t('toast.fileSaved', { name: this.basename(f.path) }), { type: 'success', timeout: 2200 });
    } catch (e) {
      App.setStatus();
      if (App.errCode(e) === 'ECONFLICT' && !force) conflict = true;
      else App.toast(App.errMsg(e), { type: 'error', title: t('files.saveFailed') });
    } finally {
      f.saving = false;
      if (App.state.openFile === f) this.refreshEditorActions();
    }
    // Retry only after the lock is released, so the recursive save can set it
    // again for its own write.
    if (conflict) {
      const ok = await App.confirm({
        title: t('files.conflict.title'),
        message: t('files.conflict.msg', { name: this.basename(f.path) }),
        danger: true,
        okLabel: t('files.conflict.ok'),
      });
      if (ok) await this.save({ force: true, mixedConfirmed: true });
    }
  },

  onEditorInput() {
    const f = App.state.openFile;
    if (!f) return;
    const dirty = this.normalizeEol($('#editor').value) !== f.original;
    f.dirty = dirty;
    $('#editor-modified').hidden = !dirty;
    // In a structured preview Save appears only for a dirty document, so the
    // shared action row must follow the dirty flag as the text changes.
    if (f.viewMode === 'json' || f.viewMode === 'csv') this.refreshEditorActions();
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
    // Ask before creating anything: cancelling the discard prompt must not
    // leave an empty file behind in the tree.
    if (!(await this.confirmDiscardCurrent())) return;
    if (!this.targetUnchanged(snapshot)) return;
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
  async download(entry = null) {
    const sel = entry || this.selectedForTarget();
    if (!sel) { App.toast(t('files.selectFirst'), { type: 'warn' }); return; }
    if (sel.type === 'dir') { App.toast(t('download.selectFile'), { type: 'warn' }); return; }
    const snapshot = this.captureTarget();
    if (!this.targetUnchanged(snapshot)
      || (sel.__target && sel.__target !== snapshot.id)) {
      App.toast(t('files.noConnection'), { type: 'warn' });
      return;
    }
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
