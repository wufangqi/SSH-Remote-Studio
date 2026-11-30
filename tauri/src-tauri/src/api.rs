use tauri::State;

use crate::commands::{self, AppState, SftpContent, SftpEntry, TunnelStarted};
use crate::contract::{
    app_info as build_app_info, contract_info as build_contract_info, AppError, AppInfo,
    ContractInfo,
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
    state: State<'_, AppState>,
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
pub async fn ssh_disconnect(
    state: State<'_, AppState>,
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
    state: State<'_, AppState>,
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
pub async fn sftp_read(
    state: State<'_, AppState>,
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
    state: State<'_, AppState>,
    connection_id: String,
    path: String,
    base64: String,
) -> Result<(), AppError> {
    commands::sftp_write(state.inner(), connection_id, path, base64)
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
pub async fn tunnel_start(
    state: State<'_, AppState>,
    connection_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<TunnelStarted, AppError> {
    commands::tunnel_start(
        state.inner(),
        connection_id,
        local_port,
        remote_host,
        remote_port,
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
pub async fn tunnel_stop(state: State<'_, AppState>, tunnel_id: String) -> Result<(), AppError> {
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
