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

use crate::agent::protocol::TaskRecord;

static NEXT_TASK: AtomicU64 = AtomicU64::new(1);

const META_FILE: &str = "meta.json";
pub const STDOUT_LOG: &str = "stdout.log";
pub const STDERR_LOG: &str = "stderr.log";
pub const OUTPUT_LOG: &str = "output.log";

/// Upper bound for [`list_task_records`]. A caller asking for "everything"
/// still gets a bounded answer, so a large task directory cannot stall the UI.
pub const MAX_LIST_LIMIT: usize = 200;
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
    /// `pi`/`codex`/`custom` for an `agent.run` task, `None` for `task.run`.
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
    /// Id of the task this one retries, for a `task.retry` record.
    pub retry_of: Option<String>,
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
            if record.status != "running" {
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
        for path in [&stdout_path, &stderr_path, &log_path] {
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
            retry_of: draft.retry_of,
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

/// Agent tasks only (`agent.run` records, M1b-5b).
///
/// The predicate runs *before* the sort and the cap, so ordinary `task.run`
/// records cannot push an agent task out of the window no matter how many newer
/// ordinary tasks the host has run. A caller gets at most `limit`
/// (clamped to `1..=`[`MAX_LIST_LIMIT`]) agent records, newest first.
pub fn list_agent_task_records(root: &Path, limit: usize) -> Result<Vec<TaskRecord>, String> {
    list_task_records_where(root, limit, |record| record.agent.is_some())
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
        let dir = root.join(id);
        fs::create_dir_all(&dir).expect("task dir must be created");
        fs::write(dir.join(OUTPUT_LOG), format!("output of {id}\n")).expect("log file");
        let record = TaskRecord {
            id: id.into(),
            host_id: "conn-1".into(),
            host: "web".into(),
            command: "echo ok".into(),
            cwd: None,
            agent: agent.map(str::to_string),
            shell: None,
            timeout_sec: None,
            model: None,
            sandbox: None,
            custom_command: None,
            retry_of: None,
            status: "succeeded".into(),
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

        // The limit counts agent records, not scanned directories, and clamps
        // like the plain list.
        let one = list_agent_task_records(&root, 1).expect("agent list must succeed");
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].id, "task-agent-new");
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

    #[test]
    fn records_and_logs_live_below_the_task_directory() {
        let root = test_dir("roundtrip");
        let repository = JsonTaskRepository::new(&root).expect("repository must open");
        let mut record = repository.create(draft()).expect("task must be created");
        assert_eq!(record.status, "running");
        assert!(Path::new(&record.stdout_path).is_file());
        assert!(Path::new(&record.stderr_path).is_file());
        assert!(Path::new(&record.log_path).is_file());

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
}
