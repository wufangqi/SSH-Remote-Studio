//! `srs-mcp` — Model Context Protocol server over stdio (M1a).
//!
//! The server is a translation layer, not a second implementation of the
//! bridge: every tool call becomes one request on the existing loopback IPC
//! (see [`crate::agent::protocol`]), so the app keeps ownership of connections,
//! credentials, forwards and task records. stdout carries protocol JSON only;
//! diagnostics go to stderr.
//!
//! Read-only tools (`srs_hosts_list`, `srs_task_status`, `srs_task_logs`) work
//! out of the box. Tools that change a remote host (`srs_ssh_exec`,
//! `srs_net_open`, `srs_task_run`) require the server to be started with
//! `--allow-exec`; without it they stay listed (so a client can explain why)
//! but every call returns an MCP tool error.
//!
//! A policy in mode `"ask"` parks a call until a human answers it in the app.
//! That wait is not silent: the bridge's `notice` events (the approval request,
//! output-limit warnings) are written to stderr as `srs-mcp: …` while the tool
//! is still running. Approval is a guard against accidental writes plus an
//! audit trail, never a security sandbox, and this server offers no way to
//! approve its own call.
//!
//! `srs_task_run` does not wait for the command: it answers as soon as the app
//! has created the task record, because the task keeps running in the app after
//! the MCP call (and even after `srs-mcp` exits). Progress and output are read
//! back through `srs_task_status` and `srs_task_logs`, so one long task never
//! blocks the single stdio loop that has to answer `ping` and those polls.
//!
//! Resource limits: one request line is capped at [`MAX_LINE_BYTES`], a tool
//! result buffers at most [`OUTPUT_CAP_BYTES`] of remote output per stream
//! (`truncated: true` instead of growing without bound), one process holds at
//! most [`MAX_ACTIVE_FORWARDS`] port forwards, and a forward whose caller did
//! not name a TTL gets the bridge default (600 seconds, or the policy's
//! `maxTtlSec`). The default deliberately lives on the bridge side: sending a
//! number from here would fight a smaller policy maximum.

use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::agent::client::{self, AgentClient};
use crate::agent::protocol::{self, Event};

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
pub const SERVER_NAME: &str = "srs-mcp";

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

/// Tools that change a remote host and therefore need `--allow-exec`.
const GATED_TOOLS: [&str; 3] = ["srs_ssh_exec", "srs_net_open", "srs_task_run"];

pub const USAGE: &str = "\
srs-mcp — MCP server for SSH Remote Studio (stdio)

Usage:
  srs-mcp [--allow-exec]

Options:
  --allow-exec   Enable the tools that change a remote host: srs_ssh_exec,
                 srs_net_open and srs_task_run. Without it they are still
                 listed by tools/list but every tools/call fails with an MCP
                 tool error. srs_hosts_list, srs_task_status and srs_task_logs
                 are always available.
  --help         Print this help.
  --version      Print the version.

The server speaks line-delimited JSON-RPC 2.0 over stdin/stdout and drives the
running SSH Remote Studio app through the same loopback agent bridge as `srs`
(SRS_AGENT_ENDPOINT and SRS_DATA_DIR apply). stdout carries protocol JSON only;
diagnostics go to stderr.

Policy:
  The target app's agent-policy.json is enforced on the bridge. mode
  \"read-only\" refuses srs_ssh_exec, srs_net_open and srs_task_run; the
  read-only methods (srs_hosts_list, srs_task_status, srs_task_logs) and the
  bridge's own ping stay available. mode \"ask\" runs the same host, command and
  destination rules and then parks a write call in
  agent/approvals/pending/ until a human answers it in the app's Approvals
  panel (approvalTimeoutSec, default 300 seconds): the call can block until
  then, fails with approval_timeout when nobody answers, and a refusal arrives
  as code policy_denied with reason approval_denied. Host, command and
  destination rules can refuse a call, and each decision is appended to
  logs/agent-audit.jsonl unless the policy sets \"audit\": false (the rules
  still apply, only the trail stops). An empty allow list means no restriction.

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
srs_task_logs for progress and output. srs_net_open keeps at most 4 forwards per
process; when ttlSec is omitted the bridge applies its default (600 seconds, or
the policy's maxTtlSec, which may also refuse a TTL that is too long).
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
        "instructions": "Tools drive the running SSH Remote Studio app. srs_hosts_list, srs_task_status and srs_task_logs are read-only; srs_ssh_exec, srs_net_open and srs_task_run change a remote host and only work when srs-mcp was started with --allow-exec. The app's agent-policy.json can refuse any of these calls (mode \"read-only\" refuses the three changing tools but keeps srs_hosts_list, srs_task_status, srs_task_logs and ping available); a refusal is reported as a tool error naming the rule. mode \"ask\" instead parks a changing call until a human answers it in the app's Approvals panel (approvalTimeoutSec, default 300s): the call can block until then, a refusal arrives as code policy_denied with reason approval_denied, and an unanswered call fails with approval_timeout. Give the host's tool timeout enough room for that wait. An approval is a guard against accidental writes and an audit trail, not a security sandbox: the queue is plain files the local user can write, and srs-mcp cannot approve its own call. The policy is advisory string matching inside the app, not a sandbox. srs_task_run returns as soon as the task starts; poll srs_task_status/srs_task_logs for its output. srs_net_open uses 600 seconds when ttlSec is omitted, unless the policy caps it with maxTtlSec."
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
            Ok(finish(task_run(
                host,
                command,
                cwd.as_deref(),
                shell.as_deref(),
                timeout,
                err,
            )))
        }
        "srs_task_status" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_status(task_id)))
        }
        "srs_task_logs" => {
            let task_id = required_string(args, "taskId")?;
            Ok(finish(task_logs(task_id)))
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
            "description": "Start a persistent task on a saved host and return immediately with its task id and status. Poll srs_task_status for progress and srs_task_logs for the output; this call does not wait for the command and does not return its stdout/stderr. The task keeps running in the app after the call returns (and after srs-mcp exits), so the record and logs stay reachable. Requires srs-mcp to be started with --allow-exec.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": { "type": "string", "description": "Saved host id or name." },
                    "command": { "type": "string", "description": "Command text handed to the remote shell verbatim." },
                    "cwd": { "type": "string", "description": "Remote directory the command runs from." },
                    "shell": { "type": "string", "enum": ["posix", "cmd", "powershell"], "description": "Shell that runs the cwd prefix: posix (default), cmd or powershell for a Windows remote." },
                    "timeoutSec": { "type": "integer", "minimum": 0, "description": "Wall-clock limit in seconds; 0 means no limit, omitted uses the app default (300)." }
                },
                "required": ["host", "command"],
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
            "name": "srs_task_logs",
            "description": "Read the combined stdout+stderr log of one persisted task. At most 1 MiB is returned; a longer log ends with an explicit truncation marker. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "Task id returned by srs_task_run." }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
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
    err: &mut dyn Write,
) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(
        protocol::METHOD_TASK_RUN,
        json!({
            "host": host,
            "command": command,
            "cwd": cwd,
            "shell": shell,
            "timeoutSec": timeout_sec,
        }),
    )?;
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

fn task_status(task_id: &str) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_STATUS, json!({ "id": task_id }))?;
    match client.read_for(&id)?.event {
        Event::Result { data } => Ok(ToolResult::json(&data)),
        Event::Error { code, message } => Err(format!("{message} ({code})")),
        other => Err(format!("unexpected agent response: {other:?}")),
    }
}

fn task_logs(task_id: &str) -> Result<ToolResult, String> {
    let mut client = AgentClient::connect()?;
    let id = client.request(protocol::METHOD_TASK_LOGS, json!({ "id": task_id }))?;
    let mut log = Output::new();
    loop {
        match client.read_for(&id)?.event {
            Event::Stdout { data } => log.push_base64(&data)?,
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
        (replies, String::from_utf8(err).expect("stderr must be UTF-8"))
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
                "srs_ssh_exec",
                "srs_net_open",
                "srs_task_run",
                "srs_task_status",
                "srs_task_logs"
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
            ],
            true,
        );
        assert_eq!(replies.len(), 7);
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
        assert!(tool_text(&replies[4]).contains("Host not found"));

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
    /// without a live approval (which would depend on the app).
    fn fake_bridge(scripts: Vec<Vec<Value>>) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{BufRead as _, Write as _};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener must bind");
        let address = listener
            .local_addr()
            .expect("loopback address")
            .to_string();
        let handle = std::thread::spawn(move || {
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
                for mut event in script {
                    event["id"] = request["id"].clone();
                    let mut encoded = serde_json::to_vec(&event).expect("event must encode");
                    encoded.push(b'\n');
                    stream.write_all(&encoded).expect("event must be written");
                    stream.flush().expect("event must be flushed");
                }
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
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
        ]);
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address);
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let (replies, diagnostics) = serve_calls_with_err(
            &[
                tool_call(1, "srs_ssh_exec", json!({ "host": "Fixture", "command": "echo ok" })),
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
            ],
            true,
        );
        server.join().expect("fake bridge thread must end");

        assert_eq!(replies.len(), 3, "{replies:?}");
        for reply in &replies {
            assert!(!tool_is_error(reply), "{reply}");
        }
        // One diagnostic line per parked call, prefixed so the host log shows
        // where it came from. stdout carries protocol JSON only.
        let lines: Vec<&str> = diagnostics.lines().collect();
        assert_eq!(lines.len(), 3, "{diagnostics}");
        for line in lines {
            assert!(line.starts_with("srs-mcp: "), "{diagnostics}");
            assert!(line.contains("Approval required"), "{diagnostics}");
        }
        assert!(
            !replies.iter().any(|reply| reply.to_string().contains("Approval required")),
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
                tool_call(31, "srs_net_open", json!({ "host": "Fixture", "dest": dest })),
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
}
