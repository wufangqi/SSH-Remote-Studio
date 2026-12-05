'use strict';
// Minimal SSH + echo fixture for the Rust agent-bridge tests
// (src-tauri/src/agent). It reuses tauri/test/test-server.js — the same
// deterministic server the smoke suite runs — starts one target and one echo
// listener, prints a single JSON line and then stays alive until the parent
// closes stdin or terminates it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TestSshServer, startEchoServer } = require('./test-server');

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'srs-agent-fixture-'));
  const server = new TestSshServer({ root, username: 'tester', password: 'testpass' });
  const info = await server.start(0);
  const echo = await startEchoServer();

  // `touch-on-close <path>` holds its exec channel open and writes the file
  // when the client's EOF/close arrives, so the Rust tests can prove that
  // dropping the CLI really cancelled the remote command instead of leaving it
  // running. The stream must be flowing (`resume`) or it never emits `end`.
  const handleExec = server._handleExec.bind(server);
  server._handleExec = (stream, cmd) => {
    const marker = /^touch-on-close\s+(.+)$/.exec(cmd);
    if (marker) {
      stream.resume();
      let written = false;
      const writeMarker = () => {
        if (written) return;
        written = true;
        try { fs.writeFileSync(marker[1].trim(), 'closed'); } catch {}
      };
      stream.once('end', writeMarker);
      stream.once('close', writeMarker);
      return;
    }
    return handleExec(stream, cmd);
  };

  process.stdout.write(`${JSON.stringify({
    host: info.host,
    port: info.port,
    username: info.username,
    userPrivateKey: info.userPrivateKey,
    echoPort: echo.port,
    root,
  })}\n`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    echo.close();
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // The Rust test owns this process: when it drops stdin the fixture is gone.
  process.stdin.on('end', stop);
  process.stdin.on('close', stop);
  process.stdin.resume();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});