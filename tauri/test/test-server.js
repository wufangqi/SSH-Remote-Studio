'use strict';
// A self-contained SSH server built on ssh2.Server, used ONLY for integration
// tests. It implements password/publickey auth, an fs-backed SFTP subsystem,
// direct-tcpip (for -L / -D) and tcpip-forward + forwarded-tcpip (for -R).
// It never touches the real machine's sshd or ~/.ssh.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { Server, utils } = require('ssh2');

const { STATUS_CODE, OPEN_MODE } = utils.sftp;

function attrsFromStats(st) {
  return {
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

function mapErr(err) {
  if (!err) return STATUS_CODE.FAILURE;
  if (err.code === 'ENOENT') return STATUS_CODE.NO_SUCH_FILE;
  if (err.code === 'EACCES' || err.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

function pflagsToFs(pflags) {
  const O = fs.constants;
  const read = pflags & OPEN_MODE.READ;
  const write = pflags & OPEN_MODE.WRITE;
  let f = read && write ? O.O_RDWR : write ? O.O_WRONLY : O.O_RDONLY;
  if (pflags & OPEN_MODE.CREAT) f |= O.O_CREAT;
  if (pflags & OPEN_MODE.TRUNC) f |= O.O_TRUNC;
  // The APPEND flag is deliberately not mapped to O_APPEND: every SFTP WRITE
  // carries its own offset, and clients pipeline writes. An append-mode OS
  // handle ignores those offsets and applies the concurrent writes in
  // completion order, which scrambles the fixture file on Windows.
  if (pflags & OPEN_MODE.EXCL) f |= O.O_EXCL;
  return f;
}

function modeString(mode) {
  const type = (mode & 0o170000) === 0o040000 ? 'd' : (mode & 0o170000) === 0o120000 ? 'l' : '-';
  const perms = (mode & 0o777).toString(8).padStart(3, '0');
  const rwx = (n) => `${n & 4 ? 'r' : '-'}${n & 2 ? 'w' : '-'}${n & 1 ? 'x' : '-'}`;
  return type + rwx((mode >> 6) & 7) + rwx((mode >> 3) & 7) + rwx(mode & 7);
}

// ssh2 occasionally emits an ed25519 host key it then refuses to parse
// ("Malformed OpenSSH private key"), which aborts the whole fixture at startup.
// Validate the key the same way Server does and regenerate on that flake.
function generateHostKeyPair() {
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519');
    try {
      new Server({ hostKeys: [pair.private] });
      return pair;
    } catch {
      // Try again with a fresh key.
    }
  }
  throw new Error('ssh2 could not generate a parsable ed25519 host key');
}

// The user key has the same rare ssh2 generation flake as the host key
// ("Invalid private key: length invalid" on the client side). Parse it the
// same way the client will and regenerate instead of failing a whole suite.
function generateUserKeyPair(type, options) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const pair = utils.generateKeyPairSync(type, options);
    try {
      if (utils.parseKey(pair.private) instanceof Error) throw new Error('unparsable');
      return pair;
    } catch {
      // Try again with a fresh key.
    }
  }
  throw new Error(`ssh2 could not generate a parsable ${type} user key`);
}

class TestSshServer {
  constructor({ root, username = 'tester', password = 'testpass', remoteBindPolicy = 'allow' } = {}) {
    this.root = root;
    this.username = username;
    this.password = password;
    this.remoteBindPolicy = remoteBindPolicy;
    this.server = null;
    this.port = 0;
    this._client = null;
    this._clients = new Set();
    this._handles = new Map();
    this._handleSeq = 0;
    // Remote forwards are scoped to one SSH connection. Keep the owner sets so
    // duplicate-bind policy and close cleanup match a real sshd.
    this._remoteBindings = new Map();
    this._clientRemoteBindings = new Map();
    // Real listeners behind the tcpip-forward global requests. Keyed like
    // _remoteBindings (`${bindAddr}:${actualPort}`) so both views stay in sync.
    this._remoteListeners = new Map();
    // A client that never handles 'tcp connection' would otherwise keep the
    // inbound socket open forever; drop it after this long.
    this._remoteChannelTimeoutMs = 5000;
    // A closed listener is released asynchronously. Two fixture instances in one
    // process (A -> B host switch) can hand the same port over, so a bind that
    // races the previous close is retried briefly before it is reported as a
    // real "port in use" failure.
    this._remoteListenAttempts = 5;
    this._remoteListenRetryMs = 50;
    // Destinations whose direct-tcpip channel must be refused at open time.
    // A real sshd connects before confirming the channel, so an unreachable
    // destination arrives at the client as CHANNEL_OPEN_FAILURE. The fixture
    // accepts first, so smoke enables this explicit deny set to exercise the
    // client's refusal path deterministically. Empty by default: existing
    // tests keep the historical accept-then-connect behaviour.
    this._directTcpipDenyPorts = new Set();
    // Interactive terminal state. Each `session` request owns its own PTY,
    // window size and shell so concurrent terminals never share state. The
    // list is exposed through the smoke control channel.
    this._terminals = [];
    this._terminalSeq = 0;
    // Every server-side session channel that observes CHANNEL_CLOSE. The
    // acceptance uses this to prove a rejected PTY/shell is really closed by
    // the client instead of leaking an open channel.
    this._clientChannelCloses = 0;
    // Deterministic terminal rejection/delay controls for acceptance coverage:
    // reject every PTY+shell request (P3) or defer the PTY reply so a close can
    // race an in-flight open (P1).
    this._rejectPty = false;
    this._ptyDelayMs = 0;
    this._sessionDelayMs = 0;
    const host = generateHostKeyPair();
    const user = generateUserKeyPair('ed25519');
    // A second, RSA user key exercises the RSA signature-hash path
    // (rsa-sha2-256/512 instead of legacy ssh-rsa/SHA-1).
    const rsaUser = generateUserKeyPair('rsa', { bits: 2048 });
    this.hostPrivateKey = host.private;
    this.userPrivateKey = user.private;
    this.userPublicKey = user.public;
    this.rsaUserPrivateKey = rsaUser.private;
    this.rsaUserPublicKey = rsaUser.public;
    // The RSA user-key blob is kept separately so the server can require an
    // RFC 8332 rsa-sha2-* signature for it. Without that check a client that
    // still defaults to legacy ssh-rsa/SHA-1 would authenticate successfully,
    // which would make the RSA coverage vacuous.
    this._rsaUserKeyBlob = Buffer.from(rsaUser.public.split(' ')[1], 'base64');
    this._userKeyBlobs = [
      Buffer.from(user.public.split(' ')[1], 'base64'),
      this._rsaUserKeyBlob,
    ];
  }

  // Public-key auth is limited to the keys this fixture generated: the
  // ed25519 key used by most tests and the RSA key used by the hash-alg test.
  _isUserKey(ctxKey) {
    const blob = ctxKey && ctxKey.data;
    return Buffer.isBuffer(blob)
      && this._userKeyBlobs.some((known) => known.length === blob.length && known.equals(blob));
  }

  // RFC 8332: an RSA user key must sign with rsa-sha2-256/512. ssh2 exposes the
  // hash parsed from the public-key algorithm name as ctx.hashAlgo and leaves it
  // undefined for the legacy ssh-rsa/SHA-1 signature, so rejecting that case
  // fails any client that still negotiates SHA-1 for RSA.
  _usesLegacyRsaSignature(ctx) {
    const blob = ctx.key && ctx.key.data;
    const isRsaKey = Buffer.isBuffer(blob)
      && this._rsaUserKeyBlob.length === blob.length
      && this._rsaUserKeyBlob.equals(blob);
    return isRsaKey && !ctx.hashAlgo;
  }

  _toFs(remote) {
    const norm = path.posix.normalize(remote || '/');
    const fsPath = path.join(this.root, norm);
    const rel = path.relative(this.root, fsPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw Object.assign(new Error('path escape'), { code: 'EACCES' });
    }
    return fsPath;
  }

  _toRemote(fsPath) {
    const rel = path.relative(this.root, fsPath).split(path.sep).join('/');
    return rel === '' ? '/' : '/' + rel;
  }

  _key(handle) { return Buffer.from(handle).toString('hex'); }

  _newHandle(prefix, obj) {
    const h = Buffer.from(`${prefix}${this._handleSeq++}`);
    this._handles.set(this._key(h), obj);
    return h;
  }

  start(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = new Server({ hostKeys: [this.hostPrivateKey] }, (client) => {
        this._clients.add(client);
        client.on('close', () => this._clients.delete(client));
        client.on('error', () => {});
        client.on('authentication', (ctx) => {
          if (ctx.username !== this.username) return ctx.reject(['password', 'publickey']);
          if (ctx.method === 'password') {
            return ctx.password === this.password ? ctx.accept() : ctx.reject(['password', 'publickey']);
          }
          if (ctx.method === 'publickey') {
            if (!this._isUserKey(ctx.key)) return ctx.reject(['password', 'publickey']);
            // Enforce rsa-sha2-* for the RSA user key instead of accepting the
            // legacy ssh-rsa/SHA-1 signature.
            if (this._usesLegacyRsaSignature(ctx)) return ctx.reject(['password', 'publickey']);
            return ctx.accept();
          }
          if (ctx.method === 'none') return ctx.reject(['password', 'publickey']);
          return ctx.reject(['password', 'publickey']);
        });
        client.on('ready', () => {
          this._client = client;
          client.on('session', (accept) => {
            const begin = () => {
            try {
            const session = accept();
            // One independent terminal record per SSH session channel, so a
            // client may run several PTYs concurrently on one connection.
            const terminal = {
              seq: ++this._terminalSeq,
              pty: null,
              resize: null,
              size: null,
              shellOpen: false,
              closed: false,
              stream: null,
              ptyRejected: false,
              shellRejected: false,
              clientClosed: false,
            };
            this._terminals.push(terminal);
            session.on('close', () => {
              terminal.clientClosed = true;
              this._clientChannelCloses += 1;
            });
            session.on('sftp', (acceptSftp) => this._setupSftp(acceptSftp()));
            session.on('exec', (acceptExec, rejectExec, info) => {
              const stream = acceptExec();
              const cmd = (info && info.command) || '';
              this._handleExec(stream, cmd);
            });
            // Interactive terminal: accept the PTY, then stream a minimal
            // deterministic shell. `resize` reports this session's last size.
            // `setRejectPty` rejects both requests (a real ForceCommand/PTY-less
            // server) and `setPtyDelay` defers the reply for the cancel race.
            session.on('pty', (acceptPty, rejectPty, info) => {
              const pty = info || {};
              terminal.pty = {
                term: pty.term,
                cols: pty.cols,
                rows: pty.rows,
                width: pty.width,
                height: pty.height,
              };
              terminal.size = { cols: pty.cols || 80, rows: pty.rows || 24 };
              const accept = () => {
                if (typeof acceptPty === 'function') acceptPty();
              };
              if (this._rejectPty) {
                terminal.ptyRejected = true;
                if (typeof rejectPty === 'function') rejectPty();
                else accept();
                return;
              }
              if (this._ptyDelayMs > 0) setTimeout(accept, this._ptyDelayMs);
              else accept();
            });
            session.on('window-change', (acceptSize, rejectSize, info) => {
              const size = info || {};
              terminal.resize = { cols: size.cols, rows: size.rows };
              terminal.size = { cols: size.cols || 80, rows: size.rows || 24 };
              if (typeof acceptSize === 'function') acceptSize();
              else if (typeof rejectSize === 'function') rejectSize();
            });
            session.on('shell', (acceptShell, rejectShell) => {
              if (this._rejectPty) {
                terminal.shellRejected = true;
                if (typeof rejectShell === 'function') rejectShell();
                return;
              }
              const stream = acceptShell();
              this._setupShell(stream, terminal);
            });
            } catch (error) {
              // A disconnect while the accept was deferred can leave a closed
              // transport; never crash the fixture over it.
              console.error(`fixture session accept failed: ${error.message}`);
            }
            };
            if (this._sessionDelayMs > 0) setTimeout(begin, this._sessionDelayMs);
            else begin();
          });
          client.on('request', (accept, reject, name, data) => {
            if (name === 'tcpip-forward') {
              this._handleTcpipForward(client, data || {}, accept, reject);
            } else if (name === 'cancel-tcpip-forward') {
              this._handleCancelTcpipForward(client, data || {}, accept);
            } else if (accept) accept();
            else if (reject) reject();
          });
          client.on('tcpip', (accept, reject, info) => {
            if (this._directTcpipDenyPorts.has(info.destPort)) {
              try { reject(); } catch {}
              return;
            }
            const stream = accept();
            const socket = net.connect(info.destPort, info.destIP, () => {
              socket.pipe(stream).pipe(socket);
            });
            socket.on('error', () => stream.destroy());
            stream.on('error', () => socket.destroy());
            socket.on('close', () => stream.destroy());
            stream.on('close', () => socket.destroy());
          });
        });
        client.on('close', () => {
          if (this._client === client) this._client = null;
          const owned = this._clientRemoteBindings.get(client);
          const keys = owned ? [...owned] : [];
          // Closing the transport releases its listeners exactly like sshd:
          // a forward never outlives the connection that requested it.
          for (const key of keys) this._removeOwner(client, key);
          this._clientRemoteBindings.delete(client);
        });
      });
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve({
          host: '127.0.0.1',
          port: this.port,
          username: this.username,
          password: this.password,
          userPrivateKey: this.userPrivateKey,
          userPublicKey: this.userPublicKey,
          rsaUserPrivateKey: this.rsaUserPrivateKey,
          rsaUserPublicKey: this.rsaUserPublicKey,
        });
      });
    });
  }

  // --------------------------------------------------------------- remote -R
  // A real sshd binds the requested address/port and, when a peer connects,
  // asks the SSH client to open a forwarded-tcpip channel that carries the
  // socket. The fixture does the same so -R coverage can use a real TCP
  // connection instead of simulateRemote(). Requests are served on loopback
  // only: a wildcard bind is mapped to 127.0.0.1 so a test never exposes the
  // host's interfaces.
  _listenAddress(bindAddr) {
    const addr = typeof bindAddr === 'string' ? bindAddr.trim() : '';
    if (!addr || addr === '*' || addr === '0.0.0.0' || addr === '::' || addr === '[::]') return '127.0.0.1';
    if (addr === 'localhost') return '127.0.0.1';
    return addr;
  }

  // Duplicate-bind behaviour, switchable at runtime by smoke control channels.
  // 'allow' keeps the historical leniency (a repeated bind shares one
  // listener); 'reject' refuses a bind for an address:port that is already
  // bound, like a real sshd.
  setRemoteBindPolicy(policy) {
    if (policy !== 'allow' && policy !== 'reject') {
      throw new Error(`remoteBindPolicy must be "allow" or "reject", got ${JSON.stringify(policy)}`);
    }
    this.remoteBindPolicy = policy;
    return this.remoteBindPolicy;
  }

  // Runtime switch for the direct-tcpip deny set (dynamic SOCKS refusal
  // coverage). Only a port that is denied here is refused; everything else
  // keeps the historical accept-then-connect behaviour.
  setDirectTcpipDeny(port, denied = true) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`direct-tcpip deny port must be 0..65535, got ${port}`);
    }
    if (denied) this._directTcpipDenyPorts.add(port);
    else this._directTcpipDenyPorts.delete(port);
    return [...this._directTcpipDenyPorts];
  }

  // Snapshot of live remote forwards for smoke/acceptance control channels.
  remoteState() {
    const bindings = [];
    for (const [key, owners] of this._remoteBindings) {
      const binding = this._remoteListeners.get(key);
      const separator = key.lastIndexOf(':');
      bindings.push({
        key,
        bindAddr: binding ? binding.bindAddr : key.slice(0, separator),
        port: binding ? binding.port : Number(key.slice(separator + 1)),
        requestedPort: binding ? binding.requestedPort : null,
        listening: Boolean(binding && binding.server && binding.server.listening),
        owners: owners.size,
        connections: binding ? binding.sockets.size : 0,
      });
    }
    return bindings;
  }

  _handleTcpipForward(client, data, accept, reject) {
    const bindAddr = typeof data.bindAddr === 'string' ? data.bindAddr : '';
    const requestedPort = Number.isInteger(data.bindPort) ? data.bindPort : 0;
    if (requestedPort !== 0) {
      const key = `${bindAddr}:${requestedPort}`;
      const existing = this._remoteListeners.get(key);
      if (existing) {
        // Port already bound by this fixture. A strict server fails the second
        // request; 'allow' shares the existing listener and port.
        if (this.remoteBindPolicy === 'reject') {
          if (reject) reject();
          return;
        }
        this._addOwner(client, key, existing);
        if (accept) accept();
        return;
      }
    }
    this._listenRemote(client, bindAddr, requestedPort, accept, reject);
  }

  _listenRemote(client, bindAddr, requestedPort, accept, reject) {
    const binding = {
      bindAddr,
      listenAddr: this._listenAddress(bindAddr),
      requestedPort,
      port: 0,
      owners: new Set(),
      sockets: new Set(),
      streams: new Set(),
      server: null,
      settled: false,
    };
    const attempt = (remaining) => {
      if (binding.settled) return;
      const server = net.createServer((socket) => this._acceptRemoteConnection(binding, socket));
      const onError = (error) => {
        binding.server = null;
        try { server.close(); } catch {}
        // A closing listener releases its port asynchronously. Two fixture
        // instances in one process (host A -> host B switch) legitimately hand
        // the same port over, so retry briefly before reporting a real
        // "address in use" failure.
        if (error && error.code === 'EADDRINUSE' && remaining > 1) {
          setTimeout(() => attempt(remaining - 1), this._remoteListenRetryMs);
          return;
        }
        if (binding.settled) return;
        binding.settled = true;
        if (reject) reject();
      };
      server.once('error', onError);
      server.listen(requestedPort, binding.listenAddr, () => {
        server.removeListener('error', onError);
        if (binding.settled || !this._clients.has(client)) {
          // The connection vanished while the listener was starting up; a
          // forward must never outlive the client that requested it.
          binding.settled = true;
          try { server.close(); } catch {}
          if (reject) reject();
          return;
        }
        server.on('error', () => {});
        binding.server = server;
        binding.port = server.address().port;
        binding.settled = true;
        const key = `${bindAddr}:${binding.port}`;
        this._remoteListeners.set(key, binding);
        this._addOwner(client, key, binding);
        // accept(port) is how a bindPort=0 request learns its port; ssh2 only
        // sends the payload for that case.
        if (!accept) return;
        if (requestedPort === 0) accept(binding.port);
        else accept();
      });
    };
    attempt(this._remoteListenAttempts);
  }

  _addOwner(client, key, binding) {
    let owners = this._remoteBindings.get(key);
    if (!owners) {
      owners = new Set();
      this._remoteBindings.set(key, owners);
    }
    owners.add(client);
    binding.owners.add(client);
    let owned = this._clientRemoteBindings.get(client);
    if (!owned) {
      owned = new Set();
      this._clientRemoteBindings.set(client, owned);
    }
    owned.add(key);
  }

  // Returns a promise when this removal closed the listener, so a cancel reply
  // can wait for the port to be released.
  _removeOwner(client, key) {
    let closing = null;
    const owners = this._remoteBindings.get(key);
    if (owners) {
      owners.delete(client);
      if (!owners.size) {
        this._remoteBindings.delete(key);
        const binding = this._remoteListeners.get(key);
        if (binding) {
          this._remoteListeners.delete(key);
          closing = this._closeBinding(binding);
        }
      }
    }
    const binding = this._remoteListeners.get(key);
    if (binding) binding.owners.delete(client);
    const owned = this._clientRemoteBindings.get(client);
    if (owned) owned.delete(key);
    return closing;
  }

  _handleCancelTcpipForward(client, data, accept) {
    const bindAddr = typeof data.bindAddr === 'string' ? data.bindAddr : '';
    const port = Number.isInteger(data.bindPort) ? data.bindPort : 0;
    const key = `${bindAddr}:${port}`;
    const done = () => { if (accept) accept(); };
    const owners = this._remoteBindings.get(key);
    if (!owners || !owners.has(client)) {
      // Unknown or foreign binding: acknowledge without disturbing other clients.
      return done();
    }
    const closing = this._removeOwner(client, key);
    // Acknowledge only after the listener is closed so a following
    // tcpip-forward for the same port cannot observe EADDRINUSE.
    if (closing) closing.then(done, done);
    else done();
  }

  _closeBinding(binding) {
    return new Promise((resolve) => {
      for (const socket of binding.sockets) { try { socket.destroy(); } catch {} }
      binding.sockets.clear();
      for (const stream of binding.streams) { try { stream.destroy(); } catch {} }
      binding.streams.clear();
      const server = binding.server;
      binding.server = null;
      if (!server) return resolve();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      // A stuck close must never block an SSH reply or process exit.
      const timer = setTimeout(finish, 500);
      if (typeof timer.unref === 'function') timer.unref();
      try { server.close(finish); } catch { finish(); }
    });
  }

  // A peer reached the bound port: make the owning client open the
  // forwarded-tcpip channel and splice the two transports together.
  _acceptRemoteConnection(binding, socket) {
    socket.on('error', () => {});
    binding.sockets.add(socket);
    socket.once('close', () => binding.sockets.delete(socket));
    // The newest still-connected owner wins: a shared listener ('allow'
    // duplicate) may keep a closed connection in its owner set.
    const live = [...binding.owners].filter((candidate) => this._clients.has(candidate));
    const owner = live.length ? live[live.length - 1] : [...binding.owners].pop();
    if (!owner) {
      try { socket.destroy(); } catch {}
      return;
    }
    // The client only accepts a forwarded-tcpip channel whose bound address and
    // port match the forwardIn() it registered, so echo the *requested* address
    // and the port actually bound.
    let opened = false;
    const timer = setTimeout(() => {
      if (opened) return;
      try { socket.destroy(); } catch {}
    }, this._remoteChannelTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    const remoteAddr = socket.remoteAddress || '127.0.0.1';
    const remotePort = socket.remotePort || 0;
    try {
      owner.forwardOut(binding.bindAddr, binding.port, remoteAddr, remotePort, (error, stream) => {
        opened = true;
        clearTimeout(timer);
        if (error) {
          try { socket.destroy(); } catch {}
          return;
        }
        if (socket.destroyed) {
          try { stream.destroy(); } catch {}
          return;
        }
        this._pipeRemoteConnection(binding, socket, stream);
      });
    } catch {
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
    }
  }

  _pipeRemoteConnection(binding, socket, stream) {
    binding.streams.add(stream);
    const forget = () => binding.streams.delete(stream);
    socket.once('close', () => {
      forget();
      if (!stream.destroyed) { try { stream.destroy(); } catch {} }
    });
    stream.once('close', () => {
      forget();
      if (!socket.destroyed) { try { socket.destroy(); } catch {} }
    });
    stream.on('error', () => {
      forget();
      if (!socket.destroyed) { try { socket.destroy(); } catch {} }
    });
    socket.pipe(stream).pipe(socket);
  }

  // Deterministic command set for exec coverage: echo/pwd/exit/stderr/sleep,
  // plus `yes <bytes>` as a bounded output generator for the truncation path.
  // Anything else keeps the historical `executed: <cmd>` fixture output.
  _handleExec(stream, cmd) {
    const exit = (code) => {
      try { stream.exit(code); } catch {}
      try { stream.end(); } catch {}
    };
    let match;
    if ((match = /^echo(?:\s+([\s\S]*))?$/.exec(cmd))) {
      try { stream.write(`${match[1] || ''}\n`); } catch {}
      return exit(0);
    }
    if (cmd === 'pwd') {
      try { stream.write('/\n'); } catch {}
      return exit(0);
    }
    if ((match = /^exit(?:\s+(\d+))?$/.exec(cmd))) {
      return exit(match[1] ? Number(match[1]) : 0);
    }
    if ((match = /^stderr(?:\s+([\s\S]*))?$/.exec(cmd))) {
      try { stream.stderr.write(`${match[1] || ''}\n`); } catch {}
      return exit(0);
    }
    if ((match = /^sleep\s+(\d+(?:\.\d+)?)$/.exec(cmd))) {
      const timer = setTimeout(() => exit(0), Math.round(Number(match[1]) * 1000));
      // A client timeout closes the channel first; never write to it afterwards.
      stream.once('close', () => clearTimeout(timer));
      return;
    }
    // Output first, then hold the channel open: `task.logs --follow` uses this
    // to prove a quiet running task's bytes are visible before it ends.
    if ((match = /^emit-then-hold\s+(\d+(?:\.\d+)?)\s+([\s\S]+)$/.exec(cmd))) {
      try { stream.write(`${match[2]}\n`); } catch {}
      const timer = setTimeout(() => exit(0), Math.round(Number(match[1]) * 1000));
      stream.once('close', () => clearTimeout(timer));
      return;
    }
    if ((match = /^yes\s+(\d+)$/.exec(cmd))) {
      const size = Math.min(Number(match[1]), 16 * 1024 * 1024);
      const data = Buffer.alloc(size);
      for (let i = 0; i < size; i++) data[i] = i % 2 === 0 ? 0x79 : 0x0a;
      let offset = 0;
      const pump = () => {
        try {
          while (offset < size) {
            const chunk = data.subarray(offset, Math.min(size, offset + 32768));
            offset += chunk.length;
            if (!stream.write(chunk)) return stream.once('drain', pump);
          }
        } catch {
          return;
        }
        return exit(0);
      };
      return pump();
    }
    try { stream.write(`executed: ${cmd}\n`); } catch {}
    return exit(0);
  }

  // Deterministic PTY shell used by interactive-terminal smoke coverage:
  // echoes typed characters, handles Ctrl+C, window-size reporting, a large
  // `emit-big N` frame and `exit`. Everything a real terminal does beyond line
  // editing is out of scope here.
  _setupShell(stream, terminal) {
    terminal.shellOpen = true;
    terminal.stream = stream;
    let line = '';
    let pendingCR = false;
    const write = (text) => {
      try { stream.write(text); } catch { /* channel already gone */ }
    };
    const prompt = () => write('$ ');
    const finish = (code) => {
      terminal.shellOpen = false;
      terminal.closed = true;
      terminal.stream = null;
      try { stream.exit(code); } catch {}
      try { stream.end(); } catch {}
    };
    const run = (command) => {
      const cmd = command.trim();
      if (!cmd) return;
      let match;
      if ((match = /^exit(?:\s+(\d+))?$/.exec(cmd))) {
        write('bye\r\n');
        return finish(match[1] ? Number(match[1]) : 0);
      }
      if (cmd === 'pwd') return write('/\r\n');
      if (cmd === 'resize') {
        const size = terminal.size || { cols: 80, rows: 24 };
        return write(`${size.cols}x${size.rows}\r\n`);
      }
      if ((match = /^emit-big\s+(\d+)$/.exec(cmd))) {
        const requested = Math.min(Math.max(Number(match[1]) || 0, 8192), 1024 * 1024);
        const head = 'SRS-BIG-START\n';
        const tail = '\nSRS-BIG-END\n';
        const payload = head + 'x'.repeat(Math.max(1, requested - head.length - tail.length)) + tail;
        // One large write: clients with a >1 KiB raw-frame path must reassemble
        // it unchanged (head/tail markers make truncation visible).
        try { stream.write(payload); } catch { /* channel gone */ }
        return;
      }
      if ((match = /^echo(?:\s+([\s\S]*))?$/.exec(cmd))) {
        return write(`${match[1] || ''}\r\n`);
      }
      write(`executed: ${cmd}\r\n`);
    };

    write('Test shell ready\r\n');
    prompt();
    stream.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const character of text) {
        const code = character.codePointAt(0);
        if (code === 0x03) { // Ctrl+C
          line = '';
          write('^C\r\n');
          prompt();
          continue;
        }
        if (character === '\r') {
          pendingCR = true;
          write('\r\n');
          run(line);
          line = '';
          if (terminal.shellOpen) prompt();
          continue;
        }
        if (character === '\n') {
          // xterm sends '\r'; a following '\n' belongs to the same Enter.
          if (pendingCR) { pendingCR = false; continue; }
          write('\r\n');
          run(line);
          line = '';
          if (terminal.shellOpen) prompt();
          continue;
        }
        pendingCR = false;
        if (code === 0x7f || code === 0x08) {
          if (line.length) {
            line = line.slice(0, -1);
            write('\b \b');
          }
          continue;
        }
        if (code < 0x20) continue;
        line += character;
        write(character);
      }
    });
    stream.on('error', () => {
      terminal.shellOpen = false;
      terminal.closed = true;
      terminal.stream = null;
    });
    stream.on('close', () => {
      terminal.shellOpen = false;
      terminal.closed = true;
      terminal.stream = null;
    });
  }

  // Acceptance controls (smoke-server forwards these lines). Rejecting the
  // PTY/shell pair models a server that refuses interactive terminals; the
  // delay keeps an Opening alive so a close/disconnect can race it.
  setRejectPty(value) {
    this._rejectPty = !!value;
  }

  setPtyDelay(ms) {
    this._ptyDelayMs = Math.max(0, Number(ms) || 0);
  }

  // Defer accepting the SSH session channel itself. This keeps the backend's
  // Opening entry alive (channel_open_session is pending), which is the state a
  // tab close or disconnect must survive without leaking a shell.
  setSessionDelay(ms) {
    this._sessionDelayMs = Math.max(0, Number(ms) || 0);
  }

  terminalState() {
    const sessions = this._terminals.map((terminal) => ({
      seq: terminal.seq,
      pty: terminal.pty,
      resize: terminal.resize,
      size: terminal.size,
      shellOpen: terminal.shellOpen,
      closed: terminal.closed,
      ptyRejected: terminal.ptyRejected,
      shellRejected: terminal.shellRejected,
      clientClosed: terminal.clientClosed,
    }));
    const last = sessions[sessions.length - 1] || {};
    return {
      count: sessions.filter((session) => session.pty).length,
      shells: sessions.filter((session) => session.shellOpen).length,
      rejected: sessions.filter((session) => session.ptyRejected || session.shellRejected).length,
      channelCloses: this._clientChannelCloses,
      sessions,
      // Convenience fields for single-terminal checks.
      pty: last.pty || null,
      resize: last.resize || null,
      size: last.size || null,
    };
  }

  _setupSftp(sftp) {
    const root = this.root;
    const toFs = (p) => this._toFs(p);
    const handles = this._handles;
    const key = (h) => this._key(h);

    sftp.on('REALPATH', (reqID, p) => {
      const virtual = path.posix.resolve('/', p || '.');
      let fsPath;
      try { fsPath = toFs(virtual); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      // A real server fails REALPATH for a missing path instead of resolving it
      // virtually; clients rely on that to report ENOENT before listing.
      fs.stat(fsPath, (err) => {
        if (err) return sftp.status(reqID, mapErr(err));
        sftp.name(reqID, [{ filename: virtual, longname: virtual, attrs: {} }]);
      });
    });

    sftp.on('STAT', (reqID, p) => {
      fs.stat(toFs(p), (err, st) => err ? sftp.status(reqID, mapErr(err)) : sftp.attrs(reqID, attrsFromStats(st)));
    });
    sftp.on('LSTAT', (reqID, p) => {
      fs.lstat(toFs(p), (err, st) => err ? sftp.status(reqID, mapErr(err)) : sftp.attrs(reqID, attrsFromStats(st)));
    });
    sftp.on('FSTAT', (reqID, handle) => {
      const h = handles.get(key(handle));
      if (!h || h.type !== 'file') return sftp.status(reqID, STATUS_CODE.FAILURE);
      fs.fstat(h.fd, (err, st) => err ? sftp.status(reqID, mapErr(err)) : sftp.attrs(reqID, attrsFromStats(st)));
    });

    sftp.on('OPEN', (reqID, filename, pflags) => {
      let fsPath;
      try { fsPath = toFs(filename); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.open(fsPath, pflagsToFs(pflags), 0o644, (err, fd) => {
        if (err) return sftp.status(reqID, mapErr(err));
        const handle = this._newHandle('f', { type: 'file', fd, path: filename });
        sftp.handle(reqID, handle);
      });
    });
    sftp.on('READ', (reqID, handle, offset, len) => {
      const h = handles.get(key(handle));
      if (!h || h.type !== 'file') return sftp.status(reqID, STATUS_CODE.FAILURE);
      const buf = Buffer.alloc(len);
      fs.read(h.fd, buf, 0, len, offset, (err, bytesRead) => {
        if (err) return sftp.status(reqID, mapErr(err));
        if (bytesRead === 0) return sftp.status(reqID, STATUS_CODE.EOF);
        sftp.data(reqID, buf.subarray(0, bytesRead));
      });
    });
    sftp.on('WRITE', (reqID, handle, offset, data) => {
      const h = handles.get(key(handle));
      if (!h || h.type !== 'file') return sftp.status(reqID, STATUS_CODE.FAILURE);
      fs.write(h.fd, data, 0, data.length, offset, (err) => {
        sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK);
      });
    });
    sftp.on('CLOSE', (reqID, handle) => {
      const k = key(handle);
      const h = handles.get(k);
      handles.delete(k);
      if (h && h.type === 'file') {
        fs.close(h.fd, (err) => sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK));
      } else {
        sftp.status(reqID, STATUS_CODE.OK);
      }
    });

    sftp.on('OPENDIR', (reqID, p) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.stat(fsPath, (err, st) => {
        if (err) return sftp.status(reqID, mapErr(err));
        if (!st.isDirectory()) return sftp.status(reqID, STATUS_CODE.FAILURE);
        const handle = this._newHandle('d', { type: 'dir', path: fsPath, done: false });
        sftp.handle(reqID, handle);
      });
    });
    sftp.on('READDIR', (reqID, handle) => {
      const h = handles.get(key(handle));
      if (!h || h.type !== 'dir') return sftp.status(reqID, STATUS_CODE.FAILURE);
      if (h.done) return sftp.status(reqID, STATUS_CODE.EOF);
      fs.readdir(h.path, { withFileTypes: true }, (err, dirents) => {
        if (err) return sftp.status(reqID, mapErr(err));
        h.done = true;
        const names = [];
        for (const d of dirents) {
          const childFs = path.join(h.path, d.name);
          let st = null;
          // lstat, never stat: a symlink/junction must be listed as the link
          // itself (mode S_IFLNK) so clients can mark it as a symlink and never
          // recurse into its target. Falling back to the dirent keeps the entry
          // visible when the child vanishes mid-listing.
          try { st = fs.lstatSync(childFs); } catch {}
          const attrs = st ? attrsFromStats(st) : { mode: d.isDirectory() ? 0o40755 : 0o100644, size: 0 };
          const longname = `${modeString(attrs.mode)} 1 ${attrs.uid || 0} ${attrs.gid || 0} ${attrs.size || 0} Jan 1 00:00 ${d.name}`;
          names.push({ filename: d.name, longname, attrs });
        }
        sftp.name(reqID, names);
      });
    });

    sftp.on('MKDIR', (reqID, p, attrs) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.mkdir(fsPath, { mode: (attrs && attrs.mode) || 0o755 }, (err) => {
        sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK);
      });
    });
    sftp.on('RMDIR', (reqID, p) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.rmdir(fsPath, (err) => {
        // Windows junctions are reparse points that some Node versions refuse
        // to rmdir with EPERM; unlinking the reparse point removes only the link.
        if (err && (err.code === 'EPERM' || err.code === 'EISDIR')) {
          return fs.unlink(fsPath, (unlinkErr) => sftp.status(reqID, unlinkErr ? mapErr(unlinkErr) : STATUS_CODE.OK));
        }
        sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK);
      });
    });
    sftp.on('REMOVE', (reqID, p) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.unlink(fsPath, (err) => {
        // Windows junctions can surface EPERM from unlink; rmdir removes the
        // link without touching the directory it points at.
        if (err && (err.code === 'EPERM' || err.code === 'EISDIR')) {
          return fs.rmdir(fsPath, (rmdirErr) => sftp.status(reqID, rmdirErr ? mapErr(rmdirErr) : STATUS_CODE.OK));
        }
        sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK);
      });
    });
    sftp.on('SYMLINK', (reqID, linkPath, targetPath) => {
      let linkFs, targetFs;
      try {
        linkFs = toFs(linkPath);
        // Relative targets resolve against the link's directory, matching the
        // POSIX servers the real client talks to.
        const resolvedTarget = path.posix.isAbsolute(targetPath)
          ? targetPath
          : path.posix.join(path.posix.dirname(linkPath), targetPath);
        targetFs = toFs(resolvedTarget);
      } catch (e) { return sftp.status(reqID, mapErr(e)); }
      let type = 'file';
      try { type = fs.statSync(targetFs).isDirectory() ? 'junction' : 'file'; } catch {}
      try {
        fs.symlinkSync(targetFs, linkFs, type);
        sftp.status(reqID, STATUS_CODE.OK);
      } catch (e) {
        sftp.status(reqID, mapErr(e));
      }
    });
    sftp.on('RENAME', (reqID, oldP, newP) => {
      let a, b;
      try { a = toFs(oldP); b = toFs(newP); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.rename(a, b, (err) => sftp.status(reqID, err ? mapErr(err) : STATUS_CODE.OK));
    });
    sftp.on('SETSTAT', (reqID, p, attrs) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      try {
        if (attrs && attrs.mode != null) fs.chmodSync(fsPath, attrs.mode & 0o7777);
        if (attrs && attrs.atime != null && attrs.mtime != null) fs.utimesSync(fsPath, attrs.atime, attrs.mtime);
        sftp.status(reqID, STATUS_CODE.OK);
      } catch (e) { sftp.status(reqID, mapErr(e)); }
    });
    sftp.on('FSETSTAT', (reqID, handle, attrs) => {
      const h = handles.get(key(handle));
      if (!h || h.type !== 'file') return sftp.status(reqID, STATUS_CODE.FAILURE);
      try {
        if (attrs && attrs.mode != null) fs.fchmodSync(h.fd, attrs.mode & 0o7777);
        if (attrs && attrs.atime != null && attrs.mtime != null) fs.futimesSync(h.fd, attrs.atime, attrs.mtime);
        sftp.status(reqID, STATUS_CODE.OK);
      } catch (e) { sftp.status(reqID, mapErr(e)); }
    });
    sftp.on('READLINK', (reqID, p) => {
      let fsPath;
      try { fsPath = toFs(p); } catch (e) { return sftp.status(reqID, mapErr(e)); }
      fs.readlink(fsPath, (err, target) => {
        if (err) return sftp.status(reqID, mapErr(err));
        sftp.name(reqID, [{ filename: target, longname: target, attrs: {} }]);
      });
    });
  }

  // Simulate a host on the "remote" side connecting to a forwarded (-R) port.
  // Opens a forwarded-tcpip channel to the client and returns the bytes that
  // come back (the client should pipe them to its destHost:destPort).
  simulateRemote(bindPort, payload, { bindAddr = '127.0.0.1', timeoutMs = 5000, client = this._client } = {}) {
    return new Promise((resolve, reject) => {
      if (!client) return reject(new Error('no authenticated client'));
      if (client !== this._client) return reject(new Error('expected client is not the current authenticated client'));
      const owners = this._remoteBindings.get(`${bindAddr}:${bindPort}`);
      if (!owners || !owners.has(client)) return reject(new Error('remote forward is not bound to the expected client'));
      const timer = setTimeout(() => reject(new Error('simulateRemote timeout')), timeoutMs);
      client.forwardOut(bindAddr, bindPort, '127.0.0.1', 40000 + (bindPort % 1000), (err, stream) => {
        if (err) { clearTimeout(timer); return reject(err); }
        const chunks = [];
        let received = 0;
        const target = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        stream.on('data', (d) => {
          chunks.push(d);
          received += d.length;
          if (received >= target.length) {
            clearTimeout(timer);
            stream.end();
            resolve(Buffer.concat(chunks));
          }
        });
        stream.on('error', (e) => { clearTimeout(timer); reject(e); });
        stream.write(target);
      });
    });
  }

  // Create a symlink from the fixture side (remote -> remote). Directory
  // targets use a junction so Windows hosts without the symlink privilege can
  // still exercise "delete the link, keep the target".
  createSymlink(linkRemote, targetRemote) {
    const linkFs = this._toFs(linkRemote);
    const targetFs = this._toFs(targetRemote);
    const type = fs.statSync(targetFs).isDirectory() ? 'junction' : 'file';
    fs.symlinkSync(targetFs, linkFs, type);
    return true;
  }

  // Drop the authenticated target without closing the listening socket. Used
  // to exercise real client close events and reconnect against the same host.
  disconnectClient() {
    const client = this._client;
    if (!client) return false;
    try { client.end(); } catch {}
    return true;
  }

  stop() {
    const closers = [];
    for (const [key, binding] of [...this._remoteListeners]) {
      this._remoteListeners.delete(key);
      closers.push(this._closeBinding(binding));
    }
    // Every remote bind belongs to a connection that is about to end.
    this._remoteBindings.clear();
    this._clientRemoteBindings.clear();
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, 2000);
      Promise.all(closers).then(() => {
        for (const c of this._clients) { try { c.end(); } catch {} }
        if (this._client) { try { this._client.end(); } catch {} }
        if (this.server) {
          try { this.server.close(finish); } catch { finish(); }
        } else finish();
      });
    });
  }
}

// A tiny TCP echo server used as the "remote service" in forwarding tests.
function startEchoServer() {
  return new Promise((resolve) => {
    const sockets = new Set();
    const srv = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('data', (d) => socket.write(d));
      socket.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({
      server: srv,
      port: srv.address().port,
      // Close listener + any live tunnel connections so tests exit cleanly.
      close() {
        for (const s of sockets) { try { s.destroy(); } catch {} }
        sockets.clear();
        try { srv.close(); } catch {}
      },
    }));
  });
}

module.exports = { TestSshServer, startEchoServer };
