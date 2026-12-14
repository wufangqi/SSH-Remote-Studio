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
    // `runtimes.models` for codex runs the fixed `codex debug models` command.
    // The fixture answers one small deterministic catalog so the Rust tests can
    // assert the "listed" audit completion and the `hostId` resolution without
    // a real CLI.
    if (cmd === 'codex debug models') {
      try {
        stream.write(`${JSON.stringify({
          models: [
            { slug: 'gpt-5', display_name: 'GPT-5', visibility: 'list' },
            { slug: 'gpt-5-mini', display_name: 'GPT-5 Mini', visibility: 'list' },
          ],
        })}\n`);
      } catch {}
      return exit(0);
    }
    // M2-2b1 `task.run --detach` starts the uploaded runner with this exact
    // shape, and the pid line carries the `srs-pid=` marker the bridge parses.
    // The fixture has no POSIX shell, so it only answers the start contract: a
    // marked runner pid on stdout and exit 0. The upload itself is real (the
    // test reads command.sh/run.sh below the SFTP root), and `run.sh` is
    // exercised by its own Rust unit test.
    const detachedLaunch =
      /^cd '([^']+)' && \{ nohup sh \.\/run\.sh >\/dev\/null 2>&1 <\/dev\/null & echo srs-pid=\$!; \}$/.exec(cmd);
    if (detachedLaunch) {
      try { stream.write('srs-pid=4242\n'); } catch {}
      return exit(0);
    }
    // M2-2b2 reconcile checks a runner pid with `kill -0 <pid>`. The fixture is
    // its own pid space: 4242 (the pid its start reported) is alive, 4243 is a
    // runner that died without a verdict, so both reconcile paths are reachable.
    const pidProbe = /^kill -0 (\d+)$/.exec(cmd);
    if (pidProbe) {
      return exit(Number(pidProbe[1]) === 4243 ? 1 : 0);
    }
    // M2-2b2 `task.logs` reads a detached runner's log with this exact shape
    // (`tail -c <bytes> '<path>'`). The fixture serves the real uploaded tree,
    // so the answer is the last bytes of the file inside the SFTP root.
    const tailRead = /^tail -c (\d+) (.+)$/.exec(cmd);
    if (tailRead) {
      const parsed = singleQuoted(tailRead[2]);
      if (parsed && parsed[1].trim() === '') {
        const [virtual] = parsed;
        const count = Number(tailRead[1]);
        let fsPath;
        try {
          fsPath = server._toFs(virtual);
        } catch {
          try { stream.stderr.write('log path escapes the fixture root\n'); } catch {}
          return exit(1);
        }
        if (!Number.isSafeInteger(count) || count < 0) return exit(1);
        return fs.readFile(fsPath, (error, data) => {
          if (error) {
            try { stream.stderr.write(`${error.message}\n`); } catch {}
            return exit(1);
          }
          const tail = data.subarray(Math.max(0, data.length - count));
          try { stream.write(tail); } catch {}
          exit(0);
        });
      }
    }
    // M2-2c `task.logs --follow` of a detached runner reads the bytes after an
    // offset with this exact shape (`tail -c +<n> '<path>' | head -c <m>`). The
    // answer is the file's bytes from that 1-based offset, bounded by the head
    // budget, so the fixture proves the follower's offsets really advance.
    const followRead = /^tail -c \+(\d+) (.+) \| head -c (\d+)$/.exec(cmd);
    if (followRead) {
      const parsed = singleQuoted(followRead[2]);
      if (parsed && parsed[1].trim() === '') {
        const [virtual] = parsed;
        const first = Number(followRead[1]);
        const budget = Number(followRead[3]);
        let fsPath;
        try {
          fsPath = server._toFs(virtual);
        } catch {
          try { stream.stderr.write('log path escapes the fixture root\n'); } catch {}
          return exit(1);
        }
        if (!Number.isSafeInteger(first) || first < 1) return exit(1);
        if (!Number.isSafeInteger(budget) || budget < 0) return exit(1);
        return fs.readFile(fsPath, (error, data) => {
          if (error) {
            try { stream.stderr.write(`${error.message}\n`); } catch {}
            return exit(1);
          }
          const from = first - 1;
          const slice = data.subarray(from, from + budget);
          try { stream.write(slice); } catch {}
          exit(0);
        });
      }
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
        let command = rest.trim().replace(/^;\s*/, '');
        // A cwd wraps the user command as `cd '<dir>' && { <command>\n}`. The
        // directory must exist, which is how the default session directory
        // proves it was created before the task started.
        if (command.startsWith('cd ')) {
          const parsedCwd = singleQuoted(command.slice(3));
          const group = parsedCwd && /^&&\s*\{\s*([\s\S]*?)\s*\}$/.exec(parsedCwd[1].trim());
          if (!group) return exit(1);
          try {
            if (!fs.statSync(server._toFs(parsedCwd[0])).isDirectory()) return exit(1);
          } catch {
            return exit(1);
          }
          command = group[1];
        }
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