use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::agent::cli;
use crate::agent::client::AgentClient;
use crate::agent::protocol::{self, Event, TaskRecord};
use crate::agent::runtime_models;
use crate::agent::runtime_registry;
use crate::agent::profiles;
use crate::agent::runtimes;
use crate::agent::tasks;
use crate::approvals::{ApprovalDecision, PendingApproval};
use crate::commands::{
    self, AppState, DownloadDir, ExecResult, SftpContent, SftpDownload, SftpEntry, SftpMetadata,
    SftpPathResult, SftpRemoveResult, SftpRenameResult, SftpUploadAbort, SftpUploadBegin,
    SftpUploadChunk, TunnelStarted,
};
use crate::contract::{
    app_info as build_app_info, contract_info as build_contract_info, AppError, AppInfo,
    ContractInfo,
};
use crate::local_fs;
use crate::local_terminal;
use crate::model::{
    ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition, ForwardView,
    SessionStatus, SshConfigPreview,
};
use crate::terminal::{self, TerminalEvent, TerminalOpenResult, TerminalSize};

fn ssh_error(message: String) -> AppError {
    let code = if message.contains("host key") || message.contains("Host key") {
        "host_key"
    } else if message.contains("authentication") || message.contains("Authentication") {
        "authentication"
    } else if message.contains("must not be empty")
        || message.contains("must be between")
        || message.contains("is required")
        || message.contains("must not exceed")
        || message.contains("hop must not point at")
        || message.contains("duplicate of the previous hop")
    {
        "validation"
    } else if message.contains("timed out after") {
        "ETIMEDOUT"
    } else {
        "internal"
    };
    AppError::new(code, message)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowMode {
    pub mini: bool,
    pub pinned: bool,
}

#[tauri::command]
pub fn window_state(state: State<'_, std::sync::Arc<AppState>>) -> WindowMode {
    WindowMode {
        mini: state.mini.load(std::sync::atomic::Ordering::Acquire),
        pinned: state.mini_pinned.load(std::sync::atomic::Ordering::Acquire),
    }
}

#[tauri::command]
pub fn window_set_mini(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
    mini: bool,
    pinned: bool,
) -> Result<WindowMode, AppError> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| AppError::new("internal", "Main window is unavailable".to_string()))?;
    if mini {
        let current = window
            .inner_size()
            .map_err(|error| AppError::new("internal", error.to_string()))?;
        let mut restore = state
            .restore_size
            .lock()
            .map_err(|_| AppError::new("internal", "Window state lock poisoned".to_string()))?;
        if restore.is_none() {
            *restore = Some((current.width, current.height));
        }
        window
            .set_size(tauri::PhysicalSize::new(360u32, 540u32))
            .map_err(|error| AppError::new("internal", error.to_string()))?;
    } else {
        let restore = *state
            .restore_size
            .lock()
            .map_err(|_| AppError::new("internal", "Window state lock poisoned".to_string()))?;
        if let Some((width, height)) = restore {
            window
                .set_size(tauri::PhysicalSize::new(width, height))
                .map_err(|error| AppError::new("internal", error.to_string()))?;
            state
                .restore_size
                .lock()
                .map_err(|_| AppError::new("internal", "Window state lock poisoned".to_string()))?
                .take();
        }
    }
    window
        .set_always_on_top(mini && pinned)
        .map_err(|error| AppError::new("internal", error.to_string()))?;
    window
        .center()
        .map_err(|error| AppError::new("internal", error.to_string()))?;
    state.mini.store(mini, std::sync::atomic::Ordering::Release);
    state
        .mini_pinned
        .store(pinned, std::sync::atomic::Ordering::Release);
    commands::settings_set(
        state.inner(),
        "miniPinned".into(),
        serde_json::json!(pinned),
    )
    .map_err(|message| AppError::new("internal", message))?;
    Ok(WindowMode { mini, pinned })
}

/// Custom-titlebar controls. Kept as app commands instead of exposing the
/// window plugin to the renderer: the UI only needs these four verbs, and the
/// close path must stay the same one the native titlebar used.
#[tauri::command]
pub fn window_minimize(app: AppHandle) -> Result<(), AppError> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| AppError::new("internal", "Main window is unavailable".to_string()))?;
    window
        .minimize()
        .map_err(|error| AppError::new("internal", error.to_string()))
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> Result<bool, AppError> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| AppError::new("internal", "Main window is unavailable".to_string()))?;
    let maximized = window
        .is_maximized()
        .map_err(|error| AppError::new("internal", error.to_string()))?;
    if maximized {
        window
            .unmaximize()
            .map_err(|error| AppError::new("internal", error.to_string()))?;
    } else {
        window
            .maximize()
            .map_err(|error| AppError::new("internal", error.to_string()))?;
    }
    Ok(!maximized)
}

#[tauri::command]
pub fn window_close(app: AppHandle) -> Result<(), AppError> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| AppError::new("internal", "Main window is unavailable".to_string()))?;
    window
        .close()
        .map_err(|error| AppError::new("internal", error.to_string()))
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    build_app_info()
}

#[tauri::command]
pub fn contract_info() -> Result<ContractInfo, AppError> {
    build_contract_info()
}

#[tauri::command]
pub async fn ssh_connect(
    state: State<'_, std::sync::Arc<AppState>>,
    host: String,
    port: u16,
    username: String,
    password: String,
    credential_name: Option<String>,
) -> Result<String, AppError> {
    commands::ssh_connect(
        state.inner(),
        host,
        port,
        username,
        password,
        credential_name,
    )
    .await
    .map_err(ssh_error)
}

#[tauri::command]
pub async fn session_connect(
    state: State<'_, std::sync::Arc<AppState>>,
    request: ConnectRequest,
) -> Result<String, AppError> {
    // The Arc form also restores the profile's saved forwards in the background;
    // the command still returns the session id without waiting for them.
    commands::session_connect_restore(state.inner().clone(), request)
        .await
        .map_err(ssh_error)
}

#[tauri::command]
pub fn connections_list(
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    commands::connections_list(state.inner()).map_err(ssh_error)
}

#[tauri::command]
pub fn connection_save(
    state: State<'_, std::sync::Arc<AppState>>,
    input: ConnectionInput,
) -> Result<ConnectionProfile, AppError> {
    commands::connection_save(state.inner(), input).map_err(ssh_error)
}

#[tauri::command]
pub async fn connection_delete(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
) -> Result<bool, AppError> {
    commands::connection_delete(state.inner(), id)
        .await
        .map_err(|message| {
            if message.contains("not found") {
                AppError::new("not_found", message)
            } else {
                ssh_error(message)
            }
        })
}

#[tauri::command]
pub fn connection_set_restore_forwards(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
    enabled: bool,
) -> Result<bool, AppError> {
    commands::connection_set_restore_forwards(state.inner(), id, enabled).map_err(ssh_error)
}

/// Exec failures keep their own domain: an empty command is a validation error,
/// a bounded command that ran out of time is ETIMEDOUT, a missing session is
/// not_found, and anything else (channel setup, transport) is `exec`.
fn exec_error(message: String) -> AppError {
    if let Some(detail) = message
        .strip_prefix(commands::EXEC_TIMEOUT_CODE)
        .and_then(|rest| rest.strip_prefix(": "))
    {
        AppError::new(commands::EXEC_TIMEOUT_CODE, detail.to_string())
    } else if message.contains("must not be empty") {
        AppError::new("validation", message)
    } else if message.contains("not found") {
        AppError::new("not_found", message)
    } else {
        AppError::new("exec", message)
    }
}

#[tauri::command]
pub async fn exec(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    command: String,
    timeout_ms: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<ExecResult, AppError> {
    commands::exec(state.inner(), connection_id, command, timeout_ms, max_bytes)
        .await
        .map_err(exec_error)
}

/// Terminal failures keep the renderer's `terminal` code, while a missing
/// session/terminal and the per-connection limit reuse the shared
/// `not_found` / `validation` envelopes.
fn terminal_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            terminal::TERMINAL_ERROR_CODE | "validation" | "not_found" => {
                return AppError::new(code, detail.to_string());
            }
            _ => {}
        }
    }
    if message.contains("not found") {
        AppError::new("not_found", message)
    } else {
        AppError::new(terminal::TERMINAL_ERROR_CODE, message)
    }
}

#[tauri::command]
pub async fn terminal_open(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    cols: u32,
    rows: u32,
    on_data: Channel<InvokeResponseBody>,
    on_control: Channel<TerminalEvent>,
) -> Result<TerminalOpenResult, AppError> {
    terminal::terminal_open(
        state.inner().clone(),
        connection_id,
        cols,
        rows,
        on_data,
        on_control,
    )
    .await
    .map_err(terminal_error)
}

#[tauri::command]
pub async fn local_terminal_open(
    state: State<'_, std::sync::Arc<AppState>>,
    cols: u32,
    rows: u32,
    on_data: Channel<InvokeResponseBody>,
    on_control: Channel<TerminalEvent>,
) -> Result<TerminalOpenResult, AppError> {
    local_terminal::local_terminal_open(state.inner().clone(), cols, rows, on_data, on_control)
        .await
        .map_err(terminal_error)
}

// Shared terminal commands dispatch to the SSH registry first and fall back to
// the independent local registry. SSH ids never collide with `local-*`.
#[tauri::command]
pub async fn terminal_write(
    state: State<'_, std::sync::Arc<AppState>>,
    terminal_id: String,
    data: String,
) -> Result<(), AppError> {
    if terminal::has_terminal(state.inner(), &terminal_id).await {
        terminal::terminal_write(state.inner(), terminal_id, data).await
    } else {
        local_terminal::local_terminal_write(state.inner(), terminal_id, data).await
    }
    .map_err(terminal_error)
}

#[tauri::command]
pub async fn terminal_resize(
    state: State<'_, std::sync::Arc<AppState>>,
    terminal_id: String,
    cols: u32,
    rows: u32,
) -> Result<TerminalSize, AppError> {
    if terminal::has_terminal(state.inner(), &terminal_id).await {
        terminal::terminal_resize(state.inner(), terminal_id, cols, rows).await
    } else {
        local_terminal::local_terminal_resize(state.inner(), terminal_id, cols, rows).await
    }
    .map_err(terminal_error)
}

#[tauri::command]
pub async fn terminal_close(
    state: State<'_, std::sync::Arc<AppState>>,
    terminal_id: String,
) -> Result<(), AppError> {
    if terminal::has_terminal(state.inner(), &terminal_id).await {
        terminal::terminal_close(state.inner(), terminal_id).await
    } else {
        local_terminal::local_terminal_close(state.inner(), terminal_id).await
    }
    .map_err(terminal_error)
}

/// Close every terminal from **both** registries (SSH and local). Callers that
/// must keep SSH shells alive should close per id via `terminal_close`; the
/// local "close all" UI path does exactly that.
#[tauri::command]
pub async fn terminal_close_all(
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<usize, AppError> {
    let ssh = terminal::terminal_close_all(state.inner())
        .await
        .map_err(terminal_error)?;
    let local = local_terminal::local_terminal_close_all(state.inner())
        .await
        .map_err(terminal_error)?;
    Ok(ssh + local)
}

#[tauri::command]
pub async fn forwards_list(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
) -> Result<Vec<ForwardView>, AppError> {
    commands::forwards_list(state.inner(), id)
        .await
        .map_err(ssh_error)
}

/// Forward start failures keep the codes the renderer localizes: a refused
/// remote bind is `forward`, an abandoned global request is `ETIMEDOUT`, and a
/// missing definition/connection stays `not_found`.
fn forward_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            "forward"
            | commands::EXEC_TIMEOUT_CODE
            | commands::INVALID_INPUT_ERROR_CODE
            | "validation"
            | "not_found" => {
                return AppError::new(code, detail.to_string());
            }
            _ => {}
        }
    }
    if message.contains("not found") {
        AppError::new("not_found", message)
    } else if message.contains("must not be empty") || message.contains("must be between") {
        AppError::new("validation", message)
    } else {
        AppError::new(commands::FORWARD_ERROR_CODE, message)
    }
}

#[tauri::command]
pub async fn forward_start(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    forward_id: String,
) -> Result<ForwardView, AppError> {
    commands::forward_start(state.inner(), connection_id, forward_id)
        .await
        .map_err(forward_error)
}

#[tauri::command]
pub fn forwards_save(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
    forwards: Vec<ForwardDefinition>,
) -> Result<Vec<ForwardDefinition>, AppError> {
    commands::forwards_save(state.inner(), id, forwards).map_err(ssh_error)
}

#[tauri::command]
pub fn settings_get(
    state: State<'_, std::sync::Arc<AppState>>,
    key: String,
    default: serde_json::Value,
) -> Result<serde_json::Value, AppError> {
    commands::settings_get(state.inner(), key, default).map_err(ssh_error)
}

#[tauri::command]
pub fn settings_set(
    state: State<'_, std::sync::Arc<AppState>>,
    key: String,
    value: serde_json::Value,
) -> Result<serde_json::Value, AppError> {
    commands::settings_set(state.inner(), key, value).map_err(ssh_error)
}

#[tauri::command]
pub fn ssh_config_preview() -> SshConfigPreview {
    commands::ssh_config_preview()
}

#[tauri::command]
pub fn ssh_config_import(
    state: State<'_, std::sync::Arc<AppState>>,
    names: Vec<String>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    commands::ssh_config_import(state.inner(), names).map_err(ssh_error)
}

#[tauri::command]
pub async fn session_status(
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<Vec<SessionStatus>, AppError> {
    commands::session_status(state.inner())
        .await
        .map_err(ssh_error)
}

#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
) -> Result<(), AppError> {
    commands::ssh_disconnect(state.inner(), connection_id)
        .await
        .map_err(|message| {
            if message.contains("not found") {
                AppError::new("not_found", message)
            } else {
                AppError::new("internal", message)
            }
        })
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
) -> Result<Vec<SftpEntry>, AppError> {
    commands::sftp_list(state.inner(), connection_id, path)
        .await
        .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_realpath(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
) -> Result<String, AppError> {
    commands::sftp_realpath(state.inner(), connection_id, path)
        .await
        .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
) -> Result<SftpMetadata, AppError> {
    commands::sftp_stat(state.inner(), connection_id, path)
        .await
        .map_err(file_error)
}

fn sftp_error(message: String) -> AppError {
    if message.contains("not found") {
        AppError::new("not_found", message)
    } else if let Some(detail) = message.strip_prefix("ECONFLICT: ") {
        // The renderer matches code ECONFLICT to offer an explicit overwrite.
        AppError::new(commands::CONFLICT_ERROR_CODE, detail.to_string())
    } else if message.contains("Permission denied") {
        AppError::new("EACCES", message)
    } else {
        AppError::new("sftp", message)
    }
}

/// Lift the `CODE: detail` markers of the SFTP write-side commands into the
/// structured error codes the renderer localizes (EEXIST/ENOTEMPTY/EISDIR/
/// ETOOLARGE/ETREELIMIT/ENOENT/EINVAL). ETOOLARGE carries size/maxBytes and
/// ETREELIMIT carries entry/depth counts plus the removed count, so the
/// messages can interpolate the real numbers.
fn file_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            commands::EXISTS_ERROR_CODE
            | commands::NOT_EMPTY_ERROR_CODE
            | commands::IS_DIRECTORY_ERROR_CODE
            | commands::NOT_FOUND_ERROR_CODE
            | commands::INVALID_INPUT_ERROR_CODE
            | "validation" => {
                return AppError::new(code, detail.to_string());
            }
            commands::TOO_LARGE_ERROR_CODE => {
                let detail = detail.to_string();
                return match size_details(&detail) {
                    Some(details) => AppError::with_details(code, detail, details),
                    None => AppError::new(code, detail),
                };
            }
            commands::TREE_LIMIT_ERROR_CODE => {
                let detail = detail.to_string();
                return match tree_limit_details(&detail) {
                    Some(details) => AppError::with_details(code, detail, details),
                    None => AppError::new(code, detail),
                };
            }
            _ => {}
        }
    }
    // A remote status of PermissionDenied (or a local EACCES) is actionable on
    // its own, so do not fold it into the generic transport code.
    if message.contains("Permission denied") {
        return AppError::new("EACCES", message);
    }
    if message.contains("not found") {
        AppError::new("not_found", message)
    } else {
        AppError::new("sftp", message)
    }
}

/// Local-filesystem errors use the same `CODE: detail` markers as SFTP, but
/// unknown failures become `localfs` (never the SSH `sftp` message).
fn local_fs_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            commands::EXISTS_ERROR_CODE
            | commands::NOT_EMPTY_ERROR_CODE
            | commands::IS_DIRECTORY_ERROR_CODE
            | commands::NOT_FOUND_ERROR_CODE
            | commands::INVALID_INPUT_ERROR_CODE
            | commands::CONFLICT_ERROR_CODE
            | "validation"
            | "EACCES" => return AppError::new(code, detail.to_string()),
            commands::TOO_LARGE_ERROR_CODE => {
                let detail = detail.to_string();
                return match size_details(&detail) {
                    Some(details) => AppError::with_details(code, detail, details),
                    None => AppError::new(code, detail),
                };
            }
            commands::TREE_LIMIT_ERROR_CODE => {
                let detail = detail.to_string();
                return match tree_limit_details(&detail) {
                    Some(details) => AppError::with_details(code, detail, details),
                    None => AppError::new(code, detail),
                };
            }
            "localfs" => return AppError::new(code, detail.to_string()),
            _ => {}
        }
    }
    AppError::new("localfs", message)
}

/// Parse the `size=<n> maxBytes=<n>` tokens emitted by the ETOOLARGE marker.
fn size_details(detail: &str) -> Option<serde_json::Value> {
    let mut size = None;
    let mut max_bytes = None;
    for token in detail.split_whitespace() {
        if let Some(value) = token.strip_prefix("size=") {
            size = value
                .trim_matches(|character: char| !character.is_ascii_digit())
                .parse::<u64>()
                .ok();
        } else if let Some(value) = token.strip_prefix("maxBytes=") {
            max_bytes = value
                .trim_matches(|character: char| !character.is_ascii_digit())
                .parse::<u64>()
                .ok();
        }
    }
    match (size, max_bytes) {
        (Some(size), Some(max_bytes)) => Some(serde_json::json!({
            "size": size,
            "maxBytes": max_bytes,
        })),
        _ => None,
    }
}

/// Parse the count/depth tokens emitted by the ETREELIMIT marker. The removed
/// count and partial flag let the renderer say how much was already deleted.
fn tree_limit_details(detail: &str) -> Option<serde_json::Value> {
    fn number(detail: &str, key: &str) -> Option<u64> {
        let prefix = format!("{key}=");
        detail.split_whitespace().find_map(|token| {
            let value = token.strip_prefix(&prefix)?;
            value
                .trim_matches(|character: char| !character.is_ascii_digit())
                .parse::<u64>()
                .ok()
        })
    }
    let entries = number(detail, "entries")?;
    let max_entries = number(detail, "maxEntries")?;
    let depth = number(detail, "depth")?;
    let max_depth = number(detail, "maxDepth")?;
    let removed = number(detail, "removed")?;
    let partial = detail
        .split_whitespace()
        .any(|token| token == "partial=true");
    Some(serde_json::json!({
        "entries": entries,
        "maxEntries": max_entries,
        "depth": depth,
        "maxDepth": max_depth,
        "removed": removed,
        "partial": partial,
    }))
}

#[tauri::command]
pub async fn sftp_read(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    max_bytes: Option<usize>,
    truncate: Option<bool>,
) -> Result<SftpContent, AppError> {
    commands::sftp_read_with(
        state.inner(),
        connection_id,
        path,
        max_bytes,
        truncate.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_write(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    base64: String,
    expected_mtime: Option<u64>,
    mode: Option<u32>,
) -> Result<SftpMetadata, AppError> {
    commands::sftp_write(
        state.inner(),
        connection_id,
        path,
        base64,
        expected_mtime,
        mode,
    )
    .await
    .map_err(sftp_error)
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    recursive: Option<bool>,
) -> Result<SftpPathResult, AppError> {
    commands::sftp_mkdir(
        state.inner(),
        connection_id,
        path,
        recursive.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    old_path: String,
    new_path: String,
    overwrite: Option<bool>,
) -> Result<SftpRenameResult, AppError> {
    commands::sftp_rename(
        state.inner(),
        connection_id,
        old_path,
        new_path,
        overwrite.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_remove(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    recursive: Option<bool>,
) -> Result<SftpRemoveResult, AppError> {
    commands::sftp_remove(
        state.inner(),
        connection_id,
        path,
        recursive.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

async fn run_local_fs<T, F>(operation: F) -> Result<T, AppError>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| {
            AppError::new("localfs", format!("Local filesystem task failed: {error}"))
        })?
        .map_err(local_fs_error)
}

#[tauri::command]
pub async fn local_fs_home() -> Result<String, AppError> {
    run_local_fs(local_fs::local_fs_home).await
}

#[tauri::command]
pub async fn local_fs_list(path: String) -> Result<Vec<SftpEntry>, AppError> {
    run_local_fs(move || local_fs::local_fs_list(&path)).await
}

#[tauri::command]
pub async fn local_fs_stat(path: String) -> Result<SftpMetadata, AppError> {
    run_local_fs(move || local_fs::local_fs_stat(&path)).await
}

#[tauri::command]
pub async fn local_fs_realpath(path: String) -> Result<String, AppError> {
    run_local_fs(move || local_fs::local_fs_realpath(&path)).await
}

#[tauri::command]
pub async fn local_fs_read(
    path: String,
    max_bytes: Option<usize>,
    truncate: Option<bool>,
) -> Result<SftpContent, AppError> {
    run_local_fs(move || local_fs::local_fs_read_with(&path, max_bytes, truncate.unwrap_or(false)))
        .await
}

#[tauri::command]
pub async fn local_fs_write(
    path: String,
    base64: String,
    expected_mtime: Option<u64>,
    mode: Option<u32>,
) -> Result<SftpMetadata, AppError> {
    run_local_fs(move || local_fs::local_fs_write(&path, &base64, expected_mtime, mode)).await
}

#[tauri::command]
pub async fn local_fs_mkdir(
    path: String,
    recursive: Option<bool>,
) -> Result<SftpPathResult, AppError> {
    run_local_fs(move || local_fs::local_fs_mkdir(&path, recursive.unwrap_or(false))).await
}

#[tauri::command]
pub async fn local_fs_rename(
    old_path: String,
    new_path: String,
    overwrite: Option<bool>,
) -> Result<SftpRenameResult, AppError> {
    run_local_fs(move || {
        local_fs::local_fs_rename(&old_path, &new_path, overwrite.unwrap_or(false))
    })
    .await
}

#[tauri::command]
pub async fn local_fs_remove(
    path: String,
    recursive: Option<bool>,
) -> Result<SftpRemoveResult, AppError> {
    run_local_fs(move || local_fs::local_fs_remove(&path, recursive.unwrap_or(false))).await
}

#[tauri::command]
pub async fn local_fs_upload_begin(
    state: State<'_, std::sync::Arc<AppState>>,
    path: String,
    size: u64,
    overwrite: Option<bool>,
) -> Result<SftpUploadBegin, AppError> {
    let state = state.inner().clone();
    run_local_fs(move || {
        local_fs::local_fs_upload_begin(&state, &path, size, overwrite.unwrap_or(false))
    })
    .await
}

#[tauri::command]
pub async fn local_fs_upload_chunk(
    state: State<'_, std::sync::Arc<AppState>>,
    upload_id: String,
    base64: String,
) -> Result<SftpUploadChunk, AppError> {
    let state = state.inner().clone();
    run_local_fs(move || local_fs::local_fs_upload_chunk(&state, &upload_id, &base64)).await
}

#[tauri::command]
pub async fn local_fs_upload_finish(
    state: State<'_, std::sync::Arc<AppState>>,
    upload_id: String,
) -> Result<SftpMetadata, AppError> {
    let state = state.inner().clone();
    run_local_fs(move || local_fs::local_fs_upload_finish(&state, &upload_id)).await
}

#[tauri::command]
pub async fn local_fs_upload_abort(
    state: State<'_, std::sync::Arc<AppState>>,
    upload_id: String,
) -> Result<SftpUploadAbort, AppError> {
    let state = state.inner().clone();
    run_local_fs(move || local_fs::local_fs_upload_abort(&state, &upload_id)).await
}

#[tauri::command]
pub async fn local_fs_download(
    path: String,
    file_name: String,
    overwrite: Option<bool>,
) -> Result<SftpDownload, AppError> {
    run_local_fs(move || local_fs::local_fs_download(&path, &file_name, overwrite.unwrap_or(false)))
        .await
}

#[tauri::command]
pub async fn sftp_upload_begin(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    size: u64,
    overwrite: Option<bool>,
) -> Result<SftpUploadBegin, AppError> {
    commands::sftp_upload_begin(
        state.inner(),
        connection_id,
        path,
        size,
        overwrite.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_upload_chunk(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    upload_id: String,
    base64: String,
) -> Result<SftpUploadChunk, AppError> {
    commands::sftp_upload_chunk(state.inner(), connection_id, upload_id, base64)
        .await
        .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_upload_finish(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    upload_id: String,
) -> Result<SftpMetadata, AppError> {
    commands::sftp_upload_finish(state.inner(), connection_id, upload_id)
        .await
        .map_err(file_error)
}

#[tauri::command]
pub async fn sftp_upload_abort(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    upload_id: String,
) -> Result<SftpUploadAbort, AppError> {
    commands::sftp_upload_abort(state.inner(), connection_id, upload_id)
        .await
        .map_err(file_error)
}

#[tauri::command]
pub fn local_download_dir() -> Result<DownloadDir, AppError> {
    commands::local_download_dir().map_err(file_error)
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    remote_path: String,
    file_name: String,
    overwrite: Option<bool>,
) -> Result<SftpDownload, AppError> {
    commands::sftp_download(
        state.inner(),
        connection_id,
        remote_path,
        file_name,
        overwrite.unwrap_or(false),
    )
    .await
    .map_err(file_error)
}

#[tauri::command]
pub async fn tunnel_start(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    forward_id: Option<String>,
) -> Result<TunnelStarted, AppError> {
    commands::tunnel_start(
        state.inner(),
        connection_id,
        local_port,
        remote_host,
        remote_port,
        forward_id,
    )
    .await
    .map_err(|message| {
        if message.contains("not found") {
            AppError::new("not_found", message)
        } else if message.contains("must not be empty") || message.contains("must be between") {
            AppError::new("validation", message)
        } else {
            AppError::new("forward", message)
        }
    })
}

#[tauri::command]
pub async fn tunnel_stop(
    state: State<'_, std::sync::Arc<AppState>>,
    tunnel_id: String,
) -> Result<(), AppError> {
    commands::tunnel_stop(state.inner(), tunnel_id)
        .await
        .map_err(|message| {
            if message.contains("not found") {
                AppError::new("not_found", message)
            } else {
                AppError::new("forward", message)
            }
        })
}

#[tauri::command]
pub fn credential_set(name: String, value: String) -> Result<(), AppError> {
    commands::credential_set(&name, &value).map_err(|message| AppError::new("credential", message))
}

#[tauri::command]
pub fn credential_delete(name: String) -> Result<(), AppError> {
    commands::credential_delete(&name).map_err(|message| AppError::new("credential", message))
}

#[tauri::command]
pub fn credential_exists(name: String) -> Result<bool, AppError> {
    commands::credential_exists(&name).map_err(|message| AppError::new("credential", message))
}

// ---------------------------------------------------------------------------
// Agent approvals (M1b-4b)
// ---------------------------------------------------------------------------

/// Resolve the same data directory the bridge/CLI use: the app data directory
/// from `lib.rs` setup, honouring the `SRS_DATA_DIR` override.
fn agent_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| AppError::new("internal", error.to_string()))?;
    Ok(crate::agent::apply_data_dir_override(data_dir))
}

/// The approval files live outside the renderer's reach; failures are either a
/// malformed/missing request (validation/not_found) or an I/O problem.
fn approvals_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            commands::INVALID_INPUT_ERROR_CODE | "validation" => {
                return AppError::new("validation", detail.to_string());
            }
            commands::NOT_FOUND_ERROR_CODE | "not_found" => {
                return AppError::new("not_found", detail.to_string());
            }
            _ => {}
        }
    }
    if message.contains("ENOENT") {
        AppError::new("not_found", message)
    } else {
        AppError::new("internal", message)
    }
}

/// Pending approvals the bridge wrote, oldest first. The bridge owns the
/// request lifecycle: this never mutates a pending file.
#[tauri::command]
pub fn approvals_list(app: AppHandle) -> Result<Vec<PendingApproval>, AppError> {
    let data_dir = agent_data_dir(&app)?;
    crate::approvals::list_pending(&data_dir).map_err(approvals_error)
}

/// Write one decision. The pending file stays in place for the bridge to
/// remove, and the decision is committed atomically.
#[tauri::command]
pub fn approvals_decide(
    app: AppHandle,
    id: String,
    allow: bool,
    reason: Option<String>,
) -> Result<ApprovalDecision, AppError> {
    let data_dir = agent_data_dir(&app)?;
    crate::approvals::decide(&data_dir, &id, allow, reason.as_deref()).map_err(approvals_error)
}

// ---------------------------------------------------------------------------
// Agent runs and task views (M1b-5b)
//
// The App never opens the task repository: in a release build `srsd` is the
// only task writer, and `JsonTaskRepository::new` closes every `running` record
// it finds, which would turn a live `srsd` task into `interrupted`. Every write
// goes through the bridge (`agent.run`), and the list/log views are read-only
// functions over `<data dir>/tasks`.
// ---------------------------------------------------------------------------

/// One `agent.start` request. The shape mirrors the bridge's `agent.run`
/// params, so a caller of the page and a caller of the CLI describe the same
/// run. Everything but `host`/`agent`/`prompt` is optional; the bridge owns the
/// validation (adapter names, prompt size, sandbox values).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartInput {
    pub host: String,
    pub agent: String,
    pub prompt: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub sandbox: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub custom_command: Option<String>,
    #[serde(default)]
    pub timeout_sec: Option<u64>,
    /// Stored Agent Profile the dispatch names. The bridge resolves it into
    /// the fields this input left out, prepends its instructions and records
    /// the id/revision/name on the task; forwarding it is mandatory, because
    /// the page never merges the instructions itself.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Explicit member Profile ids the local leader may delegate subtasks to
    /// (P1 Squad-lite). Empty for ordinary dispatches; never emitted for a
    /// remote host, which the bridge would reject with `validation`.
    #[serde(default)]
    pub delegates: Vec<String>,
}

/// The tail of a task log plus whether anything was cut off.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLogView {
    pub text: String,
    pub truncated: bool,
}

/// The bridge's immediate answer to `task.cancel` (M1b-6). It is the admission
/// of the stop, not the task's end: the task stream closes its SSH channel
/// afterwards, so the page re-reads the record/list to see `cancelled`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCancelView {
    pub id: String,
    pub status: String,
}

/// Bridge failures are not local filesystem, SFTP or SSH errors, so they get
/// their own contract code. The message is the bridge's own (already redacted)
/// explanation: it never contains the endpoint token, credentials or the prompt
/// text.
fn agent_error(message: String) -> AppError {
    AppError::new("agent", message)
}

/// `<data dir>/agent/endpoint.json`, the descriptor the bridge of *this* data
/// directory wrote (`SRS_DATA_DIR` / startup-data included).
fn agent_endpoint_path(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    Ok(agent_data_dir(app)?
        .join(crate::agent::AGENT_DIR)
        .join(crate::agent::ENDPOINT_FILE))
}

/// Settings key for "start the local agent bridge with the app". Absent or
/// non-boolean means enabled, matching the behaviour before the setting
/// existed.
const AGENT_AUTO_START_KEY: &str = "agentAutoStart";

/// Serializes start/stop so two clicks (or a start while a slow stop is still
/// waiting for `srsd`) cannot interleave into "stop won, start lost".
static AGENT_SERVICE_OP: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentServiceStatus {
    /// `running` | `stopped` | `unavailable`
    pub state: String,
    /// `srsd` | `app` | `none`
    pub owner: String,
    pub address: Option<String>,
    pub pid: Option<u32>,
    pub auto_start: bool,
    /// Ready-to-paste `mcpServers` snippet while the bridge is running. It
    /// points at the bundled `srs-mcp` and the app's data directory, and never
    /// contains the endpoint token (srs-mcp reads that itself).
    pub mcp_config: Option<serde_json::Value>,
}

/// Copy the sidecar to a stable path under the app data directory. Linux
/// AppImages run from a temporary `/.mount_*` directory that disappears when
/// the app exits, so a pasted MCP snippet must not point there.
fn stable_mcp_copy(
    data_dir: &std::path::Path,
    source: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let bin = data_dir.join("bin");
    let name = if cfg!(windows) { "srs-mcp.exe" } else { "srs-mcp" };
    let destination = bin.join(name);
    let up_to_date = std::fs::metadata(&destination)
        .ok()
        .zip(std::fs::metadata(source).ok())
        .map(|(copied, original)| {
            copied.len() == original.len()
                && copied.modified().ok() >= original.modified().ok()
        })
        .unwrap_or(false);
    if !up_to_date {
        std::fs::create_dir_all(&bin).ok()?;
        let temporary = bin.join(format!(".srs-mcp-{}.tmp", std::process::id()));
        std::fs::copy(source, &temporary).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o755));
        }
        if std::fs::rename(&temporary, &destination).is_err() {
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
    }
    destination.is_file().then_some(destination)
}

/// The `srs-mcp` binary installed next to the app. Falls back to the bare
/// command so a copied snippet still names the right executable in a dev tree
/// or an unusual layout; the user can fix the path if the sidecar is absent.
fn mcp_sidecar_command(data_dir: &std::path::Path) -> std::path::PathBuf {
    let name = if cfg!(windows) { "srs-mcp.exe" } else { "srs-mcp" };
    let source = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(name)));
    let Some(source) = source.filter(|path| path.is_file()) else {
        return std::path::PathBuf::from(name);
    };
    let temporary_mount = cfg!(target_os = "linux")
        && (std::env::var_os("APPIMAGE").is_some()
            || source.to_string_lossy().contains("/.mount_"));
    if temporary_mount {
        if let Some(stable) = stable_mcp_copy(data_dir, &source) {
            return stable;
        }
    }
    source
}

fn agent_mcp_config(
    data_dir: &std::path::Path,
    command: &std::path::Path,
) -> serde_json::Value {
    serde_json::json!({
        "mcpServers": {
            "srs": {
                "command": command.to_string_lossy(),
                "args": ["--allow-exec"],
                "env": {
                    "SRS_DATA_DIR": data_dir.to_string_lossy()
                }
            }
        }
    })
}

fn agent_service_status_for(
    app: &AppHandle,
    state: &AppState,
) -> Result<AgentServiceStatus, AppError> {
    let owner = crate::agent::host::owner();
    let data_dir = agent_data_dir(app)?;
    let endpoint = std::fs::read(
        data_dir
            .join(crate::agent::AGENT_DIR)
            .join(crate::agent::ENDPOINT_FILE),
    )
    .ok()
    .and_then(|bytes| serde_json::from_slice::<protocol::EndpointFile>(&bytes).ok());
    let running = matches!(
        owner,
        crate::agent::host::BridgeOwner::External | crate::agent::host::BridgeOwner::InProcess
    );
    let auto_start = commands::settings_get(
        state,
        AGENT_AUTO_START_KEY.into(),
        serde_json::Value::Bool(true),
    )
    .ok()
    .and_then(|value| value.as_bool())
    .unwrap_or(true);
    let mcp_config = running.then(|| agent_mcp_config(&data_dir, &mcp_sidecar_command(&data_dir)));
    Ok(AgentServiceStatus {
        state: match owner {
            crate::agent::host::BridgeOwner::External
            | crate::agent::host::BridgeOwner::InProcess => "running",
            crate::agent::host::BridgeOwner::Unavailable => "unavailable",
            crate::agent::host::BridgeOwner::None => "stopped",
        }
        .into(),
        owner: match owner {
            crate::agent::host::BridgeOwner::External => "srsd",
            crate::agent::host::BridgeOwner::InProcess => "app",
            _ => "none",
        }
        .into(),
        address: if running {
            endpoint
                .as_ref()
                .map(|endpoint| endpoint.address.clone())
                .or_else(|| {
                    crate::agent::host::address().map(|address| address.to_string())
                })
        } else {
            None
        },
        pid: if running {
            endpoint
                .as_ref()
                .map(|endpoint| endpoint.pid)
                .filter(|pid| *pid != 0)
        } else {
            None
        },
        auto_start,
        mcp_config,
    })
}

/// Current bridge ownership, endpoint and the persisted auto-start preference.
#[tauri::command]
pub fn agent_service_status(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<AgentServiceStatus, AppError> {
    agent_service_status_for(&app, state.inner())
}

/// Stop the local agent bridge now. In-process bridges are torn down through
/// the same path as app exit; a spawned/operator `srsd` is asked to stop and
/// the call returns only after its descriptor and token are withdrawn.
#[tauri::command]
pub async fn agent_service_stop(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<AgentServiceStatus, AppError> {
    let data_dir = agent_data_dir(&app)?;
    let app = app.clone();
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = AGENT_SERVICE_OP
            .lock()
            .map_err(|_| agent_error("Agent service operation lock is poisoned".into()))?;
        match crate::agent::host::owner() {
            crate::agent::host::BridgeOwner::InProcess => crate::agent::host::shutdown(),
            crate::agent::host::BridgeOwner::External => {
                crate::agent::daemon::stop(&data_dir).map_err(|error| {
                    agent_error(format!("Could not stop the agent service: {error}"))
                })?;
                crate::agent::host::mark_stopped();
            }
            // Already stopped, or the daemon left earlier: normalise the
            // recorded authority so the UI can offer a clean start.
            _ => crate::agent::host::mark_stopped(),
        }
        agent_service_status_for(&app, &state)
    })
    .await
    .map_err(|error| agent_error(format!("The stop request ended unexpectedly: {error}")))?
}

/// Start (or adopt) the local agent bridge without changing the auto-start
/// preference. Returns an error when neither `srsd` nor the in-process bridge
/// could be started.
#[tauri::command]
pub async fn agent_service_start(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<AgentServiceStatus, AppError> {
    let data_dir = agent_data_dir(&app)?;
    let app = app.clone();
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = AGENT_SERVICE_OP
            .lock()
            .map_err(|_| agent_error("Agent service operation lock is poisoned".into()))?;
        if !matches!(
            crate::agent::host::owner(),
            crate::agent::host::BridgeOwner::External | crate::agent::host::BridgeOwner::InProcess
        ) {
            let launch = crate::agent::host::start_with_spawn(
                state.clone(),
                &data_dir,
                crate::agent::host::spawn_allowed_in_this_build(),
            );
            if !matches!(
                launch.owner,
                crate::agent::host::BridgeOwner::External
                    | crate::agent::host::BridgeOwner::InProcess
            ) {
                return Err(agent_error(format!(
                    "Could not start the agent service: {}",
                    launch.detail
                )));
            }
        }
        agent_service_status_for(&app, &state)
    })
    .await
    .map_err(|error| agent_error(format!("The start request ended unexpectedly: {error}")))?
}

/// Start one agent run through the bridge and return its `running` record.
///
/// Returns on the first `task` event: the task is a persistent job owned by the
/// bridge, so it keeps running (and keeps writing its log) after this viewer
/// disconnects. In `ask` policy mode the bridge parks the request until the
/// approval bar is answered, so this call resolves only after the human
/// decision; a denial or precheck failure arrives as an `error` event instead.
#[tauri::command]
pub async fn agent_start(
    app: AppHandle,
    request: AgentStartInput,
) -> Result<TaskRecord, AppError> {
    // Refuse an oversized prompt here: the bridge's request line is capped at
    // 64 KiB and its adapters cap the prompt at 48 KiB raw and escaped, so an
    // over-limit prompt would otherwise fail after the approval wait (or close
    // the line). The message carries sizes only, never prompt text.
    validate_agent_prompt(&request.prompt)?;
    let endpoint_path = agent_endpoint_path(&app)?;
    let params = agent_run_params(&request);
    tauri::async_runtime::spawn_blocking(move || start_bridged_agent(&endpoint_path, params))
        .await
        .map_err(|error| agent_error(format!("The agent run stopped unexpectedly: {error}")))?
        .map_err(agent_error)
}

/// `agent.run` parameters for one start request. Every optional field travels
/// through unchanged, including `profileId`: the bridge is the only place that
/// resolves the profile and merges its instructions, so dropping the id here
/// would silently run the bare form values. `delegates` is added only when the
/// request names at least one member, so a plain dispatch stays byte-for-byte
/// the request it always was (the bridge defaults the list to empty).
fn agent_run_params(request: &AgentStartInput) -> serde_json::Value {
    let mut params = serde_json::json!({
        "host": &request.host,
        "agent": &request.agent,
        "prompt": &request.prompt,
        "cwd": &request.cwd,
        "model": &request.model,
        "sandbox": &request.sandbox,
        "shell": &request.shell,
        "customCommand": &request.custom_command,
        "timeoutSec": request.timeout_sec,
        "profileId": &request.profile_id,
    });
    if !request.delegates.is_empty() {
        if let Some(object) = params.as_object_mut() {
            object.insert("delegates".into(), serde_json::json!(&request.delegates));
        }
    }
    params
}

/// Refuse a prompt the bridge would reject after encoding. Mirrors the bridge's
/// own precheck (`cli::read_prompt_file` / `agent::adapters`) so the caller gets
/// a local `validation` error instead of a failed request line. Sizes only: the
/// prompt text itself is never part of the message.
fn validate_agent_prompt(prompt: &str) -> Result<(), AppError> {
    let raw = prompt.len();
    if raw > cli::MAX_AGENT_PROMPT_BYTES {
        return Err(AppError::new(
            "validation",
            format!(
                "The prompt is {raw} bytes; an agent prompt accepts at most {} bytes (48 KiB)",
                cli::MAX_AGENT_PROMPT_BYTES
            ),
        ));
    }
    // The request line carries the escaped form, so quotes, backslashes and
    // control characters can blow past the line cap even when `raw` fits.
    let escaped = cli::json_escaped_len(prompt).unwrap_or(usize::MAX);
    if escaped > cli::MAX_AGENT_PROMPT_ESCAPED_BYTES {
        return Err(AppError::new(
            "validation",
            format!(
                "The prompt needs {escaped} bytes once JSON-escaped; an agent prompt accepts at most {} bytes (48 KiB) after escaping",
                cli::MAX_AGENT_PROMPT_ESCAPED_BYTES
            ),
        ));
    }
    Ok(())
}

/// The blocking half of [`agent_start`]: one short-lived connection that sends
/// `agent.run` and reads until the task record or a terminal event.
fn start_bridged_agent(
    endpoint_path: &std::path::Path,
    params: serde_json::Value,
) -> Result<TaskRecord, String> {
    let mut client = AgentClient::connect_at(endpoint_path)?;
    let id = client.request(protocol::METHOD_AGENT_RUN, params)?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Task { task } => return Ok(task),
            // `ask` mode explains itself before the wait, not an outcome.
            Event::Notice { .. } => continue,
            Event::Error { code, message } => {
                // Precheck messages already name their code; the policy and
                // validation ones only carry it in the event, so keep it
                // visible for the renderer's error text.
                return Err(if message.contains(&code) {
                    message
                } else {
                    format!("{message} ({code})")
                });
            }
            Event::Closed { reason } => {
                return Err(format!("The agent bridge closed the request: {reason}"))
            }
            // stdout/stderr/exit/result belong to other methods' streams; an
            // unrecognised event must not end the wait early.
            _ => continue,
        }
    }
}

/// Stop one agent task that is still running in the bridge (M1b-6).
///
/// The bridge owns the task and its SSH channel: this command only sends
/// `task.cancel` and returns its admission. Only a task actively running in the
/// bridge process can be stopped — a finished task, or a `running` record left
/// by a crashed bridge, comes back as the bridge's `task_not_running` error
/// under the `agent` code, like every other bridge failure here. The stop is
/// best effort (the channel is closed, no process tree is killed).
#[tauri::command]
pub async fn agent_task_cancel(
    app: AppHandle,
    task_id: String,
) -> Result<TaskCancelView, AppError> {
    let endpoint_path = agent_endpoint_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || cancel_bridged_task(&endpoint_path, &task_id))
        .await
        .map_err(|error| {
            agent_error(format!("The agent task cancel request stopped unexpectedly: {error}"))
        })?
        .map_err(agent_error)
}

/// Map a bridge error from `task.cancel` to the message the page shows.
///
/// An adopted bridge left over from an older app build answers `invalid_method`
/// because it predates this method. That is not a transient failure: the user
/// has to stop the old host before the new app can replace it, so say that
/// instead of echoing `Unknown method: task.cancel`.
fn cancel_bridge_error(code: &str, message: &str) -> String {
    if code == protocol::CODE_INVALID_METHOD {
        return "The running agent host is from an older app version and cannot cancel tasks. Stop it with `srsd --stop`, then restart SSH Remote Studio.".to_string();
    }
    if message.contains(code) {
        message.to_string()
    } else {
        format!("{message} ({code})")
    }
}

/// The blocking half of [`agent_task_cancel`]: one short-lived connection that
/// sends `task.cancel` and reads the result (or the bridge's error).
fn cancel_bridged_task(
    endpoint_path: &std::path::Path,
    task_id: &str,
) -> Result<TaskCancelView, String> {
    let mut client = AgentClient::connect_at(endpoint_path)?;
    let id = client.request(
        protocol::METHOD_TASK_CANCEL,
        serde_json::json!({ "id": task_id }),
    )?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Result { data } => {
                let id = data["id"]
                    .as_str()
                    .ok_or_else(|| "The agent did not report which task it stopped".to_string())?;
                let status = data["status"].as_str().ok_or_else(|| {
                    "The agent did not report the cancel status".to_string()
                })?;
                return Ok(TaskCancelView {
                    id: id.to_string(),
                    status: status.to_string(),
                });
            }
            // Nothing about a cancel is informational; a notice cannot end it.
            Event::Notice { .. } => continue,
            Event::Error { code, message } => {
                // Same spelling as `agent_start`: precheck-style messages
                // already name their code, and the policy/validation ones leave
                // it to the event, so keep it visible for the renderer.
                return Err(cancel_bridge_error(&code, &message));
            }
            Event::Closed { reason } => {
                return Err(format!("The agent bridge closed the request: {reason}"))
            }
            // Other events belong to other methods' streams; an unrecognised
            // one must not end the wait early.
            _ => continue,
        }
    }
}

/// The bridge's answer to `task.delete`. `deleted` is `false` when nothing was
/// stored under that id any more, which is not an error: deleting twice is
/// harmless.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDeleteView {
    pub id: String,
    pub deleted: bool,
}

/// Delete one task's local record and logs (task center, local only).
///
/// The bridge owns the task directory, so the delete goes through `task.delete`
/// like every other task write: the App never opens the repository, which would
/// close a live `srsd` task as `interrupted`. Only a terminal record can be
/// deleted; a `running` one answers `task_not_deletable` under the `agent` code
/// and must be cancelled first. The remote host is never contacted, so a
/// detached task's remote directory keeps its own retention policy.
#[tauri::command]
pub async fn agent_task_delete(
    app: AppHandle,
    task_id: String,
) -> Result<TaskDeleteView, AppError> {
    let endpoint_path = agent_endpoint_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || delete_bridged_task(&endpoint_path, &task_id))
        .await
        .map_err(|error| {
            agent_error(format!("The agent task delete request stopped unexpectedly: {error}"))
        })?
        .map_err(agent_error)
}

/// Map a bridge error from `task.delete` to the message the page shows. An
/// adopted bridge from an older app build does not know the method at all, so
/// say what to do about it instead of echoing `Unknown method: task.delete`.
fn delete_bridge_error(code: &str, message: &str) -> String {
    if code == protocol::CODE_INVALID_METHOD {
        return "The running agent host is from an older app version and cannot delete tasks. Stop it with `srsd --stop`, then restart SSH Remote Studio.".to_string();
    }
    bridge_error_message(code, message)
}

/// The blocking half of [`agent_task_delete`]: one short-lived connection that
/// sends `task.delete` and reads the result (or the bridge's error).
fn delete_bridged_task(
    endpoint_path: &std::path::Path,
    task_id: &str,
) -> Result<TaskDeleteView, String> {
    let mut client = AgentClient::connect_at(endpoint_path)?;
    let id = client.request(
        protocol::METHOD_TASK_DELETE,
        serde_json::json!({ "id": task_id }),
    )?;
    loop {
        let envelope = client.read_for(&id)?;
        match envelope.event {
            Event::Result { data } => {
                let id = data["id"]
                    .as_str()
                    .ok_or_else(|| "The agent did not report which task it deleted".to_string())?;
                let deleted = data["deleted"].as_bool().ok_or_else(|| {
                    "The agent did not report whether the task was deleted".to_string()
                })?;
                return Ok(TaskDeleteView {
                    id: id.to_string(),
                    deleted,
                });
            }
            // Nothing about a delete is informational; a notice cannot end it.
            Event::Notice { .. } => continue,
            Event::Error { code, message } => return Err(delete_bridge_error(&code, &message)),
            Event::Closed { reason } => {
                return Err(format!("The agent bridge closed the request: {reason}"))
            }
            // Other events belong to other methods' streams; an unrecognised
            // one must not end the wait early.
            _ => continue,
        }
    }
}

// ---------------------------------------------------------------------------
// Custom agent runtimes (P0 runtimes page)
//
// `agent-runtimes.json` is configuration, not task state, so it is read and
// written directly by the App (no bridge round trip): the bridge never needs it
// to serve a request, and the file must stay editable while `srsd` runs.
// ---------------------------------------------------------------------------

fn runtime_error(error: runtimes::RuntimeError) -> AppError {
    AppError::new(error.app_code(), error.message())
}

/// Every stored custom runtime, in file order. A file that cannot be used is
/// answered as an empty list plus `error`, so the page still renders and can
/// offer to fix it; this command never fails on a broken file.
#[tauri::command]
pub fn agent_runtimes_list(app: AppHandle) -> Result<runtimes::RuntimeList, AppError> {
    Ok(runtimes::list(&agent_data_dir(&app)?))
}

/// Create (`runtime.id` absent) or replace (`runtime.id` present) one runtime.
/// The stored definition comes back with its generated id.
#[tauri::command]
pub fn agent_runtime_save(
    app: AppHandle,
    runtime: runtimes::RuntimeInput,
) -> Result<runtimes::RuntimeConfig, AppError> {
    runtimes::save(&agent_data_dir(&app)?, runtime).map_err(runtime_error)
}

/// Remove one runtime by id; `false` means it was not stored any more, which is
/// not an error.
#[tauri::command]
pub fn agent_runtime_delete(app: AppHandle, runtime_id: String) -> Result<bool, AppError> {
    runtimes::delete(&agent_data_dir(&app)?, &runtime_id).map_err(runtime_error)
}

// ---------------------------------------------------------------------------
// Agent Profiles (P0 profiles page)
//
// `agent-profiles.json` is configuration, not task state, so it is read and
// written by the App directly (no bridge round trip), exactly like
// `agent-runtimes.json`: the bridge reads it when a dispatch names a profile,
// and the file must stay editable while `srsd` runs.
// ---------------------------------------------------------------------------

fn profile_error(error: profiles::ProfileError) -> AppError {
    AppError::new(error.app_code(), error.message())
}

/// Every stored profile, in file order. A file that cannot be used is answered
/// as an empty list plus `error`, so the page still renders and can offer to fix
/// it; this command never fails on a broken file.
#[tauri::command]
pub fn agent_profiles_list(app: AppHandle) -> Result<profiles::ProfileList, AppError> {
    Ok(profiles::list(&agent_data_dir(&app)?))
}

/// Create (`profile.id` absent) or replace (`profile.id` present) one profile.
/// The stored profile comes back with its generated id and its new revision;
/// any revision in the input is ignored.
#[tauri::command]
pub fn agent_profile_save(
    app: AppHandle,
    profile: profiles::ProfileInput,
) -> Result<profiles::AgentProfile, AppError> {
    profiles::save(&agent_data_dir(&app)?, profile).map_err(profile_error)
}

/// Remove one profile by id; `false` means it was not stored any more, which is
/// not an error. Tasks that ran with it keep its id, name and revision.
#[tauri::command]
pub fn agent_profile_delete(app: AppHandle, profile_id: String) -> Result<bool, AppError> {
    profiles::delete(&agent_data_dir(&app)?, &profile_id).map_err(profile_error)
}

/// Detect the agent CLIs installed on this machine (`codex`, `pi`, …).
///
/// The candidate list is the backend's fixed descriptor table: the caller
/// passes nothing and there is no general local exec behind this command.
/// Windows uses `Get-Command -CommandType Application` through PowerShell;
/// macOS/Linux reuse the login-shell script through the user's `$SHELL`. The
/// answer has the same shape as the remote `probe` member (`hostId` is
/// `local`), and every entry carries the `source` that found it.
/// The probe goes through the same shared gates and audit trail as the bridge:
/// the policy is loaded (fail closed), `localHost` must be enabled, the host
/// rules may hide `local`, and the `localMode` gate runs before any process.
/// The audit row is identified as `tauri-<millis>`; the caller passes no text.
#[tauri::command]
pub async fn agent_runtimes_probe_local(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<runtime_registry::RuntimeProbe, AppError> {
    let data_dir = agent_data_dir(&app)?;
    let audit_id = format!("tauri-{}", tasks::now_millis());
    crate::agent::runtime_probe_local_checked(state.inner(), &data_dir, &audit_id)
        .await
        .map_err(probe_error)
}

/// The runtime inventory the page renders: the legacy `builtins` inventory and
/// the descriptor table behind it.
///
/// Both members come from [`runtime_registry`], so the page no longer keeps its
/// own copy of the known CLIs and their order. Nothing is probed here; the
/// answer is static and needs no arguments.
#[tauri::command]
pub fn agent_runtimes_inventory() -> serde_json::Value {
    serde_json::json!({
        "builtins": runtime_registry::builtin_runtimes(),
        "runtimes": runtime_registry::runtimes_json(),
    })
}

/// Detect the agent CLIs on one host (`codex`, `pi`, …).
///
/// `host_id` may be a saved host id or a unique saved host name; the answer's
/// `hostId` is always the resolved saved connection id. The shared helper loads
/// the policy (fail closed) and runs the host rules before anything connects,
/// then ensures the session through [`commands::session_connect_transient`] and
/// runs the fixed probe scripts. Denials are audited as `tauri-<millis>`. The
/// local machine is not a host id here; it has its own command
/// ([`agent_runtimes_probe_local`]).
#[tauri::command]
pub async fn agent_runtimes_probe(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
    host_id: String,
) -> Result<runtime_registry::RuntimeProbe, AppError> {
    let host_id = host_id.trim().to_string();
    if host_id.is_empty() {
        return Err(AppError::new("validation", "Host id must not be empty"));
    }
    if host_id == runtime_registry::LOCAL_HOST_ID {
        return Err(AppError::new(
            "validation",
            "Local runtime probing uses agent_runtimes_probe_local",
        ));
    }
    let data_dir = agent_data_dir(&app)?;
    let audit_id = format!("tauri-{}", tasks::now_millis());
    crate::agent::runtime_probe_remote_checked(state.inner(), &data_dir, &audit_id, &host_id)
        .await
        .map_err(probe_error)
}

/// The real model list one runtime reports on one host (`runtimes.models`).
///
/// `host_id` is a saved host id, a unique saved host name or `local`; the
/// answer's `hostId` is the resolved saved connection id (or `local`), never
/// the raw lookup text. `agent` is a built-in runtime whose descriptor has
/// `models: true` (`codex`, `pi`, `cursor-agent`, `qoderclicn`). The backend
/// runs the one fixed command of [`runtime_models`] — on this machine for
/// `local`, through a transient SSH session for a saved host — and caches
/// nothing. `claude`, `gemini` and custom definitions are refused with
/// `validation` before any process or session is touched.
///
/// The call goes through the same shared helper as the bridge: the policy is
/// loaded (fail closed), the host rules decide before any process or session,
/// and the audit trail records the host, the runtime, the fixed command's
/// digest and the reason as `tauri-<millis>`. Errors are fixed descriptions and
/// never carry CLI output.
#[tauri::command]
pub async fn agent_runtime_models(
    app: AppHandle,
    state: State<'_, std::sync::Arc<AppState>>,
    host_id: String,
    agent: String,
) -> Result<runtime_models::RuntimeModels, AppError> {
    let host_id = host_id.trim().to_string();
    if host_id.is_empty() {
        return Err(AppError::new("validation", "Host id must not be empty"));
    }
    let data_dir = agent_data_dir(&app)?;
    let audit_id = format!("tauri-{}", tasks::now_millis());
    crate::agent::runtime_models_checked(state.inner(), &data_dir, &audit_id, &host_id, &agent)
        .await
        .map_err(model_error)
}

/// Map a shared runtime failure onto the Tauri error vocabulary.
///
/// Both `runtimes.models` and the two runtime probes answer the same protocol
/// codes, so they map through one table: the codes the contract names keep their
/// meaning (`validation`, `not_found`, `authentication`, `ETIMEDOUT`,
/// `internal`), and the rest (`policy_denied`, `policy_error`, `not_ready`,
/// `agent_not_installed`, `agent_not_logged_in`) become `agent`. The message is
/// fixed text from the backend and never carries CLI output.
fn runtime_error_code(code: &str) -> &'static str {
    match code {
        protocol::CODE_VALIDATION => "validation",
        protocol::CODE_NOT_FOUND => "not_found",
        protocol::CODE_AUTHENTICATION => "authentication",
        protocol::CODE_TIMEOUT => "ETIMEDOUT",
        protocol::CODE_INTERNAL => "internal",
        _ => "agent",
    }
}

/// Map a model-list failure onto the Tauri error vocabulary. The contract's
/// `error.codes` carries every target code; errors without one (policy denials,
/// a missing CLI, a missing login) are `agent` failures here, and the fixed
/// message says which without echoing CLI output.
fn model_error(error: runtime_models::ModelError) -> AppError {
    AppError::new(runtime_error_code(error.code), error.message)
}

/// Map a shared runtime probe failure onto the Tauri error vocabulary; see
/// [`runtime_error_code`]. The message is fixed text from the backend.
fn probe_error(error: crate::agent::CheckedError) -> AppError {
    AppError::new(runtime_error_code(error.code), error.message)
}

/// Recent agent tasks, newest first. Only `agent.run` records are listed: the
/// page is the Agents page, and a plain `task.run` has no adapter to show.
///
/// The agent filter is applied before the sort/cap inside
/// [`tasks::list_agent_task_records`], so newer ordinary tasks can never push
/// agent tasks out of the answer. The scan reads every task record on disk (no
/// index or cache); `limit` bounds the response, not the I/O, which is why the
/// scan runs on a blocking thread instead of the IPC thread.
#[tauri::command]
pub async fn agent_tasks_list(
    app: AppHandle,
    limit: Option<usize>,
) -> Result<Vec<TaskRecord>, AppError> {
    let limit = limit.unwrap_or(50).clamp(1, tasks::MAX_LIST_LIMIT);
    let root = agent_data_dir(&app)?.join(crate::agent::TASKS_DIR);
    tauri::async_runtime::spawn_blocking(move || tasks::list_agent_task_records(&root, limit))
        .await
        .map_err(|error| agent_error(format!("Could not list agent tasks: {error}")))?
        .map_err(agent_error)
}

/// The tail of one task's log plus whether anything was cut off.
///
/// An ordinary task's log is a local file tail; a detached task's output belongs
/// to its remote runner, so it is one bounded `task.logs` snapshot through the
/// bridge (M2-2c1). Either way `truncated` says the page is looking at a tail.
#[tauri::command]
pub async fn agent_task_log(
    app: AppHandle,
    task_id: String,
    max_bytes: Option<usize>,
) -> Result<TaskLogView, AppError> {
    let root = agent_data_dir(&app)?.join(crate::agent::TASKS_DIR);
    let endpoint_path = agent_endpoint_path(&app)?;
    let max_bytes = max_bytes.unwrap_or(65536);
    // The record read is a file read and the detached branch waits on a loopback
    // socket; neither belongs on the IPC thread.
    tauri::async_runtime::spawn_blocking(move || {
        task_log_view(&root, &endpoint_path, &task_id, max_bytes)
    })
    .await
    .map_err(|error| agent_error(format!("Could not read the agent task log: {error}")))?
    .map_err(task_log_error)
}

/// One page of a task's structured events (stage 2). The renderer polls this
/// with the `next` value it got last time; `truncated` says events inside the
/// requested range were not returned, and `available: false` means the task has
/// no structured timeline (an ordinary or custom task, a detached run, or one
/// that predates the event log).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventsView {
    pub events: Vec<serde_json::Value>,
    pub next: u64,
    pub truncated: bool,
    pub available: bool,
}

/// Read the structured events of one task after `since`.
///
/// The file is local (the bridge writes it beside the record), so this is a
/// bounded tail read, not a bridge call: at most the last 512 KiB are parsed,
/// `limit` defaults to 200 and is clamped to 1000. The read happens on a
/// blocking thread because it touches the disk.
#[tauri::command]
pub async fn agent_task_events(
    app: AppHandle,
    task_id: String,
    since: Option<u64>,
    limit: Option<usize>,
) -> Result<TaskEventsView, AppError> {
    let root = agent_data_dir(&app)?.join(crate::agent::TASKS_DIR);
    let since = since.unwrap_or(0);
    let limit = limit.unwrap_or(crate::agent::stream_events::DEFAULT_EVENTS_LIMIT);
    tauri::async_runtime::spawn_blocking(move || {
        // Only a structured agent run writes events.jsonl. An ordinary task, a
        // custom agent and a detached run have no timeline even though the
        // repository pre-creates the file for every task; answering
        // `available: false` keeps the drawer from showing a permanent empty
        // section for them.
        let record = crate::agent::tasks::read_task_record(&root, &task_id)?;
        if record.detached || record.agent.as_deref().map_or(true, |agent| agent == "custom") {
            return Ok(TaskEventsView {
                events: Vec::new(),
                next: since,
                truncated: false,
                available: false,
            });
        }
        let page = crate::agent::stream_events::read_task_events(&root, &task_id, since, limit)?;
        let events = page
            .events
            .iter()
            .map(|event| {
                serde_json::to_value(event).map_err(|error| {
                    format!("Could not serialize a task event: {error}")
                })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(TaskEventsView {
            events,
            next: page.next,
            truncated: page.truncated,
            available: page.available,
        })
    })
    .await
    .map_err(|error| agent_error(format!("Could not read the agent task events: {error}")))?
    .map_err(agent_error)
}

/// The log answer for one task: the record decides where the log lives.
///
/// * An ordinary record keeps its `output.log` beside the record and is read
///   exactly like before (bounded tail, invalid UTF-8 replaced).
/// * A detached record's output is the remote runner's `output.log`, so the
///   bridge is asked for one `task.logs` snapshot. The bridge reconciles the
///   record first (best effort) and answers with a base64 stdout event, an
///   optional notice and an `exit`.
///
/// A record that cannot be read is reported in the repository's own words
/// ("Task not found: ..."), which the caller maps to `not_found`.
fn task_log_view(
    root: &std::path::Path,
    endpoint_path: &std::path::Path,
    task_id: &str,
    max_bytes: usize,
) -> Result<TaskLogView, String> {
    let record = tasks::read_task_record(root, task_id)?;
    if record.detached {
        read_detached_task_log(endpoint_path, task_id, max_bytes)
    } else {
        let (text, truncated) = tasks::read_task_log(root, task_id, max_bytes)?;
        Ok(TaskLogView { text, truncated })
    }
}

/// One `task.logs` snapshot of a detached task's log, read through the bridge.
///
/// The bridge caps its snapshot at its own byte budget, so the whole answer is
/// bounded; it is still tailed to the caller's `max_bytes` here, because the page
/// asks for 64 KiB and an unbounded IPC payload would undo the local reader's
/// limit. The returned text is the *last* `max_bytes` of the snapshot, exactly
/// what a local tail would be, and invalid UTF-8 is replaced rather than refused.
///
/// A notice is how the bridge announces a tail (`task.logs` has no structured
/// truncation flag on the wire), so a snapshot that was already truncated by the
/// bridge stays truncated even when it fits the caller's budget. Bridge failures
/// keep their message and code; the endpoint token is never part of either.
fn read_detached_task_log(
    endpoint_path: &std::path::Path,
    task_id: &str,
    max_bytes: usize,
) -> Result<TaskLogView, String> {
    let max_bytes = max_bytes.clamp(tasks::MIN_LOG_TAIL, tasks::MAX_LOG_TAIL);
    let mut client = AgentClient::connect_at(endpoint_path)?;
    let request_id = client.request(
        protocol::METHOD_TASK_LOGS,
        serde_json::json!({ "id": task_id }),
    )?;
    let mut output: Vec<u8> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    loop {
        let envelope = client.read_for(&request_id)?;
        match envelope.event {
            Event::Stdout { data } => {
                let chunk = crate::agent::client::decode_output(&data)?;
                total += chunk.len();
                output.extend_from_slice(&chunk);
                // Keep only the tail, so a chatty runner cannot grow the buffer
                // past the caller's budget during the read.
                if output.len() > max_bytes {
                    let excess = output.len() - max_bytes;
                    output.drain(..excess);
                }
            }
            Event::Notice { message } => truncated |= is_detached_tail_notice(&message),
            Event::Exit { .. } => break,
            Event::Error { code, message } => {
                return Err(bridge_error_message(&code, &message));
            }
            Event::Closed { reason } => {
                return Err(format!("The agent bridge closed the request: {reason}"))
            }
            // A task/record snapshot belongs to another method's stream; it must
            // not be read as log text or end the wait early.
            _ => continue,
        }
    }
    Ok(TaskLogView {
        text: String::from_utf8_lossy(&output).into_owned(),
        truncated: truncated || total > output.len(),
    })
}

/// True when a bridge notice says the detached snapshot is a tail. The bridge
/// words it as `showing the last N bytes of the M byte remote task log`; the
/// missing-log notice (the runner has not written its log yet) is not a tail.
fn is_detached_tail_notice(message: &str) -> bool {
    message.trim_start().starts_with("showing the last ")
}

/// Keep a bridge error readable: its own message, plus the code when the message
/// does not name it.
fn bridge_error_message(code: &str, message: &str) -> String {
    if message.contains(code) {
        message.to_string()
    } else {
        format!("{message} ({code})")
    }
}

/// Map a log-read failure onto the renderer's codes: a missing task (or a task
/// whose record cannot be used) is `not_found` in the repository's wording, and
/// every other problem is reported under the bridge `agent` code like the other
/// task commands.
fn task_log_error(message: String) -> AppError {
    if message.starts_with("Task not found") {
        AppError::new("not_found", message)
    } else {
        agent_error(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start_input(profile_id: Option<&str>) -> AgentStartInput {
        AgentStartInput {
            host: "conn-1".into(),
            agent: "pi".into(),
            prompt: "do the thing".into(),
            cwd: None,
            model: None,
            sandbox: None,
            shell: None,
            custom_command: None,
            timeout_sec: Some(180),
            profile_id: profile_id.map(str::to_string),
            delegates: Vec::new(),
        }
    }

    #[test]
    fn agent_run_params_forward_the_profile_id() {
        let params = agent_run_params(&start_input(Some("ap-0123456789ab")));
        assert_eq!(params["profileId"], "ap-0123456789ab");
        assert_eq!(params["timeoutSec"], 180);
        assert_eq!(params["agent"], "pi");
    }

    #[test]
    fn agent_run_params_leave_the_profile_absent_without_one() {
        let params = agent_run_params(&start_input(None));
        assert!(params["profileId"].is_null());
        assert_eq!(params["prompt"], "do the thing");
    }

    #[test]
    fn agent_run_params_forward_delegates_only_when_non_empty() {
        // No members: the key is absent, so a plain dispatch stays the request
        // it always was and the bridge defaults the list to empty.
        let plain = agent_run_params(&start_input(None));
        assert!(plain.get("delegates").is_none(), "{plain}");

        // A local leader dispatch names every selected member in order.
        let mut request = start_input(Some("ap-leader"));
        request.host = "local".into();
        request.delegates = vec!["ap-member-a".into(), "ap-member-b".into()];
        let params = agent_run_params(&request);
        assert_eq!(
            params["delegates"],
            serde_json::json!(["ap-member-a", "ap-member-b"])
        );
        assert_eq!(params["profileId"], "ap-leader");
        assert_eq!(params["host"], "local");
    }

    #[test]
    fn stable_mcp_copy_keeps_the_sidecar_bytes() {
        // Restricted Windows sandboxes can point the system temp directory at an
    // admin-only location; the cargo target directory is always writable.
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join(format!(
            "srs-mcp-copy-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp root");
        let source = root.join("source-srs-mcp");
        std::fs::write(&source, b"#!/bin/sh\nexit 0\n").expect("source");
        let destination = stable_mcp_copy(&root.join("data"), &source).expect("copy");
        assert_eq!(
            std::fs::read(&destination).expect("read copy"),
            b"#!/bin/sh\nexit 0\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_config_points_at_the_sidecar_and_data_dir() {
        let config = agent_mcp_config(
            std::path::Path::new("startup-data"),
            std::path::Path::new("bin/srs-mcp"),
        );
        let server = &config["mcpServers"]["srs"];
        assert_eq!(server["command"], "bin/srs-mcp");
        assert_eq!(server["args"][0], "--allow-exec");
        assert_eq!(server["env"]["SRS_DATA_DIR"], "startup-data");
        assert!(
            !config.to_string().contains("token"),
            "the snippet must never carry the endpoint token"
        );
    }

    #[test]
    fn conflict_messages_surface_as_econflict_code() {
        // The renderer matches code ECONFLICT to offer an explicit overwrite, so
        // the marker must move from the command message into the error code.
        let error = sftp_error(format!(
            "{}: remote file changed since it was opened (expected mtime 1000 ms, actual 2000 ms)",
            commands::CONFLICT_ERROR_CODE
        ));
        assert_eq!(error.code, commands::CONFLICT_ERROR_CODE);
        assert!(
            !error.message.contains(commands::CONFLICT_ERROR_CODE),
            "the marker belongs in the code, not the message"
        );
        assert!(error.message.contains("1000 ms"));
    }

    #[test]
    fn a_cancel_on_an_old_bridge_explains_how_to_replace_it() {
        let message =
            cancel_bridge_error(protocol::CODE_INVALID_METHOD, "Unknown method: task.cancel");
        assert!(message.contains("older app version"), "{message}");
        assert!(message.contains("srsd --stop"), "{message}");
        assert!(!message.contains("invalid_method"), "{message}");
        assert!(
            !message.contains("Unknown method"),
            "the wire code must not be the user-facing explanation: {message}"
        );
    }

    #[test]
    fn other_cancel_errors_keep_their_bridge_code() {
        assert_eq!(
            cancel_bridge_error(protocol::CODE_NOT_FOUND, "task missing"),
            "task missing (not_found)"
        );
        assert_eq!(
            cancel_bridge_error(protocol::CODE_TASK_NOT_RUNNING, "task is not running"),
            "task is not running (task_not_running)"
        );
        assert_eq!(
            cancel_bridge_error(protocol::CODE_TASK_NOT_RUNNING, "task_not_running: gone"),
            "task_not_running: gone"
        );
    }

    // ------------------------------------------- agent task log routing (M2-2c1)
    //
    // The record decides whether the log is a local file tail or a bridge
    // snapshot. The bridge side is exercised against a fake bridge on loopback:
    // it answers exactly the events `task.logs` for a detached record sends, so
    // the parsing (stdout, notice, exit, error) is what is under test.

    use std::io::{BufRead, BufReader, Write};

    /// A writable scratch directory under the cargo target directory: a
    /// restricted Windows sandbox can point the system temp directory at an
    /// admin-only location.
    fn log_test_root(label: &str) -> std::path::PathBuf {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!(
                "srs-task-log-{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .expect("clock")
                    .as_nanos()
            ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("scratch root");
        root
    }

    /// One task record written by hand, so the test controls `detached` and the
    /// log path instead of racing the clock.
    fn write_log_task_record(root: &std::path::Path, id: &str, detached: bool) {
        let dir = root.join(id);
        std::fs::create_dir_all(&dir).expect("task dir");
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
            detached,
            runtime: detached.then(|| "remote-detached".to_string()),
            remote_pid: detached.then_some(4321),
            remote_dir: detached.then(|| format!("~/.srs/tasks/{id}")),
            last_checked_at: None,
            parent_task_id: None,
            root_task_id: None,
            delegation_depth: None,
            delegates: None,
            child_summary: None,
            status: "running".into(),
            exit_code: None,
            signal: None,
            started_at: 1,
            finished_at: None,
            stdout_path: dir.join("stdout.log").to_string_lossy().into_owned(),
            stderr_path: dir.join("stderr.log").to_string_lossy().into_owned(),
            log_path: dir.join("output.log").to_string_lossy().into_owned(),
            error: None,
        };
        std::fs::write(
            dir.join("meta.json"),
            serde_json::to_vec(&record).expect("record must encode"),
        )
        .expect("meta file");
    }

    fn base64_text(text: &str) -> String {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(text.as_bytes())
    }

    /// A loopback bridge that greets, answers the one request it receives with
    /// `events`, and closes. `events` gets the request id so every event is
    /// addressed like the real bridge's are.
    struct FakeBridge {
        root: std::path::PathBuf,
        endpoint: std::path::PathBuf,
        request: std::sync::mpsc::Receiver<String>,
    }

    impl FakeBridge {
        fn start(
            label: &str,
            events: impl FnOnce(&str) -> Vec<serde_json::Value> + Send + 'static,
        ) -> Self {
            let root = log_test_root(label);
            let agent_dir = root.join(crate::agent::AGENT_DIR);
            std::fs::create_dir_all(&agent_dir).expect("agent dir");
            std::fs::write(agent_dir.join(crate::agent::TOKEN_FILE), "test-token\n")
                .expect("token file");
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
            let address = listener.local_addr().expect("loopback address");
            let endpoint = agent_dir.join(crate::agent::ENDPOINT_FILE);
            std::fs::write(
                &endpoint,
                serde_json::to_vec(&serde_json::json!({
                    "transport": "tcp",
                    "address": address.to_string(),
                    "protocol": protocol::PROTOCOL_VERSION,
                    "tokenFile": crate::agent::TOKEN_FILE,
                }))
                .expect("endpoint must encode"),
            )
            .expect("endpoint file");
            let (sender, request) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("client must connect");
                let hello = serde_json::json!({
                    "id": "",
                    "event": "hello",
                    "protocol": protocol::PROTOCOL_VERSION,
                    "app": "test",
                    "transport": "tcp",
                });
                stream
                    .write_all(format!("{hello}\n").as_bytes())
                    .expect("hello must be written");
                let mut reader =
                    BufReader::new(stream.try_clone().expect("the stream must clone"));
                let mut line = String::new();
                reader.read_line(&mut line).expect("request must arrive");
                let request: serde_json::Value =
                    serde_json::from_str(line.trim_end()).expect("request must be JSON");
                let id = request["id"].as_str().expect("request id").to_string();
                for event in events(&id) {
                    stream
                        .write_all(format!("{event}\n").as_bytes())
                        .expect("event must be written");
                }
                let _ = sender.send(line);
            });
            Self {
                root,
                endpoint,
                request,
            }
        }

        fn request_line(&self) -> String {
            self.request
                .recv_timeout(std::time::Duration::from_secs(10))
                .expect("the bridge must have received the request")
        }
    }

    impl Drop for FakeBridge {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// M2-2c1: a detached record's log comes from the bridge's `task.logs`
    /// snapshot, and a bridge that says it sent a tail stays truncated even when
    /// the text fits the caller's budget.
    #[test]
    fn a_detached_log_is_read_from_the_bridge_snapshot() {
        let bridge = FakeBridge::start("detached", |id| {
            vec![
                serde_json::json!({
                    "id": id,
                    "event": "notice",
                    "message": "showing the last 1048576 bytes of the 2097152 byte remote task log",
                }),
                serde_json::json!({
                    "id": id,
                    "event": "stdout",
                    "data": base64_text("detached output\n"),
                }),
                serde_json::json!({
                    "id": id,
                    "event": "exit",
                    "code": 0,
                    "signal": null,
                    "timedOut": false,
                    "cancelled": false,
                }),
            ]
        });
        let root = log_test_root("detached-record");
        write_log_task_record(&root, "task-det-1", true);

        let view = task_log_view(&root, &bridge.endpoint, "task-det-1", 65536)
            .expect("the detached log must read");
        assert_eq!(view.text, "detached output\n");
        assert!(view.truncated, "the bridge's own tail notice must survive");

        let request: serde_json::Value =
            serde_json::from_str(bridge.request_line().trim_end()).expect("request JSON");
        assert_eq!(request["method"], protocol::METHOD_TASK_LOGS);
        assert_eq!(request["params"]["id"], "task-det-1");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// M2-2c1: the bridge snapshot is bounded but larger than the page's 64 KiB,
    /// so the answer is tailed to the requested budget and reported as truncated.
    #[test]
    fn a_detached_log_is_tailed_to_the_requested_budget() {
        let body = format!("{}TAIL", "x".repeat(tasks::MIN_LOG_TAIL + 10));
        let (head, tail) = body.split_at(body.len() - tasks::MIN_LOG_TAIL);
        let (head, tail) = (head.to_string(), tail.to_string());
        let bridge = FakeBridge::start("detached-tail", move |id| {
            vec![
                serde_json::json!({"id": id, "event": "stdout", "data": base64_text(&head)}),
                serde_json::json!({"id": id, "event": "stdout", "data": base64_text(&tail)}),
                serde_json::json!({
                    "id": id,
                    "event": "exit",
                    "code": 0,
                    "signal": null,
                    "timedOut": false,
                    "cancelled": false,
                }),
            ]
        });
        let root = log_test_root("detached-tail-record");
        write_log_task_record(&root, "task-det-2", true);

        let view = task_log_view(&root, &bridge.endpoint, "task-det-2", tasks::MIN_LOG_TAIL)
            .expect("the detached log must read");
        assert_eq!(view.text.len(), tasks::MIN_LOG_TAIL);
        assert!(view.text.ends_with("TAIL"), "the tail must be kept");
        assert!(view.truncated);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// M2-2c1: a bridge error keeps its own message and code, and never carries
    /// the endpoint token.
    #[test]
    fn a_detached_log_error_keeps_the_bridge_message_without_the_token() {
        let bridge = FakeBridge::start("detached-error", |id| {
            vec![serde_json::json!({
                "id": id,
                "event": "error",
                "code": "internal",
                "message": "Could not reach host web to read the log of detached task task-det-3: SSH connection failed",
            })]
        });
        let root = log_test_root("detached-error-record");
        write_log_task_record(&root, "task-det-3", true);

        let error = task_log_view(&root, &bridge.endpoint, "task-det-3", 65536)
            .expect_err("a bridge error must fail the read");
        assert!(error.contains("Could not reach host web"), "{error}");
        assert!(error.contains("(internal)"), "{error}");
        assert!(!error.contains("test-token"), "{error}");
        assert_eq!(task_log_error(error).code, "agent");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// M2-2c1: an ordinary task keeps the local `output.log` path, so its log does
    /// not depend on a bridge being up.
    #[test]
    fn an_ordinary_task_log_still_comes_from_its_local_file() {
        let root = log_test_root("local-record");
        write_log_task_record(&root, "task-plain", false);
        std::fs::write(root.join("task-plain").join("output.log"), "local output\n")
            .expect("log file");

        let missing_endpoint = root.join("no-endpoint.json");
        let view = task_log_view(&root, &missing_endpoint, "task-plain", 65536)
            .expect("a local log must read without a bridge");
        assert_eq!(view.text, "local output\n");
        assert!(!view.truncated);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// M2-2c1: a missing record is the repository's `not_found` wording, and a
    /// corrupt one is refused instead of being guessed from its log file.
    #[test]
    fn a_missing_or_unreadable_task_record_is_reported() {
        let root = log_test_root("missing-record");
        let endpoint = root.join("no-endpoint.json");
        let error = task_log_view(&root, &endpoint, "task-404", 65536)
            .expect_err("an unknown task must fail");
        assert!(error.contains("Task not found: task-404"), "{error}");
        assert_eq!(task_log_error(error).code, "not_found");

        std::fs::create_dir_all(root.join("task-broken")).expect("task dir");
        std::fs::write(root.join("task-broken").join("meta.json"), b"{ not json")
            .expect("broken record");
        let error = task_log_view(&root, &endpoint, "task-broken", 65536)
            .expect_err("a corrupt record must fail");
        assert!(error.contains("is not readable"), "{error}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_tail_notice_marks_a_detached_snapshot_truncated() {
        assert!(is_detached_tail_notice(
            "showing the last 1048576 bytes of the 2097152 byte remote task log"
        ));
        assert!(!is_detached_tail_notice(
            "the detached runner has not written output.log yet; the task has produced no output"
        ));
    }

    #[test]
    fn local_fs_errors_use_localfs_and_never_sftp() {
        let generic = local_fs_error(r"localfs: open failed for C:\x: device error".into());
        assert_eq!(generic.code, "localfs");
        assert!(
            generic.message.starts_with("open failed"),
            "{}",
            generic.message
        );
        assert_eq!(
            local_fs_error("ECONFLICT: local file changed".into()).code,
            commands::CONFLICT_ERROR_CODE
        );
        assert_eq!(local_fs_error("EACCES: denied".into()).code, "EACCES");
        assert_eq!(
            local_fs_error("ENOENT: missing".into()).code,
            commands::NOT_FOUND_ERROR_CODE
        );
    }

    #[test]
    fn sftp_errors_keep_their_distinct_codes() {
        assert_eq!(
            sftp_error("SSH connection not found".into()).code,
            "not_found"
        );
        assert_eq!(sftp_error("SFTP open failed: denied".into()).code, "sftp");
        assert_eq!(
            sftp_error("SFTP write failed: Permission denied: read-only".into()).code,
            "EACCES"
        );
        assert_eq!(
            ssh_error("SSH authentication was rejected".into()).code,
            "authentication"
        );
        assert_eq!(ssh_error("SSH host key mismatch".into()).code, "host_key");
    }

    #[test]
    fn jump_chain_errors_keep_their_contract_codes() {
        assert_eq!(
            ssh_error("ProxyJump chain must not exceed 4 hops".into()).code,
            "validation"
        );
        assert_eq!(
            ssh_error("Jump host 1: hop must not point at the connection target".into()).code,
            "validation"
        );
        assert_eq!(
            ssh_error("Jump host 2: duplicate of the previous hop".into()).code,
            "validation"
        );
        assert_eq!(
            ssh_error("Jump host 1 (127.0.0.1:2222): SSH authentication was rejected".into()).code,
            "authentication"
        );
        assert_eq!(
            ssh_error(
                "Jump host 1 (127.0.0.1:2222): SSH host key changed; connection rejected".into()
            )
            .code,
            "host_key"
        );
        let timeout = ssh_error(
            "Jump host 1 (127.0.0.1:2222): SSH handshake timed out after 20 seconds".into(),
        );
        assert_eq!(timeout.code, "ETIMEDOUT");
        assert!(timeout.message.contains("Jump host 1"));
    }

    #[test]
    fn file_errors_keep_their_codes_and_toolarge_details() {
        let exists = file_error("EEXIST: /a.txt already exists".into());
        assert_eq!(exists.code, "EEXIST");
        assert_eq!(exists.message, "/a.txt already exists");

        let empty = file_error("ENOTEMPTY: /dir: directory not empty".into());
        assert_eq!(empty.code, "ENOTEMPTY");
        assert_eq!(
            file_error("EISDIR: /dir is a directory".into()).code,
            "EISDIR"
        );
        assert_eq!(file_error("ENOENT: /missing".into()).code, "ENOENT");
        assert_eq!(
            file_error("EINVAL: Refusing to modify the remote root".into()).code,
            "EINVAL"
        );
        assert_eq!(
            file_error("validation: Invalid download file name: CON".into()).code,
            "validation"
        );

        let large = file_error(
            "ETOOLARGE: size=20971521 maxBytes=20971520 (file exceeds the read limit)".into(),
        );
        assert_eq!(large.code, "ETOOLARGE");
        assert!(!large.message.starts_with("ETOOLARGE: "));
        let details = large.details.expect("size details must survive");
        assert_eq!(details["size"], 20_971_521u64);
        assert_eq!(details["maxBytes"], 20_971_520u64);

        // A tree limit has its own code and carries counts, not bytes.
        let tree = file_error(
            "ETREELIMIT: entries=65 maxEntries=50000 depth=65 maxDepth=64 removed=0 partial=false (directory tree exceeds the entry/depth limit)"
                .into(),
        );
        assert_eq!(tree.code, "ETREELIMIT");
        assert!(!tree.message.starts_with("ETREELIMIT: "));
        assert!(!tree.message.contains("bytes"));
        let tree_details = tree.details.expect("tree details must survive");
        assert_eq!(tree_details["entries"], 65);
        assert_eq!(tree_details["maxEntries"], 50_000);
        assert_eq!(tree_details["depth"], 65);
        assert_eq!(tree_details["maxDepth"], 64);
        assert_eq!(tree_details["removed"], 0);
        assert_eq!(tree_details["partial"], false);

        // A mid-delete limit keeps the already-removed count.
        let partial = file_error(
            "ETREELIMIT: entries=50001 maxEntries=50000 depth=3 maxDepth=64 removed=42 partial=true (directory tree exceeds the entry/depth limit)"
                .into(),
        );
        assert_eq!(partial.code, "ETREELIMIT");
        let partial_details = partial.details.expect("partial tree details");
        assert_eq!(partial_details["removed"], 42);
        assert_eq!(partial_details["partial"], true);

        // Permission failures get their own actionable code.
        let denied = file_error("SFTP open failed for /root: Permission denied: denied".into());
        assert_eq!(denied.code, "EACCES");
        assert!(denied.message.contains("Permission denied"));

        // Prose with a colon is not a code and falls back like before.
        assert_eq!(file_error("SFTP open failed: denied".into()).code, "sftp");
        assert_eq!(
            file_error("SSH connection not found".into()).code,
            "not_found"
        );
        assert_eq!(
            file_error("Upload session not found".into()).code,
            "not_found"
        );
    }

    #[test]
    fn forward_errors_keep_the_codes_the_renderer_localizes() {
        // A refused remote bind carries `forward` so the row explains the port
        // being in use or forwarding being disabled server-side.
        let refused = forward_error(
            "forward: Remote forward was refused (administratively prohibited); the port may already be in use or the server may have disabled remote forwarding"
                .into(),
        );
        assert_eq!(refused.code, "forward");
        assert!(!refused.message.starts_with("forward: "));

        // Validation failures keep EINVAL instead of falling back to `forward`.
        let invalid = forward_error(
            "EINVAL: Remote forward destination port must be between 1 and 65535".into(),
        );
        assert_eq!(invalid.code, "EINVAL");
        assert_eq!(
            invalid.message,
            "Remote forward destination port must be between 1 and 65535"
        );

        // A fixed-port timeout stays ETIMEDOUT and keeps the specific message.
        let timeout = forward_error(format!(
            "{}: {}",
            commands::EXEC_TIMEOUT_CODE,
            commands::fixed_remote_forward_timeout_message()
        ));
        assert_eq!(timeout.code, "ETIMEDOUT");
        assert!(timeout.message.contains("远端转发请求超时"));

        // Uncoded prose still falls back to `forward`.
        let prose = forward_error("something unexpected happened".into());
        assert_eq!(prose.code, commands::FORWARD_ERROR_CODE);
        assert_eq!(prose.message, "something unexpected happened");
    }

    #[test]
    fn approval_errors_map_to_validation_and_not_found() {
        let invalid =
            approvals_error("EINVAL: Invalid approval id (expected the apr-… file name)".into());
        assert_eq!(invalid.code, "validation");
        assert!(!invalid.message.contains("EINVAL"));

        let missing = approvals_error("ENOENT: Approval apr-1 is no longer pending".into());
        assert_eq!(missing.code, "not_found");
        assert!(!missing.message.contains("ENOENT"));

        let io = approvals_error("Could not read approvals approvals/pending: denied".into());
        assert_eq!(io.code, "internal");
    }

    #[test]
    fn agent_prompts_are_checked_raw_and_escaped_before_the_bridge() {
        assert!(validate_agent_prompt("fix the failing test").is_ok());
        // Landing exactly on each cap is allowed.
        assert!(validate_agent_prompt(&"x".repeat(cli::MAX_AGENT_PROMPT_BYTES)).is_ok());
        assert!(validate_agent_prompt(&"\"".repeat(cli::MAX_AGENT_PROMPT_ESCAPED_BYTES / 2)).is_ok());

        let raw = "x".repeat(cli::MAX_AGENT_PROMPT_BYTES + 1);
        let error = validate_agent_prompt(&raw).expect_err("an oversized prompt is refused");
        assert_eq!(error.code, "validation");
        assert!(error.message.contains("49153"), "{}", error.message);

        // Quotes fit the raw cap but double once escaped: the bridge's request
        // line would carry 49154 bytes, so this must be a local validation
        // error, not a failed request.
        let quotes = "\"".repeat(cli::MAX_AGENT_PROMPT_ESCAPED_BYTES / 2 + 1);
        assert!(quotes.len() < cli::MAX_AGENT_PROMPT_BYTES);
        let error = validate_agent_prompt(&quotes).expect_err("an over-escaped prompt is refused");
        assert_eq!(error.code, "validation");
        assert!(error.message.contains("49154"), "{}", error.message);
        assert!(
            !error.message.contains("\""),
            "the message carries sizes, never prompt text: {}",
            error.message
        );
    }

    #[test]
    fn exec_errors_map_to_their_contract_codes() {
        let timeout = exec_error(format!(
            "{}: command timed out after 30000 ms",
            commands::EXEC_TIMEOUT_CODE
        ));
        assert_eq!(timeout.code, "ETIMEDOUT");
        assert!(!timeout
            .message
            .contains(&format!("{}:", commands::EXEC_TIMEOUT_CODE)));
        assert_eq!(timeout.message, "command timed out after 30000 ms");

        assert_eq!(
            exec_error("Command must not be empty".into()).code,
            "validation"
        );
        assert_eq!(
            exec_error("SSH connection not found".into()).code,
            "not_found"
        );
        assert_eq!(
            exec_error("Could not open SSH channel: connection lost".into()).code,
            "exec"
        );
    }

    #[test]
    fn runtime_errors_map_to_their_contract_codes() {
        // The model list and both probes share one mapping: contract codes keep
        // their meaning and the fixed backend message passes through untouched.
        for (protocol_code, contract_code) in [
            (protocol::CODE_VALIDATION, "validation"),
            (protocol::CODE_NOT_FOUND, "not_found"),
            (protocol::CODE_AUTHENTICATION, "authentication"),
            (protocol::CODE_TIMEOUT, "ETIMEDOUT"),
            (protocol::CODE_INTERNAL, "internal"),
            (crate::agent::policy::CODE_POLICY_DENIED, "agent"),
            (crate::agent::policy::CODE_POLICY_ERROR, "agent"),
            (protocol::CODE_NOT_READY, "agent"),
            (protocol::CODE_AGENT_NOT_INSTALLED, "agent"),
            (protocol::CODE_AGENT_NOT_LOGGED_IN, "agent"),
        ] {
            let model = model_error(runtime_models::ModelError {
                code: protocol_code,
                message: "fixed message".into(),
            });
            assert_eq!(model.code, contract_code, "model {protocol_code}");
            assert_eq!(model.message, "fixed message");
            let probe = probe_error(crate::agent::CheckedError {
                code: protocol_code,
                message: "fixed message".into(),
            });
            assert_eq!(probe.code, contract_code, "probe {protocol_code}");
            assert_eq!(probe.message, "fixed message");
        }
        // Every mapped code is one the contract's `error.codes` names.
        let contract = crate::contract::contract_info().expect("embedded contract must parse");
        for protocol_code in [
            protocol::CODE_VALIDATION,
            protocol::CODE_NOT_FOUND,
            protocol::CODE_AUTHENTICATION,
            protocol::CODE_TIMEOUT,
            protocol::CODE_INTERNAL,
            crate::agent::policy::CODE_POLICY_DENIED,
            protocol::CODE_AGENT_NOT_INSTALLED,
        ] {
            let code = runtime_error_code(protocol_code);
            assert!(
                contract.error_codes.iter().any(|entry| entry == code),
                "{protocol_code} maps to `{code}`, which the contract does not name"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Transfer station commands
// ---------------------------------------------------------------------------

fn transfer_manager(
    state: &std::sync::Arc<AppState>,
) -> Result<std::sync::Arc<crate::transfer::TransferManager>, AppError> {
    state
        .transfer
        .lock()
        .map_err(|_| AppError::new("internal", "Transfer station lock poisoned"))?
        .clone()
        .ok_or_else(|| AppError::new("internal", "Transfer station is not initialized"))
}

async fn run_transfer_blocking<T, F>(operation: F) -> Result<T, AppError>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| AppError::new("internal", format!("Transfer task failed: {error}")))?
        .map_err(transfer_error)
}

fn transfer_error(message: String) -> AppError {
    if let Some((code, detail)) = commands::split_coded_error(&message) {
        match code {
            "EQUOTA" | "EBUSY" | "EEXIST" | "ECONFLICT" | "EACCES" | "ENOENT" | "EINVAL"
            | "ETOOLARGE" | "EISDIR" | "ESIZE" | "EIO" | "cancelled" | "interrupted" | "sftp"
            | "localfs" | "not_found" | "validation" => {
                return AppError::new(code, detail.to_string());
            }
            _ => {}
        }
    }
    if message.contains("SSH connection not found") {
        AppError::new("not_found", message)
    } else {
        AppError::new("internal", message)
    }
}

#[tauri::command]
pub fn transfer_snapshot(
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<crate::transfer::TransferSnapshot, AppError> {
    transfer_manager(state.inner()).map(|manager| manager.snapshot())
}

#[tauri::command]
pub fn transfer_subscribe(
    state: State<'_, std::sync::Arc<AppState>>,
    channel: Channel<crate::transfer::TransferEvent>,
) -> Result<(), AppError> {
    transfer_manager(state.inner())?.subscribe(channel);
    Ok(())
}

#[tauri::command]
pub fn transfer_settings_get(
    state: State<'_, std::sync::Arc<AppState>>,
) -> Result<crate::transfer::TransferSettings, AppError> {
    transfer_manager(state.inner()).map(|manager| manager.settings())
}

#[tauri::command]
pub async fn transfer_settings_set(
    state: State<'_, std::sync::Arc<AppState>>,
    station_dir: Option<String>,
    quota_bytes: Option<u64>,
) -> Result<crate::transfer::TransferSettings, AppError> {
    let manager = transfer_manager(state.inner())?;
    run_transfer_blocking(move || manager.set_settings(station_dir, quota_bytes)).await
}

#[tauri::command]
pub async fn transfer_add_remote(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    paths: Vec<String>,
) -> Result<crate::transfer::AddResult, AppError> {
    transfer_manager(state.inner())?
        .add_remote(connection_id, paths)
        .await
        .map_err(transfer_error)
}

#[tauri::command]
pub async fn transfer_add_local_native(
    state: State<'_, std::sync::Arc<AppState>>,
    paths: Vec<String>,
) -> Result<crate::transfer::AddResult, AppError> {
    transfer_manager(state.inner())?
        .add_local_native(paths)
        .map_err(transfer_error)
}

#[tauri::command]
pub async fn transfer_add_local_virtual(
    state: State<'_, std::sync::Arc<AppState>>,
    paths: Vec<String>,
) -> Result<crate::transfer::AddResult, AppError> {
    transfer_manager(state.inner())?
        .add_local_virtual(paths)
        .map_err(transfer_error)
}

#[tauri::command]
pub fn transfer_stage_local_begin(
    state: State<'_, std::sync::Arc<AppState>>,
    name: String,
    size: u64,
) -> Result<crate::transfer::StagingBegin, AppError> {
    transfer_manager(state.inner())?
        .stage_begin(&name, size)
        .map_err(transfer_error)
}

#[tauri::command]
pub async fn transfer_stage_local_chunk(
    state: State<'_, std::sync::Arc<AppState>>,
    staging_id: String,
    base64: String,
) -> Result<crate::transfer::StagingChunk, AppError> {
    let manager = transfer_manager(state.inner())?;
    run_transfer_blocking(move || manager.stage_chunk(&staging_id, &base64)).await
}

#[tauri::command]
pub async fn transfer_stage_local_finish(
    state: State<'_, std::sync::Arc<AppState>>,
    staging_id: String,
) -> Result<crate::transfer::TransferEntry, AppError> {
    let manager = transfer_manager(state.inner())?;
    run_transfer_blocking(move || manager.stage_finish(&staging_id)).await
}

#[tauri::command]
pub async fn transfer_stage_local_abort(
    state: State<'_, std::sync::Arc<AppState>>,
    staging_id: String,
) -> Result<crate::transfer::StagingAbort, AppError> {
    let manager = transfer_manager(state.inner())?;
    run_transfer_blocking(move || Result::<_, String>::Ok(manager.stage_abort(&staging_id))).await
}

#[tauri::command]
pub async fn transfer_plan_send(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    target_dir: String,
    entry_ids: Vec<String>,
) -> Result<crate::transfer::SendPlan, AppError> {
    transfer_manager(state.inner())?
        .plan_send(connection_id, target_dir, entry_ids)
        .await
        .map_err(transfer_error)
}

#[tauri::command]
pub async fn transfer_execute_send(
    state: State<'_, std::sync::Arc<AppState>>,
    plan_id: String,
    decisions: Vec<crate::transfer::SendDecision>,
) -> Result<crate::transfer::BatchStarted, AppError> {
    transfer_manager(state.inner())?
        .execute_send(&plan_id, decisions)
        .map_err(transfer_error)
}

#[tauri::command]
pub fn transfer_cancel_job(
    state: State<'_, std::sync::Arc<AppState>>,
    job_id: String,
) -> Result<bool, AppError> {
    transfer_manager(state.inner()).map(|manager| manager.cancel_job(&job_id))
}

#[tauri::command]
pub fn transfer_cancel_batch(
    state: State<'_, std::sync::Arc<AppState>>,
    batch_id: String,
) -> Result<usize, AppError> {
    transfer_manager(state.inner()).map(|manager| manager.cancel_batch(&batch_id))
}

#[tauri::command]
pub async fn transfer_retry_fetch(
    state: State<'_, std::sync::Arc<AppState>>,
    entry_id: String,
) -> Result<crate::transfer::JobView, AppError> {
    transfer_manager(state.inner())?
        .retry_fetch(&entry_id)
        .await
        .map_err(transfer_error)
}

#[tauri::command]
pub async fn transfer_remove_entry(
    state: State<'_, std::sync::Arc<AppState>>,
    entry_id: String,
) -> Result<bool, AppError> {
    let manager = transfer_manager(state.inner())?;
    run_transfer_blocking(move || manager.remove_entry(&entry_id)).await
}

#[tauri::command]
pub async fn transfer_clear(
    state: State<'_, std::sync::Arc<AppState>>,
    cancel_running: bool,
) -> Result<u64, AppError> {
    transfer_manager(state.inner())?
        .clear(cancel_running)
        .await
        .map_err(transfer_error)
}
