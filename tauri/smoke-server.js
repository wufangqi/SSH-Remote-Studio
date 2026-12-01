'use strict';
// Isolated fixture launcher. The SSH/SFTP implementation remains the existing
// root test/test-server.js; this wrapper only reports its ephemeral endpoints.
const fs = require('node:fs');
const path = require('node:path');
const { TestSshServer, startEchoServer } = require('../test/test-server');

(async () => {
  const dataRoot = path.join(__dirname, 'src-tauri', 'target', 'smoke-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(dataRoot, 'root-'));
  fs.writeFileSync(path.join(root, 'hello.txt'), 'hello from test server\n');
  const ssh = new TestSshServer({ root });
  const info = await ssh.start(0);
  const echo = await startEchoServer();
  console.log(JSON.stringify({
    ...info,
    rsaUserPrivateKey: info.rsaUserPrivateKey,
    echoPort: echo.port,
    root,
  }));
  const stop = async () => {
    echo.close();
    await ssh.stop();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // Smoke-only control channel: letting the fixture end the authenticated
  // client exercises a transport that closes under the app (real EOF), which is
  // what the closed-session reaper must detect.
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (String(chunk).includes('disconnect')) ssh.disconnectClient();
  });
})().catch((error) => { console.error(error); process.exit(1); });
