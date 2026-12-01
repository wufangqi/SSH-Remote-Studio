'use strict';
// Remote command panel: one exec request per Run on the active connection.
// Captured stdout/stderr and the exit status stay in memory only (no history
// is written to disk), and the captured text is inserted with textContent so
// remote bytes can never become markup.
App.exec = {
  // Mirror the backend defaults so the UI states the same caps it requests.
  TIMEOUT_MS: 30000,
  MAX_BYTES: 1024 * 1024,
  _running: false,
  _last: null,

  onShow() {
    // Output from another connection would be mislabeled under the new tab;
    // drop it instead of pretending it ran here.
    if (this._last && this._last.connectionId !== App.state.activeId) this.clear();
    this.render();
    const input = $('#exec-command');
    if (input && !this._running) input.focus();
  },

  async run() {
    if (this._running) return;
    const id = App.state.activeId;
    if (!id) {
      App.toast(t('exec.noConnection'), { type: 'warn' });
      return;
    }
    const input = $('#exec-command');
    const command = input ? String(input.value || '').trim() : '';
    if (!command) {
      App.toast(t('exec.emptyCommand'), { type: 'warn' });
      if (input) input.focus();
      return;
    }
    this._running = true;
    this._last = null;
    this.render();
    try {
      const result = await window.api.exec(id, command, {
        timeoutMs: this.TIMEOUT_MS,
        maxBytes: this.MAX_BYTES,
      });
      this._last = { connectionId: id, command, result };
    } catch (e) {
      this._last = { connectionId: id, command, error: e };
    } finally {
      this._running = false;
      // A command that finishes after the user switched sessions must not be
      // shown as if it ran on the newly active connection.
      if (this._last && this._last.connectionId !== App.state.activeId) this._last = null;
      this.render();
    }
  },

  clear() {
    if (this._running) return;
    this._last = null;
    this.render();
    const input = $('#exec-command');
    if (input) input.focus();
  },

  // render() doubles as the language-refresh hook: every label is derived from
  // the stored result instead of the first paint.
  render() {
    const meta = $('#exec-meta');
    const status = $('#exec-status');
    const duration = $('#exec-duration');
    const notice = $('#exec-notice');
    const output = $('#exec-output');
    const empty = $('#exec-empty');
    const runBtn = $('#btn-exec-run');
    const running = this._running;
    const last = this._last;

    if (runBtn) runBtn.disabled = running;
    if (meta) meta.hidden = !running && !last;
    if (empty) empty.hidden = running || !!last;
    if (notice) {
      notice.hidden = true;
      notice.textContent = '';
      notice.className = 'exec-notice';
    }
    if (duration) duration.textContent = '';

    if (running) {
      if (status) {
        status.textContent = t('exec.running');
        status.className = 'exec-status';
      }
      if (output) {
        output.textContent = '';
        output.hidden = true;
      }
      return;
    }

    if (!last) {
      if (status) {
        status.textContent = '';
        status.className = 'exec-status';
      }
      if (output) {
        output.textContent = '';
        output.hidden = true;
      }
      return;
    }

    if (last.error) {
      if (status) {
        status.textContent = t('exec.failed');
        status.className = 'exec-status err';
      }
      if (output) {
        output.textContent = '';
        output.hidden = true;
      }
      if (notice) {
        const timedOut = App.errCode(last.error) === 'ETIMEDOUT';
        notice.hidden = false;
        notice.className = 'exec-notice ' + (timedOut ? 'warn' : 'error');
        notice.textContent = timedOut ? t('exec.timeout') : App.errMsg(last.error);
      }
      return;
    }

    const result = last.result || {};
    const ok = result.code === 0 && !result.signal;
    if (status) {
      status.textContent = result.signal
        ? t('exec.signal', { signal: result.signal })
        : (typeof result.code === 'number' ? t('exec.exit', { code: result.code }) : t('exec.noExit'));
      status.className = 'exec-status ' + (ok ? 'ok' : 'err');
    }
    if (duration) duration.textContent = t('exec.duration', { ms: result.durationMs || 0 });
    if (output) {
      output.textContent = this.compose(result) || t('exec.noOutput');
      output.hidden = false;
    }
    if (result.truncated && notice) {
      notice.hidden = false;
      notice.className = 'exec-notice warn';
      notice.textContent = t('exec.truncated');
    }
  },

  compose(result) {
    const stdout = String(result.stdout || '');
    const stderr = String(result.stderr || '');
    if (!stderr) return stdout;
    // Keep stdout's own trailing newline; only add one when the streams would
    // otherwise run together.
    const head = !stdout ? '' : stdout.endsWith('\n') ? stdout : `${stdout}\n`;
    return `${head}${t('exec.stderrLabel')}\n${stderr}`;
  },
};