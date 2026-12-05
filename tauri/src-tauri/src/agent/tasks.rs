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
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::agent::protocol::TaskRecord;

static NEXT_TASK: AtomicU64 = AtomicU64::new(1);

const META_FILE: &str = "meta.json";
pub const STDOUT_LOG: &str = "stdout.log";
pub const STDERR_LOG: &str = "stderr.log";
pub const OUTPUT_LOG: &str = "output.log";

/// Everything the service layer knows before a command starts.
#[derive(Debug, Clone)]
pub struct TaskDraft {
    pub host_id: String,
    pub host: String,
    pub command: String,
    pub cwd: Option<String>,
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
    /// recoverable job journal).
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
        let bytes =
            fs::read(&path).map_err(|error| format!("Task not found: {id} ({error})"))?;
        serde_json::from_slice(&bytes).map_err(|error| {
            format!(
                "Task record {} is not readable: {error}",
                path.display()
            )
        })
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
    fs::rename(&temp, path).map_err(|error| {
        format!(
            "Could not replace task record {}: {error}",
            path.display()
        )
    })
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
        }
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
        assert!(stored
            .log_path
            .starts_with(root.to_string_lossy().as_ref()));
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
        let error = repository.get("task-404").expect_err("unknown task must fail");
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
        assert!(record.finished_at.is_some(), "the record must be closed out");
        assert!(record.error.is_some(), "the record must explain the gap");
        assert_eq!(record.exit_code, None);
        let _ = fs::remove_dir_all(&root);
    }
}