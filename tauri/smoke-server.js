'use strict';
// Isolated fixture launcher. The SSH/SFTP implementation remains the existing
// tauri/test/test-server.js; this wrapper only reports its ephemeral endpoints.
// A ProxyJump chain needs several independent SSH endpoints, so the fixture
// starts the target plus two hops, each with its own username, password and
// root (and therefore its own host/user keys).
const fs = require('node:fs');
const path = require('node:path');
const { TestSshServer, startEchoServer } = require('./test/test-server');

(async () => {
  const dataRoot = path.join(__dirname, 'src-tauri', 'target', 'smoke-data');
  fs.mkdirSync(dataRoot, { recursive: true });

  const startServer = async (label, username, password) => {
    const root = fs.mkdtempSync(path.join(dataRoot, `${label}-`));
    const server = new TestSshServer({ root, username, password });
    const info = await server.start(0);
    return { server, root, info };
  };

  const target = await startServer('root', 'tester', 'testpass');
  fs.writeFileSync(path.join(target.root, 'hello.txt'), 'hello from test server\n');
  // Transfer-station fixtures. Deterministic bytes make SHA256 evidence stable.
  const nineMiB = Buffer.alloc(9 * 1024 * 1024);
  for (let index = 0; index < nineMiB.length; index++) nineMiB[index] = index % 251;
  fs.writeFileSync(path.join(target.root, 'transfer-9m.bin'), nineMiB);
  const sixtyFourMiB = Buffer.alloc(64 * 1024 * 1024);
  for (let index = 0; index < sixtyFourMiB.length; index++) sixtyFourMiB[index] = (index * 7) % 253;
  fs.writeFileSync(path.join(target.root, 'transfer-64m.bin'), sixtyFourMiB);
  fs.writeFileSync(path.join(target.root, 'conflict.txt'), 'source conflict payload\n');
  fs.mkdirSync(path.join(target.root, 'target2'), { recursive: true });
  fs.writeFileSync(
    path.join(target.root, 'target2', 'conflict.txt'),
    'existing target payload\n',
  );
  const jumps = [];
  for (let index = 0; index < 2; index++) {
    const number = index + 1;
    jumps.push(await startServer(`jump${number}`, `jumpuser${number}`, `jumppass${number}`));
  }
  const echo = await startEchoServer();
  console.log(JSON.stringify({
    ...target.info,
    rsaUserPrivateKey: target.info.rsaUserPrivateKey,
    jumps: jumps.map((jump) => ({ ...jump.info, root: jump.root })),
    echoPort: echo.port,
    root: target.root,
  }));
  const stop = async () => {
    echo.close();
    await target.server.stop();
    for (const jump of jumps) await jump.server.stop();
    fs.rmSync(target.root, { recursive: true, force: true });
    for (const jump of jumps) fs.rmSync(jump.root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // Smoke-only control channel: letting the fixture end the authenticated
  // client exercises a transport that closes under the app (real EOF), which is
  // what the closed-session reaper must detect. `symlink <target> <link>`
  // creates a server-side link so the client can prove delete does not follow it.
  // `remotepolicy allow|reject` switches duplicate remote-bind behaviour and
  // `remote-state` prints one JSON line with the live remote bindings; both act
  // on the target endpoint, which is where -R listeners live.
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
        target.server.disconnectClient();
        continue;
      }
      if (line === 'remote-state') {
        process.stdout.write(`${JSON.stringify({
          type: 'remote-state',
          bindings: target.server.remoteState(),
        })}\n`);
        continue;
      }
      if (line === 'terminal-state') {
        process.stdout.write(`${JSON.stringify({
          type: 'terminal-state',
          terminal: target.server.terminalState(),
        })}\n`);
        continue;
      }
      const rejectPty = /^reject-pty\s+(on|off)$/.exec(line);
      if (rejectPty) {
        try {
          target.server.setRejectPty(rejectPty[1] === 'on');
        } catch (error) {
          console.error(`smoke reject-pty failed: ${error.message}`);
        }
        continue;
      }
      const openDelay = /^open-delay\s+(\d+)$/.exec(line);
      if (openDelay) {
        try {
          target.server.setSessionDelay(Number(openDelay[1]));
        } catch (error) {
          console.error(`smoke open-delay failed: ${error.message}`);
        }
        continue;
      }
      const ptyDelay = /^pty-delay\s+(\d+)$/.exec(line);
      if (ptyDelay) {
        try {
          target.server.setPtyDelay(Number(ptyDelay[1]));
        } catch (error) {
          console.error(`smoke pty-delay failed: ${error.message}`);
        }
        continue;
      }
      const policy = /^remotepolicy\s+(allow|reject)$/.exec(line);
      if (policy) {
        try {
          target.server.setRemoteBindPolicy(policy[1]);
        } catch (error) {
          console.error(`smoke remotepolicy failed: ${error.message}`);
        }
        continue;
      }
      const denyDirect = /^directdeny\s+(\d+)(?:\s+(allow|deny))?$/.exec(line);
      if (denyDirect) {
        try {
          target.server.setDirectTcpipDeny(Number(denyDirect[1]), denyDirect[2] !== 'allow');
        } catch (error) {
          console.error(`smoke directdeny failed: ${error.message}`);
        }
        continue;
      }
      const link = /^symlink\s+(\S+)\s+(\S+)$/.exec(line);
      if (link) {
        try {
          target.server.createSymlink(link[2], link[1]);
        } catch (error) {
          console.error(`smoke symlink failed: ${error.message}`);
        }
      }
    }
  });
})().catch((error) => { console.error(error); process.exit(1); });
