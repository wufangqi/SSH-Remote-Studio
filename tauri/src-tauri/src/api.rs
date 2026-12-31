use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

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
    commands::session_status_with_reconnect(state.inner().clone())
        .await
        .map_err(ssh_error)
}

#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, std::sync::Arc<AppState>>,
    connection_id: String,
) -> Result<(), AppError> {
    commands::ssh_disconnect_user(state.inner(), connection_id)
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
pub fn hostkey_reset(host: String, port: u16) -> Result<bool, AppError> {
    commands::hostkey_reset(host, port).map_err(ssh_error)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSaveProviderInput {
    pub id: String,
    pub display_name: String,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiDiagnoseRequest {
    pub request_id: String,
    pub provider_id: String,
    #[serde(default)]
    pub host_id: Option<String>,
    pub question: String,
    #[serde(default)]
    pub terminal_excerpt: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub file_content: Option<String>,
    #[serde(default)]
    pub forwards_summary: Option<String>,
    #[serde(default)]
    pub history: Vec<crate::ai::provider::ChatMessage>,
    #[serde(default = "default_ai_redact")]
    pub redact: bool,
}

fn default_ai_redact() -> bool {
    true
}

fn parse_ai_providers_value(
    raw: serde_json::Value,
) -> Result<Vec<crate::ai::AiProviderConfig>, AppError> {
    if raw.is_null() || raw.is_object() && raw.as_object().is_some_and(|m| m.is_empty()) {
        return Ok(Vec::new());
    }
    if raw.as_array().is_some_and(|list| list.is_empty()) {
        return Ok(Vec::new());
    }
    serde_json::from_value(raw)
        .map_err(|e| AppError::new("ai_config", format!("AI provider settings are invalid: {e}")))
}

fn load_ai_providers(state: &AppState) -> Result<Vec<crate::ai::AiProviderConfig>, AppError> {
    let raw = commands::settings_get(state, "ai.providers".to_string(), serde_json::json!([]))
        .map_err(|msg| AppError::new("ai_config", format!("Failed to read AI provider settings: {msg}")))?;
    parse_ai_providers_value(raw)
}

fn policy_from_map_value(
    raw: Result<serde_json::Value, String>,
    id: &str,
) -> crate::ai::HostAiPolicy {
    use crate::ai::HostAiPolicy;
    let value = match raw {
        Ok(v) => v,
        Err(_) => return HostAiPolicy::Disabled,
    };
    if value.is_null() {
        return HostAiPolicy::AllowCloud;
    }
    let Some(map) = value.as_object() else {
        return HostAiPolicy::Disabled;
    };
    match map.get(id) {
        None | Some(serde_json::Value::Null) => HostAiPolicy::AllowCloud,
        Some(entry) => serde_json::from_value::<HostAiPolicy>(entry.clone())
            .unwrap_or(HostAiPolicy::Disabled),
    }
}

fn load_host_ai_policy(state: &AppState, host_id: Option<&str>) -> crate::ai::HostAiPolicy {
    let Some(id) = host_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return crate::ai::HostAiPolicy::AllowCloud;
    };
    policy_from_map_value(
        commands::settings_get(state, "ai.hostPolicies".to_string(), serde_json::json!({})),
        id,
    )
}

#[tauri::command]
pub fn ai_save_provider(
    state: State<'_, std::sync::Arc<AppState>>,
    input: AiSaveProviderInput,
) -> Result<crate::ai::AiProviderConfig, AppError> {
    let id = input.id.trim().to_string();
    if id.is_empty() {
        return Err(AppError::new("validation", "AI provider id must not be empty"));
    }
    let _ = crate::ai::validate_endpoint_scheme(&input.base_url)
        .map_err(|msg| AppError::new("validation", msg))?;
    if input.model.trim().is_empty() {
        return Err(AppError::new("validation", "AI model name must not be empty"));
    }
    // Validate provider settings before writing any credential so a broken
    // config read cannot leave an orphaned OS credential behind.
    let mut providers = load_ai_providers(state.inner())?;
    if let Some(key) = input.api_key.as_deref() {
        crate::ai::store_provider_key(&id, key)
            .map_err(|msg| AppError::new("credential", msg))?;
    }
    let has_api_key = crate::ai::has_provider_key(&id)
        .map_err(|msg| AppError::new("credential", msg))?;
    let saved = crate::ai::AiProviderConfig {
        id: id.clone(),
        display_name: if input.display_name.trim().is_empty() {
            id.clone()
        } else {
            input.display_name.trim().to_string()
        },
        base_url: input.base_url.trim().to_string(),
        model: input.model.trim().to_string(),
        timeout_ms: input.timeout_ms.unwrap_or(30_000).clamp(1_000, 120_000),
        has_api_key,
    };
    if let Some(existing) = providers.iter_mut().find(|p| p.id == id) {
        *existing = saved.clone();
    } else {
        providers.push(saved.clone());
    }
    let value = serde_json::to_value(&providers)
        .map_err(|e| AppError::new("internal", e.to_string()))?;
    commands::settings_set(state.inner(), "ai.providers".into(), value)
        .map_err(|msg| AppError::new("internal", msg))?;
    Ok(saved)
}

fn merge_host_policy_map(
    raw: serde_json::Value,
    id: String,
    policy: crate::ai::HostAiPolicy,
) -> Result<serde_json::Value, AppError> {
    let mut map = if raw.is_null() {
        serde_json::json!({})
    } else {
        raw
    };
    if !map.is_object() {
        return Err(AppError::new(
            "ai_config",
            "AI host policy settings are invalid; refusing to overwrite them",
        ));
    }
    let policy_val = serde_json::to_value(policy)
        .map_err(|e| AppError::new("internal", e.to_string()))?;
    map.as_object_mut().unwrap().insert(id, policy_val);
    Ok(map)
}

#[tauri::command]
pub fn ai_set_host_policy(
    state: State<'_, std::sync::Arc<AppState>>,
    host_id: String,
    policy: crate::ai::HostAiPolicy,
) -> Result<crate::ai::HostAiPolicy, AppError> {
    let id = host_id.trim().to_string();
    if id.is_empty() {
        return Err(AppError::new("validation", "Host id must not be empty"));
    }
    let raw = commands::settings_get(
        state.inner(),
        "ai.hostPolicies".to_string(),
        serde_json::json!({}),
    )
    .map_err(|msg| AppError::new("ai_config", format!("Failed to read AI host policies: {msg}")))?;
    let map = merge_host_policy_map(raw, id, policy)?;
    commands::settings_set(state.inner(), "ai.hostPolicies".into(), map)
        .map_err(|msg| AppError::new("internal", msg))?;
    Ok(policy)
}

#[tauri::command]
pub fn ai_cancel(
    state: State<'_, std::sync::Arc<AppState>>,
    request_id: String,
) -> Result<bool, AppError> {
    Ok(state.ai_cancel.cancel(request_id.trim()))
}

#[tauri::command]
pub fn ai_check_command_risk(command: String) -> crate::ai::risk::CommandRisk {
    crate::ai::risk::classify_command(&command)
}

#[tauri::command]
pub async fn ai_diagnose(
    state: State<'_, std::sync::Arc<AppState>>,
    request: AiDiagnoseRequest,
    on_event: Channel<crate::ai::AiStreamEvent>,
) -> Result<(), AppError> {
    let request_id = request.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err(AppError::new("validation", "AI requestId must not be empty"));
    }
    let providers = load_ai_providers(state.inner())?;
    let provider = providers
        .into_iter()
        .find(|p| p.id == request.provider_id.trim())
        .ok_or_else(|| AppError::new("not_found", "AI provider not found"))?;

    let policy = load_host_ai_policy(state.inner(), request.host_id.as_deref());
    crate::ai::check_host_policy(policy, &provider.base_url)
        .map_err(|msg| AppError::new("validation", msg))?;

    let api_key = crate::ai::load_provider_key(&provider.id)
        .map_err(|msg| AppError::new("credential", msg))?;

    let mut total_redacted = 0usize;
    let sanitize = |raw: &str, count: &mut usize| -> String {
        let stripped = crate::ai::strip_ansi(raw);
        if request.redact {
            let res = crate::ai::redact::redact_text(&stripped);
            *count += res.redacted_count;
            res.text
        } else {
            stripped
        }
    };

    let question = sanitize(&request.question, &mut total_redacted);
    let terminal_clean = request
        .terminal_excerpt
        .as_deref()
        .map(|s| sanitize(s, &mut total_redacted));
    let file_clean = request
        .file_content
        .as_deref()
        .map(|s| sanitize(s, &mut total_redacted));
    let forwards_clean = request
        .forwards_summary
        .as_deref()
        .map(|s| sanitize(s, &mut total_redacted));

    let file_tuple = match (request.file_path.as_deref(), file_clean.as_deref()) {
        (Some(path), Some(content)) => Some((path, content)),
        _ => None,
    };

    let history_clean: Vec<crate::ai::provider::ChatMessage> = request
        .history
        .iter()
        .map(|m| crate::ai::provider::ChatMessage {
            role: m.role.clone(),
            content: sanitize(&m.content, &mut total_redacted),
        })
        .collect();

    let messages = crate::ai::prompts::build_diagnose_messages_with_history(
        &question,
        &history_clean,
        terminal_clean.as_deref(),
        file_tuple,
        forwards_clean.as_deref(),
        crate::ai::prompts::DEFAULT_CONTEXT_CHAR_BUDGET,
    );

    let app_state = state.inner().clone();
    let cancel_rx = app_state.ai_cancel.register(&request_id);
    tauri::async_runtime::spawn(async move {
        let channel = on_event;
        let result = crate::ai::provider::stream_chat_completion(
            &provider.base_url,
            &provider.model,
            api_key.as_deref(),
            messages,
            provider.timeout_ms,
            cancel_rx,
            total_redacted,
            |evt| {
                let _ = channel.send(evt);
            },
        )
        .await;
        app_state.ai_cancel.finish(&request_id);
        if let Err(err) = result {
            let _ = channel.send(crate::ai::AiStreamEvent::Error {
                code: "internal".into(),
                message: err,
            });
        }
    });
    Ok(())
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiForwardDraftRequest {
    pub provider_id: String,
    #[serde(default)]
    pub host_id: Option<String>,
    pub request: String,
    #[serde(default = "default_ai_redact")]
    pub redact: bool,
}

#[tauri::command]
pub async fn ai_generate_forward(
    state: State<'_, std::sync::Arc<AppState>>,
    input: AiForwardDraftRequest,
) -> Result<crate::ai::prompts::ForwardDraft, AppError> {
    let user_req = input.request.trim();
    if user_req.is_empty() {
        return Err(AppError::new(
            "validation",
            "Forward draft request must not be empty",
        ));
    }
    let providers = load_ai_providers(state.inner())?;
    let provider = providers
        .into_iter()
        .find(|p| p.id == input.provider_id.trim())
        .ok_or_else(|| AppError::new("not_found", "AI provider not found"))?;

    let policy = load_host_ai_policy(state.inner(), input.host_id.as_deref());
    crate::ai::check_host_policy(policy, &provider.base_url)
        .map_err(|msg| AppError::new("validation", msg))?;

    let api_key = crate::ai::load_provider_key(&provider.id)
        .map_err(|msg| AppError::new("credential", msg))?;

    let cleaned = if input.redact {
        crate::ai::redact::redact_text(&crate::ai::strip_ansi(user_req)).text
    } else {
        crate::ai::strip_ansi(user_req)
    };
    let messages = crate::ai::prompts::build_forward_draft_messages(&cleaned);
    let reply = crate::ai::provider::complete_chat_text(
        &provider.base_url,
        &provider.model,
        api_key.as_deref(),
        messages,
        provider.timeout_ms,
    )
    .await
    .map_err(|msg| AppError::new("internal", msg))?;

    crate::ai::prompts::parse_forward_draft(&reply)
        .map_err(|msg| AppError::new("validation", msg))
}

#[tauri::command]
pub fn ai_delete_provider(
    state: State<'_, std::sync::Arc<AppState>>,
    provider_id: String,
) -> Result<bool, AppError> {
    let id = provider_id.trim();
    if id.is_empty() {
        return Err(AppError::new("validation", "AI provider id must not be empty"));
    }
    let mut providers = load_ai_providers(state.inner())?;
    let before = providers.len();
    providers.retain(|p| p.id != id);
    let removed = providers.len() < before;
    let value = serde_json::to_value(&providers)
        .map_err(|e| AppError::new("internal", e.to_string()))?;
    commands::settings_set(state.inner(), "ai.providers".into(), value)
        .map_err(|msg| AppError::new("internal", msg))?;
    // Always attempt OS credential store cleanup even if settings entry was absent.
    let _ = crate::ai::delete_provider_key(id);
    Ok(removed)
}

#[tauri::command]
pub async fn ai_test_provider(
    state: State<'_, std::sync::Arc<AppState>>,
    provider_id: String,
) -> Result<crate::ai::provider::ProviderProbeResult, AppError> {
    let id = provider_id.trim();
    let providers = load_ai_providers(state.inner())?;
    let provider = providers
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::new("not_found", "AI provider not found"))?;
    let api_key = crate::ai::load_provider_key(&provider.id)
        .map_err(|msg| AppError::new("credential", msg))?;
    crate::ai::provider::test_provider_connection(
        &provider.base_url,
        api_key.as_deref(),
        provider.timeout_ms,
    )
    .await
    .map_err(|msg| AppError::new("internal", msg))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPreviewRedactInput {
    #[serde(default)]
    pub question: String,
    #[serde(default)]
    pub terminal_excerpt: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub file_content: Option<String>,
    #[serde(default)]
    pub forwards_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPreviewRedactResult {
    pub redacted_count: usize,
    pub text: String,
}

/// Purely local, read-only preview of the exact sanitized prompt context that
/// `ai_diagnose` would send when local redaction is enabled.
#[tauri::command]
pub fn ai_preview_redact(input: AiPreviewRedactInput) -> AiPreviewRedactResult {
    let mut count = 0usize;
    let max_ctx = crate::ai::prompts::DEFAULT_CONTEXT_CHAR_BUDGET;
    let per_section = (max_ctx / 2).max(1_000);
    let mut sanitize = |raw: &str| -> String {
        let stripped = crate::ai::strip_ansi(raw);
        let res = crate::ai::redact::redact_text(&stripped);
        count += res.redacted_count;
        res.text
    };

    let mut sections = Vec::new();
    if let Some(term) = input.terminal_excerpt.as_deref().filter(|s| !s.trim().is_empty()) {
        let clean = sanitize(term);
        sections.push(format!(
            "### Terminal Context\n{}",
            crate::ai::prompts::truncate_utf8_tail(&clean, per_section)
        ));
    }
    if let Some(content) = input.file_content.as_deref().filter(|s| !s.trim().is_empty()) {
        let clean = sanitize(content);
        let path = input.file_path.as_deref().unwrap_or("open-file");
        sections.push(format!(
            "### Open File: {path}\n{}",
            crate::ai::prompts::truncate_utf8_tail(&clean, per_section)
        ));
    }
    if let Some(fwds) = input.forwards_summary.as_deref().filter(|s| !s.trim().is_empty()) {
        let clean = sanitize(fwds);
        sections.push(format!(
            "### Active Port Forwards\n{}",
            crate::ai::prompts::truncate_utf8_tail(&clean, 2_000)
        ));
    }
    let q = input.question.trim();
    if !q.is_empty() {
        let clean = sanitize(q);
        sections.push(format!("### Question\n{clean}"));
    }

    AiPreviewRedactResult {
        redacted_count: count,
        text: sections.join("\n\n"),
    }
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
) -> Result<SftpContent, AppError> {
    commands::sftp_read(state.inner(), connection_id, path, max_bytes)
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
) -> Result<SftpContent, AppError> {
    run_local_fs(move || local_fs::local_fs_read(&path, max_bytes)).await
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::HostAiPolicy;
    use crate::store::Store;
    use std::sync::{Arc, Mutex as StdMutex};

    fn ai_test_state(label: &str) -> (std::path::PathBuf, AppState) {
        let dir = std::env::temp_dir().join(format!(
            "srs-ai-api-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let store = Store::new(&dir).expect("store must initialize");
        let state = AppState {
            store: StdMutex::new(Some(Arc::new(store))),
            ..Default::default()
        };
        (dir, state)
    }

    fn ai_test_cleanup(label: &str, dir: std::path::PathBuf) {
        let _ = label;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ai_providers_missing_or_empty_keeps_default_but_corruption_errors() {
        let (dir, state) = ai_test_state("providers-parse");
        assert!(load_ai_providers(&state).unwrap().is_empty());
        for raw in [serde_json::Value::Null, serde_json::json!([]), serde_json::json!({})] {
            assert!(parse_ai_providers_value(raw).unwrap().is_empty());
        }
        for bad in [serde_json::json!("bad"), serde_json::json!([{ "id": 42 }]), serde_json::json!(["x"])] {
            let err = parse_ai_providers_value(bad).unwrap_err();
            assert_eq!(err.code, "ai_config");
        }
        // Corrupted on-disk value must propagate through load_ai_providers.
        commands::settings_set(
            &state,
            "ai.providers".into(),
            serde_json::json!("not-an-array"),
        )
        .unwrap();
        assert_eq!(load_ai_providers(&state).unwrap_err().code, "ai_config");
        ai_test_cleanup("providers-parse", dir);
    }

    #[test]
    fn ai_providers_read_failure_propagates_instead_of_empty_list() {
        let state = AppState {
            store: StdMutex::new(None),
            ..Default::default()
        };
        let err = load_ai_providers(&state).unwrap_err();
        assert_eq!(err.code, "ai_config");
    }

    #[test]
    fn host_ai_policy_fails_closed_on_read_error_or_corruption() {
        assert_eq!(
            policy_from_map_value(Err("poisoned".into()), "host-a"),
            HostAiPolicy::Disabled
        );
        assert_eq!(
            policy_from_map_value(Ok(serde_json::json!("broken")), "host-a"),
            HostAiPolicy::Disabled
        );
        assert_eq!(
            policy_from_map_value(Ok(serde_json::json!({ "host-a": "future-mode" })), "host-a"),
            HostAiPolicy::Disabled
        );
        assert_eq!(
            policy_from_map_value(Ok(serde_json::json!({ "host-a": "local_only" })), "host-a"),
            HostAiPolicy::LocalOnly
        );
        assert_eq!(
            policy_from_map_value(Ok(serde_json::json!({})), "host-a"),
            HostAiPolicy::AllowCloud
        );

        let (dir, state) = ai_test_state("policy-closed");
        assert_eq!(load_host_ai_policy(&state, Some("host-a")), HostAiPolicy::AllowCloud);
        commands::settings_set(
            &state,
            "ai.hostPolicies".into(),
            serde_json::json!({ "host-a": "bogus-value" }),
        )
        .unwrap();
        assert_eq!(load_host_ai_policy(&state, Some("host-a")), HostAiPolicy::Disabled);
        commands::settings_set(&state, "ai.hostPolicies".into(), serde_json::json!(42)).unwrap();
        assert_eq!(load_host_ai_policy(&state, Some("host-a")), HostAiPolicy::Disabled);

        let broken_store_state = AppState {
            store: StdMutex::new(None),
            ..Default::default()
        };
        assert_eq!(
            load_host_ai_policy(&broken_store_state, Some("host-a")),
            HostAiPolicy::Disabled
        );
        // set_host_policy must never overwrite an existing policy map with {} on failure.
        assert!(merge_host_policy_map(serde_json::json!([1]), "host-a".into(), HostAiPolicy::Disabled).is_err());
        let merged = merge_host_policy_map(
            serde_json::json!({ "host-b": "local_only" }),
            "host-a".into(),
            HostAiPolicy::Disabled,
        )
        .unwrap();
        assert_eq!(merged["host-b"], serde_json::json!("local_only"));
        assert_eq!(merged["host-a"], serde_json::json!("disabled"));
        ai_test_cleanup("policy-closed", dir);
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
