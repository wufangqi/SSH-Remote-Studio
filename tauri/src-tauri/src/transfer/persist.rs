//! Atomic index/settings persistence and startup recovery.
//!
//! `index.json` lives inside the station metadata directory and is written via
//! write-temp + fsync + rename. A corrupt file is preserved beside the index
//! instead of being silently overwritten; the site then starts empty.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use super::model::{
    EntryStatus, IndexFile, TransferEntry, TransferError, TransferSettings, DEFAULT_QUOTA_BYTES,
    INDEX_VERSION,
};
use super::paths::{
    cache_path, coded, index_path, meta_dir, now_ms, objects_dir, safe_file_name, settings_path,
    staging_root, INTERNAL_TEMP_PREFIX,
};

pub struct LoadedSite {
    pub entries: Vec<TransferEntry>,
    pub corrupt_backup: Option<PathBuf>,
}

pub fn init_site(station: &Path) -> Result<LoadedSite, String> {
    fs::create_dir_all(station).map_err(|error| {
        coded(
            "localfs",
            format!("Could not create station directory: {error}"),
        )
    })?;
    fs::create_dir_all(objects_dir(station)).map_err(|error| {
        coded(
            "localfs",
            format!("Could not create objects directory: {error}"),
        )
    })?;
    fs::create_dir_all(staging_root(station)).map_err(|error| {
        coded(
            "localfs",
            format!("Could not create staging directory: {error}"),
        )
    })?;
    #[cfg(unix)]
    for directory in [
        meta_dir(station),
        objects_dir(station),
        staging_root(station),
    ] {
        let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
    }
    reset_staging(station)?;
    let loaded = load_index(station)?;
    let mut entries = loaded.entries;
    normalize_entries(station, &mut entries);
    cleanup_internal_temp_files(station);
    save_index(station, &entries)?;
    Ok(LoadedSite {
        entries,
        corrupt_backup: loaded.corrupt_backup,
    })
}

pub fn load_index(station: &Path) -> Result<LoadedSite, String> {
    let path = index_path(station);
    if !path.exists() {
        return Ok(LoadedSite {
            entries: Vec::new(),
            corrupt_backup: None,
        });
    }
    let bytes = fs::read(&path)
        .map_err(|error| coded("localfs", format!("Could not read transfer index: {error}")))?;
    let parsed = serde_json::from_slice::<IndexFile>(&bytes);
    let parsed = match parsed {
        Ok(index) if index.version == INDEX_VERSION => index,
        Ok(_) => {
            return Ok(LoadedSite {
                entries: Vec::new(),
                corrupt_backup: Some(backup_corrupt(station, &path)?),
            });
        }
        Err(_) => {
            return Ok(LoadedSite {
                entries: Vec::new(),
                corrupt_backup: Some(backup_corrupt(station, &path)?),
            });
        }
    };
    Ok(LoadedSite {
        entries: parsed.entries,
        corrupt_backup: None,
    })
}

fn backup_corrupt(station: &Path, path: &Path) -> Result<PathBuf, String> {
    let backup = meta_dir(station).join(format!("index.corrupt-{}.json", now_ms()));
    fs::rename(path, &backup).map_err(|error| {
        coded(
            "localfs",
            format!(
                "Transfer index is corrupt and could not be backed up to {}: {error}",
                backup.display()
            ),
        )
    })?;
    Ok(backup)
}

pub fn save_index(station: &Path, entries: &[TransferEntry]) -> Result<(), String> {
    let index = IndexFile {
        version: INDEX_VERSION,
        entries: entries.to_vec(),
    };
    let bytes = serde_json::to_vec_pretty(&index).map_err(|error| {
        coded(
            "localfs",
            format!("Could not serialize transfer index: {error}"),
        )
    })?;
    write_atomic(&index_path(station), &bytes)
}

pub fn load_settings(app_data_dir: &Path, default_station: &Path) -> TransferSettings {
    let path = settings_path(app_data_dir);
    let default = TransferSettings {
        station_dir: default_station.to_string_lossy().into_owned(),
        quota_bytes: DEFAULT_QUOTA_BYTES,
    };
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return default,
    };
    let parsed = match serde_json::from_slice::<TransferSettings>(&bytes) {
        Ok(settings) => settings,
        Err(_) => {
            let backup = app_data_dir.join(format!("transfer-settings.corrupt-{}.json", now_ms()));
            let _ = fs::rename(&path, backup);
            return default;
        }
    };
    // Keep the user's configured value verbatim (after trimming) even when it
    // is currently invalid. Startup uses a safe fallback instead of silently
    // rewriting the original path.
    TransferSettings {
        station_dir: parsed.station_dir.trim().to_string(),
        quota_bytes: if parsed.quota_bytes > 0 {
            parsed.quota_bytes
        } else {
            DEFAULT_QUOTA_BYTES
        },
    }
}

pub fn save_settings(app_data_dir: &Path, settings: &TransferSettings) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(settings).map_err(|error| {
        coded(
            "localfs",
            format!("Could not serialize transfer settings: {error}"),
        )
    })?;
    write_atomic(&settings_path(app_data_dir), &bytes)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            coded(
                "localfs",
                format!("Could not create directory {}: {error}", parent.display()),
            )
        })?;
    }
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("transfer.tmp");
    let tmp = path.with_file_name(format!("{file_name}.tmp"));
    let result = (|| -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&tmp).map_err(|error| {
            coded(
                "localfs",
                format!("Could not write {}: {error}", tmp.display()),
            )
        })?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|error| {
                coded(
                    "localfs",
                    format!("Could not write {}: {error}", tmp.display()),
                )
            })?;
        drop(file);
        fs::rename(&tmp, path).map_err(|error| {
            coded(
                "localfs",
                format!("Could not commit {}: {error}", path.display()),
            )
        })?;
        #[cfg(unix)]
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| {
            coded(
                "localfs",
                format!("Could not restrict {}: {error}", path.display()),
            )
        })?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Startup normalization:
/// * Fetching -> Error(interrupted); internal temp files are removed by
///   `cleanup_internal_temp_files`,
/// * Sending -> Ready + last_error(interrupted) (the queue is memory-only),
/// * Ready -> Missing when the cache file/size no longer matches,
/// * duplicate ids are dropped.
pub fn normalize_entries(station: &Path, entries: &mut Vec<TransferEntry>) {
    let mut seen = HashSet::new();
    entries.retain(|entry| !entry.id.is_empty() && seen.insert(entry.id.clone()));
    for entry in entries.iter_mut() {
        entry.cache_file = safe_file_name(&entry.name);
        let cache = cache_path(station, &entry.id, &entry.cache_file);
        match entry.status {
            EntryStatus::Fetching => {
                entry.status = EntryStatus::Error;
                entry.error = Some(TransferError::interrupted());
                entry.updated_at = now_ms();
            }
            EntryStatus::Sending => {
                entry.status = EntryStatus::Ready;
                entry.error = Some(TransferError::interrupted());
                entry.updated_at = now_ms();
            }
            EntryStatus::Ready => {
                let valid = fs::symlink_metadata(&cache)
                    .map(|metadata| {
                        metadata.is_file()
                            && !crate::local_fs::is_link_like(&metadata)
                            && metadata.len() == entry.size
                    })
                    .unwrap_or(false);
                if !valid {
                    let existed = cache.exists();
                    entry.status = EntryStatus::Missing;
                    entry.error = Some(TransferError::new(
                        "ENOENT",
                        if existed {
                            "Cached copy size does not match the index"
                        } else {
                            "Cached copy is missing"
                        },
                    ));
                    entry.updated_at = now_ms();
                }
            }
            EntryStatus::Error | EntryStatus::Missing => {}
        }
    }
}

/// No transfer can be running before the manager finishes initialization, so
/// internal temp files under `objects/` are orphaned. Only our own prefix is
/// removed; user files such as `report.part` are never touched.
pub fn cleanup_internal_temp_files(station: &Path) {
    fn walk(directory: &Path) {
        let Ok(entries) = fs::read_dir(directory) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.is_dir() && !crate::local_fs::is_link_like(&metadata) {
                walk(&path);
            } else if metadata.is_file() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with(INTERNAL_TEMP_PREFIX) {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
    walk(&objects_dir(station));
}

pub fn reset_staging(station: &Path) -> Result<(), String> {
    let staging = staging_root(station);
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|error| {
            coded(
                "localfs",
                format!(
                    "Could not reset staging directory {}: {error}",
                    staging.display()
                ),
            )
        })?;
    }
    fs::create_dir_all(&staging).map_err(|error| {
        coded(
            "localfs",
            format!(
                "Could not create staging directory {}: {error}",
                staging.display()
            ),
        )
    })?;
    #[cfg(unix)]
    let _ = fs::set_permissions(&staging, fs::Permissions::from_mode(0o700));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::model::{Delivery, SourceKind};
    use crate::transfer::paths::cache_temp_path;

    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

    fn temp_dir(label: &str) -> PathBuf {
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("srs-transfer-{label}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn entry(id: &str, name: &str, status: EntryStatus) -> TransferEntry {
        TransferEntry {
            id: id.into(),
            name: name.into(),
            size: 4,
            source_kind: SourceKind::Remote,
            source_path: format!("/{name}"),
            connection_id: Some("conn".into()),
            status,
            error: None,
            cache_file: name.into(),
            created_at: 1,
            updated_at: 1,
            deliveries: Vec::<Delivery>::new(),
        }
    }

    #[test]
    fn index_round_trips_and_is_atomic() {
        let station = temp_dir("index");
        init_site(&station).unwrap();
        let mut entries = vec![entry("a", "a.txt", EntryStatus::Ready)];
        entries[0].deliveries.push(Delivery {
            connection_id: "c2".into(),
            target_dir: "/srv".into(),
            target_path: "/srv/a.txt".into(),
            name: "a.txt".into(),
            completed_at: 9,
            status: crate::transfer::model::DeliveryStatus::Delivered,
        });
        fs::create_dir_all(station.join("objects/a")).unwrap();
        fs::write(station.join("objects/a/a.txt"), b"data").unwrap();
        save_index(&station, &entries).unwrap();
        let loaded = load_index(&station).unwrap();
        assert_eq!(loaded.entries.len(), 1);
        assert_eq!(loaded.entries[0].deliveries[0].target_path, "/srv/a.txt");
        assert!(!station.join(".srs-transfer/index.json.tmp").exists());
        let _ = fs::remove_dir_all(station);
    }

    #[test]
    fn corrupt_index_is_backed_up_and_site_starts_empty() {
        let station = temp_dir("corrupt");
        fs::create_dir_all(station.join(".srs-transfer")).unwrap();
        fs::write(station.join(".srs-transfer/index.json"), b"{not json").unwrap();
        let loaded = init_site(&station).unwrap();
        assert!(loaded.entries.is_empty());
        let backup = loaded.corrupt_backup.expect("backup path");
        assert!(backup.exists());
        assert!(station.join(".srs-transfer/index.json").exists());
        let _ = fs::remove_dir_all(station);
    }

    #[test]
    fn restart_normalizes_fetching_sending_and_missing_cache() {
        let station = temp_dir("normalize");
        init_site(&station).unwrap();
        let mut entries = vec![
            entry("f", "fetching.txt", EntryStatus::Fetching),
            entry("s", "sending.txt", EntryStatus::Sending),
            entry("m", "missing.txt", EntryStatus::Ready),
            entry("ok", "ok.txt", EntryStatus::Ready),
        ];
        fs::create_dir_all(objects_dir(&station).join("f")).unwrap();
        fs::write(cache_temp_path(&station, "f", "job-test"), b"partial").unwrap();
        fs::create_dir_all(objects_dir(&station).join("ok")).unwrap();
        fs::write(objects_dir(&station).join("ok/ok.txt"), b"data").unwrap();
        save_index(&station, &entries).unwrap();
        let loaded = init_site(&station).unwrap();
        entries = loaded.entries;
        assert_eq!(entries[0].status, EntryStatus::Error);
        assert_eq!(entries[0].error.as_ref().unwrap().code, "interrupted");
        assert!(!cache_temp_path(&station, "f", "job-test").exists());
        assert_eq!(entries[1].status, EntryStatus::Ready);
        assert_eq!(entries[1].error.as_ref().unwrap().code, "interrupted");
        assert_eq!(entries[2].status, EntryStatus::Missing);
        assert_eq!(entries[3].status, EntryStatus::Ready);
        let _ = fs::remove_dir_all(station);
    }

    #[test]
    fn orphan_internal_temp_files_are_removed_but_user_part_files_survive() {
        let station = temp_dir("orphan");
        init_site(&station).unwrap();
        let dir = objects_dir(&station).join("x");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(".srs-part-job-1"), b"x").unwrap();
        fs::write(dir.join("report.part"), b"x").unwrap();
        fs::write(dir.join("keep.txt"), b"x").unwrap();
        cleanup_internal_temp_files(&station);
        assert!(!dir.join(".srs-part-job-1").exists());
        assert!(dir.join("report.part").exists());
        assert!(dir.join("keep.txt").exists());
        let _ = fs::remove_dir_all(station);
    }

    #[test]
    fn settings_round_trip_and_corruption_falls_back_to_default() {
        let app = temp_dir("settings");
        fs::create_dir_all(&app).unwrap();
        let default_station = app.join("station");
        let settings = TransferSettings {
            station_dir: default_station.to_string_lossy().into_owned(),
            quota_bytes: 1234,
        };
        save_settings(&app, &settings).unwrap();
        let loaded = load_settings(&app, &default_station);
        assert_eq!(loaded.quota_bytes, 1234);
        fs::write(settings_path(&app), b"{broken").unwrap();
        let fallback = load_settings(&app, &default_station);
        assert_eq!(fallback.quota_bytes, DEFAULT_QUOTA_BYTES);

        // A syntactically valid settings file with an invalid station path
        // keeps that original value; startup, not the loader, chooses fallback.
        fs::write(
            settings_path(&app),
            br#"{"stationDir":"relative/site","quotaBytes":99}"#,
        )
        .unwrap();
        let preserved = load_settings(&app, &default_station);
        assert_eq!(preserved.station_dir, "relative/site");
        assert_eq!(preserved.quota_bytes, 99);
        let _ = fs::remove_dir_all(app);
    }
}
