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
  providers: [],
  providerId: 'default',
  histories: new Map(),
  includeFile: false,
  includeForwards: false,
  MAX_HISTORY_TURNS: 12,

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
    if (this.activeRequest) this.stop();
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
      this.providers = Array.isArray(providers) ? providers : [];
      if (this.providers.length > 0) {
        if (!this.providers.some((p) => p.id === this.providerId)) {
          this.providerId = this.providers[0].id || 'default';
        }
        this.renderProviderSelect();
        this.fillProviderForm(this.providers.find((p) => p.id === this.providerId));
      } else {
        this.renderProviderSelect();
      }
    } catch { /* ignore when unconfigured */ }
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
    this.open = !!next;
    const drawer = $('#ai-drawer');
    const toggleBtn = $('#btn-ai-toggle');
    if (drawer) drawer.hidden = !this.open;
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', this.open);
      toggleBtn.setAttribute('aria-expanded', String(this.open));
    }
    if (this.open) {
      this.syncHostPolicyUi();
      this.syncContextChips();
      this.renderMessages();
    }
  },

  getOpenFileContext() {
    const path = App.state && App.state.openFile ? String(App.state.openFile) : '';
    const editor = $('#editor-text');
    if (!path || !editor) return null;
    const content = String(editor.value || '');
    const name = path.split('/').pop() || path;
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
  },

  async syncHostPolicyUi() {
    const policySel = $('#ai-host-policy');
    if (!policySel) return;
    const hostId = App.state.activeId;
    policySel.disabled = !hostId;
    if (!hostId || !window.api || !window.api.settings) return;
    try {
      const map = await window.api.settings.get('ai.hostPolicies', {});
      policySel.value = (map && map[hostId]) || 'allow_cloud';
    } catch { /* ignore */ }
  },

  toggleSettings() {
    this.settingsOpen = !this.settingsOpen;
    const panel = $('#ai-settings');
    if (panel) panel.hidden = !this.settingsOpen;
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
      this.setBusy(false);
      this.renderMessages();
    }
  },

  async diagnose({ question, terminalExcerpt }) {
    if (!window.api.ai) return;
    if (this.activeRequest) await this.stop();
    this.syncContextChips();
    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const redactEl = $('#ai-redact');
    const redact = redactEl ? !!redactEl.checked : true;
    const fileCtx = this.includeFile ? this.getOpenFileContext() : null;
    const activeFwds = this.includeForwards ? this.getActiveForwards() : [];
    const msgs = this.getMessages();
    const history = this.buildHistoryPayload(msgs);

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
      this.activeRequest = await window.api.ai.diagnose(request, (evt) => {
        if (!evt || typeof evt !== 'object') return;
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
          this.enhanceCodeBlocks();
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
    } catch (err) {
      assistantMsg.meta = App.errMsg(err) || t('ai.error');
      this.activeRequest = null;
      this.setBusy(false);
      this.renderMessages();
    }
  },

  async stop() {
    if (!this.activeRequest) return;
    const req = this.activeRequest;
    this.activeRequest = null;
    try { await req.cancel(); } catch { /* ignore */ }
    this.setBusy(false);
  },

  setBusy(busy) {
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
  },

  async enhanceCodeBlocks() {
    const wrap = $('#ai-messages');
    if (!wrap || !window.api.ai) return;
    const blocks = wrap.querySelectorAll('.md-code');
    const fileCtx = this.getOpenFileContext();
    for (const block of blocks) {
      if (block.dataset.aiEnhanced === '1') continue;
      block.dataset.aiEnhanced = '1';
      const codeEl = block.querySelector('pre code');
      const headEl = block.querySelector('.md-code-head');
      if (!codeEl || !headEl) continue;
      const command = String(codeEl.textContent || '').trim();
      if (!command) continue;

      const copyBtn = block.querySelector('[data-md-copy]');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(command);
            App.toast(t('ai.copied'), { type: 'success', title: t('ai.title'), timeout: 1800 });
          } catch { /* ignore */ }
        });
      }

      const actions = el('span', { class: 'ai-code-actions' });
      if (fileCtx) {
        const diffBtn = el('button', {
          type: 'button',
          class: 'ai-insert-btn',
          onclick: () => {
            const existing = block.querySelector('.ai-diff-view');
            if (existing) {
              existing.remove();
              diffBtn.textContent = t('ai.diff.preview');
              return;
            }
            const rows = this.computeLineDiff(fileCtx.content, command);
            const hasDiff = rows.some((r) => r.kind !== 'ctx');
            const panel = el('div', { class: 'ai-diff-view' },
              el('div', { class: 'ai-diff-head' }, t('ai.diff.title', { name: fileCtx.name })));
            if (!hasDiff) {
              panel.append(el('div', { class: 'ai-diff-line ai-diff-ctx' }, t('ai.diff.same')));
            } else {
              for (const r of this.foldDiffRows(rows, 3)) {
                if (r.kind === 'fold') {
                  panel.append(el('div', { class: 'ai-diff-fold' }, t('ai.diff.folded', { count: r.count })));
                  continue;
                }
                const prefix = r.kind === 'add' ? '+ ' : (r.kind === 'del' ? '- ' : '  ');
                panel.append(el('div', { class: `ai-diff-line ai-diff-${r.kind}` },
                  el('span', { class: 'ai-diff-ln' }, r.oldLine == null ? '' : String(r.oldLine)),
                  el('span', { class: 'ai-diff-ln' }, r.newLine == null ? '' : String(r.newLine)),
                  el('span', {}, prefix + r.line)));
              }
            }
            block.append(panel);
            diffBtn.textContent = t('ai.diff.hide');
          },
        }, t('ai.diff.preview'));
        actions.append(diffBtn);
      }

      const insertBtn = el('button', {
        type: 'button',
        class: 'ai-insert-btn',
        title: t('ai.insertSafe.title'),
        onclick: () => {
          if (App.terminal && typeof App.terminal.insertSafe === 'function') {
            App.terminal.insertSafe(command);
          }
        },
      }, t('ai.insertSafe'));

      try {
        const risk = await window.api.ai.checkCommandRisk(command);
        if (risk && risk.level === 'high') {
          block.classList.add('ai-risk-high');
          actions.append(el('span', { class: 'ai-risk-badge' }, t('ai.riskHigh')));
          insertBtn.disabled = true;
          insertBtn.title = t('ai.riskHigh.hint');
        }
      } catch { /* keep button enabled if static check unavailable */ }
      actions.append(insertBtn);
      headEl.append(actions);
    }
  },
};
