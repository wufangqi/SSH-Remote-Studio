use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::commands::{self, AppState, SftpContent, SftpEntry, SftpMetadata, TunnelStarted};
use crate::contract::{
    app_info as build_app_info, contract_info as build_contract_info, AppError, AppInfo,
    ContractInfo,
};
use crate::model::{
    ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition, ForwardView,
    SessionStatus, SshConfigPreview,
};

fn ssh_error(message: String) -> AppError {
    let code = if message.contains("host key") || message.contains("Host key") {
        "host_key"
    } else if message.contains("authentication") || message.contains("Authentication") {
        "authentication"
    } else if message.contains("must not be empty")
        || message.contains("must be between")
        || message.contains("is required")
    {
        "validation"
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
    commands::session_connect(state.inner(), request)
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

#[tauri::command]
pub async fn forwards_list(
    state: State<'_, std::sync::Arc<AppState>>,
    id: String,
) -> Result<Vec<ForwardView>, AppError> {
    commands::forwards_list(state.inner(), id)
        .await
        .map_err(ssh_error)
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
        .map_err(|message| {
            if message.contains("not found") {
                AppError::new("not_found", message)
            } else {
                AppError::new("sftp", message)
            }
        })
}

#[tauri::command]
pub async fn sftp_realpath(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
) -> Result<String, AppError> {
    commands::sftp_realpath(state.inner(), connection_id, path)
        .await
        .map_err(sftp_error)
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
) -> Result<SftpMetadata, AppError> {
    commands::sftp_stat(state.inner(), connection_id, path)
        .await
        .map_err(sftp_error)
}

fn sftp_error(message: String) -> AppError {
    if message.contains("not found") {
        AppError::new("not_found", message)
    } else if let Some(detail) = message.strip_prefix("ECONFLICT: ") {
        // The renderer matches code ECONFLICT to offer an explicit overwrite.
        AppError::new(commands::CONFLICT_ERROR_CODE, detail.to_string())
    } else {
        AppError::new("sftp", message)
    }
}

#[tauri::command]
pub async fn sftp_read(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<SftpContent, AppError> {
    commands::sftp_read(state.inner(), connection_id, path, max_bytes)
        .await
        .map_err(|message| {
            if message.contains("not found") {
                AppError::new("not_found", message)
            } else {
                AppError::new("sftp", message)
            }
        })
}

#[tauri::command]
pub async fn sftp_write(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
    path: String,
    base64: String,
    expected_mtime: Option<u64>,
) -> Result<SftpMetadata, AppError> {
    commands::sftp_write(state.inner(), connection_id, path, base64, expected_mtime)
        .await
        .map_err(sftp_error)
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn sftp_errors_keep_their_distinct_codes() {
        assert_eq!(
            sftp_error("SSH connection not found".into()).code,
            "not_found"
        );
        assert_eq!(sftp_error("SFTP open failed: denied".into()).code, "sftp");
        assert_eq!(
            ssh_error("SSH authentication was rejected".into()).code,
            "authentication"
        );
        assert_eq!(ssh_error("SSH host key mismatch".into()).code, "host_key");
    }
}
