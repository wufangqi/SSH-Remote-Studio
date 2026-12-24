'use strict';
// Port forwarding panel: list active forwards and add local/remote/dynamic ones.
App.ports = {
  async refresh(id) {
    const sid = id || App.state.activeId;
    if (!sid) { App.state.forwards = []; this.render(); return; }
    try {
      App.state.forwards = await window.api.forward.list(sid);
    } catch (e) {
      App.state.forwards = [];
    }
    this.render();
  },

  render() {
    const body = $('#ports-body');
    body.innerHTML = '';
    const forwards = App.state.forwards;
    const badge = $('#port-count');
    const active = forwards.filter((f) => f.status === 'active').length;
    badge.textContent = active;
    badge.hidden = active === 0;
    this.renderGroupFilter(forwards);
    const filter = App.ui.forwardGroupFilter || '__all__';
    const visible = forwards.filter((f) => filter === '__all__'
      || (filter === '__ungrouped__' ? !f.group : f.group === filter));
    if (!App.ui.selectedForwards) App.ui.selectedForwards = new Set();
    const visibleIds = new Set(visible.map((f) => f.id));
    for (const id of App.ui.selectedForwards) if (!visibleIds.has(id)) App.ui.selectedForwards.delete(id);
    $('#ports-empty').hidden = forwards.length > 0;
    $('#ports-table').hidden = forwards.length === 0;

    const typeLabel = { local: t('fwd.local'), remote: t('fwd.remote'), dynamic: t('fwd.dynamic') };
    const statusText = (f) => this.statusText(f);
    const groups = [...new Set(forwards.map((f) => f.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));

    for (const f of visible) {
      const check = el('input', { type: 'checkbox', class: 'fwd-check', 'data-fid': f.id,
        'aria-label': t('ports.select', { label: f.label }) });
      check.checked = App.ui.selectedForwards.has(f.id);
      check.addEventListener('change', () => {
        if (check.checked) App.ui.selectedForwards.add(f.id);
        else App.ui.selectedForwards.delete(f.id);
        this.updateSelection();
      });
      const groupSelect = el('select', { class: 'fwd-group-select', 'data-fid': f.id,
        'aria-label': t('ports.group.set', { label: f.label }) });
      for (const group of groups) groupSelect.append(el('option', { value: group }, group));
      if (f.group && !groups.includes(f.group)) groupSelect.append(el('option', { value: f.group }, f.group));
      groupSelect.append(el('option', { value: '' }, t('ports.group.none')));
      groupSelect.value = f.group || '';
      groupSelect.addEventListener('change', async () => {
        groupSelect.disabled = true;
        try {
          await window.api.forward.setGroup(App.state.activeId, f.id, groupSelect.value);
          await this.refresh();
        } catch (e) {
          groupSelect.value = f.group || '';
          App.toast(App.errMsg(e), { type: 'error', title: t('ports.group.failed') });
        } finally { groupSelect.disabled = false; }
      });
      const actions = el('td', { class: 'fwd-actions' });
      if (f.status === 'active') {
        actions.append(el('button', {
          class: 'ghost danger small', title: t('fwd.stop.title'),
          onclick: () => this.stop(f.id),
        }, icon('x'), t('fwd.stop')));
      } else {
        actions.append(el('button', {
          class: 'ghost small', title: t('fwd.restart.title'),
          onclick: () => this.restart(f.id),
        }, icon('refresh'), t('fwd.restart')));
        actions.append(el('button', {
          class: 'ghost danger small', title: t('fwd.remove.title'),
          onclick: () => this.remove(f.id),
        }, icon('trash'), t('fwd.remove')));
      }
      const copyBtn = el('button', {
        class: 'icon-btn copy-btn', title: t('ports.copy'),
        onclick: () => this.copyAddr(`${f.bindHost}:${f.bindPort}`),
      }, icon('copy'));
      // Persisted (including imported or auto-restored) definitions can point at
      // a network interface. Keep the warning on the row so it stays visible
      // while the forward is stopped, not only when it starts.
      const exposedBadge = f.exposed
        ? el('span', {
          class: 'fwd-exposed', role: 'img', tabindex: '0',
          'aria-label': this.exposedText(f), title: this.exposedText(f),
        }, icon('alert'))
        : null;
      const tr = el('tr', { 'data-fid': f.id },
        el('td', { class: 'fwd-check-col' }, check),
        el('td', {}, el('span', { class: 'fwd-type ' + f.type }, typeLabel[f.type] || f.type)),
        el('td', {}, el('span', { class: 'fwd-label', title: App.fwdErr(f) || f.label }, f.label)),
        el('td', {}, el('span', { class: 'fwd-addr-wrap' }, el('span', { class: 'fwd-addr' }, `${f.bindHost}:${f.bindPort}`), copyBtn, exposedBadge)),
        el('td', {}, el('span', { class: 'status-pill ' + f.status, title: App.fwdErr(f) }, el('span', { class: 'sd' }), el('span', { class: 'fwd-status-text' }, statusText(f))),
          el('div', { class: 'fwd-health' }, this.healthText(f))),
        el('td', { class: 'mono' }, String(f.connections || 0)),
        el('td', {},
          el('div', { class: 'fwd-traffic' },
            el('span', { class: 't-up' }, `↑ ${fmtBytes(f.bytesUp || 0)}`), ' ',
            el('span', { class: 't-down' }, `↓ ${fmtBytes(f.bytesDown || 0)}`)),
          el('div', { class: 'fwd-rate', 'data-rate': f.id }, '')),
        el('td', {}, groupSelect),
        actions);
      body.append(tr);
    }
    this.updateSelection();
    this.updateLive();
  },

  renderGroupFilter(forwards) {
    const select = $('#fwd-group-filter');
    const current = App.ui.forwardGroupFilter || '__all__';
    const groups = [...new Set(forwards.map((f) => f.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    select.innerHTML = '';
    select.append(el('option', { value: '__all__' }, t('ports.group.all')));
    select.append(el('option', { value: '__ungrouped__' }, t('ports.group.none')));
    for (const group of groups) select.append(el('option', { value: group }, group));
    if (!['__all__', '__ungrouped__', ...groups].includes(current)) App.ui.forwardGroupFilter = '__all__';
    select.value = App.ui.forwardGroupFilter || '__all__';
    const grouped = select.value !== '__all__' && select.value !== '__ungrouped__';
    $('#btn-fwd-start-group').hidden = !grouped;
    $('#btn-fwd-stop-group').hidden = !grouped;
  },

  updateSelection() {
    const rows = $all('#ports-body .fwd-check');
    const selected = rows.filter((c) => c.checked).length;
    const all = $('#chk-select-all-forwards');
    all.checked = rows.length > 0 && selected === rows.length;
    all.indeterminate = selected > 0 && selected < rows.length;
    all.disabled = rows.length === 0;
    $('#btn-fwd-start-selected').disabled = selected === 0;
    $('#btn-fwd-stop-selected').disabled = selected === 0;
  },

  exposedText(f) {
    return t(f.type === 'dynamic' ? 'fwd.exposed.dynamic' : 'fwd.exposed.network');
  },

  statusText(f) {
    if (f.status === 'active') return t('fwd.status.active');
    if (f.status === 'starting') return t('fwd.status.starting');
    if (f.status === 'error') {
      if (f.nextRetryAt) return t('fwd.health.retrying', { n: f.healthFailures || 1, max: f.maxHealthAttempts || 3 });
      if (!f.healthFailures) return t('fwd.status.retrying', { n: Math.max(1, f.attempts || 1), max: f.maxAttempts || 5 });
      return t('fwd.status.error');
    }
    if (f.healthFailures) return t('fwd.health.failed', { n: f.healthFailures, max: f.maxHealthAttempts || 3 });
    return t('fwd.status.disconnected');
  },

  healthText(f) {
    const parts = [];
    if (f.lastCheckedAt) parts.push(t('fwd.health.checked', { time: fmtTime(f.lastCheckedAt) }));
    if (f.nextRetryAt) parts.push(t('fwd.health.next', { seconds: Math.max(0, Math.ceil((f.nextRetryAt - Date.now()) / 1000)) }));
    if (f.lastErrorAt && f.error) parts.push(t('fwd.health.lastError', { error: App.fwdErr(f) }));
    return parts.join(' · ');
  },

  async runBatch(action, ids, group) {
    const id = App.state.activeId;
    if (!id) return;
    try {
      const result = await window.api.forward.batch(id, { action, ...(ids ? { ids } : { group }) });
      App.state.forwards = result.forwards;
      App.ui.selectedForwards.clear();
      this.render();
      const failed = result.failed.length;
      App.toast(failed
        ? t('ports.batch.partial', { ok: result.succeeded, failed })
        : t('ports.batch.done', { n: result.succeeded }),
        { type: failed ? 'warn' : 'success' });
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('ports.batch.failed') });
    }
  },

  // Targeted per-second traffic/rate refresh without rebuilding rows.
  updateLive() {
    if ($('#view-ports').hidden) return;
    const mon = App.monitor;
    if (!mon) return;
    const sid = App.state.activeId;
    for (const f of App.state.forwards) {
      const row = $(`#ports-body tr[data-fid="${CSS.escape(f.id)}"]`);
      if (!row) continue;
      const traffic = row.querySelector('.fwd-traffic');
      if (traffic) {
        traffic.innerHTML = '';
        traffic.append(
          el('span', { class: 't-up' }, `↑ ${fmtBytes(f.bytesUp || 0)}`), ' ',
          el('span', { class: 't-down' }, `↓ ${fmtBytes(f.bytesDown || 0)}`));
      }
      const statusEl = row.querySelector('.fwd-status-text');
      if (statusEl) statusEl.textContent = this.statusText(f);
      const healthEl = row.querySelector('.fwd-health');
      if (healthEl) healthEl.textContent = this.healthText(f);
      const rateEl = row.querySelector('.fwd-rate');
      const r = mon.rates[(sid || '') + '/' + f.id];
      if (rateEl) {
        rateEl.textContent = (f.status === 'active' && r)
          ? `↑ ${fmtRate(r.up)}  ↓ ${fmtRate(r.down)}`
          : '';
      }
    }
  },

  async copyAddr(addr) {
    try {
      let ok = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try { await navigator.clipboard.writeText(addr); ok = true; } catch { /* fall through */ }
      }
      if (!ok) {
        const ta = el('textarea', { style: 'position:fixed;opacity:0' }, addr);
        document.body.append(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      }
      if (ok) App.toast(t('ports.copied'), { type: 'success', timeout: 1600 });
    } catch { /* clipboard unavailable — non-fatal */ }
  },

  async stop(fid) {
    const id = App.state.activeId;
    try {
      await window.api.forward.stop(id, fid);
      await this.refresh(id);
      App.toast(t('toast.fwdStopped'), { type: 'success', timeout: 2000 });
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('fwd.stopFailed') });
    }
  },

  async restart(fid) {
    const id = App.state.activeId;
    try {
      const f = await window.api.forward.restart(id, fid);
      await this.refresh(id);
      if (f && f.status === 'active') App.toast(t('toast.fwdStarted', { label: f.label }), { type: 'success' });
      else App.toast(t('toast.fwdFailed', { msg: App.fwdErr(f) }), { type: 'error', title: t('fwd.errorTitle') });
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('fwd.startFailed') });
    }
  },

  async remove(fid) {
    const ok = await App.confirm({
      title: t('fwd.remove.confirm.title'),
      message: t('fwd.remove.confirm.msg'),
      danger: true,
      okLabel: t('fwd.remove'),
    });
    if (!ok) return;
    const id = App.state.activeId;
    try {
      await window.api.forward.remove(id, fid);
      await this.refresh(id);
      App.toast(t('toast.fwdRemoved'), { type: 'success', timeout: 2000 });
    } catch (e) {
      App.toast(App.errMsg(e), { type: 'error', title: t('fwd.remove') });
    }
  },

  openForm(prefill) {
    if (!App.state.activeId) { App.toast(t('fwd.needConn'), { type: 'warn' }); return; }
    const types = {
      local: { name: t('fwd.local'), hint: t('fwd.local.hint') },
      remote: { name: t('fwd.remote'), hint: t('fwd.remote.hint') },
      dynamic: { name: t('fwd.dynamic'), hint: t('fwd.dynamic.hint') },
    };
    let curType = 'local';

    const bindHost = el('input', { type: 'text', value: '127.0.0.1' });
    const group = el('input', { type: 'text', value: '', maxlength: '80', placeholder: t('ph.group') });
    const bindPort = el('input', { type: 'number', value: '8080', min: '0', max: '65535' });
    const destHost = el('input', { type: 'text', value: '127.0.0.1' });
    const destPort = el('input', { type: 'number', value: '80', min: '1', max: '65535' });
    const hint = el('div', { class: 'field-hint' }, types.local.hint);
    const bindWarn = el('div', { class: 'field-hint warn', hidden: true }, t('fwd.bindHostWarn'));
    const isLoopback = (h) => /^(127(\.\d+){3}|localhost|\[?::1\]?)$/i.test(h);
    const updateBindWarn = () => {
      const h = bindHost.value.trim();
      const exposed = !!h && !isLoopback(h);
      bindWarn.textContent = t(curType === 'remote' ? 'fwd.bindHostWarn.remote' : 'fwd.bindHostWarn');
      bindWarn.hidden = !exposed;
    };
    const applyFieldCopy = () => {
      const key = (name) => t(`fwd.${curType}.${name}`);
      bindHostLabel.textContent = key('bindHost');
      bindPortLabel.textContent = key('bindPort');
      bindHostHelp.textContent = key('bindHost.help');
      bindPortHelp.textContent = key('bindPort.help');
      autoHint.textContent = key('autoPort');
      if (curType !== 'dynamic') {
        destHostLabel.textContent = key('destHost');
        destPortLabel.textContent = key('destPort');
        destHostHelp.textContent = key('destHost.help');
        destPortHelp.textContent = key('destPort.help');
      }
    };
    bindHost.addEventListener('input', updateBindWarn);

    const bindHostLabel = el('label');
    const bindPortLabel = el('label');
    const destHostLabel = el('label');
    const destPortLabel = el('label');
    const bindHostHelp = el('div', { class: 'field-hint' });
    const bindPortHelp = el('div', { class: 'field-hint' });
    const destHostHelp = el('div', { class: 'field-hint' });
    const destPortHelp = el('div', { class: 'field-hint' });
    const autoHint = el('div', { class: 'field-hint' });
    const destHostField = el('div', { class: 'field' }, destHostLabel, destHost, destHostHelp);
    const destPortField = el('div', { class: 'field' }, destPortLabel, destPort, destPortHelp);
    const destRow = el('div', { class: 'field-row' }, destHostField, destPortField);

    const radioRow = el('div', { class: 'radio-row' });
    const radios = {};
    const selectType = (tp) => {
      const wasDynamic = curType === 'dynamic';
      curType = tp;
      hint.textContent = types[tp].hint;
      const isDyn = tp === 'dynamic';
      // A SOCKS5 listener has no single destination: hide the target row and
      // only require the bind address/port. Only crossing the dynamic boundary
      // swaps the default port; a local<->remote switch keeps what was typed.
      destRow.hidden = isDyn;
      if (isDyn && !wasDynamic && bindPort.value === '8080') bindPort.value = '1080';
      else if (!isDyn && (wasDynamic || !bindPort.value)) bindPort.value = '8080';
      applyFieldCopy();
      for (const k of Object.keys(radios)) {
        radios[k].classList.toggle('checked', k === tp);
        radios[k].classList.remove('unavailable');
        radios[k].setAttribute('aria-disabled', 'false');
        radios[k].title = types[k].hint;
      }
      updateBindWarn();
    };
    for (const tp of ['local', 'remote', 'dynamic']) {
      const lbl = el('label', {}, types[tp].name);
      radios[tp] = lbl;
      lbl.addEventListener('click', () => selectType(tp));
      radioRow.append(lbl);
    }

    const errLine = el('div', { class: 'form-error' });
    const body = el('div', {},
      el('div', { class: 'field' }, el('label', {}, t('fwd.type')), radioRow),
      hint,
      el('div', { class: 'field-row', style: 'margin-top:12px' },
        el('div', { class: 'field', style: 'flex:2' }, bindHostLabel, bindHost, bindHostHelp),
        el('div', { class: 'field' }, bindPortLabel, bindPort, bindPortHelp)),
      bindWarn,
      destRow,
      autoHint,
      el('div', { class: 'field' }, el('label', {}, t('ports.group')), group,
        el('div', { class: 'field-hint' }, t('ports.group.hint'))),
      errLine);
    selectType('local');
    if (prefill && typeof prefill === 'object') {
      const tp = ['local', 'remote', 'dynamic'].includes(prefill.type) ? prefill.type : 'local';
      selectType(tp);
      if (prefill.bindHost) bindHost.value = String(prefill.bindHost);
      if (Number.isInteger(prefill.bindPort) && prefill.bindPort >= 0 && prefill.bindPort <= 65535) {
        bindPort.value = String(prefill.bindPort);
      }
      if (tp !== 'dynamic') {
        if (prefill.destHost) destHost.value = String(prefill.destHost);
        if (Number.isInteger(prefill.destPort) && prefill.destPort >= 1 && prefill.destPort <= 65535) {
          destPort.value = String(prefill.destPort);
        }
      }
      if (prefill.label || prefill.group) group.value = String(prefill.group || prefill.label).slice(0, 80);
      updateBindWarn();
    }

    const submit = async (close) => {
      const def = {
        type: curType,
        bindHost: bindHost.value.trim() || '127.0.0.1',
        bindPort: Number(bindPort.value),
        group: group.value.trim().slice(0, 80),
      };
      if (curType !== 'dynamic') {
        def.destHost = destHost.value.trim() || '127.0.0.1';
        def.destPort = Number(destPort.value);
        if (!Number.isInteger(def.destPort) || def.destPort < 1 || def.destPort > 65535) {
          errLine.textContent = t('err.destPort');
          return;
        }
      }
      if (!Number.isInteger(def.bindPort) || def.bindPort < 0 || def.bindPort > 65535) {
        errLine.textContent = t('err.bindPort');
        return;
      }
      try {
        const fwd = await window.api.forward.add(App.state.activeId, def);
        await this.refresh();
        close();
        if (fwd.status !== 'active') {
          App.toast(t('toast.fwdFailed', { msg: App.fwdErr(fwd) }), { type: 'error', title: t('fwd.errorTitle'), timeout: 8000 });
        } else {
          App.toast(t('toast.fwdStarted', { label: fwd.label }), { type: 'success' });
        }
      } catch (e) {
        // The bridge rolls the half-created definition back before rethrowing.
        // Refresh so the table matches the store (no duplicate row), and keep
        // the form open so the same values can be retried.
        await this.refresh(App.state.activeId);
        errLine.textContent = App.errMsg(e);
      }
    };

    App.modal({
      title: t('fwd.title'),
      body,
      width: 480,
      buttons: [
        { label: t('cancel'), class: 'ghost', onClick: (close) => close() },
        { label: t('fwd.submit'), class: 'primary', onClick: (close) => submit(close) },
      ],
    });
  },
};
