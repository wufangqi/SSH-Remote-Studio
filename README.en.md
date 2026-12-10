# ⚡ SSH Remote Studio

[简体中文](README.md) | **English**

**An SSH workspace, not just a tunnel manager**: manage SSH connections, `-L/-R/-D` port forwarding, interactive terminals, remote files and Markdown preview in one desktop app, and move files between hosts through a persistent **Transfer Station**—without installing any agent on the remote side.

Cross-platform desktop app (**Windows first; macOS / Linux beta**). Built on **Tauri 2** (Rust backend + WebView2 / WKWebView / WebKitGTK frontend), with native HTML/CSS/JS (no bundler) and a locally bundled `xterm.js`. The local terminal uses Windows ConPTY, so **Windows 10 1809 or newer is required** (older systems receive a clear error when opening a local terminal).

> **Current release (0.5.2)**: [`tauri-v0.5.2` unsigned prerelease](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.5.2) (local-first startup, terminal paste, Unicode paths and preview performance; the previous release is [`tauri-v0.5.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.5.1)). Electron v0.3.1 is discontinued and kept only as a historical release (see [History and migration](#history-and-migration)).

## Download

| Platform | Artifact |
|---|---|
| Windows | `SSH.Remote.Studio_0.5.2_x64-setup.exe` (NSIS installer) |
| macOS | `SSH.Remote.Studio_0.5.2_aarch64.dmg`, `.app.zip` (unsigned beta) |
| Linux | `SSH.Remote.Studio_0.5.2_amd64.AppImage`, `.deb`, `.rpm` (unsigned beta) |

All artifacts and `SHA256SUMS` are available on the [tauri-v0.5.2 release](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.5.2). Unsigned macOS builds are subject to Gatekeeper; Windows builds are not code-signed yet.

## Who it is for

**Good fit**

- Developers, backend engineers, DBAs and SREs who repeatedly access internal databases, admin consoles or message queues.
- Teams maintaining configuration and troubleshooting on restricted servers where VS Code Server or any agent cannot be installed.
- Users managing multiple tunnels and SSH sessions who also need to move files between hosts A/B/C.

**Not a good fit**

- Heavy IDE-style development: the built-in editor is intentionally lightweight and does not replace VS Code.
- Real-time cloud sync, team collaboration or cloud-drive use cases: the Transfer Station is manual store-and-forward, not a sync drive.

**Compared with common tools**

- Versus VS Code Remote-SSH: forwarding, SSH sessions and multi-host file movement are first-class; no server-side component is required.
- Versus Termius / MobaXterm: also provides interactive terminals, but focuses on `-L/-R/-D`, connection management and a persistent file transfer station.
- Versus a plain SFTP client: files can enter a local persistent station first and then be sent to any connected host, with batch selection, drag-and-drop and conflict decisions.

## Core capabilities

- **SSH management**: connections, jump hosts, credentials and host keys in one place, with `~/.ssh/config` import and restart recovery.
- **Port forwarding**: local `-L`, remote `-R` and dynamic SOCKS5 `-D`, with status, traffic, batch start/stop and persisted definitions.
- **Transfer Station**: remote/local → local cache → any remote host; batch drag-and-drop, skip-by-default conflicts, rollback-safe overwrite.
- **Markdown preview**: safe subset, tables, code blocks, Mermaid and local/remote image preview.
- **AI agent tasks (optional)**: a local agent bridge (`srs` CLI, `srs-mcp` stdio MCP, `srsd` headless), optional remote adapters `pi` / `codex` / a custom command, `read-only` / `ask` policy with an approval queue and audit log, and an Agents page with cancel and log follow. The base SSH workspace needs **no remote component**; the optional adapters require `codex` / `pi` or a custom command on the target host.

## Features

### SSH connection management

- Save and manage multiple hosts, jump hosts and forwarding definitions; connection state, active sessions and terminal counts are visible.
- Authentication: password, private-key file, pasted private key, passphrase and SSH Agent; RSA uses `rsa-sha2-*`.
- **ProxyJump**: up to 4 hops; each hop has independent password/key/Agent authentication, while the whole chain shares one host-key policy.
- `~/.ssh/config` import: Host / HostName / User / Port / IdentityFile / ProxyJump / LocalForward / RemoteForward / DynamicForward; `Include` / `Match` are not expanded yet.
- The host key is pinned on first connection; later changes are rejected. There is no in-app reset—clear the pinned entry in the OS credential store if needed.
- Credentials live in the OS credential store (Windows Credential Manager + DPAPI overflow, macOS Keychain, Linux Secret Service); configuration is written atomically and saved credentials are never sent back to the renderer in plaintext.
- Restarting the app restores saved active sessions and reconnects. **Network drops are not automatically retried or reconnected**; reconnect manually or restart the app.
- Strict CSP, no remote content and no Node integration. Custom SSH commands still carry full SSH authority; the renderer security boundary relies on the CSP.

### Port forwarding

- **Local `-L`**: local `127.0.0.1:<port>` → the remote sshd dials the target service over SSH.
- **Remote `-R`**: the remote sshd listens on `bind_host` → the local machine dials the target over the reverse SSH channel.
- **Dynamic `-D`**: local SOCKS5 proxy through SSH; TCP CONNECT only, no authentication, with a warning for non-loopback listeners.
- Live status, connection count, up/down traffic and rate; port `0` allocates an ephemeral port.
- Groups and batch start/stop; stopping keeps the definition (state “disconnected”), deleting removes it.
- “Start forwarding automatically” is saved per connection; disabling it keeps the definition but leaves it stopped until started manually.
- Forwarding definitions persist with the connection and are restored after an app restart or manual reconnect. Network drops are not auto-reconnected; a 1-second poll detects loss and cleans up sessions, terminals and listeners.

### Transfer Station

- **Sources**: remote files, or local files (local tree / OS drag-and-drop / file picker).
- **Destinations**: any connected remote host directory; local is a source only in the MVP, not a destination.
- **Batch**: checkboxes, Ctrl/Cmd multi-select and Shift ranges; dragging an unselected row moves one item, dragging a selected row moves the group.
- **Fetch**: remote/local → persistent local cache with real progress; cancel, retry after failure/interruption, and recovery after restart.
- **Send**: drag a station card onto a remote folder row or the current directory; successful items are retained and show a destination badge.
- **Conflicts**: same-name targets default to **Skip**; choose overwrite, rename, or apply to the rest of the batch. Directory targets cannot be overwritten; overwrite is never the default.
- **Safe overwrite**: upload to a temp file, rename the existing target to a backup, then replace it; roll back on failure and delete the backup on success.
- **Cache and clearing**: an independent, configurable local directory, a default 10 GiB hard quota, no automatic deletion, and manual clear.
- **Plaintext warning**: cached content is **not encrypted**; a first-use notice is shown. Avoid keeping sensitive files for long periods.
- **Degraded startup**: if the station directory is unavailable, fall back to the app data directory; if that also fails, start in a degraded state and allow recovery from Settings before adding/sending.
- **Files only**: no recursive folders in phase 1; source directories and symlinks are rejected.

### Markdown preview and remote files

- Lazy directory tree, path jump, create file/folder, open and edit text (Ctrl+S), upload/download, rename and recursive delete; binary and oversized files are protected.
- Save checks the remote mtime and asks before overwriting; deleting a symlink removes the link only.
- **Markdown preview**: safe subset with raw HTML escaped; tables, code blocks and ` ```mermaid ` diagrams; switch back to editing with one click.
- **Images**: local Markdown can read local `C:/...` images; remote Markdown only loads remote relative images via SFTP (20 MiB limit) and never reads local files; external `http(s)` images are subject to CSP restrictions.
- **Terminal directory follow**: when enabled, a terminal `cd` syncs the file page directory when switching back; off by default.
- **Terminal path jump**: Ctrl/Cmd-click a file/directory path in terminal output to open it or switch directories; the remote path is validated on click.
- The built-in editor is lightweight and not a VS Code replacement.

### Terminals

- Up to **8** SSH PTYs + persistent shells per connected host; tabs support create/switch/close; the 9th is rejected by both the frontend and backend `validation`.
- Switching hosts shows that host’s terminal set with independent scrollback; disconnect clears all terminals; reconnect rebuilds the previous count and active position (content is cleared; zero terminals stay empty).
- Input, Ctrl+C, `vim`/`top` and resize; each tab has its own window size.
- If the server rejects PTY/shell, a clear error and Reopen are shown; EOF/CHANNEL_CLOSE is sent so remote channels do not leak.
- Output uses a Tauri Channel with raw bytes; Rust coalesces through a bounded queue and does not split UTF-8; control events distinguish `started` / `exit` / `closed` / `error`.
- A separate local terminal uses Windows ConPTY / Unix `$SHELL` and shares the local workspace with the file page.

### AI agent tasks (srs / srsd / srs-mcp)

- **Local bridge**: the app exposes a token-protected IPC on the loopback interface (`agent/endpoint.json` plus a token file, `127.0.0.1` only). Three entry points share it: the `srs` CLI, `srs-mcp` (a stdio MCP server) and `srsd` (headless resident daemon). The base SSH workspace and local file features do not depend on them.
- **Task API**: `task.run` / `task.status` / `task.logs` / `task.cancel` / `task.retry` and `agent.run`; the CLI maps them to `srs task ...` and `srs agent run ...`, MCP to the `srs_task_run` / `srs_agent_run` tool set.
- **Remote adapters (optional)**: `agent.run` invokes `pi`, `codex` or a `--custom-command` on the target host; the prompt is uploaded over SFTP and the remote side reads `SRS_AGENT_PROMPT_FILE`. This requires codex/pi or a usable command on the target—it is not a local model bundled with the app.
- **Prompts are never persisted**: a prompt only travels in the request and in memory; task records keep no prompt text (an agent task keeps only the command template/path), so an agent task can only be re-run with `srs agent run` after re-entering the prompt.
- **Policy, approval and audit**: `agent-policy.json` supports `read-only` (refuses `ssh exec` / forwarding / task writes) and `ask` (host/command/network rules first, then the request parks in the approval queue until a human answers, 300 s default timeout); every decision is appended to `logs/agent-audit.jsonl`. Approval guards against mistakes and leaves a trail; it is not a security sandbox.
- **Cancel and retry**: `task.cancel` closes the task's SSH channel and marks the record cancelled (`read-only` refuses it, `ask` never parks it); `task.retry` on an ordinary task creates a new task whose record carries `retryOf` pointing at the original, which is left unchanged, and the retry re-applies the host/command rules, `ask` approval and audit trail.
- **Logs**: `task.logs` is a one-shot snapshot by default (exit 0 whether the task succeeded or failed); only `srs task logs --follow` keeps streaming and then returns the task's own exit status (124 timeout / 130 cancelled). The MCP `srs_task_logs` call always stays a snapshot.
- **Agents page**: task list and detail, cancel and log follow; after a reload it restores the task selected by id (no prompt is stored). The manual dispatch form is gone — tasks are started by the `srs` CLI / `srs-mcp`.
- **MCP configuration**: while the Agent service is running, Settings can copy the `srs-mcp` `mcpServers` snippet (with `--allow-exec` and `SRS_DATA_DIR`) for an MCP-capable client; calls still obey `agent-policy.json`. **A missing policy file defaults to `allow` with no host/command limits** — configure `read-only` / `ask` or an allowlist before exposing it to an MCP client. On a Linux AppImage the sidecar is copied to `bin/` under the app data directory first, so the snippet never points at a temporary mount that disappears on exit.
- **Agent Skills**: `skills/` holds the Agent Skills shipped with the code (currently `srs`); `node scripts/sync-skills.mjs` copies the canonical files into the local `.qoder/skills/`, which stays untracked.

### UI and personalization

- Four themes, Chinese/English UI, mini window, draggable connection/file/transfer panel widths, persisted layout and a Windows autostart toggle.
- The Transfer Station panel stays resident across terminal/file/port-forwarding tabs and connections; narrow windows switch it to a right-side drawer.
- The status bar shows connection state, forwarding traffic and session count.

## Architecture and layout

```
tauri/
  src-tauri/        # Rust backend: auth/host keys, ProxyJump, terminals, SFTP, forwarding, transfer station, persistence
    src/transfer/   # TransferManager, cache/index, fetch/send queues, conflict plans
    src/agent/      # Agent bridge: loopback endpoint/token, task registry, policy/approval/audit, pi/codex/custom adapters, srsd
    src/bin/        # ssh-remote-studio (app), srs (CLI), srs-mcp (stdio MCP), srsd (headless)
  src/              # Native HTML/CSS/JS frontend (xterm.js bundled locally)
    transfer.js     # Transfer Station panel/events/conflicts/settings
    transfer-drag.js# Pointer-based internal drag + OS file drop
    agents.js       # Agents page: task list/detail, cancel and log follow (tasks come from the CLI/MCP)
    approvals.js    # Approval bar: approve/deny the pending queue
  test/             # Renderer/contract tests + in-process SSH/SFTP/PTY fixtures
  smoke-server.js   # Real SSH fixture launcher (smoke and startup acceptance)
  accept-startup.cjs / accept-installed-startup.cjs
  build.cjs / build-mac.cjs / build-linux.cjs
  scripts/vendor/   # 7z and license for NSIS payload verification
  evidence/         # Local acceptance evidence (gitignored, not distributed)
.github/workflows/tauri.yml   # Cross-platform verification, packaging and prerelease
```

The repository root contains only the Tauri app, README, LICENSE and CI; the root no longer has an npm package or Electron source.

## Development and testing

```bash
npm --prefix tauri ci                    # Install Tauri CLI/API and ssh2 test deps only
npm --prefix tauri run contract:check    # Contract snapshot check
npm --prefix tauri run test:contract     # 4 contract tests
npm --prefix tauri run test:renderer     # 399 renderer tests (Agents/approvals/Transfer Station, file preview, Markdown and Mermaid)
npm --prefix tauri test                  # 399 renderer + 4 contract (403 total) + 362 Rust tests (1 ignored)
npm --prefix tauri run smoke             # Real SSH/SFTP/PTY smoke (76 checks as of v0.5.0; use the run output on this branch)
npm --prefix tauri run smoke:transfer    # Transfer station fetch/send/conflict/cancel/disconnect/clear (12 checks as of v0.5.0)
# Real local PTY smoke (ignored by default; run manually before Windows releases):
cargo test --manifest-path tauri/src-tauri/Cargo.toml --lib smoke_local_pty_roundtrip -- --ignored
```

> CI runs only on `tauri-v*` release tags or manual dispatch. For everyday PRs, run the commands above locally (Windows / Ubuntu / macOS). The release workflow re-runs the full verification, packaging and install-launch smoke on all three platforms.

Tests use an in-process SSH server (`tauri/test/test-server.js`); no external SSH host is required. Rust tests need the MSVC toolchain on Windows.

**Medium Integrity staging (when the main workspace is blocked by D8050 / Low ACL):**

```bash
npm --prefix tauri run prepare:medium
# Creates a staging workspace containing only tauri/ (no node_modules/target/evidence),
# reusing tauri/node_modules via a junction/directory symlink. Then run
# cargo test / cargo run / node accept-startup.cjs inside the staging workspace.
```

## Build

```bash
npm --prefix tauri run build:win    # Windows: release + NSIS, 7z verifies payload == canonical EXE
npm --prefix tauri run build:mac    # Native macOS: app + dmg (--no-sign) and .app.zip
npm --prefix tauri run build:linux  # Native Linux: AppImage / deb / rpm
```

Tauri CLI and 7z are resolved from `tauri/`; artifacts are under `tauri/src-tauri/target/<triple>/release/`. macOS/Linux artifacts are unsigned beta.

## Acceptance

```bash
# Run from tauri/ (npm --prefix tauri run ... also works)
npm --prefix tauri run accept:startup -- --exe <EXE absolute path> \
  --config src-tauri/tauri.conf.json --evidence <evidence dir>
npm --prefix tauri run accept:installed -- --installer <setup.exe absolute path> \
  --accept-script accept-startup.cjs --config src-tauri/tauri.conf.json \
  --expected-exe-sha256 <canonical EXE sha256> --evidence <evidence dir>
```

`accept:startup` and `accept:installed` target Windows x64: the data root must be a **not-yet-existing** `startup-data` next to the EXE; acceptance cleans it up afterwards. `accept:installed` installs/uninstalls in an isolated directory and restores existing registry entries and shortcuts. macOS/Linux currently have no equivalent install acceptance script or manual record.

## Data directories and platforms

- **Windows**: the data directory is `startup-data` next to the EXE (portable and acceptance-friendly); credentials use Credential Manager, and oversized private keys use a DPAPI-encrypted overflow. The Transfer Station defaults to `transfer-station` under that data directory.
- **macOS / Linux**: `tauri.macos.conf.json` / `tauri.linux.conf.json` use the standard `com.sshremotestudio.tauri` locations under `$CONFIG/$DATA/$LOCALDATA/$CACHE`; credentials use Keychain / Secret Service, and oversized non-Windows keys use AES-256-GCM overflow.
- Unix data directories are `0700`, config files `0600`; configuration uses temp-file + rename atomic writes.

## Verification status (Windows x64)

**Current evidence (0.5.2, 2026-12-08)**

| Check | Result |
|---|---|
| Contract tests | 4/4 |
| Renderer unit tests | 399/399 (Agents/approvals/Transfer Station, image and PDF preview, JSON-CSV-hex read-only views, Markdown reading mode and code highlight, Mermaid zoom); `node --test tauri/test/*.test.js` totals 403/403 (including 4 contract tests) |
| Rust tests | lib 362 passed + 1 ignored (the ignored one is the real PTY smoke); bridge host tests 8; srsd tests 8 |
| CI (0.5.2 release) | run `48043865427`: verify (all platforms) / package (all platforms) / create prerelease / merge SHA256SUMS all succeeded |
| 0.5.2 install (Windows) | 2026-12-08: silent install succeeded; installed EXE matches the NSIS payload hash (`96f02a72…`); shortcuts and launch verified |
| Tri-platform install and acceptance (0.5.1) | 2026-12-07: all three machines uninstalled the old build and installed 0.5.1; version and SHA256 checks matched, and launch plus sidecar report 0.5.1 on each. Windows additionally verified retry / log follow / Agents UI (M1b-7) |
| 0.5.2 macOS / Linux upgrade | Pending: test machines (10.100.9.167 / 10.100.9.60) were unreachable on 2026-12-08 |

**Historical evidence (v0.5.0 release cycle, kept for reference and not the current branch)**

| Check | Result |
|---|---|
| Transfer Station smoke | 12/12 (fetch SHA, send bytes, conflicts, cancel, disconnect, clear) |
| Real SSH/SFTP/PTY smoke | 76/76, `status: pass` |
| Real WebView2 startup acceptance | 108/108, `exceptions`/console errors/`cdpErrors` all 0 |
| Transfer Station focused acceptance | Main flow 60/60; degraded startup 16/16; hardening regression 41/42 (only failure was a harness picking the wrong job; focused rerun 2/2) |
| Build | release + NSIS; 7z payload verification passed; `tauri-v0.5.0` CI verify/package succeeded on all three platforms |

> Evidence lives under `tauri/evidence/` (gitignored; regenerate with the commands above). macOS/Linux are built by CI and pass dmg-mount / deb-install launch smoke, but have not completed the equivalent manual Windows UI acceptance and should not be described as feature-equivalent.

## Milestones

| Milestone | Status |
|---|---|
| B0 production baseline / contract / NSIS / startup acceptance channel | Done (Windows) |
| B1 auth, host keys, platform credential storage | Done (Windows) |
| B2 exec / full SFTP / ProxyJump | Done (Windows) |
| B3 local `-L` / remote `-R` / dynamic `-D` and forwarding recovery | Done (Windows) |
| B4 persistence, connections and restart recovery | Done (Windows) |
| B5 workspace UI, themes/bilingual/mini/Markdown | Done (Windows) |
| Transfer Station (remote/local → cache → any remote) | Done (Windows), `tauri-v0.5.0` prerelease |
| AI-native M0–M1b-7 (`srs`/`srs-mcp`/`srsd`, policy/approval/audit, Agents page, cancel/retry, live log follow) | Done, merged into `main` (`48fe0f5`) |
| AI-native release gate 0.5.1 | Released: `tauri-v0.5.1` prerelease (2026-12-07) |
| File-preview and terminal experience release gate 0.5.2 | Released: `tauri-v0.5.2` prerelease (2026-12-08; six assets plus merged `SHA256SUMS` verified) |
| B6 macOS/Linux adaptation, signing and release gate | Beta / partial (CI native builds pass dmg/deb install-launch smoke; unsigned; no equivalent manual Windows UI acceptance) |

Multi-tab terminals (8 per host, reconnect rebuild, rejection handling and zero-tab semantics) were merged and released as `tauri-v0.4.0` prerelease. The multi-host Transfer Station was merged and released as `tauri-v0.5.0` prerelease; AI-native M0–M1b-7 is merged but not yet released on its own, and 0.5.1 is its first prerelease.

## Known limitations

- Terminals require the server to allow PTY/shell; restricted sshd (ForceCommand, no PTY) can only show backend rejection errors. Real Linux `vim/top`, CJK/IME and physical keyboard input still need manual verification.
- Local files: Windows virtual paths are `/C:/...`; UNC and `\\?\` device paths are rejected, and paths longer than 260 characters are unsupported. Non-UTF-8 filenames may not round-trip losslessly; macOS/Linux local terminal directory follow (OSC 7) is not implemented.
- SFTP file page: upload has progress but no cancel UI; exiting does not actively clean leftover remote `.part` files (normal disconnect/failure does); overwrite rename is not atomic; recursive delete over 50,000 entries or 64 levels returns `ETREELIMIT` and may have partially deleted; download always goes to the local download directory (no native “Save As”).
- Transfer Station: cached content is stored **in plaintext** in the configured local directory, with no encryption or automatic expiry. Clearing active work waits up to 5 seconds; a blocked remote read can return `EBUSY`. Same-batch duplicate target names and remote changes after a plan can still conflict; rename suggestions are based on the plan snapshot. Plans and jobs live in memory only, so long sessions with many sends accumulate; two instances sharing one station directory have no lock. Normal failure/cancel cleans temp files, but a crash or power loss can leave hidden `.srs-part-*` / `.srs-bak-*` files on the remote (the latter is the pre-overwrite target backup).
- Markdown: raw HTML is escaped; external `http(s)` images are subject to CSP restrictions and may not load; remote Markdown never reads local files, while local Markdown can read `C:/...` images; each image is limited to 20 MiB.
- AI agent tasks: the local bridge listens on loopback only (`127.0.0.1` plus a token file); there is no remote or multi-user access path, and it serves only the SSH connections already open in this app.
- AI agent tasks: prompts are never persisted—records hold only the id, command template and log—so an agent task cannot be replayed and must be re-run with `srs agent run` after re-entering the prompt; MCP task logs stay snapshot-only.
- AI agent tasks: human approval guards against accidental writes and leaves an audit trail but is **not a security boundary**: the queue is plain local files and the decision label is not verified; an MCP/agent caller cannot approve its own request.
- AI agent tasks: remote adapters depend on `codex` / `pi` or a custom command already present on the target; the policy gates only the dispatch, and what the remote agent then does on that host is outside the app's policy.
- No single-instance lock; launching two instances may overwrite configuration or compete for listening ports. The Windows installer auto-launches the app after install, so close the old instance manually before upgrading or reinstalling instead of relying on single-instance protection.
- Upgrading does not stop a running older `srsd`: on Linux/macOS, if the previous version's resident process is still alive, the new app adopts its old bridge (observed while accepting 0.5.1). Stop the old `srsd` manually; on Windows, stop `srsd.exe` before upgrading.
- ProxyJump: up to 4 hops; no ProxyCommand, SOCKS jump host or per-hop host-key policy; connection setup cannot be cancelled.
- `-D` is SOCKS5 TCP CONNECT only, with no UDP or authentication; there is no continuous health check, and forwarding recovery happens only after an app restart or manual reconnect.
- `~/.ssh/config` `Include` / `Match` are not expanded; imported jump-host password authentication has no edit UI.
- No automatic reconnect/retry. A network drop is detected by the 1-second poll, sessions are cleaned up, and recovery is manual (reconnect or restart).
- No in-app host-key reset; a changed key requires clearing the pinned entry in the OS credential store.
- Regular session events are still driven by polling and command return values; the Transfer Station uses a dedicated Channel. On restart Tauri may print a callback-id warning (a warning, not a renderer error).
- Unsigned macOS artifacts are subject to Gatekeeper; Windows is not code-signed. macOS/Linux Keychain/Secret Service have not been manually verified; autostart after logout/login has not been verified.
- Real external SSH, real external jump/Agent jump hosts and long-term stability have not been accepted.
- The main workspace may hit MSVC `D8050` / Low Integrity ACL; build and test in Medium staging.

## History and migration

Electron v0.3.1 is discontinued; its release page remains at [`v0.3.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/v0.3.1). Its source, build scripts, CI and root npm dependencies were removed from this repository; only the Tauri product line is maintained.

Tauri versions **do not automatically migrate** Electron connections, jump hosts, forwarding definitions or saved credentials; reconfigure after upgrading. A one-time migration tool would need to be evaluated as a separate feature.

## License

MIT (see [LICENSE](LICENSE)).