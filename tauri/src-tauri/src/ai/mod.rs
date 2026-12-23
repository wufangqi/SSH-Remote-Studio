//! Human-in-the-loop, read-only AI troubleshooting copilot module.
//!
//! Design red lines:
//! - Read-only by default: never executes SSH exec probes or writes CR to PTY.
//! - Zero frontend network access: all LLM calls belong in Rust.
//! - BYOK + local compatible: unified OpenAI-compatible `/v1/chat/completions` SSE.
//! - API keys stay strictly inside the OS credential store under
//!   `srs-tauri-internal:ai-provider:v1:` and are never returned to the renderer.

pub mod prompts;
pub mod provider;
pub mod redact;
pub mod risk;

use std::net::IpAddr;

use serde::{Deserialize, Serialize};

use crate::credential_store;
use crate::secrets::INTERNAL_AI_PROVIDER_PREFIX;

/// Host-level AI access policy enforced in Rust before any outbound request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum HostAiPolicy {
    #[default]
    AllowCloud,
    LocalOnly,
    Disabled,
}

/// Non-sensitive AI provider configuration safe to persist and send to UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderConfig {
    pub id: String,
    pub display_name: String,
    pub base_url: String,
    pub model: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub has_api_key: bool,
}

fn default_timeout_ms() -> u64 {
    30_000
}

/// Streaming event pushed over an independent `tauri::ipc::Channel` so AI
/// output never blocks high-frequency PTY byte streams.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AiStreamEvent {
    Delta { text: String },
    Done { redacted_count: usize },
    Cancelled,
    Error { code: String, message: String },
}

fn provider_secret_name(provider_id: &str) -> Result<String, String> {
    let id = provider_id.trim();
    if id.is_empty() {
        return Err("AI provider id must not be empty".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("AI provider id must contain only ASCII letters, digits, '-' or '_'".into());
    }
    Ok(format!("{INTERNAL_AI_PROVIDER_PREFIX}{id}"))
}

pub fn store_provider_key(provider_id: &str, api_key: &str) -> Result<(), String> {
    let name = provider_secret_name(provider_id)?;
    let secret = credential_store::user_secret(&name)?;
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        let _ = credential_store::delete(&secret);
        return Ok(());
    }
    credential_store::set(&secret, trimmed)
}

pub fn load_provider_key(provider_id: &str) -> Result<Option<String>, String> {
    let name = provider_secret_name(provider_id)?;
    credential_store::get_optional(&credential_store::user_secret(&name)?)
}

pub fn has_provider_key(provider_id: &str) -> Result<bool, String> {
    Ok(load_provider_key(provider_id)?.is_some())
}

pub fn delete_provider_key(provider_id: &str) -> Result<(), String> {
    let name = provider_secret_name(provider_id)?;
    credential_store::delete(&credential_store::user_secret(&name)?)
}

/// Validate that an endpoint URL uses `http://` or `https://` and return its host.
pub fn validate_endpoint_scheme(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else {
        return Err("AI endpoint URL must start with http:// or https://".into());
    };
    let authority = rest.split('/').next().unwrap_or("").trim();
    if authority.is_empty() {
        return Err("AI endpoint URL must contain a host".into());
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        stripped
            .split(']')
            .next()
            .ok_or_else(|| "Invalid IPv6 host in AI endpoint URL".to_string())?
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("AI endpoint URL host must not be empty".into());
    }
    Ok(host.to_ascii_lowercase())
}

/// Returns `true` when the URL targets a loopback host (`localhost`, `127.*`, `::1`).
pub fn is_loopback_endpoint(base_url: &str) -> Result<bool, String> {
    let host = validate_endpoint_scheme(base_url)?;
    if host == "localhost" {
        return Ok(true);
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(ip.is_loopback());
    }
    Ok(false)
}

/// Hard backend guard enforcing host-level AI policy before any outbound call.
pub fn check_host_policy(policy: HostAiPolicy, base_url: &str) -> Result<(), String> {
    match policy {
        HostAiPolicy::Disabled => Err("AI is disabled for this host by policy".into()),
        HostAiPolicy::LocalOnly => {
            if is_loopback_endpoint(base_url)? {
                Ok(())
            } else {
                Err("Host AI policy allows loopback endpoints only".into())
            }
        }
        HostAiPolicy::AllowCloud => {
            let _ = validate_endpoint_scheme(base_url)?;
            Ok(())
        }
    }
}

/// Strip ANSI escape sequences (CSI, OSC, and simple 2-byte escapes) from
/// terminal output before building prompts.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    // CSI sequence: ESC [ ... final byte 0x40..=0x7E
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    // OSC sequence: ESC ] ... BEL (\x07) or ST (ESC \)
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek().copied() == Some('\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => break,
            }
        } else if ch != '\r' {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_csi_and_osc_sequences() {
        let raw = "\x1b[31merror:\x1b[0m connection refused\x1b]0;user@host\x07\r\nline 2\x1b[1;32m ok\x1b[m";
        assert_eq!(strip_ansi(raw), "error: connection refused\nline 2 ok");
    }

    #[test]
    fn endpoint_validation_and_policy_guard() {
        let local_ip = format!("{}://{}:11434/v1", "http", "127.0.0.1");
        let local_host = format!("{}://{}:1234", "http", "localhost");
        let local_v6 = format!("{}://[::1]:11434", "http");
        let remote = format!("{}://{}/v1", "https", "example.invalid");
        let bad_scheme = format!("{}://{}", "ftp", "example.invalid");

        assert!(validate_endpoint_scheme(&bad_scheme).is_err());
        assert!(is_loopback_endpoint(&local_ip).unwrap());
        assert!(is_loopback_endpoint(&local_host).unwrap());
        assert!(is_loopback_endpoint(&local_v6).unwrap());
        assert!(!is_loopback_endpoint(&remote).unwrap());

        assert!(check_host_policy(HostAiPolicy::Disabled, &local_ip).is_err());
        assert!(check_host_policy(HostAiPolicy::LocalOnly, &remote).is_err());
        assert!(check_host_policy(HostAiPolicy::LocalOnly, &local_ip).is_ok());
        assert!(check_host_policy(HostAiPolicy::AllowCloud, &remote).is_ok());
    }

    #[test]
    fn provider_id_validation_rejects_traversal_and_spaces() {
        assert!(provider_secret_name("openai-prod_1").is_ok());
        assert!(provider_secret_name("").is_err());
        assert!(provider_secret_name("../evil").is_err());
        assert!(provider_secret_name("bad id").is_err());
    }
}
