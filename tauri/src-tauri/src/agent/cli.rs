//! `srs` command line front end (M0).
//!
//! Everything here is library code so the whole CLI can be exercised in-process
//! by tests: [`run`] takes explicit writers and returns the process exit code.
//! `src/bin/srs.rs` is only the `main` wrapper.
//!
//! A thin client for the in-app agent server: it resolves the endpoint
//! descriptor, authenticates with its token, sends one line-delimited JSON
//! request and streams the events back to the terminal. All panel capability
//! (connections, credentials, forwards, tasks) stays inside the app; the CLI
//! never touches keyring entries or `config.json`.
//!
//! Exit codes: the remote command's exit status for `ssh exec` / `task run` /
//! `task retry` / `agent run` (124 when the bridge timed the command out);
//! `task run`, `task retry` and `agent run` also exit 130 when an explicit
//! `task cancel` stopped the task. `task logs --follow` reports the same status
//! once the followed task ends, while `task logs` without `--follow` is a
//! snapshot and exits 0. 0 is success, 1 is a bridge or usage error. `run`
//! returns `Err` for those failures; the wrapper prints `srs: <message>` to
//! stderr.

use std::io::Write;

use serde_json::{json, Value};

use crate::agent::approvals;
use crate::agent::client::{self, AgentClient};
use crate::agent::protocol::{self, Event, TaskRecord};

/// Prompt bound the bridge accepts (48 KiB). It mirrors the bridge's own
/// `agent::adapters::MAX_PROMPT_BYTES`; `srs-mcp` reads this one so both front
/// ends refuse an over-long prompt before anything reaches the wire, and a
/// prompt that passes here is never turned into a remote validation error.
pub const MAX_AGENT_PROMPT_BYTES: usize = 48 * 1024;
/// Bound on the prompt *after JSON escaping*, mirroring the bridge's
/// `agent::adapters::MAX_PROMPT_ESCAPED_BYTES`. The request line carries the
/// escaped form, so a prompt of quotes or control characters can exceed the
/// bridge's 64 KiB line cap even though the raw text is under 48 KiB. Checking
/// it here keeps that case a local error instead of a `bad_request` that closes
/// the connection.
pub const MAX_AGENT_PROMPT_ESCAPED_BYTES: usize = 48 * 1024;

/// Bytes `text` occupies inside one JSON string, without the surrounding quotes.
/// `None` only if the text cannot be encoded at all, which a `&str` cannot
/// normally cause.
pub fn json_escaped_len(text: &str) -> Option<usize> {
    serde_json::to_string(text)
        .ok()
        .map(|encoded| encoded.len().saturating_sub(2))
}

/// Sandbox level `agent run` sends when the caller names none.
pub const DEFAULT_AGENT_SANDBOX: &str = "workspace-write";

pub const USAGE: &str = "\
srs — local agent bridge for SSH Remote Studio

Usage:
  srs hosts list [--json]
  srs ssh exec --host <id|name> [--timeout <seconds>] -- <command>
  srs net open --host <id|name> --dest <host:port> [--ttl <duration>]
  srs task run --host <id|name> --command <command> [--cwd <dir>] [--shell posix|cmd|powershell] [--timeout <seconds>]
  srs agent run --host <id|name> --agent pi|codex|custom --prompt-file <file> [--cwd <dir>] [--model <model>] [--sandbox read-only|workspace-write] [--shell posix|cmd|powershell] [--timeout <seconds>] [--custom-command <cmd>] [--json]
  srs task status <task-id> [--json]
  srs task logs <task-id> [--follow]
  srs task cancel <task-id> [--json]
  srs task retry <task-id>
  srs approvals list [--json]
  srs approvals approve <id> [--by <label>]
  srs approvals deny <id> [--reason <text>] [--by <label>]
  srs --version

Options:
  --timeout <seconds>   Wall-clock limit; 0 means no limit (default 300).
  --ttl <duration>      Stop the forward after 30, 30s, 5m or 1h. Without
                        --ttl the bridge applies its default (600s, or the
                        policy's network.maxTtlSec).
  --shell <name>        Shell that runs the --cwd prefix for `task run` and
                        `agent run`: posix (default), cmd or powershell. A
                        Windows remote needs `--shell cmd` or
                        `--shell powershell`.
  --agent <name>        Agent an `agent run` dispatches on the remote host:
                        pi, codex or custom.
  --prompt-file <path>  Local UTF-8 file holding the prompt (at most 48 KiB,
                        not empty). The prompt reaches the bridge byte for
                        byte; the bound is 49152 bytes, not characters. pi
                        reads it with `$(cat ...)`, so trailing newlines are
                        dropped on the remote side.
  --model <model>       Optional model name passed to the remote agent.
  --sandbox <mode>      read-only or workspace-write (default
                        workspace-write) for `agent run`.
  --custom-command <cmd>  Command `agent run --agent custom` runs remotely;
                        required for that agent, refused for pi and codex. It
                        runs on the remote host as given and reads the prompt
                        from SRS_AGENT_PROMPT_FILE: $SRS_AGENT_PROMPT_FILE for
                        --shell posix, $env:SRS_AGENT_PROMPT_FILE for
                        powershell, and \"%SRS_AGENT_PROMPT_FILE%\" for cmd
                        (the path is substituted into the command that runs).
                        A wrapper .bat also sees the variable, but needs
                        `call wrapper.bat` or `cmd /c wrapper.bat` to return.
  --json                Print the raw JSON result instead of a table. For
                        `agent run` it replaces the streamed output with the
                        final task record.
  --follow              `task logs` keeps streaming: the existing log first,
                        then everything the running task appends, until the
                        task ends. The exit status is then the task's own
                        (124 timeout, 130 cancelled). Without it the log is a
                        one-shot snapshot that exits 0.
  --by <label>          Self-declared label recorded as the decision maker in
                        the decision file (default cli). It is not verified.
  --reason <text>       Why a pending request is denied (at most 4096 bytes).

Environment:
  SRS_AGENT_ENDPOINT    agent/endpoint.json path, its data directory, or an
                        IP:port (127.0.0.1 only)
  SRS_AGENT_TOKEN       Token override (required with an IP:port endpoint)
  SRS_DATA_DIR          Data directory to probe for the endpoint descriptor
                        and the approval queue

Policy:
  The host app reads agent-policy.json from its data directory (next to
  config.json) on every request. mode \"read-only\" refuses ssh exec, net open,
  task run, task retry and agent run (and task cancel) while hosts list, task
  status, task logs and ping stay available; mode \"ask\" runs the same
  host/command/network rules and then parks an allowed write request in
  agent/approvals/pending/ until a human answers it (approvalTimeoutSec,
  default 300, then approval_timeout).
  task cancel is never parked, even in ask mode: stopping a runaway task must
  not wait for a person, though its host rules still apply. A retry is a new
  run of the recorded command, so it is gated and parked like `task run`, and
  a mode \"read-only\" policy refuses it. `srs approvals`
  reads and answers that queue without a running bridge; the app UI shows the
  same files. An approval is a guard against mistakes and an audit trail, not a
  security sandbox: the queue is plain files the local user can write, and the
  decisions name who answered without verifying it. MCP/agent callers wait for
  a person; they are never handed these approval commands.
  hosts/commands/network rules narrow what is allowed, and each decision is
  appended to logs/agent-audit.jsonl unless the policy sets \"audit\": false
  (the rules still apply, only the trail stops). An empty allow list means no
  restriction. The policy is an advisory guard against mistakes, not a sandbox:
  it matches command text as substrings in the app's own process, and it does
  not affect the app's own terminal or file commands.

The command text passed to `ssh exec` is exactly one argument after `--`. srs
does not join, split or re-quote it, so shell syntax reaches the remote shell
verbatim; quote the whole command in your own shell:

  srs ssh exec --host web -- \"uptime && df -h /\"

`ssh exec` is tied to this process: exiting srs cancels the remote command.
`task run` and `agent run` are persistent tasks: they keep running (and keep
writing their log) after srs exits, and `srs task status/logs` can still reach
them. Stop one explicitly with `srs task cancel <task-id>`: its SSH channel is
closed, the record ends as cancelled, and a `task run` or `agent run` viewer
exits 130.

`agent run` dispatches an Agent task to the remote host (pi, codex or a custom
command) and streams its output. It is remote dispatch, not a local agent: a
local Pi or Codex terminal hands work to a remote host through srs-mcp
(srs_agent_run) or through this command, and nothing here starts a local agent.
A policy in mode \"ask\" may park the dispatch until a human approves it.

The installed app ships srs next to the app binary, and the app's local terminal
puts that directory first on PATH: from there the command is just `srs`.
";

const SSH_EXEC_HELP: &str = "\
srs ssh exec --host <id|name> [--timeout <seconds>] -- <command>

Runs one command on a saved host through the app's existing SSH session and
credentials. stdout/stderr stream to this terminal; the exit status is srs'
own exit code (124 when the bridge timed it out).

The command is exactly one argument after `--`: it is passed to the remote shell
verbatim, NOT split into argv and NOT escaped again, so pipes, redirects and
quoting work exactly as typed. Add your own quoting when the command contains
spaces, and do not pass several arguments:

  srs ssh exec --host web -- \"uptime && df -h /\"

This command belongs to this process: if srs is killed, the remote command is
cancelled. Use `srs task run` for work that must survive.

`--timeout 0` waits indefinitely; the default limit is 300 seconds.
";

const NET_OPEN_HELP: &str = "\
srs net open --host <id|name> --dest <host:port> [--ttl <duration>]

Opens a loopback -L forward through the saved host and prints the local endpoint
(127.0.0.1:<port>). The forward lives as long as this process: exiting srs (or
Ctrl+C) closes the listener on the app side, and so does disconnecting the SSH
session or stopping the forward in the UI. --ttl closes it earlier; without
--ttl the bridge default applies (600 seconds, or the policy's
network.maxTtlSec, which may also refuse a TTL above its maximum).
";

const TASK_HELP: &str = "\
srs task run --host <id|name> --command <command> [--cwd <dir>] [--shell posix|cmd|powershell] [--timeout <seconds>]
srs task status <task-id> [--json]
srs task logs <task-id> [--follow]
srs task cancel <task-id> [--json]
srs task retry <task-id>

`task run` persists the record and its logs in the app data directory, prints
`task: <id>` on stderr and streams the output. It is a persistent task: if srs
exits (or is killed), the command keeps running and keeps writing its log, and
`task status`/`task logs` still reach it. Output is budgeted (64 MiB, shared by
the log files); past that the command is stopped and the task is recorded with
status error.

`task logs` prints the log written so far. It is a snapshot: the command exits 0
whether the task succeeded or failed, so use `task status` for the record.
`--follow` keeps the stream open instead: the existing log first, then what the
still-running task appends, until the task ends, and the exit status is then the
task's own (124 when the bridge timed it out, 130 when `task cancel` stopped
it).

`task retry` runs the recorded command again as a new task: a fresh id, a fresh
log, and `retryOf` pointing at the original record, which is left untouched. It
prints `task: <id>` on stderr and streams the new output like `task run`, and its
exit status is the new run's (130 cancelled, 124 timed out) with the same rules.
Only a finished task that did not succeed can be retried (failed, cancelled,
timeout, error, interrupted); a running or succeeded one answers
task_not_retryable, and so does an agent task, because an agent prompt is never
persisted and the retry would have none. A retry is gated by the policy exactly
like `task run`: the recorded host must still exist and pass the host/command
rules, and mode \"ask\" parks it for approval again.

`task cancel` asks the bridge to stop a task that is still running in that
process; it answers `cancel_requested` at once and prints the id and status
(--json prints the same result as JSON). That answer confirms the stop was
delivered, not that the final record is always `cancelled`: a command that
finishes at the same moment can still record its own status. The task then
closes its SSH channel, its record normally ends as `cancelled` with no exit
code, and the log written so far is kept. Only a running task can be stopped: a
task that already finished, or a `running` record left by a bridge that is gone,
answers task_not_running, and an unknown id answers not_found. Stopping is best
effort by closing the channel; a local `task run`, `task retry`,
`task logs --follow` or `agent run` viewer exits 130 once it sees the
cancelled end.

`--command` is one argument, handed to the remote shell verbatim.

`--cwd` runs the command from that remote directory. The default `--shell posix`
produces `cd '<dir>' && <command>`, which is what a Unix host understands. A
Windows remote needs `--shell cmd` (`cd /d \"<dir>\" && <command>`) or
`--shell powershell` (`Set-Location -LiteralPath '<dir>'; <command>`).

On Git Bash/MSYS2 the local shell may rewrite a POSIX path like /srv/app into a
Windows path before srs sees it. Quote it or set MSYS2_ARG_CONV_EXCL='*' when
passing --cwd, or invoke srs from cmd/PowerShell.
";

const AGENT_HELP: &str = "\
srs agent run --host <id|name> --agent pi|codex|custom --prompt-file <local file>
              [--cwd <dir>] [--model <model>] [--sandbox read-only|workspace-write]
              [--shell posix|cmd|powershell] [--timeout <seconds>]
              [--custom-command <cmd>] [--json]

Dispatches an Agent task to a saved host: the app starts the agent there with
the prompt as its input, prints `task: <id>` on stderr and streams the task's
output until it ends. The exit status is the task's exit status (124 when the
bridge timed it out, 130 when `srs task cancel` stopped it), exactly like
`srs task run`.

This is remote dispatch. The agent runs on the remote host through the app's
already saved connection and credentials; nothing here starts a local Pi or
Codex terminal. A local Pi/Codex session drives the same bridge through
`srs-mcp` (its srs_agent_run tool) or through this command, so it can hand work
to a remote host without a second SSH stack of its own.

--prompt-file is required and read on this machine: UTF-8, at most 48 KiB and
not empty. The prompt is sent to the bridge byte for byte (no trimming,
splitting or re-quoting), so keep its formatting. The remote reader still has
its own behaviour: pi reads the file with `$(cat ...)`, which drops trailing
newlines, so a prompt ending in blank lines reaches pi without them.

The bound is bytes, not characters: 49152 UTF-8 bytes, checked here and again
by the bridge, which also JSON-escapes the prompt on the wire. A prompt whose
escaped form exceeds 49152 bytes (quotes, backslashes, control characters) is
refused here too, because the request line is capped at 64 KiB. The srs-mcp
schema advertises 12288 characters instead — the largest character count that
cannot exceed the byte budget — so a multi-byte prompt can legitimately need
fewer characters than that.

--agent pi and --agent codex run that agent's own command on the remote host;
--custom-command is refused for them and required for --agent custom. The
custom command reads the uploaded prompt from an environment variable:
$SRS_AGENT_PROMPT_FILE for --shell posix, $env:SRS_AGENT_PROMPT_FILE for
--shell powershell, and \"%SRS_AGENT_PROMPT_FILE%\" for --shell cmd. cmd expands
a whole line before running it, so srs substitutes the path into the command
that actually runs instead of relying on the set on the same line; the same
variable is also set for a wrapper script, which cmd only returns from with
`call wrapper.bat` or `cmd /c wrapper.bat`. With --cwd, --shell cmd runs
`cd /d <dir> || exit /b 1 & set ... & <command>`: a failed cd ends the script
before the command runs, and the command is not wrapped in a `( ... )` group,
so an unquoted `(` or `)` in it is ordinary text. pi reads a message whose first
token starts with `@` as a file reference, so a prompt that begins with `@`
should be reworded or prefixed with a space.

The policy gates the dispatch, not the agent: it decides whether this call may
start, while what the remote agent does afterwards is outside the app's policy
(which matches host and command text before dispatch). --custom-command is
exactly a command line for the remote host, run there as given, so it can do
anything your SSH user can.

In mode \"ask\" the waiting request carries a prompt preview: the bridge writes
the agent, host, the beginning of the prompt, then cwd, model and sandbox as
the request's `display` text, so the Approvals panel and `srs approvals list`
show what the agent was asked instead of only the command template that names
the prompt file.

--sandbox is read-only or workspace-write (default workspace-write) and is
forwarded to the agents that support a sandbox level. codex always runs as
`codex exec --sandbox <level> --skip-git-repo-check`: that flag only skips
codex's trusted-directory/git-repo check, so a remote directory outside a git
checkout (a plain home directory) works, and it does not weaken the sandbox.
--model is optional.

--cwd runs the agent from that remote directory, exactly like `srs task run`,
and the same --shell (posix, cmd, powershell) selects the `cd` syntax; a
Windows remote needs --shell cmd or --shell powershell. On Git Bash/MSYS2 quote
a POSIX --cwd or set MSYS2_ARG_CONV_EXCL='*', as for `task run`.

--json does not stream the task's output; it prints the final task record as
JSON on stdout once the task ends. The task id still goes to stderr, so a
script can poll `srs task status`/`srs task logs` instead.

A policy in mode \"ask\" parks the dispatch in the app's Approvals queue until a
human answers it (approvalTimeoutSec, default 300 seconds), so this command can
wait before the task starts; an unanswered request fails with approval_timeout
and a refusal with policy_denied. The request carries the bridge's `display`
text (agent, host, a prompt preview, then cwd/model/sandbox), so the panel and
`srs approvals list` show what the agent was asked. The policy only decides
whether the dispatch may start: the remote agent's own behaviour is not
controlled by it. The task keeps running after srs exits, and `srs task
status`/`srs task logs` still reach it.
";

const APPROVALS_HELP: &str = "\
srs approvals list [--json]
srs approvals approve <id> [--by <label>]
srs approvals deny <id> [--reason <text>] [--by <label>]

Reads and answers the approval queue of agent-policy.json mode \"ask\":

  <data dir>/agent/approvals/pending/<id>.json     a request waiting for you
  <data dir>/agent/approvals/decisions/<id>.json   your answer

Nothing here needs the bridge to be running: the queue is a pair of
directories, so `srs approvals` works while the app or srsd is down, and the
app window shows the same requests. The bridge (not this command) deletes a
pending request once it has read the decision; a repeated approve/deny is
therefore safe while the request is still pending, and fails once it is gone.

`list` prints id, method, host, a one-line summary and the creation time. The
summary is the request's `display` text when the bridge wrote one (`agent.run`
stores the agent, host, a prompt preview, then cwd/model/sandbox there, because
the command only names the prompt file), plus the command itself when there is
one (`display | cmd: <command>`, which for agent=custom is the customCommand
that actually runs). Either source alone is shown on its own. The text loses
ANSI escapes, control characters and bidi controls (the U+202A–U+202E and
U+2066–U+2069 ranges, U+200E/U+200F), is collapsed to one line and is bounded,
so a file this user did not write cannot move the cursor, reorder the row
around it or forge one. `--json`
prints the complete pending documents, including the full multi-line `display`
text. `approve` allows the waiting request, `deny` refuses
it (an optional --reason is shown to the agent and kept in the decision, at most
4096 bytes). --by labels who decided (default cli; the app writes ui). The label
is self-declared: it is recorded for the audit trail, not verified. An answer is
written through a temporary file and renamed into place, so the bridge never
reads half a decision.

This command is the human front end for the queue, and it is not a security
boundary: the pending and decision files are plain, user-writable files, so
anything that can act as this user can answer a request (or rewrite the
policy). Approving is a guard against mistakes and an audit trail; it does not
turn an MCP/agent caller into an approved identity, and those callers are
expected to wait for a person rather than run this command themselves.

Timeout: the bridge refuses an unanswered request after the policy's
approvalTimeoutSec (default 300 seconds) with the approval_timeout error.

Data directory: SRS_DATA_DIR, otherwise the directory named by
SRS_AGENT_ENDPOINT (its data directory or the agent/endpoint.json file), and
otherwise the platform default the app uses.
";

/// Run one CLI invocation. `out`/`err` receive exactly what the process would
/// write to stdout/stderr; the returned value is the process exit code.
pub fn run(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    let Some(command) = args.first() else {
        out.write_all(USAGE.as_bytes())
            .map_err(|error| format!("could not write output: {error}"))?;
        return Ok(2);
    };
    match command.as_str() {
        "-h" | "--help" | "help" => {
            emit(out, USAGE.as_bytes())?;
            Ok(0)
        }
        "-V" | "--version" | "version" => {
            emit_line(out, &format!("srs {}", env!("CARGO_PKG_VERSION")))?;
            Ok(0)
        }
        "hosts" => hosts(&args[1..], out),
        "ssh" => ssh(&args[1..], out, err),
        "net" => net(&args[1..], out, err),
        "task" => task(&args[1..], out, err),
        "agent" => agent(&args[1..], out, err),
        "approvals" => approvals(&args[1..], out),
        other => Err(format!("unknown command `{other}`\n\n{USAGE}")),
    }
}

fn hosts(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    let Some(sub) = args.first() else {
        return Err("usage: srs hosts list [--json]".into());
    };
    if sub != "list" {
        return Err(format!(
            "unknown command `hosts {sub}`; expected `hosts list`"
        ));
    }
    let flags = parse_flags(&args[1..], &[], &["json"])?;
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_HOSTS_LIST, json!({}))?;
    let event = client.read_for(&id)?;
    match event.event {
        Event::Result { data } => {
            if flags.switch("json") {
                emit_line(
                    out,
                    &serde_json::to_string_pretty(&data)
                        .map_err(|error| format!("could not encode the result: {error}"))?,
                )?;
                return Ok(0);
            }
            let hosts = data["hosts"]
                .as_array()
                .ok_or_else(|| "the agent did not return a host list".to_string())?;
            emit_line(out, "ID\tNAME\tENDPOINT\tUSERNAME\tAUTH")?;
            for host in hosts {
                emit_line(
                    out,
                    &format!(
                        "{}\t{}\t{}:{}\t{}\t{}",
                        text(host, "id"),
                        text(host, "name"),
                        text(host, "host"),
                        text(host, "port"),
                        text(host, "username"),
                        text(host, "authType")
                    ),
                )?;
            }
            Ok(0)
        }
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

fn ssh(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    let Some(sub) = args.first() else {
        return Err("usage: srs ssh exec --host <id|name> -- <command>".into());
    };
    match sub.as_str() {
        "exec" => ssh_exec(&args[1..], out, err),
        other => Err(format!(
            "unknown command `ssh {other}`; expected `ssh exec`"
        )),
    }
}

fn ssh_exec(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, SSH_EXEC_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &["host", "timeout"], &[])?;
    let host = flags.required("host")?.to_string();
    // Exactly one argument after `--`. Joining several would contradict the
    // documented verbatim behaviour (and silently change what runs remotely),
    // so the caller has to quote a multi-word command itself.
    let command = match flags.trailing.as_slice() {
        [command] => command.trim().to_string(),
        [] => {
            return Err(
                "missing command; pass exactly one command string after `--`, for example:\n  srs ssh exec --host web -- \"echo ok\""
                    .into(),
            )
        }
        _ => {
            return Err(
                "expected exactly one command string after `--`; quote the command yourself, for example:\n  srs ssh exec --host web -- \"cd /srv && ls -l\""
                    .into(),
            )
        }
    };
    if command.is_empty() {
        return Err("missing command; the argument after `--` must not be empty".into());
    }
    let timeout = match flags.value("timeout") {
        Some(raw) => Some(parse_seconds(raw, "--timeout")?),
        None => None,
    };
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_SSH_EXEC,
        json!({ "host": host, "command": command, "timeoutSec": timeout }),
    )?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Stdout { data } => write_stream(out, &data)?,
            Event::Stderr { data } => write_stream(err, &data)?,
            Event::Notice { message } => emit_line(err, &format!("srs: {message}"))?,
            Event::Exit {
                code,
                signal,
                timed_out,
                // `ssh exec` is cancelled only when this process disconnects,
                // which ends the stream before the event can be read.
                cancelled: _,
            } => {
                if let Some(signal) = signal {
                    emit_line(
                        err,
                        &format!("srs: remote command terminated by signal {signal}"),
                    )?;
                }
                if timed_out {
                    emit_line(err, "srs: command timed out")?;
                }
                return Ok(exit_code_of(code, timed_out));
            }
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

fn net(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    let Some(sub) = args.first() else {
        return Err("usage: srs net open --host <id|name> --dest <host:port>".into());
    };
    match sub.as_str() {
        "open" => net_open(&args[1..], out, err),
        other => Err(format!(
            "unknown command `net {other}`; expected `net open`"
        )),
    }
}

fn net_open(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, NET_OPEN_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &["host", "dest", "ttl"], &[])?;
    let host = flags.required("host")?.to_string();
    let dest = flags.required("dest")?.to_string();
    let ttl = match flags.value("ttl") {
        Some(raw) => Some(parse_duration(raw)?),
        None => None,
    };
    // An omitted TTL stays omitted: the bridge fills in its default (600s, or
    // the policy's maxTtlSec), so `srs net open` and `srs-mcp` agree.
    let mut params = json!({ "host": host, "dest": dest });
    if let Some(ttl) = ttl {
        params["ttlSec"] = json!(ttl);
    }
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_NET_OPEN, params)?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Result { data } => {
                let endpoint = data["endpoint"]
                    .as_str()
                    .ok_or_else(|| "the agent did not report a local endpoint".to_string())?;
                emit_line(out, endpoint)?;
                out.flush()
                    .map_err(|error| format!("could not flush stdout: {error}"))?;
            }
            Event::Notice { message } => emit_line(err, &format!("srs: {message}"))?,
            Event::Closed { reason } => {
                emit_line(err, &format!("srs: forward closed ({reason})"))?;
                return Ok(0);
            }
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

fn task(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    let Some(sub) = args.first() else {
        return Err("usage: srs task run|status|logs|cancel|retry ...".into());
    };
    match sub.as_str() {
        "run" => task_run(&args[1..], out, err),
        "status" => task_status(&args[1..], out),
        "logs" => task_logs(&args[1..], out, err),
        "cancel" => task_cancel(&args[1..], out),
        "retry" => task_retry(&args[1..], out, err),
        other => Err(format!(
            "unknown command `task {other}`; expected `task run`, `task status`, `task logs`, `task cancel` or `task retry`"
        )),
    }
}

fn task_run(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &["host", "command", "cwd", "shell", "timeout"], &[])?;
    if !flags.rest.is_empty() {
        return Err(
            "unexpected positional arguments; pass the whole command via --command \"...\"".into(),
        );
    }
    let host = flags.required("host")?.to_string();
    let command = flags.required("command")?.to_string();
    let cwd = flags.value("cwd").map(str::to_string);
    let shell = parse_shell(flags.value("shell"))?;
    let timeout = match flags.value("timeout") {
        Some(raw) => Some(parse_seconds(raw, "--timeout")?),
        None => None,
    };
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_TASK_RUN,
        json!({ "host": host, "command": command, "cwd": cwd, "shell": shell, "timeoutSec": timeout }),
    )?;
    stream_task(&mut client, &id, out, err)
}

/// Runs the recorded command of one finished task again (M1b-7). The bridge
/// creates a new record with a fresh id and `retryOf` pointing at the original,
/// so the whole answer is the same streamed shape `task run` has.
fn task_retry(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &[])?;
    if flags.rest.len() > 1 {
        return Err("usage: srs task retry <task-id>".into());
    }
    let task_id = flags
        .rest
        .first()
        .ok_or_else(|| "usage: srs task retry <task-id>".to_string())?
        .clone();
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_RETRY, json!({ "id": task_id }))?;
    stream_task(&mut client, &id, out, err)
}

/// The streamed body `task run` and `task retry` share: the new task's id once
/// on stderr, then its output verbatim, then the exit mapping every task viewer
/// uses (130 for an explicit `task cancel`, 124 for a bridge timeout, else the
/// remote exit status).
fn stream_task(
    client: &mut AgentClient,
    id: &str,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<u8, String> {
    let mut announced = false;
    loop {
        let envelope = client.read_for(id)?;
        match envelope.event {
            Event::Task { task } => {
                if !announced {
                    emit_line(err, &format!("task: {}", task.id))?;
                    announced = true;
                }
            }
            Event::Stdout { data } => write_stream(out, &data)?,
            Event::Stderr { data } => write_stream(err, &data)?,
            Event::Notice { message } => emit_line(err, &format!("srs: {message}"))?,
            Event::Exit {
                code,
                signal,
                timed_out,
                cancelled,
            } => {
                // An explicit `task.cancel` is authoritative: there is no exit
                // status to report and no timeout to blame.
                if cancelled {
                    emit_line(err, "srs: task cancelled")?;
                    return Ok(EXIT_CANCELLED);
                }
                if let Some(signal) = signal {
                    emit_line(
                        err,
                        &format!("srs: remote command terminated by signal {signal}"),
                    )?;
                }
                if timed_out {
                    emit_line(err, "srs: command timed out")?;
                }
                return Ok(exit_code_of(code, timed_out));
            }
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

fn task_status(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &["json"])?;
    let task_id = flags
        .rest
        .first()
        .ok_or_else(|| "usage: srs task status <task-id> [--json]".to_string())?
        .clone();
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_STATUS, json!({ "id": task_id }))?;
    let event = client.read_for(&id)?;
    match event.event {
        Event::Result { data } => {
            if flags.switch("json") {
                emit_line(
                    out,
                    &serde_json::to_string_pretty(&data)
                        .map_err(|error| format!("could not encode the result: {error}"))?,
                )?;
                return Ok(0);
            }
            for (label, key) in [
                ("task", "id"),
                ("host", "hostId"),
                ("status", "status"),
                ("exit", "exitCode"),
                ("cwd", "cwd"),
                ("startedAt", "startedAt"),
                ("finishedAt", "finishedAt"),
                ("log", "logPath"),
            ] {
                let value = match &data[key] {
                    Value::Null => "-".to_string(),
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                emit_line(out, &format!("{label}: {value}"))?;
            }
            emit_line(out, &format!("command: {}", text(&data, "command")))?;
            Ok(0)
        }
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

/// Print a task's log. Without `--follow` this is the one-shot snapshot every
/// caller has always got: the request carries only the id and the command exits
/// 0 whether the task succeeded or failed. `--follow` keeps the stream open
/// until the task ends and then reports the task's own status, so the exit code
/// rules are `task run`'s (130 cancelled, 124 timed out).
fn task_logs(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &["follow"])?;
    if flags.rest.len() > 1 {
        return Err("usage: srs task logs <task-id> [--follow]".into());
    }
    let task_id = flags
        .rest
        .first()
        .ok_or_else(|| "usage: srs task logs <task-id> [--follow]".to_string())?
        .clone();
    let follow = flags.switch("follow");
    let mut client = AgentClient::connect()?;
    // An omitted `follow` stays omitted: the bridge answers the snapshot it
    // always has, so `srs-mcp` and older readers keep their one-shot contract.
    let params = if follow {
        json!({ "id": task_id, "follow": true })
    } else {
        json!({ "id": task_id })
    };
    let id = client.request(protocol::METHOD_TASK_LOGS, params)?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Stdout { data } => write_stream(out, &data)?,
            Event::Exit {
                code,
                signal,
                timed_out,
                cancelled,
            } => {
                if !follow {
                    // The snapshot has no stream to follow and has always
                    // answered 0; `task status` is where the record is read.
                    return Ok(0);
                }
                if cancelled {
                    emit_line(err, "srs: task cancelled")?;
                    return Ok(EXIT_CANCELLED);
                }
                if let Some(signal) = signal {
                    emit_line(
                        err,
                        &format!("srs: remote command terminated by signal {signal}"),
                    )?;
                }
                if timed_out {
                    emit_line(err, "srs: command timed out")?;
                }
                return Ok(exit_code_of(code, timed_out));
            }
            Event::Notice { message } => emit_line(err, &format!("srs: {message}"))?,
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

/// Ask the bridge to stop one running task. The answer is the admission, not
/// the task's end: the stream closes the SSH channel afterwards. A task that
/// is not running in this bridge process (finished, or `running` left by a
/// crashed one) answers `task_not_running`, which is reported as an error.
fn task_cancel(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &["json"])?;
    if flags.rest.len() > 1 {
        return Err("usage: srs task cancel <task-id> [--json]".into());
    }
    let task_id = flags
        .rest
        .first()
        .ok_or_else(|| "usage: srs task cancel <task-id> [--json]".to_string())?
        .clone();
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_CANCEL, json!({ "id": task_id }))?;
    match client.read_for(&id)?.event {
        Event::Result { data } => {
            if flags.switch("json") {
                emit_line(
                    out,
                    &serde_json::to_string_pretty(&data)
                        .map_err(|error| format!("could not encode the result: {error}"))?,
                )?;
                return Ok(0);
            }
            emit_line(out, &format!("id: {}", text(&data, "id")))?;
            emit_line(out, &format!("status: {}", text(&data, "status")))?;
            Ok(0)
        }
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

// ------------------------------------------------------------------- agent

fn agent(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    // `srs agent --help` (and `-h`) asks about the group, not a subcommand.
    if wants_help(args) {
        emit(out, AGENT_HELP.as_bytes())?;
        return Ok(0);
    }
    let Some(sub) = args.first() else {
        return Err(
            "usage: srs agent run --host <id|name> --agent pi|codex|custom --prompt-file <file>"
                .into(),
        );
    };
    match sub.as_str() {
        "run" => agent_run(&args[1..], out, err),
        other => Err(format!(
            "unknown command `agent {other}`; expected `agent run`"
        )),
    }
}

fn agent_run(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, AGENT_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(
        args,
        &[
            "host",
            "agent",
            "prompt-file",
            "cwd",
            "model",
            "sandbox",
            "shell",
            "timeout",
            "custom-command",
        ],
        &["json"],
    )?;
    if !flags.rest.is_empty() {
        return Err(
            "unexpected positional arguments; pass the prompt through --prompt-file <path>".into(),
        );
    }
    let host = flags.required("host")?.to_string();
    let agent = parse_agent(flags.required("agent")?)?;
    let prompt_file = flags.required("prompt-file")?.to_string();
    let sandbox = parse_sandbox(flags.value("sandbox"))?;
    let shell = parse_shell(flags.value("shell"))?;
    let timeout = match flags.value("timeout") {
        Some(raw) => Some(parse_seconds(raw, "--timeout")?),
        None => None,
    };
    let model = non_empty(flags.value("model"));
    let custom_command = non_empty(flags.value("custom-command"));
    // Which agents accept a custom command is part of the shared contract, so a
    // mismatch is refused before the prompt file is read or the bridge is
    // contacted: reporting it later would look like a remote failure.
    match (agent, custom_command.is_some()) {
        ("custom", false) => {
            return Err(
                "--agent custom requires --custom-command <cmd>: the remote host runs the command you name"
                    .into(),
            )
        }
        ("custom", true) => {}
        (_, true) => {
            return Err(
                "--custom-command is only valid with --agent custom; pi and codex run their own command on the remote host"
                    .into(),
            )
        }
        (_, false) => {}
    }
    let prompt = read_prompt_file(&prompt_file)?;
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_AGENT_RUN,
        json!({
            "host": host,
            "agent": agent,
            "prompt": prompt,
            "cwd": flags.value("cwd"),
            "model": model,
            "sandbox": sandbox,
            "shell": shell,
            "customCommand": custom_command,
            "timeoutSec": timeout,
        }),
    )?;
    stream_agent_run(&mut client, &id, out, err, flags.switch("json"))
}

/// Follow an `agent.run` stream to its end, exactly like `task run`: announce
/// the task once on stderr, stream stdout/stderr, map the terminal event to the
/// exit code. The task record is kept so `--json` can print the final state
/// instead of the output; a run whose record never arrived is reported rather
/// than answered with empty stdout.
fn stream_agent_run(
    client: &mut AgentClient,
    id: &str,
    out: &mut dyn Write,
    err: &mut dyn Write,
    json: bool,
) -> Result<u8, String> {
    let mut announced = false;
    let mut record: Option<TaskRecord> = None;
    loop {
        let envelope = client.read_for(id)?;
        match envelope.event {
            Event::Task { task } => {
                if !announced {
                    emit_line(err, &format!("task: {}", task.id))?;
                    announced = true;
                }
                record = Some(task);
            }
            Event::Stdout { data } => {
                if !json {
                    write_stream(out, &data)?;
                }
            }
            Event::Stderr { data } => {
                if !json {
                    write_stream(err, &data)?;
                }
            }
            Event::Notice { message } => emit_line(err, &format!("srs: {message}"))?,
            Event::Exit {
                code,
                signal,
                timed_out,
                cancelled,
            } => {
                if json {
                    let record = record.take().ok_or_else(|| {
                        "the agent finished without sending a task record; drop --json to stream the output instead".to_string()
                    })?;
                    emit_line(
                        out,
                        &serde_json::to_string_pretty(&record).map_err(|error| {
                            format!("could not encode the task record: {error}")
                        })?,
                    )?;
                }
                // A cancelled task wins over a missing status and over a timeout
                // marker: the run was stopped on purpose.
                if cancelled {
                    emit_line(err, "srs: task cancelled")?;
                    return Ok(EXIT_CANCELLED);
                }
                if let Some(signal) = signal {
                    emit_line(
                        err,
                        &format!("srs: remote command terminated by signal {signal}"),
                    )?;
                }
                if timed_out {
                    emit_line(err, "srs: command timed out")?;
                }
                return Ok(exit_code_of(code, timed_out));
            }
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

/// Read the prompt the caller staged on this machine. It is read once and sent
/// byte for byte: the shared 48 KiB bound, the JSON-escaped bound and the UTF-8
/// requirement are checked here so nothing over budget ever reaches the wire,
/// and a bad file is a local error instead of a bridge round trip.
///
/// Only `MAX+1` bytes are read, so a huge file cannot be pulled into memory just
/// to be refused.
fn read_prompt_file(path: &str) -> Result<String, String> {
    use std::io::Read;

    let file = std::fs::File::open(path)
        .map_err(|error| format!("could not read --prompt-file `{path}`: {error}"))?;
    let mut bytes = Vec::with_capacity(MAX_AGENT_PROMPT_BYTES.min(8 * 1024));
    file.take((MAX_AGENT_PROMPT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("could not read --prompt-file `{path}`: {error}"))?;
    if bytes.len() > MAX_AGENT_PROMPT_BYTES {
        return Err(format!(
            "--prompt-file `{path}` is larger than {MAX_AGENT_PROMPT_BYTES} bytes; an agent prompt accepts at most {MAX_AGENT_PROMPT_BYTES} bytes (48 KiB)"
        ));
    }
    let prompt = String::from_utf8(bytes).map_err(|_| {
        format!("--prompt-file `{path}` is not valid UTF-8; save the prompt as UTF-8 text")
    })?;
    if prompt.trim().is_empty() {
        return Err(format!(
            "--prompt-file `{path}` is empty; an agent task needs a prompt"
        ));
    }
    let escaped = json_escaped_len(&prompt)
        .ok_or_else(|| format!("--prompt-file `{path}` could not be JSON-encoded"))?;
    if escaped > MAX_AGENT_PROMPT_ESCAPED_BYTES {
        return Err(format!(
            "--prompt-file `{path}` needs {escaped} bytes once JSON-escaped; an agent prompt accepts at most {MAX_AGENT_PROMPT_ESCAPED_BYTES} bytes (remove quotes, backslashes or control characters)"
        ));
    }
    Ok(prompt)
}

fn approvals(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    // `srs approvals --help` (and `-h`) asks about the group, not a subcommand.
    if wants_help(args) {
        emit(out, APPROVALS_HELP.as_bytes())?;
        return Ok(0);
    }
    let Some(sub) = args.first() else {
        return Err(
            "usage: srs approvals list [--json] | approve <id> | deny <id> [--reason <text>]"
                .into(),
        );
    };
    match sub.as_str() {
        "list" => approvals_list(&args[1..], out),
        "approve" => approvals_decide(&args[1..], true, out),
        "deny" => approvals_decide(&args[1..], false, out),
        other => Err(format!(
            "unknown command `approvals {other}`; expected `approvals list`, `approvals approve <id>` or `approvals deny <id>`"
        )),
    }
}

/// The queue is a pair of directories, so listing never needs the bridge (or its
/// token): it works while the app is down, which is exactly when a waiting
/// agent needs an answer.
fn approvals_list(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, APPROVALS_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &["json"])?;
    if !flags.rest.is_empty() {
        return Err("usage: srs approvals list [--json]".into());
    }
    let queue = approvals::Queue::new(approvals::resolve_data_dir()?);
    let pending = queue.list()?;
    if flags.switch("json") {
        emit_line(
            out,
            &serde_json::to_string_pretty(&pending)
                .map_err(|error| format!("could not encode the approval list: {error}"))?,
        )?;
        return Ok(0);
    }
    if pending.is_empty() {
        emit_line(
            out,
            &format!("No pending approvals in {}", queue.pending_dir().display()),
        )?;
        return Ok(0);
    }
    emit_line(out, "ID\tMETHOD\tHOST\tREQUEST\tCWD\tTTL\tCREATED")?;
    for item in &pending {
        let host = clean(item.host.trim());
        let host = if host.is_empty() {
            "-".to_string()
        } else {
            host
        };
        let cwd = item
            .cwd
            .as_deref()
            .map(summarise)
            .unwrap_or_else(|| "-".to_string());
        let ttl = item
            .ttl_sec
            .map(|seconds| format!("{seconds}s"))
            .unwrap_or_else(|| "-".to_string());
        emit_line(
            out,
            &format!(
                "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                item.id,
                clean(&item.method),
                host,
                request_summary(item),
                cwd,
                ttl,
                format_timestamp(item.created_at)
            ),
        )?;
    }
    Ok(0)
}

fn approvals_decide(args: &[String], allow: bool, out: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, APPROVALS_HELP.as_bytes())?;
        return Ok(0);
    }
    let usage = if allow {
        "usage: srs approvals approve <id> [--by <label>]"
    } else {
        "usage: srs approvals deny <id> [--reason <text>] [--by <label>]"
    };
    // `--reason` is a denial argument; `approve --reason` is a typo worth
    // refusing instead of silently ignoring the text.
    let options: &[&str] = if allow { &["by"] } else { &["by", "reason"] };
    let flags = parse_flags(args, options, &[])?;
    let id = match flags.rest.as_slice() {
        [id] => id.trim().to_string(),
        [] => return Err(format!("missing approval id; {usage}")),
        _ => return Err(format!("expected exactly one approval id; {usage}")),
    };
    if !approvals::is_safe_id(&id) {
        return Err(format!(
            "invalid approval id `{id}`: expected the apr-… file name of a pending request"
        ));
    }
    let by = flags
        .value("by")
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .unwrap_or(approvals::DECIDED_BY_CLI);
    // The bridge reads a decision only while it stays small (8 KiB), so a
    // reason past the shared budget would be written and then ignored — the
    // request would time out with the real cause hidden. Refuse it up front.
    let reason = checked_reason(flags.value("reason"))?;
    let queue = approvals::Queue::new(approvals::resolve_data_dir()?);
    let decision = queue.decide(&id, allow, reason, by)?;
    let mut line = format!("{} {}", if allow { "approved" } else { "denied" }, id);
    if let Some(reason) = decision.reason.as_deref() {
        line.push_str(&format!(": {reason}"));
    }
    emit_line(out, &line)?;
    Ok(0)
}

/// Bound of a denial reason in the shared decision format (bytes, before JSON
/// escaping). It is the bridge's own constant: the bridge reads a whole
/// decision only up to 8 KiB, so this is where a reason stops being readable
/// instead of merely long.
const MAX_REASON_BYTES: usize = approvals::MAX_REASON_BYTES;

/// Validate `--reason` against the shared decision budget.
fn checked_reason(raw: Option<&str>) -> Result<Option<&str>, String> {
    let Some(reason) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if reason.len() > MAX_REASON_BYTES {
        return Err(format!(
            "--reason is {} bytes; a decision accepts at most {MAX_REASON_BYTES} bytes",
            reason.len()
        ));
    }
    // JSON escaping can grow a character (`"` and `\` double, other control
    // characters expand sixfold). Keeping the escaped form inside the same
    // budget keeps the decision document under the 8 KiB the bridge reads.
    let escaped = serde_json::to_string(reason)
        .map(|text| text.len().saturating_sub(2))
        .unwrap_or(reason.len());
    if escaped > MAX_REASON_BYTES {
        return Err(format!(
            "--reason needs {escaped} bytes once JSON-escaped; a decision accepts at most {MAX_REASON_BYTES} bytes (remove quotes, backslashes or control characters)"
        ));
    }
    Ok(Some(reason))
}

/// What a pending request would do, on one bounded table line.
///
/// An `agent.run` request names its prompt *file* in the command, so its
/// `display` text (agent, host, a prompt preview, then cwd/model/sandbox
/// written by the bridge) is the informative summary — but the command is what
/// actually runs (for `agent=custom` it is the caller's `customCommand`, which
/// no display field repeats). When both exist they are shown together as
/// `"<display> | cmd: <command>"`. Every piece is cleaned the same way — ANSI
/// escapes, control characters and bidi overrides stripped, whitespace
/// collapsed, width bounded — so a pending document the user did not write
/// cannot move the cursor, reorder the row or forge a table row. `--json` keeps
/// the full multi-line text.
fn request_summary(item: &approvals::PendingApproval) -> String {
    let display = item
        .display
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let command = item
        .command
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match (display, command) {
        (Some(display), Some(command)) => {
            format!("{} | cmd: {}", summarise(display), summarise(command))
        }
        (Some(display), None) => summarise(display),
        (None, Some(command)) => summarise(command),
        (None, None) => item
            .dest
            .as_deref()
            .map(|dest| format!("connect {}", clean(dest)))
            .unwrap_or_else(|| "-".to_string()),
    }
}

/// Strip terminal control material from text a request wrote: ANSI escape
/// sequences (CSI `ESC [ …`, OSC `ESC ] …`), every other control character, and
/// the Unicode bidi controls that are not `char::is_control` (U+202A–U+202E,
/// U+2066–U+2069, U+200E/U+200F) but can reorder the row around them. A pending
/// document is user-writable, so a command such as `echo -e "\e[2J"` must not
/// clear the reader's screen or forge table rows. Tab/newline/carriage return and
/// bidi controls collapse to a space instead of vanishing, so words on either
/// side do not fuse.
fn clean(text: &str) -> String {
    let mut cleaned = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(character) = chars.next() {
        if character == '\u{1b}' {
            match chars.peek() {
                // CSI: parameters/intermediates up to a final byte 0x40..=0x7e.
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&next) {
                            break;
                        }
                    }
                }
                // OSC: text up to BEL or ST (ESC \).
                Some(']') => {
                    chars.next();
                    let mut previous = '\0';
                    for next in chars.by_ref() {
                        if next == '\u{7}' || (previous == '\u{1b}' && next == '\\') {
                            break;
                        }
                        previous = next;
                    }
                }
                // Any other escape introduces a two-character sequence.
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        if crate::agent::adapters::is_bidi_control(character) {
            cleaned.push(' ');
            continue;
        }
        if character.is_control() {
            if matches!(character, '\n' | '\r' | '\t') {
                cleaned.push(' ');
            }
            continue;
        }
        cleaned.push(character);
    }
    cleaned
}

/// Collapse whitespace (a command may be several lines) and bound the width so
/// one request cannot push the table apart.
fn summarise(text: &str) -> String {
    let text = clean(text);
    let mut summary = String::with_capacity(text.len().min(80));
    let mut width = 0usize;
    let mut last_was_space = false;
    for character in text.chars() {
        let character = if character.is_whitespace() {
            ' '
        } else {
            character
        };
        if character == ' ' {
            if last_was_space || summary.is_empty() {
                continue;
            }
            last_was_space = true;
        } else {
            last_was_space = false;
        }
        if width >= 80 {
            summary.push_str("...");
            break;
        }
        width += 1;
        summary.push(character);
    }
    let summary = summary.trim_end().to_string();
    if summary.is_empty() {
        "-".to_string()
    } else {
        summary
    }
}

/// Unix milliseconds as `YYYY-MM-DD HH:MM:SSZ` without pulling in a date crate.
/// The queue only needs a readable stamp; anything timezone- or locale-aware is
/// the UI's job.
fn format_timestamp(millis: u64) -> String {
    let seconds = (millis / 1000) as i64;
    let days = seconds.div_euclid(86_400);
    let second_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}Z",
        second_of_day / 3600,
        (second_of_day % 3600) / 60,
        second_of_day % 60
    )
}

/// Days since 1970-01-01 → (year, month, day), Howard Hinnant's `civil_from_days`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097; // [0, 146096]
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_prime + 2) / 5 + 1) as u32;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

// -------------------------------------------------------------------- output

fn emit(writer: &mut dyn Write, bytes: &[u8]) -> Result<(), String> {
    writer
        .write_all(bytes)
        .and_then(|_| writer.flush())
        .map_err(|error| format!("could not write output: {error}"))
}

fn emit_line(writer: &mut dyn Write, line: &str) -> Result<(), String> {
    emit(writer, line.as_bytes()).and_then(|_| emit(writer, b"\n"))
}

fn write_stream(writer: &mut dyn Write, data: &str) -> Result<(), String> {
    let bytes = client::decode_output(data)?;
    emit(writer, &bytes)
}

/// Process exit code of a task or command stopped by an explicit
/// `task.cancel`. It follows the shell convention for a process ended by
/// SIGINT (128 + 2), which is what a cancelled remote command effectively is.
pub(crate) const EXIT_CANCELLED: u8 = 130;

pub(crate) fn exit_code_of(code: Option<i32>, timed_out: bool) -> u8 {
    // A timeout is authoritative: whatever exit status the server reported
    // before the deadline belongs to a command that never finished. An explicit
    // cancel is handled before this function (it has no exit status at all).
    if timed_out {
        return 124;
    }
    match code {
        Some(code) if code >= 0 => (code & 0xFF) as u8,
        Some(_) => 1,
        None => 1,
    }
}

fn text(value: &Value, key: &str) -> String {
    match &value[key] {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

// ----------------------------------------------------------------- arguments

fn wants_help(args: &[String]) -> bool {
    args.iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| arg == "-h" || arg == "--help")
}

struct Flags {
    values: Vec<(String, String)>,
    switches: Vec<String>,
    /// Positional arguments (before `--`).
    rest: Vec<String>,
    /// Everything after `--`, never re-joined. `ssh exec` requires exactly one
    /// element here so the documented "verbatim" contract is the only one.
    trailing: Vec<String>,
}

impl Flags {
    fn value(&self, name: &str) -> Option<&str> {
        self.values
            .iter()
            .rev()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn required(&self, name: &str) -> Result<&str, String> {
        match self.value(name) {
            Some(value) if !value.trim().is_empty() => Ok(value),
            _ => Err(format!("--{name} is required")),
        }
    }

    fn switch(&self, name: &str) -> bool {
        self.switches.iter().any(|switch| switch == name)
    }
}

/// Parse `--option value`, `--option=value`, boolean switches and `--` for the
/// remaining command text. Unknown options are rejected so a typo cannot
/// silently change what runs on the remote host.
fn parse_flags(args: &[String], options: &[&str], switches: &[&str]) -> Result<Flags, String> {
    let mut flags = Flags {
        values: Vec::new(),
        switches: Vec::new(),
        rest: Vec::new(),
        trailing: Vec::new(),
    };
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--" {
            flags.trailing.extend_from_slice(&args[index + 1..]);
            break;
        }
        let Some(name) = arg.strip_prefix("--") else {
            flags.rest.push(arg.clone());
            index += 1;
            continue;
        };
        if let Some((key, value)) = name.split_once('=') {
            if !options.contains(&key) {
                return Err(format!("unknown option --{key}"));
            }
            flags.values.push((key.to_string(), value.to_string()));
            index += 1;
            continue;
        }
        if switches.contains(&name) {
            flags.switches.push(name.to_string());
            index += 1;
            continue;
        }
        if !options.contains(&name) {
            return Err(format!("unknown option --{name}"));
        }
        let value = args
            .get(index + 1)
            .ok_or_else(|| format!("--{name} requires a value"))?;
        flags.values.push((name.to_string(), value.clone()));
        index += 2;
    }
    Ok(flags)
}

fn parse_seconds(raw: &str, option: &str) -> Result<u64, String> {
    raw.trim()
        .parse::<u64>()
        .map_err(|_| format!("{option} must be a number of seconds, got `{raw}`"))
}

/// A trimmed option value, or `None` when it is absent or only whitespace.
fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// `--agent` is one of the three shared protocol values. The bridge refuses
/// anything else, so a typo fails here instead of as a remote error.
fn parse_agent(raw: &str) -> Result<&'static str, String> {
    match raw.trim() {
        "pi" => Ok("pi"),
        "codex" => Ok("codex"),
        "custom" => Ok("custom"),
        other => Err(format!(
            "--agent must be pi, codex or custom, got `{other}`"
        )),
    }
}

/// `--sandbox` narrows what the remote agent may touch. An omitted value sends
/// the documented default ([`DEFAULT_AGENT_SANDBOX`]) instead of leaving the
/// choice to the bridge, so `srs` and `srs-mcp` callers do not differ silently.
fn parse_sandbox(raw: Option<&str>) -> Result<&'static str, String> {
    match raw.map(str::trim) {
        None | Some("") => Ok(DEFAULT_AGENT_SANDBOX),
        Some("read-only") => Ok("read-only"),
        Some("workspace-write") => Ok("workspace-write"),
        Some(other) => Err(format!(
            "--sandbox must be read-only or workspace-write, got `{other}`"
        )),
    }
}

/// Shell that runs the `cwd` prefix. `posix` is the default for `task run` and
/// `agent run`; a Windows remote needs `cmd` or `powershell`.
fn parse_shell(raw: Option<&str>) -> Result<Option<String>, String> {
    match raw.map(str::trim) {
        None | Some("") => Ok(None),
        Some(value @ ("posix" | "cmd" | "powershell")) => Ok(Some(value.to_string())),
        Some(other) => Err(format!(
            "--shell must be posix, cmd or powershell, got `{other}`"
        )),
    }
}

/// `30`, `30s`, `5m`, `1h` → seconds.
fn parse_duration(raw: &str) -> Result<u64, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("--ttl must not be empty (use 30s, 5m or 1h)".into());
    }
    let (number, multiplier) = match raw.chars().last() {
        Some('s') => (&raw[..raw.len() - 1], 1),
        Some('m') => (&raw[..raw.len() - 1], 60),
        Some('h') => (&raw[..raw.len() - 1], 3600),
        _ => (raw, 1),
    };
    let value = parse_seconds(number, "--ttl")?;
    if value == 0 {
        return Err("--ttl must be greater than zero".into());
    }
    Ok(value.saturating_mul(multiplier))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tests::{env_guard, EnvGuard};

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    /// A scratch directory inside the cargo target directory: restricted
    /// Windows sandboxes can point `std::env::temp_dir()` at an admin-only
    /// SystemTemp, while the target directory is always writable.
    fn test_dir(label: &str) -> std::path::PathBuf {
        let base = match std::env::var_os("CARGO_TARGET_DIR") {
            Some(dir) => {
                let dir = std::path::PathBuf::from(dir);
                if dir.is_absolute() {
                    dir
                } else {
                    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(dir)
                }
            }
            None => std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target"),
        }
        .join("srs-cli-tests");
        let dir = base.join(format!(
            "{label}-{}-{}",
            std::process::id(),
            crate::agent::tasks::now_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("test dir");
        dir
    }

    #[test]
    fn timestamps_are_utc_iso_8601() {
        assert_eq!(format_timestamp(0), "1970-01-01 00:00:00Z");
        assert_eq!(format_timestamp(1_000_000_000_000), "2001-09-09 01:46:40Z");
        assert_eq!(format_timestamp(1_700_000_000_000), "2023-11-14 22:13:20Z");
        // A leap day is the one date an off-by-one days conversion breaks on.
        assert_eq!(format_timestamp(1_709_164_800_000), "2024-02-29 00:00:00Z");
    }

    #[test]
    fn command_summaries_stay_on_one_bounded_line() {
        assert_eq!(summarise("  echo   ok  "), "echo ok");
        assert_eq!(
            summarise("line one\nline two\tthree"),
            "line one line two three"
        );
        assert_eq!(summarise("   "), "-");
        let long = "x".repeat(200);
        let summary = summarise(&long);
        assert_eq!(summary.len(), 83, "{summary}");
        assert!(summary.ends_with("..."), "{summary}");
        // Multi-byte characters count as one column, not one byte.
        let wide = "命".repeat(100);
        let summary = summarise(&wide);
        assert_eq!(summary.chars().count(), 83, "{summary}");
    }

    #[test]
    fn an_agent_run_request_shows_the_display_and_the_command_that_runs() {
        // `agent.run` stores a prompt-bearing display *and* a command template.
        // For agent=custom the customCommand exists only in the command, so the
        // table line must show both instead of dropping the executable text.
        let item = approvals::PendingApproval {
            id: "apr-5-1".into(),
            method: protocol::METHOD_AGENT_RUN.into(),
            request_id: "srs-5".into(),
            host_id: "conn-1".into(),
            host: "Prod".into(),
            command: Some(
                "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/p.md'; \u{1b}[31mmy-agent --print\u{1b}[0m"
                    .into(),
            ),
            cwd: Some("/srv/app".into()),
            dest: None,
            ttl_sec: Some(300),
            display: Some("Remote agent `custom` on Prod\ncwd: /srv/app".into()),
            created_at: 1,
        };
        let summary = request_summary(&item);
        assert!(
            summary.contains("Remote agent `custom` on Prod cwd: /srv/app"),
            "{summary}"
        );
        assert!(summary.contains(" | cmd: "), "{summary}");
        assert!(summary.contains("my-agent --print"), "{summary}");
        assert!(!summary.contains('\u{1b}'), "{summary}");
        assert_eq!(summary.matches("cmd:").count(), 1, "{summary}");

        // Without a display the command is still shown on its own.
        let mut command_only = item.clone();
        command_only.display = None;
        assert!(request_summary(&command_only).contains("my-agent --print"));
        // Without any of the three, the row is the neutral placeholder.
        let mut empty = item;
        empty.display = None;
        empty.command = None;
        empty.dest = None;
        assert_eq!(request_summary(&empty), "-");
    }

    #[test]
    fn an_agent_run_row_shows_the_prompt_head_before_the_metadata() {
        // The bridge puts the prompt preview directly after the agent/host
        // line; with an 80-column row, a prompt after cwd/model would never be
        // visible in `srs approvals list`.
        let raw = crate::agent::protocol::AgentRunParams {
            host: "Prod".into(),
            agent: "custom".into(),
            prompt: "Fix the failing parser test and report the result".into(),
            cwd: Some("/srv/a/very/long/directory/name/that/would/fill/the/row".into()),
            model: None,
            sandbox: None,
            custom_command: Some("my-agent --print".into()),
            shell: None,
            timeout_sec: None,
        };
        let display = crate::agent::adapters::AgentRequest::parse(&raw)
            .expect("parameters must validate")
            .approval_display("Prod");
        let item = approvals::PendingApproval {
            id: "apr-6-1".into(),
            method: protocol::METHOD_AGENT_RUN.into(),
            request_id: "srs-6".into(),
            host_id: "conn-1".into(),
            host: "Prod".into(),
            command: Some("my-agent --print".into()),
            cwd: None,
            dest: None,
            ttl_sec: Some(300),
            display: Some(display),
            created_at: 1,
        };
        let summary = request_summary(&item);
        assert!(summary.contains("Fix the failing parser"), "{summary}");
        assert!(summary.contains("cmd: my-agent --print"), "{summary}");
        assert!(
            summary.contains("Remote agent `custom` on Prod"),
            "{summary}"
        );
    }

    #[test]
    fn a_net_open_request_is_summarised_by_its_destination() {
        let item = approvals::PendingApproval {
            id: "apr-1-1".into(),
            method: "net.open".into(),
            request_id: "srs-1".into(),
            host_id: "conn-1".into(),
            host: "Prod".into(),
            command: None,
            cwd: None,
            dest: Some("db.internal:5432".into()),
            ttl_sec: Some(600),
            display: None,
            created_at: 1,
        };
        assert_eq!(request_summary(&item), "connect db.internal:5432");
    }

    #[test]
    fn summaries_drop_ansi_sequences_and_control_characters() {
        // A pending document is user-writable; its command must not be able to
        // move the cursor, clear the screen or forge table rows.
        assert_eq!(clean("\u{1b}[31mred\u{1b}[0m"), "red");
        assert_eq!(clean("\u{1b}]0;title\u{7}done"), "done");
        assert_eq!(clean("a\u{7}b\u{0}c"), "abc");
        assert_eq!(clean("one\ntwo\rthree\tfour"), "one two three four");
        assert_eq!(summarise("\u{1b}[2Jecho \u{1b}[1mok\u{1b}[0m"), "echo ok");
        // Escape sequences do not eat the text that follows them.
        assert_eq!(clean("ls \u{1b}[1;31m-l"), "ls -l");
        // Bidi controls are not `char::is_control`, but they can reorder the
        // row around them; they become spaces like the other controls.
        assert_eq!(clean("abc\u{202e}def"), "abc def");
        assert_eq!(summarise("a\u{2067}b\tc"), "a b c");
        for bidi in [
            '\u{200e}', '\u{200f}', '\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}',
            '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}',
        ] {
            let text = format!("a{bidi}b");
            assert!(!clean(&text).contains(bidi), "{bidi:?}: {}", clean(&text));
            assert_eq!(summarise(&text), "a b", "{bidi:?}");
        }
    }

    #[test]
    fn approval_help_keeps_the_human_commands_and_names_the_boundary() {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["approvals", "--help"]), &mut out, &mut err)
            .expect("group-level help must be reachable");
        assert_eq!(code, 0);
        let help = String::from_utf8(out).expect("help output must be UTF-8");
        // Help is wrapped, so assertions run on the flattened text.
        let flat = help.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(help.contains("srs approvals list"), "{help}");
        assert!(help.contains("srs approvals approve <id>"), "{help}");
        assert!(help.contains("srs approvals deny <id>"), "{help}");
        // The human front end is documented as a guard, not a security line…
        assert!(flat.contains("not a security boundary"), "{help}");
        // …and the label it writes is never presented as verified.
        assert!(flat.contains("self-declared"), "{help}");
        assert!(flat.contains("4096 bytes"), "{help}");

        // `srs --help` carries the same boundary next to the same commands.
        let mut out = Vec::new();
        let mut err = Vec::new();
        run(&args(&["--help"]), &mut out, &mut err).expect("help");
        let usage = String::from_utf8(out).expect("usage must be UTF-8");
        let flat = usage.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(usage.contains("srs approvals approve <id>"), "{usage}");
        assert!(flat.contains("not a security sandbox"), "{usage}");
        assert!(flat.contains("not verified"), "{usage}");
    }

    #[test]
    fn approval_reasons_are_bounded_by_bytes_before_anything_is_written() {
        // The budget is bytes, so a wide multi-byte reason is refused even
        // though it is shorter than 4096 characters. No data directory is set:
        // validation must happen before any file lookup.
        let _env = env_guard();
        let too_long = "x".repeat(4097);
        let wide = "命".repeat(2048);
        let escape_heavy = "\"".repeat(4096);
        for (reason, needle) in [
            (too_long.as_str(), "at most 4096 bytes"),
            (wide.as_str(), "at most 4096 bytes"),
            // 4096 quotes need 8192 bytes once escaped, which the decision
            // reader (8 KiB) would never see.
            (escape_heavy.as_str(), "JSON-escaped"),
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error = run(
                &args(&["approvals", "deny", "apr-1-1", "--reason", reason]),
                &mut out,
                &mut err,
            )
            .expect_err("an oversized reason must be refused");
            assert!(error.contains(needle), "{}: {error}", reason.len());
            assert!(out.is_empty(), "{:?}", String::from_utf8_lossy(&out));
        }
        // Exactly at the budget is accepted (nothing is written here because no
        // pending directory exists; the call reports the missing request).
        let at_budget = "x".repeat(4096);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(
            &args(&[
                "approvals",
                "deny",
                "apr-1-1",
                "--reason",
                at_budget.as_str(),
            ]),
            &mut out,
            &mut err,
        )
        .expect_err("no pending request is staged here");
        assert!(!error.contains("--reason"), "{error}");
    }

    #[test]
    fn approval_list_cleans_the_command_and_shows_cwd_and_ttl() {
        use std::fs;

        let _env = env_guard();
        let dir = test_dir("approvals-list");
        let _data_dir = EnvGuard::set("SRS_DATA_DIR", dir.to_str().expect("UTF-8"));
        let queue = approvals::Queue::new(&dir);
        let pending = queue
            .create(approvals::PendingDraft {
                method: "ssh.exec".into(),
                request_id: "srs-9".into(),
                host_id: "conn-prod".into(),
                host: "Prod\u{1b}[0m".into(),
                command: Some("echo \u{1b}[31mred\u{1b}[0m \u{7}done".into()),
                cwd: Some("/srv/app".into()),
                dest: None,
                ttl_sec: Some(600),
                display: None,
            })
            .expect("pending request");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["approvals", "list"]), &mut out, &mut err)
            .expect("approvals list must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        let table = String::from_utf8(out).expect("table must be UTF-8");
        assert!(
            table.contains("ID\tMETHOD\tHOST\tREQUEST\tCWD\tTTL\tCREATED"),
            "{table}"
        );
        assert!(table.contains(&pending.id), "{table}");
        // The command arrives cleaned: no escape byte, no BEL, no fused words.
        assert!(!table.contains('\u{1b}'), "{table:?}");
        assert!(!table.contains('\u{7}'), "{table:?}");
        assert!(table.contains("echo red done"), "{table:?}");
        assert!(table.contains("/srv/app"), "{table}");
        assert!(table.contains("600s"), "{table}");
        assert!(table.contains("Prod"), "{table}");

        let _ = fs::remove_dir_all(&dir);
    }

    // ----------------------------------------------------------------- agent

    /// A scripted stand-in for the bridge: greeting, then the request's echoed
    /// id on every scripted event. Returns the address and the requests it
    /// received, so a test can lock the exact wire contract (`agent.run` and its
    /// camelCase arguments) without the bridge implementation.
    fn fake_bridge(scripts: Vec<Vec<Value>>) -> (String, std::thread::JoinHandle<Vec<Value>>) {
        use std::io::{BufRead as _, Write as _};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener must bind");
        let address = listener.local_addr().expect("loopback address").to_string();
        let handle = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for script in scripts {
                let (mut stream, _) = listener.accept().expect("client must connect");
                stream
                    .write_all(
                        b"{\"id\":\"\",\"event\":\"hello\",\"protocol\":1,\"app\":\"test\",\"transport\":\"tcp\"}\n",
                    )
                    .expect("hello must be written");
                let mut reader = std::io::BufReader::new(stream.try_clone().expect("clone"));
                let mut line = String::new();
                reader.read_line(&mut line).expect("request must arrive");
                let request: Value = serde_json::from_str(line.trim_end()).expect("request JSON");
                requests.push(request.clone());
                for mut event in script {
                    event["id"] = request["id"].clone();
                    let mut encoded = serde_json::to_vec(&event).expect("event must encode");
                    encoded.push(b'\n');
                    stream.write_all(&encoded).expect("event must be written");
                    stream.flush().expect("event must be flushed");
                }
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
            requests
        });
        (address, handle)
    }

    fn agent_task(status: &str, exit_code: Option<i32>) -> Value {
        json!({
            "id": "task-7",
            "hostId": "conn-fixture",
            "host": "Fixture",
            "command": "pi --print",
            "status": status,
            "exitCode": exit_code,
            "signal": null,
            "startedAt": 1,
            "finishedAt": if exit_code.is_some() { json!(2) } else { Value::Null },
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c",
        })
    }

    fn encoded(text: &str) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    #[test]
    fn agent_help_documents_remote_dispatch_and_the_approval_wait() {
        for argv in [vec!["agent", "--help"], vec!["agent", "run", "--help"]] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let code = run(&args(&argv), &mut out, &mut err).expect("help must be reachable");
            assert_eq!(code, 0);
            let help = String::from_utf8(out).expect("help output must be UTF-8");
            let flat = help.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(help.contains("srs agent run --host"), "{help}");
            // Remote dispatch, not a local agent: a local Pi/Codex session hands
            // work over through the same bridge.
            assert!(flat.contains("This is remote dispatch"), "{help}");
            assert!(flat.contains("srs-mcp"), "{help}");
            assert!(flat.contains("srs_agent_run"), "{help}");
            // The prompt bound and the agent/custom-command rule.
            assert!(flat.contains("48 KiB"), "{help}");
            assert!(flat.contains("--custom-command is refused"), "{help}");
            // A custom caller is told how its command reaches the prompt.
            assert!(flat.contains("$SRS_AGENT_PROMPT_FILE"), "{help}");
            assert!(flat.contains("$env:SRS_AGENT_PROMPT_FILE"), "{help}");
            assert!(flat.contains("\"%SRS_AGENT_PROMPT_FILE%\""), "{help}");
            assert!(flat.contains("call wrapper.bat"), "{help}");
            // The prompt preview leads the `display` text, ahead of cwd/model.
            assert!(
                flat.contains("the beginning of the prompt, then cwd, model and sandbox"),
                "{help}"
            );
            assert!(flat.contains("workspace-write"), "{help}");
            // A parked dispatch is a documented wait, not a hang.
            assert!(flat.contains("Approvals queue"), "{help}");
            assert!(flat.contains("approvalTimeoutSec"), "{help}");
            assert!(flat.contains("approval_timeout"), "{help}");
            // --json replaces the stream with the record.
            assert!(flat.contains("does not stream"), "{help}");
        }

        // `srs --help` lists the command next to the policy that can refuse it.
        let mut out = Vec::new();
        let mut err = Vec::new();
        run(&args(&["--help"]), &mut out, &mut err).expect("help");
        let usage = String::from_utf8(out).expect("usage must be UTF-8");
        let flat = usage.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(usage.contains("srs agent run"), "{usage}");
        // The read-only refusal lists every command it stops, `task retry`
        // included: a retry re-runs a command, so it is a write like `task run`.
        assert!(
            flat.contains("refuses ssh exec, net open, task run, task retry and agent run"),
            "{usage}"
        );
        assert!(flat.contains("srs_agent_run"), "{usage}");
    }

    #[test]
    fn agent_run_rejects_bad_arguments_before_anything_runs() {
        let _env = env_guard();
        // No endpoint is configured here, so every case must be decided before
        // the bridge is contacted; reaching it would fail with a different
        // message and hide the validation under test.
        for (argv, needle) in [
            (
                vec!["agent", "run", "--agent", "pi", "--prompt-file", "p.md"],
                "--host is required",
            ),
            (
                vec!["agent", "run", "--host", "web", "--prompt-file", "p.md"],
                "--agent is required",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "claude",
                    "--prompt-file",
                    "p.md",
                ],
                "--agent must be pi, codex or custom, got `claude`",
            ),
            (
                vec!["agent", "run", "--host", "web", "--agent", "pi"],
                "--prompt-file is required",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "custom",
                    "--prompt-file",
                    "p.md",
                ],
                "--agent custom requires --custom-command",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "codex",
                    "--custom-command",
                    "do-it",
                    "--prompt-file",
                    "p.md",
                ],
                "--custom-command is only valid with --agent custom",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "pi",
                    "--prompt-file",
                    "p.md",
                    "--sandbox",
                    "danger-full-access",
                ],
                "--sandbox must be read-only or workspace-write",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "pi",
                    "--prompt-file",
                    "p.md",
                    "--shell",
                    "bash",
                ],
                "--shell must be posix, cmd or powershell",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "pi",
                    "--prompt-file",
                    "p.md",
                    "--timeout",
                    "soon",
                ],
                "--timeout must be a number of seconds",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "pi",
                    "--prompt-file",
                    "p.md",
                    "--prompt",
                    "x",
                ],
                "unknown option --prompt",
            ),
            (
                vec![
                    "agent",
                    "run",
                    "--host",
                    "web",
                    "--agent",
                    "pi",
                    "--prompt-file",
                    "p.md",
                    "extra",
                ],
                "unexpected positional arguments",
            ),
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error = run(&args(&argv), &mut out, &mut err).expect_err("must be a usage error");
            assert!(error.contains(needle), "{argv:?}: {error}");
            assert!(
                out.is_empty(),
                "{argv:?}: {:?}",
                String::from_utf8_lossy(&out)
            );
        }

        // The group names the command it needs.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["agent"]), &mut out, &mut err).expect_err("subcommand required");
        assert!(error.contains("agent run"), "{error}");
        let error =
            run(&args(&["agent", "spawn"]), &mut out, &mut err).expect_err("unknown subcommand");
        assert!(error.contains("agent spawn"), "{error}");
    }

    #[test]
    fn agent_prompts_are_read_locally_and_bounded() {
        use std::fs;

        let _env = env_guard();
        let dir = test_dir("agent-prompt");
        let missing_endpoint = dir.join("missing").join("agent").join("endpoint.json");
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            missing_endpoint.to_str().expect("path must be UTF-8"),
        );

        let agent_run = |prompt: &std::path::Path, json: bool| {
            let mut argv = vec![
                "agent".to_string(),
                "run".to_string(),
                "--host".to_string(),
                "web".to_string(),
                "--agent".to_string(),
                "pi".to_string(),
                "--prompt-file".to_string(),
                prompt.to_string_lossy().into_owned(),
            ];
            if json {
                argv.push("--json".to_string());
            }
            let mut out = Vec::new();
            let mut err = Vec::new();
            let result = run(&argv, &mut out, &mut err);
            (result, out)
        };

        for (name, contents, needle) in [
            ("empty", Vec::new(), "is empty"),
            ("blank", b"  \n\t\n".to_vec(), "is empty"),
            (
                "too-large",
                vec![b'x'; MAX_AGENT_PROMPT_BYTES + 1],
                "accepts at most 49152 bytes (48 KiB)",
            ),
            (
                // 32700 quotes stay under the raw cap but need 65400 bytes once
                // JSON-escaped, which would exceed the bridge's 64 KiB request
                // line. It is refused here, before any connection is opened.
                "escape-heavy",
                "\"".repeat(32700).into_bytes(),
                "once JSON-escaped",
            ),
            ("not-utf8", vec![0xff, 0xfe, 0x00], "is not valid UTF-8"),
        ] {
            let path = dir.join(format!("{name}.md"));
            fs::write(&path, contents).expect("prompt file");
            let (result, out) = agent_run(&path, false);
            let error = result.expect_err("an unusable prompt must be refused");
            assert!(error.contains(needle), "{name}: {error}");
            assert!(
                out.is_empty(),
                "{name}: {:?}",
                String::from_utf8_lossy(&out)
            );
        }

        // A missing file names the option so the typo is visible.
        let missing = dir.join("absent.md");
        let (result, _) = agent_run(&missing, false);
        let error = result.expect_err("a missing prompt file must be refused");
        assert!(error.contains("could not read --prompt-file"), "{error}");

        // Exactly at the bound is accepted: the run then fails at the bridge
        // lookup, which is how this test knows validation passed.
        let at_bound = dir.join("bound.md");
        fs::write(&at_bound, vec![b'x'; MAX_AGENT_PROMPT_BYTES]).expect("prompt file");
        let (result, _) = agent_run(&at_bound, true);
        let error = result.expect_err("no bridge is configured here");
        assert!(error.contains("Could not read agent endpoint"), "{error}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_run_dispatches_the_shared_contract_and_streams_the_task() {
        use std::fs;

        let _env = env_guard();
        let dir = test_dir("agent-run");
        let prompt_path = dir.join("prompt.md");
        fs::write(&prompt_path, "Summarise the failing tests.\n").expect("prompt file");
        let prompt_arg = prompt_path.to_string_lossy().into_owned();

        let (address, server) = fake_bridge(vec![
            vec![
                json!({ "event": "task", "task": agent_task("running", None) }),
                json!({ "event": "stdout", "data": encoded("hello\n") }),
                json!({ "event": "stderr", "data": encoded("warn\n") }),
                json!({ "event": "task", "task": agent_task("succeeded", Some(0)) }),
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false }),
            ],
            vec![
                json!({ "event": "task", "task": agent_task("running", None) }),
                json!({ "event": "stdout", "data": encoded("hidden\n") }),
                json!({ "event": "task", "task": agent_task("succeeded", Some(0)) }),
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false }),
            ],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "agent",
                "run",
                "--host",
                "conn-fixture",
                "--agent",
                "codex",
                "--prompt-file",
                &prompt_arg,
                "--cwd",
                "/srv/app",
                "--model",
                "gpt-5",
                "--sandbox",
                "read-only",
                "--shell",
                "posix",
                "--timeout",
                "90",
            ]),
            &mut out,
            &mut err,
        )
        .expect("agent run must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "hello\n");
        let stderr = String::from_utf8_lossy(&err).into_owned();
        assert!(stderr.contains("task: task-7"), "{stderr}");
        assert!(stderr.contains("warn"), "{stderr}");

        // `--json` keeps stdout for the final record; a custom command is the
        // only agent that may carry one and the default sandbox is sent.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "agent",
                "run",
                "--host",
                "Fixture",
                "--agent",
                "custom",
                "--custom-command",
                "/usr/local/bin/my-agent --print",
                "--prompt-file",
                &prompt_arg,
                "--json",
            ]),
            &mut out,
            &mut err,
        )
        .expect("agent run --json must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        let record: Value = serde_json::from_slice(&out).expect("--json prints the task record");
        assert_eq!(record["id"], "task-7");
        assert_eq!(record["status"], "succeeded");
        assert_eq!(record["exitCode"], 0);
        assert!(
            !String::from_utf8_lossy(&out).contains("hidden"),
            "--json must not mix the stream into the record"
        );
        assert!(String::from_utf8_lossy(&err).contains("task: task-7"));

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_AGENT_RUN);
        let params = &requests[0]["params"];
        assert_eq!(params["host"], "conn-fixture");
        assert_eq!(params["agent"], "codex");
        assert_eq!(params["prompt"], "Summarise the failing tests.\n");
        assert_eq!(params["cwd"], "/srv/app");
        assert_eq!(params["model"], "gpt-5");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["shell"], "posix");
        assert!(params["customCommand"].is_null(), "{params}");
        assert_eq!(params["timeoutSec"], 90);

        assert_eq!(requests[1]["method"], protocol::METHOD_AGENT_RUN);
        let custom = &requests[1]["params"];
        assert_eq!(custom["agent"], "custom");
        assert_eq!(custom["customCommand"], "/usr/local/bin/my-agent --print");
        assert_eq!(custom["sandbox"], DEFAULT_AGENT_SANDBOX);
        assert!(custom["cwd"].is_null(), "{custom}");
        assert!(custom["model"].is_null(), "{custom}");
        assert!(custom["shell"].is_null(), "{custom}");
        assert!(custom["timeoutSec"].is_null(), "{custom}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_run_maps_the_exit_status_and_reports_a_missing_record() {
        use std::fs;

        let _env = env_guard();
        let dir = test_dir("agent-exit");
        let prompt_path = dir.join("prompt.md");
        fs::write(&prompt_path, "do the thing\n").expect("prompt file");
        let prompt_arg = prompt_path.to_string_lossy().into_owned();

        let (address, server) = fake_bridge(vec![
            // A non-zero remote status is the process exit code, as for task run.
            vec![
                json!({ "event": "task", "task": agent_task("running", None) }),
                json!({ "event": "task", "task": agent_task("failed", Some(3)) }),
                json!({ "event": "exit", "code": 3, "signal": null, "timedOut": false }),
            ],
            // `--json` promises a record; a stream without one is an error
            // instead of an empty stdout that parses to nothing.
            vec![json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "agent",
                "run",
                "--host",
                "web",
                "--agent",
                "pi",
                "--prompt-file",
                &prompt_arg,
            ]),
            &mut out,
            &mut err,
        )
        .expect("a failing agent task still answers");
        assert_eq!(code, 3, "stderr: {}", String::from_utf8_lossy(&err));

        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(
            &args(&[
                "agent",
                "run",
                "--host",
                "web",
                "--agent",
                "pi",
                "--prompt-file",
                &prompt_arg,
                "--json",
            ]),
            &mut out,
            &mut err,
        )
        .expect_err("--json needs a task record");
        assert!(error.contains("without sending a task record"), "{error}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------- task cancel (M1b-6)

    /// `srs task cancel` sends the documented request and prints the bridge's
    /// admission; a refusal (`task_not_running`) is a bridge error.
    #[test]
    fn task_cancel_sends_the_task_id_and_reports_the_result() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![
            vec![json!({
                "event": "result",
                "data": { "id": "task-7", "status": "cancel_requested" },
            })],
            vec![json!({
                "event": "result",
                "data": { "id": "task-7", "status": "cancel_requested" },
            })],
            vec![json!({
                "event": "error",
                "code": "task_not_running",
                "message": "Task task-7 is not running in this agent bridge",
            })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "cancel", "task-7"]), &mut out, &mut err)
            .expect("a running task must be cancellable");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        let text = String::from_utf8(out).expect("output must be UTF-8");
        assert!(text.contains("id: task-7"), "{text}");
        assert!(text.contains("status: cancel_requested"), "{text}");

        // `--json` prints the same result as JSON.
        let mut out = Vec::new();
        let mut err = Vec::new();
        run(
            &args(&["task", "cancel", "task-7", "--json"]),
            &mut out,
            &mut err,
        )
        .expect("--json must succeed");
        let value: Value = serde_json::from_slice(&out).expect("--json prints the result");
        assert_eq!(value["id"], "task-7");
        assert_eq!(value["status"], "cancel_requested");

        // A task that is not running is a bridge error with its own code.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task", "cancel", "task-7"]), &mut out, &mut err)
            .expect_err("a refused cancel must be an error");
        assert!(error.contains("task_not_running"), "{error}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 3, "{requests:?}");
        for request in &requests {
            assert_eq!(request["method"], protocol::METHOD_TASK_CANCEL);
            assert_eq!(request["params"]["id"], "task-7");
        }
    }

    /// A cancelled stream is reported clearly and exits 130, taking precedence
    /// over the remote status and a timeout marker, for `task run` and
    /// `agent run` alike.
    #[test]
    fn a_cancelled_task_exits_130_and_says_so() {
        use std::fs;

        let _env = env_guard();
        let dir = test_dir("task-cancelled-exit");
        let prompt_path = dir.join("prompt.md");
        fs::write(&prompt_path, "stop me\n").expect("prompt file");
        let prompt_arg = prompt_path.to_string_lossy().into_owned();

        let (address, server) = fake_bridge(vec![
            // The cancel flag wins over this exit code and timeout marker.
            vec![
                json!({ "event": "task", "task": agent_task("running", None) }),
                json!({ "event": "task", "task": agent_task("cancelled", None) }),
                json!({ "event": "exit", "code": 3, "signal": null, "timedOut": true, "cancelled": true }),
            ],
            // The agent viewer follows the same rule, and `--json` still prints
            // the final record before answering 130.
            vec![
                json!({ "event": "task", "task": agent_task("running", None) }),
                json!({ "event": "task", "task": agent_task("cancelled", None) }),
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false, "cancelled": true }),
            ],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&["task", "run", "--host", "web", "--command", "sleep 30"]),
            &mut out,
            &mut err,
        )
        .expect("a cancelled task still answers");
        assert_eq!(code, EXIT_CANCELLED);
        let stderr = String::from_utf8_lossy(&err).into_owned();
        assert!(stderr.contains("srs: task cancelled"), "{stderr}");
        assert!(!stderr.contains("timed out"), "{stderr}");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "agent",
                "run",
                "--host",
                "web",
                "--agent",
                "pi",
                "--prompt-file",
                &prompt_arg,
                "--json",
            ]),
            &mut out,
            &mut err,
        )
        .expect("a cancelled agent run still answers");
        assert_eq!(code, EXIT_CANCELLED);
        assert!(String::from_utf8_lossy(&err).contains("srs: task cancelled"));
        let record: Value = serde_json::from_slice(&out).expect("--json prints the record");
        assert_eq!(record["status"], "cancelled");
        assert!(record["exitCode"].is_null(), "{record}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_TASK_RUN);
        assert_eq!(requests[1]["method"], protocol::METHOD_AGENT_RUN);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn task_cancel_is_documented_and_the_group_names_it() {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "cancel", "--help"]), &mut out, &mut err)
            .expect("help must be reachable");
        assert_eq!(code, 0);
        let help = String::from_utf8(out).expect("help output must be UTF-8");
        assert!(help.contains("srs task cancel <task-id>"), "{help}");
        let flat = help.split_whitespace().collect::<Vec<_>>().join(" ");
        // The stop contract a caller has to know is in the help itself.
        assert!(flat.contains("cancel_requested"), "{help}");
        assert!(flat.contains("task_not_running"), "{help}");
        assert!(flat.contains("cancelled"), "{help}");

        // The group names the new subcommand in both of its errors.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task"]), &mut out, &mut err).expect_err("usage error");
        assert!(error.contains("run|status|logs|cancel"), "{error}");
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task", "stop"]), &mut out, &mut err).expect_err("usage error");
        assert!(error.contains("task cancel"), "{error}");

        // `srs --help` lists the command and the policy that can refuse it.
        let mut out = Vec::new();
        let mut err = Vec::new();
        run(&args(&["--help"]), &mut out, &mut err).expect("usage");
        let usage = String::from_utf8(out).expect("usage must be UTF-8");
        let flat = usage.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(usage.contains("srs task cancel <task-id>"), "{usage}");
        assert!(flat.contains("and task cancel"), "{usage}");
        assert!(flat.contains("task cancel is never parked"), "{usage}");
    }

    // --------------------------------- task retry / followed logs (M1b-7)

    /// A retry is a new run of the recorded command, so it streams exactly like
    /// `task run`: the fresh id once on stderr, stdout/stderr verbatim, and the
    /// same exit mapping (130 cancelled, 124 timed out, else the remote status).
    /// The request names the original task and nothing else.
    #[test]
    fn task_retry_sends_the_task_id_and_streams_the_new_run() {
        let _env = env_guard();
        let mut new_task = agent_task("running", None);
        new_task["id"] = json!("task-9");
        let (address, server) = fake_bridge(vec![
            // A failed retry keeps the remote status and both output streams.
            vec![
                json!({ "event": "task", "task": new_task.clone() }),
                json!({ "event": "stdout", "data": encoded("retried\n") }),
                json!({ "event": "stderr", "data": encoded("warn\n") }),
                json!({ "event": "task", "task": agent_task("failed", Some(3)) }),
                json!({ "event": "exit", "code": 3, "signal": null, "timedOut": false, "cancelled": false }),
            ],
            vec![
                json!({ "event": "task", "task": new_task.clone() }),
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false, "cancelled": true }),
            ],
            vec![
                json!({ "event": "task", "task": new_task.clone() }),
                json!({ "event": "exit", "code": null, "signal": null, "timedOut": true, "cancelled": false }),
            ],
            // A record that may not be retried answers its own code.
            vec![json!({
                "event": "error",
                "code": protocol::CODE_TASK_NOT_RETRYABLE,
                "message": "Task task-7 is still running, so it cannot be retried; only a finished task can be re-run",
            })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "retry", "task-7"]), &mut out, &mut err)
            .expect("a retried task still answers");
        assert_eq!(code, 3, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "retried\n");
        let stderr = String::from_utf8_lossy(&err).into_owned();
        // The *new* id is the one a caller can follow, not the retried record.
        assert!(stderr.contains("task: task-9"), "{stderr}");
        assert!(stderr.contains("warn"), "{stderr}");

        // A cancel wins over any status and the timeout marker.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "retry", "task-7"]), &mut out, &mut err)
            .expect("a cancelled retry still answers");
        assert_eq!(code, EXIT_CANCELLED);
        let stderr = String::from_utf8_lossy(&err).into_owned();
        assert!(stderr.contains("srs: task cancelled"), "{stderr}");
        assert!(!stderr.contains("timed out"), "{stderr}");

        // A bridge timeout is 124, whether or not a status came with it.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "retry", "task-7"]), &mut out, &mut err)
            .expect("a timed out retry still answers");
        assert_eq!(code, 124);
        assert!(String::from_utf8_lossy(&err).contains("timed out"));

        // A refused retry is a bridge error naming its code and message.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task", "retry", "task-7"]), &mut out, &mut err)
            .expect_err("a refused retry must be an error");
        assert!(error.contains("task_not_retryable"), "{error}");
        assert!(error.contains("is still running"), "{error}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 4, "{requests:?}");
        for request in &requests {
            assert_eq!(request["method"], protocol::METHOD_TASK_RETRY);
            // The retry carries only the id: the bridge reads the command, cwd,
            // shell and timeout from the record it is re-running.
            assert_eq!(request["params"], json!({ "id": "task-7" }));
        }
    }

    /// `task logs` without `--follow` stays the one-shot snapshot every caller
    /// has always got (only the id on the wire, always exit 0); `--follow` asks
    /// for the streamed form and reports the task's own end.
    #[test]
    fn task_logs_is_a_snapshot_and_follow_reports_the_task_end() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![
            // A snapshot of a *failed* task still exits 0; `task status` is
            // where the record is read.
            vec![
                json!({ "event": "stdout", "data": encoded("old line\n") }),
                json!({ "event": "exit", "code": 7, "signal": null, "timedOut": false, "cancelled": false }),
            ],
            // --follow: the existing log, then what the task appends, then its
            // own exit status.
            vec![
                json!({ "event": "stdout", "data": encoded("first\n") }),
                json!({ "event": "stdout", "data": encoded("more\n") }),
                json!({ "event": "task", "task": agent_task("failed", Some(5)) }),
                json!({ "event": "exit", "code": 5, "signal": null, "timedOut": false, "cancelled": false }),
            ],
            // A followed task that was cancelled exits 130 and says so.
            vec![
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false, "cancelled": true }),
            ],
            // A followed task the bridge timed out exits 124.
            vec![
                json!({ "event": "exit", "code": null, "signal": null, "timedOut": true, "cancelled": false }),
            ],
            // An unknown id is a bridge error, followed or not.
            vec![json!({
                "event": "error",
                "code": protocol::CODE_NOT_FOUND,
                "message": "Task task-7 was not found",
            })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["task", "logs", "task-7"]), &mut out, &mut err)
            .expect("a snapshot must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "old line\n");
        assert!(err.is_empty(), "{}", String::from_utf8_lossy(&err));

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&["task", "logs", "task-7", "--follow"]),
            &mut out,
            &mut err,
        )
        .expect("a followed log must succeed");
        assert_eq!(code, 5, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "first\nmore\n");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&["task", "logs", "task-7", "--follow"]),
            &mut out,
            &mut err,
        )
        .expect("a cancelled follow still answers");
        assert_eq!(code, EXIT_CANCELLED);
        let stderr = String::from_utf8_lossy(&err).into_owned();
        assert!(stderr.contains("srs: task cancelled"), "{stderr}");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&["task", "logs", "task-7", "--follow"]),
            &mut out,
            &mut err,
        )
        .expect("a timed out follow still answers");
        assert_eq!(code, 124);
        assert!(String::from_utf8_lossy(&err).contains("timed out"));

        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(
            &args(&["task", "logs", "task-7", "--follow"]),
            &mut out,
            &mut err,
        )
        .expect_err("an unknown task must be an error");
        assert!(error.contains("not_found"), "{error}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 5, "{requests:?}");
        for request in &requests {
            assert_eq!(request["method"], protocol::METHOD_TASK_LOGS);
        }
        // The default request is the historical one: no `follow` key at all, so
        // a bridge that predates it answers the same snapshot.
        assert_eq!(requests[0]["params"], json!({ "id": "task-7" }));
        assert!(
            requests[0]["params"].get("follow").is_none(),
            "{}",
            requests[0]
        );
        for request in &requests[1..] {
            assert_eq!(request["params"], json!({ "id": "task-7", "follow": true }));
        }
    }

    /// Both new spellings are in the help the CLI already points at, and a
    /// mistyped argument is refused before anything reaches the bridge.
    #[test]
    fn task_retry_and_following_logs_are_documented_and_validated() {
        let _env = env_guard();
        for argv in [
            vec!["task", "retry", "--help"],
            vec!["task", "logs", "--help"],
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let code = run(&args(&argv), &mut out, &mut err).expect("help must be reachable");
            assert_eq!(code, 0);
            let help = String::from_utf8(out).expect("help output must be UTF-8");
            let flat = help.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(help.contains("srs task retry <task-id>"), "{help}");
            assert!(
                help.contains("srs task logs <task-id> [--follow]"),
                "{help}"
            );
            assert!(flat.contains("retryOf"), "{help}");
            assert!(flat.contains("task_not_retryable"), "{help}");
            assert!(flat.contains("`--follow` keeps the stream open"), "{help}");
        }

        // `srs --help` lists both, with the exit status --follow reports.
        let mut out = Vec::new();
        let mut err = Vec::new();
        run(&args(&["--help"]), &mut out, &mut err).expect("usage");
        let usage = String::from_utf8(out).expect("usage must be UTF-8");
        let flat = usage.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(usage.contains("srs task retry <task-id>"), "{usage}");
        assert!(
            usage.contains("srs task logs <task-id> [--follow]"),
            "{usage}"
        );
        assert!(flat.contains("--follow"), "{usage}");

        // A retry takes no host/command (they come from the record) and exactly
        // one task id; an unknown option is still a local error.
        for (argv, needle) in [
            (vec!["task", "retry"], "usage: srs task retry <task-id>"),
            (
                vec!["task", "retry", "task-7", "task-8"],
                "usage: srs task retry <task-id>",
            ),
            (
                vec!["task", "retry", "task-7", "--host", "web"],
                "unknown option --host",
            ),
            (
                vec!["task", "retry", "task-7", "--command", "ls"],
                "unknown option --command",
            ),
            (
                vec!["task", "logs"],
                "usage: srs task logs <task-id> [--follow]",
            ),
            (
                vec!["task", "logs", "task-7", "task-8"],
                "usage: srs task logs <task-id> [--follow]",
            ),
            (
                vec!["task", "logs", "task-7", "--verbose"],
                "unknown option --verbose",
            ),
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error = run(&args(&argv), &mut out, &mut err).expect_err("a usage error");
            assert!(error.contains(needle), "{argv:?}: {error}");
            assert!(
                out.is_empty(),
                "{argv:?}: {:?}",
                String::from_utf8_lossy(&out)
            );
        }

        // The group's own errors name retry as one of the subcommands.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task"]), &mut out, &mut err).expect_err("usage error");
        assert!(error.contains("run|status|logs|cancel|retry"), "{error}");
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = run(&args(&["task", "again"]), &mut out, &mut err).expect_err("usage error");
        assert!(error.contains("`task retry`"), "{error}");
    }
}
