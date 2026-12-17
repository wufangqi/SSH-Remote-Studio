//! Wire protocol of the local agent bridge (M0).
//!
//! The transport is line-delimited JSON over loopback TCP: one JSON object per
//! line in both directions. The endpoint file records `"transport": "tcp"` so a
//! later move to a named pipe / Unix socket (or to a separate `srsd` process)
//! only has to add a transport implementation, not change the messages.
//!
//! Every request carries the endpoint token. The server answers with a `hello`
//! event first, then zero or more streaming events for the request id, and the
//! stream always ends in `exit`, `error` or `closed`. A request id is chosen by
//! the client and echoed on every event so interleaved streams stay
//! distinguishable.
//!
//! Binary payloads (stdout/stderr bytes) travel base64 encoded so arbitrary
//! remote output survives the JSON round trip without lossy re-encoding.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Bumped when a message shape changes incompatibly. The CLI refuses to talk
/// to a server with a different version instead of misreading its events.
pub const PROTOCOL_VERSION: u32 = 1;

/// Methods implemented by the in-app server. Kept as constants so the CLI and
/// the service layer cannot drift apart on spelling.
pub const METHOD_PING: &str = "ping";
pub const METHOD_HOSTS_LIST: &str = "hosts.list";
pub const METHOD_SSH_EXEC: &str = "ssh.exec";
pub const METHOD_NET_OPEN: &str = "net.open";
pub const METHOD_TASK_RUN: &str = "task.run";
/// Read one task record. A `running` detached task (M2-2b2) is reconciled with
/// its remote runner first, so the answer can be a terminal record; every other
/// record is answered as stored.
pub const METHOD_TASK_STATUS: &str = "task.status";
/// Read a task's log. For a detached task this is one bounded tail of the
/// runner's remote `output.log`; with `follow` the bridge keeps polling that
/// remote log until the runner writes its terminal state.
pub const METHOD_TASK_LOGS: &str = "task.logs";
/// List persisted task records, newest first (M2-2a). Read-only: it never
/// resolves a profile, opens a connection or rewrites a record, so it is
/// available in policy mode `read-only` beside `task.status`/`task.logs`.
pub const METHOD_TASK_LIST: &str = "task.list";
/// Stop a task that is still running in this bridge process (M1b-6). Answers
/// at once with `{id, status: "cancel_requested"}`; the task itself ends its
/// SSH channel and closes its record as `cancelled`. A detached task (M2-2b2)
/// is stopped through the `cancel` file its remote runner polls; its record
/// stays `running` until a later reconcile reads the runner's own state.
pub const METHOD_TASK_CANCEL: &str = "task.cancel";
/// Delete one persisted task record and its logs (task center, local only).
/// Answers `{id, deleted}`: `deleted: false` when nothing was stored under that
/// id (idempotent), and a `running` task is refused with `task_not_deletable`
/// until it is cancelled. The remote host is not touched: a detached task's
/// remote directory keeps its own retention policy.
pub const METHOD_TASK_DELETE: &str = "task.delete";
/// Re-run one finished ordinary task from its own record (M1b-7). Streams the
/// same `task`/stdout/stderr/exit events as `task.run`; the new record carries
/// `retryOf`. An agent task is refused because its prompt is never persisted.
pub const METHOD_TASK_RETRY: &str = "task.retry";
/// Delegate one subtask from a running local leader task to an explicit member
/// Profile (single-host serial delegation). The child runs as an independent
/// local `agent.run` task carrying `parentTaskId`/`rootTaskId`/`delegationDepth`.
/// Answers with the child's final status once it finishes; the child's own
/// `agent.run` still goes through the full local gates and approval queue.
pub const METHOD_TASK_DELEGATE: &str = "task.delegate";
/// Run one prompt through a `codex`/`pi`/`claude`/`cursor-agent`/`qoderclicn`
/// or custom CLI on a saved remote host (M1b-5a). Streams the same
/// `task`/stdout/stderr/exit events as `task.run`.
pub const METHOD_AGENT_RUN: &str = "agent.run";
/// List the agent runtimes this app knows: the built-in Codex/Pi dispatchers,
/// the structured CLIs detected on one host and the custom definitions in
/// `<data>/agent-runtimes.json`.
/// Read-only without `probe`; `probe` runs the fixed `command -v`/`--version`
/// scripts (a login-shell pass only for candidates the plain PATH misses)
/// through the host rules like `ssh.exec`.
pub const METHOD_RUNTIMES_LIST: &str = "runtimes.list";
/// List the real model ids one runtime reports on one host.
///
/// Params: `{host, agent}` (`host` is a saved host id/name or `local`; `agent`
/// is a built-in runtime id whose descriptor has `models: true`: `codex`, `pi`,
/// `cursor-agent` or `qoderclicn`). Answers `{hostId, agent, models: [{id,
/// label, provider?}]}`.
///
/// Read-only and never queued for approval. The bridge runs one fixed,
/// argument-free command (`codex debug models`, `pi --list-models`,
/// `cursor-agent --list-models`, `qoderclicn --list-models`) on the host
/// through the same host rules and audit trail as `runtimes.list --probe`; a
/// remote CLI that only the login-shell `PATH` sees is resolved the same way.
/// `claude`, `gemini` and custom definitions are refused with `validation`.
/// Nothing is cached and no credential or config file is read; errors are
/// fixed descriptions, never CLI output.
pub const METHOD_RUNTIMES_MODELS: &str = "runtimes.models";

/// Error codes the server reports. They mirror the renderer's error vocabulary
/// where it exists (`not_found`, `validation`, `authentication`, `ETIMEDOUT`).
pub const CODE_UNAUTHORIZED: &str = "unauthorized";
pub const CODE_BAD_REQUEST: &str = "bad_request";
pub const CODE_INVALID_METHOD: &str = "invalid_method";
pub const CODE_VALIDATION: &str = "validation";
pub const CODE_NOT_FOUND: &str = "not_found";
pub const CODE_NOT_READY: &str = "not_ready";
/// `task.cancel`: the record exists but no task is running under that id in
/// this bridge process (it finished, or a previous process left it `running`).
pub const CODE_TASK_NOT_RUNNING: &str = "task_not_running";
/// `task.retry`: the record exists but cannot be re-run. A plain task is only
/// retryable once it ended `failed`, `cancelled`, `timeout`, `error` or
/// `interrupted`; an agent task is never retryable from its record because the
/// prompt was deliberately not persisted.
pub const CODE_TASK_NOT_RETRYABLE: &str = "task_not_retryable";
/// `task.delete`: the id is not a task id at all (it names a path, or is blank
/// or too long), so it is refused before any directory is looked at.
pub const CODE_INVALID_TASK_ID: &str = "invalid_task_id";
/// `task.delete`: the record is still `running`, so its work may still be alive
/// on the remote host. Cancel first; deleting the record now would leave work
/// running with nothing pointing at it.
pub const CODE_TASK_NOT_DELETABLE: &str = "task_not_deletable";
pub const CODE_AUTHENTICATION: &str = "authentication";
pub const CODE_TIMEOUT: &str = "ETIMEDOUT";
/// The command produced more output than the bridge's budget allows. The
/// remote command was stopped so neither memory nor the task log can grow
/// without bound.
pub const CODE_OUTPUT_LIMIT: &str = "output_limit";
/// `agent.run`: the CLI the caller named is not on the remote host. Separate
/// from `validation` so a front end can suggest installing it; the message
/// names the binary and the precheck.
pub const CODE_AGENT_NOT_INSTALLED: &str = "agent_not_installed";
/// `agent.run`: the remote codex is installed but `codex login status` failed.
pub const CODE_AGENT_NOT_LOGGED_IN: &str = "agent_not_logged_in";
pub const CODE_INTERNAL: &str = "internal";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub id: String,
    pub method: String,
    /// Method-specific payload, deserialized into the param structs below.
    #[serde(default)]
    pub params: Value,
    /// Endpoint token. Required on every request: the server never keeps an
    /// authenticated session, so a leaked connection cannot issue more calls.
    #[serde(default)]
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
#[serde(tag = "event")]
pub enum Event {
    /// First event on every connection.
    Hello {
        protocol: u32,
        app: String,
        transport: String,
    },
    /// Raw command output, base64 encoded.
    Stdout { data: String },
    /// Raw command error output, base64 encoded.
    Stderr { data: String },
    /// One-shot result payload (host list, endpoint, task record).
    Result { data: Value },
    /// Task record snapshot. Sent once when the task starts (`running`) and
    /// again when it finished so the CLI can print the id early and the final
    /// state afterwards.
    Task { task: TaskRecord },
    /// The command finished. `code` is the remote exit status when the server
    /// reported one; a timeout ends the stream with `timedOut` and no code.
    /// `cancelled` marks a task stopped by an explicit `task.cancel`: its SSH
    /// channel was closed, so there is no exit status to report. It defaults to
    /// `false` on parse, so an event from a server that predates M1b-6 still
    /// reads correctly.
    Exit {
        code: Option<i32>,
        signal: Option<String>,
        timed_out: bool,
        #[serde(default)]
        cancelled: bool,
    },
    /// The request failed; no further events for this id follow.
    Error { code: String, message: String },
    /// Informational, non-terminal.
    Notice { message: String },
    /// A long-lived stream (net.open) ended. The connection closes afterwards.
    Closed { reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    #[serde(default)]
    pub id: String,
    #[serde(flatten)]
    pub event: Event,
}

/// A saved host as exposed to a local agent. Deliberately a distinct type from
/// `ConnectionProfile`: nothing secret (password, passphrase, private key,
/// private key path, agent socket) can reach the bridge by accident, and a new
/// sensitive field on the profile only shows up here when it is added on
/// purpose.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSummary {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub host_key_policy: String,
    /// Presence flags only. They tell an agent whether a host can be used
    /// non-interactively without revealing the credential itself.
    pub has_password: bool,
    pub has_passphrase: bool,
    pub has_private_key: bool,
    pub jump_hops: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecParams {
    pub host: String,
    /// Command text handed to the remote shell verbatim. The bridge never
    /// re-quotes or splits it.
    pub command: String,
    /// Optional wall-clock limit. `0` means no limit; omitted means the server
    /// default (`AGENT_DEFAULT_TIMEOUT_SEC`).
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetOpenParams {
    pub host: String,
    /// `host:port` destination reached from the remote side (a `-L` forward).
    pub dest: String,
    #[serde(default)]
    pub ttl_sec: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunParams {
    pub host: String,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Shell that runs the `cwd` prefix: `posix` (default), `cmd` or
    /// `powershell`. A Windows remote needs `cmd`/`powershell` explicitly
    /// because the default `cd '<dir>' && <cmd>` is POSIX syntax.
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
    /// Run the command in a detached remote runner instead of this bridge's SSH
    /// stream (M2-2b1): the app uploads `command.sh`/`run.sh` below
    /// `<home>/.srs/tasks/<task-id>` and starts the runner with `nohup`, so the
    /// command keeps running after the app exits. Only POSIX remotes (Linux,
    /// macOS) are supported; `shell` `cmd`/`powershell` is refused as
    /// `validation`. `false` (the default, and every older client) keeps the
    /// SSH streaming runtime unchanged.
    #[serde(default)]
    pub detached: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIdParams {
    pub id: String,
}

/// One `task.logs` request. `follow` (M1b-7) keeps the stream open: the existing
/// log is written first, then everything the still-running task appends, and
/// the stream ends when the record reaches a final status. Omitted means the
/// one-shot snapshot every caller has always got (the MCP tool sends no
/// `follow`), so an older reader is unaffected.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLogsParams {
    pub id: String,
    #[serde(default)]
    pub follow: bool,
}

/// One `task.list` request (M2-2a).
///
/// Every filter is optional and stays absent on the wire when the caller named
/// none, so the bridge default applies: `limit` becomes
/// [`super::tasks::TASK_LIST_DEFAULT_LIMIT`] (bounded by
/// [`super::tasks::MAX_LIST_LIMIT`]), `host` matches every host and `status`
/// every status. `host` is matched literally against the record's saved
/// `hostId` or its `host` text: no profile is resolved and no SSH connection is
/// opened, so a host the policy would refuse elsewhere still matches here.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskListParams {
    #[serde(default)]
    pub limit: Option<u64>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

impl TaskListParams {
    /// Wire payload for `task.list`. An omitted filter stays omitted instead of
    /// becoming a `null` the bridge has to special-case.
    pub fn to_params(&self) -> Value {
        let mut params = serde_json::Map::new();
        if let Some(limit) = self.limit {
            params.insert("limit".into(), Value::from(limit));
        }
        if let Some(host) = self
            .host
            .as_deref()
            .map(str::trim)
            .filter(|host| !host.is_empty())
        {
            params.insert("host".into(), Value::from(host));
        }
        if let Some(status) = self
            .status
            .as_deref()
            .map(str::trim)
            .filter(|status| !status.is_empty())
        {
            params.insert("status".into(), Value::from(status));
        }
        Value::Object(params)
    }
}

/// One `agent.run` request (M1b-5a). Validation happens in
/// [`super::adapters`]: `agent` is one of `pi`/`codex`/`custom`, `custom`
/// requires `customCommand` and pi/codex refuse it, `sandbox` is
/// `read-only`/`workspace-write` (default `workspace-write`), and the prompt is
/// capped at 48 KiB raw and at 48 KiB after JSON escaping by the service layer
/// (the request line itself is 64 KiB).
///
/// `profileId` (P0 profiles) names a stored profile whose fields fill the ones
/// this request leaves out and whose `instructions` are prepended to `prompt`;
/// the merged request then goes through the same validation above.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunParams {
    pub host: String,
    pub agent: String,
    pub prompt: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub sandbox: Option<String>,
    #[serde(default)]
    pub custom_command: Option<String>,
    /// `posix` (default), `cmd` or `powershell`. pi/codex accept only `posix`;
    /// `custom` uses it for the prompt-file environment assignment.
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
    /// Stored Agent Profile to resolve defaults from (P0 profiles).
    ///
    /// The profile fills only the fields this request left out; anything sent
    /// here wins. Its `instructions` are put in front of `prompt` before the
    /// request is validated, so the size caps apply to the combined text.
    /// Absent (or blank) keeps every pre-profile caller byte-for-byte.
    /// Resolution fails with `not_found`/`ECONFLICT`/`internal` and never dials.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Explicit member Profile ids this leader may delegate subtasks to via
    /// `task.delegate`. Optional and empty for ordinary runs; only the `local`
    /// host accepts a non-empty list.
    #[serde(default)]
    pub delegates: Vec<String>,
}

/// One `runtimes.list` request. Without `host` the answer is the built-ins,
/// the runtime inventory and the stored custom definitions only, and nothing
/// connects. With `probe` the bridge runs the fixed detection scripts on `host`
/// first; that path follows the same host rules and audit trail as `ssh.exec`
/// and needs the host to be connected.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimesListParams {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub probe: bool,
}

impl RuntimesListParams {
    /// Wire payload for `runtimes.list`; an unused filter stays absent.
    pub fn to_params(&self) -> Value {
        let mut params = serde_json::Map::new();
        if let Some(host) = self
            .host
            .as_deref()
            .map(str::trim)
            .filter(|host| !host.is_empty())
        {
            params.insert("host".into(), Value::from(host));
        }
        if self.probe {
            params.insert("probe".into(), Value::Bool(true));
        }
        Value::Object(params)
    }
}

/// One `runtimes.models` request: the real model list of `agent` on `host`.
///
/// `host` is required: a saved host id/name or `local`. `agent` is a built-in
/// runtime id (`codex`, `pi`, `cursor-agent`, `qoderclicn`; `claude`, `gemini`
/// and custom definitions are refused with `validation`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimesModelsParams {
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub agent: String,
}

impl RuntimesModelsParams {
    /// Wire payload for `runtimes.models`; trimmed text only, no defaults added
    /// for fields the caller left out (the server answers a missing host or
    /// agent with `validation`).
    pub fn to_params(&self) -> Value {
        let mut params = serde_json::Map::new();
        if let Some(host) = self
            .host
            .as_deref()
            .map(str::trim)
            .filter(|host| !host.is_empty())
        {
            params.insert("host".into(), Value::from(host));
        }
        let agent = self.agent.trim();
        if !agent.is_empty() {
            params.insert("agent".into(), Value::from(agent));
        }
        Value::Object(params)
    }
}

/// One persisted task. `status` is one of `running`, `succeeded`, `failed`,
/// `timeout`, `error`, `cancelled` or `interrupted`. `interrupted` is an
/// ordinary (`detached: false`) task that was still `running` when the bridge
/// restarted: the SSH stream that owned it is gone, so the startup sweep closes
/// the record out once. A `detached` task that is still `running` is *not*
/// closed out that way — its remote runner may outlive the bridge — so it stays
/// `running` until an explicit reconcile reads the remote side. Timestamps are
/// Unix milliseconds (UTC). A timed-out, over-budget or cancelled task has no
/// `exit_code`: none of those values is something the remote command produced.
/// `cancelled` is final: only a task that is still `running` in a live bridge
/// process can be stopped.
///
/// The request parameters a task was started with are kept beside the command
/// (M1b-7): `shell`, `timeout_sec` and, for an agent task, `model`/`sandbox`/
/// `custom_command`. They are what `task.retry` needs to rebuild the same
/// remote command; the agent *prompt* is never part of a record. Every one of
/// them is optional and defaults, so a record written by an older build still
/// parses.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    /// Saved connection id the task ran against.
    pub host_id: String,
    /// Host text the caller asked for (id or name), kept for humans.
    pub host: String,
    /// Command as requested (before a `cwd` prefix is applied).
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Which agent produced the task: `pi`, `codex` or `custom`. `None` is a
    /// plain `task.run` (and every record written before M1b-5b), so the Agents
    /// page can tell agent tasks from ordinary ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Shell that runs the `cwd` prefix: `posix`, `cmd` or `powershell`. Absent
    /// on older records means `posix`, which is the `task.run` default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    /// `timeoutSec` as the caller sent it. Absent means the bridge default and
    /// `0` means no limit, so the original request is reproduced exactly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_sec: Option<u64>,
    /// `agent.run` model. Never a prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// `agent.run` sandbox level (`read-only`/`workspace-write`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    /// `agent.run --agent custom` command; it holds no prompt text (the prompt
    /// reaches it through the remote prompt file). `task.retry` refuses agent
    /// tasks regardless, because that prompt file is gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_command: Option<String>,
    /// Agent Profile this task was started from (P0 profiles).
    ///
    /// Only metadata: the profile's `instructions` were merged into the prompt,
    /// and a prompt is never written to a record, so these three fields are all
    /// a record keeps. They let a later reader say which stored profile and
    /// which *revision* of it produced a task, even after the profile changed or
    /// was deleted. All three are optional, so a record written before profiles
    /// existed still parses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    /// `revision` the profile had when the task started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_revision: Option<u64>,
    /// Profile `name` at that revision, for a display that outlives the profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    /// Id of the task this record was created from by `task.retry`. `None` for
    /// a task started from scratch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_of: Option<String>,
    /// True when the task runs in a detached remote runner instead of the SSH
    /// stream this bridge process owns (M2-2a). A `detached` record stays
    /// `running` across a restart: the remote side owns it, so the startup
    /// sweep must not close it out. Every record written before M2-2a is `false`,
    /// and `agent.run`/`task.retry` still start the SSH streaming runtime;
    /// `task.run` sets it when the caller passed `detached: true` (M2-2b1).
    #[serde(default)]
    pub detached: bool,
    /// Where a detached task actually runs (`None` for the legacy SSH streaming
    /// runtime, which is what every pre-M2-2a record is).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    /// Process id of the detached remote runner, when one was reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_pid: Option<u32>,
    /// Remote directory the detached runner owns (its pid/status files).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_dir: Option<String>,
    /// Unix ms of the last successful reconcile with a detached runner, so a
    /// reader can tell how stale a `running` detached record is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<u64>,
    /// Id of the parent task that delegated this task (single-host serial
    /// delegation). `None` for a task started directly by a caller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    /// Id of the root leader task in the delegation tree; equals the leader's
    /// own id for a directly dispatched leader task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_task_id: Option<String>,
    /// Distance from the root leader: `0`/`None` for the root, `1` for a
    /// directly delegated member, and so on up to the policy's maximum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation_depth: Option<u32>,
    /// Explicit member Profile ids this task may delegate to. Written on a
    /// leader task from the dispatch request; a child inherits the parent's
    /// list minus itself while it is still below the depth limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegates: Option<Vec<String>>,
    /// Summary of delegated child tasks, written on a parent record when the
    /// parent reaches a terminal state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_summary: Option<Vec<DelegatedChild>>,
    pub status: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
    pub started_at: u64,
    #[serde(default)]
    pub finished_at: Option<u64>,
    pub stdout_path: String,
    pub stderr_path: String,
    /// Interleaved stdout+stderr in arrival order; what `task logs` prints.
    pub log_path: String,
    #[serde(default)]
    pub error: Option<String>,
}

/// One delegated child row in a parent task's `childSummary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedChild {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

/// One `task.delegate` request: a running local leader task asks the bridge to
/// run one subtask through an explicit member Profile. `caller_token` is the
/// per-task token the bridge injected into the calling task's environment
/// (`SRS_TASK_TOKEN`); the server binds the request to that task, so a member
/// cannot delegate as its parent by naming the parent's id. `parent_task_id` is
/// optional; when given it must name the same task the token is bound to.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDelegateParams {
    #[serde(default)]
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub caller_token: Option<String>,
    pub profile_id: String,
    pub prompt: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
}

/// Every status a [`TaskRecord`] can hold, in the order the state machine
/// reaches them. `task.list --status` accepts exactly these words; anything else
/// is a `validation` error, not an empty list.
pub const TASK_STATUSES: [&str; 7] = [
    "running",
    "succeeded",
    "failed",
    "timeout",
    "error",
    "cancelled",
    "interrupted",
];

/// Whether `status` is one of [`TASK_STATUSES`].
pub fn is_known_task_status(status: &str) -> bool {
    TASK_STATUSES.contains(&status)
}

/// Contents of `agent/endpoint.json`. The token itself lives in a sibling file
/// so it is never part of a machine-readable descriptor that tools might log.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointFile {
    pub transport: String,
    /// `127.0.0.1:<port>` for the tcp transport.
    pub address: String,
    pub protocol: u32,
    #[serde(default)]
    pub pid: u32,
    /// Token file name, relative to this file.
    #[serde(default)]
    pub token_file: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_serialize_with_the_documented_tags() {
        let value = serde_json::to_value(Envelope {
            id: "7".into(),
            event: Event::Stdout {
                data: "b2sK".into(),
            },
        })
        .expect("envelope must serialize");
        assert_eq!(value["event"], "stdout");
        assert_eq!(value["id"], "7");
        assert_eq!(value["data"], "b2sK");

        let exit = serde_json::to_value(Envelope {
            id: "7".into(),
            event: Event::Exit {
                code: Some(0),
                signal: None,
                timed_out: false,
                cancelled: false,
            },
        })
        .expect("exit must serialize");
        assert_eq!(exit["event"], "exit");
        assert_eq!(exit["timedOut"], false);
        assert_eq!(exit["cancelled"], false);
        assert!(exit.get("signal").is_some(), "null signal stays present");
    }

    /// M1b-6: the field is new, so an event from an older server has no
    /// `cancelled` key and must still parse as "not cancelled"; a cancelled
    /// stream serializes the flag as `true`.
    #[test]
    fn a_cancelled_exit_round_trips_and_an_older_one_reads_as_false() {
        let legacy: Envelope = serde_json::from_str(
            r#"{"id":"7","event":"exit","code":0,"signal":null,"timedOut":false}"#,
        )
        .expect("an older exit event must parse");
        assert_eq!(
            legacy.event,
            Event::Exit {
                code: Some(0),
                signal: None,
                timed_out: false,
                cancelled: false,
            }
        );

        let cancelled: Envelope = serde_json::from_str(
            r#"{"id":"7","event":"exit","code":null,"signal":null,"timedOut":false,"cancelled":true}"#,
        )
        .expect("a cancelled exit event must parse");
        let value = serde_json::to_value(cancelled).expect("exit must serialize");
        assert_eq!(value["cancelled"], true);
        assert!(value["code"].is_null(), "{value}");

        let serialized = serde_json::to_value(Event::Exit {
            code: None,
            signal: None,
            timed_out: false,
            cancelled: true,
        })
        .expect("exit must serialize");
        assert_eq!(serialized["cancelled"], true);
    }

    #[test]
    fn host_summary_has_no_secret_bearing_field() {
        let summary = HostSummary {
            id: "conn-1".into(),
            name: "web".into(),
            host: "10.0.0.5".into(),
            port: 22,
            username: "deploy".into(),
            auth_type: "key".into(),
            host_key_policy: "tofu".into(),
            has_password: false,
            has_passphrase: false,
            has_private_key: true,
            jump_hops: 0,
        };
        let text = serde_json::to_string(&summary).expect("summary must serialize");
        for forbidden in [
            "\"password\"",
            "\"passphrase\"",
            "\"privateKey\"",
            "\"privateKeyPath\"",
        ] {
            assert!(
                !text.contains(forbidden),
                "host summary must not expose {forbidden}: {text}"
            );
        }
        assert!(text.contains("\"hasPrivateKey\":true"));
    }

    #[test]
    fn agent_run_params_parse_the_documented_camel_case_shape() {
        let params: AgentRunParams = serde_json::from_str(
            r#"{
                "host": "conn-1",
                "agent": "custom",
                "prompt": "fix it",
                "cwd": "/srv/app",
                "model": "gpt-5",
                "sandbox": "read-only",
                "customCommand": "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'",
                "shell": "posix",
                "timeoutSec": 120
            }"#,
        )
        .expect("agent.run params must parse");
        assert_eq!(params.host, "conn-1");
        assert_eq!(params.agent, "custom");
        assert_eq!(params.prompt, "fix it");
        assert_eq!(params.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(params.model.as_deref(), Some("gpt-5"));
        assert_eq!(params.sandbox.as_deref(), Some("read-only"));
        assert_eq!(
            params.custom_command.as_deref(),
            Some("sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'")
        );
        assert_eq!(params.shell.as_deref(), Some("posix"));
        assert_eq!(params.timeout_sec, Some(120));

        // Only host/agent/prompt are required; every option can be omitted.
        let minimal: AgentRunParams =
            serde_json::from_str(r#"{"host":"h","agent":"pi","prompt":"p"}"#)
                .expect("minimal params must parse");
        assert_eq!(minimal.cwd, None);
        assert_eq!(minimal.sandbox, None);
        assert_eq!(minimal.custom_command, None);
        assert_eq!(minimal.timeout_sec, None);
    }

    /// M2-2b1: `detached` is a new optional flag. An older request line without
    /// it is the SSH streaming runtime, and an explicit `true` survives the
    /// round trip that `srs task run --detach` and `srs_task_run` rely on.
    #[test]
    fn task_run_params_default_to_attached_and_round_trip_detached() {
        let attached: TaskRunParams =
            serde_json::from_str(r#"{"host":"h","command":"echo ok"}"#).expect("params");
        assert!(!attached.detached);

        let explicit: TaskRunParams = serde_json::from_str(
            r#"{"host":"h","command":"echo ok","detached":false}"#,
        )
        .expect("an explicit false must parse");
        assert!(!explicit.detached);

        let detached: TaskRunParams = serde_json::from_str(
            r#"{"host":"h","command":"echo ok","cwd":"/srv/app","shell":"posix","timeoutSec":600,"detached":true}"#,
        )
        .expect("detached params must parse");
        assert!(detached.detached);
        assert_eq!(detached.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(detached.shell.as_deref(), Some("posix"));
        assert_eq!(detached.timeout_sec, Some(600));
    }

    #[test]
    fn task_record_round_trips_through_json() {
        let record = TaskRecord {
            id: "task-1".into(),
            host_id: "conn-1".into(),
            host: "web".into(),
            command: "echo ok".into(),
            cwd: None,
            agent: Some("custom".into()),
            shell: Some("posix".into()),
            timeout_sec: Some(120),
            model: Some("gpt-5".into()),
            sandbox: Some("read-only".into()),
            custom_command: Some("my-agent --print".into()),
            profile_id: Some("ap-0123456789ab".into()),
            profile_revision: Some(3),
            profile_name: Some("Reviewer".into()),
            retry_of: Some("task-0".into()),
            detached: false,
            runtime: None,
            remote_pid: None,
            remote_dir: None,
            last_checked_at: None,
            parent_task_id: None,
            root_task_id: None,
            delegation_depth: None,
            delegates: None,
            child_summary: None,
            status: "succeeded".into(),
            exit_code: Some(0),
            signal: None,
            started_at: 1,
            finished_at: Some(2),
            stdout_path: "a".into(),
            stderr_path: "b".into(),
            log_path: "c".into(),
            error: None,
        };
        let text = serde_json::to_string(&record).expect("record must serialize");
        let parsed: TaskRecord = serde_json::from_str(&text).expect("record must parse");
        assert_eq!(parsed, record);
        assert_eq!(parsed.agent.as_deref(), Some("custom"));
        assert_eq!(parsed.shell.as_deref(), Some("posix"));
        assert_eq!(parsed.timeout_sec, Some(120));
        assert_eq!(parsed.retry_of.as_deref(), Some("task-0"));
        assert_eq!(parsed.custom_command.as_deref(), Some("my-agent --print"));
        // P0 profiles: which profile (and which revision of it) produced the
        // task, and the name it had then.
        assert_eq!(parsed.profile_id.as_deref(), Some("ap-0123456789ab"));
        assert_eq!(parsed.profile_revision, Some(3));
        assert_eq!(parsed.profile_name.as_deref(), Some("Reviewer"));
        assert!(!parsed.detached, "a legacy-shaped record is not detached");
    }

    /// M2-2a: the detached-runner fields are new, so a `meta.json` written by an
    /// older build has none of them. It must still parse as the legacy SSH
    /// streaming runtime, and the absent fields must stay absent on the way out
    /// instead of becoming nulls the renderer has to special-case.
    #[test]
    fn a_record_without_detached_fields_is_the_legacy_runtime() {
        let legacy = r#"{
            "id": "task-1",
            "hostId": "conn-1",
            "host": "web",
            "command": "echo ok",
            "status": "running",
            "startedAt": 1,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c"
        }"#;
        let parsed: TaskRecord = serde_json::from_str(legacy).expect("legacy record must parse");
        assert!(!parsed.detached);
        assert_eq!(parsed.runtime, None);
        assert_eq!(parsed.remote_pid, None);
        assert_eq!(parsed.remote_dir, None);
        assert_eq!(parsed.last_checked_at, None);

        let text = serde_json::to_string(&parsed).expect("record must serialize");
        // `detached` is always written (false is the legacy behaviour); the
        // optional runner fields stay away entirely.
        assert!(text.contains("\"detached\":false"), "{text}");
        for key in ["\"runtime\"", "\"remotePid\"", "\"remoteDir\"", "\"lastCheckedAt\""] {
            assert!(!text.contains(key), "{key} must stay absent: {text}");
        }
        // A record written before profiles existed has none of their metadata,
        // and the fields stay absent instead of becoming nulls.
        for key in ["\"profileId\"", "\"profileRevision\"", "\"profileName\""] {
            assert!(!text.contains(key), "{key} must stay absent: {text}");
        }
    }

    /// M2-2a: a detached task keeps its remote runner coordinates through a
    /// save/load cycle, which is what a later reconcile needs.
    #[test]
    fn detached_runner_fields_round_trip() {
        let record = TaskRecord {
            id: "task-2".into(),
            host_id: "conn-1".into(),
            host: "web".into(),
            command: "make test".into(),
            cwd: Some("/srv/app".into()),
            agent: None,
            shell: Some("posix".into()),
            timeout_sec: Some(600),
            model: None,
            sandbox: None,
            custom_command: None,
            profile_id: None,
            profile_revision: None,
            profile_name: None,
            retry_of: None,
            detached: true,
            runtime: Some("remote-detached".into()),
            remote_pid: Some(4321),
            remote_dir: Some("~/.srs/tasks/task-2".into()),
            last_checked_at: Some(1_700_000_000_000),
            parent_task_id: None,
            root_task_id: None,
            delegation_depth: None,
            delegates: None,
            child_summary: None,
            status: "running".into(),
            exit_code: None,
            signal: None,
            started_at: 1_700_000_000_000,
            finished_at: None,
            stdout_path: "a".into(),
            stderr_path: "b".into(),
            log_path: "c".into(),
            error: None,
        };
        let text = serde_json::to_string(&record).expect("record must serialize");
        for key in [
            "\"detached\":true",
            "\"runtime\":\"remote-detached\"",
            "\"remotePid\":4321",
            "\"remoteDir\":\"~/.srs/tasks/task-2\"",
            "\"lastCheckedAt\":1700000000000",
        ] {
            assert!(text.contains(key), "{key} must be written: {text}");
        }
        let parsed: TaskRecord = serde_json::from_str(&text).expect("record must parse");
        assert_eq!(parsed, record);
    }

    /// M2-2a: `task.list` filters are optional and stay off the wire when the
    /// caller named none, so the bridge default applies instead of a null.
    #[test]
    fn task_list_params_encode_only_the_filters_that_were_given() {
        assert_eq!(TaskListParams::default().to_params(), serde_json::json!({}));

        let all = TaskListParams {
            limit: Some(10),
            host: Some("  web  ".into()),
            status: Some("running".into()),
        };
        let encoded = all.to_params();
        assert_eq!(
            encoded,
            serde_json::json!({ "limit": 10, "host": "web", "status": "running" })
        );
        let parsed: TaskListParams =
            serde_json::from_value(encoded).expect("the encoded filters must parse back");
        assert_eq!(parsed.limit, Some(10));
        assert_eq!(parsed.host.as_deref(), Some("web"));
        assert_eq!(parsed.status.as_deref(), Some("running"));

        // Blank filters are treated as absent: they would match nothing if sent.
        let blank = TaskListParams {
            limit: None,
            host: Some("   ".into()),
            status: Some(String::new()),
        };
        assert_eq!(blank.to_params(), serde_json::json!({}));
    }

    #[test]
    fn the_task_status_vocabulary_matches_the_record_states() {
        for status in TASK_STATUSES {
            assert!(is_known_task_status(status), "{status}");
        }
        for status in ["", "RUNNING", "cancel_requested", "succeeded ", "unknown"] {
            assert!(!is_known_task_status(status), "{status:?}");
        }
    }

    /// M1b-7: a record written before the parameter fields existed has none of
    /// them and must still parse; an absent value stays absent on the way out
    /// instead of becoming a null the renderer has to special-case.
    #[test]
    fn a_record_without_retry_fields_is_still_a_valid_task() {
        let legacy = r#"{
            "id": "task-1",
            "hostId": "conn-1",
            "host": "web",
            "command": "echo ok",
            "cwd": "/srv/app",
            "status": "failed",
            "exitCode": 1,
            "startedAt": 1,
            "finishedAt": 2,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c"
        }"#;
        let parsed: TaskRecord = serde_json::from_str(legacy).expect("legacy record must parse");
        assert_eq!(parsed.shell, None);
        assert_eq!(parsed.timeout_sec, None);
        assert_eq!(parsed.model, None);
        assert_eq!(parsed.sandbox, None);
        assert_eq!(parsed.custom_command, None);
        assert_eq!(parsed.retry_of, None);

        let text = serde_json::to_string(&parsed).expect("record must serialize");
        for key in [
            "\"shell\"",
            "\"timeoutSec\"",
            "\"model\"",
            "\"sandbox\"",
            "\"customCommand\"",
            "\"retryOf\"",
        ] {
            assert!(!text.contains(key), "{key} must stay absent: {text}");
        }
    }

    /// `task.logs` is a snapshot unless the caller asks to follow, so an older
    /// request line without the flag keeps its one-shot meaning.
    #[test]
    fn task_logs_params_default_to_a_snapshot() {
        let snapshot: TaskLogsParams =
            serde_json::from_str(r#"{"id":"task-1"}"#).expect("snapshot params must parse");
        assert_eq!(snapshot.id, "task-1");
        assert!(!snapshot.follow);

        let follow: TaskLogsParams = serde_json::from_str(r#"{"id":"task-1","follow":true}"#)
            .expect("follow params must parse");
        assert!(follow.follow);
    }

    /// Records written by an older build (or by `task.run`) have no `agent`
    /// key. They must keep parsing, and a `None` agent must not be written out
    /// as a null the renderer has to special-case.
    #[test]
    fn a_record_without_agent_is_an_ordinary_task() {
        let legacy = r#"{
            "id": "task-1",
            "hostId": "conn-1",
            "host": "web",
            "command": "echo ok",
            "status": "succeeded",
            "startedAt": 1,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c"
        }"#;
        let parsed: TaskRecord = serde_json::from_str(legacy).expect("legacy record must parse");
        assert_eq!(parsed.agent, None);

        let text = serde_json::to_string(&parsed).expect("record must serialize");
        assert!(!text.contains("\"agent\""), "{text}");
    }

    /// Delegation fields are new and optional: a record written before them
    /// still parses with every field absent, and they round-trip in camelCase
    /// when present.
    #[test]
    fn delegation_fields_round_trip_and_older_records_still_parse() {
        let legacy = r#"{
            "id": "task-1",
            "hostId": "local",
            "host": "local",
            "command": "echo ok",
            "status": "succeeded",
            "startedAt": 1,
            "stdoutPath": "a",
            "stderrPath": "b",
            "logPath": "c"
        }"#;
        let parsed: TaskRecord = serde_json::from_str(legacy).expect("legacy record must parse");
        assert_eq!(parsed.parent_task_id, None);
        assert_eq!(parsed.root_task_id, None);
        assert_eq!(parsed.delegation_depth, None);
        assert_eq!(parsed.delegates, None);
        assert_eq!(parsed.child_summary, None);
        let text = serde_json::to_string(&parsed).expect("record must serialize");
        for key in [
            "\"parentTaskId\"",
            "\"rootTaskId\"",
            "\"delegationDepth\"",
            "\"delegates\"",
            "\"childSummary\"",
        ] {
            assert!(!text.contains(key), "{key} must stay absent: {text}");
        }

        let mut leader = parsed.clone();
        leader.parent_task_id = Some("task-1".into());
        leader.root_task_id = Some("task-0".into());
        leader.delegation_depth = Some(1);
        leader.delegates = Some(vec!["ap-member".into()]);
        leader.child_summary = Some(vec![DelegatedChild {
            id: "task-2".into(),
            profile_id: Some("ap-member".into()),
            profile_name: Some("Member".into()),
            status: "succeeded".into(),
            exit_code: Some(0),
        }]);
        let text = serde_json::to_string(&leader).expect("record must serialize");
        for key in [
            "\"parentTaskId\":\"task-1\"",
            "\"rootTaskId\":\"task-0\"",
            "\"delegationDepth\":1",
            "\"delegates\":[\"ap-member\"]",
            "\"childSummary\":[{\"id\":\"task-2\",\"profileId\":\"ap-member\",\"profileName\":\"Member\",\"status\":\"succeeded\",\"exitCode\":0}]",
        ] {
            assert!(text.contains(key), "{key} must be written: {text}");
        }
        let round_trip: TaskRecord = serde_json::from_str(&text).expect("record must parse");
        assert_eq!(round_trip, leader);

        let child = DelegatedChild {
            id: "task-3".into(),
            profile_id: None,
            profile_name: None,
            status: "failed".into(),
            exit_code: None,
        };
        let value = serde_json::to_value(&child).expect("child must serialize");
        assert_eq!(value["id"], "task-3");
        assert_eq!(value["status"], "failed");
        assert!(value.get("profileId").is_none());
        assert!(value.get("exitCode").is_none());
    }

    #[test]
    fn agent_run_params_default_delegates_to_empty_and_parse_the_list() {
        let plain: AgentRunParams =
            serde_json::from_str(r#"{"host":"local","agent":"pi","prompt":"p"}"#)
                .expect("params must parse");
        assert!(plain.delegates.is_empty());

        let delegated: AgentRunParams = serde_json::from_str(
            r#"{"host":"local","agent":"pi","prompt":"p","profileId":"ap-lead","delegates":["ap-a","ap-b"]}"#,
        )
        .expect("params must parse");
        assert_eq!(delegated.delegates, vec!["ap-a", "ap-b"]);
    }

    #[test]
    fn task_delegate_params_parse_camel_case_and_optional_fields() {
        let params: TaskDelegateParams = serde_json::from_str(
            r#"{"parentTaskId":"task-1","callerToken":"tok-1","profileId":"ap-a","prompt":"do it","cwd":"/tmp","timeoutSec":30}"#,
        )
        .expect("delegate params must parse");
        assert_eq!(params.parent_task_id.as_deref(), Some("task-1"));
        assert_eq!(params.caller_token.as_deref(), Some("tok-1"));
        assert_eq!(params.profile_id, "ap-a");
        assert_eq!(params.prompt, "do it");
        assert_eq!(params.cwd.as_deref(), Some("/tmp"));
        assert_eq!(params.timeout_sec, Some(30));

        let minimal: TaskDelegateParams =
            serde_json::from_str(r#"{"profileId":"ap-a","prompt":"p"}"#)
                .expect("minimal params must parse");
        assert_eq!(minimal.parent_task_id, None);
        assert_eq!(minimal.caller_token, None);
        assert_eq!(minimal.cwd, None);
        assert_eq!(minimal.timeout_sec, None);
    }

    #[test]
    fn runtimes_models_params_trim_and_keep_the_wire_shape() {
        assert_eq!(METHOD_RUNTIMES_MODELS, "runtimes.models");

        let params: RuntimesModelsParams =
            serde_json::from_str(r#"{"host":" web ","agent":" pi "}"#)
                .expect("params must parse");
        assert_eq!(params.host.as_deref(), Some(" web "));
        assert_eq!(params.agent, " pi ");
        assert_eq!(
            params.to_params(),
            serde_json::json!({ "host": "web", "agent": "pi" })
        );

        // Missing or blank fields stay absent on the wire: the server answers
        // a missing host/agent with `validation` instead of guessing a default.
        let empty = RuntimesModelsParams::default();
        assert_eq!(empty.to_params(), serde_json::json!({}));
        let blank = RuntimesModelsParams {
            host: Some("   ".into()),
            agent: "  ".into(),
        };
        assert_eq!(blank.to_params(), serde_json::json!({}));
        let no_host = RuntimesModelsParams {
            host: None,
            agent: "codex".into(),
        };
        assert_eq!(no_host.to_params(), serde_json::json!({ "agent": "codex" }));
    }
}
