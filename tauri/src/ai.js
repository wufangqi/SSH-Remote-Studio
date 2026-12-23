'use strict';
// Human-controlled AI troubleshooting copilot drawer.
// Red lines: read-only by default, zero outbound HTTP in renderer, reuse
// AppMarkdown with allowImages=false, and safe terminal insert NEVER appends CR/LF.
App.ai = {
  open: false,
  settingsOpen: false,
  activeRequest: null,
  providerId: 'default',
  messages: [],

  init() {
    const toggleBtn = $('#btn-ai-toggle');
    const closeBtn = $('#ai-close');
    const settingsBtn = $('#ai-settings-btn');
    const saveProviderBtn = $('#ai-save-provider');
    const sendBtn = $('#ai-send');
    const stopBtn = $('#ai-stop');
    const input = $('#ai-input');
    const policySel = $('#ai-host-policy');

    if (toggleBtn) toggleBtn.addEventListener('click', () => this.toggle());
    if (closeBtn) closeBtn.addEventListener('click', () => this.setOpen(false));
    if (settingsBtn) settingsBtn.addEventListener('click', () => this.toggleSettings());
    if (saveProviderBtn) saveProviderBtn.addEventListener('click', () => this.saveProvider());
    if (sendBtn) sendBtn.addEventListener('click', () => this.sendFromComposer());
    if (stopBtn) stopBtn.addEventListener('click', () => this.stop());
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
  },

  async loadSavedMeta() {
    if (!window.api || !window.api.settings) return;
    try {
      const providers = await window.api.settings.get('ai.providers', []);
      if (Array.isArray(providers) && providers.length > 0) {
        const p = providers[0];
        this.providerId = p.id || 'default';
        const urlEl = $('#ai-base-url');
        const modelEl = $('#ai-model');
        if (urlEl && p.baseUrl) urlEl.value = p.baseUrl;
        if (modelEl && p.model) modelEl.value = p.model;
      }
    } catch { /* ignore when unconfigured */ }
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
    if (this.open) this.syncHostPolicyUi();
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
    const baseUrl = String($('#ai-base-url') ? $('#ai-base-url').value : '').trim();
    const model = String($('#ai-model') ? $('#ai-model').value : '').trim();
    const apiKeyInput = $('#ai-api-key');
    const apiKey = apiKeyInput ? String(apiKeyInput.value).trim() : '';
    try {
      const saved = await window.api.ai.saveProvider({
        id: this.providerId,
        displayName: model || this.providerId,
        baseUrl,
        model,
        apiKey: apiKey || null,
      });
      this.providerId = saved.id;
      if (apiKeyInput) apiKeyInput.value = '';
      App.toast(t('ai.providerSaved'), { type: 'success', title: t('ai.title') });
      this.settingsOpen = false;
      const panel = $('#ai-settings');
      if (panel) panel.hidden = true;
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

  async diagnose({ question, terminalExcerpt }) {
    if (!window.api.ai) return;
    if (this.activeRequest) await this.stop();
    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const redactEl = $('#ai-redact');
    const redact = redactEl ? !!redactEl.checked : true;

    const userMsg = {
      role: 'user',
      text: terminalExcerpt ? `${question}\n\n${terminalExcerpt.slice(0, 240)}${terminalExcerpt.length > 240 ? '…' : ''}` : question,
    };
    const assistantMsg = { role: 'assistant', text: '', meta: '' };
    this.messages.push(userMsg, assistantMsg);
    this.renderMessages();
    this.setBusy(true);

    const request = {
      requestId,
      providerId: this.providerId,
      hostId: App.state.activeId || null,
      question,
      terminalExcerpt: terminalExcerpt || null,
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
    if (sendBtn) sendBtn.disabled = !!busy;
    if (stopBtn) stopBtn.hidden = !busy;
  },

  renderMessages() {
    const wrap = $('#ai-messages');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (!this.messages.length) {
      wrap.append(el('div', { class: 'ai-empty' }, t('ai.empty')));
      return;
    }
    for (const msg of this.messages) {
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
