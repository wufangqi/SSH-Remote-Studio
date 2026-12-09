use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

pub const CONTRACT_JSON: &str = include_str!("../../contracts/app-contract.json");
pub const PRODUCT_NAME: &str = "SSH Remote Studio";
pub const IDENTIFIER: &str = "com.sshremotestudio.tauri";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_details(
        code: impl Into<String>,
        message: impl Into<String>,
        details: Value,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: Some(details),
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

impl From<String> for AppError {
    fn from(message: String) -> Self {
        Self::new("internal", message)
    }
}

/// Features the current target can actually provide. The renderer hides or
/// disables entries instead of offering controls that would fail at runtime.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub agent: bool,
    pub local_terminal: bool,
    pub auto_start: bool,
    pub mini_pin: bool,
    pub native_file_picker: bool,
    pub clipboard_bridge: bool,
    /// Compact mini-monitor mode. The renderer hides its entries when the
    /// platform cannot resize the window (the OHOS backend's set_size is a
    /// no-op, so the layout would change without the window following).
    pub mini: bool,
}

impl PlatformCapabilities {
    pub fn current() -> Self {
        // HarmonyOS is `target_os = "linux"` with `target_env = "ohos"`, so it
        // must be checked before any Unix/Linux capability assumption.
        let ohos = cfg!(target_env = "ohos");
        Self {
            agent: !ohos,
            // The HarmonyOS backend needs the socketpair shell bridge before
            // the local PTY view can be enabled.
            local_terminal: !ohos,
            auto_start: !ohos,
            // Always-on-top is not wired through the OpenHarmony window backend
            // yet; the pin control stays hidden until the device spike proves it.
            mini_pin: !ohos,
            native_file_picker: !ohos,
            // ArkWeb's Clipboard API is degraded; the native pasteboard bridge
            // lands with the HarmonyOS shell.
            clipboard_bridge: false,
            // tao's OHOS `set_inner_size` is a no-op, so the compact monitor
            // would resize the layout but not the window.
            mini: !ohos,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub product_name: &'static str,
    pub identifier: &'static str,
    pub version: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
    pub capabilities: PlatformCapabilities,
}

pub fn app_info() -> AppInfo {
    AppInfo {
        product_name: PRODUCT_NAME,
        identifier: IDENTIFIER,
        version: env!("CARGO_PKG_VERSION"),
        platform: if cfg!(target_env = "ohos") {
            "ohos"
        } else {
            std::env::consts::OS
        },
        arch: std::env::consts::ARCH,
        capabilities: PlatformCapabilities::current(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractInfo {
    pub schema_version: u32,
    pub app: ContractApp,
    pub commands: Vec<String>,
    pub events: Vec<ContractEvent>,
    pub error_codes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractApp {
    pub product_name: String,
    pub identifier: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractEvent {
    pub name: String,
    pub status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContractDocument {
    schema_version: u32,
    app: ContractApp,
    commands: Vec<ContractCommand>,
    events: Vec<ContractEvent>,
    error: ContractError,
}

#[derive(Debug, Deserialize)]
struct ContractCommand {
    name: String,
}

#[derive(Debug, Deserialize)]
struct ContractError {
    codes: Vec<String>,
}

pub fn contract_info() -> Result<ContractInfo, AppError> {
    let document: ContractDocument = serde_json::from_str(CONTRACT_JSON).map_err(|error| {
        AppError::new("internal", format!("Invalid embedded contract: {error}"))
    })?;
    Ok(ContractInfo {
        schema_version: document.schema_version,
        app: document.app,
        commands: document
            .commands
            .into_iter()
            .map(|command| command.name)
            .collect(),
        events: document.events,
        error_codes: document.error.codes,
    })
}

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent<T> {
    pub name: String,
    pub connection_id: Option<String>,
    pub generation: u64,
    pub occurred_at: String,
    pub payload: T,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_contract_matches_registered_baseline_commands() {
        let info = contract_info().expect("embedded contract must parse");
        assert_eq!(info.schema_version, 1);
        assert_eq!(info.app.product_name, PRODUCT_NAME);
        assert_eq!(info.app.identifier, IDENTIFIER);
        assert_eq!(
            info.commands,
            vec![
                "app_info",
                "contract_info",
                "window_state",
                "window_set_mini",
                "window_minimize",
                "window_toggle_maximize",
                "window_close",
                "ssh_connect",
                "session_connect",
                "session_status",
                "connections_list",
                "connection_save",
                "connection_delete",
                "connection_set_restore_forwards",
                "forwards_list",
                "forwards_save",
                "forward_start",
                "settings_get",
                "settings_set",
                "ssh_config_preview",
                "ssh_config_import",
                "ssh_disconnect",
                "exec",
                "terminal_open",
                "local_terminal_open",
                "terminal_write",
                "terminal_resize",
                "terminal_close",
                "terminal_close_all",
                "sftp_list",
                "sftp_realpath",
                "sftp_stat",
                "sftp_read",
                "sftp_write",
                "sftp_mkdir",
                "sftp_rename",
                "sftp_remove",
                "local_fs_home",
                "local_fs_list",
                "local_fs_stat",
                "local_fs_realpath",
                "local_fs_read",
                "local_fs_write",
                "local_fs_mkdir",
                "local_fs_rename",
                "local_fs_remove",
                "local_fs_upload_begin",
                "local_fs_upload_chunk",
                "local_fs_upload_finish",
                "local_fs_upload_abort",
                "local_fs_download",
                "sftp_upload_begin",
                "sftp_upload_chunk",
                "sftp_upload_finish",
                "sftp_upload_abort",
                "local_download_dir",
                "sftp_download",
                "transfer_snapshot",
                "transfer_subscribe",
                "transfer_settings_get",
                "transfer_settings_set",
                "transfer_add_remote",
                "transfer_add_local_native",
                "transfer_add_local_virtual",
                "transfer_stage_local_begin",
                "transfer_stage_local_chunk",
                "transfer_stage_local_finish",
                "transfer_stage_local_abort",
                "transfer_plan_send",
                "transfer_execute_send",
                "transfer_cancel_job",
                "transfer_cancel_batch",
                "transfer_retry_fetch",
                "transfer_remove_entry",
                "transfer_clear",
                "tunnel_start",
                "tunnel_stop",
                "credential_set",
                "credential_delete",
                "credential_exists",
                "approvals_list",
                "approvals_decide",
                "agent_start",
                "agent_service_status",
                "agent_service_start",
                "agent_service_stop",
                "agent_tasks_list",
                "agent_task_log",
                "agent_task_cancel",
            ]
        );
        assert!(info.events.iter().all(|event| event.status == "reserved"));
        assert!(info.error_codes.contains(&"authentication".to_owned()));
        // Remote exec carries its own failure code and a timeout code.
        assert!(info.error_codes.contains(&"exec".to_owned()));
        assert!(info.error_codes.contains(&"terminal".to_owned()));
        assert!(info.error_codes.contains(&"ETIMEDOUT".to_owned()));
        // B2 SFTP write-side failures keep distinct codes so the renderer can
        // localize them instead of showing a generic transport error.
        for code in [
            "EEXIST",
            "ENOTEMPTY",
            "EISDIR",
            "ETOOLARGE",
            "ETREELIMIT",
            "EACCES",
            "ENOENT",
            "EINVAL",
            "EQUOTA",
            "EBUSY",
            "interrupted",
        ] {
            assert!(info.error_codes.contains(&code.to_owned()), "{code}");
        }
        // M1b-5b: bridge call failures (unreachable endpoint, precheck refusal,
        // policy denial) reach the renderer under their own code.
        assert!(info.error_codes.contains(&"agent".to_owned()));
    }

    #[test]
    fn structured_errors_keep_code_message_and_details() {
        let error = AppError::with_details(
            "validation",
            "File exceeds limit",
            serde_json::json!({ "size": 9, "maxBytes": 8 }),
        );
        let value = serde_json::to_value(error).expect("error must serialize");
        assert_eq!(value["code"], "validation");
        assert_eq!(value["message"], "File exceeds limit");
        assert_eq!(value["details"]["size"], 9);
        assert_eq!(value["details"]["maxBytes"], 8);
    }

    #[test]
    fn event_envelope_uses_contract_field_names() {
        let event = AppEvent {
            name: "session:state".into(),
            connection_id: Some("conn-1".into()),
            generation: 3,
            occurred_at: "2026-11-30T00:00:00Z".into(),
            payload: serde_json::json!({ "status": "connected" }),
        };
        let value = serde_json::to_value(event).expect("event must serialize");
        assert_eq!(value["name"], "session:state");
        assert_eq!(value["connectionId"], "conn-1");
        assert_eq!(value["generation"], 3);
        assert_eq!(value["occurredAt"], "2026-11-30T00:00:00Z");
    }
}
