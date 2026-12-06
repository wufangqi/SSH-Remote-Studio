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
  //
  // M1b-5a `agent.run` needs three more deterministic answers: the adapter
  // prechecks (`command -v codex`/`command -v pi`, `codex login status`) and
  // the custom adapter's prompt read (`$SRS_AGENT_PROMPT_FILE`). `codex` is
  // present but logged out, `pi` is missing, so both error paths are reachable
  // without a real CLI. The prompt file really is read from the SFTP root, so
  // the Rust test proves the upload landed before the command ran.
  const singleQuoted = (text) => {
    if (!text.startsWith("'")) return null;
    let value = '';
    let i = 1;
    while (i < text.length) {
      if (text[i] === "'") {
        if (text[i + 1] === '\\' && text[i + 2] === "'" && text[i + 3] === "'") {
          value += "'";
          i += 4;
          continue;
        }
        return [value, text.slice(i + 1)];
      }
      value += text[i];
      i += 1;
    }
    return null;
  };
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

    const exit = (code) => {
      try { stream.exit(code); } catch {}
      try { stream.end(); } catch {}
    };
    if (cmd === "command -v 'codex'" || cmd === 'command -v codex') {
      try { stream.write('/usr/local/bin/codex\n'); } catch {}
      return exit(0);
    }
    if (cmd === "command -v 'pi'" || cmd === 'command -v pi') {
      return exit(1);
    }
    if (cmd === 'codex login status') {
      try { stream.stderr.write('not logged in\n'); } catch {}
      return exit(1);
    }
    const envMarker = 'SRS_AGENT_PROMPT_FILE=';
    const envAt = cmd.indexOf(envMarker);
    if (envAt !== -1) {
      const parsed = singleQuoted(cmd.slice(envAt + envMarker.length));
      if (parsed) {
        const [promptPath, rest] = parsed;
        // `agent.run` custom on POSIX writes `export SRS_AGENT_PROMPT_FILE='…';
        // <customCommand>`, so the assignment is not the only command. Accept
        // that shape and the bare assignment an older bridge could send.
        const command = rest.trim().replace(/^;\s*/, '');
        if (command.startsWith("sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'")) {
          let fsPath;
          try {
            fsPath = server._toFs(promptPath);
          } catch {
            try { stream.stderr.write('prompt path escapes the fixture root\n'); } catch {}
            return exit(1);
          }
          return fs.readFile(fsPath, (error, data) => {
            if (error) {
              try { stream.stderr.write(`${error.message}\n`); } catch {}
              return exit(1);
            }
            try { stream.write(data); } catch {}
            exit(0);
          });
        }
      }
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