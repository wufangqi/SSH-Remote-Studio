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
pub const METHOD_TASK_STATUS: &str = "task.status";
pub const METHOD_TASK_LOGS: &str = "task.logs";
/// Stop a task that is still running in this bridge process (M1b-6). Answers
/// at once with `{id, status: "cancel_requested"}`; the task itself ends its
/// SSH channel and closes its record as `cancelled`.
pub const METHOD_TASK_CANCEL: &str = "task.cancel";
/// Re-run one finished ordinary task from its own record (M1b-7). Streams the
/// same `task`/stdout/stderr/exit events as `task.run`; the new record carries
/// `retryOf`. An agent task is refused because its prompt is never persisted.
pub const METHOD_TASK_RETRY: &str = "task.retry";
/// Run one prompt through a `codex`/`pi`/custom CLI on a saved remote host
/// (M1b-5a). Streams the same `task`/stdout/stderr/exit events as `task.run`.
pub const METHOD_AGENT_RUN: &str = "agent.run";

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

/// One `agent.run` request (M1b-5a). Validation happens in
/// [`super::adapters`]: `agent` is one of `pi`/`codex`/`custom`, `custom`
/// requires `customCommand` and pi/codex refuse it, `sandbox` is
/// `read-only`/`workspace-write` (default `workspace-write`), and the prompt is
/// capped at 48 KiB raw and at 48 KiB after JSON escaping by the service layer
/// (the request line itself is 64 KiB).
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
}

/// One persisted task. `status` is one of `running`, `succeeded`, `failed`,
/// `timeout`, `error`, `cancelled` or `interrupted` (the app stopped before the
/// task finished; the record is closed out at the next start). Timestamps are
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
    /// Id of the task this record was created from by `task.retry`. `None` for
    /// a task started from scratch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_of: Option<String>,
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
            retry_of: Some("task-0".into()),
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
}
