'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { Client } = require('ssh2');
const { SshSession } = require('../src/core/ssh-session');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { RemoteManager } = require('../src/core/remote-manager');
const { Store } = require('../src/core/store');
const { TestSshServer, startEchoServer } = require('./test-server');

const TMP_DIRS = new Set();

function tmpRoot() {
  const dir = path.join(__dirname, `.tmp-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  TMP_DIRS.add(dir);
  return dir;
}

// Safety net: individual tests clean up eagerly, but a failed assertion must
// not leave `.tmp-*` residue in the repo.
after(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
  TMP_DIRS.clear();
});

// Windows only allows directory symlinks with elevation, but junctions need
// no privilege and lstat reports them as links, which is what we exercise.
function makeDirLink(target, linkPath) {
  try { fs.symlinkSync(target, linkPath, 'dir'); return true; } catch {}
  try { fs.symlinkSync(target, linkPath, 'junction'); return true; } catch {}
  return false;
}

const symlinksSupported = (() => {
  const probe = path.join(os.tmpdir(), `srs-sym-probe-${crypto.randomBytes(3).toString('hex')}`);
  try {
    if (!makeDirLink(os.tmpdir(), probe)) return false;
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
})();

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('condition timed out');
}

function tcpEcho(port, payload) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(payload));
    const chunks = [];
    let n = 0;
    const t = setTimeout(() => { s.destroy(); reject(new Error('tcp echo timeout')); }, 6000);
    s.on('data', (d) => {
      chunks.push(d); n += d.length;
      if (n >= payload.length) { clearTimeout(t); s.end(); resolve(Buffer.concat(chunks)); }
    });
    s.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Let the server commit a remote bind but withhold the client callback. This
// models a global request whose reply is lost while still exercising late
// success cleanup on the old transport.
function holdNextRemoteBind(client) {
  const original = client.forwardIn.bind(client);
  let held = false;
  let release = null;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  client.forwardIn = (host, port, callback) => {
    if (held) return original(host, port, callback);
    held = true;
    original(host, port, (error, boundPort) => {
      release = () => callback(error, boundPort);
      markStarted();
    });
  };
  return {
    started,
    release: () => { if (release) release(); },
    restore: () => { client.forwardIn = original; },
  };
}

async function echoOverSocket(socket, payload) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('socket echo timeout')); }, 6000);
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= payload.length) {
        clearTimeout(timer);
        socket.end();
        resolve(Buffer.concat(chunks));
      }
    });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
    socket.write(payload);
  });
}

function socks5(proxyPort, destHost, destPort) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let step = 0;
    const timer = setTimeout(() => { s.destroy(); reject(new Error('socks timeout')); }, 6000);
    const fail = (e) => { clearTimeout(timer); s.destroy(); reject(e); };
    s.on('error', fail);
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (step === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error('socks greeting failed'));
        buf = buf.subarray(2); step = 1;
        const ip = destHost.split('.').map(Number);
        s.write(Buffer.from([5, 1, 0, 1, ip[0], ip[1], ip[2], ip[3], (destPort >> 8) & 255, destPort & 255]));
      } else if (step === 1) {
        if (buf.length < 10) return;
        if (buf[1] !== 0) return fail(new Error('socks reply code ' + buf[1]));
        buf = buf.subarray(10); step = 2;
        clearTimeout(timer);
        if (buf.length) s.unshift(buf);
        s.removeAllListeners('data');
        s.removeListener('error', fail);
        resolve(s);
      }
    });
  });
}

describe('SSH Remote Studio core integration', () => {
  let server, info, echo, root, storeDir;

  before(async () => {
    root = tmpRoot();
    storeDir = tmpRoot();
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hello remote\n');
    fs.writeFileSync(path.join(root, 'sub', 'nested.txt'), 'nested content');
    server = new TestSshServer({ root });
    info = await server.start(0);
    echo = await startEchoServer();
  });

  after(async () => {
    if (echo) echo.server.close();
    if (server) await server.stop();
    for (const d of [root, storeDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  function newManager() {
    const store = new Store(storeDir);
    return new RemoteManager({ store, hostKeyPolicy: 'accept' });
  }

  function baseConfig(extra = {}) {
    return {
      id: 'conn-' + crypto.randomBytes(3).toString('hex'),
      host: info.host, port: info.port, username: info.username,
      password: info.password, ...extra,
    };
  }

  it('connects with password and runs exec', async () => {
    const m = newManager();
    const cfg = baseConfig();
    const status = await m.connect(cfg);
    assert.equal(status.state, 'connected');
    const res = await m.exec(cfg.id, 'echo integration-ok');
    assert.equal(res.code, 0);
    assert.match(res.stdout, /integration-ok/);
    await m.destroy();
  });

  it('rejects a wrong password', async () => {
    const m = newManager();
    await assert.rejects(() => m.connect(baseConfig({ password: 'wrong-pass' })), (e) => {
      assert.ok(/认证失败|authentication/i.test(e.message));
      return true;
    });
    await m.destroy();
  });

  it('connects with a public key', async () => {
    const m = newManager();
    const cfg = baseConfig({ password: undefined, authType: 'key', privateKey: info.userPrivateKey });
    const status = await m.connect(cfg);
    assert.equal(status.state, 'connected');
    await m.destroy();
  });

  it('SFTP: home, list, read, write, stat, rename, mkdir, remove', async () => {
    const m = newManager();
    const cfg = baseConfig();
    await m.connect(cfg);
    const id = cfg.id;

    const home = await m.home(id);
    assert.equal(home, '/');

    const listing = await m.list(id, '/');
    const names = listing.entries.map((e) => e.name);
    assert.ok(names.includes('hello.txt'));
    assert.ok(names.includes('sub'));
    const dirEntry = listing.entries.find((e) => e.name === 'sub');
    assert.equal(dirEntry.type, 'dir');

    const file = await m.readFile(id, '/hello.txt');
    assert.equal(file.content, 'hello remote\n');
    assert.equal(file.binary, false);

    await m.writeFile(id, '/written.txt', '新内容 line\n');
    const back = await m.readFile(id, '/written.txt');
    assert.equal(back.content, '新内容 line\n');

    const st = await m.stat(id, '/written.txt');
    assert.equal(st.type, 'file');
    assert.ok(st.size > 0);

    await m.rename(id, '/written.txt', '/renamed.txt');
    assert.equal(await m.readFile(id, '/renamed.txt').then((f) => f.content), '新内容 line\n');

    await m.mkdir(id, '/a/b/c', { recursive: true });
    assert.ok((await m.list(id, '/a/b')).entries.some((e) => e.name === 'c'));

    await m.remove(id, '/a', { recursive: true });
    const after = await m.list(id, '/');
    assert.ok(!after.entries.some((e) => e.name === 'a'));

    await m.remove(id, '/renamed.txt');
    await m.destroy();
  });

  it('SFTP: detects binary files and guards oversized reads', async () => {
    const m = newManager();
    const cfg = baseConfig();
    await m.connect(cfg);
    const id = cfg.id;
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
    const bin = await m.readFile(id, '/bin.dat');
    assert.equal(bin.binary, true);
    assert.equal(bin.content, null);
    await assert.rejects(() => m.readFile(id, '/hello.txt', { maxBytes: 2 }), (e) => e.code === 'ETOOLARGE');
    await m.destroy();
  });

  it('SFTP: upload and download round-trip', async () => {
    const m = newManager();
    const cfg = baseConfig();
    await m.connect(cfg);
    const id = cfg.id;
    const localUp = path.join(storeDir, 'up.bin');
    const payload = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(localUp, payload);
    await m.upload(id, localUp, '/uploaded.bin');
    const localDown = path.join(storeDir, 'down.bin');
    await m.download(id, '/uploaded.bin', localDown);
    assert.ok(fs.readFileSync(localDown).equals(payload));
    await m.destroy();
  });

  it('SFTP: recursive remove unlinks a symlink instead of deleting its target', async (t) => {
    if (!symlinksSupported) return t.skip('symlinks are not permitted on this host');
    const victim = path.join(root, 'victim');
    const browse = path.join(root, 'browse');
    fs.mkdirSync(path.join(victim, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(victim, 'inner', 'keep.txt'), 'keep me');
    fs.mkdirSync(browse, { recursive: true });
    makeDirLink(victim, path.join(browse, 'link'));

    const m = newManager();
    const cfg = baseConfig();
    try {
      await m.connect(cfg);
      await m.remove(cfg.id, '/browse/link', { recursive: true });
      assert.ok(fs.existsSync(path.join(victim, 'inner', 'keep.txt')), 'files behind the link must survive');
      assert.ok(!fs.existsSync(path.join(browse, 'link')), 'the link itself must be removed');
    } finally {
      await m.destroy();
      try { fs.unlinkSync(path.join(browse, 'link')); } catch {}
      fs.rmSync(victim, { recursive: true, force: true });
      fs.rmSync(browse, { recursive: true, force: true });
    }
  });

  it('SFTP: write rejects when the remote file changed since it was read', async () => {
    const m = newManager();
    const cfg = baseConfig();
    const fsPath = path.join(root, 'conflict.txt');
    try {
      await m.connect(cfg);
      await m.writeFile(cfg.id, '/conflict.txt', 'v1');
      const before = await m.readFile(cfg.id, '/conflict.txt');

      fs.writeFileSync(fsPath, 'v2-out-of-band');
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(fsPath, later, later);

      await assert.rejects(
        () => m.writeFile(cfg.id, '/conflict.txt', 'mine', { expectedMtime: before.mtime }),
        (e) => e.code === 'ECONFLICT'
      );
      // An explicit overwrite (no expectedMtime) still succeeds.
      await m.writeFile(cfg.id, '/conflict.txt', 'mine');
      assert.equal((await m.readFile(cfg.id, '/conflict.txt')).content, 'mine');
    } finally {
      await m.destroy();
      fs.rmSync(fsPath, { force: true });
    }
  });

  it('exec caps captured output', async () => {
    const m = newManager();
    const cfg = baseConfig();
    await m.connect(cfg);
    try {
      const res = await m.exec(cfg.id, 'echo a-long-line-of-output', { maxBytes: 4 });
      assert.equal(res.truncated, true);
      assert.ok(res.stdout.length < 32);
    } finally {
      await m.destroy();
    }
  });

  it('local forward (-L) tunnels to a TCP service', async () => {
    const m = newManager();
    const cfg = baseConfig();
    try {
      await m.connect(cfg);
      const fwd = await m.addForward(cfg.id, {
        type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echo.port,
      });
      assert.equal(fwd.status, 'active');
      assert.ok(fwd.bindPort > 0);
      const payload = Buffer.from('local-forward-payload');
      const echoed = await tcpEcho(fwd.bindPort, payload);
      assert.ok(echoed.equals(payload));
      const list = m.listForwards(cfg.id);
      assert.equal(list.length, 1);
      assert.ok(list[0].connections >= 1);
      // stop keeps the record (status disconnected), only remove deletes it
      await m.stopForward(cfg.id, fwd.id);
      assert.equal(m.listForwards(cfg.id).length, 1);
      assert.equal(m.listForwards(cfg.id)[0].status, 'stopped');
      await m.removeForward(cfg.id, fwd.id);
      assert.equal(m.listForwards(cfg.id).length, 0);
    } finally {
      await m.destroy();
    }
  });

  it('dynamic forward (-D) speaks SOCKS5', async () => {
    const m = newManager();
    const cfg = baseConfig();
    await m.connect(cfg);
    const fwd = await m.addForward(cfg.id, { type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0 });
    assert.equal(fwd.status, 'active');
    const socket = await socks5(fwd.bindPort, '127.0.0.1', echo.port);
    const payload = Buffer.from('socks5-dynamic-payload');
    const echoed = await new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      const t = setTimeout(() => { socket.destroy(); reject(new Error('socks echo timeout')); }, 6000);
      socket.on('data', (d) => { chunks.push(d); n += d.length; if (n >= payload.length) { clearTimeout(t); socket.end(); resolve(Buffer.concat(chunks)); } });
      socket.on('error', (e) => { clearTimeout(t); reject(e); });
      socket.write(payload);
    });
    assert.ok(echoed.equals(payload));
    await m.destroy();
  });

  it('remote forward (-R) delivers connections back to a local service', async () => {
    const m = newManager();
    const cfg = baseConfig();
    try {
      await m.connect(cfg);
      const bindPort = 18080;
      const fwd = await m.addForward(cfg.id, {
        type: 'remote', bindHost: '127.0.0.1', bindPort,
        destHost: '127.0.0.1', destPort: echo.port,
      });
      assert.equal(fwd.status, 'active');
      const payload = Buffer.from('remote-forward-payload');
      const echoed = await server.simulateRemote(bindPort, payload);
      assert.ok(echoed.equals(payload));
      await m.stopForward(cfg.id, fwd.id);
      assert.equal(m.listForwards(cfg.id)[0].status, 'stopped');
    } finally {
      await m.destroy();
    }
  });

  it('remote health teardown finishes before restart and preserves real inbound delivery', async () => {
    const m = new RemoteManager({ hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 },
      forwardHealth: { healthIntervalMs: 0, healthRetryDelayMs: 10, maxHealthAttempts: 2,
        probe: async () => { throw Object.assign(new Error('remote unhealthy'), { code: 'EPROBE' }); } } });
    const probe = net.createServer();
    let health;
    let restarting;
    let releaseUnforward;
    let released = false;
    try {
      await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const bindPort = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      const conn = baseConfig();
      await m.connect(conn);
      const fwd = await m.addForward(conn.id, { type: 'remote', bindHost: '127.0.0.1', bindPort,
        destHost: '127.0.0.1', destPort: echo.port });
      const client = m.require(conn.id).session.client;
      const forwards = m.require(conn.id).forwards;
      const originalForwardIn = client.forwardIn.bind(client);
      const originalUnforwardIn = client.unforwardIn.bind(client);
      let forwardIns = 0;
      let unforwardStarted;
      const started = new Promise((resolve) => { unforwardStarted = resolve; });
      client.forwardIn = (...args) => { forwardIns++; return originalForwardIn(...args); };
      client.unforwardIn = (host, port, cb) => {
        releaseUnforward = () => {
          if (released) return;
          released = true;
          originalUnforwardIn(host, port, cb || (() => {}));
        };
        unforwardStarted();
      };
      health = m.checkForwardHealth(conn.id);
      await started;
      restarting = m.restartForward(conn.id, fwd.id);
      await new Promise((r) => setTimeout(r, 30));
      const bindsBeforeRelease = forwardIns;
      releaseUnforward();
      await restarting;
      await health;
      assert.equal(bindsBeforeRelease, 0, 'restart must wait for the old remote teardown');
      const restored = m.listForwards(conn.id)[0];
      assert.equal(restored.status, 'active');
      assert.ok(forwards._remoteHandler, 'live client retains its tcp connection handler');
      assert.equal(forwards._remoteHandlerClient, client);
      const payload = Buffer.from('after-remote-teardown');
      const echoed = await server.simulateRemote(restored.bindPort, payload, { timeoutMs: 1000 });
      assert.ok(echoed.equals(payload));
    } finally {
      if (releaseUnforward) releaseUnforward();
      if (health) await health.catch(() => {});
      if (restarting) await restarting.catch(() => {});
      await m.destroy();
    }
  });

  for (const remoteBindPolicy of ['reject', 'allow']) {
    it(`serializes an in-flight remote bind through stop/restart (${remoteBindPolicy} duplicate binds)`, async () => {
      const root = tmpRoot();
      const remote = new TestSshServer({ root, remoteBindPolicy });
      const remoteInfo = await remote.start(0);
      const echoServer = await startEchoServer();
      const m = new RemoteManager({ hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
      const conn = { id: `remote-inflight-${remoteBindPolicy}`, ...remoteInfo };
      let releaseFirst = null;
      let firstRestart;
      let stopping;
      let secondRestart;
      try {
        await m.connect(conn);
        const bindPort = await unusedPort();
        const fwd = await m.addForward(conn.id, { type: 'remote', bindHost: '127.0.0.1', bindPort,
          destHost: '127.0.0.1', destPort: echoServer.port });
        assert.equal(fwd.status, 'active');
        const forwards = m.require(conn.id).forwards;
        await forwards.stop(fwd.id);
        const client = m.require(conn.id).session.client;
        const originalForwardIn = client.forwardIn.bind(client);
        const originalUnforwardIn = client.unforwardIn.bind(client);
        const events = [];
        let bindCalls = 0;
        let markFirstStarted;
        const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
        client.forwardIn = (host, port, callback) => {
          bindCalls++;
          events.push(`bind${bindCalls}`);
          if (bindCalls === 1) {
            originalForwardIn(host, port, (error, boundPort) => {
              releaseFirst = () => callback(error, boundPort);
              markFirstStarted();
            });
          } else {
            originalForwardIn(host, port, callback);
          }
        };
        client.unforwardIn = (host, port, callback) => {
          events.push('unforward-start');
          setTimeout(() => {
            originalUnforwardIn(host, port, (error) => {
              events.push('unforward-end');
              if (callback) callback(error);
            });
          }, 40);
        };

        firstRestart = forwards.restart(fwd.id);
        await firstStarted;
        stopping = forwards.stop(fwd.id);
        secondRestart = forwards.restart(fwd.id);
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(bindCalls, 1, 'restart must not issue a second bind while the first forwardIn is unresolved');
        releaseFirst();
        await Promise.all([firstRestart, stopping, secondRestart]);
        const restored = forwards.list()[0];
        assert.equal(restored.status, 'active');
        assert.deepEqual(events, ['bind1', 'unforward-start', 'unforward-end', 'bind2']);
        const payload = Buffer.from(`remote-inflight-${remoteBindPolicy}`);
        const echoed = await remote.simulateRemote(bindPort, payload, { timeoutMs: 1500 });
        assert.ok(echoed.equals(payload));
      } finally {
        if (releaseFirst) releaseFirst();
        await Promise.allSettled([firstRestart, stopping, secondRestart].filter(Boolean));
        await m.destroy();
        echoServer.close();
        await remote.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  for (const remoteBindPolicy of ['reject', 'allow']) {
    it(`times out an unresolved remote bind during stop/restart (${remoteBindPolicy} duplicate binds)`, async () => {
      const root = tmpRoot();
      const remote = new TestSshServer({ root, remoteBindPolicy });
      const remoteInfo = await remote.start(0);
      const echoServer = await startEchoServer();
      const m = new RemoteManager({ hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
      const conn = { id: `remote-timeout-${remoteBindPolicy}`, ...remoteInfo };
      let releaseBind = null;
      let stopping;
      let restarting;
      let starting;
      let originalForwardIn;
      try {
        await m.connect(conn);
        const forwards = m.require(conn.id).forwards;
        forwards.remoteRequestTimeoutMs = 100;
        originalForwardIn = Client.prototype.forwardIn;
        let bindCalls = 0;
        let markBindStarted;
        const bindStarted = new Promise((resolve) => { markBindStarted = resolve; });
        Client.prototype.forwardIn = function (host, port, callback) {
          bindCalls++;
          if (bindCalls !== 1) return originalForwardIn.call(this, host, port, callback);
          originalForwardIn.call(this, host, port, (error, boundPort) => {
            releaseBind = () => callback(error, boundPort);
            markBindStarted();
          });
        };
        const bindPort = await unusedPort();
        starting = m.addForward(conn.id, { type: 'remote', bindHost: '127.0.0.1', bindPort,
          destHost: '127.0.0.1', destPort: echoServer.port });
        await bindStarted;
        const forwardId = forwards.list()[0].id;
        stopping = m.stopForward(conn.id, forwardId);
        await Promise.race([
          stopping,
          new Promise((_, reject) => setTimeout(() => reject(new Error('remote stop did not settle within 1s')), 1000)),
        ]);
        assert.equal(m.listForwards(conn.id)[0].status, 'stopped');
        restarting = m.restartForward(conn.id, forwardId);
        const restored = await restarting;
        assert.equal(restored.status, 'active');
        assert.equal(bindCalls, 2, 'restart is not blocked by the stale bind');
        releaseBind();
        releaseBind = null;
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(m.require(conn.id).session.state, 'connected');
        assert.ok(remote._remoteBindings.has(`127.0.0.1:${bindPort}`), 'only the restarted binding remains');
        const payload = Buffer.from(`remote-timeout-${remoteBindPolicy}`);
        assert.ok((await remote.simulateRemote(restored.bindPort, payload, { timeoutMs: 1500 })).equals(payload));
      } finally {
        Client.prototype.forwardIn = originalForwardIn;
        if (releaseBind) releaseBind();
        if (stopping) await stopping.catch(() => {});
        if (restarting) await restarting.catch(() => {});
        await starting?.catch(() => {});
        await m.destroy();
        echoServer.close();
        await remote.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it('times out an unresolved remote bind during remove and permits re-adding the endpoint', async () => {
    const root = tmpRoot();
    const remote = new TestSshServer({ root, remoteBindPolicy: 'reject' });
    const remoteInfo = await remote.start(0);
    const echoServer = await startEchoServer();
    const m = new RemoteManager({ hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const conn = { id: 'remote-timeout-remove', ...remoteInfo };
    let releaseBind = null;
    let removing;
    let starting;
    let readded;
    try {
      await m.connect(conn);
      const forwards = m.require(conn.id).forwards;
      forwards.remoteRequestTimeoutMs = 100;
      const client = m.require(conn.id).session.client;
      const originalForwardIn = client.forwardIn.bind(client);
      let held = false;
      client.forwardIn = (host, port, callback) => {
        if (held) return originalForwardIn(host, port, callback);
        held = true;
        originalForwardIn(host, port, (error, boundPort) => { releaseBind = () => callback(error, boundPort); });
      };
      const bindPort = await unusedPort();
      const def = { type: 'remote', bindHost: '127.0.0.1', bindPort,
        destHost: '127.0.0.1', destPort: echoServer.port };
      starting = m.addForward(conn.id, def);
      await waitFor(() => releaseBind);
      const id = forwards.list()[0].id;
      removing = m.removeForward(conn.id, id);
      await Promise.race([
        removing,
        new Promise((_, reject) => setTimeout(() => reject(new Error('remote remove did not settle within 1s')), 1000)),
      ]);
      assert.deepEqual(m.listForwards(conn.id), []);
      readded = m.addForward(conn.id, def);
      const restored = await readded;
      assert.equal(restored.status, 'active');
      releaseBind();
      releaseBind = null;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const payload = Buffer.from('remote-remove-timeout');
      assert.ok((await remote.simulateRemote(restored.bindPort, payload, { timeoutMs: 1500 })).equals(payload));
    } finally {
      if (releaseBind) releaseBind();
      if (removing) await removing.catch(() => {});
      if (readded) await readded.catch(() => {});
      if (starting) await starting.catch(() => {});
      await m.destroy();
      echoServer.close();
      await remote.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('times out an unresolved unforwardIn during stop and reconnects for restart', async () => {
    const root = tmpRoot();
    const remote = new TestSshServer({ root, remoteBindPolicy: 'reject' });
    const remoteInfo = await remote.start(0);
    const echoServer = await startEchoServer();
    const m = new RemoteManager({ hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const conn = { id: 'unforward-timeout', ...remoteInfo };
    let releaseUnforward = null;
    let stopping;
    let restarting;
    try {
      await m.connect(conn);
      const forwards = m.require(conn.id).forwards;
      forwards.remoteRequestTimeoutMs = 100;
      const bindPort = await unusedPort();
      const fwd = await m.addForward(conn.id, { type: 'remote', bindHost: '127.0.0.1', bindPort,
        destHost: '127.0.0.1', destPort: echoServer.port });
      assert.equal(fwd.status, 'active');
      const client = m.require(conn.id).session.client;
      const originalUnforwardIn = client.unforwardIn.bind(client);
      client.unforwardIn = (host, port, callback) => {
        originalUnforwardIn(host, port, () => { releaseUnforward = () => callback && callback(); });
      };
      stopping = m.stopForward(conn.id, fwd.id);
      await Promise.race([
        stopping,
        new Promise((_, reject) => setTimeout(() => reject(new Error('unforwardIn stop did not settle within 1s')), 1000)),
      ]);
      assert.equal(m.listForwards(conn.id)[0].status, 'stopped');
      restarting = m.restartForward(conn.id, fwd.id);
      const restored = await restarting;
      assert.equal(restored.status, 'active');
      if (releaseUnforward) { releaseUnforward(); releaseUnforward = null; }
      const payload = Buffer.from('unforward-timeout');
      assert.ok((await remote.simulateRemote(restored.bindPort, payload, { timeoutMs: 1500 })).equals(payload));
    } finally {
      if (releaseUnforward) releaseUnforward();
      if (stopping) await stopping.catch(() => {});
      if (restarting) await restarting.catch(() => {});
      await m.destroy();
      echoServer.close();
      await remote.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers all shared forwards after a controlled remote-request timeout', async () => {
    const root = tmpRoot();
    const dir = tmpRoot();
    const remote = new TestSshServer({ root, remoteBindPolicy: 'reject' });
    const remoteInfo = await remote.start(0);
    const echoServer = await startEchoServer();
    const store = new Store(dir);
    const conn = {
      id: 'controlled-timeout-recovery', ...remoteInfo,
      autoReconnect: true, restoreForwards: true,
    };
    const remotePort = await unusedPort();
    store.saveConnection(conn);
    store.setForwards(conn.id, [
      { id: 'shared-local', type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echoServer.port },
      { id: 'shared-remote', type: 'remote', bindHost: '127.0.0.1', bindPort: remotePort,
        destHost: '127.0.0.1', destPort: echoServer.port },
    ]);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 },
      reconnect: { baseDelayMs: 20, maxDelayMs: 20 } });
    const reconnectEvents = [];
    let releaseBind = null;
    let restarting;
    let oldClient;
    let oldServerClient;
    let oldLocalServer;
    m.on('reconnect', (event) => reconnectEvents.push(event));
    try {
      await m.connect(conn);
      await waitFor(() => m.listForwards(conn.id).length === 2
        && m.listForwards(conn.id).every((forward) => forward.status === 'active'));
      const entry = m.require(conn.id);
      oldClient = entry.session.client;
      oldServerClient = remote._client;
      oldLocalServer = entry.forwards.get('shared-local').server;
      await m.stopForward(conn.id, 'shared-remote');
      reconnectEvents.length = 0;

      entry.forwards.remoteRequestTimeoutMs = 100;
      const originalForwardIn = oldClient.forwardIn.bind(oldClient);
      let held = false;
      let markBindStarted;
      const bindStarted = new Promise((resolve) => { markBindStarted = resolve; });
      oldClient.forwardIn = (host, port, callback) => {
        if (held) return originalForwardIn(host, port, callback);
        held = true;
        originalForwardIn(host, port, (error, boundPort) => {
          releaseBind = () => callback(error, boundPort);
          markBindStarted();
        });
      };
      restarting = m.restartForward(conn.id, 'shared-remote');
      await bindStarted;
      await waitFor(() => entry.session.state === 'disconnected');
      let recoveryTimeout;
      try {
        await Promise.race([
          waitFor(() => reconnectEvents.some((event) => event.state === 'connected'), 5000),
          new Promise((_, reject) => {
            recoveryTimeout = setTimeout(() => reject(new Error(
              `controlled timeout did not reconnect: ${JSON.stringify({ events: reconnectEvents, forwards: m.listForwards(conn.id) })}`,
            )), 2200);
          }),
        ]);
      } finally {
        clearTimeout(recoveryTimeout);
      }
      await waitFor(() => m.listForwards(conn.id).every((forward) => forward.status === 'active'));
      const newClient = entry.session.client;
      const newServerClient = remote._client;
      assert.notEqual(newClient, oldClient, 'recovery uses a replacement SSH client');
      assert.notEqual(newServerClient, oldServerClient, 'server observes a replacement SSH connection');
      assert.equal(oldLocalServer.listening, false, 'old local listener is closed');
      assert.equal(entry.forwards._remoteHandlerClient, newClient, 'remote handler follows the new client');
      await waitFor(() => !remote._clientRemoteBindings.get(oldServerClient)
        || remote._clientRemoteBindings.get(oldServerClient).size === 0);
      const owners = remote._remoteBindings.get(`127.0.0.1:${remotePort}`);
      assert.deepEqual([...owners], [newServerClient],
        `only the new server-side client owns the restored remote binding: size=${owners.size}, hasOld=${owners.has(oldServerClient)}, hasNew=${owners.has(newServerClient)}, oldOwned=${(remote._clientRemoteBindings.get(oldServerClient) || new Set()).size}`);

      const current = m.listForwards(conn.id);
      const local = current.find((forward) => forward.id === 'shared-local');
      const remoteForward = current.find((forward) => forward.id === 'shared-remote');
      assert.equal((await tcpEcho(local.bindPort, 'controlled-local')).toString(), 'controlled-local');
      assert.ok((await remote.simulateRemote(remoteForward.bindPort, Buffer.from('controlled-remote'),
        { client: newServerClient, timeoutMs: 1500 })).equals(Buffer.from('controlled-remote')));

      if (releaseBind) { releaseBind(); releaseBind = null; }
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(m.listForwards(conn.id).every((forward) => forward.status === 'active'),
        'late success from the old client cannot pollute the recovered session');
      assert.deepEqual([...remote._remoteBindings.get(`127.0.0.1:${remotePort}`)], [newServerClient]);
    } finally {
      if (releaseBind) releaseBind();
      if (restarting) await restarting.catch(() => {});
      await m.destroy();
      echoServer.close();
      await remote.stop();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('TOFU host-key verification trusts then detects mismatch', async () => {    const store = new Store(tmpRoot());
    const m = new RemoteManager({ store, hostKeyPolicy: 'tofu' });
    const cfg = baseConfig();
    await m.connect(cfg);
    const fp = store.getHostKey(info.host, info.port);
    assert.ok(fp && fp.startsWith('SHA256:'));
    await m.destroy();

    // second connect with same store succeeds
    const m2 = new RemoteManager({ store, hostKeyPolicy: 'tofu' });
    await m2.connect(baseConfig());
    await m2.destroy();

    // tamper -> mismatch rejects
    store.setHostKey(info.host, info.port, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const m3 = new RemoteManager({ store, hostKeyPolicy: 'tofu' });
    await assert.rejects(() => m3.connect(baseConfig()));
    await m3.destroy();
  });

  it('Store encrypts secrets and never leaks them in listings', async () => {
    const dir = tmpRoot();
    const cipher = {
      encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
      decrypt: (s) => Buffer.from(s, 'base64').toString('utf8'),
    };
    const store = new Store(dir, { cipher });
    const saved = store.saveConnection({
      host: 'h', port: 22, username: 'u', password: 's3cret', privateKey: 'KEYDATA', homeDir: '/project',
      jump: [{ host: 'jump', port: 22, username: 'ju', authType: 'password', password: 'jumpsecret' }],
    });
    assert.equal(saved.homeDir, '/project');
    assert.equal(saved.has_password, true);
    assert.equal(saved.password, undefined);
    assert.equal(saved.privateKey, undefined);
    assert.equal(saved.jump[0].password, undefined);
    assert.equal(saved.jump[0].has_password, true);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.ok(!JSON.stringify(raw).includes('s3cret'));
    assert.ok(!JSON.stringify(raw).includes('KEYDATA'));
    assert.ok(!JSON.stringify(raw).includes('jumpsecret'));
    const full = store.getConnectConfig(saved.id);
    assert.equal(full.password, 's3cret');
    assert.equal(full.privateKey, 'KEYDATA');
    assert.equal(full.homeDir, '/project');
    assert.equal(full.jump[0].password, 'jumpsecret');
    // Editing the profile without re-typing the jump password keeps it.
    store.saveConnection({ id: saved.id, host: 'h', port: 22, username: 'u', jump: [{ host: 'jump', port: 22, username: 'ju', authType: 'password' }] });
    assert.equal(store.getConnectConfig(saved.id).jump[0].password, 'jumpsecret');
    const list = store.listConnections();
    assert.equal(list[0].password, undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Store keeps stored secrets when absent and clears them on explicit null/empty', () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const a = store.saveConnection({ host: 'h', username: 'u', password: 'p1', passphrase: 'pp1' });
    assert.equal(a.has_password, true);
    assert.equal(a.has_passphrase, true);

    // Field absent from the update -> the stored secret survives.
    const b = store.saveConnection({ id: a.id, host: 'h', username: 'u' });
    assert.equal(b.has_password, true);
    assert.equal(store.getConnectConfig(a.id).password, 'p1');

    // Explicit null -> cleared.
    const c = store.saveConnection({ id: a.id, host: 'h', username: 'u', password: null });
    assert.equal(c.has_password, false);
    assert.equal(c.has_passphrase, true);
    assert.equal(store.getConnectConfig(a.id).password, undefined);

    // Empty string -> also cleared.
    const d = store.saveConnection({ id: a.id, host: 'h', username: 'u', passphrase: '' });
    assert.equal(d.has_passphrase, false);
    assert.equal(store.getConnectConfig(a.id).passphrase, undefined);
  });

  it('Store writes config.json with owner-only permissions', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX mode bits are not meaningful on Windows');
    const dir = tmpRoot();
    new Store(dir).saveConnection({ host: 'h', username: 'u', password: 'p' });
    const mode = (fs.statSync(path.join(dir, 'config.json')).mode & 0o777).toString(8);
    assert.equal(mode, '600');
  });
});

describe('controlled transport invalidation boundaries', () => {
  async function makeScenario(t, {
    autoReconnect = true,
    restoreForwards = true,
    reconnectBaseDelayMs = 20,
    startSaved = true,
  } = {}) {
    const remotePort = await unusedPort();
    const root = tmpRoot();
    const dir = tmpRoot();
    const remote = new TestSshServer({ root, remoteBindPolicy: 'reject' });
    const info = await remote.start(0);
    const echo = await startEchoServer();
    const store = new Store(dir);
    const conn = store.saveConnection({
      host: info.host,
      port: info.port,
      username: info.username,
      password: info.password,
      autoReconnect,
      restoreForwards,
    });
    const localId = 'saved-local';
    const remoteId = 'saved-remote';
    store.setForwards(conn.id, [
      {
        id: localId,
        type: 'local',
        bindHost: '127.0.0.1',
        bindPort: 0,
        destHost: '127.0.0.1',
        destPort: echo.port,
      },
      {
        id: remoteId,
        type: 'remote',
        bindHost: '127.0.0.1',
        bindPort: remotePort,
        destHost: '127.0.0.1',
        destPort: echo.port,
      },
    ]);
    const manager = new RemoteManager({ store, reconnect: { baseDelayMs: reconnectBaseDelayMs } });
    t.after(async () => {
      await manager.destroy();
      echo.close();
      await remote.stop();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const connectConfig = store.getConnectConfig(conn.id);
    await manager.connect(connectConfig);
    const entry = manager.require(conn.id);
    if (startSaved) {
      await waitFor(() => manager.listForwards(conn.id).every((forward) => forward.status === 'active'));
    }
    return { manager, store, conn, connectConfig, entry, remote, echo, localId, remoteId, remotePort };
  }

  function forward(scenario,  id) {
    return scenario.manager.listForwards(scenario.conn.id).find((item) => item.id === id);
  }

  async function armRemoteTimeout(scenario, remoteId = scenario.remoteId) {
    const { manager, conn, entry } = scenario;
    await manager.stopForward(conn.id, remoteId);
    const held = holdNextRemoteBind(entry.session.client);
    entry.forwards.remoteRequestTimeoutMs = 100;
    const restarting = manager.restartForward(conn.id, remoteId);
    await held.started;
    await waitFor(() => entry.controlledRecovery);
    return { held, restarting };
  }

  function reconnectEvents(manager, connId) {
    const events = [];
    manager.on('reconnect', (event) => {
      if (event.id === connId) events.push(event);
    });
    return events;
  }

  it('restores unsaved forwards but leaves saved forwards disconnected when restoreForwards=false', async (t) => {
    const scenario = await makeScenario(t, { restoreForwards: false, startSaved: false });
    const { manager, conn, entry, echo, remote, remotePort, localId } = scenario;
    let held;
    t.after(() => held?.restore());
    assert.equal(forward(scenario, localId).status, 'stopped');

    // A saved local forward may be running before the failure. Recovery must
    // still respect restoreForwards=false rather than resurrect it.
    await manager.restartForward(conn.id, localId);
    await waitFor(() => forward(scenario, localId).status === 'active');
    const unsaved = await entry.forwards.add({
      type: 'remote',
      bindHost: '127.0.0.1',
      bindPort: remotePort,
      destHost: '127.0.0.1',
      destPort: echo.port,
    });
    await waitFor(() => forward(scenario, unsaved.id).status === 'active');
    const oldClient = entry.session.client;
    const events = reconnectEvents(manager, conn.id);

    ({ held } = await armRemoteTimeout(scenario, unsaved.id));
    await waitFor(() => entry.session.state === 'connected' && !entry.controlledRecovery);
    await waitFor(() => forward(scenario, unsaved.id).status === 'active').catch((error) => {
      throw new Error(`${error.message}; forwards=${JSON.stringify(manager.listForwards(conn.id))}; events=${JSON.stringify(events)}`);
    });
    const local = forward(scenario, localId);
    assert.equal(local.status, 'disconnected', 'saved local must not be restored');
    assert.equal(entry.forwards.get(localId).server, null, 'saved local listener must stay closed');
    assert.notEqual(entry.session.client, oldClient);
    const newServerClient = remote._client;
    const payload = Buffer.from('unsaved-remote-restored');
    assert.deepEqual(await remote.simulateRemote(remotePort, payload, { client: newServerClient }), payload);

    held.release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(forward(scenario, unsaved.id).status, 'active');
    assert.equal(forward(scenario, localId).status, 'disconnected');
    assert.deepEqual([...remote._remoteBindings.get(`127.0.0.1:${remotePort}`)], [newServerClient]);
  });

  it('cleans all shared resources without reconnecting when autoReconnect=false', async (t) => {
    const scenario = await makeScenario(t, { autoReconnect: false, reconnectBaseDelayMs: 250 });
    const { manager, conn, entry, remote, remotePort } = scenario;
    const events = reconnectEvents(manager, conn.id);
    let held;
    t.after(() => held?.restore());
    const oldClient = entry.session.client;
    const oldServerClient = remote._client;
    const oldLocalServer = entry.forwards.get(scenario.localId).server;
    assert.ok(oldLocalServer.listening);

    const timedOut = await armRemoteTimeout(scenario);
    held = timedOut.held;
    await waitFor(() => entry.session.state === 'disconnected' && entry.forwards._remoteHandler === null);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(events.filter((event) => ['waiting', 'connecting', 'connected'].includes(event.state)), []);
    assert.equal(entry.session._manualDisconnect, false, 'controlled failure is not a manual disconnect');
    assert.equal(entry.session.client, null);
    assert.equal(remote._client, null);
    assert.equal(oldLocalServer.listening, false);
    for (const forward of manager.listForwards(conn.id)) {
      assert.equal(forward.status, 'disconnected',
        `${forward.id}: ${JSON.stringify(manager.listForwards(conn.id))}`);
      const rec = entry.forwards.get(forward.id);
      assert.equal(rec.operation, null);
      assert.equal(rec.startPromise, null);
      assert.equal(rec.server, null);
      assert.equal(rec.sockets, null);
      assert.equal(rec.remoteBinding, null);
      assert.equal(rec.pendingRemote, null);
      assert.equal(rec.pendingServer, null);
    }
    const oldOwned = remote._clientRemoteBindings.get(oldServerClient);
    assert.equal(oldOwned === undefined || oldOwned.size === 0, true, 'old server client owns no bindings');
    assert.deepEqual([...remote._remoteBindings.get(`127.0.0.1:${remotePort}`) || []], []);
    assert.equal(entry.session.client === oldClient, false);

    held.release();
    await timedOut.restarting.catch(() => {});
  });

  it('manual disconnect during controlled recovery still suppresses reconnect', async (t) => {
    const scenario = await makeScenario(t, { reconnectBaseDelayMs: 300 });
    const { manager, conn, entry, remote } = scenario;
    const events = reconnectEvents(manager, conn.id);
    let held;
    t.after(() => held?.restore());
    const oldServerClient = remote._client;

    ({ held } = await armRemoteTimeout(scenario));
    await manager.disconnect(conn.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(entry.session._manualDisconnect, true);
    assert.equal(entry.session.state, 'disconnected');
    assert.equal(entry.controlledRecovery, false);
    assert.equal(remote._client, null);
    assert.equal(remote._client === oldServerClient, false);
    assert.deepEqual(events.filter((event) => ['connecting', 'connected'].includes(event.state)), []);
    assert.ok(manager.listForwards(conn.id).every((forward) => forward.status === 'disconnected'));
    held.release();
  });

  it('immediate restart during controlled recovery is single-flight and uses unified restore', async (t) => {
    const scenario = await makeScenario(t, { reconnectBaseDelayMs: 500 });
    const { manager, conn, entry, remote, remotePort } = scenario;
    let held;
    t.after(() => held?.restore());
    const originalConnect = Client.prototype.connect;
    const originalForwardIn = Client.prototype.forwardIn;
    let connectCount = 0;
    let remoteBindCount = 0;
    Client.prototype.connect = function (...args) {
      connectCount++;
      return originalConnect.apply(this, args);
    };
    Client.prototype.forwardIn = function (...args) {
      remoteBindCount++;
      return originalForwardIn.apply(this, args);
    };
    try {
      const timedOut = await armRemoteTimeout(scenario);
      held = timedOut.held;
      remoteBindCount = 0; // Exclude the deliberately held old-generation bind.
      const first = manager.restartForward(conn.id, scenario.remoteId);
      const second = manager.restartForward(conn.id, scenario.remoteId);
      await Promise.all([first, second, timedOut.restarting]);
      await waitFor(() => manager.listForwards(conn.id).every((forward) => forward.status === 'active'));
      assert.equal(connectCount, 1, 'explicit restarts must share one SSH connection');
      assert.equal(remoteBindCount, 1, 'shared start promises must issue one remote bind');
      const newServerClient = remote._client;
      assert.deepEqual([...remote._remoteBindings.get(`127.0.0.1:${remotePort}`)], [newServerClient]);
      const payload = Buffer.from('single-flight-remote');
      assert.deepEqual(await remote.simulateRemote(remotePort, payload, { client: newServerClient }), payload);
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(connectCount, 1);
      assert.ok(manager.listForwards(conn.id).every((forward) => forward.status === 'active'));
    } finally {
      held?.release();
      Client.prototype.connect = originalConnect;
      Client.prototype.forwardIn = originalForwardIn;
    }
  });

  it('destroy during controlled recovery prevents resurrection', async (t) => {
    const scenario = await makeScenario(t, { reconnectBaseDelayMs: 250 });
    const { manager, conn, entry, remote } = scenario;
    const events = reconnectEvents(manager, conn.id);
    let held;
    t.after(() => held?.restore());
    const originalConnect = Client.prototype.connect;
    let connectCount = 0;
    Client.prototype.connect = function (...args) {
      connectCount++;
      return originalConnect.apply(this, args);
    };
    try {
      ({ held } = await armRemoteTimeout(scenario));
      await manager.destroy();
      const eventCount = events.length;
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.equal(connectCount, 0, 'destroy must cancel the pending reconnect');
      assert.equal(events.length, eventCount, 'destroy must not emit a later reconnect event');
      assert.deepEqual(manager.status(), []);
      assert.equal(remote._client, null);
      assert.equal(entry.forwards._destroyed, true);
      held.release();
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(connectCount, 0);
      assert.equal(remote._client, null);
    } finally {
      held?.release();
      Client.prototype.connect = originalConnect;
    }
  });

  it('a stale timeout callback cannot invalidate a replacement config generation', async (t) => {
    const scenario = await makeScenario(t, { reconnectBaseDelayMs: 500 });
    const { manager, conn, connectConfig, entry, remote, remotePort } = scenario;
    const events = reconnectEvents(manager, conn.id);
    let held;
    t.after(() => held?.restore());
    const oldClient = entry.session.client;
    const oldServerClient = remote._client;

    await manager.stopForward(conn.id, scenario.remoteId);
    held = holdNextRemoteBind(oldClient);
    entry.forwards.remoteRequestTimeoutMs = 300;
    const oldRestart = manager.restartForward(conn.id, scenario.remoteId);
    await held.started;
    await manager.connect({ ...connectConfig, readyTimeout: 4321 });
    await waitFor(() => manager.listForwards(conn.id).every((forward) => forward.status === 'active'));
    const newClient = entry.session.client;
    const newServerClient = remote._client;
    assert.notEqual(newClient, oldClient);
    assert.notEqual(newServerClient, oldServerClient);

    events.length = 0;
    held.release();
    await oldRestart.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(entry.session.client, newClient, 'old timeout must not end the replacement client');
    assert.equal(entry.session.state, 'connected');
    assert.deepEqual(events, [], 'old timeout must not schedule a reconnect');
    assert.ok(manager.listForwards(conn.id).every((forward) => forward.status === 'active'));
    assert.deepEqual([...remote._remoteBindings.get(`127.0.0.1:${remotePort}`)], [newServerClient]);
    const payload = Buffer.from('replacement-generation');
    assert.deepEqual(await remote.simulateRemote(remotePort, payload, { client: newServerClient }), payload);
  });
});

describe('ProxyJump cancellation lifecycle', () => {
  function fakeSsh({ ready = true } = {}) {
    const originalConnect = Client.prototype.connect;
    const originalEnd = Client.prototype.end;
    const originalForwardOut = Client.prototype.forwardOut;
    const clients = [];
    Client.prototype.connect = function () {
      clients.push(this);
      if (ready) queueMicrotask(() => this.emit('ready'));
    };
    Client.prototype.end = function () { this.testEnded = true; };
    Client.prototype.forwardOut = function () {};
    return {
      clients,
      restore() {
        Client.prototype.connect = originalConnect;
        Client.prototype.end = originalEnd;
        Client.prototype.forwardOut = originalForwardOut;
      },
    };
  }

  function jumpSession() {
    return new SshSession({ id: 'cancel-jump', host: 'target', port: 22, username: 'u', password: 'p',
      jump: [{ host: 'jump', port: 22, username: 'j', authType: 'password', password: 'jp', readyTimeout: 50 }] });
  }

  it('disconnect immediately ends a jump client whose handshake is still pending', async () => {
    const fake = fakeSsh({ ready: false });
    const session = jumpSession();
    try {
      const connecting = session.connect();
      assert.equal(session._jumpClients.length, 1, 'in-flight jump is registered synchronously');
      const jump = session._jumpClients[0];
      session.disconnect();
      assert.equal(session._jumpClients.length, 0);
      assert.equal(jump.testEnded, true);
      jump.emit('ready');
      await assert.rejects(connecting, { code: 'ECANCELLED' });
    } finally {
      session.destroy();
      fake.restore();
    }
  });

  it('destroy ends an in-flight jump and a late jump error cannot pollute a replacement session', async () => {
    const fake = fakeSsh();
    const session = jumpSession();
    try {
      const connecting = session.connect();
      await waitFor(() => session._jumpClients.length === 1);
      const jump = session._jumpClients[0];
      session.destroy();
      assert.equal(jump.testEnded, true);
      assert.equal(session._jumpClients.length, 0);
      await assert.rejects(connecting, { code: 'ECANCELLED' });

      const replacement = new SshSession({ id: 'replacement', host: 'target', username: 'u', password: 'p' });
      const errors = [];
      replacement.on('error', (e) => errors.push(e));
      await replacement.connect();
      jump.emit('error', new Error('late jump failure'));
      assert.deepEqual(errors, []);
      assert.equal(replacement.lastError, null);
      replacement.destroy();
    } finally {
      session.destroy();
      fake.restore();
    }
  });

  it('times out a stalled jump forwardOut and leaves no active jump clients', async () => {
    const fake = fakeSsh();
    const session = jumpSession();
    try {
      await assert.rejects(session.connect(), { code: 'ETIMEDOUT' });
      assert.equal(session._jumpClients.length, 0);
      assert.equal(session.client, null);
      assert.equal(session.state, 'disconnected');
      assert.ok(fake.clients.every((c) => c.testEnded));
    } finally {
      session.destroy();
      fake.restore();
    }
  });
});

describe('ProxyJump chain', () => {
  let target, jump, jump2, targetInfo, jumpInfo, jump2Info, targetRoot, jumpRoot, jump2Root;

  before(async () => {
    targetRoot = tmpRoot();
    jumpRoot = tmpRoot();
    jump2Root = tmpRoot();
    fs.writeFileSync(path.join(targetRoot, 'through-jump.txt'), 'reached through jump\n');
    target = new TestSshServer({ root: targetRoot });
    jump = new TestSshServer({ root: jumpRoot });
    jump2 = new TestSshServer({ root: jump2Root });
    targetInfo = await target.start(0);
    jumpInfo = await jump.start(0);
    jump2Info = await jump2.start(0);
  });

  after(async () => {
    if (target) await target.stop();
    if (jump) await jump.stop();
    if (jump2) await jump2.stop();
    for (const d of [targetRoot, jumpRoot, jump2Root]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  });

  const hop = (info) => ({
    host: info.host, port: info.port,
    username: info.username, authType: 'password', password: info.password,
  });

  function config(extra = {}) {
    return {
      id: 'jump-conn',
      host: targetInfo.host, port: targetInfo.port,
      username: targetInfo.username, password: targetInfo.password,
      jump: [hop(jumpInfo)],
      ...extra,
    };
  }

  it('connects to the target through a jump host and uses SFTP', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    try {
      const session = await m.connect(config());
      assert.equal(session.state, 'connected');
      const listed = await m.list('jump-conn', '/');
      assert.ok(listed.entries.some((e) => e.name === 'through-jump.txt'));
      const content = await m.readFile('jump-conn', '/through-jump.txt');
      assert.match(content.content, /reached through jump/);

      // A local forward must work over the same jump-chain transport.
      const echo = await startEchoServer();
      try {
        const fwd = await m.addForward('jump-conn', {
          type: 'local', bindHost: '127.0.0.1', bindPort: 0,
          destHost: '127.0.0.1', destPort: echo.port,
        });
        assert.equal(fwd.status, 'active');
        const echoed = await tcpEcho(fwd.bindPort, 'through-jump-forward');
        assert.equal(echoed.toString(), 'through-jump-forward');
      } finally {
        echo.close();
      }
    } finally {
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports a two-hop ProxyJump chain', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    try {
      await m.connect(config({ jump: [hop(jump2Info), hop(jumpInfo)] }));
      const listed = await m.list('jump-conn', '/');
      assert.ok(listed.entries.some((e) => e.name === 'through-jump.txt'));
      const content = await m.readFile('jump-conn', '/through-jump.txt');
      assert.match(content.content, /reached through jump/);
    } finally {
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatic reconnect applies a ProxyJump chain added while offline', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', reconnect: { baseDelayMs: 20 } });
    try {
      const original = config({ jump: undefined });
      store.saveConnection(original);
      await m.connect('jump-conn');
      store.saveConnection(config({ jump: [hop(jumpInfo)] }));
      await waitFor(() => target.disconnectClient());
      await waitFor(() => m.status()[0].reconnect.state === 'waiting');
      await waitFor(() => m.status()[0].state === 'connected');
      assert.equal(m.require('jump-conn').session.config.jump.length, 1);
      assert.equal((await m.list('jump-conn', '/')).entries.some((e) => e.name === 'through-jump.txt'), true);
    } finally {
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the failing jump hop when its credentials are wrong', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    try {
      await assert.rejects(
        m.connect(config({ jump: [{ host: jumpInfo.host, port: jumpInfo.port, username: jumpInfo.username, authType: 'password', password: 'wrong' }] })),
        (e) => /跳板机 1/.test(e.friendly || e.message),
      );
    } finally {
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('connection configuration switching', () => {
  let a, b, aInfo, bInfo, aRoot, bRoot;

  before(async () => {
    aRoot = tmpRoot();
    bRoot = tmpRoot();
    fs.writeFileSync(path.join(aRoot, 'identity.txt'), 'server-a');
    fs.writeFileSync(path.join(bRoot, 'identity.txt'), 'server-b');
    a = new TestSshServer({ root: aRoot, password: 'password-a' });
    b = new TestSshServer({ root: bRoot, password: 'password-b' });
    aInfo = await a.start(0);
    bInfo = await b.start(0);
  });

  after(async () => {
    if (a) await a.stop();
    if (b) await b.stop();
    for (const dir of [aRoot, bRoot]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });

  const configA = () => ({ id: 'switch-conn', ...aInfo });
  const configB = () => ({ id: 'switch-conn', ...bInfo });

  it('updates configuration during a delayed ready, cancels A and connects B', async () => {
    const originalConnect = Client.prototype.connect;
    const originalEnd = Client.prototype.end;
    let calls = 0;
    let firstClient;
    let releaseReady;
    let firstEnded = false;
    Client.prototype.connect = function (opts) {
      calls++;
      if (calls === 1) {
        firstClient = this;
        const emit = this.emit;
        this.emit = function (event, ...args) {
          if (event === 'ready') {
            releaseReady = () => emit.call(this, event, ...args);
            return true;
          }
          return emit.call(this, event, ...args);
        };
      }
      return originalConnect.call(this, opts);
    };
    Client.prototype.end = function () {
      if (this === firstClient) firstEnded = true;
      return originalEnd.call(this);
    };
    const m = new RemoteManager({ hostKeyPolicy: 'accept' });
    const oldPromise = m.connect(configA());
    const oldResult = oldPromise.then(() => null, (e) => e);
    try {
      await waitFor(() => firstClient);
      await Promise.race([
        m.connect(configB()),
        new Promise((_, reject) => setTimeout(() => reject(new Error('config switch timed out')), 1500)),
      ]);
      const cancelled = await oldResult;
      assert.equal(cancelled.code, 'ECANCELLED');
      assert.equal(firstEnded, true);
      assert.notEqual(m.require('switch-conn').session._connectPromise, oldPromise);
      assert.equal(m.require('switch-conn').session.config.host, bInfo.host);
      assert.equal(m.require('switch-conn').config.host, bInfo.host);
      assert.equal((await m.readFile('switch-conn', '/identity.txt')).content, 'server-b');
      if (releaseReady) releaseReady();
      else firstClient.emit('ready');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(m.status()[0].state, 'connected');
      assert.equal(m.status()[0].host, bInfo.host);
      assert.equal((await m.readFile('switch-conn', '/identity.txt')).content, 'server-b');
    } finally {
      if (releaseReady) releaseReady();
      else if (firstClient) firstClient.emit('ready');
      await oldPromise.catch(() => {});
      await m.destroy();
      Client.prototype.connect = originalConnect;
      Client.prototype.end = originalEnd;
    }
  });

  it('switches an established connection from A to B and uses the new transport', async () => {
    const m = new RemoteManager({ hostKeyPolicy: 'accept' });
    try {
      await m.connect(configA());
      assert.equal((await m.readFile('switch-conn', '/identity.txt')).content, 'server-a');
      await m.connect(configB());
      await waitFor(() => a._client === null);
      assert.equal(m.status()[0].host, bInfo.host);
      assert.equal(m.require('switch-conn').session.config.host, bInfo.host);
      assert.equal(m.require('switch-conn').config.host, bInfo.host);
      assert.equal((await m.readFile('switch-conn', '/identity.txt')).content, 'server-b');
      assert.equal((await m.exec('switch-conn', 'echo switched')).stdout.trim(), 'switched');
    } finally {
      await m.destroy();
    }
  });

  it('restores local, dynamic and remote forwards on B with real traffic', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const echoServer = await startEchoServer();
    try {
      await m.connect(configA());
      const local = await m.addForward('switch-conn', { type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echoServer.port });
      const dynamic = await m.addForward('switch-conn', { type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0 });
      const remotePort = await unusedPort();
      const remote = await m.addForward('switch-conn', { type: 'remote', bindHost: '127.0.0.1', bindPort: remotePort,
        destHost: '127.0.0.1', destPort: echoServer.port });
      assert.ok([local, dynamic, remote].every((forward) => forward.status === 'active'));
      const entry = m.require('switch-conn');
      const oldServers = [entry.forwards.get(local.id).server, entry.forwards.get(dynamic.id).server];
      const clientA = entry.session.client;
      const originalForwardOutA = clientA.forwardOut.bind(clientA);
      let forwardOutsA = 0;
      clientA.forwardOut = (...args) => { forwardOutsA++; return originalForwardOutA(...args); };

      await m.connect(configB());
      await waitFor(() => {
        const current = m.listForwards('switch-conn');
        return current.length === 3 && current.every((forward) => forward.status === 'active');
      });
      const current = m.listForwards('switch-conn');
      assert.deepEqual(current.map((forward) => forward.id).sort(), [local.id, dynamic.id, remote.id].sort());
      assert.ok(oldServers.every((server) => !server.listening), 'old A listeners are closed before B traffic');
      const clientB = m.require('switch-conn').session.client;
      assert.notEqual(clientB, clientA);
      const originalForwardOutB = clientB.forwardOut.bind(clientB);
      let forwardOutsB = 0;
      clientB.forwardOut = (...args) => { forwardOutsB++; return originalForwardOutB(...args); };

      const localNow = current.find((forward) => forward.id === local.id);
      const dynamicNow = current.find((forward) => forward.id === dynamic.id);
      const remoteNow = current.find((forward) => forward.id === remote.id);
      assert.equal((await tcpEcho(localNow.bindPort, 'local-via-b')).toString(), 'local-via-b');
      const socks = await socks5(dynamicNow.bindPort, '127.0.0.1', echoServer.port);
      assert.ok((await echoOverSocket(socks, Buffer.from('dynamic-via-b'))).equals(Buffer.from('dynamic-via-b')));
      assert.ok((await b.simulateRemote(remoteNow.bindPort, Buffer.from('remote-via-b'), { timeoutMs: 1500 }))
        .equals(Buffer.from('remote-via-b')));
      assert.equal(forwardOutsA, 0, 'destroyed A transport is not used after the switch');
      assert.ok(forwardOutsB >= 2, 'local and dynamic traffic use B transport');
      assert.ok(b._remoteBindings.has(`127.0.0.1:${remotePort}`), 'remote listener is bound on B');
    } finally {
      await m.destroy();
      echoServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores forwards started during a stalled ProxyJump when the config switches before a target client exists', async () => {
    const dir = tmpRoot();
    const jumpRoot = tmpRoot();
    const jump = new TestSshServer({ root: jumpRoot });
    const jumpInfo = await jump.start(0);
    const store = new Store(dir);
    store.saveConnection({ id: 'switch-conn', ...configA(), restoreForwards: true });
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const echoServer = await startEchoServer();
    const originalConnect = Client.prototype.connect;
    const originalForwardOut = Client.prototype.forwardOut;
    let jumpClient;
    let connectingA;
    let connectingResult;
    const starts = [];
    let releaseChannel = null;
    let connectB;
    let invalidated;
    try {
      const remotePort = await unusedPort();
      store.setForwards('switch-conn', [
        { id: 'local', type: 'local', bindHost: '127.0.0.1', bindPort: 0,
          destHost: '127.0.0.1', destPort: echoServer.port },
        { id: 'dynamic', type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0 },
        { id: 'remote', type: 'remote', bindHost: '127.0.0.1', bindPort: remotePort,
          destHost: '127.0.0.1', destPort: echoServer.port },
      ]);
      Client.prototype.connect = function (opts) {
        if (opts.host === jumpInfo.host && opts.port === jumpInfo.port) jumpClient = this;
        return originalConnect.call(this, opts);
      };
      let markChannelStarted;
      const channelStarted = new Promise((resolve) => { markChannelStarted = resolve; });
      Client.prototype.forwardOut = function (...args) {
        if (this !== jumpClient) return originalForwardOut.apply(this, args);
        const callback = args.pop();
        return originalForwardOut.apply(this, [...args, (error, stream) => {
          releaseChannel = () => callback(error, stream);
          markChannelStarted();
        }]);
      };
      connectingA = m.connect({ ...configA(), jump: [{
        host: jumpInfo.host, port: jumpInfo.port, username: jumpInfo.username,
        authType: 'password', password: jumpInfo.password, readyTimeout: 10000,
      }] });
      connectingResult = connectingA.then(() => null, (error) => error);
      await channelStarted;
      const entry = m.require('switch-conn');
      assert.equal(entry.session.client, null, 'regression setup must have no target client');
      entry.session.once('transport-invalidated', (event) => { invalidated = event; });
      entry.forwards.load(store.listForwards('switch-conn'));
      for (const id of ['local', 'dynamic', 'remote']) starts.push(entry.forwards.restart(id));
      const result = await Promise.race([
        Promise.all(starts).then(() => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 100)),
      ]);
      assert.equal(result, 'blocked', 'forward starts remain queued behind the unresolved ProxyJump channel');
      assert.ok(['local', 'dynamic', 'remote'].every((id) => entry.forwards.get(id).status === 'starting'));

      connectB = m.connect(configB());
      const switchResult = await Promise.race([
        connectB.then(() => 'connected', (error) => error),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 1500)),
      ]);
      assert.notEqual(switchResult, 'blocked', 'B must become ready before A is released');
      if (switchResult instanceof Error) throw switchResult;
      assert.equal(invalidated && invalidated.client, null, 'null-client generation is invalidated synchronously');
      assert.ok(Number.isInteger(invalidated && invalidated.generation));
      assert.equal(invalidated && invalidated.reason, 'config');
      await waitFor(() => m.status()[0].state === 'connected');
      if (releaseChannel) { releaseChannel(); releaseChannel = null; }
      const cancelled = await connectingResult;
      assert.equal(cancelled.code, 'ECANCELLED');
      await waitFor(() => entry.forwards.list().every((forward) => forward.status === 'active'));

      const current = entry.forwards.list();
      const local = current.find((forward) => forward.id === 'local');
      const dynamic = current.find((forward) => forward.id === 'dynamic');
      const remote = current.find((forward) => forward.id === 'remote');
      assert.equal((await tcpEcho(local.bindPort, 'jump-local-via-b')).toString(), 'jump-local-via-b');
      const socks = await socks5(dynamic.bindPort, '127.0.0.1', echoServer.port);
      assert.ok((await echoOverSocket(socks, Buffer.from('jump-dynamic-via-b'))).equals(Buffer.from('jump-dynamic-via-b')));
      assert.ok((await b.simulateRemote(remote.bindPort, Buffer.from('jump-remote-via-b'), { timeoutMs: 1500 }))
        .equals(Buffer.from('jump-remote-via-b')));
      assert.ok(b._remoteBindings.has(`127.0.0.1:${remotePort}`));
    } finally {
      if (releaseChannel) { releaseChannel(); releaseChannel = null; }
      Client.prototype.connect = originalConnect;
      Client.prototype.forwardOut = originalForwardOut;
      if (connectingResult) await connectingResult;
      if (connectB) await connectB.catch(() => {});
      await Promise.allSettled(starts);
      await m.destroy();
      echoServer.close();
      await jump.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(jumpRoot, { recursive: true, force: true });
    }
  });

  it('isolates delayed SFTP callbacks across A to B and closes the stale channel', async () => {
    const m = new RemoteManager({ hostKeyPolicy: 'accept' });
    let releaseA = null;
    let releaseB = null;
    let staleSftpEnds = 0;
    let pendingA;
    let pendingB;
    try {
      await m.connect(configA());
      const session = m.require('switch-conn').session;
      const clientA = session.client;
      const originalSftpA = clientA.sftp.bind(clientA);
      clientA.sftp = (callback) => originalSftpA((error, sftp) => {
        const originalEnd = sftp.end.bind(sftp);
        sftp.end = (...args) => { staleSftpEnds++; return originalEnd(...args); };
        releaseA = () => callback(error, sftp);
      });
      pendingA = session.getSftp();
      const resultA = pendingA.then(() => null, (error) => error);
      await waitFor(() => releaseA);

      await m.connect(configB());
      const clientB = session.client;
      const originalSftpB = clientB.sftp.bind(clientB);
      clientB.sftp = (callback) => originalSftpB((error, sftp) => {
        releaseB = () => callback(error, sftp);
      });
      pendingB = session.getSftp();
      const resultB = pendingB.then((sftp) => sftp, (error) => error);
      const currentPromise = session._sftpPromise;
      await waitFor(() => releaseB);

      const finishA = releaseA;
      releaseA = null;
      finishA();
      const staleError = await resultA;
      assert.equal(staleError.code, 'ECANCELLED');
      assert.equal(session._sftpPromise, currentPromise, 'stale SFTP completion must not clear the B request');
      assert.ok(staleSftpEnds > 0, 'stale SFTP channel is explicitly closed');

      const finishB = releaseB;
      releaseB = null;
      finishB();
      const sftpB = await resultB;
      assert.ok(sftpB && typeof sftpB.readdir === 'function');
      assert.equal(session._sftp, sftpB);
      assert.equal((await m.readFile('switch-conn', '/identity.txt')).content, 'server-b');
    } finally {
      if (releaseA) releaseA();
      if (releaseB) releaseB();
      await Promise.allSettled([pendingA, pendingB].filter(Boolean));
      await m.destroy();
    }
  });
});

describe('forward persistence and restart restore', () => {
  let server, info, root;
  const CONN = 'persist-conn';

  before(async () => {
    root = tmpRoot();
    server = new TestSshServer({ root });
    info = await server.start(0);
  });
  after(async () => {
    if (server) await server.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const cfg = () => ({ id: CONN, host: info.host, port: info.port, username: info.username, password: info.password });

  it('persists forward definitions; stop keeps the record, remove deletes it', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      const saved = store.listForwards(CONN);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].id, fwd.id);
      assert.equal(saved[0].bindPort, 0); // requested (auto) port is what persists
      assert.equal(saved[0].destPort, echo.port);

      // stop: listener closed, record + persisted definition kept
      const stopped = await m.stopForward(CONN, fwd.id);
      assert.equal(stopped.status, 'stopped');
      assert.equal(store.listForwards(CONN).length, 1);
      assert.equal(m.listForwards(CONN).length, 1);

      // restart: same record id comes back active
      const again = await m.restartForward(CONN, fwd.id);
      assert.equal(again.status, 'active');
      assert.equal(store.listForwards(CONN).length, 1);

      // remove: the only operation that drops the record
      await m.removeForward(CONN, fwd.id);
      assert.equal(store.listForwards(CONN).length, 0);
      assert.equal(m.listForwards(CONN).length, 0);
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-adding the same endpoint does not duplicate the definition', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    const probe = net.createServer();
    try {
      await m.connect(cfg());
      await new Promise((r) => probe.listen(0, '127.0.0.1', r));
      const port = probe.address().port;
      await new Promise((r) => probe.close(r));
      const def = { type: 'local', bindHost: '127.0.0.1', bindPort: port, destHost: '127.0.0.1', destPort: echo.port };
      const first = await m.addForward(CONN, def);
      const second = await m.addForward(CONN, def);
      assert.equal(second.id, first.id);
      assert.equal(store.listForwards(CONN).length, 1);
      assert.equal(m.listForwards(CONN).length, 1);
    } finally {
      try { probe.close(); } catch {}
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an auto-assigned (port 0) forward re-requests a free port on restart', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 2, delayMs: 20 } });
    const echo = await startEchoServer();
    let blocker = null;
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, {
        type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port,
      });
      assert.equal(fwd.status, 'active');
      const firstPort = fwd.bindPort;

      await m.stopForward(CONN, fwd.id);
      // Occupy the port the OS handed out first: a restart that pinned the
      // resolved port would now fail instead of asking for a new one.
      blocker = net.createServer(() => {});
      await new Promise((r) => blocker.listen(firstPort, '127.0.0.1', r));

      const again = await m.restartForward(CONN, fwd.id);
      assert.equal(again.status, 'active');
      assert.notEqual(again.bindPort, firstPort);
      assert.equal(store.listForwards(CONN)[0].bindPort, 0); // persisted def stays "auto"
    } finally {
      if (blocker) { try { blocker.close(); } catch {} }
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries a failing forward 5 times, then marks it disconnected and stops retrying', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 5, delayMs: 20 } });
    const echo = await startEchoServer();
    const blocker = net.createServer(() => {});
    try {
      await m.connect(cfg());
      // Occupy a port so every bind attempt fails with EADDRINUSE.
      await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
      const busyPort = blocker.address().port;
      const started = Date.now();
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: busyPort, destHost: '127.0.0.1', destPort: echo.port });
      const elapsed = Date.now() - started;
      assert.equal(fwd.status, 'disconnected');
      assert.equal(fwd.attempts, 5);
      assert.equal(fwd.maxAttempts, 5);
      assert.equal(fwd.errorCode, 'EADDRINUSE');
      assert.ok(elapsed >= 4 * 20, 'must have waited between the 5 attempts');
      // No further automatic retries after giving up.
      await new Promise((r) => setTimeout(r, 150));
      const after = m.listForwards(CONN)[0];
      assert.equal(after.status, 'disconnected');
      assert.equal(after.attempts, 5);
      // The record and its definition survive for a manual restart.
      assert.equal(store.listForwards(CONN).length, 1);

      // Free the port and restart -> active again.
      await new Promise((r) => blocker.close(r));
      const restarted = await m.restartForward(CONN, fwd.id);
      assert.equal(restarted.status, 'active');
    } finally {
      try { blocker.close(); } catch {}
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closing the session keeps records and marks them disconnected', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      assert.equal(fwd.status, 'active');

      await m.disconnect(CONN);
      await new Promise((r) => setTimeout(r, 300));
      const closed = m.listForwards(CONN);
      assert.equal(closed.length, 1);
      assert.equal(closed[0].status, 'disconnected');
      assert.equal(store.listForwards(CONN).length, 1); // definition kept

      // Reconnect restores the record (same id) automatically.
      await m.connect(cfg());
      await new Promise((r) => setTimeout(r, 400));
      const restored = m.listForwards(CONN)[0];
      assert.equal(restored.status, 'active');
      assert.equal(store.listForwards(CONN).length, 1);
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores saved forwards on reconnect and the tunnel actually works', async () => {
    const dir = tmpRoot();
    const store1 = new Store(dir);
    const echo = await startEchoServer();
    let m1 = null, m2 = null;
    try {
      m1 = new RemoteManager({ store: store1, hostKeyPolicy: 'accept' });
      await m1.connect(cfg());
      await m1.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      assert.deepEqual(store1.getSetting('activeSessions', []), [CONN]);
      await m1.destroy(); // shutdown must NOT clear the resume snapshot
      m1 = null;

      // Simulate a process restart: fresh Store + manager reading the same disk.
      const store2 = new Store(dir);
      assert.deepEqual(store2.getSetting('activeSessions', []), [CONN]);
      assert.equal(store2.listForwards(CONN).length, 1);
      m2 = new RemoteManager({ store: store2, hostKeyPolicy: 'accept' });
      await m2.connect(cfg());
      await new Promise((r) => setTimeout(r, 500)); // restore runs in background
      const fwds = m2.listForwards(CONN);
      assert.equal(fwds.length, 1);
      assert.equal(fwds[0].status, 'active');
      const reply = await tcpEcho(fwds[0].bindPort, 'restored-tunnel');
      assert.equal(reply.toString(), 'restored-tunnel');
      // persisted id swapped to the new live forward
      assert.equal(store2.listForwards(CONN)[0].id, fwds[0].id);
    } finally {
      echo.close();
      if (m1) await m1.destroy();
      if (m2) await m2.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects restoreForwards=false', async () => {
    const dir = tmpRoot();
    const echo = await startEchoServer();
    let seed = null, m = null;
    try {
      // Seed one saved definition.
      seed = new RemoteManager({ store: new Store(dir), hostKeyPolicy: 'accept' });
      await seed.connect(cfg());
      await seed.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      await seed.destroy();
      seed = null;

      const store = new Store(dir);
      store.saveConnection(cfg());
      store.setRestoreForwards(CONN, false);
      m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
      await m.connect(cfg());
      await new Promise((r) => setTimeout(r, 250));
      // The definition is visible as a disconnected row, but no listener is
      // opened while auto-start is off.
      const loaded = m.listForwards(CONN);
      assert.equal(loaded.length, 1);
      assert.notEqual(loaded[0].status, 'active');
      assert.equal(store.listForwards(CONN).length, 1);
      // Manual start from the row works and opens the tunnel.
      const started = await m.restartForward(CONN, loaded[0].id);
      assert.equal(started.status, 'active');
    } finally {
      echo.close();
      if (seed) await seed.destroy();
      if (m) await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps saved forwards disconnected on reconnect when restoreForwards=false and allows manual start', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    try {
      store.saveConnection(cfg());
      store.setRestoreForwards(CONN, false);
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echo.port });
      assert.equal(fwd.status, 'active');

      await m.disconnect(CONN);
      await waitFor(() => m.listForwards(CONN)[0].status === 'disconnected');
      const forwards = m.require(CONN).forwards;
      let binds = 0;
      const original = forwards._bindLocal.bind(forwards);
      forwards._bindLocal = async (...args) => { binds++; return original(...args); };

      await m.connect(cfg());
      await new Promise((r) => setTimeout(r, 300));
      const restored = m.listForwards(CONN)[0];
      assert.equal(restored.status, 'disconnected');
      assert.equal(binds, 0, 'auto-start must not bind a saved forward while restoreForwards=false');
      assert.equal(store.listForwards(CONN).length, 1);

      const started = await m.restartForward(CONN, restored.id);
      assert.equal(started.status, 'active');
      assert.equal(binds, 1);
      assert.equal((await tcpEcho(started.bindPort, 'manual-after-no-restore')).toString(), 'manual-after-no-restore');
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-start is independent per connection and survives a profile edit', async () => {
    const dir = tmpRoot();
    const echo = await startEchoServer();
    const A = 'persist-a';
    const B = 'persist-b';
    const profile = (id) => ({ id, host: info.host, port: info.port, username: info.username, password: info.password, name: id });
    let seed = null, m = null;
    try {
      seed = new RemoteManager({ store: new Store(dir), hostKeyPolicy: 'accept' });
      seed.saveConnection(profile(A));
      seed.saveConnection(profile(B));
      await seed.connect(A);
      await seed.addForward(A, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      await seed.connect(B);
      await seed.addForward(B, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      seed.store.setSetting('restoreForwards', false);
      seed.store.setRestoreForwards(A, false);
      seed.store.setRestoreForwards(B, true);
      // Editing host details must not clear the switch.
      seed.saveConnection({ id: B, host: info.host, port: info.port, username: info.username, name: B });
      await seed.destroy();
      seed = null;

      const store = new Store(dir);
      assert.equal(store.restoreForwardsEnabled(A), false);
      assert.equal(store.restoreForwardsEnabled(B), true);
      assert.equal(store.restoreForwardsEnabled('never-set'), false);
      m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
      await m.connect(A);
      await m.connect(B);
      await new Promise((r) => setTimeout(r, 500));
      const a = m.listForwards(A);
      const b = m.listForwards(B);
      assert.equal(a.length, 1);
      assert.notEqual(a[0].status, 'active');
      assert.equal(b.length, 1);
      assert.equal(b[0].status, 'active');
    } finally {
      echo.close();
      if (seed) await seed.destroy();
      if (m) await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deleting a connection clears its saved forwards and resume entry', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      store.saveConnection(cfg());
      m.deleteConnection(CONN);
      assert.equal(store.listForwards(CONN).length, 0);
      assert.ok(!store.getSetting('activeSessions', []).includes(CONN));
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unexpected disconnect reconnects with backoff and restores the same tunnel', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    store.saveConnection(cfg());
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept',
      reconnect: { baseDelayMs: 20, maxDelayMs: 80 } });
    const echo = await startEchoServer();
    const events = [];
    m.on('reconnect', (e) => events.push(e));
    try {
      await m.connect(CONN);
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      assert.equal(fwd.status, 'active');
      assert.ok(server.disconnectClient());
      await waitFor(() => events.some((e) => e.state === 'waiting' && e.attempt === 1 && e.delayMs === 20));
      assert.ok(store.getSetting('activeSessions', []).includes(CONN), 'offline session remains resumable');
      await waitFor(() => events.some((e) => e.state === 'connected'));
      await waitFor(() => m.listForwards(CONN)[0].status === 'active');
      const restored = m.listForwards(CONN)[0];
      assert.equal(restored.id, fwd.id);
      const reply = await tcpEcho(restored.bindPort, 'after-reconnect');
      assert.equal(reply.toString(), 'after-reconnect');
      assert.equal(m.status()[0].reconnect.attempt, 0);
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bind retries cancelled by an SSH close never commit an active listener', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept',
      forwardRetry: { attempts: 3, delayMs: 50 } });
    const occupied = net.createServer();
    const echo = await startEchoServer();
    try {
      await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve));
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1',
        bindPort: occupied.address().port, destHost: '127.0.0.1', destPort: echo.port });
      assert.equal(fwd.status, 'disconnected');
      const restarting = m.restartForward(CONN, fwd.id);
      const pending = m.require(CONN).forwards.get(fwd.id);
      await waitFor(() => pending.attempts >= 1);
      m.require(CONN).session.emit('close', CONN, { reason: 'remote' });
      await restarting;
      await new Promise((r) => setTimeout(r, 160));
      assert.equal(pending.status, 'disconnected');
      assert.equal(pending.server, null);
      assert.equal(pending.nextRetryAt, null);
    } finally {
      occupied.close();
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a scheduled health recovery cannot undo a manual disconnect', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardHealth: {
      healthIntervalMs: 0, healthRetryDelayMs: 40, maxHealthAttempts: 3,
      probe: async () => { throw Object.assign(new Error('target unreachable'), { code: 'ECONNREFUSED' }); },
    } });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echo.port });
      await m.checkForwardHealth(CONN);
      const rec = m.require(CONN).forwards.get(fwd.id);
      assert.ok(rec.healthTimer);
      await m.disconnect(CONN);
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(m.status()[0].state, 'disconnected');
      assert.equal(rec.status, 'disconnected');
      assert.equal(rec.server, null);
      assert.equal(rec.healthTimer, null);
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('concurrent restarts share one bind and do not leak ephemeral listeners', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept',
      forwardRetry: { attempts: 1, delayMs: 0 } });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echo.port });
      const forwards = m.require(CONN).forwards;
      await forwards.stop(fwd.id);
      let binds = 0;
      const original = forwards._bindLocal.bind(forwards);
      forwards._bindLocal = async (...args) => { binds++; await new Promise((r) => setTimeout(r, 30)); return original(...args); };
      const calls = Array.from({ length: 5 }, () => forwards.restart(fwd.id));
      assert.ok(calls.every((p) => p === calls[0]), 'all callers receive the same in-flight operation');
      const results = await Promise.all(calls);
      assert.equal(binds, 1);
      assert.ok(results.every((r) => r.status === 'active'));
      assert.equal((await tcpEcho(results[0].bindPort, 'single-flight')).toString(), 'single-flight');
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatic restore and batch start share one ephemeral listener operation', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const echo = await startEchoServer();
    try {
      store.saveConnection(cfg());
      store.setRestoreForwards(CONN, false);
      store.setForwards(CONN, [{ id: 'restored-fwd', type: 'local', bindHost: '127.0.0.1', bindPort: 0,
        destHost: '127.0.0.1', destPort: echo.port }]);
      await m.connect(CONN);
      const entry = m.require(CONN);
      let binds = 0;
      const original = entry.forwards._bindLocal.bind(entry.forwards);
      entry.forwards._bindLocal = async (...args) => { binds++; await new Promise((r) => setTimeout(r, 30)); return original(...args); };
      store.setRestoreForwards(CONN, true);
      entry.forwards.load(store.listForwards(CONN));
      m._restoreForwards(CONN, entry);
      const batch = await m.batchForwards(CONN, { action: 'start', ids: ['restored-fwd'] });
      await waitFor(() => m.listForwards(CONN)[0].status === 'active');
      assert.equal(binds, 1);
      assert.equal(batch.succeeded, 1);
      assert.deepEqual(batch.failed, []);
      assert.equal((await tcpEcho(batch.forwards[0].bindPort, 'restore-batch')).toString(), 'restore-batch');
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconnect failures use exponential delays and manual disconnect suppresses retries', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    store.saveConnection(cfg());
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept',
      reconnect: { baseDelayMs: 20, maxDelayMs: 80, maxAttempts: 4 } });
    const events = [];
    m.on('reconnect', (e) => events.push(e));
    try {
      await m.connect(CONN);
      const goodPassword = server.password;
      server.password = 'deliberately-wrong';
      assert.ok(server.disconnectClient());
      await waitFor(() => events.filter((e) => e.state === 'waiting').length >= 3);
      assert.deepEqual(events.filter((e) => e.state === 'waiting').slice(0, 3).map((e) => e.delayMs), [20, 40, 80]);
      assert.equal(events.filter((e) => e.state === 'waiting')[0].lastError, null);
      assert.ok(events.filter((e) => e.state === 'waiting')[1].lastError);
      await m.disconnect(CONN);
      const count = events.length;
      server.password = goodPassword;
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(events.length, count, 'no retry after explicit disconnect');
      assert.equal(m.status()[0].reconnect.state, 'stopped');
      assert.ok(!store.getSetting('activeSessions', []).includes(CONN));
      await m.connect(CONN);
      assert.equal(m.status()[0].state, 'connected');
    } finally {
      server.password = info.password;
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('destroy cancels a pending reconnect', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    store.saveConnection(cfg());
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', reconnect: { baseDelayMs: 5000, maxAttempts: 2 } });
    try {
      await m.connect(CONN);
      assert.ok(server.disconnectClient());
      await waitFor(() => m.status()[0].reconnect.state === 'waiting');
      await m.destroy();
      const snapshot = store.getSetting('activeSessions', []);
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(store.getSetting('activeSessions', []), snapshot);
      assert.equal(m.status().length, 0);
    } finally {
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatic reconnect applies offline password, host and port edits from the store', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const replacementRoot = path.join(dir, 'replacement');
    fs.mkdirSync(replacementRoot);
    const replacement = new TestSshServer({ root: replacementRoot, password: 'new-password' });
    const replacementInfo = await replacement.start(0);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', reconnect: { baseDelayMs: 20 } });
    try {
      const original = cfg();
      store.saveConnection(original);
      await m.connect(CONN);
      store.saveConnection({ ...original, host: replacementInfo.host, port: replacementInfo.port, password: replacementInfo.password });
      await waitFor(() => server.disconnectClient());
      await waitFor(() => m.status()[0].reconnect.state === 'waiting');
      await waitFor(() => m.status()[0].state === 'connected');
      const entry = m.require(CONN);
      assert.equal(entry.config.password, replacementInfo.password);
      assert.equal(entry.session.config.host, replacementInfo.host);
      assert.equal(entry.session.config.port, replacementInfo.port);
      assert.equal(entry.session.config.password, replacementInfo.password);
      assert.equal((await m.exec(CONN, 'echo latest-config')).stdout.trim(), 'latest-config');
    } finally {
      await m.destroy();
      await replacement.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('health checks degrade and recover a tunnel without consuming bind retries', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    let healthy = false;
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardHealth: {
      healthIntervalMs: 0, healthRetryDelayMs: 20, maxHealthAttempts: 3,
      probe: async () => { if (!healthy) throw Object.assign(new Error('target unreachable'), { code: 'ECONNREFUSED' }); },
    } });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      const degraded = await m.checkForwardHealth(CONN);
      assert.equal(degraded[0].status, 'error');
      assert.equal(degraded[0].healthy, false);
      assert.equal(degraded[0].healthFailures, 1);
      assert.equal(degraded[0].attempts, 0, 'health failure is not a bind attempt');
      assert.ok(degraded[0].nextRetryAt > Date.now());
      assert.equal(degraded[0].errorCode, 'ECONNREFUSED');
      healthy = true;
      await waitFor(() => m.listForwards(CONN)[0].status === 'active');
      const recovered = await m.checkForwardHealth(CONN);
      assert.equal(recovered[0].healthy, true);
      assert.equal(recovered[0].healthFailures, 0);
      assert.ok(recovered[0].lastCheckedAt >= fwd.createdAt);
      const reply = await tcpEcho(recovered[0].bindPort, 'after-health-recovery');
      assert.equal(reply.toString(), 'after-health-recovery');
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('real health probe detects a stopped local listener and honors its recovery budget', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardHealth: {
      healthIntervalMs: 0, healthTimeoutMs: 300, maxHealthAttempts: 1,
    } });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const fwd = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      const listener = m.require(CONN).forwards.get(fwd.id).server;
      await new Promise((resolve) => listener.close(resolve));
      const failed = await m.checkForwardHealth(CONN);
      assert.equal(failed[0].status, 'disconnected');
      assert.equal(failed[0].healthy, false);
      assert.equal(failed[0].healthFailures, 1);
      assert.equal(failed[0].nextRetryAt, null);
      assert.ok(failed[0].lastErrorAt);
      assert.ok(failed[0].errorCode);
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persist tunnel groups and supports group/selected batch start and stop', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept' });
    const echo = await startEchoServer();
    try {
      await m.connect(cfg());
      const a = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port, group: ' web ' });
      const b = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port, group: 'web' });
      const c = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      assert.equal(a.group, 'web');
      assert.equal(c.group, '');
      assert.equal(store.listForwards(CONN).find((f) => f.id === a.id).group, 'web');
      const moved = m.setForwardGroup(CONN, c.id, 'tools');
      assert.equal(moved.group, 'tools');
      assert.equal(store.listForwards(CONN).find((f) => f.id === c.id).group, 'tools');
      const stopped = await m.batchForwards(CONN, { action: 'stop', group: 'web' });
      assert.equal(stopped.requested, 2);
      assert.equal(stopped.succeeded, 2);
      assert.ok(stopped.forwards.filter((f) => f.group === 'web').every((f) => f.status === 'stopped'));
      assert.equal(stopped.forwards.find((f) => f.id === c.id).status, 'active');
      const started = await m.batchForwards(CONN, { action: 'start', ids: [a.id] });
      assert.equal(started.succeeded, 1);
      assert.equal(started.forwards.find((f) => f.id === a.id).status, 'active');
      assert.equal(started.forwards.find((f) => f.id === b.id).status, 'stopped');
      await assert.rejects(() => m.batchForwards(CONN, { action: 'delete', group: 'web' }), { code: 'EINVAL' });
    } finally {
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batch start reports partial and total failures instead of counting resolved promises', async () => {
    const dir = tmpRoot();
    const store = new Store(dir);
    const m = new RemoteManager({ store, hostKeyPolicy: 'accept', forwardRetry: { attempts: 1, delayMs: 0 } });
    const occupied = [net.createServer(), net.createServer()];
    const echo = await startEchoServer();
    try {
      await new Promise((resolve) => occupied[0].listen(0, '127.0.0.1', resolve));
      await new Promise((resolve) => occupied[1].listen(0, '127.0.0.1', resolve));
      await m.connect(cfg());
      const badA = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1',
        bindPort: occupied[0].address().port, destHost: '127.0.0.1', destPort: echo.port });
      const good = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1',
        bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      const badB = await m.addForward(CONN, { type: 'local', bindHost: '127.0.0.1',
        bindPort: occupied[1].address().port, destHost: '127.0.0.1', destPort: echo.port });
      await m.stopForward(CONN, good.id);
      const partial = await m.batchForwards(CONN, { action: 'start', ids: [badA.id, good.id] });
      assert.equal(partial.succeeded, 1);
      assert.equal(partial.failed.length, 1);
      assert.equal(partial.failed[0].id, badA.id);
      assert.equal(partial.failed[0].code, 'EADDRINUSE');
      assert.ok(partial.failed[0].message);
      assert.equal(partial.forwards.find((f) => f.id === good.id).status, 'active');
      const all = await m.batchForwards(CONN, { action: 'start', ids: [badA.id, badB.id] });
      assert.equal(all.succeeded, 0);
      assert.deepEqual(all.failed.map((f) => f.id).sort(), [badA.id, badB.id].sort());
      assert.ok(all.failed.every((f) => f.code === 'EADDRINUSE' && f.message));
      assert.ok(all.forwards.filter((f) => [badA.id, badB.id].includes(f.id)).every((f) => f.status === 'disconnected'));
    } finally {
      for (const s of occupied) s.close();
      echo.close();
      await m.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restart restore works with encrypted credentials (real cipher round-trip)', async () => {
    const dir = tmpRoot();
    const cipher = {
      encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
      decrypt: (s) => Buffer.from(s, 'base64').toString('utf8'),
    };
    const echo = await startEchoServer();
    let m2 = null;
    try {
      const store1 = new Store(dir, { cipher });
      store1.saveConnection(cfg()); // persist WITH encrypted password
      const m1 = new RemoteManager({ store: store1, hostKeyPolicy: 'accept' });
      await m1.connect(CONN);
      await m1.addForward(CONN, { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echo.port });
      await m1.destroy();

      // Fresh process semantics: new Store reads encrypted secret from disk.
      const store2 = new Store(dir, { cipher });
      m2 = new RemoteManager({ store: store2, hostKeyPolicy: 'accept' });
      await m2.connect(CONN); // must decrypt the persisted password to auth
      await new Promise((r) => setTimeout(r, 400));
      const fwds = m2.listForwards(CONN);
      assert.equal(fwds.length, 1);
      assert.equal(fwds[0].status, 'active');
      const reply = await tcpEcho(fwds[0].bindPort, 'encrypted-restore');
      assert.equal(reply.toString(), 'encrypted-restore');
    } finally {
      echo.close();
      if (m2) await m2.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
