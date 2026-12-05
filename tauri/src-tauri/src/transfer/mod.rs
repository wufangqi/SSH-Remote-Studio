//! Local transfer station: persistent cache, fetch/send jobs, conflict plans.
//!
//! The manager is intentionally independent from SSH plumbing: jobs look the
//! live `AppState` up through a weak reference when they actually run, so a
//! disconnect can fail jobs without the manager owning the SSH registry.
//!
//! Concurrency:
//! * every host has a FIFO tokio mutex; jobs for one host run one at a time,
//! * a global semaphore caps all transfer work at three jobs,
//! * progress is throttled by the engine (100 ms / 1 %) before it reaches IPC.

mod engine;
mod model;
mod paths;
mod persist;

pub use model::*;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use russh_sftp::protocol::{FileAttributes, StatusCode};
use tauri::ipc::Channel;
use tokio::sync::Semaphore;

use crate::commands::{self, AppState};

use paths::{
    cache_path, cache_temp_path, coded, entry_dir, join_remote, localfs_error,
    normalize_remote_dir, now_ms, objects_dir, quota_allows, quota_error, remote_basename,
    resolve_send_decision, safe_file_name, staging_root, suggested_name, validate_native_source,
    validate_station_dir, validate_target_name, validate_virtual_source, STAGING_FILE_PREFIX,
};
use persist::reset_staging;

static NEXT_TRANSFER_ID: AtomicU64 = AtomicU64::new(1);

pub const TRANSFER_ERROR_CODE: &str = "transfer";
const GLOBAL_CONCURRENCY: usize = 3;
const MAX_PLAN_SUGGESTIONS: usize = 500;
const CLEAR_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

fn new_id(prefix: &str) -> String {
    format!(
        "{prefix}-{}-{}",
        now_ms(),
        NEXT_TRANSFER_ID.fetch_add(1, Ordering::Relaxed)
    )
}

pub(crate) fn send_event(inner: &mut Inner, event: &TransferEvent) {
    inner
        .subscribers
        .retain(|channel| channel.send(event.clone()).is_ok());
}

fn split_message(message: &str) -> (String, String) {
    match message.split_once(": ") {
        Some((code, detail)) if !code.is_empty() && !code.contains(char::is_whitespace) => {
            (code.to_string(), detail.to_string())
        }
        _ => (TRANSFER_ERROR_CODE.to_string(), message.to_string()),
    }
}

fn rejected(path: &str, error: String) -> AddRejected {
    let (code, message) = split_message(&error);
    AddRejected {
        path: path.to_string(),
        code,
        message,
    }
}

fn session_error(error: String) -> String {
    if error.contains(commands::SESSION_NOT_FOUND) || error.contains("not found") {
        coded("not_found", error)
    } else if error.contains("Permission denied") {
        coded("EACCES", error)
    } else {
        coded("sftp", error)
    }
}

fn clear_cache_files(station: &Path) -> Result<(), String> {
    let objects = objects_dir(station);
    if objects.exists() {
        fs::remove_dir_all(&objects)
            .map_err(|error| localfs_error("remove transfer cache objects", &objects, error))?;
    }
    fs::create_dir_all(&objects)
        .map_err(|error| localfs_error("recreate transfer cache objects", &objects, error))?;
    reset_staging(station)?;
    // Only write the empty index after all cache directories were removed.
    // A failed deletion must leave the old index/entries visible, never an
    // empty index with hidden leftover files.
    persist::save_index(station, &[])
}

fn target_kind(metadata: &FileAttributes) -> TargetKind {
    if metadata.is_symlink() {
        TargetKind::Symlink
    } else if metadata.is_dir() {
        TargetKind::Dir
    } else {
        TargetKind::File
    }
}

async fn remote_stat_optional(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
) -> Result<Option<FileAttributes>, String> {
    match sftp.symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error)
            if matches!(
                &error,
                russh_sftp::client::error::Error::Status(status)
                    if status.status_code == StatusCode::NoSuchFile
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(coded(
            if error.to_string().contains("Permission denied") {
                "EACCES"
            } else {
                "sftp"
            },
            format!("SFTP stat failed for {path}: {error}"),
        )),
    }
}

pub(crate) struct StagingHandle {
    pub staging_id: String,
    pub name: String,
    pub size: u64,
    pub received: u64,
    pub path: PathBuf,
}

#[derive(Clone)]
pub(crate) enum JobTarget {
    Fetch {
        entry_id: String,
    },
    Send {
        entry_id: String,
        connection_id: String,
        target_dir: String,
        target_path: String,
        name: String,
        overwrite: bool,
    },
}

pub(crate) struct JobRecord {
    pub view: JobView,
    pub cancel: Arc<AtomicBool>,
    pub target: JobTarget,
}

pub(crate) struct BatchRecord {
    pub skipped: u32,
    pub job_ids: HashSet<String>,
    pub succeeded: u32,
    pub failed: u32,
    pub cancelled: u32,
}

pub(crate) struct StoredPlan {
    pub connection_id: String,
    pub target_dir: String,
    pub items: Vec<SendPlanItem>,
    pub created_at: u64,
}

pub(crate) struct Inner {
    pub station_dir: PathBuf,
    /// The user's configured station path (may currently be invalid).
    pub settings: TransferSettings,
    pub init_error: Option<String>,
    pub fallback: bool,
    pub degraded: bool,
    /// Set while `clear` waits for cancelled jobs and deletes cache files.
    pub clearing: bool,
    pub entries: Vec<TransferEntry>,
    pub jobs: HashMap<String, JobRecord>,
    pub batches: HashMap<String, BatchRecord>,
    pub plans: HashMap<String, StoredPlan>,
    pub staging: HashMap<String, StagingHandle>,
    pub subscribers: Vec<Channel<TransferEvent>>,
    pub closed: bool,
}

pub struct TransferManager {
    inner: StdMutex<Inner>,
    app: OnceLock<Weak<AppState>>,
    app_data_dir: PathBuf,
    host_locks: StdMutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    // Serializes station-directory changes against entry reservation/staging so
    // an add cannot write a cache directory into the site being replaced.
    site_ops: StdMutex<()>,
    // Counts spawned job futures (including queued ones). `clear` waits for
    // this to reach zero, not merely for job views to become terminal.
    active_tasks: AtomicUsize,
    global: Arc<Semaphore>,
    // Tauri's singleton async runtime handle. Jobs are spawned through this
    // handle instead of `tokio::spawn`, so a synchronous Tauri command (or a
    // plain std thread in tests) cannot hit "no reactor running" when it
    // enqueues work.
    runtime: tauri::async_runtime::RuntimeHandle,
}

struct ActiveTaskGuard(Arc<TransferManager>);

impl Drop for ActiveTaskGuard {
    fn drop(&mut self) {
        self.0.active_tasks.fetch_sub(1, Ordering::AcqRel);
    }
}

impl TransferManager {
    pub fn new(app_data_dir: &Path) -> Result<Arc<Self>, String> {
        fs::create_dir_all(app_data_dir).map_err(|error| {
            coded(
                "localfs",
                format!("Could not create app data directory: {error}"),
            )
        })?;
        let default_station = app_data_dir.join("transfer-station");
        let settings = persist::load_settings(app_data_dir, &default_station);
        let requested = validate_station_dir(&settings.station_dir).ok();
        let requested_error = validate_station_dir(&settings.station_dir).err();

        let mut init_error = None;
        let mut fallback = false;
        let mut degraded = false;
        let (station_dir, entries) = match requested.as_ref() {
            Some(dir) => match persist::init_site(dir) {
                Ok(loaded) => {
                    // Health is confirmed; keep the configured path exactly.
                    let _ = persist::save_settings(app_data_dir, &settings);
                    (dir.clone(), loaded.entries)
                }
                Err(error) => {
                    init_error = Some(error);
                    let candidates = [
                        default_station.clone(),
                        app_data_dir.join("transfer-station-safe"),
                    ];
                    let mut selected = None;
                    for candidate in candidates {
                        if requested.as_ref().is_some_and(|dir| dir == &candidate) {
                            continue;
                        }
                        match persist::init_site(&candidate) {
                            Ok(loaded) => {
                                selected = Some((candidate, loaded.entries));
                                break;
                            }
                            Err(fallback_error) => {
                                init_error = Some(format!(
                                    "{}; fallback {} unavailable: {}",
                                    init_error.take().unwrap_or_default(),
                                    candidate.display(),
                                    fallback_error
                                ));
                            }
                        }
                    }
                    match selected {
                        Some((dir, entries)) => {
                            fallback = true;
                            (dir, entries)
                        }
                        None => {
                            degraded = true;
                            (default_station.clone(), Vec::new())
                        }
                    }
                }
            },
            None => {
                init_error = Some(
                    requested_error
                        .unwrap_or_else(|| "Configured station path is unusable".to_string()),
                );
                match persist::init_site(&default_station) {
                    Ok(loaded) => {
                        fallback = true;
                        (default_station.clone(), loaded.entries)
                    }
                    Err(error) => {
                        init_error = Some(format!(
                            "{}; fallback {} unavailable: {}",
                            init_error.take().unwrap_or_default(),
                            default_station.display(),
                            error
                        ));
                        degraded = true;
                        (default_station.clone(), Vec::new())
                    }
                }
            }
        };
        Ok(Arc::new(Self {
            inner: StdMutex::new(Inner {
                station_dir,
                settings,
                init_error,
                fallback,
                degraded,
                clearing: false,
                entries,
                jobs: HashMap::new(),
                batches: HashMap::new(),
                plans: HashMap::new(),
                staging: HashMap::new(),
                subscribers: Vec::new(),
                closed: false,
            }),
            app: OnceLock::new(),
            app_data_dir: app_data_dir.to_path_buf(),
            host_locks: StdMutex::new(HashMap::new()),
            site_ops: StdMutex::new(()),
            active_tasks: AtomicUsize::new(0),
            global: Arc::new(Semaphore::new(GLOBAL_CONCURRENCY)),
            runtime: tauri::async_runtime::handle(),
        }))
    }

    pub fn attach_state(&self, state: Weak<AppState>) {
        let _ = self.app.set(state);
    }

    pub(crate) fn state(&self) -> Result<Arc<AppState>, String> {
        self.app.get().and_then(Weak::upgrade).ok_or_else(|| {
            coded(
                "internal",
                "Transfer manager is not attached to the app state",
            )
        })
    }

    pub(crate) fn station_dir(&self) -> PathBuf {
        self.inner().station_dir.clone()
    }

    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn snapshot(&self) -> TransferSnapshot {
        let inner = self.inner();
        let mut jobs = inner
            .jobs
            .values()
            .map(|record| record.view.clone())
            .collect::<Vec<_>>();
        jobs.sort_by_key(|job| job.created_at);
        TransferSnapshot {
            version: INDEX_VERSION,
            settings: inner.settings.clone(),
            active_dir: inner.station_dir.to_string_lossy().into_owned(),
            fallback: inner.fallback,
            degraded: inner.degraded,
            init_error: inner.init_error.clone(),
            entries: inner.entries.clone(),
            jobs,
        }
    }

    pub fn subscribe(&self, channel: Channel<TransferEvent>) {
        let mut inner = self.inner();
        inner.subscribers.push(channel);
    }

    pub fn settings(&self) -> TransferSettings {
        self.inner().settings.clone()
    }

    pub fn set_settings(
        &self,
        station_dir: Option<String>,
        quota_bytes: Option<u64>,
    ) -> Result<TransferSettings, String> {
        if quota_bytes.is_some_and(|quota| quota == 0) {
            return Err(coded("EINVAL", "Quota must be greater than zero"));
        }
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (
            closed,
            clearing,
            active_dir,
            fallback,
            degraded,
            configured,
            active_transfers,
            staging_active,
        ) = {
            let inner = self.inner();
            (
                inner.closed,
                inner.clearing,
                inner.station_dir.clone(),
                inner.fallback,
                inner.degraded,
                inner.settings.clone(),
                inner.jobs.values().any(|job| !job.view.state.is_terminal()),
                !inner.staging.is_empty(),
            )
        };
        if closed {
            return Err(coded("EBUSY", "Transfer station is shutting down"));
        }
        if clearing {
            return Err(coded("EBUSY", "Transfer station is being cleared"));
        }
        let mut next_settings = configured;
        if let Some(quota) = quota_bytes {
            next_settings.quota_bytes = quota;
        }

        let mut switch_to = None;
        if let Some(raw) = station_dir {
            let next_dir = validate_station_dir(&raw)?;
            // Re-initialize even when the path equals the active fallback:
            // saving that path explicitly adopts it as the configured site.
            if next_dir != active_dir || fallback || degraded {
                if active_transfers || staging_active {
                    return Err(coded(
                        "EBUSY",
                        "Cannot change the station directory while transfers are active",
                    ));
                }
                switch_to = Some(next_dir.clone());
            }
            next_settings.station_dir = next_dir.to_string_lossy().into_owned();
        }

        if let Some(next_dir) = switch_to {
            // Heavy directory scan/cleanup happens without holding the state
            // mutex. `site_ops` keeps add/stage/clear from racing this switch.
            let loaded = persist::init_site(&next_dir)?;
            let mut inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            let old_dir = inner.station_dir.clone();
            let old_entries = inner.entries.clone();
            let old_settings = inner.settings.clone();
            let old_error = inner.init_error.clone();
            let old_fallback = inner.fallback;
            let old_degraded = inner.degraded;
            inner.station_dir = next_dir;
            inner.entries = loaded.entries;
            inner.jobs.clear();
            inner.plans.clear();
            inner.batches.clear();
            inner.init_error = None;
            inner.fallback = false;
            inner.degraded = false;
            if let Err(error) = persist::save_settings(&self.app_data_dir, &next_settings) {
                inner.station_dir = old_dir;
                inner.entries = old_entries;
                inner.settings = old_settings;
                inner.init_error = old_error;
                inner.fallback = old_fallback;
                inner.degraded = old_degraded;
                return Err(error);
            }
            inner.settings = next_settings.clone();
            send_event(
                &mut inner,
                &TransferEvent::SettingsChanged {
                    settings: next_settings.clone(),
                },
            );
            return Ok(next_settings);
        }

        persist::save_settings(&self.app_data_dir, &next_settings)?;
        let mut inner = self.inner();
        if inner.closed {
            return Err(coded("EBUSY", "Transfer station is shutting down"));
        }
        if inner.clearing {
            return Err(coded("EBUSY", "Transfer station is being cleared"));
        }
        inner.settings = next_settings.clone();
        send_event(
            &mut inner,
            &TransferEvent::SettingsChanged {
                settings: next_settings.clone(),
            },
        );
        Ok(next_settings)
    }

    fn reserve_entry(
        &self,
        entry: TransferEntry,
        cache_already_present: bool,
    ) -> Result<TransferEntry, String> {
        let cache_dir = entry_dir(&self.inner().station_dir, &entry.id);
        if !cache_already_present {
            fs::create_dir_all(&cache_dir)
                .map_err(|error| localfs_error("create cache directory", &cache_dir, error))?;
        }
        let mut inner = self.inner();
        if inner.closed {
            let _ = fs::remove_dir_all(&cache_dir);
            return Err(coded("EBUSY", "Transfer station is shutting down"));
        }
        if inner.clearing {
            let _ = fs::remove_dir_all(&cache_dir);
            return Err(coded("EBUSY", "Transfer station is being cleared"));
        }
        let staging_bytes = inner
            .staging
            .values()
            .map(|handle| handle.size)
            .sum::<u64>();
        let used = inner.entries.iter().map(|value| value.size).sum::<u64>();
        if !quota_allows(used, staging_bytes, entry.size, inner.settings.quota_bytes) {
            let _ = fs::remove_dir_all(&cache_dir);
            return Err(quota_error(
                used,
                staging_bytes,
                entry.size,
                inner.settings.quota_bytes,
            ));
        }
        inner.entries.push(entry.clone());
        if let Err(error) = persist::save_index(&inner.station_dir, &inner.entries) {
            inner.entries.pop();
            drop(inner);
            let _ = fs::remove_dir_all(&cache_dir);
            return Err(error);
        }
        send_event(
            &mut inner,
            &TransferEvent::EntryUpdated {
                entry: entry.clone(),
            },
        );
        Ok(entry)
    }

    fn reserve_and_queue_fetch(
        self: &Arc<Self>,
        entry: TransferEntry,
        cache_already_present: bool,
    ) -> Result<TransferEntry, String> {
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = self.reserve_entry(entry, cache_already_present)?;
        if let Err(error) = self.queue_fetch(&entry) {
            self.finish_job_for_entry_without_job(
                &entry.id,
                EntryStatus::Error,
                Some(TransferError::new(
                    split_message(&error).0,
                    split_message(&error).1,
                )),
            );
            return Err(error);
        }
        Ok(entry)
    }

    pub async fn add_remote(
        self: &Arc<Self>,
        connection_id: String,
        paths: Vec<String>,
    ) -> Result<AddResult, String> {
        if paths.is_empty() {
            return Err(coded("EINVAL", "No remote paths were provided"));
        }
        let state = self.state()?;
        let (_ssh, sftp) = commands::connection(&state, &connection_id)
            .await
            .map_err(session_error)?;
        let mut added = Vec::new();
        let mut rejects = Vec::new();
        for path in paths {
            match self.add_remote_one(&connection_id, &sftp, &path).await {
                Ok(entry) => {
                    added.push(entry);
                }
                Err(error) => rejects.push(rejected(&path, error)),
            }
        }
        Ok(AddResult {
            added,
            rejected: rejects,
        })
    }

    async fn add_remote_one(
        self: &Arc<Self>,
        connection_id: &str,
        sftp: &russh_sftp::client::SftpSession,
        path: &str,
    ) -> Result<TransferEntry, String> {
        let path = path.trim();
        if path.is_empty() || path.contains('\0') {
            return Err(coded("EINVAL", "Remote path must not be empty"));
        }
        let metadata = remote_stat_optional(sftp, path)
            .await?
            .ok_or_else(|| coded("ENOENT", format!("{path}: no such file")))?;
        if metadata.is_symlink() {
            return Err(coded(
                "EINVAL",
                format!("{path} is a symbolic link; links are not supported"),
            ));
        }
        if metadata.is_dir() {
            return Err(coded(
                "EINVAL",
                format!("{path} is a directory; folders are not supported"),
            ));
        }
        let name = safe_file_name(&remote_basename(path));
        let entry = TransferEntry {
            id: new_id("entry"),
            name: name.clone(),
            size: metadata.len(),
            source_kind: SourceKind::Remote,
            source_path: path.to_string(),
            connection_id: Some(connection_id.to_string()),
            status: EntryStatus::Fetching,
            error: None,
            cache_file: name,
            created_at: now_ms(),
            updated_at: now_ms(),
            deliveries: Vec::new(),
        };
        self.reserve_and_queue_fetch(entry, false)
    }

    pub fn add_local_native(self: &Arc<Self>, paths: Vec<String>) -> Result<AddResult, String> {
        self.add_local_paths(paths, true)
    }

    pub fn add_local_virtual(self: &Arc<Self>, paths: Vec<String>) -> Result<AddResult, String> {
        self.add_local_paths(paths, false)
    }

    fn add_local_paths(
        self: &Arc<Self>,
        paths: Vec<String>,
        native: bool,
    ) -> Result<AddResult, String> {
        if paths.is_empty() {
            return Err(coded("EINVAL", "No local paths were provided"));
        }
        let mut added = Vec::new();
        let mut rejects = Vec::new();
        for path in paths {
            let result = if native {
                validate_native_source(&path).map(|(value, size)| {
                    (
                        SourceKind::LocalNative,
                        value.to_string_lossy().into_owned(),
                        value,
                        size,
                    )
                })
            } else {
                validate_virtual_source(&path)
                    .map(|(display, value, size)| (SourceKind::LocalVirtual, display, value, size))
            };
            let (kind, display, _native_path, size) = match result {
                Ok(value) => value,
                Err(error) => {
                    rejects.push(rejected(&path, error));
                    continue;
                }
            };
            let name = safe_file_name(&remote_basename(&display.replace('\\', "/")));
            let entry = TransferEntry {
                id: new_id("entry"),
                name: name.clone(),
                size,
                source_kind: kind,
                source_path: display,
                connection_id: None,
                status: EntryStatus::Fetching,
                error: None,
                cache_file: name,
                created_at: now_ms(),
                updated_at: now_ms(),
                deliveries: Vec::new(),
            };
            match self.reserve_and_queue_fetch(entry, false) {
                Ok(entry) => added.push(entry),
                Err(error) => rejects.push(rejected(&path, error)),
            }
        }
        Ok(AddResult {
            added,
            rejected: rejects,
        })
    }

    fn finish_job_for_entry_without_job(
        &self,
        entry_id: &str,
        status: EntryStatus,
        error: Option<TransferError>,
    ) {
        let mut inner = self.inner();
        let clone = {
            let Some(entry) = inner.entries.iter_mut().find(|entry| entry.id == entry_id) else {
                return;
            };
            entry.status = status;
            entry.error = error;
            entry.updated_at = now_ms();
            entry.clone()
        };
        let _ = persist::save_index(&inner.station_dir, &inner.entries);
        send_event(&mut inner, &TransferEvent::EntryUpdated { entry: clone });
    }

    fn host_lock(&self, host: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .host_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks
            .entry(host.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn queue_fetch(self: &Arc<Self>, entry: &TransferEntry) -> Result<JobView, String> {
        let host = entry
            .connection_id
            .clone()
            .unwrap_or_else(|| "local".to_string());
        let job_id = new_id("job");
        let now = now_ms();
        let view = JobView {
            id: job_id.clone(),
            entry_id: entry.id.clone(),
            kind: JobKind::Fetch,
            connection_id: entry.connection_id.clone(),
            state: JobState::Queued,
            bytes: 0,
            total: entry.size,
            error: None,
            batch_id: None,
            created_at: now,
            updated_at: now,
        };
        {
            let mut inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            inner.jobs.insert(
                job_id.clone(),
                JobRecord {
                    view: view.clone(),
                    cancel: Arc::new(AtomicBool::new(false)),
                    target: JobTarget::Fetch {
                        entry_id: entry.id.clone(),
                    },
                },
            );
            send_event(&mut inner, &TransferEvent::JobState { job: view.clone() });
        }
        self.spawn_job(job_id, host);
        Ok(view)
    }

    fn spawn_job(self: &Arc<Self>, job_id: String, host: String) {
        let manager = Arc::clone(self);
        self.active_tasks.fetch_add(1, Ordering::AcqRel);
        let guard = ActiveTaskGuard(Arc::clone(&manager));
        // RuntimeHandle::spawn enters the Tauri runtime before tokio::spawn.
        // This is safe from sync commands, the main thread and plain std
        // threads, unlike bare tokio::spawn. The guard decrements even if the
        // runtime drops the future before it starts.
        let _ = self.runtime.spawn(async move {
            let _guard = guard;
            manager.run_job(job_id, host).await;
        });
    }

    async fn run_job(self: Arc<Self>, job_id: String, host: String) {
        let host_lock = self.host_lock(&host);
        let _host_guard = host_lock.lock().await;
        let Ok(_permit) = self.global.clone().acquire_owned().await else {
            return;
        };
        if !self.mark_running(&job_id) {
            return;
        }
        let kind = {
            let inner = self.inner();
            inner.jobs.get(&job_id).map(|record| record.view.kind)
        };
        match kind {
            Some(JobKind::Fetch) => engine::run_fetch(self.clone(), &job_id).await,
            Some(JobKind::Send) => engine::run_send(self.clone(), &job_id).await,
            None => {}
        }
    }

    fn mark_running(&self, job_id: &str) -> bool {
        let mut inner = self.inner();
        if inner.closed {
            return false;
        }
        let Some(record) = inner.jobs.get_mut(job_id) else {
            return false;
        };
        if record.view.state.is_terminal() || record.cancel.load(Ordering::Acquire) {
            return false;
        }
        record.view.state = JobState::Running;
        record.view.updated_at = now_ms();
        let view = record.view.clone();
        let entry_id = record.view.entry_id.clone();
        let is_send = record.view.kind == JobKind::Send;
        let mut entry_event = None;
        if is_send {
            if let Some(entry) = inner.entries.iter_mut().find(|entry| entry.id == entry_id) {
                entry.status = EntryStatus::Sending;
                entry.updated_at = now_ms();
                entry_event = Some(entry.clone());
            }
        }
        send_event(&mut inner, &TransferEvent::JobState { job: view });
        if let Some(entry) = entry_event {
            let _ = persist::save_index(&inner.station_dir, &inner.entries);
            send_event(&mut inner, &TransferEvent::EntryUpdated { entry });
        }
        true
    }

    pub(crate) fn job_target(&self, job_id: &str) -> Option<(JobTarget, Arc<AtomicBool>)> {
        let inner = self.inner();
        inner
            .jobs
            .get(job_id)
            .map(|record| (record.target.clone(), record.cancel.clone()))
    }

    pub(crate) fn job_active(&self, job_id: &str) -> bool {
        let inner = self.inner();
        inner
            .jobs
            .get(job_id)
            .is_some_and(|record| !record.view.state.is_terminal())
    }

    pub(crate) fn entry_clone(&self, entry_id: &str) -> Option<TransferEntry> {
        self.inner()
            .entries
            .iter()
            .find(|entry| entry.id == entry_id)
            .cloned()
    }

    pub(crate) fn progress(&self, job_id: &str, bytes: u64) {
        let mut inner = self.inner();
        let Some(record) = inner.jobs.get_mut(job_id) else {
            return;
        };
        if record.view.state != JobState::Running || record.cancel.load(Ordering::Acquire) {
            return;
        }
        record.view.bytes = bytes.min(record.view.total);
        record.view.updated_at = now_ms();
        let view = record.view.clone();
        send_event(&mut inner, &TransferEvent::JobProgress { job: view });
    }

    pub(crate) fn fetch_size_allowed(&self, entry_id: &str, actual: u64) -> Result<(), String> {
        let inner = self.inner();
        let staging = inner
            .staging
            .values()
            .map(|handle| handle.size)
            .sum::<u64>();
        let used = inner
            .entries
            .iter()
            .filter(|entry| entry.id != entry_id)
            .map(|entry| entry.size)
            .sum::<u64>();
        if quota_allows(used, staging, actual, inner.settings.quota_bytes) {
            Ok(())
        } else {
            Err(quota_error(
                used,
                staging,
                actual,
                inner.settings.quota_bytes,
            ))
        }
    }

    pub(crate) fn finish_job(
        &self,
        job_id: &str,
        state: JobState,
        error: Option<TransferError>,
        actual_size: Option<u64>,
    ) -> bool {
        let mut inner = self.inner();
        let Some(record) = inner.jobs.get_mut(job_id) else {
            return false;
        };
        if record.view.state.is_terminal() {
            return false;
        }
        let entry_id = record.view.entry_id.clone();
        let kind = record.view.kind;
        let batch_id = record.view.batch_id.clone();
        let target = record.target.clone();
        record.view.state = state;
        record.view.error = error.clone();
        record.view.updated_at = now_ms();
        if state == JobState::Done {
            record.view.bytes = record.view.total;
        }
        let job_view = record.view.clone();

        let mut entry_event = None;
        let station_dir = inner.station_dir.clone();
        if let Some(entry) = inner.entries.iter_mut().find(|entry| entry.id == entry_id) {
            match kind {
                JobKind::Fetch => match state {
                    JobState::Done => {
                        entry.status = EntryStatus::Ready;
                        entry.error = None;
                        if let Some(size) = actual_size {
                            entry.size = size;
                        }
                        // A completed fetch always has a cache file now.
                        let _ = fs::remove_file(cache_temp_path(&station_dir, &entry.id, job_id));
                    }
                    _ => {
                        entry.status = EntryStatus::Error;
                        entry.error = error.clone().or_else(|| {
                            Some(TransferError::new("cancelled", "Fetch did not complete"))
                        });
                        let _ = fs::remove_file(cache_temp_path(&station_dir, &entry.id, job_id));
                    }
                },
                JobKind::Send => {
                    if state == JobState::Done {
                        entry.status = EntryStatus::Ready;
                        entry.error = None;
                        if let JobTarget::Send {
                            target_dir,
                            target_path,
                            name,
                            ..
                        } = &target
                        {
                            entry.deliveries.push(Delivery {
                                connection_id: job_view.connection_id.clone().unwrap_or_default(),
                                target_dir: target_dir.clone(),
                                target_path: target_path.clone(),
                                name: name.clone(),
                                completed_at: now_ms(),
                                status: DeliveryStatus::Delivered,
                            });
                        }
                    } else {
                        // If the cache itself disappeared, report Missing; otherwise
                        // a failed send stays Ready so it can be planned again.
                        let cache = cache_path(&station_dir, &entry.id, &entry.cache_file);
                        entry.status = if cache.is_file() {
                            EntryStatus::Ready
                        } else {
                            EntryStatus::Missing
                        };
                        entry.error = error.clone();
                    }
                }
            }
            entry.updated_at = now_ms();
            entry_event = Some(entry.clone());
        }

        let mut batch_done = None;
        if let Some(batch_id) = batch_id {
            if let Some(batch) = inner.batches.get_mut(&batch_id) {
                match state {
                    JobState::Done => batch.succeeded += 1,
                    JobState::Cancelled => batch.cancelled += 1,
                    _ => batch.failed += 1,
                }
            }
            let finished = {
                let Some(batch) = inner.batches.get(&batch_id) else {
                    return false;
                };
                let all_done = batch.job_ids.iter().all(|id| {
                    inner
                        .jobs
                        .get(id)
                        .map(|record| record.view.state.is_terminal())
                        .unwrap_or(true)
                });
                if all_done {
                    Some((
                        batch.succeeded,
                        batch.failed,
                        batch.cancelled,
                        batch.skipped,
                    ))
                } else {
                    None
                }
            };
            if let Some((succeeded, failed, cancelled, skipped)) = finished {
                inner.batches.remove(&batch_id);
                batch_done = Some(TransferEvent::BatchDone {
                    batch_id,
                    succeeded,
                    failed,
                    cancelled,
                    skipped,
                });
            }
        }

        let _ = persist::save_index(&inner.station_dir, &inner.entries);
        send_event(&mut inner, &TransferEvent::JobState { job: job_view });
        if let Some(entry) = entry_event {
            send_event(&mut inner, &TransferEvent::EntryUpdated { entry });
        }
        if let Some(event) = batch_done {
            send_event(&mut inner, &event);
        }
        true
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let cancel = {
            let inner = self.inner();
            let Some(record) = inner.jobs.get(job_id) else {
                return false;
            };
            if record.view.state.is_terminal() {
                return false;
            }
            record.cancel.store(true, Ordering::Release);
            record.cancel.clone()
        };
        let _ = cancel;
        self.finish_job(
            job_id,
            JobState::Cancelled,
            Some(TransferError::new("cancelled", "Transfer cancelled")),
            None,
        )
    }

    pub fn cancel_batch(&self, batch_id: &str) -> usize {
        let job_ids = {
            let inner = self.inner();
            inner
                .batches
                .get(batch_id)
                .map(|batch| batch.job_ids.iter().cloned().collect::<Vec<_>>())
                .unwrap_or_default()
        };
        job_ids
            .iter()
            .filter(|job_id| self.cancel_job(job_id))
            .count()
    }

    pub async fn retry_fetch(self: &Arc<Self>, entry_id: &str) -> Result<JobView, String> {
        let entry = self
            .entry_clone(entry_id)
            .ok_or_else(|| coded("ENOENT", "Transfer entry not found"))?;
        if entry.status == EntryStatus::Ready {
            return Err(coded("EINVAL", "Entry is already ready"));
        }
        if entry.source_kind == SourceKind::LocalStaged {
            return Err(coded(
                "EINVAL",
                "A staged local entry cannot be fetched again",
            ));
        }
        {
            let inner = self.inner();
            if inner
                .jobs
                .values()
                .any(|job| job.view.entry_id == entry_id && !job.view.state.is_terminal())
            {
                return Err(coded("EBUSY", "Entry already has an active transfer"));
            }
        }
        if let Some(connection_id) = &entry.connection_id {
            let state = self.state()?;
            let (_, sftp) = commands::connection(&state, connection_id)
                .await
                .map_err(session_error)?;
            let metadata = remote_stat_optional(&sftp, &entry.source_path)
                .await?
                .ok_or_else(|| coded("ENOENT", "Remote source no longer exists"))?;
            if metadata.is_dir() || metadata.is_symlink() {
                return Err(coded("EINVAL", "Remote source is no longer a file"));
            }
        } else {
            match entry.source_kind {
                SourceKind::LocalNative => {
                    validate_native_source(&entry.source_path)?;
                }
                SourceKind::LocalVirtual => {
                    validate_virtual_source(&entry.source_path)?;
                }
                _ => {}
            }
        }
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let mut inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            let clone = {
                let Some(entry) = inner.entries.iter_mut().find(|value| value.id == entry_id)
                else {
                    return Err(coded("ENOENT", "Transfer entry not found"));
                };
                if entry.status == EntryStatus::Ready {
                    return Err(coded("EINVAL", "Entry is already ready"));
                }
                entry.status = EntryStatus::Fetching;
                entry.error = None;
                entry.updated_at = now_ms();
                entry.clone()
            };
            let _ = persist::save_index(&inner.station_dir, &inner.entries);
            send_event(&mut inner, &TransferEvent::EntryUpdated { entry: clone });
        }
        let entry = self
            .entry_clone(entry_id)
            .ok_or_else(|| coded("ENOENT", "Transfer entry not found"))?;
        self.queue_fetch(&entry)
    }

    pub async fn plan_send(
        self: &Arc<Self>,
        connection_id: String,
        target_dir: String,
        entry_ids: Vec<String>,
    ) -> Result<SendPlan, String> {
        if entry_ids.is_empty() {
            return Err(coded("EINVAL", "No entries were selected"));
        }
        let target_dir = normalize_remote_dir(&target_dir)?;
        let state = self.state()?;
        let (_ssh, sftp) = commands::connection(&state, &connection_id)
            .await
            .map_err(session_error)?;
        let target_meta = remote_stat_optional(&sftp, &target_dir)
            .await?
            .ok_or_else(|| {
                coded(
                    "ENOENT",
                    format!("{target_dir}: target directory not found"),
                )
            })?;
        if target_meta.is_symlink() || !target_meta.is_dir() {
            return Err(coded(
                "EINVAL",
                format!("{target_dir} is not a plain remote directory"),
            ));
        }
        let entries = {
            let inner = self.inner();
            let mut seen = HashSet::new();
            let mut selected = Vec::new();
            for id in entry_ids {
                if !seen.insert(id.clone()) {
                    continue;
                }
                let entry = inner
                    .entries
                    .iter()
                    .find(|entry| entry.id == id)
                    .cloned()
                    .ok_or_else(|| coded("ENOENT", format!("Transfer entry {id} not found")))?;
                if entry.status != EntryStatus::Ready {
                    return Err(coded(
                        "EINVAL",
                        format!("Transfer entry {} is not ready", entry.name),
                    ));
                }
                let cache = cache_path(&inner.station_dir, &entry.id, &entry.cache_file);
                let valid = fs::symlink_metadata(&cache)
                    .map(|metadata| {
                        metadata.is_file()
                            && !crate::local_fs::is_link_like(&metadata)
                            && metadata.len() == entry.size
                    })
                    .unwrap_or(false);
                if !valid {
                    return Err(coded(
                        "ENOENT",
                        format!("Cached copy for {} is missing", entry.name),
                    ));
                }
                selected.push(entry);
            }
            selected
        };

        let mut items = Vec::with_capacity(entries.len());
        for entry in entries {
            let name = validate_target_name(&entry.name)?;
            let target_path = join_remote(&target_dir, &name);
            let metadata = remote_stat_optional(&sftp, &target_path).await?;
            let kind = metadata.as_ref().map(target_kind);
            let exists = metadata.is_some();
            let mut suggestion = suggested_name(&name, 1);
            if exists {
                for attempt in 1..=MAX_PLAN_SUGGESTIONS {
                    let candidate = suggested_name(&name, attempt);
                    let path = join_remote(&target_dir, &candidate);
                    if remote_stat_optional(&sftp, &path).await?.is_none() {
                        suggestion = candidate;
                        break;
                    }
                    suggestion = candidate;
                }
            }
            items.push(SendPlanItem {
                entry_id: entry.id,
                name,
                size: entry.size,
                target_path,
                exists,
                kind,
                suggested_name: suggestion,
                overwrite_allowed: !matches!(kind, Some(TargetKind::Dir) | Some(TargetKind::Other)),
            });
        }
        let plan_id = new_id("plan");
        {
            let mut inner = self.inner();
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            inner.plans.insert(
                plan_id.clone(),
                StoredPlan {
                    connection_id: connection_id.clone(),
                    target_dir: target_dir.clone(),
                    items: items.clone(),
                    created_at: now_ms(),
                },
            );
        }
        Ok(SendPlan {
            plan_id,
            connection_id,
            target_dir,
            items,
        })
    }

    pub fn execute_send(
        self: &Arc<Self>,
        plan_id: &str,
        decisions: Vec<SendDecision>,
    ) -> Result<BatchStarted, String> {
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let plan = {
            let inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            inner
                .plans
                .get(plan_id)
                .map(|plan| StoredPlan {
                    connection_id: plan.connection_id.clone(),
                    target_dir: plan.target_dir.clone(),
                    items: plan.items.clone(),
                    created_at: plan.created_at,
                })
                .ok_or_else(|| coded("ENOENT", "Send plan not found or already executed"))?
        };
        let mut by_entry = HashMap::new();
        let valid_ids = plan
            .items
            .iter()
            .map(|item| item.entry_id.clone())
            .collect::<HashSet<_>>();
        for decision in decisions {
            if !valid_ids.contains(&decision.entry_id) {
                return Err(coded(
                    "EINVAL",
                    format!("Decision for unknown entry {}", decision.entry_id),
                ));
            }
            by_entry.insert(decision.entry_id.clone(), decision);
        }

        let entries = {
            let inner = self.inner();
            let mut map = HashMap::new();
            for item in &plan.items {
                let entry = inner
                    .entries
                    .iter()
                    .find(|entry| entry.id == item.entry_id)
                    .cloned()
                    .ok_or_else(|| coded("ENOENT", format!("Entry {} not found", item.entry_id)))?;
                if entry.status != EntryStatus::Ready {
                    return Err(coded(
                        "EINVAL",
                        format!("Entry {} is not ready", entry.name),
                    ));
                }
                let cache = cache_path(&inner.station_dir, &entry.id, &entry.cache_file);
                let valid = fs::symlink_metadata(&cache)
                    .map(|metadata| {
                        metadata.is_file()
                            && !crate::local_fs::is_link_like(&metadata)
                            && metadata.len() == entry.size
                    })
                    .unwrap_or(false);
                if !valid {
                    return Err(coded(
                        "ENOENT",
                        format!("Cached copy for {} is missing or changed", entry.name),
                    ));
                }
                map.insert(entry.id.clone(), entry);
            }
            map
        };

        let mut planned = Vec::new();
        let mut skipped = 0u32;
        for item in &plan.items {
            let decision = by_entry.get(&item.entry_id);
            let resolved = resolve_send_decision(
                item.exists,
                item.kind,
                decision,
                &item.name,
                &item.suggested_name,
            )?;
            let Some(resolved) = resolved else {
                skipped += 1;
                continue;
            };
            let target_path = join_remote(&plan.target_dir, &resolved.name);
            planned.push((item.entry_id.clone(), resolved, target_path));
        }

        let batch_id = new_id("batch");
        let mut job_ids = Vec::new();
        let now = now_ms();
        {
            let mut inner = self.inner();
            let mut batch = BatchRecord {
                skipped,
                job_ids: HashSet::new(),
                succeeded: 0,
                failed: 0,
                cancelled: 0,
            };
            for (entry_id, resolved, target_path) in planned {
                let entry = entries
                    .get(&entry_id)
                    .ok_or_else(|| coded("ENOENT", "Entry disappeared"))?;
                let job_id = new_id("job");
                let view = JobView {
                    id: job_id.clone(),
                    entry_id: entry_id.clone(),
                    kind: JobKind::Send,
                    connection_id: Some(plan.connection_id.clone()),
                    state: JobState::Queued,
                    bytes: 0,
                    total: entry.size,
                    error: None,
                    batch_id: Some(batch_id.clone()),
                    created_at: now,
                    updated_at: now,
                };
                inner.jobs.insert(
                    job_id.clone(),
                    JobRecord {
                        view: view.clone(),
                        cancel: Arc::new(AtomicBool::new(false)),
                        target: JobTarget::Send {
                            entry_id: entry_id.clone(),
                            connection_id: plan.connection_id.clone(),
                            target_dir: plan.target_dir.clone(),
                            target_path,
                            name: resolved.name,
                            overwrite: resolved.overwrite,
                        },
                    },
                );
                batch.job_ids.insert(job_id.clone());
                job_ids.push(job_id.clone());
                send_event(&mut inner, &TransferEvent::JobState { job: view });
            }
            if job_ids.is_empty() {
                let event = TransferEvent::BatchDone {
                    batch_id: batch_id.clone(),
                    succeeded: 0,
                    failed: 0,
                    cancelled: 0,
                    skipped,
                };
                send_event(&mut inner, &event);
            } else {
                inner.batches.insert(batch_id.clone(), batch);
            }
            inner.plans.remove(plan_id);
        }
        for job_id in &job_ids {
            self.spawn_job(job_id.clone(), plan.connection_id.clone());
        }
        Ok(BatchStarted { batch_id, job_ids })
    }

    pub fn stage_begin(&self, name: &str, size: u64) -> Result<StagingBegin, String> {
        if size > MAX_STAGE_BYTES {
            return Err(coded(
                "ETOOLARGE",
                format!("size={size} maxBytes={MAX_STAGE_BYTES} (staged upload limit)"),
            ));
        }
        let safe = safe_file_name(name);
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut inner = self.inner();
        if inner.closed {
            return Err(coded("EBUSY", "Transfer station is shutting down"));
        }
        if inner.clearing {
            return Err(coded("EBUSY", "Transfer station is being cleared"));
        }
        let used = inner.entries.iter().map(|entry| entry.size).sum::<u64>();
        let staging = inner
            .staging
            .values()
            .map(|handle| handle.size)
            .sum::<u64>();
        if !quota_allows(used, staging, size, inner.settings.quota_bytes) {
            return Err(quota_error(used, staging, size, inner.settings.quota_bytes));
        }
        let staging_id = new_id("stage");
        let dir = staging_root(&inner.station_dir).join(&staging_id);
        fs::create_dir_all(&dir)
            .map_err(|error| localfs_error("create staging directory", &dir, error))?;
        let path = dir.join(format!("{STAGING_FILE_PREFIX}{staging_id}"));
        fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&path)
            .map_err(|error| localfs_error("create staging file", &path, error))?;
        inner.staging.insert(
            staging_id.clone(),
            StagingHandle {
                staging_id: staging_id.clone(),
                name: safe.clone(),
                size,
                received: 0,
                path,
            },
        );
        Ok(StagingBegin {
            staging_id,
            name: safe,
            size,
        })
    }

    pub fn stage_chunk(&self, staging_id: &str, base64: &str) -> Result<StagingChunk, String> {
        use base64::Engine;
        if base64.len() > STAGE_CHUNK_BASE64 {
            return Err(coded(
                "ETOOLARGE",
                format!("base64 chunk exceeds {STAGE_CHUNK_BYTES} bytes"),
            ));
        }
        let data = base64::engine::general_purpose::STANDARD
            .decode(base64)
            .map_err(|error| coded("EINVAL", format!("Invalid base64 chunk: {error}")))?;
        if data.len() > STAGE_CHUNK_BYTES {
            return Err(coded(
                "ETOOLARGE",
                format!("decoded chunk exceeds {STAGE_CHUNK_BYTES} bytes"),
            ));
        }
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (path, expected, received) = {
            let inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            let handle = inner
                .staging
                .get(staging_id)
                .ok_or_else(|| coded("ENOENT", "Staging upload not found"))?;
            (handle.path.clone(), handle.size, handle.received)
        };
        let next = received.saturating_add(data.len() as u64);
        if next > expected {
            return Err(coded("EINVAL", "Staging upload received too many bytes"));
        }
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .map_err(|error| localfs_error("open staging file", &path, error))?;
        file.write_all(&data)
            .and_then(|_| file.flush())
            .map_err(|error| localfs_error("write staging file", &path, error))?;
        let mut inner = self.inner();
        let Some(handle) = inner.staging.get_mut(staging_id) else {
            return Err(coded("ENOENT", "Staging upload not found"));
        };
        if handle.received != received {
            return Err(coded("EBUSY", "Staging upload changed during write"));
        }
        handle.received = next;
        Ok(StagingChunk { received: next })
    }

    pub fn stage_finish(&self, staging_id: &str) -> Result<TransferEntry, String> {
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (handle, station_dir) = {
            let inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            let handle = inner
                .staging
                .get(staging_id)
                .map(|handle| StagingHandle {
                    staging_id: handle.staging_id.clone(),
                    name: handle.name.clone(),
                    size: handle.size,
                    received: handle.received,
                    path: handle.path.clone(),
                })
                .ok_or_else(|| coded("ENOENT", "Staging upload not found"))?;
            (handle, inner.station_dir.clone())
        };
        if handle.received != handle.size {
            return Err(coded(
                "validation",
                format!(
                    "Staging upload received {} of {} bytes",
                    handle.received, handle.size
                ),
            ));
        }
        {
            let inner = self.inner();
            let used = inner.entries.iter().map(|value| value.size).sum::<u64>();
            let staging_after = inner
                .staging
                .values()
                .filter(|value| value.staging_id != staging_id)
                .map(|value| value.size)
                .sum::<u64>();
            if !quota_allows(used, staging_after, handle.size, inner.settings.quota_bytes) {
                return Err(quota_error(
                    used,
                    staging_after,
                    handle.size,
                    inner.settings.quota_bytes,
                ));
            }
        }
        let entry_id = new_id("entry");
        let entry = TransferEntry {
            id: entry_id.clone(),
            name: handle.name.clone(),
            size: handle.size,
            source_kind: SourceKind::LocalStaged,
            source_path: handle.name.clone(),
            connection_id: None,
            status: EntryStatus::Ready,
            error: None,
            cache_file: handle.name.clone(),
            created_at: now_ms(),
            updated_at: now_ms(),
            deliveries: Vec::new(),
        };
        let cache_dir = entry_dir(&station_dir, &entry_id);
        fs::create_dir_all(&cache_dir)
            .map_err(|error| localfs_error("create cache directory", &cache_dir, error))?;
        let destination = cache_dir.join(&handle.name);
        if let Err(error) = fs::rename(&handle.path, &destination) {
            fs::copy(&handle.path, &destination).map_err(|copy_error| {
                localfs_error(
                    "move staged file",
                    &destination,
                    if copy_error.kind() == std::io::ErrorKind::PermissionDenied {
                        copy_error
                    } else {
                        error
                    },
                )
            })?;
            let _ = fs::remove_file(&handle.path);
        }
        let mut inner = self.inner();
        inner.entries.push(entry.clone());
        inner.staging.remove(staging_id);
        let _ = fs::remove_file(&handle.path);
        let _ = fs::remove_dir(handle.path.parent().unwrap_or(&cache_dir));
        if let Err(error) = persist::save_index(&inner.station_dir, &inner.entries) {
            inner.entries.pop();
            drop(inner);
            let _ = fs::remove_dir_all(&cache_dir);
            return Err(error);
        }
        send_event(
            &mut inner,
            &TransferEvent::EntryUpdated {
                entry: entry.clone(),
            },
        );
        Ok(entry)
    }

    pub fn stage_abort(&self, staging_id: &str) -> StagingAbort {
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut inner = self.inner();
        if inner.clearing {
            return StagingAbort { removed: false };
        }
        let Some(handle) = inner.staging.remove(staging_id) else {
            return StagingAbort { removed: false };
        };
        drop(inner);
        let removed = fs::remove_dir_all(handle.path.parent().unwrap_or(&handle.path)).is_ok();
        StagingAbort { removed }
    }

    pub fn remove_entry(&self, entry_id: &str) -> Result<bool, String> {
        let _site = self
            .site_ops
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = {
            let inner = self.inner();
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is being cleared"));
            }
            if inner
                .jobs
                .values()
                .any(|job| job.view.entry_id == entry_id && !job.view.state.is_terminal())
            {
                return Err(coded("EBUSY", "Entry has an active transfer"));
            }
            inner
                .entries
                .iter()
                .find(|entry| entry.id == entry_id)
                .cloned()
                .ok_or_else(|| coded("ENOENT", "Transfer entry not found"))?
        };
        let dir = entry_dir(&self.station_dir(), &entry.id);
        if dir.exists() {
            fs::remove_dir_all(&dir)
                .map_err(|error| localfs_error("remove cache directory", &dir, error))?;
        }
        let mut inner = self.inner();
        let Some(position) = inner.entries.iter().position(|value| value.id == entry_id) else {
            return Ok(false);
        };
        inner.entries.remove(position);
        inner.jobs.retain(|_, job| job.view.entry_id != entry_id);
        persist::save_index(&inner.station_dir, &inner.entries)?;
        send_event(
            &mut inner,
            &TransferEvent::EntryRemoved {
                entry_id: entry_id.to_string(),
            },
        );
        Ok(true)
    }

    pub async fn clear(&self, cancel_running: bool) -> Result<u64, String> {
        let station = {
            let mut inner = self.inner();
            if inner.closed {
                return Err(coded("EBUSY", "Transfer station is shutting down"));
            }
            if inner.clearing {
                return Err(coded("EBUSY", "Transfer station is already being cleared"));
            }
            let has_active = inner.jobs.values().any(|job| !job.view.state.is_terminal());
            let staging_active = !inner.staging.is_empty();
            if (has_active || staging_active) && !cancel_running {
                return Err(coded(
                    "EBUSY",
                    "Active transfers or staging uploads are still running; confirm cancellation to clear",
                ));
            }
            inner.clearing = true;
            inner.station_dir.clone()
        };

        // Wait for an add/stage/execute already holding `site_ops` to finish.
        // New operations observe `clearing` and refuse to start.
        {
            let _site = self
                .site_ops
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }

        let job_ids = {
            let inner = self.inner();
            inner
                .jobs
                .iter()
                .filter(|(_, job)| !job.view.state.is_terminal())
                .map(|(id, job)| {
                    job.cancel.store(true, Ordering::Release);
                    id.clone()
                })
                .collect::<Vec<_>>()
        };
        for job_id in job_ids {
            // Marks the job terminal so queued jobs exit before acquiring a
            // slot. The engine still stops at its next cancellation check.
            self.finish_job(
                &job_id,
                JobState::Cancelled,
                Some(TransferError::new(
                    "cancelled",
                    "Transfer cancelled by clear",
                )),
                None,
            );
        }

        let deadline = Instant::now() + CLEAR_WAIT_TIMEOUT;
        while self.active_tasks.load(Ordering::Acquire) > 0 {
            if Instant::now() >= deadline {
                self.inner().clearing = false;
                return Err(coded(
                    "EBUSY",
                    "Transfers did not stop in time; the cache was not cleared",
                ));
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let removed = self.inner().entries.len() as u64;
        let fs_station = station.clone();
        if let Err(error) = tokio::task::spawn_blocking(move || clear_cache_files(&fs_station))
            .await
            .map_err(|error| coded("localfs", format!("Clear task failed: {error}")))
            .and_then(|result| result)
        {
            self.inner().clearing = false;
            return Err(error);
        }

        let mut inner = self.inner();
        if inner.station_dir != station {
            inner.clearing = false;
            return Err(coded("EBUSY", "Transfer station changed while clearing"));
        }
        inner.entries.clear();
        inner.jobs.clear();
        inner.batches.clear();
        inner.plans.clear();
        inner.staging.clear();
        inner.clearing = false;
        send_event(&mut inner, &TransferEvent::Cleared { entries: removed });
        Ok(removed)
    }

    pub fn on_connection_closed(&self, connection_id: &str) {
        let job_ids = {
            let inner = self.inner();
            inner
                .jobs
                .iter()
                .filter(|(_, job)| {
                    !job.view.state.is_terminal()
                        && job.view.connection_id.as_deref() == Some(connection_id)
                })
                .map(|(id, job)| {
                    job.cancel.store(true, Ordering::Release);
                    id.clone()
                })
                .collect::<Vec<_>>()
        };
        for job_id in job_ids {
            self.finish_job(
                &job_id,
                JobState::Failed,
                Some(TransferError::new(
                    "sftp",
                    format!("SSH connection {connection_id} closed during transfer"),
                )),
                None,
            );
        }
    }

    pub fn shutdown_blocking(&self) {
        let job_ids = {
            let mut inner = self.inner();
            inner.closed = true;
            inner
                .jobs
                .iter()
                .filter(|(_, job)| !job.view.state.is_terminal())
                .map(|(id, job)| {
                    job.cancel.store(true, Ordering::Release);
                    id.clone()
                })
                .collect::<Vec<_>>()
        };
        for job_id in job_ids {
            self.finish_job(
                &job_id,
                JobState::Interrupted,
                Some(TransferError::interrupted()),
                None,
            );
        }
        let station = self.station_dir();
        let _ = persist::reset_staging(&station);
        persist::cleanup_internal_temp_files(&station);
        let entries = self.inner().entries.clone();
        let _ = persist::save_index(&station, &entries);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::paths::index_path;

    #[test]
    fn ids_are_unique_and_prefixed() {
        let a = new_id("job");
        let b = new_id("job");
        assert!(a.starts_with("job-"));
        assert_ne!(a, b);
    }

    #[test]
    fn plan_suggestions_stay_within_safe_name_limit() {
        let long = format!("{}.txt", "a".repeat(paths::MAX_SAFE_NAME_CHARS));
        let safe = safe_file_name(&long);
        assert!(safe.chars().count() <= paths::MAX_SAFE_NAME_CHARS);
    }

    #[test]
    fn station_directory_switch_loads_an_independent_site_and_preserves_the_old_one() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-sites-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        let manager = TransferManager::new(&app).unwrap();
        let site_one = manager.settings().station_dir;
        let entry = TransferEntry {
            id: new_id("entry"),
            name: "saved.bin".into(),
            size: 1,
            source_kind: SourceKind::LocalNative,
            source_path: r"C:\tmp\saved.bin".into(),
            connection_id: None,
            status: EntryStatus::Error,
            error: Some(TransferError::new("cancelled", "test seed")),
            cache_file: "saved.bin".into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::new(),
        };
        manager.reserve_entry(entry, false).unwrap();
        let site_two = app.join("second-site");
        manager
            .set_settings(Some(site_two.to_string_lossy().into_owned()), None)
            .unwrap();
        assert!(manager.snapshot().entries.is_empty());
        assert!(Path::new(&site_two)
            .join(".srs-transfer/index.json")
            .exists());
        manager.set_settings(Some(site_one.clone()), None).unwrap();
        let entries = manager.snapshot().entries;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].error.as_ref().unwrap().code, "cancelled");
        assert!(Path::new(&site_one)
            .join(".srs-transfer/index.json")
            .exists());
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn queue_from_plain_threads_does_not_require_a_tokio_context() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-thread-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        let manager = TransferManager::new(&app).unwrap();
        let source = app.join("source.txt");
        std::fs::write(&source, b"thread source").unwrap();
        let source_path = source.to_string_lossy().into_owned();

        // This thread has no Tokio runtime context. queue_fetch -> spawn_job
        // must still work through the manager's runtime handle.
        let add_manager = manager.clone();
        std::thread::spawn(move || {
            let result = add_manager.add_local_native(vec![source_path]).unwrap();
            assert_eq!(result.added.len(), 1);
        })
        .join()
        .unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let fetched = loop {
            let entry = manager.snapshot().entries.into_iter().next();
            if entry
                .as_ref()
                .is_some_and(|value| value.status == EntryStatus::Ready)
            {
                break entry.unwrap();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "local fetch did not finish"
            );
            std::thread::sleep(std::time::Duration::from_millis(25));
        };
        assert!(cache_path(
            &PathBuf::from(manager.settings().station_dir),
            &fetched.id,
            &fetched.cache_file
        )
        .is_file());

        // execute_send is the other sync entry that used to call tokio::spawn.
        // Prepare a ready cache entry and a one-item plan directly; the spawned
        // send job has no AppState here, so it must fail cleanly, not panic.
        let entry = TransferEntry {
            id: new_id("entry"),
            name: "manual.txt".into(),
            size: 1,
            source_kind: SourceKind::LocalNative,
            source_path: r"C:\tmp\manual.txt".into(),
            connection_id: None,
            status: EntryStatus::Ready,
            error: None,
            cache_file: "manual.txt".into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::new(),
        };
        let entry = manager.reserve_entry(entry, false).unwrap();
        let station = PathBuf::from(manager.settings().station_dir);
        let cache = cache_path(&station, &entry.id, &entry.cache_file);
        std::fs::write(&cache, b"x").unwrap();
        let plan_id = new_id("plan");
        manager.inner().plans.insert(
            plan_id.clone(),
            StoredPlan {
                connection_id: "conn-test".into(),
                target_dir: "/srv/test".into(),
                items: vec![SendPlanItem {
                    entry_id: entry.id.clone(),
                    name: entry.name.clone(),
                    size: entry.size,
                    target_path: "/srv/test/manual.txt".into(),
                    exists: false,
                    kind: None,
                    suggested_name: "manual (1).txt".into(),
                    overwrite_allowed: true,
                }],
                created_at: now_ms(),
            },
        );
        let send_manager = manager.clone();
        let batch = std::thread::spawn(move || send_manager.execute_send(&plan_id, Vec::new()))
            .join()
            .unwrap()
            .unwrap();
        assert_eq!(batch.job_ids.len(), 1);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let job = manager
                .snapshot()
                .jobs
                .into_iter()
                .find(|job| job.id == batch.job_ids[0]);
            if job.as_ref().is_some_and(|value| value.state.is_terminal()) {
                assert_eq!(job.unwrap().state, JobState::Failed);
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "send job did not settle"
            );
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn reserve_entry_enforces_the_hard_quota() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-quota-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        let manager = TransferManager::new(&app).unwrap();
        manager.set_settings(None, Some(3)).unwrap();
        let entry = TransferEntry {
            id: new_id("entry"),
            name: "too-big.bin".into(),
            size: 4,
            source_kind: SourceKind::LocalNative,
            source_path: r"C:	mp	oo-big.bin".into(),
            connection_id: None,
            status: EntryStatus::Fetching,
            error: None,
            cache_file: "too-big.bin".into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::new(),
        };
        let error = manager.reserve_entry(entry, false).unwrap_err();
        assert!(error.starts_with("EQUOTA: "), "{error}");
        assert!(manager.snapshot().entries.is_empty());
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn shutdown_marks_running_fetch_interrupted_and_removes_part() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-shutdown-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        let manager = TransferManager::new(&app).unwrap();
        let station = manager.station_dir();
        let entry = TransferEntry {
            id: new_id("entry"),
            name: "x.txt".into(),
            size: 4,
            source_kind: SourceKind::LocalNative,
            source_path: if cfg!(windows) {
                r"C:\tmp\x.txt".into()
            } else {
                "/tmp/x.txt".into()
            },
            connection_id: None,
            status: EntryStatus::Fetching,
            error: None,
            cache_file: "x.txt".into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::new(),
        };
        let entry = manager.reserve_entry(entry, false).unwrap();
        let job_id = new_id("job");
        let part = cache_temp_path(&station, &entry.id, &job_id);
        std::fs::write(&part, b"part").unwrap();
        let view = JobView {
            id: job_id,
            entry_id: entry.id.clone(),
            kind: JobKind::Fetch,
            connection_id: None,
            state: JobState::Running,
            bytes: 0,
            total: 4,
            error: None,
            batch_id: None,
            created_at: 1,
            updated_at: 1,
        };
        manager.inner().jobs.insert(
            view.id.clone(),
            JobRecord {
                view,
                cancel: Arc::new(AtomicBool::new(false)),
                target: JobTarget::Fetch {
                    entry_id: entry.id.clone(),
                },
            },
        );
        manager.shutdown_blocking();
        let snapshot = manager.snapshot();
        let entry = snapshot
            .entries
            .iter()
            .find(|value| value.id == entry.id)
            .unwrap();
        assert_eq!(entry.status, EntryStatus::Error);
        assert_eq!(entry.error.as_ref().unwrap().code, "interrupted");
        assert!(!part.exists());
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn startup_falls_back_without_overwriting_the_configured_station_path() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-fallback-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        std::fs::create_dir_all(&app).unwrap();
        let configured = app.join("configured-file");
        std::fs::write(&configured, b"not a directory").unwrap();
        let settings = TransferSettings {
            station_dir: configured.to_string_lossy().into_owned(),
            quota_bytes: DEFAULT_QUOTA_BYTES,
        };
        persist::save_settings(&app, &settings).unwrap();

        let manager = TransferManager::new(&app).unwrap();
        let snapshot = manager.snapshot();
        assert_eq!(snapshot.settings.station_dir, configured.to_string_lossy());
        assert!(snapshot.fallback);
        assert!(!snapshot.degraded);
        assert!(snapshot.init_error.is_some());
        assert_ne!(snapshot.active_dir, configured.to_string_lossy());
        let loaded = persist::load_settings(&app, &app.join("transfer-station"));
        assert_eq!(loaded.station_dir, configured.to_string_lossy());

        let valid = app.join("valid-station");
        manager
            .set_settings(Some(valid.to_string_lossy().into_owned()), None)
            .unwrap();
        let recovered = manager.snapshot();
        assert_eq!(recovered.active_dir, valid.to_string_lossy());
        assert!(recovered.init_error.is_none());
        assert!(!recovered.fallback);
        assert!(!recovered.degraded);
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn startup_degrades_instead_of_panicking_when_every_station_is_unusable() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-degraded-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        std::fs::create_dir_all(&app).unwrap();
        // The default site and its emergency sibling are both files.
        std::fs::write(app.join("transfer-station"), b"file").unwrap();
        std::fs::write(app.join("transfer-station-safe"), b"file").unwrap();
        let manager = TransferManager::new(&app).unwrap();
        let snapshot = manager.snapshot();
        assert!(snapshot.degraded);
        assert!(snapshot.init_error.is_some());
        assert!(snapshot.entries.is_empty());
        let _ = std::fs::remove_dir_all(&app);
    }

    #[tokio::test]
    async fn clear_rejects_active_jobs_without_confirmation_and_cancels_with_it() {
        let app = std::env::temp_dir().join(format!(
            "srs-transfer-clear-{}-{}",
            std::process::id(),
            new_id("test")
        ));
        let _ = std::fs::remove_dir_all(&app);
        let manager = TransferManager::new(&app).unwrap();
        let entry = TransferEntry {
            id: new_id("entry"),
            name: "clear.txt".into(),
            size: 1,
            source_kind: SourceKind::LocalNative,
            source_path: "clear.txt".into(),
            connection_id: None,
            status: EntryStatus::Ready,
            error: None,
            cache_file: "clear.txt".into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::new(),
        };
        let entry = manager.reserve_entry(entry, false).unwrap();
        std::fs::write(
            cache_path(&manager.station_dir(), &entry.id, &entry.cache_file),
            b"x",
        )
        .unwrap();
        let job_id = new_id("job");
        manager.inner().jobs.insert(
            job_id.clone(),
            JobRecord {
                view: JobView {
                    id: job_id,
                    entry_id: entry.id.clone(),
                    kind: JobKind::Send,
                    connection_id: Some("conn".into()),
                    state: JobState::Running,
                    bytes: 0,
                    total: 1,
                    error: None,
                    batch_id: None,
                    created_at: 1,
                    updated_at: 1,
                },
                cancel: Arc::new(AtomicBool::new(false)),
                target: JobTarget::Send {
                    entry_id: entry.id.clone(),
                    connection_id: "conn".into(),
                    target_dir: "/srv".into(),
                    target_path: "/srv/clear.txt".into(),
                    name: "clear.txt".into(),
                    overwrite: false,
                },
            },
        );
        let error = manager.clear(false).await.unwrap_err();
        assert!(error.starts_with("EBUSY: "), "{error}");
        assert_eq!(manager.snapshot().entries.len(), 1);
        // Simulate the spawned job future still winding down after cancel.
        manager.active_tasks.store(1, Ordering::Release);
        let winding_down = Arc::clone(&manager);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            winding_down.active_tasks.fetch_sub(1, Ordering::AcqRel);
        });
        let removed = manager.clear(true).await.unwrap();
        assert_eq!(removed, 1);
        assert!(manager.snapshot().entries.is_empty());
        assert!(!cache_path(&manager.station_dir(), &entry.id, &entry.cache_file).exists());
        let _ = std::fs::remove_dir_all(&app);
    }

    #[test]
    fn index_path_is_inside_station_metadata() {
        let station = PathBuf::from("D:\\data");
        let path = index_path(&station);
        assert!(path.to_string_lossy().contains(".srs-transfer"));
    }
}
