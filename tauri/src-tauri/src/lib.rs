mod api;
pub mod agent;
mod approvals;
pub mod commands;
mod contract;
mod credential_store;
mod hostkeys;
mod local_fs;
mod local_terminal;
mod model;
pub mod secrets;
mod sshconfig;
mod store;
mod system;
pub mod terminal;
pub mod transfer;
pub use model::ConnectRequest;

#[cfg(feature = "smoke-bin")]
pub use hostkeys::{
    smoke_delete as smoke_delete_hostkey, smoke_exists as smoke_hostkey_exists,
    smoke_overwrite as smoke_overwrite_hostkey,
};
#[cfg(feature = "smoke-bin")]
pub use model::{
    ConnectionInput, ForwardDefinition, ForwardView, JumpConnect, JumpHost, JumpHostInput,
};

/// Smoke-only: attach a temporary configuration store so flows that persist
/// connection/forward definitions (save conflict, auto bind port) can run
/// against the same code paths the app uses.
#[cfg(feature = "smoke-bin")]
pub fn smoke_configure_store(
    state: &commands::AppState,
    dir: impl AsRef<std::path::Path>,
) -> Result<(), String> {
    let store = std::sync::Arc::new(store::Store::new(dir)?);
    *state
        .store
        .lock()
        .map_err(|_| "Store lock poisoned".to_string())? = Some(store);
    Ok(())
}

/// Smoke-only: initialize the transfer station against an explicit temporary
/// directory and attach it to the given state.
#[cfg(feature = "smoke-bin")]
pub fn smoke_configure_transfer(
    state: &std::sync::Arc<commands::AppState>,
    app_data: impl AsRef<std::path::Path>,
    station: impl AsRef<std::path::Path>,
    quota_bytes: u64,
) -> Result<std::sync::Arc<transfer::TransferManager>, String> {
    let manager = transfer::TransferManager::new(app_data.as_ref())?;
    manager.set_settings(
        Some(station.as_ref().to_string_lossy().into_owned()),
        Some(quota_bytes),
    )?;
    manager.attach_state(std::sync::Arc::downgrade(state));
    *state
        .transfer
        .lock()
        .map_err(|_| "Transfer lock poisoned".to_string())? = Some(manager.clone());
    Ok(manager)
}

/// Smoke-only: read the connect request the restart path would build for a
/// saved profile, so Persisted ProxyJump credentials can be asserted without
/// reconnecting (and without exporting the store).
#[cfg(feature = "smoke-bin")]
pub fn smoke_connect_request(
    state: &commands::AppState,
    id: &str,
) -> Result<ConnectRequest, String> {
    let store = state
        .store
        .lock()
        .map_err(|_| "Store lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "Configuration store is not initialized".to_string())?;
    store.connect_request(id)
}

/// HarmonyOS exposes the app sandbox through the Ability context, not through
/// the desktop XDG/`app_data_dir` resolution (which resolves to a path the HAP
/// cannot write). `base_path` is ArkTS `context.filesDir`.
///
/// This must run at the very start of `run()`: `Builder::build()` takes the
/// global Ability context before `setup`, so the context is gone by then.
#[cfg(target_env = "ohos")]
fn ohos_files_dir() -> Option<std::path::PathBuf> {
    let app = tauri::ohos::APP.lock().ok()?;
    let app = app.as_ref()?;
    app.base_path()
        .filter(|path| !path.is_empty())
        .map(std::path::PathBuf::from)
}

fn default_data_dir(
    app: &tauri::App,
    ohos_files: Option<std::path::PathBuf>,
) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    #[cfg(target_env = "ohos")]
    if let Some(files_dir) = ohos_files {
        return Ok(files_dir.join("startup-data"));
    }
    #[cfg(not(target_env = "ohos"))]
    let _ = ohos_files;
    app.path()
        .app_data_dir()
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_env = "ohos")]
    let ohos_files = ohos_files_dir();
    #[cfg(not(target_env = "ohos"))]
    let ohos_files = None;
    tauri::Builder::default()
        .setup(move |app| {
            use tauri::Manager;
            let data_dir = default_data_dir(app, ohos_files.clone())
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            // `SRS_DATA_DIR` is an explicit override for tests and power users;
            // without it the resolved app data directory is used unchanged.
            let data_dir = agent::apply_data_dir_override(data_dir);
            // Helpers that resolve the data root without an AppHandle (download
            // directory, sidecar discovery) read this variable. HarmonyOS has
            // no HOME, so publish the sandbox root without clobbering an
            // explicit override.
            #[cfg(target_env = "ohos")]
            if std::env::var_os("SRS_DATA_DIR").is_none() {
                std::env::set_var("SRS_DATA_DIR", &data_dir);
            }
            let store = std::sync::Arc::new(
                store::Store::new(&data_dir)
                    .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?,
            );
            let state = std::sync::Arc::new(commands::AppState::default());
            let transfer = transfer::TransferManager::new(&data_dir)
                .map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))?;
            transfer.attach_state(std::sync::Arc::downgrade(&state));
            *state
                .transfer
                .lock()
                .map_err(|_| {
                    std::io::Error::new(std::io::ErrorKind::Other, "Transfer lock poisoned")
                })? = Some(transfer);
            let mini_pinned = store
                .get_setting("miniPinned", serde_json::Value::Bool(true))?
                .as_bool()
                .unwrap_or(true);
            // Settings → Agent service can keep the bridge off at launch; the
            // user can still start it from that panel (or with `srsd`). Read
            // before the store moves into AppState. The agent capability is not
            // adapted on HarmonyOS, so nothing is read or started there.
            #[cfg(not(target_env = "ohos"))]
            let auto_start = store
                .get_setting("agentAutoStart", serde_json::Value::Bool(true))?
                .as_bool()
                .unwrap_or(true);
            state
                .mini_pinned
                .store(mini_pinned, std::sync::atomic::Ordering::Release);
            state
                .store
                .lock()
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::Other, "Store lock poisoned"))?
                .replace(store);
            app.manage(state.clone());
            // Local agent bridge: loopback-only, token authenticated. The app
            // adopts or starts the headless `srsd` so tasks outlive the UI, and
            // only serves the bridge itself when that is not possible. A
            // failure (a blocked port, a broken sidecar) must not keep the UI
            // from starting, so it is logged and the app continues without it.
            //
            // The bundled `srsd` is spawned in release builds; a debug build
            // (`cargo run`, `tauri dev`) only with `SRSD_SPAWN_IN_DEV=1`, so a
            // `target/debug/srsd` left by an earlier build is not adopted and
            // does not keep serving the real data directory.
            #[cfg(not(target_env = "ohos"))]
            {
                if auto_start {
                    let spawn = agent::host::spawn_allowed_in_this_build();
                    let _launch = agent::host::start_with_spawn(state.clone(), &data_dir, spawn);
                } else {
                    // Still adopt a bridge left running by an earlier session so
                    // the status panel and the stop action see the truth.
                    agent::host::adopt_existing(&data_dir);
                }
            }
            tauri::async_runtime::spawn(async move { commands::restore_sessions(state).await });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api::app_info,
            api::contract_info,
            api::window_state,
            api::window_set_mini,
            api::window_minimize,
            api::window_toggle_maximize,
            api::window_close,
            api::ssh_connect,
            api::session_connect,
            api::session_status,
            api::connections_list,
            api::connection_save,
            api::connection_delete,
            api::connection_set_restore_forwards,
            api::forwards_list,
            api::forwards_save,
            api::forward_start,
            api::settings_get,
            api::settings_set,
            api::ssh_config_preview,
            api::ssh_config_import,
            api::ssh_disconnect,
            api::exec,
            api::terminal_open,
            api::local_terminal_open,
            api::transfer_snapshot,
            api::transfer_subscribe,
            api::transfer_settings_get,
            api::transfer_settings_set,
            api::transfer_add_remote,
            api::transfer_add_local_native,
            api::transfer_add_local_virtual,
            api::transfer_stage_local_begin,
            api::transfer_stage_local_chunk,
            api::transfer_stage_local_finish,
            api::transfer_stage_local_abort,
            api::transfer_plan_send,
            api::transfer_execute_send,
            api::transfer_cancel_job,
            api::transfer_cancel_batch,
            api::transfer_retry_fetch,
            api::transfer_remove_entry,
            api::transfer_clear,
            api::terminal_write,
            api::terminal_resize,
            api::terminal_close,
            api::terminal_close_all,
            api::sftp_list,
            api::sftp_realpath,
            api::sftp_stat,
            api::sftp_read,
            api::sftp_write,
            api::sftp_mkdir,
            api::sftp_rename,
            api::sftp_remove,
            api::local_fs_home,
            api::local_fs_list,
            api::local_fs_stat,
            api::local_fs_realpath,
            api::local_fs_read,
            api::local_fs_write,
            api::local_fs_mkdir,
            api::local_fs_rename,
            api::local_fs_remove,
            api::local_fs_upload_begin,
            api::local_fs_upload_chunk,
            api::local_fs_upload_finish,
            api::local_fs_upload_abort,
            api::local_fs_download,
            api::sftp_upload_begin,
            api::sftp_upload_chunk,
            api::sftp_upload_finish,
            api::sftp_upload_abort,
            api::local_download_dir,
            api::sftp_download,
            api::tunnel_start,
            api::tunnel_stop,
            api::credential_set,
            api::credential_delete,
            api::credential_exists,
            api::approvals_list,
            api::approvals_decide,
            api::agent_start,
            api::agent_service_status,
            api::agent_service_start,
            api::agent_service_stop,
            api::agent_tasks_list,
            api::agent_task_log,
            api::agent_task_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build SSH Remote Studio")
        .run(|app_handle, event| {
            // Local shells are not tied to an SSH session, so nothing else
            // tears them down. App exit and closing the main window must reap
            // them or PowerShell/$SHELL children survive the UI.
            let teardown = matches!(event, tauri::RunEvent::Exit)
                || matches!(
                    &event,
                    tauri::RunEvent::WindowEvent {
                        label,
                        event: tauri::WindowEvent::Destroyed,
                        ..
                    } if label == "main"
                );
            if !teardown {
                return;
            }
            use tauri::Manager;
            // Remove the agent descriptor first so a CLI started while the app is
            // shutting down reports "not running" instead of dialing a dying
            // listener. A bridge hosted by `srsd` is not ours: it keeps serving
            // (and keeps its descriptor/token) after the app exits. HarmonyOS
            // never starts the agent, so there is nothing to shut down there.
            #[cfg(not(target_env = "ohos"))]
            agent::host::shutdown();
            if let Some(state) = app_handle.try_state::<std::sync::Arc<commands::AppState>>() {
                local_terminal::local_terminal_close_all_blocking(state.inner());
                local_fs::local_fs_cleanup_uploads(state.inner());
                if let Ok(transfer) = state.transfer.lock() {
                    if let Some(manager) = transfer.as_ref() {
                        manager.shutdown_blocking();
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn csp_is_minimal_and_allows_tauri_ipc() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = config["app"]["security"]["csp"]
            .as_str()
            .expect("CSP must be configured");
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("script-src 'self'"));
        assert!(csp.contains("style-src 'self'"));
        // xterm.js injects its theme/measurement style elements at runtime, so
        // only style *elements* may carry the inline allowance. Script stays
        // strict and style attributes get no allowance.
        assert!(csp.contains("style-src-elem 'self' 'unsafe-inline'"));
        assert!(csp.contains("style-src-attr 'self'"));
        assert!(csp.contains("connect-src 'self' ipc: http://ipc.localhost"));
        assert!(csp.contains("object-src 'none'"));
        let without_style_elements =
            csp.replace("style-src-elem 'self' 'unsafe-inline'", "");
        assert!(!without_style_elements.contains("unsafe-inline"));
        assert!(!csp.contains("unsafe-eval"));

        let html = include_str!("../../src/index.html");
        assert!(
            !html.contains("style="),
            "inline styles would require unsafe-inline"
        );
        assert!(
            !html.contains("<script>"),
            "inline scripts would violate script-src"
        );
    }
}
