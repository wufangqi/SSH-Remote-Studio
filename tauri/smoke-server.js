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
  // what the closed-session reaper must detect. `symlink <target> <link>`
  // creates a server-side link so the client can prove delete does not follow it.
  process.stdin.setEncoding('utf8');
  let controlBuffer = '';
  process.stdin.on('data', (chunk) => {
    controlBuffer += String(chunk);
    let newline;
    while ((newline = controlBuffer.indexOf('\n')) >= 0) {
      const line = controlBuffer.slice(0, newline).trim();
      controlBuffer = controlBuffer.slice(newline + 1);
      if (!line) continue;
      if (line === 'disconnect') {
        ssh.disconnectClient();
        continue;
      }
      const link = /^symlink\s+(\S+)\s+(\S+)$/.exec(line);
      if (link) {
        try {
          ssh.createSymlink(link[2], link[1]);
        } catch (error) {
          console.error(`smoke symlink failed: ${error.message}`);
        }
      }
    }
  });
})().catch((error) => { console.error(error); process.exit(1); });
