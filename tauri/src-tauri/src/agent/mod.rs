//! Local agent bridge (M0): a loopback-only IPC server that lets a local
//! terminal agent (Pi, Codex, …) drive the panel through the `srs` CLI.
//! `srs-mcp` ([`mcp`]) exposes the same requests as MCP tools over stdio; both
//! front ends share the IPC client in [`client`]. [`daemon`] is the headless
//! `srsd` host: it owns the same server without the UI process, and [`host`] is
//! the app's side of it — adopt, spawn or fall back to an in-process bridge.
//!
//! Boundaries this module deliberately keeps, so the service layer can move
//! into a standalone `srsd` process later without touching the callers:
//!
//! * the wire protocol lives in [`protocol`] and has no Tauri types,
//! * a request is dispatched to service functions in [`crate::commands`] that
//!   the Tauri commands call too, never to `#[tauri::command]` wrappers,
//! * persistence sits behind the [`tasks::TaskRepository`] trait,
//! * the endpoint file names its transport (`tcp` today) so a named pipe or
//!   Unix socket is an added implementation rather than a protocol change.
//!
//! Security posture: the listener binds `127.0.0.1` only, every request needs
//! the per-launch token written to the app data directory, and a connection
//! that presents a wrong token is closed after one `unauthorized` error. The
//! optional [`policy`] gate in `<data dir>/agent-policy.json` restricts what an
//! agent may do and appends each decision to `logs/agent-audit.jsonl` while its
//! `audit` flag is true; it can only narrow what the token allows, never widen
//! it. With `mode: "ask"` a write method that passes the static rules waits in
//! the file queue of [`approvals`] for a human decision instead of running.
//! The decision file is written by the app's Approvals panel and, equivalently,
//! by `srs approvals` — and by any other same-user process: "ask" is a
//! human-in-the-loop speed bump plus an audit trail, **not** a boundary against
//! a malicious agent, and the requester is never handed a way to answer its own
//! request.
//!
//! Remote agents (M1b-5a): `agent.run` hands one prompt to a remote
//! `codex`/`pi`/custom CLI. [`adapters`] validates the parameters, builds the
//! quoted command around a placeholder prompt path, and uploads the prompt to
//! the remote home only after the static rules and an `ask` approval passed; the
//! task itself runs through the same persistence and audit path as `task.run`.
//! A prompt file is removed best-effort once the task ends, and eagerly when a
//! failure between upload and execution would otherwise leave it behind.
//!
//! Stopping a task (M1b-6): `task.cancel` names one task id and is answered at
//! once with `cancel_requested`. Only a task still streaming in this bridge
//! process can be stopped — the registry of running tasks is filled between the
//! record and the first `task` event and emptied when the stream ends — and the
//! stop itself is best effort: the task's SSH channel is closed and its record
//! closes as `cancelled` with no exit status. A record that already finished
//! (or that a dead bridge left `running`) answers `task_not_running`. A task
//! still runs independently of its viewer: only this explicit request stops it.
//!
//! Detached tasks (M2-2b1): `task.run` with `detached: true` starts the command
//! in a runner on the remote host instead of streaming it here ([`detached`]).
//! The app resolves the home, writes `<home>/.srs/tasks/<task-id>/{command.sh,
//! run.sh}` (`0700` directory, `0600` command, `0700` runner), starts `run.sh`
//! with `nohup`, records `runtime: "remote-detached"` plus the runner pid and
//! directory, sends one `task` event and closes the stream with
//! `reason: "detached"`; no cancel handle is registered, because this process
//! does not own the runner. Only a POSIX shell on a Linux/macOS remote is
//! accepted (`cmd`/`powershell` are a `validation` error).
//!
//! Observing a detached task (M2-2b2): the runner writes
//! `state`/`exit_code`/`finished_at`/`pid`/`output.log`, and the bridge reads
//! them only on request. `task.status` of a `running` detached record connects
//! (or reuses the session) and reconciles it: a terminal state closes the record
//! with its exit code and finish time (a `timeout`/`cancelled` run has none), a
//! still-running or missing `state` keeps it `running` and refreshes
//! `lastCheckedAt` while the runner's `pid` answers `kill -0`, and a runner whose
//! pid is gone becomes `interrupted` instead of a ghost that never ends. An
//! unreachable host, a failed read or a check that cannot be made is an error
//! that leaves the record untouched rather than inventing an end. A record that
//! is already terminal is answered without SSH. `task.logs` returns one bounded
//! tail of the remote log, and `--follow` keeps reading that log from the tail's
//! offset on (M2-2c) until the record ends, `task.cancel` reconciles first and
//! then writes the runner's
//! `cancel` file: a run that already ended answers `task_not_running`, anything
//! still open answers `cancel_requested`, and the record ends from the runner's
//! own state, not from the cancel request. Only a POSIX remote can host any of
//! this.
//!
//! Recovering detached tasks (M2-2c1): a start of the bridge also reconciles the
//! detached records an earlier process left `running`. The sweep runs beside
//! `serve` (it never delays the first request), reads the policy first (a policy
//! that cannot be used refuses every request, so a sweep does not dial anything
//! either), and then connects to one record's host at a time, up to
//! [`tasks::STARTUP_RECONCILE_LIMIT`] records, oldest first. A record the sweep
//! closes gets the same completion audit line `run_task_stream` writes; a host
//! that cannot be reached, a failed read or a refused host only goes to stderr
//! and leaves the record exactly as it was, so the next start tries again. The
//! App reads a detached task's log through `task.logs` instead of the empty local
//! `output.log` (`api::agent_task_log`).
//!
//! Remote task retention (M2-2d): a detached start and the startup sweep also
//! clean finished directories below `<home>/.srs/tasks`. A host keeps at most 50
//! finished task directories and none older than 7 days; a running task, a
//! directory whose state is missing or unreadable, and an unknown state are
//! never removed, and a failed cleanup only goes to stderr so it cannot fail a
//! task that is otherwise fine. The start-time pass runs in the background; the
//! startup sweep runs it once per host it touches.
//!
//! Resource posture: one request line is capped at [`MAX_REQUEST_BYTES`], at
//! most [`MAX_CONNECTIONS`] peers are served at once, plus one reserved
//! connection that may only send `task.cancel` while every normal slot is busy
//! (stopping a runaway task must not depend on a free task slot), the first
//! request (the one carrying the token) has a deadline, a bridged command's
//! output is budgeted, and a task log stops growing at its budget. Every cap
//! exists so a local process cannot turn the bridge into an unbounded read,
//! write or channel producer.

mod adapters;
pub mod approvals;
pub mod cli;
pub mod client;
pub mod daemon;
mod detached;
pub mod host;
/// The synthetic local host (P0.2) and its process runner.
pub mod local;
pub mod mcp;
pub mod policy;
pub mod profiles;
pub mod protocol;
pub mod runtime_registry;
pub mod runtime_models;
pub mod runtimes;
pub(crate) mod stream_events;
pub mod tasks;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufWriter, Write};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Semaphore};

use crate::commands::{self, AppState};
use crate::model::{ConnectRequest, ConnectionProfile};
use crate::store::Store;
use policy::{AuditEntry, Policy, PolicyContext};
use protocol::{
    AgentRunParams, Envelope, Event, ExecParams, HostSummary, NetOpenParams, Request, TaskIdParams,
    TaskListParams, TaskLogsParams, TaskRunParams,
};
use tasks::{JsonTaskRepository, TaskDraft, TaskRepository};

/// Bundle identifier shared with `tauri.conf.json`. Used only to locate the app
/// data directory from the CLI when the app did not override it.
pub const APP_IDENTIFIER: &str = "com.sshremotestudio.tauri";
/// Subdirectory of the app data directory that holds the bridge descriptor.
pub const AGENT_DIR: &str = "agent";
pub const ENDPOINT_FILE: &str = "endpoint.json";
pub const TOKEN_FILE: &str = "token";
/// Cross-process lock that keeps a second app instance from replacing the
/// descriptor/token of the instance that already serves the bridge.
pub const LOCK_FILE: &str = "bridge.lock";
/// Subdirectory of the app data directory that holds task records.
pub const TASKS_DIR: &str = "tasks";
/// Default wall-clock limit for bridging commands. `--timeout 0` disables it,
/// any explicit value is honoured up to [`MAX_TIMEOUT_SEC`].
pub const DEFAULT_TIMEOUT_SEC: u64 = 300;
pub const MAX_TIMEOUT_SEC: u64 = 86_400;

/// Hard ceiling for one request line. A request is one JSON object; 64 KiB fits
/// the largest legitimate command text with room to spare, and the cap stops a
/// peer from making the bridge buffer an unbounded line before it is even
/// authenticated.
const MAX_REQUEST_BYTES: usize = 64 * 1024;
/// Peers served concurrently. One extra connection is admitted only for
/// `task.cancel` while all of these are busy, so stopping a task never depends
/// on a free task slot; beyond that the socket is refused instead of queued, so
/// one local process cannot starve every other client.
const MAX_CONNECTIONS: usize = 16;
/// Deadline for the first request on a connection, i.e. the request that
/// carries the token. An idle socket cannot hold a slot indefinitely.
const FIRST_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Consecutive malformed lines tolerated before the connection is dropped.
const MAX_PARSE_FAILURES: u32 = 3;
/// Output budget for one bridged `ssh exec` (stdout+stderr combined). Past this
/// the command is stopped, so memory and IPC traffic stay bounded.
const EXEC_OUTPUT_BUDGET: u64 = 8 * 1024 * 1024;
/// Output budget for one bridged task (stdout+stderr combined, which also caps
/// each of its log files). A task that exceeds it is stopped and marked failed.
const TASK_OUTPUT_BUDGET: u64 = 64 * 1024 * 1024;
/// How often a bridged `net open` checks that its forward is still registered.
const TUNNEL_POLL_INTERVAL: Duration = Duration::from_secs(1);

/// A running in-process server. Dropping the handle leaves the listener task
/// alive, so [`AgentHandle::stop`] must be called explicitly (the app does this
/// on exit through [`shutdown`]).
pub struct AgentHandle {
    address: SocketAddr,
    token: String,
    endpoint_path: PathBuf,
    token_path: PathBuf,
    accept: tauri::async_runtime::JoinHandle<()>,
    /// The bridge's in-memory task caller-token registry, exposed to tests so a
    /// fixture parent can present the token a running task would hold.
    #[cfg(test)]
    task_tokens: TaskTokenRegistry,
    /// Instance lock. Held for as long as this instance owns the descriptor
    /// files; `stop` releases it so a later instance may take over.
    lock: StdMutex<Option<fs::File>>,
}

impl std::fmt::Debug for AgentHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentHandle")
            .field("address", &self.address)
            .field("endpoint_path", &self.endpoint_path)
            .field("token", &"<redacted>")
            .finish_non_exhaustive()
    }
}

impl AgentHandle {
    pub fn address(&self) -> SocketAddr {
        self.address
    }

    /// Endpoint token. Only the CLI needs it; never log this value.
    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn endpoint_path(&self) -> &Path {
        &self.endpoint_path
    }

    /// Test helper: register `task_id` as a running local task with a fresh
    /// caller token and return the token a real task would find in its
    /// `SRS_TASK_TOKEN`. Fixtures that build a `running` parent record by hand
    /// use this instead of spawning a real leader process.
    #[cfg(test)]
    pub(crate) fn register_task_token_for_test(&self, task_id: &str) -> String {
        let token = random_token().expect("random caller token");
        self.task_tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(task_id.to_string(), token.clone());
        token
    }

    /// Test helper: the caller token currently registered for `task_id`, if
    /// that task is still running in this bridge.
    #[cfg(test)]
    pub(crate) fn task_token_for_test(&self, task_id: &str) -> Option<String> {
        self.task_tokens
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(task_id)
            .cloned()
    }

    /// Stop accepting connections and remove the descriptor/token files so a
    /// later CLI invocation reports "app not running" instead of a connect
    /// timeout against a closed port.
    pub fn stop(&self) {
        self.accept.abort();
        let _ = fs::remove_file(&self.endpoint_path);
        let _ = fs::remove_file(&self.token_path);
        // Release the instance lock last, after the files it protects are gone.
        release_lock(&self.lock);
    }
}

/// What the CLI needs to reach the server.
#[derive(Clone)]
pub struct EndpointInfo {
    /// Descriptor file the information came from (empty for `host:port`).
    pub path: PathBuf,
    pub transport: String,
    pub address: String,
    /// Never print this.
    pub token: String,
}

impl std::fmt::Debug for EndpointInfo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EndpointInfo")
            .field("path", &self.path)
            .field("transport", &self.transport)
            .field("address", &self.address)
            .field("token", &"<redacted>")
            .finish()
    }
}

static GLOBAL: OnceLock<StdMutex<Option<Arc<AgentHandle>>>> = OnceLock::new();

/// Publish the handle so the app teardown path can stop the server and remove
/// its files.
pub fn install(handle: AgentHandle) {
    let slot = GLOBAL.get_or_init(|| StdMutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(Arc::new(handle));
    }
}

/// Stop the installed server (app exit / main window close).
pub fn shutdown() {
    let Some(slot) = GLOBAL.get() else {
        return;
    };
    let handle = slot
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    if let Some(handle) = handle {
        handle.stop();
    }
}

/// Honor `SRS_DATA_DIR` when set, so tests and the CLI can point at an
/// isolated data directory without changing how the app resolves it.
pub fn apply_data_dir_override(default: PathBuf) -> PathBuf {
    match env_value("SRS_DATA_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => default,
    }
}

/// Per-launch resource limits. Only tests build a non-default set; the app and
/// the CLI always use [`Limits::default`].
#[derive(Debug, Clone, Copy)]
struct Limits {
    max_request_bytes: usize,
    max_connections: usize,
    first_request_timeout: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_request_bytes: MAX_REQUEST_BYTES,
            max_connections: MAX_CONNECTIONS,
            first_request_timeout: FIRST_REQUEST_TIMEOUT,
        }
    }
}

/// Start the loopback server and publish its descriptor.
///
/// Failure is not fatal for the app: the caller can log it and keep the UI
/// running without the bridge. A failure caused by another instance already
/// serving the bridge is expected and deliberately leaves that instance intact.
pub fn start(state: Arc<AppState>, data_dir: impl AsRef<Path>) -> Result<AgentHandle, String> {
    start_with(state, data_dir, Limits::default())
}

fn start_with(
    state: Arc<AppState>,
    data_dir: impl AsRef<Path>,
    limits: Limits,
) -> Result<AgentHandle, String> {
    let data_dir = data_dir.as_ref();
    let agent_dir = data_dir.join(AGENT_DIR);
    ensure_private_dir(&agent_dir)?;
    warn_if_shared_data_dir(data_dir);
    // Take the instance lock before touching the descriptor or token: a second
    // instance must never overwrite files the first one still owns.
    let lock = acquire_instance_lock(&agent_dir)?;
    // Now that this host owns the data directory, leftovers of a previous run
    // can go: nothing is polling for them any more, so an answered-but-unread
    // request or a decision whose bridge crashed would otherwise sit in the
    // Approvals panel forever, waiting for a waiter that does not exist. Every
    // leftover goes, however young; the audit says it was abandoned.
    let policy = PolicyContext::new(data_dir);
    cleanup_abandoned_approvals(&policy);
    // A local `custom` prompt file lives for one task: the run removes it, and
    // the request guard removes it when the dispatch fails. One that survives
    // belongs to a bridge that died in between, and this instance holds the
    // directory lock, so nothing else can be using it now. Only files older
    // than a day go, so a file a previous instance wrote moments before it
    // stopped is not mistaken for a leftover either.
    local::sweep_stale_prompts(data_dir, local::PROMPT_MAX_AGE);
    let tasks_dir = data_dir.join(TASKS_DIR);
    let repository: Arc<dyn TaskRepository> = Arc::new(JsonTaskRepository::new(&tasks_dir)?);
    // One registry per bridge: the tasks this process is streaming, keyed by
    // task id, so a cancel that arrives on a different connection can find
    // them. A second bridge cannot exist in the same data directory (the
    // instance lock above), so ids never collide across processes.
    let cancel: CancelRegistry = Arc::new(StdMutex::new(HashMap::new()));
    // Per-task caller tokens for running local tasks and the in-flight
    // `task.delegate` reservations per parent, both in memory for this bridge
    // only (never persisted).
    let task_tokens: TaskTokenRegistry = Arc::new(StdMutex::new(HashMap::new()));
    let delegate_reservations: DelegateReservations = Arc::new(StdMutex::new(HashSet::new()));

    // Bind before writing the descriptor: the file must never point at a port
    // nothing listens on.
    let listener = std::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .map_err(|error| format!("Could not bind the agent listener: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("Could not make the agent listener non-blocking: {error}"))?;
    let address = listener
        .local_addr()
        .map_err(|error| format!("Could not read the agent listener address: {error}"))?;

    let token = random_token()?;
    let endpoint_path = agent_dir.join(ENDPOINT_FILE);
    let token_path = agent_dir.join(TOKEN_FILE);
    write_private_file(&token_path, &token)?;
    let endpoint = protocol::EndpointFile {
        transport: "tcp".into(),
        address: address.to_string(),
        protocol: protocol::PROTOCOL_VERSION,
        pid: std::process::id(),
        token_file: TOKEN_FILE.into(),
    };
    let encoded = serde_json::to_string_pretty(&endpoint)
        .map_err(|error| format!("Could not encode the agent endpoint: {error}"))?;
    // Publish the descriptor only after the token is on disk, and publish it
    // with an atomic rename: a CLI that reads while a later instance starts must
    // see either the old complete descriptor or the new one, never half a JSON
    // document.
    write_private_file_atomic(&endpoint_path, &encoded)?;

    // The startup check of detached tasks (M2-2c1) runs beside `serve`: a bridge
    // that dialled every unreachable host before accepting its first request
    // would look broken whenever a remote is offline. It gets its own clones so
    // it can outlive this call without touching the accept loop.
    let sweep_state = Arc::clone(&state);
    let sweep_repository = Arc::clone(&repository);
    let sweep_context = policy.clone();
    let sweep_tasks = tasks_dir;
    let accept = tauri::async_runtime::spawn(serve(
        listener,
        state,
        token.clone(),
        repository,
        policy,
        cancel,
        task_tokens.clone(),
        delegate_reservations,
        limits,
    ));
    tauri::async_runtime::spawn(async move {
        reconcile_detached_at_startup(
            &sweep_state,
            &sweep_repository,
            &sweep_context,
            &sweep_tasks,
        )
        .await;
    });
    Ok(AgentHandle {
        address,
        token,
        endpoint_path,
        token_path,
        accept,
        #[cfg(test)]
        task_tokens,
        lock: StdMutex::new(Some(lock)),
    })
}

/// Hold `agent/bridge.lock` for the lifetime of this instance. Failing to lock
/// means another instance already published a descriptor, so this one leaves
/// the bridge alone instead of replacing the endpoint/token files.
fn acquire_instance_lock(agent_dir: &Path) -> Result<fs::File, String> {
    use fs2::FileExt;

    let path = agent_dir.join(LOCK_FILE);
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| {
            format!(
                "Could not open the agent bridge lock {}: {error}",
                path.display()
            )
        })?;
    match file.try_lock_exclusive() {
        Ok(()) => Ok(file),
        Err(error) => Err(format!(
            "another instance (SSH Remote Studio or srsd) already serves the agent bridge (lock {} is held: {error}); this instance will not replace its endpoint",
            path.display()
        )),
    }
}

fn release_lock(lock: &StdMutex<Option<fs::File>>) {
    if let Ok(mut slot) = lock.lock() {
        if let Some(file) = slot.take() {
            let _ = file.unlock();
        }
    }
}

/// Warn (never refuse) when the data directory that is actually served sits
/// outside the user profile: the agent token and configuration there may be
/// readable by other local users. An explicit `--data-dir` and `SRS_DATA_DIR`
/// are treated the same way, because the check looks at the resolved directory
/// instead of re-reading the environment.
fn warn_if_shared_data_dir(data_dir: &Path) {
    let roots = user_profile_roots();
    if roots.is_empty() {
        // HOME/USERPROFILE/LOCALAPPDATA are all unset: there is nothing to
        // compare against, so stay quiet instead of warning on a guess.
        return;
    }
    if data_dir_is_inside(&roots, data_dir) {
        return;
    }
    eprintln!(
        "srs agent: warning: data directory {} is outside the user profile; other local users may be able to read the agent token there",
        data_dir.display()
    );
}

/// Directories that count as the current user's private area. Values that are
/// not absolute (an MSYS-style `HOME` such as `/c/Users/me`, for example) are
/// ignored instead of producing a bogus prefix match.
fn user_profile_roots() -> Vec<PathBuf> {
    ["HOME", "USERPROFILE", "LOCALAPPDATA"]
        .iter()
        .filter_map(|name| env_value(name))
        .map(PathBuf::from)
        .filter(|root| root.is_absolute())
        .collect()
}

/// True when `data_dir` lies under one of `roots`. A relative `data_dir` is
/// resolved against the working directory first, mirroring how the daemon
/// resolves `--data-dir`.
fn data_dir_is_inside(roots: &[PathBuf], data_dir: &Path) -> bool {
    let absolute = std::path::absolute(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    roots.iter().any(|root| absolute.starts_with(root))
}

async fn serve(
    listener: std::net::TcpListener,
    state: Arc<AppState>,
    token: String,
    repository: Arc<dyn TaskRepository>,
    policy: PolicyContext,
    cancel: CancelRegistry,
    task_tokens: TaskTokenRegistry,
    delegate_reservations: DelegateReservations,
    limits: Limits,
) {
    let listener = match tokio::net::TcpListener::from_std(listener) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("srs agent: could not adopt the listener: {error}");
            return;
        }
    };
    let permits = Arc::new(Semaphore::new(limits.max_connections.max(1)));
    // One connection past the cap is still accepted, but it may only send
    // `task.cancel`. Otherwise a bridge with every slot streaming a task could
    // not stop any of them: the Stop button would be refused by the same limit
    // it exists to relieve.
    let cancel_permits = Arc::new(Semaphore::new(1));
    loop {
        match listener.accept().await {
            Ok((stream, _peer)) => {
                let (permit, cancel_only) = match Arc::clone(&permits).try_acquire_owned() {
                    Ok(permit) => (permit, false),
                    Err(_) => match Arc::clone(&cancel_permits).try_acquire_owned() {
                        Ok(permit) => (permit, true),
                        Err(_) => {
                            // At the cap and the reserved slot is busy: close
                            // the socket instead of queueing it. A peer that
                            // keeps its slot idle is dropped by the
                            // first-request timeout, so this is backpressure,
                            // not a permanent refusal.
                            eprintln!(
                                "srs agent: refusing a connection: {} peers are already connected and the reserved cancel slot is busy",
                                limits.max_connections
                            );
                            drop(stream);
                            continue;
                        }
                    },
                };
                let state = Arc::clone(&state);
                let token = token.clone();
                let repository = Arc::clone(&repository);
                let policy = policy.clone();
                let cancel = Arc::clone(&cancel);
                let task_tokens = Arc::clone(&task_tokens);
                let delegate_reservations = Arc::clone(&delegate_reservations);
                tokio::spawn(async move {
                    // Held for the whole connection; dropping it frees the slot.
                    let _permit = permit;
                    handle_connection(
                        stream,
                        state,
                        token,
                        repository,
                        policy,
                        cancel,
                        task_tokens,
                        delegate_reservations,
                        limits,
                        cancel_only,
                    )
                    .await;
                });
            }
            Err(error) => {
                // A transient accept error must not kill the bridge.
                eprintln!("srs agent: accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

type RequestReader = BufReader<tokio::net::tcp::OwnedReadHalf>;

#[derive(Debug)]
enum LineError {
    /// The line is longer than the configured ceiling.
    TooLong,
    Io(std::io::Error),
}

#[derive(Debug, PartialEq, Eq)]
enum Flow {
    Continue,
    Close,
}

/// Read one newline-terminated line without ever buffering more than `limit`
/// bytes of it. `BufReader::lines()` cannot do this: it grows its `String`
/// until a newline shows up, which is exactly what a hostile peer would avoid
/// sending.
async fn read_request_line(
    reader: &mut RequestReader,
    limit: usize,
) -> Result<Option<String>, LineError> {
    let mut line: Vec<u8> = Vec::new();
    loop {
        let available = match reader.fill_buf().await {
            Ok(buffer) => buffer,
            Err(error) => return Err(LineError::Io(error)),
        };
        if available.is_empty() {
            // EOF. A trailing fragment without a newline is not a request.
            return Ok(None);
        }
        match available.iter().position(|byte| *byte == b'\n') {
            Some(index) => {
                let length = index;
                let consumed = index + 1;
                if line.len() + length > limit {
                    return Err(LineError::TooLong);
                }
                line.extend_from_slice(&available[..length]);
                reader.consume(consumed);
                // Tolerate CRLF so a client that writes "\r\n" is not rejected.
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return match String::from_utf8(line) {
                    Ok(text) => Ok(Some(text)),
                    Err(error) => Err(LineError::Io(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("request line is not UTF-8: {error}"),
                    ))),
                };
            }
            None => {
                let length = available.len();
                if line.len() + length > limit {
                    return Err(LineError::TooLong);
                }
                line.extend_from_slice(available);
                reader.consume(length);
            }
        }
    }
}

async fn handle_connection(
    stream: TcpStream,
    state: Arc<AppState>,
    token: String,
    repository: Arc<dyn TaskRepository>,
    policy: PolicyContext,
    cancel: CancelRegistry,
    task_tokens: TaskTokenRegistry,
    delegate_reservations: DelegateReservations,
    limits: Limits,
    cancel_only: bool,
) {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
    // One writer task per connection serializes events; handlers only push
    // pre-encoded lines, so a slow socket never blocks the SSH work itself.
    let writer = tokio::spawn(async move {
        while let Some(mut line) = rx.recv().await {
            line.push(b'\n');
            if write_half.write_all(&line).await.is_err() {
                break;
            }
            if write_half.flush().await.is_err() {
                break;
            }
        }
        let _ = write_half.shutdown().await;
    });

    send_event(
        &tx,
        Envelope {
            id: String::new(),
            event: Event::Hello {
                protocol: protocol::PROTOCOL_VERSION,
                app: "ssh-remote-studio".into(),
                transport: "tcp".into(),
            },
        },
    );

    let mut failures = 0u32;
    let mut authenticated = false;
    loop {
        // The token must arrive before the connection is authenticated. Until
        // then every read has a deadline, so a peer cannot hold a slot by
        // sending one blank/garbage line and then going idle.
        let read = if authenticated {
            read_request_line(&mut reader, limits.max_request_bytes).await
        } else {
            match tokio::time::timeout(
                limits.first_request_timeout,
                read_request_line(&mut reader, limits.max_request_bytes),
            )
            .await
            {
                Ok(result) => result,
                Err(_) => {
                    send_error(
                        &tx,
                        "",
                        protocol::CODE_TIMEOUT,
                        format!(
                            "Agent authentication did not complete within {} seconds",
                            limits.first_request_timeout.as_secs_f32()
                        ),
                    );
                    break;
                }
            }
        };
        let line = match read {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(LineError::Io(error)) => {
                eprintln!("srs agent: request read failed: {error}");
                break;
            }
            Err(LineError::TooLong) => {
                send_error(
                    &tx,
                    "",
                    protocol::CODE_BAD_REQUEST,
                    format!(
                        "Request line exceeds the {} byte limit",
                        limits.max_request_bytes
                    ),
                );
                break;
            }
        };
        if line.trim().is_empty() {
            if !authenticated {
                failures += 1;
                if failures >= MAX_PARSE_FAILURES {
                    break;
                }
            }
            continue;
        }
        let request: Request = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                failures += 1;
                send_error(
                    &tx,
                    "",
                    protocol::CODE_BAD_REQUEST,
                    format!("Request is not valid JSON: {error}"),
                );
                if failures >= MAX_PARSE_FAILURES {
                    break;
                }
                continue;
            }
        };
        if !token_matches(&request.token, &token) {
            send_error(
                &tx,
                &request.id,
                protocol::CODE_UNAUTHORIZED,
                "Missing or invalid agent token".to_string(),
            );
            // An unauthenticated peer gets exactly one answer and no session.
            break;
        }
        authenticated = true;
        failures = 0;
        if cancel_only && request.method != protocol::METHOD_TASK_CANCEL {
            send_error(
                &tx,
                &request.id,
                protocol::CODE_NOT_READY,
                "The agent is at its connection limit; only task.cancel is accepted until a running task ends"
                    .to_string(),
            );
            break;
        }
        let flow = dispatch(
            &state,
            &repository,
            &policy,
            &cancel,
            &task_tokens,
            &delegate_reservations,
            &tx,
            &mut reader,
            limits,
            request,
        )
        .await;
        if flow == Flow::Close || cancel_only {
            break;
        }
    }

    drop(tx);
    let _ = writer.await;
}

async fn dispatch(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    delegate_reservations: &DelegateReservations,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    reader: &mut RequestReader,
    limits: Limits,
    request: Request,
) -> Flow {
    let id = request.id.clone();
    // The policy is read per request: an edit takes effect on the next call.
    let policy = match context.load() {
        Ok(policy) => policy,
        Err(error) => {
            // A policy file that exists but cannot be used fails closed. The
            // audit entry is written regardless of the (unreadable) audit flag:
            // a broken policy is exactly when a trail matters most.
            context.record(
                &AuditEntry::request(&request.method, &id).denied(policy::REASON_POLICY_ERROR),
            );
            send_error(tx, &id, policy::CODE_POLICY_ERROR, error.message());
            return Flow::Continue;
        }
    };
    // Read-only mode is decided before the parameters are parsed: a write
    // request is refused the same way whether or not its payload is valid.
    if let Err(denial) = policy.check_method(&request.method) {
        let entry = AuditEntry::request(&request.method, &id);
        let entry = match requested_host(&request) {
            Some(host) => entry.with_host(&host),
            None => entry,
        };
        let entry = if matches!(
            request.method.as_str(),
            protocol::METHOD_TASK_CANCEL
                | protocol::METHOD_TASK_RETRY
                | protocol::METHOD_TASK_DELETE
                | protocol::METHOD_TASK_DELEGATE
        ) {
            match requested_task(&request) {
                Some(task) => entry.with_task(&task),
                None => entry,
            }
        } else {
            entry
        };
        audit(context, &policy, &entry.denied(denial.reason()));
        send_denial(tx, &id, &denial);
        return Flow::Continue;
    }
    match request.method.as_str() {
        protocol::METHOD_PING => {
            send_result(tx, &id, serde_json::json!({ "ok": true }));
            Flow::Continue
        }
        protocol::METHOD_HOSTS_LIST => {
            match list_hosts(state) {
                Ok(hosts) => {
                    // The policy also decides what an agent can *see*: a denied
                    // host is not offered, and a non-empty allow list is an
                    // intersection.
                    let visible: Vec<HostSummary> = hosts
                        .into_iter()
                        .filter(|host| policy.allows_host(&host.id, &host.name))
                        .collect();
                    audit(
                        context,
                        &policy,
                        &AuditEntry::request(&request.method, &id).allowed(policy::REASON_LISTED),
                    );
                    send_result(tx, &id, serde_json::json!({ "hosts": visible }))
                }
                Err(message) => send_error(tx, &id, classify(&message), message),
            }
            Flow::Continue
        }
        protocol::METHOD_RUNTIMES_LIST => {
            let params: protocol::RuntimesListParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_runtimes_list(state, context, &policy, tx, &id, params).await;
            Flow::Continue
        }
        protocol::METHOD_RUNTIMES_MODELS => {
            let params: protocol::RuntimesModelsParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_runtimes_models(state, context.data_dir(), tx, &id, params).await;
            Flow::Continue
        }
        protocol::METHOD_SSH_EXEC => {
            let params: ExecParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_exec(state, context, &policy, tx, &id, reader, limits, params).await
        }
        protocol::METHOD_NET_OPEN => {
            let params: NetOpenParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_net_open(state, context, &policy, tx, &id, reader, limits, params).await
        }
        protocol::METHOD_TASK_RUN => {
            let params: TaskRunParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_task(
                state,
                repository,
                context,
                &policy,
                cancel,
                &task_tokens,
                tx,
                &id,
                reader,
                limits,
                params,
            )
            .await;
            Flow::Continue
        }
        protocol::METHOD_AGENT_RUN => {
            let params: AgentRunParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_agent(
                state,
                repository,
                context,
                &policy,
                cancel,
                &task_tokens,
                tx,
                &id,
                DisconnectWait::Connection {
                    reader,
                    limit: limits.max_request_bytes,
                },
                None,
                params,
            )
            .await;
            Flow::Continue
        }
        protocol::METHOD_TASK_DELEGATE => {
            let params: protocol::TaskDelegateParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            run_delegate(
                state,
                repository,
                context,
                &policy,
                cancel,
                &task_tokens,
                &delegate_reservations,
                tx,
                &id,
                params,
            )
            .await;
            Flow::Continue
        }
        protocol::METHOD_TASK_CANCEL => {
            let params: TaskIdParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            // Never parked for approval (`Policy::requires_approval`): the stop
            // runs here, after the same host rules `task.status`/`task.logs`
            // enforce. A record nothing is running is `task_not_running`, and an
            // unknown id keeps the repository's not_found path. A detached task
            // is stopped through its remote runner instead (M2-2b2).
            cancel_task(state, repository, context, &policy, cancel, tx, &id, params).await;
            Flow::Continue
        }
        protocol::METHOD_TASK_DELETE => {
            let params: TaskIdParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            // Local only: `tasks/<id>/` is removed, nothing is dialled, and a
            // detached task's remote directory keeps its own retention policy.
            // The read is one `meta.json`, so it runs on a blocking thread
            // instead of the IPC thread (and a Windows log handle that still
            // cannot be released is reported as a failure, not a silent
            // half-delete).
            let root = context.data_dir().join(TASKS_DIR);
            let task_id = params.id.trim().to_string();
            let scan_id = task_id.clone();
            let deletion =
                tokio::task::spawn_blocking(move || tasks::delete_task_record(&root, &scan_id))
                    .await;
            match deletion {
                Ok(Ok(report)) => {
                    // The audit line names the task and its host and never the
                    // command text (`DeleteReport` carries no command).
                    let entry = AuditEntry::request(&request.method, &id).with_task(&task_id);
                    let entry = match report.host_id.as_deref() {
                        Some(host) => entry.with_host(host),
                        None => entry,
                    };
                    let entry = if report.deleted() {
                        entry.allowed(policy::REASON_TASK_DELETED)
                    } else {
                        // Nothing was stored under that id: the answer is still
                        // `deleted: false`, and the trail says why.
                        entry.denied(policy::REASON_TASK_NOT_FOUND)
                    };
                    audit(context, &policy, &entry);
                    send_result(
                        tx,
                        &id,
                        serde_json::json!({ "id": task_id, "deleted": report.deleted() }),
                    )
                }
                Ok(Err(error)) => {
                    let entry = AuditEntry::request(&request.method, &id)
                        .with_task(&task_id)
                        .denied(delete_reason(&error));
                    audit(context, &policy, &entry);
                    send_error(tx, &id, error.code(), error.message());
                }
                Err(error) => {
                    // A panicking or cancelled blocking task: the delete did not
                    // happen, so it is reported instead of answered as `false`.
                    send_error(
                        tx,
                        &id,
                        protocol::CODE_INTERNAL,
                        format!("Could not delete the task record: {error}"),
                    );
                }
            }
            Flow::Continue
        }
        protocol::METHOD_TASK_RETRY => {
            let params: TaskIdParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            retry_task(
                state,
                repository,
                context,
                &policy,
                cancel,
                &task_tokens,
                tx,
                &id,
                reader,
                limits,
                params,
            )
            .await;
            Flow::Continue
        }
        protocol::METHOD_TASK_LIST => {
            let params: TaskListParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            // Validated before the scan, so a bad limit or a misspelled status
            // is a `validation` error instead of a plausible-looking empty list.
            let validated = (|| {
                let limit = match params.limit {
                    Some(limit) => tasks::validate_list_limit(limit)?,
                    None => tasks::TASK_LIST_DEFAULT_LIMIT,
                };
                let host = params
                    .host
                    .as_deref()
                    .map(str::trim)
                    .filter(|host| !host.is_empty())
                    .map(str::to_string);
                let status = params
                    .status
                    .as_deref()
                    .map(str::trim)
                    .filter(|status| !status.is_empty())
                    .map(str::to_string);
                if let Some(status) = status.as_deref() {
                    tasks::validate_list_status(status)?;
                }
                Ok::<_, String>((limit, host, status))
            })();
            match validated {
                Ok((limit, host, status)) => {
                    // Read-only: the records are scanned directly, so nothing is
                    // rewritten (a running task stays running) and no profile is
                    // resolved. The host filter is literal text matching, and
                    // the policy's host rules drop a refused record before the
                    // cap, so a denied host cannot push an allowed record out of
                    // the window. The scan reads up to
                    // `tasks::MAX_LIST_LIMIT` `meta.json` files, so it runs on a
                    // blocking thread instead of the IPC thread.
                    let root = context.data_dir().join(TASKS_DIR);
                    let list_policy = policy.clone();
                    let scan_host = host.clone();
                    let scan = tokio::task::spawn_blocking(move || {
                        tasks::list_task_records_filtered(
                            &root,
                            limit,
                            scan_host.as_deref(),
                            status.as_deref(),
                            |record| {
                                list_policy
                                    .check_task_host(&record.host_id, &record.host)
                                    .is_ok()
                            },
                        )
                    })
                    .await;
                    match scan {
                        Ok(Ok(records)) => {
                            let entry = AuditEntry::request(&request.method, &id);
                            let entry = match host.as_deref() {
                                Some(host) => entry.with_host(host),
                                None => entry,
                            };
                            audit(context, &policy, &entry.allowed(policy::REASON_LISTED));
                            send_result(tx, &id, serde_json::json!({ "tasks": records }))
                        }
                        Ok(Err(message)) => send_error(tx, &id, classify(&message), message),
                        Err(error) => send_error(
                            tx,
                            &id,
                            protocol::CODE_INTERNAL,
                            format!("Could not list tasks: the scan task failed: {error}"),
                        ),
                    }
                }
                Err(message) => send_error(tx, &id, protocol::CODE_VALIDATION, message),
            }
            Flow::Continue
        }
        protocol::METHOD_TASK_STATUS => {
            let params: TaskIdParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            match repository.get(params.id.trim()) {
                Ok(record) => {
                    // A task id is not a policy bypass: the record names the
                    // host it ran on, so the host rules decide whether its
                    // status is readable at all.
                    let entry =
                        AuditEntry::request(&request.method, &id).with_host(&record.host_id);
                    if let Err(denial) = policy.check_task_host(&record.host_id, &record.host) {
                        audit(context, &policy, &entry.denied(denial.reason()));
                        send_denial(tx, &id, &denial);
                    } else {
                        audit(context, &policy, &entry.allowed(policy::REASON_ALLOWED));
                        // A running detached task is reconciled with its remote
                        // runner before the record is reported (M2-2b2); every
                        // other record is answered as stored, without SSH.
                        let record = if record.detached && record.status == "running" {
                            match reconcile_detached(state, repository, &record).await {
                                Ok(record) => record,
                                Err(message) => {
                                    send_error(tx, &id, classify(&message), message);
                                    return Flow::Continue;
                                }
                            }
                        } else {
                            record
                        };
                        send_result(tx, &id, serde_json::json!(record));
                    }
                }
                Err(message) => send_error(tx, &id, classify(&message), message),
            }
            Flow::Continue
        }
        protocol::METHOD_TASK_LOGS => {
            let params: TaskLogsParams = match parse_params(&request, tx, &id) {
                Some(params) => params,
                None => return Flow::Continue,
            };
            match repository.get(params.id.trim()) {
                Ok(record) => {
                    // The log can name the remote host and its files, so it is
                    // gated exactly like the status record.
                    let entry =
                        AuditEntry::request(&request.method, &id).with_host(&record.host_id);
                    if let Err(denial) = policy.check_task_host(&record.host_id, &record.host) {
                        audit(context, &policy, &entry.denied(denial.reason()));
                        send_denial(tx, &id, &denial);
                    } else {
                        audit(context, &policy, &entry.allowed(policy::REASON_ALLOWED));
                        if record.detached {
                            // A detached runner is not owned by this process, so
                            // its log is followed by polling the remote file
                            // instead of reading a channel (M2-2c).
                            if params.follow {
                                stream_task_logs_detached_follow(
                                    state,
                                    repository,
                                    tx,
                                    &id,
                                    &record,
                                    reader,
                                    limits.max_request_bytes,
                                )
                                .await;
                            } else {
                                stream_task_logs_detached(state, repository, tx, &id, &record).await;
                            }
                        } else if params.follow {
                            // The one-shot snapshot is what every existing
                            // caller gets; `follow` keeps the stream open.
                            stream_task_logs_follow(
                                repository,
                                tx,
                                &id,
                                &record,
                                reader,
                                limits.max_request_bytes,
                            )
                            .await;
                        } else {
                            stream_task_logs_record(tx, &id, &record).await;
                        }
                    }
                }
                Err(message) => send_error(tx, &id, classify(&message), message),
            }
            Flow::Continue
        }
        other => {
            send_error(
                tx,
                &id,
                protocol::CODE_INVALID_METHOD,
                format!("Unknown method: {other}"),
            );
            Flow::Continue
        }
    }
}

/// The audit `reason` of a refused `task.delete`. The code already tells the
/// caller what happened; the trail keeps the same vocabulary, so a delete that
/// was refused and one that found nothing are distinguishable after the fact.
fn delete_reason(error: &tasks::DeleteError) -> &'static str {
    match error {
        tasks::DeleteError::InvalidId(_) => policy::REASON_INVALID_TASK_ID,
        tasks::DeleteError::Running(_) => policy::REASON_TASK_NOT_DELETABLE,
        tasks::DeleteError::Failed(_) => policy::REASON_DELETE_FAILED,
    }
}

/// Append `entry` when the policy enables auditing. A disabled audit flag
/// suppresses the line; the decision itself is unaffected.
fn audit(context: &PolicyContext, policy: &Policy, entry: &AuditEntry) {
    if policy.audit_enabled() {
        context.record(entry);
    }
}

fn send_denial(tx: &mpsc::UnboundedSender<Vec<u8>>, id: &str, denial: &policy::Denial) {
    send_error(tx, id, denial.code(), denial.message().to_string());
}

// ------------------------------------------------------- task cancellation (M1b-6)
//
// A task is a persistent job, so its own viewer's disconnect must never stop it
// (see `run_task_stream`). Stopping is therefore an explicit `task.cancel`,
// which may arrive on another connection, from another process (`srs`,
// `srs-mcp`, the app). The bridge keeps the running tasks of this process in a
// registry keyed by task id; the entry is the oneshot sender the task stream's
// cancel future awaits.

/// The tasks this `serve` is still streaming, by task id.
type CancelRegistry = Arc<StdMutex<HashMap<String, oneshot::Sender<()>>>>;

/// Removes a task from [`CancelRegistry`] when the stream ends, whichever path
/// it takes (log open failure, SSH error, rejected command, normal end). The
/// registry therefore only ever names tasks that can still be stopped.
struct CancelRegistration {
    registry: CancelRegistry,
    id: String,
}

impl CancelRegistration {
    /// Create the entry for `id` and return the future's receiver. Callers
    /// register after the record exists and before the first `task` event, so a
    /// cancel can never name an id nobody has seen yet.
    fn register(registry: &CancelRegistry, id: &str) -> (Self, oneshot::Receiver<()>) {
        let (sender, receiver) = oneshot::channel();
        registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id.to_string(), sender);
        (
            Self {
                registry: Arc::clone(registry),
                id: id.to_string(),
            },
            receiver,
        )
    }
}

impl Drop for CancelRegistration {
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.id);
    }
}

/// Ask the task still running under `id` to stop. Removing the sender is what
/// makes the first request succeed and every later one `task_not_running`: the
/// entry exists only while the task can still be stopped. A send that finds the
/// receiver gone (the stream just ended) is reported as "not running", because
/// nothing will observe the signal.
fn cancel_active_task(registry: &CancelRegistry, id: &str) -> bool {
    let sender = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(id);
    sender
        .map(|sender| sender.send(()).is_ok())
        .unwrap_or(false)
}

/// Per-task caller tokens of the local tasks this `serve` is streaming, by
/// task id. A `task.delegate` request must present the token of the task it
/// claims to be, so a delegated member (which only knows its own token, and
/// can read its parent's id from its record or environment) cannot delegate
/// with its parent's identity and privileges. The registry is in memory only:
/// a token is generated when a local task starts, handed to that task's own
/// process environment (`SRS_TASK_TOKEN`) and removed when its stream ends.
type TaskTokenRegistry = Arc<StdMutex<HashMap<String, String>>>;

/// Removes a task's caller token when the stream ends, whichever path it takes
/// (log open failure, spawn failure, normal end), mirroring
/// [`CancelRegistration`].
struct TaskTokenRegistration {
    registry: TaskTokenRegistry,
    task_id: String,
}

impl TaskTokenRegistration {
    fn register(registry: &TaskTokenRegistry, task_id: &str, token: &str) -> Self {
        registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(task_id.to_string(), token.to_string());
        Self {
            registry: Arc::clone(registry),
            task_id: task_id.to_string(),
        }
    }
}

impl Drop for TaskTokenRegistration {
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.task_id);
    }
}

/// Resolve a presented caller token to the running task it was issued for.
/// Every stored token is compared in constant time ([`token_matches`]), and
/// only tasks still streaming in this bridge have an entry.
fn resolve_task_token(registry: &TaskTokenRegistry, presented: &str) -> Option<String> {
    if presented.is_empty() {
        return None;
    }
    let tokens = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    tokens
        .iter()
        .find(|(_, token)| token_matches(presented, token))
        .map(|(task_id, _)| task_id.clone())
}

/// Parent task ids with a `task.delegate` request currently in flight. The
/// serial check, the child count check and the reservation insert happen in
/// one critical section, so two concurrent requests for the same leader cannot
/// both pass before any child record exists.
type DelegateReservations = Arc<StdMutex<HashSet<String>>>;

/// Releases a parent's in-flight delegation reservation on every exit path.
struct DelegateReservation {
    registry: DelegateReservations,
    parent_id: String,
}

impl DelegateReservation {
    /// Reserve `parent_id` for one in-flight `task.delegate`; `None` means
    /// another request already holds the reservation.
    fn reserve(registry: &DelegateReservations, parent_id: &str) -> Option<Self> {
        let inserted = registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(parent_id.to_string());
        inserted.then(|| Self {
            registry: Arc::clone(registry),
            parent_id: parent_id.to_string(),
        })
    }
}

impl Drop for DelegateReservation {
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.parent_id);
    }
}

/// Clamp a delegated child's timeout against the parent's remaining wall-clock
/// time. `Err(())` means the parent's deadline has already passed, so no child
/// may start any more.
fn delegated_timeout_against_parent(
    parent: &protocol::TaskRecord,
    requested: Option<u64>,
    now: u64,
) -> Result<Option<u64>, ()> {
    match parent.timeout_sec {
        Some(parent_timeout) if parent_timeout > 0 => {
            let deadline = parent
                .started_at
                .saturating_add(parent_timeout.saturating_mul(1000));
            if now >= deadline {
                return Err(());
            }
            let remaining_sec = (deadline - now).div_ceil(1000).max(1);
            Ok(match requested {
                None | Some(0) => Some(remaining_sec),
                Some(requested) => Some(requested.min(remaining_sec)),
            })
        }
        _ => Ok(requested),
    }
}

/// The task stream's stop signal. Only an explicit send resolves it: when the
/// bridge drops the sender (process shutdown), the receiver fails with
/// `RecvError`, and that must not read as "the user cancelled" — it must leave
/// the task exactly as a viewer disconnect does, i.e. running.
async fn task_cancel_signal(receiver: oneshot::Receiver<()>) {
    match receiver.await {
        Ok(()) => {}
        Err(_) => std::future::pending::<()>().await,
    }
}

/// `task.cancel`. Answers as soon as the stop is handed to the running stream;
/// the stream itself closes the SSH channel and closes its record later.
///
/// A detached task (M2-2b2) has no stream in this process: the stop is the
/// `cancel` file its runner polls, and the record stays `running` until a later
/// reconcile reads the runner's own `cancelled` state. It is never registered
/// in [`CancelRegistry`], so the local path below never owns it.
async fn cancel_task(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    params: TaskIdParams,
) {
    let task_id = params.id.trim().to_string();
    match repository.get(&task_id) {
        Ok(record) => {
            // A task id is not a policy bypass: stopping a task on a host the
            // policy refuses is refused like reading its status would be.
            let entry = AuditEntry::request(protocol::METHOD_TASK_CANCEL, id)
                .with_host(&record.host_id)
                .with_task(&record.id);
            if let Err(denial) = policy.check_task_host(&record.host_id, &record.host) {
                audit(context, policy, &entry.denied(denial.reason()));
                send_denial(tx, id, &denial);
                return;
            }
            if record.detached {
                cancel_detached_task(state, repository, context, policy, tx, id, &entry, &record)
                    .await;
                return;
            }
            // Cancel cascade: stopping a leader also stops every running
            // delegated descendant (by `parent_task_id` chain), even when the
            // parent itself is no longer streaming here. Detached records are
            // excluded: their work belongs to a remote runner.
            let tasks_root = context.data_dir().join(TASKS_DIR);
            let scan_root = record.id.clone();
            let descendants = tokio::task::spawn_blocking(move || {
                tasks::list_descendant_task_records(&tasks_root, &scan_root)
            })
            .await;
            if let Ok(Ok(descendants)) = descendants {
                for child in descendants {
                    if child.status == "running" && !child.detached {
                        // A detached descendant is not owned by this registry
                        // and is left to its remote runner.
                        let _ = cancel_active_task(cancel, &child.id);
                    }
                }
            }
            if !cancel_active_task(cancel, &record.id) {
                // A record left `running` by a bridge that is gone, or one that
                // already finished, is not running here: there is no channel to
                // close.
                refuse_not_running(context, policy, tx, id, &entry, &record.id);
                return;
            }
            audit(
                context,
                policy,
                &entry.allowed(policy::REASON_CANCEL_REQUESTED),
            );
            send_result(
                tx,
                id,
                serde_json::json!({ "id": record.id, "status": "cancel_requested" }),
            );
        }
        Err(message) => send_error(tx, id, classify(&message), message),
    }
}

/// `task.cancel` for a detached task: read the runner's own verdict first, and
/// only write the runner's `cancel` file while the run is still open.
///
/// The reconcile before the request is what keeps a cancel from being written
/// into a run that already ended: a record that is `succeeded`/`failed`/
/// `timeout`/`cancelled` remotely answers `task_not_running` exactly like a
/// local record this process does not own, and a runner that is gone without a
/// verdict is closed as `interrupted` instead of being cancelled after the fact.
/// A reconcile that cannot be made is an error — answering `cancel_requested`
/// without reaching the runner would claim a stop that never happened.
///
/// The answer is the same `cancel_requested` the local path sends, but the
/// record is *not* rewritten from the request: the runner decides the end, and a
/// later reconcile reads its `cancelled` state.
#[allow(clippy::too_many_arguments)]
async fn cancel_detached_task(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    entry: &AuditEntry,
    record: &protocol::TaskRecord,
) {
    if record.status != "running" || record.remote_dir.is_none() {
        refuse_not_running(context, policy, tx, id, entry, &record.id);
        return;
    }
    if let Err(message) = ensure_connected(state, &record.host_id).await {
        audit(
            context,
            policy,
            &AuditEntry::completion(entry).with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return;
    }
    let record = match reconcile_detached(state, repository, record).await {
        Ok(record) => record,
        Err(message) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(entry).with_reason(classify(&message)),
            );
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    if record.status != "running" {
        // The runner already ended (or its pid is gone): there is nothing left
        // to stop, and the answer is the one a finished task always gets.
        refuse_not_running(context, policy, tx, id, entry, &record.id);
        return;
    }
    match detached::request_cancel(state, &record.host_id, &record).await {
        Ok(_) => {
            audit(
                context,
                policy,
                &entry.clone().allowed(policy::REASON_CANCEL_REQUESTED),
            );
            send_result(
                tx,
                id,
                serde_json::json!({ "id": record.id, "status": "cancel_requested" }),
            );
        }
        Err(message) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(entry).with_reason(classify(&message)),
            );
            send_error(tx, id, classify(&message), message);
        }
    }
}

/// The shared "nothing here can be stopped" answer of `task.cancel`.
fn refuse_not_running(
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    entry: &AuditEntry,
    task_id: &str,
) {
    audit(
        context,
        policy,
        &entry.clone().denied(policy::REASON_TASK_NOT_RUNNING),
    );
    send_error(
        tx,
        id,
        protocol::CODE_TASK_NOT_RUNNING,
        format!(
            "Task {task_id} is not running in this agent bridge; only an actively running task can be cancelled"
        ),
    );
}

/// Remove every approval file a previous host left behind (M1b-4a).
///
/// Runs once per start, after the instance lock is held, so a live host's queue
/// is never touched. There is no live waiter at that point — the process that
/// created the pending file is gone — so *all* pending requests and decisions
/// are removed, not only old ones: a request kept "because it is still young"
/// would appear in the Approvals panel with nobody able to execute it.
///
/// Each removed request gets one `approval_abandoned` audit line. When a
/// decision was already written, the line carries its allow/deny and the
/// self-reported `decidedBy`; it is still not executed, and it is not recorded
/// as a denial or an expiry because nobody decided while the request was live.
///
/// Cleanup failures are logged and otherwise ignored: a leftover file that
/// cannot be deleted must not keep the bridge from starting.
fn cleanup_abandoned_approvals(context: &PolicyContext) {
    let policy = context.load();
    let report = approvals::Queue::new(context.data_dir()).cleanup();
    if !report.removed_any() {
        return;
    }
    // A policy that cannot be read is exactly when a trail matters most, so the
    // cleanup lines are written unless a readable policy turned auditing off.
    let audit_enabled = policy.as_ref().map(Policy::audit_enabled).unwrap_or(true);
    if audit_enabled {
        for item in &report.abandoned {
            let entry = match &item.pending {
                Some(pending) => {
                    let entry = AuditEntry::request(&pending.method, &pending.request_id)
                        .with_host(&pending.host_id)
                        .with_approval(&pending.id)
                        .with_phase("approval")
                        .with_reason(policy::REASON_APPROVAL_ABANDONED);
                    match pending.command.as_deref() {
                        Some(command) => entry.with_command(command),
                        None => entry,
                    }
                }
                // A decision whose pending file was already gone: the method is
                // unknown, but the leftover still belongs in the trail.
                None => AuditEntry::request("unknown", "")
                    .with_approval(&item.id)
                    .with_phase("approval")
                    .with_reason(policy::REASON_APPROVAL_ABANDONED),
            };
            let entry = match &item.decision {
                Some(decision) => entry
                    .with_decision(if decision.allow { "allow" } else { "deny" })
                    // Self-reported in the decision file; never verified.
                    .with_decided_by(decision.decided_by.as_deref()),
                // No answer was ever written: the request was abandoned while
                // still pending, which is not a denial the user made.
                None => entry.with_decision("pending"),
            };
            context.record(&entry);
        }
    }
    let mut summary = format!(
        "srs agent: removed {} abandoned approval request(s), {} leftover decision file(s) and {} unreadable pending file(s) from {}",
        report
            .abandoned
            .iter()
            .filter(|item| item.pending.is_some())
            .count(),
        report.decisions,
        report.unreadable_pending,
        context
            .data_dir()
            .join(AGENT_DIR)
            .join(approvals::APPROVALS_DIR)
            .display()
    );
    if report.failed > 0 {
        summary.push_str(&format!(
            " ({} file(s) could not be removed; see the lines above)",
            report.failed
        ));
    }
    eprintln!("{summary}");
}

/// How a `mode: "ask"` gate ended for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Approval {
    /// Not required, or a human allowed it: the caller may run.
    Approved,
    /// Denied or timed out; the client was answered here.
    Refused,
    /// The requesting client disconnected while the request was parked. The
    /// wait was cancelled, the files are gone and nothing may run.
    ClientGone,
}

/// The host an approval names, and which gate decides whether it is needed.
///
/// A saved host uses the global `mode`; the synthetic local host uses the
/// stricter of `mode` and `localMode`, so a local run is parked for a person
/// even when the global mode alone would not ask.
struct ApprovalTarget<'a> {
    id: &'a str,
    name: &'a str,
    local: bool,
}

impl<'a> ApprovalTarget<'a> {
    fn remote(profile: &'a ConnectionProfile) -> Self {
        Self {
            id: &profile.id,
            name: &profile.name,
            local: false,
        }
    }

    fn local(id: &'a str, name: &'a str) -> Self {
        Self {
            id,
            name,
            local: true,
        }
    }

    fn needs_approval(&self, policy: &Policy, method: &str) -> bool {
        if self.local {
            policy.local_requires_approval(method)
        } else {
            policy.requires_approval(method)
        }
    }
}

/// `mode: "ask"`: park one request and wait for a human (M1b-4a).
///
/// Returns [`Approval::Approved`] when the command may run. A denial or timeout
/// answers the client and records the audit line here, so the caller only has
/// to stop. `cancel` (the request stream's EOF detector) ends the wait when the
/// client that asked goes away: the pending and decision files are removed and
/// an `approval_cancelled` line is written, because there is nobody left to
/// execute the request for and nobody left to act on a late answer.
///
/// The static host/command/network rules must already have passed: a statically
/// denied request never reaches the queue, so "ask" cannot turn a rule the user
/// wrote into a prompt that a hurried click overrides. `display` is optional
/// human-readable admission text (`agent.run` passes the agent, host, a bounded
/// prompt preview, then cwd/model/sandbox), stored next to the command in the pending
/// file so the decider can see what the command template alone would hide.
#[allow(clippy::too_many_arguments)]
async fn request_approval<F>(
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    entry: &AuditEntry,
    target: ApprovalTarget<'_>,
    command: Option<&str>,
    cwd: Option<&str>,
    dest: Option<&str>,
    ttl_sec: Option<u64>,
    display: Option<&str>,
    cancel: F,
) -> Approval
where
    F: std::future::Future<Output = ()>,
{
    if !target.needs_approval(policy, &entry.method) {
        return Approval::Approved;
    }
    let timeout_sec = policy.approval_timeout_sec();
    let queue = approvals::Queue::new(context.data_dir());
    let pending = match queue.create(approvals::PendingDraft {
        method: entry.method.clone(),
        request_id: entry.id.clone(),
        host_id: target.id.to_string(),
        host: target.name.to_string(),
        command: command.map(str::to_string),
        cwd: cwd.map(str::to_string),
        dest: dest.map(str::to_string),
        ttl_sec,
        display: display.map(str::to_string),
    }) {
        Ok(pending) => pending,
        Err(message) => {
            // Without a pending file nobody can approve: fail closed, like an
            // unusable policy file.
            audit(
                context,
                policy,
                &entry.clone().denied(policy::REASON_POLICY_ERROR),
            );
            send_error(
                tx,
                &entry.id,
                protocol::CODE_INTERNAL,
                format!("Could not record the approval request: {message}"),
            );
            return Approval::Refused;
        }
    };
    audit(
        context,
        policy,
        &entry
            .clone()
            .with_ttl(ttl_sec)
            .with_approval(&pending.id)
            .with_phase("approval")
            .with_decision("pending")
            .with_reason(policy::REASON_APPROVAL_REQUESTED),
    );
    // The requester is told that a person has to act. It deliberately names
    // neither the approval id nor a command to answer it: the decision file is
    // writable by the same user, so pointing the agent at it would only invite
    // self-approval, and "ask" never claimed to prevent that.
    send_event(
        tx,
        Envelope {
            id: entry.id.clone(),
            event: Event::Notice {
                message: "Approval required; a human must approve this request in the app's Approvals panel"
                    .to_string(),
            },
        },
    );
    let outcome = tokio::select! {
        outcome = queue.wait(&pending.id, Duration::from_secs(timeout_sec)) => outcome,
        _ = cancel => {
            // The client that asked is gone. Remove both files so the panel
            // does not offer a request nobody can execute, and record why:
            // this is not a deny and not an expiry.
            queue.remove(&pending.id);
            audit(
                context,
                policy,
                &entry
                    .clone()
                    .with_ttl(ttl_sec)
                    .with_approval(&pending.id)
                    .with_phase("approval")
                    .with_decision("pending")
                    .with_reason(policy::REASON_APPROVAL_CANCELLED),
            );
            return Approval::ClientGone;
        }
    };
    let approval = match outcome {
        approvals::Outcome::Allowed(decision) => {
            audit(
                context,
                policy,
                &entry
                    .clone()
                    .with_ttl(ttl_sec)
                    .with_approval(&pending.id)
                    .with_phase("approval")
                    // Self-reported by whoever wrote the decision file.
                    .with_decided_by(decision.decided_by.as_deref())
                    .allowed(policy::REASON_APPROVAL_GRANTED),
            );
            Approval::Approved
        }
        approvals::Outcome::Denied(decision) => {
            audit(
                context,
                policy,
                &entry
                    .clone()
                    .with_ttl(ttl_sec)
                    .with_approval(&pending.id)
                    .with_phase("approval")
                    .with_decided_by(decision.decided_by.as_deref())
                    .denied(policy::REASON_APPROVAL_DENIED),
            );
            let mut message = format!(
                "Approval {} denied {} on {}; nothing was run",
                pending.id, entry.method, target.name
            );
            if let Some(by) = decision
                .decided_by
                .as_deref()
                .map(str::trim)
                .filter(|label| !label.is_empty())
            {
                message.push_str(&format!(" (decided by {by})"));
            }
            if let Some(reason) = decision.reason.as_deref().and_then(approval_reason_text) {
                message.push_str(&format!(": {reason}"));
            }
            send_denial(
                tx,
                &entry.id,
                &policy::Denial::new(
                    policy::CODE_POLICY_DENIED,
                    policy::REASON_APPROVAL_DENIED,
                    message,
                ),
            );
            Approval::Refused
        }
        approvals::Outcome::Timeout => {
            audit(
                context,
                policy,
                &entry
                    .clone()
                    .with_ttl(ttl_sec)
                    .with_approval(&pending.id)
                    .with_phase("approval")
                    .denied(policy::REASON_APPROVAL_TIMEOUT),
            );
            send_denial(
                tx,
                &entry.id,
                &policy::Denial::new(
                    policy::CODE_APPROVAL_TIMEOUT,
                    policy::REASON_APPROVAL_TIMEOUT,
                    // No hint at how to answer: a requester that can write the
                    // decision file itself is not the audience of "ask".
                    format!(
                        "Approval {} was not decided within {}s, so {} on {} was not run",
                        pending.id, timeout_sec, entry.method, target.name
                    ),
                ),
            );
            Approval::Refused
        }
    };
    // The bridge owns the lifecycle: the files go as soon as a decision was
    // observed (or time ran out), so `srs approvals list` only shows live work.
    queue.remove(&pending.id);
    approval
}

/// A denial reason written by the user is quoted into the client's error, so it
/// is trimmed, stripped of control characters and bounded. Empty means "no
/// reason was given".
fn approval_reason_text(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(200)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

/// The raw `host` parameter, for audit lines written before the profile is
/// resolved (read-only refusals, invalid payloads).
fn requested_host(request: &Request) -> Option<String> {
    request
        .params
        .get("host")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_string)
}

/// The raw task id parameter of `task.cancel`/`task.retry`/`task.delete` (or
/// the parent task id of `task.delegate`), for the pre-parse read-only denial.
/// A denied stop or retry still names the task it was about, even though the
/// request is refused before its payload is deserialized.
fn requested_task(request: &Request) -> Option<String> {
    let key = if request.method == protocol::METHOD_TASK_DELEGATE {
        "parentTaskId"
    } else {
        "id"
    };
    request
        .params
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|task| !task.is_empty())
        .map(str::to_string)
}

/// Apply the host and command rules of an admitted write request. Returns false
/// after recording the denial and answering the client, so the caller only has
/// to stop. The audit line is completed here, next to the decision, so a denial
/// and the reason it was recorded with cannot drift apart.
fn check_host_and_command(
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    entry: &AuditEntry,
    profile: &ConnectionProfile,
    command: &str,
) -> bool {
    if let Err(denial) = policy.check_host(&profile.id, &profile.name) {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, &entry.id, &denial);
        return false;
    }
    if let Err(denial) = policy.check_command(command) {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, &entry.id, &denial);
        return false;
    }
    true
}

/// Answer for any request that names `local` while `settings.localHost` is off.
///
/// The synthetic host has no saved profile and no credential, so the user's own
/// switch is the only way to reach this machine: with it off the host does not
/// exist for a bridged caller, exactly like an unknown saved host. The message
/// names neither the saved hosts nor the switch's storage location.
const LOCAL_HOST_UNAVAILABLE: &str =
    "Host `local` is not available on this machine; enable the local host in Settings";

/// Whether the synthetic local host may be used for this request.
///
/// Answers `not_found` while the switch is off and `internal` when the store
/// cannot be read, so the caller only has to return.
fn local_host_enabled(state: &AppState, tx: &mpsc::UnboundedSender<Vec<u8>>, id: &str) -> bool {
    match local::enabled(state) {
        Ok(true) => true,
        Ok(false) => {
            send_error(
                tx,
                id,
                protocol::CODE_NOT_FOUND,
                LOCAL_HOST_UNAVAILABLE.to_string(),
            );
            false
        }
        Err(message) => {
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            false
        }
    }
}

/// The static gates a local dispatch passes before a human is asked: the host
/// rules, the command rules and then the `localMode` gate.
///
/// The order matters. A rule the user wrote is reported as that rule, and the
/// mode is only consulted for a request the rules already accepted, so a denied
/// command never looks like a mode decision. The same three checks run for a
/// saved host ([`check_host_and_command`], [`Policy::check_local_method`]).
/// Returns false when the refusal has been audited and answered.
fn check_local_gates(
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    entry: &AuditEntry,
    name: &str,
    command: &str,
) -> bool {
    let outcome = policy
        .check_host(runtime_registry::LOCAL_HOST_ID, name)
        .and_then(|()| policy.check_command(command))
        .and_then(|()| policy.check_local_method(&entry.method));
    match outcome {
        Ok(()) => true,
        Err(denial) => {
            audit(context, policy, &entry.clone().denied(denial.reason()));
            send_denial(tx, &entry.id, &denial);
            false
        }
    }
}

fn parse_params<T: serde::de::DeserializeOwned>(
    request: &Request,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
) -> Option<T> {
    match serde_json::from_value(request.params.clone()) {
        Ok(params) => Some(params),
        Err(error) => {
            send_error(
                tx,
                id,
                protocol::CODE_VALIDATION,
                format!("Invalid parameters for {}: {error}", request.method),
            );
            None
        }
    }
}

/// `srs hosts list`: saved hosts without any credential material, plus the
/// synthetic local host once the user enabled it (`settings.localHost`).
///
/// The local host is appended, never inserted by name: a saved connection whose
/// name reads "local" keeps its own id and stays a separate row, and the
/// synthetic id is reserved for this machine. A policy with a host allow list
/// filters it like any other host, so hiding it there keeps it out of the list.
fn list_hosts(state: &AppState) -> Result<Vec<HostSummary>, String> {
    let store = commands::store(state)?;
    let profiles = store.list_connections()?;
    let mut hosts: Vec<HostSummary> = profiles.iter().map(summarize).collect();
    if local::enabled(state)? {
        let name = local::display_name(state);
        hosts.push(local::host_summary(&name));
    }
    Ok(hosts)
}

fn summarize(profile: &ConnectionProfile) -> HostSummary {
    HostSummary {
        id: profile.id.clone(),
        name: profile.name.clone(),
        host: profile.host.clone(),
        port: profile.port,
        username: profile.username.clone(),
        auth_type: profile.auth_type.clone(),
        host_key_policy: profile.host_key_policy.clone(),
        has_password: profile.has_password,
        has_passphrase: profile.has_passphrase,
        has_private_key: profile.has_private_key,
        jump_hops: profile.jump.len(),
    }
}

/// Resolve `--host <id|name>` against the saved profiles. An exact id wins, a
/// unique name (case-insensitive) is accepted, and anything ambiguous is an
/// error that names the needle instead of guessing.
///
/// The error deliberately does **not** list the saved hosts or the candidate
/// ids: a policy that hides hosts must not have them leaked by a failed
/// lookup. `hosts.list` is the policy-filtered way to see what is reachable.
fn resolve_profile(store: &Store, needle: &str) -> Result<ConnectionProfile, String> {
    let needle = needle.trim();
    if needle.is_empty() {
        return Err("Host must not be empty".into());
    }
    let profiles = store.list_connections()?;
    if let Some(profile) = profiles.iter().find(|profile| profile.id == needle) {
        return Ok(profile.clone());
    }
    let matches = profiles
        .iter()
        .filter(|profile| profile.name.eq_ignore_ascii_case(needle))
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Err(format!(
            "Host not found: {needle} (use hosts.list to see the hosts this policy allows)"
        )),
        [profile] => Ok((*profile).clone()),
        _ => Err(format!(
            "Host name is ambiguous: {needle} matches several saved hosts (use hosts.list to see the hosts this policy allows)"
        )),
    }
}

/// Reuse a live session, otherwise dial it with the saved credentials.
///
/// `session_connect_transient` is idempotent and also tears down a session
/// whose transport already closed, which is exactly the reuse contract the
/// bridge needs. It deliberately does not persist the host in `activeSessions`:
/// an agent command must not make the next app start reconnect (or restore
/// forwards for) a host the user never opened. The profile's saved forwards are
/// *not* restored here either: an agent command must not start listeners the
/// user did not ask for.
async fn ensure_connected(state: &AppState, connection_id: &str) -> Result<(), String> {
    commands::session_connect_transient(
        state,
        ConnectRequest {
            connection_id: connection_id.to_string(),
            ..Default::default()
        },
    )
    .await
    .map(|_| ())
}

/// Resolves when the peer stops sending, i.e. when the CLI process exited.
/// `ssh exec` cancels its remote command on it, every `mode: "ask"` wait is
/// cancelled by it (a vanished client must not leave a pending request behind),
/// and `task run` never lets it cancel the running task — only its approval
/// wait.
///
/// Any *extra* well-formed request on the connection is ignored: the CLI sends
/// exactly one request per connection, so it can only be stray traffic.
async fn wait_for_disconnect(reader: &mut RequestReader, limit: usize) {
    loop {
        match read_request_line(reader, limit).await {
            // Any well-formed line (including a blank one) is stray traffic;
            // only EOF/error means the peer is gone.
            Ok(Some(_)) => continue,
            _ => return,
        }
    }
}

async fn run_exec(
    state: &Arc<AppState>,
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    params: ExecParams,
) -> Flow {
    if params.command.trim().is_empty() {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "Command must not be empty".into(),
        );
        return Flow::Continue;
    }
    let profile = match resolve_host(state, &params.host, tx, id) {
        Some(profile) => profile,
        None => return Flow::Continue,
    };
    let entry = AuditEntry::request(protocol::METHOD_SSH_EXEC, id)
        .with_host(&profile.id)
        .with_command(&params.command);
    if !check_host_and_command(context, policy, tx, &entry, &profile, &params.command) {
        return Flow::Continue;
    }
    // `mode: "ask"` parks the request after the static rules passed; only an
    // allow (or a non-ask mode) gets here. EOF on the request stream cancels
    // the *wait*: the client that asked is gone, so there is nobody to answer
    // for and nothing left to run the command for.
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::remote(&profile),
        Some(&params.command),
        None,
        None,
        None,
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    match approval {
        Approval::Approved => {}
        Approval::Refused => return Flow::Continue,
        Approval::ClientGone => return Flow::Close,
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        // The admission said allow; the trail still has to say how it ended, or
        // an "allowed" line would read as a successful command.
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return Flow::Continue;
    }
    // The cancel future is the disconnect detector: the CLI sends nothing else
    // on this connection, so EOF means the process is gone. `exec_streaming`
    // closes the SSH channel when it fires, which stops the remote command.
    let cancel = wait_for_disconnect(reader, limits.max_request_bytes);
    let result = commands::exec_streaming(
        state,
        &profile.id,
        &params.command,
        timeout_of(params.timeout_sec),
        Some(EXEC_OUTPUT_BUDGET),
        cancel,
        |chunk, is_stderr| {
            send_event(
                tx,
                Envelope {
                    id: id.to_string(),
                    event: if is_stderr {
                        Event::Stderr {
                            data: encode_chunk(chunk),
                        }
                    } else {
                        Event::Stdout {
                            data: encode_chunk(chunk),
                        }
                    },
                },
            );
        },
    )
    .await;
    match result {
        // The peer is gone; there is nobody left to answer.
        Ok(stream) if stream.cancelled => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason(policy::REASON_CLIENT_DISCONNECTED),
            );
            Flow::Close
        }
        Ok(stream) if stream.limit_exceeded => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry)
                    .with_reason(policy::REASON_OUTPUT_LIMIT)
                    .with_exit(None, false),
            );
            send_event(
                tx,
                Envelope {
                    id: id.to_string(),
                    event: Event::Notice {
                        message: format!(
                            "The command produced more than {} MiB of output; it was stopped",
                            EXEC_OUTPUT_BUDGET / (1024 * 1024)
                        ),
                    },
                },
            );
            send_error(
                tx,
                id,
                protocol::CODE_OUTPUT_LIMIT,
                format!(
                    "Command output exceeded the {} byte agent limit; the remote command was stopped",
                    EXEC_OUTPUT_BUDGET
                ),
            );
            Flow::Continue
        }
        Ok(stream) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry)
                    .with_exit(stream.code.map(|code| code as i32), stream.timed_out),
            );
            finish_stream(tx, id, Ok(stream));
            Flow::Continue
        }
        Err(message) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason(classify(&message)),
            );
            send_error(tx, id, classify(&message), message);
            Flow::Continue
        }
    }
}

/// Turn the streaming result into the terminal event of the request.
fn finish_stream(
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    result: Result<commands::ExecStreamResult, String>,
) {
    match result {
        Ok(stream) => send_event(
            tx,
            Envelope {
                id: id.to_string(),
                event: Event::Exit {
                    code: stream.code.map(|code| code as i32),
                    signal: stream.signal,
                    timed_out: stream.timed_out,
                    cancelled: stream.cancelled,
                },
            },
        ),
        Err(message) => send_error(tx, id, classify(&message), message),
    }
}

async fn run_net_open(
    state: &Arc<AppState>,
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    params: NetOpenParams,
) -> Flow {
    let (dest_host, dest_port) = match parse_destination(&params.dest) {
        Ok(dest) => dest,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return Flow::Continue;
        }
    };
    let profile = match resolve_host(state, &params.host, tx, id) {
        Some(profile) => profile,
        None => return Flow::Continue,
    };
    let entry = AuditEntry::request(protocol::METHOD_NET_OPEN, id)
        .with_host(&profile.id)
        .with_destination(&params.dest, params.ttl_sec);
    if let Err(denial) = policy.check_host(&profile.id, &profile.name) {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, id, &denial);
        return Flow::Continue;
    }
    // The policy decides the effective TTL: it fills in a missing one (600s, or
    // its own maxTtlSec) and refuses one that is too long. What the forward, the
    // answer and the audit use is therefore the same number.
    let ttl_sec = match policy.check_network(&params.dest, params.ttl_sec) {
        Ok(ttl) => ttl,
        Err(denial) => {
            audit(context, policy, &entry.clone().denied(denial.reason()));
            send_denial(tx, id, &denial);
            return Flow::Continue;
        }
    };
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::remote(&profile),
        None,
        None,
        Some(&params.dest),
        Some(ttl_sec),
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    match approval {
        Approval::Approved => {}
        Approval::Refused => return Flow::Continue,
        Approval::ClientGone => return Flow::Close,
    }
    audit(
        context,
        policy,
        &AuditEntry::request(protocol::METHOD_NET_OPEN, id)
            .with_host(&profile.id)
            .with_destination(&params.dest, Some(ttl_sec))
            .allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry)
                .with_destination(&params.dest, Some(ttl_sec))
                .with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return Flow::Continue;
    }
    // Reuse the existing -L implementation: an ephemeral loopback listener
    // registered in the same tunnel registry the UI and disconnect paths use.
    let started = match commands::tunnel_start(
        state,
        profile.id.clone(),
        0,
        dest_host.clone(),
        dest_port,
        None,
    )
    .await
    {
        Ok(started) => started,
        Err(message) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry)
                    .with_destination(&params.dest, Some(ttl_sec))
                    .with_reason(classify(&message)),
            );
            send_error(tx, id, classify(&message), message);
            return Flow::Continue;
        }
    };
    let endpoint = format!("127.0.0.1:{}", started.local_port);
    send_result(
        tx,
        id,
        serde_json::json!({
            "endpoint": endpoint,
            "dest": format!("{dest_host}:{dest_port}"),
            "host": profile.id,
            "forwardId": started.id.clone(),
            "ttlSec": ttl_sec,
        }),
    );

    // The forward lives exactly as long as this IPC connection (or its TTL),
    // and only for as long as the app still owns it: disconnecting the SSH
    // session (or stopping the row in the UI) removes the registry entry, and
    // the poll below is what turns that into a `closed` event instead of a
    // client waiting forever.
    let ttl_deadline =
        tokio::time::Instant::now() + Duration::from_secs(ttl_sec.min(MAX_TIMEOUT_SEC));
    let limit = limits.max_request_bytes;
    let reason = tokio::select! {
        _ = tokio::time::sleep_until(ttl_deadline) => "ttl",
        line = read_request_line(reader, limit) => match line {
            Ok(Some(_)) => "client-request",
            _ => "client-disconnected",
        },
        _ = wait_for_tunnel_close(state, &started.id) => "tunnel-closed",
    };
    // The tunnel may already be gone: the UI stopped it, its SSH session
    // dropped, or it ended with the request stream. That is the normal outcome
    // of this race, so a "not found" stop is not worth a notice.
    if tunnel_is_live(state, &started.id).await {
        if let Err(message) = commands::tunnel_stop(state, started.id.clone()).await {
            if !message.contains("not found") {
                send_event(
                    tx,
                    Envelope {
                        id: id.to_string(),
                        event: Event::Notice {
                            message: format!("Could not stop the forward cleanly: {message}"),
                        },
                    },
                );
            }
        }
    }
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Closed {
                reason: reason.to_string(),
            },
        },
    );
    // How the forward ended, with the TTL it actually ran with, so the
    // admission line does not look like an open-ended success.
    audit(
        context,
        policy,
        &AuditEntry::completion(&entry)
            .with_destination(&params.dest, Some(ttl_sec))
            .with_reason(reason),
    );
    Flow::Close
}

async fn tunnel_is_live(state: &AppState, tunnel_id: &str) -> bool {
    state.tunnels.lock().await.contains_key(tunnel_id)
        || state.remote_forwards.lock().await.contains_key(tunnel_id)
}

/// Resolves once the forward this request owns is no longer registered, i.e.
/// the UI or an SSH disconnect tore it down.
async fn wait_for_tunnel_close(state: &AppState, tunnel_id: &str) {
    loop {
        tokio::time::sleep(TUNNEL_POLL_INTERVAL).await;
        if !tunnel_is_live(state, tunnel_id).await {
            return;
        }
    }
}

async fn run_task(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    params: TaskRunParams,
) {
    if params.command.trim().is_empty() {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "Command must not be empty".into(),
        );
        return;
    }
    // The synthetic local host opens no SSH session and has its own shell
    // default (`cmd` on Windows), so it is dispatched before the remote command
    // line is built. Nothing below this branch can reach it.
    if local::is_local_host(&params.host) {
        run_task_local(
            state,
            repository,
            context,
            policy,
            cancel,
            task_tokens,
            tx,
            id,
            reader,
            limits,
            params,
        )
        .await;
        return;
    }
    let shell = match RemoteShell::parse(params.shell.as_deref()) {
        Ok(shell) => shell,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    // A detached task is started as a POSIX shell script under the remote home
    // (M2-2b1), so the `cd` prefix must be POSIX too. A Windows remote is
    // refused here, before any SSH side effect, instead of failing remotely.
    if let Err(message) = check_detached_shell(params.detached, shell) {
        send_error(tx, id, protocol::CODE_VALIDATION, message);
        return;
    }
    let remote_command = match with_working_dir(params.cwd.as_deref(), &params.command, shell) {
        Ok(command) => command,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let profile = match resolve_host(state, &params.host, tx, id) {
        Some(profile) => profile,
        None => return,
    };
    let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, id)
        .with_host(&profile.id)
        .with_command(&params.command)
        // The command digest alone cannot tell two runs of the same text in
        // different directories apart (`cd <cwd> && <command>` is what runs).
        .with_cwd(params.cwd.as_deref());
    if !check_host_and_command(context, policy, tx, &entry, &profile, &params.command) {
        return;
    }
    // Only the wait for a decision is bound to the request stream: once a human
    // approved the task, the task runs to completion even if its viewer is gone
    // (a task is a persistent job; the CLI is only a viewer).
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::remote(&profile),
        Some(&params.command),
        params.cwd.as_deref(),
        None,
        None,
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    if approval != Approval::Approved {
        return;
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return;
    }
    let draft = TaskDraft {
        host_id: profile.id.clone(),
        host: params.host.trim().to_string(),
        command: params.command,
        cwd: params.cwd,
        // A plain `task.run` is not an agent task; the record says so.
        agent: None,
        // The parameters are persisted so `task.retry` can rebuild exactly this
        // run; the shell is stored canonical even when it was the default.
        shell: Some(shell.as_str().to_string()),
        timeout_sec: params.timeout_sec,
        model: None,
        sandbox: None,
        custom_command: None,
        profile_id: None,
        profile_revision: None,
        profile_name: None,
        retry_of: None,
        // `detached` picks the runtime: a remote runner the app starts and then
        // stops watching (M2-2b1), or the SSH streaming runtime this process
        // owns. The remote pid/dir are filled in once the runner was started.
        detached: params.detached,
        runtime: params
            .detached
            .then(|| detached::RUNTIME.to_string()),
        ..TaskDraft::default()
    };
    if params.detached {
        run_task_detached(
            state,
            repository,
            tx,
            id,
            draft,
            &remote_command,
            params.timeout_sec,
        )
        .await;
        return;
    }
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Ssh(remote_command),
        timeout_of(params.timeout_sec),
        &entry,
        // A plain `task.run` command prints whatever it prints; no adapter knows
        // a JSONL dialect for it.
        stream_events::StreamFormat::Text,
        None,
    )
    .await;
}

/// `task.run` when the host is the synthetic local host (P0.2).
///
/// The command text is one shell line, exactly as `--command` means on a saved
/// host, so it still runs through a shell — the platform's own (`cmd` on
/// Windows, `/bin/sh` elsewhere) unless the request names one. Only the
/// transport differs: a child process on this machine instead of an SSH
/// channel, with the working directory as the child's own cwd instead of a `cd`
/// prefix, and no `ensure_connected`.
///
/// A detached run is refused: that runtime is a POSIX shell script started under
/// a remote home, and this machine runs the task under the bridge instead.
#[allow(clippy::too_many_arguments)]
async fn run_task_local(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    params: TaskRunParams,
) {
    if !local_host_enabled(state, tx, id) {
        return;
    }
    if params.detached {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "task.run --detach is not available on the local host: a detached task is a script started through a remote POSIX shell, and this machine runs the task under the bridge instead".into(),
        );
        return;
    }
    // A request that names no shell gets this platform's own, not the remote
    // default `posix`: a Windows machine may have no POSIX shell at all.
    let shell = match params
        .shell
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        None => local::default_shell(),
        Some(raw) => match RemoteShell::parse(Some(raw)) {
            Ok(shell) => shell,
            Err(message) => {
                send_error(tx, id, protocol::CODE_VALIDATION, message);
                return;
            }
        },
    };
    // The default is `~/.srs/sessions`, created here; an explicit cwd must be an
    // absolute existing directory, because the app's own working directory must
    // not decide where a task runs.
    let cwd = match local::resolve_cwd(params.cwd.as_deref()) {
        Ok(cwd) => cwd,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let invocation = match local::shell_invocation(shell, &params.command, Some(Path::new(&cwd))) {
        Ok(invocation) => invocation,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let name = local::display_name(state);
    let entry = AuditEntry::request(protocol::METHOD_TASK_RUN, id)
        .with_host(runtime_registry::LOCAL_HOST_ID)
        .with_command(&params.command)
        // The command digest alone cannot tell two runs of the same text in
        // different directories apart; the record keeps the absolute path.
        .with_cwd(Some(&cwd));
    if !check_local_gates(context, policy, tx, &entry, &name, &params.command) {
        return;
    }
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::local(runtime_registry::LOCAL_HOST_ID, &name),
        Some(&params.command),
        Some(&cwd),
        None,
        None,
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    if approval != Approval::Approved {
        return;
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    let draft = TaskDraft {
        host_id: runtime_registry::LOCAL_HOST_ID.to_string(),
        host: params.host.trim().to_string(),
        command: params.command,
        // The resolved absolute directory is what the record keeps, so a retry
        // does not resolve `~/.srs/sessions` a second time.
        cwd: Some(cwd),
        agent: None,
        shell: Some(shell.as_str().to_string()),
        timeout_sec: params.timeout_sec,
        ..TaskDraft::default()
    };
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Local(invocation),
        timeout_of(params.timeout_sec),
        &entry,
        // A plain command line prints whatever it prints.
        stream_events::StreamFormat::Text,
        None,
    )
    .await;
}

/// `task.run` with `detached: true` (M2-2b1): start the command in a remote
/// runner that outlives this bridge process.
///
/// Only the *start* happens here. The record is created `running` and
/// `detached`, the runner gets its directory, `command.sh` and `run.sh`, and one
/// `task` event carrying the remote pid and directory is sent before the stream
/// closes with `reason: "detached"`. No cancel handle is registered (this
/// process does not own the runner) and no completion is audited or recorded:
/// the remote side owns the end of the run, so an explicit `task.status`
/// reconcile (M2-2b2) is what closes the record out.
///
/// A failure at any step closes the record as `error` with the message and sends
/// an `error` event; `detached::start` removes the remote directory again when
/// nothing can be running in it yet.
async fn run_task_detached(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    draft: TaskDraft,
    remote_command: &str,
    timeout_sec: Option<u64>,
) {
    let mut record = match repository.create(draft) {
        Ok(record) => record,
        Err(message) => {
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            return;
        }
    };
    // No `task` event yet: the caller must only learn the id once the runner is
    // actually alive, so an `srs task run --detach` that saw no id did not start
    // anything.
    let started = detached::start(
        state,
        &record.host_id,
        &record.id,
        remote_command,
        detached_timeout_sec(timeout_sec),
    )
    .await;
    let started = match started {
        Ok(started) => started,
        Err(message) => {
            record.status = "error".into();
            record.exit_code = None;
            record.finished_at = Some(tasks::now_millis());
            record.error = Some(message.clone());
            // Best effort: a record that cannot be rewritten is still reported
            // through the error event below.
            let _ = repository.save(&record);
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    record.detached = true;
    record.runtime = Some(detached::RUNTIME.to_string());
    record.remote_pid = Some(started.remote_pid);
    record.remote_dir = Some(started.remote_dir);
    record.last_checked_at = Some(tasks::now_millis());
    if let Err(message) = repository.save(&record) {
        send_error(tx, id, protocol::CODE_INTERNAL, message);
        return;
    }
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Task {
                task: record.clone(),
            },
        },
    );
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Closed {
                reason: "detached".into(),
            },
        },
    );
    // Retention (M2-2d): bound the remote task tree after the task id has been
    // delivered. A failure only goes to stderr; the next start tries again.
    if let Some(remote_tasks_dir) = record
        .remote_dir
        .as_deref()
        .and_then(detached::tasks_dir_of)
    {
        let cleanup_state = Arc::clone(state);
        let cleanup_connection = record.host_id.clone();
        let cleanup_keep_id = record.id.clone();
        tokio::spawn(async move {
            match detached::cleanup_old_tasks(
                &cleanup_state,
                &cleanup_connection,
                &remote_tasks_dir,
                &cleanup_keep_id,
            )
            .await
            {
                Ok(0) => {}
                Ok(removed) => eprintln!(
                    "srs agent: removed {removed} old detached task directories in {remote_tasks_dir}"
                ),
                Err(message) => eprintln!(
                    "srs agent: could not clean old detached task directories in {remote_tasks_dir}: {message}"
                ),
            }
        });
    }
}

/// Statuses an ordinary task may be retried from (M1b-7). `running` is not
/// final and has no result to re-run; `succeeded` needs no retry at all, because
/// an ordinary task is not a job that is "run again" once it worked. Anything
/// else (an unknown status written by a future build) is refused too: the
/// bridge only re-runs a record it can justify re-running.
fn is_retryable_status(status: &str) -> bool {
    matches!(
        status,
        "failed" | "cancelled" | "timeout" | "error" | "interrupted"
    )
}

/// `task.retry` (M1b-7): re-run one finished **ordinary** task from its own
/// record.
///
/// A retry is a new run, not a restart of the old record: a fresh id, a fresh
/// log directory and `retryOf` pointing at the original, which is left exactly
/// as it was. The command, cwd, shell and timeout come from the record, so the
/// request the caller originally made is what runs again.
///
/// It is *not* a policy bypass: the record's host must pass the host rules
/// (reported without naming a host the policy hides, like `task.cancel`), the
/// host must still exist (`not_found` otherwise), and the same host/command
/// rules, `mode: "ask"` approval and audit trail as a fresh `task.run` apply.
///
/// An agent task is refused: the prompt was deliberately never persisted, so
/// re-running the recorded command would hand an empty or missing prompt file
/// to the remote agent. The message says to re-enter the prompt in the UI.
async fn retry_task(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    params: TaskIdParams,
) {
    let task_id = params.id.trim().to_string();
    let record = match repository.get(&task_id) {
        Ok(record) => record,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    // A task id is not a policy bypass. The refusal neither names the host nor
    // its id: the caller only presented a task id.
    let entry = AuditEntry::request(protocol::METHOD_TASK_RETRY, id)
        .with_host(&record.host_id)
        .with_task(&record.id)
        // Only the digest and the length are audited, exactly like `task.run`.
        .with_command(&record.command)
        .with_cwd(record.cwd.as_deref());
    if let Err(denial) = policy.check_task_host(&record.host_id, &record.host) {
        audit(context, policy, &entry.denied(denial.reason()));
        send_denial(tx, id, &denial);
        return;
    }
    if let Some(agent) = record.agent.as_deref() {
        audit(
            context,
            policy,
            &entry
                .clone()
                .with_agent(agent)
                .denied(policy::REASON_AGENT_TASK_NOT_RETRYABLE),
        );
        send_error(
            tx,
            id,
            protocol::CODE_TASK_NOT_RETRYABLE,
            format!(
                "Task {} is an agent task ({agent}) and cannot be retried from its record: an agent prompt is never persisted, so the run would have no prompt. Enter the prompt again in the app's Agents page",
                record.id
            ),
        );
        return;
    }
    if !is_retryable_status(&record.status) {
        audit(
            context,
            policy,
            &entry.denied(policy::REASON_TASK_NOT_RETRYABLE),
        );
        let message = match record.status.as_str() {
            "running" => format!(
                "Task {} is still running, so it cannot be retried; only a finished task can be re-run. Stop it first with `srs task cancel {}`",
                record.id, record.id
            ),
            "succeeded" => format!(
                "Task {} succeeded and needs no retry: an ordinary task offers no \"run again\". Start a new task with `srs task run`",
                record.id
            ),
            other => format!(
                "Task {} ended as {other}, which is not a retryable state; only failed, cancelled, timeout, error and interrupted tasks can be retried",
                record.id
            ),
        };
        send_error(tx, id, protocol::CODE_TASK_NOT_RETRYABLE, message);
        return;
    }
    // The record is rebuilt with the same quoting rules the original run used;
    // an old record without a shell is the documented `posix` default.
    let shell = match RemoteShell::parse(record.shell.as_deref()) {
        Ok(shell) => shell,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    if record.command.trim().is_empty() {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "Command must not be empty".into(),
        );
        return;
    }
    // A record of the synthetic local host is replayed on this machine. It is
    // never resolved as a saved profile (there is none) and never falls back to
    // SSH: with the local host switched off the retry is `not_found`, like any
    // other unavailable host.
    if local::is_local_host(&record.host_id) {
        retry_task_local(
            state,
            repository,
            context,
            policy,
            cancel,
            task_tokens,
            tx,
            id,
            reader,
            limits,
            record,
            shell,
        )
        .await;
        return;
    }
    let remote_command = match with_working_dir(record.cwd.as_deref(), &record.command, shell) {
        Ok(command) => command,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    // The saved host must still exist; `resolve_host` reports `not_found`
    // without listing the other hosts, which a policy may be hiding.
    let profile = match resolve_host(state, &record.host_id, tx, id) {
        Some(profile) => profile,
        None => return,
    };
    if !check_host_and_command(context, policy, tx, &entry, &profile, &record.command) {
        return;
    }
    // A retry waits for a person exactly like its first run: `mode: "ask"` uses
    // the method name, so `task.retry` is parked again instead of inheriting the
    // approval the original run got.
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::remote(&profile),
        Some(&record.command),
        record.cwd.as_deref(),
        None,
        None,
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    if approval != Approval::Approved {
        return;
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return;
    }
    let draft = TaskDraft {
        host_id: profile.id.clone(),
        // The original display text is kept so the new record reads like the
        // one it came from.
        host: record.host.clone(),
        command: record.command.clone(),
        cwd: record.cwd.clone(),
        agent: None,
        shell: Some(shell.as_str().to_string()),
        timeout_sec: record.timeout_sec,
        model: None,
        sandbox: None,
        custom_command: None,
        // The profile metadata is *not* copied: a retry re-runs the stored
        // command text, not a profile resolution, and the instructions that
        // were merged into the prompt are gone with it.
        profile_id: None,
        profile_revision: None,
        profile_name: None,
        retry_of: Some(record.id.clone()),
        // A retry re-runs through this bridge's SSH stream and never creates a
        // detached task, whatever the record it came from says.
        ..TaskDraft::default()
    };
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Ssh(remote_command),
        timeout_of(record.timeout_sec),
        &entry,
        // The record names the adapter but `task.retry` has no prompt to hand it
        // (a prompt is never persisted), so the retried command is whatever the
        // stored command text says and its output is read as plain text.
        stream_events::StreamFormat::Text,
        None,
    )
    .await;
}

/// `task.retry` for a record of the synthetic local host (P0.2).
///
/// The record already carries everything the run needs (command, cwd, shell,
/// timeout), so the retry is the same three gates as a fresh local `task.run` —
/// host rules, command rules, `localMode` — followed by a fresh approval: a
/// retry never inherits the approval its original run got. No SSH profile is
/// resolved and nothing falls back to a saved host.
#[allow(clippy::too_many_arguments)]
async fn retry_task_local(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    reader: &mut RequestReader,
    limits: Limits,
    record: protocol::TaskRecord,
    shell: RemoteShell,
) {
    if !local_host_enabled(state, tx, id) {
        return;
    }
    let cwd = match local::resolve_cwd(record.cwd.as_deref()) {
        Ok(cwd) => cwd,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let invocation = match local::shell_invocation(shell, &record.command, Some(Path::new(&cwd))) {
        Ok(invocation) => invocation,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let name = local::display_name(state);
    let entry = AuditEntry::request(protocol::METHOD_TASK_RETRY, id)
        .with_host(runtime_registry::LOCAL_HOST_ID)
        .with_task(&record.id)
        .with_command(&record.command)
        .with_cwd(Some(&cwd));
    if !check_local_gates(context, policy, tx, &entry, &name, &record.command) {
        return;
    }
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::local(runtime_registry::LOCAL_HOST_ID, &name),
        Some(&record.command),
        Some(&cwd),
        None,
        None,
        None,
        wait_for_disconnect(reader, limits.max_request_bytes),
    )
    .await;
    if approval != Approval::Approved {
        return;
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    let draft = TaskDraft {
        host_id: runtime_registry::LOCAL_HOST_ID.to_string(),
        // The original display text is kept so the new record reads like the one
        // it came from.
        host: record.host.clone(),
        command: record.command.clone(),
        cwd: Some(cwd),
        agent: None,
        shell: Some(shell.as_str().to_string()),
        timeout_sec: record.timeout_sec,
        model: None,
        sandbox: None,
        custom_command: None,
        profile_id: None,
        profile_revision: None,
        profile_name: None,
        retry_of: Some(record.id.clone()),
        // A retry re-runs through this bridge's local stream and never creates a
        // detached or remote runtime, whatever the record it came from says.
        ..TaskDraft::default()
    };
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Local(invocation),
        timeout_of(record.timeout_sec),
        &entry,
        stream_events::StreamFormat::Text,
        None,
    )
    .await;
}

/// What a task actually runs.
///
/// A saved host runs command text through this bridge's SSH session; the
/// synthetic local host ([`local`]) runs one process on this machine. Everything
/// around the run — the record, the log files, the event stream, cancel, the
/// output budget and the completion audit — is shared, so a local task is
/// inspectable exactly like a remote one.
enum TaskExec {
    /// Command text for a saved host's shell.
    Ssh(String),
    /// One argv on this machine. Nothing is re-quoted and no shell is inserted
    /// for a built-in agent; a `custom`/`task.run` command already names its
    /// shell.
    Local(local::LocalInvocation),
}

/// The shared task body (M1b-5a): persist a `running` record, stream the
/// command into the task logs and the caller's events, close the record out and
/// write the completion audit line. `task.run`, `agent.run` and `task.retry`
/// all end here, so a bridged task is inspectable exactly like any other task.
///
/// `draft` is the record to create: its command/cwd/parameters are what
/// `task.retry` reads later, while `exec` is what actually runs (the command
/// with its `cwd` prefix, the agent command naming its prompt file, or the local
/// argv).
///
/// `format` is the stdout dialect. `Text` is the old behaviour, byte for byte.
/// A structured format (stage 2) also feeds stdout through [`stream_events`]:
/// the raw bytes still land in `stdout.log` and the caller still receives
/// `Event::Stdout`, but the parsed events go to `events.jsonl` and the combined
/// `output.log` plus the wire carry the normalized text instead of JSON lines.
///
/// The task registers in [`CancelRegistry`] between its record and its first
/// `task` event (M1b-6), so an explicit `task.cancel` can stop the command (the
/// SSH channel, or the local process tree) while the viewer stays connected.
#[allow(clippy::too_many_arguments)]
async fn run_task_stream(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    draft: TaskDraft,
    exec: TaskExec,
    timeout: Option<Duration>,
    entry: &AuditEntry,
    format: stream_events::StreamFormat,
    origin: Option<DelegationOrigin>,
) {
    let profile_id = draft.host_id.clone();
    let mut draft = draft;
    if let Some(origin) = &origin {
        let depth = origin.parent_depth.unwrap_or(0) + 1;
        draft.parent_task_id = Some(origin.parent_task_id.clone());
        draft.root_task_id = Some(
            origin
                .parent_root_task_id
                .clone()
                .unwrap_or_else(|| origin.parent_task_id.clone()),
        );
        draft.delegation_depth = Some(depth);
        draft.delegates = inherited_delegates(origin, depth, policy.max_delegation_depth());
    }
    let created_task_id = origin.as_ref().map(|origin| Arc::clone(&origin.created_task_id));
    let mut record = match repository.create(draft) {
        Ok(record) => record,
        Err(message) => {
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            return;
        }
    };
    if let Some(slot) = &created_task_id {
        *slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(record.id.clone());
    }
    // A task the bridge runs on this machine carries its own caller token:
    // `task.delegate` binds the caller to the task behind that token, so a
    // delegated member cannot delegate with its parent's identity. The token is
    // issued before the task event (the task can delegate as soon as it knows
    // its id) and removed when the stream ends, on every path.
    let local_task = record.host_id == runtime_registry::LOCAL_HOST_ID;
    let task_token = if local_task {
        match random_token() {
            Ok(token) => Some(token),
            Err(message) => {
                record.status = "error".into();
                record.finished_at = Some(tasks::now_millis());
                record.error = Some(message.clone());
                let _ = repository.save(&record);
                send_error(tx, id, protocol::CODE_INTERNAL, message);
                return;
            }
        }
    } else {
        None
    };
    let token_registration = task_token
        .as_deref()
        .map(|token| TaskTokenRegistration::register(task_tokens, &record.id, token));
    // The id reaches the caller before the first byte of output so a long
    // command can be inspected while it runs, and a `task.cancel` can name it.
    let (registration, cancel_signal) = CancelRegistration::register(cancel, &record.id);
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Task {
                task: record.clone(),
            },
        },
    );

    let (mut stdout_log, mut stderr_log, mut combined_log, mut event_log) = match (
        LogFile::open(&record.stdout_path, TASK_OUTPUT_BUDGET),
        LogFile::open(&record.stderr_path, TASK_OUTPUT_BUDGET),
        LogFile::open(&record.log_path, TASK_OUTPUT_BUDGET),
        open_event_log(&record, format),
    ) {
        (Ok(stdout), Ok(stderr), Ok(combined), Ok(events)) => (stdout, stderr, combined, events),
        (stdout, stderr, combined, events) => {
            let error = [
                stdout.err(),
                stderr.err(),
                combined.err(),
                events.err(),
            ]
            .into_iter()
            .flatten()
            .next()
            .unwrap_or_else(|| "Could not open the task log files".to_string());
            record.status = "error".into();
            record.finished_at = Some(tasks::now_millis());
            record.error = Some(error.clone());
            let _ = repository.save(&record);
            send_error(tx, id, protocol::CODE_INTERNAL, error);
            return;
        }
    };
    // The parser holds only the unterminated tail of the current stdout line.
    let mut parser = (!format.is_text()).then(|| stream_events::StreamParser::new(format));
    // The transcript state outlives one chunk: a delta stream writes its answer
    // across many events and many batches (P02-OBS-01).
    let mut display = TextDisplay::default();

    // A task is a persistent job; the CLI is only a viewer. Its disconnect must
    // never cancel the command, so only an explicit `task.cancel` resolves the
    // cancel future (a dropped registry sender does not; see
    // [`task_cancel_signal`]). The output budget still applies, so neither the
    // log files nor the event queue can grow without bound.
    // One sink for both runtimes: a local task's output is logged, parsed and
    // forwarded exactly like a remote one, so the record, the logs and the wire
    // keep one shape.
    let sink = |chunk: &[u8], is_stderr: bool| {
            if is_stderr {
                // stderr is not structured output: it keeps its own log, the
                // combined log and the old `Event::Stderr` bytes unchanged. The
                // transcript line is closed first, so a half-written answer does
                // not fuse with the diagnostic that follows it.
                let mut closed = String::new();
                display.boundary(&mut closed);
                write_display(&mut combined_log, tx, id, &closed);
                stderr_log.write(chunk);
                combined_log.write(chunk);
                combined_log.flush();
                send_event(
                    tx,
                    Envelope {
                        id: id.to_string(),
                        event: Event::Stderr {
                            data: encode_chunk(chunk),
                        },
                    },
                );
                return;
            }
            // stdout.log always holds exactly what the CLI printed, so a parser
            // bug or a CLI schema change can be diagnosed from the task files.
            stdout_log.write(chunk);
            match (parser.as_mut(), event_log.as_mut()) {
                (Some(parser), Some(log)) => {
                    let events = parser.feed(chunk);
                    publish_events(&events, log, &mut display, &mut combined_log, tx, id);
                }
                _ => {
                    combined_log.write(chunk);
                    // `task.logs --follow` reads this file through a second
                    // handle, so the buffered tail must become visible while the
                    // task runs, not only at `finish` (M1b-7).
                    combined_log.flush();
                    send_event(
                        tx,
                        Envelope {
                            id: id.to_string(),
                            event: Event::Stdout {
                                data: encode_chunk(chunk),
                            },
                        },
                    );
                }
            }
    };
    // A delegated child re-checks its parent right before it spawns: the parent
    // may have finished or been stopped between admission and spawn. A terminal
    // parent never leaves a running child; the child is recorded as cancelled
    // below and no process starts.
    let parent_terminal = origin.as_ref().is_some_and(|origin| {
        !matches!(
            repository.get(&origin.parent_task_id),
            Ok(parent) if parent.status == "running"
        )
    });
    let result = if parent_terminal {
        Ok(commands::ExecStreamResult {
            code: None,
            signal: None,
            timed_out: false,
            cancelled: true,
            limit_exceeded: false,
            output_bytes: 0,
        })
    } else {
        match exec {
            TaskExec::Ssh(command) => {
                commands::exec_streaming(
                    state,
                    &profile_id,
                    &command,
                    timeout,
                    Some(TASK_OUTPUT_BUDGET),
                    task_cancel_signal(cancel_signal),
                    sink,
                )
                .await
            }
            // The local runtime mirrors the SSH stream: the same wall clock, the
            // same output budget, the same cancel signal and the same sink, over a
            // child process of this machine instead of an SSH channel.
            TaskExec::Local(mut invocation) => {
                inject_local_task_env(&mut invocation, context, &record, task_token.as_deref());
                local::exec_local(
                    invocation,
                    timeout,
                    Some(TASK_OUTPUT_BUDGET),
                    task_cancel_signal(cancel_signal),
                    sink,
                )
                .await
            }
        }
    };
    // The process is gone, so the task can no longer be stopped: a cancel
    // that arrives while the record is finalized answers `task_not_running`.
    // The caller token is withdrawn here too: no new delegation is admitted
    // while the task is being finalized.
    drop(registration);
    drop(token_registration);

    // A CLI may end its stream without a trailing newline; that last line is
    // still an event and must not be lost.
    if let (Some(parser), Some(log)) = (parser.as_mut(), event_log.as_mut()) {
        let pending = parser.finish();
        publish_events(&pending, log, &mut display, &mut combined_log, tx, id);
    }
    // The answer is complete: close the transcript line it was written on, so
    // the last line reaches `output.log` and `task logs` with its newline.
    let mut tail = String::new();
    display.finish(&mut tail);
    write_display(&mut combined_log, tx, id, &tail);
    if event_log.as_ref().is_some_and(|log| log.budget_reached()) {
        // The budget stop is not a task failure, but `task.logs` has to say why
        // later events are missing from the structured file.
        let line = format!(
            "[notice] event log reached its {} MiB limit; later events were not stored\n",
            stream_events::EVENTS_LOG_BUDGET / (1024 * 1024)
        );
        combined_log.write(line.as_bytes());
        combined_log.flush();
        send_event(
            tx,
            Envelope {
                id: id.to_string(),
                event: Event::Stdout {
                    data: encode_chunk(line.as_bytes()),
                },
            },
        );
    }

    // A buffered tail only reports a full disk here, so the flush result is part
    // of the record: a task must never be "succeeded" with incomplete logs.
    let io_error = [
        stdout_log.finish(),
        stderr_log.finish(),
        combined_log.finish(),
        event_log.as_mut().and_then(|log| log.finish()),
    ]
    .into_iter()
    .flatten()
    .next();
    let limit_message = format!(
        "Task output exceeded the {} MiB agent limit; the remote command was stopped",
        TASK_OUTPUT_BUDGET / (1024 * 1024)
    );
    match &result {
        Ok(stream) => {
            if stream.cancelled {
                // The user stopped the task (M1b-6): there is no result the
                // remote command produced, so no exit code or signal is
                // recorded. The output already written stays; a local log
                // failure is not reported either, because the task was asked to
                // end rather than to succeed.
                record.exit_code = None;
                record.signal = None;
                record.status = "cancelled".into();
            } else if let Some(error) = io_error {
                record.exit_code = stream.code.map(|code| code as i32);
                record.signal = stream.signal.clone();
                record.status = "error".into();
                record.error = Some(error);
            } else if stream.limit_exceeded {
                // The command was cancelled at the budget, so it never produced
                // an exit status of its own.
                record.exit_code = None;
                record.status = "error".into();
                record.error = Some(limit_message);
            } else if stream.timed_out {
                record.exit_code = None;
                record.status = "timeout".into();
            } else {
                record.exit_code = stream.code.map(|code| code as i32);
                record.signal = stream.signal.clone();
                record.status = if stream.code == Some(0) {
                    "succeeded".into()
                } else {
                    "failed".into()
                };
            }
        }
        Err(message) => {
            record.status = "error".into();
            record.error = Some(message.clone());
        }
    }
    // The terminal record is durable before children are inspected: a child
    // that re-checks its parent now sees a finished leader and stops itself,
    // which closes the window where a new child could start under a dead
    // parent while the parent is still being finalized.
    record.finished_at = Some(tasks::now_millis());
    if let Err(message) = repository.save(&record) {
        send_error(tx, id, protocol::CODE_INTERNAL, message);
        return;
    }
    // Only a local leader can have delegated children (`delegates` is set on
    // the leader's own draft); every other task skips the task-store scan.
    if record.delegates.is_some() {
        if let Some(children) = finalize_delegated_children(context, cancel, &record.id).await {
            // The status is already terminal; only the summary is rewritten,
            // from the freshest child records.
            record.child_summary = Some(children);
            if let Err(message) = repository.save(&record) {
                send_error(tx, id, protocol::CODE_INTERNAL, message);
                return;
            }
        }
    }
    // The completion line lands once the record is durable, so the audit never
    // reports an exit status the task store does not have. It carries the task
    // id, so the `task.cancel` admission and the task it ended pair up; a
    // cancelled task has no exit status to report.
    let cancelled = record.status == "cancelled";
    let completion = AuditEntry::completion(entry).with_task(&record.id);
    let completion = if cancelled {
        completion
            .with_reason(policy::REASON_CANCELLED)
            .with_exit(None, false)
    } else {
        completion.with_exit(record.exit_code, record.status == "timeout")
    };
    audit(context, policy, &completion);
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Task {
                task: record.clone(),
            },
        },
    );
    match &result {
        Ok(stream) => match &record.error {
            Some(error) => {
                send_event(
                    tx,
                    Envelope {
                        id: id.to_string(),
                        event: Event::Notice {
                            message: format!("Task {}: {error}", record.id),
                        },
                    },
                );
                send_error(
                    tx,
                    id,
                    if stream.limit_exceeded {
                        protocol::CODE_OUTPUT_LIMIT
                    } else {
                        protocol::CODE_INTERNAL
                    },
                    error.clone(),
                );
            }
            None => finish_stream(tx, id, Ok(stream.clone())),
        },
        Err(message) => send_error(tx, id, classify(message), message.clone()),
    }
}

/// Stop and summarize a finishing leader's delegated children.
///
/// The leader's terminal record is already durable when this runs. A child that
/// is still running is asked to stop through the cancel registry; the summary
/// is then rebuilt from fresh child records, waiting at most
/// [`DELEGATED_CHILD_SETTLE_TIMEOUT`] for them to become terminal. A child that
/// is still running at the deadline is summarized as `cancelled` without an
/// exit code: it was asked to stop, and the finished leader must not claim a
/// live subtask. The task-store scan and re-reads run on the blocking pool, so
/// the worker is not held by file I/O. `None` means the children could not be
/// read; the leader is still finalized without a summary.
async fn finalize_delegated_children(
    context: &PolicyContext,
    cancel: &CancelRegistry,
    parent_id: &str,
) -> Option<Vec<protocol::DelegatedChild>> {
    let tasks_root = context.data_dir().join(TASKS_DIR);
    let scan_root = tasks_root.clone();
    let scan_parent = parent_id.to_string();
    let children = tokio::task::spawn_blocking(move || {
        tasks::list_child_task_records(&scan_root, &scan_parent)
    })
    .await
    .ok()?
    .ok()?;
    if children.is_empty() {
        return None;
    }
    let mut summary: Vec<protocol::DelegatedChild> = children
        .iter()
        .map(|child| protocol::DelegatedChild {
            id: child.id.clone(),
            profile_id: child.profile_id.clone(),
            profile_name: child.profile_name.clone(),
            status: child.status.clone(),
            exit_code: child.exit_code,
        })
        .collect();
    let mut running: Vec<String> = children
        .iter()
        .filter(|child| child.status == "running" && !child.detached)
        .map(|child| child.id.clone())
        .collect();
    if running.is_empty() {
        return Some(summary);
    }
    for child_id in &running {
        let _ = cancel_active_task(cancel, child_id);
    }
    let deadline = tokio::time::Instant::now() + DELEGATED_CHILD_SETTLE_TIMEOUT;
    while !running.is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(DELEGATED_CHILD_SETTLE_POLL).await;
        let ids = std::mem::take(&mut running);
        let read_root = tasks_root.clone();
        let read_ids = ids.clone();
        let records = tokio::task::spawn_blocking(move || {
            read_ids
                .iter()
                .map(|id| tasks::read_task_record(&read_root, id).ok())
                .collect::<Vec<_>>()
        })
        .await
        .ok()?;
        for (id, record) in ids.into_iter().zip(records) {
            match record {
                Some(record) if record.status != "running" => {}
                // Still streaming (or its record is not readable yet): poll
                // again until the deadline.
                _ => running.push(id),
            }
        }
    }
    // Rebuild from the freshest records; the ones still running at the
    // deadline were asked to stop and are reported as cancelled.
    let read_root = tasks_root.clone();
    let ids: Vec<String> = summary.iter().map(|child| child.id.clone()).collect();
    let records = tokio::task::spawn_blocking(move || {
        ids.iter()
            .map(|id| tasks::read_task_record(&read_root, id).ok())
            .collect::<Vec<_>>()
    })
    .await
    .ok()?;
    for (child, record) in summary.iter_mut().zip(records) {
        let Some(record) = record else { continue };
        if record.status == "running" {
            child.status = "cancelled".into();
            child.exit_code = None;
        } else {
            child.status = record.status;
            child.exit_code = record.exit_code;
        }
    }
    Some(summary)
}

/// Open the structured event log for a task. `Text` tasks keep the pre-stage-2
/// file set exactly: no `events.jsonl` is touched.
fn open_event_log(
    record: &protocol::TaskRecord,
    format: stream_events::StreamFormat,
) -> Result<Option<stream_events::EventLog>, String> {
    if format.is_text() {
        return Ok(None);
    }
    // The event file sits next to the text logs of the same task; `log_path`
    // already names that directory.
    let path = Path::new(&record.log_path).with_file_name(stream_events::EVENTS_LOG);
    stream_events::EventLog::open(
        &path.to_string_lossy(),
        stream_events::EVENTS_LOG_BUDGET,
    )
    .map(Some)
}

/// Characters one structured event may add to `output.log`. A message can be
/// as long as a stdout line; the text log keeps a readable summary while
/// `stdout.log`/`events.jsonl` hold the whole value.
const DISPLAY_TEXT_CHARS: usize = 4000;

/// Reading state for the human-readable transcript (`output.log` and the
/// `Event::Stdout` stream).
///
/// `events.jsonl` keeps one event per line, and a delta stream (pi, claude,
/// cursor) produces many `message` events for one answer. A reader of the
/// transcript wants the answer the way the CLI wrote it, so consecutive message
/// text is kept in `pending` and written out verbatim: only a different kind of
/// event starts a new line (P02-OBS-01).
#[derive(Default)]
struct TextDisplay {
    /// Message text received but not yet written to the transcript.
    pending: String,
    /// The transcript currently ends in the middle of a line.
    open: bool,
}

impl TextDisplay {
    /// Take one `message` event as written: no trim, no newline, no separator.
    fn push(&mut self, text: &str) {
        self.pending.push_str(text);
    }

    /// End the current transcript line before a different kind of event.
    fn boundary(&mut self, out: &mut String) {
        self.flush(out);
        if self.open {
            out.push('\n');
            self.open = false;
        }
    }

    /// Hand the pending text to this batch without closing its line, so the
    /// next batch continues the same line.
    fn flush(&mut self, out: &mut String) {
        if self.pending.is_empty() {
            return;
        }
        self.open = !self.pending.ends_with('\n');
        out.push_str(&self.pending);
        self.pending.clear();
    }

    /// Close the transcript once the task is over, so the last answer line ends
    /// with a newline like every other task log.
    fn finish(&mut self, out: &mut String) {
        self.flush(out);
        if self.open {
            out.push('\n');
            self.open = false;
        }
    }
}

/// Write one transcript batch to `output.log` and the caller's stdout stream.
/// An empty batch writes nothing and sends nothing.
fn write_display(
    combined: &mut LogFile,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    text: &str,
) {
    if text.is_empty() {
        return;
    }
    combined.write(text.as_bytes());
    combined.flush();
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Stdout {
                data: encode_chunk(text.as_bytes()),
            },
        },
    );
}

/// Store parsed events and forward their display text.
///
/// `events.jsonl` gets the event itself; `output.log` and `Event::Stdout` get
/// the transcript: `message` deltas of one answer stay on one line, while the
/// other kinds get one short bracketed line each. The old `Event` enum is
/// unchanged and its `Stdout` payload is still base64 text, so a client built
/// before stage 2 keeps reading a transcript instead of JSON lines.
fn publish_events(
    events: &[stream_events::StructuredEvent],
    log: &mut stream_events::EventLog,
    display: &mut TextDisplay,
    combined: &mut LogFile,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
) {
    let mut out = String::new();
    for event in events {
        log.write(event);
        if event.kind == stream_events::KIND_MESSAGE {
            // Text of the answer itself: the transcript keeps it on the line
            // the first delta opened (P02-OBS-01).
            display.push(&event.text);
            continue;
        }
        let line = event_display_line(event);
        if line.is_empty() {
            continue;
        }
        display.boundary(&mut out);
        out.push_str(&line);
    }
    // A follower polls the event file while the task runs, so the buffered tail
    // has to become visible per chunk, like the text log.
    log.flush();
    // A message line stays open across batches: the next delta continues it.
    display.flush(&mut out);
    write_display(combined, tx, id, &out);
}

/// One line of `output.log` for a structured event.
///
/// `message` and `raw` keep their text (a codex diagnostic is already a line);
/// the other kinds get a bracketed prefix so a reader can tell a tool call from
/// the answer. `result` shows its subtype, not its text: the final answer was
/// already streamed as `message` events, and repeating it would double the
/// transcript.
///
/// [`publish_events`] never calls this for `message`: an answer is streamed as
/// deltas, so it goes through [`TextDisplay`] instead of one line per delta. The
/// branch stays so this function still answers for every kind.
fn event_display_line(event: &stream_events::StructuredEvent) -> String {
    let text = |text: &str| -> String {
        let mut out = String::new();
        for (index, character) in text.trim_end().chars().enumerate() {
            if index >= DISPLAY_TEXT_CHARS {
                out.push('…');
                break;
            }
            out.push(character);
        }
        out
    };
    let line = match event.kind.as_str() {
        stream_events::KIND_MESSAGE | stream_events::KIND_RAW => text(&event.text),
        stream_events::KIND_REASONING => format!("[thinking] {}", text(&event.text)),
        stream_events::KIND_TOOL => format!("[tool] {}", text(&event.text)),
        stream_events::KIND_USAGE => format!("[usage] {}", text(&event.text)),
        stream_events::KIND_ERROR => format!("[error] {}", text(&event.text)),
        stream_events::KIND_NOTICE => format!("[notice] {}", text(&event.text)),
        stream_events::KIND_SESSION => format!("[session] {}", text(&event.text)),
        stream_events::KIND_RESULT => {
            let subtype = event
                .data
                .as_ref()
                .and_then(|data| data.get("subtype"))
                .and_then(|subtype| subtype.as_str())
                .filter(|subtype| !subtype.is_empty());
            match subtype {
                Some(subtype) => format!("[result] {subtype}"),
                None => "[result] done".to_string(),
            }
        }
        other => format!("[{other}] {}", text(&event.text)),
    };
    if line.trim().is_empty() {
        return String::new();
    }
    format!("{line}\n")
}

/// Wall-clock limit for one agent precheck. `command -v` and
/// `codex login status` are local checks on the remote host; a silent or hung
/// one must not hold the request (and a connection slot) forever.
const AGENT_PRECHECK_TIMEOUT_MS: u64 = 15_000;
/// The prechecks only print a path or a short status line. Anything larger is
/// not a diagnostic worth quoting into an error.
const AGENT_PRECHECK_MAX_BYTES: usize = 64 * 1024;

/// `agent.run` (M1b-5a): hand one prompt to a remote `codex`, `pi` or custom
/// command and stream it through the task machinery.
///
/// Order: validate (no SSH side effect) → resolve host → build the command with
/// a placeholder prompt path → static host/command rules → `mode: "ask"`
/// approval → reconnect → precheck → upload the prompt → rebuild the command
/// with the real path → task. The static rules and the human decision therefore
/// happen before *any* remote side effect: a denied or unapproved request never
/// connects, uploads or lists the remote home. Once a human approved, the
/// command is not re-checked: the remaining differences from the approved
/// template are the app-generated prompt path and the shell's directory guard,
/// never caller-controlled text.
///
/// The remote prompt file is removed best-effort once the task finished, and
/// eagerly after a failure between the upload and the task start, so a denied
/// or failed request does not leave the prompt behind in the remote home.
/// How an `agent.run` waits for its caller to disconnect while `mode: "ask"`
/// parks the request. The top-level connection watches its reader EOF; an
/// internal delegation (`task.delegate` → child `agent.run`) has no separate
/// connection and waits forever, leaving the leader's cancel cascade to end it.
enum DisconnectWait<'a> {
    Connection {
        reader: &'a mut RequestReader,
        limit: usize,
    },
    Never,
}

impl DisconnectWait<'_> {
    async fn wait(self) {
        match self {
            DisconnectWait::Connection { reader, limit } => {
                wait_for_disconnect(reader, limit).await
            }
            DisconnectWait::Never => std::future::pending::<()>().await,
        }
    }
}

/// Server-internal provenance for a child task started by `task.delegate`.
/// Never deserialized from the wire: only [`run_delegate`] constructs it after
/// validating the parent record and its explicit member list.
struct DelegationOrigin {
    parent_task_id: String,
    parent_root_task_id: Option<String>,
    parent_depth: Option<u32>,
    parent_delegates: Option<Vec<String>>,
    member_id: String,
    created_task_id: Arc<StdMutex<Option<String>>>,
}

/// Member Profile ids a delegated child may still delegate to: the parent's
/// list minus the member itself, cleared once the child reaches the policy's
/// maximum depth.
fn inherited_delegates(
    origin: &DelegationOrigin,
    child_depth: u32,
    max_depth: u32,
) -> Option<Vec<String>> {
    if child_depth >= max_depth {
        return None;
    }
    let remaining: Vec<String> = origin
        .parent_delegates
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|member| member.as_str() != origin.member_id.as_str())
        .cloned()
        .collect();
    (!remaining.is_empty()).then_some(remaining)
}

/// Maximum delegated children per leader task (including terminal ones).
const MAX_DELEGATED_CHILDREN: usize = 6;

/// How long a finishing leader waits for its cancelled children to write their
/// terminal records before it summarizes them as `cancelled` anyway. Bounded,
/// so a stuck child cannot hold the leader's stream open.
const DELEGATED_CHILD_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

/// Poll interval while a finishing leader waits for its children to settle.
const DELEGATED_CHILD_SETTLE_POLL: Duration = Duration::from_millis(50);

/// Validate `delegates` on a leader dispatch and load every member Profile.
/// All failures happen before any connection or task write; an invalid list
/// never starts a run.
fn normalize_delegates(
    context: &PolicyContext,
    params: &AgentRunParams,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
) -> Result<Vec<profiles::AgentProfile>, ()> {
    let leader_id = params
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut seen: Vec<String> = Vec::new();
    let mut members = Vec::with_capacity(params.delegates.len());
    for raw in &params.delegates {
        let member_id = raw.trim();
        if member_id.is_empty() {
            send_error(
                tx,
                id,
                protocol::CODE_VALIDATION,
                "delegates must not contain an empty profile id".into(),
            );
            return Err(());
        }
        if seen.iter().any(|existing| existing == member_id) {
            send_error(
                tx,
                id,
                protocol::CODE_VALIDATION,
                format!("delegates lists profile `{member_id}` more than once"),
            );
            return Err(());
        }
        if leader_id == Some(member_id) {
            send_error(
                tx,
                id,
                protocol::CODE_VALIDATION,
                format!(
                    "profile `{member_id}` cannot be its own delegate; a leader cannot delegate to itself"
                ),
            );
            return Err(());
        }
        match profiles::load_profile(context.data_dir(), member_id) {
            Ok(profile) => {
                seen.push(member_id.to_string());
                members.push(profile);
            }
            Err(error) => {
                send_error(tx, id, error.app_code(), error.message());
                return Err(());
            }
        }
    }
    Ok(members)
}

/// One line, control characters removed and the length bounded, so a profile
/// name or description cannot inject text or newlines into the delegation
/// instructions. Angle brackets are replaced too: a profile description or id
/// is file-editable, and `</delegation>` must not be injectable into the
/// leader prompt.
fn single_line(text: &str, max_chars: usize) -> String {
    let normalized: String = text
        .chars()
        .map(|ch| match ch {
            ch if ch.is_control() => ' ',
            '<' => '‹',
            '>' => '›',
            ch => ch,
        })
        .collect();
    let normalized = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.chars().count() <= max_chars {
        return normalized;
    }
    let mut truncated: String = normalized.chars().take(max_chars).collect();
    truncated.push_str("...");
    truncated
}

/// Append the delegation instructions to the leader prompt (after profile
/// instructions were merged), naming only the members the leader may delegate
/// to and the one `srs task delegate` command shape.
fn append_delegation_block(prompt: &str, members: &[profiles::AgentProfile]) -> String {
    let mut block = String::from("<delegation>\n");
    block.push_str(
        "You are a local leader task and may delegate subtasks to these member profiles, one at a time:\n",
    );
    for member in members {
        let id = single_line(&member.id, 80);
        let name = single_line(&member.name, 80);
        let agent = single_line(&member.agent, 40);
        let description = single_line(member.description.as_deref().unwrap_or(""), 160);
        block.push_str(&format!(
            "- id: {id} | name: {name} | agent: {agent} | description: {description}\n"
        ));
    }
    block.push_str(
        "To delegate one subtask, write its prompt to a file and run:\n  srs task delegate --profile <member-id> --prompt-file <file> [--timeout <seconds>]\n\
The calling task is identified by the SRS_TASK_TOKEN environment variable in this task's environment; run the command from this task so it presents that token. Do not pass --parent-task-id unless you must assert it, and never use another task's id.\n\
Each member runs on this machine as an independent task; the command waits for it to finish and returns its final output, status and exit code.\n\
Delegate one subtask at a time and wait for it to finish before starting the next. Only the member ids listed above are accepted; any other id is refused.\n\
</delegation>",
    );
    format!("{prompt}\n\n{block}")
}

/// Add the task identity environment to a local task invocation. Existing
/// custom variables (`SRS_AGENT_PROMPT_FILE`) are never overridden; the
/// executable's directory is prepended to `PATH` only when `srs` sits beside
/// this bridge binary, so a delegated leader can call `srs task delegate` from
/// a debug build or an installed layout alike.
fn inject_local_task_env(
    invocation: &mut local::LocalInvocation,
    context: &PolicyContext,
    record: &protocol::TaskRecord,
    task_token: Option<&str>,
) {
    let has_key = |invocation: &local::LocalInvocation, key: &str| {
        invocation
            .env
            .iter()
            .any(|(existing, _)| existing.eq_ignore_ascii_case(key))
    };
    for (key, value) in [
        ("SRS_TASK_ID", record.id.clone()),
        (
            "SRS_TASK_DEPTH",
            record.delegation_depth.unwrap_or(0).to_string(),
        ),
        (
            "SRS_DATA_DIR",
            context.data_dir().to_string_lossy().into_owned(),
        ),
    ] {
        if !has_key(invocation, key) {
            invocation.env.push((key.to_string(), value));
        }
    }
    // The caller token belongs to the bridge: an `SRS_TASK_TOKEN` inherited
    // from the bridge's own environment or configured by the user must never
    // override the token of the task that actually runs, so the entry is
    // replaced rather than added only when absent.
    if let Some(token) = task_token {
        invocation
            .env
            .retain(|(key, _)| !key.eq_ignore_ascii_case("SRS_TASK_TOKEN"));
        invocation
            .env
            .push(("SRS_TASK_TOKEN".to_string(), token.to_string()));
    }
    if let Some(dir) = srs_sibling_dir() {
        let mut paths = vec![dir];
        if let Some(current) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&current));
        }
        if let Ok(joined) = std::env::join_paths(&paths) {
            let joined = joined.to_string_lossy().into_owned();
            if let Some(existing) = invocation
                .env
                .iter_mut()
                .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
            {
                existing.1 = joined;
            } else {
                invocation.env.push(("PATH".into(), joined));
            }
        }
    }
}

/// Directory beside the current executable when it holds `srs`, so a local
/// task can invoke the sibling CLI by name.
fn srs_sibling_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let name = if cfg!(windows) { "srs.exe" } else { "srs" };
    dir.join(name).is_file().then(|| dir.to_path_buf())
}

/// Audit a `task.delegate` refusal and answer the client with its error code.
#[allow(clippy::too_many_arguments)]
fn refuse_delegate(
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    entry: &AuditEntry,
    code: &'static str,
    reason: &'static str,
    message: String,
) {
    audit(context, policy, &entry.clone().denied(reason));
    send_error(tx, id, code, message);
}

/// `task.delegate`: one running local leader task delegates one subtask to an
/// explicit member Profile (single-host serial delegation).
///
/// `task.delegate` itself is never parked in the approval queue, but it passes
/// the same static local gates (host rule, command rule, `localMode`) as any
/// local dispatch. The child then runs through the full `agent.run` flow; the
/// child's events go to an independent channel and never reuse the delegate
/// request's id/tx. The request waits for the child to finish and returns its
/// status and exit code; a failed child does not fail the parent on its own.
/// The request must present the caller token the bridge injected into the
/// calling task's environment (`SRS_TASK_TOKEN`): the caller is bound to that
/// task instead of naming itself with `parentTaskId`, so a delegated member
/// cannot delegate with its parent's identity.
#[allow(clippy::too_many_arguments)]
async fn run_delegate(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    delegate_reservations: &DelegateReservations,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    params: protocol::TaskDelegateParams,
) {
    // 1) Bind the request to the calling task through `callerToken`. The token
    // is issued by the bridge for every local task it starts and removed when
    // its stream ends; a missing or unknown token is audited as member_denied.
    let caller_token = params
        .caller_token
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    if caller_token.is_empty() {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "callerToken is required: run `srs task delegate` inside a running local task so it presents that task's SRS_TASK_TOKEN (the bridge sets it for every task it starts)".into(),
        );
        return;
    }
    let caller_id = match resolve_task_token(task_tokens, caller_token) {
        Some(caller_id) => caller_id,
        None => {
            let entry = AuditEntry::request(protocol::METHOD_TASK_DELEGATE, id);
            refuse_delegate(
                context,
                policy,
                tx,
                id,
                &entry,
                protocol::CODE_VALIDATION,
                policy::REASON_DELEGATION_MEMBER_DENIED,
                "callerToken does not match any running local task in this bridge; run `srs task delegate` inside the leader task so it presents that task's SRS_TASK_TOKEN".into(),
            );
            return;
        }
    };
    // A supplied `parentTaskId` is only an assertion: it must name the same
    // task the token was issued for.
    if let Some(requested) = params
        .parent_task_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if requested != caller_id {
            let entry = AuditEntry::request(protocol::METHOD_TASK_DELEGATE, id);
            refuse_delegate(
                context,
                policy,
                tx,
                id,
                &entry,
                protocol::CODE_VALIDATION,
                policy::REASON_DELEGATION_MEMBER_DENIED,
                format!(
                    "callerToken belongs to task {caller_id} but parentTaskId asks for {requested}; a task can only delegate for itself"
                ),
            );
            return;
        }
    }
    let profile_id = params.profile_id.trim().to_string();
    if profile_id.is_empty() {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "profileId must not be empty".into(),
        );
        return;
    }
    if let Err(message) = adapters::validate_prompt(&params.prompt) {
        send_error(tx, id, protocol::CODE_VALIDATION, message);
        return;
    }
    // 2) Caller record; the token registry only holds streaming tasks, but the
    // record may be finalizing, so its status is checked as well.
    let parent = match repository.get(&caller_id) {
        Ok(parent) => parent,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    let entry = AuditEntry::request(protocol::METHOD_TASK_DELEGATE, id)
        .with_host(&parent.host_id)
        .with_task(&parent.id);
    // 3) The calling leader task must still be running.
    if parent.status != "running" {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_PARENT_NOT_RUNNING,
            format!(
                "Parent task {} is not running (status: {}); only a running leader task can delegate subtasks",
                parent.id, parent.status
            ),
        );
        return;
    }
    // 4) P1 delegation is local-host only.
    if parent.host_id != runtime_registry::LOCAL_HOST_ID {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_NOT_LOCAL,
            format!(
                "Delegation is only supported for tasks on the local host; parent task {} ran on host `{}`",
                parent.id, parent.host_id
            ),
        );
        return;
    }
    // 5) Local host switch and static gates.
    match local::enabled(state) {
        Ok(true) => {}
        Ok(false) => {
            refuse_delegate(
                context,
                policy,
                tx,
                id,
                &entry,
                protocol::CODE_NOT_FOUND,
                policy::REASON_DELEGATION_NOT_LOCAL,
                LOCAL_HOST_UNAVAILABLE.to_string(),
            );
            return;
        }
        Err(message) => {
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            return;
        }
    }
    let name = local::display_name(state);
    let delegate_command = format!("srs task delegate --profile {profile_id}");
    let gates = policy
        .check_host(runtime_registry::LOCAL_HOST_ID, &name)
        .and_then(|()| policy.check_command(&delegate_command))
        .and_then(|()| policy.check_local_method(protocol::METHOD_TASK_DELEGATE));
    if let Err(denial) = gates {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, id, &denial);
        return;
    }
    // 6) Depth limit (policy maxDelegationDepth, default 1, hard cap 2).
    let child_depth = parent.delegation_depth.unwrap_or(0) + 1;
    let max_depth = policy.max_delegation_depth();
    if child_depth > max_depth {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_DEPTH,
            format!(
                "Delegation depth {child_depth} exceeds the allowed maximum of {max_depth} (agent-policy.json maxDelegationDepth; default 1)"
            ),
        );
        return;
    }
    // 7) Member must be explicitly listed on the parent and not the leader itself.
    let leader_id = parent.profile_id.as_deref().map(str::trim);
    if leader_id == Some(profile_id.as_str()) {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_MEMBER_DENIED,
            format!(
                "Profile `{profile_id}` cannot delegate to itself; self-delegation is not allowed"
            ),
        );
        return;
    }
    let listed = parent
        .delegates
        .as_deref()
        .is_some_and(|delegates| delegates.iter().any(|member| member.trim() == profile_id));
    if !listed {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_MEMBER_DENIED,
            format!(
                "Profile `{profile_id}` is not in the leader task's delegates list; dispatch the leader with --delegate {profile_id} to allow it"
            ),
        );
        return;
    }
    let member = match profiles::load_profile(context.data_dir(), &profile_id) {
        Ok(member) => member,
        Err(error) => {
            audit(
                context,
                policy,
                &entry.clone().denied(policy::REASON_DELEGATION_MEMBER_DENIED),
            );
            send_error(tx, id, error.app_code(), error.message());
            return;
        }
    };
    // 8) Serial delegation: reserve the parent before the child record can
    // exist. The reservation insert is one critical section, so a concurrent
    // request for the same leader is refused BUSY instead of racing past the
    // serial/count checks while no child record exists yet. The guard is held
    // until this request returns, on every path.
    let _reservation = match DelegateReservation::reserve(delegate_reservations, &parent.id) {
        Some(reservation) => reservation,
        None => {
            refuse_delegate(
                context,
                policy,
                tx,
                id,
                &entry,
                protocol::CODE_VALIDATION,
                policy::REASON_DELEGATION_BUSY,
                format!(
                    "Leader task {} already has a delegation in flight; delegation is serial, wait for it to finish before delegating the next subtask",
                    parent.id
                ),
            );
            return;
        }
    };
    let scan_root = context.data_dir().join(TASKS_DIR);
    let scan_parent = parent.id.clone();
    let children = match tokio::task::spawn_blocking(move || {
        tasks::list_child_task_records(&scan_root, &scan_parent)
    })
    .await
    {
        Ok(Ok(children)) => children,
        Ok(Err(message)) => {
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            return;
        }
        Err(error) => {
            send_error(
                tx,
                id,
                protocol::CODE_INTERNAL,
                format!("Could not list delegated children: {error}"),
            );
            return;
        }
    };
    if let Some(running) = children.iter().find(|child| child.status == "running") {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_BUSY,
            format!(
                "Leader task {} already has a running delegated child ({}); delegation is serial, wait for it to finish before delegating the next subtask",
                parent.id, running.id
            ),
        );
        return;
    }
    if children.len() >= MAX_DELEGATED_CHILDREN {
        refuse_delegate(
            context,
            policy,
            tx,
            id,
            &entry,
            protocol::CODE_VALIDATION,
            policy::REASON_DELEGATION_LIMIT,
            format!(
                "Leader task {} already has {} delegated children; at most {} are allowed per leader task",
                parent.id,
                children.len(),
                MAX_DELEGATED_CHILDREN
            ),
        );
        return;
    }
    // 9) Timeout: the child may not outlive the leader's own remaining time.
    let child_timeout =
        match delegated_timeout_against_parent(&parent, params.timeout_sec, tasks::now_millis()) {
            Ok(timeout) => timeout,
            Err(()) => {
                refuse_delegate(
                    context,
                    policy,
                    tx,
                    id,
                    &entry,
                    protocol::CODE_VALIDATION,
                    policy::REASON_DELEGATION_EXPIRED,
                    format!(
                        "Parent task {} has no time left: its {}s timeout expired, so no subtask can be delegated",
                        parent.id,
                        parent.timeout_sec.unwrap_or_default()
                    ),
                );
                return;
            }
        };
    // 10) Working directory: explicit request, else the parent's directory.
    let requested_cwd = params
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let cwd = requested_cwd.or_else(|| parent.cwd.clone());
    let child_params = AgentRunParams {
        host: runtime_registry::LOCAL_HOST_ID.to_string(),
        agent: member.agent.clone(),
        prompt: params.prompt,
        cwd,
        model: None,
        sandbox: None,
        custom_command: None,
        shell: None,
        timeout_sec: child_timeout,
        profile_id: Some(member.id.clone()),
        delegates: Vec::new(),
    };
    // The child's stream goes to an independent channel that is drained here:
    // the delegate request id/tx are never reused for child events. The last
    // error event (if the child never started) is kept to answer this request.
    let (child_tx, mut child_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let child_failure: Arc<StdMutex<Option<(String, String)>>> = Arc::new(StdMutex::new(None));
    let drain_failure = Arc::clone(&child_failure);
    let drain = tokio::spawn(async move {
        while let Some(line) = child_rx.recv().await {
            if let Ok(envelope) = serde_json::from_slice::<Envelope>(&line) {
                if let Event::Error { code, message } = envelope.event {
                    let mut slot = drain_failure
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if slot.is_none() {
                        *slot = Some((code, message));
                    }
                }
            }
        }
    });
    audit(context, policy, &entry.clone().allowed(policy::REASON_ALLOWED));
    let created_task_id = Arc::new(StdMutex::new(None));
    let origin = DelegationOrigin {
        parent_task_id: parent.id.clone(),
        parent_root_task_id: parent.root_task_id.clone(),
        parent_depth: parent.delegation_depth,
        parent_delegates: parent.delegates.clone(),
        member_id: member.id.clone(),
        created_task_id: Arc::clone(&created_task_id),
    };
    run_agent(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        &child_tx,
        id,
        DisconnectWait::Never,
        Some(origin),
        child_params,
    )
    .await;
    drop(child_tx);
    let _ = drain.await;
    let child_id = created_task_id
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let Some(child_id) = child_id else {
        let captured = child_failure
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let (code, message) = captured.unwrap_or_else(|| {
            (
                protocol::CODE_INTERNAL.to_string(),
                "task.delegate did not start a child task".to_string(),
            )
        });
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry).with_reason(policy::REASON_DELEGATION_DENIED),
        );
        send_error(tx, id, &code, message);
        return;
    };
    let child = match repository.get(&child_id) {
        Ok(child) => child,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    let completion = AuditEntry::completion(&entry).with_task(&child.id);
    let completion = if child.status == "cancelled" {
        completion
            .with_reason(policy::REASON_CANCELLED)
            .with_exit(None, false)
    } else {
        completion.with_exit(child.exit_code, child.status == "timeout")
    };
    audit(context, policy, &completion);
    send_result(
        tx,
        id,
        serde_json::json!({
            "childTaskId": child.id,
            "status": child.status,
            "exitCode": child.exit_code,
            "profileId": member.id,
            "profileName": member.name,
        }),
    );
}

async fn run_agent(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    disconnect: DisconnectWait<'_>,
    origin: Option<DelegationOrigin>,
    params: AgentRunParams,
) {
    // A stored profile (P0 profiles) fills what this request left out and puts
    // its instructions in front of the prompt. It is resolved *before* parsing
    // and before any host work, so an unusable profile is reported as such and
    // never opens a connection.
    let mut params = params;
    let agent_profile = match resolve_agent_profile(context, &mut params, tx, id) {
        Ok(agent_profile) => agent_profile,
        Err(()) => return,
    };
    // A local run starts an argv on this machine instead of a shell template, so
    // the remote-only rule ("a built-in agent needs POSIX redirection or command
    // substitution") must not refuse it. Nothing below this point sees a local
    // host.
    let local_run = local::is_local_host(&params.host);
    // Explicit delegation (P1): only the local host supports it. Validation and
    // member profile loading happen here, before any host connection or disk
    // write, and before the prompt size check on the combined text.
    if !params.delegates.is_empty() && !local_run {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            format!(
                "Delegation is only supported on the local host; host `{}` cannot dispatch delegates",
                params.host.trim()
            ),
        );
        return;
    }
    if local_run && !params.delegates.is_empty() {
        let members = match normalize_delegates(context, &params, tx, id) {
            Ok(members) => members,
            Err(()) => return,
        };
        params.delegates = members.iter().map(|member| member.id.clone()).collect();
        params.prompt = append_delegation_block(&params.prompt, &members);
        if let Err(message) = adapters::validate_prompt(&params.prompt) {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    }
    let parsed = params_for_validation(&params, local_run);
    let mut request = match adapters::AgentRequest::parse(&parsed) {
        Ok(request) => request,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    if local_run {
        run_agent_local(
            state,
            repository,
            context,
            policy,
            cancel,
            task_tokens,
            tx,
            id,
            disconnect,
            origin,
            params,
            request,
            agent_profile,
        )
        .await;
        return;
    }
    // A blank cwd means the shared session directory below the remote home.
    // The policy and the human see that relative name; the upload resolves it
    // to an absolute path below, before the command is built.
    if request.cwd.is_none() {
        request.cwd = Some(adapters::SESSION_DIR.to_string());
    }
    let profile = match resolve_host(state, &params.host, tx, id) {
        Some(profile) => profile,
        None => return,
    };
    // The real path only exists after the upload, but the policy and the human
    // must see a complete command first. The placeholder is one plain path
    // segment, so the template is the real command with only the path swapped.
    let body_template = match request.command_body(adapters::PROMPT_PLACEHOLDER) {
        Ok(command) => command,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let entry = AuditEntry::request(protocol::METHOD_AGENT_RUN, id)
        .with_host(&profile.id)
        .with_agent(request.kind.as_str())
        .with_prompt(&request.prompt)
        .with_command(&body_template)
        .with_cwd(request.cwd.as_deref());
    if let Err(denial) = policy.check_host(&profile.id, &profile.name) {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, id, &denial);
        return;
    }
    if let Err(denial) = policy.check_command(&body_template) {
        audit(context, policy, &entry.clone().denied(denial.reason()));
        send_denial(tx, id, &denial);
        return;
    }
    let display = request.approval_display(&profile.name);
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::remote(&profile),
        Some(&body_template),
        request.cwd.as_deref(),
        None,
        None,
        Some(&display),
        disconnect.wait(),
    )
    .await;
    if approval != Approval::Approved {
        // Nothing was connected or uploaded yet: the refusal is the whole
        // outcome.
        return;
    }
    // The approval may have parked the request for a while, so the session is
    // re-established here instead of being opened before the wait.
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            context,
            policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        send_error(tx, id, classify(&message), message);
        return;
    }
    let login_path = match precheck_remote_agent(state, &profile.id, request.kind).await {
        Ok(path) => path,
        Err((code, message)) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason(code),
            );
            send_error(tx, id, code, message);
            return;
        }
    };
    // The default is a relative name anchored at the remote home. Resolve and
    // create it only after the policy and the human agreed on the request, so
    // the command runs in a real absolute path instead of whatever directory
    // the bridge happened to start in.
    if request.cwd.as_deref() == Some(adapters::SESSION_DIR) {
        match adapters::ensure_session_directory(state, &profile.id).await {
            Ok(directory) => request.cwd = Some(directory),
            Err(message) => {
                audit(
                    context,
                    policy,
                    &AuditEntry::completion(&entry).with_reason("session_dir_failed"),
                );
                send_error(tx, id, protocol::CODE_INTERNAL, message);
                return;
            }
        }
    }
    let prompt_path = match adapters::upload_prompt(state, &profile.id, &request.prompt).await {
        Ok(path) => path,
        Err(message) => {
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason("prompt_upload_failed"),
            );
            send_error(tx, id, protocol::CODE_INTERNAL, message);
            return;
        }
    };
    let body = match request.command_body(&prompt_path) {
        Ok(body) => body,
        Err(message) => {
            // Uploaded but not run: remove the file now, before answering.
            adapters::remove_prompt(state, &profile.id, &prompt_path).await;
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason("prompt_command_failed"),
            );
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    let remote_command = match request.remote_command(&prompt_path) {
        Ok(command) => command,
        Err(message) => {
            adapters::remove_prompt(state, &profile.id, &prompt_path).await;
            audit(
                context,
                policy,
                &AuditEntry::completion(&entry).with_reason("prompt_command_failed"),
            );
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    // The precheck may have found the CLI through the login shell's `PATH`
    // (nvm, `~/.pi/agent/bin`). The task shell is non-interactive, so run with
    // that same `PATH`; the probe and the dispatch then see one environment.
    let remote_command = adapters::with_login_path(&remote_command, login_path.as_deref());
    // The admission line names the command that *actually* runs, now that the
    // real prompt path and the login `PATH` are known. The record keeps this same
    // line (`PATH=...` included), so its digest and `record.command` — what
    // `task status` shows — cannot drift apart; only the `cd` stays a separate
    // field, because it is a separate shell prefix.
    let admitted = adapters::with_login_path(&body, login_path.as_deref());
    let entry = entry
        .with_command(&admitted)
        .with_cwd(request.cwd.as_deref());
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    // The prompt path is part of the recorded command, so `task status`/`task
    // logs` show which file the CLI read; the prompt text stays out of the
    // record and the log. The stored line is the admitted one, `PATH=...`
    // included, so it is byte-for-byte what the audit line hashes. The adapter's
    // own parameters are persisted beside it so the Agents page's "run again"
    // can put them back into the compose form; they are not enough for a retry,
    // because the prompt itself is deliberately never written to a record.
    let draft = TaskDraft {
        host_id: profile.id.clone(),
        host: params.host.trim().to_string(),
        command: admitted.clone(),
        cwd: request.cwd,
        // The record names the adapter so the Agents page can tell its own
        // tasks from the ordinary ones.
        agent: Some(request.kind.as_str().to_string()),
        shell: Some(request.shell.as_str().to_string()),
        timeout_sec: request.timeout_sec,
        model: request.model.clone(),
        sandbox: Some(request.sandbox.as_str().to_string()),
        custom_command: request.custom_command.clone(),
        // Which stored profile (and which revision of it) produced this task.
        // Metadata only: the instructions are part of the prompt, and a prompt
        // is never persisted.
        profile_id: agent_profile.as_ref().map(|profile| profile.id.clone()),
        profile_revision: agent_profile.as_ref().map(|profile| profile.revision),
        profile_name: agent_profile.as_ref().map(|profile| profile.name.clone()),
        retry_of: None,
        // `agent.run` also stays on the SSH streaming runtime in this slice.
        ..TaskDraft::default()
    };
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Ssh(remote_command),
        timeout_of(request.timeout_sec),
        &entry,
        // The adapter started its CLI in JSONL mode; the parser knows that
        // dialect. `custom` stays text.
        request.kind.stream_format(),
        origin,
    )
    .await;
    adapters::spawn_prompt_cleanup(Arc::clone(state), profile.id.clone(), prompt_path);
}

/// A local custom prompt file that is removed unless it was handed to the task.
///
/// Every failure between [`local::create_prompt_file`] and the run has to leave
/// no prompt behind, so the removal is tied to the scope instead of to each
/// return path. Once the task stream owns the file the caller takes it out and
/// schedules the cleanup after the run.
#[derive(Default)]
struct PromptFileGuard(Option<PathBuf>);

impl PromptFileGuard {
    fn take(&mut self) -> Option<PathBuf> {
        self.0.take()
    }
}

impl Drop for PromptFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            local::remove_prompt_file(&path);
        }
    }
}

/// `agent.run` when the host is the synthetic local host (P0.2).
///
/// A built-in agent is started as an argv on this machine — the same program and
/// flags the remote template uses, with no shell in between — and the prompt
/// reaches the CLI the way that CLI reads it (stdin, or one positional
/// argument). `custom` is the one kind that needs a shell, because its command
/// text *is* caller shell syntax: it runs through the shell the request names
/// with the prompt in a private file named by `SRS_AGENT_PROMPT_FILE`.
///
/// The gates are the ones a remote dispatch runs, in the same order — host
/// rules, command rules, then the `localMode` gate, then `mode: "ask"` — and
/// the audit line and record name the program and its flags with `<prompt>` in
/// place of the prompt, so no prompt ever reaches a record or an audit line. No
/// session is opened and no precheck is run: a missing CLI fails the spawn like
/// any other local process.
///
/// A `custom` prompt file is written only after those gates and the approval
/// allowed the request, so a refusal leaves nothing on disk; the invocation
/// that policy and the approval see carries [`local::PROMPT_FILE_DISPLAY`] in
/// place of the path.
#[allow(clippy::too_many_arguments)]
async fn run_agent_local(
    state: &Arc<AppState>,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    policy: &Policy,
    cancel: &CancelRegistry,
    task_tokens: &TaskTokenRegistry,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    disconnect: DisconnectWait<'_>,
    origin: Option<DelegationOrigin>,
    params: AgentRunParams,
    mut request: adapters::AgentRequest,
    agent_profile: Option<profiles::AgentProfile>,
) {
    if !local_host_enabled(state, tx, id) {
        return;
    }
    let name = local::display_name(state);
    // The default is `~/.srs/sessions`, created here; an explicit cwd must be an
    // absolute existing directory, because the app's own working directory must
    // not decide where an agent runs.
    let cwd = match local::resolve_cwd(request.cwd.as_deref()) {
        Ok(cwd) => cwd,
        Err(message) => {
            send_error(tx, id, protocol::CODE_VALIDATION, message);
            return;
        }
    };
    // Only `custom` runs through a shell, so only it reads the request's `shell`;
    // a built-in agent keeps the canonical name it was parsed with (the prompt is
    // an argv, and no shell exists to run it).
    let shell = if request.kind == adapters::AgentKind::Custom {
        match params
            .shell
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            None => local::default_shell(),
            Some(raw) => match RemoteShell::parse(Some(raw)) {
                Ok(shell) => shell,
                Err(message) => {
                    send_error(tx, id, protocol::CODE_VALIDATION, message);
                    return;
                }
            },
        }
    } else {
        request.shell
    };
    // What policy, the approval and the record see. For `custom` this is a
    // **preview** invocation: the prompt file is written only after the gates
    // and the approval allowed the run, so the command built here names
    // `<prompt file>` instead of a real path. A refused or unapproved request
    // therefore leaves no prompt on disk.
    let invocation = if request.kind == adapters::AgentKind::Custom {
        let command = request.custom_command.as_deref().unwrap_or_default();
        match local::custom_invocation(
            shell,
            command,
            local::PROMPT_FILE_DISPLAY,
            Some(Path::new(&cwd)),
        ) {
            Ok(invocation) => invocation,
            Err(message) => {
                send_error(tx, id, protocol::CODE_VALIDATION, message);
                return;
            }
        }
    } else {
        match local::agent_invocation(
            request.kind,
            &request.prompt,
            request.model.as_deref(),
            request.sandbox,
            Some(Path::new(&cwd)),
        )
        // Windows cannot start `pi`/`codex`/`cursor-agent` by name: an npm
        // global install puts a `.cmd` shim there, which `CreateProcess` never
        // finds. Resolving it to a program plus argv keeps the prompt an argv
        // (no `cmd.exe /c` re-parsing). `custom` keeps its shell and does not
        // come through here.
        .and_then(local::resolve_agent_invocation)
        {
            Ok(invocation) => invocation,
            Err(message) => {
                send_error(tx, id, protocol::CODE_VALIDATION, message);
                return;
            }
        }
    };
    // What policy, the approval and the record see: the program and its flags,
    // with `<prompt>` where the prompt travels, never the prompt itself.
    let display = invocation.display.clone();
    let entry = AuditEntry::request(protocol::METHOD_AGENT_RUN, id)
        .with_host(runtime_registry::LOCAL_HOST_ID)
        .with_agent(request.kind.as_str())
        .with_prompt(&request.prompt)
        .with_command(&display)
        .with_cwd(Some(&cwd));
    if !check_local_gates(context, policy, tx, &entry, &name, &display) {
        return;
    }
    let approval_display = request.local_approval_display(&name);
    let approval = request_approval(
        context,
        policy,
        tx,
        &entry,
        ApprovalTarget::local(runtime_registry::LOCAL_HOST_ID, &name),
        Some(&display),
        Some(&cwd),
        None,
        None,
        Some(&approval_display),
        disconnect.wait(),
    )
    .await;
    if approval != Approval::Approved {
        return;
    }
    // A delegated child can wait a long time in the approval queue while its
    // parent finishes or is stopped. Re-bind it to the parent once the approval
    // is in: a terminal parent must not start an orphan, and the child timeout
    // is re-clamped to the parent's remaining time (it may only get shorter).
    if let Some(origin) = origin.as_ref() {
        let parent = match repository.get(&origin.parent_task_id) {
            Ok(parent) if parent.status == "running" => parent,
            Ok(parent) => {
                send_error(
                    tx,
                    id,
                    protocol::CODE_VALIDATION,
                    format!(
                        "Parent task {} is not running any more (status: {}); the delegated subtask was not started",
                        parent.id, parent.status
                    ),
                );
                return;
            }
            Err(_) => {
                send_error(
                    tx,
                    id,
                    protocol::CODE_VALIDATION,
                    format!(
                        "Parent task {} is not running any more; the delegated subtask was not started",
                        origin.parent_task_id
                    ),
                );
                return;
            }
        };
        match delegated_timeout_against_parent(&parent, request.timeout_sec, tasks::now_millis()) {
            Ok(timeout) => request.timeout_sec = timeout,
            Err(()) => {
                send_error(
                    tx,
                    id,
                    protocol::CODE_VALIDATION,
                    format!(
                        "Parent task {} has no time left; the delegated subtask was not started",
                        parent.id
                    ),
                );
                return;
            }
        }
    }
    audit(
        context,
        policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    // Admitted, so `custom` gets its prompt file now and the invocation that
    // runs names the real path. The guard removes the file on every early
    // return below; once the task stream owns it, the caller schedules the
    // cleanup after the run.
    let mut prompt_file = PromptFileGuard::default();
    let invocation = if request.kind == adapters::AgentKind::Custom {
        let path = match local::create_prompt_file(context.data_dir(), &request.prompt) {
            Ok(path) => path,
            Err(message) => {
                send_error(tx, id, protocol::CODE_INTERNAL, message);
                return;
            }
        };
        let real_path = path.to_string_lossy().into_owned();
        prompt_file.0 = Some(path);
        let command = request.custom_command.as_deref().unwrap_or_default();
        match local::custom_invocation(shell, command, &real_path, Some(Path::new(&cwd))) {
            Ok(invocation) => invocation,
            Err(message) => {
                send_error(tx, id, protocol::CODE_VALIDATION, message);
                return;
            }
        }
    } else {
        invocation
    };
    let draft = TaskDraft {
        host_id: runtime_registry::LOCAL_HOST_ID.to_string(),
        host: params.host.trim().to_string(),
        command: display.clone(),
        cwd: Some(cwd),
        agent: Some(request.kind.as_str().to_string()),
        shell: Some(shell.as_str().to_string()),
        timeout_sec: request.timeout_sec,
        model: request.model.clone(),
        sandbox: Some(request.sandbox.as_str().to_string()),
        custom_command: request.custom_command.clone(),
        // Metadata only, like the remote record: the instructions are part of the
        // prompt, and a prompt is never persisted.
        profile_id: agent_profile.as_ref().map(|profile| profile.id.clone()),
        profile_revision: agent_profile.as_ref().map(|profile| profile.revision),
        profile_name: agent_profile.as_ref().map(|profile| profile.name.clone()),
        retry_of: None,
        // The leader's explicit member list (P1); a child's list comes from
        // `origin` instead, and ordinary runs leave this absent.
        delegates: (!params.delegates.is_empty()).then(|| params.delegates.clone()),
        ..TaskDraft::default()
    };
    run_task_stream(
        state,
        repository,
        context,
        policy,
        cancel,
        task_tokens,
        tx,
        id,
        draft,
        TaskExec::Local(invocation),
        timeout_of(request.timeout_sec),
        &entry,
        // The same dialect the remote adapter starts its CLI in; `custom` is
        // text.
        request.kind.stream_format(),
        origin,
    )
    .await;
    // The task is over: the prompt file is removed off the request path.
    if let Some(path) = prompt_file.take() {
        local::spawn_prompt_cleanup(path);
    }
}

/// The parameters [`adapters::AgentRequest::parse`] validates for a request to
/// `host`.
///
/// A local run starts an argv on this machine instead of a shell template, so
/// the remote-only rule ("a built-in agent needs POSIX redirection or command
/// substitution, use `custom` for cmd/powershell") must not refuse it: the copy
/// that is validated names no shell. The caller's value stays in the request
/// itself, because a local `custom` run does go through the shell it named.
fn params_for_validation(params: &AgentRunParams, local: bool) -> AgentRunParams {
    let mut copy = params.clone();
    if local {
        copy.shell = None;
    }
    copy
}

/// Resolve the Agent Profile a request named and apply it to `params` in place.
///
/// `Ok(None)` means the request named no profile (absent or blank), which keeps
/// every pre-profile caller exactly as it was. `Err(())` means the error has
/// already been sent and the caller must return before touching a host: an
/// unknown id is `not_found`, an unusable store file `ECONFLICT` and an
/// unreadable one `internal`, so a profile problem never becomes an SSH dial.
fn resolve_agent_profile(
    context: &PolicyContext,
    params: &mut AgentRunParams,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
) -> Result<Option<profiles::AgentProfile>, ()> {
    let Some(profile_id) = params
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|profile_id| !profile_id.is_empty())
    else {
        return Ok(None);
    };
    // `context.data_dir()` is the root the App reads and writes
    // `agent-profiles.json` in through the `agent_profile_*` commands.
    let profile = match profiles::load_profile(context.data_dir(), profile_id) {
        Ok(profile) => profile,
        Err(error) => {
            send_error(tx, id, error.app_code(), error.message());
            return Err(());
        }
    };
    apply_profile_defaults(params, &profile);
    // A profile without instructions changes nothing about the prompt, so the
    // adapter's own size check (and its message) stays exactly as it was.
    if profile.instructions.trim().is_empty() {
        return Ok(Some(profile));
    }
    let injected = profiles::compose_prompt(&profile, &params.prompt);
    // Otherwise the caps apply to what the remote CLI actually reads, so they
    // are checked against the combined text, with a message that names both
    // halves instead of blaming a task prompt the caller may have written short.
    if let Err(error) = profiles::check_injected_prompt(&injected) {
        send_error(tx, id, error.app_code(), error.message());
        return Err(());
    }
    params.prompt = injected;
    Ok(Some(profile))
}

/// Fill the fields `params` left out from `profile`.
///
/// A field the request sent always wins, and a blank optional field is "not
/// provided" — the same way `cwd` has always been read. The merged request is
/// validated by [`adapters::AgentRequest::parse`] afterwards, so a combination
/// the adapters refuse (a non-POSIX shell for a built-in agent, `custom` without
/// a command, …) is refused there and never silently repaired.
fn apply_profile_defaults(params: &mut AgentRunParams, profile: &profiles::AgentProfile) {
    if params.agent.trim().is_empty() {
        params.agent = profile.agent.clone();
    }
    if field_is_blank(params.model.as_deref()) {
        params.model = profile.model.clone();
    }
    if field_is_blank(params.sandbox.as_deref()) {
        params.sandbox = Some(profile.sandbox.clone());
    }
    if field_is_blank(params.shell.as_deref()) {
        params.shell = Some(profile.shell.clone());
    }
    if field_is_blank(params.cwd.as_deref()) {
        params.cwd = profile.cwd.clone();
    }
    if params.timeout_sec.is_none() {
        params.timeout_sec = profile.timeout_sec;
    }
    // `customCommand` exists only for `agent=custom`, so it is inherited only
    // when the run that results *is* `custom`. A request that names another
    // agent explicitly keeps that agent and its own command instead of failing
    // on a command the profile had paired with a different one.
    let effective_custom = matches!(
        adapters::AgentKind::parse(&params.agent),
        Ok(adapters::AgentKind::Custom)
    );
    if effective_custom && field_is_blank(params.custom_command.as_deref()) {
        params.custom_command = profile.custom_command.clone();
    }
}

/// True when an optional request field carries no value.
fn field_is_blank(value: Option<&str>) -> bool {
    value.map(str::trim).unwrap_or_default().is_empty()
}

/// Check that the remote CLI exists and, for codex, is logged in. Returns the
/// login shell's `PATH` when the plain precheck missed a profile-only install,
/// so the caller can run the task with the environment the probe used.
async fn precheck_remote_agent(
    state: &AppState,
    connection_id: &str,
    kind: adapters::AgentKind,
) -> Result<Option<String>, (&'static str, String)> {
    let Some(binary) = kind.precheck_binary() else {
        // `custom` is not prechecked: the caller owns that command and the
        // remote shell reports its own failure.
        return Ok(None);
    };
    let result = commands::exec(
        state,
        connection_id.to_string(),
        adapters::command_v_command(binary),
        Some(AGENT_PRECHECK_TIMEOUT_MS),
        Some(AGENT_PRECHECK_MAX_BYTES),
    )
    .await
    .map_err(|message| {
        (
            classify(&message),
            format!("The remote agent precheck (`command -v {binary}`) could not run: {message}"),
        )
    })?;
    // The runtime probe can find a CLI through `$SHELL -ilc` that the task's
    // non-interactive shell does not see (nvm, `~/.pi/agent/bin`). Try the same
    // fallback here, and remember the `PATH` so the dispatch can use it.
    let login_path = if result.code == Some(0) {
        None
    } else {
        let lookup = commands::exec(
            state,
            connection_id.to_string(),
            runtime_registry::login_shell_lookup_command(binary),
            Some(AGENT_PRECHECK_TIMEOUT_MS),
            Some(AGENT_PRECHECK_MAX_BYTES),
        )
        .await
        .map_err(|message| {
            (
                classify(&message),
                format!(
                    "The remote agent precheck (`command -v {binary}` and its login-shell fallback) could not run: {message}"
                ),
            )
        })?;
        match runtime_registry::parse_login_shell_lookup(&lookup.stdout) {
            Some(found) if found.binary.is_some() => Some(found.path),
            _ => {
                return Err((
                    protocol::CODE_AGENT_NOT_INSTALLED,
                    format!(
                        "agent_not_installed: the `{binary}` CLI is not available on the remote host through the task PATH or the login shell (precheck `command -v {binary}` exited with {}). Install it there or use agent=custom",
                        describe_exit_code(result.code)
                    ),
                ));
            }
        }
    };
    if kind == adapters::AgentKind::Codex {
        let status = commands::exec(
            state,
            connection_id.to_string(),
            adapters::with_login_path(
                adapters::CODEX_LOGIN_STATUS_COMMAND,
                login_path.as_deref(),
            ),
            Some(AGENT_PRECHECK_TIMEOUT_MS),
            Some(AGENT_PRECHECK_MAX_BYTES),
        )
        .await
        .map_err(|message| {
            (
                classify(&message),
                format!("The remote `codex login status` precheck could not run: {message}"),
            )
        })?;
        if status.code != Some(0) {
            return Err((
                protocol::CODE_AGENT_NOT_LOGGED_IN,
                format!(
                    "agent_not_logged_in: `codex login status` exited with {} on the remote host ({}). Run `codex login` there first",
                    describe_exit_code(status.code),
                    adapters::precheck_diagnostic(&status.stdout, &status.stderr)
                ),
            ));
        }
    }
    Ok(login_path)
}

fn describe_exit_code(code: Option<u32>) -> String {
    code.map_or_else(|| "no status".to_string(), |code| format!("status {code}"))
}

// ------------------------------------------- gated runtime probe / model list
//
// `runtimes.list --probe`, `runtimes.models` and the two local probes are
// reachable from the bridge (`run_runtimes_models`, `run_runtimes_list`) and
// from the Tauri commands (`agent_runtime_models`, `agent_runtimes_probe`,
// `agent_runtimes_probe_local`). The gates, the audit trail and the execution
// live here so both transports run the exact same checks in the exact same
// order; the callers only translate the answer into their own error vocabulary.

/// One gated runtime call's failure: a protocol error code and fixed text.
///
/// The bridge forwards both fields to `send_error`; the Tauri commands map
/// `code` onto their own error vocabulary. The message never contains CLI
/// output, paths or account names.
#[derive(Debug)]
pub(crate) struct CheckedError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
}

impl CheckedError {
    fn fixed(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn denial(denial: &policy::Denial) -> Self {
        Self {
            code: denial.code(),
            message: denial.message().to_string(),
        }
    }

    fn classified(message: String) -> Self {
        let code = classify(&message);
        Self { code, message }
    }
}

impl From<CheckedError> for runtime_models::ModelError {
    fn from(error: CheckedError) -> Self {
        Self {
            code: error.code,
            message: error.message,
        }
    }
}

impl From<runtime_models::ModelError> for CheckedError {
    fn from(error: runtime_models::ModelError) -> Self {
        Self {
            code: error.code,
            message: error.message,
        }
    }
}

/// Load the policy for one gated runtime call, failing closed.
///
/// A policy file that exists but cannot be used refuses the call, and the deny
/// row is written regardless of the (unreadable) audit flag: a broken policy is
/// exactly when a trail matters most. This mirrors the bridge's `dispatch`
/// handling of `context.load()`. `request_entry` is the row the caller already
/// shaped (host, fixed command digest, agent); only the reason is added.
fn load_policy_fail_closed(
    context: &PolicyContext,
    request_entry: &AuditEntry,
) -> Result<Policy, CheckedError> {
    context.load().map_err(|error| {
        context.record(&request_entry.clone().denied(policy::REASON_POLICY_ERROR));
        CheckedError::fixed(policy::CODE_POLICY_ERROR, error.message())
    })
}

/// List the real model ids for `agent` on `host`, gated and audited.
///
/// Shared by the bridge `runtimes.models` and the Tauri `agent_runtime_models`.
/// The order is fixed: the host must not be empty, the agent must resolve to a
/// fixed listing, the policy is loaded (fail closed), and only then do the
/// local or remote gates run — before any process or SSH session. The answer's
/// `host_id` is the resolved saved profile id (`profile.id`) or `"local"`,
/// never the raw lookup name.
pub(crate) async fn runtime_models_checked(
    state: &Arc<AppState>,
    data_dir: &Path,
    request_id: &str,
    host: &str,
    agent: &str,
) -> Result<runtime_models::RuntimeModels, runtime_models::ModelError> {
    let host = host.trim();
    if host.is_empty() {
        return Err(CheckedError::fixed(protocol::CODE_VALIDATION, "Host must not be empty").into());
    }
    let listing = runtime_models::resolve_listing(agent).map_err(CheckedError::from)?;
    let command = listing.command_line();
    let context = PolicyContext::new(data_dir);
    let local_host = local::is_local_host(host);
    // Before the profile is resolved the row can only name the caller's host
    // text; it never records the agent output or the command text.
    let looked_up = AuditEntry::request(protocol::METHOD_RUNTIMES_MODELS, request_id)
        .with_host(if local_host {
            runtime_registry::LOCAL_HOST_ID
        } else {
            host
        })
        .with_agent(listing.agent)
        .with_command(&command);
    let policy = load_policy_fail_closed(&context, &looked_up)?;

    if local_host {
        // This machine is listed locally, not through an SSH session: the same
        // answer shape with `hostId: "local"`.
        match local::enabled(state) {
            Ok(true) => {}
            Ok(false) => {
                return Err(CheckedError::fixed(protocol::CODE_NOT_FOUND, LOCAL_HOST_UNAVAILABLE)
                    .into())
            }
            Err(message) => {
                return Err(CheckedError::fixed(protocol::CODE_INTERNAL, message).into())
            }
        }
        let entry = AuditEntry::request(protocol::METHOD_RUNTIMES_MODELS, request_id)
            .with_host(runtime_registry::LOCAL_HOST_ID)
            .with_agent(listing.agent)
            .with_command(&command);
        let name = local::display_name(state);
        if let Err(denial) = policy.check_host(runtime_registry::LOCAL_HOST_ID, &name) {
            audit(&context, &policy, &entry.clone().denied(denial.reason()));
            return Err(CheckedError::denial(&denial).into());
        }
        // A model list is a read, so a `read-only` local mode allows it; the
        // check keeps the local gate in one place for every local method.
        if let Err(denial) = policy.check_local_method(protocol::METHOD_RUNTIMES_MODELS) {
            audit(&context, &policy, &entry.clone().denied(denial.reason()));
            return Err(CheckedError::denial(&denial).into());
        }
        audit(
            &context,
            &policy,
            &entry.clone().allowed(policy::REASON_ALLOWED),
        );
        return match runtime_models::list_local_models(listing.agent).await {
            Ok(models) => {
                audit(
                    &context,
                    &policy,
                    &AuditEntry::completion(&entry).with_reason("listed"),
                );
                Ok(runtime_models::RuntimeModels {
                    host_id: runtime_registry::LOCAL_HOST_ID.to_string(),
                    agent: listing.agent.to_string(),
                    models,
                })
            }
            Err(error) => {
                audit(
                    &context,
                    &policy,
                    &AuditEntry::completion(&entry).with_reason(error.code),
                );
                Err(error)
            }
        };
    }

    let store = commands::store(state).map_err(CheckedError::classified)?;
    let profile = resolve_profile(&store, host).map_err(CheckedError::classified)?;
    let entry = AuditEntry::request(protocol::METHOD_RUNTIMES_MODELS, request_id)
        .with_host(&profile.id)
        .with_agent(listing.agent)
        .with_command(&command);
    if let Err(denial) = policy.check_host(&profile.id, &profile.name) {
        audit(&context, &policy, &entry.clone().denied(denial.reason()));
        return Err(CheckedError::denial(&denial).into());
    }
    audit(
        &context,
        &policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            &context,
            &policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        return Err(CheckedError::classified(message).into());
    }
    match runtime_models::list_remote_models(state, &profile.id, listing.agent).await {
        Ok(models) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason("listed"),
            );
            Ok(runtime_models::RuntimeModels {
                host_id: profile.id,
                agent: listing.agent.to_string(),
                models,
            })
        }
        Err(error) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason(error.code),
            );
            Err(error)
        }
    }
}

/// Probe a saved host for agent CLIs, gated and audited.
///
/// Shared by the bridge's `runtimes.list --probe` and the Tauri
/// `agent_runtimes_probe`. The host may be a saved id or a unique name; the
/// answer's `host_id` is the resolved profile id. Gates run before any SSH
/// dial, and the audit row records the fixed probe command's digest only.
pub(crate) async fn runtime_probe_remote_checked(
    state: &Arc<AppState>,
    data_dir: &Path,
    request_id: &str,
    host: &str,
) -> Result<runtime_registry::RuntimeProbe, CheckedError> {
    let host = host.trim();
    if host.is_empty() {
        return Err(CheckedError::fixed(
            protocol::CODE_VALIDATION,
            "Host must not be empty",
        ));
    }
    if local::is_local_host(host) {
        return Err(CheckedError::fixed(
            protocol::CODE_VALIDATION,
            "Local runtime probing uses agent_runtimes_probe_local",
        ));
    }
    let context = PolicyContext::new(data_dir);
    let command = runtime_registry::probe_audit_command();
    let looked_up = AuditEntry::request(protocol::METHOD_RUNTIMES_LIST, request_id)
        .with_host(host)
        .with_command(&command);
    let policy = load_policy_fail_closed(&context, &looked_up)?;
    let store = commands::store(state).map_err(CheckedError::classified)?;
    let profile = resolve_profile(&store, host).map_err(CheckedError::classified)?;
    let entry = AuditEntry::request(protocol::METHOD_RUNTIMES_LIST, request_id)
        .with_host(&profile.id)
        .with_command(&command);
    if let Err(denial) = policy.check_host(&profile.id, &profile.name) {
        audit(&context, &policy, &entry.clone().denied(denial.reason()));
        return Err(CheckedError::denial(&denial));
    }
    audit(
        &context,
        &policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    if let Err(message) = ensure_connected(state, &profile.id).await {
        audit(
            &context,
            &policy,
            &AuditEntry::completion(&entry).with_reason(classify(&message)),
        );
        return Err(CheckedError::classified(message));
    }
    match runtime_registry::probe_remote_runtimes(state, &profile.id).await {
        Ok(entries) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason("probed"),
            );
            Ok(runtime_registry::RuntimeProbe {
                host_id: profile.id,
                entries,
            })
        }
        Err(message) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason(classify(&message)),
            );
            Err(CheckedError::classified(message))
        }
    }
}

/// Probe this machine for agent CLIs (`hostId: "local"`), gated and audited.
///
/// Shared by the bridge's `runtimes.list --probe` and the Tauri
/// `agent_runtimes_probe_local`. `localHost` must be enabled, the host rules
/// may hide `local`, and the `localMode` gate runs last; probing is a read, so
/// a `read-only` local mode allows it. Nothing connects.
pub(crate) async fn runtime_probe_local_checked(
    state: &Arc<AppState>,
    data_dir: &Path,
    request_id: &str,
) -> Result<runtime_registry::RuntimeProbe, CheckedError> {
    let context = PolicyContext::new(data_dir);
    let command = runtime_registry::probe_local_audit_command();
    let looked_up = AuditEntry::request(protocol::METHOD_RUNTIMES_LIST, request_id)
        .with_host(runtime_registry::LOCAL_HOST_ID)
        .with_command(&command);
    let policy = load_policy_fail_closed(&context, &looked_up)?;
    match local::enabled(state) {
        Ok(true) => {}
        Ok(false) => {
            return Err(CheckedError::fixed(
                protocol::CODE_NOT_FOUND,
                LOCAL_HOST_UNAVAILABLE,
            ))
        }
        Err(message) => return Err(CheckedError::fixed(protocol::CODE_INTERNAL, message)),
    }
    let entry = AuditEntry::request(protocol::METHOD_RUNTIMES_LIST, request_id)
        .with_host(runtime_registry::LOCAL_HOST_ID)
        .with_command(&command);
    let name = local::display_name(state);
    if let Err(denial) = policy.check_host(runtime_registry::LOCAL_HOST_ID, &name) {
        audit(&context, &policy, &entry.clone().denied(denial.reason()));
        return Err(CheckedError::denial(&denial));
    }
    if let Err(denial) = policy.check_local_method(protocol::METHOD_RUNTIMES_LIST) {
        audit(&context, &policy, &entry.clone().denied(denial.reason()));
        return Err(CheckedError::denial(&denial));
    }
    audit(
        &context,
        &policy,
        &entry.clone().allowed(policy::REASON_ALLOWED),
    );
    match runtime_registry::probe_local_runtimes().await {
        Ok(probe) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason("probed"),
            );
            Ok(probe)
        }
        Err(message) => {
            audit(
                &context,
                &policy,
                &AuditEntry::completion(&entry).with_reason(classify(&message)),
            );
            Err(CheckedError::classified(message))
        }
    }
}

/// `runtimes.list`: the built-ins, the stored custom definitions and, with
/// `probe`, the CLIs the named host has. Listing alone is read-only and never
/// connects; probing runs the fixed detection scripts of
/// [`runtime_registry`] through the host rules.
///
/// `builtins`, `custom` and `customError` keep their old shape for the CLI, the
/// MCP tool and an older renderer; `runtimes` is the descriptor-generated
/// inventory stage 1 adds. `probe.entries` keeps `cmd`/`path`/`version` and
/// adds the `source` that found the CLI (`path` or `loginShell`).
async fn run_runtimes_list(
    state: &Arc<AppState>,
    context: &PolicyContext,
    policy: &Policy,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    params: protocol::RuntimesListParams,
) {
    let stored = runtimes::list(context.data_dir());
    let mut payload = serde_json::json!({
        "builtins": runtime_registry::builtin_runtimes(),
        "runtimes": runtime_registry::runtimes_json(),
        "custom": stored.runtimes,
    });
    if let Some(error) = stored.error {
        payload["customError"] = serde_json::Value::String(error);
    }
    if !params.probe {
        audit(
            context,
            policy,
            &AuditEntry::request(protocol::METHOD_RUNTIMES_LIST, id).allowed(policy::REASON_LISTED),
        );
        send_result(tx, id, payload);
        return;
    }
    let Some(host) = params
        .host
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    else {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "runtimes.list with probe needs a host".into(),
        );
        return;
    };
    // This machine is probed locally, not through an SSH session: the same
    // inventory, the same payload shape, `hostId: "local"`. The checked helper
    // owns the gates, the audit trail and the execution for both transports.
    let probe = if local::is_local_host(host) {
        runtime_probe_local_checked(state, context.data_dir(), id).await
    } else {
        runtime_probe_remote_checked(state, context.data_dir(), id, host).await
    };
    match probe {
        Ok(probe) => {
            payload["probe"] = serde_json::json!({
                "hostId": probe.host_id,
                "entries": probe.entries,
            });
            send_result(tx, id, payload);
        }
        Err(error) => send_error(tx, id, error.code, error.message),
    }
}

/// `runtimes.models`: the real model list one runtime reports on one host.
///
/// The bridge half is only validation of the required host, the call into
/// [`runtime_models_checked`] (which owns the listing resolution, the fail
/// closed policy load, the host / `localHost` / `localMode` gates, the audit
/// trail and the execution) and sending the answer. The bridge's own
/// validation message and error codes stay what callers already rely on.
async fn run_runtimes_models(
    state: &Arc<AppState>,
    data_dir: &Path,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    params: protocol::RuntimesModelsParams,
) {
    let Some(host) = params
        .host
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    else {
        send_error(
            tx,
            id,
            protocol::CODE_VALIDATION,
            "runtimes.models needs a host".into(),
        );
        return;
    };
    match runtime_models_checked(state, data_dir, id, host, &params.agent).await {
        Ok(answer) => send_result(tx, id, serde_json::to_value(&answer).unwrap_or_default()),
        Err(error) => send_error(tx, id, error.code, error.message),
    }
}

/// One task log file with a hard byte budget.
///
/// Buffered so a chatty task does not turn every SSH chunk into a syscall, and
/// every write is checked: a full disk or a revoked permission must surface as
/// a record error instead of a "succeeded" task whose logs stop mid-command.
struct LogFile {
    path: String,
    file: BufWriter<fs::File>,
    written: u64,
    limit: u64,
    error: Option<String>,
}

impl LogFile {
    fn open(path: &str, limit: u64) -> Result<Self, String> {
        let file = fs::OpenOptions::new()
            .append(true)
            .open(path)
            .map_err(|error| format!("Could not open the task log {path}: {error}"))?;
        Ok(Self {
            path: path.to_string(),
            file: BufWriter::new(file),
            written: 0,
            limit,
            error: None,
        })
    }

    /// Returns false once this file can no longer accept output (budget spent or
    /// a write failed); the first failure is kept for the record.
    fn write(&mut self, chunk: &[u8]) -> bool {
        if self.error.is_some() {
            return false;
        }
        if self.written + chunk.len() as u64 > self.limit {
            self.error = Some(format!(
                "Task log {} reached its {} MiB limit; no further output was written",
                self.path,
                self.limit / (1024 * 1024)
            ));
            return false;
        }
        match self.file.write_all(chunk) {
            Ok(()) => {
                self.written += chunk.len() as u64;
                true
            }
            Err(error) => {
                self.error = Some(format!(
                    "Could not write the task log {}: {error}",
                    self.path
                ));
                false
            }
        }
    }

    /// Make what has been written readable through another handle without
    /// closing the file. A follower reads the log while the task runs, so a
    /// quiet task's line must not stay in the buffer until the task ends
    /// (M1b-7); the first failure is kept for [`Self::finish`].
    fn flush(&mut self) -> bool {
        if self.error.is_some() {
            return false;
        }
        match self.file.flush() {
            Ok(()) => true,
            Err(error) => {
                self.error = Some(format!(
                    "Could not flush the task log {}: {error}",
                    self.path
                ));
                false
            }
        }
    }

    /// Flush the buffered tail and return the first failure seen by this file.
    fn finish(&mut self) -> Option<String> {
        if let Err(error) = self.file.flush() {
            if self.error.is_none() {
                self.error = Some(format!(
                    "Could not flush the task log {}: {error}",
                    self.path
                ));
            }
        }
        self.error.take()
    }
}

/// Remote shell that interprets the `--cwd` prefix. The command text itself is
/// always handed over verbatim; only the directory is quoted, per shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteShell {
    Posix,
    Cmd,
    PowerShell,
}

impl RemoteShell {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).unwrap_or("") {
            "" | "posix" => Ok(Self::Posix),
            "cmd" => Ok(Self::Cmd),
            "powershell" => Ok(Self::PowerShell),
            other => Err(format!(
                "--shell must be posix, cmd or powershell, got `{other}`"
            )),
        }
    }

    /// Canonical name, as it is persisted in a task record and sent back by
    /// `task.retry`.
    fn as_str(&self) -> &'static str {
        match self {
            Self::Posix => "posix",
            Self::Cmd => "cmd",
            Self::PowerShell => "powershell",
        }
    }
}

/// Wall-clock limit handed to a detached remote runner (M2-2b1).
///
/// The same rules the attached runtime applies: an omitted `timeoutSec` is the
/// bridge default ([`DEFAULT_TIMEOUT_SEC`]), `0` means no limit, and anything
/// longer is clamped to [`MAX_TIMEOUT_SEC`]. The runner applies the number
/// itself (a `sleep`+`kill` watchdog), because the bridge is no longer
/// connected to it.
fn detached_timeout_sec(seconds: Option<u64>) -> u64 {
    match seconds {
        None => DEFAULT_TIMEOUT_SEC,
        Some(0) => 0,
        Some(value) => value.min(MAX_TIMEOUT_SEC),
    }
}

/// Validate the shell of a detached `task.run` (M2-2b1). A detached runner is a
/// POSIX shell script under the remote home, so `cmd`/`powershell` (a Windows
/// remote) cannot start one; an attached run is unaffected.
fn check_detached_shell(detached: bool, shell: RemoteShell) -> Result<(), String> {
    if !detached || shell == RemoteShell::Posix {
        return Ok(());
    }
    Err(format!(
        "detached task.run only supports a POSIX shell on a Linux or macOS remote; --shell {} runs on a Windows remote, which cannot start a detached runner",
        shell.as_str()
    ))
}

/// Prefix a command with a `cd` into `cwd` for the target shell. POSIX is the
/// default because remote hosts are usually Unix; a Windows remote needs
/// `--shell cmd` or `--shell powershell`, whose `cd` syntax differs.
fn with_working_dir(
    cwd: Option<&str>,
    command: &str,
    shell: RemoteShell,
) -> Result<String, String> {
    let cwd = match cwd.map(str::trim).filter(|value| !value.is_empty()) {
        Some(cwd) => cwd,
        None => return Ok(command.to_string()),
    };
    Ok(match shell {
        RemoteShell::Posix => format!("cd {} && {}", shell_quote(cwd), command),
        RemoteShell::Cmd => format!("cd /d {} && {}", cmd_quote(cwd)?, command),
        RemoteShell::PowerShell => format!(
            "Set-Location -LiteralPath {}; {}",
            powershell_quote(cwd),
            command
        ),
    })
}

/// Quote a directory for the remote POSIX shell used by `--cwd`.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Quote a directory for `cmd.exe`. A `"` cannot be escaped inside a quoted
/// `cd` argument, and `%NAME%` would be expanded, so both are rejected instead
/// of silently running the command in the wrong directory.
pub(crate) fn cmd_quote(value: &str) -> Result<String, String> {
    if value.contains('"') || value.contains('%') || value.contains(['\r', '\n']) {
        return Err("--cwd must not contain `\"`, `%` or newlines for --shell cmd".into());
    }
    Ok(format!("\"{value}\""))
}

/// Quote a directory for PowerShell's `-LiteralPath`.
fn powershell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Stream one task's combined log. The record is passed in because the
/// dispatcher already fetched it to audit the host it ran on.
async fn stream_task_logs_record(
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    record: &protocol::TaskRecord,
) {
    let mut file = match tokio::fs::File::open(&record.log_path).await {
        Ok(file) => file,
        Err(error) => {
            send_error(
                tx,
                id,
                protocol::CODE_INTERNAL,
                format!("Could not read {}: {error}", record.log_path),
            );
            return;
        }
    };
    let mut buffer = vec![0u8; 32 * 1024];
    loop {
        match file.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => send_event(
                tx,
                Envelope {
                    id: id.to_string(),
                    event: Event::Stdout {
                        data: encode_chunk(&buffer[..read]),
                    },
                },
            ),
            Err(error) => {
                send_error(
                    tx,
                    id,
                    protocol::CODE_INTERNAL,
                    format!("Could not read {}: {error}", record.log_path),
                );
                return;
            }
        }
    }
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Exit {
                code: Some(0),
                signal: None,
                timed_out: false,
                cancelled: false,
            },
        },
    );
}

/// Reconcile one running detached task with its remote runner (M2-2b2).
///
/// The host rules were already applied by the caller (the record names its
/// host). This connects — reusing a live session — reads the runner's verdict
/// files through [`detached::reconcile`] and stores the updated record. A
/// failure to reach the host or to read a file is returned as an error and
/// leaves the stored record exactly as it was: a detached record stays
/// `running` instead of being turned into a guess, and its `error` field is
/// never filled from a transient transport problem.
async fn reconcile_detached(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    record: &protocol::TaskRecord,
) -> Result<protocol::TaskRecord, String> {
    ensure_connected(state, &record.host_id)
        .await
        .map_err(|error| {
            format!(
                "Could not reach host {} to read the state of detached task {}: {error}",
                record.host, record.id
            )
        })?;
    let reconciled = detached::reconcile(state, &record.host_id, record).await?;
    repository.save(&reconciled.record)?;
    Ok(reconciled.record)
}

/// Reconcile the detached tasks that were still `running` when the last bridge
/// stopped (M2-2c1).
///
/// A detached runner outlives the bridge, so a restarted bridge is the only
/// thing that can notice a job ended while no front end was looking. The sweep is
/// deliberately narrow:
///
/// * Only [`tasks::is_detached_running`] records are taken, oldest first, at most
///   [`tasks::STARTUP_RECONCILE_LIMIT`] per start. An ordinary `running` record
///   was already closed as `interrupted` by the repository, and a terminal
///   detached record has its verdict.
/// * The policy is read once, before anything is dialled. A policy that cannot
///   be used refuses every request, so the sweep connects to nothing either; a
///   host the host rules refuse is skipped for the same reason (a background
///   sweep is not a policy bypass).
/// * Hosts are dialled one at a time, so a sweep cannot open a batch of SSH
///   sessions behind the user's back. A record whose host cannot be reached, or
///   whose runner files cannot be read, is reported on stderr and left exactly
///   as it was: the next start tries again, and a transient network problem
///   never becomes a recorded end.
/// * A record the sweep closes out gets the completion audit line
///   [`run_task_stream`] writes (task id, status, exit code or timeout), so a
///   detached task and a streamed one leave the same trail.
async fn reconcile_detached_at_startup(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    context: &PolicyContext,
    tasks_dir: &Path,
) {
    // Read the policy before the records: a broken policy is a fail-closed
    // state, and dialling hosts under it would be exactly the wrong answer.
    let policy = match context.load() {
        Ok(policy) => policy,
        Err(error) => {
            eprintln!(
                "srs agent: skipping the startup check of detached tasks: {}",
                error.message()
            );
            return;
        }
    };
    let records =
        match tasks::list_reconcilable_detached_records(tasks_dir, tasks::STARTUP_RECONCILE_LIMIT) {
            Ok(records) => records,
            Err(message) => {
                eprintln!("srs agent: could not list the detached tasks to check at startup: {message}");
                return;
            }
        };
    // Retention (M2-2d) runs once per host touched by the sweep, after the
    // record was reconciled: a task that just ended keeps its directory (its
    // mtime is fresh), while an old finished one can go. The sweep already has
    // the session open, so this adds no extra connection.
    let mut cleaned_hosts: Vec<String> = Vec::new();
    for record in records {
        if let Err(denial) = policy.check_task_host(&record.host_id, &record.host) {
            eprintln!(
                "srs agent: not checking detached task {} at startup: {}",
                record.id,
                denial.reason()
            );
            continue;
        }
        // A startup sweep is not a user session: if the host was not already
        // connected, the transient session `ensure_connected` opens must not be
        // left behind for the rest of the app's life (and for the session
        // status indicator).
        let was_connected = state.connections.lock().await.contains_key(&record.host_id);
        match reconcile_detached(state, repository, &record).await {
            Ok(reconciled) if reconciled.status != "running" => {
                audit(context, &policy, &detached_completion_entry(&reconciled));
            }
            // Still running (or only `last_checked_at` was refreshed): the
            // record keeps its own end, and no audit line is written yet.
            Ok(_) => {}
            Err(message) => eprintln!(
                "srs agent: could not check detached task {} at startup: {message}",
                record.id
            ),
        }
        if !cleaned_hosts.iter().any(|id| id == &record.host_id) {
            if let Some(remote_tasks_dir) = record
                .remote_dir
                .as_deref()
                .and_then(detached::tasks_dir_of)
            {
                // Only a host with a usable task root counts as cleaned: a
                // record without `remote_dir` must not suppress the pass for
                // every later record on the same host.
                cleaned_hosts.push(record.host_id.clone());
                match detached::cleanup_old_tasks(
                    state,
                    &record.host_id,
                    &remote_tasks_dir,
                    "",
                )
                .await
                {
                    Ok(0) => {}
                    Ok(removed) => {
                        eprintln!("srs agent: removed {removed} old detached task directories in {remote_tasks_dir}")
                    }
                    Err(message) => eprintln!(
                        "srs agent: could not clean old detached task directories in {remote_tasks_dir}: {message}"
                    ),
                }
            }
        }
        if !was_connected {
            if let Err(message) =
                commands::ssh_disconnect(state, record.host_id.clone()).await
            {
                eprintln!(
                    "srs agent: could not close the startup session for detached task {}: {message}",
                    record.id
                );
            }
        }
    }
}

/// The completion audit line for a detached task a reconcile closed out.
///
/// [`run_task_stream`] builds its completion line from the admission it answered
/// in this process. A sweep has no such admission: the record was created by an
/// earlier bridge, whose request id is not part of the record. The line is
/// therefore rebuilt from the record — method `task.run` (the only request that
/// starts a detached task), host and cwd, with an empty `id` (no request in this
/// process answered for the task) and the task id, which is what pairs a record
/// with its completion line. Like the streamed line it carries no command text
/// and no command digest: the digest belongs to the admission line of the run.
///
/// The reason follows the streamed task: `cancelled` keeps its own reason and no
/// exit status, a runner that vanished closes as `interrupted` with
/// `runner_gone`, and every other end reports the exit code and the timeout flag.
fn detached_completion_entry(record: &protocol::TaskRecord) -> AuditEntry {
    let admission = AuditEntry::request(protocol::METHOD_TASK_RUN, "")
        .with_host(&record.host_id)
        .with_cwd(record.cwd.as_deref());
    let completion = AuditEntry::completion(&admission).with_task(&record.id);
    match record.status.as_str() {
        "cancelled" => completion
            .with_reason(policy::REASON_CANCELLED)
            .with_exit(None, false),
        "interrupted" => completion
            .with_reason(policy::REASON_RUNNER_GONE)
            .with_exit(None, false),
        _ => completion.with_exit(record.exit_code, record.status == "timeout"),
    }
}

/// `task.logs` for a detached task (M2-2b2): one bounded tail of the runner's
/// `output.log`, read over the SSH exec channel because the file lives on the
/// remote host.
///
/// The record is reconciled first, best effort: a reconcile failure must not
/// hide a log that can still be read, so it is only logged. A missing log is an
/// empty answer and a truncated tail is announced with a `notice` (the local
/// snapshot has no `truncated` field on the wire either), and the stream ends
/// with `exit 0` like the local snapshot: the record itself is `task.status`'s
/// answer.
async fn stream_task_logs_detached(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    record: &protocol::TaskRecord,
) {
    if record.remote_dir.is_none() {
        // No directory was ever recorded for the runner, so there is nothing
        // to connect for: report the record's own gap instead.
        send_error(
            tx,
            id,
            protocol::CODE_INTERNAL,
            format!(
                "Task {} has no recorded remote directory, so its detached log cannot be read",
                record.id
            ),
        );
        return;
    }
    if let Err(message) = ensure_connected(state, &record.host_id).await {
        send_error(
            tx,
            id,
            classify(&message),
            format!(
                "Could not reach host {} to read the log of detached task {}: {message}",
                record.host, record.id
            ),
        );
        return;
    }
    let record = if record.status == "running" {
        match detached::reconcile(state, &record.host_id, record).await {
            Ok(reconciled) => {
                // Best effort: the log is still worth showing when the record
                // cannot be rewritten.
                if let Err(message) = repository.save(&reconciled.record) {
                    eprintln!(
                        "srs agent: could not store the reconciled detached task {}: {message}",
                        record.id
                    );
                }
                reconciled.record
            }
            Err(message) => {
                eprintln!(
                    "srs agent: could not reconcile detached task {} before reading its log: {message}",
                    record.id
                );
                record.clone()
            }
        }
    } else {
        record.clone()
    };
    let snapshot = match detached::log_snapshot(
        state,
        &record.host_id,
        &record,
        detached::LOG_SNAPSHOT_BYTES,
    )
    .await
    {
        Ok(snapshot) => snapshot,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    if snapshot.missing {
        send_event(
            tx,
            Envelope {
                id: id.to_string(),
                event: Event::Notice {
                    message: format!(
                        "the detached runner has not written {} yet; the task has produced no output",
                        detached::OUTPUT_LOG_FILE
                    ),
                },
            },
        );
    } else if snapshot.truncated {
        send_event(
            tx,
            Envelope {
                id: id.to_string(),
                event: Event::Notice {
                    message: format!(
                        "showing the last {} bytes of the {} byte remote task log",
                        detached::LOG_SNAPSHOT_BYTES, snapshot.total_bytes
                    ),
                },
            },
        );
    }
    if !snapshot.text.is_empty() {
        send_event(
            tx,
            Envelope {
                id: id.to_string(),
                event: Event::Stdout {
                    data: encode_chunk(snapshot.text.as_bytes()),
                },
            },
        );
    }
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Exit {
                code: Some(0),
                signal: None,
                timed_out: false,
                cancelled: false,
            },
        },
    );
}

/// How often `task logs --follow` looks for more bytes. The log is a local file
/// the bridge appends to, so polling is enough; the interval only bounds how
/// late a follower sees the end.
const TASK_FOLLOW_POLL: Duration = Duration::from_millis(120);
/// A detached follow reads every appended byte over a fresh SSH exec and
/// reconciles the runner's state files. Both are remote round trips, so polling
/// at the local file cadence would hammer the host; once a second still feels
/// live for a task that outlives the app.
const DETACHED_FOLLOW_POLL: Duration = Duration::from_millis(1000);

/// Send one `notice` event (a line on stderr for every front end).
fn send_notice(tx: &mpsc::UnboundedSender<Vec<u8>>, id: &str, message: String) {
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Notice { message },
        },
    );
}

/// `task.logs` with `follow: true` for a detached task (M2-2c).
///
/// The runner is not owned by this process, so there is no channel to read:
/// following is a poll. Every [`TASK_FOLLOW_POLL`] the record is reconciled
/// with the runner's state files and the remote log is read from the last
/// offset on, so a detached log streams like a local one while the runner keeps
/// its own end.
///
/// The first read is the same bounded tail a snapshot answers (the offset
/// starts there), so a follower does not receive the whole log and then the
/// same bytes again. A log that is shorter than the followed offset was
/// truncated or replaced; it is re-read from the start with a notice instead of
/// looking silent. Reads are batched, so a log that grew by megabytes is
/// forwarded in pieces rather than one allocation.
///
/// The end mirrors the local follow: once the record has a final status and the
/// log holds nothing new, one `Exit` carries that record's outcome (cancelled
/// with no code, timeout flagged, otherwise the runner's exit code). A failed
/// remote read is an error and sends no `Exit`: a follower must never mistake a
/// transport problem for the task's end. A viewer that disconnects stops the
/// follow only; the detached runner keeps running on its host.
async fn stream_task_logs_detached_follow(
    state: &AppState,
    repository: &Arc<dyn TaskRepository>,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    record: &protocol::TaskRecord,
    reader: &mut RequestReader,
    max_request_bytes: usize,
) {
    if record.remote_dir.is_none() {
        // No directory was ever recorded for the runner, so there is nothing
        // to connect for: report the record's own gap instead.
        send_error(
            tx,
            id,
            protocol::CODE_INTERNAL,
            format!(
                "Task {} has no recorded remote directory, so its detached log cannot be read",
                record.id
            ),
        );
        return;
    }
    if let Err(message) = ensure_connected(state, &record.host_id).await {
        send_error(
            tx,
            id,
            classify(&message),
            format!(
                "Could not reach host {} to follow the log of detached task {}: {message}",
                record.host, record.id
            ),
        );
        return;
    }
    let mut record = if record.status == "running" {
        match detached::reconcile(state, &record.host_id, record).await {
            Ok(reconciled) => {
                // Best effort: the log is still worth following when the
                // record cannot be rewritten.
                if let Err(message) = repository.save(&reconciled.record) {
                    eprintln!(
                        "srs agent: could not store the reconciled detached task {}: {message}",
                        record.id
                    );
                }
                reconciled.record
            }
            Err(message) => {
                eprintln!(
                    "srs agent: could not reconcile detached task {} before following its log: {message}",
                    record.id
                );
                record.clone()
            }
        }
    } else {
        record.clone()
    };
    let mut offset = match detached::log_size(state, &record.host_id, &record).await {
        Ok(Some(total)) => {
            let start = total.saturating_sub(detached::LOG_SNAPSHOT_BYTES as u64);
            if start > 0 {
                send_notice(
                    tx,
                    id,
                    format!(
                        "following the last {} bytes of the {} byte remote task log",
                        total - start,
                        total
                    ),
                );
            }
            start
        }
        // A missing log is not an error: the runner may not have written its
        // first byte yet, and the read below reports that as a notice.
        Ok(None) => 0,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return;
        }
    };
    let mut first_read = true;
    loop {
        let mut sent = 0u64;
        loop {
            let chunk = match detached::log_from(
                state,
                &record.host_id,
                &record,
                offset,
                detached::LOG_FOLLOW_CHUNK_BYTES,
            )
            .await
            {
                Ok(chunk) => chunk,
                Err(message) => {
                    send_error(tx, id, classify(&message), message);
                    return;
                }
            };
            if chunk.reset {
                send_notice(
                    tx,
                    id,
                    format!(
                        "the remote task log is shorter than byte offset {offset} (it was truncated or rotated); reading it from the start again"
                    ),
                );
                // The read restarted at 0 even when it returned no bytes (an
                // empty log after rotation); keeping the old offset would make
                // every poll announce the same reset and skip the new log until
                // it grew past the stale offset.
                offset = chunk.start;
            }
            if chunk.missing && first_read {
                send_notice(
                    tx,
                    id,
                    format!(
                        "the detached runner has not written {} yet; the task has produced no output",
                        detached::OUTPUT_LOG_FILE
                    ),
                );
            }
            first_read = false;
            if chunk.data.is_empty() {
                break;
            }
            offset = chunk.next_offset;
            sent += chunk.data.len() as u64;
            send_event(
                tx,
                Envelope {
                    id: id.to_string(),
                    event: Event::Stdout {
                        data: encode_chunk(&chunk.data),
                    },
                },
            );
            if !chunk.has_more() {
                break;
            }
            // While the runner is still working, one poll forwards at most a
            // snapshot's worth of bytes, so a flooding log cannot starve the
            // poll interval (and the disconnect check). After the record ended
            // the rest is forwarded without that cap: the bytes are final, and
            // dropping them would truncate the end of the task.
            if record.status == "running" && sent >= detached::LOG_SNAPSHOT_BYTES as u64 {
                break;
            }
        }
        if record.status != "running" {
            // A final status plus no new bytes is the end of the stream. The
            // reconcile above only runs while the record was running, so the
            // bytes the runner flushed before its state file were read by the
            // pass that saw the final status.
            break;
        }
        tokio::select! {
            _ = tokio::time::sleep(DETACHED_FOLLOW_POLL) => {}
            _ = wait_for_disconnect(reader, max_request_bytes) => {
                // The viewer is gone; the detached runner keeps running.
                return;
            }
        }
        match detached::reconcile(state, &record.host_id, &record).await {
            Ok(reconciled) => {
                // Best effort again: a record that cannot be rewritten must not
                // stop a log the follower can still read.
                if let Err(message) = repository.save(&reconciled.record) {
                    eprintln!(
                        "srs agent: could not store the reconciled detached task {}: {message}",
                        record.id
                    );
                }
                record = reconciled.record;
            }
            Err(message) => {
                send_error(tx, id, classify(&message), message);
                return;
            }
        }
    }
    // The same ending `task run` reports (and the local follow): a cancelled
    // run has no code, a timed-out one is flagged, everything else carries the
    // runner's own exit status.
    let (code, signal, timed_out) = if record.status == "cancelled" {
        (None, None, false)
    } else {
        (
            record.exit_code,
            record.signal.clone(),
            record.status == "timeout",
        )
    };
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Exit {
                code,
                signal,
                timed_out,
                cancelled: record.status == "cancelled",
            },
        },
    );
}

/// Copy everything the log holds right now to the client. Returns the I/O
/// message on failure so the caller can report it in the request's own words.
async fn drain_task_log(
    file: &mut tokio::fs::File,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    buffer: &mut [u8],
) -> Result<(), String> {
    loop {
        match file.read(buffer).await {
            Ok(0) => return Ok(()),
            Ok(read) => send_event(
                tx,
                Envelope {
                    id: id.to_string(),
                    event: Event::Stdout {
                        data: encode_chunk(&buffer[..read]),
                    },
                },
            ),
            Err(error) => return Err(error.to_string()),
        }
    }
}

/// `task.logs` with `follow: true` (M1b-7): print what the log already holds,
/// then keep printing the bytes a still-running task appends. The stream ends
/// when the record reaches a final status, and the closing `Exit` event carries
/// that record's outcome, so a caller maps it exactly like `task run`'s ending
/// (cancelled 130, timeout 124, otherwise the remote exit code).
///
/// A viewer that disconnects stops the follow; the task itself keeps running,
/// because a task is a persistent job and `task logs` is only watching it.
async fn stream_task_logs_follow(
    repository: &Arc<dyn TaskRepository>,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
    record: &protocol::TaskRecord,
    reader: &mut RequestReader,
    max_request_bytes: usize,
) {
    let mut file = match tokio::fs::File::open(&record.log_path).await {
        Ok(file) => file,
        Err(error) => {
            send_error(
                tx,
                id,
                protocol::CODE_INTERNAL,
                format!("Could not read {}: {error}", record.log_path),
            );
            return;
        }
    };
    let mut buffer = vec![0u8; 32 * 1024];
    let final_record = loop {
        if let Err(error) = drain_task_log(&mut file, tx, id, &mut buffer).await {
            send_error(
                tx,
                id,
                protocol::CODE_INTERNAL,
                format!("Could not read {}: {error}", record.log_path),
            );
            return;
        }
        match repository.get(&record.id) {
            Ok(current) if current.status != "running" => {
                // The bridge flushes the logs before it saves a final record, so
                // one last drain after seeing the final status cannot miss the
                // tail (the bytes may have landed between the read and the get).
                if let Err(error) = drain_task_log(&mut file, tx, id, &mut buffer).await {
                    send_error(
                        tx,
                        id,
                        protocol::CODE_INTERNAL,
                        format!("Could not read {}: {error}", record.log_path),
                    );
                    return;
                }
                break current;
            }
            Ok(_) => {}
            Err(message) => {
                // A record that cannot be re-read is no longer followable; the
                // bytes already sent stay sent.
                send_error(tx, id, classify(&message), message);
                return;
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(TASK_FOLLOW_POLL) => {}
            _ = wait_for_disconnect(reader, max_request_bytes) => {
                // The viewer is gone; the task keeps running.
                return;
            }
        }
    };
    let (code, signal, timed_out) = if final_record.status == "cancelled" {
        (None, None, false)
    } else {
        (
            final_record.exit_code,
            final_record.signal.clone(),
            final_record.status == "timeout",
        )
    };
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Exit {
                code,
                signal,
                timed_out,
                cancelled: final_record.status == "cancelled",
            },
        },
    );
}

/// Resolve a host param and report the failure as an error event.
fn resolve_host(
    state: &AppState,
    host: &str,
    tx: &mpsc::UnboundedSender<Vec<u8>>,
    id: &str,
) -> Option<ConnectionProfile> {
    let store = match commands::store(state) {
        Ok(store) => store,
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            return None;
        }
    };
    match resolve_profile(&store, host) {
        Ok(profile) => Some(profile),
        Err(message) => {
            send_error(tx, id, classify(&message), message);
            None
        }
    }
}

fn timeout_of(seconds: Option<u64>) -> Option<Duration> {
    match seconds {
        None => Some(Duration::from_secs(DEFAULT_TIMEOUT_SEC)),
        Some(0) => None,
        Some(value) => Some(Duration::from_secs(value.min(MAX_TIMEOUT_SEC))),
    }
}

fn parse_destination(dest: &str) -> Result<(String, u16), String> {
    let dest = dest.trim();
    if dest.is_empty() {
        return Err("Destination must not be empty (expected host:port)".into());
    }
    let (host, port) = if let Some(rest) = dest.strip_prefix('[') {
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| format!("Destination is missing the closing ']': {dest}"))?;
        let port = tail
            .strip_prefix(':')
            .ok_or_else(|| format!("Destination is missing :port: {dest}"))?;
        (host.to_string(), port)
    } else {
        let (host, port) = dest
            .rsplit_once(':')
            .ok_or_else(|| format!("Destination must be host:port: {dest}"))?;
        (host.to_string(), port)
    };
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err("Destination host must not be empty".into());
    }
    let port: u16 = port
        .parse()
        .map_err(|_| format!("Destination port must be 1-65535: {dest}"))?;
    if port == 0 {
        return Err("Destination port must be 1-65535".into());
    }
    Ok((host, port))
}

/// Map a service error onto the protocol error vocabulary. The renderer's
/// `api.rs` does the same classification for Tauri commands; keeping the codes
/// aligned means an agent and the UI see one error language.
fn classify(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    if lower.contains("not initialized") {
        protocol::CODE_NOT_READY
    } else if lower.contains("may only")
        || lower.contains("must not be")
        || lower.contains("must not contain")
        || lower.contains("must be posix")
    {
        protocol::CODE_VALIDATION
    } else if lower.contains("host not found") || lower.contains("not found") {
        protocol::CODE_NOT_FOUND
    } else if lower.contains("must not be empty")
        || lower.contains("must be")
        || lower.contains("is ambiguous")
        || lower.contains("invalid parameters")
    {
        protocol::CODE_VALIDATION
    } else if lower.contains("authentication") || lower.contains("host key") {
        protocol::CODE_AUTHENTICATION
    } else if lower.contains("timed out") || lower.contains("timeout") {
        protocol::CODE_TIMEOUT
    } else {
        protocol::CODE_INTERNAL
    }
}

fn encode_chunk(chunk: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(chunk)
}

fn send_event(tx: &mpsc::UnboundedSender<Vec<u8>>, envelope: Envelope) {
    if let Ok(line) = serde_json::to_vec(&envelope) {
        let _ = tx.send(line);
    }
}

fn send_result(tx: &mpsc::UnboundedSender<Vec<u8>>, id: &str, data: serde_json::Value) {
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Result { data },
        },
    );
}

fn send_error(tx: &mpsc::UnboundedSender<Vec<u8>>, id: &str, code: &str, message: String) {
    send_event(
        tx,
        Envelope {
            id: id.to_string(),
            event: Event::Error {
                code: code.to_string(),
                message,
            },
        },
    );
}

/// Compare the presented token without short-circuiting on the first differing
/// byte, so a local process cannot learn the token by timing requests.
fn token_matches(presented: &str, expected: &str) -> bool {
    let presented = presented.as_bytes();
    let expected = expected.as_bytes();
    if expected.is_empty() || presented.len() != expected.len() {
        return false;
    }
    let mut difference = 0u8;
    for index in 0..expected.len() {
        difference |= presented[index] ^ expected[index];
    }
    difference == 0
}

pub(crate) fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    fill_random(&mut bytes)?;
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        token.push_str(&format!("{byte:02x}"));
    }
    Ok(token)
}

#[cfg(unix)]
fn fill_random(buffer: &mut [u8]) -> Result<(), String> {
    use std::io::Read;

    let mut source = fs::File::open("/dev/urandom")
        .map_err(|error| format!("Could not open /dev/urandom: {error}"))?;
    source
        .read_exact(buffer)
        .map_err(|error| format!("Could not read /dev/urandom: {error}"))
}

#[cfg(windows)]
fn fill_random(buffer: &mut [u8]) -> Result<(), String> {
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };

    // SAFETY: the buffer is valid for `buffer.len()` bytes and the system
    // preferred RNG algorithm requires no handle.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        Err(format!("BCryptGenRandom failed with status {status}"))
    } else {
        Ok(())
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create {}: {error}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("Could not restrict {}: {error}", dir.display()))?;
    }
    Ok(())
}

/// Write a file only the current user can read. Windows relies on the data
/// directory's user-profile ACL (and DPAPI-protected credential storage);
/// Unix makes the mode explicit instead of trusting the umask.
fn write_private_file(path: &Path, contents: &str) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    file.write_all(contents.as_bytes())
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    file.flush()
        .map_err(|error| format!("Could not flush {}: {error}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        // A pre-existing file keeps its old mode through `open`, so set it.
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Could not restrict {}: {error}", path.display()))?;
    }
    Ok(())
}

/// Write a file through a sibling temporary file and rename, so a concurrent
/// reader never observes a truncated or half-written file. `rename` replaces
/// the destination atomically on Windows and Unix; the destination is never
/// removed first, because that opens a window with no file at all.
pub(crate) fn write_private_file_atomic(path: &Path, contents: &str) -> Result<(), String> {
    let temp = path.with_extension("tmp");
    let result = (|| -> Result<(), String> {
        write_private_file(&temp, contents)?;
        fs::rename(&temp, path)
            .map_err(|error| format!("Could not publish {}: {error}", path.display()))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// Data directories the CLI probes for `agent/endpoint.json`, most specific
/// first. The app publishes the descriptor under whatever directory it resolved
/// at startup (`app.path().app_data_dir()`, or `SRS_DATA_DIR`), so this list
/// mirrors the layouts the app can actually be installed with:
///
/// * `SRS_DATA_DIR` — explicit override used by tests and power users,
/// * `startup-data` beside the executable and its parent (the Windows install
///   layout, which ships the data directory next to the binary),
/// * the platform app data directory (default when no override is configured).
///
/// The working directory is deliberately *not* probed: a descriptor below
/// `./startup-data` would let any repository the CLI is started from redirect
/// the token to a server it controls.
pub fn data_dir_candidates() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = env_value("SRS_DATA_DIR") {
        candidates.push(PathBuf::from(dir));
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join("startup-data"));
            if let Some(grand_parent) = parent.parent() {
                candidates.push(grand_parent.join("startup-data"));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(local) = env_value("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(&local)
                    .join("SSH Remote Studio")
                    .join("startup-data"),
            );
            candidates.push(
                PathBuf::from(&local)
                    .join("Programs")
                    .join("SSH Remote Studio")
                    .join("startup-data"),
            );
        }
        if let Some(roaming) = env_value("APPDATA") {
            candidates.push(PathBuf::from(roaming).join(APP_IDENTIFIER));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env_value("HOME") {
            candidates.push(
                PathBuf::from(home)
                    .join("Library/Application Support")
                    .join(APP_IDENTIFIER),
            );
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        match env_value("XDG_DATA_HOME") {
            Some(data) => candidates.push(PathBuf::from(data).join(APP_IDENTIFIER)),
            None => {
                if let Some(home) = env_value("HOME") {
                    candidates.push(
                        PathBuf::from(&home)
                            .join(".local/share")
                            .join(APP_IDENTIFIER),
                    );
                }
            }
        }
        // Older builds and some distributions keep the configuration here.
        if let Some(home) = env_value("HOME") {
            candidates.push(PathBuf::from(home).join(".config").join(APP_IDENTIFIER));
        }
    }
    candidates.dedup();
    candidates
}

/// Resolve the endpoint the CLI should talk to.
///
/// `SRS_AGENT_ENDPOINT` may be the descriptor file, a data directory, or a
/// literal `127.0.0.1:<port>` (which then needs `SRS_AGENT_TOKEN`). A host name
/// is refused: the token must never leave the loopback interface. Without the
/// variable the descriptor is probed in [`data_dir_candidates`].
pub fn load_endpoint() -> Result<EndpointInfo, String> {
    if let Some(raw) = env_value("SRS_AGENT_ENDPOINT") {
        let path = PathBuf::from(&raw);
        if path.is_dir() {
            return read_endpoint(&path.join(AGENT_DIR).join(ENDPOINT_FILE));
        }
        if path.is_file() {
            return read_endpoint(&path);
        }
        if raw.contains(['/', '\\']) || path.components().count() > 1 {
            // Looks like a path (Windows drive letters included); let the
            // reader produce the "could not read" error.
            return read_endpoint(&path);
        }
        if let Ok(address) = raw.parse::<SocketAddr>() {
            let address = require_loopback_address(address)?;
            let token = env_value("SRS_AGENT_TOKEN").ok_or_else(|| {
                "SRS_AGENT_TOKEN must be set when SRS_AGENT_ENDPOINT is an address".to_string()
            })?;
            return Ok(EndpointInfo {
                path: PathBuf::new(),
                transport: "tcp".into(),
                address: address.to_string(),
                token,
            });
        }
        if raw.contains(':') {
            return Err(format!(
                "SRS_AGENT_ENDPOINT `{raw}` is neither an existing descriptor/data directory nor an IP:port address; use 127.0.0.1:<port> for a literal endpoint"
            ));
        }
        return read_endpoint(&path);
    }

    let mut tried: Vec<String> = Vec::new();
    for dir in data_dir_candidates() {
        let path = dir.join(AGENT_DIR).join(ENDPOINT_FILE);
        if path.is_file() {
            return read_endpoint(&path);
        }
        tried.push(path.display().to_string());
    }
    Err(format!(
        "No agent endpoint found. Is SSH Remote Studio or the srsd daemon running?\nLooked in:\n  {}\nSet SRS_DATA_DIR to the data directory the host serves, or SRS_AGENT_ENDPOINT to the agent/endpoint.json file (or its data directory).",
        tried.join("\n  ")
    ))
}

/// A descriptor may only point at a loopback address. Anything else would send
/// the endpoint token to a host the user did not choose (a forged descriptor in
/// a repository, a poisoned environment variable).
fn require_loopback_address(address: SocketAddr) -> Result<SocketAddr, String> {
    if !address.ip().is_loopback() {
        return Err(format!(
            "Agent endpoint address {address} is not loopback; refusing to send the agent token off this machine"
        ));
    }
    Ok(address)
}

fn parse_endpoint_address(raw: &str, path: &Path) -> Result<String, String> {
    let address: SocketAddr = raw.trim().parse().map_err(|_| {
        format!(
            "Agent endpoint {} address `{raw}` must be an IP:port such as 127.0.0.1:4321",
            path.display()
        )
    })?;
    Ok(require_loopback_address(address)?.to_string())
}

/// Resolve `token_file` from a descriptor to a readable regular file that is
/// guaranteed to live in the descriptor's own directory.
///
/// The descriptor is attacker-reachable (it is a file on disk), so a name with a
/// separator, `..`, an absolute path or a symlink escaping the directory is
/// refused instead of being joined blindly.
fn resolve_token_file(endpoint_path: &Path, token_file: &str) -> Result<PathBuf, String> {
    let name = token_file.trim();
    let name = if name.is_empty() { TOKEN_FILE } else { name };
    let components: Vec<Component> = Path::new(name).components().collect();
    let single_plain_name = matches!(components.as_slice(), [Component::Normal(_)]);
    if !single_plain_name
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || Path::new(name).is_absolute()
    {
        return Err(format!(
            "Agent endpoint {} has an unsafe tokenFile `{name}`: it must be a plain file name in the same directory",
            endpoint_path.display()
        ));
    }
    let directory = endpoint_path.parent().ok_or_else(|| {
        format!(
            "Agent endpoint {} has no directory",
            endpoint_path.display()
        )
    })?;
    let directory = fs::canonicalize(directory).map_err(|error| {
        format!(
            "Could not resolve the agent endpoint directory {}: {error}",
            directory.display()
        )
    })?;
    let candidate = directory.join(name);
    let resolved = fs::canonicalize(&candidate).map_err(|error| {
        format!(
            "Could not read the agent token {}: {error}",
            candidate.display()
        )
    })?;
    if resolved.parent() != Some(directory.as_path()) {
        return Err(format!(
            "Agent token {} escapes the agent directory {}; refusing to read it",
            candidate.display(),
            directory.display()
        ));
    }
    let metadata = fs::metadata(&resolved).map_err(|error| {
        format!(
            "Could not read the agent token {}: {error}",
            resolved.display()
        )
    })?;
    if !metadata.is_file() {
        return Err(format!(
            "Agent token {} is not a regular file",
            resolved.display()
        ));
    }
    Ok(resolved)
}

pub(crate) fn read_endpoint(path: &Path) -> Result<EndpointInfo, String> {
    let bytes = fs::read(path)
        .map_err(|error| format!("Could not read agent endpoint {}: {error}", path.display()))?;
    let descriptor: protocol::EndpointFile = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Agent endpoint {} is not readable: {error}", path.display()))?;
    if descriptor.protocol != protocol::PROTOCOL_VERSION {
        return Err(format!(
            "Agent endpoint {} speaks protocol {}, this CLI speaks {}; update both to the same version",
            path.display(),
            descriptor.protocol,
            protocol::PROTOCOL_VERSION
        ));
    }
    let address = parse_endpoint_address(&descriptor.address, path)?;
    let token = match env_value("SRS_AGENT_TOKEN") {
        Some(token) => token,
        None => {
            let token_path = resolve_token_file(path, &descriptor.token_file)?;
            let token = fs::read_to_string(&token_path).map_err(|error| {
                format!(
                    "Could not read the agent token {}: {error}",
                    token_path.display()
                )
            })?;
            token.trim().to_string()
        }
    };
    if token.is_empty() {
        return Err(format!("The agent token in {} is empty", path.display()));
    }
    Ok(EndpointInfo {
        path: path.to_path_buf(),
        transport: descriptor.transport,
        address,
        token,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::model::ConnectionInput;
    use serde_json::Value;
    use std::process::{Child, Command, Stdio};

    pub(crate) fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-agent-test-{label}-{}-{}",
            std::process::id(),
            tasks::now_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    /// A state wired to an isolated configuration store.
    fn test_state(dir: &Path) -> Arc<AppState> {
        let store = Store::new(dir).expect("store must initialize");
        let state = Arc::new(AppState::default());
        *state.store.lock().expect("store lock") = Some(Arc::new(store));
        state
    }

    struct Client {
        reader: tokio::io::BufReader<tokio::net::tcp::OwnedReadHalf>,
        writer: tokio::net::tcp::OwnedWriteHalf,
        next_id: u64,
    }

    impl Client {
        async fn connect(handle: &AgentHandle) -> Self {
            let stream = TcpStream::connect(handle.address())
                .await
                .expect("client must connect");
            let (read_half, write_half) = stream.into_split();
            let mut client = Self {
                reader: BufReader::new(read_half),
                writer: write_half,
                next_id: 1,
            };
            let hello = client.next().await.expect("hello must arrive");
            assert_eq!(hello["event"], "hello");
            assert_eq!(hello["protocol"], protocol::PROTOCOL_VERSION);
            client
        }

        async fn send(&mut self, method: &str, params: Value, token: &str) -> String {
            let id = format!("req-{}", self.next_id);
            self.next_id += 1;
            let request = Request {
                id: id.clone(),
                method: method.into(),
                params,
                token: token.into(),
            };
            let mut line = serde_json::to_vec(&request).expect("request must encode");
            line.push(b'\n');
            self.writer
                .write_all(&line)
                .await
                .expect("request must be written");
            self.writer.flush().await.expect("request must flush");
            id
        }

        /// Read one event for `id`, skipping nothing: events arrive in order.
        async fn next(&mut self) -> Option<Value> {
            let mut line = String::new();
            match self.reader.read_line(&mut line).await {
                Ok(0) | Err(_) => None,
                Ok(_) => serde_json::from_str(&line).ok(),
            }
        }

        async fn next_for(&mut self, id: &str) -> Value {
            loop {
                let event = self.next().await.expect("event must arrive");
                if event["id"] == id {
                    return event;
                }
            }
        }
    }

    #[tokio::test]
    async fn requests_must_present_the_endpoint_token() {
        let dir = test_dir("token");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");

        // Missing token: one error, then the connection is closed.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), "")
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "error");
        assert_eq!(event["code"], protocol::CODE_UNAUTHORIZED);
        assert!(
            client.next().await.is_none(),
            "unauthenticated peer must be disconnected"
        );

        // Wrong token is rejected the same way.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_HOSTS_LIST,
                serde_json::json!({}),
                "not-the-token",
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["code"], protocol::CODE_UNAUTHORIZED);

        // The right token reaches the service layer.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_HOSTS_LIST,
                serde_json::json!({}),
                handle.token(),
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert!(event["data"]["hosts"].as_array().is_some());

        handle.stop();
        assert!(!handle.endpoint_path().exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A bare TCP client that speaks the wire protocol by hand, so the connection
    /// level rules (line ceiling, concurrent cap, first-request deadline) can be
    /// exercised without the `Client` helper's assumptions.
    struct RawClient {
        reader: tokio::io::BufReader<TcpStream>,
    }

    impl RawClient {
        async fn connect(handle: &AgentHandle) -> Self {
            let stream = TcpStream::connect(handle.address())
                .await
                .expect("raw client must connect");
            Self {
                reader: tokio::io::BufReader::new(stream),
            }
        }

        async fn line(&mut self) -> Option<String> {
            let mut line = String::new();
            match self.reader.read_line(&mut line).await {
                Ok(0) | Err(_) => None,
                Ok(_) => Some(line.trim_end().to_string()),
            }
        }

        async fn write(&mut self, bytes: &[u8]) {
            // The server may close while we are still writing (it rejected the
            // line already); that is the expected outcome here.
            let _ = self.reader.get_mut().write_all(bytes).await;
        }

        async fn closed(&mut self) -> bool {
            let mut buffer = [0u8; 128];
            loop {
                match self.reader.read(&mut buffer).await {
                    Ok(0) | Err(_) => return true,
                    Ok(_) => continue,
                }
            }
        }
    }

    #[tokio::test]
    async fn request_lines_are_bounded() {
        let dir = test_dir("long-line");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");

        let mut client = RawClient::connect(&handle).await;
        let hello = client.line().await.expect("hello must arrive");
        assert!(hello.contains("hello"), "{hello}");

        // A request line past the ceiling is answered and the connection is
        // dropped instead of being buffered.
        client.write(&vec![b'a'; MAX_REQUEST_BYTES + 1024]).await;
        client.write(b"\n").await;
        let line = tokio::time::timeout(Duration::from_secs(10), client.line())
            .await
            .expect("the limit error must arrive")
            .expect("an error line must be sent");
        let event: Value = serde_json::from_str(&line).expect("the error must be JSON");
        assert_eq!(event["event"], "error", "{event}");
        assert_eq!(event["code"], protocol::CODE_BAD_REQUEST);
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("limit"),
            "{event}"
        );
        assert!(
            tokio::time::timeout(Duration::from_secs(10), client.closed())
                .await
                .expect("the connection must be closed"),
            "an oversized request must close the connection"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_connections_are_capped() {
        let dir = test_dir("connection-cap");
        let state = test_state(&dir);
        let limits = Limits {
            max_connections: 2,
            ..Limits::default()
        };
        let handle = start_with(Arc::clone(&state), &dir, limits).expect("agent must start");

        let mut first = RawClient::connect(&handle).await;
        let mut second = RawClient::connect(&handle).await;
        assert!(first.line().await.expect("first hello").contains("hello"));
        assert!(second.line().await.expect("second hello").contains("hello"));

        // At the cap one reserved connection is still accepted, but it may only
        // cancel. A normal request is refused precisely instead of the socket
        // being dropped without an answer.
        let mut extra = RawClient::connect(&handle).await;
        let hello = extra
            .line()
            .await
            .expect("the reserved connection must be greeted");
        assert!(hello.contains("hello"), "{hello}");
        // The reserved slot is a single slot: one more connection past both
        // caps is dropped rather than queued.
        let mut overflow_busy = RawClient::connect(&handle).await;
        assert!(
            overflow_busy.line().await.is_none(),
            "a second connection past both caps must be dropped"
        );
        let ping = serde_json::json!({
            "id": "cap-ping",
            "method": protocol::METHOD_PING,
            "params": {},
            "token": handle.token(),
        });
        extra.write(format!("{ping}\n").as_bytes()).await;
        let line = tokio::time::timeout(Duration::from_secs(10), extra.line())
            .await
            .expect("the reserved connection must answer")
            .expect("an error line must be sent");
        let event: Value = serde_json::from_str(&line).expect("the error must be JSON");
        assert_eq!(event["event"], "error", "{event}");
        assert_eq!(event["code"], protocol::CODE_NOT_READY, "{event}");
        assert!(
            tokio::time::timeout(Duration::from_secs(10), extra.closed())
                .await
                .expect("the reserved connection must close"),
            "a non-cancel request on the reserved slot must close it"
        );

        // The reserved slot exists so a task can still be stopped when every
        // normal slot is streaming. An unknown id proves the request reached
        // dispatch (not_found), rather than being refused at accept time.
        let mut cancel_answered = false;
        for _ in 0..100 {
            let mut candidate = RawClient::connect(&handle).await;
            match tokio::time::timeout(Duration::from_secs(2), candidate.line()).await {
                Ok(Some(line)) if line.contains("hello") => {}
                _ => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            }
            let cancel = serde_json::json!({
                "id": "cap-cancel",
                "method": protocol::METHOD_TASK_CANCEL,
                "params": {"id": "no-such-task"},
                "token": handle.token(),
            });
            candidate.write(format!("{cancel}\n").as_bytes()).await;
            let line = match tokio::time::timeout(Duration::from_secs(2), candidate.line()).await {
                Ok(Some(line)) => line,
                _ => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let event: Value = serde_json::from_str(&line).expect("the error must be JSON");
            assert_eq!(event["event"], "error", "{event}");
            assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
            assert!(
                tokio::time::timeout(Duration::from_secs(5), candidate.closed())
                    .await
                    .expect("the reserved cancel connection must close"),
                "a cancel-only connection must close after its one request"
            );
            cancel_answered = true;
            break;
        }
        assert!(
            cancel_answered,
            "a task.cancel must reach the bridge even when every normal slot is busy"
        );

        // Releasing a slot lets a new peer in again.
        drop(first);
        let mut recovered = false;
        for _ in 0..100 {
            let mut candidate = RawClient::connect(&handle).await;
            match tokio::time::timeout(Duration::from_secs(2), candidate.line()).await {
                Ok(Some(line)) if line.contains("hello") => {
                    recovered = true;
                    break;
                }
                _ => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        assert!(recovered, "a closed connection must free its slot");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_idle_connection_is_dropped_after_the_first_request_deadline() {
        let dir = test_dir("first-request-timeout");
        let state = test_state(&dir);
        let limits = Limits {
            first_request_timeout: Duration::from_millis(200),
            ..Limits::default()
        };
        let handle = start_with(Arc::clone(&state), &dir, limits).expect("agent must start");

        let mut client = RawClient::connect(&handle).await;
        assert!(client.line().await.expect("hello").contains("hello"));
        let line = tokio::time::timeout(Duration::from_secs(5), client.line())
            .await
            .expect("the deadline must fire")
            .expect("an error line must be sent");
        let event: Value = serde_json::from_str(&line).expect("the error must be JSON");
        assert_eq!(event["event"], "error", "{event}");
        assert_eq!(event["code"], protocol::CODE_TIMEOUT);
        assert!(
            tokio::time::timeout(Duration::from_secs(5), client.closed())
                .await
                .expect("the idle connection must be closed"),
            "an idle peer must not keep its slot"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_blank_line_does_not_hold_an_unauthenticated_slot() {
        let dir = test_dir("preauth-blank-line");
        let state = test_state(&dir);
        let limits = Limits {
            max_connections: 1,
            first_request_timeout: Duration::from_millis(200),
            ..Limits::default()
        };
        let handle = start_with(Arc::clone(&state), &dir, limits).expect("agent must start");

        let mut client = RawClient::connect(&handle).await;
        assert!(client.line().await.expect("hello").contains("hello"));
        // Before the auth-state fix this blank line switched the connection to
        // an untimed read and held the only slot forever.
        client.write(b"\n").await;
        let line = tokio::time::timeout(Duration::from_secs(5), client.line())
            .await
            .expect("the auth deadline must fire")
            .expect("an error line must be sent");
        let event: Value = serde_json::from_str(&line).expect("the error must be JSON");
        assert_eq!(event["event"], "error", "{event}");
        assert_eq!(event["code"], protocol::CODE_TIMEOUT);
        assert!(
            tokio::time::timeout(Duration::from_secs(5), client.closed())
                .await
                .expect("the connection must be closed"),
            "an unauthenticated peer must not keep its slot"
        );

        // The slot is free again, but the connection task releases its permit
        // asynchronously after the client sees EOF. Retry briefly instead of
        // racing that drop against the accept loop.
        let mut next = None;
        for _ in 0..50 {
            let mut candidate = RawClient::connect(&handle).await;
            match tokio::time::timeout(Duration::from_secs(2), candidate.line()).await {
                Ok(Some(line)) if line.contains("hello") => {
                    next = Some(candidate);
                    break;
                }
                _ => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        assert!(next.is_some(), "the slot must be reusable");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn hosts_list_reports_no_credential_material() {
        let dir = test_dir("redaction");
        let state = test_state(&dir);
        let store = commands::store(&state).expect("store must exist");
        store
            .save_connection(ConnectionInput {
                id: "conn-web".into(),
                name: "Web".into(),
                host: "10.0.0.5".into(),
                username: "deploy".into(),
                auth_type: "key".into(),
                private_key_path: "/keys/id_ed25519".into(),
                ..Default::default()
            })
            .expect("profile must save");

        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_HOSTS_LIST,
                serde_json::json!({}),
                handle.token(),
            )
            .await;
        let event = client.next_for(&id).await;
        let hosts = event["data"]["hosts"].as_array().expect("hosts array");
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0]["id"], "conn-web");
        assert_eq!(hosts[0]["name"], "Web");
        assert_eq!(hosts[0]["host"], "10.0.0.5");
        assert_eq!(hosts[0]["username"], "deploy");
        let text = serde_json::to_string(&event).expect("event must encode");
        for forbidden in [
            "\"password\"",
            "\"passphrase\"",
            "\"privateKey\"",
            "\"privateKeyPath\"",
            "\"agent\"",
        ] {
            assert!(
                !text.contains(forbidden),
                "hosts.list must not leak {forbidden}: {text}"
            );
        }
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------- policy + audit
    //
    // `agent-policy.json` is reloaded per request, so these tests write it next
    // to an already running bridge. The policy checks run before any SSH dial,
    // which is what makes an unreachable profile (`127.0.0.1:1`) enough to prove
    // a refusal without the Node fixture.

    fn write_policy(dir: &Path, text: &str) {
        fs::create_dir_all(dir).expect("data dir");
        fs::write(dir.join(policy::POLICY_FILE), text).expect("policy file must be written");
    }

    fn save_host(state: &Arc<AppState>, id: &str, name: &str, host: &str, port: u16) {
        commands::store(state)
            .expect("store must exist")
            .save_connection(ConnectionInput {
                id: id.into(),
                name: name.into(),
                host: host.into(),
                port,
                username: "deploy".into(),
                auth_type: "key".into(),
                private_key_path: "/keys/id_ed25519".into(),
                ..Default::default()
            })
            .expect("profile must save");
    }

    fn audit_entries(dir: &Path) -> Vec<Value> {
        let path = dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE);
        let Ok(text) = fs::read_to_string(&path) else {
            return Vec::new();
        };
        text.lines()
            .map(|line| serde_json::from_str(line).expect("audit line must be JSON"))
            .collect()
    }

    async fn wait_for_audit(dir: &Path, predicate: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..100 {
            if let Some(entry) = audit_entries(dir)
                .into_iter()
                .find(|entry| predicate(entry))
            {
                return entry;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the expected audit line was never written");
    }

    async fn next_error(client: &mut Client, id: &str) -> Value {
        let event = client.next_for(id).await;
        assert_eq!(event["event"], "error", "{event}");
        event
    }

    /// Start one detached `task.run` through the bridge and return its id and
    /// remote directory, after the stream closed with `reason: detached`
    /// (M2-2b2 tests read and write the runner files of exactly that task).
    async fn start_detached_task(client: &mut Client, token: &str, command: &str) -> (String, String) {
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": command,
                    "shell": "posix",
                    "detached": true,
                }),
                token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "task", "{event}");
        let task_id = event["task"]["id"].as_str().expect("task id").to_string();
        let remote_dir = event["task"]["remoteDir"]
            .as_str()
            .expect("remote dir")
            .to_string();
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "closed", "{event}");
        assert_eq!(event["reason"], "detached", "{event}");
        (task_id, remote_dir)
    }

    #[tokio::test]
    async fn read_only_policy_keeps_reads_and_refuses_writes() {
        let dir = test_dir("policy-read-only");
        let state = test_state(&dir);
        save_host(&state, "conn-fixture", "Fixture", "127.0.0.1", 1);
        // A finished task record the read-only methods must still reach.
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let mut record = repository
            .create(TaskDraft {
                host_id: "conn-fixture".into(),
                host: "Fixture".into(),
                command: "echo done".into(),
                cwd: None,
                agent: None,
                ..TaskDraft::default()
            })
            .expect("task record");
        fs::write(&record.log_path, "done from a task\n").expect("log file");
        record.status = "succeeded".into();
        record.exit_code = Some(0);
        record.finished_at = Some(record.started_at + 1);
        repository.save(&record).expect("record must save");
        drop(repository);

        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // Reads stay available.
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["hosts"].as_array().expect("hosts").len(), 1);

        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({"id": record.id}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "succeeded");

        // M2-2a: listing is read-only too, so read-only mode keeps it beside
        // task.status/task.logs.
        let id = client
            .send(protocol::METHOD_TASK_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        let listed = event["data"]["tasks"].as_array().expect("task list");
        assert_eq!(listed.len(), 1, "{event}");
        assert_eq!(listed[0]["id"], record.id.as_str());

        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": record.id}),
                &token,
            )
            .await;
        let mut logged = Vec::new();
        loop {
            let event = client.next().await.expect("log stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => logged.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("log data"))
                        .expect("log must be base64"),
                ),
                "exit" => break,
                other => panic!("unexpected log event {other}: {event}"),
            }
        }
        assert_eq!(String::from_utf8_lossy(&logged), "done from a task\n");

        let task_id = record.id.clone();
        // Every write method is refused before any SSH work starts.
        for (method, params) in [
            (
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Fixture", "command": "echo ok"}),
            ),
            (
                protocol::METHOD_NET_OPEN,
                serde_json::json!({"host": "Fixture", "dest": "db.internal:5432"}),
            ),
            (
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "Fixture", "command": "echo ok"}),
            ),
            // M1b-6: stopping a task is a write operation; read-only refuses it
            // like the others, before the record is even resolved.
            (
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({"id": task_id.clone()}),
            ),
            // Deleting a record is a local-only write: read-only still refuses
            // it, and the record is left in place.
            (
                protocol::METHOD_TASK_DELETE,
                serde_json::json!({"id": task_id.clone()}),
            ),
        ] {
            let id = client.send(method, params, &token).await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(
                event["code"],
                policy::CODE_POLICY_DENIED,
                "{method} must be denied in read-only mode: {event}"
            );
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains("read-only"), "{method}: {message}");
        }

        // The refusal is audited with its machine-readable reason and the host
        // text the caller asked for.
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_READ_ONLY);
        assert_eq!(entry["host"], "Fixture");

        // A denied stop still names the task it tried to stop, even though the
        // payload is not parsed before the read-only gate.
        let cancel_denial = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_CANCEL && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(cancel_denial["reason"], policy::REASON_READ_ONLY);
        assert_eq!(cancel_denial["task"].as_str(), Some(task_id.as_str()));

        // The refused delete left the record exactly where it was.
        assert!(dir
            .join(TASKS_DIR)
            .join(&task_id)
            .join("meta.json")
            .is_file());

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// M2-2a: `task.list` reports persisted records newest first, filters by the
    /// saved host id, the recorded host text and the status, and refuses a bad
    /// limit or status instead of answering a plausible-looking empty window.
    #[tokio::test]
    async fn task_list_filters_orders_and_validates() {
        let dir = test_dir("task-list");
        let state = test_state(&dir);
        // No saved profile: listing must not resolve one (or open SSH).
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let record = |host_id: &str, host: &str, status: &str, started_at: u64| {
            let created = repository
                .create(TaskDraft {
                    host_id: host_id.into(),
                    host: host.into(),
                    command: format!("echo {host}"),
                    ..TaskDraft::default()
                })
                .expect("task record");
            let mut created = created;
            created.status = status.into();
            created.started_at = started_at;
            created.finished_at = Some(started_at + 1);
            repository.save(&created).expect("record must save");
            created
        };
        let alpha_old = record("conn-alpha", "Alpha", "failed", 100);
        let beta = record("conn-beta", "Beta", "succeeded", 300);
        let alpha_new = record("conn-alpha", "Alpha", "succeeded", 200);
        drop(repository);

        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        async fn list(
            client: &mut Client,
            token: &str,
            params: serde_json::Value,
        ) -> serde_json::Value {
            let id = client.send(protocol::METHOD_TASK_LIST, params, token).await;
            client.next_for(&id).await
        }

        let event = list(&mut client, &token, serde_json::json!({})).await;
        assert_eq!(event["event"], "result", "{event}");
        let tasks = event["data"]["tasks"].as_array().expect("task list");
        let ids: Vec<&str> = tasks
            .iter()
            .map(|task| task["id"].as_str().unwrap_or_default())
            .collect();
        assert_eq!(
            ids,
            [beta.id.as_str(), alpha_new.id.as_str(), alpha_old.id.as_str()],
            "newest first: {event}"
        );

        // The saved host id and the recorded host text both match verbatim.
        let event = list(&mut client, &token, serde_json::json!({ "host": "conn-alpha" })).await;
        assert_eq!(event["data"]["tasks"].as_array().expect("list").len(), 2);
        let event = list(&mut client, &token, serde_json::json!({ "host": "Beta" })).await;
        let tasks = event["data"]["tasks"].as_array().expect("list");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["id"], beta.id.as_str());
        let event = list(&mut client, &token, serde_json::json!({ "host": "alpha" })).await;
        assert!(event["data"]["tasks"].as_array().expect("list").is_empty());

        let event = list(&mut client, &token, serde_json::json!({ "status": "failed" })).await;
        let tasks = event["data"]["tasks"].as_array().expect("list");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["id"], alpha_old.id.as_str());

        // Filters combine and the limit counts matching records.
        let event = list(
            &mut client,
            &token,
            serde_json::json!({ "limit": 1, "status": "succeeded" }),
        )
        .await;
        let tasks = event["data"]["tasks"].as_array().expect("list");
        assert_eq!(tasks.len(), 1);
        // Beta is the newest succeeded record (startedAt 300), so it wins the
        // one-record window after the status filter.
        assert_eq!(tasks[0]["id"], beta.id.as_str());

        // A bad filter is a validation error, not an empty list.
        for params in [
            serde_json::json!({ "status": "bogus" }),
            serde_json::json!({ "status": "RUNNING" }),
            serde_json::json!({ "limit": 0 }),
            serde_json::json!({ "limit": tasks_limit_over_max() }),
            serde_json::json!({ "limit": -1 }),
        ] {
            let id = client
                .send(protocol::METHOD_TASK_LIST, params.clone(), &token)
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(
                event["code"],
                protocol::CODE_VALIDATION,
                "{params} must be refused: {event}"
            );
        }

        // The allowed listing is audited as a read, with the host filter it used.
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_LIST && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_LISTED);

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// M2-2a: `task.list` applies the policy's host rules to every record, and
    /// does so before the cap. A refused host's newer records must not consume
    /// the caller's `limit` and leave the allowed record out of the window.
    #[tokio::test]
    async fn task_list_applies_host_policy_before_the_limit() {
        let dir = test_dir("task-list-policy");
        let state = test_state(&dir);
        // No saved profile is needed: listing never resolves one, so the policy
        // only sees the host id and host text saved with the record.
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let record = |host_id: &str, host: &str, started_at: u64| {
            let created = repository
                .create(TaskDraft {
                    host_id: host_id.into(),
                    host: host.into(),
                    command: format!("echo {host}"),
                    ..TaskDraft::default()
                })
                .expect("task record");
            let mut created = created;
            created.status = "succeeded".into();
            created.started_at = started_at;
            created.finished_at = Some(started_at + 1);
            repository.save(&created).expect("record must save");
            created
        };
        let allowed = record("conn-alpha", "Alpha", 100);
        // Two newer records of the denied host: a cap before the policy filter
        // would spend the one-record window on them and return nothing.
        let denied_new = record("conn-beta", "Beta", 300);
        let denied_mid = record("conn-beta", "Beta", 200);
        drop(repository);
        write_policy(&dir, r#"{"hosts": {"deny": ["Beta"]}}"#);

        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        async fn list(
            client: &mut Client,
            token: &str,
            params: serde_json::Value,
        ) -> serde_json::Value {
            let id = client.send(protocol::METHOD_TASK_LIST, params, token).await;
            client.next_for(&id).await
        }

        let ids = |event: &serde_json::Value| -> Vec<String> {
            event["data"]["tasks"]
                .as_array()
                .expect("task list")
                .iter()
                .map(|task| task["id"].as_str().unwrap_or_default().to_string())
                .collect()
        };

        // The denied host's records are gone; the allowed host's record stays.
        let event = list(&mut client, &token, serde_json::json!({})).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(
            ids(&event).as_slice(),
            std::slice::from_ref(&allowed.id),
            "{event}"
        );

        // `limit` counts allowed records only: the denied records did not take
        // the single slot of the window.
        let event = list(&mut client, &token, serde_json::json!({ "limit": 1 })).await;
        assert_eq!(
            ids(&event).as_slice(),
            std::slice::from_ref(&allowed.id),
            "{event}"
        );

        // Naming the denied host explicitly is not a way around the rule.
        let event = list(
            &mut client,
            &token,
            serde_json::json!({ "host": "conn-beta" }),
        )
        .await;
        assert_eq!(event["event"], "result", "{event}");
        assert!(ids(&event).is_empty(), "{event}");

        // A non-empty allow list is an intersection, exactly as for hosts.list.
        write_policy(&dir, r#"{"hosts": {"allow": ["alpha"]}}"#);
        let event = list(&mut client, &token, serde_json::json!({})).await;
        assert_eq!(
            ids(&event).as_slice(),
            std::slice::from_ref(&allowed.id),
            "{event}"
        );
        write_policy(&dir, r#"{"hosts": {"allow": ["beta"]}}"#);
        let event = list(&mut client, &token, serde_json::json!({})).await;
        assert_eq!(
            ids(&event),
            [denied_new.id.clone(), denied_mid.id.clone()],
            "newest first, and only the now-allowed host: {event}"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// One past the `task.list` ceiling, as a JSON number.
    fn tasks_limit_over_max() -> serde_json::Value {
        serde_json::json!(tasks::MAX_LIST_LIMIT + 1)
    }

    /// `task.delete` removes one terminal record locally, answers
    /// `{id, deleted}`, is idempotent for a record that is gone, and refuses a
    /// `running` one with its own code. The remote side is never dialled: the
    /// saved host points at a closed port, and nothing here connects.
    #[tokio::test]
    async fn task_delete_removes_a_terminal_record_and_refuses_a_running_one() {
        let dir = test_dir("task-delete");
        let state = test_state(&dir);
        save_host(&state, "conn-fixture", "Fixture", "127.0.0.1", 1);

        // The records are written after the bridge starts: its startup sweep
        // closes an ordinary `running` record as `interrupted`, so a running
        // record created before `start` would already be terminal here.
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let record = |command: &str, status: &str, detached: bool| {
            let created = repository
                .create(TaskDraft {
                    host_id: "conn-fixture".into(),
                    host: "Fixture".into(),
                    command: command.into(),
                    detached,
                    runtime: detached.then(|| "remote-detached".to_string()),
                    remote_dir: detached.then(|| "~/.srs/tasks/t".to_string()),
                    ..TaskDraft::default()
                })
                .expect("task record");
            let mut created = created;
            created.status = status.into();
            created.finished_at = Some(created.started_at + 1);
            repository.save(&created).expect("record must save");
            created
        };
        let done = record("echo secret-command-text", "succeeded", false);
        let running = record("make test", "running", false);
        let detached_running = record("long job", "running", true);
        drop(repository);

        let id = client
            .send(
                protocol::METHOD_TASK_DELETE,
                serde_json::json!({ "id": done.id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["id"], done.id.as_str());
        assert_eq!(event["data"]["deleted"], true, "{event}");
        assert!(!dir.join(TASKS_DIR).join(&done.id).exists());
        assert!(
            dir.join(TASKS_DIR).join(&running.id).join("meta.json").is_file(),
            "the other records are untouched"
        );

        // Deleting the same id again is not an error: nothing was there.
        let id = client
            .send(
                protocol::METHOD_TASK_DELETE,
                serde_json::json!({ "id": done.id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["deleted"], false, "{event}");

        // A `running` record (attached or detached) must be cancelled first.
        for task in [&running, &detached_running] {
            let id = client
                .send(
                    protocol::METHOD_TASK_DELETE,
                    serde_json::json!({ "id": task.id }),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], protocol::CODE_TASK_NOT_DELETABLE, "{event}");
            assert!(dir.join(TASKS_DIR).join(&task.id).join("meta.json").is_file());
        }

        // An id that could escape the task root is `invalid_task_id`, not
        // `not_found`: no directory is looked at.
        let id = client
            .send(
                protocol::METHOD_TASK_DELETE,
                serde_json::json!({ "id": "../agent/token" }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_INVALID_TASK_ID, "{event}");

        // The audit line names the task and its host, and never the command.
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELETE && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_TASK_DELETED);
        assert_eq!(entry["task"], done.id.as_str());
        assert_eq!(entry["host"], "conn-fixture");
        assert!(
            !entry.to_string().contains("secret-command-text"),
            "{entry}"
        );
        let refused = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELETE
                && entry["reason"] == policy::REASON_TASK_NOT_DELETABLE
        })
        .await;
        assert_eq!(refused["decision"], "deny");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn host_rules_filter_the_list_and_refuse_a_denied_host() {
        let dir = test_dir("policy-hosts");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        save_host(&state, "conn-beta", "Beta", "127.0.0.1", 1);
        write_policy(&dir, r#"{"hosts": {"deny": ["BETA"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // hosts.list only offers what the policy allows (deny by name, case-insensitive).
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        let hosts = event["data"]["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 1, "{event}");
        assert_eq!(hosts[0]["id"], "conn-alpha");

        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Beta", "command": "echo ok"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("hosts.deny"), "{message}");

        // A non-empty allow list is an intersection: unlisted hosts disappear
        // from the list and are refused for commands.
        write_policy(&dir, r#"{"hosts": {"allow": ["alpha"]}}"#);
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        let hosts = event["data"]["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 1, "{event}");
        assert_eq!(hosts[0]["id"], "conn-alpha");

        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "conn-beta", "command": "echo ok"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("hosts.allow"), "{message}");

        // The allowed host passes the gate: its admission is audited as allow
        // even though the dial to 127.0.0.1:1 cannot succeed.
        let _id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "echo ok"}),
                &token,
            )
            .await;
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC
                && entry["host"] == "conn-alpha"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_ALLOWED);

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unknown_host_does_not_reveal_the_hosts_the_policy_hides() {
        let dir = test_dir("policy-host-leak");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        save_host(&state, "conn-hidden", "Hidden", "127.0.0.1", 1);
        write_policy(&dir, r#"{"hosts": {"allow": ["alpha"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // A failed lookup must not enumerate the saved hosts: the policy hid
        // `Hidden` from hosts.list, and the error is not a way around it.
        for needle in ["Hiden", "conn-hid"] {
            let id = client
                .send(
                    protocol::METHOD_SSH_EXEC,
                    serde_json::json!({"host": needle, "command": "echo ok"}),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains("Host not found"), "{message}");
            assert!(message.contains("hosts.list"), "{message}");
            assert!(
                !message.contains("Hidden"),
                "the message must not name hidden hosts: {message}"
            );
            assert!(
                !message.contains("conn-hidden"),
                "the message must not name hidden ids: {message}"
            );
        }

        // hosts.list still answers with the policy-filtered view only.
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        let hosts = event["data"]["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 1, "{event}");
        assert_eq!(hosts[0]["id"], "conn-alpha");

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn task_records_are_gated_by_the_host_policy() {
        let dir = test_dir("policy-task-hosts");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        save_host(&state, "conn-beta", "Beta", "127.0.0.1", 1);
        // One finished task per host: a task id must not be a way around the
        // host rules that hosts.list and ssh.exec already enforce.
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let mut from_beta = repository
            .create(TaskDraft {
                host_id: "conn-beta".into(),
                host: "Beta".into(),
                command: "echo beta".into(),
                cwd: None,
                agent: None,
                ..TaskDraft::default()
            })
            .expect("task record");
        fs::write(&from_beta.log_path, "beta secret output\n").expect("log file");
        from_beta.status = "succeeded".into();
        from_beta.exit_code = Some(0);
        from_beta.finished_at = Some(from_beta.started_at + 1);
        repository.save(&from_beta).expect("record must save");
        let mut from_alpha = repository
            .create(TaskDraft {
                host_id: "conn-alpha".into(),
                host: "Alpha".into(),
                command: "echo alpha".into(),
                cwd: None,
                agent: None,
                ..TaskDraft::default()
            })
            .expect("task record");
        fs::write(&from_alpha.log_path, "alpha output\n").expect("log file");
        from_alpha.status = "succeeded".into();
        from_alpha.exit_code = Some(0);
        from_alpha.finished_at = Some(from_alpha.started_at + 1);
        repository.save(&from_alpha).expect("record must save");
        drop(repository);

        write_policy(&dir, r#"{"hosts": {"allow": ["alpha"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // The task of a host the policy refuses is refused too, with the same
        // policy_denied code an ssh.exec to that host gets.
        for method in [protocol::METHOD_TASK_STATUS, protocol::METHOD_TASK_LOGS] {
            let id = client
                .send(method, serde_json::json!({"id": from_beta.id}), &token)
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(
                event["code"],
                policy::CODE_POLICY_DENIED,
                "{method}: {event}"
            );
            let message = event["message"].as_str().unwrap_or_default();
            // The refusal names the rule, never the host the policy hides: the
            // caller only presented a task id.
            assert!(message.contains("hosts.list"), "{method}: {message}");
            assert!(!message.contains("Beta"), "{method}: {message}");
            assert!(!message.contains("conn-beta"), "{method}: {message}");
            let entry = wait_for_audit(&dir, |entry| {
                entry["method"] == method && entry["decision"] == "deny"
            })
            .await;
            assert_eq!(entry["reason"], policy::REASON_HOST_NOT_ALLOWED);
            assert_eq!(entry["host"], "conn-beta");
        }

        // The allowed host stays readable, status and log alike.
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({"id": from_alpha.id}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["hostId"], "conn-alpha");

        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": from_alpha.id}),
                &token,
            )
            .await;
        let mut logged = Vec::new();
        loop {
            let event = client.next().await.expect("log stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => logged.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("log data"))
                        .expect("log must be base64"),
                ),
                "exit" => break,
                other => panic!("unexpected log event {other}: {event}"),
            }
        }
        assert_eq!(String::from_utf8_lossy(&logged), "alpha output\n");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_LOGS && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "conn-alpha");
        assert_eq!(entry["reason"], policy::REASON_ALLOWED);

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// M1b-6: a finished record, a `running` record no live bridge owns (a
    /// crash) and an unknown id are refused without touching any SSH channel.
    /// The host rules apply to a cancel exactly as they do to `task.status`.
    #[tokio::test]
    async fn cancelling_a_task_that_is_not_running_is_refused() {
        let dir = test_dir("cancel-not-running");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        save_host(&state, "conn-beta", "Beta", "127.0.0.1", 1);
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let mut finished = repository
            .create(TaskDraft {
                host_id: "conn-alpha".into(),
                host: "Alpha".into(),
                command: "echo done".into(),
                cwd: None,
                agent: None,
                ..TaskDraft::default()
            })
            .expect("task record");
        finished.status = "succeeded".into();
        finished.exit_code = Some(0);
        finished.finished_at = Some(finished.started_at + 1);
        repository.save(&finished).expect("record must save");
        // Nothing in this process streams this record: a cancel must not invent
        // a running task for it.
        let stale = repository
            .create(TaskDraft {
                host_id: "conn-beta".into(),
                host: "Beta".into(),
                command: "sleep 1".into(),
                cwd: None,
                agent: None,
                ..TaskDraft::default()
            })
            .expect("task record");
        drop(repository);

        write_policy(&dir, r#"{"hosts": {"allow": ["alpha"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": finished.id }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_TASK_NOT_RUNNING, "{event}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_CANCEL
        })
        .await;
        assert_eq!(entry["decision"], "deny");
        assert_eq!(entry["reason"], policy::REASON_TASK_NOT_RUNNING);
        assert_eq!(entry["task"], finished.id);

        // The task of a host the policy refuses is refused too, and the refusal
        // does not name the host it hides.
        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": stale.id }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("hosts.list"), "{message}");
        assert!(!message.contains("Beta"), "{message}");
        assert!(!message.contains("conn-beta"), "{message}");

        // An unknown id keeps the repository's not_found path.
        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": "task-404" }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn net_open_and_task_run_complete_the_audit_trail() {
        let Some((fixture, dir, state, handle, token)) =
            start_fixture_bridge("policy-completion").await
        else {
            eprintln!("skipping agent audit trail test: node fixture unavailable");
            return;
        };
        let dest = format!("127.0.0.1:{}", fixture.echo_port);

        // No policy file at all: the bridge default TTL is what the caller is
        // told and what the completion line records.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({"host": "Fixture", "dest": dest}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(
            event["data"]["ttlSec"],
            policy::DEFAULT_NET_TTL_SEC,
            "{event}"
        );
        let forward_id = event["data"]["forwardId"]
            .as_str()
            .expect("forward id must be reported")
            .to_string();

        // Ending the forward must leave a completion line (reason + effective
        // TTL), not just the admission line.
        commands::tunnel_stop(&state, forward_id)
            .await
            .expect("the forward must stop");
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "closed", "{event}");
        assert_eq!(event["reason"], "tunnel-closed", "{event}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_NET_OPEN && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(entry["id"], id);
        assert_eq!(entry["reason"], "tunnel-closed");
        assert_eq!(entry["ttlSec"], policy::DEFAULT_NET_TTL_SEC);
        assert_eq!(entry["dest"], dest);
        drop(client);

        // A task keeps its working directory in the trail: the same command in
        // two directories must not look like the same audit line.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": "echo cwd-check",
                    "cwd": "/srv/app",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        loop {
            let event = client.next().await.expect("task stream must not end early");
            if event["id"] != id {
                continue;
            }
            match event["event"].as_str().unwrap_or_default() {
                "exit" => break,
                "error" => panic!("the task must be admitted: {event}"),
                _ => {}
            }
        }
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RUN
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "conn-fixture");
        assert_eq!(entry["cwd"], "/srv/app");
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest("echo cwd-check")
        );
        drop(client);

        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M2-2b1: `task.run` with `detached: true` uploads the runner below the
    /// remote home, starts it, records its coordinates and closes the stream
    /// with `reason: detached` — without registering the task for `task.cancel`
    /// (this process does not own the runner) and without a completion line.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_task_uploads_and_starts_a_remote_runner() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached").await
        else {
            eprintln!("skipping detached task test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": "echo detached-ok",
                    "cwd": "/srv/app",
                    "shell": "posix",
                    "timeoutSec": 600,
                    "detached": true,
                }),
                &token,
            )
            .await;
        // The first event is the started record, the second closes the stream.
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "task", "{event}");
        let record = &event["task"];
        assert_eq!(record["status"], "running", "{event}");
        assert_eq!(record["detached"], true, "{event}");
        assert_eq!(record["runtime"], detached::RUNTIME, "{event}");
        assert_eq!(record["remotePid"], 4242, "{event}");
        assert_eq!(record["shell"], "posix", "{event}");
        assert!(record["lastCheckedAt"].is_u64(), "{event}");
        let task_id = record["id"].as_str().expect("task id").to_string();
        let remote_dir = record["remoteDir"]
            .as_str()
            .expect("remote dir must be recorded")
            .to_string();
        assert_eq!(remote_dir, format!("/.srs/tasks/{task_id}"), "{event}");

        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "closed", "{event}");
        assert_eq!(event["reason"], "detached", "{event}");

        // The upload really happened: the command is the recorded text with its
        // cwd prefix, the runner is the static template, and the timeout is a
        // file the runner reads.
        let upload_dir = fixture.root.join(".srs").join("tasks").join(&task_id);
        let command = fs::read_to_string(upload_dir.join("command.sh")).expect("command.sh");
        assert_eq!(command, "cd '/srv/app' && echo detached-ok");
        let runner = fs::read_to_string(upload_dir.join("run.sh")).expect("run.sh");
        assert_eq!(runner, detached::runner_script());
        assert_eq!(
            fs::read_to_string(upload_dir.join("timeout")).expect("timeout"),
            "600\n"
        );

        // The record reached the store with the same coordinates.
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "running", "{event}");
        assert_eq!(event["data"]["detached"], true, "{event}");
        assert_eq!(event["data"]["remotePid"], 4242, "{event}");
        assert_eq!(event["data"]["remoteDir"], remote_dir, "{event}");

        // No local cancel handle: the runner is not this process's to stop.
        // M2-2b2 stops it by writing the runner's `cancel` file, and the record
        // stays running until the runner's own state is read.
        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "cancel_requested", "{event}");
        assert_eq!(
            fs::read_to_string(upload_dir.join("cancel")).expect("cancel file"),
            "1\n"
        );

        // The start is audited as a request; a completion line is not written,
        // because nothing finished here.
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RUN && entry["decision"] == "allow"
        })
        .await;
        // `task.run` audits the resolved host id, not the caller's text.
        assert_eq!(entry["host"], "conn-fixture");
        assert!(
            !audit_entries(&dir)
                .iter()
                .any(|entry| entry["method"] == protocol::METHOD_TASK_RUN
                    && entry["phase"] == "completion"),
            "a detached start must not fake a completion"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M2-2b1: the detached-only shell rules are refused as validation before
    /// any SSH work, and no task record is left behind.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_task_refuses_a_windows_shell_before_connecting() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached-shell").await
        else {
            eprintln!("skipping detached shell test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        for shell in ["cmd", "powershell"] {
            let id = client
                .send(
                    protocol::METHOD_TASK_RUN,
                    serde_json::json!({
                        "host": "Fixture",
                        "command": "echo ok",
                        "shell": shell,
                        "detached": true,
                    }),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains("POSIX shell"), "{shell}: {message}");
            assert!(message.contains("Linux or macOS"), "{shell}: {message}");
        }
        assert!(
            fs::read_dir(dir.join(TASKS_DIR))
                .map(|entries| entries.count())
                .unwrap_or(0)
                == 0,
            "a refused detached run must not create a task record"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M2-2b2: `task.status` of a running detached record reads the runner's
    /// files. A missing or unusable `state` keeps the record running (only
    /// `lastCheckedAt` moves and no `error` is invented), a terminal state
    /// closes it with the remote exit code and finish time, and the record is
    /// stored so the next read needs no SSH work.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_task_status_reconciles_its_remote_state() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached-status").await
        else {
            eprintln!("skipping detached status test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        let (task_id, remote_dir) = start_detached_task(&mut client, &token, "echo status-ok").await;
        assert_eq!(remote_dir, format!("/.srs/tasks/{task_id}"));
        let task_dir = fixture.root.join(".srs").join("tasks").join(&task_id);

        // The fixture never ran the runner, so there is no state file yet: the
        // record stays running and only the check time moves.
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "running", "{event}");
        assert!(
            event["data"]["lastCheckedAt"].as_u64().is_some(),
            "a reconcile records when it happened: {event}"
        );
        assert!(event["data"]["error"].is_null(), "{event}");
        let first_check = event["data"]["lastCheckedAt"].as_u64().expect("check time");

        // A state file the runner never writes is a diagnosis, not a state: the
        // record must not become `interrupted` or carry an error field.
        fs::write(task_dir.join("state"), "done\n").expect("state file");
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "running", "{event}");
        assert!(event["data"]["error"].is_null(), "{event}");
        assert!(
            event["data"]["lastCheckedAt"].as_u64().expect("check time") >= first_check,
            "{event}"
        );

        // The terminal state is the commit point: exit code, finish time and the
        // status the runner itself wrote.
        fs::write(task_dir.join("exit_code"), "0\n").expect("exit code file");
        fs::write(task_dir.join("finished_at"), "1700000000\n").expect("finish time file");
        fs::write(task_dir.join("state"), "succeeded\n").expect("state file");
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "succeeded", "{event}");
        assert_eq!(event["data"]["exitCode"], 0, "{event}");
        assert_eq!(
            event["data"]["finishedAt"], 1_700_000_000_000u64,
            "the runner writes seconds; the record holds milliseconds: {event}"
        );

        // The reconciled record reached the store.
        let stored: protocol::TaskRecord = serde_json::from_slice(
            &fs::read(dir.join(TASKS_DIR).join(&task_id).join("meta.json")).expect("meta file"),
        )
        .expect("stored record");
        assert_eq!(stored.status, "succeeded");
        assert_eq!(stored.exit_code, Some(0));
        assert_eq!(stored.finished_at, Some(1_700_000_000_000));

        // A timed-out run carries the finish time and no exit code, even when a
        // stale exit code file is present: the runner never wrote one.
        let (timeout_id, _) = start_detached_task(&mut client, &token, "echo slow").await;
        let timeout_dir = fixture.root.join(".srs").join("tasks").join(&timeout_id);
        fs::write(timeout_dir.join("exit_code"), "137\n").expect("stale exit code");
        fs::write(timeout_dir.join("finished_at"), "1700000001\n").expect("finish time");
        fs::write(timeout_dir.join("state"), "timeout\n").expect("state file");
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": timeout_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "timeout", "{event}");
        assert!(event["data"]["exitCode"].is_null(), "{event}");
        assert_eq!(event["data"]["finishedAt"], 1_700_000_001_000u64, "{event}");

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M2-2b2 hardening: a `state` that still says `running` plus a runner pid
    /// the host no longer has is a ghost. The reconcile closes the record as
    /// `interrupted` — no exit code, the time the check observed, an explanation
    /// in `error` — instead of leaving it `running` forever, while a live pid
    /// only refreshes `lastCheckedAt`.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_task_with_a_dead_runner_pid_is_recorded_interrupted() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached-ghost").await
        else {
            eprintln!("skipping detached ghost test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        // The fixture answers `kill -0 4242` with 0 (alive) and `kill -0 4243`
        // with 1 (gone); 4242 is also the pid its start reports.
        let (alive_id, _) = start_detached_task(&mut client, &token, "echo alive").await;
        let alive_dir = fixture.root.join(".srs").join("tasks").join(&alive_id);
        fs::write(alive_dir.join("state"), "running\n").expect("state file");
        fs::write(alive_dir.join("pid"), "4242\n").expect("pid file");
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": alive_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(
            event["data"]["status"], "running",
            "a live runner pid keeps the record running: {event}"
        );
        assert!(
            event["data"]["lastCheckedAt"].as_u64().is_some(),
            "a check that found the runner alive still moves lastCheckedAt: {event}"
        );
        assert!(event["data"]["error"].is_null(), "{event}");

        let (dead_id, _) = start_detached_task(&mut client, &token, "echo dead").await;
        let dead_dir = fixture.root.join(".srs").join("tasks").join(&dead_id);
        fs::write(dead_dir.join("state"), "running\n").expect("state file");
        fs::write(dead_dir.join("pid"), "4243\n").expect("pid file");
        let before = tasks::now_millis();
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": dead_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(
            event["data"]["status"], "interrupted",
            "a dead runner must not stay running: {event}"
        );
        assert!(
            event["data"]["exitCode"].is_null(),
            "a runner that died wrote no exit status: {event}"
        );
        let finished = event["data"]["finishedAt"].as_u64().expect("finish time");
        assert!(
            finished >= before,
            "{finished} must not predate the check that observed the end ({before})"
        );
        let error = event["data"]["error"].as_str().unwrap_or_default();
        assert!(error.contains("without writing a final state"), "{error}");

        // The stored record carries the same end, so a later read needs no SSH
        // and no second guess.
        let stored: protocol::TaskRecord = serde_json::from_slice(
            &fs::read(dir.join(TASKS_DIR).join(&dead_id).join("meta.json")).expect("meta file"),
        )
        .expect("stored record");
        assert_eq!(stored.status, "interrupted");
        assert_eq!(stored.exit_code, None);
        assert_eq!(stored.finished_at, Some(finished));

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M2-2b2/M2-2c: `task.logs` of a detached task is one bounded snapshot of
    /// the remote log, `--follow` streams that same remote log to the runner's
    /// own end, and `task.cancel` writes the runner's `cancel` file and answers
    /// `cancel_requested` without rewriting the record.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_task_log_snapshot_and_cancel_request() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached-logs").await
        else {
            eprintln!("skipping detached log test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        let (task_id, _) = start_detached_task(&mut client, &token, "echo log-ok").await;
        let task_dir = fixture.root.join(".srs").join("tasks").join(&task_id);

        // Cancel: the answer is the admission, the runner's file is the stop and
        // the record stays running until the runner's own state is read.
        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "cancel_requested", "{event}");
        assert_eq!(event["data"]["id"], task_id, "{event}");
        assert_eq!(
            fs::read_to_string(task_dir.join("cancel")).expect("cancel file"),
            "1\n"
        );
        let stored: protocol::TaskRecord = serde_json::from_slice(
            &fs::read(dir.join(TASKS_DIR).join(&task_id).join("meta.json")).expect("meta file"),
        )
        .expect("stored record");
        assert_eq!(
            stored.status, "running",
            "a cancel request must not rewrite the record"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_CANCEL && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_CANCEL_REQUESTED);
        assert_eq!(entry["task"], task_id);

        // The log snapshot is the remote `output.log`, base64 on the wire.
        fs::write(task_dir.join("output.log"), "line one\nline two\n").expect("log file");
        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(event["data"].as_str().expect("base64 stdout"))
            .expect("stdout must be base64");
        assert_eq!(String::from_utf8(bytes).expect("UTF-8"), "line one\nline two\n");
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "exit", "{event}");
        assert_eq!(event["code"], 0, "a snapshot exits 0 like the local one: {event}");

        // `follow` streams that remote log instead of refusing: the snapshot
        // bytes arrive first, then the task's own end (M2-2c). The runner's
        // verdict is written before the follower arrives, so one pass carries
        // the remaining bytes and the closing `exit`.
        fs::write(task_dir.join("exit_code"), "0\n").expect("exit code file");
        fs::write(task_dir.join("finished_at"), "1700000000\n").expect("finish time file");
        fs::write(task_dir.join("state"), "succeeded\n").expect("state file");
        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": task_id, "follow": true }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(event["data"].as_str().expect("base64 stdout"))
            .expect("stdout must be base64");
        assert_eq!(
            String::from_utf8(bytes).expect("UTF-8"),
            "line one\nline two\n",
            "a follow starts with the same bounded tail a snapshot answers"
        );
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "exit", "{event}");
        assert_eq!(
            event["code"], 0,
            "an ended detached task exits with its own code: {event}"
        );
        assert_eq!(event["cancelled"], false, "{event}");
        assert_eq!(event["timedOut"], false, "{event}");

        // A runner that has not written a log yet is an empty answer, not an
        // error: the reconcile failure (no state file) must not hide it either.
        fs::remove_file(task_dir.join("output.log")).expect("remove log file");
        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "notice", "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("output.log"),
            "{event}"
        );
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "exit", "{event}");
        assert_eq!(event["code"], 0, "{event}");

        // A run that already ended is never cancelled after the fact: the
        // reconcile before the request answers `task_not_running`, writes no
        // cancel file into the finished directory, and stores what the runner
        // itself wrote.
        let (finished_id, _) = start_detached_task(&mut client, &token, "echo done").await;
        let finished_dir = fixture.root.join(".srs").join("tasks").join(&finished_id);
        fs::write(finished_dir.join("exit_code"), "0\n").expect("exit code");
        fs::write(finished_dir.join("finished_at"), "1700000000\n").expect("finish time");
        fs::write(finished_dir.join("state"), "succeeded\n").expect("state file");
        let id = client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": finished_id }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_TASK_NOT_RUNNING, "{event}");
        assert!(
            !finished_dir.join("cancel").exists(),
            "a finished run must not receive a cancel file"
        );
        let stored: protocol::TaskRecord = serde_json::from_slice(
            &fs::read(dir.join(TASKS_DIR).join(&finished_id).join("meta.json"))
                .expect("meta file"),
        )
        .expect("stored record");
        assert_eq!(
            stored.status, "succeeded",
            "the check before the cancel stores the runner's own verdict"
        );
        assert_eq!(stored.exit_code, Some(0));

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// One `task.logs --follow` event of a detached task, base64 decoded when it
    /// is stdout.
    async fn next_detached_log_event(client: &mut Client, id: &str) -> (String, Value) {
        let event = tokio::time::timeout(Duration::from_secs(60), client.next_for(id))
            .await
            .expect("the followed detached log must not hang");
        let stdout = if event["event"] == "stdout" {
            String::from_utf8(
                base64::engine::general_purpose::STANDARD
                    .decode(event["data"].as_str().expect("log data"))
                    .expect("log must be base64"),
            )
            .expect("the test log is UTF-8")
        } else {
            String::new()
        };
        (stdout, event)
    }

    /// M2-2c: `task.logs --follow` of a detached task reads the remote log from
    /// the snapshot's offset on, so the bytes a running runner appends arrive
    /// while it works. A log that was truncated or replaced is re-read from the
    /// start with a notice instead of looking silent, and the stream ends with
    /// the record's own status: the runner's exit code, `cancelled` with no code,
    /// or `timedOut`.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_detached_log_follow_streams_new_bytes_and_reports_the_end() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("detached-follow").await
        else {
            eprintln!("skipping detached log follow test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        let (task_id, remote_dir) = start_detached_task(&mut client, &token, "echo follow").await;
        assert_eq!(remote_dir, format!("/.srs/tasks/{task_id}"));
        let task_dir = fixture.root.join(".srs").join("tasks").join(&task_id);
        let log_path = task_dir.join("output.log");
        // A runner that is still working: the fixture answers `kill -0 4242`
        // with 0, so each reconcile keeps the record running.
        fs::write(task_dir.join("state"), "running\n").expect("state file");
        fs::write(task_dir.join("pid"), "4242\n").expect("pid file");
        fs::write(&log_path, "line one\n").expect("log file");

        let mut follower = Client::connect(&handle).await;
        let follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": task_id, "follow": true }),
                &token,
            )
            .await;

        // The first event is the snapshot tail, taken from the offset the
        // follower continues at.
        let (stdout, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        assert_eq!(stdout, "line one\n", "{event}");

        // Bytes the runner appends after the follower arrived are picked up by
        // a later poll, once, without repeating the snapshot.
        append_task_log(&log_path.to_string_lossy(), "line two\n");
        let (stdout, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        assert_eq!(stdout, "line two\n", "{event}");

        // A log replaced by a shorter one is shorter than the followed offset:
        // the follower restarts at 0 and says why.
        fs::write(&log_path, "xy\n").expect("rotated log");
        let (_, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "notice", "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("shorter than byte offset"),
            "{event}"
        );
        let (stdout, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        assert_eq!(stdout, "xy\n", "the rotated log is read from its start: {event}");

        // The runner's own verdict ends the follow with its exit status.
        fs::write(task_dir.join("exit_code"), "0\n").expect("exit code file");
        fs::write(task_dir.join("finished_at"), "1700000000\n").expect("finish time");
        fs::write(task_dir.join("state"), "succeeded\n").expect("state file");
        let (stdout, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "exit", "no bytes were left: {event}");
        assert_eq!(stdout, "", "{event}");
        assert_eq!(event["code"], 0, "{event}");
        assert_eq!(event["cancelled"], false, "{event}");
        assert_eq!(event["timedOut"], false, "{event}");
        let stored: protocol::TaskRecord = serde_json::from_slice(
            &fs::read(dir.join(TASKS_DIR).join(&task_id).join("meta.json")).expect("meta file"),
        )
        .expect("stored record");
        assert_eq!(
            stored.status, "succeeded",
            "following a log stores the reconciled record"
        );
        assert_eq!(stored.exit_code, Some(0));

        // A cancelled runner ends the follow as a cancellation with no code,
        // exactly like the local follow's 130.
        let (cancelled_id, _) = start_detached_task(&mut client, &token, "echo stop").await;
        let cancelled_dir = fixture.root.join(".srs").join("tasks").join(&cancelled_id);
        fs::write(cancelled_dir.join("state"), "running\n").expect("state file");
        fs::write(cancelled_dir.join("pid"), "4242\n").expect("pid file");
        let mut follower = Client::connect(&handle).await;
        let follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": cancelled_id, "follow": true }),
                &token,
            )
            .await;
        // A runner without a log yet is a notice, not an error.
        let (_, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "notice", "{event}");
        fs::write(cancelled_dir.join("finished_at"), "1700000001\n").expect("finish time");
        fs::write(cancelled_dir.join("state"), "cancelled\n").expect("state file");
        let (_, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "exit", "{event}");
        assert_eq!(event["cancelled"], true, "{event}");
        assert!(event["code"].is_null(), "a cancelled run has no code: {event}");
        assert_eq!(event["timedOut"], false, "{event}");

        // A timed-out runner is flagged, with no exit code of its own.
        let (timeout_id, _) = start_detached_task(&mut client, &token, "echo slow").await;
        let timeout_dir = fixture.root.join(".srs").join("tasks").join(&timeout_id);
        fs::write(timeout_dir.join("state"), "running\n").expect("state file");
        fs::write(timeout_dir.join("pid"), "4242\n").expect("pid file");
        fs::write(timeout_dir.join("output.log"), "partial\n").expect("log file");
        let mut follower = Client::connect(&handle).await;
        let follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": timeout_id, "follow": true }),
                &token,
            )
            .await;
        let (stdout, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "stdout", "{event}");
        assert_eq!(stdout, "partial\n", "{event}");
        fs::write(timeout_dir.join("finished_at"), "1700000002\n").expect("finish time");
        fs::write(timeout_dir.join("state"), "timeout\n").expect("state file");
        let (_, event) = next_detached_log_event(&mut follower, &follow_id).await;
        assert_eq!(event["event"], "exit", "{event}");
        assert_eq!(event["timedOut"], true, "{event}");
        assert_eq!(event["cancelled"], false, "{event}");
        assert!(event["code"].is_null(), "a timeout has no code: {event}");

        // A viewer that leaves only stops watching: the detached runner and its
        // record are untouched (a follow never writes the cancel file).
        let (watched_id, _) = start_detached_task(&mut client, &token, "echo watch").await;
        let watched_dir = fixture.root.join(".srs").join("tasks").join(&watched_id);
        fs::write(watched_dir.join("state"), "running\n").expect("state file");
        fs::write(watched_dir.join("pid"), "4242\n").expect("pid file");
        fs::write(watched_dir.join("output.log"), "watching\n").expect("log file");
        let mut viewer = Client::connect(&handle).await;
        let watch_id = viewer
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({ "id": watched_id, "follow": true }),
                &token,
            )
            .await;
        let (stdout, event) = next_detached_log_event(&mut viewer, &watch_id).await;
        assert_eq!(stdout, "watching\n", "{event}");
        drop(viewer);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(
            !watched_dir.join("cancel").exists(),
            "a viewer must never cancel a detached runner"
        );
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({ "id": watched_id }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(
            event["data"]["status"], "running",
            "a disconnected viewer leaves the task running: {event}"
        );

        drop(follower);
        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test]
    async fn command_rules_refuse_denied_patterns_and_require_allow_matches() {
        let dir = test_dir("policy-commands");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"commands": {"denyContains": ["rm -rf"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // The match is a case-insensitive substring, for exec and task alike.
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "sudo RM -RF /srv"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("commands.denyContains"), "{message}");

        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "Alpha", "command": "rm -rf /srv/tmp"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");

        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RUN && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_COMMAND_DENIED);

        // A non-empty allow list requires a match.
        write_policy(&dir, r#"{"commands": {"allowContains": ["echo "]}}"#);
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "ls /"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("commands.allowContains"), "{message}");

        let _id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "echo ok"}),
                &token,
            )
            .await;
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC
                && entry["decision"] == "allow"
                && entry["commandLen"] == "echo ok".len()
        })
        .await;

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn network_rules_check_destination_and_maximum_ttl() {
        let dir = test_dir("policy-network");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(
            &dir,
            r#"{"network": {"allowDestinations": ["db.internal:5432"], "maxTtlSec": 60}}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // A TTL past the maximum is refused instead of being silently shortened.
        let id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({
                    "host": "Alpha",
                    "dest": "db.internal:5432",
                    "ttlSec": 3600,
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("maxTtlSec") && message.contains("60"),
            "{message}"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_NET_OPEN
                && entry["decision"] == "deny"
                && entry["ttlSec"] == 3600
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_TTL_EXCEEDS_MAX);

        // Just past the maximum is refused the same way (the boundary is not a
        // special case that silently shortens the request).
        let id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({"host": "Alpha", "dest": "db.internal:5432", "ttlSec": 90}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_NET_OPEN
                && entry["decision"] == "deny"
                && entry["ttlSec"] == 90
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_TTL_EXCEEDS_MAX);

        // Another port or another host is not the same destination.
        for dest in ["db.internal:5433", "other.internal:5432"] {
            let id = client
                .send(
                    protocol::METHOD_NET_OPEN,
                    serde_json::json!({"host": "Alpha", "dest": dest, "ttlSec": 10}),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{dest}: {event}");
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains("allowDestinations"), "{dest}: {message}");
        }

        // An omitted TTL never becomes "forever": the policy maximum fills it
        // in, and the admission line records the effective value.
        let _id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({"host": "Alpha", "dest": "db.internal:5432"}),
                &token,
            )
            .await;
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_NET_OPEN
                && entry["decision"] == "allow"
                && entry["ttlSec"] == 60
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_ALLOWED);
        assert_eq!(entry["dest"], "db.internal:5432");

        // An admitted destination inside the maximum is audited with its TTL.
        let _id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({
                    "host": "Alpha",
                    "dest": "db.internal:5432",
                    "ttlSec": 30,
                }),
                &token,
            )
            .await;
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_NET_OPEN
                && entry["decision"] == "allow"
                && entry["ttlSec"] == 30
        })
        .await;
        assert_eq!(entry["dest"], "db.internal:5432");

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_broken_policy_file_fails_closed_until_it_is_fixed() {
        let dir = test_dir("policy-broken");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, "{\"mode\": ");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // Even ping and hosts.list are refused: a policy nobody can parse must
        // never be treated as "no policy".
        for (method, params) in [
            (protocol::METHOD_PING, serde_json::json!({})),
            (protocol::METHOD_HOSTS_LIST, serde_json::json!({})),
        ] {
            let id = client.send(method, params, &token).await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(
                event["code"],
                policy::CODE_POLICY_ERROR,
                "{method}: {event}"
            );
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains("agent-policy.json"), "{message}");
            assert!(message.contains("refused"), "{message}");
        }

        let entry =
            wait_for_audit(&dir, |entry| entry["reason"] == policy::REASON_POLICY_ERROR).await;
        assert_eq!(entry["decision"], "deny");

        // Fixing the file takes effect on the next request, without a restart.
        write_policy(&dir, r#"{"mode": "allow"}"#);
        let id = client
            .send(protocol::METHOD_PING, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn audit_lines_record_decisions_without_secrets() {
        let dir = test_dir("policy-audit");
        let state = test_state(&dir);
        save_host(&state, "conn-denied", "Denied", "127.0.0.1", 1);
        write_policy(&dir, r#"{"hosts": {"deny": ["denied"]}}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");

        let command = "export API_TOKEN=SUPER-SECRET-VALUE; deploy";
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Denied", "command": command}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");

        let deny = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(deny["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(deny["host"], "conn-denied");
        assert_eq!(deny["id"], id);
        assert_eq!(deny["commandLen"], command.len());
        assert_eq!(deny["commandSha256"], policy::command_digest(command));
        assert!(deny["ts"].as_u64().unwrap_or(0) > 0, "{deny}");

        let list =
            wait_for_audit(&dir, |entry| entry["method"] == protocol::METHOD_HOSTS_LIST).await;
        assert_eq!(list["decision"], "allow");
        assert_eq!(list["reason"], policy::REASON_LISTED);

        // The audit file names what happened, never the command text and never
        // the endpoint token.
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("SUPER-SECRET-VALUE"), "{text}");
        assert!(!text.contains("API_TOKEN"), "{text}");
        assert!(
            !text.contains(&token),
            "the endpoint token must never be audited"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn destinations_parse_and_validate() {
        assert_eq!(
            parse_destination("db.internal:5432").unwrap(),
            ("db.internal".to_string(), 5432)
        );
        assert_eq!(
            parse_destination("[::1]:8080").unwrap(),
            ("::1".to_string(), 8080)
        );
        assert!(parse_destination("db.internal").is_err());
        assert!(parse_destination("db:0").is_err());
        assert!(parse_destination(":22").is_err());
    }

    #[test]
    fn cwd_is_quoted_for_each_remote_shell() {
        // POSIX (default): single quotes, with the usual '\'' escape.
        assert_eq!(shell_quote("/srv/app"), "'/srv/app'");
        assert_eq!(shell_quote("/srv/it's"), "'/srv/it'\\''s'");
        assert_eq!(
            with_working_dir(Some("/srv/it's"), "pwd", RemoteShell::Posix).unwrap(),
            "cd '/srv/it'\\''s' && pwd"
        );
        // cmd.exe needs `cd /d` and double quotes.
        assert_eq!(
            with_working_dir(Some(r"C:\Program Files\App"), "dir", RemoteShell::Cmd).unwrap(),
            "cd /d \"C:\\Program Files\\App\" && dir"
        );
        assert!(
            with_working_dir(Some(r#"C:\a"b"#), "dir", RemoteShell::Cmd).is_err(),
            "a double quote cannot be escaped inside a quoted cmd path"
        );
        assert!(
            with_working_dir(Some(r"C:\a%PATH%b"), "dir", RemoteShell::Cmd).is_err(),
            "cmd would expand %NAME% instead of using the literal directory"
        );
        // PowerShell: -LiteralPath with doubled single quotes.
        assert_eq!(
            with_working_dir(Some(r"C:\it's"), "Get-Location", RemoteShell::PowerShell).unwrap(),
            "Set-Location -LiteralPath 'C:\\it''s'; Get-Location"
        );
        // No cwd: the command is passed through unchanged.
        assert_eq!(
            with_working_dir(None, "pwd", RemoteShell::Posix).unwrap(),
            "pwd"
        );
        assert_eq!(
            with_working_dir(Some("   "), "pwd", RemoteShell::Posix).unwrap(),
            "pwd"
        );
        // Shell selection is explicit and validated.
        assert_eq!(RemoteShell::parse(None).unwrap(), RemoteShell::Posix);
        assert_eq!(
            RemoteShell::parse(Some("posix")).unwrap(),
            RemoteShell::Posix
        );
        assert_eq!(RemoteShell::parse(Some("cmd")).unwrap(), RemoteShell::Cmd);
        assert_eq!(
            RemoteShell::parse(Some("powershell")).unwrap(),
            RemoteShell::PowerShell
        );
        assert!(RemoteShell::parse(Some("bash")).is_err());
    }

    /// M2-2b1: the runner gets the same timeout rules the attached runtime applies,
/// because it has to enforce the limit on its own once the bridge is gone.
    #[test]
    fn a_detached_runner_gets_the_same_timeout_rules() {
        assert_eq!(detached_timeout_sec(None), DEFAULT_TIMEOUT_SEC);
        assert_eq!(detached_timeout_sec(Some(0)), 0);
        assert_eq!(detached_timeout_sec(Some(600)), 600);
        assert_eq!(detached_timeout_sec(Some(u64::MAX)), MAX_TIMEOUT_SEC);
    }

    /// M2-2b1: a detached run is a POSIX shell script on the remote host, so the
    /// `cwd` shell must be POSIX. An attached run keeps accepting all three.
    #[test]
    fn a_detached_run_refuses_a_windows_shell() {
        for detached in [false] {
            for shell in [
                RemoteShell::Posix,
                RemoteShell::Cmd,
                RemoteShell::PowerShell,
            ] {
                assert!(
                    check_detached_shell(detached, shell).is_ok(),
                    "{detached}/{shell:?}"
                );
            }
        }
        assert!(check_detached_shell(true, RemoteShell::Posix).is_ok());
        for shell in [RemoteShell::Cmd, RemoteShell::PowerShell] {
            let error = check_detached_shell(true, shell).expect_err("must be refused");
            assert!(error.contains("POSIX shell"), "{shell:?}: {error}");
            assert!(error.contains("Linux or macOS"), "{shell:?}: {error}");
            assert!(error.contains("Windows remote"), "{shell:?}: {error}");
        }
    }

    #[test]
    fn task_logs_stop_at_their_byte_budget() {
        let dir = test_dir("log-budget");
        fs::create_dir_all(&dir).expect("test dir");
        let path = dir.join("stdout.log");
        fs::write(&path, "").expect("log file");
        let mut log = LogFile::open(path.to_str().expect("utf-8 path"), 8).expect("log must open");
        assert!(log.write(b"12345678"));
        assert!(!log.write(b"9"), "a write past the budget must be refused");
        let error = log.finish().expect("the budget must be reported");
        assert!(error.contains("limit"), "{error}");
        assert_eq!(fs::read(&path).expect("log file").len(), 8);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn task_id_and_shell_errors_classify_as_validation() {
        assert_eq!(
            classify("Task id may only contain letters, digits, '-', '_' and '.'"),
            protocol::CODE_VALIDATION
        );
        assert_eq!(
            classify("--cwd must not contain `\"`, `%` or newlines for --shell cmd"),
            protocol::CODE_VALIDATION
        );
        assert_eq!(
            classify("Host must not be empty"),
            protocol::CODE_VALIDATION
        );
        assert_eq!(
            classify("Task not found: task-1 (os error 2)"),
            protocol::CODE_NOT_FOUND
        );
    }

    #[test]
    fn timeout_arguments_map_to_documented_bounds() {
        assert_eq!(
            timeout_of(None),
            Some(Duration::from_secs(DEFAULT_TIMEOUT_SEC))
        );
        assert_eq!(timeout_of(Some(0)), None);
        assert_eq!(timeout_of(Some(15)), Some(Duration::from_secs(15)));
        assert_eq!(
            timeout_of(Some(u64::MAX)),
            Some(Duration::from_secs(MAX_TIMEOUT_SEC))
        );
    }

    #[test]
    fn exit_code_prefers_the_timeout_marker_on_the_agent_side() {
        // The CLI maps the terminal event to an exit code; a timeout ends the
        // stream and must win over any status the server reported first.
        assert_eq!(crate::agent::cli::exit_code_of(Some(3), true), 124);
        assert_eq!(crate::agent::cli::exit_code_of(Some(0), false), 0);
    }

    // ------------------------------------------------------- endpoint trust
    //
    // The descriptor and the environment are attacker-influenced (a file in a
    // directory, a variable), so the CLI validates both before it sends the
    // token anywhere. These tests lock the environment against the CLI test
    // that briefly sets SRS_AGENT_TOKEN/SRS_AGENT_ENDPOINT.

    static ENV_LOCK: StdMutex<()> = StdMutex::new(());

    pub(crate) fn env_guard() -> std::sync::MutexGuard<'static, ()> {
        ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn write_endpoint(dir: &Path, address: &str, token_file: &str) -> PathBuf {
        let agent_dir = dir.join(AGENT_DIR);
        fs::create_dir_all(&agent_dir).expect("agent dir");
        let endpoint = protocol::EndpointFile {
            transport: "tcp".into(),
            address: address.into(),
            protocol: protocol::PROTOCOL_VERSION,
            pid: 1,
            token_file: token_file.into(),
        };
        let path = agent_dir.join(ENDPOINT_FILE);
        fs::write(
            &path,
            serde_json::to_vec_pretty(&endpoint).expect("descriptor must encode"),
        )
        .expect("descriptor must be written");
        path
    }

    #[test]
    fn endpoint_addresses_must_be_loopback() {
        let _env = env_guard();
        let dir = test_dir("endpoint-address");
        fs::create_dir_all(dir.join(AGENT_DIR)).expect("agent dir");
        fs::write(dir.join(AGENT_DIR).join(TOKEN_FILE), "secret\n").expect("token file");

        for address in [
            "203.0.113.10:4000",
            "[2001:db8::1]:4000",
            "[::ffff:8.8.8.8]:53",
        ] {
            let path = write_endpoint(&dir, address, TOKEN_FILE);
            let error = read_endpoint(&path).expect_err("non-loopback must be refused");
            assert!(error.contains("loopback"), "{address}: {error}");
        }
        // A host name is not an address at all: it could resolve anywhere.
        let path = write_endpoint(&dir, "evil.example:4000", TOKEN_FILE);
        let error = read_endpoint(&path).expect_err("a host name must be refused");
        assert!(error.contains("IP:port"), "{error}");
        // The port still has to parse.
        let path = write_endpoint(&dir, "127.0.0.1:not-a-port", TOKEN_FILE);
        assert!(read_endpoint(&path).is_err());

        // A legitimate loopback descriptor still loads, with the trimmed token.
        let path = write_endpoint(&dir, "127.0.0.1:4321", TOKEN_FILE);
        let info = read_endpoint(&path).expect("loopback descriptor must load");
        assert_eq!(info.address, "127.0.0.1:4321");
        assert_eq!(info.token, "secret");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_file_cannot_leave_the_agent_directory() {
        let _env = env_guard();
        let dir = test_dir("endpoint-token");
        fs::create_dir_all(dir.join(AGENT_DIR)).expect("agent dir");
        fs::write(dir.join("victim"), "stolen\n").expect("victim file");
        fs::write(dir.join(AGENT_DIR).join(TOKEN_FILE), "secret\n").expect("token file");

        for name in [
            "../victim",
            "..\\victim",
            "nested/token",
            "nested\\token",
            "/etc/passwd",
            r"C:\Windows\win.ini",
            "..",
            ".",
            "token/..",
        ] {
            let path = write_endpoint(&dir, "127.0.0.1:4321", name);
            let error = read_endpoint(&path).expect_err("an escaping tokenFile must be refused");
            assert!(
                error.contains("unsafe tokenFile"),
                "{name} must be rejected, got: {error}"
            );
        }

        // A directory or a missing file is not a token file either.
        fs::create_dir_all(dir.join(AGENT_DIR).join("token-dir")).expect("token dir");
        let path = write_endpoint(&dir, "127.0.0.1:4321", "token-dir");
        let error = read_endpoint(&path).expect_err("a directory must be refused");
        assert!(error.contains("not a regular file"), "{error}");

        let path = write_endpoint(&dir, "127.0.0.1:4321", "absent");
        let error = read_endpoint(&path).expect_err("a missing token must be refused");
        assert!(error.contains("Could not read the agent token"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn token_symlinks_cannot_escape_the_agent_directory() {
        use std::os::unix::fs::symlink;

        let _env = env_guard();
        let dir = test_dir("endpoint-symlink");
        fs::create_dir_all(dir.join(AGENT_DIR)).expect("agent dir");
        let victim = dir.join("victim");
        fs::write(&victim, "stolen\n").expect("victim file");
        symlink(&victim, dir.join(AGENT_DIR).join(TOKEN_FILE)).expect("symlink");
        let path = write_endpoint(&dir, "127.0.0.1:4321", TOKEN_FILE);
        let error = read_endpoint(&path).expect_err("a symlink escape must be refused");
        assert!(error.contains("escapes"), "{error}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_working_directory_is_not_probed_for_a_descriptor() {
        let _env = env_guard();
        let cwd = std::env::current_dir().expect("cwd");
        // Some harnesses run the test binary from its own directory. In that
        // layout the exe-relative `startup-data` is the legitimate install
        // location and would coincidence with the forged path; skip only that
        // ambiguous case. The production behaviour (no cwd candidate) is also
        // covered by the black-box CLI tests.
        if std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
            .as_deref()
            == Some(cwd.as_path())
        {
            return;
        }
        // A repository-relative `startup-data/agent/endpoint.json` must never be
        // a candidate: it would let a cloned repo point the CLI's token at a
        // server it controls.
        let forged = cwd.join("startup-data");
        let candidates = data_dir_candidates();
        assert!(
            !candidates.contains(&forged),
            "the working directory must not be probed: {candidates:?}"
        );
        assert!(!candidates
            .iter()
            .any(|dir| dir.join(AGENT_DIR).join(ENDPOINT_FILE)
                == forged.join(AGENT_DIR).join(ENDPOINT_FILE)));
    }

    #[test]
    fn literal_endpoint_addresses_must_be_loopback() {
        let address: SocketAddr = "203.0.113.9:1234".parse().expect("address");
        let error = require_loopback_address(address).expect_err("non-loopback must be refused");
        assert!(error.contains("loopback"), "{error}");
        let address: SocketAddr = "127.0.0.1:1234".parse().expect("address");
        assert!(require_loopback_address(address).is_ok());
        let address: SocketAddr = "[::1]:1234".parse().expect("address");
        assert!(require_loopback_address(address).is_ok());
    }

    #[test]
    fn a_second_instance_does_not_replace_the_endpoint() {
        let dir = test_dir("instance-lock");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("the first instance must start");
        let endpoint_before = fs::read_to_string(handle.endpoint_path()).expect("descriptor");

        let error = start(Arc::clone(&state), &dir)
            .expect_err("a second instance must not take over the bridge");
        assert!(error.contains("instance"), "{error}");
        assert_eq!(
            fs::read_to_string(handle.endpoint_path()).expect("descriptor"),
            endpoint_before,
            "the first instance's descriptor must stay intact"
        );

        // `stop` releases the lock, so a later start may take over.
        handle.stop();
        let handle = start(Arc::clone(&state), &dir).expect("the lock must be released on stop");
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_endpoint_is_published_atomically() {
        let dir = test_dir("endpoint-atomic");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("the agent must start");
        let agent_dir = dir.join(AGENT_DIR);
        assert!(
            !agent_dir.join("endpoint.tmp").exists(),
            "the descriptor must be renamed into place, not written in place"
        );
        assert!(
            !agent_dir.join("token.tmp").exists(),
            "no temporary token file may be left behind"
        );
        // A complete descriptor is readable immediately, and it names the port
        // that is actually served.
        let info = read_endpoint(handle.endpoint_path()).expect("the descriptor must load");
        assert_eq!(info.address, handle.address().to_string());
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_shared_data_dir_check_uses_the_served_directory() {
        let (home, local, outside) = if cfg!(windows) {
            (
                PathBuf::from("C:/srs-home"),
                PathBuf::from("C:/srs-local"),
                PathBuf::from("D:/srv/shared"),
            )
        } else {
            (
                PathBuf::from("/home/srs-home"),
                PathBuf::from("/var/lib/srs-local"),
                PathBuf::from("/srv/shared"),
            )
        };
        let roots = vec![home.clone(), local.clone()];
        assert!(data_dir_is_inside(&roots, &home.join("startup-data")));
        assert!(data_dir_is_inside(&roots, &local.join("data")));
        assert!(!data_dir_is_inside(&roots, &outside));
        // A relative directory is resolved before the comparison, so it is
        // never mistaken for a private location just because it looks short.
        assert!(!data_dir_is_inside(&roots, Path::new("relative-data")));
    }

    // ---------------------------------------------------------------- fixture
    //
    // End-to-end coverage of exec, net.open and task persistence against the
    // repository's Node SSH fixture (tauri/test/test-server.js, the same server
    // the Rust smoke suite uses). Requires `node` on PATH; the test reports a
    // skip instead of failing when it is missing so a Rust-only machine still
    // gets the unit coverage above.

    pub(crate) struct Fixture {
        child: Child,
        pub(crate) host: String,
        pub(crate) port: u16,
        username: String,
        private_key: String,
        pub(crate) echo_port: u16,
        root: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    /// Remove a host-key pin left by an earlier fixture run on a recycled
    /// 127.0.0.1 port. The fixture generates a fresh key each time, so a stale TOFU
    /// pin would otherwise reject the new server before the test reaches its code.
    fn clear_fixture_hostkey(host: &str, port: u16) {
        if let Ok(name) = crate::hostkeys::credential_name(host, port) {
            if let Ok(secret) = crate::credential_store::hostkey_secret(&name) {
                let _ = crate::credential_store::delete(&secret);
            }
        }
    }

    fn start_fixture() -> Option<Fixture> {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../test/agent-fixture.js");
        let mut child = match Command::new("node")
            .arg(&script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
        {
            Ok(child) => child,
            // A Rust-only machine without Node is the one legitimate skip. Any
            // other startup failure would silently drop the only end-to-end
            // coverage, so it must fail the test instead.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if std::env::var_os("SRS_AGENT_E2E").is_some() {
                    panic!("SRS_AGENT_E2E is set but node was not found");
                }
                return None;
            }
            Err(error) => panic!("could not start the Node agent fixture: {error}"),
        };
        let stdout = child
            .stdout
            .take()
            .expect("agent fixture stdout must be piped");
        let mut reader = std::io::BufReader::new(stdout);
        let mut line = String::new();
        let read = std::io::BufRead::read_line(&mut reader, &mut line)
            .expect("agent fixture must write its JSON line");
        assert!(
            read > 0,
            "agent fixture exited before writing its JSON line"
        );
        let value: Value = serde_json::from_str(line.trim()).unwrap_or_else(|error| {
            panic!("agent fixture JSON must parse: {error}; line={line:?}")
        });
        let fixture = Fixture {
            child,
            host: value["host"].as_str().expect("fixture host").to_string(),
            port: value["port"].as_u64().expect("fixture port") as u16,
            username: value["username"]
                .as_str()
                .expect("fixture username")
                .to_string(),
            private_key: value["userPrivateKey"]
                .as_str()
                .expect("fixture userPrivateKey")
                .to_string(),
            echo_port: value["echoPort"].as_u64().expect("fixture echoPort") as u16,
            root: PathBuf::from(value["root"].as_str().expect("fixture root")),
        };
        clear_fixture_hostkey(&fixture.host, fixture.port);
        Some(fixture)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exec_forward_and_task_round_trip_against_a_real_ssh_server() {
        let Some(fixture) = start_fixture() else {
            eprintln!("skipping agent end-to-end test: node fixture unavailable");
            return;
        };
        let dir = test_dir("e2e");
        let state = test_state(&dir);
        let key_path = dir.join("fixture_key");
        fs::write(&key_path, &fixture.private_key).expect("key must be written");
        commands::store(&state)
            .expect("store must exist")
            .save_connection(ConnectionInput {
                id: "conn-fixture".into(),
                name: "Fixture".into(),
                host: fixture.host.clone(),
                port: fixture.port,
                username: fixture.username.clone(),
                auth_type: "key".into(),
                private_key_path: key_path.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .expect("fixture profile must save");

        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();

        // ---- ssh exec streams stdout and reports the exit status ----
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Fixture", "command": "echo ok", "timeoutSec": 30}),
                &token,
            )
            .await;
        let mut stdout = Vec::new();
        let exit = loop {
            let event = client.next().await.expect("exec stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => {
                    let data = event["data"].as_str().expect("stdout data");
                    stdout.extend(
                        base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("stdout must be base64"),
                    );
                }
                "exit" => break event,
                other => panic!("unexpected exec event {other}: {event}"),
            }
        };
        assert_eq!(String::from_utf8_lossy(&stdout), "ok\n");
        assert_eq!(exit["code"], 0);

        // ---- task run persists a record and its log ----
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "conn-fixture", "command": "echo task-ok", "timeoutSec": 30}),
                &token,
            )
            .await;
        let mut task_id = None;
        let mut task_stdout = Vec::new();
        loop {
            let event = client.next().await.expect("task stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "task" => {
                    if task_id.is_none() {
                        assert_eq!(event["task"]["status"], "running");
                        // A plain `task.run` is not an agent task: no adapter
                        // is recorded and the key is absent, not null.
                        assert!(
                            event["task"].get("agent").is_none(),
                            "task.run must not name an agent: {event}"
                        );
                        task_id = event["task"]["id"].as_str().map(str::to_string);
                    }
                }
                "stdout" => {
                    let data = event["data"].as_str().expect("stdout data");
                    task_stdout.extend(
                        base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("stdout must be base64"),
                    );
                }
                "exit" => break,
                "stderr" => {}
                other => panic!("unexpected task event {other}: {event}"),
            }
        }
        let task_id = task_id.expect("task id must arrive before the output");
        assert_eq!(String::from_utf8_lossy(&task_stdout), "task-ok\n");

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({"id": task_id}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "succeeded");
        assert_eq!(event["data"]["exitCode"], 0);
        assert_eq!(event["data"]["hostId"], "conn-fixture");
        assert!(
            event["data"].get("agent").is_none(),
            "the persisted task.run record must stay an ordinary task: {event}"
        );
        let log_path = event["data"]["logPath"]
            .as_str()
            .expect("log path")
            .to_string();
        assert_eq!(
            fs::read_to_string(&log_path).expect("log file"),
            "task-ok\n"
        );

        let id = client
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id}),
                &token,
            )
            .await;
        let mut logged = Vec::new();
        loop {
            let event = client.next().await.expect("log stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => logged.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("log data"))
                        .expect("log must be base64"),
                ),
                "exit" => break,
                other => panic!("unexpected log event {other}: {event}"),
            }
        }
        assert_eq!(String::from_utf8_lossy(&logged), "task-ok\n");

        let unknown = client
            .send(
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({"id": "../../escape"}),
                &token,
            )
            .await;
        let event = client.next_for(&unknown).await;
        assert_eq!(event["event"], "error", "{event}");

        // ---- net open: a live -L forward that ends with its IPC connection ----
        let mut tunnel_client = Client::connect(&handle).await;
        let id = tunnel_client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({
                    "host": "Fixture",
                    "dest": format!("127.0.0.1:{}", fixture.echo_port),
                }),
                &token,
            )
            .await;
        let event = tunnel_client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        let endpoint = event["data"]["endpoint"]
            .as_str()
            .expect("endpoint must be reported")
            .to_string();
        let forward_id = event["data"]["forwardId"]
            .as_str()
            .expect("the forward id must be reported")
            .to_string();
        assert!(endpoint.starts_with("127.0.0.1:"), "{endpoint}");

        // The listener really carries bytes to the remote side.
        let mut tunnel = TcpStream::connect(&endpoint)
            .await
            .expect("tunnel must accept");
        tunnel.write_all(b"ping").await.expect("tunnel write");
        let mut echoed = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(10), tunnel.read_exact(&mut echoed))
            .await
            .expect("echo must arrive")
            .expect("echo must be readable");
        assert_eq!(&echoed, b"ping");
        drop(tunnel);
        assert!(
            !state.tunnels.lock().await.is_empty(),
            "forward must be live"
        );

        // The UI (or an SSH disconnect) tearing the forward down must end the
        // stream instead of leaving the CLI waiting forever. `tunnel_stop`
        // already removed the entry, so the later stop inside the bridge sees
        // "not found" and must not report it as a problem.
        commands::tunnel_stop(&state, forward_id.clone())
            .await
            .expect("the forward must stop");
        let event = tokio::time::timeout(Duration::from_secs(10), tunnel_client.next_for(&id))
            .await
            .expect("the closed event must arrive");
        assert_eq!(event["event"], "closed", "{event}");
        assert_eq!(event["reason"], "tunnel-closed", "{event}");
        drop(tunnel_client);

        // Client disconnect still reaps the forward.
        let mut tunnel_client = Client::connect(&handle).await;
        let id = tunnel_client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({
                    "host": "Fixture",
                    "dest": format!("127.0.0.1:{}", fixture.echo_port),
                }),
                &token,
            )
            .await;
        let event = tunnel_client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        drop(tunnel_client);
        let mut reaped = false;
        for _ in 0..100 {
            if state.tunnels.lock().await.is_empty() {
                reaped = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            reaped,
            "the forward must stop when its IPC connection closes"
        );

        // An agent-driven session must not become a persisted session, or the
        // next app start would reconnect (and restore forwards for) a host the
        // user never opened.
        assert!(
            commands::store(&state)
                .expect("store")
                .active_sessions()
                .is_empty(),
            "agent commands must not write activeSessions"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
        // The fixture writes its host key pin through TOFU; remove it so a rerun
        // does not fail on a changed key for the same 127.0.0.1:<port>.
        if let Ok(name) = crate::hostkeys::credential_name(&fixture.host, fixture.port) {
            if let Ok(secret) = crate::credential_store::hostkey_secret(&name) {
                let _ = crate::credential_store::delete(&secret);
            }
        }
    }

    /// Shared setup for the agent-side behaviour tests and the `srs-mcp` tests:
    /// a fixture SSH server, a saved profile and a started bridge.
    pub(crate) async fn start_fixture_bridge(
        label: &str,
    ) -> Option<(Fixture, PathBuf, Arc<AppState>, AgentHandle, String)> {
        let fixture = start_fixture()?;
        let dir = test_dir(label);
        let state = test_state(&dir);
        let key_path = dir.join("fixture_key");
        fs::write(&key_path, &fixture.private_key).expect("key must be written");
        commands::store(&state)
            .expect("store must exist")
            .save_connection(ConnectionInput {
                id: "conn-fixture".into(),
                name: "Fixture".into(),
                host: fixture.host.clone(),
                port: fixture.port,
                username: fixture.username.clone(),
                auth_type: "key".into(),
                private_key_path: key_path.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .expect("fixture profile must save");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        Some((fixture, dir, state, handle, token))
    }

    pub(crate) fn cleanup_fixture(fixture: &Fixture, dir: &Path, handle: AgentHandle) {
        handle.stop();
        let _ = fs::remove_dir_all(dir);
        if let Ok(name) = crate::hostkeys::credential_name(&fixture.host, fixture.port) {
            if let Ok(secret) = crate::credential_store::hostkey_secret(&name) {
                let _ = crate::credential_store::delete(&secret);
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exec_output_is_budgeted_and_reported() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("budget").await
        else {
            eprintln!("skipping agent budget test: node fixture unavailable");
            return;
        };

        // `yes` writes 16 MiB; the bridge budget is 8 MiB, so the stream must be
        // stopped, reported and never exceed the budget.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({
                    "host": "Fixture",
                    "command": format!("yes {}", 16 * 1024 * 1024),
                    "timeoutSec": 120,
                }),
                &token,
            )
            .await;
        let mut received = 0u64;
        let mut notice = false;
        let error = loop {
            let event = tokio::time::timeout(Duration::from_secs(60), client.next())
                .await
                .expect("the stream must end")
                .expect("the stream must not drop");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => {
                    received += base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("stdout data"))
                        .expect("stdout must be base64")
                        .len() as u64;
                }
                "stderr" => {}
                "notice" => notice = true,
                "error" => break event,
                other => panic!("unexpected budget event {other}: {event}"),
            }
        };
        assert_eq!(error["code"], protocol::CODE_OUTPUT_LIMIT, "{error}");
        assert!(notice, "the truncation must be announced");
        assert!(
            received <= EXEC_OUTPUT_BUDGET,
            "the bridge forwarded {received} bytes, past its {EXEC_OUTPUT_BUDGET} byte budget"
        );
        assert!(
            received >= EXEC_OUTPUT_BUDGET - 64 * 1024,
            "the budget must be used, not cut short: {received}"
        );

        // The connection survives the truncation and stays usable.
        let ping = client
            .send(protocol::METHOD_PING, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&ping).await;
        assert_eq!(event["event"], "result", "{event}");

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn policy_fills_in_the_ttl_and_audits_a_completed_exec() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("policy-e2e").await
        else {
            eprintln!("skipping agent policy end-to-end test: node fixture unavailable");
            return;
        };
        // Written after the bridge started: the policy is read per request.
        write_policy(&dir, r#"{"network": {"maxTtlSec": 5}, "audit": true}"#);

        // exec still works under the default (allow) mode and is audited end to
        // end, including the exit status.
        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Fixture", "command": "echo ok", "timeoutSec": 30}),
                &token,
            )
            .await;
        let mut stdout = Vec::new();
        let exit = loop {
            let event = client.next().await.expect("exec stream must not end early");
            assert_eq!(event["id"], id, "{event}");
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => stdout.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("stdout data"))
                        .expect("stdout must be base64"),
                ),
                "exit" => break event,
                other => panic!("unexpected exec event {other}: {event}"),
            }
        };
        assert_eq!(String::from_utf8_lossy(&stdout), "ok\n");
        assert_eq!(exit["code"], 0);

        let completion = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(completion["id"], id);
        assert_eq!(completion["host"], "conn-fixture");
        assert_eq!(completion["decision"], "allow");
        assert_eq!(completion["exitCode"], 0);
        assert_eq!(completion["timedOut"], false);

        // A forward without a TTL gets the policy maximum instead of no limit.
        let mut tunnel_client = Client::connect(&handle).await;
        let id = tunnel_client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({
                    "host": "Fixture",
                    "dest": format!("127.0.0.1:{}", fixture.echo_port),
                }),
                &token,
            )
            .await;
        let event = tunnel_client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["ttlSec"], 5);
        drop(tunnel_client);

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn exec_is_cancelled_when_its_client_disconnects() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("exec-cancel").await
        else {
            eprintln!("skipping agent cancel test: node fixture unavailable");
            return;
        };
        let marker = dir.join("cancelled.txt");

        // The command never produces output; its SSH channel is only closed when
        // its client goes away (the remote fixture writes the marker then).
        let mut client = Client::connect(&handle).await;
        let _id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({
                    "host": "Fixture",
                    "command": format!("touch-on-close {}", marker.display()),
                    "timeoutSec": 120,
                }),
                &token,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        drop(client);

        let mut cancelled = false;
        for _ in 0..100 {
            if marker.exists() {
                cancelled = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(
            cancelled,
            "dropping the IPC client must close the SSH channel (remote command cancelled)"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_task_keeps_running_after_its_client_disconnects() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("task-persist").await
        else {
            eprintln!("skipping agent task persistence test: node fixture unavailable");
            return;
        };

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": "sleep 1",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(10), client.next_for(&id))
            .await
            .expect("the task id must arrive");
        let task_id = event["task"]["id"]
            .as_str()
            .unwrap_or_else(|| panic!("task id must be reported; event={event}"))
            .to_string();
        // The viewer leaves while the command is still sleeping.
        drop(client);

        let mut finished = None;
        for _ in 0..150 {
            let mut probe = Client::connect(&handle).await;
            let probe_id = probe
                .send(
                    protocol::METHOD_TASK_STATUS,
                    serde_json::json!({ "id": task_id }),
                    &token,
                )
                .await;
            let event = probe.next_for(&probe_id).await;
            let status = event["data"]["status"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if status != "running" {
                finished = Some(status);
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            finished.as_deref(),
            Some("succeeded"),
            "a persistent task must finish after its viewer disconnects"
        );

        // The record and its log survived the viewer.
        let log_path = dir.join(TASKS_DIR).join(&task_id).join(tasks::OUTPUT_LOG);
        assert!(log_path.is_file(), "the task log must exist");
        let stored = JsonTaskRepository::new(dir.join(TASKS_DIR))
            .expect("repository must open")
            .get(&task_id)
            .expect("the record must be readable");
        assert_eq!(stored.status, "succeeded");
        assert_eq!(stored.exit_code, Some(0));

        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-6: the registry is the whole "only a running task can be stopped"
    /// rule, so its semantics are locked here: an explicit send resolves once,
    /// a finished task is removed, an unknown id is refused, and dropping the
    /// sender (bridge shutdown) is NOT a cancel.
    #[tokio::test]
    async fn the_cancel_registry_resolves_only_on_an_explicit_send() {
        let registry: CancelRegistry = Arc::new(StdMutex::new(HashMap::new()));

        // An explicit send resolves the stream's signal and removes the entry:
        // a second cancel for the same id fails.
        let (guard, signal) = CancelRegistration::register(&registry, "task-1");
        assert!(cancel_active_task(&registry, "task-1"));
        tokio::time::timeout(Duration::from_secs(5), task_cancel_signal(signal))
            .await
            .expect("an explicit cancel must resolve the signal");
        assert!(
            !cancel_active_task(&registry, "task-1"),
            "a second cancel must fail"
        );
        // The RAII guard removes the entry however the stream ends.
        drop(guard);
        assert!(!cancel_active_task(&registry, "task-1"));

        // Finishing a task takes it out of the registry.
        let (guard, _signal) = CancelRegistration::register(&registry, "task-2");
        drop(guard);
        assert!(
            !cancel_active_task(&registry, "task-2"),
            "a finished task must be refused"
        );
        assert!(!cancel_active_task(&registry, "task-unknown"));

        // A dropped sender must not read as "the user cancelled": the signal
        // stays unresolved, so the task keeps running across a bridge shutdown.
        let (guard, signal) = CancelRegistration::register(&registry, "task-3");
        drop(guard);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), task_cancel_signal(signal))
                .await
                .is_err(),
            "a dropped sender must map to a pending future, not a cancel"
        );
        assert!(!cancel_active_task(&registry, "task-3"));
    }

    /// M1b-6: the whole stop path end to end — a task is cancelled from a
    /// *different* connection than the one streaming it, the stream closes with
    /// `cancelled: true`, and the record persists `cancelled` with no exit
    /// status.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_task_can_be_cancelled_from_another_connection() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("task-cancel").await
        else {
            eprintln!("skipping agent task cancel test: node fixture unavailable");
            return;
        };

        let mut viewer = Client::connect(&handle).await;
        let id = viewer
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": "sleep 30",
                    "timeoutSec": 120,
                }),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(10), viewer.next_for(&id))
            .await
            .expect("the task id must arrive");
        assert_eq!(event["task"]["status"], "running", "{event}");
        let task_id = event["task"]["id"]
            .as_str()
            .expect("task id must be reported")
            .to_string();

        // A second connection stops the task; the viewer keeps its stream.
        let mut canceller = Client::connect(&handle).await;
        let cancel_id = canceller
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = canceller.next_for(&cancel_id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["id"], task_id);
        assert_eq!(event["data"]["status"], "cancel_requested");

        // The first cancel removed the entry, so a repeat is not running.
        let again = canceller
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": task_id }),
                &token,
            )
            .await;
        let event = next_error(&mut canceller, &again).await;
        assert_eq!(event["code"], protocol::CODE_TASK_NOT_RUNNING, "{event}");

        // The viewer sees the stopped stream: an exit with `cancelled` and no
        // exit status, after the record was closed as cancelled.
        let mut final_record = Value::Null;
        loop {
            let event = tokio::time::timeout(Duration::from_secs(20), viewer.next())
                .await
                .expect("the task stream must not hang")
                .expect("the task stream must not end early");
            if event["id"] != id {
                continue;
            }
            match event["event"].as_str().unwrap_or_default() {
                "task" => {
                    if event["task"]["status"] != "running" {
                        final_record = event["task"].clone();
                    }
                }
                "exit" => {
                    assert_eq!(event["cancelled"], true, "{event}");
                    assert!(event["code"].is_null(), "{event}");
                    assert_eq!(event["timedOut"], false, "{event}");
                    break;
                }
                "stdout" | "stderr" => {}
                other => panic!("unexpected task event {other}: {event}"),
            }
        }
        assert_eq!(final_record["status"], "cancelled", "{final_record}");
        assert!(final_record["exitCode"].is_null(), "{final_record}");
        assert!(final_record["finishedAt"].is_u64(), "{final_record}");
        assert!(
            final_record["error"].is_null(),
            "a cancel is not an error: {final_record}"
        );

        // The persisted record says the same, and the logs survive.
        let stored = JsonTaskRepository::new(dir.join(TASKS_DIR))
            .expect("repository must open")
            .get(&task_id)
            .expect("the record must be readable");
        assert_eq!(stored.status, "cancelled");
        assert_eq!(stored.exit_code, None);
        assert_eq!(stored.signal, None);
        assert!(stored.finished_at.is_some());
        assert_eq!(stored.error, None);
        assert!(
            Path::new(&stored.log_path).is_file(),
            "the log must survive"
        );

        // The audit pairs the admission with the task it stopped, and the
        // completion line says how it ended.
        let admitted = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_CANCEL && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(admitted["task"], task_id);
        assert_eq!(admitted["reason"], policy::REASON_CANCEL_REQUESTED);
        let completed = wait_for_audit(&dir, |entry| {
            entry["phase"] == "completion" && entry["task"] == task_id
        })
        .await;
        assert_eq!(completed["reason"], policy::REASON_CANCELLED);
        assert!(!completed
            .as_object()
            .expect("object")
            .contains_key("exitCode"));

        cleanup_fixture(&fixture, &dir, handle);
    }

    // ------------------------------------------------------- task.retry (M1b-7)

    /// Persist one task record without running anything, so the retry tests can
    /// name a record the bridge only reads. A `running` record must be created
    /// after the bridge opened its store: `JsonTaskRepository::new` closes every
    /// leftover `running` record it finds as `interrupted`, so the helper is
    /// called last in a test that needs one still marked running.
    fn save_task_record(
        dir: &Path,
        host_id: &str,
        host: &str,
        command: &str,
        cwd: Option<&str>,
        agent: Option<&str>,
        status: &str,
    ) -> protocol::TaskRecord {
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("task repository");
        let mut record = repository
            .create(TaskDraft {
                host_id: host_id.into(),
                host: host.into(),
                command: command.into(),
                cwd: cwd.map(str::to_string),
                agent: agent.map(str::to_string),
                ..TaskDraft::default()
            })
            .expect("task record");
        fs::write(&record.log_path, "original output\n").expect("log file");
        if status != "running" {
            record.status = status.into();
            record.exit_code = Some(if status == "succeeded" { 0 } else { 1 });
            record.finished_at = Some(record.started_at + 1);
        }
        repository.save(&record).expect("record must save");
        record
    }

    /// The persisted record file of one task (what `task.retry` must leave
    /// untouched).
    fn task_meta_path(record: &protocol::TaskRecord) -> PathBuf {
        Path::new(&record.log_path)
            .parent()
            .expect("the log lives in the task directory")
            .join("meta.json")
    }

    /// How many task records exist, so a refused retry can prove it created none.
    fn task_record_count(dir: &Path) -> usize {
        fs::read_dir(dir.join(TASKS_DIR))
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|entry| entry.file_type().map(|file| file.is_dir()).unwrap_or(false))
                    .count()
            })
            .unwrap_or(0)
    }

    /// M1b-7: a failed ordinary record is re-run as a *new* task whose record
    /// names the original through `retryOf`; the original record is not
    /// rewritten. The retry is a normal `task.run` again — same host, command,
    /// cwd, shell and timeout rules — with its own log and its own admission and
    /// completion audit lines, neither of which carries the command text.
    #[tokio::test(flavor = "multi_thread")]
    async fn retrying_a_failed_task_runs_a_new_task_and_keeps_the_original() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("task-retry").await
        else {
            eprintln!("skipping agent task retry test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"audit": true}"#);

        let original = save_task_record(
            &dir,
            "conn-fixture",
            "Fixture",
            "echo retry-marker",
            Some("/srv/app"),
            None,
            "failed",
        );
        let original_meta = fs::read(task_meta_path(&original)).expect("the original record");

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": original.id}),
                &token,
            )
            .await;
        let mut started = Value::Null;
        let mut final_task = Value::Null;
        let mut stdout = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(60), client.next())
                .await
                .expect("the retry stream must not hang")
                .expect("the retry stream must not end early");
            if event["id"] != id {
                continue;
            }
            match event["event"].as_str().unwrap_or_default() {
                "task" => {
                    if started.is_null() {
                        started = event["task"].clone();
                    }
                    if event["task"]["status"] != "running" {
                        final_task = event["task"].clone();
                    }
                }
                "stdout" => stdout.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(event["data"].as_str().expect("stdout data"))
                        .expect("stdout must be base64"),
                ),
                "stderr" | "notice" => {}
                "exit" => break,
                "error" => panic!("the retry must be admitted: {event}"),
                other => panic!("unexpected task.retry event {other}: {event}"),
            }
        }
        let retried_id = started["id"].as_str().expect("the new task id").to_string();
        assert_ne!(retried_id, original.id, "a retry is a new task: {started}");
        assert_eq!(started["retryOf"], original.id, "{started}");
        assert_eq!(started["command"], "echo retry-marker", "{started}");
        assert_eq!(started["cwd"], "/srv/app", "{started}");
        assert_eq!(started["hostId"], "conn-fixture", "{started}");
        assert!(
            started.get("agent").is_none(),
            "a retried ordinary task stays ordinary: {started}"
        );

        // The rebuilt command really ran, `cwd` prefix included: the fixture
        // echoes the text it executed.
        let expected = "executed: cd '/srv/app' && echo retry-marker\n";
        assert_eq!(String::from_utf8_lossy(&stdout), expected);
        assert_eq!(final_task["id"], retried_id, "{final_task}");
        assert_eq!(final_task["status"], "succeeded", "{final_task}");
        assert_eq!(final_task["exitCode"], 0, "{final_task}");
        let new_log = final_task["logPath"]
            .as_str()
            .expect("the new log path")
            .to_string();
        assert_ne!(new_log, original.log_path, "the retry writes its own log");
        assert_eq!(fs::read_to_string(&new_log).expect("the new log"), expected);

        // The original record was only read.
        assert_eq!(
            fs::read(task_meta_path(&original)).expect("the original record"),
            original_meta,
            "a retry must not rewrite the record it came from"
        );

        // Audit: the admission names the task it read, the completion the task
        // it created. Neither line carries the command text.
        let admitted = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(admitted["host"], "conn-fixture");
        assert_eq!(admitted["task"], original.id);
        assert_eq!(admitted["reason"], policy::REASON_ALLOWED);
        assert_eq!(admitted["cwd"], "/srv/app");
        assert_eq!(
            admitted["commandSha256"],
            policy::command_digest("echo retry-marker")
        );
        let completed = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(completed["task"], retried_id);
        assert_eq!(completed["exitCode"], 0);
        assert_eq!(completed["timedOut"], false);
        let trail = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("the audit file");
        assert!(
            !trail.contains("retry-marker"),
            "the audit must not carry the command text: {trail}"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-7: only a finished ordinary task can be re-run. A `running` record no
    /// live bridge streams any more, a `succeeded` one, an agent task (whose
    /// prompt is deliberately never persisted) and an unknown id are each
    /// refused with their documented code and an audit reason; none of them
    /// creates a task.
    #[tokio::test(flavor = "multi_thread")]
    async fn retrying_a_running_succeeded_or_agent_task_is_refused() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("task-retry-refused").await
        else {
            eprintln!("skipping agent task retry refusal test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"audit": true}"#);
        let succeeded = save_task_record(
            &dir,
            "conn-fixture",
            "Fixture",
            "echo done",
            None,
            None,
            "succeeded",
        );
        let agent = save_task_record(
            &dir,
            "conn-fixture",
            "Fixture",
            "export SRS_AGENT_PROMPT_FILE='/tmp/prompt'; run-agent",
            None,
            Some("custom"),
            "failed",
        );
        // A record whose saved host is gone: the retry can only re-run it if the
        // host still exists.
        let gone = save_task_record(
            &dir,
            "conn-deleted",
            "Deleted",
            "echo gone",
            None,
            None,
            "failed",
        );
        // Created last: every helper call opens a repository, and a repository
        // closes the `running` records it finds as `interrupted` (which *is*
        // retryable). This one must stay `running` for the refusal under test.
        let running = save_task_record(
            &dir,
            "conn-fixture",
            "Fixture",
            "sleep 30",
            None,
            None,
            "running",
        );
        let before = task_record_count(&dir);

        let mut client = Client::connect(&handle).await;
        for (task, needle, reason) in [
            (&running, "still running", policy::REASON_TASK_NOT_RETRYABLE),
            (&succeeded, "succeeded", policy::REASON_TASK_NOT_RETRYABLE),
            (
                &agent,
                "agent task",
                policy::REASON_AGENT_TASK_NOT_RETRYABLE,
            ),
        ] {
            let id = client
                .send(
                    protocol::METHOD_TASK_RETRY,
                    serde_json::json!({"id": task.id}),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(
                event["code"],
                protocol::CODE_TASK_NOT_RETRYABLE,
                "{}: {event}",
                task.id
            );
            assert!(
                event["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(needle),
                "{}: {event}",
                task.id
            );
            let entry = wait_for_audit(&dir, |entry| {
                entry["method"] == protocol::METHOD_TASK_RETRY
                    && entry["decision"] == "deny"
                    && entry["task"] == task.id
            })
            .await;
            assert_eq!(entry["reason"], reason, "{}: {entry}", task.id);
        }

        // The agent refusal names the adapter and says why the record cannot be
        // re-run: the prompt is gone, so the caller has to enter it again.
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": agent.id}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_TASK_NOT_RETRYABLE, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("custom"), "{message}");
        assert!(message.contains("prompt"), "{message}");
        let refused = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY && entry["agent"] == "custom"
        })
        .await;
        assert_eq!(refused["reason"], policy::REASON_AGENT_TASK_NOT_RETRYABLE);

        // An unknown id keeps the repository's not_found path.
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": "task-404"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");

        // A retryable record whose host was deleted is `not_found` too, and the
        // message never enumerates the saved hosts.
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": gone.id}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("Host not found"), "{message}");
        assert!(!message.contains("Fixture"), "{message}");

        assert_eq!(
            task_record_count(&dir),
            before,
            "a refused retry must not create a task"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-7: a retry is a write, so read-only refuses it before the record is
    /// even read and creates no task; the record's host still has to pass the
    /// host rules, and that refusal names neither the host nor its id.
    #[tokio::test]
    async fn a_read_only_policy_and_a_denied_host_refuse_a_retry() {
        let dir = test_dir("retry-policy");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        save_host(&state, "conn-hidden", "Hidden", "127.0.0.1", 1);
        let failed = save_task_record(
            &dir,
            "conn-alpha",
            "Alpha",
            "echo blocked",
            None,
            None,
            "failed",
        );
        let hidden = save_task_record(
            &dir,
            "conn-hidden",
            "Hidden",
            "echo hidden",
            None,
            None,
            "failed",
        );
        let before = task_record_count(&dir);

        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": failed.id}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("read-only"),
            "{event}"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_READ_ONLY);
        assert_eq!(entry["task"], failed.id);

        // The host rules read the record's host (the id is the only clue the
        // caller had) and the refusal does not name what the policy hides.
        write_policy(&dir, r#"{"hosts": {"deny": ["Hidden"]}, "audit": true}"#);
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": hidden.id}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("hosts.list"), "{message}");
        assert!(!message.contains("Hidden"), "{message}");
        assert!(!message.contains("conn-hidden"), "{message}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY
                && entry["decision"] == "deny"
                && entry["task"] == hidden.id
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entry["host"], "conn-hidden");

        assert_eq!(
            task_record_count(&dir),
            before,
            "a refused retry must not create a task"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------- task.logs follow (M1b-7)

    /// Read one `task.logs` stream to its end, returning the decoded chunks in
    /// arrival order and the closing `exit` event.
    async fn collect_log_stream(client: &mut Client, id: &str) -> (Vec<String>, Value) {
        let mut chunks = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(60), client.next())
                .await
                .expect("the log stream must not hang")
                .expect("the log stream must not end early");
            if event["id"] != id {
                continue;
            }
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => chunks.push(
                    String::from_utf8(
                        base64::engine::general_purpose::STANDARD
                            .decode(event["data"].as_str().expect("log data"))
                            .expect("log must be base64"),
                    )
                    .expect("the test log is UTF-8"),
                ),
                "exit" => return (chunks, event),
                "error" => panic!("task.logs failed: {event}"),
                other => panic!("unexpected task.logs event {other}: {event}"),
            }
        }
    }

    /// Append one line to a running task's log: the bytes a chatty remote
    /// command would have written. The log is the bridge's own append-only file,
    /// so this is how a test makes output arrive *after* a follower subscribed
    /// without teaching the SSH fixture a new command.
    fn append_task_log(path: &str, text: &str) {
        use std::io::Write as _;

        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(path)
            .expect("the task log must open for append");
        file.write_all(text.as_bytes())
            .expect("the log line must be written");
        file.flush().expect("the log line must be flushed");
    }

    /// M1b-7: `follow: true` prints what the log already holds, then everything a
    /// still-running task appends, and ends with the task's own `exit`. A caller
    /// that does not follow keeps the one-shot snapshot, and read-only mode still
    /// allows watching a log because that is a read.
    #[tokio::test(flavor = "multi_thread")]
    async fn task_logs_follow_streams_new_output_and_ends_with_the_task() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("task-logs-follow").await
        else {
            eprintln!("skipping agent task logs follow test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"audit": true}"#);

        // A real task that holds its SSH channel open for a few seconds.
        let mut viewer = Client::connect(&handle).await;
        let run_id = viewer
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "Fixture", "command": "sleep 6", "timeoutSec": 30}),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(10), viewer.next_for(&run_id))
            .await
            .expect("the task id must arrive");
        assert_eq!(event["task"]["status"], "running", "{event}");
        let task_id = event["task"]["id"].as_str().expect("task id").to_string();
        let log_path = event["task"]["logPath"]
            .as_str()
            .expect("log path")
            .to_string();
        // Watching a task never owns it: the original viewer may leave.
        drop(viewer);

        // Bytes the task already produced when the follower arrives…
        append_task_log(&log_path, "before-follow\n");

        let mut follower = Client::connect(&handle).await;
        let follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id, "follow": true}),
                &token,
            )
            .await;
        // …and bytes that arrive while it follows.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(2000)).await;
            append_task_log(&log_path, "after-follow\n");
        });
        let (chunks, exit) = collect_log_stream(&mut follower, &follow_id).await;
        assert_eq!(
            chunks[0], "before-follow\n",
            "the snapshot comes first: {chunks:?}"
        );
        assert!(
            chunks.len() >= 2,
            "the snapshot and the later bytes must arrive separately: {chunks:?}"
        );
        assert_eq!(
            chunks.concat(),
            "before-follow\nafter-follow\n",
            "{chunks:?}"
        );
        assert_eq!(exit["code"], 0, "{exit}");
        assert_eq!(exit["timedOut"], false, "{exit}");
        assert_eq!(exit["cancelled"], false, "{exit}");

        // The finished record still answers a plain `task.logs` with one
        // snapshot: it prints the log once and ends instead of waiting.
        let mut snapshot = Client::connect(&handle).await;
        let snap_id = snapshot
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id}),
                &token,
            )
            .await;
        let (snap_chunks, snap_exit) = collect_log_stream(&mut snapshot, &snap_id).await;
        assert_eq!(snap_chunks.concat(), "before-follow\nafter-follow\n");
        assert_eq!(snap_exit["code"], 0, "{snap_exit}");
        let ping = snapshot
            .send(protocol::METHOD_PING, serde_json::json!({}), &token)
            .await;
        let event = snapshot.next_for(&ping).await;
        assert_eq!(event["event"], "result", "{event}");
        assert!(
            tokio::time::timeout(Duration::from_millis(300), snapshot.next())
                .await
                .is_err(),
            "a snapshot must not keep the stream open"
        );
        drop(snapshot);

        // Read-only allows a follow: watching a log changes nothing remote.
        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);
        let mut read_only = Client::connect(&handle).await;
        let read_only_id = read_only
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id, "follow": true}),
                &token,
            )
            .await;
        let (read_only_chunks, read_only_exit) =
            collect_log_stream(&mut read_only, &read_only_id).await;
        assert_eq!(read_only_chunks.concat(), "before-follow\nafter-follow\n");
        assert_eq!(read_only_exit["code"], 0, "{read_only_exit}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_LOGS && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "conn-fixture");
        assert_eq!(entry["reason"], policy::REASON_ALLOWED);

        // The record ended normally: following it never turned it into a cancel.
        let record = JsonTaskRepository::new(dir.join(TASKS_DIR))
            .expect("repository")
            .get(&task_id)
            .expect("the record must be readable");
        assert_eq!(record.status, "succeeded");
        assert_eq!(record.exit_code, Some(0));

        drop(read_only);
        drop(follower);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-7 regression: the task log is buffered, and a follower reads the
    /// file through its own handle. The writer must flush while the task runs,
    /// or a quiet task looks silent until its end and the follow is a snapshot.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_followed_quiet_task_shows_its_line_before_it_ends() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("task-logs-live").await
        else {
            eprintln!("skipping agent task logs live test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"audit": true}"#);

        let mut viewer = Client::connect(&handle).await;
        let run_id = viewer
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "command": "emit-then-hold 3 follow-now",
                    "timeoutSec": 30
                }),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(10), viewer.next_for(&run_id))
            .await
            .expect("the task id must arrive");
        assert_eq!(event["task"]["status"], "running", "{event}");
        let task_id = event["task"]["id"].as_str().expect("task id").to_string();
        let log_path = event["task"]["logPath"]
            .as_str()
            .expect("log path")
            .to_string();
        drop(viewer);

        let mut follower = Client::connect(&handle).await;
        let follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id, "follow": true}),
                &token,
            )
            .await;
        // The task holds for three seconds: getting the line well before that
        // is only possible if the running writer flushed it.
        let first =
            tokio::time::timeout(Duration::from_millis(1500), follower.next_for(&follow_id))
                .await
                .expect("a running task's flushed line must arrive before it ends");
        assert_eq!(first["event"], "stdout", "{first}");
        let text = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(first["data"].as_str().expect("follow line"))
                .expect("follow line must be base64"),
        )
        .expect("the follow line is UTF-8");
        assert_eq!(text, "follow-now\n");
        // Read the raw record: `JsonTaskRepository::new` would itself close a
        // leftover `running` record as `interrupted`. The task is still running,
        // so this was not the final snapshot.
        let meta_path = Path::new(&log_path)
            .parent()
            .expect("the log lives in the task directory")
            .join("meta.json");
        let meta: Value = serde_json::from_str(
            &fs::read_to_string(&meta_path).expect("the running record must be readable"),
        )
        .expect("the running record must be JSON");
        assert_eq!(
            meta["status"], "running",
            "the output arrived only after the task had ended"
        );

        let (rest, exit) = collect_log_stream(&mut follower, &follow_id).await;
        assert_eq!(rest.concat(), "", "{rest:?}");
        assert_eq!(exit["code"], 0, "{exit}");

        drop(follower);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-7: a follower is only a viewer. Dropping it stops the follow and must
    /// leave the task running to its own end — a task is a persistent job.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_follower_disconnect_stops_the_follow_but_not_the_task() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("task-logs-follow-gone").await
        else {
            eprintln!("skipping agent task logs disconnect test: node fixture unavailable");
            return;
        };

        let mut viewer = Client::connect(&handle).await;
        let run_id = viewer
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "Fixture", "command": "sleep 2", "timeoutSec": 30}),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(10), viewer.next_for(&run_id))
            .await
            .expect("the task id must arrive");
        let task_id = event["task"]["id"].as_str().expect("task id").to_string();
        drop(viewer);

        let mut follower = Client::connect(&handle).await;
        let _follow_id = follower
            .send(
                protocol::METHOD_TASK_LOGS,
                serde_json::json!({"id": task_id, "follow": true}),
                &token,
            )
            .await;
        // Let the bridge enter its poll loop, then leave.
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(follower);

        let mut finished = None;
        for _ in 0..100 {
            let mut probe = Client::connect(&handle).await;
            let probe_id = probe
                .send(
                    protocol::METHOD_TASK_STATUS,
                    serde_json::json!({"id": task_id}),
                    &token,
                )
                .await;
            let event = probe.next_for(&probe_id).await;
            let status = event["data"]["status"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if status != "running" {
                finished = Some(status);
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            finished.as_deref(),
            Some("succeeded"),
            "a follower leaving must not stop the task"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    /// M1b-7: a retry is parked for a human exactly like its first run — the
    /// approval is per request, so a retry never inherits the decision the
    /// original run got. A denial runs nothing and creates no task.
    #[tokio::test]
    async fn a_retry_is_approved_again_in_ask_mode() {
        let dir = test_dir("retry-ask");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        let failed = save_task_record(
            &dir,
            "conn-alpha",
            "Alpha",
            "deploy-retry",
            Some("/srv/app"),
            None,
            "failed",
        );
        write_policy(
            &dir,
            r#"{"mode": "ask", "approvalTimeoutSec": 30, "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": failed.id}),
                &token,
            )
            .await;
        assert_eq!(client.next_for(&id).await["message"], APPROVAL_NOTICE);

        // The human is asked about the retry itself, with the stored command and
        // cwd, and nothing ran while it waits.
        let queue = approvals::Queue::new(&dir);
        let pending = pending_request(&dir).await;
        assert_eq!(pending.method, protocol::METHOD_TASK_RETRY);
        assert_eq!(pending.host_id, "conn-alpha");
        assert_eq!(pending.command.as_deref(), Some("deploy-retry"));
        assert_eq!(pending.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(
            task_record_count(&dir),
            1,
            "a parked retry must not create a task"
        );

        queue
            .decide(
                &pending.id,
                false,
                Some("not now"),
                approvals::DECIDED_BY_UI,
            )
            .expect("the denial must be accepted");
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("denied"),
            "{event}"
        );
        assert_eq!(
            task_record_count(&dir),
            1,
            "a denied retry must not create a task"
        );
        let requested = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_REQUESTED
        })
        .await;
        assert_eq!(requested["method"], protocol::METHOD_TASK_RETRY);
        assert_eq!(requested["task"], failed.id);
        assert_eq!(
            requested["commandSha256"],
            policy::command_digest("deploy-retry")
        );

        // A second attempt is parked again and, once approved, reaches the host.
        // The dial to 127.0.0.1:1 fails, which is what proves the approval
        // released the retry instead of a policy refusal ending it.
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": failed.id}),
                &token,
            )
            .await;
        assert_eq!(client.next_for(&id).await["message"], APPROVAL_NOTICE);
        let pending = pending_request(&dir).await;
        queue
            .decide(&pending.id, true, None, approvals::DECIDED_BY_UI)
            .expect("the approval must be accepted");
        let event = next_error(&mut client, &id).await;
        assert_ne!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert_ne!(event["code"], policy::CODE_APPROVAL_TIMEOUT, "{event}");
        let granted = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_GRANTED
                && entry["method"] == protocol::METHOD_TASK_RETRY
        })
        .await;
        assert_eq!(granted["decidedBy"], approvals::DECIDED_BY_UI);
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY
                && entry["phase"] == "request"
                && entry["reason"] == policy::REASON_ALLOWED
        })
        .await;
        assert_eq!(
            task_record_count(&dir),
            1,
            "a failed dial must not create a task"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------- agent.run (M1b-5a)

    /// Read one `task.run`-shaped stream to its end and return
    /// (stdout, stderr, final task record).
    async fn collect_task_stream(client: &mut Client, id: &str) -> (String, String, Value) {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut task = Value::Null;
        loop {
            let event = tokio::time::timeout(Duration::from_secs(60), client.next())
                .await
                .expect("the task stream must not hang")
                .expect("the task stream must not end early");
            if event["id"] != id {
                continue;
            }
            match event["event"].as_str().unwrap_or_default() {
                "task" => {
                    if event["task"]["status"] != "running" {
                        task = event["task"].clone();
                    }
                }
                "stdout" => {
                    let data = event["data"].as_str().unwrap_or_default();
                    stdout.extend(
                        base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("stdout must be base64"),
                    );
                }
                "stderr" => {
                    let data = event["data"].as_str().unwrap_or_default();
                    stderr.extend(
                        base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("stderr must be base64"),
                    );
                }
                "notice" => {}
                "exit" => break,
                "error" => panic!("agent.run failed: {event}"),
                other => panic!("unexpected agent.run event {other}: {event}"),
            }
        }
        (
            String::from_utf8(stdout).expect("stdout must be UTF-8"),
            String::from_utf8(stderr).expect("stderr must be UTF-8"),
            task,
        )
    }

    #[tokio::test]
    async fn agent_run_validates_its_parameters_before_any_connection() {
        let dir = test_dir("agent-params");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let oversized = "x".repeat(adapters::MAX_PROMPT_BYTES + 1);
        let cases = [
            (
                serde_json::json!({"host": "missing", "agent": "gpt", "prompt": "hi"}),
                "agent must be",
            ),
            (
                serde_json::json!({"host": "missing", "agent": "pi", "prompt": "   "}),
                "prompt",
            ),
            (
                serde_json::json!({"host": "missing", "agent": "custom", "prompt": "hi"}),
                "customCommand",
            ),
            // pi/codex run their own command: a customCommand is refused here,
            // the same contract `srs agent run`/`srs_agent_run` enforce.
            (
                serde_json::json!({
                    "host": "missing",
                    "agent": "pi",
                    "prompt": "hi",
                    "customCommand": "do-it",
                }),
                "customCommand is only valid for agent=custom",
            ),
            (
                serde_json::json!({
                    "host": "missing",
                    "agent": "pi",
                    "prompt": "hi",
                    "sandbox": "danger-full-access",
                }),
                "sandbox",
            ),
            (
                serde_json::json!({
                    "host": "missing",
                    "agent": "codex",
                    "prompt": "hi",
                    "shell": "cmd",
                }),
                "posix",
            ),
            (
                serde_json::json!({
                    "host": "missing",
                    "agent": "pi",
                    "prompt": oversized,
                }),
                "48",
            ),
        ];
        for (params, needle) in cases {
            let id = client
                .send(protocol::METHOD_AGENT_RUN, params, &token)
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
            assert!(
                event["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(needle),
                "expected {needle:?} in {event}"
            );
        }

        // A prompt exactly at the 48 KiB cap passes validation; the missing
        // host is then the error, which proves no early size refusal.
        let at_cap = "x".repeat(adapters::MAX_PROMPT_BYTES);
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "missing-host",
                    "agent": "custom",
                    "prompt": at_cap,
                    "customCommand": "true",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        assert!(
            !dir.join(TASKS_DIR)
                .read_dir()
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false),
            "a refused request must not create a task"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_reports_missing_or_logged_out_remote_clis() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("agent-precheck").await
        else {
            eprintln!("skipping agent precheck test: node fixture unavailable");
            return;
        };
        let mut client = Client::connect(&handle).await;

        // The fixture's `pi` is missing and its `codex` is installed but logged
        // out, so both documented precheck failures are reachable.
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({"host": "Fixture", "agent": "pi", "prompt": "hi", "timeoutSec": 30}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_AGENT_NOT_INSTALLED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("`pi`"), "{message}");
        assert!(message.contains("command -v"), "{message}");

        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({"host": "Fixture", "agent": "codex", "prompt": "hi", "timeoutSec": 30}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_AGENT_NOT_LOGGED_IN, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("codex login status"), "{message}");
        assert!(message.contains("not logged in"), "{message}");

        // A precheck failure never becomes a task.
        assert!(
            !dir.join(TASKS_DIR)
                .read_dir()
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false),
            "a failed precheck must not create a task"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_custom_reads_the_uploaded_prompt_end_to_end() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("agent-custom").await
        else {
            eprintln!("skipping agent custom test: node fixture unavailable");
            return;
        };
        let prompt = "line one\nline two 'quoted' $HOME `cmd`\n";

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "custom",
                    "prompt": prompt,
                    "customCommand": "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let (stdout, stderr, task) = collect_task_stream(&mut client, &id).await;
        assert_eq!(
            stdout, prompt,
            "the remote CLI must read the uploaded prompt"
        );
        assert!(stderr.is_empty(), "{stderr}");
        assert_eq!(task["status"], "succeeded", "{task}");
        assert_eq!(task["exitCode"], 0, "{task}");
        // The record names the adapter so the Agents page can list its tasks
        // without showing ordinary `task.run` ones.
        assert_eq!(task["agent"], "custom", "{task}");
        let task_id = task["id"].as_str().expect("task id").to_string();

        // The record is an ordinary task record; its command names the prompt
        // file (never its text) so `task status`/`task logs` stay inspectable.
        let record = JsonTaskRepository::new(dir.join(TASKS_DIR))
            .expect("repository")
            .get(&task_id)
            .expect("the task record must be readable");
        assert_eq!(record.status, "succeeded");
        assert_eq!(record.exit_code, Some(0));
        assert!(
            record
                .command
                .starts_with("export SRS_AGENT_PROMPT_FILE='/"),
            "the POSIX custom template must export the prompt file: {}",
            record.command
        );
        assert!(
            record.command.contains(".srs-agent/prompt-"),
            "{}",
            record.command
        );
        assert!(!record.command.contains("line one"), "{}", record.command);
        // A blank cwd dispatches in the shared session directory below the
        // remote home; the record keeps the absolute path that actually ran.
        assert_eq!(record.cwd.as_deref(), Some("/.srs/sessions"));
        assert!(
            fixture.root.join(".srs").join("sessions").is_dir(),
            "the default session directory must be created on the remote host"
        );
        assert_eq!(
            record.agent.as_deref(),
            Some("custom"),
            "the persisted task must name its adapter"
        );
        assert!(Path::new(&record.log_path).is_file());

        // The prompt file was uploaded below the remote home and removed after
        // the task (best effort, so poll instead of asserting immediately).
        let mut removed = false;
        for _ in 0..100 {
            let empty = fs::read_dir(fixture.root.join(".srs-agent"))
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(true);
            if empty {
                removed = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            removed,
            "the agent prompt must be cleaned up after the task"
        );

        // Audit: adapter and prompt digest, plus the command digest of the
        // template that actually ran.
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_AGENT_RUN
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "conn-fixture");
        assert_eq!(entry["agent"], "custom");
        assert_eq!(entry["cwd"], "/.srs/sessions");
        assert_eq!(entry["promptSha256"], policy::command_digest(prompt));
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest(&record.command)
        );
        let completion = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_AGENT_RUN && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(completion["exitCode"], 0);
        assert_eq!(completion["agent"], "custom");

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    // ------------------------------------------ agent.run with a profile (P0)

    /// A profile is resolved before the adapter parses the request, so an
    /// unusable profile is answered without a dial and never becomes a
    /// half-resolved dispatch.
    #[tokio::test]
    async fn agent_run_reports_an_unusable_profile_before_any_connection() {
        let dir = test_dir("agent-profile-store");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // Nothing stored yet: the id is simply not configured.
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "missing",
                    "agent": "pi",
                    "prompt": "hi",
                    "profileId": "ap-missing",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("ap-missing"),
            "{event}"
        );

        // A store file that cannot be parsed is a conflict, not "not found":
        // the difference tells the user to fix the file.
        fs::write(dir.join(profiles::PROFILES_FILE), "{ not json").expect("broken store");
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "missing",
                    "agent": "pi",
                    "prompt": "hi",
                    "profileId": "ap-1",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], "ECONFLICT", "{event}");
        fs::remove_file(dir.join(profiles::PROFILES_FILE)).expect("remove broken store");

        // The instructions are prepended to the prompt, so the adapter cap
        // applies to the combined text: a task prompt that fits on its own is
        // still refused, with a message that names both halves.
        let profile = profiles::save(
            &dir,
            profiles::ProfileInput {
                name: "Reviewer".into(),
                agent: "pi".into(),
                instructions: "i".repeat(profiles::MAX_INSTRUCTIONS_BYTES),
                ..profiles::ProfileInput::default()
            },
        )
        .expect("the profile must save");
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "missing",
                    "agent": "",
                    "prompt": "x".repeat(40 * 1024),
                    "profileId": profile.id,
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("profile instructions and the task prompt"),
            "{event}"
        );

        // A blank `agent` is filled from the profile, so the request continues
        // to the host lookup instead of failing on an empty agent.
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "missing-host",
                    "agent": "  ",
                    "prompt": "hi",
                    "profileId": profile.id,
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("missing-host"),
            "{event}"
        );

        // None of the refusals above reached a host or created a task.
        assert!(
            !dir.join(TASKS_DIR)
                .read_dir()
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false),
            "a refused request must not create a task"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// End to end: the profile supplies the fields the request omits, its
    /// instructions reach the remote CLI as part of the prompt, and the record
    /// says which profile (and which revision) produced the task.
    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_with_a_profile_injects_instructions_and_records_it() {
        let Some((fixture, dir, _state, handle, token)) =
            start_fixture_bridge("agent-profile").await
        else {
            eprintln!("skipping agent profile test: node fixture unavailable");
            return;
        };
        let command = "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'";
        let profile = profiles::save(
            &dir,
            profiles::ProfileInput {
                name: "Reviewer".into(),
                description: Some("Reviews changes".into()),
                agent: "custom".into(),
                custom_command: Some(command.into()),
                instructions: "Cite files.".into(),
                timeout_sec: Some(30),
                ..profiles::ProfileInput::default()
            },
        )
        .expect("the profile must save");
        assert_eq!(profile.revision, 1);

        let mut client = Client::connect(&handle).await;
        // Only the prompt and the profile id: agent, sandbox, shell, timeout and
        // the command all come from the profile.
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "",
                    "prompt": "hi",
                    "profileId": profile.id,
                }),
                &token,
            )
            .await;
        let (stdout, stderr, task) = collect_task_stream(&mut client, &id).await;
        let composed =
            "<profile instructions: Reviewer>\nCite files.\n</profile instructions>\n\nhi";
        assert_eq!(stdout, composed, "{stderr}");
        assert_eq!(task["status"], "succeeded", "{task}");
        assert_eq!(task["agent"], "custom", "{task}");
        assert_eq!(task["customCommand"], command, "{task}");
        assert_eq!(task["timeoutSec"], 30, "{task}");
        // The record keeps metadata only: which profile, which revision, and
        // the name it had then.
        assert_eq!(task["profileId"], profile.id.as_str(), "{task}");
        assert_eq!(task["profileRevision"], 1, "{task}");
        assert_eq!(task["profileName"], "Reviewer", "{task}");
        // The instructions are part of the prompt and the prompt is never
        // persisted, so a record cannot leak them.
        let stored = serde_json::to_string(&task).expect("task JSON");
        assert!(!stored.contains("Cite files."), "{stored}");

        // A stored sandbox fills an omitted request field: this profile is
        // read-only, and the request below names no sandbox at all.
        let read_only = profiles::save(
            &dir,
            profiles::ProfileInput {
                name: "ReadOnly".into(),
                agent: "custom".into(),
                sandbox: Some("read-only".into()),
                custom_command: Some(command.into()),
                timeout_sec: Some(30),
                ..profiles::ProfileInput::default()
            },
        )
        .expect("the read-only profile must save");
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "",
                    "prompt": "hi",
                    "profileId": read_only.id,
                }),
                &token,
            )
            .await;
        let (_, stderr, task) = collect_task_stream(&mut client, &id).await;
        assert_eq!(task["status"], "succeeded", "{stderr}");
        assert_eq!(task["sandbox"], "read-only", "{task}");
        assert_eq!(task["profileId"], read_only.id.as_str(), "{task}");

        // An explicit field wins over the profile: the same profile, but the
        // request names the sandbox level and the timeout itself. The prompt
        // still carries the profile's instructions, because those are never a
        // request field.
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "",
                    "prompt": "hi",
                    "profileId": profile.id,
                    "sandbox": "read-only",
                    "timeoutSec": 5,
                }),
                &token,
            )
            .await;
        let (stdout, stderr, task) = collect_task_stream(&mut client, &id).await;
        assert_eq!(stdout, composed, "{stderr}");
        assert_eq!(task["sandbox"], "read-only", "{task}");
        assert_eq!(task["timeoutSec"], 5, "{task}");
        assert_eq!(task["customCommand"], command, "{task}");

        // Updating the profile bumps its revision; a new dispatch records the
        // revision it actually ran with.
        let updated = profiles::save(
            &dir,
            profiles::ProfileInput {
                id: Some(profile.id.clone()),
                name: "Reviewer".into(),
                agent: "custom".into(),
                custom_command: Some(command.into()),
                instructions: "Cite files.".into(),
                timeout_sec: Some(30),
                ..profiles::ProfileInput::default()
            },
        )
        .expect("the update must save");
        assert_eq!(updated.revision, 2);
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "",
                    "prompt": "hi",
                    "profileId": profile.id,
                }),
                &token,
            )
            .await;
        let (_, _, task) = collect_task_stream(&mut client, &id).await;
        assert_eq!(task["profileRevision"], 2, "{task}");

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_ask_mode_parks_the_prompt_for_a_human() {
        let Some((fixture, dir, _state, handle, token)) = start_fixture_bridge("agent-ask").await
        else {
            eprintln!("skipping agent approval test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 30}"#);
        let prompt = "please inspect the deploy script";

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "custom",
                    "prompt": prompt,
                    "customCommand": "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let notice = client.next_for(&id).await;
        assert_eq!(notice["event"], "notice", "{notice}");

        let queue = approvals::Queue::new(&dir);
        let pending = pending_request(&dir).await;
        assert_eq!(pending.method, protocol::METHOD_AGENT_RUN);
        assert_eq!(pending.host_id, "conn-fixture");
        // The human sees what the agent is about to run *and* the prompt text,
        // which the command template alone would hide behind a file path.
        let display = pending
            .display
            .as_deref()
            .expect("agent.run must store a display preview");
        assert!(display.contains("`custom`"), "{display}");
        assert!(display.contains("Fixture"), "{display}");
        assert!(display.contains(prompt), "{display}");
        assert!(
            pending
                .command
                .as_deref()
                .unwrap_or_default()
                .contains("SRS_AGENT_PROMPT_FILE="),
            "{:?}",
            pending.command
        );

        queue
            .decide(&pending.id, true, None, approvals::DECIDED_BY_UI)
            .expect("the approval must be accepted");
        let (stdout, _, task) = collect_task_stream(&mut client, &id).await;
        assert_eq!(stdout, prompt);
        assert_eq!(task["status"], "succeeded", "{task}");

        let requested = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_REQUESTED
        })
        .await;
        assert_eq!(requested["method"], protocol::METHOD_AGENT_RUN);
        assert_eq!(requested["agent"], "custom");
        assert_eq!(requested["promptSha256"], policy::command_digest(prompt));
        assert_eq!(requested["approvalId"], pending.id.as_str());
        let granted = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_GRANTED
        })
        .await;
        assert_eq!(granted["agent"], "custom");
        assert_eq!(granted["promptSha256"], policy::command_digest(prompt));
        assert_eq!(granted["decidedBy"], approvals::DECIDED_BY_UI);

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    /// True when nothing was dialled and no prompt artifact exists: the shape a
    /// statically denied or unapproved `agent.run` must leave behind.
    async fn agent_run_left_no_trace(state: &AppState, fixture: &Fixture) -> bool {
        let connected = !state.connections.lock().await.is_empty();
        let uploaded = fixture.root.join(adapters::PROMPT_DIR).exists();
        !connected && !uploaded
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_static_denial_never_connects_or_uploads() {
        let Some((fixture, dir, state, handle, token)) = start_fixture_bridge("agent-deny").await
        else {
            eprintln!("skipping agent deny test: node fixture unavailable");
            return;
        };
        // Deny by matching the command *template*, which exists before any
        // remote side effect. The prompt is never uploaded under a denied
        // command, so the rule cannot be bypassed by approving later.
        write_policy(
            &dir,
            r#"{"mode": "allow", "commands": {"denyContains": ["sh -c"]}}"#,
        );

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "custom",
                    "prompt": "do not run this",
                    "customCommand": "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            agent_run_left_no_trace(&state, &fixture).await,
            "a static denial must not connect or upload"
        );
        assert!(
            !dir.join(TASKS_DIR)
                .read_dir()
                .map(|mut entries| entries.next().is_some())
                .unwrap_or(false),
            "a static denial must not create a task"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn agent_run_ask_parks_before_connecting_or_uploading() {
        let Some((fixture, dir, state, handle, token)) =
            start_fixture_bridge("agent-ask-order").await
        else {
            eprintln!("skipping agent ask-order test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 30}"#);

        let mut client = Client::connect(&handle).await;
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "Fixture",
                    "agent": "custom",
                    "prompt": "wait for a human",
                    "customCommand": "sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'",
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let notice = client.next_for(&id).await;
        assert_eq!(notice["event"], "notice", "{notice}");

        // The human is asked *before* the bridge dials the host or writes the
        // prompt: a refusal must not leave a remote artifact behind.
        let pending = pending_request(&dir).await;
        assert!(
            agent_run_left_no_trace(&state, &fixture).await,
            "an unanswered agent.run must not connect or upload"
        );

        approvals::Queue::new(&dir)
            .decide(
                &pending.id,
                false,
                Some("not now"),
                approvals::DECIDED_BY_UI,
            )
            .expect("the denial must be accepted");
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            agent_run_left_no_trace(&state, &fixture).await,
            "a denied agent.run must not connect or upload"
        );

        drop(client);
        cleanup_fixture(&fixture, &dir, handle);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn ui_connect_after_a_transient_session_records_active_session() {
        let Some((fixture, dir, state, handle, _token)) =
            start_fixture_bridge("transient-then-ui").await
        else {
            eprintln!("skipping transient/UI activeSessions test: node fixture unavailable");
            return;
        };

        // The agent opens the host without persisting it.
        commands::session_connect_transient(
            &state,
            ConnectRequest {
                connection_id: "conn-fixture".into(),
                ..Default::default()
            },
        )
        .await
        .expect("the transient session must connect");
        assert!(
            commands::store(&state)
                .expect("store")
                .active_sessions()
                .is_empty(),
            "the transient session must not be persisted"
        );

        // An explicit UI connect of the same already-registered host must still
        // persist it, otherwise the next start would not restore it.
        commands::session_connect(
            &state,
            ConnectRequest {
                connection_id: "conn-fixture".into(),
                ..Default::default()
            },
        )
        .await
        .expect("the UI connect must reuse the session");
        let active = commands::store(&state).expect("store").active_sessions();
        assert!(
            active.iter().any(|id| id == "conn-fixture"),
            "a UI connect after a transient session must persist activeSessions: {active:?}"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    // ---------------------------------------------------------- mode: ask
    //
    // `mode: "ask"` runs the static rules, parks the request in the queue and
    // waits for a decision file. The tests write that file themselves, which is
    // what the UI and `srs approvals` do (and what any same-user process can
    // do — the queue is a speed bump, not a boundary); the SSH dial stays a
    // refused connection to 127.0.0.1:1, so only the gate is under test.

    /// The one request currently parked in the approval queue.
    ///
    /// The bridge deliberately does not send the approval id to the requester
    /// any more, so a test reads the queue like the Approvals panel does.
    async fn pending_request(dir: &Path) -> approvals::PendingApproval {
        let queue = approvals::Queue::new(dir);
        for _ in 0..100 {
            let mut items = queue.list().expect("the approval queue must be readable");
            if items.len() == 1 {
                return items.remove(0);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the approval request was never parked");
    }

    /// The notice a requester gets while its request waits for a human.
    const APPROVAL_NOTICE: &str =
        "Approval required; a human must approve this request in the app's Approvals panel";

    #[tokio::test]
    async fn ask_mode_grants_a_request_after_a_human_approval() {
        let dir = test_dir("policy-ask-allow");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 30}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "echo ask-ok"}),
                &token,
            )
            .await;
        let notice = client.next_for(&id).await;
        assert_eq!(notice["event"], "notice", "{notice}");
        // B1: the requester is told a human has to act, and is handed neither
        // the approval id nor a command that would answer its own request.
        let message = notice["message"].as_str().unwrap_or_default();
        assert_eq!(message, APPROVAL_NOTICE, "{notice}");
        assert!(!message.contains("apr-"), "{notice}");
        assert!(!message.contains("srs approvals"), "{notice}");

        // What the UI/CLI reads: the full command, the host and the timeout.
        let queue = approvals::Queue::new(&dir);
        let pending = pending_request(&dir).await;
        let approval_id = pending.id.clone();
        assert_eq!(pending.method, protocol::METHOD_SSH_EXEC);
        assert_eq!(pending.request_id, id);
        assert_eq!(pending.host_id, "conn-alpha");
        assert_eq!(pending.host, "Alpha");
        assert_eq!(pending.command.as_deref(), Some("echo ask-ok"));
        assert_eq!(pending.cwd, None);
        assert!(pending.ttl_sec.is_none());

        queue
            .decide(&approval_id, true, None, approvals::DECIDED_BY_UI)
            .expect("the approval must be accepted");
        // Allow releases the request: the dial fails, but with the SSH error,
        // not a policy or approval refusal.
        let event = next_error(&mut client, &id).await;
        assert_ne!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert_ne!(event["code"], policy::CODE_APPROVAL_TIMEOUT, "{event}");
        assert!(
            !queue.pending_path(&approval_id).exists(),
            "the bridge owns cleanup"
        );
        assert!(!queue.decision_path(&approval_id).exists());

        let requested = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_REQUESTED
        })
        .await;
        assert_eq!(requested["phase"], "approval");
        assert_eq!(requested["decision"], "pending");
        assert_eq!(requested["approvalId"], approval_id.as_str());
        assert_eq!(requested["method"], protocol::METHOD_SSH_EXEC);
        assert_eq!(requested["host"], "conn-alpha");
        assert_eq!(requested["commandLen"], "echo ask-ok".len());
        assert_eq!(
            requested["commandSha256"],
            policy::command_digest("echo ask-ok")
        );

        let granted = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_GRANTED
        })
        .await;
        assert_eq!(granted["approvalId"], approval_id.as_str());
        assert_eq!(granted["decision"], "allow");
        assert_eq!(granted["method"], protocol::METHOD_SSH_EXEC);
        // M3: the line names the writer the decision file reported.
        assert_eq!(granted["decidedBy"], approvals::DECIDED_BY_UI);

        // The admission line still follows the approval, so the trail reads
        // requested → granted → request(allow) → completion.
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC
                && entry["phase"] == "request"
                && entry["reason"] == policy::REASON_ALLOWED
        })
        .await;

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ask_mode_denial_reports_approval_denied() {
        let dir = test_dir("policy-ask-deny");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"mode": "ask"}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({
                    "host": "Alpha",
                    "command": "deploy",
                    "cwd": "/srv/app",
                }),
                &token,
            )
            .await;
        assert_eq!(client.next_for(&id).await["message"], APPROVAL_NOTICE);
        let queue = approvals::Queue::new(&dir);
        // The pending document keeps the cwd the task would run in.
        let pending = pending_request(&dir).await;
        let approval_id = pending.id.clone();
        assert_eq!(pending.cwd.as_deref(), Some("/srv/app"));
        queue
            .decide(&approval_id, false, Some("wrong host"), "alice")
            .expect("deny");

        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("denied"), "{message}");
        assert!(message.contains("alice"), "{message}");
        assert!(message.contains("wrong host"), "{message}");
        assert!(!queue.pending_path(&approval_id).exists());

        let entry = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_DENIED
        })
        .await;
        assert_eq!(entry["approvalId"], approval_id.as_str());
        assert_eq!(entry["decision"], "deny");
        assert_eq!(entry["cwd"], "/srv/app");
        assert_eq!(entry["commandSha256"], policy::command_digest("deploy"));
        // M3: a denial names the writer too.
        assert_eq!(entry["decidedBy"], "alice");
        // A denied request never gets an admission line.
        assert!(
            !audit_entries(&dir).iter().any(|entry| {
                entry["method"] == protocol::METHOD_TASK_RUN
                    && entry["phase"] == "request"
                    && entry["reason"] == policy::REASON_ALLOWED
            }),
            "a denied request must not be admitted"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ask_mode_times_out_with_the_documented_error() {
        let dir = test_dir("policy-ask-timeout");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 1}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_NET_OPEN,
                serde_json::json!({"host": "Alpha", "dest": "db.internal:5432"}),
                &token,
            )
            .await;
        let notice = client.next_for(&id).await;
        assert_eq!(notice["message"], APPROVAL_NOTICE);
        let queue = approvals::Queue::new(&dir);
        let pending = pending_request(&dir).await;
        let approval_id = pending.id.clone();
        assert_eq!(pending.dest.as_deref(), Some("db.internal:5432"));
        assert_eq!(pending.ttl_sec, Some(policy::DEFAULT_NET_TTL_SEC));

        let event = tokio::time::timeout(Duration::from_secs(15), next_error(&mut client, &id))
            .await
            .expect("the approval must time out instead of waiting forever");
        assert_eq!(event["code"], policy::CODE_APPROVAL_TIMEOUT, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("not decided within 1s"),
            "{event}"
        );
        assert!(!queue.pending_path(&approval_id).exists());
        assert!(!queue.decision_path(&approval_id).exists());

        let entry = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_TIMEOUT
        })
        .await;
        assert_eq!(entry["approvalId"], approval_id.as_str());
        assert_eq!(entry["method"], protocol::METHOD_NET_OPEN);
        assert_eq!(entry["dest"], "db.internal:5432");
        assert_eq!(entry["ttlSec"], policy::DEFAULT_NET_TTL_SEC);

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ask_mode_never_queues_a_statically_denied_request() {
        let dir = test_dir("policy-ask-static-deny");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(
            &dir,
            r#"{"mode": "ask", "commands": {"denyContains": ["rm -rf"]}}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "rm -rf /srv/tmp"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(message.contains("commands.denyContains"), "{message}");

        let queue = approvals::Queue::new(&dir);
        assert!(
            queue.list().expect("queue must be readable").is_empty(),
            "a static denial must not create an approval"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_SSH_EXEC && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_COMMAND_DENIED);
        assert!(
            !audit_entries(&dir)
                .iter()
                .any(|entry| entry["reason"] == policy::REASON_APPROVAL_REQUESTED),
            "a static denial must not be audited as an approval request"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ask_mode_leaves_read_methods_unattended() {
        let dir = test_dir("policy-ask-reads");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"mode": "ask"}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        for (method, params) in [
            (protocol::METHOD_PING, serde_json::json!({})),
            (protocol::METHOD_HOSTS_LIST, serde_json::json!({})),
            (
                protocol::METHOD_TASK_STATUS,
                serde_json::json!({"id": "task-missing"}),
            ),
        ] {
            let id = client.send(method, params, &token).await;
            // A read method answers immediately: no notice, no wait.
            let event = tokio::time::timeout(Duration::from_secs(5), client.next_for(&id))
                .await
                .unwrap_or_else(|_| panic!("{method} must not wait for an approval"));
            assert_ne!(event["event"], "notice", "{method}: {event}");
            assert_ne!(
                event["code"],
                policy::CODE_APPROVAL_TIMEOUT,
                "{method}: {event}"
            );
        }
        assert!(
            approvals::Queue::new(&dir)
                .list()
                .expect("queue must be readable")
                .is_empty(),
            "read methods must never be queued"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ask_mode_cancels_the_wait_when_the_client_disconnects() {
        let dir = test_dir("policy-ask-disconnect");
        let state = test_state(&dir);
        save_host(&state, "conn-alpha", "Alpha", "127.0.0.1", 1);
        write_policy(&dir, r#"{"mode": "ask", "approvalTimeoutSec": 30}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_SSH_EXEC,
                serde_json::json!({"host": "Alpha", "command": "echo ask-gone"}),
                &token,
            )
            .await;
        assert_eq!(client.next_for(&id).await["message"], APPROVAL_NOTICE);
        let queue = approvals::Queue::new(&dir);
        let pending = pending_request(&dir).await;
        assert!(queue.pending_path(&pending.id).is_file());

        // The client that asked goes away while the request is still parked.
        // Nobody is waiting for an answer any more, so the files must not stay
        // behind for a human to answer into the void.
        drop(client);

        let mut gone = false;
        for _ in 0..100 {
            if !queue.pending_path(&pending.id).exists()
                && !queue.decision_path(&pending.id).exists()
            {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(gone, "a cancelled wait must remove the pending request");
        assert!(queue.list().expect("queue must be readable").is_empty());

        let entry = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_CANCELLED
        })
        .await;
        assert_eq!(entry["approvalId"], pending.id.as_str());
        assert_eq!(entry["phase"], "approval");
        // Cancelled is not a denial and not a timeout: nobody decided anything.
        assert_eq!(entry["decision"], "pending");
        assert!(
            !audit_entries(&dir).iter().any(|entry| {
                entry["reason"] == policy::REASON_APPROVAL_GRANTED
                    || entry["reason"] == policy::REASON_APPROVAL_DENIED
                    || entry["reason"] == policy::REASON_APPROVAL_TIMEOUT
                    || entry["reason"] == policy::REASON_ALLOWED
            }),
            "a cancelled wait must not run, allow, deny or time out anything"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_start_abandons_every_leftover_approval() {
        let dir = test_dir("policy-ask-cleanup");
        let queue = approvals::Queue::new(&dir);
        let answered = queue
            .create(approvals::PendingDraft {
                method: protocol::METHOD_SSH_EXEC.into(),
                request_id: "req-old".into(),
                host_id: "conn-old".into(),
                host: "Old".into(),
                command: Some("echo old".into()),
                ..Default::default()
            })
            .expect("answered request");
        let waiting = queue
            .create(approvals::PendingDraft {
                method: protocol::METHOD_SSH_EXEC.into(),
                request_id: "req-live".into(),
                host_id: "conn-live".into(),
                host: "Live".into(),
                command: Some("echo live".into()),
                ..Default::default()
            })
            .expect("waiting request");
        // A previous host wrote a decision but stopped before observing it.
        queue
            .decide(&answered.id, true, None, approvals::DECIDED_BY_UI)
            .expect("decision");
        assert!(queue.decision_path(&answered.id).is_file());

        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        // No live waiter exists for either request: a fresh one is abandoned
        // too, because keeping it would offer a request nobody can execute.
        assert!(
            queue.list().expect("queue must be readable").is_empty(),
            "a start must remove every leftover request"
        );
        assert!(!queue.pending_path(&answered.id).exists());
        assert!(!queue.decision_path(&answered.id).exists());
        assert!(!queue.pending_path(&waiting.id).exists());

        let decided = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_ABANDONED
                && entry["approvalId"] == answered.id.as_str()
        })
        .await;
        assert_eq!(decided["method"], protocol::METHOD_SSH_EXEC);
        assert_eq!(decided["host"], "conn-old");
        // The decision that was already written is reported with its answer and
        // its self-reported writer, but it is still not executed.
        assert_eq!(decided["decision"], "allow");
        assert_eq!(decided["decidedBy"], approvals::DECIDED_BY_UI);
        assert_eq!(decided["commandSha256"], policy::command_digest("echo old"));

        let abandoned = wait_for_audit(&dir, |entry| {
            entry["reason"] == policy::REASON_APPROVAL_ABANDONED
                && entry["approvalId"] == waiting.id.as_str()
        })
        .await;
        assert_eq!(abandoned["decision"], "pending");
        assert!(
            abandoned.get("decidedBy").is_none(),
            "no decision means no decidedBy: {abandoned}"
        );
        // Abandoned is neither a denial nor an expiry of a live request.
        assert!(
            !audit_entries(&dir).iter().any(|entry| {
                entry["reason"] == policy::REASON_APPROVAL_DENIED
                    || entry["reason"] == policy::REASON_APPROVAL_TIMEOUT
                    || entry["reason"] == policy::REASON_ALLOWED
            }),
            "a leftover must be audited as abandoned, not as a decision"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------------------- CLI
    //
    // The CLI shares the process with the server here: `cli::run` is the same
    // function `src/bin/srs.rs` calls, so this covers argument parsing, the
    // endpoint/token lookup and every command end to end.

    pub(crate) struct EnvGuard {
        name: &'static str,
    }

    impl EnvGuard {
        pub(crate) fn set(name: &'static str, value: &str) -> Self {
            std::env::set_var(name, value);
            Self { name }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            std::env::remove_var(self.name);
        }
    }

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn cli_drives_the_bridge_end_to_end() {
        // The descriptor/token tests read the environment too; keep those from
        // observing this test's overrides (and vice versa).
        let _env = env_guard();
        let Some(fixture) = start_fixture() else {
            eprintln!("skipping srs CLI test: node fixture unavailable");
            return;
        };
        let dir = test_dir("cli");
        let state = test_state(&dir);
        let key_path = dir.join("fixture_key");
        fs::write(&key_path, &fixture.private_key).expect("key must be written");
        commands::store(&state)
            .expect("store must exist")
            .save_connection(ConnectionInput {
                id: "conn-fixture".into(),
                name: "Fixture".into(),
                host: fixture.host.clone(),
                port: fixture.port,
                username: fixture.username.clone(),
                auth_type: "key".into(),
                private_key_path: key_path.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .expect("fixture profile must save");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let _endpoint = EnvGuard::set(
            "SRS_AGENT_ENDPOINT",
            handle
                .endpoint_path()
                .to_str()
                .expect("endpoint path must be UTF-8"),
        );

        // hosts list: saved hosts, no credential material.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(&args(&["hosts", "list"]), &mut out, &mut err)
            .expect("hosts list must succeed");
        let stdout = String::from_utf8_lossy(&out).into_owned();
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(stdout.contains("conn-fixture"), "{stdout}");
        assert!(stdout.contains("Fixture"), "{stdout}");
        assert!(!stdout.contains("password"), "{stdout}");
        assert!(!stdout.contains("privateKey"), "{stdout}");

        let mut out = Vec::new();
        let mut err = Vec::new();
        cli::run(&args(&["hosts", "list", "--json"]), &mut out, &mut err)
            .expect("hosts list --json must succeed");
        let json: Value = serde_json::from_slice(&out).expect("hosts list --json must be JSON");
        assert_eq!(json["hosts"][0]["id"], "conn-fixture");
        assert!(json["hosts"][0].get("password").is_none());
        assert!(json["hosts"][0].get("privateKey").is_none());

        // A wrong token is refused by the server, not ignored by the CLI.
        {
            let _token = EnvGuard::set("SRS_AGENT_TOKEN", "wrong-token");
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error = cli::run(&args(&["hosts", "list"]), &mut out, &mut err)
                .expect_err("a bad token must fail");
            assert!(error.contains("token"), "{error}");
        }

        // ssh exec: stdout and the remote exit status reach the caller.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&["ssh", "exec", "--host", "Fixture", "--", "echo ok"]),
            &mut out,
            &mut err,
        )
        .expect("ssh exec must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "ok\n");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["ssh", "exec", "--host", "no-such-host", "--", "echo ok"]),
            &mut out,
            &mut err,
        )
        .expect_err("an unknown host must fail");
        assert!(error.contains("Host not found"), "{error}");

        // task run persists a record, prints its id and streams the output.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "conn-fixture",
                "--command",
                "echo cli-task",
            ]),
            &mut out,
            &mut err,
        )
        .expect("task run must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "cli-task\n");
        let stderr = String::from_utf8_lossy(&err).into_owned();
        let task_id = stderr
            .lines()
            .find_map(|line| line.strip_prefix("task: "))
            .expect("task id is printed on stderr")
            .trim()
            .to_string();

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&["task", "status", &task_id, "--json"]),
            &mut out,
            &mut err,
        )
        .expect("task status must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        let record: Value = serde_json::from_slice(&out).expect("status must be JSON");
        assert_eq!(record["status"], "succeeded");
        assert_eq!(record["exitCode"], 0);
        let log_path = record["logPath"].as_str().expect("log path").to_string();
        assert_eq!(
            fs::read_to_string(&log_path).expect("log file"),
            "cli-task\n"
        );

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code =
            cli::run(&args(&["task", "logs", &task_id]), &mut out, &mut err).expect("task logs");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert_eq!(String::from_utf8_lossy(&out), "cli-task\n");

        // --cwd is applied as a remote `cd '<dir>' && <command>` prefix.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "conn-fixture",
                "--cwd",
                "/srv/app",
                "--command",
                "pwd",
            ]),
            &mut out,
            &mut err,
        )
        .expect("task run with cwd must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(
            String::from_utf8_lossy(&out).contains("cd '/srv/app' && pwd"),
            "stdout: {}",
            String::from_utf8_lossy(&out)
        );

        // `--shell cmd` reaches the remote as cmd.exe syntax (the fixture echoes
        // commands it does not recognize, so this asserts the generated text).
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "conn-fixture",
                "--shell",
                "cmd",
                "--cwd",
                r"C:\Program Files\App",
                "--command",
                "dir",
            ]),
            &mut out,
            &mut err,
        )
        .expect("task run with --shell cmd must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(
            String::from_utf8_lossy(&out)
                .contains(r#"executed: cd /d "C:\Program Files\App" && dir"#),
            "stdout: {}",
            String::from_utf8_lossy(&out)
        );

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "conn-fixture",
                "--shell",
                "powershell",
                "--cwd",
                r"C:\it's",
                "--command",
                "Get-Location",
            ]),
            &mut out,
            &mut err,
        )
        .expect("task run with --shell powershell must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(
            String::from_utf8_lossy(&out)
                .contains(r#"executed: Set-Location -LiteralPath 'C:\it''s'; Get-Location"#),
            "stdout: {}",
            String::from_utf8_lossy(&out)
        );

        // A timeout closes the stream with 124 instead of hanging.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "ssh",
                "exec",
                "--host",
                "Fixture",
                "--timeout",
                "1",
                "--",
                "sleep 5",
            ]),
            &mut out,
            &mut err,
        )
        .expect("a timed-out exec is still a normal result");
        assert_eq!(code, 124, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(
            String::from_utf8_lossy(&err).contains("timed out"),
            "stderr: {}",
            String::from_utf8_lossy(&err)
        );

        // net open prints the loopback endpoint and ends with its TTL.
        let dest = format!("127.0.0.1:{}", fixture.echo_port);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&[
                "net", "open", "--host", "Fixture", "--dest", &dest, "--ttl", "1",
            ]),
            &mut out,
            &mut err,
        )
        .expect("net open must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(
            String::from_utf8_lossy(&out)
                .trim()
                .starts_with("127.0.0.1:"),
            "stdout: {}",
            String::from_utf8_lossy(&out)
        );
        assert!(String::from_utf8_lossy(&err).contains("forward closed"));

        // Usage errors are rejected before any IPC traffic.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["net", "open", "--host", "Fixture"]),
            &mut out,
            &mut err,
        )
        .expect_err("--dest is required");
        assert!(error.contains("--dest"), "{error}");

        // An agent-driven session must stay out of the persisted restart list.
        assert!(
            commands::store(&state)
                .expect("store")
                .active_sessions()
                .is_empty(),
            "srs commands must not write activeSessions"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
        if let Ok(name) = crate::hostkeys::credential_name(&fixture.host, fixture.port) {
            if let Ok(secret) = crate::credential_store::hostkey_secret(&name) {
                let _ = crate::credential_store::delete(&secret);
            }
        }
    }

    /// Argument-level rules that must hold before any connection is attempted.
    #[test]
    fn cli_requires_exactly_one_command_string_after_the_separator() {
        let _env = env_guard();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["ssh", "exec", "--host", "Fixture", "--"]),
            &mut out,
            &mut err,
        )
        .expect_err("a missing command must be a usage error");
        assert!(error.contains("exactly one command"), "{error}");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["ssh", "exec", "--host", "Fixture", "--", "echo", "ok"]),
            &mut out,
            &mut err,
        )
        .expect_err("several arguments must be a usage error, not a join");
        assert!(error.contains("exactly one command"), "{error}");

        // The same rule rejects a positional command that skipped `--`.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["ssh", "exec", "--host", "Fixture", "echo ok"]),
            &mut out,
            &mut err,
        )
        .expect_err("the command must follow `--`");
        assert!(error.contains("exactly one command"), "{error}");
    }

    #[test]
    fn cli_rejects_an_unknown_shell_before_connecting() {
        let _env = env_guard();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "Fixture",
                "--shell",
                "bash",
                "--command",
                "pwd",
            ]),
            &mut out,
            &mut err,
        )
        .expect_err("an unknown shell must be a usage error");
        assert!(error.contains("--shell"), "{error}");
    }

    #[test]
    fn cli_rejects_trailing_task_arguments_before_connecting() {
        let _env = env_guard();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&[
                "task",
                "run",
                "--host",
                "Fixture",
                "--command",
                "echo",
                "ok",
            ]),
            &mut out,
            &mut err,
        )
        .expect_err("trailing positional arguments must be a usage error");
        assert!(error.contains("positional"), "{error}");
    }

    #[test]
    fn cli_prints_the_crate_version() {
        let _env = env_guard();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code =
            cli::run(&args(&["--version"]), &mut out, &mut err).expect("--version must succeed");
        assert_eq!(code, 0);
        let text = String::from_utf8(out).expect("version output must be UTF-8");
        assert_eq!(text.trim(), format!("srs {}", env!("CARGO_PKG_VERSION")));
        assert!(err.is_empty(), "version must not write to stderr");
    }

    #[test]
    fn cli_answers_the_approval_queue_without_a_bridge() {
        let _env = env_guard();
        let dir = test_dir("cli-approvals");
        fs::create_dir_all(&dir).expect("data dir");
        let _data_dir = EnvGuard::set(
            "SRS_DATA_DIR",
            dir.to_str().expect("temporary path is UTF-8"),
        );
        let queue = approvals::Queue::new(&dir);
        let pending = queue
            .create(approvals::PendingDraft {
                method: "ssh.exec".into(),
                request_id: "srs-7".into(),
                host_id: "conn-prod".into(),
                host: "Prod".into(),
                command: Some("rm -rf /tmp/x".into()),
                cwd: Some("/srv/app".into()),
                dest: None,
                ttl_sec: None,
                display: None,
            })
            .expect("pending request");

        // The help lists the new commands, so a caller can find the queue.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(&args(&["--help"]), &mut out, &mut err).expect("help");
        assert_eq!(code, 0);
        let help = String::from_utf8_lossy(&out).into_owned();
        assert!(help.contains("srs approvals list"), "{help}");
        assert!(help.contains("srs approvals approve <id>"), "{help}");

        // list: one row per pending request, with the command summary.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(&args(&["approvals", "list"]), &mut out, &mut err)
            .expect("approvals list must succeed without a bridge");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        let table = String::from_utf8_lossy(&out).into_owned();
        assert!(table.contains(&pending.id), "{table}");
        assert!(table.contains("ssh.exec"), "{table}");
        assert!(table.contains("Prod"), "{table}");
        assert!(table.contains("rm -rf /tmp/x"), "{table}");
        assert!(table.contains("ID\tMETHOD\tHOST"), "{table}");

        let mut out = Vec::new();
        let mut err = Vec::new();
        cli::run(&args(&["approvals", "list", "--json"]), &mut out, &mut err)
            .expect("approvals list --json");
        let json: Value = serde_json::from_slice(&out).expect("list --json must be JSON");
        assert_eq!(json[0]["id"], pending.id.as_str());
        assert_eq!(json[0]["requestId"], "srs-7");
        assert_eq!(json[0]["hostId"], "conn-prod");
        assert_eq!(json[0]["host"], "Prod");
        assert_eq!(json[0]["command"], "rm -rf /tmp/x");
        assert_eq!(json[0]["cwd"], "/srv/app");
        assert!(json[0]["ttlSec"].is_null());
        assert!(json[0]["createdAt"].as_u64().unwrap_or(0) > 0);

        // approve writes a decision and is idempotent while the request lives.
        for (index, extra) in [vec![], vec!["--by", "alice"]].into_iter().enumerate() {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let mut argv = args(&["approvals", "approve", &pending.id]);
            argv.extend(extra.into_iter().map(str::to_string));
            let code = cli::run(&argv, &mut out, &mut err).expect("approve must succeed");
            assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
            assert!(
                String::from_utf8_lossy(&out).contains(&format!("approved {}", pending.id)),
                "{}",
                String::from_utf8_lossy(&out)
            );
            let decision: Value = serde_json::from_str(
                &fs::read_to_string(queue.decision_path(&pending.id)).expect("decision file"),
            )
            .expect("decision JSON");
            assert_eq!(decision["allow"], true);
            assert!(decision["reason"].is_null());
            assert_eq!(
                decision["decidedBy"],
                if index == 0 { "cli" } else { "alice" }
            );
            assert!(decision["decidedAt"].as_u64().unwrap_or(0) > 0);
        }
        // The CLI never deletes the pending file: the bridge does, after it read
        // the decision.
        assert!(queue.pending_path(&pending.id).is_file());

        // deny overwrites the same decision with the reason.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = cli::run(
            &args(&["approvals", "deny", &pending.id, "--reason", "not now"]),
            &mut out,
            &mut err,
        )
        .expect("deny must succeed");
        assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
        assert!(String::from_utf8_lossy(&out).contains("denied"));
        let decision: Value = serde_json::from_str(
            &fs::read_to_string(queue.decision_path(&pending.id)).expect("decision file"),
        )
        .expect("decision JSON");
        assert_eq!(decision["allow"], false);
        assert_eq!(decision["reason"], "not now");

        // A missing request is an error, not a silent success.
        let mut out = Vec::new();
        let mut err = Vec::new();
        let error = cli::run(
            &args(&["approvals", "approve", "apr-1-1"]),
            &mut out,
            &mut err,
        )
        .expect_err("an unknown id must fail");
        assert!(error.contains("no longer pending"), "{error}");

        // An id that is not a plain apr-… segment never becomes a path.
        for id in ["../escape", "apr-1/2", "apr-..", "nope"] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error = cli::run(&args(&["approvals", "deny", id]), &mut out, &mut err)
                .expect_err("an unsafe id must fail");
            assert!(error.contains("invalid approval id"), "{id}: {error}");
        }

        // Argument-level mistakes are refused before any file is touched.
        for argv in [
            vec!["approvals"],
            vec!["approvals", "list", "extra"],
            vec!["approvals", "approve"],
            vec!["approvals", "approve", "apr-1-1", "apr-2-2"],
            vec!["approvals", "approve", "apr-1-1", "--reason", "no"],
            vec!["approvals", "decide", "apr-1-1"],
        ] {
            let mut out = Vec::new();
            let mut err = Vec::new();
            let error =
                cli::run(&args(&argv), &mut out, &mut err).expect_err("a usage error must fail");
            assert!(!error.is_empty(), "{argv:?}");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    // ---------------------------------------- detached startup sweep (M2-2c1)

    /// A detached record in the shape `task.run --detach` stores.
    fn detached_record(status: &str, exit_code: Option<i32>) -> protocol::TaskRecord {
        protocol::TaskRecord {
            id: "task-det-1".into(),
            host_id: "conn-fixture".into(),
            host: "Fixture".into(),
            command: "make test".into(),
            cwd: Some("/srv/app".into()),
            agent: None,
            shell: Some("posix".into()),
            timeout_sec: None,
            model: None,
            sandbox: None,
            custom_command: None,
            profile_id: None,
            profile_revision: None,
            profile_name: None,
            retry_of: None,
            detached: true,
            runtime: Some(detached::RUNTIME.into()),
            remote_pid: Some(4321),
            remote_dir: Some("/home/deploy/.srs/tasks/task-det-1".into()),
            last_checked_at: Some(1),
            parent_task_id: None,
            root_task_id: None,
            delegation_depth: None,
            delegates: None,
            child_summary: None,
            status: status.into(),
            exit_code,
            signal: None,
            started_at: 1,
            finished_at: Some(2),
            stdout_path: "a".into(),
            stderr_path: "b".into(),
            log_path: "c".into(),
            error: None,
        }
    }

    /// M2-2c1: the sweep writes the completion line `run_task_stream` writes —
    /// task id, host, cwd, command digest, status and exit code/timeout — and
    /// never the command text.
    #[test]
    fn a_reconciled_detached_task_gets_the_streamed_completion_line() {
        let entry = detached_completion_entry(&detached_record("succeeded", Some(0)));
        assert_eq!(entry.phase, "completion");
        assert_eq!(entry.method, protocol::METHOD_TASK_RUN);
        assert_eq!(
            entry.id, "",
            "no request in this process answered for the task"
        );
        assert_eq!(entry.task.as_deref(), Some("task-det-1"));
        assert_eq!(entry.host.as_deref(), Some("conn-fixture"));
        assert_eq!(entry.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(entry.decision, "allow");
        assert_eq!(entry.reason, policy::REASON_COMPLETED);
        assert_eq!(entry.exit_code, Some(0));
        assert_eq!(entry.timed_out, Some(false));
        // Exactly like the streamed completion line: the command digest belongs
        // to the admission line of the run, not to its end.
        assert_eq!(entry.command_sha256, None);
        assert_eq!(entry.command_len, None);
        let encoded = serde_json::to_string(&entry).expect("the line must encode");
        assert!(
            !encoded.contains("make test"),
            "the command text never reaches the trail: {encoded}"
        );

        let failed = detached_completion_entry(&detached_record("failed", Some(3)));
        assert_eq!(failed.exit_code, Some(3));
        assert_eq!(failed.timed_out, Some(false));
        assert_eq!(failed.reason, policy::REASON_COMPLETED);

        let timeout = detached_completion_entry(&detached_record("timeout", None));
        assert_eq!(timeout.exit_code, None);
        assert_eq!(timeout.timed_out, Some(true));

        let cancelled = detached_completion_entry(&detached_record("cancelled", None));
        assert_eq!(cancelled.reason, policy::REASON_CANCELLED);
        assert_eq!(cancelled.exit_code, None);
        assert_eq!(cancelled.timed_out, Some(false));

        let interrupted = detached_completion_entry(&detached_record("interrupted", None));
        assert_eq!(interrupted.reason, policy::REASON_RUNNER_GONE);
        assert_eq!(interrupted.exit_code, None);
    }

    /// M2-2c1: a bridge start closes out a detached task whose runner finished
    /// while no front end was looking, audits the end, and leaves a record whose
    /// host cannot be reached exactly as it was.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_startup_sweep_closes_a_finished_detached_task_and_audits_it() {
        let Some((fixture, dir, state, handle, token)) =
            start_fixture_bridge("detached-sweep").await
        else {
            eprintln!("skipping detached startup sweep test: node fixture unavailable");
            return;
        };
        write_policy(&dir, r#"{"audit": true}"#);

        let mut client = Client::connect(&handle).await;
        let (task_id, remote_dir) = start_detached_task(&mut client, &token, "echo sweep-done").await;
        drop(client);
        // The fixture does not run the runner: its verdict files are written the
        // way `run.sh` writes them, so the sweep reads a real finished task.
        let fixture_task_dir = fixture.root.join(".srs").join("tasks").join(&task_id);
        fs::write(fixture_task_dir.join("exit_code"), "0\n").expect("exit code file");
        let finished = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_secs();
        fs::write(fixture_task_dir.join("finished_at"), format!("{finished}\n"))
            .expect("finish time file");
        fs::write(fixture_task_dir.join("state"), "succeeded\n").expect("state file");

        // A detached record on a host that no longer exists: the sweep must
        // report it and go on, not stop the whole start.
        let tasks_dir = dir.join(TASKS_DIR);
        let repository: Arc<dyn TaskRepository> =
            Arc::new(JsonTaskRepository::new(&tasks_dir).expect("task repository"));
        let missing = repository
            .create(TaskDraft {
                host_id: "conn-gone".into(),
                host: "Gone".into(),
                command: "sleep 60".into(),
                detached: true,
                runtime: Some(detached::RUNTIME.into()),
                ..TaskDraft::default()
            })
            .expect("detached record");
        let context = PolicyContext::new(&dir);

        reconcile_detached_at_startup(&state, &repository, &context, &tasks_dir).await;

        let stored = tasks::read_task_record(&tasks_dir, &task_id).expect("record must read");
        assert_eq!(
            stored.status, "succeeded",
            "the finished runner must close its record ({remote_dir})"
        );
        assert_eq!(stored.exit_code, Some(0));
        assert_eq!(stored.finished_at, Some(finished * 1000));

        let entry = wait_for_audit(&dir, |entry| {
            entry["task"] == task_id.as_str() && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(entry["method"], protocol::METHOD_TASK_RUN);
        assert_eq!(entry["host"], "conn-fixture");
        assert_eq!(entry["reason"], policy::REASON_COMPLETED);
        assert_eq!(entry["exitCode"], 0);
        assert_eq!(entry["timedOut"], false);
        let encoded = serde_json::to_string(&entry).expect("audit line");
        assert!(
            !encoded.contains("echo sweep-done"),
            "the audit never carries the command text: {encoded}"
        );

        // The unreachable host only skipped its own record: it stays running so
        // the next start tries again, and nothing was audited for it.
        let skipped = tasks::read_task_record(&tasks_dir, &missing.id).expect("record");
        assert_eq!(skipped.status, "running");
        assert_eq!(skipped.last_checked_at, None);
        assert_eq!(
            audit_entries(&dir)
                .into_iter()
                .filter(|entry| entry["task"] == missing.id.as_str())
                .count(),
            0,
            "a record that could not be checked gets no completion line"
        );

        cleanup_fixture(&fixture, &dir, handle);
    }

    /// B1: when the precheck only found the CLI through the login shell's
    /// `PATH`, the admission line and the task record must name the same command
    /// line. Auditing `PATH=...; <body>` while storing `<body>` meant the digest
    /// could never match `record.command` on a machine whose CLI lives below the
    /// profile (nvm, `~/.pi/agent/bin`).
    #[test]
    fn an_admitted_agent_command_audits_the_login_path_it_runs_with() {
        let body = "codex exec --json --sandbox workspace-write --skip-git-repo-check < '/home/u/.srs-agent/prompt-1.md'";
        let admitted = adapters::with_login_path(body, Some("/opt/nvm/bin"));
        let prefix = "PATH='/opt/nvm/bin':\"$PATH\"; ";
        assert_eq!(admitted, format!("{prefix}{body}"));
        assert_eq!(admitted.len(), body.len() + prefix.len());

        let entry = policy::AuditEntry::request(protocol::METHOD_AGENT_RUN, "req-login-path")
            .with_command(&admitted);
        let draft = TaskDraft {
            command: admitted.clone(),
            ..TaskDraft::default()
        };
        assert_eq!(
            entry.command_sha256,
            Some(policy::command_digest(&draft.command)),
            "the audit digest must cover the command the record keeps"
        );
        assert_eq!(entry.command_len, Some(draft.command.len()));
        // The record stores the line that actually runs: the login `PATH` is part
        // of it, the `cd` stays a separate field.
        assert!(draft.command.starts_with("PATH="));
        assert_eq!(
            policy::command_digest(&draft.command),
            policy::command_digest(&admitted)
        );
    }

    // ------------------------------------------ synthetic local host (P0.2)
    //
    // `local` has no saved profile and no SSH session, so these tests run a real
    // process on this machine and assert the record, the gates and the audit
    // trail instead of a fixture server.

    fn enable_local_host(state: &Arc<AppState>) {
        commands::store(state)
            .expect("store must exist")
            .set_setting("localHost", Value::Bool(true))
            .expect("the local host switch must save");
    }

    /// The files currently below `<data>/agent/prompts`, empty when the
    /// directory does not exist (which is what "no prompt was written" means).
    fn prompt_file_names(dir: &Path) -> Vec<String> {
        fs::read_dir(local::prompts_dir(dir))
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .filter(|entry| {
                        entry
                            .file_type()
                            .map(|kind| kind.is_file())
                            .unwrap_or(false)
                    })
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    }

    /// Read one task stream to its end: the stdout text, the `exit` event and the
    /// last record snapshot.
    async fn run_task_to_end(client: &mut Client, id: &str) -> (String, Value, Value) {
        let mut stdout = String::new();
        let mut exit = Value::Null;
        let mut record = Value::Null;
        loop {
            let event = client.next_for(id).await;
            match event["event"].as_str().unwrap_or_default() {
                "stdout" => {
                    let data = event["data"].as_str().expect("stdout chunk");
                    stdout.push_str(&String::from_utf8_lossy(
                        &base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("base64 stdout"),
                    ));
                }
                "task" => record = event["task"].clone(),
                "exit" => exit = event,
                "error" => panic!("the local task must run: {event}"),
                _ => {}
            }
            if !exit.is_null() {
                return (stdout, exit, record);
            }
        }
    }

    #[tokio::test]
    async fn a_local_task_runs_on_this_machine_without_a_saved_host() {
        let dir = test_dir("local-task");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // The synthetic host is listed like any other, without a credential.
        let id = client
            .send(protocol::METHOD_HOSTS_LIST, serde_json::json!({}), &token)
            .await;
        let event = client.next_for(&id).await;
        let hosts = event["data"]["hosts"].as_array().expect("hosts").clone();
        let local = hosts
            .iter()
            .find(|host| host["id"] == "local")
            .expect("the local host must be listed");
        assert_eq!(local["authType"], "local");
        assert_eq!(local["hasPassword"], false);

        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "echo srs-local-ok"}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "task", "{event}");
        let running = event["task"].clone();
        assert_eq!(running["hostId"], "local");
        assert_eq!(running["host"], "local");
        // No shell means this platform's own, not the remote `posix` default.
        assert_eq!(
            running["shell"],
            if cfg!(windows) { "cmd" } else { "posix" },
            "{event}"
        );
        let task_id = running["id"].as_str().expect("task id").to_string();
        // The default cwd is the shared session directory, resolved to an
        // absolute path in the record.
        let cwd = running["cwd"]
            .as_str()
            .expect("the resolved cwd must be recorded")
            .to_string();
        assert!(Path::new(&cwd).is_absolute(), "{cwd}");
        assert!(cwd.replace('\\', "/").ends_with(".srs/sessions"), "{cwd}");

        let (stdout, exit, final_record) = run_task_to_end(&mut client, &id).await;
        assert_eq!(exit["code"], 0, "{exit}");
        assert!(!exit["timedOut"].as_bool().unwrap_or(true), "{exit}");
        assert!(stdout.contains("srs-local-ok"), "{stdout}");
        assert_eq!(final_record["status"], "succeeded", "{final_record}");

        // The record and the trail agree with the run that happened.
        let stored =
            tasks::read_task_record(&dir.join(TASKS_DIR), &task_id).expect("task record");
        assert_eq!(stored.status, "succeeded");
        assert_eq!(stored.exit_code, Some(0));
        assert_eq!(stored.host_id, "local");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RUN
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "local");
        assert_eq!(entry["cwd"], cwd);
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest("echo srs-local-ok")
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_local_task_refuses_detach_and_a_disabled_switch() {
        let dir = test_dir("local-task-gates");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // Switched off: the synthetic host does not exist for a caller, and the
        // answer names neither the saved hosts nor the other ids.
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "echo hi"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("local host"),
            "{event}"
        );

        // The probe of the switched-off host answers the same way and never
        // starts a detector.
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_LIST,
                serde_json::json!({"host": "local", "probe": true}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");

        enable_local_host(&state);
        // A detached runner is a remote POSIX shell script.
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "echo hi", "detached": true}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("detach"),
            "{event}"
        );

        // A relative cwd is refused before a process starts: the app's own
        // working directory is an installation detail.
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "echo hi", "cwd": "relative/dir"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("absolute"),
            "{event}"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_local_mode_gate_refuses_a_run_the_global_mode_allows() {
        let dir = test_dir("local-mode");
        let state = test_state(&dir);
        enable_local_host(&state);
        // The global mode allows writes; the local gate defaults to read-only,
        // so this machine still accepts no run.
        write_policy(&dir, r#"{"mode": "allow", "audit": true}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "echo denied"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("localMode"),
            "{event}"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RUN && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["reason"], policy::REASON_LOCAL_READ_ONLY);
        assert_eq!(entry["host"], "local");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_local_task_retry_replays_the_record_on_this_machine() {
        let dir = test_dir("local-retry");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // A command that fails in both cmd.exe and a POSIX shell, so the record
        // is retryable.
        let id = client
            .send(
                protocol::METHOD_TASK_RUN,
                serde_json::json!({"host": "local", "command": "exit 1"}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        let task_id = event["task"]["id"].as_str().expect("task id").to_string();
        let (_, exit, _) = run_task_to_end(&mut client, &id).await;
        assert_eq!(exit["code"], 1, "{exit}");
        let failed = tasks::read_task_record(&dir.join(TASKS_DIR), &task_id).expect("record");
        assert_eq!(failed.status, "failed");

        // The retry is a new run of the stored command on this machine, and it
        // never falls back to a saved profile.
        let id = client
            .send(
                protocol::METHOD_TASK_RETRY,
                serde_json::json!({"id": task_id}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "task", "{event}");
        assert_eq!(event["task"]["hostId"], "local");
        assert_eq!(event["task"]["retryOf"], task_id);
        let (_, exit, _) = run_task_to_end(&mut client, &id).await;
        assert_eq!(exit["code"], 1, "{exit}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_RETRY
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "local");
        assert_eq!(entry["task"], task_id);

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_local_custom_agent_reads_the_prompt_through_the_environment() {
        let dir = test_dir("local-custom");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // The command names the variable, never the prompt file path: cmd.exe
        // expands `%NAME%` from the environment it was started with.
        let command = if cfg!(windows) {
            "type \"%SRS_AGENT_PROMPT_FILE%\""
        } else {
            "cat \"$SRS_AGENT_PROMPT_FILE\""
        };
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "local",
                    "agent": "custom",
                    "prompt": "local prompt text",
                    "customCommand": command,
                }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "task", "{event}");
        assert_eq!(event["task"]["agent"], "custom");
        // The record keeps the caller's command text and never the prompt, nor
        // the real prompt file path.
        assert_eq!(event["task"]["command"], command);
        let (stdout, exit, _) = run_task_to_end(&mut client, &id).await;
        assert_eq!(exit["code"], 0, "{exit}");
        assert!(stdout.contains("local prompt text"), "{stdout}");

        // The prompt file is removed once the task ended.
        let prompts = local::prompts_dir(&dir);
        let mut left = Vec::new();
        for _ in 0..100 {
            left = fs::read_dir(&prompts)
                .map(|entries| {
                    entries
                        .filter_map(Result::ok)
                        .map(|entry| entry.file_name().to_string_lossy().into_owned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if left.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(left.is_empty(), "the prompt file must be removed: {left:?}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_AGENT_RUN && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(entry["host"], "local");
        assert_eq!(entry["agent"], "custom");
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest(command),
            "the audited command is the command text, not the prompt"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_refused_or_unapproved_local_custom_agent_writes_no_prompt_file() {
        let dir = test_dir("local-custom-denied");
        let state = test_state(&dir);
        enable_local_host(&state);
        // The global mode allows writes, so only the local gate can refuse this.
        write_policy(&dir, r#"{"mode": "allow", "audit": true}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let request = serde_json::json!({
            "host": "local",
            "agent": "custom",
            "prompt": "a prompt that must never reach the disk",
            "customCommand": "echo denied",
        });
        let id = client
            .send(protocol::METHOD_AGENT_RUN, request.clone(), &token)
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("localMode"),
            "{event}"
        );
        assert!(
            prompt_file_names(&dir).is_empty(),
            "the localMode gate must run before a prompt file is written: {:?}",
            prompt_file_names(&dir)
        );

        // A command rule refuses the request just as early.
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "commands": {"denyContains": ["forbidden-marker"]}}"#,
        );
        let mut refused = request.clone();
        refused["customCommand"] = Value::String("forbidden-marker --run".into());
        let id = client
            .send(protocol::METHOD_AGENT_RUN, refused, &token)
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("commands.denyContains"),
            "{event}"
        );
        assert!(
            prompt_file_names(&dir).is_empty(),
            "a command rule must run before a prompt file is written: {:?}",
            prompt_file_names(&dir)
        );

        // A parked request nobody answered leaves no file either: the file is
        // written after the approval, not before it.
        write_policy(
            &dir,
            r#"{"mode": "ask", "localMode": "allow", "approvalTimeoutSec": 1, "audit": true}"#,
        );
        let id = client
            .send(protocol::METHOD_AGENT_RUN, request, &token)
            .await;
        let notice = client.next_for(&id).await;
        assert_eq!(notice["message"], APPROVAL_NOTICE, "{notice}");
        let event = tokio::time::timeout(Duration::from_secs(15), next_error(&mut client, &id))
            .await
            .expect("the approval must time out instead of waiting forever");
        assert_eq!(event["code"], policy::CODE_APPROVAL_TIMEOUT, "{event}");
        assert!(
            prompt_file_names(&dir).is_empty(),
            "an unapproved dispatch writes no prompt file: {:?}",
            prompt_file_names(&dir)
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_local_runtime_probe_answers_with_the_local_host_id() {
        let dir = test_dir("local-probe");
        let state = test_state(&dir);
        enable_local_host(&state);
        // Read-only is the default mode: probing is a read and must still work.
        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_RUNTIMES_LIST,
                serde_json::json!({"host": "local", "probe": true}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["probe"]["hostId"], "local", "{event}");
        assert!(
            event["data"]["probe"]["entries"].is_array(),
            "the probe answers one entry list: {event}"
        );
        // The inventory a caller already knows is still in the same payload.
        assert!(event["data"]["builtins"].is_array(), "{event}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_LIST && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(entry["reason"], "probed");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtimes_models_refuses_missing_host_and_unsupported_agents() {
        let dir = test_dir("models-validation");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // A host is required: the runtime alone is not a target.
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"agent": "codex"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert_eq!(event["message"], "runtimes.models needs a host");

        // `claude`, `gemini` and custom definitions have no listing command and
        // are refused before the local switch or the host rules are consulted:
        // even the switched-off local host answers `validation`, not `not_found`.
        for (agent, needle) in [
            ("claude", "`claude` does not support"),
            ("gemini", "`gemini` does not support"),
            ("custom", "`custom` does not support"),
        ] {
            let id = client
                .send(
                    protocol::METHOD_RUNTIMES_MODELS,
                    serde_json::json!({"host": "local", "agent": agent}),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], protocol::CODE_VALIDATION, "{agent}: {event}");
            let message = event["message"].as_str().unwrap_or_default();
            assert!(message.contains(needle), "{agent}: {message}");
            assert!(message.contains("supported:"), "{agent}: {message}");
        }

        // An unknown word is refused with fixed text that never echoes it, and
        // a saved host is not resolved for an unsupported runtime either.
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "conn-missing", "agent": "codex; rm -rf /"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert_eq!(
            event["message"],
            "agent must be one of codex, pi, cursor-agent or qoderclicn"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtimes_models_local_obeys_the_switch_and_host_rules_first() {
        let dir = test_dir("models-local-gates");
        let state = test_state(&dir);
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        // Switched off: the synthetic host does not exist for a model list.
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "local", "agent": "codex"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("local host"),
            "{event}"
        );

        enable_local_host(&state);
        // A read-only policy that hides `local` by id: the host rule decides
        // first (not the mode), nothing runs, and the audit row records the
        // fixed command's digest, not its text.
        write_policy(
            &dir,
            r#"{"mode": "read-only", "localMode": "read-only", "hosts": {"deny": ["local"]}, "audit": true}"#,
        );
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "local", "agent": "codex"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("hosts.deny"),
            "{event}"
        );
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["phase"], "request");
        assert_eq!(entry["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entry["host"], "local");
        assert_eq!(entry["agent"], "codex");
        assert_eq!(entry["commandLen"], "codex debug models".len());
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest("codex debug models")
        );
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(
            !text.contains("codex debug models"),
            "the audit trail records the digest, never the command text: {text}"
        );
        assert!(
            approvals::Queue::new(&dir)
                .list()
                .expect("queue readable")
                .is_empty(),
            "a model list must never be parked for approval"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtimes_models_is_a_read_not_a_write_on_the_local_host() {
        let dir = test_dir("models-local-read");
        let state = test_state(&dir);
        enable_local_host(&state);
        // Both modes are read-only: a model list is a read, so it passes the
        // gates instead of being refused as a write or parked in `ask`.
        write_policy(
            &dir,
            r#"{"mode": "read-only", "localMode": "read-only", "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "local", "agent": "codex"}),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        match event["event"].as_str() {
            Some("result") => {
                // With a real codex on PATH the answer has the documented shape.
                assert_eq!(event["data"]["hostId"], "local", "{event}");
                assert_eq!(event["data"]["agent"], "codex", "{event}");
                assert!(event["data"]["models"].is_array(), "{event}");
            }
            Some("error") => {
                // No codex on this machine is fine: what matters is that the
                // gates let the call through to the fixed command.
                assert_ne!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
                assert_ne!(event["code"], "read_only", "{event}");
                assert_ne!(event["message"], "Approval required; a human must approve this request in the app's Approvals panel");
            }
            other => panic!("unexpected event {other:?}: {event}"),
        }
        let allowed = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(allowed["reason"], policy::REASON_ALLOWED);
        assert_eq!(allowed["host"], "local");
        assert_eq!(allowed["agent"], "codex");
        assert_eq!(allowed["commandLen"], "codex debug models".len());
        assert_eq!(
            allowed["commandSha256"],
            policy::command_digest("codex debug models")
        );
        let completion = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(completion["host"], "local");
        assert_eq!(completion["agent"], "codex");
        assert!(
            completion["reason"] == "listed"
                || completion["reason"] == protocol::CODE_AGENT_NOT_INSTALLED
                || completion["reason"] == protocol::CODE_INTERNAL
                || completion["reason"] == protocol::CODE_TIMEOUT,
            "{completion}"
        );
        assert!(
            approvals::Queue::new(&dir)
                .list()
                .expect("queue readable")
                .is_empty(),
            "a model list must never be parked for approval"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtimes_models_remote_hosts_follow_the_host_rules_before_any_dial() {
        let dir = test_dir("models-remote-gates");
        let state = test_state(&dir);
        save_host(&state, "conn-hidden", "Hidden", "127.0.0.1", 1);
        write_policy(
            &dir,
            r#"{"mode": "read-only", "hosts": {"deny": ["Hidden"]}, "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "Hidden", "agent": "pi"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        let entry = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS && entry["decision"] == "deny"
        })
        .await;
        assert_eq!(entry["phase"], "request");
        assert_eq!(entry["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entry["host"], "conn-hidden");
        assert_eq!(entry["agent"], "pi");
        assert_eq!(entry["commandLen"], "pi --list-models".len());
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest("pi --list-models")
        );
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("pi --list-models"), "{text}");

        // With the host allowed the read-only mode lets the call through: the
        // next failure is the unreachable fixture host, not the policy, and
        // the request row is an allow.
        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);
        let id = client
            .send(
                protocol::METHOD_RUNTIMES_MODELS,
                serde_json::json!({"host": "Hidden", "agent": "pi"}),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_ne!(event["code"], policy::CODE_POLICY_DENIED, "{event}");
        assert_ne!(event["code"], "read_only", "{event}");
        let allowed = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS
                && entry["phase"] == "request"
                && entry["decision"] == "allow"
        })
        .await;
        assert_eq!(allowed["reason"], policy::REASON_ALLOWED);
        assert_eq!(allowed["host"], "conn-hidden");
        assert_eq!(allowed["agent"], "pi");
        let completion = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_RUNTIMES_MODELS && entry["phase"] == "completion"
        })
        .await;
        assert_eq!(completion["host"], "conn-hidden");
        assert!(
            approvals::Queue::new(&dir)
                .list()
                .expect("queue readable")
                .is_empty(),
            "a model list must never be parked for approval"
        );

        drop(client);
        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    // -------------------------------------- shared runtime gates (bridge + Tauri)
    //
    // These call the checked helpers directly, the same functions the bridge
    // handlers and the Tauri commands use, so the gates, the audit trail and
    // the resolved host id are covered without constructing a Tauri State.

    /// Restores `PATH` when dropped so one test's fake CLI never leaks.
    struct PathGuard {
        original: Option<std::ffi::OsString>,
    }

    impl PathGuard {
        fn prepend(dir: &Path) -> Self {
            let original = std::env::var_os("PATH");
            let mut parts = vec![dir.to_path_buf()];
            if let Some(existing) = &original {
                parts.extend(std::env::split_paths(existing));
            }
            let joined = std::env::join_paths(parts).expect("PATH entries must join");
            std::env::set_var("PATH", joined);
            Self { original }
        }
    }

    impl Drop for PathGuard {
        fn drop(&mut self) {
            match &self.original {
                Some(value) => std::env::set_var("PATH", value),
                None => std::env::remove_var("PATH"),
            }
        }
    }

    const FAKE_LOCAL_MODELS: &str =
        r#"{"models":[{"slug":"local-gpt","display_name":"Local GPT","visibility":"list"}]}"#;

    /// A fake `codex` on `PATH`: writes `marker` when it runs, then prints the
    /// fixed catalog. That makes "no execution happened" checkable.
    fn install_fake_codex(dir: &Path, marker: &Path) -> PathBuf {
        #[cfg(windows)]
        {
            let shim = dir.join("codex.cmd");
            let script = format!(
                "@echo off\r\n> \"{}\" echo ran\r\necho {}\r\n",
                marker.display(),
                FAKE_LOCAL_MODELS
            );
            fs::write(&shim, script).expect("fake codex shim must be written");
            shim
        }
        #[cfg(not(windows))]
        {
            let shim = dir.join("codex");
            let script = format!(
                "#!/bin/sh\nprintf ran > '{}'\nprintf '%s\\n' '{}'\n",
                marker.display(),
                FAKE_LOCAL_MODELS
            );
            fs::write(&shim, script).expect("fake codex script must be written");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&shim, fs::Permissions::from_mode(0o755))
                    .expect("fake codex must be executable");
            }
            shim
        }
    }

    #[tokio::test]
    async fn runtime_models_local_checks_the_switch_host_rules_and_audits_listed() {
        let _env = env_guard();
        let dir = test_dir("models-checked-local");
        let state = test_state(&dir);
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).expect("fake bin dir");
        let marker = dir.join("ran.marker");
        install_fake_codex(&bin, &marker);
        let _path = PathGuard::prepend(&bin);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );

        // (b) `localHost` off: not_found, the fake CLI never ran and no
        // decision row is written.
        let error = runtime_models_checked(&state, &dir, "req-off", "local", "codex")
            .await
            .expect_err("the switched-off local host must refuse");
        assert_eq!(error.code, protocol::CODE_NOT_FOUND, "{error:?}");
        assert_eq!(error.message, LOCAL_HOST_UNAVAILABLE);
        assert!(!marker.exists(), "no process may start while localHost is off");
        assert!(audit_entries(&dir).is_empty(), "{:?}", audit_entries(&dir));

        enable_local_host(&state);

        // (a) hosts.deny refuses with policy_denied, writes the deny row with
        // the fixed command digest and never runs the fake CLI.
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "hosts": {"deny": ["local"]}, "audit": true}"#,
        );
        let error = runtime_models_checked(&state, &dir, "req-deny", "local", "codex")
            .await
            .expect_err("hosts.deny must refuse the local host");
        assert_eq!(error.code, policy::CODE_POLICY_DENIED, "{error:?}");
        assert!(error.message.contains("hosts.deny"), "{error:?}");
        assert!(!marker.exists(), "a denied request must not start a process");
        let entries = audit_entries(&dir);
        assert_eq!(entries.len(), 1, "{entries:?}");
        let entry = &entries[0];
        assert_eq!(entry["id"], "req-deny");
        assert_eq!(entry["method"], protocol::METHOD_RUNTIMES_MODELS);
        assert_eq!(entry["phase"], "request");
        assert_eq!(entry["decision"], "deny");
        assert_eq!(entry["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entry["host"], "local");
        assert_eq!(entry["agent"], "codex");
        assert_eq!(entry["commandLen"], "codex debug models".len());
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest("codex debug models")
        );
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("codex debug models"), "{text}");
        assert!(!text.contains("local-gpt"), "{text}");

        // (c) normal local list: read-only policy and mode allow the read; the
        // audit has the allow request row and the listed completion, never the
        // command text or the model output.
        write_policy(
            &dir,
            r#"{"mode": "read-only", "localMode": "read-only", "audit": true}"#,
        );
        let answer = runtime_models_checked(&state, &dir, "req-local", "local", "codex")
            .await
            .expect("the local read must succeed with the fake CLI");
        assert_eq!(answer.host_id, "local");
        assert_eq!(answer.agent, "codex");
        assert_eq!(
            answer
                .models
                .iter()
                .map(|model| (model.id.as_str(), model.label.as_str()))
                .collect::<Vec<_>>(),
            vec![("local-gpt", "Local GPT")]
        );
        assert!(marker.exists(), "the fake CLI must have run");
        let entries = audit_entries(&dir);
        let request = entries
            .iter()
            .find(|entry| entry["id"] == "req-local" && entry["phase"] == "request")
            .expect("an allow request row must be written");
        assert_eq!(request["decision"], "allow");
        assert_eq!(request["reason"], policy::REASON_ALLOWED);
        assert_eq!(request["host"], "local");
        assert_eq!(request["agent"], "codex");
        assert_eq!(
            request["commandSha256"],
            policy::command_digest("codex debug models")
        );
        let completion = entries
            .iter()
            .find(|entry| entry["id"] == "req-local" && entry["phase"] == "completion")
            .expect("a listed completion row must be written");
        assert_eq!(completion["decision"], "allow");
        assert_eq!(completion["reason"], "listed");
        assert_eq!(completion["host"], "local");
        assert_eq!(completion["agent"], "codex");
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("codex debug models"), "{text}");
        assert!(!text.contains("local-gpt"), "{text}");
        assert!(!text.contains("Local GPT"), "{text}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_models_remote_resolves_a_host_name_and_audits_listed() {
        let Some(fixture) = start_fixture() else {
            eprintln!("skipping checked remote model test: node fixture unavailable");
            return;
        };
        let dir = test_dir("models-checked-remote");
        let state = test_state(&dir);
        let key_path = dir.join("fixture_key");
        fs::write(&key_path, &fixture.private_key).expect("key must be written");
        commands::store(&state)
            .expect("store must exist")
            .save_connection(ConnectionInput {
                id: "conn-fixture".into(),
                name: "Fixture".into(),
                host: fixture.host.clone(),
                port: fixture.port,
                username: fixture.username.clone(),
                auth_type: "key".into(),
                private_key_path: key_path.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .expect("fixture profile must save");
        write_policy(&dir, r#"{"mode": "read-only", "audit": true}"#);

        // (d) looked up by the saved host name; answer and audit use the id.
        let answer = runtime_models_checked(&state, &dir, "req-remote", "Fixture", "codex")
            .await
            .expect("the fixture answers codex debug models");
        assert_eq!(answer.host_id, "conn-fixture");
        assert_eq!(answer.agent, "codex");
        assert_eq!(
            answer
                .models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["gpt-5", "gpt-5-mini"]
        );
        let entries = audit_entries(&dir);
        let request = entries
            .iter()
            .find(|entry| entry["id"] == "req-remote" && entry["phase"] == "request")
            .expect("an allow request row must be written");
        assert_eq!(request["decision"], "allow");
        assert_eq!(request["reason"], policy::REASON_ALLOWED);
        assert_eq!(request["host"], "conn-fixture");
        assert_eq!(request["agent"], "codex");
        assert_eq!(request["commandLen"], "codex debug models".len());
        assert_eq!(
            request["commandSha256"],
            policy::command_digest("codex debug models")
        );
        let completion = entries
            .iter()
            .find(|entry| entry["id"] == "req-remote" && entry["phase"] == "completion")
            .expect("a listed completion row must be written");
        assert_eq!(completion["decision"], "allow");
        assert_eq!(completion["reason"], "listed");
        assert_eq!(completion["host"], "conn-fixture");
        assert_eq!(completion["agent"], "codex");
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("codex debug models"), "{text}");
        assert!(!text.contains("gpt-5-mini"), "{text}");
        assert!(!text.contains("GPT-5 Mini"), "{text}");

        clear_fixture_hostkey(&fixture.host, fixture.port);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_probes_local_and_remote_share_the_same_gates_and_audit() {
        let dir = test_dir("probes-checked");
        let state = test_state(&dir);

        // (b) localHost off: the local probe refuses before starting anything.
        let error = runtime_probe_local_checked(&state, &dir, "probe-off")
            .await
            .expect_err("the switched-off local host must refuse");
        assert_eq!(error.code, protocol::CODE_NOT_FOUND, "{error:?}");
        assert_eq!(error.message, LOCAL_HOST_UNAVAILABLE);
        assert!(audit_entries(&dir).is_empty());

        enable_local_host(&state);

        // (a) hosts.deny applies to the local probe and writes the deny row.
        write_policy(
            &dir,
            r#"{"mode": "read-only", "localMode": "read-only", "hosts": {"deny": ["local"]}, "audit": true}"#,
        );
        let error = runtime_probe_local_checked(&state, &dir, "probe-deny")
            .await
            .expect_err("hosts.deny must refuse the local probe");
        assert_eq!(error.code, policy::CODE_POLICY_DENIED, "{error:?}");
        let entries = audit_entries(&dir);
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert_eq!(entries[0]["id"], "probe-deny");
        assert_eq!(entries[0]["method"], protocol::METHOD_RUNTIMES_LIST);
        assert_eq!(entries[0]["phase"], "request");
        assert_eq!(entries[0]["decision"], "deny");
        assert_eq!(entries[0]["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entries[0]["host"], "local");
        assert_eq!(
            entries[0]["commandSha256"],
            policy::command_digest(&runtime_registry::probe_local_audit_command())
        );
        let text = fs::read_to_string(dir.join(policy::AUDIT_DIR).join(policy::AUDIT_FILE))
            .expect("audit file must exist");
        assert!(!text.contains("for each of:"), "{text}");
        assert!(!text.contains("Get-Command"), "{text}");

        // (c) the allowed local probe: allow request row + probed completion.
        write_policy(
            &dir,
            r#"{"mode": "read-only", "localMode": "read-only", "audit": true}"#,
        );
        let probe = runtime_probe_local_checked(&state, &dir, "probe-local")
            .await
            .expect("the local probe must succeed on read-only");
        assert_eq!(probe.host_id, "local");
        let entries = audit_entries(&dir);
        let request = entries
            .iter()
            .find(|entry| entry["id"] == "probe-local" && entry["phase"] == "request")
            .expect("an allow request row must be written");
        assert_eq!(request["decision"], "allow");
        assert_eq!(request["reason"], policy::REASON_ALLOWED);
        assert_eq!(request["host"], "local");
        let completion = entries
            .iter()
            .find(|entry| entry["id"] == "probe-local" && entry["phase"] == "completion")
            .expect("a probed completion row must be written");
        assert_eq!(completion["decision"], "allow");
        assert_eq!(completion["reason"], "probed");
        assert_eq!(completion["host"], "local");

        // Remote probe: a saved host name is resolved to its id in the audit
        // row, and the host rule decides before any dial.
        save_host(&state, "conn-hidden", "Hidden", "127.0.0.1", 1);
        write_policy(
            &dir,
            r#"{"mode": "read-only", "hosts": {"deny": ["Hidden"]}, "audit": true}"#,
        );
        let error = runtime_probe_remote_checked(&state, &dir, "probe-remote-deny", "Hidden")
            .await
            .expect_err("hosts.deny must refuse the remote probe");
        assert_eq!(error.code, policy::CODE_POLICY_DENIED, "{error:?}");
        let entry = wait_for_audit(&dir, |entry| entry["id"] == "probe-remote-deny")
            .await;
        assert_eq!(entry["method"], protocol::METHOD_RUNTIMES_LIST);
        assert_eq!(entry["phase"], "request");
        assert_eq!(entry["decision"], "deny");
        assert_eq!(entry["reason"], policy::REASON_HOST_DENIED);
        assert_eq!(entry["host"], "conn-hidden");
        assert_eq!(
            entry["commandSha256"],
            policy::command_digest(&runtime_registry::probe_audit_command())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_checks_fail_closed_on_a_broken_policy_and_audit_it() {
        let dir = test_dir("runtime-broken-policy");
        let state = test_state(&dir);
        enable_local_host(&state);
        // Malformed JSON: no audit flag can be read, yet the deny row must be
        // written, exactly like the bridge's dispatch load failure.
        write_policy(&dir, "{ this is not a policy");

        let error = runtime_models_checked(&state, &dir, "req-broken", "local", "codex")
            .await
            .expect_err("a broken policy must fail closed");
        assert_eq!(error.code, policy::CODE_POLICY_ERROR, "{error:?}");
        assert!(error.message.contains("agent-policy.json"), "{error:?}");
        let row = wait_for_audit(&dir, |entry| entry["id"] == "req-broken").await;
        assert_eq!(row["method"], protocol::METHOD_RUNTIMES_MODELS);
        assert_eq!(row["phase"], "request");
        assert_eq!(row["decision"], "deny");
        assert_eq!(row["reason"], policy::REASON_POLICY_ERROR);
        assert_eq!(row["host"], "local");
        assert_eq!(row["agent"], "codex");
        assert_eq!(row["commandLen"], "codex debug models".len());

        let error = runtime_probe_local_checked(&state, &dir, "probe-broken")
            .await
            .expect_err("a broken policy must fail closed for probes too");
        assert_eq!(error.code, policy::CODE_POLICY_ERROR, "{error:?}");
        let row = wait_for_audit(&dir, |entry| entry["id"] == "probe-broken").await;
        assert_eq!(row["method"], protocol::METHOD_RUNTIMES_LIST);
        assert_eq!(row["phase"], "request");
        assert_eq!(row["decision"], "deny");
        assert_eq!(row["reason"], policy::REASON_POLICY_ERROR);
        assert_eq!(row["host"], "local");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_local_builtin_agent_is_not_refused_by_the_remote_shell_rule() {
        let params = AgentRunParams {
            host: "local".into(),
            agent: "claude".into(),
            prompt: "review the diff".into(),
            cwd: None,
            model: None,
            sandbox: None,
            custom_command: None,
            shell: Some("cmd".into()),
            timeout_sec: None,
            profile_id: None,
            delegates: Vec::new(),
        };
        // A saved host needs POSIX input redirection, so `cmd` is refused there.
        assert!(adapters::AgentRequest::parse(&params).is_err());
        // A local run starts an argv: no shell template, so no such rule.
        let parsed = params_for_validation(&params, true);
        let request = adapters::AgentRequest::parse(&parsed)
            .expect("a local built-in agent does not need a POSIX shell");
        assert_eq!(request.kind, adapters::AgentKind::Claude);
        // The caller's own value stays in the request: a local `custom` run does
        // go through the shell it named.
        assert_eq!(params.shell.as_deref(), Some("cmd"));
        // A saved host still sees its own shell.
        assert_eq!(
            params_for_validation(&params, false).shell.as_deref(),
            Some("cmd")
        );
    }

    #[test]
    fn consecutive_message_deltas_stay_on_one_transcript_line() {
        let mut display = TextDisplay::default();
        let mut out = String::new();
        // A pi/claude/cursor delta stream: the pieces are not lines.
        for delta in ["S", "RS-LO", "CAL-UI-FIX-", "OK"] {
            display.push(delta);
            display.flush(&mut out);
        }
        // The first batches reached the transcript without a newline each, so a
        // reader sees the answer the CLI wrote (P02-OBS-01).
        assert_eq!(out, "SRS-LOCAL-UI-FIX-OK");
        display.finish(&mut out);
        assert_eq!(out, "SRS-LOCAL-UI-FIX-OK\n");
    }

    #[test]
    fn a_tool_or_thinking_event_opens_its_own_line_after_a_message() {
        let mut display = TextDisplay::default();
        let mut out = String::new();
        display.push("the answer");
        display.flush(&mut out);
        // A different kind of event closes the half-written line first, so a
        // `[tool]`/`[thinking]` line never fuses with the text before it.
        display.boundary(&mut out);
        assert_eq!(out, "the answer\n");
        out.push_str(&event_display_line(&stream_events::StructuredEvent {
            seq: 2,
            at: 1,
            kind: stream_events::KIND_TOOL.to_string(),
            text: "ran ls".into(),
            data: None,
        }));
        // The next message keeps its inner spaces and starts on a fresh line.
        display.push("it is ");
        display.push("42");
        display.boundary(&mut out);
        out.push_str(&event_display_line(&stream_events::StructuredEvent {
            seq: 4,
            at: 1,
            kind: stream_events::KIND_REASONING.to_string(),
            text: "checking".into(),
            data: None,
        }));
        display.finish(&mut out);
        assert_eq!(
            out,
            "the answer\n[tool] ran ls\nit is 42\n[thinking] checking\n"
        );
    }

    #[test]
    fn a_finished_transcript_always_ends_with_a_newline() {
        let mut display = TextDisplay::default();
        let mut out = String::new();
        // Nothing streamed: no phantom line.
        display.finish(&mut out);
        assert_eq!(out, "");
        // A closed last line is not doubled.
        display.push("done\n");
        display.flush(&mut out);
        display.finish(&mut out);
        assert_eq!(out, "done\n");
        // An open last line is closed exactly once, across repeated finishes.
        display.push("more");
        display.flush(&mut out);
        display.finish(&mut out);
        display.finish(&mut out);
        assert_eq!(out, "done\nmore\n");
    }

    #[test]
    fn a_structured_answer_reads_as_a_transcript_while_events_stay_per_delta() {
        let dir = test_dir("display-publish");
        fs::create_dir_all(&dir).expect("task directory");
        let events_path = dir.join(stream_events::EVENTS_LOG);
        fs::write(&events_path, b"").expect("events file");
        let log_path = dir.join(tasks::OUTPUT_LOG);
        fs::write(&log_path, b"").expect("output file");
        let mut log = stream_events::EventLog::open(
            events_path.to_str().unwrap(),
            stream_events::EVENTS_LOG_BUDGET,
        )
        .expect("event log");
        let mut combined =
            LogFile::open(log_path.to_str().unwrap(), TASK_OUTPUT_BUDGET).expect("log file");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let structured = |seq: u64, kind: &str, text: &str| stream_events::StructuredEvent {
            seq,
            at: 1,
            kind: kind.to_string(),
            text: text.to_string(),
            data: None,
        };
        let mut display = TextDisplay::default();
        // Two batches of deltas, as a stream arrives chunk by chunk.
        publish_events(
            &[
                structured(1, stream_events::KIND_MESSAGE, "SRS-"),
                structured(2, stream_events::KIND_MESSAGE, "DELTA-"),
            ],
            &mut log,
            &mut display,
            &mut combined,
            &tx,
            "req-1",
        );
        publish_events(
            &[
                structured(3, stream_events::KIND_MESSAGE, "OK"),
                structured(4, stream_events::KIND_TOOL, "ran ls"),
            ],
            &mut log,
            &mut display,
            &mut combined,
            &tx,
            "req-1",
        );
        let mut tail = String::new();
        display.finish(&mut tail);
        write_display(&mut combined, &tx, "req-1", &tail);

        // The event file is untouched: one delta per line.
        let events = fs::read_to_string(&events_path).expect("events file");
        assert_eq!(events.lines().count(), 4, "{events}");
        // The transcript keeps the answer on one line, then the tool line.
        assert_eq!(
            fs::read_to_string(&log_path).expect("output file"),
            "SRS-DELTA-OK\n[tool] ran ls\n"
        );
        // The wire carried the merged text of the first batch, not one line per
        // delta.
        let event: Value =
            serde_json::from_slice(&rx.try_recv().expect("stdout event")).expect("envelope");
        assert_eq!(event["event"], "stdout");
        let data = base64::engine::general_purpose::STANDARD
            .decode(event["data"].as_str().expect("stdout data"))
            .expect("stdout must be base64");
        assert_eq!(String::from_utf8_lossy(&data), "SRS-DELTA-");
        let _ = fs::remove_dir_all(&dir);
    }

    // ------------------------------------ single-host serial delegation (P1)

    fn delegation_shell() -> &'static str {
        if cfg!(windows) {
            "cmd"
        } else {
            "posix"
        }
    }

    fn delegation_read_prompt_command() -> &'static str {
        if cfg!(windows) {
            "type \"%SRS_AGENT_PROMPT_FILE%\""
        } else {
            "cat \"$SRS_AGENT_PROMPT_FILE\""
        }
    }

    /// A shell command that keeps a local task alive for about `seconds`.
    fn delegation_sleep_command(seconds: u64) -> String {
        if cfg!(windows) {
            format!("ping -n {} 127.0.0.1 >nul", seconds + 1)
        } else {
            format!("sleep {seconds}")
        }
    }

    fn save_custom_profile(
        dir: &Path,
        name: &str,
        description: &str,
        command: &str,
        instructions: &str,
    ) -> profiles::AgentProfile {
        profiles::save(
            dir,
            profiles::ProfileInput {
                name: name.to_string(),
                description: Some(description.to_string()),
                agent: "custom".to_string(),
                shell: Some(delegation_shell().to_string()),
                custom_command: Some(command.to_string()),
                instructions: instructions.to_string(),
                ..Default::default()
            },
        )
        .expect("custom profile must save")
    }

    fn local_parent_draft(
        repository: &JsonTaskRepository,
        profile_id: Option<&str>,
        delegates: Option<Vec<String>>,
        depth: Option<u32>,
    ) -> protocol::TaskRecord {
        repository
            .create(TaskDraft {
                host_id: runtime_registry::LOCAL_HOST_ID.into(),
                host: runtime_registry::LOCAL_HOST_ID.into(),
                command: "leader".into(),
                profile_id: profile_id.map(str::to_string),
                delegates,
                delegation_depth: depth,
                ..TaskDraft::default()
            })
            .expect("leader record must be created")
    }

    #[tokio::test]
    async fn task_delegate_refuses_invalid_parents_members_and_depth() {
        let dir = test_dir("delegate-validation");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;

        let member = save_custom_profile(&dir, "Member", "member", "echo member-ok", "");
        let other = save_custom_profile(&dir, "Other", "other", "echo other-ok", "");
        let leader = save_custom_profile(&dir, "Leader", "leader", "echo leader-ok", "");
        let repository = JsonTaskRepository::new(dir.join(TASKS_DIR)).expect("repository");

        // 0) No caller token: a request cannot name its own identity.
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "parentTaskId": "task-does-not-exist",
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"]
                .as_str()
                .unwrap_or_default()
                .contains("SRS_TASK_TOKEN"),
            "{event}"
        );

        // 1) Unknown parent (the token names a task with no record).
        let unknown_token = handle.register_task_token_for_test("task-does-not-exist");
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": unknown_token,
                    "parentTaskId": "task-does-not-exist",
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");

        // Missing profileId / prompt / callerToken are validation errors.
        for params in [
            serde_json::json!({"callerToken": handle.task_token_for_test("task-does-not-exist"), "parentTaskId": "task-x", "profileId": " ", "prompt": "do it"}),
            serde_json::json!({"callerToken": handle.task_token_for_test("task-does-not-exist"), "parentTaskId": "task-x", "profileId": member.id, "prompt": "  "}),
            serde_json::json!({"callerToken": "  ", "parentTaskId": "task-x", "profileId": member.id, "prompt": "do it"}),
            serde_json::json!({"callerToken": "not-a-token-that-was-issued", "parentTaskId": "task-x", "profileId": member.id, "prompt": "do it"}),
        ] {
            let id = client
                .send(protocol::METHOD_TASK_DELEGATE, params, &token)
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        }

        // 2) Parent is not running any more.
        let finished = local_parent_draft(&repository, Some(&leader.id), Some(vec![member.id.clone()]), None);
        let mut finished_record = finished.clone();
        finished_record.status = "succeeded".into();
        finished_record.exit_code = Some(0);
        finished_record.finished_at = Some(tasks::now_millis());
        repository.save(&finished_record).expect("finish record");
        let finished_token = handle.register_task_token_for_test(&finished.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": finished_token,
                    "parentTaskId": finished.id,
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("not running"),
            "{event}"
        );
        let audit = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["decision"] == "deny"
                && entry["reason"] == policy::REASON_DELEGATION_PARENT_NOT_RUNNING
        })
        .await;
        assert_eq!(audit["task"], finished.id.as_str());

        // 3) Parent ran on a non-local host.
        let remote_parent = repository
            .create(TaskDraft {
                host_id: "conn-web".into(),
                host: "Web".into(),
                command: "leader".into(),
                profile_id: Some(leader.id.clone()),
                delegates: Some(vec![member.id.clone()]),
                ..TaskDraft::default()
            })
            .expect("remote leader record");
        let remote_token = handle.register_task_token_for_test(&remote_parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": remote_token,
                    "parentTaskId": remote_parent.id,
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("local host"),
            "{event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_NOT_LOCAL
        })
        .await;

        // 4) Member not listed on the parent.
        let parent = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec![other.id.clone()]),
            None,
        );
        let parent_token = handle.register_task_token_for_test(&parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": parent_token,
                    "parentTaskId": parent.id,
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("delegates list"),
            "{event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_MEMBER_DENIED
        })
        .await;

        // 5) Self-delegation is refused even when listed.
        let self_parent = local_parent_draft(
            &repository,
            Some(&member.id),
            Some(vec![member.id.clone()]),
            None,
        );
        let self_token = handle.register_task_token_for_test(&self_parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": self_token,
                    "parentTaskId": self_parent.id,
                    "profileId": member.id,
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("itself"),
            "{event}"
        );

        // 6) A listed member whose Profile is gone answers not_found.
        let missing_parent = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec!["ap-missing-member".into()]),
            None,
        );
        let missing_token = handle.register_task_token_for_test(&missing_parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": missing_token,
                    "parentTaskId": missing_parent.id,
                    "profileId": "ap-missing-member",
                    "prompt": "do it",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_NOT_FOUND, "{event}");

        // 7) Default depth 1: a depth-1 parent cannot delegate again.
        let depth_one = local_parent_draft(
            &repository,
            Some(&member.id),
            Some(vec![other.id.clone()]),
            Some(1),
        );
        let depth_one_token = handle.register_task_token_for_test(&depth_one.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": depth_one_token,
                    "parentTaskId": depth_one.id,
                    "profileId": other.id,
                    "prompt": "second level",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("Depth")
                && event["message"].as_str().unwrap_or_default().contains("maximum of 1"),
            "{event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_DEPTH
        })
        .await;

        // maxDelegationDepth 2 allows that second level, and the child's
        // inherited list drops the member itself (empty here -> omitted).
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "maxDelegationDepth": 2, "audit": true}"#,
        );
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": depth_one_token,
                    "parentTaskId": depth_one.id,
                    "profileId": other.id,
                    "prompt": "second level",
                }),
                &token,
            )
            .await;
        let event = client.next_for(&id).await;
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "succeeded", "{event}");
        let second_level_id = event["data"]["childTaskId"]
            .as_str()
            .expect("child id")
            .to_string();
        let second_level =
            tasks::read_task_record(&dir.join(TASKS_DIR), &second_level_id).expect("child record");
        assert_eq!(second_level.delegation_depth, Some(2));
        assert_eq!(second_level.root_task_id.as_deref(), Some(depth_one.id.as_str()));
        assert_eq!(second_level.delegates, None);
        assert_eq!(second_level.profile_id.as_deref(), Some(other.id.as_str()));

        // A depth-2 parent is past the hard cap of 2.
        let depth_two = local_parent_draft(
            &repository,
            Some(&other.id),
            Some(vec![member.id.clone()]),
            Some(2),
        );
        let depth_two_token = handle.register_task_token_for_test(&depth_two.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": depth_two_token,
                    "parentTaskId": depth_two.id,
                    "profileId": member.id,
                    "prompt": "third level",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("maximum of 2"),
            "{event}"
        );

        // 8) Serial delegation: a running child makes the next request busy.
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let busy_parent = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec![member.id.clone()]),
            None,
        );
        let busy_child = repository
            .create(TaskDraft {
                host_id: runtime_registry::LOCAL_HOST_ID.into(),
                host: runtime_registry::LOCAL_HOST_ID.into(),
                command: "running child".into(),
                parent_task_id: Some(busy_parent.id.clone()),
                root_task_id: Some(busy_parent.id.clone()),
                delegation_depth: Some(1),
                ..TaskDraft::default()
            })
            .expect("running child");
        let busy_token = handle.register_task_token_for_test(&busy_parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": busy_token,
                    "parentTaskId": busy_parent.id,
                    "profileId": member.id,
                    "prompt": "next",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("serial"),
            "{event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_BUSY
        })
        .await;
        // Let the child finish so only the count limit remains.
        let mut stored = tasks::read_task_record(&dir.join(TASKS_DIR), &busy_child.id).expect("child");
        stored.status = "succeeded".into();
        stored.exit_code = Some(0);
        stored.finished_at = Some(tasks::now_millis());
        repository.save(&stored).expect("finish child");

        // 9) Six children already exist (including terminal ones): the seventh
        // is refused.
        for index in 0..5 {
            let mut extra = repository
                .create(TaskDraft {
                    host_id: runtime_registry::LOCAL_HOST_ID.into(),
                    host: runtime_registry::LOCAL_HOST_ID.into(),
                    command: format!("child {index}"),
                    parent_task_id: Some(busy_parent.id.clone()),
                    root_task_id: Some(busy_parent.id.clone()),
                    delegation_depth: Some(1),
                    ..TaskDraft::default()
                })
                .expect("extra child");
            extra.status = "succeeded".into();
            extra.exit_code = Some(0);
            extra.finished_at = Some(tasks::now_millis());
            repository.save(&extra).expect("finish extra child");
        }
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": busy_token,
                    "parentTaskId": busy_parent.id,
                    "profileId": member.id,
                    "prompt": "too many",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("at most 6"),
            "{event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_LIMIT
        })
        .await;

        // 10) A leader dispatch with delegates is local-only and validates its
        // list before anything runs.
        let records_before =
            tasks::list_task_records(&dir.join(TASKS_DIR), 200).expect("records").len();
        let id = client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "conn-web",
                    "agent": "custom",
                    "prompt": "leader prompt",
                    "customCommand": "echo leader",
                    "delegates": [member.id],
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        assert!(
            event["message"].as_str().unwrap_or_default().contains("local host"),
            "{event}"
        );
        let bad_lists = [
            serde_json::json!([""]),
            serde_json::json!([member.id, member.id]),
            serde_json::json!([leader.id]),
            serde_json::json!(["ap-does-not-exist"]),
        ];
        let expected_codes = [
            protocol::CODE_VALIDATION,
            protocol::CODE_VALIDATION,
            protocol::CODE_VALIDATION,
            protocol::CODE_NOT_FOUND,
        ];
        for (delegates, code) in bad_lists.into_iter().zip(expected_codes) {
            let id = client
                .send(
                    protocol::METHOD_AGENT_RUN,
                    serde_json::json!({
                        "host": "local",
                        "agent": "",
                        "profileId": leader.id,
                        "prompt": "leader prompt",
                        "delegates": delegates,
                    }),
                    &token,
                )
                .await;
            let event = next_error(&mut client, &id).await;
            assert_eq!(event["code"], code, "{event}");
        }
        // None of those invalid dispatches wrote a task record.
        assert_eq!(
            tasks::list_task_records(&dir.join(TASKS_DIR), 200)
                .expect("records")
                .len(),
            records_before
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Two leaders run in the same bridge, so two caller tokens are live at
    /// once. The token issued to one task must not be usable to delegate under
    /// the other's id: otherwise a delegated member could borrow its parent's
    /// identity and privileges just by naming it in `parentTaskId`.
    #[tokio::test]
    async fn a_caller_token_cannot_delegate_for_another_task() {
        let dir = test_dir("delegate-token-binding");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let member = save_custom_profile(&dir, "Member", "member", "echo member-ok", "");
        let leader = save_custom_profile(&dir, "Leader", "leader", "echo leader-ok", "");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;
        let tasks_root = dir.join(TASKS_DIR);
        let repository = JsonTaskRepository::new(tasks_root.clone()).expect("repository");

        // A and B are both running leaders that both list the same member.
        let parent_a = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec![member.id.clone()]),
            None,
        );
        let parent_b = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec![member.id.clone()]),
            None,
        );
        let token_a = handle.register_task_token_for_test(&parent_a.id);
        let token_b = handle.register_task_token_for_test(&parent_b.id);
        assert_ne!(token_a, token_b, "each running task gets its own token");

        // B's live token asserting A's id: refused before any child exists.
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": token_b,
                    "parentTaskId": parent_a.id,
                    "profileId": member.id,
                    "prompt": "borrowed identity",
                }),
                &token,
            )
            .await;
        let event = next_error(&mut client, &id).await;
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("a task can only delegate for itself"),
            "{event}"
        );
        // The message names both the token's task and the requested one, so a
        // human can see which id the caller tried to borrow.
        assert!(message.contains(&parent_b.id), "{event}");
        assert!(message.contains(&parent_a.id), "{event}");
        assert!(
            tasks::list_child_task_records(&tasks_root, &parent_a.id)
                .expect("child scan")
                .is_empty(),
            "a borrowed token must not create a child under the id it names"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["decision"] == "deny"
                && entry["reason"] == policy::REASON_DELEGATION_MEMBER_DENIED
        })
        .await;

        // A's own token with A's own id still delegates, so the refusal above
        // is the identity check and not a broken fixture.
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": token_a,
                    "parentTaskId": parent_a.id,
                    "profileId": member.id,
                    "prompt": "own identity",
                }),
                &token,
            )
            .await;
        let event = tokio::time::timeout(Duration::from_secs(15), client.next_for(&id))
            .await
            .expect("the delegation must answer");
        assert_eq!(event["event"], "result", "{event}");
        assert_eq!(event["data"]["status"], "succeeded", "{event}");
        let children =
            tasks::list_child_task_records(&tasks_root, &parent_a.id).expect("child scan");
        assert_eq!(children.len(), 1, "{children:?}");
        assert_eq!(event["data"]["childTaskId"], children[0].id.as_str());
        assert_eq!(
            children[0].parent_task_id.as_deref(),
            Some(parent_a.id.as_str())
        );
        // The task whose token was borrowed stayed childless.
        assert!(
            tasks::list_child_task_records(&tasks_root, &parent_b.id)
                .expect("child scan")
                .is_empty()
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Two `task.delegate` requests for one leader are sent before either one
    /// answers. The reservation is what keeps them serial: exactly one starts a
    /// child, the other is refused as busy instead of racing past the serial
    /// check while no child record exists yet.
    #[tokio::test(flavor = "multi_thread")]
    async fn concurrent_delegate_requests_to_one_leader_are_serialized() {
        let dir = test_dir("delegate-concurrent");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let member = save_custom_profile(
            &dir,
            "SlowMember",
            "slow",
            &delegation_sleep_command(30),
            "",
        );
        let leader = save_custom_profile(
            &dir,
            "Leader",
            "leader",
            &delegation_sleep_command(30),
            "",
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let tasks_root = dir.join(TASKS_DIR);

        let mut parent_client = Client::connect(&handle).await;
        let parent_request = parent_client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "local",
                    "agent": "",
                    "profileId": leader.id,
                    "prompt": "delegate twice at once",
                    "delegates": [member.id],
                    "timeoutSec": 60,
                }),
                &token,
            )
            .await;
        let first = parent_client.next_for(&parent_request).await;
        assert_eq!(first["event"], "task", "{first}");
        let parent_id = first["task"]["id"].as_str().expect("parent id").to_string();
        let parent_token = handle
            .task_token_for_test(&parent_id)
            .expect("a local task gets a caller token");

        let mut first_client = Client::connect(&handle).await;
        let mut second_client = Client::connect(&handle).await;
        let params = serde_json::json!({
            "callerToken": parent_token,
            "parentTaskId": parent_id,
            "profileId": member.id,
            "prompt": "which one wins",
        });
        // Both go out before either answer is read: the second request is
        // already in flight when the first one holds the reservation.
        let first_request = first_client
            .send(protocol::METHOD_TASK_DELEGATE, params.clone(), &token)
            .await;
        let second_request = second_client
            .send(protocol::METHOD_TASK_DELEGATE, params, &token)
            .await;

        // Only one child record may ever exist for this leader, and it starts
        // running: the loser was refused, not queued behind the winner.
        let mut child_id = None;
        for _ in 0..300 {
            let children =
                tasks::list_child_task_records(&tasks_root, &parent_id).expect("child scan");
            assert!(
                children.len() <= 1,
                "two delegate requests must not start two children: {children:?}"
            );
            if let Some(child) = children.iter().find(|child| child.status == "running") {
                child_id = Some(child.id.clone());
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let child_id = child_id.expect("exactly one request must start a child");

        // Stopping the leader stops its child and releases both requests.
        let mut cancel_client = Client::connect(&handle).await;
        let cancel_request = cancel_client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": parent_id }),
                &token,
            )
            .await;
        let cancel_result = cancel_client.next_for(&cancel_request).await;
        assert_eq!(cancel_result["event"], "result", "{cancel_result}");
        assert_eq!(cancel_result["data"]["status"], "cancel_requested");
        let (_, exit, _) = run_task_to_end(&mut parent_client, &parent_request).await;
        assert_eq!(exit["cancelled"], true, "{exit}");

        let first_event = tokio::time::timeout(
            Duration::from_secs(20),
            first_client.next_for(&first_request),
        )
        .await
        .expect("the first delegate request must answer");
        let second_event = tokio::time::timeout(
            Duration::from_secs(20),
            second_client.next_for(&second_request),
        )
        .await
        .expect("the second delegate request must answer");

        let mut winners = 0;
        let mut refusals = 0;
        for event in [&first_event, &second_event] {
            match event["event"].as_str().unwrap_or_default() {
                "result" => {
                    winners += 1;
                    assert_eq!(event["data"]["childTaskId"], child_id, "{event}");
                    assert_eq!(event["data"]["status"], "cancelled", "{event}");
                }
                "error" => {
                    refusals += 1;
                    assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
                    assert!(
                        event["message"]
                            .as_str()
                            .unwrap_or_default()
                            .contains("serial"),
                        "{event}"
                    );
                }
                other => panic!("unexpected delegate answer `{other}`: {event}"),
            }
        }
        assert_eq!(
            (winners, refusals),
            (1, 1),
            "one request must win and one must be refused: {first_event} / {second_event}"
        );
        wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["reason"] == policy::REASON_DELEGATION_BUSY
        })
        .await;

        let children =
            tasks::list_child_task_records(&tasks_root, &parent_id).expect("child scan");
        assert_eq!(children.len(), 1, "{children:?}");
        assert_eq!(children[0].id, child_id);
        assert_eq!(children[0].status, "cancelled");

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// A delegated child may wait a long time in the approval queue. If its
    /// leader ends meanwhile, approving the request must not start an orphan:
    /// the post-approval re-check refuses it and no child record is written.
    #[tokio::test]
    async fn an_approved_child_of_a_finished_leader_is_not_started() {
        let dir = test_dir("delegate-approval-parent-gone");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "ask", "localMode": "ask", "approvalTimeoutSec": 30, "audit": true}"#,
        );
        let member = save_custom_profile(
            &dir,
            "Member",
            "member",
            &delegation_sleep_command(5),
            "",
        );
        let leader = save_custom_profile(&dir, "Leader", "leader", "echo leader-ok", "");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut client = Client::connect(&handle).await;
        let tasks_root = dir.join(TASKS_DIR);
        let repository = JsonTaskRepository::new(tasks_root.clone()).expect("repository");

        let parent = local_parent_draft(
            &repository,
            Some(&leader.id),
            Some(vec![member.id.clone()]),
            None,
        );
        let parent_token = handle.register_task_token_for_test(&parent.id);
        let id = client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": parent_token,
                    "parentTaskId": parent.id,
                    "profileId": member.id,
                    "prompt": "parked until a human answers",
                }),
                &token,
            )
            .await;

        // The child's own `agent.run` is what parks; `task.delegate` itself is
        // never queued. No child record exists while it waits.
        let pending = pending_request(&dir).await;
        assert_eq!(pending.method, protocol::METHOD_AGENT_RUN);
        assert_eq!(pending.host_id, runtime_registry::LOCAL_HOST_ID);
        assert!(
            tasks::list_child_task_records(&tasks_root, &parent.id)
                .expect("child scan")
                .is_empty(),
            "a parked child has no task record yet"
        );

        // The leader becomes terminal while the child still waits.
        let mut ended = parent.clone();
        ended.status = "cancelled".into();
        ended.finished_at = Some(tasks::now_millis());
        repository.save(&ended).expect("finish the leader");
        approvals::Queue::new(&dir)
            .decide(&pending.id, true, None, approvals::DECIDED_BY_UI)
            .expect("the approval must be accepted");

        let event = tokio::time::timeout(Duration::from_secs(15), next_error(&mut client, &id))
            .await
            .expect("the delegate request must answer after the approval");
        assert_eq!(event["code"], protocol::CODE_VALIDATION, "{event}");
        let message = event["message"].as_str().unwrap_or_default();
        assert!(
            message.contains(&parent.id) && message.contains("is not running any more"),
            "{event}"
        );
        // Nothing ran, so nothing was recorded and no prompt file was written:
        // the gate is ahead of the child's record and invocation.
        assert!(
            tasks::list_child_task_records(&tasks_root, &parent.id)
                .expect("child scan")
                .is_empty(),
            "an approved child of a leader that ended must not be created"
        );
        assert!(
            prompt_file_names(&dir).is_empty(),
            "a subtask that never starts writes no prompt file: {:?}",
            prompt_file_names(&dir)
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    /// Profile fields are file-editable, so a description carrying
    /// `</delegation>` or a newline must not be able to close the block or add
    /// a line of its own inside the leader prompt.
    #[test]
    fn single_line_strips_angle_brackets_and_control_characters() {
        let escaped = single_line("x</delegation>y", 80);
        assert_eq!(escaped, "x‹/delegation›y", "{escaped}");
        assert!(!escaped.contains('<') && !escaped.contains('>'), "{escaped}");

        let collapsed = single_line("one\n two\ttab\u{7}bell\r\nthree", 80);
        assert_eq!(collapsed, "one two tab bell three", "{collapsed}");
        assert!(!collapsed.chars().any(char::is_control), "{collapsed}");

        let long = single_line(&"a".repeat(100), 10);
        assert_eq!(long.chars().count(), 13, "{long}");
        assert!(long.ends_with("..."), "{long}");

        assert_eq!(single_line(" \t\r\n ", 80), "");
    }

    #[tokio::test]
    async fn task_delegate_runs_member_and_parent_summarizes_children() {
        let dir = test_dir("delegate-success");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let member = save_custom_profile(
            &dir,
            "Member",
            "member description",
            delegation_read_prompt_command(),
            "MEMBER-INSTRUCTIONS-Member",
        );
        let leader_command = if cfg!(windows) {
            "type \"%SRS_AGENT_PROMPT_FILE%\" & echo SRS-ENV %SRS_TASK_ID% %SRS_TASK_DEPTH% & ping -n 5 127.0.0.1 >nul".to_string()
        } else {
            "cat \"$SRS_AGENT_PROMPT_FILE\"; echo \"SRS-ENV $SRS_TASK_ID $SRS_TASK_DEPTH\"; sleep 3".to_string()
        };
        let leader = save_custom_profile(&dir, "Leader", "leader", &leader_command, "");
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut parent_client = Client::connect(&handle).await;

        let parent_request = parent_client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "local",
                    "agent": "",
                    "profileId": leader.id,
                    "prompt": "LEADER-PROMPT-TEXT",
                    "delegates": [member.id],
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let first = parent_client.next_for(&parent_request).await;
        assert_eq!(first["event"], "task", "{first}");
        assert_eq!(first["task"]["hostId"], "local");
        assert_eq!(first["task"]["profileId"], leader.id);
        assert_eq!(first["task"]["delegates"], serde_json::json!([member.id]));
        let parent_id = first["task"]["id"].as_str().expect("parent id").to_string();
        let parent_token = handle
            .task_token_for_test(&parent_id)
            .expect("a local task gets a caller token");

        let mut delegate_client = Client::connect(&handle).await;
        let delegate_request = delegate_client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": parent_token,
                    "parentTaskId": parent_id,
                    "profileId": member.id,
                    "prompt": "CHILD-PROMPT-MARKER-123",
                }),
                &token,
            )
            .await;
        let result = tokio::time::timeout(
            Duration::from_secs(15),
            delegate_client.next_for(&delegate_request),
        )
        .await
        .expect("the delegation must answer");
        assert_eq!(result["event"], "result", "{result}");
        assert_eq!(result["data"]["status"], "succeeded", "{result}");
        assert_eq!(result["data"]["exitCode"], 0, "{result}");
        assert_eq!(result["data"]["profileId"], member.id);
        assert_eq!(result["data"]["profileName"], "Member");
        let child_id = result["data"]["childTaskId"]
            .as_str()
            .expect("child task id")
            .to_string();
        assert_ne!(child_id, parent_id);

        let child = tasks::read_task_record(&dir.join(TASKS_DIR), &child_id).expect("child record");
        assert_eq!(child.parent_task_id.as_deref(), Some(parent_id.as_str()));
        assert_eq!(child.root_task_id.as_deref(), Some(parent_id.as_str()));
        assert_eq!(child.delegation_depth, Some(1));
        assert_eq!(child.delegates, None, "depth 1 has no delegation left");
        assert_eq!(child.profile_id.as_deref(), Some(member.id.as_str()));
        assert_eq!(child.profile_name.as_deref(), Some("Member"));
        assert_eq!(child.status, "succeeded");
        assert_eq!(child.exit_code, Some(0));
        let child_log = fs::read_to_string(&child.log_path).expect("child log");
        assert!(child_log.contains("CHILD-PROMPT-MARKER-123"), "{child_log}");
        assert!(
            child_log.contains("MEMBER-INSTRUCTIONS-Member"),
            "the member profile instructions must be merged into the child prompt: {child_log}"
        );

        // The parent finishes after the child; its stdout carries the
        // delegation block and its identity environment.
        let (parent_stdout, exit, _) = run_task_to_end(&mut parent_client, &parent_request).await;
        assert_eq!(exit["code"], 0, "{exit}");
        assert!(parent_stdout.contains("LEADER-PROMPT-TEXT"), "{parent_stdout}");
        assert!(parent_stdout.contains("<delegation>"), "{parent_stdout}");
        assert!(parent_stdout.contains(&member.id), "{parent_stdout}");
        assert!(parent_stdout.contains("task delegate --profile"), "{parent_stdout}");
        assert!(parent_stdout.contains(&parent_id), "SRS_TASK_ID: {parent_stdout}");
        assert!(parent_stdout.contains("SRS-ENV"), "{parent_stdout}");

        let parent = tasks::read_task_record(&dir.join(TASKS_DIR), &parent_id).expect("parent record");
        assert_eq!(parent.status, "succeeded");
        let summary = parent.child_summary.expect("parent must summarize its child");
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].id, child_id);
        assert_eq!(summary[0].profile_id.as_deref(), Some(member.id.as_str()));
        assert_eq!(summary[0].profile_name.as_deref(), Some("Member"));
        assert_eq!(summary[0].status, "succeeded");
        assert_eq!(summary[0].exit_code, Some(0));

        // A delegate success is audited as a completion naming the child.
        let completion = wait_for_audit(&dir, |entry| {
            entry["method"] == protocol::METHOD_TASK_DELEGATE
                && entry["phase"] == "completion"
                && entry["task"] == child_id.as_str()
        })
        .await;
        assert_eq!(completion["decision"], "allow");
        assert_eq!(completion["exitCode"], 0);

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_failed_member_does_not_fail_the_parent_and_reports_its_status() {
        let dir = test_dir("delegate-failed-member");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let member = save_custom_profile(&dir, "Failer", "fails", "exit 3", "");
        let leader = save_custom_profile(
            &dir,
            "Leader",
            "leader",
            &delegation_sleep_command(2),
            "",
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut parent_client = Client::connect(&handle).await;

        let parent_request = parent_client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "local",
                    "agent": "",
                    "profileId": leader.id,
                    "prompt": "delegate then finish",
                    "delegates": [member.id],
                    "timeoutSec": 30,
                }),
                &token,
            )
            .await;
        let first = parent_client.next_for(&parent_request).await;
        assert_eq!(first["event"], "task", "{first}");
        let parent_id = first["task"]["id"].as_str().expect("parent id").to_string();
        let parent_token = handle
            .task_token_for_test(&parent_id)
            .expect("a local task gets a caller token");

        let mut delegate_client = Client::connect(&handle).await;
        let delegate_request = delegate_client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": parent_token,
                    "parentTaskId": parent_id,
                    "profileId": member.id,
                    "prompt": "please fail",
                }),
                &token,
            )
            .await;
        let result = tokio::time::timeout(
            Duration::from_secs(15),
            delegate_client.next_for(&delegate_request),
        )
        .await
        .expect("the delegation must answer");
        assert_eq!(result["event"], "result", "{result}");
        assert_eq!(result["data"]["status"], "failed", "{result}");
        assert_eq!(result["data"]["exitCode"], 3, "{result}");

        let (_, exit, _) = run_task_to_end(&mut parent_client, &parent_request).await;
        assert_eq!(exit["code"], 0, "the parent's own command succeeded: {exit}");
        let parent = tasks::read_task_record(&dir.join(TASKS_DIR), &parent_id).expect("parent record");
        assert_eq!(parent.status, "succeeded");
        let summary = parent.child_summary.expect("child summary");
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].status, "failed");
        assert_eq!(summary[0].exit_code, Some(3));

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancelling_a_parent_cancels_its_running_delegated_child() {
        let dir = test_dir("delegate-cancel");
        let state = test_state(&dir);
        enable_local_host(&state);
        write_policy(
            &dir,
            r#"{"mode": "allow", "localMode": "allow", "audit": true}"#,
        );
        let member = save_custom_profile(
            &dir,
            "SlowMember",
            "slow",
            &delegation_sleep_command(30),
            "",
        );
        let leader = save_custom_profile(
            &dir,
            "Leader",
            "leader",
            &delegation_sleep_command(30),
            "",
        );
        let handle = start(Arc::clone(&state), &dir).expect("agent must start");
        let token = handle.token().to_string();
        let mut parent_client = Client::connect(&handle).await;

        let parent_request = parent_client
            .send(
                protocol::METHOD_AGENT_RUN,
                serde_json::json!({
                    "host": "local",
                    "agent": "",
                    "profileId": leader.id,
                    "prompt": "stay alive while delegating",
                    "delegates": [member.id],
                    "timeoutSec": 60,
                }),
                &token,
            )
            .await;
        let first = parent_client.next_for(&parent_request).await;
        assert_eq!(first["event"], "task", "{first}");
        let parent_id = first["task"]["id"].as_str().expect("parent id").to_string();
        let parent_token = handle
            .task_token_for_test(&parent_id)
            .expect("a local task gets a caller token");

        let mut delegate_client = Client::connect(&handle).await;
        let delegate_request = delegate_client
            .send(
                protocol::METHOD_TASK_DELEGATE,
                serde_json::json!({
                    "callerToken": parent_token,
                    "parentTaskId": parent_id,
                    "profileId": member.id,
                    "prompt": "sleep in the child",
                }),
                &token,
            )
            .await;
        // Wait until the child has a running record (registered in the cancel
        // registry). Poll the task store directly so the delegate stream stays
        // untouched for its final Result.
        let tasks_root = dir.join(TASKS_DIR);
        let mut child_id = None;
        for _ in 0..200 {
            let children =
                tasks::list_child_task_records(&tasks_root, &parent_id).expect("child scan");
            if let Some(child) = children.iter().find(|child| child.status == "running") {
                child_id = Some(child.id.clone());
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let child_id = child_id.expect("the delegated child must start");

        let mut cancel_client = Client::connect(&handle).await;
        let cancel_request = cancel_client
            .send(
                protocol::METHOD_TASK_CANCEL,
                serde_json::json!({ "id": parent_id }),
                &token,
            )
            .await;
        let cancel_result = cancel_client.next_for(&cancel_request).await;
        assert_eq!(cancel_result["event"], "result", "{cancel_result}");
        assert_eq!(cancel_result["data"]["status"], "cancel_requested");

        // Parent ends cancelled, the delegate call answers cancelled, and the
        // child record is cancelled too (no orphan keeps running).
        let (_, exit, _) = run_task_to_end(&mut parent_client, &parent_request).await;
        assert_eq!(exit["cancelled"], true, "{exit}");
        let delegate_result = tokio::time::timeout(
            Duration::from_secs(20),
            delegate_client.next_for(&delegate_request),
        )
        .await
        .expect("the delegated child must end");
        assert_eq!(delegate_result["event"], "result", "{delegate_result}");
        assert_eq!(delegate_result["data"]["childTaskId"], child_id);
        assert_eq!(delegate_result["data"]["status"], "cancelled", "{delegate_result}");
        assert!(delegate_result["data"]["exitCode"].is_null(), "{delegate_result}");

        let parent = tasks::read_task_record(&tasks_root, &parent_id).expect("parent record");
        assert_eq!(parent.status, "cancelled");
        let summary = parent.child_summary.expect("parent child summary");
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].id, child_id);
        // A child the parent itself cancelled is summarized as cancelled, not
        // as the stale `running` it had when the cancel was signalled.
        assert_eq!(summary[0].status, "cancelled", "{summary:?}");
        assert_eq!(summary[0].exit_code, None, "{summary:?}");
        let child = tasks::read_task_record(&tasks_root, &child_id).expect("child record");
        assert_eq!(child.status, "cancelled");
        assert!(
            tasks::list_child_task_records(&tasks_root, &parent_id)
                .expect("children")
                .iter()
                .all(|child| child.status != "running"),
            "no delegated child may outlive a cancelled parent"
        );

        handle.stop();
        let _ = fs::remove_dir_all(&dir);
    }
}
