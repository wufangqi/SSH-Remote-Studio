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
//! Exit codes: the remote command's exit status for `ssh exec` / `task run`
//! (124 when the bridge timed the command out), 0 on success, 1 for a bridge or
//! usage error. `run` returns `Err` for those failures; the wrapper prints
//! `srs: <message>` to stderr.

use std::io::Write;

use serde_json::{json, Value};

use crate::agent::approvals;
use crate::agent::client::{self, AgentClient};
use crate::agent::protocol::{self, Event};

pub const USAGE: &str = "\
srs — local agent bridge for SSH Remote Studio

Usage:
  srs hosts list [--json]
  srs ssh exec --host <id|name> [--timeout <seconds>] -- <command>
  srs net open --host <id|name> --dest <host:port> [--ttl <duration>]
  srs task run --host <id|name> --command <command> [--cwd <dir>] [--shell posix|cmd|powershell] [--timeout <seconds>]
  srs task status <task-id> [--json]
  srs task logs <task-id>
  srs approvals list [--json]
  srs approvals approve <id> [--by <label>]
  srs approvals deny <id> [--reason <text>] [--by <label>]
  srs --version

Options:
  --timeout <seconds>   Wall-clock limit; 0 means no limit (default 300).
  --ttl <duration>      Stop the forward after 30, 30s, 5m or 1h. Without
                        --ttl the bridge applies its default (600s, or the
                        policy's network.maxTtlSec).
  --shell <name>        Shell that runs the --cwd prefix for `task run`:
                        posix (default), cmd or powershell. A Windows remote
                        needs `--shell cmd` or `--shell powershell`.
  --json                Print the raw JSON result instead of a table.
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
  config.json) on every request. mode \"read-only\" refuses ssh exec, net open
  and task run while hosts list, task status, task logs and ping stay available;
  mode \"ask\" runs the same host/command/network rules and then parks an
  allowed write request in agent/approvals/pending/ until a human answers it
  (approvalTimeoutSec, default 300, then approval_timeout). `srs approvals`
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
`task run` is a persistent task: it keeps running (and keeps writing its log)
after srs exits, and `srs task status/logs` can still reach it.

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
srs task logs <task-id>

`task run` persists the record and its logs in the app data directory, prints
`task: <id>` on stderr and streams the output. It is a persistent task: if srs
exits (or is killed), the command keeps running and keeps writing its log, and
`task status`/`task logs` still reach it. Output is budgeted (64 MiB, shared by
the log files); past that the command is stopped and the task is recorded with
status error.

`--command` is one argument, handed to the remote shell verbatim.

`--cwd` runs the command from that remote directory. The default `--shell posix`
produces `cd '<dir>' && <command>`, which is what a Unix host understands. A
Windows remote needs `--shell cmd` (`cd /d \"<dir>\" && <command>`) or
`--shell powershell` (`Set-Location -LiteralPath '<dir>'; <command>`).

On Git Bash/MSYS2 the local shell may rewrite a POSIX path like /srv/app into a
Windows path before srs sees it. Quote it or set MSYS2_ARG_CONV_EXCL='*' when
passing --cwd, or invoke srs from cmd/PowerShell.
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

`list` prints id, method, host, a one-line command summary and the creation
time; `--json` prints the complete pending documents. `approve` allows the
waiting request, `deny` refuses it (an optional --reason is shown to the agent
and kept in the decision, at most 4096 bytes). --by labels who decided (default
cli; the app writes ui). The label is self-declared: it is recorded for the
audit trail, not verified. An answer is written through a temporary file and
renamed into place, so the bridge never reads half a decision.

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
        "approvals" => approvals(&args[1..], out),
        other => Err(format!("unknown command `{other}`\n\n{USAGE}")),
    }
}

fn hosts(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    let Some(sub) = args.first() else {
        return Err("usage: srs hosts list [--json]".into());
    };
    if sub != "list" {
        return Err(format!("unknown command `hosts {sub}`; expected `hosts list`"));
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
        other => Err(format!("unknown command `ssh {other}`; expected `ssh exec`")),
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
            } => {
                if let Some(signal) = signal {
                    emit_line(err, &format!("srs: remote command terminated by signal {signal}"))?;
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
        other => Err(format!("unknown command `net {other}`; expected `net open`")),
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
        return Err("usage: srs task run|status|logs ...".into());
    };
    match sub.as_str() {
        "run" => task_run(&args[1..], out, err),
        "status" => task_status(&args[1..], out),
        "logs" => task_logs(&args[1..], out),
        other => Err(format!(
            "unknown command `task {other}`; expected `task run`, `task status` or `task logs`"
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
            "unexpected positional arguments; pass the whole command via --command \"...\""
                .into(),
        );
    }
    let host = flags.required("host")?.to_string();
    let command = flags.required("command")?.to_string();
    let cwd = flags.value("cwd").map(str::to_string);
    let shell = match flags.value("shell").map(str::trim) {
        None | Some("") => None,
        Some(value @ ("posix" | "cmd" | "powershell")) => Some(value.to_string()),
        Some(other) => {
            return Err(format!(
                "--shell must be posix, cmd or powershell, got `{other}`"
            ))
        }
    };
    let timeout = match flags.value("timeout") {
        Some(raw) => Some(parse_seconds(raw, "--timeout")?),
        None => None,
    };
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_TASK_RUN,
        json!({ "host": host, "command": command, "cwd": cwd, "shell": shell, "timeoutSec": timeout }),
    )?;
    let mut announced = false;
    loop {
        let envelope = client.read_for(&id)?;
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
            } => {
                if let Some(signal) = signal {
                    emit_line(err, &format!("srs: remote command terminated by signal {signal}"))?;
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

fn task_logs(args: &[String], out: &mut dyn Write) -> Result<u8, String> {
    if wants_help(args) {
        emit(out, TASK_HELP.as_bytes())?;
        return Ok(0);
    }
    let flags = parse_flags(args, &[], &[])?;
    let task_id = flags
        .rest
        .first()
        .ok_or_else(|| "usage: srs task logs <task-id>".to_string())?
        .clone();
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_LOGS, json!({ "id": task_id }))?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Stdout { data } => write_stream(out, &data)?,
            Event::Exit { .. } => return Ok(0),
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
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
        let host = if host.is_empty() { "-".to_string() } else { host };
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
fn request_summary(item: &approvals::PendingApproval) -> String {
    if let Some(command) = item.command.as_deref() {
        return summarise(command);
    }
    if let Some(dest) = item.dest.as_deref() {
        return format!("connect {}", clean(dest));
    }
    "-".to_string()
}

/// Strip terminal control material from text a request wrote: ANSI escape
/// sequences (CSI `ESC [ …`, OSC `ESC ] …`) and every other control character.
/// A pending document is user-writable, so a command such as
/// `echo -e "\e[2J"` must not clear the reader's screen or forge table rows.
/// Tab/newline/carriage return collapse to a space instead of vanishing, so
/// words on either side do not fuse.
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
        let character = if character.is_whitespace() { ' ' } else { character };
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

pub(crate) fn exit_code_of(code: Option<i32>, timed_out: bool) -> u8 {
    // A timeout is authoritative: whatever exit status the server reported
    // before the deadline belongs to a command that never finished.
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
        assert_eq!(summarise("line one\nline two\tthree"), "line one line two three");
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
            &args(&["approvals", "deny", "apr-1-1", "--reason", at_budget.as_str()]),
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
}
