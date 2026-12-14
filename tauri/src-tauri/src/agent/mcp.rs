//! `srs-mcp` — Model Context Protocol server over stdio (M1a).
//!
//! The server is a translation layer, not a second implementation of the
//! bridge: every tool call becomes one request on the existing loopback IPC
//! (see [`crate::agent::protocol`]), so the app keeps ownership of connections,
//! credentials, forwards and task records. stdout carries protocol JSON only;
//! diagnostics go to stderr.
//!
//! Read-only tools (`srs_hosts_list`, `srs_profiles_list`,
//! `srs_runtimes_list` without `probe`, `srs_task_status`, `srs_task_list`,
//! `srs_task_logs`) work out of the box.
//! Tools that change a remote host (`srs_ssh_exec`,
//! `srs_net_open`, `srs_task_run`, `srs_agent_run`, `srs_task_cancel`,
//! `srs_task_retry`) require the server to be started with `--allow-exec`;
//! without it they stay listed (so a client can explain why) but every call
//! returns an MCP tool error.
//!
//! A policy in mode `"ask"` parks a call until a human answers it in the app.
//! That wait is not silent: the bridge's `notice` events (the approval request,
//! output-limit warnings) are written to stderr as `srs-mcp: …` while the tool
//! is still running. Approval is a guard against accidental writes plus an
//! audit trail, never a security sandbox, and this server offers no way to
//! approve its own call.
//!
//! `srs_task_run` and `srs_agent_run` do not wait for the command: they answer
//! as soon as the app has created the task record, because the task keeps
//! running in the app after the MCP call (and even after `srs-mcp` exits).
//! Progress and output are read back through `srs_task_status` and
//! `srs_task_logs`, so one long task never blocks the single stdio loop that
//! has to answer `ping` and those polls.
//!
//! Resource limits: one request line is capped at [`MAX_LINE_BYTES`], a tool
//! result buffers at most [`OUTPUT_CAP_BYTES`] of remote output per stream
//! (`truncated: true` instead of growing without bound), one process holds at
//! most [`MAX_ACTIVE_FORWARDS`] port forwards, and a forward whose caller did
//! not name a TTL gets the bridge default (600 seconds, or the policy's
//! `maxTtlSec`). The default deliberately lives on the bridge side: sending a
//! number from here would fight a smaller policy maximum. An agent prompt is
//! capped at [`MAX_AGENT_PROMPT_BYTES`], the same bound `srs agent run`
//! enforces, and at [`MAX_AGENT_PROMPT_ESCAPED_BYTES`] once JSON-escaped: the
//! wire line is capped at 64 KiB, so an escape-heavy prompt is refused here
//! instead of being sent as a line the bridge answers with `bad_request` before
//! closing the connection.

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::agent::approvals;
use crate::agent::cli::{json_escaped_len, MAX_AGENT_PROMPT_BYTES, MAX_AGENT_PROMPT_ESCAPED_BYTES};
use crate::agent::client::{self, AgentClient};
use crate::agent::profiles;
use crate::agent::protocol::{self, Event};
use crate::agent::tasks;

/// MCP revision this server answers. A client asking for another revision
/// (older or newer) is told which one the server speaks instead of having its
/// request echoed back: echoing an unknown revision claims support the server
/// does not have.
pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
/// One JSON-RPC message is one line. A request larger than this is refused
/// instead of being buffered without bound.
pub const MAX_LINE_BYTES: usize = 1024 * 1024;
/// Remote output kept per stream (stdout, stderr, task log). Everything after
/// this is discarded and reported as truncated.
pub const OUTPUT_CAP_BYTES: usize = 1024 * 1024;
/// Forwards one `srs-mcp` process may hold at once. Each one keeps a bridge
/// connection (and a loopback listener in the app) alive, so the count is
/// bounded instead of growing with the conversation.
pub const MAX_ACTIVE_FORWARDS: usize = 4;
/// `srs_agent_run` raw prompt bound as a JSON schema can state it. `maxLength`
/// counts Unicode characters, while the bridge enforces
/// [`MAX_AGENT_PROMPT_BYTES`] UTF-8 bytes and then [`MAX_AGENT_PROMPT_ESCAPED_BYTES`]
/// after JSON escaping. 48 KiB / 4 bytes per character is the largest raw
/// character count that cannot exceed the byte budget, so a client honouring the
/// schema never builds a prompt the bridge refuses for its raw size; an
/// escape-heavy prompt is still checked at runtime, because a client is free to
/// ignore `maxLength`.
pub const MAX_AGENT_PROMPT_CHARS: usize = MAX_AGENT_PROMPT_BYTES / 4;
pub const SERVER_NAME: &str = "srs-mcp";

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

/// Tools that change a remote host and therefore need `--allow-exec`.
const GATED_TOOLS: [&str; 6] = [
    "srs_ssh_exec",
    "srs_net_open",
    "srs_task_run",
    "srs_agent_run",
    "srs_task_cancel",
    "srs_task_retry",
];

pub const USAGE: &str = "\
srs-mcp — MCP server for SSH Remote Studio (stdio)

Usage:
  srs-mcp [--allow-exec]

Options:
  --allow-exec   Enable the tools that change a remote host: srs_ssh_exec,
                 srs_net_open, srs_task_run, srs_agent_run, srs_task_cancel and
                 srs_task_retry.
                 Without it they are still listed by tools/list but every
                 tools/call fails with an MCP tool error. srs_hosts_list,
                 srs_profiles_list, srs_runtimes_list (without probe),
                 srs_task_status, srs_task_list and srs_task_logs are always
                 available.
  --help         Print this help.
  --version      Print the version.

The server speaks line-delimited JSON-RPC 2.0 over stdin/stdout and drives the
running SSH Remote Studio app through the same loopback agent bridge as `srs`
(SRS_AGENT_ENDPOINT and SRS_DATA_DIR apply). stdout carries protocol JSON only;
diagnostics go to stderr.

Policy:
  The target app's agent-policy.json is enforced on the bridge. mode
  \"read-only\" refuses srs_ssh_exec, srs_net_open, srs_task_run, srs_agent_run,
  srs_task_cancel and srs_task_retry; the read-only methods (srs_hosts_list,
  srs_profiles_list, srs_runtimes_list without probe, srs_task_status,
  srs_task_list, srs_task_logs) and the bridge's own ping stay available.
  mode \"ask\" runs the same host, command and destination rules and then parks
  a write call in agent/approvals/pending/ until a human answers it in the
  app's Approvals panel (approvalTimeoutSec, default 300 seconds): the call can
  block until then, fails with approval_timeout when nobody answers, and a
  refusal arrives as code policy_denied with reason approval_denied.
  srs_task_cancel is never parked, even in ask mode: stopping a runaway task
  must not wait for a person, though the task's host rules still apply. Host,
  command and destination rules can refuse a call, and each decision is
  appended to logs/agent-audit.jsonl unless the policy sets \"audit\": false
  (the rules still apply, only the trail stops). An empty allow list means no
  restriction.

  An approval is a guard against accidental writes and an audit trail, not a
  security sandbox: pending and decision files are plain files the local user
  (or anything acting as that user) can write, and srs-mcp never approves its
  own call. A tool call in ask mode can wait up to approvalTimeoutSec, so the
  MCP host must allow a call to block that long instead of failing it as a
  hung call; srs-mcp reports the wait on stderr as \"srs-mcp: …\".

  This is an advisory guard, not a sandbox: the policy matches host, command and
  destination strings (case-insensitive substrings) inside the app's own
  process, so a call it permits can still do something nobody intended. Real
  isolation has to happen on the remote host.

srs_task_run returns as soon as the task starts; poll srs_task_status and
srs_task_logs for progress and output. With detached true the command runs in a
detached runner on the remote host (command.sh/run.sh under
~/.srs/tasks/<task-id>, started with nohup), so it survives the app exiting and
the record names its remotePid and remoteDir; that form supports only a POSIX
shell on a Linux/macOS remote, and shell cmd or powershell is refused as
validation. srs_agent_run dispatches an Agent task
(pi, codex or a custom command) the same way: the answer carries the task id
only, stdout/stderr stay in the task log, and an ask-mode dispatch waits for a
person before the task exists. That policy gates only the start: the remote
agent's own behaviour is outside it, and for agent custom, customCommand is a
command line the remote host runs as given and reads the uploaded prompt from
SRS_AGENT_PROMPT_FILE ($SRS_AGENT_PROMPT_FILE for shell posix,
$env:SRS_AGENT_PROMPT_FILE for powershell, \"%SRS_AGENT_PROMPT_FILE%\" for cmd,
where the path is substituted into the command that runs; a wrapper .bat also
sees the variable but needs `call wrapper.bat` or `cmd /c wrapper.bat` to
return). With a cwd, shell cmd runs
`cd /d <dir> || exit /b 1 & set ... & <command>`, so a failed cd ends the script
before the command runs and the command is never wrapped in a `( ... )` group;
an unquoted `(` or `)` in it is ordinary text. In ask mode the person answering
sees the agent, host, a bounded prompt preview, then cwd, model and sandbox,
because the bridge writes that summary into the pending request's display text;
the prompt itself is capped at 49152 UTF-8 bytes, which the schema states as
12288 characters (JSON Schema counts characters, the bridge validates bytes and
JSON-escapes the text). srs_net_open keeps at most 4 forwards per process;
when ttlSec is omitted the bridge applies its default (600 seconds, or the
policy's maxTtlSec, which may also refuse a TTL that is too long).

srs_profiles_list lists the stored Agent Profiles (agent-profiles.json in the
app data directory) as { \"profiles\": [...], \"error\": ... }, the same payload
the app's profile page reads. It is read-only and local: no --allow-exec, no
bridge connection and no policy; a file that cannot be parsed is answered as an
empty list plus error and is never rewritten. A profile names an agent and
default model, sandbox, shell, cwd, timeout and customCommand, and carries
instructions. srs_agent_run accepts its id as profileId: the profile fills only
what the call left out, its instructions are put in front of the prompt as a
<profile instructions: name> block, explicit arguments win, and an omitted agent
is filled by the profile.

srs_task_cancel asks the app to stop a task that is still running in its
bridge; it answers cancel_requested at once, the task closes its SSH channel,
and its record ends as cancelled with no exit code. Only a task that is
actually running can be stopped: one that finished, or a running record left
by a bridge that is gone, answers task_not_running, and stopping is best effort
by closing the channel (no process-tree kill).

srs_task_retry re-runs one finished ordinary task from its own record: the new
task gets a fresh id, the original record is left exactly as it was, and the
new one carries retryOf pointing at it. Only a task that ended failed,
cancelled, timeout, error or interrupted can be retried; a running or
succeeded task, an unknown id and an agent task are refused (an agent prompt is
never persisted, so there is nothing to re-run). A retry is not a policy
bypass: the record's host and command go through the same host/command rules,
the same mode \"ask\" approval and the same audit trail as the original run, and
it answers at once like srs_task_run.

srs_task_list lists the persisted task records, newest first, as
{ \"tasks\": [...] } — the same payload `srs task list --json` prints. It is
read-only: the bridge scans its own task directory, so it works in mode
\"read-only\", never loads a profile and never opens SSH. Records of a host the
policy refuses are omitted before the limit. limit defaults to 50
and accepts 1..=200 (an out-of-range limit is an argument error, not a clamp);
host matches the record's saved host id or its recorded host text exactly and
case-sensitively; status accepts running, succeeded, failed, timeout, error,
cancelled and interrupted (leading and trailing whitespace is trimmed first).
Use srs_task_status for one record's detail and srs_task_logs for its output.
";

/// Run one `srs-mcp` invocation. `input` is stdin, `out` is stdout (protocol
/// JSON only) and `err` receives diagnostics. The returned value is the process
/// exit code; `Err` is a usage or transport failure the wrapper reports.
pub fn run(
    args: &[String],
    input: &mut dyn BufRead,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<u8, String> {
    let mut allow_exec = false;
    for arg in args {
        match arg.as_str() {
            "--allow-exec" => allow_exec = true,
            "-h" | "--help" | "help" => {
                emit(out, USAGE)?;
                return Ok(0);
            }
            "-V" | "--version" | "version" => {
                emit(
                    out,
                    &format!("{SERVER_NAME} {}\n", env!("CARGO_PKG_VERSION")),
                )?;
                return Ok(0);
            }
            other => {
                return Err(format!(
                    "unknown option `{other}`; expected --allow-exec\n\n{USAGE}"
                ))
            }
        }
    }
    // stderr is the only place a log line may go: stdout is the protocol.
    let state = if allow_exec {
        "exec tools enabled"
    } else {
        "exec tools disabled (pass --allow-exec to enable them)"
    };
    let _ = writeln!(
        err,
        "{SERVER_NAME} {} on stdio; {state}",
        env!("CARGO_PKG_VERSION")
    );
    serve_with(input, out, err, allow_exec)?;
    Ok(0)
}

/// Serve MCP messages until EOF. Public so tests can drive the whole protocol
/// through in-memory streams; the process wrapper is `src/bin/srs_mcp.rs`.
///
/// Each call gets its own [`Context`]: the forward budget is per served session
/// (one process serves exactly one), so tests and callers never share state.
/// Diagnostics (a bridge `notice`, for example an approval request) go to the
/// process stderr; this variant exists for callers that already own that stream.
pub fn serve(input: &mut dyn BufRead, out: &mut dyn Write, allow_exec: bool) -> Result<(), String> {
    let mut err = std::io::stderr();
    serve_with(input, out, &mut err, allow_exec)
}

/// [`serve`] with an explicit diagnostics stream. stdout carries protocol JSON
/// only, so anything a human or host log should see — above all the "waiting
/// for approval" notice — is written to `err` instead of being dropped.
pub fn serve_with(
    input: &mut dyn BufRead,
    out: &mut dyn Write,
    err: &mut dyn Write,
    allow_exec: bool,
) -> Result<(), String> {
    let context = Context {
        allow_exec,
        active_forwards: Arc::new(AtomicUsize::new(0)),
    };
    loop {
        match read_line(input)? {
            None => return Ok(()),
            Some(Incoming::Overlong) => write_error(
                out,
                &Value::Null,
                INVALID_REQUEST,
                &format!(
                    "Invalid Request: message exceeds the {} byte line limit",
                    MAX_LINE_BYTES
                ),
            )?,
            Some(Incoming::Line(line)) => {
                // JSON-RPC allows horizontal whitespace between messages; a
                // blank line is not a message and must not become a parse
                // error for clients that trail an extra newline.
                if line.iter().all(|byte| byte.is_ascii_whitespace()) {
                    continue;
                }
                handle_line(&line, out, err, &context)?;
            }
        }
    }
}

/// Per-`serve` state. `active_forwards` counts the port forwards this session
/// still holds open; each detached forward thread owns one count and gives it
/// back when it ends, so a failed or expired forward frees its slot.
struct Context {
    allow_exec: bool,
    active_forwards: Arc<AtomicUsize>,
}

// ------------------------------------------------------------------ framing

enum Incoming {
    Line(Vec<u8>),
    /// The line was longer than [`MAX_LINE_BYTES`]; it was drained and dropped.
    Overlong,
}

/// Read one `\n`-terminated line without ever buffering more than the cap. An
/// over-long line is consumed up to its newline so the stream stays in sync.
fn read_line(input: &mut dyn BufRead) -> Result<Option<Incoming>, String> {
    let mut bytes = Vec::new();
    let mut overlong = false;
    loop {
        let buffer = input
            .fill_buf()
            .map_err(|error| format!("could not read stdin: {error}"))?;
        if buffer.is_empty() {
            if overlong {
                return Ok(Some(Incoming::Overlong));
            }
            return Ok(if bytes.is_empty() {
                None
            } else {
                Some(Incoming::Line(bytes))
            });
        }
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let buffer_len = buffer.len();
        let chunk = match newline {
            Some(index) => &buffer[..index],
            None => buffer,
        };
        if !overlong {
            if bytes.len() + chunk.len() > MAX_LINE_BYTES {
                overlong = true;
                bytes.clear();
                bytes.shrink_to_fit();
            } else {
                bytes.extend_from_slice(chunk);
            }
        }
        input.consume(newline.map_or(buffer_len, |index| index + 1));
        if newline.is_some() {
            return Ok(Some(if overlong {
                Incoming::Overlong
            } else {
                Incoming::Line(bytes)
            }));
        }
    }
}

// --------------------------------------------------------------- dispatching

fn handle_line(
    raw: &[u8],
    out: &mut dyn Write,
    err: &mut dyn Write,
    context: &Context,
) -> Result<(), String> {
    let trimmed = raw.trim_ascii_end();
    match serde_json::from_slice::<Value>(trimmed) {
        Ok(message) => handle_message(message, out, err, context),
        Err(error) => write_error(
            out,
            &Value::Null,
            PARSE_ERROR,
            &format!("Parse error: {error}"),
        ),
    }
}

fn handle_message(
    message: Value,
    out: &mut dyn Write,
    err: &mut dyn Write,
    context: &Context,
) -> Result<(), String> {
    let Value::Object(object) = message else {
        return write_error(
            out,
            &Value::Null,
            INVALID_REQUEST,
            "Invalid Request: expected a JSON object",
        );
    };
    // `id` presence separates a request from a notification. `null` is echoed
    // as-is because the protocol allows an explicit null id. A notification is
    // never answered, not even to report that it was malformed.
    let Some(id) = object.get("id").cloned() else {
        return Ok(());
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return write_error(
            out,
            &id,
            INVALID_REQUEST,
            "Invalid Request: jsonrpc must be \"2.0\"",
        );
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return write_error(
            out,
            &id,
            INVALID_REQUEST,
            "Invalid Request: method must be a string",
        );
    };
    let params = object.get("params").cloned().unwrap_or(Value::Null);

    // `initialized` is a notification; if a client sends it as a request it
    // still gets an (empty) answer instead of hanging.
    if method == "notifications/initialized" {
        return write_result(out, &id, json!({}));
    }

    match method {
        "initialize" => write_result(out, &id, initialize_result()),
        "ping" => write_result(out, &id, json!({})),
        "tools/list" => write_result(out, &id, json!({ "tools": tools_json() })),
        "tools/call" => call_tools(&id, &params, out, err, context),
        other => write_error(
            out,
            &id,
            METHOD_NOT_FOUND,
            &format!("Method not found: {other}"),
        ),
    }
}

/// Answer the handshake with the one revision this server implements. The
/// client's `protocolVersion` is deliberately not echoed: doing so would claim
/// support for a revision whose rules the server does not follow.
fn initialize_result() -> Value {
    json!({
        "protocolVersion": DEFAULT_PROTOCOL_VERSION,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
        "instructions": "Tools drive the running SSH Remote Studio app. srs_hosts_list, srs_profiles_list, srs_runtimes_list (without probe), srs_task_status, srs_task_list and srs_task_logs are read-only; srs_ssh_exec, srs_net_open, srs_task_run, srs_agent_run, srs_task_cancel and srs_task_retry change a remote host and only work when srs-mcp was started with --allow-exec. The app's agent-policy.json can refuse any of these calls (mode \"read-only\" refuses the changing tools but keeps srs_hosts_list, srs_profiles_list, srs_runtimes_list (without probe), srs_task_status, srs_task_list, srs_task_logs and ping available); a refusal is reported as a tool error naming the rule. mode \"ask\" instead parks a changing call until a human answers it in the app's Approvals panel (approvalTimeoutSec, default 300s): the call can block until then, a refusal arrives as code policy_denied with reason approval_denied, and an unanswered call fails with approval_timeout. srs_task_cancel is never parked, even in ask mode: stopping a runaway task must not wait for a person, though the task's host rules still apply. Give the host's tool timeout enough room for that wait. An approval is a guard against accidental writes and an audit trail, not a security sandbox: the queue is plain files the local user can write, and srs-mcp cannot approve its own call. The policy is advisory string matching inside the app, not a sandbox. srs_task_run returns as soon as the task starts; poll srs_task_status/srs_task_logs for its output. With detached true the app starts the command in a detached runner on the remote host instead (command.sh and run.sh below ~/.srs/tasks/<task-id>, started with nohup), so it also survives the app exiting; the record then carries remotePid and remoteDir, and only a POSIX shell on a Linux/macOS remote is supported (shell cmd or powershell is refused as validation). srs_agent_run dispatches an Agent task to a remote host (agent pi, codex, claude, cursor-agent, qoderclicn or custom): it likewise returns the task id and status at once, its stdout/stderr are read back with srs_task_logs, and in ask mode the dispatch waits for a human before the remote agent starts. profileId names a stored Agent Profile from srs_profiles_list: the profile fills only the fields the call left out (agent included), its instructions are put in front of the prompt as a <profile instructions: name> block, and explicit arguments win; a profile problem is answered before any SSH dial. The policy gates only that start: what the remote agent does afterwards on that host is outside the app's policy, and with agent custom, customCommand is exactly a command line the remote host runs as given and reads the uploaded prompt from SRS_AGENT_PROMPT_FILE ($SRS_AGENT_PROMPT_FILE for shell posix, $env:SRS_AGENT_PROMPT_FILE for powershell, \"%SRS_AGENT_PROMPT_FILE%\" for cmd, where the path is substituted into the command that runs; a wrapper .bat also sees the variable but needs `call wrapper.bat` or `cmd /c wrapper.bat` to return). With a cwd, shell cmd runs `cd /d <dir> || exit /b 1 & set ... & <command>`, so a failed cd ends the script before the command and the command is not wrapped in a `( ... )` group. A parked srs_agent_run shows the approver the agent, host, a bounded prompt preview, then cwd, model and sandbox, because the bridge writes that summary into the pending request's display text. The prompt is capped at 49152 UTF-8 bytes, and at 49152 bytes again once JSON-escaped (the request line is capped at 64 KiB); the schema states the raw bound as 12288 characters because JSON Schema counts characters while the bridge validates bytes. srs_net_open uses 600 seconds when ttlSec is omitted, unless the policy caps it with maxTtlSec. srs_task_cancel stops a task that is still running in the app's bridge: it answers cancel_requested at once, the task closes its SSH channel and its record ends as cancelled with no exit code, and the log written so far is kept. Only a running task can be stopped; one that finished, or a running record left by a bridge that is gone, answers task_not_running. Stopping is best effort by closing the channel; there is no process-tree kill. A detached task is read and stopped through its remote runner: srs_task_status reconciles a running record with the runner's state files (a still-running or missing state keeps it running and only refreshes lastCheckedAt while the runner pid answers kill -0, a pid the host no longer has closes the record as interrupted without an exit code, and an unreachable host or a failed check is an error that leaves the record untouched), a terminal state closes the record with the runner's own exit code and finish time (timeout and cancelled have none), srs_task_logs returns a bounded tail of the remote log and never follows it (a detached log can be followed with `srs task logs --follow`), and srs_task_cancel reconciles first and writes the runner's cancel file only while the run is still open (a run that already ended answers task_not_running, a failed reconcile is an error and writes nothing), so the record ends cancelled only once the runner's own state is read back. srs_task_retry re-runs one finished ordinary task from its own record and answers at once like srs_task_run: only a task that ended failed, cancelled, timeout, error or interrupted can be retried, while a running or succeeded task, an unknown id and an agent task are refused because an agent prompt is never persisted; the new task carries retryOf, the original record is left unchanged, and the retry goes through the same host/command rules, ask-mode approval and audit trail as the first run. srs_task_list lists persisted task records newest first as { tasks: [...] }, the same payload `srs task list --json` prints: it is read-only (mode \"read-only\" allows it), never resolves a profile or opens SSH, defaults to 50 records and accepts limit 1..=200, matches host against the record's saved id or recorded text exactly, and accepts the documented status words only. srs_runtimes_list lists the built-in Codex/Pi dispatchers, the structured CLIs it can dispatch once detected on a host, and the stored custom definitions; without probe it is read-only and never connects, while probe true with host runs the fixed detection scripts there (command -v plus --version for codex, pi, claude, cursor-agent, qoderclicn, gemini, then a login-shell pass through $SHELL -ilc for any candidate the non-interactive PATH missed, skipped for shells other than bash/zsh/sh/dash/ksh), which needs --allow-exec and follows the policy's host rules. srs_profiles_list lists the stored Agent Profiles as { profiles: [...], error? }: a local file read that needs no --allow-exec, never connects and never reads the policy, and a file that cannot be parsed is answered as an empty list plus error without rewriting it."
    })
}

fn call_tools(
    id: &Value,
    params: &Value,
    out: &mut dyn Write,
    err: &mut dyn Write,
    context: &Context,
) -> Result<(), String> {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return write_error(
            out,
            id,
            INVALID_PARAMS,
            "Invalid params: tools/call requires a `name` string",
        );
    };
    let arguments = match params.get("arguments") {
        None | Some(Value::Null) => json!({}),
        Some(Value::Object(map)) => Value::Object(map.clone()),
        Some(_) => {
            return write_error(
                out,
                id,
                INVALID_PARAMS,
                "Invalid params: `arguments` must be an object",
            )
        }
    };
    match call_tool(name, &arguments, err, context) {
        Ok(result) => write_result(out, id, result.to_json()),
        Err(ToolError::UnknownTool) => write_error(
            out,
            id,
            INVALID_PARAMS,
            &format!("Invalid params: unknown tool `{name}`"),
        ),
        Err(ToolError::InvalidParams(message)) => write_error(
            out,
            id,
            INVALID_PARAMS,
            &format!("Invalid params: {message}"),
        ),
    }
}

// ---------------------------------------------------------------------- tools

struct ToolResult {
    text: String,
    is_error: bool,
}

impl ToolResult {
    fn json(value: &Value) -> Self {
        Self {
            text: serde_json::to_string(value)
                .unwrap_or_else(|error| format!("could not encode the result: {error}")),
            is_error: false,
        }
    }

    fn text(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            is_error: false,
        }
    }

    /// A structured failure: the caller gets the payload it would have seen on
    /// success (already captured output, flags) plus `error`/`code`, marked as
    /// an MCP tool error.
    fn json_error(value: &Value) -> Self {
        Self {
            text: serde_json::to_string(value)
                .unwrap_or_else(|error| format!("could not encode the result: {error}")),
            is_error: true,
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self {
            text: message.into(),
            is_error: true,
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "content": [{ "type": "text", "text": self.text }],
            "isError": self.is_error,
        })
    }
}

enum ToolError {
    UnknownTool,
    InvalidParams(String),
}

fn invalid(message: impl Into<String>) -> ToolError {
    ToolError::InvalidParams(message.into())
}

/// Run one tool. Argument problems are protocol-level invalid params; anything
/// the bridge reports is a tool result with `isError: true`, so one failing
/// call never takes the server down. `err` carries diagnostics only.
fn call_tool(
    name: &str,
    args: &Value,
    err: &mut dyn Write,
    context: &Context,
) -> Result<ToolResult, ToolError> {
    if GATED_TOOLS.contains(&name) && !context.allow_exec {
        return Ok(ToolResult::error(format!(
            "{SERVER_NAME}: `{name}` is disabled because the server was started without --allow-exec. \
             Restart srs-mcp with --allow-exec to run commands that change a remote host."
        )));
    }
    match name {
        "srs_hosts_list" => Ok(finish(hosts_list())),
        "srs_runtimes_list" => {
            let host = optional_string(args, "host")?
                .map(|host| host.trim().to_string())
                .filter(|host| !host.is_empty());
            let probe = optional_bool(args, "probe")?.unwrap_or(false);
            if probe && !context.allow_exec {
                return Ok(ToolResult::error(format!(
                    "{SERVER_NAME}: `srs_runtimes_list` with probe is disabled because the server was started without --allow-exec. \
                     Restart srs-mcp with --allow-exec to detect CLIs on a remote host."
                )));
            }
            if probe && host.is_none() {
                return Err(invalid("`probe` needs `host`"));
            }
            Ok(finish(runtimes_list(host.as_deref(), probe)))
        }
        "srs_profiles_list" => Ok(finish(profiles_list())),
        "srs_ssh_exec" => {
            let host = required_string(args, "host")?;
            let command = required_string(args, "command")?;
            let timeout = optional_u64(args, "timeoutSec")?;
            Ok(finish(ssh_exec(host, command, timeout, err)))
        }
        "srs_net_open" => {
            let host = required_string(args, "host")?;
            let dest = required_string(args, "dest")?;
            let ttl = optional_u64(args, "ttlSec")?;
            Ok(finish(net_open(host, dest, ttl, context, err)))
        }
        "srs_task_run" => {
            let host = required_string(args, "host")?;
            let command = required_string(args, "command")?;
            let cwd = optional_string(args, "cwd")?;
            let shell = optional_shell(args)?;
            let timeout = optional_u64(args, "timeoutSec")?;
            let detached = optional_bool(args, "detached")?;
            Ok(finish(task_run(
                host,
                command,
                cwd.as_deref(),
                shell.as_deref(),
                timeout,
                detached,
                err,
            )))
        }
        "srs_agent_run" => {
            let host = required_string(args, "host")?;
            let agent = optional_agent(args)?;
            // Neither field is required on its own: a stored profile names the
            // agent. At least one has to be there, or the request could never
            // become a run.
            let profile_id = optional_string(args, "profileId")?
                .map(|profile_id| profile_id.trim().to_string())
                .filter(|profile_id| !profile_id.is_empty());
            if agent.is_none() && profile_id.is_none() {
                return Err(invalid(
                    "`agent` or `profileId` is required: name the agent to dispatch, or a stored profile that names one",
                ));
            }
            let prompt = required_string(args, "prompt")?;
            // The schema says maxLength, but a client is free to ignore it: the
            // bound is enforced here so an oversized prompt never reaches the
            // bridge.
            if prompt.len() > MAX_AGENT_PROMPT_BYTES {
                return Err(invalid(format!(
                    "`prompt` is {} bytes; an agent prompt accepts at most {MAX_AGENT_PROMPT_BYTES} bytes (48 KiB)",
                    prompt.len()
                )));
            }
            // The request line carries the JSON-escaped prompt and is capped at
            // 64 KiB. A prompt of quotes/backslashes can pass the raw bound and
            // still overflow that line, which the bridge answers with
            // `bad_request` before closing the connection; refuse it here
            // instead.
            let escaped = json_escaped_len(prompt)
                .ok_or_else(|| invalid("`prompt` could not be JSON-encoded"))?;
            if escaped > MAX_AGENT_PROMPT_ESCAPED_BYTES {
                return Err(invalid(format!(
                    "`prompt` needs {escaped} bytes once JSON-escaped; an agent prompt accepts at most {MAX_AGENT_PROMPT_ESCAPED_BYTES} bytes (remove quotes, backslashes or control characters)"
                )));
            }
            let cwd = optional_string(args, "cwd")?;
            let model = optional_string(args, "model")?;
            let sandbox = optional_sandbox(args)?;
            let shell = optional_shell(args)?;
            let custom_command = optional_string(args, "customCommand")?;
            // The pairing is the shared contract, checked locally when the
            // caller named the agent. With only `profileId` the effective agent
            // is the profile's, so the bridge checks the pairing after it
            // resolves the profile and the explicit arguments.
            if let Some(agent) = agent {
                match (agent, custom_command.is_some()) {
                    ("custom", false) => {
                        return Err(invalid(
                            "`customCommand` is required when `agent` is custom",
                        ))
                    }
                    ("custom", true) => {}
                    (_, true) => {
                        return Err(invalid(
                            "`customCommand` is only valid when `agent` is custom; the built-in agents run their own command",
                        ))
                    }
                    (_, false) => {}
                }
            }
            let timeout = optional_u64(args, "timeoutSec")?;
            Ok(finish(agent_run(
                host,
                agent.unwrap_or(""),
                prompt,
                profile_id.as_deref(),
                cwd.as_deref(),
                model.as_deref(),
                sandbox.as_deref(),
                shell.as_deref(),
                custom_command.as_deref(),
                timeout,
                err,
            )))
        }
        "srs_task_status" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_status(task_id)))
        }
        "srs_task_list" => {
            // Validated here as well as on the bridge: an out-of-range limit or
            // a misspelled status is a protocol-level argument error, not a
            // tool result that looks like an empty list. The filters are
            // trimmed first, so `" running "` is accepted exactly like the CLI
            // and the bridge accept it instead of failing as a typo.
            let limit = optional_u64(args, "limit")?;
            if let Some(limit) = limit {
                tasks::validate_list_limit(limit).map_err(invalid)?;
            }
            let host = optional_string(args, "host")?
                .map(|host| host.trim().to_string())
                .filter(|host| !host.is_empty());
            let status = optional_string(args, "status")?
                .map(|status| status.trim().to_string())
                .filter(|status| !status.is_empty());
            if let Some(status) = status.as_deref() {
                tasks::validate_list_status(status).map_err(invalid)?;
            }
            Ok(finish(task_list(
                limit,
                host.as_deref(),
                status.as_deref(),
            )))
        }
        "srs_task_logs" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_logs(task_id, err)))
        }
        "srs_task_cancel" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_cancel(task_id)))
        }
        "srs_task_retry" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_retry(task_id, err)))
        }
        _ => Err(ToolError::UnknownTool),
    }
}

/// Bridge failures (including "app not running") are tool errors, not
/// protocol errors: the MCP session stays usable.
fn finish(result: Result<ToolResult, String>) -> ToolResult {
    match result {
        Ok(result) => result,
        Err(message) => ToolResult::error(message),
    }
}

fn required_string<'a>(args: &'a Value, name: &str) -> Result<&'a str, ToolError> {
    match args.get(name).and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => Ok(value),
        Some(_) => Err(invalid(format!("`{name}` must not be empty"))),
        None => Err(invalid(format!(
            "missing required string argument `{name}`"
        ))),
    }
}

fn optional_string(args: &Value, name: &str) -> Result<Option<String>, ToolError> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(invalid(format!("`{name}` must be a string"))),
    }
}

fn optional_u64(args: &Value, name: &str) -> Result<Option<u64>, ToolError> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(Some)
            .ok_or_else(|| invalid(format!("`{name}` must be a non-negative integer"))),
        Some(_) => Err(invalid(format!("`{name}` must be a non-negative integer"))),
    }
}

fn optional_bool(args: &Value, name: &str) -> Result<Option<bool>, ToolError> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid(format!("`{name}` must be a boolean"))),
    }
}

fn optional_shell(args: &Value) -> Result<Option<String>, ToolError> {
    match args.get("shell") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) if matches!(value.as_str(), "posix" | "cmd" | "powershell") => {
            Ok(Some(value.clone()))
        }
        Some(Value::String(value)) => Err(invalid(format!(
            "`shell` must be posix, cmd or powershell, got `{value}`"
        ))),
        Some(_) => Err(invalid("`shell` must be a string")),
    }
}

fn optional_sandbox(args: &Value) -> Result<Option<String>, ToolError> {
    match args.get("sandbox") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) if matches!(value.as_str(), "read-only" | "workspace-write") => {
            Ok(Some(value.clone()))
        }
        Some(Value::String(value)) => Err(invalid(format!(
            "`sandbox` must be read-only or workspace-write, got `{value}`"
        ))),
        Some(_) => Err(invalid("`sandbox` must be a string")),
    }
}

/// `agent` is optional now: a stored profile may name it. An absent, `null` or
/// blank value is "not provided"; any other value must be one of the shared
/// protocol ids, so a typo fails here instead of as a remote error.
fn optional_agent(args: &Value) -> Result<Option<&str>, ToolError> {
    match args.get("agent") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if value.trim().is_empty() => Ok(None),
        Some(Value::String(value)) => match value.as_str() {
            value @ ("pi" | "codex" | "claude" | "cursor-agent" | "qoderclicn" | "custom") => {
                Ok(Some(value))
            }
            _ => Err(invalid(format!(
                "`agent` must be pi, codex, claude, cursor-agent, qoderclicn or custom, got `{value}`"
            ))),
        },
        Some(_) => Err(invalid("`agent` must be a string")),
    }
}

// ------------------------------------------------------------- tool schemas

fn tools_json() -> Value {
    json!([
        {
            "name": "srs_hosts_list",
            "description": "List the saved SSH hosts of the running SSH Remote Studio app. Read-only: returns id, name, address, username, auth type, host-key policy and credential presence flags; passwords, passphrases and key material are never exposed.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_runtimes_list",
            "description": "List the agent runtimes the app knows: the built-in Codex/Pi dispatchers, the runtime inventory (the structured CLIs it can dispatch once probe detects them on a host) and the custom definitions, as { builtins: [{kind, name, command}], runtimes: [{id, name, command, family, source, dispatchable, structured, capabilities, minVersion, envPrefix}], custom: [...agent-runtimes.json entries], customError? }. Without probe it is read-only and never connects. With probe true and host set, fixed detection scripts run on that host (command -v plus the first --version line for codex, pi, claude, cursor-agent, qoderclicn and gemini; when a candidate is missing, a second pass through the remote login shell $SHELL -ilc reads the profile-only PATH, and is skipped for shells other than bash/zsh/sh/dash/ksh) and the answer is added as { probe: { hostId, entries: [{cmd, path, version, source}] } }, where source is path or loginShell: that requires srs-mcp to be started with --allow-exec, and agent-policy.json host rules apply. A runtime listed here is inventory, not permission: dispatching still goes through srs_agent_run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name to detect CLIs on; required when probe is true." },
                    "probe": { "type": "boolean", "description": "Detect installed CLIs on host. Requires --allow-exec." }
                },
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_profiles_list",
            "description": "List the stored Agent Profiles as { profiles: [...], error? }. Read-only and local: it reads agent-profiles.json in the app data directory, needs no --allow-exec, never connects and never reads the policy. Each profile carries id, name, description?, agent, model?, sandbox, shell, cwd?, timeoutSec?, customCommand?, instructions and revision. Pass an id as profileId to srs_agent_run to let it fill that dispatch's missing fields. A file that cannot be parsed answers an empty list plus error and is never rewritten.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_ssh_exec",
            "description": "Run one command on a saved host through the app's existing SSH session and credentials, and wait for it to finish. The command text reaches the remote shell verbatim (pipes, redirects and quoting work as typed). stdout/stderr are captured up to 1 MiB each; longer output is flagged with stdoutTruncated/stderrTruncated. A non-zero exitCode is still a successful tool result: check exitCode (a timeout reports timedOut and no exit code; the app's 8 MiB output budget ends the call as an error that still keeps the captured output). Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name." },
                    "command": { "type": "string", "description": "Command text handed to the remote shell verbatim; not split or re-quoted." },
                    "timeoutSec": { "type": "integer", "minimum": 0, "description": "Wall-clock limit in seconds; 0 means no limit, omitted uses the app default (300)." }
                },
                "required": ["host", "command"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        },
        {
            "name": "srs_net_open",
            "description": "Open a loopback -L forward through a saved host and return its 127.0.0.1 endpoint. The forward lives in the app (and stays open) until its TTL expires, the SSH session or the forward row is closed, or srs-mcp exits. When ttlSec is omitted (or 0) the bridge applies its default of 600 seconds, or the policy's maxTtlSec when that is set; a policy may also refuse an explicit TTL that is longer than its maximum. This srs-mcp process holds at most 4 forwards at once, so let one expire (or restart srs-mcp) before opening more. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name." },
                    "dest": { "type": "string", "description": "host:port reached from the remote side of the connection." },
                    "ttlSec": { "type": "integer", "minimum": 0, "description": "Close the forward after this many seconds. Omitted or 0 leaves the default to the bridge (600s, or the policy's maxTtlSec); a TTL above the policy maximum is refused." }
                },
                "required": ["host", "dest"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true }
        },
        {
            "name": "srs_task_run",
            "description": "Start a persistent task on a saved host and return immediately with its task id and status. Poll srs_task_status for progress and srs_task_logs for the output; this call does not wait for the command and does not return its stdout/stderr. The task keeps running in the app after the call returns (and after srs-mcp exits), so the record and logs stay reachable. With detached true the app starts the command in a detached runner on the remote host instead: it uploads command.sh/run.sh below the remote user's ~/.srs/tasks/<task-id> (0700) and starts it with nohup, so the command also survives the app exiting, and the returned record carries detached, runtime \"remote-detached\", remotePid and remoteDir. Detached runs support only a POSIX shell on a Linux/macOS remote: shell cmd or powershell is refused as validation. host may also be `local` (this machine): no SSH session is opened, the command line goes to the shell named by shell, an omitted cwd is ~/.srs/sessions (created on demand), an explicit one must be absolute and already exist, detached is refused as validation, and the gate adds localMode (agent-policy.json, default read-only) to the host/command rules. Either way the answer is the first task record; a failure to start arrives as a tool error and leaves no id. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name." },
                    "command": { "type": "string", "description": "Command text handed to the remote shell verbatim." },
                    "cwd": { "type": "string", "description": "Remote directory the command runs from." },
                    "shell": { "type": "string", "enum": ["posix", "cmd", "powershell"], "description": "Shell that runs the cwd prefix: posix (default), cmd or powershell for a Windows remote. detached only accepts posix." },
                    "timeoutSec": { "type": "integer", "minimum": 0, "description": "Wall-clock limit in seconds; 0 means no limit, omitted uses the app default (300)." },
                    "detached": { "type": "boolean", "description": "Start the command in a detached remote runner that outlives the app. POSIX shell only (Linux/macOS); cmd and powershell are refused. The record then carries remotePid/remoteDir, timeoutSec is enforced by the runner itself (default 300, 0 = no limit), and srs_task_run returns as soon as the runner is up." }
                },
                "required": ["host", "command"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        },
        {
            "name": "srs_agent_run",
            "description": "Dispatch an Agent task to a saved host, or to `local` (this machine), and return immediately with its task id and status. The prompt is handed to the agent there: agent pi, codex, claude, cursor-agent or qoderclicn run their own fixed command, agent custom runs the command given in customCommand (required for custom, refused for the built-in agents). Set profileId to a stored Agent Profile from srs_profiles_list instead of repeating its fields: the profile fills only what the call left out (agent included), its instructions are put in front of the prompt as a <profile instructions: name> block, explicit arguments win, and a profile problem is answered before any SSH dial. The task record keeps the profile id, name and revision it ran with. This is remote dispatch when host is a saved host, not a local agent: a local Pi/Codex session uses this tool to hand work to a remote host. host may also be `local`, this machine: then no SSH session is opened, a built-in agent is started directly (the same argv the remote template uses, no shell, so shell matters only for custom), the host exists only while the app's settings.localHost is on, and the gate is the host/command rules plus the stricter of the global mode and localMode (default read-only), so a dispatch the global mode allows can be refused here. A local run without cwd uses ~/.srs/sessions (created on demand) and an explicit local cwd must be absolute and already exist; a local custom command reads the prompt from a private file below <data dir>/agent/prompts through SRS_AGENT_PROMPT_FILE, and the bridge removes it when the run ends. Poll srs_task_status for progress and srs_task_logs for the output; this call does not wait for the run and does not return its stdout/stderr. A policy in ask mode parks the dispatch until a human answers it in the app's Approvals panel (approvalTimeoutSec, default 300s), so the call can block before the task exists; srs-mcp has no command to approve its own request, and the approver sees the agent, host, a bounded prompt preview, then cwd, model and sandbox because the bridge writes that summary as the pending request's display text. The prompt is at most 49152 UTF-8 bytes, and at most 49152 bytes once JSON-escaped: the schema states the raw bound as 12288 characters because JSON Schema counts characters while the bridge validates bytes, and an escape-heavy prompt is refused locally instead of being sent as a request line the bridge answers with bad_request and closes. pi reads a message whose first token starts with `@` as a file reference, so avoid a leading `@` in the prompt or prefix it with a space. The policy gates only whether the dispatch may start: the remote agent's own behaviour on that host is outside it, and customCommand is exactly a command line run on the remote host as given; it reads the uploaded prompt from SRS_AGENT_PROMPT_FILE ($SRS_AGENT_PROMPT_FILE for shell posix, $env:SRS_AGENT_PROMPT_FILE for powershell, \"%SRS_AGENT_PROMPT_FILE%\" for cmd, where the path is substituted into the command that runs; a wrapper .bat also sees the variable but needs `call` or `cmd /c` to return). With a cwd, shell cmd runs `cd /d <dir> || exit /b 1 & set ... & <command>`, so a failed cd ends the script before the command and the command is not wrapped in a `( ... )` group. The task channel's stdin stays open, so a custom command must not wait on stdin; a command that would read stdin should add `</dev/null` itself. Sandbox read-only or workspace-write, forwarded to agents that support a level; codex always runs `codex exec --json --sandbox <level> --skip-git-repo-check`, where that flag only skips codex's trusted-directory/git-repo check (so a plain home directory works) and does not weaken the sandbox. A policy may also refuse the dispatch. With profileId only, the bridge checks the customCommand pairing against the agent the profile names after it resolves the profile. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name the agent runs on, or `local` to run it on this machine when the app's local host is enabled." },
                    "agent": { "type": "string", "enum": ["pi", "codex", "claude", "cursor-agent", "qoderclicn", "custom"], "description": "Agent to dispatch: pi, codex, claude, cursor-agent, qoderclicn or custom (a command you name). Optional when profileId names a stored profile that has one; an explicit agent wins over the profile." },
                    "profileId": { "type": "string", "description": "Stored Agent Profile id from srs_profiles_list. It fills only the fields this call left out (agent included), prepends its instructions to the prompt and is recorded on the task with its name and revision. An unknown id, an unreadable agent-profiles.json or an invalid combination is answered before any SSH dial." },
                    "prompt": { "type": "string", "maxLength": MAX_AGENT_PROMPT_CHARS, "description": "Prompt handed to the remote agent, at most 12288 characters. The bridge validates UTF-8 bytes (49152) and JSON-escapes the text on the wire, so a prompt made of multi-byte characters may be refused below that character count; a prompt whose escaped form would exceed 49152 bytes is refused too. With a profile that has instructions, the composed instructions-plus-prompt text shares the same bounds." },
                    "cwd": { "type": "string", "description": "Remote directory the agent runs from; with host `local` it is a path on this machine and must be absolute and already exist. Omitted means the host default (~/.srs/sessions locally)." },
                    "model": { "type": "string", "description": "Optional model name for the remote agent." },
                    "sandbox": { "type": "string", "enum": ["read-only", "workspace-write"], "description": "Sandbox level forwarded to the agent; omitted leaves the bridge default (workspace-write) unless a profile fills its own level." },
                    "shell": { "type": "string", "enum": ["posix", "cmd", "powershell"], "description": "Shell that runs the cwd prefix: posix (default), cmd or powershell for a Windows remote. With host `local` it only picks the interpreter for agent custom (the built-in agents never use a shell), cmd being the default on Windows." },
                    "customCommand": { "type": "string", "description": "Command the remote host runs for agent custom; required with custom, refused for the built-in agents. It reads the uploaded prompt from SRS_AGENT_PROMPT_FILE: $SRS_AGENT_PROMPT_FILE for shell posix, $env:SRS_AGENT_PROMPT_FILE for powershell, and \"%SRS_AGENT_PROMPT_FILE%\" for cmd, whose path is substituted into the command that runs; a wrapper .bat also sees the variable but needs `call` or `cmd /c` to return. With a cwd, shell cmd runs `cd /d <dir> || exit /b 1 & set ... & <command>`, so a failed cd ends the script before the command and the command is not wrapped in a `( ... )` group. The task channel's stdin stays open, so a custom command must not wait on stdin; a command that would read stdin should add `</dev/null` itself." },
                    "timeoutSec": { "type": "integer", "minimum": 0, "description": "Wall-clock limit in seconds; 0 means no limit, omitted uses the app default (300)." }
                },
                "required": ["host", "prompt"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        },
        {
            "name": "srs_task_status",
            "description": "Read one persisted task record: status (running, succeeded, failed, timeout, error, interrupted), exit code, timing and log paths. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Task id returned by srs_task_run." }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_task_list",
            "description": "List the persisted task records of the app, newest first (startedAt descending), as { tasks: [...] }. Read-only: the bridge scans its own task directory, so no profile is loaded and no SSH connection is opened, and a still-running task stays running. Records of a host the policy refuses are omitted before the limit, so a denied host never consumes the window. Every filter is optional: limit defaults to 50 and accepts 1..=200 (out of range is an argument error, never a silent clamp); host keeps only records whose saved host id or recorded host text matches exactly (a renamed or deleted host's older tasks still match their own text, and the match is case-sensitive); status is one of running, succeeded, failed, timeout, error, cancelled or interrupted, and any other word is refused (leading and trailing whitespace is trimmed first). The answer is the same JSON payload `srs task list --json` prints; read one record's full detail with srs_task_status and its output with srs_task_logs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": tasks::MAX_LIST_LIMIT, "description": "Maximum number of records to return, newest first; omitted uses 50." },
                    "host": { "type": "string", "description": "Saved host id or the host text recorded with the task. Matched exactly; no profile is resolved." },
                    "status": { "type": "string", "enum": ["running", "succeeded", "failed", "timeout", "error", "cancelled", "interrupted"], "description": "Keep only records in this status." }
                },
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_task_logs",
            "description": "Read the combined stdout+stderr log of one persisted task. At most 1 MiB is returned; a longer log ends with an explicit truncation marker. A detached task (started with detached true) keeps its log on the remote host: the answer is a bounded tail of that output.log, a missing log is reported with a notice on stderr, and following this tool's call is not supported (a detached log is followed with `srs task logs --follow`). Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Task id returned by srs_task_run." }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
        },
        {
            "name": "srs_task_cancel",
            "description": "Stop a task that is still running and return at once with its id and status (cancel_requested). A task streaming in the app's bridge closes its SSH channel and its record ends as cancelled with no exit code; the log written so far is kept. A detached task is stopped through the cancel file of its remote runner instead, but only after the runner's state is checked: an already finished run (or a runner whose pid is gone) fails with task_not_running, a failed check is an error and nothing is written, and only a still-open run answers cancel_requested, so its record ends cancelled once the runner reports that itself (read it back with srs_task_status); a detached record that is not running, or that has no recorded remote directory, fails with code task_not_running, exactly like a task this bridge does not own. An unknown id fails with not_found. A detached stop is a best-effort process-tree kill (the command's process group where setsid exists, the visible children otherwise), while a streamed task is stopped by closing its channel (no process-tree kill), and it is never parked for approval, even in the app's ask mode, because a stop must not wait for a person. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Task id returned by srs_task_run or srs_agent_run." }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        },
        {
            "name": "srs_task_retry",
            "description": "Re-run one finished ordinary task from its own record and return immediately with the new task id and status. Only a plain task that ended failed, cancelled, timeout, error or interrupted can be retried: a running or succeeded task and an unknown id are refused, and an agent task is never retried from its record because its prompt was not persisted (re-enter it with srs_agent_run). A retry is not a policy bypass: the original record's host and command go through the same host and command rules, the same ask-mode approval and the same audit trail as the first run. The new task gets a fresh id and carries retryOf pointing at the original, which is left exactly as it was; poll srs_task_status for progress and srs_task_logs for the output, because this call does not wait for the command. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Task id of a finished ordinary task, as returned by srs_task_run." }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true }
        }
    ])
}

// ------------------------------------------------------------------- bridge

/// Bounded output buffer: keeps at most [`OUTPUT_CAP_BYTES`] and remembers that
/// the rest was dropped.
struct Output {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Output {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            truncated: false,
        }
    }

    fn push_base64(&mut self, data: &str) -> Result<(), String> {
        // Once the cap is reached the rest is dropped, so there is nothing left
        // to decode (a chatty command would otherwise keep paying for it).
        if self.truncated {
            return Ok(());
        }
        let chunk = client::decode_output(data)?;
        self.push(&chunk);
        Ok(())
    }

    fn push(&mut self, chunk: &[u8]) {
        if self.truncated {
            return;
        }
        let room = OUTPUT_CAP_BYTES.saturating_sub(self.bytes.len());
        if chunk.len() > room {
            self.bytes.extend_from_slice(&chunk[..room]);
            self.truncated = true;
        } else {
            self.bytes.extend_from_slice(chunk);
        }
    }

    /// Remote output is arbitrary bytes; a tool result is JSON text, so invalid
    /// UTF-8 becomes replacement characters instead of failing the call.
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
}

fn hosts_list() -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_HOSTS_LIST, json!({}))?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

/// The runtime inventory: the bridge's `runtimes.list` payload. Listing alone
/// never connects; `probe` runs one fixed detection script on the named host
/// (gated by `--allow-exec` in `call_tool`).
fn runtimes_list(host: Option<&str>, probe: bool) -> Result<ToolResult, String> {
    let params = protocol::RuntimesListParams {
        host: host.map(str::to_string),
        probe,
    };
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_RUNTIMES_LIST, params.to_params())?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

/// The stored Agent Profiles: a local file read, like `srs profiles --json`.
/// It needs neither the bridge nor `--allow-exec`; a file that cannot be parsed
/// answers an empty list plus its error, exactly as the page sees it.
fn profiles_list() -> Result<ToolResult, String> {
    let dir = approvals::resolve_data_dir().map_err(|error| {
        format!("could not locate the agent data directory to read the profiles: {error}")
    })?;
    let listed = serde_json::to_value(profiles::list(&dir))
        .map_err(|error| format!("could not encode the profile list: {error}"))?;
    Ok(ToolResult::json(&listed))
}

/// Relay a bridge `notice` (approval request, output-limit warning) to stderr.
///
/// A tool call in `ask` mode can be parked for minutes while a human decides;
/// the client only sees the final tool result, so without this line the wait
/// looks like a hung server. stderr is the only stream that is not protocol
/// JSON, so it is the one that may carry the message. A write failure is
/// ignored: a diagnostics line must never fail the tool call itself.
fn relay_notice(err: &mut dyn Write, message: &str) {
    let _ = writeln!(err, "{SERVER_NAME}: {message}");
    let _ = err.flush();
}

fn ssh_exec(
    host: &str,
    command: &str,
    timeout_sec: Option<u64>,
    err: &mut dyn Write,
) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_SSH_EXEC,
        json!({ "host": host, "command": command, "timeoutSec": timeout_sec }),
    )?;
    let mut stdout = Output::new();
    let mut stderr = Output::new();
    loop {
        match client.read_for(&id)?.event {
            Event::Stdout { data } => stdout.push_base64(&data)?,
            Event::Stderr { data } => stderr.push_base64(&data)?,
            Event::Notice { message } => relay_notice(err, &message),
            Event::Exit {
                code,
                signal,
                timed_out,
                // `ssh exec` is cancelled only when its own connection goes
                // away, which ends this stream before the event arrives.
                cancelled: _,
            } => {
                return Ok(ToolResult::json(&json!({
                    "exitCode": code,
                    "signal": signal,
                    "timedOut": timed_out,
                    "stdout": stdout.text(),
                    "stderr": stderr.text(),
                    "stdoutTruncated": stdout.truncated,
                    "stderrTruncated": stderr.truncated,
                    "truncated": stdout.truncated || stderr.truncated,
                })))
            }
            Event::Error { code, message } => {
                // The bridge stopped the command (today: its 8 MiB output
                // budget). What already arrived is still the caller's only
                // view of the remote side, so report it instead of replacing
                // the whole call with the error text.
                return Ok(ToolResult::json_error(&json!({
                    "exitCode": null,
                    "signal": null,
                    "timedOut": false,
                    "stdout": stdout.text(),
                    "stderr": stderr.text(),
                    "stdoutTruncated": stdout.truncated,
                    "stderrTruncated": stderr.truncated,
                    "truncated": stdout.truncated || stderr.truncated,
                    "error": message,
                    "code": code,
                })));
            }
            Event::Closed { reason } => {
                return Err(format!("the agent closed the request ({reason})"))
            }
            // Any other non-terminal event cannot belong to this stream.
            _ => {}
        }
    }
}

/// One reserved forward slot. The counter lives in the per-`serve` [`Context`]
/// and is given back when this guard drops: on failure, when the app reports
/// the forward closed, or when the process exits.
struct ForwardSlot {
    active: Arc<AtomicUsize>,
}

impl ForwardSlot {
    fn acquire(active: &Arc<AtomicUsize>) -> Result<Self, String> {
        let mut current = active.load(Ordering::Relaxed);
        loop {
            if current >= MAX_ACTIVE_FORWARDS {
                return Err(format!(
                    "{SERVER_NAME} already holds {MAX_ACTIVE_FORWARDS} port forwards (the per-process limit); \
                     use an existing endpoint, wait for a TTL to expire, or restart srs-mcp"
                ));
            }
            match active.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    return Ok(Self {
                        active: Arc::clone(active),
                    })
                }
                Err(observed) => current = observed,
            }
        }
    }
}

impl Drop for ForwardSlot {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Open a forward. The TTL is passed through as the caller gave it — omitted
/// stays omitted and an explicit `0` stays `0` — because the default and the
/// policy maximum are decided by the bridge (`Policy::check_network`). Sending a
/// hard-coded 600 here would fight a policy `maxTtlSec` and turn a call the
/// policy allows into a `policy_denied`.
fn net_open(
    host: &str,
    dest: &str,
    ttl_sec: Option<u64>,
    context: &Context,
    err: &mut dyn Write,
) -> Result<ToolResult, String> {
    let slot = match ForwardSlot::acquire(&context.active_forwards) {
        Ok(slot) => slot,
        Err(message) => return Ok(ToolResult::error(message)),
    };
    let mut params = json!({ "host": host, "dest": dest });
    if let Some(ttl_sec) = ttl_sec {
        params["ttlSec"] = json!(ttl_sec);
    }
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_NET_OPEN, params)?;
    loop {
        match client.read_for(&id)?.event {
            Event::Result { data } => {
                // The forward lives exactly as long as this IPC connection, so
                // the tool returns now and a background thread keeps the
                // connection (and with it the forward) open until `closed`
                // arrives, its TTL fires or the process exits.
                keep_forward_open(client, id.clone(), slot)?;
                return Ok(ToolResult::json(&data));
            }
            Event::Notice { message } => relay_notice(err, &message),
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            Event::Closed { reason } => {
                return Err(format!("the forward closed before it was ready ({reason})"))
            }
            other => return Err(format!("unexpected agent response: {other:?}")),
        }
    }
}

/// Hold a `net.open` connection open on a detached thread. The thread ends when
/// the app reports the forward closed, its TTL fires, the connection drops, or
/// the process exits; dropping `slot` returns its forward budget either way.
fn keep_forward_open(mut client: AgentClient, id: String, slot: ForwardSlot) -> Result<(), String> {
    std::thread::Builder::new()
        .name("srs-mcp-net-open".into())
        .spawn(move || {
            let _slot = slot;
            loop {
                match client.read_for(&id) {
                    Ok(envelope) => match envelope.event {
                        Event::Closed { .. } | Event::Error { .. } => return,
                        _ => continue,
                    },
                    // EOF or a broken connection: the app let the forward go.
                    Err(_) => return,
                }
            }
        })
        .map(|_| ())
        .map_err(|error| format!("could not keep the forward alive: {error}"))
}

fn task_run(
    host: &str,
    command: &str,
    cwd: Option<&str>,
    shell: Option<&str>,
    timeout_sec: Option<u64>,
    detached: Option<bool>,
    err: &mut dyn Write,
) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let mut params = json!({
        "host": host,
        "command": command,
        "cwd": cwd,
        "shell": shell,
        "timeoutSec": timeout_sec,
    });
    // Only a caller that named `detached` puts it on the wire: the bridge field
    // is a plain bool, which an explicit null would fail to parse.
    if let Some(detached) = detached {
        params["detached"] = json!(detached);
    }
    let id = client.request(protocol::METHOD_TASK_RUN, params)?;
    // The first `task` event carries the created record. Answer with it and
    // drop the connection: the app runs a task independently of its viewer
    // (`run_task` never cancels on a client disconnect), so waiting here would
    // freeze this single-threaded stdio loop for the whole command and block
    // the `srs_task_status`/`srs_task_logs` polls that report on it.
    loop {
        match client.read_for(&id)?.event {
            Event::Task { task } => {
                return Ok(ToolResult::json(&json!({
                    "taskId": task.id,
                    "status": task.status,
                    "note": "started; poll srs_task_status/srs_task_logs",
                })))
            }
            Event::Notice { message } => relay_notice(err, &message),
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            Event::Closed { reason } => {
                return Err(format!("the agent closed the request ({reason})"))
            }
            _ => {}
        }
    }
}

/// Dispatch an `agent.run`. Like [`task_run`], it answers with the task record
/// as soon as the app has created it: the run continues in the app, and its
/// stdout/stderr belong to the task log rather than to this tool result. In ask
/// mode the bridge parks the request before the task exists, so the call can
/// block on a human; the wait is relayed through `notice` lines on stderr.
///
/// The optional fields are passed through as the caller gave them — omitted
/// stays omitted (null), so the bridge, not this server, decides a default it
/// owns, exactly as `net.open` leaves its TTL to the bridge.
fn agent_run(
    host: &str,
    agent: &str,
    prompt: &str,
    profile_id: Option<&str>,
    cwd: Option<&str>,
    model: Option<&str>,
    sandbox: Option<&str>,
    shell: Option<&str>,
    custom_command: Option<&str>,
    timeout_sec: Option<u64>,
    err: &mut dyn Write,
) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_AGENT_RUN,
        json!({
            "host": host,
            "agent": agent,
            "profileId": profile_id,
            "prompt": prompt,
            "cwd": cwd,
            "model": model,
            "sandbox": sandbox,
            "shell": shell,
            "customCommand": custom_command,
            "timeoutSec": timeout_sec,
        }),
    )?;
    // Answer at the first `task` event and drop the connection: the run keeps
    // going in the app, and waiting here would freeze the single stdio loop
    // that has to answer the `srs_task_status`/`srs_task_logs` polls.
    loop {
        match client.read_for(&id)?.event {
            Event::Task { task } => {
                return Ok(ToolResult::json(&json!({
                    "taskId": task.id,
                    "status": task.status,
                    "note": "started; poll srs_task_status/srs_task_logs",
                })))
            }
            Event::Notice { message } => relay_notice(err, &message),
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            Event::Closed { reason } => {
                return Err(format!("the agent closed the request ({reason})"))
            }
            _ => {}
        }
    }
}

fn task_status(task_id: &str) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_STATUS, json!({ "id": task_id }))?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

/// List persisted task records (M2-2a). Read-only: it answers the bridge's own
/// `{ "tasks": [...] }` payload (the same JSON `srs task list --json` prints),
/// newest first, without resolving a profile or opening a connection. The
/// filters are forwarded only when the caller named them, so the bridge default
/// window (50) applies.
fn task_list(
    limit: Option<u64>,
    host: Option<&str>,
    status: Option<&str>,
) -> Result<ToolResult, String> {
    let params = protocol::TaskListParams {
        limit,
        host: host.map(str::to_string),
        status: status.map(str::to_string),
    };
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_LIST, params.to_params())?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

fn task_logs(task_id: &str, err: &mut dyn Write) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_LOGS, json!({ "id": task_id }))?;
    let mut log = Output::new();
    loop {
        match client.read_for(&id)?.event {
            Event::Stdout { data } => log.push_base64(&data)?,
            // A detached task answers a bounded tail of its remote log and
            // says so with a notice (missing log, truncated tail). A tool
            // result has no place for that, so it goes to stderr instead of
            // being dropped.
            Event::Notice { message } => relay_notice(err, &message),
            Event::Exit { .. } => {
                let mut text = log.text();
                if log.truncated {
                    text.push_str(&format!(
                        "\n[{SERVER_NAME}] task log truncated at {OUTPUT_CAP_BYTES} bytes\n"
                    ));
                }
                return Ok(ToolResult::text(text));
            }
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            _ => {}
        }
    }
}

/// Stop a task that is still running in the bridge (M1b-6). The answer is the
/// admission (`{id, status: "cancel_requested"}`), not the task's end: the task
/// stream closes its SSH channel afterwards and the record becomes `cancelled`.
/// A task no bridge process is running (finished, or `running` left by a
/// crashed bridge) fails the tool with `task_not_running`.
fn task_cancel(task_id: &str) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_CANCEL, json!({ "id": task_id }))?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

/// Re-run one finished ordinary task (M1b-7). The bridge enforces what may be
/// retried (only `failed`, `cancelled`, `timeout`, `error` or `interrupted`
/// ordinary tasks; an agent task is refused because its prompt was never
/// persisted) and re-applies the host/command rules, ask-mode approval and
/// audit trail, so this layer only forwards the id.
///
/// Like [`task_run`], it answers at the first `task` event and drops the
/// connection: the retry keeps running in the app, and waiting here would
/// freeze the single-threaded stdio loop that has to answer the
/// `srs_task_status`/`srs_task_logs` polls. A parked ask-mode approval is
/// relayed through `notice` lines on stderr meanwhile.
fn task_retry(task_id: &str, err: &mut dyn Write) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_RETRY, json!({ "id": task_id }))?;
    loop {
        match client.read_for(&id)?.event {
            Event::Task { task } => {
                return Ok(ToolResult::json(&json!({
                    "taskId": task.id,
                    "status": task.status,
                    "note": "started; poll srs_task_status/srs_task_logs",
                })))
            }
            Event::Notice { message } => relay_notice(err, &message),
            Event::Error { code, message } => return Err(format!("{message} ({code})")),
            Event::Closed { reason } => {
                return Err(format!("the agent closed the request ({reason})"))
            }
            _ => {}
        }
    }
}

// ------------------------------------------------------------------- output

fn emit(writer: &mut dyn Write, text: &str) -> Result<(), String> {
    writer
        .write_all(text.as_bytes())
        .and_then(|_| writer.flush())
        .map_err(|error| format!("could not write output: {error}"))
}

fn write_message(out: &mut dyn Write, message: &Value) -> Result<(), String> {
    let mut line = serde_json::to_vec(message)
        .map_err(|error| format!("could not encode the response: {error}"))?;
    line.push(b'\n');
    out.write_all(&line)
        .and_then(|_| out.flush())
        .map_err(|error| format!("could not write the response: {error}"))
}

fn write_result(out: &mut dyn Write, id: &Value, result: Value) -> Result<(), String> {
    write_message(
        out,
        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
    )
}

fn write_error(out: &mut dyn Write, id: &Value, code: i64, message: &str) -> Result<(), String> {
    write_message(
        out,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tests::{cleanup_fixture, env_guard, start_fixture_bridge, EnvGuard};
    use std::fs;
    use std::io::Cursor;

    fn rpc(id: Value, method: &str, params: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
    }

    /// Feed raw bytes to `serve` and collect the protocol lines it wrote.
    fn serve_raw(raw: &[u8], allow_exec: bool) -> Vec<Value> {
        serve_raw_with_err(raw, allow_exec).0
    }

    /// As [`serve_raw`], but also return everything the server wrote to its
    /// diagnostics stream (stderr in the real process).
    fn serve_raw_with_err(raw: &[u8], allow_exec: bool) -> (Vec<Value>, String) {
        let mut input = Cursor::new(raw.to_vec());
        let mut out = Vec::new();
        let mut err = Vec::new();
        serve_with(&mut input, &mut out, &mut err, allow_exec)
            .expect("the server must stop at EOF");
        let text = String::from_utf8(out).expect("stdout must be UTF-8");
        let replies = text
            .lines()
            .map(|line| serde_json::from_str(line).expect("every stdout line must be JSON"))
            .collect();
        (
            replies,
            String::from_utf8(err).expect("stderr must be UTF-8"),
        )
    }

    fn serve_calls_with_err(calls: &[Value], allow_exec: bool) -> (Vec<Value>, String) {
        let mut raw = Vec::new();
        for call in calls {
            raw.extend_from_slice(&serde_json::to_vec(call).expect("request must encode"));
            raw.push(b'\n');
        }
        serve_raw_with_err(&raw, allow_exec)
    }

    fn serve_calls(calls: &[Value], allow_exec: bool) -> Vec<Value> {
        serve_calls_with_err(calls, allow_exec).0
    }

    fn tool_text(reply: &Value) -> String {
        reply["result"]["content"][0]["text"]
            .as_str()
            .expect("a tool result carries one text item")
            .to_string()
    }

    fn tool_is_error(reply: &Value) -> bool {
        reply["result"]["isError"]
            .as_bool()
            .expect("a tool result reports isError")
    }

    fn tool_call(id: i64, name: &str, arguments: Value) -> Value {
        rpc(
            json!(id),
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )
    }

    fn find_tool<'a>(tools: &'a Value, name: &str) -> &'a Value {
        tools
            .as_array()
            .expect("tools must be an array")
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("tool {name} must be listed"))
    }

    #[test]
    fn initialize_answers_with_the_one_protocol_version_it_speaks() {
        // A client revision must not be echoed: this server implements exactly
        // one version, so an older or future one is told what it will get.
        for requested in ["2025-03-26", "1999-01-01", "2025-06-18", ""] {
            let replies = serve_calls(
                &[rpc(
                    json!(1),
                    "initialize",
                    json!({
                        "protocolVersion": requested,
                        "capabilities": {},
                        "clientInfo": { "name": "test", "version": "0" }
                    }),
                )],
                false,
            );
            assert_eq!(replies.len(), 1, "{requested}");
            assert_eq!(replies[0]["jsonrpc"], "2.0");
            assert_eq!(replies[0]["id"], 1);
            assert_eq!(
                replies[0]["result"]["protocolVersion"], DEFAULT_PROTOCOL_VERSION,
                "requested {requested}"
            );
            assert_eq!(replies[0]["result"]["capabilities"], json!({ "tools": {} }));
            assert_eq!(replies[0]["result"]["serverInfo"]["name"], SERVER_NAME);
            assert_eq!(
                replies[0]["result"]["serverInfo"]["version"],
                env!("CARGO_PKG_VERSION")
            );
        }
        // A client that sends no revision at all gets the same answer.
        let replies = serve_calls(&[rpc(json!("init"), "initialize", json!({}))], false);
        assert_eq!(replies[0]["id"], "init");
        assert_eq!(
            replies[0]["result"]["protocolVersion"],
            DEFAULT_PROTOCOL_VERSION
        );
    }

    #[test]
    fn notifications_never_get_a_reply() {
        let raw = b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n\
                    {\"jsonrpc\":\"2.0\",\"method\":\"notifications/cancelled\",\"params\":{}}\n\
                    {\"jsonrpc\":\"1.0\",\"method\":\"notifications/whatever\"}\n\
                    {\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"ping\"}\n";
        let replies = serve_raw(raw, false);
        assert_eq!(replies.len(), 1, "{replies:?}");
        assert_eq!(replies[0]["id"], 9);
        assert_eq!(replies[0]["result"], json!({}));
    }

    #[test]
    fn tools_list_describes_every_tool_and_marks_the_gated_ones() {
        let replies = serve_calls(&[rpc(json!(2), "tools/list", json!({}))], false);
        let tools = &replies[0]["result"]["tools"];
        let names: Vec<&str> = tools
            .as_array()
            .expect("tools must be an array")
            .iter()
            .map(|tool| tool["name"].as_str().expect("tool name"))
            .collect();
        assert_eq!(
            names,
            [
                "srs_hosts_list",
                "srs_runtimes_list",
                "srs_profiles_list",
                "srs_ssh_exec",
                "srs_net_open",
                "srs_task_run",
                "srs_agent_run",
                "srs_task_status",
                "srs_task_list",
                "srs_task_logs",
                "srs_task_cancel",
                "srs_task_retry"
            ]
        );
        for tool in tools.as_array().expect("tools") {
            assert!(
                tool["description"].as_str().map_or(0, str::len) > 40,
                "every tool needs a real description: {tool}"
            );
            assert_eq!(tool["inputSchema"]["type"], "object");
            assert!(tool["annotations"]["readOnlyHint"].is_boolean());
        }
        for name in GATED_TOOLS {
            let tool = find_tool(tools, name);
            assert!(
                tool["description"]
                    .as_str()
                    .is_some_and(|text| text.contains("--allow-exec")),
                "{name} must explain why it needs --allow-exec"
            );
            assert_eq!(
                tool["annotations"]["readOnlyHint"], false,
                "{name} changes a remote host"
            );
        }
        assert_eq!(
            find_tool(tools, "srs_hosts_list")["annotations"]["readOnlyHint"],
            true
        );
        assert_eq!(
            find_tool(tools, "srs_task_logs")["annotations"]["readOnlyHint"],
            true
        );
        // Profiles are configuration, not a host change: listing them is a
        // local file read that must stay available without --allow-exec.
        let profiles = find_tool(tools, "srs_profiles_list");
        assert_eq!(
            profiles["annotations"],
            json!({ "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false })
        );
        assert_eq!(profiles["inputSchema"]["properties"], json!({}));
        assert_eq!(profiles["inputSchema"]["required"], Value::Null);
        // M2-2a: the listing tool is read-only, takes only optional filters and
        // names the status vocabulary and the limit bound it enforces.
        let task_list = find_tool(tools, "srs_task_list");
        assert_eq!(
            task_list["annotations"],
            json!({ "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false })
        );
        assert_eq!(task_list["inputSchema"]["required"], Value::Null);
        assert_eq!(
            task_list["inputSchema"]["properties"]["status"]["enum"],
            json!(["running", "succeeded", "failed", "timeout", "error", "cancelled", "interrupted"])
        );
        assert_eq!(
            task_list["inputSchema"]["properties"]["limit"]["maximum"],
            json!(tasks::MAX_LIST_LIMIT)
        );
        let list_description = task_list["description"]
            .as_str()
            .expect("task list description");
        assert!(list_description.contains("newest first"), "{list_description}");
        assert!(list_description.contains("1..=200"), "{list_description}");
        assert!(list_description.contains("case-sensitive"), "{list_description}");
        // The resource rules a caller has to know are part of the contract.
        let net_open = find_tool(tools, "srs_net_open")["description"]
            .as_str()
            .expect("net open description");
        assert!(net_open.contains("600"), "{net_open}");
        assert!(net_open.contains("4 forwards"), "{net_open}");
        let task_run = find_tool(tools, "srs_task_run")["description"]
            .as_str()
            .expect("task run description");
        assert!(task_run.contains("Poll srs_task_status"), "{task_run}");
        assert!(task_run.contains("srs_task_logs"), "{task_run}");
        assert!(task_run.contains("does not wait"), "{task_run}");

        // M1b-6: the stop tool names its id argument, says what it changes and
        // must never look read-only or free of side effects.
        let task_cancel = find_tool(tools, "srs_task_cancel");
        assert_eq!(
            task_cancel["inputSchema"]["required"],
            json!(["taskId"]),
            "only the task id is required"
        );
        assert_eq!(
            task_cancel["annotations"],
            json!({ "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true })
        );
        let cancel_description = task_cancel["description"]
            .as_str()
            .expect("task cancel description");
        assert!(
            cancel_description.contains("task_not_running"),
            "{cancel_description}"
        );
        assert!(
            cancel_description.contains("cancel_requested"),
            "{cancel_description}"
        );
        assert!(
            cancel_description.contains("no process-tree kill"),
            "{cancel_description}"
        );
        assert!(
            cancel_description.contains("--allow-exec"),
            "{cancel_description}"
        );

        // M1b-7: the retry tool names its only argument, the states it accepts,
        // why an agent task is refused and that it re-runs the guards.
        let task_retry = find_tool(tools, "srs_task_retry");
        assert_eq!(
            task_retry["inputSchema"]["required"],
            json!(["taskId"]),
            "only the task id is required"
        );
        assert_eq!(
            task_retry["inputSchema"]["additionalProperties"], false,
            "the schema admits exactly the documented argument"
        );
        assert_eq!(
            task_retry["annotations"],
            json!({ "readOnlyHint": false, "destructiveHint": true, "openWorldHint": true })
        );
        let retry_description = task_retry["description"]
            .as_str()
            .expect("task retry description");
        for needle in [
            "failed",
            "cancelled",
            "timeout",
            "interrupted",
            "running or succeeded",
            "unknown id",
            "agent task",
            "prompt was not persisted",
            "host and command rules",
            "ask-mode approval",
            "audit trail",
            "retryOf",
            "does not wait",
            "--allow-exec",
        ] {
            assert!(
                retry_description.contains(needle),
                "the retry contract must state `{needle}`: {retry_description}"
            );
        }

        // The agent tool carries the shared contract: enum values, the prompt
        // bound (chars in the schema, bytes enforced at runtime), the
        // non-blocking answer and the approval wait.
        let agent_run = find_tool(tools, "srs_agent_run");
        let schema = &agent_run["inputSchema"];
        assert_eq!(
            schema["properties"]["agent"]["enum"],
            json!(["pi", "codex", "claude", "cursor-agent", "qoderclicn", "custom"])
        );
        assert_eq!(
            schema["properties"]["sandbox"]["enum"],
            json!(["read-only", "workspace-write"])
        );
        assert_eq!(
            schema["properties"]["shell"]["enum"],
            json!(["posix", "cmd", "powershell"])
        );
        // `maxLength` counts characters; it must not admit a prompt the
        // byte-validating bridge would refuse.
        assert_eq!(
            schema["properties"]["prompt"]["maxLength"],
            json!(MAX_AGENT_PROMPT_CHARS)
        );
        assert!(MAX_AGENT_PROMPT_CHARS * 4 <= MAX_AGENT_PROMPT_BYTES);
        assert_eq!(
            schema["required"],
            json!(["host", "prompt"]),
            "the agent may come from the named profile; only host and prompt are always required"
        );
        assert!(
            schema["properties"]["profileId"]["description"]
                .as_str()
                .is_some_and(|text| text.contains("srs_profiles_list")),
            "the profile field must name the listing tool: {schema}"
        );
        // A custom caller must know how its command reaches the prompt.
        let custom = schema["properties"]["customCommand"]["description"]
            .as_str()
            .expect("customCommand description");
        assert!(custom.contains("$SRS_AGENT_PROMPT_FILE"), "{custom}");
        assert!(custom.contains("$env:SRS_AGENT_PROMPT_FILE"), "{custom}");
        assert!(custom.contains("\"%SRS_AGENT_PROMPT_FILE%\""), "{custom}");
        assert!(custom.contains("wrapper .bat"), "{custom}");
        let description = agent_run["description"]
            .as_str()
            .expect("agent run description");
        assert!(description.contains("--allow-exec"), "{description}");
        assert!(description.contains("49152"), "{description}");
        assert!(description.contains("srs_task_logs"), "{description}");
        assert!(description.contains("profileId"), "{description}");
        assert!(description.contains("srs_profiles_list"), "{description}");
        assert!(description.contains("does not wait"), "{description}");
        assert!(description.contains("Approvals panel"), "{description}");
        assert!(
            description.contains("--skip-git-repo-check"),
            "{description}"
        );
        assert!(
            description.contains("does not weaken the sandbox"),
            "{description}"
        );
        assert!(description.contains("starts with `@`"), "{description}");
        assert!(description.contains("once JSON-escaped"), "{description}");
        assert!(
            description.contains("a bounded prompt preview, then cwd"),
            "{description}"
        );
        assert!(!description.contains("srs approvals"), "{description}");
        assert_eq!(agent_run["annotations"]["readOnlyHint"], false);
    }

    #[test]
    fn unknown_method_is_method_not_found() {
        let replies = serve_calls(&[rpc(json!(3), "resources/list", json!({}))], false);
        assert_eq!(replies[0]["error"]["code"], METHOD_NOT_FOUND);
        assert_eq!(replies[0]["id"], 3);
    }

    #[test]
    fn bad_json_is_a_parse_error_and_the_session_survives() {
        let raw = b"{not json}\n{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"ping\"}\n";
        let replies = serve_raw(raw, false);
        assert_eq!(replies.len(), 2, "{replies:?}");
        assert_eq!(replies[0]["error"]["code"], PARSE_ERROR);
        assert!(replies[0]["id"].is_null());
        assert_eq!(replies[1]["id"], 4);
        assert_eq!(replies[1]["result"], json!({}));
    }

    #[test]
    fn malformed_requests_are_invalid_requests() {
        let raw = b"[]\n\
                    {\"jsonrpc\":\"2.0\",\"id\":1}\n\
                    {\"jsonrpc\":\"1.0\",\"id\":2,\"method\":\"ping\"}\n\
                    {\"jsonrpc\":\"2.0\",\"id\":null,\"method\":\"ping\"}\n";
        let replies = serve_raw(raw, false);
        assert_eq!(replies.len(), 4, "{replies:?}");
        assert_eq!(replies[0]["error"]["code"], INVALID_REQUEST);
        assert_eq!(replies[1]["error"]["code"], INVALID_REQUEST);
        assert_eq!(replies[1]["id"], 1);
        assert_eq!(replies[2]["error"]["code"], INVALID_REQUEST);
        assert_eq!(replies[2]["id"], 2);
        // An explicit null id is echoed as-is.
        assert!(replies[3]["id"].is_null());
        assert_eq!(replies[3]["result"], json!({}));
    }

    #[test]
    fn an_overlong_line_is_refused_and_the_stream_stays_in_sync() {
        let mut raw = vec![b'x'; MAX_LINE_BYTES + 1];
        raw.push(b'\n');
        raw.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"ping\"}\n");
        let replies = serve_raw(&raw, false);
        assert_eq!(replies.len(), 2, "{}", replies.len());
        assert_eq!(replies[0]["error"]["code"], INVALID_REQUEST);
        assert!(replies[0]["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("line limit")));
        assert_eq!(replies[1]["id"], 5);
    }

    #[test]
    fn gated_tools_fail_with_a_tool_error_when_allow_exec_is_off() {
        for name in GATED_TOOLS {
            let arguments = match name {
                "srs_ssh_exec" => json!({ "host": "Fixture", "command": "echo ok" }),
                "srs_net_open" => json!({ "host": "Fixture", "dest": "127.0.0.1:1" }),
                "srs_agent_run" => {
                    json!({ "host": "Fixture", "agent": "pi", "prompt": "echo ok" })
                }
                "srs_task_cancel" => json!({ "taskId": "task-1" }),
                "srs_task_retry" => json!({ "taskId": "task-1" }),
                _ => json!({ "host": "Fixture", "command": "echo ok" }),
            };
            let replies = serve_calls(&[tool_call(6, name, arguments)], false);
            assert!(tool_is_error(&replies[0]), "{name}: {replies:?}");
            assert!(
                tool_text(&replies[0]).contains("--allow-exec"),
                "{name}: {}",
                tool_text(&replies[0])
            );
        }
        // Probing executes a fixed script on the remote host, so it is gated
        // even though the tool itself is read-only.
        let replies = serve_calls(
            &[tool_call(
                8,
                "srs_runtimes_list",
                json!({ "host": "Fixture", "probe": true }),
            )],
            false,
        );
        assert!(tool_is_error(&replies[0]), "{replies:?}");
        assert!(
            tool_text(&replies[0]).contains("--allow-exec"),
            "{}",
            tool_text(&replies[0])
        );
        // The read-only tools are not gated: they reach the bridge instead of being
        // refused here. Point the lookup at a descriptor that does not exist so
        // the test cannot talk to a real installed app.
        let _env = env_guard();
        let missing = std::env::temp_dir().join("srs-mcp-no-such-app/agent/endpoint.json");
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            missing.to_str().expect("probe path must be UTF-8"),
        );
        let replies = serve_calls(&[tool_call(7, "srs_hosts_list", json!({}))], false);
        assert_eq!(replies.len(), 1);
        let text = tool_text(&replies[0]);
        assert!(
            !text.contains("--allow-exec"),
            "srs_hosts_list must not be gated: {text}"
        );
        assert!(tool_is_error(&replies[0]), "no app means a bridge error");
    }

    #[test]
    fn bad_tool_arguments_are_invalid_params() {
        let replies = serve_calls(
            &[
                tool_call(1, "srs_task_status", json!({})),
                tool_call(2, "srs_task_status", json!({ "taskId": "  " })),
                tool_call(3, "srs_ssh_exec", json!({ "host": "h" })),
                tool_call(
                    4,
                    "srs_ssh_exec",
                    json!({ "host": "h", "command": "c", "timeoutSec": -1 }),
                ),
                tool_call(5, "no_such_tool", json!({})),
                rpc(json!(6), "tools/call", json!({ "arguments": {} })),
                rpc(
                    json!(7),
                    "tools/call",
                    json!({ "name": "srs_ping", "arguments": [] }),
                ),
                tool_call(8, "srs_task_retry", json!({})),
                tool_call(9, "srs_task_retry", json!({ "taskId": "  " })),
                // Probing needs a host; the refusal happens before any connect.
                tool_call(10, "srs_runtimes_list", json!({ "probe": true })),
            ],
            true,
        );
        assert_eq!(replies.len(), 10);
        for reply in &replies {
            assert_eq!(reply["error"]["code"], INVALID_PARAMS, "{reply}");
        }
    }

    #[test]
    fn mcp_drives_the_bridge_end_to_end() {
        let _env = env_guard();
        let Some((fixture, dir, _state, handle, _token)) =
            tauri::async_runtime::block_on(start_fixture_bridge("mcp"))
        else {
            eprintln!("skipping srs-mcp end-to-end test: node fixture unavailable");
            return;
        };
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            handle
                .endpoint_path()
                .to_str()
                .expect("endpoint path must be UTF-8"),
        );

        // Session 1: handshake, catalog, hosts, one command and one forward.
        let replies = serve_calls(
            &[
                rpc(
                    json!(1),
                    "initialize",
                    json!({ "protocolVersion": "2025-06-18", "capabilities": {} }),
                ),
                rpc(json!(2), "tools/list", json!({})),
                tool_call(3, "srs_hosts_list", json!({})),
                tool_call(
                    4,
                    "srs_ssh_exec",
                    json!({ "host": "Fixture", "command": "echo ok" }),
                ),
                tool_call(
                    5,
                    "srs_ssh_exec",
                    json!({ "host": "no-such-host", "command": "echo ok" }),
                ),
                tool_call(
                    6,
                    "srs_net_open",
                    json!({
                        "host": "Fixture",
                        "dest": format!("127.0.0.1:{}", fixture.echo_port),
                        "ttlSec": 1
                    }),
                ),
            ],
            true,
        );
        assert_eq!(replies.len(), 6, "{replies:?}");

        let hosts: Value = serde_json::from_str(&tool_text(&replies[2])).expect("hosts JSON");
        assert_eq!(hosts["hosts"][0]["id"], "conn-fixture");
        assert_eq!(hosts["hosts"][0]["name"], "Fixture");
        assert!(hosts["hosts"][0].get("password").is_none());
        assert!(hosts["hosts"][0].get("privateKey").is_none());

        assert!(!tool_is_error(&replies[3]), "{replies:?}");
        let exec: Value = serde_json::from_str(&tool_text(&replies[3])).expect("exec JSON");
        assert_eq!(exec["exitCode"], 0);
        assert_eq!(exec["stdout"], "ok\n");
        assert_eq!(exec["stderr"], "");
        assert_eq!(exec["timedOut"], false);
        assert_eq!(exec["stdoutTruncated"], false);
        assert_eq!(exec["stderrTruncated"], false);
        assert_eq!(exec["truncated"], false);

        assert!(tool_is_error(&replies[4]), "{replies:?}");
        assert!(
            tool_text(&replies[4]).contains("Host not found"),
            "{replies:?}"
        );

        assert!(!tool_is_error(&replies[5]), "{replies:?}");
        let forward: Value = serde_json::from_str(&tool_text(&replies[5])).expect("forward JSON");
        assert!(
            forward["endpoint"]
                .as_str()
                .is_some_and(|endpoint| endpoint.starts_with("127.0.0.1:")),
            "{forward}"
        );
        assert_eq!(forward["dest"], format!("127.0.0.1:{}", fixture.echo_port));

        // Session 2: starting a task answers at once with its id (the command keeps
        // running in the app) and the same stdio loop still answers `ping`.
        let replies = serve_calls(
            &[
                tool_call(
                    10,
                    "srs_task_run",
                    json!({ "host": "conn-fixture", "command": "echo mcp-task" }),
                ),
                rpc(json!(11), "ping", json!({})),
            ],
            true,
        );
        assert_eq!(replies.len(), 2, "{replies:?}");
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let run: Value = serde_json::from_str(&tool_text(&replies[0])).expect("task run JSON");
        let task_id = run["taskId"]
            .as_str()
            .expect("task run must report its id")
            .to_string();
        assert_eq!(run["status"], "running", "{run}");
        assert!(
            run["note"]
                .as_str()
                .is_some_and(|note| note.contains("srs_task_status")),
            "{run}"
        );
        assert_eq!(
            replies[1]["id"], 11,
            "the loop must stay responsive: {replies:?}"
        );
        assert_eq!(replies[1]["result"], json!({}));

        // Session 3: poll the record until it is no longer running, then read
        // the log. One call must never be assumed to return the final state.
        let mut status = Value::Null;
        for _ in 0..100 {
            let replies = serve_calls(
                &[tool_call(
                    20,
                    "srs_task_status",
                    json!({ "taskId": task_id }),
                )],
                true,
            );
            assert!(!tool_is_error(&replies[0]), "{replies:?}");
            status = serde_json::from_str(&tool_text(&replies[0])).expect("status JSON");
            assert_eq!(status["id"], task_id);
            if status["status"] != "running" {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(status["status"], "succeeded", "{status}");
        assert_eq!(status["exitCode"], 0);
        assert!(status["finishedAt"].as_u64().is_some(), "{status}");

        let replies = serve_calls(
            &[
                tool_call(21, "srs_task_logs", json!({ "taskId": task_id })),
                tool_call(
                    22,
                    "srs_ssh_exec",
                    json!({ "host": "Fixture", "command": "sleep 5", "timeoutSec": 1 }),
                ),
            ],
            true,
        );
        assert_eq!(tool_text(&replies[0]), "mcp-task\n");

        assert!(!tool_is_error(&replies[1]), "{replies:?}");
        let timed_out: Value = serde_json::from_str(&tool_text(&replies[1])).expect("timeout JSON");
        assert_eq!(timed_out["timedOut"], true);
        assert!(timed_out["exitCode"].is_null());

        // Session 4 (M1b-6): a long task is stopped from another MCP call. The
        // answer is the bridge's own result, and a repeat fails the same way.
        let replies = serve_calls(
            &[tool_call(
                30,
                "srs_task_run",
                json!({ "host": "Fixture", "command": "sleep 30", "timeoutSec": 120 }),
            )],
            true,
        );
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let running: Value = serde_json::from_str(&tool_text(&replies[0])).expect("task JSON");
        let running_id = running["taskId"]
            .as_str()
            .expect("task run must report its id")
            .to_string();

        let replies = serve_calls(
            &[tool_call(
                31,
                "srs_task_cancel",
                json!({ "taskId": running_id }),
            )],
            true,
        );
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let cancelled: Value = serde_json::from_str(&tool_text(&replies[0])).expect("cancel JSON");
        assert_eq!(cancelled["id"], running_id);
        assert_eq!(cancelled["status"], "cancel_requested");

        let replies = serve_calls(
            &[tool_call(
                32,
                "srs_task_cancel",
                json!({ "taskId": running_id }),
            )],
            true,
        );
        assert!(tool_is_error(&replies[0]), "{replies:?}");
        assert!(
            tool_text(&replies[0]).contains("task_not_running"),
            "{}",
            tool_text(&replies[0])
        );

        // The task ends as `cancelled` with no exit status.
        let mut status = Value::Null;
        for _ in 0..100 {
            let replies = serve_calls(
                &[tool_call(
                    33,
                    "srs_task_status",
                    json!({ "taskId": running_id }),
                )],
                true,
            );
            assert!(!tool_is_error(&replies[0]), "{replies:?}");
            status = serde_json::from_str(&tool_text(&replies[0])).expect("status JSON");
            if status["status"] != "running" {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(status["status"], "cancelled", "{status}");
        assert!(status["exitCode"].is_null(), "{status}");
        assert!(status["finishedAt"].as_u64().is_some(), "{status}");

        // The MCP server never registers a persistent session for the app.
        assert!(
            crate::commands::store(&_state)
                .expect("store")
                .active_sessions()
                .is_empty(),
            "srs-mcp must not write activeSessions"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    #[test]
    fn ssh_exec_keeps_the_captured_output_when_the_bridge_stops_the_command() {
        let _env = env_guard();
        let Some((fixture, dir, _state, handle, _token)) =
            tauri::async_runtime::block_on(start_fixture_bridge("mcp-limit"))
        else {
            eprintln!("skipping srs-mcp output-limit test: node fixture unavailable");
            return;
        };
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            handle
                .endpoint_path()
                .to_str()
                .expect("endpoint path must be UTF-8"),
        );

        // `yes` writes 16 MiB; the bridge stops it at its 8 MiB budget. The MCP
        // layer must report that as an error *with* the output it captured, and
        // the stdio loop must still answer the next message.
        let replies = serve_calls(
            &[
                tool_call(
                    40,
                    "srs_ssh_exec",
                    json!({ "host": "Fixture", "command": "yes 16777216", "timeoutSec": 120 }),
                ),
                rpc(json!(41), "ping", json!({})),
            ],
            true,
        );
        assert_eq!(replies.len(), 2, "{replies:?}");
        assert!(tool_is_error(&replies[0]), "{replies:?}");
        let result: Value = serde_json::from_str(&tool_text(&replies[0])).expect("limit JSON");
        assert_eq!(result["code"], "output_limit", "{result}");
        assert!(
            result["error"]
                .as_str()
                .is_some_and(|message| message.contains("limit")),
            "{result}"
        );
        assert!(result["exitCode"].is_null(), "{result}");
        assert_eq!(result["timedOut"], false, "{result}");
        assert_eq!(result["stdoutTruncated"], true, "{result}");
        assert_eq!(result["truncated"], true, "{result}");
        let stdout = result["stdout"].as_str().expect("stdout must be a string");
        assert!(!stdout.is_empty(), "the captured output must be kept");
        assert!(stdout.len() <= OUTPUT_CAP_BYTES, "{}", stdout.len());
        assert_eq!(result["stderr"], "");

        assert_eq!(replies[1]["id"], 41);
        assert_eq!(
            replies[1]["result"],
            json!({}),
            "the session must stay usable after the error"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    #[test]
    fn the_instructions_say_the_policy_is_advisory_not_a_sandbox() {
        let instructions = initialize_result()["instructions"]
            .as_str()
            .expect("initialize must carry instructions")
            .to_string();
        assert!(instructions.contains("not a sandbox"), "{instructions}");
        assert!(instructions.contains("ping"), "{instructions}");
        assert!(instructions.contains("read-only"), "{instructions}");
        // USAGE is the other place an operator reads the contract.
        assert!(USAGE.contains("not a sandbox"), "{USAGE}");
        assert!(USAGE.contains("ping"), "{USAGE}");
        assert!(USAGE.contains("audit\": false"), "{USAGE}");
        assert!(USAGE.contains("empty allow list"), "{USAGE}");
        // M1b-7: both texts describe the retry tool and what it will not re-run.
        let flat_usage = USAGE.split_whitespace().collect::<Vec<_>>().join(" ");
        for text in [instructions.as_str(), flat_usage.as_str()] {
            assert!(text.contains("srs_task_retry"), "{text}");
            assert!(text.contains("interrupted"), "{text}");
            assert!(text.contains("agent prompt is never persisted"), "{text}");
            assert!(text.contains("retryOf"), "{text}");
        }
    }

    #[test]
    fn ask_mode_text_is_human_bound_and_never_advertises_self_approval() {
        let instructions = initialize_result()["instructions"]
            .as_str()
            .expect("initialize must carry instructions")
            .to_string();
        let usage = USAGE.to_string();
        // The help is wrapped, so assertions run on the flattened text.
        let flat_usage = usage.split_whitespace().collect::<Vec<_>>().join(" ");
        for text in [&instructions, &flat_usage] {
            // The human front end answers in the app; a tool caller must not be
            // told to run the approval command itself.
            assert!(text.contains("Approvals panel"), "{text}");
            assert!(
                !text.contains("srs approvals"),
                "the MCP contract must not hand out the approval command: {text}"
            );
            // The denial vocabulary stays precise: policy_denied is the code,
            // approval_denied only a reason.
            assert!(text.contains("policy_denied"), "{text}");
            assert!(text.contains("approval_denied"), "{text}");
            assert!(!text.contains("code=approval_denied"), "{text}");
            // Waiting on a person is a mistake guard and an audit trail.
            assert!(text.contains("not a security sandbox"), "{text}");
            // A host that treats a parked call as hung would break ask mode.
            assert!(text.contains("approvalTimeoutSec"), "{text}");
        }
        assert!(flat_usage.contains("can block"), "{flat_usage}");
    }

    /// A scripted stand-in for the bridge: every accepted connection first sees
    /// the greeting, then the client's request, whose id it echoes on each
    /// scripted event. This is the only way to prove a `notice` reaches stderr
    /// without a live approval (which would depend on the app). The thread also
    /// returns the requests it received, so a test can lock the wire contract.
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

    #[test]
    fn a_parked_approval_is_not_silent_on_stderr() {
        let _env = env_guard();
        let notice = json!({
            "event": "notice",
            "message": "Approval required: ssh.exec on Fixture is waiting as apr-1-1",
        });
        let (address, server) = fake_bridge(vec![
            vec![
                notice.clone(),
                json!({ "event": "exit", "code": 0, "signal": null, "timedOut": false }),
            ],
            vec![
                notice.clone(),
                json!({
                    "event": "task",
                    "task": {
                        "id": "task-1",
                        "hostId": "conn-1",
                        "host": "Fixture",
                        "command": "echo ok",
                        "status": "running",
                        "startedAt": 1,
                        "stdoutPath": "a",
                        "stderrPath": "b",
                        "logPath": "c"
                    }
                }),
            ],
            vec![
                notice.clone(),
                json!({
                    "event": "result",
                    "data": { "endpoint": "127.0.0.1:5000", "dest": "db:1", "forwardId": "fwd-1", "ttlSec": 600 },
                }),
                json!({ "event": "closed", "reason": "ttl" }),
            ],
            vec![
                notice.clone(),
                json!({
                    "event": "task",
                    "task": {
                        "id": "task-2",
                        "hostId": "conn-1",
                        "host": "Fixture",
                        "command": "codex exec",
                        "status": "running",
                        "startedAt": 1,
                        "stdoutPath": "a",
                        "stderrPath": "b",
                        "logPath": "c"
                    }
                }),
            ],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let (replies, diagnostics) = serve_calls_with_err(
            &[
                tool_call(
                    1,
                    "srs_ssh_exec",
                    json!({ "host": "Fixture", "command": "echo ok" }),
                ),
                tool_call(
                    2,
                    "srs_task_run",
                    json!({ "host": "Fixture", "command": "echo ok" }),
                ),
                tool_call(
                    3,
                    "srs_net_open",
                    json!({ "host": "Fixture", "dest": "db:1" }),
                ),
                tool_call(
                    4,
                    "srs_agent_run",
                    json!({ "host": "Fixture", "agent": "pi", "prompt": "fix it" }),
                ),
            ],
            true,
        );
        server.join().expect("fake bridge thread must end");

        assert_eq!(replies.len(), 4, "{replies:?}");
        for reply in &replies {
            assert!(!tool_is_error(reply), "{reply}");
        }
        // One diagnostic line per parked call, prefixed so the host log shows
        // where it came from. stdout carries protocol JSON only.
        let lines: Vec<&str> = diagnostics.lines().collect();
        assert_eq!(lines.len(), 4, "{diagnostics}");
        for line in lines {
            assert!(line.starts_with("srs-mcp: "), "{diagnostics}");
            assert!(line.contains("Approval required"), "{diagnostics}");
        }
        assert!(
            !replies
                .iter()
                .any(|reply| reply.to_string().contains("Approval required")),
            "the notice belongs on stderr, not inside a tool result: {replies:?}"
        );
    }

    #[test]
    fn net_open_leaves_the_ttl_default_to_the_bridge() {
        let _env = env_guard();
        let Some((fixture, dir, state, handle, _token)) =
            tauri::async_runtime::block_on(start_fixture_bridge("mcp-ttl"))
        else {
            eprintln!("skipping srs-mcp TTL test: node fixture unavailable");
            return;
        };
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            handle
                .endpoint_path()
                .to_str()
                .expect("endpoint path must be UTF-8"),
        );
        let dest = format!("127.0.0.1:{}", fixture.echo_port);

        // Without a policy maximum an omitted TTL must reach the caller as the
        // bridge default (600), not as a number this process invented.
        for (ttl, expected) in [(Value::Null, 600u64), (json!(0), 600), (json!(90), 90)] {
            let mut arguments = json!({ "host": "Fixture", "dest": dest });
            if !ttl.is_null() {
                arguments["ttlSec"] = ttl.clone();
            }
            let replies = serve_calls(&[tool_call(30, "srs_net_open", arguments)], true);
            assert!(!tool_is_error(&replies[0]), "{ttl}: {replies:?}");
            let forward: Value =
                serde_json::from_str(&tool_text(&replies[0])).expect("forward JSON");
            assert_eq!(forward["ttlSec"], expected, "{ttl}: {forward}");
            let forward_id = forward["forwardId"]
                .as_str()
                .expect("forward id must be reported")
                .to_string();
            tauri::async_runtime::block_on(crate::commands::tunnel_stop(&state, forward_id))
                .expect("the test forward must stop");
        }

        // A policy maximum replaces the default and refuses a longer TTL. The
        // omitted-TTL call must not be refused with the 600 this server used to
        // send on its own.
        fs::write(
            dir.join(crate::agent::policy::POLICY_FILE),
            r#"{"network": {"maxTtlSec": 60}}"#,
        )
        .expect("policy file");
        let replies = serve_calls(
            &[
                tool_call(
                    31,
                    "srs_net_open",
                    json!({ "host": "Fixture", "dest": dest }),
                ),
                tool_call(
                    32,
                    "srs_net_open",
                    json!({ "host": "Fixture", "dest": dest, "ttlSec": 90 }),
                ),
            ],
            true,
        );
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let forward: Value = serde_json::from_str(&tool_text(&replies[0])).expect("forward JSON");
        assert_eq!(forward["ttlSec"], 60, "{forward}");
        let forward_id = forward["forwardId"]
            .as_str()
            .expect("forward id must be reported")
            .to_string();
        tauri::async_runtime::block_on(crate::commands::tunnel_stop(&state, forward_id))
            .expect("the test forward must stop");

        assert!(tool_is_error(&replies[1]), "{replies:?}");
        let message = tool_text(&replies[1]);
        assert!(message.contains("policy_denied"), "{message}");
        assert!(message.contains("maxTtlSec"), "{message}");

        cleanup_fixture(&fixture, &dir, handle);
    }

    #[test]
    fn one_session_holds_at_most_four_forwards() {
        let _env = env_guard();
        let Some((fixture, dir, state, handle, _token)) =
            tauri::async_runtime::block_on(start_fixture_bridge("mcp-forwards"))
        else {
            eprintln!("skipping srs-mcp forward-budget test: node fixture unavailable");
            return;
        };
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            handle
                .endpoint_path()
                .to_str()
                .expect("endpoint path must be UTF-8"),
        );

        // Five opens in one serve session. Keep the first four alive long enough
        // that TTL expiry cannot free a slot mid-test; the fifth is refused.
        let calls: Vec<Value> = (0..5)
            .map(|index| {
                tool_call(
                    50 + index,
                    "srs_net_open",
                    json!({
                        "host": "Fixture",
                        "dest": format!("127.0.0.1:{}", fixture.echo_port),
                        "ttlSec": 60,
                    }),
                )
            })
            .collect();
        let replies = serve_calls(&calls, true);
        assert_eq!(replies.len(), 5, "{replies:?}");

        let mut forward_ids = Vec::new();
        for reply in &replies[..4] {
            assert!(!tool_is_error(reply), "{reply}");
            let forward: Value = serde_json::from_str(&tool_text(reply)).expect("forward JSON");
            assert!(
                forward["endpoint"]
                    .as_str()
                    .is_some_and(|endpoint| endpoint.starts_with("127.0.0.1:")),
                "{forward}"
            );
            assert_eq!(forward["ttlSec"], 60, "{forward}");
            forward_ids.push(
                forward["forwardId"]
                    .as_str()
                    .expect("forward id must be reported")
                    .to_string(),
            );
        }

        let last = &replies[4];
        assert!(tool_is_error(last), "{last}");
        let message = tool_text(last);
        assert!(
            message.contains(&format!("{MAX_ACTIVE_FORWARDS} port forwards")),
            "the refusal must name the limit: {message}"
        );

        // Release the four forwards explicitly: their MCP keep-alive threads
        // hold one app connection each until the app closes the tunnel.
        for forward_id in forward_ids {
            tauri::async_runtime::block_on(crate::commands::tunnel_stop(&state, forward_id))
                .expect("the test forward must stop");
        }
        cleanup_fixture(&fixture, &dir, handle);
    }

    // ------------------------------------------------------------- agent run

    /// The record the app sends once `agent.run` created its task.
    fn agent_task(id: &str) -> Value {
        json!({
            "id": id,
            "hostId": "conn-1",
            "host": "Fixture",
            "command": "codex exec",
            "status": "running",
            "startedAt": 1,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c"
        })
    }

    #[test]
    fn srs_agent_run_sends_the_shared_contract_and_answers_at_once() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![vec![json!({
            "event": "task",
            "task": agent_task("task-9")
        })]]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let replies = serve_calls(
            &[
                tool_call(
                    60,
                    "srs_agent_run",
                    json!({
                        "host": "conn-fixture",
                        "agent": "custom",
                        "profileId": "ap-0123456789ab",
                        "prompt": "fix the failing test\n",
                        "cwd": "/srv/app",
                        "model": "gpt-5",
                        "sandbox": "read-only",
                        "shell": "powershell",
                        "customCommand": "my-agent --print",
                        "timeoutSec": 120
                    }),
                ),
                rpc(json!(61), "ping", json!({})),
            ],
            true,
        );
        assert_eq!(replies.len(), 2, "{replies:?}");
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let result: Value = serde_json::from_str(&tool_text(&replies[0])).expect("agent run JSON");
        assert_eq!(result["taskId"], "task-9", "{result}");
        assert_eq!(result["status"], "running", "{result}");
        assert!(
            result["note"]
                .as_str()
                .is_some_and(|note| note.contains("srs_task_status")),
            "{result}"
        );
        // Output belongs to the task log, not to this answer.
        assert!(result.get("stdout").is_none(), "{result}");
        assert!(result.get("stderr").is_none(), "{result}");
        // The single stdio loop answered the next message: the tool did not
        // wait for the run.
        assert_eq!(replies[1]["id"], 61, "{replies:?}");
        assert_eq!(replies[1]["result"], json!({}));

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_AGENT_RUN);
        assert_eq!(requests[0]["method"], "agent.run");
        let params = &requests[0]["params"];
        assert_eq!(params["host"], "conn-fixture");
        assert_eq!(params["agent"], "custom");
        assert_eq!(params["profileId"], "ap-0123456789ab");
        assert_eq!(params["prompt"], "fix the failing test\n");
        assert_eq!(params["cwd"], "/srv/app");
        assert_eq!(params["model"], "gpt-5");
        assert_eq!(params["sandbox"], "read-only");
        assert_eq!(params["shell"], "powershell");
        assert_eq!(params["customCommand"], "my-agent --print");
        assert_eq!(params["timeoutSec"], 120);
    }

    #[test]
    fn srs_agent_run_leaves_omitted_options_to_the_bridge() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![vec![json!({
            "event": "task",
            "task": agent_task("task-10")
        })]]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        // Every option omitted: the tool sends nulls instead of inventing a
        // sandbox level, cwd or timeout the bridge owns.
        let replies = serve_calls(
            &[tool_call(
                62,
                "srs_agent_run",
                json!({ "host": "Fixture", "agent": "pi", "prompt": "look around" }),
            )],
            true,
        );
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let result: Value = serde_json::from_str(&tool_text(&replies[0])).expect("agent run JSON");
        assert_eq!(result["taskId"], "task-10", "{result}");

        let requests = server.join().expect("fake bridge must end");
        let params = &requests[0]["params"];
        for key in [
            "profileId",
            "cwd",
            "model",
            "sandbox",
            "shell",
            "customCommand",
            "timeoutSec",
        ] {
            assert!(params[key].is_null(), "{key}: {params}");
        }
        assert_eq!(params["agent"], "pi");
    }

    #[test]
    fn srs_agent_run_lets_a_profile_name_the_agent() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![vec![json!({
            "event": "task",
            "task": agent_task("task-11")
        })]]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        // No `agent`: the profile names it. The wire carries an empty agent,
        // which the bridge replaces after resolving the profile, exactly as
        // `srs agent run --profile` does.
        let replies = serve_calls(
            &[tool_call(
                63,
                "srs_agent_run",
                json!({
                    "host": "Fixture",
                    "profileId": "  ap-0123456789ab  ",
                    "prompt": "review the diff"
                }),
            )],
            true,
        );
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let result: Value = serde_json::from_str(&tool_text(&replies[0])).expect("agent run JSON");
        assert_eq!(result["taskId"], "task-11", "{result}");

        let requests = server.join().expect("fake bridge must end");
        let params = &requests[0]["params"];
        assert_eq!(params["agent"], "", "{params}");
        assert_eq!(params["profileId"], "ap-0123456789ab", "{params}");
        assert!(params["sandbox"].is_null(), "{params}");
    }

    #[test]
    fn srs_profiles_list_reads_the_local_store_without_allow_exec() {
        let _env = env_guard();
        let dir = crate::agent::tests::test_dir("mcp-profiles");
        let _data = EnvGuard::set(
            "SRS_DATA_DIR",
            dir.to_str().expect("test dir must be UTF-8"),
        );
        let saved = profiles::save(
            &dir,
            profiles::ProfileInput {
                name: "Reviewer".into(),
                agent: "claude".into(),
                instructions: "Review the diff".into(),
                ..profiles::ProfileInput::default()
            },
        )
        .expect("a profile must save");

        // No --allow-exec: the profile list is a local file read, like the
        // policy-free part of the runtime inventory.
        let replies = serve_calls(&[tool_call(64, "srs_profiles_list", json!({}))], false);
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let listed: Value =
            serde_json::from_str(&tool_text(&replies[0])).expect("profile list JSON");
        assert_eq!(listed["profiles"][0]["id"], saved.id, "{listed}");
        assert_eq!(listed["profiles"][0]["name"], "Reviewer", "{listed}");
        assert_eq!(listed["profiles"][0]["revision"], 1, "{listed}");
        assert!(listed.get("error").is_none(), "{listed}");

        // A broken file is the page's answer too: an empty list plus the error,
        // not a tool error that hides the entries a user could still recover.
        fs::write(dir.join(profiles::PROFILES_FILE), "{not json").expect("broken file");
        let replies = serve_calls(&[tool_call(65, "srs_profiles_list", json!({}))], false);
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let listed: Value =
            serde_json::from_str(&tool_text(&replies[0])).expect("profile list JSON");
        assert_eq!(listed["profiles"], json!([]), "{listed}");
        assert!(
            listed["error"]
                .as_str()
                .is_some_and(|error| error.contains(profiles::PROFILES_FILE)),
            "{listed}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------- task list

    #[test]
    fn srs_task_list_trims_its_filters_and_forwards_them() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![vec![json!({
            "event": "result",
            "data": { "tasks": [{ "id": "task-1", "status": "running" }] }
        })]]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let replies = serve_calls(
            &[tool_call(
                70,
                "srs_task_list",
                json!({ "limit": 5, "host": "  Fixture  ", "status": " running " }),
            )],
            true,
        );
        assert_eq!(replies.len(), 1, "{replies:?}");
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let result: Value = serde_json::from_str(&tool_text(&replies[0])).expect("task list JSON");
        assert_eq!(result["tasks"][0]["id"], "task-1", "{result}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 1, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_TASK_LIST);
        assert_eq!(requests[0]["method"], "task.list");
        let params = &requests[0]["params"];
        assert_eq!(params["limit"], 5);
        // A padded host and status are sent trimmed, exactly as the CLI and the
        // bridge accept them (" running" must not read as a typo).
        assert_eq!(params["host"], "Fixture");
        assert_eq!(params["status"], "running");
    }

    #[test]
    fn srs_task_list_leaves_omitted_filters_off_the_wire() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![
            vec![json!({ "event": "result", "data": { "tasks": [] } })],
            vec![json!({ "event": "result", "data": { "tasks": [] } })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let replies = serve_calls(
            &[
                tool_call(71, "srs_task_list", json!({})),
                // A blank filter is omitted too: sending it would match nothing.
                tool_call(
                    72,
                    "srs_task_list",
                    json!({ "host": "   ", "status": "  " }),
                ),
            ],
            true,
        );
        assert_eq!(replies.len(), 2, "{replies:?}");
        for reply in &replies {
            assert!(!tool_is_error(reply), "{reply}");
            let result: Value = serde_json::from_str(&tool_text(reply)).expect("task list JSON");
            assert_eq!(result["tasks"], json!([]), "{result}");
        }

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        for request in &requests {
            assert_eq!(request["method"], protocol::METHOD_TASK_LIST);
            assert_eq!(
                request["params"],
                json!({}),
                "the bridge default applies when no filter was named"
            );
        }
    }

    #[test]
    fn srs_task_list_refuses_a_bad_limit_and_status_locally() {
        let replies = serve_calls(
            &[
                tool_call(73, "srs_task_list", json!({ "status": "bogus" })),
                tool_call(74, "srs_task_list", json!({ "status": "RUNNING" })),
                tool_call(75, "srs_task_list", json!({ "limit": 0 })),
                tool_call(
                    76,
                    "srs_task_list",
                    json!({ "limit": tasks::MAX_LIST_LIMIT + 1 }),
                ),
                tool_call(77, "srs_task_list", json!({ "limit": -1 })),
            ],
            true,
        );
        assert_eq!(replies.len(), 5, "{replies:?}");
        for reply in &replies {
            assert_eq!(
                reply["error"]["code"],
                INVALID_PARAMS,
                "{}",
                tool_text(reply)
            );
        }
    }

    // ------------------------------------------------------------- task retry

    /// The record the app sends once `task.retry` created its new run.
    fn retried_task(id: &str, retry_of: &str) -> Value {
        json!({
            "id": id,
            "hostId": "conn-1",
            "host": "Fixture",
            "command": "echo ok",
            "status": "running",
            "startedAt": 2,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c",
            "retryOf": retry_of
        })
    }

    #[test]
    fn srs_task_retry_sends_only_the_id_and_answers_at_the_first_task() {
        let _env = env_guard();
        let (address, server) = fake_bridge(vec![
            vec![
                json!({
                    "event": "notice",
                    "message": "Approval required: task.retry on Fixture is waiting as apr-7-1",
                }),
                json!({ "event": "task", "task": retried_task("task-11", "task-1") }),
            ],
            vec![json!({
                "event": "error",
                "code": "task_not_retryable",
                "message": "Task task-0 is still running, so it cannot be retried",
            })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let (replies, diagnostics) = serve_calls_with_err(
            &[
                tool_call(80, "srs_task_retry", json!({ "taskId": "task-1" })),
                rpc(json!(81), "ping", json!({})),
                tool_call(82, "srs_task_retry", json!({ "taskId": "task-0" })),
            ],
            true,
        );
        assert_eq!(replies.len(), 3, "{replies:?}");
        assert!(!tool_is_error(&replies[0]), "{replies:?}");
        let retried: Value = serde_json::from_str(&tool_text(&replies[0])).expect("retry JSON");
        assert_eq!(retried["taskId"], "task-11", "{retried}");
        assert_eq!(retried["status"], "running", "{retried}");
        assert!(
            retried["note"]
                .as_str()
                .is_some_and(|note| note.contains("srs_task_status")),
            "{retried}"
        );
        // The answer is the start, not the run: output belongs to the task log.
        assert!(retried.get("stdout").is_none(), "{retried}");
        // The single stdio loop answered the next message instead of waiting
        // for the retried command.
        assert_eq!(replies[1]["id"], 81, "{replies:?}");
        assert_eq!(replies[1]["result"], json!({}));
        assert!(
            !tool_text(&replies[0]).contains("Approval required"),
            "the notice belongs on stderr: {}",
            tool_text(&replies[0])
        );

        // A refusal keeps the bridge's message and code.
        assert!(tool_is_error(&replies[2]), "{replies:?}");
        assert_eq!(
            tool_text(&replies[2]),
            "Task task-0 is still running, so it cannot be retried (task_not_retryable)"
        );

        // A parked ask-mode retry is announced on stderr, like every other
        // changing call this server relays.
        assert!(
            diagnostics.contains("srs-mcp: Approval required"),
            "{diagnostics}"
        );

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_TASK_RETRY);
        assert_eq!(requests[0]["method"], "task.retry");
        assert_eq!(
            requests[0]["params"],
            json!({ "id": "task-1" }),
            "a retry names only the original task id"
        );
        assert_eq!(requests[1]["params"], json!({ "id": "task-0" }));
    }

    // -------------------------------------------------- detached task (M2-2b1)

    /// `detached` is forwarded only when the caller named it (`null` would not
    /// parse as the bridge's bool), and the tool still answers at the first task
    /// record: a detached start is not waited for either.
    #[test]
    fn srs_task_run_forwards_detached_and_answers_at_the_first_task() {
        let _env = env_guard();
        let mut detached = agent_task("task-20");
        detached["detached"] = json!(true);
        detached["runtime"] = json!("remote-detached");
        detached["remotePid"] = json!(4321);
        detached["remoteDir"] = json!("/home/deploy/.srs/tasks/task-20");
        let (address, server) = fake_bridge(vec![
            vec![json!({ "event": "task", "task": detached })],
            vec![json!({ "event": "task", "task": agent_task("task-21") })],
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let replies = serve_calls(
            &[
                tool_call(
                    100,
                    "srs_task_run",
                    json!({
                        "host": "Fixture",
                        "command": "sleep 600",
                        "cwd": "/srv/app",
                        "timeoutSec": 600,
                        "detached": true
                    }),
                ),
                // An attached call keeps the pre-M2-2b1 request shape.
                tool_call(
                    101,
                    "srs_task_run",
                    json!({ "host": "Fixture", "command": "echo ok" }),
                ),
            ],
            true,
        );
        assert_eq!(replies.len(), 2, "{replies:?}");
        for reply in &replies {
            assert!(!tool_is_error(reply), "{replies:?}");
            let started: Value =
                serde_json::from_str(&tool_text(reply)).expect("task run JSON");
            assert!(
                started["note"]
                    .as_str()
                    .is_some_and(|note| note.contains("srs_task_status")),
                "{started}"
            );
        }
        let detached_start: Value =
            serde_json::from_str(&tool_text(&replies[0])).expect("task run JSON");
        assert_eq!(detached_start["taskId"], "task-20", "{detached_start}");

        let requests = server.join().expect("fake bridge must end");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert_eq!(requests[0]["method"], protocol::METHOD_TASK_RUN);
        assert_eq!(requests[0]["params"]["detached"], true);
        assert_eq!(requests[0]["params"]["command"], "sleep 600");
        assert_eq!(requests[0]["params"]["cwd"], "/srv/app");
        assert_eq!(requests[0]["params"]["timeoutSec"], 600);
        assert!(
            requests[1]["params"].get("detached").is_none(),
            "an omitted `detached` must stay off the wire: {:?}",
            requests[1]
        );
    }

    /// A `detached` that is not a boolean is invalid params, not a request the
    /// bridge has to refuse.
    #[test]
    fn srs_task_run_refuses_a_non_boolean_detached() {
        let replies = serve_calls(
            &[tool_call(
                102,
                "srs_task_run",
                json!({ "host": "h", "command": "c", "detached": "yes" }),
            )],
            true,
        );
        assert_eq!(replies.len(), 1, "{replies:?}");
        assert_eq!(replies[0]["error"]["code"], INVALID_PARAMS, "{replies:?}");
        assert!(
            replies[0]["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("`detached` must be a boolean")),
            "{replies:?}"
        );
    }

    #[test]
    fn agent_run_arguments_are_validated_as_invalid_params() {
        // The tail of this test points SRS_AGENT_ENDPOINT at a missing
        // descriptor, so it must hold the env lock: otherwise it can clobber
        // the endpoint of a parallel test and starve it of the bridge.
        let _env = env_guard();
        // Argument problems never reach the bridge: they are JSON-RPC invalid
        // params, exactly like the other tools, so the session stays usable.
        let long_prompt = "x".repeat(MAX_AGENT_PROMPT_BYTES + 1);
        let cases = vec![
            (
                json!({ "agent": "pi", "prompt": "p" }),
                "missing required string argument `host`",
            ),
            (
                // Neither the agent nor a profile: the request could never
                // become a run, so it is refused before reaching the bridge.
                json!({ "host": "h", "prompt": "p" }),
                "`agent` or `profileId` is required",
            ),
            (
                json!({ "host": "h", "profileId": "  ", "prompt": "p" }),
                "`agent` or `profileId` is required",
            ),
            (
                json!({ "host": "h", "agent": "bogus", "prompt": "p" }),
                "`agent` must be pi, codex, claude, cursor-agent, qoderclicn or custom",
            ),
            (
                json!({ "host": "h", "agent": "pi" }),
                "missing required string argument `prompt`",
            ),
            (
                json!({ "host": "h", "agent": "pi", "prompt": "   " }),
                "`prompt` must not be empty",
            ),
            (
                json!({ "host": "h", "agent": "pi", "prompt": long_prompt }),
                "an agent prompt accepts at most 49152 bytes",
            ),
            (
                // 32700 quotes are under the raw bound but escape to 65400
                // bytes, which would overflow the bridge's 64 KiB request line.
                // Refused as invalid params here, so the bridge is never sent a
                // line it would answer by closing the connection.
                json!({ "host": "h", "agent": "pi", "prompt": "\"".repeat(32700) }),
                "once JSON-escaped",
            ),
            (
                json!({ "host": "h", "agent": "custom", "prompt": "p" }),
                "`customCommand` is required when `agent` is custom",
            ),
            (
                json!({
                    "host": "h",
                    "agent": "codex",
                    "prompt": "p",
                    "customCommand": "do-it"
                }),
                "`customCommand` is only valid when `agent` is custom",
            ),
            (
                json!({
                    "host": "h",
                    "agent": "pi",
                    "prompt": "p",
                    "sandbox": "danger-full-access"
                }),
                "`sandbox` must be read-only or workspace-write",
            ),
            (
                json!({ "host": "h", "agent": "pi", "prompt": "p", "shell": "bash" }),
                "`shell` must be posix, cmd or powershell",
            ),
            (
                json!({
                    "host": "h",
                    "agent": "pi",
                    "prompt": "p",
                    "timeoutSec": -1
                }),
                "`timeoutSec` must be a non-negative integer",
            ),
        ];
        let calls: Vec<Value> = cases
            .iter()
            .enumerate()
            .map(|(index, (arguments, _))| {
                tool_call(70 + index as i64, "srs_agent_run", arguments.clone())
            })
            .collect();
        let replies = serve_calls(&calls, true);
        assert_eq!(replies.len(), cases.len(), "{replies:?}");
        for (reply, (arguments, needle)) in replies.iter().zip(&cases) {
            assert_eq!(
                reply["error"]["code"], INVALID_PARAMS,
                "{arguments}: {reply}"
            );
            assert!(
                reply["error"]["message"]
                    .as_str()
                    .is_some_and(|message| message.contains(needle)),
                "{arguments}: {reply}"
            );
            assert!(
                reply.get("result").is_none(),
                "an invalid call must not become a tool result: {reply}"
            );
        }

        // At the bound the prompt is accepted (the bridge lookup then fails
        // because no app is running here).
        let missing = std::env::temp_dir().join("srs-mcp-no-such-app/agent/endpoint.json");
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            missing.to_str().expect("probe path must be UTF-8"),
        );
        let at_bound = "x".repeat(MAX_AGENT_PROMPT_BYTES);
        let replies = serve_calls(
            &[tool_call(
                90,
                "srs_agent_run",
                json!({ "host": "h", "agent": "custom", "prompt": at_bound, "customCommand": "sh" }),
            )],
            true,
        );
        assert!(tool_is_error(&replies[0]), "{replies:?}");
        assert!(
            !tool_text(&replies[0]).contains("must be"),
            "the prompt at the bound must reach the bridge: {}",
            tool_text(&replies[0])
        );
    }
}
