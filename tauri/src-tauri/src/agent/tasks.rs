//! Task records and their log files (M0).
//!
//! The repository is a trait so the storage engine can be replaced later (the
//! long-term direction is SQLite beside `srsd`) without touching the IPC layer
//! or the CLI. The shipped implementation keeps one directory per task below
//! `<data dir>/tasks`:
//!
//! ```text
//! tasks/<task-id>/meta.json   task record (the same shape the protocol sends)
//! tasks/<task-id>/stdout.log
//! tasks/<task-id>/stderr.log
//! tasks/<task-id>/output.log  stdout+stderr in arrival order
//! ```
//!
//! One directory per task keeps writes independent: a running task never holds
//! a lock a `task status` reader needs, and a corrupt record only loses that one
//! task.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::agent::protocol::{self, DelegatedChild, TaskRecord};

static NEXT_TASK: AtomicU64 = AtomicU64::new(1);

const META_FILE: &str = "meta.json";
pub const STDOUT_LOG: &str = "stdout.log";
pub const STDERR_LOG: &str = "stderr.log";
pub const OUTPUT_LOG: &str = "output.log";

/// Upper bound for [`list_task_records`]. A caller asking for "everything"
/// still gets a bounded answer, so a large task directory cannot stall the UI.
pub const MAX_LIST_LIMIT: usize = 200;
/// `task.list` limit when the caller names none (M2-2a). The bridge picks the
/// default, not the client, so every front end (`srs`, `srs-mcp`) gets the same
/// window without sending a number of its own.
pub const TASK_LIST_DEFAULT_LIMIT: usize = 50;
/// Bounds for [`read_task_log`]: a tiny tail is useless for a log view and a
/// multi-megabyte tail would be shipped through IPC on every refresh.
pub const MIN_LOG_TAIL: usize = 4096;
pub const MAX_LOG_TAIL: usize = 1024 * 1024;

/// Everything the service layer knows before a command starts.
///
/// Besides what the command is, a draft carries the request parameters the task
/// was started with (M1b-7): they are persisted with the record so `task.retry`
/// can rebuild the same remote command without asking the caller again. The
/// agent prompt is not among them and never reaches a record.
#[derive(Debug, Clone, Default)]
pub struct TaskDraft {
    pub host_id: String,
    pub host: String,
    pub command: String,
    pub cwd: Option<String>,
    /// The adapter id (`pi`, `codex`, `claude`, `cursor-agent`, `qoderclicn`
    /// or `custom`) for an `agent.run` task, `None` for `task.run`.
    pub agent: Option<String>,
    /// `posix`/`cmd`/`powershell` that runs the `cwd` prefix.
    pub shell: Option<String>,
    /// `timeoutSec` as the caller sent it (`0` means no limit, `None` the
    /// bridge default).
    pub timeout_sec: Option<u64>,
    /// `agent.run` model.
    pub model: Option<String>,
    /// `agent.run` sandbox level.
    pub sandbox: Option<String>,
    /// `agent.run --agent custom` command (no prompt text).
    pub custom_command: Option<String>,
    /// Agent Profile the task was started from, and the revision/name it had
    /// then. Metadata only: the profile's instructions were merged into the
    /// prompt, and a prompt never reaches a record. `task.retry` does not copy
    /// them (an agent task is not retryable) and `task.run` has none.
    pub profile_id: Option<String>,
    pub profile_revision: Option<u64>,
    pub profile_name: Option<String>,
    /// Id of the task this one retries, for a `task.retry` record.
    pub retry_of: Option<String>,
    /// Run in a detached remote runner instead of this bridge's SSH stream
    /// (M2-2a). `task.run --detach` sets it (M2-2b1); `agent.run` and
    /// `task.retry` still leave it `false`, so the startup sweep, the record and
    /// `task.list` carry the distinction the detached runner adds.
    pub detached: bool,
    /// Which runtime owns a detached task; `None` is the SSH streaming runtime.
    pub runtime: Option<String>,
    /// Remote runner process id, once one is known.
    pub remote_pid: Option<u32>,
    /// Remote directory the runner owns.
    pub remote_dir: Option<String>,
    /// Last successful reconcile (Unix ms).
    pub last_checked_at: Option<u64>,
    /// Delegation tree coordinates and explicit member list (single-host
    /// serial delegation). Filled internally by the bridge, never from the wire
    /// draft directly; `task.run`/`agent.run` leave them `None`.
    pub parent_task_id: Option<String>,
    pub root_task_id: Option<String>,
    pub delegation_depth: Option<u32>,
    pub delegates: Option<Vec<String>>,
    pub child_summary: Option<Vec<DelegatedChild>>,
}

/// Persistence port. `JsonTaskRepository` is the M0 implementation; a future
/// SQLite repository implements the same three operations.
pub trait TaskRepository: Send + Sync {
    /// Reserve an id, create the log files and persist the initial (`running`)
    /// record.
    fn create(&self, draft: TaskDraft) -> Result<TaskRecord, String>;
    /// Persist a finished record (status, exit code, timestamps).
    fn save(&self, record: &TaskRecord) -> Result<(), String>;
    /// Read one record; an unknown id is an error, not an empty result.
    fn get(&self, id: &str) -> Result<TaskRecord, String>;
}

pub struct JsonTaskRepository {
    root: PathBuf,
}

impl JsonTaskRepository {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, String> {
        let root = root.into();
        fs::create_dir_all(&root).map_err(|error| {
            format!(
                "Could not create task directory {}: {error}",
                root.display()
            )
        })?;
        let repository = Self { root };
        repository.close_interrupted_tasks();
        Ok(repository)
    }

    /// A record still marked `running` at startup belongs to a process that is
    /// gone; nothing can finish it any more. Closing it out keeps `task status`
    /// from reporting a job that will never complete (the M0 equivalent of a
    /// recoverable job journal). Only `running` is rewritten: `succeeded`,
    /// `failed`, `timeout`, `error`, `cancelled` and `interrupted` are final,
    /// so a task the user stopped is never turned back into an interruption.
    ///
    /// A detached record is skipped (M2-2a): its work runs in a remote runner,
    /// not in this process, so a restarted bridge knows nothing about whether it
    /// is still alive. Closing it out here would turn a still-running remote job
    /// into a permanent `interrupted`; it stays `running` until an explicit
    /// reconcile reads the remote side. Every pre-M2-2a record is
    /// `detached: false`, so the sweep behaves exactly as before for them.
    fn close_interrupted_tasks(&self) {
        let Ok(entries) = fs::read_dir(&self.root) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path().join(META_FILE);
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(mut record) = serde_json::from_slice::<TaskRecord>(&bytes) else {
                continue;
            };
            if record.status != "running" || record.detached {
                continue;
            }
            record.status = "interrupted".into();
            record.exit_code = None;
            record.finished_at = Some(now_millis());
            if record.error.is_none() {
                record.error = Some(
                    "The app stopped before this task finished; no result was recorded".into(),
                );
            }
            // Best effort: a record that cannot be rewritten stays as it is, and
            // the next start tries again.
            let _ = write_record(&path, &record);
        }
    }

    fn task_dir(&self, id: &str) -> Result<PathBuf, String> {
        validate_task_id(id)?;
        Ok(self.root.join(id))
    }
}

impl TaskRepository for JsonTaskRepository {
    fn create(&self, draft: TaskDraft) -> Result<TaskRecord, String> {
        let id = new_task_id();
        let dir = self.task_dir(&id)?;
        fs::create_dir_all(&dir)
            .map_err(|error| format!("Could not create task directory: {error}"))?;
        let stdout_path = dir.join(STDOUT_LOG);
        let stderr_path = dir.join(STDERR_LOG);
        let log_path = dir.join(OUTPUT_LOG);
        let events_path = dir.join(super::stream_events::EVENTS_LOG);
        for path in [&stdout_path, &stderr_path, &log_path, &events_path] {
            fs::File::create(path)
                .map_err(|error| format!("Could not create {}: {error}", path.display()))?;
        }
        let record = TaskRecord {
            id,
            host_id: draft.host_id,
            host: draft.host,
            command: draft.command,
            cwd: draft.cwd,
            agent: draft.agent,
            shell: draft.shell,
            timeout_sec: draft.timeout_sec,
            model: draft.model,
            sandbox: draft.sandbox,
            custom_command: draft.custom_command,
            profile_id: draft.profile_id,
            profile_revision: draft.profile_revision,
            profile_name: draft.profile_name,
            retry_of: draft.retry_of,
            detached: draft.detached,
            runtime: draft.runtime,
            remote_pid: draft.remote_pid,
            remote_dir: draft.remote_dir,
            last_checked_at: draft.last_checked_at,
            parent_task_id: draft.parent_task_id,
            root_task_id: draft.root_task_id,
            delegation_depth: draft.delegation_depth,
            delegates: draft.delegates,
            child_summary: draft.child_summary,
            status: "running".into(),
            exit_code: None,
            signal: None,
            started_at: now_millis(),
            finished_at: None,
            stdout_path: path_text(&stdout_path),
            stderr_path: path_text(&stderr_path),
            log_path: path_text(&log_path),
            error: None,
        };
        write_record(&dir.join(META_FILE), &record)?;
        Ok(record)
    }

    fn save(&self, record: &TaskRecord) -> Result<(), String> {
        let dir = self.task_dir(&record.id)?;
        write_record(&dir.join(META_FILE), record)
    }

    fn get(&self, id: &str) -> Result<TaskRecord, String> {
        let path = self.task_dir(id)?.join(META_FILE);
        let bytes = fs::read(&path).map_err(|error| format!("Task not found: {id} ({error})"))?;
        serde_json::from_slice(&bytes)
            .map_err(|error| format!("Task record {} is not readable: {error}", path.display()))
    }
}

/// A task id becomes a directory name, so it may only contain characters that
/// cannot escape the task root or name a parent directory.
pub fn validate_task_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("Task id must be 1-128 characters".into());
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Task id may only contain letters, digits, '-', '_' and '.'".into());
    }
    if id.starts_with('.') || id.contains("..") {
        return Err("Task id must not be a relative path".into());
    }
    Ok(())
}

/// Read-only view of the task records below `root` (M1b-5b).
///
/// Deliberately not a [`JsonTaskRepository`]: the App process must never open
/// the repository, because `JsonTaskRepository::new` closes every `running`
/// record it finds (`close_interrupted_tasks`). In a release build `srsd` is
/// the only task writer, so the App would otherwise mark a task that is still
/// running under `srsd` as `interrupted`. This function only reads: no
/// directory is created and no record is rewritten.
///
/// Entries that cannot be read or parsed are skipped instead of failing the
/// list: one half-written or corrupt record must not hide the other tasks.
/// Newest first (`started_at` descending, ties broken by id descending), capped
/// at `limit` (clamped to `1..=`[`MAX_LIST_LIMIT`]). A missing `root` is an
/// empty list, not an error: a fresh install has no tasks yet.
pub fn list_task_records(root: &Path, limit: usize) -> Result<Vec<TaskRecord>, String> {
    list_task_records_where(root, limit, |_| true)
}

/// The records the Agents page watches: `agent.run` tasks plus detached
/// `task.run` tasks (M2-2c). A detached run is an ordinary command, but it is
/// the only place its state and log can be inspected, so it belongs beside the
/// agent tasks; an attached plain `task.run` stays out of this view.
///
/// The predicate runs *before* the sort and the cap, so ordinary attached
/// `task.run` records cannot push a watched task out of the window no matter how
/// many newer ordinary tasks the host has run. A caller gets at most `limit`
/// (clamped to `1..=`[`MAX_LIST_LIMIT`]) records, newest first.
pub fn list_agent_task_records(root: &Path, limit: usize) -> Result<Vec<TaskRecord>, String> {
    list_task_records_where(root, limit, |record| record.agent.is_some() || record.detached)
}

/// Filtered, policy-aware read-only view behind `task.list` (M2-2a).
///
/// `host` matches the record's saved `host_id` or its `host` text verbatim; no
/// profile is resolved and no connection is opened, so a host whose profile was
/// edited or deleted still matches its record. `status` matches exactly.
/// `None` (or blank) means "no filter".
///
/// `accept` is the caller's allow predicate, used for the host rules of
/// `agent-policy.json`: the module deliberately knows nothing about
/// [`super::policy::Policy`], so the bridge passes `check_task_host` in. It
/// applies on top of the filters and, like them, runs *before* the sort and the
/// cap: a record the policy refuses never consumes a slot of `limit`, so a
/// denied host that pushed newer records down the window cannot hide an allowed
/// one.
///
/// Callers validate `limit` and `status` first (see [`validate_list_limit`] and
/// [`validate_list_status`]) so a typo is a `validation` error instead of an
/// empty list.
pub fn list_task_records_filtered(
    root: &Path,
    limit: usize,
    host: Option<&str>,
    status: Option<&str>,
    accept: impl Fn(&TaskRecord) -> bool,
) -> Result<Vec<TaskRecord>, String> {
    let host = host.map(str::trim).filter(|host| !host.is_empty());
    let status = status.map(str::trim).filter(|status| !status.is_empty());
    list_task_records_where(root, limit, |record| {
        host.is_none_or(|host| record.host_id == host || record.host == host)
            && status.is_none_or(|status| record.status == status)
            && accept(record)
    })
}

/// Validate a `task.list` limit: `1..=`[`MAX_LIST_LIMIT`]. Out of range is a
/// `validation` error rather than a silent clamp, because a caller that asked
/// for 500 records and got 200 would read a truncated window as the whole list.
pub fn validate_list_limit(limit: u64) -> Result<usize, String> {
    let limit = usize::try_from(limit).unwrap_or(usize::MAX);
    if limit == 0 || limit > MAX_LIST_LIMIT {
        return Err(format!(
            "limit must be between 1 and {MAX_LIST_LIMIT}, got {limit}"
        ));
    }
    Ok(limit)
}

/// Validate a `task.list` status against the record vocabulary. An unknown word
/// is a `validation` error so a typo cannot read as "no tasks match".
pub fn validate_list_status(status: &str) -> Result<(), String> {
    if protocol::is_known_task_status(status) {
        return Ok(());
    }
    Err(format!(
        "unknown task status `{status}`; expected one of {}",
        protocol::TASK_STATUSES.join(", ")
    ))
}

/// Shared read-only scan behind [`list_task_records`] and
/// [`list_agent_task_records`]. `limit` bounds the response, not the I/O: every
/// task directory's `meta.json` is still read (there is no index or cache), so
/// callers run this on a blocking thread. Records the predicate rejects are
/// dropped before the sort and the truncation.
fn list_task_records_where(
    root: &Path,
    limit: usize,
    predicate: impl Fn(&TaskRecord) -> bool,
) -> Result<Vec<TaskRecord>, String> {
    let limit = limit.clamp(1, MAX_LIST_LIMIT);
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "Could not read the task directory {}: {error}",
                root.display()
            ))
        }
    };
    let mut records = Vec::new();
    for entry in entries.flatten() {
        // Only task directories hold a record; a stray `meta.json.tmp` (or any
        // other file) at the root has no `meta.json` below it and is skipped.
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path().join(META_FILE)) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<TaskRecord>(&bytes) else {
            continue;
        };
        if !predicate(&record) {
            continue;
        }
        records.push(record);
    }
    // Newest first; the id breaks ties so two tasks started in the same
    // millisecond keep a stable order across refreshes.
    records.sort_by(|a, b| {
        b.started_at
            .cmp(&a.started_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    records.truncate(limit);
    Ok(records)
}

/// Delegated children of one task, oldest first. Read-only like the other list
/// helpers: broken records are skipped and a missing root is an empty list.
/// No limit is applied here because a parent's summary and the serial/count
/// guards must see every child.
pub fn list_child_task_records(root: &Path, parent_id: &str) -> Result<Vec<TaskRecord>, String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "Could not read the task directory {}: {error}",
                root.display()
            ))
        }
    };
    let mut records = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path().join(META_FILE)) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<TaskRecord>(&bytes) else {
            continue;
        };
        if record.parent_task_id.as_deref() == Some(parent_id) {
            records.push(record);
        }
    }
    records.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
    Ok(records)
}

/// Every descendant of `task_id` reachable through `parent_task_id` links,
/// depth-first, unsorted (callers only cancel or filter them). Read-only; a
/// missing or unreadable directory yields an empty list.
pub fn list_descendant_task_records(
    root: &Path,
    task_id: &str,
) -> Result<Vec<TaskRecord>, String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "Could not read the task directory {}: {error}",
                root.display()
            ))
        }
    };
    let mut all = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path().join(META_FILE)) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<TaskRecord>(&bytes) else {
            continue;
        };
        if record.parent_task_id.is_some() {
            all.push(record);
        }
    }
    let mut found = Vec::new();
    let mut frontier = vec![task_id.to_string()];
    while let Some(current) = frontier.pop() {
        for record in &all {
            if record.parent_task_id.as_deref() == Some(current.as_str())
                && !found.iter().any(|existing: &TaskRecord| existing.id == record.id)
            {
                found.push(record.clone());
                frontier.push(record.id.clone());
            }
        }
    }
    Ok(found)
}

/// Read the tail of one task's `output.log` (M1b-5b).
///
/// `max_bytes` is clamped to `MIN_LOG_TAIL..=MAX_LOG_TAIL`; the returned flag
/// says whether the file is longer than the returned text, so the UI can say
/// "showing the last N bytes" instead of pretending to show everything. A task
/// log can contain arbitrary remote bytes, so invalid UTF-8 is replaced rather
/// than refused. An unknown task is an error, not an empty log.
pub fn read_task_log(root: &Path, id: &str, max_bytes: usize) -> Result<(String, bool), String> {
    validate_task_id(id)?;
    let max_bytes = max_bytes.clamp(MIN_LOG_TAIL, MAX_LOG_TAIL);
    let path = root.join(id).join(OUTPUT_LOG);
    let mut file =
        fs::File::open(&path).map_err(|error| format!("Task log not found: {id} ({error})"))?;
    let length = file
        .metadata()
        .map_err(|error| format!("Could not read the task log {}: {error}", path.display()))?
        .len();
    let truncated = length > max_bytes as u64;
    let offset = if truncated {
        length - max_bytes as u64
    } else {
        0
    };
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("Could not read the task log {}: {error}", path.display()))?;
    let mut tail = Vec::new();
    file.take(max_bytes as u64)
        .read_to_end(&mut tail)
        .map_err(|error| format!("Could not read the task log {}: {error}", path.display()))?;
    Ok((String::from_utf8_lossy(&tail).into_owned(), truncated))
}

/// Read one task record without touching the task directory (M2-2c1).
///
/// Deliberately not [`JsonTaskRepository::get`]: opening the repository closes
/// every ordinary `running` record as `interrupted`, and the App only wants to
/// learn whether a record is detached before it decides where the log lives
/// (see [`list_task_records`] for the same reason). Nothing is created or
/// rewritten. An unknown id is the repository's own `Task not found` wording, so
/// the renderer sees one message for a missing task.
pub fn read_task_record(root: &Path, id: &str) -> Result<TaskRecord, String> {
    validate_task_id(id)?;
    let path = root.join(id).join(META_FILE);
    let bytes = fs::read(&path).map_err(|error| format!("Task not found: {id} ({error})"))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("Task record {} is not readable: {error}", path.display()))
}

/// What one local delete found: the record was removed, or there was none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteOutcome {
    /// `tasks/<id>/` was removed: the record, `stdout.log`, `stderr.log` and
    /// `output.log` are gone.
    Deleted,
    /// Nothing was stored under that id (already deleted, or never existed).
    /// The bridge answers `deleted: false`; this is not an error.
    AlreadyGone,
}

/// The result of [`delete_task_record`]. `host_id` is the record's own
/// `hostId` (when a record was read), so the bridge can write its audit line
/// without the caller having to read the record a second time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteReport {
    pub outcome: DeleteOutcome,
    pub host_id: Option<String>,
}

impl DeleteReport {
    /// The wire `deleted` flag.
    pub fn deleted(&self) -> bool {
        matches!(self.outcome, DeleteOutcome::Deleted)
    }
}

/// Why a local delete did not happen. Each variant maps to its own bridge code,
/// so a caller can tell "not a task id" from "still running" from "I/O failed".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeleteError {
    /// `validate_task_id` refused the id; the message is its own.
    InvalidId(String),
    /// The record is `running`. Cancelling first is the only path: deleting the
    /// record while the work may still be alive would hide a live remote task.
    Running(String),
    /// The record exists but cannot be read, or the directory cannot be
    /// removed.
    Failed(String),
}

impl DeleteError {
    /// Bridge error code for this refusal.
    pub fn code(&self) -> &'static str {
        match self {
            DeleteError::InvalidId(_) => protocol::CODE_INVALID_TASK_ID,
            DeleteError::Running(_) => protocol::CODE_TASK_NOT_DELETABLE,
            DeleteError::Failed(_) => protocol::CODE_INTERNAL,
        }
    }

    pub fn message(&self) -> String {
        match self {
            DeleteError::InvalidId(message) | DeleteError::Failed(message) => message.clone(),
            DeleteError::Running(id) => format!(
                "Task {id} is still running; cancel it before deleting the local record, because its work may still be alive on the remote host"
            ),
        }
    }
}

/// Delete one task's local directory (task center, local only).
///
/// Deliberately free of the repository: the App and `srsd` may both call it, and
/// opening [`JsonTaskRepository`] would close every `running` record as
/// `interrupted` on the way. This function only reads the one record, so an
/// unrelated task is never rewritten.
///
/// * An id that is not a task id is [`DeleteError::InvalidId`]; nothing is read.
/// * A missing record answers [`DeleteOutcome::AlreadyGone`] instead of an
///   error, so deleting twice is harmless.
/// * A `running` record is refused ([`DeleteError::Running`]); a terminal one
///   (`succeeded`/`failed`/`timeout`/`error`/`cancelled`/`interrupted`) is
///   removed with its three log files.
/// * Only `tasks/<id>/` is removed. A detached task's remote directory is left
///   to the retention policy: this never reaches a host.
pub fn delete_task_record(root: &Path, id: &str) -> Result<DeleteReport, DeleteError> {
    let id = id.trim();
    validate_task_id(id).map_err(DeleteError::InvalidId)?;
    let dir = root.join(id);
    let meta = dir.join(META_FILE);
    let bytes = match fs::read(&meta) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DeleteReport {
                outcome: DeleteOutcome::AlreadyGone,
                host_id: None,
            })
        }
        Err(error) => {
            return Err(DeleteError::Failed(format!(
                "Could not read task record {}: {error}",
                meta.display()
            )))
        }
    };
    let record: TaskRecord = serde_json::from_slice(&bytes).map_err(|error| {
        // A record that cannot be read is not known to be terminal, so it is
        // refused instead of destroyed: the reader can still inspect the file.
        DeleteError::Failed(format!(
            "Task record {} is not readable: {error}",
            meta.display()
        ))
    })?;
    if record.status == "running" {
        return Err(DeleteError::Running(id.to_string()));
    }
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(DeleteReport {
            outcome: DeleteOutcome::Deleted,
            host_id: Some(record.host_id),
        }),
        // Another viewer deleted it between the read and the removal: the end
        // state the caller asked for holds, so this is the idempotent answer.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(DeleteReport {
            outcome: DeleteOutcome::AlreadyGone,
            host_id: Some(record.host_id),
        }),
        Err(error) => Err(DeleteError::Failed(format!(
            "Could not delete the task directory {}: {error}",
            dir.display()
        ))),
    }
}

/// How many detached records one bridge start reconciles (M2-2c1). The sweep is
/// background work: it must not hold the bridge, dial an unbounded number of
/// hosts or turn a large task directory into a startup stall. A later start
/// sweeps what is left.
pub const STARTUP_RECONCILE_LIMIT: usize = 50;
/// True for the records a bridge start reconciles with their remote runner
/// (M2-2c1): work owned by a detached runner that was still `running` when the
/// last bridge stopped.
///
/// An ordinary `running` record is *not* one of them: the repository's startup
/// sweep closed those as `interrupted`, because their work ran inside the
/// process that died. A terminal record is not either: the remote side already
/// answered.
pub fn is_detached_running(record: &TaskRecord) -> bool {
    record.detached && record.status == "running"
}

/// The detached `running` records a bridge start reconciles, oldest first, at
/// most `limit` (clamped to `1..=`[`STARTUP_RECONCILE_LIMIT`]).
///
/// The predicate runs before the cap, so ordinary tasks never consume a slot.
/// Oldest first on purpose: the record that has waited longest for a reconcile
/// is the one most likely to be a ghost, and a cap must not starve it while
/// newer records keep arriving. Read-only, like the list functions above.
pub fn list_reconcilable_detached_records(
    root: &Path,
    limit: usize,
) -> Result<Vec<TaskRecord>, String> {
    let limit = limit.clamp(1, STARTUP_RECONCILE_LIMIT);
    let mut records = list_task_records_where(root, MAX_LIST_LIMIT, is_detached_running)?;
    records.reverse();
    records.truncate(limit);
    Ok(records)
}

/// Write through a temporary file and rename, so a reader never observes a
/// half-written record even if the process dies mid-save.
fn write_record(path: &Path, record: &TaskRecord) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(record)
        .map_err(|error| format!("Could not encode the task record: {error}"))?;
    let temp = path.with_extension("json.tmp");
    {
        let mut file = fs::File::create(&temp)
            .map_err(|error| format!("Could not write {}: {error}", temp.display()))?;
        file.write_all(&bytes)
            .map_err(|error| format!("Could not write {}: {error}", temp.display()))?;
        file.flush()
            .map_err(|error| format!("Could not flush {}: {error}", temp.display()))?;
    }
    fs::rename(&temp, path)
        .map_err(|error| format!("Could not replace task record {}: {error}", path.display()))
}

fn new_task_id() -> String {
    format!(
        "task-{}-{}",
        now_millis(),
        NEXT_TASK.fetch_add(1, Ordering::Relaxed)
    )
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "srs-tasks-test-{label}-{}-{}",
            std::process::id(),
            now_millis()
        ))
    }

    fn draft() -> TaskDraft {
        TaskDraft {
            host_id: "conn-1".into(),
            host: "web".into(),
            command: "echo ok".into(),
            cwd: None,
            agent: None,
            ..TaskDraft::default()
        }
    }

    /// Write one task directory by hand so the tests control `started_at` and
    /// the persisted shape instead of racing the clock.
    fn write_task(root: &Path, id: &str, started_at: u64, agent: Option<&str>) {
        write_task_full(root, id, started_at, "conn-1", "web", "succeeded", agent);
    }

    /// As [`write_task`], with the host and status chosen by the caller: the
    /// `task.list` filters match on both.
    #[allow(clippy::too_many_arguments)]
    fn write_task_full(
        root: &Path,
        id: &str,
        started_at: u64,
        host_id: &str,
        host: &str,
        status: &str,
        agent: Option<&str>,
    ) {
        let dir = root.join(id);
        fs::create_dir_all(&dir).expect("task dir must be created");
        fs::write(dir.join(OUTPUT_LOG), format!("output of {id}\n")).expect("log file");
        let record = TaskRecord {
            id: id.into(),
            host_id: host_id.into(),
            host: host.into(),
            command: "echo ok".into(),
            cwd: None,
            agent: agent.map(str::to_string),
            shell: None,
            timeout_sec: None,
            model: None,
            sandbox: None,
            custom_command: None,
            profile_id: None,
            profile_revision: None,
            profile_name: None,
            retry_of: None,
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
            status: status.into(),
            exit_code: Some(0),
            signal: None,
            started_at,
            finished_at: Some(started_at + 1),
            stdout_path: dir.join(STDOUT_LOG).to_string_lossy().into_owned(),
            stderr_path: dir.join(STDERR_LOG).to_string_lossy().into_owned(),
            log_path: dir.join(OUTPUT_LOG).to_string_lossy().into_owned(),
            error: None,
        };
        fs::write(
            dir.join(META_FILE),
            serde_json::to_vec(&record).expect("record must encode"),
        )
        .expect("meta file");
    }

    /// One detached record as `task.run --detach` leaves it: the runner's
    /// coordinates plus the status the caller wants to test.
    fn write_detached_task(root: &Path, id: &str, started_at: u64, status: &str) {
        let dir = root.join(id);
        fs::create_dir_all(&dir).expect("task dir must be created");
        fs::write(dir.join(OUTPUT_LOG), "").expect("log file");
        let record = TaskRecord {
            id: id.into(),
            host_id: "conn-1".into(),
            host: "web".into(),
            command: "make test".into(),
            cwd: None,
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
            runtime: Some("remote-detached".into()),
            remote_pid: Some(4321),
            remote_dir: Some(format!("/home/deploy/.srs/tasks/{id}")),
            last_checked_at: None,
            parent_task_id: None,
            root_task_id: None,
            delegation_depth: None,
            delegates: None,
            child_summary: None,
            status: status.into(),
            exit_code: None,
            signal: None,
            started_at,
            finished_at: None,
            stdout_path: dir.join(STDOUT_LOG).to_string_lossy().into_owned(),
            stderr_path: dir.join(STDERR_LOG).to_string_lossy().into_owned(),
            log_path: dir.join(OUTPUT_LOG).to_string_lossy().into_owned(),
            error: None,
        };
        fs::write(
            dir.join(META_FILE),
            serde_json::to_vec(&record).expect("record must encode"),
        )
        .expect("meta file");
    }

    #[test]
    fn creating_an_agent_task_records_the_agent() {
        let root = test_dir("draft-agent");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        let mut agent_draft = draft();
        agent_draft.agent = Some("codex".into());
        let record = repository
            .create(agent_draft)
            .expect("task must be created");
        assert_eq!(record.agent.as_deref(), Some("codex"));
        let stored = repository.get(&record.id).expect("task must load");
        assert_eq!(stored.agent.as_deref(), Some("codex"));

        // A plain `task.run` must keep the key absent, not write a null the
        // renderer has to special-case.
        let plain = repository.create(draft()).expect("task must be created");
        assert_eq!(plain.agent, None);
        let meta = fs::read_to_string(root.join(&plain.id).join(META_FILE)).expect("meta file");
        assert!(!meta.contains("\"agent\""), "{meta}");
        let _ = fs::remove_dir_all(&root);
    }

    /// M1b-7: the request parameters a task was started with survive a save and
    /// a reload, so `task.retry` can rebuild the same command. Nothing here is
    /// prompt material: an agent record keeps the adapter's own parameters only.
    #[test]
    fn task_parameters_are_persisted_for_a_retry() {
        let root = test_dir("draft-params");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        let mut with_params = draft();
        with_params.shell = Some("powershell".into());
        with_params.timeout_sec = Some(0);
        with_params.agent = Some("custom".into());
        with_params.model = Some("gpt-5".into());
        with_params.sandbox = Some("read-only".into());
        with_params.custom_command = Some("my-agent --print".into());
        let record = repository
            .create(with_params)
            .expect("task must be created");
        assert_eq!(record.shell.as_deref(), Some("powershell"));
        assert_eq!(record.timeout_sec, Some(0));
        assert_eq!(record.model.as_deref(), Some("gpt-5"));
        assert_eq!(record.sandbox.as_deref(), Some("read-only"));
        assert_eq!(record.custom_command.as_deref(), Some("my-agent --print"));
        assert_eq!(record.retry_of, None);

        let stored = repository.get(&record.id).expect("task must load");
        assert_eq!(stored, record);

        // A retry record names the task it came from and keeps its own id.
        let mut retried_draft = draft();
        retried_draft.retry_of = Some(record.id.clone());
        retried_draft.shell = Some("posix".into());
        let retried = repository
            .create(retried_draft)
            .expect("retry task must be created");
        assert_ne!(retried.id, record.id);
        assert_eq!(retried.retry_of.as_deref(), Some(record.id.as_str()));
        let stored = repository.get(&retried.id).expect("retry task must load");
        assert_eq!(stored.retry_of.as_deref(), Some(record.id.as_str()));
        // The original record is untouched by the retry.
        assert_eq!(repository.get(&record.id).expect("original"), record);

        // A plain record still writes no null for the absent parameters.
        let plain = repository.create(draft()).expect("task must be created");
        let meta = fs::read_to_string(root.join(&plain.id).join(META_FILE)).expect("meta file");
        for key in [
            "\"shell\"",
            "\"timeoutSec\"",
            "\"model\"",
            "\"sandbox\"",
            "\"customCommand\"",
            "\"retryOf\"",
        ] {
            assert!(!meta.contains(key), "{key} must stay absent: {meta}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn task_records_list_newest_first_with_a_bounded_limit() {
        let root = test_dir("list-order");
        write_task(&root, "task-a", 100, Some("custom"));
        write_task(&root, "task-b", 300, None);
        write_task(&root, "task-c", 200, Some("pi"));
        // Same start time: the id breaks the tie (descending).
        write_task(&root, "task-d", 300, Some("codex"));

        let listed = list_task_records(&root, 50).expect("list must succeed");
        let ids: Vec<&str> = listed.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-d", "task-b", "task-c", "task-a"]);
        assert_eq!(listed[0].agent.as_deref(), Some("codex"));
        assert_eq!(listed[1].agent, None);

        let limited = list_task_records(&root, 2).expect("list must succeed");
        assert_eq!(limited.len(), 2);
        assert_eq!(limited[0].id, "task-d");
        // The limit is clamped instead of trusted: 0 still returns one record.
        assert_eq!(list_task_records(&root, 0).expect("list").len(), 1);

        // Listing never opens the repository, so a `running` task stays
        // running: `srsd` may still be writing to it.
        write_task(&root, "task-e", 50, Some("pi"));
        let meta = root.join("task-e").join(META_FILE);
        let mut running: TaskRecord =
            serde_json::from_slice(&fs::read(&meta).expect("meta")).expect("record");
        running.status = "running".into();
        fs::write(&meta, serde_json::to_vec(&running).expect("record")).expect("meta");
        let listed = list_task_records(&root, 50).expect("list must succeed");
        let resumed = listed
            .iter()
            .find(|record| record.id == "task-e")
            .expect("task-e must be listed");
        assert_eq!(resumed.status, "running");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn agent_tasks_survive_a_window_of_newer_ordinary_tasks() {
        let root = test_dir("list-agent-filter");
        write_task(&root, "task-agent-old", 10, Some("pi"));
        write_task(&root, "task-agent-new", 20, Some("codex"));
        // 200 newer plain `task.run` records: a filter after the cap would hide
        // both agent tasks completely.
        for index in 0..200 {
            write_task(&root, &format!("task-plain-{index:03}"), 1000 + index, None);
        }

        let agents = list_agent_task_records(&root, 50).expect("agent list must succeed");
        let ids: Vec<&str> = agents.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-agent-new", "task-agent-old"]);
        assert_eq!(agents[0].agent.as_deref(), Some("codex"));

        // A detached plain `task.run` is watched like an agent task: it is the
        // only place its state and log can be inspected.
        write_task_full(&root, "task-detached", 30, "conn-1", "web", "succeeded", None);
        let meta = root.join("task-detached").join(META_FILE);
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&meta).expect("meta")).expect("json");
        value["detached"] = serde_json::json!(true);
        fs::write(&meta, serde_json::to_vec(&value).expect("json")).expect("meta");
        let watched = list_agent_task_records(&root, 50).expect("watched list");
        let ids: Vec<&str> = watched.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-detached", "task-agent-new", "task-agent-old"]);

        // The limit counts watched records (agent or detached), not scanned
        // directories, and clamps like the plain list.
        let one = list_agent_task_records(&root, 1).expect("agent list must succeed");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, "task-detached");
        assert_eq!(
            list_agent_task_records(&root, 0).expect("agent list").len(),
            1
        );

        // The plain list is unchanged: the 200 newest records, all ordinary.
        let all = list_task_records(&root, MAX_LIST_LIMIT).expect("list must succeed");
        assert_eq!(all.len(), MAX_LIST_LIMIT);
        assert!(all.iter().all(|record| record.agent.is_none()));
        assert_eq!(all[0].id, "task-plain-199");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unreadable_records_are_skipped_and_a_missing_root_is_empty() {
        let root = test_dir("list-corrupt");
        write_task(&root, "task-ok", 10, Some("custom"));
        fs::create_dir_all(root.join("task-broken")).expect("task dir");
        fs::write(root.join("task-broken").join(META_FILE), b"{ not json").expect("broken meta");
        fs::create_dir_all(root.join("task-empty")).expect("task dir");
        // A half-written temp file at the root is not a task directory.
        fs::write(root.join("meta.json.tmp"), b"{}").expect("stray file");

        let listed = list_task_records(&root, 50).expect("list must succeed");
        let ids: Vec<&str> = listed.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-ok"]);

        let missing = test_dir("list-missing");
        let listed = list_task_records(&missing, 50).expect("a missing root is an empty list");
        assert!(listed.is_empty());
        assert!(
            !missing.exists(),
            "listing must not create the task directory"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn log_tails_are_bounded_and_report_truncation() {
        let root = test_dir("log-tail");
        let dir = root.join("task-log");
        fs::create_dir_all(&dir).expect("task dir");
        let body = format!("{}TAIL", "x".repeat(MAX_LOG_TAIL + 10));
        fs::write(dir.join(OUTPUT_LOG), body).expect("log file");

        let (text, truncated) =
            read_task_log(&root, "task-log", MAX_LOG_TAIL * 4).expect("log must read");
        assert!(truncated, "a log past 1 MiB must be reported as truncated");
        assert_eq!(
            text.len(),
            MAX_LOG_TAIL,
            "the requested tail is clamped to MAX_LOG_TAIL"
        );
        assert!(text.ends_with("TAIL"), "{}", &text[text.len() - 8..]);

        fs::write(dir.join(OUTPUT_LOG), "short log\n").expect("log file");
        let (text, truncated) = read_task_log(&root, "task-log", 1).expect("log must read");
        assert!(!truncated);
        assert_eq!(text, "short log\n");

        // Remote output is arbitrary bytes; invalid UTF-8 is replaced, not an
        // error that hides the whole log.
        fs::write(dir.join(OUTPUT_LOG), [0xff, 0xfe, b'o', b'k']).expect("log file");
        let (text, truncated) = read_task_log(&root, "task-log", MIN_LOG_TAIL).expect("log");
        assert!(!truncated);
        assert!(text.ends_with("ok"), "{text}");
        assert!(text.contains('\u{fffd}'), "{text}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn log_reads_reject_a_bad_id_and_report_a_missing_file() {
        let root = test_dir("log-errors");
        fs::create_dir_all(&root).expect("root");
        for id in ["", "..", "../escape", "a/b", "a\\b", ".hidden"] {
            assert!(
                read_task_log(&root, id, MIN_LOG_TAIL).is_err(),
                "{id} must be refused as a task id"
            );
        }
        let error = read_task_log(&root, "task-404", MIN_LOG_TAIL).expect_err("missing log");
        assert!(error.contains("not found"), "{error}");
        let _ = fs::remove_dir_all(&root);
    }

    /// M2-2c1: the App reads a record to decide whether a task's log is local or
    /// remote. The read must not rewrite anything, and an unknown id keeps the
    /// repository's `Task not found` wording.
    #[test]
    fn a_task_record_is_read_as_stored_without_rewriting_it() {
        let root = test_dir("read-record");
        write_task(&root, "task-a", 100, Some("custom"));
        let meta = root.join("task-a").join(META_FILE);
        // A `running` record is exactly what the App gets to see: reading it must
        // not close it out the way `JsonTaskRepository::new` would.
        let mut running: TaskRecord =
            serde_json::from_slice(&fs::read(&meta).expect("meta")).expect("record");
        running.status = "running".into();
        running.finished_at = None;
        fs::write(&meta, serde_json::to_vec(&running).expect("record")).expect("meta");
        let before = fs::read(&meta).expect("meta bytes");

        let record = read_task_record(&root, "task-a").expect("record must read");
        assert_eq!(record, running);
        assert_eq!(
            fs::read(&meta).expect("meta bytes"),
            before,
            "reading a record must not rewrite it"
        );

        // A detached record round-trips with its runner coordinates, which is
        // what routes the log to the bridge.
        fs::create_dir_all(root.join("task-det")).expect("task dir");
        let mut detached = running.clone();
        detached.id = "task-det".into();
        detached.detached = true;
        detached.runtime = Some("remote-detached".into());
        detached.remote_dir = Some("~/.srs/tasks/task-det".into());
        detached.remote_pid = Some(4321);
        fs::write(
            root.join("task-det").join(META_FILE),
            serde_json::to_vec(&detached).expect("record"),
        )
        .expect("meta");
        assert_eq!(
            read_task_record(&root, "task-det").expect("detached record"),
            detached
        );

        let error = read_task_record(&root, "task-404").expect_err("unknown task must fail");
        assert!(error.contains("Task not found: task-404"), "{error}");
        for id in ["", "..", "../escape", "a/b", ".hidden"] {
            assert!(
                read_task_record(&root, id).is_err(),
                "{id} must be refused as a task id"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    /// M2-2c1: the startup sweep only takes detached records that are still
    /// `running`; ordinary `running` records belong to the repository's own
    /// interrupt sweep and terminal records already have their verdict.
    #[test]
    fn the_startup_sweep_selects_only_detached_running_records() {
        let root = test_dir("startup-select");
        write_detached_task(&root, "task-det-old", 100, "running");
        write_detached_task(&root, "task-det-new", 300, "running");
        write_detached_task(&root, "task-det-done", 200, "succeeded");
        write_detached_task(&root, "task-det-cancelled", 250, "cancelled");
        write_task_full(&root, "task-plain-run", 50, "conn-1", "web", "running", None);
        write_task_full(&root, "task-plain-new", 400, "conn-1", "web", "running", None);

        let selected = list_reconcilable_detached_records(&root, STARTUP_RECONCILE_LIMIT)
            .expect("selection must succeed");
        let ids: Vec<&str> = selected.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(
            ids,
            ["task-det-old", "task-det-new"],
            "only detached running records, oldest first"
        );
        assert!(selected.iter().all(|record| record.detached));
        assert!(selected.iter().all(|record| record.status == "running"));

        // The limit counts matching records and clamps to at least one, so a
        // sweep always makes progress on the oldest record.
        let one = list_reconcilable_detached_records(&root, 1).expect("limit");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, "task-det-old");
        let clamped = list_reconcilable_detached_records(&root, 0).expect("clamped limit");
        assert_eq!(clamped.len(), 1);
        assert_eq!(clamped[0].id, "task-det-old");

        // The predicate is the whole rule; a plain record never qualifies even
        // when it is running, and a terminal detached record does not either.
        assert!(is_detached_running(&selected[0]));
        for id in ["task-det-done", "task-det-cancelled"] {
            let record = read_task_record(&root, id).expect("record");
            assert!(!is_detached_running(&record), "{id}");
        }
        let plain = read_task_record(&root, "task-plain-run").expect("record");
        assert!(!is_detached_running(&plain));

        // A missing task directory is an empty sweep, not an error.
        assert!(list_reconcilable_detached_records(&test_dir("startup-missing"), 50)
            .expect("a missing root is an empty sweep")
            .is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn records_and_logs_live_below_the_task_directory() {
        let root = test_dir("roundtrip");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        let mut record = repository.create(draft()).expect("task must be created");
        assert_eq!(record.status, "running");
        assert!(Path::new(&record.stdout_path).is_file());
        assert!(Path::new(&record.stderr_path).is_file());
        assert!(Path::new(&record.log_path).is_file());
        // Stage 2: the structured event log exists from the start, so a reader
        // can poll it before the first event arrives.
        assert!(Path::new(&record.log_path)
            .with_file_name(crate::agent::stream_events::EVENTS_LOG)
            .is_file());

        record.status = "succeeded".into();
        record.exit_code = Some(0);
        record.finished_at = Some(record.started_at + 5);
        repository.save(&record).expect("task must save");

        let stored = repository.get(&record.id).expect("task must load");
        assert_eq!(stored, record);
        assert!(stored.log_path.starts_with(root.to_string_lossy().as_ref()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ids_cannot_escape_the_task_root() {
        assert!(validate_task_id("task-1").is_ok());
        for id in ["", "..", "../escape", "a/b", "a\\b", ".hidden", "task/../x"] {
            assert!(
                validate_task_id(id).is_err(),
                "{id} must be rejected as a task id"
            );
        }
        let root = test_dir("traversal");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        assert!(repository.get("../../etc/passwd").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unknown_task_reports_not_found() {
        let root = test_dir("missing");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        let error = repository
            .get("task-404")
            .expect_err("unknown task must fail");
        assert!(error.contains("Task not found"), "{error}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_running_task_is_closed_out_after_a_restart() {
        let root = test_dir("interrupted");
        let record = {
            let repository = JsonTaskRepository::new(&root).expect("repository must open");
            repository.create(draft()).expect("task must be created")
        };
        assert_eq!(record.status, "running");

        // A fresh repository is what the next app start builds: the crashed
        // task must not stay "running" forever.
        let repository = JsonTaskRepository::new(&root).expect("repository must reopen");
        let record = repository.get(&record.id).expect("task must load");
        assert_eq!(record.status, "interrupted");
        assert!(
            record.finished_at.is_some(),
            "the record must be closed out"
        );
        assert!(record.error.is_some(), "the record must explain the gap");
        assert_eq!(record.exit_code, None);
        let _ = fs::remove_dir_all(&root);
    }

    /// M1b-6: `cancelled` is a final state, not a half-finished run. A restart
    /// must leave it alone instead of rewriting it as `interrupted`.
    #[test]
    fn a_cancelled_task_is_not_closed_out_after_a_restart() {
        let root = test_dir("cancelled-final");
        let record = {
            let repository = JsonTaskRepository::new(&root).expect("repository must open");
            let mut record = repository.create(draft()).expect("task must be created");
            record.status = "cancelled".into();
            record.finished_at = Some(record.started_at + 2);
            repository.save(&record).expect("record must save");
            record
        };

        let repository = JsonTaskRepository::new(&root).expect("repository must reopen");
        let stored = repository.get(&record.id).expect("task must load");
        assert_eq!(stored.status, "cancelled");
        assert_eq!(stored.exit_code, None);
        assert_eq!(stored.signal, None);
        assert_eq!(stored.finished_at, record.finished_at);
        assert_eq!(stored.error, None);
        let _ = fs::remove_dir_all(&root);
    }

    /// M2-2a: a detached task's work runs in a remote runner, so a restarted
    /// bridge cannot know it ended. The startup sweep must leave it `running`
    /// (an explicit reconcile decides later) while an ordinary `running` record
    /// is still closed out exactly as before.
    #[test]
    fn a_detached_running_task_survives_a_restart() {
        let root = test_dir("detached-running");
        let (detached, ordinary) = {
            let repository = JsonTaskRepository::new(&root).expect("repository must open");
            let mut detached_draft = draft();
            detached_draft.detached = true;
            detached_draft.runtime = Some("remote-detached".into());
            detached_draft.remote_pid = Some(4321);
            detached_draft.remote_dir = Some("~/.srs/tasks/detached".into());
            detached_draft.last_checked_at = Some(1_700_000_000_000);
            let detached = repository
                .create(detached_draft)
                .expect("detached task must be created");
            let ordinary = repository.create(draft()).expect("task must be created");
            (detached, ordinary)
        };
        assert_eq!(detached.status, "running");
        assert!(detached.detached);

        let repository = JsonTaskRepository::new(&root).expect("repository must reopen");
        let stored = repository.get(&detached.id).expect("detached task must load");
        assert_eq!(stored.status, "running", "a detached task must stay running");
        assert_eq!(stored.finished_at, None);
        assert_eq!(stored.error, None);
        // Its runner coordinates are untouched by the sweep.
        assert_eq!(stored.runtime.as_deref(), Some("remote-detached"));
        assert_eq!(stored.remote_pid, Some(4321));
        assert_eq!(stored.remote_dir.as_deref(), Some("~/.srs/tasks/detached"));
        assert_eq!(stored.last_checked_at, Some(1_700_000_000_000));

        // The non-detached neighbour keeps the pre-M2-2a behaviour.
        let stored = repository.get(&ordinary.id).expect("task must load");
        assert_eq!(stored.status, "interrupted");
        assert!(stored.finished_at.is_some());
        let _ = fs::remove_dir_all(&root);
    }

    /// M2-2a: `task.list` filters on the saved host id, the record's host text
    /// and the status, newest first, with the limit counting *matching* records.
    #[test]
    fn task_list_filters_by_host_and_status_before_the_cap() {
        let root = test_dir("task-list-filters");
        write_task_full(&root, "task-a", 100, "conn-1", "web", "succeeded", None);
        write_task_full(&root, "task-b", 200, "conn-2", "db", "failed", None);
        write_task_full(&root, "task-c", 300, "conn-1", "web", "failed", None);

        let all = list_task_records_filtered(&root, TASK_LIST_DEFAULT_LIMIT, None, None, |_| true)
            .expect("unfiltered list");
        let ids: Vec<&str> = all.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-c", "task-b", "task-a"], "newest first");

        // The saved host id and the record's host text both match verbatim.
        let by_id = list_task_records_filtered(&root, 50, Some("conn-1"), None, |_| true)
            .expect("by id");
        let ids: Vec<&str> = by_id.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-c", "task-a"]);
        let by_text = list_task_records_filtered(&root, 50, Some("db"), None, |_| true)
            .expect("by text");
        let ids: Vec<&str> = by_text.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-b"]);
        // Matching is exact: no profile lookup, no case folding.
        assert!(list_task_records_filtered(&root, 50, Some("WEB"), None, |_| true)
            .expect("case-sensitive")
            .is_empty());
        assert!(list_task_records_filtered(&root, 50, Some("conn-404"), None, |_| true)
            .expect("unknown host")
            .is_empty());

        let by_status = list_task_records_filtered(&root, 50, None, Some("failed"), |_| true)
            .expect("by status");
        let ids: Vec<&str> = by_status.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-c", "task-b"]);

        // Host and status combine, and the cap counts matches rather than
        // scanned directories.
        let both = list_task_records_filtered(&root, 1, Some("conn-1"), Some("failed"), |_| true)
            .expect("both filters");
        let ids: Vec<&str> = both.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-c"]);

        // The allow predicate (the bridge passes the policy's host rules here)
        // runs with the other filters and before the cap: the newest record is
        // `task-c` on conn-1, so a cap first would return nothing once conn-1
        // is refused instead of the allowed `task-b`.
        let allowed = list_task_records_filtered(&root, 1, None, None, |record| {
            record.host_id == "conn-2"
        })
        .expect("policy-filtered list");
        let ids: Vec<&str> = allowed.iter().map(|record| record.id.as_str()).collect();
        assert_eq!(ids, ["task-b"]);

        // A blank filter is "no filter", exactly like an omitted one.
        let blank = list_task_records_filtered(&root, 50, Some("  "), Some(""), |_| true)
            .expect("blank");
        assert_eq!(blank.len(), 3);
        let _ = fs::remove_dir_all(&root);
    }

    /// M2-2a: a bad `task.list` argument is refused, not clamped or silently
    /// turned into an empty result.
    #[test]
    fn task_list_arguments_are_validated() {
        assert_eq!(validate_list_limit(1).expect("1 is in range"), 1);
        assert_eq!(
            validate_list_limit(MAX_LIST_LIMIT as u64).expect("the maximum is in range"),
            MAX_LIST_LIMIT
        );
        for bad in [0, MAX_LIST_LIMIT as u64 + 1, u64::MAX] {
            let error = validate_list_limit(bad).expect_err("out of range must be refused");
            assert!(error.contains("between 1 and 200"), "{bad}: {error}");
        }

        for status in protocol::TASK_STATUSES {
            assert!(validate_list_status(status).is_ok(), "{status}");
        }
        let error = validate_list_status("RUNNING").expect_err("statuses are exact words");
        assert!(error.contains("unknown task status"), "{error}");
        assert!(error.contains("running"), "the message names the vocabulary");
    }

    /// `task.delete` never turns an id into a path: a traversal, a separator or
    /// a hidden name is refused before the filesystem is touched, with its own
    /// code so a caller does not read it as a missing task.
    #[test]
    fn a_delete_refuses_an_id_that_could_escape_the_task_root() {
        let root = test_dir("delete-bad-id");
        write_task(&root, "task-keep", 10, None);
        let too_long = "x".repeat(129);
        let mut bad_ids = vec!["", "  ", "..", "../escape", "a/b", "a\\b", ".hidden"];
        bad_ids.push(too_long.as_str());
        for id in bad_ids {
            match delete_task_record(&root, id) {
                Err(DeleteError::InvalidId(message)) => {
                    assert!(!message.is_empty(), "{id:?} must explain the refusal");
                }
                other => panic!("{id:?} must be refused, got {other:?}"),
            }
        }
        // Nothing else was removed on the way to the refusal.
        assert!(root.join("task-keep").join(META_FILE).is_file());
        assert_eq!(
            delete_task_record(&root, "../escape").expect_err("refused").code(),
            protocol::CODE_INVALID_TASK_ID
        );
        let _ = fs::remove_dir_all(&root);
    }

    /// A `running` record is not deletable: its work may still be alive, so the
    /// record and its logs stay where a later status read can find them.
    #[test]
    fn a_running_task_is_refused_and_left_in_place() {
        let root = test_dir("delete-running");
        write_task_full(&root, "task-run", 10, "conn-1", "web", "running", Some("codex"));
        let error = delete_task_record(&root, "task-run").expect_err("a running task is refused");
        assert_eq!(error.code(), protocol::CODE_TASK_NOT_DELETABLE);
        assert!(error.message().contains("task-run"), "{}", error.message());
        assert!(error.message().contains("cancel"), "{}", error.message());
        assert!(root.join("task-run").join(META_FILE).is_file());
        assert!(root.join("task-run").join(OUTPUT_LOG).is_file());

        // A detached runner is `running` for the same reason: the remote side
        // owns the work, so the record must not disappear from under it.
        write_detached_task(&root, "task-det", 20, "running");
        assert_eq!(
            delete_task_record(&root, "task-det").expect_err("detached running").code(),
            protocol::CODE_TASK_NOT_DELETABLE
        );
        assert!(root.join("task-det").join(META_FILE).is_file());
        let _ = fs::remove_dir_all(&root);
    }

    /// Every terminal status is removable, and the whole directory goes with it
    /// (record plus the three logs) while the neighbouring task is untouched.
    #[test]
    fn a_terminal_task_directory_is_removed_with_its_logs() {
        for status in ["succeeded", "failed", "timeout", "error", "cancelled", "interrupted"] {
            let root = test_dir(&format!("delete-{status}"));
            write_task_full(&root, "task-done", 10, "conn-9", "web", status, None);
            fs::write(root.join("task-done").join(STDOUT_LOG), "out").expect("stdout");
            fs::write(root.join("task-done").join(STDERR_LOG), "err").expect("stderr");
            write_task(&root, "task-neighbour", 20, None);

            let report = delete_task_record(&root, "task-done").expect("a terminal task deletes");
            assert!(report.deleted(), "{status}");
            assert_eq!(report.outcome, DeleteOutcome::Deleted);
            assert_eq!(report.host_id.as_deref(), Some("conn-9"));
            assert!(!root.join("task-done").exists(), "{status}: the directory is gone");
            assert!(
                root.join("task-neighbour").join(META_FILE).is_file(),
                "{status}: another task must survive"
            );
            // A whitespace-padded id is trimmed, not treated as a different id.
            assert_eq!(
                delete_task_record(&root, "  task-neighbour  ").expect("trimmed id").outcome,
                DeleteOutcome::Deleted
            );
            let _ = fs::remove_dir_all(&root);
        }
    }

    /// Deleting twice is harmless: an id with no record answers `deleted: false`
    /// instead of an error, so a double click or a stale list row is not a
    /// failure. A missing task root is answered the same way.
    #[test]
    fn a_missing_record_is_an_idempotent_no_op() {
        let root = test_dir("delete-missing");
        fs::create_dir_all(&root).expect("task root");
        let report = delete_task_record(&root, "task-gone").expect("a missing record is not an error");
        assert_eq!(report.outcome, DeleteOutcome::AlreadyGone);
        assert!(!report.deleted());
        assert_eq!(report.host_id, None);
        // No directory was invented for it.
        assert!(!root.join("task-gone").exists());

        // A half-written record (no meta.json) is "already gone" too, and the
        // stray directory is left alone rather than guessed at.
        fs::create_dir_all(root.join("task-partial")).expect("partial dir");
        assert_eq!(
            delete_task_record(&root, "task-partial").expect("partial").outcome,
            DeleteOutcome::AlreadyGone
        );
        assert!(root.join("task-partial").exists());

        let missing = test_dir("delete-no-root");
        assert_eq!(
            delete_task_record(&missing, "task-x").expect("missing root").outcome,
            DeleteOutcome::AlreadyGone
        );
        assert!(!missing.exists(), "a delete must not create the task root");
        let _ = fs::remove_dir_all(&root);
    }

    /// A record that cannot be parsed is refused, not destroyed: its status is
    /// unknown, so nothing proves it is terminal.
    #[test]
    fn an_unreadable_record_is_refused_instead_of_deleted() {
        let root = test_dir("delete-corrupt");
        fs::create_dir_all(root.join("task-broken")).expect("task dir");
        fs::write(root.join("task-broken").join(META_FILE), b"{ not json").expect("broken meta");
        let error = delete_task_record(&root, "task-broken").expect_err("corrupt record");
        assert_eq!(error.code(), protocol::CODE_INTERNAL);
        assert!(error.message().contains("not readable"), "{}", error.message());
        assert!(root.join("task-broken").join(META_FILE).is_file());
        let _ = fs::remove_dir_all(&root);
    }
}
