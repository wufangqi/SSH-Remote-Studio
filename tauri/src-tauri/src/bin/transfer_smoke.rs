//! End-to-end transfer-station smoke test against the real SSH/SFTP fixture.
//!
//! Run with:
//!   cargo run --features smoke-bin --bin transfer-smoke
//!
//! It covers a 9 MiB SHA256 fetch, delivery to a second remote directory,
//! conflict skip/overwrite/rename, staged and native local sources, queued
//! cancellation without a local internal temp file`.part`, and disconnect failure retention.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use srs_tauri::commands::{self, AppState};
use srs_tauri::secrets;
use srs_tauri::transfer::{
    EntryStatus, JobState, SendAction, SendDecision, TransferEntry, TransferManager,
};
use srs_tauri::{smoke_configure_store, smoke_configure_transfer, smoke_delete_hostkey};

#[derive(Debug, Deserialize)]
struct Endpoint {
    host: String,
    port: u16,
    username: String,
    password: String,
    root: String,
}

struct ServerProcess(Child);
impl Drop for ServerProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    std::thread::Builder::new()
        .name("transfer-smoke".into())
        .stack_size(16 * 1024 * 1024)
        .spawn(|| run().map_err(|error| error.to_string()))?
        .join()
        .map_err(|_| "transfer smoke thread panicked")?
        .map_err(|message| -> Box<dyn std::error::Error> { message.into() })?;
    Ok(())
}

#[tokio::main]
async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let wrapper = manifest.join("../smoke-server.js");
    let mut child = ServerProcess(
        Command::new("node")
            .arg(wrapper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let mut lines = BufReader::new(child.0.stdout.take().expect("server stdout"));
    let mut line = String::new();
    lines.read_line(&mut line)?;
    let endpoint: Endpoint = serde_json::from_str(&line)?;
    let _control: ChildStdin = child.0.stdin.take().expect("server stdin");

    let unique = format!(
        "srs-tauri:transfer-smoke:{}:{}",
        std::process::id(),
        endpoint.port
    );
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);

    let state = Arc::new(AppState::default());
    let base = std::env::temp_dir().join(format!(
        "srs-tauri-transfer-smoke-{}-{}",
        std::process::id(),
        endpoint.port
    ));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base)?;
    let store_dir = base.join("store");
    let app_data = base.join("app-data");
    let station = base.join("station");
    smoke_configure_store(&state, &store_dir)?;
    let manager = smoke_configure_transfer(&state, &app_data, &station, 512 * 1024 * 1024)?;

    commands::credential_set(&unique, &endpoint.password)?;
    let connection_id = commands::ssh_connect(
        &state,
        endpoint.host.clone(),
        endpoint.port,
        endpoint.username.clone(),
        String::new(),
        Some(unique.clone()),
    )
    .await?;

    let mut checks = Vec::new();
    let result: Result<(), String> = async {
        let large = manager
            .add_remote(connection_id.clone(), vec!["/transfer-9m.bin".into()])
            .await?;
        for rejected in &large.rejected {
            return Err(format!(
                "fetch add rejected: {} {} {}",
                rejected.path, rejected.code, rejected.message
            ));
        }
        let large_entry = large
            .added
            .into_iter()
            .next()
            .ok_or_else(|| "fetch entry missing".to_string())?;
        let large_entry = wait_entry(&manager, &large_entry.id, EntryStatus::Ready, 40_000).await?;
        let cache = cache_path(&manager, &large_entry);
        assert_eq!(
            sha256(&cache)?,
            sha256(&PathBuf::from(&endpoint.root).join("transfer-9m.bin"))?
        );
        checks.push("fetch_9mib_sha256_matches".to_string());

        let plan = manager
            .plan_send(
                connection_id.clone(),
                "/target2".into(),
                vec![large_entry.id.clone()],
            )
            .await?;
        assert_eq!(plan.items.len(), 1);
        assert!(!plan.items[0].exists);
        let batch = manager.execute_send(&plan.plan_id, Vec::new())?;
        wait_batch(&manager, &batch.job_ids, 40_000).await?;
        assert_eq!(
            sha256(
                &PathBuf::from(&endpoint.root)
                    .join("target2")
                    .join("transfer-9m.bin")
            )?,
            sha256(&cache)?
        );
        let delivered = manager
            .snapshot()
            .entries
            .into_iter()
            .find(|entry| entry.id == large_entry.id)
            .and_then(|entry| entry.deliveries.into_iter().next())
            .ok_or_else(|| "delivery record missing".to_string())?;
        assert_eq!(delivered.target_path, "/target2/transfer-9m.bin");
        checks.push("send_second_target_bytes_match_and_delivery_recorded".to_string());

        let conflict = manager
            .add_remote(connection_id.clone(), vec!["/conflict.txt".into()])
            .await?;
        let conflict_entry = wait_entry(
            &manager,
            &conflict.added.first().ok_or("conflict entry missing")?.id,
            EntryStatus::Ready,
            20_000,
        )
        .await?;
        let target_conflict = PathBuf::from(&endpoint.root)
            .join("target2")
            .join("conflict.txt");
        let target_one = PathBuf::from(&endpoint.root)
            .join("target2")
            .join("conflict (1).txt");
        let source_conflict = PathBuf::from(&endpoint.root).join("conflict.txt");

        let skip_plan = manager
            .plan_send(
                connection_id.clone(),
                "/target2".into(),
                vec![conflict_entry.id.clone()],
            )
            .await?;
        assert!(skip_plan.items[0].exists);
        assert_eq!(skip_plan.items[0].suggested_name, "conflict (1).txt");
        let skip_batch = manager.execute_send(
            &skip_plan.plan_id,
            vec![SendDecision {
                entry_id: conflict_entry.id.clone(),
                action: SendAction::Skip,
                new_name: None,
            }],
        )?;
        assert!(skip_batch.job_ids.is_empty());
        assert_eq!(read_text(&target_conflict)?, "existing target payload\n");
        checks.push("conflict_skip_keeps_target".to_string());

        let overwrite_plan = manager
            .plan_send(
                connection_id.clone(),
                "/target2".into(),
                vec![conflict_entry.id.clone()],
            )
            .await?;
        let overwrite_batch = manager.execute_send(
            &overwrite_plan.plan_id,
            vec![SendDecision {
                entry_id: conflict_entry.id.clone(),
                action: SendAction::Overwrite,
                new_name: None,
            }],
        )?;
        wait_batch(&manager, &overwrite_batch.job_ids, 20_000).await?;
        assert_eq!(read_text(&target_conflict)?, read_text(&source_conflict)?);
        assert!(
            !has_internal_remote_file(&PathBuf::from(&endpoint.root).join("target2")),
            "overwrite must not leave .srs-part/.srs-bak files behind"
        );
        checks.push("conflict_overwrite_writes_source".to_string());

        let rename_plan = manager
            .plan_send(
                connection_id.clone(),
                "/target2".into(),
                vec![conflict_entry.id.clone()],
            )
            .await?;
        let rename_batch = manager.execute_send(
            &rename_plan.plan_id,
            vec![SendDecision {
                entry_id: conflict_entry.id.clone(),
                action: SendAction::Rename,
                new_name: Some("conflict (1).txt".into()),
            }],
        )?;
        wait_batch(&manager, &rename_batch.job_ids, 20_000).await?;
        assert_eq!(read_text(&target_one)?, read_text(&source_conflict)?);
        checks.push("conflict_rename_writes_new_name".to_string());

        let staged = manager.stage_begin("staged-note.txt", 11)?;
        let received = manager
            .stage_chunk(
                &staged.staging_id,
                &base64::engine::general_purpose::STANDARD.encode(b"hello world"),
            )?
            .received;
        assert_eq!(received, 11);
        let staged_entry = manager.stage_finish(&staged.staging_id)?;
        assert_eq!(staged_entry.status, EntryStatus::Ready);
        assert_eq!(
            read_bytes(&cache_path(&manager, &staged_entry))?,
            b"hello world"
        );
        checks.push("stage_local_chunks_finish_ready".to_string());

        let native = manager.add_local_native(vec![PathBuf::from(&endpoint.root)
            .join("hello.txt")
            .to_string_lossy()
            .into_owned()])?;
        let native_entry = wait_entry(
            &manager,
            &native.added.first().ok_or("native entry missing")?.id,
            EntryStatus::Ready,
            20_000,
        )
        .await?;
        assert_eq!(
            read_bytes(&cache_path(&manager, &native_entry))?,
            b"hello from test server\n"
        );
        checks.push("local_native_copy_ready".to_string());

        // Two 64 MiB fetches on one host: the first owns the host lock, the
        // second is queued and can be cancelled deterministically.
        let cancel_add = manager
            .add_remote(
                connection_id.clone(),
                vec!["/transfer-64m.bin".into(), "/transfer-64m.bin".into()],
            )
            .await?;
        assert_eq!(cancel_add.added.len(), 2);
        let second = &cancel_add.added[1];
        let second_job = manager
            .snapshot()
            .jobs
            .into_iter()
            .find(|job| job.entry_id == second.id)
            .ok_or_else(|| "queued cancel job missing".to_string())?;
        assert!(manager.cancel_job(&second_job.id));
        let cancelled = wait_entry(&manager, &second.id, EntryStatus::Error, 20_000).await?;
        assert_eq!(
            cancelled.error.as_ref().map(|error| error.code.as_str()),
            Some("cancelled")
        );
        assert!(
            !has_internal_temp(&manager, &cancelled),
            "cancelled fetch must remove its .srs-part temp file"
        );
        checks.push("queued_cancel_cleans_internal_temp".to_string());
        // Let the first job finish before retrying the cancelled entry.
        wait_entry(
            &manager,
            &cancel_add.added[0].id,
            EntryStatus::Ready,
            90_000,
        )
        .await?;
        let retry = manager.retry_fetch(&second.id).await?;
        wait_job_running(&manager, &second.id, 20_000).await?;
        assert!(manager.cancel_job(&retry.id));
        let retried = wait_entry(&manager, &second.id, EntryStatus::Error, 20_000).await?;
        assert_eq!(
            retried.error.as_ref().map(|error| error.code.as_str()),
            Some("cancelled")
        );
        checks.push("retry_fetch_restarts_and_can_cancel".to_string());

        let disconnect_add = manager
            .add_remote(connection_id.clone(), vec!["/transfer-64m.bin".into()])
            .await?;
        let disconnect_entry = disconnect_add
            .added
            .first()
            .ok_or_else(|| "disconnect entry missing".to_string())?
            .clone();
        wait_job_running(&manager, &disconnect_entry.id, 20_000).await?;
        let other_station = base.join("other-station");
        let busy = manager.set_settings(Some(other_station.to_string_lossy().into_owned()), None);
        assert!(
            busy.as_ref()
                .is_err_and(|error| error.starts_with("EBUSY: ")),
            "directory change during transfer must be EBUSY: {busy:?}"
        );
        checks.push("settings_directory_change_rejected_while_active".to_string());
        commands::ssh_disconnect(&state, connection_id.clone()).await?;
        let failed = wait_entry(&manager, &disconnect_entry.id, EntryStatus::Error, 20_000).await?;
        assert!(failed.id == disconnect_entry.id);
        assert!(manager
            .snapshot()
            .entries
            .iter()
            .any(|entry| entry.id == disconnect_entry.id));
        assert!(manager
            .snapshot()
            .jobs
            .iter()
            .any(|job| { job.entry_id == disconnect_entry.id && job.state == JobState::Failed }));
        checks.push("disconnect_fails_job_retains_entry".to_string());

        let cleared = manager.clear(false).await?;
        assert!(cleared > 0);
        assert!(manager.snapshot().entries.is_empty());
        checks.push("clear_without_active_jobs_removes_entries".to_string());

        Ok(())
    }
    .await
    .map_err(|error| error.to_string());

    manager.shutdown_blocking();
    let _ = commands::ssh_disconnect(&state, connection_id).await;
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);
    drop(child);
    let _ = std::fs::remove_dir_all(&endpoint.root);
    let _ = std::fs::remove_dir_all(&base);

    let evidence = serde_json::json!({
        "status": if result.is_ok() { "pass" } else { "fail" },
        "checks": checks,
        "error": result.as_ref().err(),
    });
    println!("{}", serde_json::to_string_pretty(&evidence)?);
    result?;
    Ok(())
}

async fn wait_entry(
    manager: &Arc<TransferManager>,
    entry_id: &str,
    status: EntryStatus,
    timeout_ms: u64,
) -> Result<TransferEntry, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if let Some(entry) = manager
            .snapshot()
            .entries
            .into_iter()
            .find(|entry| entry.id == entry_id)
        {
            if entry.status == status {
                return Ok(entry);
            }
            if entry.status == EntryStatus::Error && status != EntryStatus::Error {
                return Err(format!(
                    "entry {entry_id} failed before {status:?}: {:?}",
                    entry.error
                ));
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "timed out waiting for entry {entry_id} -> {status:?}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn wait_job_running(
    manager: &Arc<TransferManager>,
    entry_id: &str,
    timeout_ms: u64,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if manager
            .snapshot()
            .jobs
            .iter()
            .any(|job| job.entry_id == entry_id && job.state == JobState::Running)
        {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for job {entry_id} to run"));
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn wait_batch(
    manager: &Arc<TransferManager>,
    job_ids: &[String],
    timeout_ms: u64,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let snapshot = manager.snapshot();
        let all_done = job_ids.iter().all(|id| {
            snapshot
                .jobs
                .iter()
                .find(|job| &job.id == id)
                .map(|job| job.state.is_terminal())
                .unwrap_or(true)
        });
        if all_done {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("timed out waiting for batch jobs {job_ids:?}"));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn cache_path(manager: &Arc<TransferManager>, entry: &TransferEntry) -> PathBuf {
    PathBuf::from(manager.settings().station_dir)
        .join(".srs-transfer")
        .join("objects")
        .join(&entry.id)
        .join(&entry.cache_file)
}

fn has_internal_temp(manager: &Arc<TransferManager>, entry: &TransferEntry) -> bool {
    let dir = cache_path(manager, entry)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    std::fs::read_dir(dir)
        .map(|entries| {
            entries.flatten().any(|item| {
                item.file_name()
                    .to_string_lossy()
                    .starts_with(".srs-part-")
            })
        })
        .unwrap_or(false)
}

fn has_internal_remote_file(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries.flatten().any(|item| {
                let name = item.file_name();
                let name = name.to_string_lossy();
                name.starts_with(".srs-part-") || name.starts_with(".srs-bak-")
            })
        })
        .unwrap_or(false)
}

fn read_text(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path)
        .map_err(|error| format!("could not read {}: {error}", path.display()))
}

fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    std::fs::read(path).map_err(|error| format!("could not read {}: {error}", path.display()))
}

fn sha256(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path)
        .map_err(|error| format!("could not read {}: {error}", path.display()))?;
    let digest = Sha256::digest(&bytes);
    Ok(format!("{digest:x}"))
}
