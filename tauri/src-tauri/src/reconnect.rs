use serde::Serialize;

/// Default maximum automatic reconnect attempts before pausing in `failed`.
pub const MAX_RECONNECT_ATTEMPTS: u32 = 5;

/// Base delay for attempt 1 (exponential backoff: 1s, 2s, 4s, 8s, 16s, cap 30s).
pub const BASE_DELAY_MS: u64 = 1_000;

/// Maximum delay cap between reconnect attempts.
pub const MAX_DELAY_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectError {
    pub code: String,
    pub message: String,
}

/// Payload emitted on the `reconnect` Tauri event. Matches the shape consumed
/// by `tauri/src/app.js` (`App.renderReconnect` / `App.connections.setReconnect`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectEvent {
    pub id: String,
    /// `"waiting"`, `"connecting"`, `"failed"`, or `None` to clear the banner.
    pub state: Option<String>,
    pub attempt: u32,
    pub delay_ms: u64,
    /// Unix epoch milliseconds when the next retry is scheduled (0 when N/A).
    pub next_retry_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<ReconnectError>,
}

/// Exponential backoff delay in milliseconds for a 1-based attempt number.
pub fn backoff_delay_ms(attempt: u32) -> u64 {
    if attempt == 0 {
        return BASE_DELAY_MS;
    }
    let shift = attempt.saturating_sub(1).min(10);
    BASE_DELAY_MS
        .saturating_mul(1u64 << shift)
        .min(MAX_DELAY_MS)
}

/// Classify an SSH connection error into a compact code used by both the UI
/// and the retry policy.
pub fn classify_error_code(message: &str) -> &'static str {
    if message.contains("host key") || message.contains("Host key") {
        "host_key"
    } else if message.contains("authentication") || message.contains("Authentication") {
        "authentication"
    } else if message.contains("timed out") || message.contains("ETIMEDOUT") {
        "ETIMEDOUT"
    } else {
        "internal"
    }
}

/// Never retry errors that require explicit human intervention (e.g. a
/// changed host key fingerprint or rejected credentials).
pub fn is_retryable_error(message: &str) -> bool {
    !matches!(
        classify_error_code(message),
        "host_key" | "authentication"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_exponentially_and_caps() {
        assert_eq!(backoff_delay_ms(1), 1_000);
        assert_eq!(backoff_delay_ms(2), 2_000);
        assert_eq!(backoff_delay_ms(3), 4_000);
        assert_eq!(backoff_delay_ms(4), 8_000);
        assert_eq!(backoff_delay_ms(5), 16_000);
        assert_eq!(backoff_delay_ms(6), 30_000);
        assert_eq!(backoff_delay_ms(99), 30_000);
    }

    #[test]
    fn non_retryable_errors_stop_immediately() {
        assert!(!is_retryable_error(
            "SSH host key changed; connection rejected"
        ));
        assert!(!is_retryable_error("SSH authentication was rejected"));
        assert!(is_retryable_error("connection reset by peer"));
        assert!(is_retryable_error("timed out after 10000 ms"));
    }

    #[test]
    fn error_code_classification_matches_contract() {
        assert_eq!(
            classify_error_code("SSH host key changed; connection rejected"),
            "host_key"
        );
        assert_eq!(
            classify_error_code("Authentication failed"),
            "authentication"
        );
        assert_eq!(
            classify_error_code("operation timed out after 5000 ms"),
            "ETIMEDOUT"
        );
        assert_eq!(classify_error_code("network unreachable"), "internal");
    }
}
