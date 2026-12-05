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

use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;

use base64::Engine;
use serde_json::{json, Value};

use crate::agent::protocol::{self, Envelope, Event, Request};
use crate::agent::{self, EndpointInfo};

pub const USAGE: &str = "\
srs — local agent bridge for SSH Remote Studio

Usage:
  srs hosts list [--json]
  srs ssh exec --host <id|name> [--timeout <seconds>] -- <command>
  srs net open --host <id|name> --dest <host:port> [--ttl <duration>]
  srs task run --host <id|name> --command <command> [--cwd <dir>] [--shell posix|cmd|powershell] [--timeout <seconds>]
  srs task status <task-id> [--json]
  srs task logs <task-id>
  srs --version

Options:
  --timeout <seconds>   Wall-clock limit; 0 means no limit (default 300).
  --ttl <duration>      Stop the forward after 30, 30s, 5m or 1h.
  --shell <name>        Shell that runs the --cwd prefix for `task run`:
                        posix (default), cmd or powershell. A Windows remote
                        needs `--shell cmd` or `--shell powershell`.
  --json                Print the raw JSON result instead of a table.

Environment:
  SRS_AGENT_ENDPOINT    agent/endpoint.json path, its data directory, or an
                        IP:port (127.0.0.1 only)
  SRS_AGENT_TOKEN       Token override (required with an IP:port endpoint)
  SRS_DATA_DIR          Data directory to probe for the endpoint descriptor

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
session or stopping the forward in the UI. --ttl closes it earlier.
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
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_NET_OPEN,
        json!({ "host": host, "dest": dest, "ttlSec": ttl }),
    )?;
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
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|error| format!("the agent sent invalid base64 output: {error}"))?;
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

// -------------------------------------------------------------------- client

struct AgentClient {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    endpoint: EndpointInfo,
    next_id: u64,
}

impl AgentClient {
    fn connect() -> Result<Self, String> {
        let endpoint = agent::load_endpoint()?;
        let stream = TcpStream::connect(&endpoint.address).map_err(|error| {
            format!(
                "cannot reach the SSH Remote Studio agent at {} ({error}); start the app or set SRS_AGENT_ENDPOINT",
                endpoint.address
            )
        })?;
        let _ = stream.set_nodelay(true);
        let reader = BufReader::new(
            stream
                .try_clone()
                .map_err(|error| format!("could not open the agent connection: {error}"))?,
        );
        let mut client = Self {
            reader,
            writer: stream,
            endpoint,
            next_id: 1,
        };
        match client.read()?.event {
            Event::Hello {
                protocol, transport, ..
            } => {
                if protocol != protocol::PROTOCOL_VERSION {
                    return Err(format!(
                        "the app speaks agent protocol {protocol}, this CLI speaks {}; update both",
                        protocol::PROTOCOL_VERSION
                    ));
                }
                if transport != "tcp" {
                    return Err(format!("unsupported agent transport `{transport}`"));
                }
            }
            other => return Err(format!("unexpected agent greeting: {other:?}")),
        }
        Ok(client)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<String, String> {
        let id = format!("srs-{}", self.next_id);
        self.next_id += 1;
        let request = Request {
            id: id.clone(),
            method: method.to_string(),
            params,
            token: self.endpoint.token.clone(),
        };
        let mut line = serde_json::to_vec(&request)
            .map_err(|error| format!("could not encode the request: {error}"))?;
        line.push(b'\n');
        self.writer
            .write_all(&line)
            .and_then(|_| self.writer.flush())
            .map_err(|error| format!("could not send the request: {error}"))?;
        Ok(id)
    }

    fn read(&mut self) -> Result<Envelope, String> {
        let mut line = String::new();
        let read = self
            .reader
            .read_line(&mut line)
            .map_err(|error| format!("the agent connection failed: {error}"))?;
        if read == 0 {
            return Err("the app closed the agent connection".into());
        }
        serde_json::from_str(line.trim_end())
            .map_err(|error| format!("the agent sent an unreadable message: {error}"))
    }

    /// Read until the event belongs to `id`. Events for other ids cannot
    /// appear on a single-request connection, so this only skips noise.
    fn read_for(&mut self, id: &str) -> Result<Envelope, String> {
        loop {
            let envelope = self.read()?;
            if envelope.id == id {
                return Ok(envelope);
            }
        }
    }
}