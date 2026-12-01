'use strict';
// Facade that owns live SSH sessions and their SFTP + forwarding services,
// and delegates persistence to a Store. This is the single surface the
// Electron IPC layer talks to. Electron-free.
const EventEmitter = require('node:events');
const { SshSession } = require('./ssh-session');
const { SftpService } = require('./sftp-service');
const { ForwardService } = require('./forward-service');

function serializeError(e) {
  if (!e) return null;
  return { message: e.friendly || e.message || String(e), code: e.code || null };
}

function normalizeGroup(value) {
  return typeof value === 'string' ? value.trim().slice(0, 80) : '';
}

class RemoteManager extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {object|null} [opts.store]
   * @param {string} [opts.hostKeyPolicy]
   * @param {{attempts?:number, delayMs?:number}} [opts.forwardRetry] bind-failure retry budget
   * @param {object} [opts.reconnect] unexpected-disconnect recovery policy
   * @param {object} [opts.forwardHealth] listener/transport health-check policy
   */
  constructor({ store = null, hostKeyPolicy = 'tofu', forwardRetry = null, reconnect = null, forwardHealth = null } = {}) {
    super();
    this.store = store;
    this.hostKeyPolicy = hostKeyPolicy;
    this.forwardRetry = forwardRetry || {};
    this.reconnectPolicy = {
      enabled: !reconnect || reconnect.enabled !== false,
      baseDelayMs: Math.max(0, Number(reconnect && reconnect.baseDelayMs) || 1000),
      maxDelayMs: Math.max(0, Number(reconnect && reconnect.maxDelayMs) || 30000),
      // 0 means retry indefinitely while the app remains open.
      maxAttempts: Math.max(0, Number(reconnect && reconnect.maxAttempts) || 0),
    };
    this.forwardHealth = forwardHealth || {};
    this.sessions = new Map(); // id -> { session, sftp, forwards }
    this._shuttingDown = false;
  }

  _createEntry(config) {
    const session = new SshSession(config, {
      hostKeyStore: this.store ? this.store.hostKeyStore() : null,
      hostKeyPolicy: this.hostKeyPolicy,
    });
    const sftp = new SftpService(session);
    const forwards = new ForwardService(session, { ...this.forwardHealth,
      maxAttempts: this.forwardRetry.attempts ?? 5,
      retryDelayMs: this.forwardRetry.delayMs ?? 1000,
    });
    const id = session.id;
    const entry = {
      session, sftp, forwards, config: { ...session.config },
      suppressReconnect: false, everConnected: false, reconnectTimer: null,
      controlledRecovery: false,
      reconnect: this._emptyReconnect(),
    };
    this.sessions.set(id, entry);

    session.on('state', (state) => {
      this.emit('state', { id, state });
      this._persistActiveSessions();
    });
    // NB: use a non-special event name; emitting 'error' with no listener throws.
    // Background retry failures are carried by the reconnect event instead of
    // producing a toast for every attempt.
    session.on('error', (error) => {
      if (!entry.reconnecting) this.emit('session-error', { id, error: serializeError(error) });
    });
    session.on('close', (_sessionId, info = {}) => {
      this.emit('close', { id, reason: info.reason || 'remote' });
      if (info.cause === 'transport-invalidated') entry.controlledRecovery = true;
      const manual = entry.suppressReconnect || info.reason === 'manual';
      if (!manual && !entry.reconnecting && entry.everConnected && this._autoReconnectEnabled(entry)) {
        this._scheduleReconnect(id, { lastError: session.lastError ? serializeError(session.lastError) : null });
      }
    });
    session.on('ready', () => {
      entry.everConnected = true;
      entry.reconnecting = false;
      entry.controlledRecovery = false;
      // entry.config already holds the latest persisted edits applied before
      // connect; never replace them with the attempt's earlier snapshot.
      entry.reconnect = { ...this._emptyReconnect(), state: 'connected' };
      this.emit('ready', { id });
      this.emit('reconnect', { id, ...entry.reconnect });
      this._persistActiveSessions();
    });
    session.on('hostkey-new', (info) => this.emit('hostkey-new', { id, ...info }));
    session.on('hostkey-mismatch', (info) => this.emit('hostkey-mismatch', { id, ...info }));
    forwards.on('added', (forward) => this.emit('forward-added', { id, forward }));
    forwards.on('removed', (info) => this.emit('forward-removed', { id, ...info }));
    forwards.on('forward-error', (info) => this.emit('forward-error', { id, ...info }));
    forwards.on('forward-health', (info) => this.emit('forward-health', { id, ...info }));
    forwards.on('changed', (list) => this.emit('forward-changed', { id, forwards: list }));
    return entry;
  }

  _emptyReconnect() {
    return { state: 'idle', attempt: 0, delayMs: 0, nextRetryAt: null, lastError: null };
  }

  _autoReconnectEnabled(entry) {
    return !this._shuttingDown && this.reconnectPolicy.enabled && entry.config.autoReconnect !== false;
  }

  _emitReconnect(id, entry, patch = {}) {
    Object.assign(entry.reconnect, patch);
    this.emit('reconnect', { id, ...entry.reconnect });
  }

  _clearReconnectTimer(entry) {
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }

  _scheduleReconnect(id, { immediate = false, lastError = null } = {}) {
    const entry = this.sessions.get(id);
    if (!entry || entry.suppressReconnect || entry.session.state === 'connected' || !this._autoReconnectEnabled(entry)) return;
    if (entry.reconnectTimer) return;
    const p = this.reconnectPolicy;
    const attempt = entry.reconnect.attempt + 1;
    if (p.maxAttempts && attempt > p.maxAttempts) {
      entry.reconnecting = false;
      this._emitReconnect(id, entry, { state: 'failed', nextRetryAt: null });
      return;
    }
    const delayMs = immediate ? 0 : Math.min(p.maxDelayMs, p.baseDelayMs * (2 ** (attempt - 1)));
    entry.reconnecting = true;
    this._emitReconnect(id, entry, { state: immediate ? 'connecting' : 'waiting', attempt, delayMs,
      nextRetryAt: immediate ? null : Date.now() + delayMs, lastError });
    this._persistActiveSessions();
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      this._attemptReconnect(id).catch(() => { /* error is published in reconnect state */ });
    }, delayMs);
    entry.reconnectTimer.unref?.();
  }

  async _attemptReconnect(id) {
    const entry = this.sessions.get(id);
    if (!entry || entry.suppressReconnect || !this._autoReconnectEnabled(entry)) return;
    entry.reconnecting = true;
    this._emitReconnect(id, entry, { state: 'connecting', nextRetryAt: null });
    try {
      // Re-read credentials in the main process so edits made while a session
      // was offline apply to the next attempt. Secrets never enter snapshots.
      let config = { ...entry.config };
      if (this.store) {
        try { config = this.store.getConnectConfig(id); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      entry.session.updateConfig(config);
      entry.config = { ...entry.session.config };
      await entry.session.connect();
      this._restoreForwards(id, entry);
    } catch (error) {
      if (entry.suppressReconnect || this._shuttingDown || error.code === 'ECANCELLED') return;
      const p = this.reconnectPolicy;
      if (p.maxAttempts && entry.reconnect.attempt >= p.maxAttempts) {
        entry.reconnecting = false;
        this._emitReconnect(id, entry, { state: 'failed', nextRetryAt: null, lastError: serializeError(error) });
      } else {
        this._scheduleReconnect(id, { lastError: serializeError(error) });
      }
    }
  }

  async reconnectNow(id) {
    const entry = this.sessions.get(id);
    if (!entry) throw Object.assign(new Error(`会话不存在: ${id}`), { code: 'ENOSESSION' });
    entry.suppressReconnect = false;
    this._clearReconnectTimer(entry);
    // An explicit user action works even when automatic retry is disabled or
    // its retry budget has been exhausted. Store-backed sessions re-read the
    // latest credentials; in-memory sessions use their current configuration.
    await this.connect(this.store ? id : { ...entry.config });
    return this._sessionSnapshot(entry);
  }

  require(id) {
    const entry = this.sessions.get(id);
    if (!entry) throw Object.assign(new Error(`会话不存在: ${id}（请先连接）`), { code: 'ENOSESSION' });
    return entry;
  }

  async connect(configOrId) {
    const config = typeof configOrId === 'string'
      ? this.store.getConnectConfig(configOrId)
      : configOrId;
    if (!config) throw Object.assign(new Error('缺少连接配置'), { code: 'EINVAL' });
    let entry = this.sessions.get(config.id);
    if (!entry) entry = this._createEntry(config);
    entry.suppressReconnect = false;
    entry.reconnecting = false;
    entry.reconnect = this._emptyReconnect();
    entry.session.updateConfig(config);
    entry.config = { ...entry.session.config };
    this._clearReconnectTimer(entry);
    await entry.session.connect();
    this._restoreForwards(config.id, entry);
    return this._sessionSnapshot(entry);
  }

  _sessionSnapshot(entry) {
    return { ...entry.session.toJSON(), reconnect: { ...entry.reconnect }, autoReconnect: this._autoReconnectEnabled(entry) };
  }

  async disconnect(id) {
    const entry = this.sessions.get(id);
    if (entry) {
      entry.suppressReconnect = true;
      entry.reconnecting = false;
      entry.controlledRecovery = false;
      this._clearReconnectTimer(entry);
      this._emitReconnect(id, entry, { state: 'stopped', nextRetryAt: null });
      entry.forwards._cancelOperations();
      entry.session.disconnect();
    }
    this._persistActiveSessions();
    return { id };
  }

  async disconnectAll() {
    for (const id of this.sessions.keys()) await this.disconnect(id);
  }

  status() {
    return [...this.sessions.values()].map((e) => this._sessionSnapshot(e));
  }

  // ---- SFTP delegates ----
  home(id) { return this.require(id).sftp.home(); }
  realpath(id, p) { return this.require(id).sftp.realpath(p); }
  list(id, p) { return this.require(id).sftp.list(p); }
  stat(id, p) { return this.require(id).sftp.stat(p); }
  readFile(id, p, opts) { return this.require(id).sftp.readFile(p, opts); }
  writeFile(id, p, content, opts) { return this.require(id).sftp.writeFile(p, content, opts); }
  mkdir(id, p, opts) { return this.require(id).sftp.mkdir(p, opts); }
  rename(id, oldP, newP) { return this.require(id).sftp.rename(oldP, newP); }
  remove(id, p, opts) { return this.require(id).sftp.remove(p, opts); }
  upload(id, local, remote) { return this.require(id).sftp.upload(local, remote); }
  download(id, remote, local) { return this.require(id).sftp.download(remote, local); }
  exec(id, cmd, opts) { return this.require(id).session.exec(cmd, opts); }

  // ---- forwarding delegates ----
  async addForward(id, def) {
    // Re-adding the same endpoint (typically after a restart) must not create
    // a second definition/listener. Auto-assigned ports (0) are excluded
    // because each add intentionally asks the OS for a fresh port.
    if (Number(def.bindPort) !== 0) {
      const same = this.listForwards(id).find((f) => f.type === def.type
        && f.bindHost === (def.bindHost || '127.0.0.1')
        && Number(f.bindPort) === Number(def.bindPort)
        && f.destHost === (def.destHost || '')
        && Number(f.destPort) === Number(def.destPort || 0));
      if (same) {
        if (def.group !== undefined) this.setForwardGroup(id, same.id, def.group);
        if (same.status === 'active' || same.status === 'starting') return this.listForwards(id).find((f) => f.id === same.id);
        return this.restartForward(id, same.id);
      }
    }
    const fwd = await this.require(id).forwards.add(def);
    this._persistForwardDef(id, def, fwd.id);
    return fwd;
  }
  // Stop keeps the persisted definition (record survives, status disconnected).
  async stopForward(id, fid) {
    return this.require(id).forwards.stop(fid);
  }
  // Only an explicit remove drops the record and its persisted definition.
  async removeForward(id, fid) {
    const res = await this.require(id).forwards.remove(fid);
    if (this.store) this.store.setForwards(id, this.store.listForwards(id).filter((f) => f.id !== fid));
    return res;
  }
  async restartForward(id, fid) {
    const entry = this.require(id);
    // A user restart during controlled recovery must share the manager-owned
    // reconnect and unified restore pass, not race it with a second connection.
    if (entry.controlledRecovery && this._autoReconnectEnabled(entry) && entry.session.state !== 'connected') {
      await this.reconnectNow(id);
    }
    return entry.forwards.restart(fid);
  }
  listForwards(id) { return this.require(id).forwards.list(); }
  checkForwardHealth(id) { return this.require(id).forwards.checkHealth(); }

  setForwardGroup(id, fid, group) {
    if (group != null && typeof group !== 'string') {
      throw Object.assign(new Error('分组名称必须是字符串'), { code: 'EINVAL' });
    }
    const forwards = this.require(id).forwards;
    const updated = forwards.setGroup(fid, normalizeGroup(group));
    if (!updated) return null;
    if (this.store) {
      const defs = this.store.listForwards(id).map((f) => f.id === fid ? { ...f, group: updated.group } : f);
      this.store.setForwards(id, defs);
    }
    return updated;
  }

  async batchForwards(id, input = {}) {
    const action = input.action;
    if (action !== 'start' && action !== 'stop') {
      throw Object.assign(new Error('批量操作必须是 start 或 stop'), { code: 'EINVAL' });
    }
    const forwards = this.require(id).forwards;
    const all = forwards.list();
    let selected;
    if (input.ids !== undefined) {
      if (!Array.isArray(input.ids) || input.ids.length > 500 || input.ids.some((x) => typeof x !== 'string')) {
        throw Object.assign(new Error('批量转发 ID 无效（最多 500 个）'), { code: 'EINVAL' });
      }
      const wanted = new Set(input.ids);
      selected = all.filter((f) => wanted.has(f.id));
    } else if (typeof input.group === 'string') {
      const group = normalizeGroup(input.group);
      selected = all.filter((f) => f.group === group);
    } else {
      throw Object.assign(new Error('请选择转发或分组'), { code: 'EINVAL' });
    }
    const result = { action, requested: selected.length, succeeded: 0, failed: [] };
    for (const fwd of selected) {
      try {
        const updated = action === 'start' ? await this.restartForward(id, fwd.id) : await forwards.stop(fwd.id);
        const expected = action === 'start' ? 'active' : 'stopped';
        if (updated && updated.status === expected) result.succeeded++;
        else result.failed.push({ id: fwd.id,
          message: (updated && updated.error) || '转发操作未达到预期状态', code: (updated && updated.errorCode) || null });
      } catch (e) {
        result.failed.push({ id: fwd.id, message: e.friendly || e.message || String(e), code: e.code || null });
      }
    }
    result.forwards = forwards.list();
    return result;
  }

  // Persist the requested definition (not the resolved ephemeral port) so it
  // can be re-established after a restart.
  _persistForwardDef(connId, def, fwdId, oldId) {
    if (!this.store) return;
    const list = this.store.listForwards(connId).filter((f) => f.id !== fwdId && f.id !== oldId);
    list.push({
      id: fwdId, type: def.type,
      bindHost: def.bindHost || '127.0.0.1', bindPort: def.bindPort,
      destHost: def.destHost, destPort: def.destPort,
      group: normalizeGroup(def.group),
    });
    this.store.setForwards(connId, list);
  }

  // Re-establish saved forwards after (re)connect. Runs in the background so
  // a failing tunnel never blocks or fails the connection itself. Records that
  // already exist in the session (kept across a disconnect) are restarted
  // under the same id instead of being duplicated.
  _restoreForwards(connId, entry) {
    const defs = this.store ? this.store.listForwards(connId) : [];
    // Always surface the saved definitions, even when auto-start is off.
    // The setting only controls whether persisted listeners are opened, not
    // whether the user can see and manually start their configuration.
    entry.forwards.load(defs);
    const restoreSaved = Boolean(this.store && this.store.restoreForwardsEnabled(connId));
    const savedIds = new Set(defs.map((def) => def.id));
    // Saved definitions obey the per-connection auto-start switch. Existing
    // unsaved records keep the historical reconnect behavior.
    const candidates = entry.forwards.list().filter((forward) => savedIds.has(forward.id)
      ? restoreSaved : forward.status === 'disconnected');
    if (!candidates.length) return;
    (async () => {
      for (const forward of candidates) {
        try { await entry.forwards.restart(forward.id); }
        catch { /* keep the definition persisted; error surfaced via events */ }
      }
    })();
  }

  // Snapshot of sessions to auto-reconnect on next launch. Includes sessions
  // still 'connecting' so a restart mid-handshake doesn't drop the snapshot
  // (and the renderer's workspace-resume can still see it). Skipped during
  // shutdown so the snapshot survives for the restart.
  _persistActiveSessions() {
    if (!this.store || this._shuttingDown) return;
    const ids = [...this.sessions.values()]
      .filter((e) => !e.suppressReconnect && (e.session.state === 'connected' || e.session.state === 'connecting'
        || (e.reconnecting && ['waiting', 'connecting'].includes(e.reconnect.state))))
      .map((e) => e.session.id);
    this.store.setSetting('activeSessions', ids);
  }

  // ---- persistence delegates ----
  listConnections() { return this.store ? this.store.listConnections() : []; }
  saveConnection(conn) { return this.store.saveConnection(conn); }
  setRestoreForwards(id, enabled) {
    if (!this.store) return false;
    return this.store.setRestoreForwards(id, enabled);
  }

  // Import profiles produced by the ~/.ssh/config importer. Re-importing the
  // same alias updates the existing profile (so a saved password is kept)
  // instead of creating duplicates; imported forwards are merged by their
  // endpoint key so manual forwards are never dropped.
  importConnections(profiles = []) {
    if (!this.store) return [];
    const existing = this.store.listConnections();
    const saved = [];
    for (const input of profiles) {
      const { forwards, ...profile } = input;
      const match = existing.find((c) => c.name === profile.name
        && c.host === profile.host
        && c.port === (profile.port || 22)
        && c.username === profile.username);
      if (match) profile.id = match.id;
      const conn = this.store.saveConnection(profile);
      if (Array.isArray(forwards) && forwards.length) {
        const key = (f) => `${f.type}|${f.bindHost}|${f.bindPort}|${f.destHost}|${f.destPort}`;
        const merged = this.store.listForwards(conn.id).slice();
        const seen = new Set(merged.map(key));
        for (const f of forwards) {
          if (!seen.has(key(f))) { merged.push(f); seen.add(key(f)); }
        }
        this.store.setForwards(conn.id, merged);
      }
      saved.push(conn);
    }
    return saved;
  }
  deleteConnection(id) {
    const entry = this.sessions.get(id);
    if (entry) {
      entry.suppressReconnect = true;
      entry.reconnecting = false;
      entry.controlledRecovery = false;
      this._clearReconnectTimer(entry);
      entry.forwards._cancelOperations();
      entry.session.destroy(); entry.forwards.destroy(); this.sessions.delete(id);
    }
    if (this.store) {
      this.store.setForwards(id, []);
      this._persistActiveSessions();
    }
    return this.store ? this.store.deleteConnection(id) : false;
  }

  async destroy() {
    this._shuttingDown = true;
    for (const entry of this.sessions.values()) {
      entry.suppressReconnect = true;
      entry.reconnecting = false;
      entry.controlledRecovery = false;
      this._clearReconnectTimer(entry);
      entry.forwards.destroy();
      entry.session.destroy();
    }
    this.sessions.clear();
    this.removeAllListeners();
  }
}

module.exports = { RemoteManager, serializeError };
