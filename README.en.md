# ⚡ SSH Remote Studio

[简体中文](README.md) | **English**

**An SSH workspace, not just a tunnel manager**: manage SSH connections, `-L/-R/-D` port forwarding, interactive terminals, remote files and Markdown preview in one desktop app, and move files between hosts through a persistent **Transfer Station**—without installing any agent on the remote side.

Cross-platform desktop app (**Windows first; macOS / Linux beta**). Built on **Tauri 2** (Rust backend + WebView2 / WKWebView / WebKitGTK frontend), with native HTML/CSS/JS (no bundler) and a locally bundled `xterm.js`. The local terminal uses Windows ConPTY, so **Windows 10 1809 or newer is required** (older systems receive a clear error when opening a local terminal).

> **Current release (0.6.5)**: [`tauri-v0.6.5` unsigned prerelease](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.5) (terminal `@` task dispatch, result-first/collapsible task details, bare Pi model names, plus terminal-composer and shortcut fixes; the previous release is [`tauri-v0.6.1`](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.1)). Electron v0.3.1 is discontinued and kept only as a historical release (see [History and migration](#history-and-migration)).

## Download

| Platform | Artifact |
|---|---|
| Windows | `SSH.Remote.Studio_0.6.5_x64-setup.exe` (NSIS installer) |
| macOS | `SSH.Remote.Studio_0.6.5_aarch64.dmg`, `.app.zip` (unsigned beta) |
| Linux | `SSH.Remote.Studio_0.6.5_amd64.AppImage`, `.deb`, `.rpm` (unsigned beta) |

All artifacts and `SHA256SUMS` are available on the [tauri-v0.6.5 release](https://github.com/wufangqi/SSH-Remote-Studio/releases/tag/tauri-v0.6.5). Unsigned macOS builds are subject to Gatekeeper; Windows builds are not code-signed yet.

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
- **AI agent tasks (optional)**: a local agent bridge (`srs` CLI, `srs-mcp` stdio MCP, `srsd` headless), optional remote adapters `pi` / `codex` / `claude` / `cursor-agent` / `qoderclicn` / a custom command, `read-only` / `ask` policy with an approval queue and audit log. A task center on the right of the status bar tracks running/finished tasks and flags failures plus pending approvals; the Runtimes page detects the agent CLIs installed on each host (cached for 30 minutes and showing only installed CLIs), dispatches the built-in Codex/Pi and the detected Claude/Cursor/Qoder runtimes, and lists Gemini as detection-only; once a runtime is chosen the model field becomes a searchable dropdown that fetches that runtime's real model list (cached for 30 minutes, manual entry as fallback). Custom runtimes stay local and can dispatch straight from a runtime row (optionally following the terminal directory). A local dispatch can also pick delegate profiles for serial delegation, and the task center indents delegated child tasks with their parent/child details. The base SSH workspace needs **no remote component**; the optional adapters require the matching CLI, or a custom command, on the target host.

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
- **Terminal task composer**: the composer at the bottom of the terminal lets you type `@` or click the target entry to pick a `host@agent` from the dispatchable runtimes on the current host, write the task and send it (Enter sends, Shift+Enter inserts a newline). The request uses structured host/agent/prompt/cwd fields through the existing `agent_start`, policy and approval path and never writes or injects anything into the terminal; a successful dispatch opens the task detail, while a failure keeps the text and reports inline. The local host stays disabled until local dispatch is enabled in Settings, and a disconnected host disables the composer with an explanation.

### AI agent tasks (srs / srsd / srs-mcp)

- **Local bridge**: the app exposes a token-protected IPC on the loopback interface (`agent/endpoint.json` plus a token file, `127.0.0.1` only). Three entry points share it: the `srs` CLI, `srs-mcp` (a stdio MCP server) and `srsd` (headless resident daemon). The base SSH workspace and local file features do not depend on them.
- **Task API**: `task.run` / `task.list` / `task.status` / `task.logs` / `task.cancel` / `task.delete` / `task.retry`, `agent.run` and the read-only `runtimes.list` / `runtimes.models`; the CLI maps them to `srs task ...`, `srs agent run ...` and `srs runtimes ...` (including `srs runtimes models --host <id|name|local> --agent <codex|pi|cursor-agent|qoderclicn>`), and `srs profiles` reads the stored Agent Profiles locally. MCP maps them to the `srs_task_run` / `srs_agent_run` / `srs_runtimes_list` tool set plus the read-only `srs_profiles_list`; `srs_agent_run` accepts a `profileId`. `task.delete` removes only the local record and logs, never anything on the remote host.
- **Remote adapters (optional)**: `agent.run` invokes `pi`, `codex`, `claude`, `cursor-agent`, `qoderclicn` or a `--custom-command` on the target host; the prompt is uploaded over SFTP and the remote side reads `SRS_AGENT_PROMPT_FILE`. A blank working directory runs in the remote `~/.srs/sessions` (created 0700 on first dispatch), and the record keeps the absolute path that ran. This requires the matching CLI, or a usable command, on the target—it is not a local model bundled with the app; detection only proves the executable exists, while login state and model availability still come from the remote CLI.
- **Prompts are never persisted**: a prompt only travels in the request and in memory; task records keep no prompt text (an agent task keeps only the command template/path), so an agent task can only be re-run with `srs agent run` after re-entering the prompt.
- **Policy, approval and audit**: `agent-policy.json` supports `read-only` (refuses `ssh exec` / forwarding / task writes) and `ask` (host/command/network rules first, then the request parks in the approval queue until a human answers, 300 s default timeout); every decision is appended to `logs/agent-audit.jsonl`. Approval guards against mistakes and leaves a trail; it is not a security sandbox.
- **Cancel and retry**: `task.cancel` closes the task's SSH channel and marks the record cancelled (`read-only` refuses it, `ask` never parks it); `task.retry` on an ordinary task creates a new task whose record carries `retryOf` pointing at the original, which is left unchanged, and the retry re-applies the host/command rules, `ask` approval and audit trail.
- **Logs**: `task.logs` is a one-shot snapshot by default (exit 0 whether the task succeeded or failed); only `srs task logs --follow` keeps streaming and then returns the task's own exit status (124 timeout / 130 cancelled). A detached task can be followed too: the tail arrives first, then the bridge polls the remote `output.log` for new bytes until the remote runner writes its final state. The MCP `srs_task_logs` call always stays a snapshot.
- **Remote task retention**: each host keeps at most the **50 newest finished** detached task directories and no finished directory older than **7 days** (either limit triggers cleanup); the pass runs at bridge startup and on every new detached task, and a new-task pass runs in the background and removes at most 100 directories. A running task, a task whose `state` is missing or unreadable, and an unknown state are never removed. The startup pass covers only the hosts the sweep actually touches; other hosts wait for their next new task. The local task record survives cleanup, but its remote log is no longer readable.
- **Status-bar task center**: the right side of the status bar holds the task list and notification entries, polled once per second while the page is visible, with task detail, logs, cancel and delete. Failed / timed-out / errored / interrupted tasks and pending approvals raise a notification; successes stay quiet by default. Unread state is local only, and delete removes only the local record and logs (a running task must be cancelled first).
- **Result-first task detail**: the task drawer shows the final result first (the `result` event, then the last assistant message, then an error event or the task error), and a running task shows progress only rather than a fake result; it keeps "Copy result / error", "View log" and the existing cancel/delete actions. Process, full log and task info start collapsed, and the expanded state belongs to the task being viewed, resetting when another task is selected or reopened. The process view lists only key steps (tool calls, assistant messages, errors, final result, notices); reasoning / usage / raw stay hidden by default and can be unfolded under raw events.
- **Runtimes page (Agents)**: detects `codex` / `pi` / `claude` / `cursor-agent` / `qoderclicn` / `gemini` per host (cached for 30 minutes; an offline host shows its cache) and lists only the runtimes **installed** on that host. It dispatches the built-in Codex/Pi and the detected structured CLIs (Claude/Cursor/Qoder), and lists Gemini as detection-only; detection only proves the executable exists, while login state and model availability still come from the remote CLI. Custom runtimes live in `<data>/agent-runtimes.json`, and a runtime row or its properties panel opens a prefilled dispatch form. The management pages provide the "All agents / Recent / Runtimes / Tasks" sub-navigation; on narrow windows (≤980px) the properties panel collapses and tables scroll horizontally.
- **Real runtime model lists**: the read-only `runtimes.models` endpoint runs each runtime's single fixed listing command on the target host (Codex `codex debug models`; Pi / Cursor / Qoder `--list-models`) and parses `{id, label, provider?}`; 15 s timeout, 1 MiB output cap, output is parsed only and never echoed in errors. It is gated by the same `agent-policy.json` host rules and `localMode` as probing, and audited (command length and sha256 only). `claude`, `gemini` and custom runtimes cannot be listed automatically and fall back to manual entry; truncated custom model ids from Qoder are dropped with a "some models unavailable" hint. Profile editing, the dispatch dialog and the inline model column share a searchable dropdown (fixed portal that follows scrolling/resizing and clamps to the viewport), cached per host + runtime for 30 minutes with in-flight dedupe; failures show the concrete reason (plain text, clamped to 180 chars) and keep manual entry. Pi model names are saved and dispatched as the bare name without the provider prefix; legacy values normalize only on an exact match against the current model snapshot, and the save and dispatch boundaries apply the same normalization as a fallback.
- **Reusable Agent Profiles**: profiles live in `<data>/agent-profiles.json` and carry a name, agent, model, sandbox, shell, cwd, timeout, optional custom command and instructions. A profile is configuration, not a host binding: dispatch still targets a saved host, the page can use/edit/delete a profile, and explicit request fields win over its defaults. Its instructions are put in front of the prompt as a `<profile instructions: name>` block; the combined prompt keeps the 48 KiB bounds, while the prompt itself is still never persisted. The task record keeps the profile id, name and revision it ran with. A missing file is an empty list, an unreadable file is reported and never overwritten, and an unknown profile is refused before any SSH dial.
- **Follow the terminal directory**: the dispatch form has its own remembered switch (on by default) that reads the current terminal directory at submit time and refuses to dispatch while it is waiting/unsupported; it does not touch the Files page switch.
- **Local serial delegation (Squad-lite)**: the dispatch form shows "Delegates" only when the target host is this machine; it lists the other saved profiles (never the selected leader) as checkboxes, and a remote host neither shows the field nor sends a delegate list. While the leader runs it calls one member profile at a time via `srs task delegate`; delegation defaults to depth 1 (members cannot re-delegate) and `maxDelegationDepth` in `agent-policy.json` can raise it to 2. The task center indents delegated child tasks with a "Delegated" badge, and the detail drawer shows the parent/root task, delegation depth, delegates and a children summary (profile, status, exit code). Delegation is currently CLI/UI only and is not exposed as an `srs-mcp` tool.
- **MCP configuration**: while the Agent service is running, Settings can copy the `srs-mcp` `mcpServers` snippet (with `--allow-exec` and `SRS_DATA_DIR`) for an MCP-capable client; calls still obey `agent-policy.json`. **A missing policy file defaults to `allow` with no host/command limits** — configure `read-only` / `ask` or an allowlist before exposing it to an MCP client. On a Linux AppImage the sidecar is copied to `bin/` under the app data directory first, so the snippet never points at a temporary mount that disappears on exit.
- **Agent Skills**: `skills/` holds the Agent Skills shipped with the code (currently `srs`); `node scripts/sync-skills.mjs` copies the canonical files into the local `.qoder/skills/`, which stays untracked.

### UI and personalization

- Four themes, Chinese/English UI, mini window, draggable connection/file/transfer panel widths, persisted layout and a Windows autostart toggle.
- The Transfer Station panel stays resident across terminal/file/port-forwarding tabs and connections; narrow windows switch it to a right-side drawer.
- The status bar shows connection state, forwarding traffic and session count, with the task center and notification entry on the right.

## Architecture and layout

```
tauri/
  src-tauri/        # Rust backend: auth/host keys, ProxyJump, terminals, SFTP, forwarding, transfer station, persistence
    src/transfer/   # TransferManager, cache/index, fetch/send queues, conflict plans
    src/agent/      # Agent bridge: loopback endpoint/token, task registry, policy/approval/audit, runtime detection and pi/codex/claude/cursor-agent/qoderclicn/custom adapters, srsd
    src/bin/        # ssh-remote-studio (app), srs (CLI), srs-mcp (stdio MCP), srsd (headless)
  src/              # Native HTML/CSS/JS frontend (xterm.js bundled locally)
    transfer.js     # Transfer Station panel/events/conflicts/settings
    transfer-drag.js# Pointer-based internal drag + OS file drop
    task-center.js  # status-bar task center: task/notification popovers, drawer, delete and read state
    runtimes.js     # Agent/runtime management pages: sub-navigation, detection (installed only), model dropdown and cache, custom config and the dispatch form (terminal-directory follow)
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
npm --prefix tauri run test:renderer     # 520 renderer tests (task center/terminal dispatch/agent and runtime management/model dropdown and cache fallback/agent profiles/dispatch cwd follow/approvals/Transfer Station, file preview, Markdown and Mermaid)
npm --prefix tauri test                  # 520 renderer + 615 Rust tests (lib 599, host 8, srsd 8; 1 ignored; Linux full run, slightly fewer on Windows because of cfg(unix))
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

`accept:startup` and `accept:installed` target Windows x64: the data root must be a **not-yet-existing** `startup-data` next to the EXE; acceptance cleans it up afterwards. `accept:installed` installs/uninstalls in an isolated directory and restores existing registry entries and shortcuts. macOS/Linux still have no equivalent automated install acceptance script; their 0.6.0 / 0.6.1 / 0.6.5 install acceptance and the remote detached/retention records are described under "Current evidence" below.

## Data directories and platforms

- **Windows**: the data directory is `startup-data` next to the EXE (portable and acceptance-friendly); credentials use Credential Manager, and oversized private keys use a DPAPI-encrypted overflow. The Transfer Station defaults to `transfer-station` under that data directory.
- **macOS / Linux**: `tauri.macos.conf.json` / `tauri.linux.conf.json` use the standard `com.sshremotestudio.tauri` locations under `$CONFIG/$DATA/$LOCALDATA/$CACHE`; credentials use Keychain / Secret Service, and oversized non-Windows keys use AES-256-GCM overflow.
- Unix data directories are `0700`, config files `0600`; configuration uses temp-file + rename atomic writes.

## Verification status (all three platforms)

**Current evidence (0.6.5 release, 2026-12-18)**

| Check | Result |
|---|---|
| Contract tests | 4/4 |
| Renderer unit tests | 520/520 (new terminal `@` task dispatch, result-first/collapsible task detail, bare Pi model names, and regressions for composer/shortcut/UTF-8 fixes) |
| Rust tests | lib 599 passed + 1 ignored; bridge host 8 and srsd 8 passed, 615 in total |
| 0.6.5 release artifacts | Built natively on all three platforms by the `tauri-v0.6.5` tag CI job (run `50238285424` all green) and uploaded as a prerelease; all six assets plus the merged `SHA256SUMS` were downloaded and passed `sha256sum -c` (6/6 OK): `x64-setup.exe` `9c0b730734c2b0acc49e55b9048a476af43d406f5e3917eeb4bfda235c89fbb4`, `aarch64.dmg` `91f596b0202d037d2c2775853470c5f2db9f13e35e6a23dcbe04ff4242f30764`, `arm64.app.zip` `51e7edbd5578419475ebd67eaef3111d28b34621bfeadc72bb910962c2dca011`, `amd64.AppImage` `747106deb4e738a33da56f667891fffb5b39bf08e12a599e0d204a4efa56b033`, `amd64.deb` `6770d59e00eb256547910f76ecbdbccd8bf7a3d4f8b514c8fd616c45484e6ab5`, `x86_64.rpm` `1a689d3b9b2af01209c8a0a14319c6ea913dba64db6919524bd58fbeecae600d` |
| 0.6.5 tri-platform install acceptance (CI artifacts) | Completed 2026-12-18: all three machines uninstalled the old 0.6.1 build first, then installed 0.6.5 per-user without sudo. Windows: silent install after removing 0.6.1; uninstall registry `DisplayVersion` 0.6.5 with `InstallLocation` in the default per-user directory, EXE and `srs` / `srsd` / `srs-mcp` all report 0.6.5 (a host-held old `srs-mcp` process was stopped and replaced by the installer sidecar before re-verification), and shortcuts target the default install; installed-binary WebView2 CDP smoke passed (title, App object, four nav entries, terminal task composer visible). Linux: old 0.6.1 AppImage removed and symlink rebuilt, checksum matched, extracted sidecars all 0.6.5, xvfb launch stayed alive for 12 s (EXIT=124). macOS: old app replaced and `xattr -cr` applied; Info.plist 0.6.5, arm64 Mach-O, sidecars 0.6.5, process running |

**Historical evidence (0.6.1 release, 2026-12-14, kept for reference)**

| Check | Result |
|---|---|
| Contract tests | 4/4 |
| Renderer unit tests | 520/520 (terminal `@` dispatch and result-first/collapsible task detail, model dropdown auto-fetch, 30-minute cache, manual fallback, races and in-flight dedupe, inline portal menu scroll-follow and cold-open filtering, bare Pi model names and late-snapshot normalization, refreshed agent/runtime management pages, narrow layout and ARIA, unified wording) |
| Rust tests | lib 599 passed + 1 ignored (serial run; the ignored one is the real PTY smoke); bridge host 8 and srsd 8 passed in the same run, 615 in total |
| Model-list feature acceptance (local WebView2 CDP) | Real local listings: Codex 6, Pi 8, Cursor Agent 369 models (qoderclicn is not installed here; its parser is unit-tested only). Cold-open filtering (`deepseek` 2/2, `gpt-5` 18/18, no-match hint), inline portal menu horizontal/vertical scroll follow and viewport clamping, rAF coalescing (5 scrolls in one frame → 1 positioning pass), menu-internal scroll does not reposition, policy denial shows the concrete reason while the audit keeps only commandLen/sha256 (leak scan 0 hits), dispatched model passthrough and cache dedupe, and profile delete/rename paths all passed with zero console errors |
| 0.6.1 release artifacts | Built natively on all three platforms by the `tauri-v0.6.1` tag CI job and uploaded as a prerelease (run `49322150348`; the macOS package job succeeded on its 4th attempt after GitHub-hosted runner capacity failures). All six assets plus the merged `SHA256SUMS` were downloaded and passed `sha256sum -c` (6/6 OK): `x64-setup.exe` `b59d2c3ee230fd610dcf4f4727d4e8ea7436c5606e0e410a79bed740c2a331e4`, `aarch64.dmg` `049a7cd10fa5a463d5629772b67fe62cbde06f29ec6e7d9d177e4728a0187d33`, `arm64.app.zip` `11ee7c122e735734a28d052ddf5027383bc5053bd7a89cfd52f516fd753da61e`, `amd64.AppImage` `54669cb6161a70d42e16bcf2c58389c656b29aaa8db0fdf8a386d751414d4624`, `amd64.deb` `1c21ae4526bfca78aa8067618d48ba37c390de21faaaf513017cadc3a2f92adf`, `x86_64.rpm` `8a67531016a709fdb6945fe8d278389d644049a2f5e869100b837c141363be07` |
| 0.6.1 tri-platform install acceptance (CI artifacts) | Completed 2026-12-15: all three machines uninstalled 0.6.0 first, installed 0.6.1 per-user without sudo. Windows: uninstall registry `DisplayVersion`, EXE version and `srs` / `srsd` / `srs-mcp` all report 0.6.1; installed-binary WebView2 CDP smoke passed (agents page, four runtime sub-tabs, dispatch dialog model dropdown fetched 6 Codex models, zero console errors); installed sidecars with an isolated data directory listed real models: Codex 6, Pi 62, Cursor Agent 369 (`qoderclicn` not installed, returned `agent_not_installed` as expected). Linux: old 0.6.0 AppImage removed and symlinks rebuilt, sidecars 0.6.1, xvfb launch `EXIT=124`, installed sidecars listed Codex 6, Pi 14, Cursor Agent 369, Qoder 29. macOS: old app replaced and `xattr -cr` applied, Info.plist 0.6.1, arm64 Mach-O, sidecars 0.6.1, process running; installed sidecars listed Pi 7 (others not installed, returned `agent_not_installed` as expected) |

**Historical evidence (0.6.0 release, 2026-12-14, kept for reference)**

| Check | Result |
|---|---|
| Contract tests | 4/4 |
| Renderer unit tests | 469/469 (agent profiles, the local execution host, task-center delegated children, notifications and delete, runtime detection/custom/dispatch, terminal cwd follow, Needs-you inbox) |
| Rust tests | lib 571 passed + 1 ignored (serial run; the ignored one is the real PTY smoke); bridge host 8 and srsd 8 passed in the same run, 587 in total |
| 0.6.0 release artifacts | Built natively on all three platforms by the `tauri-v0.6.0` tag CI job (run 49264829948 all green) and uploaded as a prerelease; the six assets and the 618-byte merged `SHA256SUMS` were downloaded and verified with `sha256sum -c` (all OK); tri-platform install acceptance results are recorded in the release notes |
| Structured multi-CLI (real-device acceptance) | ZXdev detects five login-shell CLIs (Codex 0.162.1 / Pi 1.9.0 / Claude 2.1.296 / Cursor 2026.12.10 / Qoder 1.1.97); Mac has only Pi 1.8.0. Real structured tasks succeeded with events for ZXdev Pi/Claude/Qoder and Mac Pi; Cursor fails as expected on workspace trust and Codex is blocked by the remote not being logged in. UI probing, prefill, the event drawer and a UI-dispatched Pi task passed with zero console errors |
| 0.6.0 tri-platform install acceptance (CI artifacts) | All three machines uninstalled the old build first, then installed 0.6.0 per-user without sudo: Windows ran the old uninstaller and silently installed `x64-setup.exe` (registry and file version 0.6.0, all three sidecars 0.6.0) and passed the CDP UI delegation acceptance (parent/child succeeded, childSummary, indented child row and drawer fields, zero console errors); Linux removed the old 0.5.3 AppImage, installed to `~/Applications` with a `~/.local/bin` symlink, sidecars 0.6.0, xvfb launch alive for 15 s, packaged-binary delegation E2E 3/3 (12/4/8 checks); macOS replaced the old app in `~/Applications` with `xattr -cr`, Info.plist 0.6.0, arm64 binary, sidecars 0.6.0, process running, packaged-binary delegation E2E 3/3 (12/4/8 checks) |
| Real detached acceptance (ZXdev / MacminiM6) | Start, `status`, log snapshot, `--follow` (exit 130 on cancel), cancel, timeout and post-restart reconcile all passed; policy `read-only` refused writes, `ask` timed out after 12 s and wrote the audit line, and the approval queue plus Needs-you bar/Agents page were visible |
| Remote retention (7 days + 50 finished per host) | ZXdev start-triggered pass: 61 finished → 50 kept (11 oldest removed, 2 older than 7 days); app-startup sweep: 62 → 50 (12 removed). MacminiM6 start-triggered pass: 60 → 50 (10 removed). Stale `running` and stateless directories were always kept |
| 0.5.2 install (Windows) | 2026-12-08: silent install succeeded; installed EXE matches the NSIS payload hash (`96f02a72…`); shortcuts and launch verified |
| Tri-platform install and acceptance (0.5.1) | 2026-12-07: all three machines uninstalled the old build and installed 0.5.1; version and SHA256 checks matched, and launch plus sidecar report 0.5.1 on each. Windows additionally verified retry / log follow / Agents UI (M1b-7) |

**Historical evidence (v0.5.0 release cycle, kept for reference and not the current branch)**

| Check | Result |
|---|---|
| Transfer Station smoke | 12/12 (fetch SHA, send bytes, conflicts, cancel, disconnect, clear) |
| Real SSH/SFTP/PTY smoke | 76/76, `status: pass` |
| Real WebView2 startup acceptance | 108/108, `exceptions`/console errors/`cdpErrors` all 0 |
| Transfer Station focused acceptance | Main flow 60/60; degraded startup 16/16; hardening regression 41/42 (only failure was a harness picking the wrong job; focused rerun 2/2) |
| Build | release + NSIS; 7z payload verification passed; `tauri-v0.5.0` CI verify/package succeeded on all three platforms |

> Evidence lives under `tauri/evidence/` (gitignored; regenerate with the commands above). The 0.6.0 / 0.6.1 / 0.6.5 tri-platform install acceptance covers UI automation on Windows and packaged-sidecar E2E on Linux/macOS; macOS/Linux still have not completed the Windows-equivalent UI automation acceptance and should not be described as feature-equivalent.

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
| Agent profiles, local execution host and serial delegation release gate 0.6.0 | Released: `tauri-v0.6.0` prerelease (2026-12-14; tri-platform CI build and formal artifact install acceptance all passed) |
| Real runtime model lists and refreshed agent/runtime management release gate 0.6.1 | Released: `tauri-v0.6.1` prerelease (2026-12-14; six assets plus merged `SHA256SUMS` verified, and tri-platform uninstall-old/install-0.6.1 acceptance passed) |
| Terminal task dispatch, result-first task details and audit-fix release gate 0.6.5 | Released: `tauri-v0.6.5` prerelease (2026-12-18; six assets plus merged `SHA256SUMS` verified, and tri-platform uninstall-old/install-0.6.5 acceptance passed) |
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
- AI agent tasks: remote adapters depend on `codex` / `pi` / `claude` / `cursor-agent` / `qoderclicn` or a custom command already present on the target; a detected CLI is not proof of a login or of model availability; the policy gates only the dispatch, and what the remote agent then does on that host is outside the app's policy. Cursor's workspace trust stays cursor-agent's own decision, so the adapter never passes `-f`: the default cwd `~/.srs/sessions` is a new directory, and a first dispatch there can stop at a trust prompt or fail, which acceptance must record rather than bypass silently.
- AI agent tasks: `--detach` keeps a command alive in a remote detached runner (`~/.srs/tasks/<task-id>`), but only on POSIX Linux/macOS remotes; a cancel or a timeout is a best-effort process-tree stop (the whole process group where `setsid` exists, otherwise the visible children found with `pgrep -P`), so a daemon that leaves the tree can survive; following its log polls the remote file (about once a second, at most 64 KiB per read and 1 MiB per poll), a log that was rotated or truncated is re-read from 0 because it is shorter than the followed offset, and a final state with a process still writing to the inherited stdout keeps the follow reading until no new bytes land. The state and finish time still come from `task status` on request. Remote retention removes a finished task when a host has more than 50 finished tasks or the task is older than 7 days, at most 100 per pass; the rest waits for the next start/new task, and a cleaned remote log is no longer readable. If a runner is killed with `kill -9` or the host reboots and its `state` stays `running` forever, the policy never removes that directory automatically; such directories can accumulate and need manual cleanup.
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
