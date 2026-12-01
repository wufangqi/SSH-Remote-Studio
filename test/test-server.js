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
    const host = generateHostKeyPair();
    const user = utils.generateKeyPairSync('ed25519');
    // A second, RSA user key exercises the RSA signature-hash path
    // (rsa-sha2-256/512 instead of legacy ssh-rsa/SHA-1).
    const rsaUser = utils.generateKeyPairSync('rsa', { bits: 2048 });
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
            const session = accept();
            session.on('sftp', (acceptSftp) => this._setupSftp(acceptSftp()));
            session.on('exec', (acceptExec, rejectExec, info) => {
              const stream = acceptExec();
              const cmd = (info && info.command) || '';
              this._handleExec(stream, cmd);
            });
          });
          client.on('request', (accept, reject, name, data) => {
            if (name === 'tcpip-forward') {
              const key = `${data.bindAddr}:${data.bindPort}`;
              let owners = this._remoteBindings.get(key);
              if (!owners) {
                owners = new Set();
                this._remoteBindings.set(key, owners);
              }
              if (this.remoteBindPolicy === 'reject' && owners.has(client)) return reject();
              let owned = this._clientRemoteBindings.get(client);
              if (!owned) {
                owned = new Set();
                this._clientRemoteBindings.set(client, owned);
              }
              owners.add(client);
              owned.add(key);
              accept(data.bindPort);
            } else if (name === 'cancel-tcpip-forward') {
              const key = `${data.bindAddr}:${data.bindPort}`;
              const owners = this._remoteBindings.get(key);
              if (owners) {
                owners.delete(client);
                if (!owners.size) this._remoteBindings.delete(key);
              }
              const owned = this._clientRemoteBindings.get(client);
              if (owned) owned.delete(key);
              accept();
            } else if (accept) accept();
            else if (reject) reject();
          });
          client.on('tcpip', (accept, reject, info) => {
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
          if (owned) {
            for (const key of owned) {
              const owners = this._remoteBindings.get(key);
              if (owners) {
                owners.delete(client);
                if (!owners.size) this._remoteBindings.delete(key);
              }
            }
            this._clientRemoteBindings.delete(client);
          }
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
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, 2000);
      for (const c of this._clients) { try { c.end(); } catch {} }
      if (this._client) { try { this._client.end(); } catch {} }
      if (this.server) {
        try { this.server.close(finish); } catch { finish(); }
      } else finish();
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
