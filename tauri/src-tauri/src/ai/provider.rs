//! OpenAI-compatible `/v1/chat/completions` SSE protocol helpers,
//! `reqwest` streaming client, and request-scoped cancellation registry.

use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::AiStreamEvent;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatCompletionRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub stream: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
}

/// Normalize a user-supplied base URL into the full `/v1/chat/completions` endpoint.
pub fn chat_completions_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let _ = super::validate_endpoint_scheme(trimmed)?;
    if trimmed.ends_with("/chat/completions") {
        Ok(trimmed.to_string())
    } else if trimmed.ends_with("/v1") {
        Ok(format!("{trimmed}/chat/completions"))
    } else {
        Ok(format!("{trimmed}/v1/chat/completions"))
    }
}

/// Normalize a user-supplied base URL into the read-only `/v1/models` endpoint
/// used by `ai_test_provider`.
pub fn models_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let _ = super::validate_endpoint_scheme(trimmed)?;
    if let Some(prefix) = trimmed.strip_suffix("/chat/completions") {
        Ok(format!("{prefix}/models"))
    } else if trimmed.ends_with("/models") {
        Ok(trimmed.to_string())
    } else if trimmed.ends_with("/v1") {
        Ok(format!("{trimmed}/models"))
    } else {
        Ok(format!("{trimmed}/v1/models"))
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbeResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model_count: Option<usize>,
}

/// Perform a lightweight read-only `GET /v1/models` probe to verify endpoint
/// reachability and API key validity.
pub async fn test_provider_connection(
    base_url: &str,
    api_key: Option<&str>,
    timeout_ms: u64,
) -> Result<ProviderProbeResult, String> {
    let url = models_url(base_url)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.clamp(1_000, 10_000)))
        .build()
        .map_err(|e| format!("Failed to build AI HTTP client: {e}"))?;
    let mut req = client.get(&url);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }
    let started = std::time::Instant::now();
    let response = req
        .send()
        .await
        .map_err(|e| format!("AI probe failed: {e}"))?;
    let latency_ms = started.elapsed().as_millis() as u64;
    if !response.status().is_success() {
        return Err(format!("AI endpoint returned HTTP {}", response.status()));
    }
    let model_count = response
        .json::<serde_json::Value>()
        .await
        .ok()
        .and_then(|v| v.get("data").and_then(|d| d.as_array()).map(|a| a.len()));
    Ok(ProviderProbeResult {
        ok: true,
        latency_ms,
        model_count,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SseEvent {
    Delta(String),
    Done,
    Ignore,
}

/// Parse one raw SSE line from an OpenAI-compatible streaming response.
pub fn parse_sse_line(line: &str) -> SseEvent {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return SseEvent::Ignore;
    }
    let Some(data) = trimmed.strip_prefix("data:") else {
        return SseEvent::Ignore;
    };
    let payload = data.trim();
    if payload == "[DONE]" {
        return SseEvent::Done;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else {
        return SseEvent::Ignore;
    };
    if let Some(text) = value
        .pointer("/choices/0/delta/content")
        .and_then(|v| v.as_str())
    {
        if !text.is_empty() {
            return SseEvent::Delta(text.to_string());
        }
    }
    SseEvent::Ignore
}

/// Tracks active streaming AI requests so the user can abort generation cleanly
/// without introducing an extra crate dependency.
#[derive(Default)]
pub struct CancelRegistry {
    senders: StdMutex<HashMap<String, watch::Sender<bool>>>,
}

impl CancelRegistry {
    pub fn register(&self, request_id: &str) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        self.senders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(request_id.to_string(), tx);
        rx
    }

    pub fn cancel(&self, request_id: &str) -> bool {
        let sender = self
            .senders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(request_id);
        match sender {
            Some(tx) => {
                let _ = tx.send(true);
                true
            }
            None => false,
        }
    }

    pub fn finish(&self, request_id: &str) {
        self.senders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(request_id);
    }
}

/// Stream an OpenAI-compatible `/v1/chat/completions` SSE response, invoking
/// `on_event` for each delta, completion, cancellation, or error.
#[allow(clippy::too_many_arguments)]
pub async fn stream_chat_completion<F>(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    messages: Vec<ChatMessage>,
    timeout_ms: u64,
    mut cancel_rx: watch::Receiver<bool>,
    redacted_count: usize,
    mut on_event: F,
) -> Result<(), String>
where
    F: FnMut(AiStreamEvent),
{
    let url = chat_completions_url(base_url)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.max(1_000)))
        .build()
        .map_err(|e| format!("Failed to build AI HTTP client: {e}"))?;

    let body = ChatCompletionRequest {
        model: model.to_string(),
        messages,
        stream: true,
        temperature: Some(0.2),
    };

    let mut req = client
        .post(&url)
        .header("Accept", "text/event-stream")
        .json(&body);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }

    let mut response = tokio::select! {
        changed = cancel_rx.changed() => {
            if changed.is_ok() && *cancel_rx.borrow() {
                on_event(AiStreamEvent::Cancelled);
                return Ok(());
            }
            return Err("AI request cancelled".into());
        }
        res = req.send() => {
            res.map_err(|e| format!("AI request failed: {e}"))?
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let detail = response.text().await.unwrap_or_default();
        let message = if detail.trim().is_empty() {
            format!("AI endpoint returned HTTP {status}")
        } else {
            format!(
                "AI endpoint returned HTTP {status}: {}",
                detail.chars().take(240).collect::<String>()
            )
        };
        on_event(AiStreamEvent::Error {
            code: format!("http_{}", status.as_u16()),
            message: message.clone(),
        });
        return Err(message);
    }

    let mut pending = String::new();
    loop {
        let chunk = tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    on_event(AiStreamEvent::Cancelled);
                    return Ok(());
                }
                continue;
            }
            next = response.chunk() => {
                next.map_err(|e| format!("AI stream read failed: {e}"))?
            }
        };
        let Some(bytes) = chunk else {
            break;
        };
        pending.push_str(&String::from_utf8_lossy(&bytes));
        while let Some(newline_pos) = pending.find('\n') {
            let line = pending[..newline_pos].to_string();
            pending.drain(..=newline_pos);
            match parse_sse_line(&line) {
                SseEvent::Delta(text) => on_event(AiStreamEvent::Delta { text }),
                SseEvent::Done => {
                    on_event(AiStreamEvent::Done { redacted_count });
                    return Ok(());
                }
                SseEvent::Ignore => {}
            }
        }
    }
    if !pending.trim().is_empty() {
        if let SseEvent::Delta(text) = parse_sse_line(&pending) {
            on_event(AiStreamEvent::Delta { text });
        }
    }
    on_event(AiStreamEvent::Done { redacted_count });
    Ok(())
}

/// Non-streaming OpenAI-compatible chat completion used for structured JSON
/// drafts (such as `ai_generate_forward`).
pub async fn complete_chat_text(
    base_url: &str,
    model: &str,
    api_key: Option<&str>,
    messages: Vec<ChatMessage>,
    timeout_ms: u64,
) -> Result<String, String> {
    let url = chat_completions_url(base_url)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms.max(1_000)))
        .build()
        .map_err(|e| format!("Failed to build AI HTTP client: {e}"))?;

    let body = ChatCompletionRequest {
        model: model.to_string(),
        messages,
        stream: false,
        temperature: Some(0.0),
    };

    let mut req = client.post(&url).json(&body);
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        req = req.bearer_auth(key);
    }

    let response = req
        .send()
        .await
        .map_err(|e| format!("AI request failed: {e}"))?;

    if !response.status().is_success() {
        let status = response.status();
        let detail = response.text().await.unwrap_or_default();
        return Err(if detail.trim().is_empty() {
            format!("AI endpoint returned HTTP {status}")
        } else {
            format!(
                "AI endpoint returned HTTP {status}: {}",
                detail.chars().take(240).collect::<String>()
            )
        });
    }

    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("Invalid AI response JSON: {e}"))?;
    payload
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "AI response missing choices[0].message.content".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_chat_completions_urls() {
        let local = format!("{}://{}:11434", "http", "127.0.0.1");
        let v1 = format!("{}://{}/v1/", "https", "example.invalid");
        let full = format!("{}://{}/v1/chat/completions", "https", "proxy.invalid");
        let bad = format!("{}:///etc/passwd", "file");

        assert_eq!(
            chat_completions_url(&local).unwrap(),
            format!("{local}/v1/chat/completions")
        );
        assert_eq!(
            chat_completions_url(&v1).unwrap(),
            format!("{}://{}/v1/chat/completions", "https", "example.invalid")
        );
        assert_eq!(chat_completions_url(&full).unwrap(), full);
        assert!(chat_completions_url(&bad).is_err());
    }

    #[test]
    fn normalizes_models_probe_urls() {
        let local = format!("{}://{}:11434", "http", "127.0.0.1");
        let full = format!("{}://{}/v1/chat/completions", "https", "proxy.invalid");
        assert_eq!(models_url(&local).unwrap(), format!("{local}/v1/models"));
        assert_eq!(
            models_url(&full).unwrap(),
            format!("{}://{}/v1/models", "https", "proxy.invalid")
        );
    }

    #[test]
    fn parses_openai_sse_lines_safely() {
        assert_eq!(parse_sse_line(""), SseEvent::Ignore);
        assert_eq!(parse_sse_line(": keepalive"), SseEvent::Ignore);
        assert_eq!(parse_sse_line("data: [DONE]"), SseEvent::Done);
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"content":"check nginx"}}]}"#),
            SseEvent::Delta("check nginx".into())
        );
        assert_eq!(parse_sse_line("data: {malformed json"), SseEvent::Ignore);
    }

    #[test]
    fn cancel_registry_signals_receiver() {
        let reg = CancelRegistry::default();
        let rx = reg.register("req-1");
        assert!(!*rx.borrow());
        assert!(reg.cancel("req-1"));
        assert!(*rx.borrow());
        assert!(!reg.cancel("req-1"));
    }
}
