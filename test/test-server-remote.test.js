'use strict';
// Fixture-level coverage for real remote (-R) forwarding in test/test-server.js.
// A genuine ssh2 Client registers forwardIn() and a real TCP peer connects to
// the listener the fixture opened, so the whole path
// listener -> forwarded-tcpip -> client 'tcp connection' -> dest socket is
// exercised. Not part of `npm test`; run with
//   node --test test/test-server-remote.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Client } = require('ssh2');
const { TestSshServer, startEchoServer } = require('./test-server');

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'srs-remote-fixture-'));
}

function connectClient(info) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    const onReady = () => {
      client.removeListener('error', onError);
      client.on('error', () => {});
      resolve(client);
    };
    const onError = (error) => {
      client.removeListener('ready', onReady);
      reject(error);
    };
    client.once('ready', onReady);
    client.once('error', onError);
    client.connect({
      host: info.host,
      port: info.port,
      username: info.username,
      password: info.password,
      hostVerifier: () => true,
      readyTimeout: 5000,
    });
  });
}

// Mirrors what the app does for -R: accept the forwarded channel and connect it
// to the real destination.
function attachRemoteEcho(client, echoPort) {
  client.on('tcp connection', (info, accept) => {
    const stream = accept();
    const socket = net.connect(echoPort, '127.0.0.1', () => { socket.pipe(stream).pipe(socket); });
    socket.on('error', () => stream.destroy());
    stream.on('error', () => socket.destroy());
  });
}

function forwardIn(client, bindAddr, bindPort) {
  return new Promise((resolve, reject) => {
    client.forwardIn(bindAddr, bindPort, (error, port) => (error ? reject(error) : resolve(port)));
  });
}

function unforwardIn(client, bindAddr, bindPort) {
  return new Promise((resolve, reject) => {
    client.unforwardIn(bindAddr, bindPort, (error) => (error ? reject(error) : resolve()));
  });
}

function roundtrip(port, payload, { host = '127.0.0.1', timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const socket = net.connect(port, host);
    const chunks = [];
    let received = 0;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('remote roundtrip timeout'));
    }, timeoutMs);
    socket.once('connect', () => socket.write(target));
    socket.on('data', (data) => {
      chunks.push(data);
      received += data.length;
      if (received >= target.length) {
        clearTimeout(timer);
        socket.destroy();
        resolve(Buffer.concat(chunks));
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function listenOn(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, host, () => resolve({
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition was never met');
}

async function startFixture(options = {}) {
  const root = tmpRoot();
  const server = new TestSshServer({ root, ...options });
  const info = await server.start(0);
  return { root, server, info };
}

async function dispose(fixture, echo, client) {
  if (client) {
    try { client.end(); } catch {}
    try { client.destroy(); } catch {}
  }
  if (echo) echo.close();
  await fixture.server.stop();
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

test('real -R forwards a TCP peer through forwarded-tcpip with a server-assigned port', { timeout: 15000 }, async () => {
  const fixture = await startFixture();
  const echo = await startEchoServer();
  const client = await connectClient(fixture.info);
  attachRemoteEcho(client, echo.port);
  try {
    const port = await forwardIn(client, '127.0.0.1', 0);
    assert.ok(Number.isInteger(port) && port > 0, 'a bindPort=0 request must report the assigned port');
    const state = fixture.server.remoteState();
    assert.equal(state.length, 1);
    assert.equal(state[0].port, port);
    assert.equal(state[0].requestedPort, 0);
    assert.equal(state[0].listening, true);
    assert.equal(state[0].owners, 1);
    assert.equal((await roundtrip(port, Buffer.from('remote-e2e'))).toString(), 'remote-e2e');
    const owners = fixture.server._remoteBindings.get(`127.0.0.1:${port}`);
    assert.equal(owners.size, 1);
    assert.ok(owners.has(fixture.server._client), 'the fixture binds the keyed port to the server-side client');
  } finally {
    await dispose(fixture, echo, client);
  }
});

test('real -R honours an explicit port, wildcard address and legacy simulateRemote', { timeout: 15000 }, async () => {
  const fixture = await startFixture();
  const echo = await startEchoServer();
  const client = await connectClient(fixture.info);
  attachRemoteEcho(client, echo.port);
  const probe = await listenOn(0);
  const fixedPort = probe.port;
  await probe.close();
  try {
    assert.equal(await forwardIn(client, '127.0.0.1', fixedPort), fixedPort);
    assert.equal((await roundtrip(fixedPort, Buffer.from('fixed-port'))).toString(), 'fixed-port');
    // Legacy helper keeps working next to the real listener.
    assert.equal((await fixture.server.simulateRemote(fixedPort, Buffer.from('simulated'))).toString(), 'simulated');

    // A wildcard request is served on loopback but echoed back verbatim so the
    // client's forwardIn() registration still matches.
    const wildcardPort = await forwardIn(client, '0.0.0.0', 0);
    assert.equal((await roundtrip(wildcardPort, Buffer.from('wildcard'))).toString(), 'wildcard');
    assert.ok(fixture.server.remoteState().some((entry) => entry.bindAddr === '0.0.0.0' && entry.port === wildcardPort));
  } finally {
    await dispose(fixture, echo, client);
  }
});

test('cancel-tcpip-forward closes the listener and releases the port', { timeout: 15000 }, async () => {
  const fixture = await startFixture();
  const echo = await startEchoServer();
  const client = await connectClient(fixture.info);
  attachRemoteEcho(client, echo.port);
  try {
    const port = await forwardIn(client, '127.0.0.1', 0);
    assert.equal((await roundtrip(port, Buffer.from('before-cancel'))).toString(), 'before-cancel');
    await unforwardIn(client, '127.0.0.1', port);
    assert.deepEqual(fixture.server.remoteState(), []);
    const probe = await listenOn(port);
    await probe.close();
  } finally {
    await dispose(fixture, echo, client);
  }
});

test('duplicate binds reject under the strict policy and share under allow', { timeout: 20000 }, async () => {
  const strict = await startFixture({ remoteBindPolicy: 'reject' });
  const strictClient = await connectClient(strict.info);
  try {
    const port = await forwardIn(strictClient, '127.0.0.1', 0);
    await assert.rejects(() => forwardIn(strictClient, '127.0.0.1', port), /Unable to bind/);
    assert.equal(strict.server.remoteState().length, 1);
    await unforwardIn(strictClient, '127.0.0.1', port);
    assert.deepEqual(strict.server.remoteState(), []);
  } finally {
    await dispose(strict, null, strictClient);
  }

  const lenient = await startFixture({ remoteBindPolicy: 'allow' });
  const echo = await startEchoServer();
  const lenientClient = await connectClient(lenient.info);
  attachRemoteEcho(lenientClient, echo.port);
  try {
    const port = await forwardIn(lenientClient, '127.0.0.1', 0);
    assert.equal(await forwardIn(lenientClient, '127.0.0.1', port), port);
    assert.equal((await roundtrip(port, Buffer.from('shared'))).toString(), 'shared');
    assert.equal(lenient.server.remoteState()[0].owners, 1);
    lenient.server.setRemoteBindPolicy('reject');
    await assert.rejects(() => forwardIn(lenientClient, '127.0.0.1', port), /Unable to bind/);
  } finally {
    await dispose(lenient, echo, lenientClient);
  }
});

test('an externally occupied port is rejected', { timeout: 15000 }, async () => {
  const fixture = await startFixture();
  const client = await connectClient(fixture.info);
  const occupied = await listenOn(0);
  try {
    await assert.rejects(() => forwardIn(client, '127.0.0.1', occupied.port), /Unable to bind/);
    assert.deepEqual(fixture.server.remoteState(), []);
  } finally {
    await occupied.close();
    await dispose(fixture, null, client);
  }
});

test('stop() and client close release every remote listener', { timeout: 20000 }, async () => {
  const stopped = await startFixture();
  const stoppedClient = await connectClient(stopped.info);
  const stoppedPort = await forwardIn(stoppedClient, '127.0.0.1', 0);
  await stopped.server.stop();
  const afterStop = await listenOn(stoppedPort);
  await afterStop.close();
  fs.rmSync(stopped.root, { recursive: true, force: true });

  const dropped = await startFixture();
  const droppedClient = await connectClient(dropped.info);
  const droppedPort = await forwardIn(droppedClient, '127.0.0.1', 0);
  droppedClient.end();
  droppedClient.destroy();
  await waitFor(() => dropped.server._remoteBindings.size === 0);
  const afterClose = await listenOn(droppedPort);
  await afterClose.close();
  await dispose(dropped, null, null);
});