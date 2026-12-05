//! Fetch/send execution. Jobs are already marked `Running` before this module
//! is called; each I/O loop checks the job cancellation flag every 64 KiB and
//! reports progress at most every 100 ms (or when the percentage increases).

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use russh_sftp::protocol::{OpenFlags, StatusCode};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::model::{EntryStatus, JobState, SourceKind, TransferError, COPY_CHUNK_BYTES};
use super::paths::{
    cache_path, cache_temp_path, localfs_error, remote_sibling_path, validate_native_source,
    validate_virtual_source, INTERNAL_BACKUP_PREFIX, INTERNAL_TEMP_PREFIX,
};
use super::{JobTarget, TransferManager};

enum Outcome {
    Done { size: u64 },
    Cancelled,
    Failed(TransferError),
}

/// A send must only ever read a regular, non-link cache file whose size still
/// matches the index. A symlink could otherwise redirect the upload.
fn verify_cache(cache: &Path, expected: u64) -> Result<(), TransferError> {
    let metadata = std::fs::symlink_metadata(cache)
        .map_err(|_| TransferError::new("ENOENT", "Cached copy is missing"))?;
    if !metadata.is_file() || crate::local_fs::is_link_like(&metadata) {
        return Err(TransferError::new(
            "EINVAL",
            "Cached copy is not a plain file",
        ));
    }
    if metadata.len() != expected {
        return Err(TransferError::new(
            "ESIZE",
            format!(
                "Cached copy size {} does not match index size {}",
                metadata.len(),
                expected
            ),
        ));
    }
    Ok(())
}

pub(crate) async fn run_fetch(manager: Arc<TransferManager>, job_id: &str) {
    let Some((target, cancel)) = manager.job_target(job_id) else {
        return;
    };
    let JobTarget::Fetch { entry_id } = target else {
        return;
    };
    let Some(entry) = manager.entry_clone(&entry_id) else {
        manager.finish_job(
            job_id,
            JobState::Failed,
            Some(TransferError::new(
                "ENOENT",
                "Transfer entry no longer exists",
            )),
            None,
        );
        return;
    };
    let station = manager.station_dir();
    let part = cache_temp_path(&station, &entry.id, job_id);
    let destination = cache_path(&station, &entry.id, &entry.cache_file);
    let _ = tokio::fs::create_dir_all(part.parent().unwrap_or(&station)).await;
    let outcome = match entry.source_kind {
        SourceKind::Remote => {
            fetch_remote(
                &manager,
                job_id,
                &entry_id,
                &entry.source_path,
                entry.connection_id.as_deref(),
                &part,
                &cancel,
            )
            .await
        }
        SourceKind::LocalNative => {
            copy_local(
                &manager,
                job_id,
                &entry_id,
                &entry.source_path,
                false,
                &part,
                &cancel,
            )
            .await
        }
        SourceKind::LocalVirtual => {
            copy_local(
                &manager,
                job_id,
                &entry_id,
                &entry.source_path,
                true,
                &part,
                &cancel,
            )
            .await
        }
        SourceKind::LocalStaged => Outcome::Failed(TransferError::new(
            "EINVAL",
            "Staged local entries are already ready",
        )),
    };

    match outcome {
        Outcome::Done { size } => {
            if let Err(error) = manager.fetch_size_allowed(&entry_id, size) {
                let _ = tokio::fs::remove_file(&part).await;
                let (code, message) = super::split_message(&error);
                finalize(
                    manager,
                    job_id,
                    Outcome::Failed(TransferError::new(code, message)),
                );
                return;
            }
            if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
                let _ = tokio::fs::remove_file(&part).await;
                finalize(manager, job_id, Outcome::Cancelled);
                return;
            }
            if destination.exists() {
                let _ = tokio::fs::remove_file(&destination).await;
            }
            match tokio::fs::rename(&part, &destination).await {
                Ok(()) => {
                    if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
                        let _ = tokio::fs::remove_file(&destination).await;
                        finalize(manager, job_id, Outcome::Cancelled);
                    } else {
                        finalize(manager, job_id, Outcome::Done { size });
                    }
                }
                Err(error) => {
                    let _ = tokio::fs::remove_file(&part).await;
                    let (code, message) =
                        parse_coded(&localfs_error("commit cached file", &destination, error));
                    finalize(
                        manager,
                        job_id,
                        Outcome::Failed(TransferError::new(code, message)),
                    );
                }
            }
        }
        other => {
            let _ = tokio::fs::remove_file(&part).await;
            finalize(manager, job_id, other);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_remote(
    manager: &Arc<TransferManager>,
    job_id: &str,
    entry_id: &str,
    remote_path: &str,
    connection_id: Option<&str>,
    part: &Path,
    cancel: &AtomicBool,
) -> Outcome {
    let Some(connection_id) = connection_id else {
        return Outcome::Failed(TransferError::new(
            "EINVAL",
            "Remote entry has no connection id",
        ));
    };
    let state = match manager.state() {
        Ok(state) => state,
        Err(error) => {
            let (code, message) = super::split_message(&error);
            return Outcome::Failed(TransferError::new(code, message));
        }
    };
    let (_ssh, sftp) = match crate::commands::connection(&state, connection_id).await {
        Ok(value) => value,
        Err(error) => {
            let (code, message) = super::split_message(&super::session_error(error));
            return Outcome::Failed(TransferError::new(code, message));
        }
    };
    let mut remote = match sftp.open(remote_path).await {
        Ok(file) => file,
        Err(error) => return Outcome::Failed(remote_error("open", remote_path, &error)),
    };
    let mut local = match tokio::fs::File::create(part).await {
        Ok(file) => file,
        Err(error) => {
            let _ = remote.close().await;
            let (code, message) = parse_coded(&localfs_error("create cache part", part, error));
            return Outcome::Failed(TransferError::new(code, message));
        }
    };
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut copied = 0u64;
    let mut throttle = Throttle::new();
    loop {
        if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
            let _ = remote.close().await;
            return Outcome::Cancelled;
        }
        let read = match remote.read(&mut buffer).await {
            Ok(read) => read,
            Err(error) => {
                let _ = remote.close().await;
                return Outcome::Failed(io_remote_error("read", remote_path, &error));
            }
        };
        if read == 0 {
            break;
        }
        if let Err(error) = local.write_all(&buffer[..read]).await {
            let _ = remote.close().await;
            let (code, message) = parse_coded(&localfs_error("write cache part", part, error));
            return Outcome::Failed(TransferError::new(code, message));
        }
        copied = copied.saturating_add(read as u64);
        throttle.report(manager, job_id, entry_id, copied);
    }
    let _ = remote.close().await;
    if let Err(error) = local.sync_all().await {
        let (code, message) = parse_coded(&localfs_error("flush cache part", part, error));
        return Outcome::Failed(TransferError::new(code, message));
    }
    Outcome::Done { size: copied }
}

#[allow(clippy::too_many_arguments)]
async fn copy_local(
    manager: &TransferManager,
    job_id: &str,
    entry_id: &str,
    source: &str,
    virtual_path: bool,
    part: &Path,
    cancel: &AtomicBool,
) -> Outcome {
    let native = if virtual_path {
        match validate_virtual_source(source) {
            Ok((_, native, _)) => native,
            Err(error) => {
                let (code, message) = super::split_message(&error);
                return Outcome::Failed(TransferError::new(code, message));
            }
        }
    } else {
        match validate_native_source(source) {
            Ok((native, _)) => native,
            Err(error) => {
                let (code, message) = super::split_message(&error);
                return Outcome::Failed(TransferError::new(code, message));
            }
        }
    };
    let mut input = match tokio::fs::File::open(&native).await {
        Ok(file) => file,
        Err(error) => {
            let (code, message) = parse_coded(&localfs_error("open local source", &native, error));
            return Outcome::Failed(TransferError::new(code, message));
        }
    };
    let mut output = match tokio::fs::File::create(part).await {
        Ok(file) => file,
        Err(error) => {
            let (code, message) = parse_coded(&localfs_error("create cache part", part, error));
            return Outcome::Failed(TransferError::new(code, message));
        }
    };
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut copied = 0u64;
    let mut throttle = Throttle::new();
    loop {
        if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
            return Outcome::Cancelled;
        }
        let read = match input.read(&mut buffer).await {
            Ok(read) => read,
            Err(error) => {
                let (code, message) =
                    parse_coded(&localfs_error("read local source", &native, error));
                return Outcome::Failed(TransferError::new(code, message));
            }
        };
        if read == 0 {
            break;
        }
        if let Err(error) = output.write_all(&buffer[..read]).await {
            let (code, message) = parse_coded(&localfs_error("write cache part", part, error));
            return Outcome::Failed(TransferError::new(code, message));
        }
        copied = copied.saturating_add(read as u64);
        throttle.report(manager, job_id, entry_id, copied);
    }
    if let Err(error) = output.sync_all().await {
        let (code, message) = parse_coded(&localfs_error("flush cache part", part, error));
        return Outcome::Failed(TransferError::new(code, message));
    }
    Outcome::Done { size: copied }
}

pub(crate) async fn run_send(manager: Arc<TransferManager>, job_id: &str) {
    let Some((target, cancel)) = manager.job_target(job_id) else {
        return;
    };
    let JobTarget::Send {
        entry_id,
        connection_id,
        target_dir,
        target_path,
        name: _,
        overwrite,
    } = target
    else {
        return;
    };
    let Some(entry) = manager.entry_clone(&entry_id) else {
        manager.finish_job(
            job_id,
            JobState::Failed,
            Some(TransferError::new(
                "ENOENT",
                "Transfer entry no longer exists",
            )),
            None,
        );
        return;
    };
    if entry.status == EntryStatus::Missing {
        manager.finish_job(
            job_id,
            JobState::Failed,
            Some(TransferError::new("ENOENT", "Cached copy is missing")),
            None,
        );
        return;
    }
    let station = manager.station_dir();
    let cache = cache_path(&station, &entry.id, &entry.cache_file);
    if let Err(error) = verify_cache(&cache, entry.size) {
        manager.finish_job(job_id, JobState::Failed, Some(error), None);
        return;
    }
    let state = match manager.state() {
        Ok(state) => state,
        Err(error) => {
            let (code, message) = super::split_message(&error);
            finalize(
                manager,
                job_id,
                Outcome::Failed(TransferError::new(code, message)),
            );
            return;
        }
    };
    let (_ssh, sftp) = match crate::commands::connection(&state, &connection_id).await {
        Ok(value) => value,
        Err(error) => {
            let (code, message) = super::split_message(&super::session_error(error));
            finalize(
                manager,
                job_id,
                Outcome::Failed(TransferError::new(code, message)),
            );
            return;
        }
    };
    let dir_meta = match sftp.symlink_metadata(&target_dir).await {
        Ok(metadata) => Some(metadata),
        Err(error) if is_missing(&error) => None,
        Err(error) => {
            finalize(
                manager,
                job_id,
                Outcome::Failed(remote_error("stat", &target_dir, &error)),
            );
            return;
        }
    };
    let Some(dir_meta) = dir_meta else {
        finalize(
            manager,
            job_id,
            Outcome::Failed(TransferError::new(
                "ENOENT",
                format!("{target_dir} no longer exists"),
            )),
        );
        return;
    };
    if dir_meta.is_symlink() || !dir_meta.is_dir() {
        finalize(
            manager,
            job_id,
            Outcome::Failed(TransferError::new(
                "EINVAL",
                format!("{target_dir} is not a plain remote directory"),
            )),
        );
        return;
    }

    let existing = match sftp.symlink_metadata(&target_path).await {
        Ok(metadata) => Some(metadata),
        Err(error) if is_missing(&error) => None,
        Err(error) => {
            finalize(
                manager,
                job_id,
                Outcome::Failed(remote_error("stat", &target_path, &error)),
            );
            return;
        }
    };
    if let Some(metadata) = &existing {
        if metadata.is_dir() {
            finalize(
                manager,
                job_id,
                Outcome::Failed(TransferError::new(
                    "EEXIST",
                    format!("{target_path} is a directory"),
                )),
            );
            return;
        }
        if !overwrite {
            finalize(
                manager,
                job_id,
                Outcome::Failed(TransferError::new(
                    "ECONFLICT",
                    format!("{target_path} already exists; choose skip, overwrite or rename"),
                )),
            );
            return;
        }
    }

    let temp = remote_sibling_path(&target_path, INTERNAL_TEMP_PREFIX, job_id);
    let mut remote = match sftp
        .open_with_flags(
            &temp,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
        )
        .await
    {
        Ok(file) => file,
        Err(error) => {
            finalize(
                manager,
                job_id,
                Outcome::Failed(remote_error("create temp", &temp, &error)),
            );
            return;
        }
    };
    let mut local = match tokio::fs::File::open(&cache).await {
        Ok(file) => file,
        Err(error) => {
            let _ = remote.close().await;
            let _ = sftp.remove_file(&temp).await;
            let (code, message) = parse_coded(&localfs_error("open cached copy", &cache, error));
            finalize(
                manager,
                job_id,
                Outcome::Failed(TransferError::new(code, message)),
            );
            return;
        }
    };
    let mut buffer = vec![0u8; COPY_CHUNK_BYTES];
    let mut copied = 0u64;
    let mut throttle = Throttle::new();
    loop {
        if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
            let _ = remote.close().await;
            let _ = sftp.remove_file(&temp).await;
            finalize(manager, job_id, Outcome::Cancelled);
            return;
        }
        let read = match local.read(&mut buffer).await {
            Ok(read) => read,
            Err(error) => {
                let _ = remote.close().await;
                let _ = sftp.remove_file(&temp).await;
                let (code, message) =
                    parse_coded(&localfs_error("read cached copy", &cache, error));
                finalize(
                    manager,
                    job_id,
                    Outcome::Failed(TransferError::new(code, message)),
                );
                return;
            }
        };
        if read == 0 {
            break;
        }
        if let Err(error) = remote.write_all(&buffer[..read]).await {
            let _ = remote.close().await;
            let _ = sftp.remove_file(&temp).await;
            finalize(
                manager,
                job_id,
                Outcome::Failed(io_remote_error("write", &temp, &error)),
            );
            return;
        }
        copied = copied.saturating_add(read as u64);
        throttle.report(manager.as_ref(), job_id, &entry_id, copied);
    }
    if copied != entry.size {
        let _ = remote.close().await;
        let _ = sftp.remove_file(&temp).await;
        finalize(
            manager,
            job_id,
            Outcome::Failed(TransferError::new(
                "ESIZE",
                format!(
                    "Sent {copied} bytes but the cached copy was expected to be {} bytes",
                    entry.size
                ),
            )),
        );
        return;
    }
    if let Err(error) = remote.close().await {
        let _ = sftp.remove_file(&temp).await;
        finalize(
            manager,
            job_id,
            Outcome::Failed(io_remote_error("close", &temp, &error)),
        );
        return;
    }
    if cancel.load(Ordering::Acquire) || !manager.job_active(job_id) {
        let _ = sftp.remove_file(&temp).await;
        finalize(manager, job_id, Outcome::Cancelled);
        return;
    }
    match commit_remote_file(&sftp, &temp, &target_path, overwrite, job_id).await {
        Ok(()) => finalize(manager, job_id, Outcome::Done { size: copied }),
        Err(error) => finalize(manager, job_id, Outcome::Failed(error)),
    }
}

/// Replace a remote target without a pre-delete window:
/// target -> hidden backup -> rename(temp, target) -> delete backup.
/// If the second rename fails, the backup is renamed back. A target that
/// disappears between stat and backup is handled by a direct rename.
async fn commit_remote_file(
    sftp: &russh_sftp::client::SftpSession,
    temp: &str,
    target: &str,
    overwrite: bool,
    job_id: &str,
) -> Result<(), TransferError> {
    let existing = match sftp.symlink_metadata(target).await {
        Ok(metadata) => Some(metadata),
        Err(error) if is_missing(&error) => None,
        Err(error) => {
            let _ = sftp.remove_file(temp).await;
            return Err(remote_error("stat", target, &error));
        }
    };
    let Some(metadata) = existing else {
        if let Err(error) = sftp.rename(temp, target).await {
            let _ = sftp.remove_file(temp).await;
            return Err(remote_error("rename", target, &error));
        }
        return Ok(());
    };
    if metadata.is_dir() {
        let _ = sftp.remove_file(temp).await;
        return Err(TransferError::new(
            "EEXIST",
            format!("{target} is a directory"),
        ));
    }
    if !overwrite {
        let _ = sftp.remove_file(temp).await;
        return Err(TransferError::new(
            "ECONFLICT",
            format!("{target} appeared during upload"),
        ));
    }

    let backup = remote_sibling_path(target, INTERNAL_BACKUP_PREFIX, job_id);
    match sftp.rename(target, &backup).await {
        Ok(()) => {}
        Err(error) if is_missing(&error) => {
            // Target vanished between stat and rename; nothing to back up.
            if let Err(rename_error) = sftp.rename(temp, target).await {
                let _ = sftp.remove_file(temp).await;
                return Err(remote_error("rename", target, &rename_error));
            }
            return Ok(());
        }
        Err(error) => {
            let _ = sftp.remove_file(temp).await;
            return Err(remote_error("backup", target, &error));
        }
    }

    if let Err(error) = sftp.rename(temp, target).await {
        let _ = sftp.remove_file(temp).await;
        return match sftp.rename(&backup, target).await {
            Ok(()) => Err(remote_error("replace", target, &error)),
            Err(rollback) => Err(TransferError::new(
                "EIO",
                format!(
                    "Replace failed for {target}: {error}; rollback failed: {rollback}; original retained at {backup}"
                ),
            )),
        };
    }
    // The target is already correct. A leftover hidden backup is preferable to
    // failing a delivered transfer; the next overwrite uses a fresh job id.
    let _ = sftp.remove_file(&backup).await;
    Ok(())
}

fn finalize(manager: Arc<TransferManager>, job_id: &str, outcome: Outcome) {
    match outcome {
        Outcome::Done { size } => {
            manager.finish_job(job_id, JobState::Done, None, Some(size));
        }
        Outcome::Cancelled => {
            manager.finish_job(
                job_id,
                JobState::Cancelled,
                Some(TransferError::new("cancelled", "Transfer cancelled")),
                None,
            );
        }
        Outcome::Failed(error) => {
            manager.finish_job(job_id, JobState::Failed, Some(error), None);
        }
    }
}

fn parse_coded(message: &str) -> (String, String) {
    super::split_message(message)
}

fn is_missing(error: &russh_sftp::client::error::Error) -> bool {
    matches!(
        error,
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == StatusCode::NoSuchFile
    )
}

fn io_remote_error(action: &str, path: &str, error: &std::io::Error) -> TransferError {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        _ => "sftp",
    };
    TransferError::new(code, format!("SFTP {action} failed for {path}: {error}"))
}

fn remote_error(
    action: &str,
    path: &str,
    error: &russh_sftp::client::error::Error,
) -> TransferError {
    if is_missing(error) {
        return TransferError::new("ENOENT", format!("{path}: not found ({action})"));
    }
    if matches!(
        error,
        russh_sftp::client::error::Error::Status(status)
            if status.status_code == StatusCode::PermissionDenied
    ) || error.to_string().contains("Permission denied")
    {
        return TransferError::new(
            "EACCES",
            format!("SFTP {action} denied for {path}: {error}"),
        );
    }
    TransferError::new("sftp", format!("SFTP {action} failed for {path}: {error}"))
}

struct Throttle {
    last: Instant,
    last_percent: u64,
}

impl Throttle {
    fn new() -> Self {
        Self {
            last: Instant::now() - Duration::from_secs(1),
            last_percent: 0,
        }
    }

    fn report(&mut self, manager: &TransferManager, job_id: &str, entry_id: &str, bytes: u64) {
        let total = manager
            .entry_clone(entry_id)
            .map(|entry| entry.size.max(1))
            .unwrap_or(1);
        let percent = bytes.saturating_mul(100) / total;
        if self.last.elapsed() >= Duration::from_millis(100) || percent > self.last_percent {
            self.last = Instant::now();
            self.last_percent = percent;
            manager.progress(job_id, bytes);
        }
    }
}
