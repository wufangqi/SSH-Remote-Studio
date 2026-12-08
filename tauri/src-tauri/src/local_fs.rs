//! Local filesystem commands for the machine running the app.
//!
//! The renderer uses one POSIX-style *virtual* path model on every platform:
//! * Windows: `C:\Users\me` ⇔ `/C:/Users/me`, drive root `C:\` ⇔ `/C:`.
//! * Unix/macOS: native absolute paths are already the virtual path.
//!
//! UNC (`//server/share`, `\\server\share`) and verbatim device paths
//! (`\\?\...`) are rejected in this MVP. The backend performs the virtual ↔
//! native conversion; callers only send paths, payloads and sizes.
//!
//! These commands are intentionally independent of the SSH/SFTP connection
//! registry: the local browser must work without a session and must never reuse
//! a connection's SFTP handle.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::UNIX_EPOCH;

use base64::Engine;

use crate::commands::{
    self, AppState, SftpContent, SftpDownload, SftpEntry, SftpMetadata, SftpPathResult,
    SftpRemoveResult, SftpRenameResult, SftpUploadAbort, SftpUploadBegin, SftpUploadChunk,
    CONFLICT_ERROR_CODE, EXISTS_ERROR_CODE, INVALID_INPUT_ERROR_CODE, IS_DIRECTORY_ERROR_CODE,
    NOT_EMPTY_ERROR_CODE, NOT_FOUND_ERROR_CODE, TOO_LARGE_ERROR_CODE, TREE_LIMIT_ERROR_CODE,
};

const DEFAULT_READ_BYTES: usize = 8 * 1024 * 1024;
const MAX_READ_BYTES: usize = 20 * 1024 * 1024;
const MAX_WRITE_BYTES: usize = 8 * 1024 * 1024;
const MAX_BASE64_BYTES: usize = (MAX_WRITE_BYTES + 2) / 3 * 4;
const MAX_TREE_DEPTH: u32 = 64;
const MAX_TREE_ENTRIES: u32 = 50_000;
const MAX_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;
const UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;
const UPLOAD_CHUNK_BASE64: usize = (UPLOAD_CHUNK_BYTES + 2) / 3 * 4;
const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;
const TRANSFER_TEMP_SUFFIX: &str = ".part";
const WINDOWS_REPARSE_POINT: u32 = 0x400;

static NEXT_LOCAL_TRANSFER: AtomicU64 = AtomicU64::new(1);

fn coded(code: &str, message: impl Into<String>) -> String {
    format!("{code}: {}", message.into())
}

fn invalid(message: impl Into<String>) -> String {
    coded(INVALID_INPUT_ERROR_CODE, message)
}

fn io_error(context: &str, path: &Path, error: std::io::Error) -> String {
    use std::io::ErrorKind;
    let native = path.to_string_lossy();
    let code = match error.kind() {
        ErrorKind::NotFound => NOT_FOUND_ERROR_CODE,
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::AlreadyExists => EXISTS_ERROR_CODE,
        ErrorKind::IsADirectory => IS_DIRECTORY_ERROR_CODE,
        ErrorKind::NotADirectory | ErrorKind::InvalidInput => INVALID_INPUT_ERROR_CODE,
        ErrorKind::DirectoryNotEmpty => NOT_EMPTY_ERROR_CODE,
        _ if is_cross_device(&error) => INVALID_INPUT_ERROR_CODE,
        _ => {
            return coded(
                "localfs",
                format!("{context} failed for {native}: {error}"),
            );
        }
    };
    let detail = if is_cross_device(&error) {
        format!("{context} failed for {native}: cross-device move is not supported")
    } else {
        format!("{context} failed for {native}: {error}")
    };
    coded(code, detail)
}

fn is_cross_device(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(18) // EXDEV
    }
    #[cfg(windows)]
    {
        error.raw_os_error() == Some(17) // ERROR_NOT_SAME_DEVICE
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = error;
        false
    }
}

// ---------- virtual path model ----------

fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

/// Normalize to `/...`; rejects relative input, `..`, UNC and device paths.
fn normalize_virtual(raw: &str) -> Result<String, String> {
    if raw.trim().is_empty() {
        return Err(invalid("Path must not be empty"));
    }
    if raw.contains('\0') {
        return Err(invalid("Path must not contain a NUL byte"));
    }
    #[cfg(windows)]
    {
        if raw.contains('\\') {
            return Err(invalid(
                "Use POSIX-style virtual paths (for example /C:/Users/me)",
            ));
        }
    }
    if raw.starts_with("//") {
        return Err(invalid("UNC paths are not supported"));
    }
    if !raw.starts_with('/') {
        return Err(invalid("Path must be absolute"));
    }

    let mut segments = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(invalid("Refusing a path that contains a '..' component"));
        }
        segments.push(segment);
    }

    #[cfg(windows)]
    {
        if segments.is_empty() {
            return Ok("/".to_string());
        }
        let drive = segments[0];
        let bytes = drive.as_bytes();
        if bytes.len() != 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
            return Err(invalid(
                "Windows virtual paths must start with a drive, for example /C:/Users",
            ));
        }
        let drive = drive.to_ascii_uppercase();
        for segment in &segments[1..] {
            if segment.contains(':') {
                return Err(invalid("Alternate data streams are not supported"));
            }
        }
        let mut normalized = format!("/{drive}");
        for segment in &segments[1..] {
            normalized.push('/');
            normalized.push_str(segment);
        }
        Ok(normalized)
    }

    #[cfg(not(windows))]
    {
        if segments.is_empty() {
            return Ok("/".to_string());
        }
        Ok(format!("/{}", segments.join("/")))
    }
}

pub(crate) fn virtual_to_native(raw: &str) -> Result<(String, PathBuf), String> {
    let normalized = normalize_virtual(raw)?;
    #[cfg(windows)]
    {
        if normalized == "/" {
            return Err(invalid(
                "A Windows drive is required (use the roots listing for drives)",
            ));
        }
        let rest = &normalized[1..];
        let mut parts = rest.split('/');
        let drive = parts.next().unwrap_or_default();
        let mut native = PathBuf::from(format!("{drive}\\"));
        for part in parts {
            native.push(part);
        }
        Ok((normalized, native))
    }
    #[cfg(not(windows))]
    {
        let native = PathBuf::from(&normalized);
        Ok((normalized, native))
    }
}

fn native_to_virtual(path: &Path) -> String {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy().replace('\\', "/");
        let trimmed = text.trim_end_matches('/');
        format!("/{trimmed}")
    }
    #[cfg(not(windows))]
    {
        path.to_string_lossy().into_owned()
    }
}

#[cfg(windows)]
fn is_root_virtual(normalized: &str) -> bool {
    normalized == "/"
        || (normalized.len() == 3
            && normalized.as_bytes()[2] == b':'
            && normalized.as_bytes()[1].is_ascii_alphabetic())
}

#[cfg(not(windows))]
fn is_root_virtual(normalized: &str) -> bool {
    normalized == "/"
}

fn same_virtual(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn validate_home_path(path: PathBuf) -> Result<PathBuf, String> {
    let text = path.to_string_lossy();
    if text.trim().is_empty() {
        return Err(coded("localfs", "The user home directory is unavailable"));
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let lower = text.to_ascii_lowercase();
        if lower.starts_with(r"\\") || lower.starts_with("//") || lower.starts_with("\\\\?\\") {
            return Err(coded(
                "localfs",
                "UNC and device home directories are not supported",
            ));
        }
        let disk = matches!(
            path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
        );
        if !path.is_absolute() || !disk {
            return Err(coded("localfs", "The user home directory is not an absolute drive path"));
        }
    }
    #[cfg(not(windows))]
    {
        if !path.is_absolute() || text.starts_with("//") {
            return Err(coded("localfs", "The user home directory is not an absolute path"));
        }
    }
    Ok(path)
}

fn home_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let mut last_error = None;
        if let Some(home) = std::env::var_os("USERPROFILE") {
            match validate_home_path(PathBuf::from(home)) {
                Ok(path) => return Ok(path),
                Err(error) => last_error = Some(error),
            }
        }
        let drive = std::env::var_os("HOMEDRIVE");
        let path = std::env::var_os("HOMEPATH");
        if let (Some(drive), Some(path)) = (drive, path) {
            let mut home = PathBuf::from(drive);
            home.push(path);
            match validate_home_path(home) {
                Ok(path) => return Ok(path),
                Err(error) => last_error = Some(error),
            }
        }
        return Err(last_error
            .unwrap_or_else(|| coded("localfs", "The user home directory is unavailable")));
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            return validate_home_path(PathBuf::from(home));
        }
        Err(coded("localfs", "The user home directory is unavailable"))
    }
}

#[cfg(windows)]
fn reserved_windows_name(normalized: &str) -> bool {
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
        "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let name = normalized.rsplit('/').next().unwrap_or("");
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(|character: char| character == ' ' || character == '.')
        .to_ascii_uppercase();
    RESERVED.contains(&stem.as_str())
}

#[cfg(not(windows))]
fn reserved_windows_name(_normalized: &str) -> bool {
    false
}

fn reject_reserved_name(normalized: &str) -> Result<(), String> {
    if reserved_windows_name(normalized) {
        return Err(invalid(
            "Windows reserved device names cannot be created or replaced",
        ));
    }
    Ok(())
}

/// Refuse destructive targets at the filesystem root, a drive root and the
/// user's home root. `..` is already rejected by path normalization.
fn mutable_target(raw: &str) -> Result<(String, PathBuf), String> {
    let (normalized, native) = virtual_to_native(raw)?;
    if is_root_virtual(&normalized) {
        return Err(invalid("Refusing to modify a filesystem root"));
    }
    if let Ok(home) = home_dir() {
        if same_virtual(&normalized, &native_to_virtual(&home)) {
            return Err(invalid("Refusing to modify the user home root"));
        }
    }
    Ok((normalized, native))
}

// ---------- metadata / links ----------

pub(crate) fn is_link_like(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink()
            || (metadata.file_attributes() & WINDOWS_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn remove_link(path: &Path, metadata: &Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if metadata.file_type().is_symlink_dir() {
            return fs::remove_dir(path);
        }
        // Junctions/reparse directories are not always reported as symlink
        // dirs; only fall back for entries the caller already classified as a
        // link, so this never follows a real directory.
        return fs::remove_file(path).or_else(|_| fs::remove_dir(path));
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        fs::remove_file(path)
    }
}

fn mtime_ms(metadata: &Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
}

fn metadata_mode(metadata: &Metadata) -> Option<u32> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Some(metadata.permissions().mode() & 0o7777)
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}

fn local_metadata(path: Option<String>, metadata: &Metadata) -> SftpMetadata {
    SftpMetadata {
        path,
        is_dir: metadata.is_dir() && !is_link_like(metadata),
        size: metadata.len(),
        mtime: mtime_ms(metadata),
        mode: metadata_mode(metadata),
    }
}

fn local_entry(path: &Path, file_name: String) -> Result<SftpEntry, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| io_error("lstat", path, error))?;
    Ok(SftpEntry {
        name: file_name,
        path: native_to_virtual(path),
        is_dir: metadata.is_dir() && !is_link_like(&metadata),
        is_symlink: is_link_like(&metadata),
        len: metadata.len(),
    })
}

fn sort_entries(entries: &mut [SftpEntry]) {
    entries.sort_by(|left, right| {
        right
            .is_dir
            .cmp(&left.is_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
}

#[cfg(windows)]
fn drive_entries() -> Vec<SftpEntry> {
    let mut entries = Vec::new();
    for letter in b'A'..=b'Z' {
        let drive = char::from(letter);
        if Path::new(&format!("{drive}:\\")).exists() {
            entries.push(SftpEntry {
                name: format!("{drive}:"),
                path: format!("/{drive}:"),
                is_dir: true,
                is_symlink: false,
                len: 0,
            });
        }
    }
    entries
}

// ---------- limits / tree deletion ----------

fn too_large_error(size: u64, max_bytes: u64, reason: &str) -> String {
    coded(
        TOO_LARGE_ERROR_CODE,
        format!("size={size} maxBytes={max_bytes} ({reason})"),
    )
}

fn tree_limit_error(entries: u32, depth: u32, removed: u32, partial: bool) -> String {
    coded(
        TREE_LIMIT_ERROR_CODE,
        format!(
            "entries={entries} maxEntries={MAX_TREE_ENTRIES} depth={depth} maxDepth={MAX_TREE_DEPTH} removed={removed} partial={partial} (directory tree exceeds the entry/depth limit)"
        ),
    )
}

fn check_tree_limits(entries: u32, depth: u32) -> Result<(), String> {
    if depth > MAX_TREE_DEPTH || entries > MAX_TREE_ENTRIES {
        return Err(tree_limit_error(entries, depth, 0, false));
    }
    Ok(())
}

fn measure_tree(root: &Path) -> Result<(), String> {
    let mut stack = vec![(root.to_path_buf(), 1u32)];
    let mut entries = 0u32;
    while let Some((path, depth)) = stack.pop() {
        check_tree_limits(entries, depth)?;
        let metadata =
            fs::symlink_metadata(&path).map_err(|error| io_error("lstat", &path, error))?;
        if !metadata.is_dir() || is_link_like(&metadata) {
            continue;
        }
        let children = fs::read_dir(&path).map_err(|error| io_error("list", &path, error))?;
        for child in children {
            let child = child.map_err(|error| io_error("list", &path, error))?;
            entries = entries.saturating_add(1);
            check_tree_limits(entries, depth)?;
            stack.push((child.path(), depth + 1));
        }
    }
    Ok(())
}

enum RemoveTask {
    Inspect(PathBuf, u32),
    RemoveDir(PathBuf),
}

fn remove_tree(root: &Path) -> Result<(), String> {
    measure_tree(root)?;
    let mut stack = vec![RemoveTask::Inspect(root.to_path_buf(), 1)];
    let mut entries = 0u32;
    let mut removed = 0u32;
    while let Some(task) = stack.pop() {
        match task {
            RemoveTask::Inspect(path, depth) => {
                if depth > MAX_TREE_DEPTH {
                    return Err(tree_limit_error(entries, depth, removed, true));
                }
                let metadata = fs::symlink_metadata(&path)
                    .map_err(|error| io_error("lstat", &path, error))?;
                if metadata.is_dir() && !is_link_like(&metadata) {
                    let children =
                        fs::read_dir(&path).map_err(|error| io_error("list", &path, error))?;
                    let mut paths = Vec::new();
                    for child in children {
                        let child = child.map_err(|error| io_error("list", &path, error))?;
                        entries = entries.saturating_add(1);
                        if entries > MAX_TREE_ENTRIES {
                            return Err(tree_limit_error(entries, depth, removed, true));
                        }
                        paths.push(child.path());
                    }
                    stack.push(RemoveTask::RemoveDir(path));
                    for child in paths.into_iter().rev() {
                        stack.push(RemoveTask::Inspect(child, depth + 1));
                    }
                } else if is_link_like(&metadata) {
                    remove_link(&path, &metadata)
                        .map_err(|error| io_error("remove", &path, error))?;
                    removed = removed.saturating_add(1);
                } else {
                    fs::remove_file(&path).map_err(|error| io_error("remove", &path, error))?;
                    removed = removed.saturating_add(1);
                }
            }
            RemoveTask::RemoveDir(path) => {
                fs::remove_dir(&path).map_err(|error| io_error("rmdir", &path, error))?;
                removed = removed.saturating_add(1);
            }
        }
    }
    Ok(())
}


// ---------- commands ----------

pub fn local_fs_home() -> Result<String, String> {
    Ok(native_to_virtual(&home_dir()?))
}

pub fn local_fs_list(path: &str) -> Result<Vec<SftpEntry>, String> {
    #[cfg(windows)]
    let normalized = normalize_virtual(path)?;
    #[cfg(windows)]
    if normalized == "/" {
        let mut entries = drive_entries();
        sort_entries(&mut entries);
        return Ok(entries);
    }
    let (_, native) = virtual_to_native(path)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(&native).map_err(|error| io_error("list", &native, error))? {
        // One malformed/reserved entry must not fail the whole directory. A
        // `nul` file created through a WSL/extended path is the common case:
        // lstat on the normal spelling hits the NUL device and returns os
        // error 1. Skip only that entry; real listing/read errors still fail.
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if reserved_windows_name(&name) {
            continue;
        }
        match local_entry(&entry.path(), name) {
            Ok(item) => entries.push(item),
            Err(_) => continue,
        }
    }
    sort_entries(&mut entries);
    Ok(entries)
}

pub fn local_fs_stat(path: &str) -> Result<SftpMetadata, String> {
    let (normalized, native) = virtual_to_native(path)?;
    reject_reserved_name(&normalized)?;
    let metadata =
        fs::symlink_metadata(&native).map_err(|error| io_error("stat", &native, error))?;
    Ok(local_metadata(Some(normalized), &metadata))
}

pub fn local_fs_realpath(path: &str) -> Result<String, String> {
    let (normalized, native) = virtual_to_native(path)?;
    reject_reserved_name(&normalized)?;
    let canonical = fs::canonicalize(&native).map_err(|error| io_error("realpath", &native, error))?;
    Ok(native_to_virtual(&strip_verbatim(canonical)))
}

/// Compatibility entry point: production reads go through `_with`, but older
/// call sites and tests keep the non-truncating signature.
#[allow(dead_code)]
pub fn local_fs_read(path: &str, max_bytes: Option<usize>) -> Result<SftpContent, String> {
    local_fs_read_with(path, max_bytes, false)
}

/// Read a local file, optionally returning the first `max_bytes` of a larger
/// file instead of rejecting it. `total_size` is the size observed when the
/// file was opened; the payload is always capped at the requested limit.
pub fn local_fs_read_with(
    path: &str,
    max_bytes: Option<usize>,
    truncate: bool,
) -> Result<SftpContent, String> {
    let limit = max_bytes
        .unwrap_or(DEFAULT_READ_BYTES)
        .max(1)
        .min(MAX_READ_BYTES);
    let (normalized, native) = virtual_to_native(path)?;
    reject_reserved_name(&normalized)?;
    let metadata = fs::metadata(&native).map_err(|error| io_error("stat", &native, error))?;
    if metadata.is_dir() {
        return Err(coded(
            IS_DIRECTORY_ERROR_CODE,
            format!("{} is a directory", native_to_virtual(&native)),
        ));
    }
    let total_size = metadata.len();
    if !truncate && total_size > limit as u64 {
        return Err(too_large_error(
            total_size,
            limit as u64,
            "file exceeds the read limit",
        ));
    }
    let mut file = File::open(&native).map_err(|error| io_error("open", &native, error))?;
    let mut data = Vec::new();
    (&mut file)
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|error| io_error("read", &native, error))?;
    let mut truncated = false;
    if data.len() > limit {
        if !truncate {
            return Err(too_large_error(
                data.len() as u64,
                limit as u64,
                "file exceeds the read limit",
            ));
        }
        data.truncate(limit);
        truncated = true;
    }
    Ok(SftpContent {
        bytes: data.len(),
        total_size: total_size.max(data.len() as u64),
        truncated,
        base64: base64::engine::general_purpose::STANDARD.encode(data),
        mtime: mtime_ms(&metadata),
        mode: metadata_mode(&metadata),
    })
}

fn decode_write(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > MAX_BASE64_BYTES {
        return Err(too_large_error(
            encoded.len() as u64,
            MAX_WRITE_BYTES as u64,
            "write payload exceeds the 8 MiB limit",
        ));
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("{INVALID_INPUT_ERROR_CODE}: Invalid base64 payload: {error}"))?;
    if data.len() > MAX_WRITE_BYTES {
        return Err(too_large_error(
            data.len() as u64,
            MAX_WRITE_BYTES as u64,
            "write payload exceeds the 8 MiB limit",
        ));
    }
    Ok(data)
}

/// Refuse a cross-volume rename before touching an overwrite target: deleting
/// the destination and only then failing would lose it. The final `rename`
/// still maps a racing EXDEV/ERROR_NOT_SAME_DEVICE to EINVAL.
fn ensure_same_device(old: &Path, new: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let old_device = fs::metadata(old).map(|metadata| metadata.dev()).ok();
        let probe = if new.exists() {
            Some(new.to_path_buf())
        } else {
            new.parent().map(Path::to_path_buf)
        };
        let new_device = probe
            .and_then(|path| fs::metadata(path).ok())
            .map(|metadata| metadata.dev());
        if let (Some(old_device), Some(new_device)) = (old_device, new_device) {
            if old_device != new_device {
                return Err(invalid("cross-device move is not supported"));
            }
        }
    }
    #[cfg(windows)]
    {
        let drive = |path: &Path| {
            path.components().find_map(|component| match component {
                std::path::Component::Prefix(prefix) => {
                    Some(prefix.as_os_str().to_string_lossy().to_lowercase())
                }
                _ => None,
            })
        };
        if let (Some(old_drive), Some(new_drive)) = (drive(old), drive(new)) {
            if old_drive != new_drive {
                return Err(invalid("cross-device move is not supported"));
            }
        }
    }
    Ok(())
}

fn conflict_error(expected: u64, actual: Option<u64>) -> String {
    coded(
        CONFLICT_ERROR_CODE,
        format!(
            "local file changed since it was opened (expected mtime {expected} ms, actual {})",
            actual.map_or_else(|| "missing".to_string(), |value| format!("{value} ms"))
        ),
    )
}

pub fn local_fs_write(
    path: &str,
    base64: &str,
    expected_mtime: Option<u64>,
    mode: Option<u32>,
) -> Result<SftpMetadata, String> {
    let (normalized, native) = mutable_target(path)?;
    reject_reserved_name(&normalized)?;
    let data = decode_write(base64)?;
    if let Some(expected) = expected_mtime {
        let current = fs::metadata(&native).ok().and_then(|metadata| mtime_ms(&metadata));
        if current != Some(expected) {
            return Err(conflict_error(expected, current));
        }
    }
    let mut file = File::create(&native).map_err(|error| io_error("write", &native, error))?;
    file.write_all(&data)
        .and_then(|_| file.flush())
        .map_err(|error| io_error("write", &native, error))?;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&native, fs::Permissions::from_mode(mode & 0o7777))
            .map_err(|error| io_error("chmod", &native, error))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    let metadata = fs::metadata(&native).map_err(|error| io_error("stat", &native, error))?;
    Ok(local_metadata(Some(normalized), &metadata))
}

pub fn local_fs_mkdir(path: &str, recursive: bool) -> Result<SftpPathResult, String> {
    let (normalized, native) = mutable_target(path)?;
    reject_reserved_name(&normalized)?;
    if let Ok(metadata) = fs::symlink_metadata(&native) {
        if metadata.is_dir() && !is_link_like(&metadata) {
            return Ok(SftpPathResult { path: normalized });
        }
        return Err(coded(
            EXISTS_ERROR_CODE,
            format!("{} already exists and is not a directory", normalized),
        ));
    }
    if recursive {
        fs::create_dir_all(&native).map_err(|error| io_error("mkdir", &native, error))?;
    } else {
        fs::create_dir(&native).map_err(|error| io_error("mkdir", &native, error))?;
    }
    Ok(SftpPathResult { path: normalized })
}

fn rename_temp_sibling(target: &Path) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|value| value.to_os_string())
        .unwrap_or_else(|| std::ffi::OsString::from("rename"));
    name.push(format!(".{}.rename", next_transfer_id("rename")));
    target.with_file_name(name)
}

#[cfg(windows)]
fn windows_case_same(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

#[cfg(not(windows))]
fn windows_case_same(_left: &Path, _right: &Path) -> bool {
    false
}

fn rollback_rename(temp: &Path, original: &Path) {
    if fs::symlink_metadata(temp).is_ok() {
        let _ = fs::rename(temp, original);
    }
}

#[cfg(test)]
thread_local! {
    static FORCE_RENAME_FAILURE: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

/// Move source aside, then replace the destination without ever deleting the
/// destination before the source is safe. Used for overwrite and case-only
/// renames. The destination must not be a directory.
fn rename_via_temp(
    old_native: &Path,
    new_native: &Path,
    replace_target: bool,
) -> Result<(), String> {
    let source_temp = rename_temp_sibling(old_native);
    if fs::symlink_metadata(&source_temp).is_ok() {
        return Err(invalid("Could not allocate a rename staging name"));
    }
    // Target backup: an existing destination is moved aside, never deleted
    // before the source is safely in place.
    let mut target_backup: Option<(PathBuf, Metadata)> = None;
    if replace_target {
        if let Ok(metadata) = fs::symlink_metadata(new_native) {
            if metadata.is_dir() && !is_link_like(&metadata) {
                return Err(coded(
                    IS_DIRECTORY_ERROR_CODE,
                    format!("{} is a directory", new_native.display()),
                ));
            }
            let backup = rename_temp_sibling(new_native);
            if fs::symlink_metadata(&backup).is_ok() {
                return Err(invalid("Could not allocate a rename staging name"));
            }
            if let Err(error) = fs::rename(new_native, &backup) {
                return Err(io_error("stage target", new_native, error));
            }
            target_backup = Some((backup, metadata));
        }
    }

    if let Err(error) = fs::rename(old_native, &source_temp) {
        if let Some((backup, _)) = target_backup.take() {
            let _ = fs::rename(&backup, new_native);
        }
        return Err(io_error("rename", old_native, error));
    }
    #[cfg(test)]
    if FORCE_RENAME_FAILURE.with(|flag| flag.get()) {
        rollback_rename(&source_temp, old_native);
        if let Some((backup, _)) = target_backup.take() {
            let _ = fs::rename(&backup, new_native);
        }
        return Err(coded("localfs", "forced rename failure for tests"));
    }
    if let Err(error) = fs::rename(&source_temp, new_native) {
        rollback_rename(&source_temp, old_native);
        if let Some((backup, _)) = target_backup.take() {
            let _ = fs::rename(&backup, new_native);
        }
        return Err(io_error("rename", new_native, error));
    }
    if let Some((backup, metadata)) = target_backup {
        let removed = if is_link_like(&metadata) {
            remove_link(&backup, &metadata)
        } else {
            fs::remove_file(&backup)
        };
        if let Err(error) = removed {
            return Err(io_error("remove rename backup", &backup, error));
        }
    }
    Ok(())
}

pub fn local_fs_rename(
    old_path: &str,
    new_path: &str,
    overwrite: bool,
) -> Result<SftpRenameResult, String> {
    let (old_virtual, old_native) = mutable_target(old_path)?;
    let (new_virtual, new_native) = mutable_target(new_path)?;
    reject_reserved_name(&new_virtual)?;
    if fs::symlink_metadata(&old_native).is_err() {
        return Err(coded(
            NOT_FOUND_ERROR_CODE,
            format!("{old_virtual}: no such file or directory"),
        ));
    }
    if old_native == new_native {
        return Ok(SftpRenameResult {
            old_path: old_virtual,
            new_path: new_virtual,
        });
    }
    ensure_same_device(&old_native, &new_native)?;
    if let Ok(metadata) = fs::symlink_metadata(&new_native) {
        // Same entry under a different case (Windows) is a rename, not an
        // overwrite conflict.
        // Only a case-only spelling of the same path is a rename. Canonical
        // equality would also match a symlink and its target, which must stay
        // an overwrite (or EEXIST), never a silent replacement of the target.
        let case_same = windows_case_same(&old_native, &new_native);
        if case_same {
            rename_via_temp(&old_native, &new_native, false)?;
            return Ok(SftpRenameResult {
                old_path: old_virtual,
                new_path: new_virtual,
            });
        }
        if metadata.is_dir() && !is_link_like(&metadata) {
            return Err(coded(
                IS_DIRECTORY_ERROR_CODE,
                format!("{new_virtual} is a directory"),
            ));
        }
        if !overwrite {
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{new_virtual} already exists"),
            ));
        }
        rename_via_temp(&old_native, &new_native, true)?;
        return Ok(SftpRenameResult {
            old_path: old_virtual,
            new_path: new_virtual,
        });
    }
    fs::rename(&old_native, &new_native).map_err(|error| io_error("rename", &old_native, error))?;
    Ok(SftpRenameResult {
        old_path: old_virtual,
        new_path: new_virtual,
    })
}

pub fn local_fs_remove(path: &str, recursive: bool) -> Result<SftpRemoveResult, String> {
    let (normalized, native) = mutable_target(path)?;
    let metadata = match fs::symlink_metadata(&native) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(coded(
                NOT_FOUND_ERROR_CODE,
                format!("{normalized}: no such file or directory"),
            ));
        }
        Err(error) => return Err(io_error("lstat", &native, error)),
    };
    if metadata.is_dir() && !is_link_like(&metadata) {
        if recursive {
            remove_tree(&native)?;
        } else {
            let mut children =
                fs::read_dir(&native).map_err(|error| io_error("list", &native, error))?;
            match children.next() {
                Some(Ok(_)) => {
                    return Err(coded(
                        NOT_EMPTY_ERROR_CODE,
                        format!("{normalized}: directory not empty"),
                    ));
                }
                Some(Err(error)) => return Err(io_error("list", &native, error)),
                None => {}
            }
            fs::remove_dir(&native).map_err(|error| io_error("rmdir", &native, error))?;
        }
    } else if is_link_like(&metadata) {
        remove_link(&native, &metadata).map_err(|error| io_error("remove", &native, error))?;
    } else {
        fs::remove_file(&native).map_err(|error| io_error("remove", &native, error))?;
    }
    Ok(SftpRemoveResult {
        path: normalized,
        removed: true,
    })
}

// ---------- local uploads ----------

pub struct LocalUploadSession {
    size: u64,
    received: u64,
    overwrite: bool,
    mode: Option<u32>,
}

pub struct LocalUploadHandle {
    pub cancelled: AtomicBool,
    pub session: StdMutex<LocalUploadSession>,
    pub temp_path: PathBuf,
    pub target_path: PathBuf,
    pub target_virtual: String,
}

fn next_transfer_id(kind: &str) -> String {
    format!(
        "local-{kind}-{}",
        NEXT_LOCAL_TRANSFER.fetch_add(1, Ordering::Relaxed)
    )
}

fn temp_sibling(target: &Path, id: &str) -> Result<PathBuf, String> {
    let name = target
        .file_name()
        .ok_or_else(|| invalid("Upload path must name a file"))?;
    let mut temp_name = name.to_os_string();
    temp_name.push(format!(".{id}{TRANSFER_TEMP_SUFFIX}"));
    Ok(target.with_file_name(temp_name))
}

fn upload_not_found() -> String {
    coded(NOT_FOUND_ERROR_CODE, "Local upload session not found")
}

fn upload_handle(state: &AppState, upload_id: &str) -> Option<Arc<LocalUploadHandle>> {
    state
        .local_uploads
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(upload_id)
        .cloned()
}

fn decode_upload_chunk(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > UPLOAD_CHUNK_BASE64 {
        return Err(too_large_error(
            encoded.len() as u64,
            UPLOAD_CHUNK_BASE64 as u64,
            "upload chunk exceeds the 1 MiB base64 limit",
        ));
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("{INVALID_INPUT_ERROR_CODE}: Invalid base64 payload: {error}"))?;
    if data.len() > UPLOAD_CHUNK_BYTES {
        return Err(too_large_error(
            data.len() as u64,
            UPLOAD_CHUNK_BYTES as u64,
            "upload chunk exceeds the 1 MiB limit",
        ));
    }
    Ok(data)
}

pub fn local_fs_upload_begin(
    state: &AppState,
    path: &str,
    size: u64,
    overwrite: bool,
) -> Result<SftpUploadBegin, String> {
    if path.trim_end().ends_with('/') {
        return Err(invalid("Upload path must name a file"));
    }
    if size > MAX_TRANSFER_BYTES {
        return Err(too_large_error(
            size,
            MAX_TRANSFER_BYTES,
            "upload exceeds the 512 MiB transfer limit",
        ));
    }
    let (target_virtual, target_path) = mutable_target(path)?;
    reject_reserved_name(&target_virtual)?;
    let mut mode = None;
    if let Ok(metadata) = fs::symlink_metadata(&target_path) {
        if metadata.is_dir() && !is_link_like(&metadata) {
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{target_virtual} is a directory"),
            ));
        }
        if !overwrite {
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{target_virtual} already exists"),
            ));
        }
        if !is_link_like(&metadata) {
            mode = metadata_mode(&metadata);
        }
    }
    let upload_id = next_transfer_id("upload");
    let temp_path = temp_sibling(&target_path, &upload_id)?;
    File::create(&temp_path).map_err(|error| io_error("create upload temp", &temp_path, error))?;
    let handle = Arc::new(LocalUploadHandle {
        cancelled: AtomicBool::new(false),
        session: StdMutex::new(LocalUploadSession {
            size,
            received: 0,
            overwrite,
            mode,
        }),
        temp_path,
        target_path,
        target_virtual,
    });
    state
        .local_uploads
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(upload_id.clone(), handle);
    Ok(SftpUploadBegin { upload_id })
}

pub fn local_fs_upload_chunk(
    state: &AppState,
    upload_id: &str,
    base64: &str,
) -> Result<SftpUploadChunk, String> {
    let data = decode_upload_chunk(base64)?;
    let handle = upload_handle(state, upload_id).ok_or_else(upload_not_found)?;
    let mut session = handle
        .session
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if handle.cancelled.load(Ordering::Acquire) {
        return Err(upload_not_found());
    }
    let next = session
        .received
        .checked_add(data.len() as u64)
        .ok_or_else(|| too_large_error(u64::MAX, session.size, "upload size overflowed"))?;
    if next > session.size.min(MAX_TRANSFER_BYTES) {
        return Err(too_large_error(
            next,
            session.size.min(MAX_TRANSFER_BYTES),
            "upload chunk exceeds the declared size",
        ));
    }
    let mut file = OpenOptions::new()
        .write(true)
        .open(&handle.temp_path)
        .map_err(|error| io_error("open upload temp", &handle.temp_path, error))?;
    file.seek(SeekFrom::Start(session.received))
        .map_err(|error| io_error("seek upload temp", &handle.temp_path, error))?;
    file.write_all(&data)
        .and_then(|_| file.flush())
        .map_err(|error| io_error("write upload temp", &handle.temp_path, error))?;
    drop(file);
    if handle.cancelled.load(Ordering::Acquire) {
        let _ = fs::remove_file(&handle.temp_path);
        return Err(upload_not_found());
    }
    session.received = next;
    Ok(SftpUploadChunk { received: next })
}

pub fn local_fs_upload_finish(
    state: &AppState,
    upload_id: &str,
) -> Result<SftpMetadata, String> {
    let handle = {
        let mut uploads = state
            .local_uploads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        uploads.remove(upload_id)
    }
    .ok_or_else(upload_not_found)?;
    let session = handle
        .session
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if handle.cancelled.load(Ordering::Acquire) {
        let _ = fs::remove_file(&handle.temp_path);
        return Err(upload_not_found());
    }
    if session.received != session.size {
        let _ = fs::remove_file(&handle.temp_path);
        return Err(coded(
            "validation",
            format!(
                "Upload received {} of {} bytes",
                session.received, session.size
            ),
        ));
    }
    if let Ok(metadata) = fs::symlink_metadata(&handle.target_path) {
        if metadata.is_dir() && !is_link_like(&metadata) {
            let _ = fs::remove_file(&handle.temp_path);
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{} is a directory", handle.target_virtual),
            ));
        }
        if !session.overwrite {
            let _ = fs::remove_file(&handle.temp_path);
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{} already exists", handle.target_virtual),
            ));
        }
        #[cfg(unix)]
        if let Some(mode) = session.mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(
                &handle.temp_path,
                fs::Permissions::from_mode(mode & 0o7777),
            );
        }
        #[cfg(not(unix))]
        let _ = session.mode;
        if is_link_like(&metadata) {
            remove_link(&handle.target_path, &metadata)
                .map_err(|error| io_error("replace", &handle.target_path, error))?;
        } else {
            fs::remove_file(&handle.target_path)
                .map_err(|error| io_error("replace", &handle.target_path, error))?;
        }
    }
    if let Err(error) = fs::rename(&handle.temp_path, &handle.target_path) {
        let _ = fs::remove_file(&handle.temp_path);
        return Err(io_error("finish upload", &handle.target_path, error));
    }
    let metadata = fs::metadata(&handle.target_path)
        .map_err(|error| io_error("stat", &handle.target_path, error))?;
    Ok(local_metadata(Some(handle.target_virtual.clone()), &metadata))
}

pub fn local_fs_upload_abort(
    state: &AppState,
    upload_id: &str,
) -> Result<SftpUploadAbort, String> {
    let handle = {
        let mut uploads = state
            .local_uploads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        uploads.remove(upload_id)
    };
    let Some(handle) = handle else {
        return Ok(SftpUploadAbort { removed: false });
    };
    handle.cancelled.store(true, Ordering::Release);
    // Never wait on a wedged chunk; the chunk path also removes its temp when
    // it notices cancellation.
    let removed = fs::remove_file(&handle.temp_path).is_ok();
    Ok(SftpUploadAbort { removed })
}

/// App exit/window destroy: stop accepting chunks and remove every staging
/// file that can still be deleted.
pub fn local_fs_cleanup_uploads(state: &AppState) -> usize {
    let entries = {
        let mut uploads = state
            .local_uploads
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        uploads.drain().collect::<Vec<_>>()
    };
    let count = entries.len();
    for (_, handle) in entries {
        handle.cancelled.store(true, Ordering::Release);
        let _ = fs::remove_file(&handle.temp_path);
    }
    count
}

// ---------- local downloads ----------

fn same_existing_file(left: &Path, right: &Path) -> bool {
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

fn unique_download_name(
    dir: &Path,
    file_name: &str,
    source: &Path,
) -> Result<String, String> {
    let path = Path::new(file_name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(file_name);
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{value}"))
        .unwrap_or_default();
    for index in 1..1000 {
        let candidate = format!("{stem} ({index}){extension}");
        let target = dir.join(&candidate);
        if !target.exists() && !same_existing_file(source, &target) {
            return Ok(candidate);
        }
    }
    Err(invalid("Could not choose a unique download name"))
}

fn remove_existing_download_target(target: &Path) -> Result<(), String> {
    match fs::symlink_metadata(target) {
        Ok(metadata) => {
            if metadata.is_dir() && !is_link_like(&metadata) {
                return Err(coded(
                    EXISTS_ERROR_CODE,
                    format!("{} is a directory", target.display()),
                ));
            }
            if is_link_like(&metadata) {
                remove_link(target, &metadata)
                    .map_err(|error| io_error("replace", target, error))
            } else {
                fs::remove_file(target).map_err(|error| io_error("replace", target, error))
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error("stat", target, error)),
    }
}

/// Copy `source` into `dir` with a `.part` + rename, protecting the source when
/// the requested name resolves to the source file itself.
fn download_to_dir(
    source_virtual: &str,
    dir: &Path,
    file_name: &str,
    overwrite: bool,
) -> Result<SftpDownload, String> {
    commands::validate_download_file_name(file_name)?;
    let (source_normalized, source) = virtual_to_native(source_virtual)?;
    reject_reserved_name(&source_normalized)?;
    let metadata = fs::metadata(&source).map_err(|error| io_error("stat", &source, error))?;
    if metadata.is_dir() {
        return Err(coded(
            IS_DIRECTORY_ERROR_CODE,
            format!("{source_virtual} is a directory"),
        ));
    }
    if metadata.len() > MAX_TRANSFER_BYTES {
        return Err(too_large_error(
            metadata.len(),
            MAX_TRANSFER_BYTES,
            "source file exceeds the 512 MiB download limit",
        ));
    }

    let mut name = file_name.to_string();
    let mut target = dir.join(&name);
    if target.parent() != Some(dir) {
        return Err(invalid("Download path escapes the download directory"));
    }
    if same_existing_file(&source, &target) {
        name = unique_download_name(dir, file_name, &source)?;
        target = dir.join(&name);
    }
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if metadata.is_dir() && !is_link_like(&metadata) {
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{} is a directory", target.display()),
            ));
        }
        if !overwrite {
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{} already exists", target.display()),
            ));
        }
    }

    let download_id = next_transfer_id("download");
    let temp = dir.join(format!("{name}.{download_id}{TRANSFER_TEMP_SUFFIX}"));
    let result = (|| {
        let mut input = File::open(&source).map_err(|error| io_error("open", &source, error))?;
        let mut output =
            File::create(&temp).map_err(|error| io_error("create", &temp, error))?;
        let mut buffer = vec![0u8; DOWNLOAD_CHUNK_BYTES];
        let mut copied = 0u64;
        loop {
            let read = input
                .read(&mut buffer)
                .map_err(|error| io_error("read", &source, error))?;
            if read == 0 {
                break;
            }
            copied = copied.saturating_add(read as u64);
            if copied > MAX_TRANSFER_BYTES {
                return Err(too_large_error(
                    copied,
                    MAX_TRANSFER_BYTES,
                    "source grew past the 512 MiB download limit",
                ));
            }
            output
                .write_all(&buffer[..read])
                .map_err(|error| io_error("write", &temp, error))?;
        }
        output
            .sync_all()
            .map_err(|error| io_error("flush", &temp, error))?;
        drop(output);
        if overwrite {
            remove_existing_download_target(&target)?;
        } else if fs::symlink_metadata(&target).is_ok() {
            // A concurrent writer appeared after the early check; never clobber
            // it when the caller did not ask for overwrite.
            return Err(coded(
                EXISTS_ERROR_CODE,
                format!("{} already exists", target.display()),
            ));
        }
        fs::rename(&temp, &target).map_err(|error| io_error("rename", &target, error))?;
        Ok(copied)
    })();
    match result {
        Ok(size) => Ok(SftpDownload {
            local_path: target.to_string_lossy().into_owned(),
            size,
        }),
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Err(error)
        }
    }
}

pub fn local_fs_download(
    source_virtual: &str,
    file_name: &str,
    overwrite: bool,
) -> Result<SftpDownload, String> {
    let dir = commands::prepare_download_dir()?;
    download_to_dir(source_virtual, &dir, file_name, overwrite)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "srs-local-fs-{tag}-{}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn virtual_path(&self) -> String {
            native_to_virtual(&self.0)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_base64(text: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(text.as_bytes())
    }

    fn body_virtual(path: &Path) -> String {
        native_to_virtual(path)
    }

    fn read_text(path: &str) -> String {
        let content = local_fs_read(path, None).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(content.base64)
            .unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn virtual_and_native_paths_round_trip() {
        #[cfg(windows)]
        {
            let (virtual_path, native) = virtual_to_native("/C:/Users/example").unwrap();
            assert_eq!(virtual_path, "/C:/Users/example");
            assert_eq!(native, PathBuf::from(r"C:\Users\example"));
            assert_eq!(native_to_virtual(&native), "/C:/Users/example");
            assert_eq!(normalize_virtual("/c:/Users/./example/").unwrap(), "/C:/Users/example");
            let (root, native_root) = virtual_to_native("/C:").unwrap();
            assert_eq!(root, "/C:");
            assert_eq!(native_root, PathBuf::from(r"C:\"));
        }
        #[cfg(not(windows))]
        {
            let (virtual_path, native) = virtual_to_native("/tmp/example").unwrap();
            assert_eq!(virtual_path, "/tmp/example");
            assert_eq!(native, PathBuf::from("/tmp/example"));
            assert_eq!(native_to_virtual(&native), "/tmp/example");
        }
    }

    #[test]
    fn unsafe_virtual_paths_are_rejected() {
        for path in ["", "relative", "..", "/a/../b", "//server/share", r"\\?\C:\x"] {
            let error = normalize_virtual(path).unwrap_err();
            assert!(
                error.starts_with(INVALID_INPUT_ERROR_CODE),
                "{path}: {error}"
            );
        }
        #[cfg(windows)]
        {
            let error = local_fs_remove("/C:", true).unwrap_err();
            assert!(error.starts_with(INVALID_INPUT_ERROR_CODE), "{error}");
        }
        #[cfg(not(windows))]
        {
            let error = local_fs_remove("/", true).unwrap_err();
            assert!(error.starts_with(INVALID_INPUT_ERROR_CODE), "{error}");
        }
        let home = local_fs_home().unwrap();
        let error = local_fs_remove(&home, true).unwrap_err();
        assert!(error.starts_with(INVALID_INPUT_ERROR_CODE), "{error}");
    }

    #[test]
    fn list_stat_read_write_and_conflict() {
        let temp = TempDir::new("rw");
        let dir = temp.virtual_path();
        let file = format!("{dir}/hello.txt");
        let written = local_fs_write(&file, &write_base64("hello"), None, None).unwrap();
        assert!(!written.is_dir);

        let read = local_fs_read(&file, None).unwrap();
        assert_eq!(read.bytes, 5);
        assert_eq!(read_text(&file), "hello");

        let entries = local_fs_list(&dir).unwrap();
        assert!(entries.iter().any(|entry| entry.name == "hello.txt" && !entry.is_dir));

        let stat = local_fs_stat(&file).unwrap();
        assert_eq!(stat.size, 5);
        assert!(stat.mtime.is_some());
        assert!(!stat.is_dir);

        let conflict = local_fs_write(&file, &write_base64("changed"), Some(1), None).unwrap_err();
        assert!(conflict.starts_with(CONFLICT_ERROR_CODE), "{conflict}");

        let too_large = local_fs_read(&file, Some(1)).unwrap_err();
        assert!(too_large.starts_with(TOO_LARGE_ERROR_CODE), "{too_large}");
    }

    #[test]
    fn truncated_reads_return_a_bounded_prefix() {
        let temp = TempDir::new("truncate");
        let dir = temp.virtual_path();
        let four = format!("{dir}/four.txt");
        let five = format!("{dir}/five.txt");
        local_fs_write(&four, &write_base64("abcd"), None, None).unwrap();
        local_fs_write(&five, &write_base64("abcde"), None, None).unwrap();

        let exact = local_fs_read_with(&four, Some(4), true).unwrap();
        assert_eq!(exact.bytes, 4);
        assert_eq!(exact.total_size, 4);
        assert!(!exact.truncated);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&exact.base64)
                .unwrap(),
            b"abcd".to_vec()
        );

        // The old entry point keeps the non-truncating behavior and still
        // reports the new metadata fields.
        let old = local_fs_read(&four, None).unwrap();
        assert_eq!(old.bytes, 4);
        assert_eq!(old.total_size, 4);
        assert!(!old.truncated);
        assert!(local_fs_read(&five, Some(4))
            .unwrap_err()
            .starts_with(TOO_LARGE_ERROR_CODE));

        let prefix = local_fs_read_with(&five, Some(4), true).unwrap();
        assert_eq!(prefix.bytes, 4);
        assert_eq!(prefix.total_size, 5);
        assert!(prefix.truncated);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&prefix.base64)
                .unwrap(),
            b"abcd".to_vec()
        );

        let refusal = local_fs_read_with(&five, Some(4), false).unwrap_err();
        assert!(refusal.starts_with(TOO_LARGE_ERROR_CODE), "{refusal}");

        let directory = local_fs_read_with(&dir, Some(4), true).unwrap_err();
        assert!(
            directory.starts_with(IS_DIRECTORY_ERROR_CODE),
            "{directory}"
        );

        // max_bytes=0 is treated as one byte rather than an empty payload.
        let zero = local_fs_read_with(&five, Some(0), true).unwrap();
        assert_eq!(zero.bytes, 1);
        assert_eq!(zero.total_size, 5);
        assert!(zero.truncated);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&zero.base64)
                .unwrap(),
            b"a".to_vec()
        );
    }

    #[test]
    fn mkdir_rename_and_remove() {
        let temp = TempDir::new("ops");
        let base = temp.virtual_path();
        let nested = format!("{base}/a/b");
        local_fs_mkdir(&nested, true).unwrap();
        assert!(local_fs_stat(&nested).unwrap().is_dir);

        let renamed = format!("{base}/a/c");
        local_fs_rename(&nested, &renamed, false).unwrap();
        assert!(local_fs_stat(&renamed).is_ok());
        assert!(local_fs_stat(&nested).is_err());

        let file_a = format!("{base}/a/c/file.txt");
        local_fs_write(&file_a, &write_base64("x"), None, None).unwrap();
        let file_b = format!("{base}/a/c/other.txt");
        local_fs_write(&file_b, &write_base64("y"), None, None).unwrap();
        let exists = local_fs_rename(&file_b, &file_a, false).unwrap_err();
        assert!(exists.starts_with(EXISTS_ERROR_CODE), "{exists}");
        local_fs_rename(&file_b, &file_a, true).unwrap();
        assert_eq!(read_text(&file_a), "y");

        let non_empty = local_fs_remove(&format!("{base}/a/c"), false).unwrap_err();
        assert!(non_empty.starts_with(NOT_EMPTY_ERROR_CODE), "{non_empty}");
        local_fs_remove(&format!("{base}/a/c"), true).unwrap();
        assert!(local_fs_stat(&format!("{base}/a/c")).is_err());
    }

    #[test]
    fn list_root_is_available_on_every_platform() {
        let entries = local_fs_list("/").unwrap();
        assert!(!entries.is_empty(), "root listing must not be empty");
        #[cfg(windows)]
        assert!(entries.iter().all(|entry| entry.is_dir && entry.path.len() == 3));
        #[cfg(not(windows))]
        assert!(entries.iter().any(|entry| entry.path.starts_with('/')));
    }

    #[test]
    fn tree_limits_are_enforced_before_deletion() {
        assert!(check_tree_limits(MAX_TREE_ENTRIES, MAX_TREE_DEPTH).is_ok());
        let too_many = check_tree_limits(MAX_TREE_ENTRIES + 1, MAX_TREE_DEPTH).unwrap_err();
        assert!(too_many.starts_with(TREE_LIMIT_ERROR_CODE), "{too_many}");
        let too_deep = check_tree_limits(0, MAX_TREE_DEPTH + 1).unwrap_err();
        assert!(too_deep.starts_with(TREE_LIMIT_ERROR_CODE), "{too_deep}");
    }

    fn has_part_file(dir: &Path) -> bool {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| entry.file_name().to_string_lossy().ends_with(TRANSFER_TEMP_SUFFIX))
    }

    #[test]
    fn local_upload_round_trip_parts_abort_cleanup_and_limits() {
        let state = AppState::default();
        let temp = TempDir::new("upload");
        let dir = temp.0.clone();
        let file = format!("{}/upload.txt", temp.virtual_path());
        let payload = b"hello upload";
        let begin = local_fs_upload_begin(&state, &file, payload.len() as u64, false).unwrap();
        let first = local_fs_upload_chunk(
            &state,
            &begin.upload_id,
            &base64::engine::general_purpose::STANDARD.encode(&payload[..5]),
        )
        .unwrap();
        assert_eq!(first.received, 5);
        let second = local_fs_upload_chunk(
            &state,
            &begin.upload_id,
            &base64::engine::general_purpose::STANDARD.encode(&payload[5..]),
        )
        .unwrap();
        assert_eq!(second.received, payload.len() as u64);
        let metadata = local_fs_upload_finish(&state, &begin.upload_id).unwrap();
        assert_eq!(metadata.size, payload.len() as u64);
        assert_eq!(read_text(&file), "hello upload");
        assert!(!has_part_file(&dir));

        // Existing target without overwrite is EEXIST; with overwrite it lands.
        let exists = local_fs_upload_begin(&state, &file, 1, false).unwrap_err();
        assert!(exists.starts_with(EXISTS_ERROR_CODE), "{exists}");
        let replace = local_fs_upload_begin(&state, &file, 3, true).unwrap();
        local_fs_upload_chunk(
            &state,
            &replace.upload_id,
            &write_base64("new"),
        )
        .unwrap();
        local_fs_upload_finish(&state, &replace.upload_id).unwrap();
        assert_eq!(read_text(&file), "new");

        // Abort and cleanup remove staging files and are idempotent.
        let abort_target = format!("{}/abort.txt", temp.virtual_path());
        let aborted = local_fs_upload_begin(&state, &abort_target, 1, false).unwrap();
        let abort = local_fs_upload_abort(&state, &aborted.upload_id).unwrap();
        assert!(abort.removed);
        assert!(!has_part_file(&dir));
        assert!(!local_fs_upload_abort(&state, &aborted.upload_id).unwrap().removed);

        let cleanup_target = format!("{}/cleanup.txt", temp.virtual_path());
        local_fs_upload_begin(&state, &cleanup_target, 1, false).unwrap();
        assert_eq!(local_fs_cleanup_uploads(&state), 1);
        assert!(state.local_uploads.lock().unwrap().is_empty());
        assert!(!has_part_file(&dir));

        // Partial finish removes the temp file and rejects.
        let partial_target = format!("{}/partial.txt", temp.virtual_path());
        let partial = local_fs_upload_begin(&state, &partial_target, 5, false).unwrap();
        local_fs_upload_chunk(&state, &partial.upload_id, &write_base64("ab")).unwrap();
        let incomplete = local_fs_upload_finish(&state, &partial.upload_id).unwrap_err();
        assert!(incomplete.starts_with("validation:"), "{incomplete}");
        assert!(!has_part_file(&dir));

        let oversized = local_fs_upload_begin(
            &state,
            &format!("{}/big.bin", temp.virtual_path()),
            MAX_TRANSFER_BYTES + 1,
            false,
        )
        .unwrap_err();
        assert!(oversized.starts_with(TOO_LARGE_ERROR_CODE), "{oversized}");
    }

    #[test]
    fn local_download_copies_with_overwrite_and_protects_the_source_name() {
        let state_source = TempDir::new("download-src");
        let source = format!("{}/report.txt", state_source.virtual_path());
        local_fs_write(&source, &write_base64("report-data"), None, None).unwrap();
        let downloads = TempDir::new("download-out");

        let copied = download_to_dir(&source, &downloads.0, "report.txt", false).unwrap();
        assert_eq!(copied.size, 11);
        let target = downloads.0.join("report.txt");
        assert_eq!(fs::read(&target).unwrap(), b"report-data");

        let exists = download_to_dir(&source, &downloads.0, "report.txt", false).unwrap_err();
        assert!(exists.starts_with(EXISTS_ERROR_CODE), "{exists}");
        fs::write(&target, b"old").unwrap();
        download_to_dir(&source, &downloads.0, "report.txt", true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"report-data");

        // Downloading next to the source with the same name must not truncate
        // the source: a unique sibling is created instead.
        let same = download_to_dir(&source, &state_source.0, "report.txt", true).unwrap();
        assert_eq!(read_text(&source), "report-data");
        assert_ne!(PathBuf::from(&same.local_path), state_source.0.join("report.txt"));
        assert!(same.local_path.contains("report (1).txt"), "{}", same.local_path);
        assert_eq!(fs::read(same.local_path).unwrap(), b"report-data");
    }

    fn has_rename_temp(dir: &Path) -> bool {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| entry.file_name().to_string_lossy().ends_with(".rename"))
    }

    #[test]
    fn rename_overwrite_rejects_directories_and_replaces_files_safely() {
        let temp = TempDir::new("rename");
        let base = temp.virtual_path();
        let source = format!("{base}/source.txt");
        local_fs_write(&source, &write_base64("source"), None, None).unwrap();
        let target_dir = temp.0.join("target-dir");
        fs::create_dir_all(&target_dir).unwrap();
        fs::write(target_dir.join("keep.txt"), b"keep").unwrap();

        let rejected = local_fs_rename(&source, &body_virtual(&target_dir), true).unwrap_err();
        assert!(
            rejected.starts_with(IS_DIRECTORY_ERROR_CODE) || rejected.starts_with(EXISTS_ERROR_CODE),
            "{rejected}"
        );
        assert_eq!(read_text(&source), "source");
        assert_eq!(fs::read(target_dir.join("keep.txt")).unwrap(), b"keep");
        assert!(!has_rename_temp(&temp.0));

        let target_file = format!("{base}/target.txt");
        local_fs_write(&target_file, &write_base64("old"), None, None).unwrap();
        local_fs_rename(&source, &target_file, true).unwrap();
        assert_eq!(read_text(&target_file), "source");
        assert!(!has_rename_temp(&temp.0));
    }

    #[cfg(windows)]
    #[test]
    fn rename_handles_case_only_changes() {
        let temp = TempDir::new("case");
        let lower = format!("{}/case.txt", temp.virtual_path());
        local_fs_write(&lower, &write_base64("case"), None, None).unwrap();
        let upper = format!("{}/CASE.txt", temp.virtual_path());
        local_fs_rename(&lower, &upper, false).unwrap();
        assert_eq!(fs::read(temp.0.join("CASE.txt")).unwrap(), b"case");
        assert!(!has_rename_temp(&temp.0));
    }

    #[test]
    fn failed_overwrite_restores_both_source_and_target() {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                FORCE_RENAME_FAILURE.with(|flag| flag.set(false));
            }
        }
        let temp = TempDir::new("rename-fail");
        let base = temp.virtual_path();
        let source = format!("{base}/source.txt");
        let target = format!("{base}/target.txt");
        local_fs_write(&source, &write_base64("source"), None, None).unwrap();
        local_fs_write(&target, &write_base64("target"), None, None).unwrap();

        FORCE_RENAME_FAILURE.with(|flag| flag.set(true));
        let _reset = Reset;
        let error = local_fs_rename(&source, &target, true).unwrap_err();
        assert!(error.starts_with("localfs:"), "{error}");
        assert_eq!(read_text(&source), "source");
        assert_eq!(read_text(&target), "target");
        assert!(!has_rename_temp(&temp.0));
    }

    #[test]
    fn rename_same_path_is_a_noop() {
        let temp = TempDir::new("same");
        let file = format!("{}/same.txt", temp.virtual_path());
        local_fs_write(&file, &write_base64("same"), None, None).unwrap();
        let result = local_fs_rename(&file, &file, false).unwrap();
        assert_eq!(result.old_path, result.new_path);
        assert_eq!(read_text(&file), "same");
    }

    #[cfg(windows)]
    #[test]
    fn windows_reserved_names_are_rejected_for_create_targets() {
        let state = AppState::default();
        let temp = TempDir::new("reserved");
        let base = temp.virtual_path();
        for name in ["CON", "NUL", "COM1.txt", "LPT1"] {
            let path = format!("{base}/{name}");
            let write = local_fs_write(&path, &write_base64("x"), None, None).unwrap_err();
            assert!(write.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {write}");
            let mkdir = local_fs_mkdir(&path, false).unwrap_err();
            assert!(mkdir.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {mkdir}");
            let upload = local_fs_upload_begin(&state, &path, 1, false).unwrap_err();
            assert!(upload.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {upload}");
            let stat = local_fs_stat(&path).unwrap_err();
            assert!(stat.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {stat}");
            let read = local_fs_read(&path, Some(1)).unwrap_err();
            assert!(read.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {read}");
            let realpath = local_fs_realpath(&path).unwrap_err();
            assert!(realpath.starts_with(INVALID_INPUT_ERROR_CODE), "{name}: {realpath}");
        }
        let source = format!("{base}/source.txt");
        local_fs_write(&source, &write_base64("x"), None, None).unwrap();
        let rename = local_fs_rename(&source, &format!("{base}/NUL.txt"), false).unwrap_err();
        assert!(rename.starts_with(INVALID_INPUT_ERROR_CODE), "{rename}");
        assert_eq!(read_text(&source), "x");
    }

    #[test]
    fn home_validation_rejects_relative_and_unc_paths() {
        assert!(validate_home_path(PathBuf::from("relative-home")).is_err());
        #[cfg(windows)]
        assert!(validate_home_path(PathBuf::from(r"\\server\share")).is_err());
        #[cfg(not(windows))]
        assert!(validate_home_path(PathBuf::from("//server/share")).is_err());
        let temp = TempDir::new("home");
        assert!(validate_home_path(temp.0.clone()).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn unix_backslash_is_a_legal_filename_character() {
        let temp = TempDir::new("backslash");
        let file = format!("{}/a\\b.txt", temp.virtual_path());
        local_fs_write(&file, &write_base64("slash"), None, None).unwrap();
        assert_eq!(read_text(&file), "slash");
    }

    #[cfg(windows)]
    #[test]
    fn list_skips_reserved_or_unstattable_entries() {
        let temp = TempDir::new("list-tolerance");
        fs::write(temp.0.join("other.txt"), b"other").unwrap();
        fs::write(temp.0.join("CONSOLE.txt"), b"console").unwrap();
        fs::write(temp.0.join("COM10"), b"com10").unwrap();
        let nul = PathBuf::from(format!(r"\\?\{}\nul", temp.0.display()));
        match fs::File::create(&nul) {
            Ok(_) => {}
            Err(error) => {
                eprintln!("skipping reserved-entry listing test: {error}");
                return;
            }
        }
        let entries = local_fs_list(&temp.virtual_path()).expect("listing must tolerate nul");
        let names: Vec<String> = entries.into_iter().map(|entry| entry.name).collect();
        for name in ["other.txt", "CONSOLE.txt", "COM10"] {
            assert!(names.iter().any(|entry| entry == name), "{name} missing: {names:?}");
        }
        assert!(!names.iter().any(|entry| entry.eq_ignore_ascii_case("nul")), "{names:?}");
        let _ = fs::remove_file(&nul);
    }

    #[cfg(unix)]
    #[test]
    fn recursive_delete_unlinks_symlinks_without_following() {
        use std::os::unix::fs::symlink;
        let temp = TempDir::new("link");
        let target = temp.0.join("target");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();
        let tree = temp.0.join("tree");
        fs::create_dir_all(&tree).unwrap();
        symlink(&target, tree.join("link")).unwrap();

        local_fs_remove(&native_to_virtual(&tree), true).unwrap();
        assert!(fs::symlink_metadata(&tree).is_err());
        assert_eq!(fs::read(target.join("keep.txt")).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn write_applies_unix_mode() {
        let temp = TempDir::new("mode");
        let file = format!("{}/mode.txt", temp.virtual_path());
        local_fs_write(&file, &write_base64("mode"), None, Some(0o600)).unwrap();
        assert_eq!(local_fs_stat(&file).unwrap().mode, Some(0o600));
    }

    #[test]
    fn realpath_resolves_an_existing_file() {
        let temp = TempDir::new("real");
        let file = format!("{}/file.txt", temp.virtual_path());
        local_fs_write(&file, &write_base64("x"), None, None).unwrap();
        let resolved = local_fs_realpath(&file).unwrap();
        assert!(resolved.ends_with("/file.txt"), "{resolved}");
    }

    #[test]
    fn home_is_an_absolute_virtual_path() {
        let home = local_fs_home().unwrap();
        assert!(home.starts_with('/'), "{home}");
    }
}