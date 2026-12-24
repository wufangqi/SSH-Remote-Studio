'use strict';
// Human-controlled AI troubleshooting copilot drawer.
// Red lines: read-only by default, zero outbound HTTP in renderer, reuse
// AppMarkdown with allowImages=false, safe terminal insert NEVER appends CR/LF,
// forward drafts only prefill the modal form, diff preview never writes files,
// and conversation history is kept strictly in memory per host (never persisted).
App.ai = {
  open: false,
  settingsOpen: false,
  activeRequest: null,
  busy: false,
  providers: [],
  providerId: 'default',
  histories: new Map(),
  includeFile: false,
  includeForwards: false,
  MAX_HISTORY_TURNS: 12,
  MIN_MAIN_WIDTH: 340,
  DRAWER_DEFAULT_WIDTH: 480,
  transferAuto: { savedCollapsed: null, aiCollapsed: false, userTouched: false },

  init() {
    const toggleBtn = $('#btn-ai-toggle');
    const closeBtn = $('#ai-close');
    const clearBtn = $('#ai-clear-chat');
    const settingsBtn = $('#ai-settings-btn');
    const saveProviderBtn = $('#ai-save-provider');
    const newProviderBtn = $('#ai-provider-new');
    const deleteProviderBtn = $('#ai-delete-provider');
    const testProviderBtn = $('#ai-test-provider');
    const providerSel = $('#ai-provider-select');
    const sendBtn = $('#ai-send');
    const stopBtn = $('#ai-stop');
    const previewRedactBtn = $('#ai-preview-redact');
    const input = $('#ai-input');
    const policySel = $('#ai-host-policy');
    const ctxFileBtn = $('#ai-ctx-file');
    const ctxForwardsBtn = $('#ai-ctx-forwards');
    const draftFwdBtn = $('#ai-draft-forward');

    if (toggleBtn) toggleBtn.addEventListener('click', () => this.toggle());
    if (closeBtn) closeBtn.addEventListener('click', () => this.setOpen(false));
    if (clearBtn) clearBtn.addEventListener('click', () => this.clearHistory());
    if (settingsBtn) settingsBtn.addEventListener('click', () => this.toggleSettings());
    if (saveProviderBtn) saveProviderBtn.addEventListener('click', () => this.saveProvider());
    if (newProviderBtn) newProviderBtn.addEventListener('click', () => this.newProvider());
    if (deleteProviderBtn) deleteProviderBtn.addEventListener('click', () => this.deleteProvider());
    if (testProviderBtn) testProviderBtn.addEventListener('click', () => this.testProvider());
    if (providerSel) {
      providerSel.addEventListener('change', () => this.selectProvider(providerSel.value));
    }
    if (sendBtn) sendBtn.addEventListener('click', () => this.sendFromComposer());
    if (stopBtn) stopBtn.addEventListener('click', () => this.stop());
    if (previewRedactBtn) previewRedactBtn.addEventListener('click', () => this.previewRedact());
    if (ctxFileBtn) {
      ctxFileBtn.addEventListener('click', () => {
        if (!this.getOpenFileContext()) return;
        this.includeFile = !this.includeFile;
        this.syncContextChips();
      });
    }
    if (ctxForwardsBtn) {
      ctxForwardsBtn.addEventListener('click', () => {
        if (!this.getActiveForwards().length) return;
        this.includeForwards = !this.includeForwards;
        this.syncContextChips();
      });
    }
    if (draftFwdBtn) draftFwdBtn.addEventListener('click', () => this.generateForwardDraft());
    if (policySel) {
      policySel.addEventListener('change', async () => {
        const hostId = App.state.activeId;
        if (!hostId || !window.api.ai) return;
        try {
          await window.api.ai.setHostPolicy(hostId, policySel.value);
          App.toast(t('ai.policySaved'), { type: 'success', title: t('ai.title') });
        } catch (err) {
          App.toast(App.errMsg(err), { type: 'error', title: t('ai.title') });
          this.syncHostPolicyUi();
        }
      });
    }
    if (input) {
      input.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          this.sendFromComposer();
        }
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        if (this.open) this.syncTransferAutoLayout();
      });
    }
    this._lastContextHostKey = this.historyKey();
    this.loadSavedMeta();
    this.syncContextChips();
  },

  historyKey() {
    return (App.state && App.state.activeId) ? String(App.state.activeId) : '__global__';
  },

  getMessages() {
    const key = this.historyKey();
    if (!this.histories.has(key)) this.histories.set(key, []);
    return this.histories.get(key);
  },

  clearHistory() {
    if (this.activeRequest || this.busy) this.stop();
    this.histories.set(this.historyKey(), []);
    this.renderMessages();
  },

  buildHistoryPayload(messages) {
    const clean = [];
    for (const m of messages) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const content = String(m.text || '').trim();
      if (!content) continue;
      clean.push({ role: m.role, content });
    }
    return clean.slice(-this.MAX_HISTORY_TURNS);
  },

  async loadSavedMeta() {
    if (!window.api || !window.api.settings) return;
    try {
      const providers = await window.api.settings.get('ai.providers', []);
      // Missing/null is unconfigured (normal default); other non-array shapes
      // or IPC read failures mean the config cannot be trusted.
      if (providers != null && !Array.isArray(providers)) {
        throw new Error('ai.providers setting has an unexpected shape');
      }
      this.providers = Array.isArray(providers) ? providers : [];
      this._providersLoadError = false;
      if (this.providers.length > 0) {
        if (!this.providers.some((p) => p.id === this.providerId)) {
          this.providerId = this.providers[0].id || 'default';
        }
        this.renderProviderSelect();
        this.fillProviderForm(this.providers.find((p) => p.id === this.providerId));
      } else {
        this.renderProviderSelect();
      }
    } catch (err) {
      this._providersLoadError = true;
      this.providers = [];
      this.renderProviderSelect();
      const detail = App.errMsg ? App.errMsg(err) : String((err && err.message) || err || '');
      App.toast(t('ai.settingsLoadFailed') + (detail ? `: ${detail}` : ''), {
        type: 'error',
        title: t('ai.title'),
      });
    }
  },

  renderProviderSelect() {
    const sel = $('#ai-provider-select');
    if (!sel) return;
    sel.innerHTML = '';
    for (const p of this.providers) {
      const opt = el('option', { value: p.id }, `${p.displayName || p.id} (${p.model || ''})`);
      sel.append(opt);
    }
    if (!this.providers.some((p) => p.id === this.providerId)) {
      sel.append(el('option', { value: this.providerId }, this.providerId));
    }
    sel.value = this.providerId;
  },

  fillProviderForm(p) {
    const nameEl = $('#ai-provider-name');
    const urlEl = $('#ai-base-url');
    const modelEl = $('#ai-model');
    const keyEl = $('#ai-api-key');
    if (nameEl) nameEl.value = p ? (p.displayName || p.id || '') : '';
    if (urlEl) urlEl.value = p ? (p.baseUrl || '') : '';
    if (modelEl) modelEl.value = p ? (p.model || '') : '';
    if (keyEl) keyEl.value = '';
  },

  selectProvider(id) {
    if (!id) return;
    this.providerId = String(id);
    const found = this.providers.find((p) => p.id === this.providerId) || null;
    this.fillProviderForm(found);
  },

  newProvider() {
    this.providerId = `provider-${Date.now().toString(36)}`;
    this.renderProviderSelect();
    this.fillProviderForm(null);
  },

  toggle() {
    this.setOpen(!this.open);
  },

  setOpen(next) {
    const wasOpen = this.open;
    this.open = !!next;
    const drawer = $('#ai-drawer');
    const toggleBtn = $('#btn-ai-toggle');
    if (drawer) drawer.hidden = !this.open;
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', this.open);
      toggleBtn.setAttribute('aria-expanded', String(this.open));
    }
    if (this.open) {
      if (!wasOpen) this.beginTransferSession();
      else this.syncTransferAutoLayout();
      this.syncHostPolicyUi();
      this.syncContextChips();
      this.renderMessages();
    } else if (wasOpen) {
      this.endTransferSession();
    }
  },

  // Pure budget decision so layout policy is unit-testable without layout.
  computeTransferAutoAction(input) {
    const s = input || {};
    if (!s.open || s.drawerMode || s.userTouched) return null;
    const minMain = this.MIN_MAIN_WIDTH || 340;
    const windowWidth = Number(s.windowWidth) || 0;
    if (!windowWidth) return null;
    const drawerWidth = Number(s.drawerWidth) || this.DRAWER_DEFAULT_WIDTH || 480;
    const sidebarWidth = Number(s.sidebarWidth) || 0;
    const transferOuterWidth = Number(s.transferOuterWidth) || 0;
    const base = windowWidth - sidebarWidth - drawerWidth;
    if (base < minMain) return null;
    const mainWithTransfer = base - transferOuterWidth;
    if (!s.transferCollapsed && mainWithTransfer < minMain) return 'collapse';
    if (s.transferCollapsed && s.aiCollapsed && s.savedCollapsed === false && mainWithTransfer >= minMain + 16) {
      return 'restore';
    }
    return null;
  },

  measureTransferLayoutMetrics() {
    const isDrawerMode = typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 1099px)').matches;
    const outerWidth = (node) => {
      if (!node || node.hidden) return 0;
      if (typeof node.getBoundingClientRect === 'function') {
        const r = node.getBoundingClientRect();
        if (r && r.width) return r.width;
      }
      return Number(node.offsetWidth) || 0;
    };
    const sidebar = $('#sidebar');
    const sidebarWidth = outerWidth(sidebar) + (sidebar && sidebar.classList && sidebar.classList.contains('rail') ? 0 : outerWidth($('#sidebar-resizer')));
    const tState = (App.transfer && App.transfer.state) || {};
    const transferOuterWidth = (outerWidth($('#transfer-panel')) || Number(tState.width) || 320)
      + outerWidth($('#transfer-resizer'));
    const winW = (typeof window !== 'undefined' && Number(window.innerWidth))
      || (typeof document !== 'undefined' && document.documentElement && Number(document.documentElement.clientWidth))
      || 0;
    return {
      open: !!this.open,
      drawerMode: !!isDrawerMode,
      windowWidth: winW,
      sidebarWidth,
      drawerWidth: this.DRAWER_DEFAULT_WIDTH || 480,
      transferOuterWidth,
      transferCollapsed: !!tState.collapsed,
      savedCollapsed: this.transferAuto ? this.transferAuto.savedCollapsed : null,
      aiCollapsed: !!(this.transferAuto && this.transferAuto.aiCollapsed),
      userTouched: !!(this.transferAuto && this.transferAuto.userTouched),
    };
  },

  syncTransferAutoLayout(metrics) {
    if (!App.transfer || typeof App.transfer.setCollapsed !== 'function') return null;
    const input = metrics || this.measureTransferLayoutMetrics();
    const action = this.computeTransferAutoAction(input);
    if (action === 'collapse') {
      this.transferAuto.aiCollapsed = true;
      App.transfer.setCollapsed(true, { persist: false });
    } else if (action === 'restore') {
      this.transferAuto.aiCollapsed = false;
      App.transfer.setCollapsed(this.transferAuto.savedCollapsed === true, { persist: false });
    }
    return action;
  },

  beginTransferSession() {
    const tState = (App.transfer && App.transfer.state) || {};
    this.transferAuto = { savedCollapsed: !!tState.collapsed, aiCollapsed: false, userTouched: false };
    this.syncTransferAutoLayout();
  },

  endTransferSession() {
    const st = this.transferAuto || {};
    // Below 1100px the transfer panel is an overlay drawer; restoring a
    // previously expanded inline panel here would unexpectedly pop that drawer
    // open, so only restore while the panel is inline.
    const overlayMode = typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 1099px)').matches;
    if (App.transfer && typeof App.transfer.setCollapsed === 'function'
        && !overlayMode
        && st.aiCollapsed && !st.userTouched && st.savedCollapsed === false) {
      App.transfer.setCollapsed(false, { persist: false });
    }
    this.transferAuto = { savedCollapsed: null, aiCollapsed: false, userTouched: false };
  },

  notifyTransferManualToggle() {
    if (!this.open || !this.transferAuto) return;
    this.transferAuto.userTouched = true;
    this.transferAuto.aiCollapsed = false;
  },

  // Rebuild drawer state for the currently active host (used on host switch).
  async refreshContext(options) {
    const reason = (options && options.reason) || 'switch';
    const hostKey = this.historyKey();
    const hostChanged = this._lastContextHostKey !== hostKey;
    if (hostChanged) {
      if (this.busy || this.activeRequest) {
        await this.stop();
      } else {
        this._reqSeq = (this._reqSeq || 0) + 1;
        this._draftSeq = (this._draftSeq || 0) + 1;
      }
      this._lastContextHostKey = hostKey;
    }
    this.syncContextChips();
    await this.syncHostPolicyUi();
    this.renderMessages();
    return reason;
  },

  // Re-render dynamic AI labels after a live language change without touching
  // composer text (#ai-input) or in-flight busy/request state.
  async refreshLocale() {
    this.syncContextChips();
    this.syncPolicyLabels();
    const wrap = $('#ai-messages');
    if (wrap && typeof wrap.querySelectorAll === 'function') {
      for (const block of wrap.querySelectorAll('.md-code')) {
        if (!block || !block.dataset || block.dataset.aiEnhanced !== '1') continue;
        const level = block.dataset.aiRisk || (block.classList.contains('ai-code-danger') ? 'high' : 'safe');
        const isHigh = level === 'high';
        const badge = typeof block.querySelector === 'function' ? block.querySelector('.ai-risk-badge') : null;
        if (badge) badge.textContent = isHigh ? t('ai.riskHigh') : (level === 'safe' ? t('ai.riskSafe') : t('ai.riskWarning'));
        const copyLabel = block.querySelector('.md-code-copy span');
        if (copyLabel) copyLabel.textContent = t('ai.copy');
        const buttons = typeof block.querySelectorAll === 'function' ? block.querySelectorAll('button') : [];
        for (const btn of buttons) {
          if (btn.classList.contains('ai-diff-btn')) {
            const hasPanel = typeof block.querySelector === 'function' && block.querySelector('.ai-diff-view');
            if (!hasPanel) btn.textContent = t('ai.diff.preview');
          } else if (btn.classList.contains('ai-insert-btn')) {
            btn.textContent = t('ai.insertSafe');
            btn.title = isHigh ? t('ai.riskHigh.hint') : t('ai.insertSafe.title');
          }
        }
        const hint = block.querySelector('.ai-code-hint');
        if (hint) hint.textContent = isHigh ? t('ai.riskHigh.footHint') : t('ai.insertSafe.footHint');
        const banner = block.querySelector('.ai-risk-banner');
        if (banner) banner.textContent = t('ai.riskHigh.banner');
      }
      await this.enhanceCodeBlocks();
    }
    await this.syncHostPolicyUi();
  },

  refreshFileContext() {
    this.syncContextChips();
    if (this.open) this.renderMessages();
  },

  syncPolicyLabels() {
    const policySel = $('#ai-host-policy');
    if (!policySel || typeof policySel.querySelectorAll !== 'function') return;
    for (const opt of policySel.querySelectorAll('option')) {
      if (opt && opt.dataset && opt.dataset.i18n) opt.textContent = t(opt.dataset.i18n);
    }
  },

  getOpenFileContext() {
    const f = App.state && App.state.openFile;
    if (!f || typeof f !== 'object') return null;
    if (f.binary || f.image) return null;
    const path = typeof f.path === 'string' ? f.path : '';
    if (!path) return null;
    // Never leak a file belonging to another target after switching hosts.
    if (f.__target) {
      const curTarget = App.state.localActive ? 'local' : (App.state.activeId || null);
      if (f.__target !== curTarget) return null;
      if (App.files && typeof App.files.isTargetAlive === 'function' && !App.files.isTargetAlive(f.__target)) return null;
    }
    const editor = $('#editor');
    const content = editor && typeof editor.value === 'string' ? editor.value : String(f.content || '');
    const name = path.split(/[\\/]/).pop() || path;
    return { path, name, content };
  },

  getActiveForwards() {
    const list = (App.state && Array.isArray(App.state.forwards)) ? App.state.forwards : [];
    return list.filter((f) => f && f.status === 'active');
  },

  formatForwardsSummary(forwards) {
    return forwards.map((f) => {
      const flag = f.type === 'remote' ? '-R' : (f.type === 'dynamic' ? '-D' : '-L');
      const dst = f.type === 'dynamic' ? 'SOCKS5' : `${f.destHost || '127.0.0.1'}:${f.destPort || ''}`;
      return `${flag} ${f.bindHost || '127.0.0.1'}:${f.bindPort} -> ${dst} (${f.status})`;
    }).join('\n');
  },

  syncContextChips() {
    const fileBtn = $('#ai-ctx-file');
    const fwdBtn = $('#ai-ctx-forwards');
    const fileCtx = this.getOpenFileContext();
    const activeFwds = this.getActiveForwards();

    if (!fileCtx) this.includeFile = false;
    if (!activeFwds.length) this.includeForwards = false;

    if (fileBtn) {
      fileBtn.disabled = !fileCtx;
      fileBtn.classList.toggle('active', !!fileCtx && this.includeFile);
      fileBtn.setAttribute('aria-pressed', String(!!fileCtx && this.includeFile));
      fileBtn.textContent = fileCtx ? t('ai.ctx.fileNamed', { name: fileCtx.name }) : t('ai.ctx.file');
      fileBtn.title = fileCtx ? fileCtx.path : '';
    }
    if (fwdBtn) {
      fwdBtn.disabled = !activeFwds.length;
      fwdBtn.classList.toggle('active', activeFwds.length > 0 && this.includeForwards);
      fwdBtn.setAttribute('aria-pressed', String(activeFwds.length > 0 && this.includeForwards));
      fwdBtn.textContent = activeFwds.length
        ? t('ai.ctx.forwards', { count: activeFwds.length })
        : t('ai.ctx.forwardsNone');
    }
    this.syncSessionInfo();
  },

  syncSessionInfo() {
    const infoEl = $('#ai-session-info');
    if (!infoEl) return;
    const hostId = App.state && App.state.activeId ? String(App.state.activeId) : '';
    const conns = (App.state && Array.isArray(App.state.connections)) ? App.state.connections : [];
    const found = hostId ? conns.find((c) => c && String(c.id) === hostId) : null;
    const name = found ? (found.name || found.host || hostId) : hostId;
    const label = hostId
      ? t('ai.sessionBound', { name, max: this.MAX_HISTORY_TURNS })
      : t('ai.sessionGlobal');
    infoEl.textContent = label;
    infoEl.title = label;
  },

  async syncHostPolicyUi() {
    const policySel = $('#ai-host-policy');
    if (!policySel) return;
    const hostId = App.state.activeId;
    const seq = (this._policySeq || 0) + 1;
    this._policySeq = seq;
    const clearError = () => policySel.classList.remove('ai-policy-error');
    if (!hostId) {
      policySel.disabled = true;
      policySel.value = 'disabled';
      clearError();
      this._lastPolicyErrorKey = null;
      return;
    }
    if (!window.api || !window.api.settings) {
      policySel.disabled = true;
      policySel.value = 'disabled';
      policySel.classList.add('ai-policy-error');
      return;
    }
    policySel.disabled = true;
    try {
      const map = await window.api.settings.get('ai.hostPolicies', {});
      if (seq !== this._policySeq || App.state.activeId !== hostId) return;
      const rawVal = (map && typeof map === 'object' && map[hostId] != null) ? map[hostId] : 'allow_cloud';
      if (!['allow_cloud', 'local_only', 'disabled'].includes(rawVal)) {
        throw new Error(`Invalid AI host policy value: ${String(rawVal)}`);
      }
      policySel.value = rawVal;
      policySel.disabled = false;
      clearError();
      this._lastPolicyErrorKey = null;
    } catch (err) {
      if (seq !== this._policySeq || App.state.activeId !== hostId) return;
      // Fail closed in UI as well: never display allow_cloud for unreadable policy.
      policySel.value = 'disabled';
      policySel.disabled = true;
      policySel.classList.add('ai-policy-error');
      const detail = App.errMsg ? App.errMsg(err) : String((err && err.message) || err || '');
      const errKey = `${hostId}:${detail}`;
      if (this._lastPolicyErrorKey !== errKey) {
        this._lastPolicyErrorKey = errKey;
        App.toast(t('ai.policyLoadFailed') + (detail ? `: ${detail}` : ''), {
          type: 'error',
          title: t('ai.title'),
        });
      }
    }
  },

  toggleSettings() {
    this.settingsOpen = !this.settingsOpen;
    const panel = $('#ai-settings');
    const btn = $('#ai-settings-btn');
    if (panel) panel.hidden = !this.settingsOpen;
    if (btn) {
      btn.classList.toggle('active', this.settingsOpen);
      btn.setAttribute('aria-expanded', String(this.settingsOpen));
    }
  },

  async saveProvider() {
    if (!window.api.ai) return;
    const displayName = String($('#ai-provider-name') ? $('#ai-provider-name').value : '').trim();
    const baseUrl = String($('#ai-base-url') ? $('#ai-base-url').value : '').trim();
    const model = String($('#ai-model') ? $('#ai-model').value : '').trim();
    const apiKeyInput = $('#ai-api-key');
    const apiKey = apiKeyInput ? String(apiKeyInput.value).trim() : '';
    try {
      const saved = await window.api.ai.saveProvider({
        id: this.providerId,
        displayName: displayName || model || this.providerId,
        baseUrl,
        model,
        apiKey: apiKey || null,
      });
      this.providerId = saved.id;
      const idx = this.providers.findIndex((p) => p.id === saved.id);
      if (idx >= 0) this.providers[idx] = saved;
      else this.providers.push(saved);
      this.renderProviderSelect();
      if (apiKeyInput) apiKeyInput.value = '';
      App.toast(t('ai.providerSaved'), { type: 'success', title: t('ai.title') });
    } catch (err) {
      App.toast(App.errMsg(err), { type: 'error', title: t('ai.title') });
    }
  },

  async deleteProvider() {
    if (!window.api.ai || typeof window.api.ai.deleteProvider !== 'function') return;
    const id = this.providerId;
    if (!id) return;
    try {
      await window.api.ai.deleteProvider(id);
      this.providers = this.providers.filter((p) => p.id !== id);
      this.providerId = this.providers.length ? this.providers[0].id : 'default';
      this.renderProviderSelect();
      this.fillProviderForm(this.providers.find((p) => p.id === this.providerId) || null);
      App.toast(t('ai.provider.deleted'), { type: 'success', title: t('ai.title') });
    } catch (err) {
      App.toast(App.errMsg(err), { type: 'error', title: t('ai.title') });
    }
  },

  async testProvider() {
    if (!window.api.ai || typeof window.api.ai.testProvider !== 'function') return;
    if (!this.providers.some((p) => p.id === this.providerId)) {
      App.toast(t('ai.provider.saveFirst'), { type: 'warn', title: t('ai.title') });
      return;
    }
    try {
      const res = await window.api.ai.testProvider(this.providerId);
      const msg = typeof res.modelCount === 'number'
        ? t('ai.provider.probeOkModels', { ms: res.latencyMs, count: res.modelCount })
        : t('ai.provider.probeOk', { ms: res.latencyMs });
      App.toast(msg, { type: 'success', title: t('ai.title') });
    } catch (err) {
      App.toast(App.errMsg(err), { type: 'error', title: t('ai.title') });
    }
  },

  sendFromComposer() {
    const input = $('#ai-input');
    const text = input ? String(input.value).trim() : '';
    if (!text) return;
    if (input) input.value = '';
    this.diagnose({ question: text, terminalExcerpt: null });
  },

  explainSelection(selectionText) {
    const text = String(selectionText || '').trim();
    if (!text) return;
    this.setOpen(true);
    this.diagnose({
      question: t('ai.prompt.explainSelection'),
      terminalExcerpt: text,
    });
  },

  diagnoseRecent(recentText) {
    const text = String(recentText || '').trim();
    if (!text) {
      App.toast(t('ai.emptyTerminal'), { type: 'warn', title: t('ai.title') });
      return;
    }
    this.setOpen(true);
    this.diagnose({
      question: t('ai.prompt.diagnoseRecent'),
      terminalExcerpt: text,
    });
  },

  async generateForwardDraft() {
    if (!window.api.ai || typeof window.api.ai.generateForward !== 'function') return;
    const input = $('#ai-input');
    const text = input ? String(input.value).trim() : '';
    if (!text) {
      App.toast(t('ai.draftForward.empty'), { type: 'warn', title: t('ai.title') });
      return;
    }
    if (input) input.value = '';
    const redactEl = $('#ai-redact');
    const redact = redactEl ? !!redactEl.checked : true;
    const msgs = this.getMessages();

    msgs.push({ role: 'user', text });
    const draftMsg = { role: 'draft', draft: null, meta: '…' };
    msgs.push(draftMsg);
    this.renderMessages();
    this.setBusy(true);
    const dseq = (this._draftSeq || 0) + 1;
    this._draftSeq = dseq;
    const draftHostKey = this.historyKey();
    const isDraftCurrent = () => dseq === this._draftSeq && this.historyKey() === draftHostKey;

    try {
      const draft = await window.api.ai.generateForward({
        providerId: this.providerId,
        hostId: App.state.activeId || null,
        request: text,
        redact,
      });
      draftMsg.draft = draft;
      draftMsg.meta = '';
    } catch (err) {
      draftMsg.meta = App.errMsg(err) || t('ai.error');
    } finally {
      if (isDraftCurrent()) {
        this.setBusy(false);
        this.renderMessages();
      } else if (this.historyKey() === draftHostKey) {
        this.renderMessages();
      }
    }
  },

  async diagnose({ question, terminalExcerpt }) {
    if (!window.api.ai) return;
    if (this.activeRequest || this.busy) await this.stop();
    this.syncContextChips();
    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const redactEl = $('#ai-redact');
    const redact = redactEl ? !!redactEl.checked : true;
    const fileCtx = this.includeFile ? this.getOpenFileContext() : null;
    const activeFwds = this.includeForwards ? this.getActiveForwards() : [];
    const msgs = this.getMessages();
    const history = this.buildHistoryPayload(msgs);
    const seq = (this._reqSeq || 0) + 1;
    this._reqSeq = seq;
    const reqHostKey = this.historyKey();
    this._reqHostKey = reqHostKey;
    this._lastRequestId = requestId;
    const isCurrent = () => seq === this._reqSeq && this.historyKey() === reqHostKey;

    const userMsg = {
      role: 'user',
      text: terminalExcerpt ? `${question}\n\n${terminalExcerpt.slice(0, 240)}${terminalExcerpt.length > 240 ? '…' : ''}` : question,
    };
    const assistantMsg = { role: 'assistant', text: '', meta: '' };
    msgs.push(userMsg, assistantMsg);
    this.renderMessages();
    this.setBusy(true);

    const request = {
      requestId,
      providerId: this.providerId,
      hostId: App.state.activeId || null,
      question,
      terminalExcerpt: terminalExcerpt || null,
      filePath: fileCtx ? fileCtx.path : null,
      fileContent: fileCtx ? fileCtx.content : null,
      forwardsSummary: activeFwds.length ? this.formatForwardsSummary(activeFwds) : null,
      history,
      redact,
    };

    try {
      const handle = await window.api.ai.diagnose(request, (evt) => {
        if (!evt || typeof evt !== 'object') return;
        // Drop callbacks once cancelled, superseded, or after a host switch.
        if (!isCurrent()) return;
        if (evt.kind === 'delta') {
          assistantMsg.text += evt.text || '';
          this.renderMessages();
        } else if (evt.kind === 'done') {
          if (evt.redactedCount > 0) {
            assistantMsg.meta = t('ai.redactedMeta', { count: evt.redactedCount });
          }
          this.activeRequest = null;
          this.setBusy(false);
          this.renderMessages();
        } else if (evt.kind === 'cancelled') {
          assistantMsg.meta = t('ai.cancelled');
          this.activeRequest = null;
          this.setBusy(false);
          this.renderMessages();
        } else if (evt.kind === 'error') {
          assistantMsg.meta = evt.message || t('ai.error');
          this.activeRequest = null;
          this.setBusy(false);
          this.renderMessages();
        }
      });
      // Handle promise resolved after completion, cancellation, or host switch.
      if (!isCurrent() || !this.busy) {
        if (handle && typeof handle.cancel === 'function') {
          try { await handle.cancel(); } catch { /* ignore */ }
        }
        return;
      }
      this.activeRequest = handle;
    } catch (err) {
      if (!isCurrent()) return;
      assistantMsg.meta = App.errMsg(err) || t('ai.error');
      this.activeRequest = null;
      this.setBusy(false);
      this.renderMessages();
    }
  },

  async stop() {
    this._reqSeq = (this._reqSeq || 0) + 1;
    this._draftSeq = (this._draftSeq || 0) + 1;
    const req = this.activeRequest;
    this.activeRequest = null;
    this._reqHostKey = null;
    this.setBusy(false);
    if (req && typeof req.cancel === 'function') {
      try { await req.cancel(); } catch { /* ignore */ }
    } else if (this._lastRequestId && window.api && window.api.ai && typeof window.api.ai.cancel === 'function') {
      // The diagnose handle promise may still be pending when stop/switch runs.
      try { await window.api.ai.cancel(this._lastRequestId); } catch { /* ignore */ }
    }
  },

  setBusy(busy) {
    this.busy = !!busy;
    const sendBtn = $('#ai-send');
    const stopBtn = $('#ai-stop');
    const draftBtn = $('#ai-draft-forward');
    if (sendBtn) sendBtn.disabled = !!busy;
    if (draftBtn) draftBtn.disabled = !!busy;
    if (stopBtn) stopBtn.hidden = !busy;
  },

  async previewRedact() {
    if (!window.api.ai || typeof window.api.ai.previewRedact !== 'function') return;
    this.syncContextChips();
    const input = $('#ai-input');
    const question = input ? String(input.value).trim() : '';
    const fileCtx = this.includeFile ? this.getOpenFileContext() : null;
    const activeFwds = this.includeForwards ? this.getActiveForwards() : [];
    if (!question && !fileCtx && !activeFwds.length) {
      App.toast(t('ai.previewRedact.empty'), { type: 'warn', title: t('ai.title') });
      return;
    }
    try {
      const res = await window.api.ai.previewRedact({
        question,
        terminalExcerpt: null,
        filePath: fileCtx ? fileCtx.path : null,
        fileContent: fileCtx ? fileCtx.content : null,
        forwardsSummary: activeFwds.length ? this.formatForwardsSummary(activeFwds) : null,
      });
      this.getMessages().push({
        role: 'redactPreview',
        count: res.redactedCount || 0,
        text: res.text || '',
      });
      this.renderMessages();
    } catch (err) {
      App.toast(App.errMsg(err) || t('ai.error'), { type: 'error', title: t('ai.title') });
    }
  },

  computeLineDiff(beforeText, afterText) {
    const a = String(beforeText || '').replace(/\r\n/g, '\n').split('\n');
    const b = String(afterText || '').replace(/\r\n/g, '\n').split('\n');
    if (a.length * b.length > 160000) {
      return [
        ...a.slice(0, 60).map((line, idx) => ({ kind: 'del', line, oldLine: idx + 1, newLine: null })),
        ...b.slice(0, 60).map((line, idx) => ({ kind: 'add', line, oldLine: null, newLine: idx + 1 })),
      ];
    }
    const n = a.length;
    const m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        out.push({ kind: 'ctx', line: a[i], oldLine: i + 1, newLine: j + 1 });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ kind: 'del', line: a[i], oldLine: i + 1, newLine: null });
        i += 1;
      } else {
        out.push({ kind: 'add', line: b[j], oldLine: null, newLine: j + 1 });
        j += 1;
      }
    }
    while (i < n) { out.push({ kind: 'del', line: a[i], oldLine: i + 1, newLine: null }); i += 1; }
    while (j < m) { out.push({ kind: 'add', line: b[j], oldLine: null, newLine: j + 1 }); j += 1; }
    return out;
  },

  foldDiffRows(rows, context = 3) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const keep = new Uint8Array(rows.length);
    for (let idx = 0; idx < rows.length; idx += 1) {
      if (rows[idx].kind !== 'ctx') {
        const start = Math.max(0, idx - context);
        const end = Math.min(rows.length - 1, idx + context);
        for (let k = start; k <= end; k += 1) keep[k] = 1;
      }
    }
    const folded = [];
    let hiddenCount = 0;
    for (let idx = 0; idx < rows.length; idx += 1) {
      if (keep[idx]) {
        if (hiddenCount > 0) {
          folded.push({ kind: 'fold', count: hiddenCount });
          hiddenCount = 0;
        }
        folded.push(rows[idx]);
      } else {
        hiddenCount += 1;
      }
    }
    if (hiddenCount > 0) folded.push({ kind: 'fold', count: hiddenCount });
    return folded;
  },

  renderDraftCard(msg) {
    if (!msg.draft) {
      return el('div', { class: 'ai-msg ai-msg-assistant' },
        el('div', { class: 'ai-msg-meta' }, msg.meta || '…'));
    }
    const d = msg.draft;
    const flag = d.type === 'remote' ? '-R' : (d.type === 'dynamic' ? '-D' : '-L');
    const dst = d.type === 'dynamic' ? 'SOCKS5' : `${d.destHost || '127.0.0.1'}:${d.destPort || ''}`;
    const spec = `${flag} ${d.bindHost || '127.0.0.1'}:${d.bindPort} → ${dst}${d.label ? ` (${d.label})` : ''}`;
    const applyBtn = el('button', {
      type: 'button',
      class: 'primary small',
      onclick: () => {
        if (!App.state.activeId) {
          App.toast(t('ai.draftForward.needConn'), { type: 'warn', title: t('ai.title') });
          return;
        }
        if (App.ports && typeof App.ports.openForm === 'function') {
          App.ports.openForm(d);
        }
      },
    }, t('ai.draftForward.apply'));
    return el('div', { class: 'ai-msg ai-draft-card' },
      el('div', { class: 'ai-draft-spec' }, spec),
      el('div', { class: 'ai-draft-note' }, t('ai.draftForward.note')),
      el('div', { class: 'ai-draft-actions' }, applyBtn));
  },

  renderMessages() {
    const wrap = $('#ai-messages');
    if (!wrap) return;
    const msgs = this.getMessages();
    wrap.innerHTML = '';
    if (Array.isArray(wrap.children)) wrap.children.length = 0;
    if (!msgs.length) {
      wrap.append(el('div', { class: 'ai-empty' }, t('ai.empty')));
      return;
    }
    for (const msg of msgs) {
      if (msg.role === 'draft') {
        wrap.append(this.renderDraftCard(msg));
        continue;
      }
      if (msg.role === 'redactPreview') {
        wrap.append(el('div', { class: 'ai-msg ai-redact-preview' },
          el('div', { class: 'ai-msg-meta' }, t('ai.previewRedact.meta', { count: msg.count || 0 })),
          el('pre', {}, msg.text || '')));
        continue;
      }
      const node = el('div', { class: `ai-msg ai-msg-${msg.role}` });
      if (msg.role === 'assistant' && window.AppMarkdown) {
        node.innerHTML = window.AppMarkdown.render(msg.text || '…', { allowImages: false });
      } else {
        node.textContent = msg.text;
      }
      if (msg.meta) node.append(el('div', { class: 'ai-msg-meta' }, msg.meta));
      wrap.append(node);
    }
    wrap.scrollTop = wrap.scrollHeight;
    // Enhance code cards once a render pass settles (skipped during token deltas
    // so streaming never spams risk-check IPC or loses buttons on re-render).
    if (!this.busy) this.enhanceCodeBlocks();
  },

  async copyCommand(text) {
    if (!text) return false;
    if (App.files && typeof App.files.writeClipboard === 'function') {
      try {
        const ok = await App.files.writeClipboard(text);
        if (ok !== false) return true;
      } catch { /* fall back to navigator.clipboard */ }
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  },

  bindCodeCopy(block, command) {
    const copyBtn = block.querySelector('.md-code-copy');
    if (!copyBtn || !command) return;
    const label = copyBtn.querySelector('span');
    if (label) label.textContent = t('ai.copy');
    // Idempotent property assignment (never stacks duplicate listeners).
    copyBtn.onclick = async () => {
      const ok = await this.copyCommand(command);
      if (ok) App.toast(t('ai.copied'), { type: 'success', title: t('ai.title'), timeout: 1800 });
      return ok;
    };
  },

  async enhanceCodeBlocks() {
    const wrap = $('#ai-messages');
    if (!wrap || !window.api || !window.api.ai || typeof wrap.querySelectorAll !== 'function') return;
    const blocks = wrap.querySelectorAll('.md-code');
    const fileCtx = this.getOpenFileContext();
    for (const block of blocks) {
      if (!block || !block.dataset || block.dataset.aiEnhanced === '1') continue;
      const codeEl = block.querySelector('pre code');
      const headEl = block.querySelector('.md-code-head');
      if (!codeEl || !headEl) continue;
      const command = String(codeEl.textContent || '').trim();
      block.dataset.aiEnhanced = '1';
      if (!command) continue;

      // Mermaid source blocks are diagrams, never shell commands.
      if (block.classList.contains('md-mermaid')) {
        this.bindCodeCopy(block, command);
        continue;
      }
      this.bindCodeCopy(block, command);

      let level = 'warning';
      if (typeof window.api.ai.checkCommandRisk === 'function') {
        try {
          const risk = await window.api.ai.checkCommandRisk(command);
          if (risk && (risk.level === 'safe' || risk.level === 'warning' || risk.level === 'high')) {
            level = risk.level;
          }
        } catch { /* fall back to 'warning' badge with insert still gated by human review */ }
      }
      block.dataset.aiRisk = level;
      const isHigh = level === 'high';
      const fileCtxNow = this.getOpenFileContext() || fileCtx;
      const copyBtn = block.querySelector('.md-code-copy');

      const badgeClass = isHigh ? 'ai-risk-high' : (level === 'safe' ? 'ai-risk-safe' : 'ai-risk-warning');
      const badgeText = isHigh ? t('ai.riskHigh') : (level === 'safe' ? t('ai.riskSafe') : t('ai.riskWarning'));
      const badge = el('span', { class: `ai-risk-badge ${badgeClass}` }, badgeText);
      if (copyBtn && typeof headEl.insertBefore === 'function') headEl.insertBefore(badge, copyBtn);
      else headEl.append(badge);

      const preEl = block.querySelector('pre');
      let bodyEl = block.querySelector('.ai-code-body');
      if (!bodyEl && preEl && typeof block.insertBefore === 'function') {
        bodyEl = el('div', { class: 'ai-code-body' });
        const lines = command.split('\n').map((_, i) => String(i + 1)).join('\n');
        const gutter = el('div', { class: 'ai-code-gutter', 'aria-hidden': 'true' }, lines);
        block.insertBefore(bodyEl, preEl);
        bodyEl.append(gutter);
        bodyEl.append(preEl);
      }

      if (isHigh) {
        block.classList.add('ai-code-danger');
        const banner = el('div', { class: 'ai-risk-banner', role: 'note' }, t('ai.riskHigh.banner'));
        if (bodyEl && typeof block.insertBefore === 'function') block.insertBefore(banner, bodyEl);
        else block.append(banner);
      }

      const actions = el('span', { class: 'ai-code-actions' });
      let footEl = null;
      if (fileCtxNow && !isHigh) {
        const fileCtx = fileCtxNow;
        let expandedAll = false;
        let panel = null;
        const diffBtn = el('button', {
          type: 'button',
          class: 'ai-insert-btn ai-diff-btn',
        }, t('ai.diff.preview'));

        const buildDiffPanel = () => {
          const root = el('div', { class: 'ai-diff-view' },
            el('div', { class: 'ai-diff-head' }, t('ai.diff.title', { name: fileCtx.name })));
          const rows = this.computeLineDiff(fileCtx.content, command);
          const hasDiff = rows.some((r) => r.kind !== 'ctx');
          if (!hasDiff) {
            root.append(el('div', { class: 'ai-diff-same' }, t('ai.diff.same')));
            return root;
          }
          const shown = expandedAll ? rows : this.foldDiffRows(rows, 3);
          for (const r of shown) {
            if (r.kind === 'fold') {
              root.append(el('button', {
                type: 'button',
                class: 'ai-diff-fold',
                title: t('ai.diff.expand', { count: r.count }),
                onclick: () => {
                  expandedAll = true;
                  const next = buildDiffPanel();
                  if (panel && typeof block.insertBefore === 'function') block.insertBefore(next, panel);
                  if (panel) panel.remove();
                  panel = next;
                },
              }, t('ai.diff.folded', { count: r.count })));
              continue;
            }
            const prefix = r.kind === 'add' ? '+ ' : (r.kind === 'del' ? '- ' : '  ');
            root.append(el('div', { class: `ai-diff-line ai-diff-${r.kind}` },
              el('span', { class: 'ai-diff-ln' }, r.oldLine == null ? '' : String(r.oldLine)),
              el('span', { class: 'ai-diff-ln' }, r.newLine == null ? '' : String(r.newLine)),
              el('span', { class: 'ai-diff-code' }, prefix + r.line)));
          }
          return root;
        };

        diffBtn.onclick = () => {
          if (panel) {
            panel.remove();
            panel = null;
            diffBtn.textContent = t('ai.diff.preview');
            return;
          }
          panel = buildDiffPanel();
          if (footEl && typeof block.insertBefore === 'function') block.insertBefore(panel, footEl);
          else block.append(panel);
          diffBtn.textContent = t('ai.diff.hide');
        };
        actions.append(diffBtn);
      }

      const insertBtn = el('button', {
        type: 'button',
        class: 'ai-insert-btn ai-btn-primary',
        title: isHigh ? t('ai.riskHigh.hint') : t('ai.insertSafe.title'),
        'aria-disabled': String(isHigh),
        onclick: () => {
          // Hard guard: high-risk commands can only be copied, never inserted.
          if (insertBtn.disabled || isHigh) return false;
          if (App.terminal && typeof App.terminal.insertSafe === 'function') {
            return App.terminal.insertSafe(command);
          }
          return false;
        },
      }, t('ai.insertSafe'));
      insertBtn.disabled = isHigh;
      actions.append(insertBtn);

      const hintText = isHigh ? t('ai.riskHigh.footHint') : t('ai.insertSafe.footHint');
      footEl = el('div', { class: 'ai-code-foot' },
        el('span', { class: 'ai-code-hint' }, hintText),
        actions);
      if (typeof block.append === 'function') block.append(footEl);
    }
  },
};
