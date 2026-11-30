mod api;
pub mod commands;
mod contract;
mod credential_store;
mod hostkeys;
pub mod secrets;

#[cfg(feature = "smoke-bin")]
pub use hostkeys::{
    smoke_delete as smoke_delete_hostkey, smoke_exists as smoke_hostkey_exists,
    smoke_overwrite as smoke_overwrite_hostkey,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(commands::AppState::default())
        .invoke_handler(tauri::generate_handler![
            api::app_info,
            api::contract_info,
            api::ssh_connect,
            api::ssh_disconnect,
            api::sftp_list,
            api::sftp_read,
            api::sftp_write,
            api::tunnel_start,
            api::tunnel_stop,
            api::credential_set,
            api::credential_delete,
            api::credential_exists,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run SSH Remote Studio");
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
        assert!(csp.contains("connect-src 'self' ipc: http://ipc.localhost"));
        assert!(csp.contains("object-src 'none'"));
        assert!(!csp.contains("unsafe-inline"));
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
