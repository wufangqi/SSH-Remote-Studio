//! Policy gate and audit trail for the local agent bridge (M1b-3).
//!
//! `<data dir>/agent-policy.json` is a user-editable file next to `config.json`.
//! It is consulted on every request, so an edit takes effect on the next call
//! without restarting the app or `srsd`:
//!
//! ```json
//! {
//!   "mode": "allow",
//!   "localMode": "read-only",
//!   "hosts": { "allow": [], "deny": [] },
//!   "commands": { "allowContains": [], "denyContains": [] },
//!   "network": { "allowDestinations": [], "maxTtlSec": 3600 },
//!   "approvalTimeoutSec": 300,
//!   "audit": true
//! }
//! ```
//!
//! * Every section and key is optional; an omitted key keeps its default.
//! * An **empty allow list means no restriction**: `hosts.allow`,
//!   `commands.allowContains` and `network.allowDestinations` only narrow what
//!   is reachable once they list at least one entry.
//! * A key the format does not define is refused instead of ignored
//!   (`deny_unknown_fields`), so a mistyped `hosts.deny`/`commands.deny` fails
//!   the load instead of leaving the rule silently absent.
//! * No file means the pre-policy behaviour: mode `allow`, no restriction, audit
//!   on.
//! * A file that exists but cannot be read or parsed fails *closed*: every
//!   bridge request is refused with `policy_error` instead of being waved
//!   through with rules nobody can see.
//! * `mode: "read-only"` keeps `hosts.list`, `task.status`, `task.logs` and
//!   `ping` available and refuses `ssh.exec`, `net.open`, `task.run`,
//!   `task.cancel` and `agent.run`.
//! * `localMode` (`"read-only"`, `"ask"` or `"allow"`, default `"read-only"`)
//!   is the gate for runs on the synthetic local host (`host: "local"`), i.e.
//!   commands and agent CLIs this app starts on the machine it runs on. The
//!   local host executes without SSH, so it does not inherit `mode`'s default
//!   `allow`: a policy that never mentions the local machine still keeps it
//!   read-only until the user says otherwise. The effective local mode is the
//!   *stricter* of `mode` and `localMode`, so a global `read-only` still
//!   refuses local runs and a global `ask` still parks them. Nothing about a
//!   saved remote host changes.
//! * `mode: "ask"` runs the host/command/network rules first and then parks the
//!   request in the approval queue ([`super::approvals`]) instead of running it:
//!   a person answers it in the app's Approvals panel (the `srs approvals`
//!   commands write the same decision file), and an unanswered request is
//!   refused with `approval_timeout` after `approvalTimeoutSec` (default 300,
//!   accepted range 1..=[`MAX_APPROVAL_TIMEOUT_SEC`] — a longer wait is refused
//!   at load time). A static denial never becomes an approval — the rules run
//!   first, so a `commands.denyContains` match is refused as before.
//!   `hosts.list`, `task.status`, `task.logs` and `ping` never ask, and neither
//!   does `task.cancel`: stopping a runaway task is a safety control, so it
//!   must not wait for a person who may not be there. The task's host rules
//!   still apply.
//!
//! This is an advisory guard against mistakes an agent makes on the user's
//! behalf — an accidental `rm -rf`, a wrong host, an open-ended forward. It is
//! **not** a sandbox: it runs in the same process as the SSH layer, it matches
//! command text instead of arguing about a parsed command line, and a command
//! the policy allows may still do something the user did not intend. Real
//! isolation has to happen on the remote host.
//!
//! `mode: "ask"` is not a security boundary either. The decision file lives in
//! the user's data directory, and every process that runs as that user — the
//! app, `srs`, `srs-mcp`, the agent itself, any other program — can write one.
//! It is a human-in-the-loop speed bump: a request waits until someone looks at
//! it, and the audit trail records that it waited, who (supposedly) answered
//! and how it ended. The recorded `decidedBy` is self-reported and
//! unauthenticated; see [`AuditEntry::decided_by`].
//!
//! Every decision is appended to `<data dir>/logs/agent-audit.jsonl` as one JSON
//! object per line while `audit` stays `true`. `"audit": false` stops the
//! writes — the decisions are still enforced, there is just no trail. A command
//! is recorded by length and SHA-256 only: the audit file must never become a
//! place where a token or a password embedded in a command leaks.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::protocol;

/// File name of the policy document, relative to the data directory.
pub const POLICY_FILE: &str = "agent-policy.json";
/// Subdirectory (relative to the data directory) that holds audit logs.
pub const AUDIT_DIR: &str = "logs";
pub const AUDIT_FILE: &str = "agent-audit.jsonl";

/// Wire error codes. They are new spellings beside the existing vocabulary in
/// [`super::protocol`]; a client that does not know them still prints the
/// message.
pub const CODE_POLICY_DENIED: &str = "policy_denied";
pub const CODE_POLICY_ERROR: &str = "policy_error";
/// `mode: "ask"` ran out of time before a human answered.
pub const CODE_APPROVAL_TIMEOUT: &str = "approval_timeout";

/// Machine-readable reasons. They are also the audit `reason` values, so a log
/// reader and a client see the same words.
/// `mode: "read-only"` on the local host (`localMode`), or a global
/// `read-only` that also covers it.
pub const REASON_LOCAL_READ_ONLY: &str = "local_read_only";
pub const REASON_READ_ONLY: &str = "read_only";
pub const REASON_HOST_DENIED: &str = "host_denied";
pub const REASON_HOST_NOT_ALLOWED: &str = "host_not_allowed";
pub const REASON_COMMAND_DENIED: &str = "command_denied";
pub const REASON_COMMAND_NOT_ALLOWED: &str = "command_not_allowed";
pub const REASON_DESTINATION_NOT_ALLOWED: &str = "destination_not_allowed";
pub const REASON_TTL_EXCEEDS_MAX: &str = "ttl_exceeds_max";
pub const REASON_POLICY_ERROR: &str = "policy_error";
/// Audit-only reasons for decisions that are not denials.
pub const REASON_ALLOWED: &str = "allowed";
pub const REASON_LISTED: &str = "listed";
pub const REASON_COMPLETED: &str = "completed";
pub const REASON_CLIENT_DISCONNECTED: &str = "client_disconnected";
pub const REASON_OUTPUT_LIMIT: &str = "output_limit";
/// `task.cancel` (M1b-6). `cancel_requested` is the admission line of a stop
/// that reached the running task; `cancelled` is how that task's completion
/// line ends; `task_not_running` refuses a stop for a record nothing is running.
pub const REASON_CANCEL_REQUESTED: &str = "cancel_requested";
pub const REASON_CANCELLED: &str = "cancelled";
pub const REASON_TASK_NOT_RUNNING: &str = "task_not_running";
/// A detached task's runner vanished without writing a final state (M2-2c1).
/// The record closes `interrupted`; the completion line says the runner, not the
/// command, ended.
pub const REASON_RUNNER_GONE: &str = "runner_gone";
/// `task.retry` (M1b-7). A plain task is only retryable once it finished in a
/// non-success state, so a `running` or `succeeded` record is refused. An agent
/// task is never retryable from its record because the prompt is not persisted.
pub const REASON_TASK_NOT_RETRYABLE: &str = "task_not_retryable";
pub const REASON_AGENT_TASK_NOT_RETRYABLE: &str = "agent_task_not_retryable";
/// `task.delete` (task center). `task_deleted` is the admission line of a local
/// delete: the record and its logs are gone, the remote host was not touched.
/// The refusals are `task_not_deletable` (still `running`), `invalid_task_id`
/// (not a task id) and `delete_failed` (the directory could not be read or
/// removed).
pub const REASON_TASK_DELETED: &str = "task_deleted";
pub const REASON_TASK_NOT_DELETABLE: &str = "task_not_deletable";
/// `task.delete`: nothing was stored under that id (already deleted, or never
/// there). The answer is `deleted: false`, not an error.
pub const REASON_TASK_NOT_FOUND: &str = "task_not_found";
pub const REASON_INVALID_TASK_ID: &str = "invalid_task_id";
pub const REASON_DELETE_FAILED: &str = "delete_failed";
/// `task.delegate` (single-host serial delegation). Admission and refusal
/// reasons, kept alongside the other audit-only reason words.
pub const REASON_DELEGATION_PARENT_NOT_RUNNING: &str = "delegation_parent_not_running";
pub const REASON_DELEGATION_NOT_LOCAL: &str = "delegation_not_local";
pub const REASON_DELEGATION_DEPTH: &str = "delegation_depth";
pub const REASON_DELEGATION_MEMBER_DENIED: &str = "delegation_member_denied";
pub const REASON_DELEGATION_BUSY: &str = "delegation_busy";
pub const REASON_DELEGATION_LIMIT: &str = "delegation_limit";
pub const REASON_DELEGATION_EXPIRED: &str = "delegation_expired";
pub const REASON_DELEGATION_DENIED: &str = "delegation_denied";
/// `mode: "ask"` lifecycle. These are audit `reason` values; the denial the
/// client sees is `approval_denied` (policy_denied) or `approval_timeout`.
pub const REASON_APPROVAL_REQUESTED: &str = "approval_requested";
pub const REASON_APPROVAL_GRANTED: &str = "approval_granted";
pub const REASON_APPROVAL_DENIED: &str = "approval_denied";
pub const REASON_APPROVAL_TIMEOUT: &str = "approval_timeout";
/// The client that asked disconnected while its request was still parked: the
/// wait was cancelled, nothing ran, and the pending file is gone.
pub const REASON_APPROVAL_CANCELLED: &str = "approval_cancelled";
/// A request (or a decision) a previous host left behind, removed on the next
/// start because no live waiter can execute it. It is neither a denial nor an
/// expiry: nobody decided while the request was still live.
pub const REASON_APPROVAL_ABANDONED: &str = "approval_abandoned";

/// Forward lifetime used when the caller names no TTL and the policy sets no
/// `network.maxTtlSec`. The default lives here, on the side that enforces the
/// rules, so every front end (`srs`, `srs-mcp`) gets the same answer and a
/// policy cap can replace it without a client sending a number of its own.
pub const DEFAULT_NET_TTL_SEC: u64 = 600;

/// How long `mode: "ask"` waits for an answer when the policy names no
/// `approvalTimeoutSec`. The default lives on the side that enforces it, so
/// every front end sees the same deadline.
pub const DEFAULT_APPROVAL_TIMEOUT_SEC: u64 = 300;

/// Longest accepted `approvalTimeoutSec` (24 hours).
///
/// The wait holds a connection and a parked request, so an unbounded value would
/// keep both alive for as long as the process runs. A policy that asks for more
/// fails to load instead of being clamped: silently shortening a deadline the
/// user wrote would be its own surprise.
pub const MAX_APPROVAL_TIMEOUT_SEC: u64 = 86_400;

/// `mode` of the policy document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Everything the bridge implements is reachable (host/command/network
    /// rules still apply).
    Allow,
    /// Only read-only methods; every write method (including `agent.run` and
    /// `task.cancel`) is refused.
    ReadOnly,
    /// Write methods run only after a human approved them; the static rules
    /// still run first.
    Ask,
}

/// How restrictive a mode is. [`Mode::ReadOnly`] refuses every write method, so
/// it is the strictest; [`Mode::Ask`] admits a write only after a person
/// allowed it; [`Mode::Allow`] admits it. [`strictest`] uses this order to
/// combine the global `mode` with `localMode`.
fn strictness(mode: Mode) -> u8 {
    match mode {
        Mode::Allow => 0,
        Mode::Ask => 1,
        Mode::ReadOnly => 2,
    }
}

fn strictest(left: Mode, right: Mode) -> Mode {
    if strictness(left) >= strictness(right) {
        left
    } else {
        right
    }
}

/// A refused request. The code is what the client sees, the reason is the
/// stable token used in the audit log, and the message explains the rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denial {
    code: &'static str,
    reason: &'static str,
    message: String,
}

impl Denial {
    fn denied(reason: &'static str, message: String) -> Self {
        Self {
            code: CODE_POLICY_DENIED,
            reason,
            message,
        }
    }

    /// A refusal whose code is not `policy_denied` (`approval_timeout`).
    pub fn new(code: &'static str, reason: &'static str, message: String) -> Self {
        Self {
            code,
            reason,
            message,
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn reason(&self) -> &'static str {
        self.reason
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

/// A policy file that exists but cannot be used. The bridge fails closed on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyError {
    path: PathBuf,
    reason: String,
}

impl PolicyError {
    fn new(path: &Path, reason: impl Into<String>) -> Self {
        Self {
            path: path.to_path_buf(),
            reason: reason.into(),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// User-facing message: names the file, the problem and the way out.
    pub fn message(&self) -> String {
        format!(
            "The agent policy {} cannot be used: {}. Every agent bridge request is refused until the file is fixed or removed",
            self.path.display(),
            self.reason
        )
    }
}

/// A loaded policy. Lists are trimmed and case-folded at load time, so a check
/// never has to normalise again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    mode: Mode,
    /// Gate for runs on the synthetic local host. Defaults to
    /// [`Mode::ReadOnly`] on purpose: `mode`'s compatibility default is
    /// `allow`, and a local command runs on the user's own machine without an
    /// SSH session in between, so it must be opted into explicitly.
    local_mode: Mode,
    hosts_allow: Vec<String>,
    hosts_deny: Vec<String>,
    commands_allow: Vec<String>,
    commands_deny: Vec<String>,
    /// Canonical `host:port` strings.
    network_allow: Vec<String>,
    max_ttl_sec: Option<u64>,
    /// How long `mode: "ask"` waits for a decision.
    approval_timeout_sec: u64,
    /// Maximum delegation depth for `task.delegate` (1 or 2; default 1).
    max_delegation_depth: Option<u32>,
    audit: bool,
}

/// Default and bounds for `maxDelegationDepth`.
pub const DEFAULT_MAX_DELEGATION_DEPTH: u32 = 1;
pub const MAX_DELEGATION_DEPTH: u32 = 2;

impl Default for Policy {
    /// The pre-policy behaviour, used when no policy file exists.
    fn default() -> Self {
        Self {
            mode: Mode::Allow,
            local_mode: Mode::ReadOnly,
            hosts_allow: Vec::new(),
            hosts_deny: Vec::new(),
            commands_allow: Vec::new(),
            commands_deny: Vec::new(),
            network_allow: Vec::new(),
            max_ttl_sec: None,
            approval_timeout_sec: DEFAULT_APPROVAL_TIMEOUT_SEC,
            max_delegation_depth: None,
            audit: true,
        }
    }
}

impl Policy {
    /// Load `<data_dir>/agent-policy.json`.
    ///
    /// A missing file is the compatibility default, not an error. Any other
    /// failure (unreadable file, invalid JSON, invalid rule) is an error the
    /// caller must treat as a refusal.
    pub fn load(data_dir: &Path) -> Result<Policy, PolicyError> {
        let path = data_dir.join(POLICY_FILE);
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Policy::default())
            }
            Err(error) => {
                return Err(PolicyError::new(
                    &path,
                    format!("it cannot be read: {error}"),
                ))
            }
        };
        parse_policy(&text, &path)
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }

    pub fn audit_enabled(&self) -> bool {
        self.audit
    }

    /// How long `mode: "ask"` waits for a decision before refusing.
    pub fn approval_timeout_sec(&self) -> u64 {
        self.approval_timeout_sec
    }

    /// Effective maximum delegation depth (`maxDelegationDepth`, default 1).
    pub fn max_delegation_depth(&self) -> u32 {
        self.max_delegation_depth
            .unwrap_or(DEFAULT_MAX_DELEGATION_DEPTH)
    }

    /// The local gate the file asked for, before the global `mode` narrows it.
    pub fn local_mode(&self) -> Mode {
        self.local_mode
    }

    /// The mode a run on the synthetic local host actually gets.
    ///
    /// It is the *stricter* of `mode` and `localMode`: a global `read-only`
    /// refuses local runs too, a global `ask` still parks them, and a global
    /// `allow` never loosens the local gate the file states (or its
    /// `read-only` default).
    pub fn effective_local_mode(&self) -> Mode {
        strictest(self.mode, self.local_mode)
    }

    /// The read-only gate for the synthetic local host.
    ///
    /// Checked *after* the request (and, for `agent.run`, the profile) parsed
    /// and after the host/command rules, so a malformed request never turns
    /// into a policy message and a rule the user wrote is never reported as a
    /// mode. The refusal names `localMode` so the user can find the key.
    pub fn check_local_method(&self, method: &str) -> Result<(), Denial> {
        if self.effective_local_mode() == Mode::ReadOnly && Self::is_write_method(method) {
            return Err(Denial::denied(
                REASON_LOCAL_READ_ONLY,
                format!(
                    "{method} on the local host is refused: {POLICY_FILE} localMode is \"read-only\" (the default), so the local machine accepts no runs. Set localMode to \"ask\" or \"allow\" to dispatch on this machine"
                ),
            ));
        }
        Ok(())
    }

    /// True when a local run must be parked in the approval queue. Same shape
    /// as [`Policy::requires_approval`], but decided by the effective local
    /// mode; `task.cancel`/`task.delete` still never park.
    pub fn local_requires_approval(&self, method: &str) -> bool {
        self.effective_local_mode() == Mode::Ask
            && Self::is_write_method(method)
            && !matches!(
                method,
                protocol::METHOD_TASK_CANCEL
                    | protocol::METHOD_TASK_DELETE
                    | protocol::METHOD_TASK_DELEGATE
            )
    }

    /// True when `method` changes a remote host and the mode parks it in the
    /// approval queue. The read-only methods, `ping` and unknown methods never
    /// ask.
    ///
    /// `task.cancel` is a write method (read-only mode refuses it) but it never
    /// asks: stopping a runaway task is itself a safety control, and parking it
    /// would let the task keep running while it waits for a person. Its host
    /// rules still run at dispatch.
    ///
    /// `task.retry` is a write method that *does* ask: it starts a new remote
    /// run, so it goes through the same gate as `task.run` instead of reusing
    /// the approval its original run already got.
    ///
    /// `task.delete` is a write method (read-only mode refuses it) but never
    /// asks: it removes only the local record and its logs, its `running` guard
    /// already keeps live work out of reach, and a cleanup waiting on a person
    /// would leave the list stuck on a row the user just deleted.
    pub fn requires_approval(&self, method: &str) -> bool {
        self.mode == Mode::Ask
            && Self::is_write_method(method)
            && !matches!(
                method,
                protocol::METHOD_TASK_CANCEL
                    | protocol::METHOD_TASK_DELETE
                    | protocol::METHOD_TASK_DELEGATE
            )
    }

    /// Methods that change a remote host; refused wholesale in read-only mode.
    ///
    /// `task.delete` is included even though it only removes local files: it is
    /// a destructive mutation, and read-only is the mode an agent is given when
    /// it must not change anything.
    ///
    /// `task.delegate` is included so read-only refuses delegation outright;
    /// it does not park itself in `ask` (the child `agent.run` still parks).
    pub fn is_write_method(method: &str) -> bool {
        matches!(
            method,
            protocol::METHOD_SSH_EXEC
                | protocol::METHOD_NET_OPEN
                | protocol::METHOD_TASK_RUN
                | protocol::METHOD_AGENT_RUN
                | protocol::METHOD_TASK_CANCEL
                | protocol::METHOD_TASK_DELETE
                | protocol::METHOD_TASK_RETRY
                | protocol::METHOD_TASK_DELEGATE
        )
    }

    /// The read-only gate. Everything else (including `ping` and unknown
    /// methods, which fail on their own) is left to the normal dispatch.
    pub fn check_method(&self, method: &str) -> Result<(), Denial> {
        if self.mode == Mode::ReadOnly && Self::is_write_method(method) {
            return Err(Denial::denied(
                REASON_READ_ONLY,
                format!(
                    "{method} is refused: {POLICY_FILE} sets mode to \"read-only\", so only hosts.list, task.list, task.status, task.logs and ping are available. Edit the policy file to allow write operations"
                ),
            ));
        }
        Ok(())
    }

    /// `deny` wins; a non-empty `allow` must contain the host. The id and the
    /// display name are both matched, case-insensitively.
    pub fn check_host(&self, id: &str, name: &str) -> Result<(), Denial> {
        let id = id.trim();
        let name = name.trim();
        let id_key = id.to_ascii_lowercase();
        let name_key = name.to_ascii_lowercase();
        let matches = |list: &[String]| -> bool {
            list.iter()
                .any(|entry| entry.as_str() == id_key || entry.as_str() == name_key)
        };
        if matches(&self.hosts_deny) {
            return Err(Denial::denied(
                REASON_HOST_DENIED,
                format!("Host `{id}` ({name}) is denied by {POLICY_FILE} hosts.deny"),
            ));
        }
        if !self.hosts_allow.is_empty() && !matches(&self.hosts_allow) {
            return Err(Denial::denied(
                REASON_HOST_NOT_ALLOWED,
                format!("Host `{id}` ({name}) is not in {POLICY_FILE} hosts.allow"),
            ));
        }
        Ok(())
    }

    /// Convenience for `hosts.list`: no detail needed, only visibility.
    pub fn allows_host(&self, id: &str, name: &str) -> bool {
        self.check_host(id, name).is_ok()
    }

    /// Host rules for a persisted task record (`task.status`, `task.logs`).
    ///
    /// The decision is the same as [`Policy::check_host`], but the refusal does
    /// not repeat the record's host id or name: the client only presented a task
    /// id, and a denied host has already been removed from `hosts.list`. Naming
    /// it here would turn a task id into a way to read a hidden host.
    pub fn check_task_host(&self, id: &str, name: &str) -> Result<(), Denial> {
        self.check_host(id, name).map_err(|denial| Denial {
            code: CODE_POLICY_DENIED,
            reason: denial.reason,
            message: format!(
                "This task belongs to a host that {POLICY_FILE} refuses ({}). Use hosts.list to see the hosts this policy allows",
                denial.reason
            ),
        })
    }

    /// Case-insensitive `contains` matching. `denyContains` wins; a non-empty
    /// `allowContains` must match.
    pub fn check_command(&self, command: &str) -> Result<(), Denial> {
        let command = command.to_ascii_lowercase();
        for needle in &self.commands_deny {
            if command.contains(needle.as_str()) {
                return Err(Denial::denied(
                    REASON_COMMAND_DENIED,
                    format!("Command is refused: it contains `{needle}`, which {POLICY_FILE} commands.denyContains blocks"),
                ));
            }
        }
        if !self.commands_allow.is_empty()
            && !self
                .commands_allow
                .iter()
                .any(|needle| command.contains(needle.as_str()))
        {
            return Err(Denial::denied(
                REASON_COMMAND_NOT_ALLOWED,
                format!("Command is refused: {POLICY_FILE} commands.allowContains is set and none of its entries match"),
            ));
        }
        Ok(())
    }

    /// Destination and TTL rules for `net.open`.
    ///
    /// Returns the *effective* TTL, because the default lives here and not in a
    /// front end: a missing or `0` request TTL becomes `network.maxTtlSec` when
    /// the policy sets one and [`DEFAULT_NET_TTL_SEC`] otherwise. A request past
    /// the maximum is refused instead of being silently shortened.
    pub fn check_network(&self, dest: &str, ttl_sec: Option<u64>) -> Result<u64, Denial> {
        if !self.network_allow.is_empty() {
            let destination = canonical_destination(dest).ok_or_else(|| {
                Denial::denied(
                    REASON_DESTINATION_NOT_ALLOWED,
                    format!("Destination `{dest}` cannot be matched against {POLICY_FILE} network.allowDestinations (expected host:port)"),
                )
            })?;
            if !self.network_allow.contains(&destination) {
                return Err(Denial::denied(
                    REASON_DESTINATION_NOT_ALLOWED,
                    format!("Destination {destination} is not in {POLICY_FILE} network.allowDestinations"),
                ));
            }
        }
        match self.max_ttl_sec {
            Some(max) => match ttl_sec {
                None | Some(0) => Ok(max),
                Some(requested) if requested > max => Err(Denial::denied(
                    REASON_TTL_EXCEEDS_MAX,
                    format!("TTL {requested}s exceeds {POLICY_FILE} network.maxTtlSec ({max}s); it is refused, not shortened"),
                )),
                Some(requested) => Ok(requested),
            },
            // No maximum: the default still applies, so a forgotten TTL cannot
            // keep a listener alive for the whole session.
            None => Ok(ttl_sec
                .filter(|seconds| *seconds > 0)
                .unwrap_or(DEFAULT_NET_TTL_SEC)),
        }
    }
}

/// The parsed shape of the document. Every section is optional so a file that
/// only sets `mode` still works.
///
/// Unknown keys are refused (`deny_unknown_fields`) instead of ignored: a
/// mistyped `hosts.deny` or `commands.deny` would otherwise load as "no rule",
/// which is exactly the fail-open mistake this gate exists to prevent.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct PolicyFile {
    mode: String,
    /// Gate for the synthetic local host. `None` keeps the `read-only` default.
    local_mode: Option<String>,
    hosts: HostsFile,
    commands: CommandsFile,
    network: NetworkFile,
    /// `mode: "ask"` deadline. `None` keeps the default.
    approval_timeout_sec: Option<u64>,
    /// Maximum delegation depth (`1..=2`); `None` keeps the default (1).
    max_delegation_depth: Option<u32>,
    audit: bool,
}

impl Default for PolicyFile {
    fn default() -> Self {
        Self {
            mode: "allow".into(),
            local_mode: None,
            hosts: HostsFile::default(),
            commands: CommandsFile::default(),
            network: NetworkFile::default(),
            approval_timeout_sec: None,
            max_delegation_depth: None,
            audit: true,
        }
    }
}

/// `allow` is a restriction only when it lists something; an empty list (the
/// default) allows every host that `deny` does not refuse.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct HostsFile {
    allow: Vec<String>,
    deny: Vec<String>,
}

/// As with hosts: an empty `allowContains` is "no restriction".
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct CommandsFile {
    allow_contains: Vec<String>,
    deny_contains: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct NetworkFile {
    /// Empty means "any destination"; the TTL rules still apply.
    allow_destinations: Vec<String>,
    max_ttl_sec: Option<u64>,
}

fn parse_policy(text: &str, path: &Path) -> Result<Policy, PolicyError> {
    // Notepad and PowerShell `>` write a UTF-8 BOM often enough that refusing
    // it would be a support ticket, not a safety feature.
    let text = text.trim_start_matches('\u{feff}');
    let file: PolicyFile = serde_json::from_str(text).map_err(|error| {
        PolicyError::new(
            path,
            format!("it is not a valid policy document (unknown keys are refused, so a typo cannot be ignored): {error}"),
        )
    })?;
    let mode = match file.mode.trim().to_ascii_lowercase().as_str() {
        "allow" => Mode::Allow,
        "read-only" => Mode::ReadOnly,
        "ask" => Mode::Ask,
        other => {
            return Err(PolicyError::new(
                path,
                format!("mode `{other}` must be \"allow\", \"read-only\" or \"ask\""),
            ))
        }
    };
    // A local run needs an explicit opt-in: an omitted key is read-only, not the
    // global mode. A value the format does not define fails the load, so a
    // mistyped `"readonly"` cannot quietly leave the machine dispatchable.
    let local_mode = match file.local_mode.as_deref().map(str::trim) {
        None | Some("") => Mode::ReadOnly,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "allow" => Mode::Allow,
            "read-only" => Mode::ReadOnly,
            "ask" => Mode::Ask,
            other => {
                return Err(PolicyError::new(
                    path,
                    format!(
                        "localMode `{other}` must be \"allow\", \"read-only\" or \"ask\""
                    ),
                ))
            }
        },
    };
    let hosts_allow = clean_list(file.hosts.allow, "hosts.allow", path)?;
    let hosts_deny = clean_list(file.hosts.deny, "hosts.deny", path)?;
    let commands_allow = clean_list(file.commands.allow_contains, "commands.allowContains", path)?;
    let commands_deny = clean_list(file.commands.deny_contains, "commands.denyContains", path)?;
    let mut network_allow = Vec::with_capacity(file.network.allow_destinations.len());
    for entry in file.network.allow_destinations {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return Err(PolicyError::new(
                path,
                "network.allowDestinations must not contain an empty entry",
            ));
        }
        let destination = canonical_destination(trimmed).ok_or_else(|| {
            PolicyError::new(
                path,
                format!("network.allowDestinations entry `{entry}` is not host:port"),
            )
        })?;
        network_allow.push(destination);
    }
    // `0` is not "no limit" here: it would read as a maximum of zero seconds and
    // every forward would be refused, so it is a mistake worth failing on.
    let max_ttl_sec = match file.network.max_ttl_sec {
        Some(0) => {
            return Err(PolicyError::new(
                path,
                "network.maxTtlSec must be greater than 0; remove the key (default 600s) instead of setting 0",
            ))
        }
        other => other,
    };
    // `0` is not "wait forever" here: it would refuse every request the moment
    // it is parked, which reads as a broken queue rather than a decision. An
    // enormous value is refused for the opposite reason: it would park the
    // request, and hold its connection, for as long as the process lives.
    let approval_timeout_sec = match file.approval_timeout_sec {
        Some(0) => {
            return Err(PolicyError::new(
                path,
                format!("approvalTimeoutSec must be greater than 0; remove the key (default {DEFAULT_APPROVAL_TIMEOUT_SEC}s) instead of setting 0"),
            ))
        }
        Some(seconds) if seconds > MAX_APPROVAL_TIMEOUT_SEC => {
            return Err(PolicyError::new(
                path,
                format!("approvalTimeoutSec must not exceed {MAX_APPROVAL_TIMEOUT_SEC} (24 hours), got {seconds}; a longer wait would keep the request and its connection parked for the life of the process"),
            ))
        }
        Some(seconds) => seconds,
        None => DEFAULT_APPROVAL_TIMEOUT_SEC,
    };
    // Only two levels are defined: 0 would refuse every delegation, and a
    // larger value would let a leader chain subtasks past the P1 hard cap.
    let max_delegation_depth = match file.max_delegation_depth {
        Some(depth @ 1..=MAX_DELEGATION_DEPTH) => Some(depth),
        Some(depth) => {
            return Err(PolicyError::new(
                path,
                format!(
                    "maxDelegationDepth must be 1 or {MAX_DELEGATION_DEPTH}, got {depth}; remove the key for the default ({DEFAULT_MAX_DELEGATION_DEPTH})"
                ),
            ))
        }
        None => None,
    };
    Ok(Policy {
        mode,
        local_mode,
        hosts_allow,
        hosts_deny,
        commands_allow,
        commands_deny,
        network_allow,
        max_ttl_sec,
        approval_timeout_sec,
        max_delegation_depth,
        audit: file.audit,
    })
}

/// Trim and case-fold one rule list. An empty entry is refused: an empty string
/// would match everything (in a deny list that silently blocks every command,
/// in an allow list it silently allows them).
fn clean_list(values: Vec<String>, section: &str, path: &Path) -> Result<Vec<String>, PolicyError> {
    let mut cleaned = Vec::with_capacity(values.len());
    for value in values {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            return Err(PolicyError::new(
                path,
                format!("{section} must not contain an empty entry"),
            ));
        }
        cleaned.push(trimmed.to_ascii_lowercase());
    }
    Ok(cleaned)
}

/// `host:port` with the host lower-cased and the port canonicalised (`[::1]:22`
/// and `::1:22` both become `::1:22`).
fn canonical_destination(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let (host, port) = if let Some(rest) = raw.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        (host, tail.strip_prefix(':')?)
    } else {
        raw.rsplit_once(':')?
    };
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    let port: u16 = port.trim().parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(format!("{host}:{port}"))
}

/// One audit line. `ts` is filled when the line is written.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    /// Unix milliseconds (UTC).
    pub ts: u64,
    /// `request` (the admission decision) or `completion` (how it ended).
    pub phase: &'static str,
    pub method: String,
    /// Request id chosen by the client, so a decision and its completion line
    /// can be paired.
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Persisted task id a line is about: the `task.cancel` admission and the
    /// completion line of a task stream, so a stop and the task it ended pair
    /// up. A task id is not a secret; the command text still never appears.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// `allow` or `deny`.
    pub decision: &'static str,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttl_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_len: Option<usize>,
    /// Hex SHA-256 of the command bytes. The command itself is never logged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_sha256: Option<String>,
    /// Approval id of a `mode: "ask"` decision, so the approval lines
    /// (requested/granted/denied/timeout/cancelled/abandoned) and the pending
    /// file can be paired.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    /// Who wrote the approval decision, as the decision file reports it.
    ///
    /// This is **self-reported and unauthenticated**: the label is whatever the
    /// writer put into `decidedBy`, every writer runs as the same user, and
    /// nothing checks it against an identity. It is recorded so the trail can
    /// say what was claimed — not as evidence of who answered. A missing or
    /// unusable label is recorded as `unknown`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_by: Option<String>,
    /// Remote directory a `task.run` command was prefixed with. Two runs of the
    /// same command text after `cd` into different directories must stay
    /// distinguishable in the trail; the path is not a secret.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// `agent.run` adapter (`pi`/`codex`/`custom`). Not secret; recorded so an
    /// admission line says which remote CLI the prompt was handed to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Hex SHA-256 of the `agent.run` prompt bytes. The prompt itself is never
    /// logged (it can contain source code or secrets); its digest ties a task
    /// and its approval lines to the exact text that was sent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

impl AuditEntry {
    /// The admission line of one request.
    pub fn request(method: &str, id: &str) -> Self {
        Self {
            ts: 0,
            phase: "request",
            method: method.to_string(),
            id: id.to_string(),
            host: None,
            task: None,
            decision: "allow",
            reason: String::new(),
            dest: None,
            ttl_sec: None,
            command_len: None,
            command_sha256: None,
            approval_id: None,
            decided_by: None,
            cwd: None,
            agent: None,
            prompt_sha256: None,
            exit_code: None,
            timed_out: None,
        }
    }

    /// The completion line of an admitted command: method, id, host and cwd are
    /// copied from the admission line.
    pub fn completion(of: &AuditEntry) -> Self {
        Self {
            ts: 0,
            phase: "completion",
            method: of.method.clone(),
            id: of.id.clone(),
            host: of.host.clone(),
            task: of.task.clone(),
            decision: "allow",
            reason: REASON_COMPLETED.to_string(),
            dest: None,
            ttl_sec: None,
            command_len: None,
            command_sha256: None,
            approval_id: None,
            decided_by: None,
            cwd: of.cwd.clone(),
            agent: of.agent.clone(),
            prompt_sha256: of.prompt_sha256.clone(),
            exit_code: None,
            timed_out: None,
        }
    }

    pub fn with_host(mut self, host: &str) -> Self {
        let host = host.trim();
        if !host.is_empty() {
            self.host = Some(host.to_string());
        }
        self
    }

    /// Records the persisted task id this line is about. An empty value stays
    /// absent.
    pub fn with_task(mut self, task: &str) -> Self {
        let task = task.trim();
        if !task.is_empty() {
            self.task = Some(task.to_string());
        }
        self
    }

    /// Records the command without its text.
    pub fn with_command(mut self, command: &str) -> Self {
        self.command_len = Some(command.len());
        self.command_sha256 = Some(command_digest(command));
        self
    }

    /// Records the remote directory the command was prefixed with. An empty
    /// value is "no cwd" and stays absent.
    pub fn with_cwd(mut self, cwd: Option<&str>) -> Self {
        if let Some(cwd) = cwd.map(str::trim).filter(|value| !value.is_empty()) {
            self.cwd = Some(cwd.to_string());
        }
        self
    }

    /// Records the `agent.run` adapter (pi/codex/custom). An empty value stays
    /// absent.
    pub fn with_agent(mut self, agent: &str) -> Self {
        let agent = agent.trim();
        if !agent.is_empty() {
            self.agent = Some(agent.to_string());
        }
        self
    }

    /// Records the prompt digest, never the prompt. Uses the same hex SHA-256
    /// as [`command_digest`], so a task and its approval lines can be paired
    /// with the exact prompt text without logging it.
    pub fn with_prompt(mut self, prompt: &str) -> Self {
        self.prompt_sha256 = Some(command_digest(prompt));
        self
    }

    pub fn with_destination(mut self, dest: &str, ttl_sec: Option<u64>) -> Self {
        let dest = dest.trim();
        if !dest.is_empty() {
            self.dest = Some(dest.to_string());
        }
        self.ttl_sec = ttl_sec;
        self
    }

    /// The effective TTL a forward actually got, on a completion line.
    pub fn with_ttl(mut self, ttl_sec: Option<u64>) -> Self {
        self.ttl_sec = ttl_sec;
        self
    }

    pub fn with_reason(mut self, reason: &str) -> Self {
        self.reason = reason.to_string();
        self
    }

    /// Correlates a line with the pending approval file it belongs to.
    pub fn with_approval(mut self, approval_id: &str) -> Self {
        let approval_id = approval_id.trim();
        if !approval_id.is_empty() {
            self.approval_id = Some(approval_id.to_string());
        }
        self
    }

    /// `approval` for the four `mode: "ask"` lines. They are neither the
    /// admission nor the completion of a command, and keeping them apart lets a
    /// reader pair each request with its command lines by `id`.
    pub fn with_phase(mut self, phase: &'static str) -> Self {
        self.phase = phase;
        self
    }

    /// `pending` while a request waits; `allow`/`deny` otherwise.
    pub fn with_decision(mut self, decision: &'static str) -> Self {
        self.decision = decision;
        self
    }

    /// Records who the decision file says answered an `mode: "ask"` request.
    ///
    /// The value is a **self-report** read out of the decision document: it is
    /// not authenticated and any same-user process can write any label, so the
    /// trail must not present it as proof of identity. Control characters are
    /// dropped and the label is capped so one file cannot bloat the log; a
    /// missing or empty label becomes `unknown`.
    pub fn with_decided_by(mut self, decided_by: Option<&str>) -> Self {
        let label: String = decided_by
            .unwrap_or_default()
            .trim()
            .chars()
            .filter(|character| !character.is_control())
            .take(64)
            .collect();
        let label = label.trim();
        self.decided_by = Some(if label.is_empty() {
            "unknown".to_string()
        } else {
            label.to_string()
        });
        self
    }

    pub fn with_exit(mut self, code: Option<i32>, timed_out: bool) -> Self {
        self.exit_code = code;
        self.timed_out = Some(timed_out);
        self
    }

    pub fn allowed(mut self, reason: &str) -> Self {
        self.decision = "allow";
        self.reason = reason.to_string();
        self
    }

    pub fn denied(mut self, reason: &str) -> Self {
        self.decision = "deny";
        self.reason = reason.to_string();
        self
    }
}

/// Hex SHA-256 of the command bytes.
pub fn command_digest(command: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(command.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

/// Everything the request path needs to enforce and record the policy: the
/// directory to reload from and the audit file to append to.
#[derive(Debug, Clone)]
pub struct PolicyContext {
    data_dir: PathBuf,
}

impl PolicyContext {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Read the policy again. The file is small and an edit must take effect
    /// immediately, so it is reloaded per request instead of cached.
    pub fn load(&self) -> Result<Policy, PolicyError> {
        Policy::load(&self.data_dir)
    }

    /// Path of the audit file; exposed for diagnostics and tests.
    pub fn audit_path(&self) -> PathBuf {
        self.data_dir.join(AUDIT_DIR).join(AUDIT_FILE)
    }

    /// Append one audit line. `ts` is stamped here, when the line is written.
    ///
    /// A failure is reported on stderr and otherwise ignored: an unwritable log
    /// must not change what the user's command does.
    pub fn record(&self, entry: &AuditEntry) {
        let mut entry = entry.clone();
        entry.ts = super::tasks::now_millis();
        if let Err(error) = self.append(&entry) {
            eprintln!(
                "srs agent: could not write the audit log {}: {error}",
                self.audit_path().display()
            );
        }
    }

    fn append(&self, entry: &AuditEntry) -> std::io::Result<()> {
        let directory = self.data_dir.join(AUDIT_DIR);
        fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // The audit log can name hosts and commands; keep it private to the
            // user like the agent token. Best effort: a pre-existing mode is
            // not worth failing the write over.
            let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
        }
        let mut line = serde_json::to_vec(entry).map_err(|error| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("could not encode the audit entry: {error}"),
            )
        })?;
        line.push(b'\n');
        let path = directory.join(AUDIT_FILE);
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // `create` honours the umask; set the mode explicitly.
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        // One write per line: concurrent connections append whole lines.
        file.write_all(&line)?;
        file.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-policy-test-{label}-{}-{}",
            std::process::id(),
            super::super::tasks::now_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("test dir");
        dir
    }

    fn write_policy(dir: &Path, text: &str) {
        fs::write(dir.join(POLICY_FILE), text).expect("policy file");
    }

    #[test]
    fn a_missing_file_is_the_compatibility_default() {
        let dir = test_dir("missing");
        let policy = Policy::load(&dir).expect("missing policy must load");
        assert_eq!(policy, Policy::default());
        assert_eq!(policy.mode(), Mode::Allow);
        assert!(policy.audit_enabled());
        assert!(policy.check_host("anything", "Anything").is_ok());
        assert!(policy.check_command("rm -rf /").is_ok());
        // No file and no policy maxTtlSec: the bridge default fills in the TTL.
        assert_eq!(
            policy.check_network("db:5432", None).unwrap(),
            DEFAULT_NET_TTL_SEC
        );
        assert_eq!(policy.check_network("db:5432", Some(0)).unwrap(), 600);
        assert_eq!(policy.check_network("db:5432", Some(90)).unwrap(), 90);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_only_refuses_only_the_write_methods() {
        let dir = test_dir("read-only");
        write_policy(&dir, r#"{"mode": "read-only"}"#);
        let policy = Policy::load(&dir).expect("policy must load");
        assert_eq!(policy.mode(), Mode::ReadOnly);
        for method in [
            protocol::METHOD_HOSTS_LIST,
            protocol::METHOD_TASK_LIST,
            protocol::METHOD_TASK_STATUS,
            protocol::METHOD_TASK_LOGS,
            protocol::METHOD_PING,
        ] {
            assert!(
                policy.check_method(method).is_ok(),
                "{method} must stay readable"
            );
        }
        for method in [
            protocol::METHOD_SSH_EXEC,
            protocol::METHOD_NET_OPEN,
            protocol::METHOD_TASK_RUN,
            protocol::METHOD_AGENT_RUN,
            // Delegating starts a member run on this machine: refused while
            // the policy says nothing may change.
            protocol::METHOD_TASK_DELEGATE,
            protocol::METHOD_TASK_CANCEL,
            // A retry starts a remote run, so read-only refuses it too.
            protocol::METHOD_TASK_RETRY,
            // Deleting a record is a destructive local mutation: refused while
            // the policy says nothing may change.
            protocol::METHOD_TASK_DELETE,
        ] {
            let denial = policy
                .check_method(method)
                .expect_err("a write method must be refused");
            assert_eq!(denial.code(), CODE_POLICY_DENIED);
            assert_eq!(denial.reason(), REASON_READ_ONLY);
            assert!(
                denial.message().contains("read-only"),
                "{}",
                denial.message()
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_file_fails_closed() {
        let dir = test_dir("broken");
        for text in [
            "",
            "{",
            "not json",
            r#"{"mode": "asky"}"#,
            r#"{"hosts": {"allow": [""]}}"#,
            r#"{"commands": {"denyContains": ["  "]}}"#,
            r#"{"network": {"allowDestinations": ["db"]}}"#,
            r#"{"network": {"allowDestinations": [":0"]}}"#,
        ] {
            write_policy(&dir, text);
            let error = Policy::load(&dir).expect_err("a broken policy must not load");
            assert!(
                error.message().contains("cannot be used"),
                "unexpected message for {text:?}: {}",
                error.message()
            );
        }
        // A readable file after the broken ones works again (no caching).
        write_policy(&dir, r#"{"mode": "allow"}"#);
        assert!(Policy::load(&dir).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_utf8_bom_is_tolerated() {
        let dir = test_dir("bom");
        write_policy(&dir, "\u{feff}{\"mode\": \"read-only\", \"audit\": false}");
        let policy = Policy::load(&dir).expect("a BOM must not fail the load");
        assert_eq!(policy.mode(), Mode::ReadOnly);
        assert!(!policy.audit_enabled());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deny_wins_and_a_non_empty_allow_must_match() {
        let dir = test_dir("hosts");
        write_policy(
            &dir,
            r#"{"hosts": {"allow": ["Prod Box", "conn-2"], "deny": ["prod box"]}}"#,
        );
        let policy = Policy::load(&dir).expect("policy must load");
        // deny wins even when the same name is allowed (case-insensitively).
        let denial = policy
            .check_host("conn-1", "Prod Box")
            .expect_err("deny must win");
        assert_eq!(denial.reason(), REASON_HOST_DENIED);
        // The allow list matches by id or name, case-insensitively.
        assert!(policy.check_host("CONN-2", "other").is_ok());
        assert!(policy.allows_host("conn-2", "Other"));
        let denial = policy
            .check_host("conn-3", "staging")
            .expect_err("an unlisted host must be refused");
        assert_eq!(denial.reason(), REASON_HOST_NOT_ALLOWED);
        assert!(!policy.allows_host("conn-3", "staging"));
        // A task record refusal keeps the host text out of the message.
        let denial = policy
            .check_task_host("conn-3", "staging")
            .expect_err("a task on an unlisted host must be refused");
        assert_eq!(denial.reason(), REASON_HOST_NOT_ALLOWED);
        assert_eq!(denial.code(), CODE_POLICY_DENIED);
        assert!(!denial.message().contains("conn-3"), "{}", denial.message());
        assert!(
            !denial.message().contains("staging"),
            "{}",
            denial.message()
        );
        assert!(policy.check_task_host("CONN-2", "other").is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn command_rules_are_case_insensitive_substrings() {
        let dir = test_dir("commands");
        write_policy(
            &dir,
            r#"{"commands": {"denyContains": ["rm -rf", "mkfs"], "allowContains": ["echo", "uptime"]}}"#,
        );
        let policy = Policy::load(&dir).expect("policy must load");
        let denial = policy
            .check_command("sudo RM -RF /var")
            .expect_err("deny must match case-insensitively");
        assert_eq!(denial.reason(), REASON_COMMAND_DENIED);
        assert!(denial.message().contains("rm -rf"));
        assert!(policy.check_command("echo ok").is_ok());
        assert!(policy.check_command("uptime && df -h").is_ok());
        let denial = policy
            .check_command("ls")
            .expect_err("a command outside allowContains must be refused");
        assert_eq!(denial.reason(), REASON_COMMAND_NOT_ALLOWED);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn network_rules_match_host_and_port_exactly() {
        let dir = test_dir("network");
        write_policy(
            &dir,
            r#"{"network": {"allowDestinations": ["DB.Internal:5432", "[::1]:8080"], "maxTtlSec": 60}}"#,
        );
        let policy = Policy::load(&dir).expect("policy must load");
        assert!(policy.check_network("db.internal:5432", None).is_ok());
        assert!(policy.check_network("::1:8080", Some(30)).is_ok());
        for dest in ["db.internal:5433", "other.internal:5432", "db.internal"] {
            let denial = policy
                .check_network(dest, Some(10))
                .expect_err("a destination outside the allow list must be refused");
            assert_eq!(denial.reason(), REASON_DESTINATION_NOT_ALLOWED, "{dest}");
        }
        // maxTtlSec: a missing or 0 TTL is filled in, a larger one is refused.
        assert_eq!(policy.check_network("db.internal:5432", None).unwrap(), 60);
        assert_eq!(
            policy.check_network("db.internal:5432", Some(0)).unwrap(),
            60
        );
        assert_eq!(
            policy.check_network("db.internal:5432", Some(60)).unwrap(),
            60
        );
        let denial = policy
            .check_network("db.internal:5432", Some(61))
            .expect_err("a TTL past the maximum must be refused");
        assert_eq!(denial.reason(), REASON_TTL_EXCEEDS_MAX);
        assert!(denial.message().contains("60"), "{}", denial.message());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ask_mode_parks_only_the_write_methods_and_defaults_its_timeout() {
        let dir = test_dir("ask");
        write_policy(&dir, r#"{"mode": "ask"}"#);
        let policy = Policy::load(&dir).expect("policy must load");
        assert_eq!(policy.mode(), Mode::Ask);
        assert_eq!(
            policy.approval_timeout_sec(),
            DEFAULT_APPROVAL_TIMEOUT_SEC,
            "an omitted approvalTimeoutSec must use the documented default"
        );
        for method in [
            protocol::METHOD_SSH_EXEC,
            protocol::METHOD_NET_OPEN,
            protocol::METHOD_TASK_RUN,
            protocol::METHOD_AGENT_RUN,
            // A retry starts a new remote run, so it earns its own approval
            // instead of inheriting the one its original run got.
            protocol::METHOD_TASK_RETRY,
        ] {
            assert!(policy.requires_approval(method), "{method} must ask");
            // Ask mode is not a refusal by itself: the static checks and the
            // queue decide, so `check_method` lets the request through.
            assert!(policy.check_method(method).is_ok(), "{method}");
        }
        for method in [
            protocol::METHOD_HOSTS_LIST,
            protocol::METHOD_TASK_LIST,
            protocol::METHOD_TASK_STATUS,
            protocol::METHOD_TASK_LOGS,
            protocol::METHOD_PING,
            "unknown.method",
        ] {
            assert!(!policy.requires_approval(method), "{method} must not ask");
            assert!(policy.check_method(method).is_ok(), "{method}");
        }

        // `task.cancel` changes a remote host (read-only refuses it) but it is
        // never parked: a stop must not wait for a human to answer.
        assert!(Policy::is_write_method(protocol::METHOD_TASK_CANCEL));
        assert!(
            !policy.requires_approval(protocol::METHOD_TASK_CANCEL),
            "stopping a runaway task must not wait for an approval"
        );
        assert!(
            policy.check_method(protocol::METHOD_TASK_CANCEL).is_ok(),
            "ask mode admits the stop; the host rules run at dispatch"
        );

        // `task.delete` removes only local files, but it still never parks: the
        // `running` guard is what protects live work, and a delete waiting for a
        // person would leave the list stuck on a row the user already dismissed.
        assert!(Policy::is_write_method(protocol::METHOD_TASK_DELETE));
        assert!(
            !policy.requires_approval(protocol::METHOD_TASK_DELETE),
            "a local cleanup must not wait for an approval"
        );
        assert!(
            policy.check_method(protocol::METHOD_TASK_DELETE).is_ok(),
            "ask mode admits the delete"
        );

        // `task.delegate` is a write method, but the delegation request itself
        // never parks: the child `agent.run` it starts goes through the full
        // approval gate on its own.
        assert!(Policy::is_write_method(protocol::METHOD_TASK_DELEGATE));
        assert!(
            !policy.requires_approval(protocol::METHOD_TASK_DELEGATE),
            "task.delegate is gated statically; the child run asks"
        );
        assert!(!policy.local_requires_approval(protocol::METHOD_TASK_DELEGATE));
        assert!(policy
            .check_method(protocol::METHOD_TASK_DELEGATE)
            .is_ok());
        // The local gate still applies to task.delegate; here localMode is the
        // default read-only, so the static check refuses it.
        let denial = policy
            .check_local_method(protocol::METHOD_TASK_DELEGATE)
            .expect_err("localMode read-only must refuse task.delegate");
        assert_eq!(denial.reason(), REASON_LOCAL_READ_ONLY);

        // A named timeout is honoured; the read-only and allow modes never ask.
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 45}"#);
        assert_eq!(
            Policy::load(&dir).expect("policy").approval_timeout_sec(),
            45
        );
        write_policy(&dir, r#"{"mode": "read-only"}"#);
        assert!(!Policy::load(&dir)
            .expect("policy")
            .requires_approval(protocol::METHOD_SSH_EXEC));
        write_policy(&dir, r#"{"mode": "allow"}"#);
        assert!(!Policy::load(&dir)
            .expect("policy")
            .requires_approval(protocol::METHOD_SSH_EXEC));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn max_delegation_depth_defaults_to_one_and_accepts_one_or_two() {
        let dir = test_dir("delegation-depth");
        let policy = Policy::default();
        assert_eq!(policy.max_delegation_depth(), DEFAULT_MAX_DELEGATION_DEPTH);
        assert_eq!(policy.max_delegation_depth(), 1);

        write_policy(&dir, r#"{"mode": "allow"}"#);
        assert_eq!(
            Policy::load(&dir).expect("policy").max_delegation_depth(),
            1,
            "an omitted maxDelegationDepth keeps the default of one level"
        );
        for depth in [1u32, 2] {
            write_policy(
                &dir,
                &format!(r#"{{"mode": "allow", "maxDelegationDepth": {depth}}}"#),
            );
            assert_eq!(
                Policy::load(&dir).expect("policy").max_delegation_depth(),
                depth
            );
        }
        // Zero, three and non-numbers fail closed instead of being clamped or
        // ignored.
        for text in [
            r#"{"mode": "allow", "maxDelegationDepth": 0}"#,
            r#"{"mode": "allow", "maxDelegationDepth": 3}"#,
            r#"{"mode": "allow", "maxDelegationDepth": -1}"#,
            r#"{"mode": "allow", "maxDelegationDepth": "2"}"#,
            r#"{"mode": "allow", "maxDelegationDepth": 1.5}"#,
        ] {
            write_policy(&dir, text);
            let error = Policy::load(&dir).expect_err("an out-of-range depth must fail closed");
            assert!(
                error.message().contains("maxDelegationDepth")
                    || error.message().contains("unknown keys are refused"),
                "unexpected message for {text:?}: {}",
                error.message()
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_mode_defaults_to_read_only_and_never_loosens_the_global_mode() {
        let dir = test_dir("local-mode");

        // No file at all: the remote side keeps its compatibility `allow`, the
        // local host is read-only until the user opts in.
        let policy = Policy::default();
        assert_eq!(policy.mode(), Mode::Allow);
        assert_eq!(policy.local_mode(), Mode::ReadOnly);
        assert_eq!(policy.effective_local_mode(), Mode::ReadOnly);
        let denial = policy
            .check_local_method(protocol::METHOD_AGENT_RUN)
            .expect_err("the local default must refuse a run");
        assert_eq!(denial.code(), CODE_POLICY_DENIED);
        assert_eq!(denial.reason(), REASON_LOCAL_READ_ONLY);
        assert!(
            denial.message().contains("localMode"),
            "{}",
            denial.message()
        );
        for method in [
            protocol::METHOD_HOSTS_LIST,
            protocol::METHOD_TASK_LIST,
            protocol::METHOD_TASK_STATUS,
            protocol::METHOD_TASK_LOGS,
            protocol::METHOD_PING,
        ] {
            assert!(policy.check_local_method(method).is_ok(), "{method}");
            assert!(!policy.local_requires_approval(method), "{method}");
        }

        // An explicit localMode is what the local host gets, and `ask` parks
        // the same write methods the global gate parks (never a cancel/delete).
        write_policy(&dir, r#"{"localMode": "allow"}"#);
        let policy = Policy::load(&dir).expect("policy must load");
        assert_eq!(policy.effective_local_mode(), Mode::Allow);
        assert!(policy
            .check_local_method(protocol::METHOD_AGENT_RUN)
            .is_ok());
        assert!(!policy.local_requires_approval(protocol::METHOD_AGENT_RUN));
        // The remote behaviour is untouched by a local-only key.
        assert_eq!(policy.mode(), Mode::Allow);
        assert!(policy.check_method(protocol::METHOD_AGENT_RUN).is_ok());

        write_policy(&dir, r#"{"localMode": "ask"}"#);
        let policy = Policy::load(&dir).expect("policy must load");
        assert_eq!(policy.effective_local_mode(), Mode::Ask);
        assert!(policy
            .check_local_method(protocol::METHOD_AGENT_RUN)
            .is_ok());
        for method in [
            protocol::METHOD_TASK_RUN,
            protocol::METHOD_AGENT_RUN,
            protocol::METHOD_TASK_RETRY,
        ] {
            assert!(policy.local_requires_approval(method), "{method}");
        }
        for method in [
            protocol::METHOD_TASK_CANCEL,
            protocol::METHOD_TASK_DELETE,
            protocol::METHOD_HOSTS_LIST,
        ] {
            assert!(!policy.local_requires_approval(method), "{method}");
        }
        // Only the local gate asks: the global mode is still `allow`.
        assert!(!policy.requires_approval(protocol::METHOD_AGENT_RUN));

        // The stricter of the two wins in every direction.
        for (text, expected) in [
            (r#"{"mode": "read-only", "localMode": "allow"}"#, Mode::ReadOnly),
            (r#"{"mode": "ask", "localMode": "allow"}"#, Mode::Ask),
            (r#"{"mode": "allow", "localMode": "read-only"}"#, Mode::ReadOnly),
            (r#"{"mode": "allow", "localMode": "ask"}"#, Mode::Ask),
            (r#"{"mode": "read-only", "localMode": "ask"}"#, Mode::ReadOnly),
        ] {
            write_policy(&dir, text);
            let policy = Policy::load(&dir).expect("policy must load");
            assert_eq!(policy.effective_local_mode(), expected, "{text}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unknown_local_mode_fails_the_load() {
        let dir = test_dir("local-mode-broken");
        for text in [
            r#"{"localMode": "readonly"}"#,
            r#"{"localMode": "deny"}"#,
            r#"{"localmode": "allow"}"#,
        ] {
            write_policy(&dir, text);
            let error = Policy::load(&dir).expect_err("an unusable localMode must fail closed");
            assert!(
                error.message().contains("cannot be used"),
                "unexpected message for {text:?}: {}",
                error.message()
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zero_or_invalid_approval_timeout_is_a_parse_error() {
        let dir = test_dir("approval-timeout");
        for text in [
            r#"{"mode": "ask", "approvalTimeoutSec": 0}"#,
            r#"{"mode": "ask", "approvalTimeoutSec": -1}"#,
            r#"{"mode": "ask", "approvalTimeoutSec": "300"}"#,
        ] {
            write_policy(&dir, text);
            let error = Policy::load(&dir).expect_err("an unusable timeout must fail closed");
            assert!(
                error.message().contains("approvalTimeoutSec")
                    || error.message().contains("unknown keys are refused"),
                "unexpected message for {text:?}: {}",
                error.message()
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_approval_timeout_above_the_cap_is_a_parse_error() {
        let dir = test_dir("approval-timeout-cap");
        // The cap itself is valid.
        write_policy(
            &dir,
            &format!(r#"{{"mode": "ask", "approvalTimeoutSec": {MAX_APPROVAL_TIMEOUT_SEC}}}"#),
        );
        assert_eq!(
            Policy::load(&dir)
                .expect("the documented cap must load")
                .approval_timeout_sec(),
            MAX_APPROVAL_TIMEOUT_SEC
        );
        // One second past it, and an absurd value, fail closed instead of
        // parking a request (and its connection) indefinitely.
        for text in [
            r#"{"mode": "ask", "approvalTimeoutSec": 86401}"#.to_string(),
            format!(r#"{{"mode": "ask", "approvalTimeoutSec": {}}}"#, u64::MAX),
        ] {
            write_policy(&dir, &text);
            let error = Policy::load(&dir).expect_err("a timeout past the cap must not load");
            assert!(
                error.message().contains("approvalTimeoutSec") && error.message().contains("86400"),
                "unexpected message for {text}: {}",
                error.message()
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn approval_lines_report_the_writer_as_a_self_report() {
        let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, "req-7")
            .with_approval("apr-1790000000000-3")
            .with_phase("approval")
            .with_decided_by(Some("ui"))
            .allowed(REASON_APPROVAL_GRANTED);
        let text = serde_json::to_string(&entry).expect("entry must encode");
        assert!(text.contains("\"decidedBy\":\"ui\""), "{text}");

        // A decision without a label still says something: `unknown`, never an
        // absent field that could be misread as "the bridge answered".
        for label in [None, Some(""), Some("   ")] {
            let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, "req-7")
                .with_phase("approval")
                .with_decided_by(label)
                .denied(REASON_APPROVAL_DENIED);
            let text = serde_json::to_string(&entry).expect("entry must encode");
            assert!(
                text.contains("\"decidedBy\":\"unknown\""),
                "{label:?}: {text}"
            );
        }

        // The label is untrusted input from a file: control characters go and
        // the length is capped so one decision cannot bloat the audit log.
        let hostile = format!("\u{7}{}", "x".repeat(200));
        let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, "req-8")
            .with_phase("approval")
            .with_decided_by(Some(&hostile))
            .denied(REASON_APPROVAL_DENIED);
        let rendered = serde_json::to_string(&entry).expect("entry must encode");
        let value: serde_json::Value = serde_json::from_str(&rendered).expect("JSON");
        let label = value["decidedBy"].as_str().expect("decidedBy");
        assert_eq!(label.len(), 64, "{label}");
        assert!(!label.chars().any(char::is_control), "{label}");

        // Lines without an approval decision keep the field out entirely.
        let plain = serde_json::to_string(&AuditEntry::request("hosts.list", "req-9"))
            .expect("entry must encode");
        assert!(!plain.contains("decidedBy"), "{plain}");
    }

    #[test]
    fn a_misspelled_key_is_refused_instead_of_ignored() {
        let dir = test_dir("typo");
        // Each of these used to load as "no rule", i.e. fail open.
        for text in [
            r#"{"hosts": {"denys": ["prod"]}}"#,
            r#"{"hosts": {"Allow": ["prod"]}}"#,
            r#"{"commands": {"deny": ["rm -rf"]}}"#,
            r#"{"commands": {"denycontains": ["rm -rf"]}}"#,
            r#"{"network": {"max_ttl_sec": 60}}"#,
            r#"{"network": {"allowdestinations": ["db:5432"]}}"#,
            r#"{"auditLog": true}"#,
            r#"{"mode": "allow", "host": {}}"#,
        ] {
            write_policy(&dir, text);
            let error = Policy::load(&dir).expect_err("a mistyped key must not load");
            assert!(
                error.message().contains("unknown keys are refused"),
                "unexpected message for {text:?}: {}",
                error.message()
            );
        }
        // The correctly spelled document still loads.
        write_policy(
            &dir,
            r#"{"hosts": {"allow": ["prod"], "deny": []}, "commands": {"allowContains": ["echo"], "denyContains": []}, "network": {"allowDestinations": ["db:5432"], "maxTtlSec": 60}}"#,
        );
        assert!(Policy::load(&dir).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zero_maximum_ttl_is_a_parse_error() {
        let dir = test_dir("zero-ttl");
        write_policy(&dir, r#"{"network": {"maxTtlSec": 0}}"#);
        let error = Policy::load(&dir).expect_err("maxTtlSec: 0 must not load");
        assert!(
            error.message().contains("maxTtlSec must be greater than 0"),
            "{}",
            error.message()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_allow_lists_do_not_restrict() {
        let dir = test_dir("empty-allow");
        write_policy(
            &dir,
            r#"{"hosts": {"allow": []}, "commands": {"allowContains": []}, "network": {"allowDestinations": []}}"#,
        );
        let policy = Policy::load(&dir).expect("policy must load");
        assert!(policy.check_host("conn-1", "Prod Box").is_ok());
        assert!(policy.check_command("rm -rf /").is_ok());
        assert!(policy.check_network("any.internal:1", Some(30)).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_configuration_defaults_to_on() {
        let dir = test_dir("audit-flag");
        write_policy(&dir, r#"{"audit": false}"#);
        assert!(!Policy::load(&dir).expect("policy").audit_enabled());
        write_policy(&dir, "{}");
        assert!(Policy::load(&dir).expect("policy").audit_enabled());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_entries_carry_a_digest_instead_of_the_command() {
        let command = "export TOKEN=hunter2; deploy";
        let entry = AuditEntry::request("ssh.exec", "req-1")
            .with_host("conn-1")
            .with_command(command)
            .allowed(REASON_ALLOWED);
        assert_eq!(entry.command_len, Some(command.len()));
        let digest = command_digest(command);
        assert_eq!(digest.len(), 64);
        assert_eq!(entry.command_sha256.as_deref(), Some(digest.as_str()));
        let text = serde_json::to_string(&entry).expect("entry must encode");
        assert!(!text.contains("hunter2"), "{text}");
        assert!(!text.contains("deploy"), "{text}");
        assert!(
            text.contains(&format!("\"commandLen\":{}", command.len())),
            "{text}"
        );
        assert!(text.contains("\"decision\":\"allow\""), "{text}");
        // A completion line copies the correlation fields only.
        let completion = AuditEntry::completion(&entry).with_exit(Some(0), false);
        let text = serde_json::to_string(&completion).expect("entry must encode");
        assert!(text.contains("\"phase\":\"completion\""), "{text}");
        assert!(text.contains("\"exitCode\":0"), "{text}");
        assert!(text.contains("\"timedOut\":false"), "{text}");
        assert!(!text.contains("commandSha256"), "{text}");
    }

    #[test]
    fn audit_lines_pair_a_cancel_with_the_task_it_stopped() {
        // The admission line of `task.cancel`: allowed, with the task it named.
        let entry = AuditEntry::request(protocol::METHOD_TASK_CANCEL, "req-4")
            .with_host("conn-1")
            .with_task("task-7")
            .allowed(REASON_CANCEL_REQUESTED);
        let text = serde_json::to_string(&entry).expect("entry must encode");
        assert!(text.contains("\"task\":\"task-7\""), "{text}");
        assert!(
            text.contains(&format!("\"reason\":\"{REASON_CANCEL_REQUESTED}\"")),
            "{text}"
        );

        // The completion line copies the task id and reports the stop without
        // inventing an exit status.
        let completion = AuditEntry::completion(&entry)
            .with_reason(REASON_CANCELLED)
            .with_exit(None, false);
        let text = serde_json::to_string(&completion).expect("entry must encode");
        assert!(text.contains("\"task\":\"task-7\""), "{text}");
        assert!(
            text.contains(&format!("\"reason\":\"{REASON_CANCELLED}\"")),
            "{text}"
        );
        assert!(!text.contains("exitCode"), "{text}");
        assert!(text.contains("\"timedOut\":false"), "{text}");

        // A refusal for a task nothing is running names the same ways.
        let refused = AuditEntry::request(protocol::METHOD_TASK_CANCEL, "req-5")
            .with_task("task-8")
            .denied(REASON_TASK_NOT_RUNNING);
        let text = serde_json::to_string(&refused).expect("entry must encode");
        assert!(text.contains("\"task\":\"task-8\""), "{text}");
        assert!(text.contains("\"decision\":\"deny\""), "{text}");
        // An empty id never becomes an empty field.
        let blank = AuditEntry::request(protocol::METHOD_TASK_CANCEL, "req-6")
            .with_task("   ")
            .allowed(REASON_CANCEL_REQUESTED);
        let text = serde_json::to_string(&blank).expect("entry must encode");
        assert!(!text.contains("\"task\""), "{text}");
    }

    #[test]
    fn agent_lines_record_the_adapter_and_prompt_digest_without_the_prompt() {
        let prompt = "a prompt that must never reach the log";
        let entry = AuditEntry::request(protocol::METHOD_AGENT_RUN, "req-9")
            .with_host("conn-1")
            .with_agent("codex")
            .with_prompt(prompt)
            .with_command(
                "codex exec --sandbox workspace-write --skip-git-repo-check < '/home/u/.srs-agent/p.md'",
            )
            .allowed(REASON_ALLOWED);
        let text = serde_json::to_string(&entry).expect("entry must encode");
        assert!(text.contains("\"agent\":\"codex\""), "{text}");
        assert!(
            text.contains(&format!("\"promptSha256\":\"{}\"", command_digest(prompt))),
            "{text}"
        );
        assert!(!text.contains("must never reach the log"), "{text}");
        // The completion line keeps the adapter and prompt correlation.
        let completion = AuditEntry::completion(&entry).with_exit(Some(0), false);
        let text = serde_json::to_string(&completion).expect("entry must encode");
        assert!(text.contains("\"agent\":\"codex\""), "{text}");
        assert!(text.contains("promptSha256"), "{text}");
    }

    #[test]
    fn approval_lines_name_the_queue_entry_without_the_command() {
        let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, "req-7")
            .with_host("conn-1")
            .with_command("export TOKEN=hunter2; deploy")
            .with_cwd(Some("/srv/app"))
            .with_phase("approval")
            .with_decision("pending")
            .with_approval("apr-1790000000000-3")
            .with_reason(REASON_APPROVAL_REQUESTED);
        let text = serde_json::to_string(&entry).expect("entry must encode");
        assert!(text.contains("\"phase\":\"approval\""), "{text}");
        assert!(text.contains("\"decision\":\"pending\""), "{text}");
        assert!(
            text.contains("\"approvalId\":\"apr-1790000000000-3\""),
            "{text}"
        );
        assert!(text.contains("\"cwd\":\"/srv/app\""), "{text}");
        assert!(
            text.contains(&format!(
                "\"commandLen\":{}",
                "export TOKEN=hunter2; deploy".len()
            )),
            "{text}"
        );
        assert!(!text.contains("hunter2"), "{text}");
        // A granted line keeps the same correlation fields and flips the
        // decision; the reason stays the stable audit token.
        let granted = AuditEntry::request(protocol::METHOD_TASK_RUN, "req-7")
            .with_approval("apr-1790000000000-3")
            .with_phase("approval")
            .allowed(REASON_APPROVAL_GRANTED);
        let text = serde_json::to_string(&granted).expect("entry must encode");
        assert!(text.contains("\"decision\":\"allow\""), "{text}");
        assert!(
            text.contains(&format!("\"reason\":\"{REASON_APPROVAL_GRANTED}\"")),
            "{text}"
        );
        // An entry without an approval keeps the field out entirely.
        let plain = serde_json::to_string(&AuditEntry::request("hosts.list", "req-8"))
            .expect("entry must encode");
        assert!(!plain.contains("approvalId"), "{plain}");
    }

    #[test]
    fn an_unwritable_audit_log_does_not_fail_the_request() {
        let dir = test_dir("audit-unwritable");
        // A regular file where the log directory belongs makes every append
        // fail; `record` must swallow the failure (stderr only) instead of
        // changing the outcome of the request it describes.
        fs::write(dir.join(AUDIT_DIR), b"not a directory").expect("blocking file");
        let context = PolicyContext::new(&dir);
        context.record(&AuditEntry::request("hosts.list", "req-1").allowed(REASON_LISTED));
        assert!(!context.audit_path().exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn audit_lines_are_appended_and_stamped() {
        let dir = test_dir("audit-write");
        let context = PolicyContext::new(&dir);
        context.record(&AuditEntry::request("hosts.list", "req-1").allowed(REASON_LISTED));
        context.record(
            &AuditEntry::request("ssh.exec", "req-2")
                .with_host("conn-1")
                .with_command("rm -rf /")
                .denied(REASON_COMMAND_DENIED),
        );
        let path = dir.join(AUDIT_DIR).join(AUDIT_FILE);
        let text = fs::read_to_string(&path).expect("audit file must exist");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        for line in &lines {
            let value: serde_json::Value = serde_json::from_str(line).expect("line must be JSON");
            assert!(value["ts"].as_u64().unwrap_or(0) > 0, "{line}");
        }
        let second: serde_json::Value = serde_json::from_str(lines[1]).expect("JSON");
        assert_eq!(second["method"], "ssh.exec");
        assert_eq!(second["id"], "req-2");
        assert_eq!(second["decision"], "deny");
        assert_eq!(second["reason"], REASON_COMMAND_DENIED);
        assert_eq!(second["commandLen"], 8);
        assert!(!text.contains("rm -rf /"), "{text}");
        let _ = fs::remove_dir_all(&dir);
    }
}
