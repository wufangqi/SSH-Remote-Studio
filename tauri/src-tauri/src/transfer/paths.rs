//! Path, filename, quota and conflict-decision rules for the transfer cache.
//!
//! These helpers are deliberately pure/synchronous so they can be unit-tested
//! without an SSH session. Filesystem touches (stat/create) stay in the caller.

use std::path::{Component, Path, PathBuf};

use super::model::{SendAction, SendDecision, TargetKind};

pub const META_DIR: &str = ".srs-transfer";
pub const OBJECTS_DIR: &str = "objects";
pub const STAGING_DIR: &str = "staging";
pub const INDEX_FILE: &str = "index.json";
pub const SETTINGS_FILE: &str = "transfer-settings.json";
/// Internal temporary files start with this name. Cleanup must only ever match
/// this prefix (never a user file such as `report.part`).
pub const INTERNAL_TEMP_PREFIX: &str = ".srs-part-";
pub const INTERNAL_BACKUP_PREFIX: &str = ".srs-bak-";
pub const STAGING_FILE_PREFIX: &str = ".srs-stage-";
pub const MAX_SAFE_NAME_CHARS: usize = 120;

const WINDOWS_RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn coded(code: &str, message: impl AsRef<str>) -> String {
    format!("{code}: {}", message.as_ref())
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Make a single path component safe on both Windows and Unix:
/// * strip any directory part,
/// * replace separators/control/Windows-invalid characters,
/// * trim trailing spaces/dots,
/// * prefix Windows reserved device names,
/// * cap the length while preserving the extension,
/// * never return empty, `.` or `..`.
pub fn safe_file_name(input: &str) -> String {
    let base = input
        .rsplit(|character| character == '/' || character == '\\')
        .next()
        .unwrap_or(input);
    let mut cleaned = String::with_capacity(base.len());
    for character in base.chars() {
        let invalid = character.is_control()
            || matches!(
                character,
                '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\'
            );
        cleaned.push(if invalid { '_' } else { character });
    }
    let mut name = cleaned
        .trim()
        .trim_end_matches(['.', ' '])
        .trim()
        .to_string();
    if name.is_empty() || name == "." || name == ".." {
        name = "file".to_string();
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or(&name)
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    if WINDOWS_RESERVED.contains(&stem.as_str()) {
        name = format!("_{name}");
    }
    truncate_name(&name)
}

fn truncate_name(name: &str) -> String {
    if name.chars().count() <= MAX_SAFE_NAME_CHARS {
        return name.to_string();
    }
    let dot = name.rfind('.');
    let (stem, extension) = match dot {
        Some(index) if index > 0 && name.len() - index <= 40 => (&name[..index], &name[index..]),
        _ => (name, ""),
    };
    let available = MAX_SAFE_NAME_CHARS.saturating_sub(extension.chars().count());
    let shortened: String = stem.chars().take(available).collect();
    let shortened = shortened.trim_end_matches([' ', '.']);
    if shortened.is_empty() {
        format!("file{extension}")
    } else {
        format!("{shortened}{extension}")
    }
}

/// Normalize a remote directory to an absolute POSIX path without `..`.
pub fn normalize_remote_dir(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(coded("EINVAL", "Remote target directory must not be empty"));
    }
    if raw.contains('\0') {
        return Err(coded("EINVAL", "Remote path must not contain a NUL byte"));
    }
    if !raw.starts_with('/') {
        return Err(coded(
            "EINVAL",
            "Remote target directory must be an absolute POSIX path",
        ));
    }
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return Err(coded(
                "EINVAL",
                "Refusing a remote path that contains a '..' component",
            ));
        }
        segments.push(segment);
    }
    if segments.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

/// Validate a user-supplied target name (one component, no traversal) and
/// return its safe form.
pub fn validate_target_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(coded("EINVAL", "Target file name must not be empty"));
    }
    if trimmed.contains('\0') {
        return Err(coded(
            "EINVAL",
            "Target file name must not contain a NUL byte",
        ));
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(coded(
            "EINVAL",
            "Target file name must not contain a path separator",
        ));
    }
    let name = safe_file_name(trimmed);
    if name.is_empty() {
        return Err(coded("EINVAL", "Target file name is not usable"));
    }
    Ok(name)
}

pub fn join_remote(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

pub fn remote_basename(path: &str) -> String {
    path.trim_end_matches('/')
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or("remote-file")
        .to_string()
}

pub fn suggested_name(name: &str, attempt: usize) -> String {
    let dot = name.rfind('.');
    let (stem, extension) = match dot {
        Some(index) if index > 0 => (&name[..index], &name[index..]),
        _ => (name, ""),
    };
    format!("{stem} ({attempt}){extension}")
}

/// Quota is the sum of persisted entry sizes plus staged-but-not-finished bytes
/// plus the incoming entry. A new entry is refused when it would exceed the
/// configured ceiling; existing content is never evicted implicitly.
pub fn quota_allows(used: u64, staging: u64, incoming: u64, quota: u64) -> bool {
    used.saturating_add(staging).saturating_add(incoming) <= quota
}

pub fn quota_error(used: u64, staging: u64, incoming: u64, quota: u64) -> String {
    coded(
        "EQUOTA",
        format!(
            "size={incoming} used={used} staging={staging} quota={quota} (transfer station quota exceeded)"
        ),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSend {
    pub name: String,
    pub overwrite: bool,
}

/// Resolve the effective action for one plan item.
///
/// Safety rules:
/// * no decision + existing target = skip (never overwrite by default),
/// * overwrite on a directory/other non-file is rejected,
/// * rename/new target still gets an execution-time existence check later.
pub fn resolve_send_decision(
    exists: bool,
    kind: Option<TargetKind>,
    decision: Option<&SendDecision>,
    fallback_name: &str,
    suggested: &str,
) -> Result<Option<ResolvedSend>, String> {
    if let Some(decision) = decision {
        match decision.action {
            SendAction::Skip => return Ok(None),
            SendAction::Overwrite => {
                if exists && !matches!(kind, Some(TargetKind::File) | Some(TargetKind::Symlink)) {
                    return Err(coded(
                        "EEXIST",
                        "A directory or special file cannot be replaced by an upload",
                    ));
                }
                return Ok(Some(ResolvedSend {
                    name: fallback_name.to_string(),
                    overwrite: exists,
                }));
            }
            SendAction::Rename => {
                let requested = decision
                    .new_name
                    .as_deref()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or(suggested);
                let name = validate_target_name(requested)?;
                return Ok(Some(ResolvedSend {
                    name,
                    overwrite: false,
                }));
            }
        }
    }
    if exists {
        return Ok(None);
    }
    Ok(Some(ResolvedSend {
        name: fallback_name.to_string(),
        overwrite: false,
    }))
}

fn validate_native_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(coded("EINVAL", "Local path must not be empty"));
    }
    if trimmed.contains('\0') {
        return Err(coded("EINVAL", "Local path must not contain a NUL byte"));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(coded("EINVAL", "Local path must be absolute"));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(coded(
            "EINVAL",
            "Refusing a local path that contains a '..' component",
        ));
    }
    #[cfg(windows)]
    {
        if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
            return Err(coded(
                "EINVAL",
                "UNC and verbatim local paths are not supported",
            ));
        }
    }
    // `.` components are harmless; normalize them out for a stable display path.
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

/// Validate a native local source and return (resolved path, size).
pub fn validate_native_source(raw: &str) -> Result<(PathBuf, u64), String> {
    let path = validate_native_path(raw)?;
    let metadata =
        std::fs::symlink_metadata(&path).map_err(|error| localfs_error("stat", &path, error))?;
    if crate::local_fs::is_link_like(&metadata) {
        return Err(coded(
            "EINVAL",
            format!("{} is a symbolic link or reparse point", path.display()),
        ));
    }
    if metadata.is_dir() {
        return Err(coded(
            "EINVAL",
            format!(
                "{} is a directory; folders are not supported",
                path.display()
            ),
        ));
    }
    if !metadata.is_file() {
        return Err(coded(
            "EINVAL",
            format!("{} is not a regular file", path.display()),
        ));
    }
    Ok((path, metadata.len()))
}

/// Validate a POSIX-style local virtual path (`/C:/...` on Windows) and return
/// (normalized virtual path, native path, size).
pub fn validate_virtual_source(raw: &str) -> Result<(String, PathBuf, u64), String> {
    let (normalized, native) = crate::local_fs::virtual_to_native(raw)?;
    let metadata = std::fs::symlink_metadata(&native)
        .map_err(|error| localfs_error("stat", &native, error))?;
    if crate::local_fs::is_link_like(&metadata) {
        return Err(coded(
            "EINVAL",
            format!("{normalized} is a symbolic link or reparse point"),
        ));
    }
    if metadata.is_dir() {
        return Err(coded(
            "EINVAL",
            format!("{normalized} is a directory; folders are not supported"),
        ));
    }
    if !metadata.is_file() {
        return Err(coded(
            "EINVAL",
            format!("{normalized} is not a regular file"),
        ));
    }
    Ok((normalized, native, metadata.len()))
}

pub fn validate_station_dir(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(coded(
            "EINVAL",
            "Transfer station directory must not be empty",
        ));
    }
    if trimmed.contains('\0') {
        return Err(coded(
            "EINVAL",
            "Transfer station directory must not contain a NUL byte",
        ));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(coded(
            "EINVAL",
            "Transfer station directory must be an absolute path",
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(coded(
            "EINVAL",
            "Transfer station directory must not contain '..'",
        ));
    }
    Ok(path)
}

pub fn localfs_error(context: &str, path: &Path, error: std::io::Error) -> String {
    use std::io::ErrorKind;
    let code = match error.kind() {
        ErrorKind::NotFound => "ENOENT",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::AlreadyExists => "EEXIST",
        ErrorKind::IsADirectory => "EISDIR",
        ErrorKind::NotADirectory | ErrorKind::InvalidInput => "EINVAL",
        _ => "localfs",
    };
    coded(
        code,
        format!("{context} failed for {}: {error}", path.display()),
    )
}

pub fn meta_dir(station: &Path) -> PathBuf {
    station.join(META_DIR)
}

pub fn objects_dir(station: &Path) -> PathBuf {
    meta_dir(station).join(OBJECTS_DIR)
}

pub fn staging_root(station: &Path) -> PathBuf {
    meta_dir(station).join(STAGING_DIR)
}

pub fn entry_dir(station: &Path, entry_id: &str) -> PathBuf {
    objects_dir(station).join(entry_id)
}

pub fn cache_path(station: &Path, entry_id: &str, cache_file: &str) -> PathBuf {
    entry_dir(station, entry_id).join(cache_file)
}

/// In-progress fetch file. It lives beside the final cache file but has an
/// internal name so startup/cancel cleanup cannot delete a user file named
/// `report.part`.
pub fn cache_temp_path(station: &Path, entry_id: &str, job_id: &str) -> PathBuf {
    entry_dir(station, entry_id).join(format!("{INTERNAL_TEMP_PREFIX}{job_id}"))
}

/// A hidden sibling path used for remote temp/backup files. `prefix` is one of
/// the internal prefixes above; `job_id` is unique per transfer.
pub fn remote_sibling_path(target_path: &str, prefix: &str, job_id: &str) -> String {
    let (parent, _) = target_path
        .rsplit_once('/')
        .filter(|(parent, _)| !parent.is_empty())
        .unwrap_or(("", target_path));
    if parent.is_empty() {
        format!("/{prefix}{job_id}")
    } else {
        format!("{parent}/{prefix}{job_id}")
    }
}

pub fn index_path(station: &Path) -> PathBuf {
    meta_dir(station).join(INDEX_FILE)
}

pub fn settings_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(SETTINGS_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_names_cover_windows_and_traversal_rules() {
        assert_eq!(safe_file_name("CON.txt"), "_CON.txt");
        assert_eq!(safe_file_name("lpt9"), "_lpt9");
        assert_eq!(safe_file_name("report.  "), "report");
        assert_eq!(safe_file_name("a\u{0}b"), "a_b");
        assert_eq!(safe_file_name("bad<name>|?.txt"), "bad_name___.txt");
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name(""), "file");
        assert_eq!(safe_file_name(".."), "file");
        let long = format!("{}.md", "x".repeat(500));
        let safe = safe_file_name(&long);
        assert!(safe.chars().count() <= MAX_SAFE_NAME_CHARS);
        assert!(safe.ends_with(".md"));
    }

    #[test]
    fn remote_paths_reject_traversal_and_normalize_slashes() {
        assert_eq!(normalize_remote_dir("/srv//app/./").unwrap(), "/srv/app");
        assert_eq!(normalize_remote_dir("/").unwrap(), "/");
        assert!(normalize_remote_dir("srv/app").is_err());
        assert!(normalize_remote_dir("/srv/../etc").is_err());
        assert_eq!(join_remote("/", "a.txt"), "/a.txt");
        assert_eq!(join_remote("/srv/app", "a.txt"), "/srv/app/a.txt");
        assert_eq!(remote_basename("/a/b/c.txt"), "c.txt");
    }

    #[test]
    fn target_names_reject_separators() {
        assert_eq!(
            validate_target_name("README (1).md").unwrap(),
            "README (1).md"
        );
        assert!(validate_target_name("a/b").is_err());
        assert!(validate_target_name("").is_err());
        assert_eq!(validate_target_name("CON").unwrap(), "_CON");
    }

    #[test]
    fn quota_counts_entries_and_staging() {
        assert!(quota_allows(10, 5, 5, 20));
        assert!(!quota_allows(10, 5, 6, 20));
        assert!(quota_error(10, 5, 6, 20).starts_with("EQUOTA: "));
        assert!(quota_allows(u64::MAX, 1, 1, u64::MAX));
    }

    fn decision(action: SendAction, new_name: Option<&str>) -> SendDecision {
        SendDecision {
            entry_id: "e".into(),
            action,
            new_name: new_name.map(str::to_string),
        }
    }

    #[test]
    fn conflict_defaults_to_skip_and_never_overwrites_implicitly() {
        let resolved =
            resolve_send_decision(true, Some(TargetKind::File), None, "a.txt", "a (1).txt")
                .unwrap();
        assert_eq!(resolved, None);

        let resolved = resolve_send_decision(false, None, None, "a.txt", "a (1).txt").unwrap();
        assert_eq!(
            resolved,
            Some(ResolvedSend {
                name: "a.txt".into(),
                overwrite: false
            })
        );
    }

    #[test]
    fn explicit_overwrite_and_rename_are_respected() {
        let overwrite = decision(SendAction::Overwrite, None);
        let resolved = resolve_send_decision(
            true,
            Some(TargetKind::File),
            Some(&overwrite),
            "a.txt",
            "a (1).txt",
        )
        .unwrap()
        .unwrap();
        assert!(resolved.overwrite);

        let rename = decision(SendAction::Rename, None);
        let resolved = resolve_send_decision(
            true,
            Some(TargetKind::File),
            Some(&rename),
            "a.txt",
            "a (1).txt",
        )
        .unwrap()
        .unwrap();
        assert_eq!(resolved.name, "a (1).txt");

        let skip = decision(SendAction::Skip, None);
        assert!(resolve_send_decision(
            true,
            Some(TargetKind::File),
            Some(&skip),
            "a.txt",
            "a (1).txt"
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn directories_are_never_overwritten() {
        let overwrite = decision(SendAction::Overwrite, None);
        assert!(
            resolve_send_decision(true, Some(TargetKind::Dir), Some(&overwrite), "a", "a (1)")
                .is_err()
        );
    }

    #[test]
    fn station_dir_must_be_absolute_without_parent_components() {
        assert!(validate_station_dir("relative/path").is_err());
        assert!(validate_station_dir("D:\\data\\../x").is_err());
        #[cfg(windows)]
        assert!(validate_station_dir("D:\\data").is_ok());
        #[cfg(not(windows))]
        assert!(validate_station_dir("/tmp/data").is_ok());
    }
}
