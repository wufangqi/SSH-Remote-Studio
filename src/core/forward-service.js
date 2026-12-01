'use strict';
// TCP port forwarding over an SSH connection: local (-L), remote (-R) and
// dynamic SOCKS5 (-D). Electron-free.
//
// Lifecycle: a forward definition gets one live record. Starting it may fail
// (port in use, remote refused...), in which case it is retried up to
// `maxAttempts` times; after that it is marked 'disconnected' and left alone
// until the user restarts it or the session reconnects. Records are never
// dropped implicitly: `stop()` keeps the record, only `remove()` deletes it.
const net = require('node:net');
const EventEmitter = require('node:events');
const { assertPort, genId, pcall, friendlyError } = require('./util');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeGroup(value) {
  return typeof value === 'string' ? value.trim().slice(0, 80) : '';
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(friendlyError(err, '监听')); };
    const onListening = () => { server.removeListener('error', onError); resolve(server.address()); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

// Buffered, promise-based reader for a socket during the SOCKS5 handshake.
class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.chunks = [];
    this.len = 0;
    this.waiters = [];
    this.ended = false;
    this._onData = (d) => { this.chunks.push(d); this.len += d.length; this._flush(); };
    this._onEnd = () => { this.ended = true; this._rejectAll(new Error('SOCKS 连接提前关闭')); };
    socket.on('data', this._onData);
    socket.on('end', this._onEnd);
    socket.on('error', this._onEnd);
    socket.on('close', this._onEnd);
  }
  _flush() {
    while (this.waiters.length && this.len >= this.waiters[0].n) {
      const w = this.waiters.shift();
      w.resolve(this._take(w.n));
    }
  }
  _take(n) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0];
      const need = n - off;
      if (c.length <= need) { out.set(c, off); off += c.length; this.chunks.shift(); }
      else { out.set(c.subarray(0, need), off); this.chunks[0] = c.subarray(need); off += need; }
    }
    this.len -= n;
    return out;
  }
  read(n) {
    if (this.len >= n) return Promise.resolve(this._take(n));
    if (this.ended) return Promise.reject(new Error('SOCKS 连接提前关闭'));
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }
  _rejectAll(e) { for (const w of this.waiters) w.reject(e); this.waiters = []; }
  drain() { const buf = Buffer.concat(this.chunks); this.chunks = []; this.len = 0; return buf; }
  detach() {
    this.socket.removeListener('data', this._onData);
    this.socket.removeListener('end', this._onEnd);
    this.socket.removeListener('error', this._onEnd);
    this.socket.removeListener('close', this._onEnd);
    this._rejectAll(new Error('reader detached'));
  }
}

function socksReply(socket, rep) {
  // VER=5, REP, RSV=0, ATYP=1 (IPv4), BND.ADDR=0.0.0.0, BND.PORT=0
  try { socket.write(Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); } catch {}
}

function pipePair(socket, stream, onBytes) {
  socket.pipe(stream).pipe(socket);
  const cleanup = () => { try { socket.destroy(); } catch {} try { stream.destroy(); } catch {} };
  socket.on('error', cleanup);
  stream.on('error', cleanup);
  socket.on('close', cleanup);
  stream.on('close', cleanup);
  if (onBytes) {
    socket.on('data', (d) => onBytes(d.length, 'up'));
    stream.on('data', (d) => onBytes(d.length, 'down'));
  }
}

class ForwardService extends EventEmitter {
  /**
   * @param {import('./ssh-session').SshSession} session
   * @param {{maxAttempts?:number, retryDelayMs?:number, healthIntervalMs?:number,
   *   healthTimeoutMs?:number, healthRetryDelayMs?:number, maxHealthAttempts?:number,
   *   remoteRequestTimeoutMs?:number, probe?:Function}} [opts]
   */
  constructor(session, { maxAttempts = 5, retryDelayMs = 1000, healthIntervalMs = 15000,
    healthTimeoutMs = 2000, healthRetryDelayMs = 2000, maxHealthAttempts = 3,
    remoteRequestTimeoutMs = 5000, probe = null } = {}) {
    super();
    this.session = session;
    this.forwards = new Map();
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 5);
    this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 0);
    this.healthIntervalMs = Math.max(0, Number(healthIntervalMs) || 0);
    this.healthTimeoutMs = Math.max(100, Number(healthTimeoutMs) || 2000);
    this.healthRetryDelayMs = Math.max(0, Number(healthRetryDelayMs) || 0);
    this.maxHealthAttempts = Math.max(1, Number(maxHealthAttempts) || 3);
    this.remoteRequestTimeoutMs = Math.max(100, Number(remoteRequestTimeoutMs) || 5000);
    this._probe = probe;
    this._checking = false;
    this._destroyed = false;
    this._remoteHandler = null;
    this._remoteHandlerClient = null;
    this._onSessionClose = () => this._markAllStopped('SSH 连接已关闭', 'ECLOSED');
    this._onTransportInvalidated = (event = {}) => this._invalidateClient(event.client, event);
    session.on('close', this._onSessionClose);
    session.on('transport-invalidated', this._onTransportInvalidated);
    if (this.healthIntervalMs) {
      this._healthTimer = setInterval(() => { this.checkHealth().catch(() => {}); }, this.healthIntervalMs);
      this._healthTimer.unref?.();
    }
  }

  get client() { return this.session.client; }

  _public(rec) {
    return {
      id: rec.id,
      type: rec.type,
      bindHost: rec.bindHost,
      bindPort: rec.bindPort,
      destHost: rec.destHost,
      destPort: rec.destPort,
      group: rec.group || '',
      status: rec.status,
      error: rec.error || null,
      errorCode: rec.errorCode || null,
      attempts: rec.attempts || 0,
      maxAttempts: this.maxAttempts,
      healthy: rec.status === 'active' ? rec.healthy !== false : (rec.healthFailures ? false : null),
      healthFailures: rec.healthFailures || 0,
      maxHealthAttempts: this.maxHealthAttempts,
      lastCheckedAt: rec.lastCheckedAt || null,
      lastErrorAt: rec.lastErrorAt || null,
      nextRetryAt: rec.nextRetryAt || null,
      connections: rec.connections,
      bytesUp: rec.bytesUp,
      bytesDown: rec.bytesDown,
      createdAt: rec.createdAt,
      label: this._label(rec),
    };
  }

  // Language-neutral: the UI localizes the type badge, so the label carries
  // only addresses and never prose.
  _label(rec) {
    if (rec.type === 'dynamic') return `SOCKS5 ${rec.bindHost}:${rec.bindPort}`;
    return `${rec.bindHost}:${rec.bindPort} → ${rec.destHost}:${rec.destPort}`;
  }

  _newRecord(def, type) {
    const id = def.id || genId('fwd');
    return {
      id, type,
      bindHost: def.bindHost || '127.0.0.1',
      bindPort: def.bindPort,
      // What the user asked for. bindPort becomes the resolved port once
      // listening, but a restart must re-request 0 rather than pin the
      // ephemeral port that happened to be free last time.
      requestedBindPort: def.bindPort,
      destHost: def.destHost,
      destPort: def.destPort,
      group: normalizeGroup(def.group),
      status: 'starting',
      error: null,
      errorCode: null,
      attempts: 0,
      healthy: null,
      healthFailures: 0,
      lastCheckedAt: null,
      lastErrorAt: null,
      nextRetryAt: null,
      healthTimer: null,
      operation: null,
      startPromise: null,
      teardownPromise: null,
      remoteBinding: null,
      pendingRemote: null,
      removed: false,
      pendingServer: null,
      connections: 0,
      bytesUp: 0,
      bytesDown: 0,
      createdAt: Date.now(),
      server: null,
    };
  }

  get(id) { return this.forwards.get(id) || null; }

  setGroup(id, group) {
    const rec = this.forwards.get(id);
    if (!rec) return null;
    rec.group = normalizeGroup(group);
    this.emit('changed', this.list());
    return this._public(rec);
  }

  // Load saved definitions as disconnected records without opening listeners.
  // This keeps the user's forward configuration visible after a restart even
  // when "restore on startup" is off; they can start each row manually.
  load(defs = []) {
    const added = [];
    for (const def of defs) {
      if (!def || !['local', 'remote', 'dynamic'].includes(def.type)) continue;
      if (this.forwards.has(def.id)) continue;
      const rec = this._newRecord(def, def.type);
      rec.status = 'stopped';
      rec.attempts = 0;
      this.forwards.set(rec.id, rec);
      added.push(this._public(rec));
    }
    if (added.length) this.emit('changed', this.list());
    return added;
  }

  // Create a record and start it, retrying up to maxAttempts. Resolves with
  // the record even when it ends 'disconnected' (the caller decides what to
  // report); only invalid definitions reject.
  async add(def) {
    if (!['local', 'remote', 'dynamic'].includes(def.type)) {
      throw Object.assign(new Error(`未知转发类型: ${def.type}`), { code: 'EINVAL' });
    }
    if (def.type === 'local') {
      assertPort(def.bindPort, '本地监听端口');
      assertPort(def.destPort, '目标端口');
      if (!def.destHost) throw Object.assign(new Error('缺少目标主机 destHost'), { code: 'EINVAL' });
    } else if (def.type === 'remote') {
      assertPort(def.bindPort, '远程监听端口');
      assertPort(def.destPort, '目标端口');
      if (!def.destHost) throw Object.assign(new Error('缺少目标主机 destHost'), { code: 'EINVAL' });
    } else {
      assertPort(def.bindPort, 'SOCKS 监听端口');
    }
    await this.session.connect();
    const rec = this._newRecord(def, def.type);
    this.forwards.set(rec.id, rec);
    const operation = { cancelled: false };
    rec.operation = operation;
    rec.startPromise = this._startOperation(rec, operation);
    await rec.startPromise;
    return this._public(rec);
  }

  _operationCurrent(rec, operation) {
    return !this._destroyed && !rec.removed && !!operation && !operation.cancelled && rec.operation === operation;
  }

  _cancelOperation(rec) {
    if (rec.operation) rec.operation.cancelled = true;
    rec.operation = null;
    rec.startPromise = null;
    if (rec.healthTimer) clearTimeout(rec.healthTimer);
    rec.healthTimer = null;
    rec.nextRetryAt = null;
  }

  // Synchronous cancellation is essential: a queued retry or health timer must
  // not be able to reconnect a session the user has explicitly disconnected.
  _cancelOperations() {
    for (const rec of this.forwards.values()) this._cancelOperation(rec);
  }

  // Restart a stopped/disconnected record (same id, fresh retry budget).
  // Non-async so every concurrent caller receives the exact same Promise.
  restart(id) {
    const rec = this.forwards.get(id);
    if (!rec || rec.removed) return Promise.resolve(null);
    if (rec.startPromise) return rec.startPromise;
    if (rec.status === 'active') return Promise.resolve(this._public(rec));
    const operation = { cancelled: false };
    rec.operation = operation;
    rec.startPromise = this._startOperation(rec, operation);
    return rec.startPromise;
  }

  async _startOperation(rec, operation) {
    if (rec.healthTimer) clearTimeout(rec.healthTimer);
    rec.healthTimer = null;
    rec.nextRetryAt = null;
    rec.operation = operation;
    rec.status = 'starting';
    rec.attempts = 0;
    rec.error = null;
    rec.errorCode = null;
    try {
      // A health failure/stop may still be closing a listener or undoing a
      // remote bind. New work for this record waits behind that exact teardown.
      if (rec.teardownPromise) await rec.teardownPromise;
      if (!this._operationCurrent(rec, operation)) return this._public(rec);
      await this.session.connect();
      if (!this._operationCurrent(rec, operation)) return this._public(rec);
      await this._startWithRetry(rec, operation);
    } catch (e) {
      if (this._operationCurrent(rec, operation)) {
        const fe = friendlyError(e, '连接');
        rec.status = 'disconnected';
        rec.error = fe.friendly || e.message;
        rec.errorCode = fe.code || null;
        this.emit('changed', this.list());
      }
    } finally {
      if (rec.operation === operation) {
        rec.startPromise = null;
        if (rec.status === 'starting' && !operation.cancelled) rec.status = 'disconnected';
      }
    }
    return this._public(rec);
  }

  async _startWithRetry(rec, operation) {
    rec.nextRetryAt = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (!this._operationCurrent(rec, operation)) return false;
      rec.attempts = attempt;
      try {
        await this._bind(rec, operation);
        if (!this._operationCurrent(rec, operation)) return false;
        rec.status = 'active';
        rec.error = null;
        rec.errorCode = null;
        rec.attempts = 0;
        rec.healthy = true;
        rec.healthFailures = 0;
        this.emit('added', this._public(rec));
        return true;
      } catch (e) {
        if (!this._operationCurrent(rec, operation)) return false;
        const fe = friendlyError(e, rec.type === 'remote' ? '远程转发' : '监听');
        rec.status = 'error';
        rec.error = fe.friendly || e.message;
        rec.errorCode = fe.code || null;
        this.emit('changed', this.list());
        if (attempt < this.maxAttempts) {
          await sleep(this.retryDelayMs);
          if (!this._operationCurrent(rec, operation)) return false;
        }
      }
    }
    if (!this._operationCurrent(rec, operation)) return false;
    rec.status = 'disconnected';
    rec.attempts = this.maxAttempts;
    this.emit('changed', this.list());
    return false;
  }

  async _bind(rec, operation) {
    if (!this._operationCurrent(rec, operation) || !this.client || this.session.state !== 'connected') {
      throw Object.assign(new Error('连接已取消'), { code: 'ECANCELLED' });
    }
    if (rec.type === 'local') return this._bindLocal(rec, operation);
    if (rec.type === 'dynamic') return this._bindDynamic(rec, operation);
    return this._bindRemote(rec, operation);
  }

  async _listen(rec, server, operation) {
    rec.pendingServer = server;
    try {
      const addr = await listen(server, rec.bindHost, rec.requestedBindPort);
      if (!this._operationCurrent(rec, operation)) {
        try { server.close(); } catch {}
        throw Object.assign(new Error('连接已取消'), { code: 'ECANCELLED' });
      }
      rec.bindPort = addr.port;
      rec.server = server;
      // listen() drops its one-shot error handler once bound; keep a permanent
      // one so a later server error cannot become an uncaught exception.
      server.on('error', (e) => {
        this.emit('forward-error', { id: rec.id, error: friendlyError(e, '监听') });
        this._handleHealthFailure(rec, e).catch(() => {});
      });
    } catch (e) {
      try { server.close(); } catch {}
      if (rec.pendingServer === server) rec.pendingServer = null;
      throw e;
    }
    if (rec.pendingServer === server) rec.pendingServer = null;
  }

  async _bindLocal(rec, operation) {
    const client = this.client;
    const sockets = new Set();
    rec.sockets = sockets;
    const server = net.createServer((socket) => {
      if (!this._operationCurrent(rec, operation) || this.client !== client) { socket.destroy(); return; }
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      rec.connections++;
      this.emit('connection', { id: rec.id, type: 'local' });
      client.forwardOut(rec.bindHost, rec.bindPort, rec.destHost, rec.destPort, (err, stream) => {
        if (!this._operationCurrent(rec, operation) || this.client !== client) {
          if (stream) { try { stream.destroy(); } catch {} }
          socket.destroy();
          return;
        }
        if (err) {
          this.emit('forward-error', { id: rec.id, error: friendlyError(err, '本地转发') });
          socket.destroy();
          return;
        }
        pipePair(socket, stream, (n, dir) => { if (dir === 'up') rec.bytesUp += n; else rec.bytesDown += n; });
      });
    });
    await this._listen(rec, server, operation);
  }

  async _bindDynamic(rec, operation) {
    const client = this.client;
    const sockets = new Set();
    rec.sockets = sockets;
    const server = net.createServer((socket) => {
      if (!this._operationCurrent(rec, operation) || this.client !== client) { socket.destroy(); return; }
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      rec.connections++;
      this.emit('connection', { id: rec.id, type: 'dynamic' });
      this._handleSocks(socket, rec, client).catch(() => { try { socket.destroy(); } catch {} });
    });
    await this._listen(rec, server, operation);
  }

  async _bindRemote(rec, operation) {
    const client = this.client;
    this._ensureRemoteHandler(client);
    const request = { client, host: rec.bindHost, port: rec.requestedBindPort, operation, promise: null };
    // Keep the request on the record until it settles. Teardown snapshots it and
    // waits for the exact server-assigned port before issuing unforwardIn.
    request.promise = pcall(client.forwardIn.bind(client), request.host, request.port).then(
      (port) => ({ port: typeof port === 'number' && port > 0 ? port : request.port }),
      (error) => ({ error }),
    );
    rec.pendingRemote = request;
    let outcome;
    try {
      outcome = await this._awaitRemoteRequest(request);
    } finally {
      if (rec.pendingRemote === request) rec.pendingRemote = null;
    }
    if (outcome.error) throw friendlyError(outcome.error, '远程转发');
    const port = outcome.port;
    if (!this._operationCurrent(rec, operation)) {
      // The teardown that cancelled this operation owns the late unbind.
      throw Object.assign(new Error('连接已取消'), { code: 'ECANCELLED' });
    }
    rec.bindPort = port;
    rec.remoteBinding = { client, host: rec.bindHost, port };
    // A previous teardown or another client's bind may have replaced the
    // handler while forwardIn was in flight.
    this._ensureRemoteHandler(client);
  }

  // Global requests have no ssh2-level timeout. Keep observing the original
  // promise after the deadline, but invalidate the transport so a late
  // forwardIn success cannot leave a connection-scoped remote listener behind.
  async _awaitRemoteRequest(request) {
    let timer;
    try {
      return await Promise.race([
        request.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            request.timedOut = true;
            const error = Object.assign(new Error('远程转发请求超时'), { code: 'ETIMEDOUT' });
            this._invalidateTimedOutTransport(request.client, error);
            reject(error);
          }, this.remoteRequestTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  _invalidateTimedOutTransport(client, error) {
    if (!client || this.client !== client || this.session.state !== 'connected') return;
    // Ending the SSH connection is the cleanup guarantee for both a late bind
    // and an unresolved unbind. Use controlled invalidation so shared forwards
    // are reset synchronously and RemoteManager can recover the whole session.
    this.session.invalidateTransport({ reason: 'remote-request-timeout', error });
  }

  _ensureRemoteHandler(client = this.client) {
    if (!client) return;
    if (this._remoteHandler && this._remoteHandlerClient === client) return;
    // The session may have been replaced by a reconnect; the handler belongs
    // to a specific ssh2 Client and must be re-attached to the live one.
    this._detachRemoteHandler();
    // ssh2 Client emits 'tcp connection' (info, accept, reject) for incoming
    // remote-forwarded connections; accept() yields the channel stream.
    const handler = (info, accept, reject) => {
      const candidates = [...this.forwards.values()].filter(
        (r) => r.type === 'remote' && r.status === 'active' && r.bindPort === info.destPort
      );
      const rec = candidates.find((r) => r.bindHost === info.destIP) || candidates[0];
      if (!rec) { reject(); return; }
      const stream = accept();
      rec.connections++;
      this.emit('connection', { id: rec.id, type: 'remote' });
      const socket = net.connect(rec.destPort, rec.destHost, () => {
        pipePair(socket, stream, (n, dir) => { if (dir === 'up') rec.bytesUp += n; else rec.bytesDown += n; });
      });
      socket.on('error', () => stream.destroy());
    };
    client.on('tcp connection', handler);
    this._remoteHandler = handler;
    this._remoteHandlerClient = client;
  }

  _remoteHandlerNeeded(client) {
    return [...this.forwards.values()].some((rec) => rec.type === 'remote'
      && !rec.removed && (rec.status === 'active' || rec.status === 'starting')
      && (rec.remoteBinding ? rec.remoteBinding.client === client : this.client === client));
  }

  _detachRemoteHandler(client = this._remoteHandlerClient) {
    if (!client || (this._remoteHandlerClient && this._remoteHandlerClient !== client)) return;
    if (this._remoteHandler && this._remoteHandlerNeeded(client)) return;
    if (this._remoteHandler && this._remoteHandlerClient) {
      try { this._remoteHandlerClient.removeListener('tcp connection', this._remoteHandler); } catch {}
    }
    this._remoteHandler = null;
    this._remoteHandlerClient = null;
  }

  async _handleSocks(socket, rec, client) {
    const reader = new SocketReader(socket);
    const greet = await reader.read(2);
    if (greet[0] !== 0x05) { socket.destroy(); return; }
    const methods = await reader.read(greet[1]);
    if (!methods.includes(0x00)) { socket.end(Buffer.from([0x05, 0xff])); return; }
    socket.write(Buffer.from([0x05, 0x00])); // no authentication required
    const head = await reader.read(4);
    const [, cmd, , atyp] = head;
    if (cmd !== 0x01) { socksReply(socket, 0x07); socket.end(); return; } // only CONNECT
    let host;
    if (atyp === 0x01) {
      const b = await reader.read(4);
      host = `${b[0]}.${b[1]}.${b[2]}.${b[3]}`;
    } else if (atyp === 0x03) {
      const len = (await reader.read(1))[0];
      host = (await reader.read(len)).toString('utf8');
    } else if (atyp === 0x04) {
      const b = await reader.read(16);
      const groups = [];
      for (let i = 0; i < 16; i += 2) groups.push(((b[i] << 8) | b[i + 1]).toString(16));
      host = groups.join(':');
    } else {
      socksReply(socket, 0x08); socket.end(); return;
    }
    const portBuf = await reader.read(2);
    const port = (portBuf[0] << 8) | portBuf[1];

    await new Promise((resolve) => {
      client.forwardOut(rec.bindHost, rec.bindPort, host, port, (err, stream) => {
        if (err) {
          socksReply(socket, 0x05); // connection refused / general failure
          socket.end();
          this.emit('forward-error', { id: rec.id, error: friendlyError(err, `SOCKS → ${host}:${port}`) });
          return resolve();
        }
        socksReply(socket, 0x00);
        const leftover = reader.drain();
        reader.detach();
        if (leftover.length) stream.write(leftover);
        pipePair(socket, stream, (n, dir) => { if (dir === 'up') rec.bytesUp += n; else rec.bytesDown += n; });
        resolve();
      });
    });
  }

  // Health is deliberately separate from bind retry: a listener that was
  // healthy can fail later, and that must not consume the initial bind budget.
  async checkHealth() {
    if (this._destroyed || this._checking) return this.list();
    this._checking = true;
    try {
      for (const rec of this.forwards.values()) {
        if (rec.status !== 'active') continue;
        const operation = rec.operation;
        rec.lastCheckedAt = Date.now();
        try {
          await this._probeForward(rec);
          if (!this._operationCurrent(rec, operation)) continue;
          rec.healthy = true;
          rec.error = null;
          rec.errorCode = null;
        } catch (e) {
          if (!this._operationCurrent(rec, operation)) continue;
          await this._handleHealthFailure(rec, e, operation);
        }
        this.emit('forward-health', { id: rec.id, forward: this._public(rec) });
      }
    } finally {
      this._checking = false;
    }
    return this.list();
  }

  async _probeForward(rec) {
    if (this._probe) return this._probe(rec);
    if (this.session.state !== 'connected' || !this.client) {
      throw Object.assign(new Error('SSH 连接已关闭'), { code: 'ECLOSED' });
    }
    if (rec.type !== 'remote' && (!rec.server || !rec.server.listening)) {
      throw Object.assign(new Error('监听器已停止'), { code: 'ELISTEN' });
    }
    if (rec.type === 'dynamic') return this._probeSocks(rec);
    // -L: verify ssh2 can open a channel toward the configured destination.
    // -R: ask the remote listener for a channel; ssh2 routes it through our tcp
    // handler. This proves transport/listener health, not application semantics.
    const args = rec.type === 'remote'
      ? [rec.bindHost, rec.bindPort, '127.0.0.1', rec.destPort]
      : ['127.0.0.1', 0, rec.destHost, rec.destPort];
    await this._probeChannel(...args);
  }

  _probeChannel(connectHost, connectPort, destHost, destPort) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, stream) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(friendlyError(err, '隧道健康检查'));
        else { try { stream.destroy(); } catch {} resolve(); }
      };
      const timer = setTimeout(() => finish(Object.assign(new Error('隧道健康检查超时'), { code: 'ETIMEDOUT' })), this.healthTimeoutMs);
      try {
        this.client.forwardOut(connectHost, connectPort, destHost, destPort, (err, stream) => {
          if (stream) stream.on('error', () => {});
          finish(err, stream);
        });
      } catch (e) { finish(e); }
    });
  }

  _probeSocks(rec) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(rec.bindPort, rec.bindHost);
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => finish(Object.assign(new Error('SOCKS 健康检查超时'), { code: 'ETIMEDOUT' })), this.healthTimeoutMs);
      socket.on('error', finish);
      socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
      socket.on('data', (d) => {
        if (d.length >= 2 && d[0] === 0x05 && d[1] === 0x00) finish();
        else finish(Object.assign(new Error('SOCKS 握手失败'), { code: 'EPROBE' }));
      });
    });
  }

  async _handleHealthFailure(rec, error, operation = rec.operation) {
    if (this._destroyed || rec.status !== 'active' || !this._operationCurrent(rec, operation)) return;
    // Invalidate the active generation before any await. Late probes and a
    // concurrent stop/disconnect can no longer commit health-recovery state.
    this._cancelOperation(rec);
    const recovery = { cancelled: false };
    rec.operation = recovery;
    const fe = friendlyError(error, '隧道健康检查');
    rec.status = 'error';
    rec.healthy = false;
    rec.error = fe.friendly || error.message;
    rec.errorCode = fe.code || null;
    rec.lastErrorAt = Date.now();
    rec.healthFailures++;
    const teardown = this._teardown(rec);
    this.emit('changed', this.list());
    await teardown;
    if (!this._operationCurrent(rec, recovery) || rec.status !== 'error') return;
    if (rec.healthFailures < this.maxHealthAttempts) {
      const delay = this.healthRetryDelayMs * (2 ** (rec.healthFailures - 1));
      rec.nextRetryAt = Date.now() + delay;
      rec.healthTimer = setTimeout(() => {
        rec.healthTimer = null;
        rec.nextRetryAt = null;
        if (this._operationCurrent(rec, recovery)) this.restart(rec.id);
      }, delay);
      rec.healthTimer.unref?.();
    } else {
      rec.status = 'disconnected';
      rec.nextRetryAt = null;
    }
    this.emit('changed', this.list());
  }

  // Stop listening but KEEP the record (status 'stopped', i.e. disconnected).
  async stop(id) {
    const rec = this.forwards.get(id);
    if (!rec) return null;
    this._cancelOperation(rec);
    rec.status = 'stopped';
    rec.healthy = null;
    rec.error = null;
    rec.errorCode = null;
    const teardown = this._teardown(rec);
    this.emit('changed', this.list());
    await teardown;
    return this._public(rec);
  }

  // Delete the record entirely (the only operation that drops it).
  async remove(id) {
    const rec = this.forwards.get(id);
    if (!rec) return null;
    this._cancelOperation(rec);
    rec.removed = true;
    await this._teardown(rec);
    this.forwards.delete(id);
    this.emit('removed', { id });
    return { id };
  }

  _teardown(rec, { transportInvalidated = false } = {}) {
    // Snapshot synchronously, before a queued restart can replace any field.
    const servers = new Set([rec.server, rec.pendingServer].filter(Boolean));
    const sockets = rec.sockets || new Set();
    const remoteBinding = rec.remoteBinding;
    const pendingRemote = rec.pendingRemote;
    rec.server = null;
    rec.pendingServer = null;
    rec.sockets = null;
    rec.remoteBinding = null;
    rec.pendingRemote = null;
    const previous = rec.teardownPromise || Promise.resolve();
    const teardown = previous.catch(() => {}).then(async () => {
      for (const server of servers) {
        // Drop only the connections owned by this teardown snapshot.
        for (const socket of sockets) { try { socket.destroy(); } catch {} }
        sockets.clear();
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          try { server.close(() => { clearTimeout(timer); resolve(); }); } catch { clearTimeout(timer); resolve(); }
        });
      }
      const bindings = remoteBinding ? [remoteBinding] : [];
      if (pendingRemote && !transportInvalidated) {
        try {
          const outcome = await this._awaitRemoteRequest(pendingRemote);
          if (outcome.port) bindings.push({ client: pendingRemote.client, host: pendingRemote.host, port: outcome.port });
        } catch (error) {
          // A timeout already invalidated the old transport; its connection-
          // scoped bindings disappear without waiting for the late callback.
          if (error.code !== 'ETIMEDOUT') throw error;
        }
      }
      for (const binding of bindings) {
        if (!transportInvalidated && !this._destroyed && this.client === binding.client && this.session.state === 'connected') {
          const request = {
            client: binding.client,
            promise: pcall(binding.client.unforwardIn.bind(binding.client), binding.host, binding.port),
          };
          try { await this._awaitRemoteRequest(request); } catch {}
        }
      }
      this._detachRemoteHandler((remoteBinding && remoteBinding.client) || (pendingRemote && pendingRemote.client));
    });
    rec.teardownPromise = teardown;
    const clear = () => { if (rec.teardownPromise === teardown) rec.teardownPromise = null; };
    teardown.then(clear, clear);
    return teardown;
  }

  _invalidateClient(client, { generation } = {}) {
    // A config change can invalidate a pending ProxyJump before a target client
    // exists. Null means "invalidate the whole pending generation"; a non-null
    // stale client still cannot tear down a replacement transport.
    if (client == null ? client !== null : this.client !== client) return;
    if (generation != null && generation !== this.session._generation) return;
    for (const rec of this.forwards.values()) {
      this._cancelOperation(rec);
      rec.healthy = null;
      if (rec.status === 'active' || rec.status === 'starting' || rec.status === 'error') {
        rec.status = 'disconnected';
        rec.error = 'SSH 连接已关闭';
        rec.errorCode = 'ECLOSED';
      }
      // Snapshot listeners, sockets and any in-flight remote bind now. A restart
      // on the replacement client waits for this exact teardown chain. The old
      // transport is being ended, so remote bindings need no unbind round-trip.
      this._teardown(rec, { transportInvalidated: true });
    }
    this._detachRemoteHandler(client);
    this.emit('changed', this.list());
  }

  _markAllStopped(reason, code) {
    for (const rec of this.forwards.values()) {
      this._cancelOperation(rec);
      rec.healthy = null;
      rec.pendingServer = null;
      if (rec.server) { try { rec.server.close(); } catch {} rec.server = null; }
      if (rec.sockets) {
        for (const s of rec.sockets) { try { s.destroy(); } catch {} }
        rec.sockets.clear();
      }
      // Only live states transition; records the user stopped stay stopped
      // and keep their clean (error-free) state.
      if (rec.status === 'active' || rec.status === 'starting' || rec.status === 'error') {
        rec.status = 'disconnected';
        rec.error = reason;
        rec.errorCode = code || null;
      }
    }
    this._detachRemoteHandler();
    this.emit('changed', this.list());
  }

  async stopAll() {
    for (const id of [...this.forwards.keys()]) await this.stop(id);
  }

  list() {
    return [...this.forwards.values()].map((r) => this._public(r));
  }

  destroy() {
    this._destroyed = true;
    if (this._healthTimer) clearInterval(this._healthTimer);
    this._healthTimer = null;
    this.session.removeListener('close', this._onSessionClose);
    this.session.removeListener('transport-invalidated', this._onTransportInvalidated);
    for (const rec of this.forwards.values()) {
      this._cancelOperation(rec);
      rec.removed = true;
      rec.pendingServer = null;
      if (rec.server) { try { rec.server.close(); } catch {} rec.server = null; }
      // server.close() alone leaves established connections open, which would
      // keep the process alive past quit.
      if (rec.sockets) {
        for (const s of rec.sockets) { try { s.destroy(); } catch {} }
        rec.sockets.clear();
      }
    }
    this.forwards.clear();
    this._detachRemoteHandler();
    this.removeAllListeners();
  }
}

module.exports = { ForwardService, SocketReader };
