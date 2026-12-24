//! Prompt templates and UTF-8 safe context-budget truncation for the
//! read-only AI troubleshooting copilot.

use super::provider::ChatMessage;

pub const DEFAULT_CONTEXT_CHAR_BUDGET: usize = 12_000;

const DIAGNOSE_SYSTEM_PROMPT: &str = "\
You are a read-only, human-controlled SSH troubleshooting copilot embedded in SSH Remote Studio.
Rules:
1. You have NO autonomous execution rights. Never imply you ran a command.
2. Diagnose concisely from the provided context only; clearly state any uncertainty.
3. Prefer read-only inspection commands first, and explain what each command checks before proposing changes.
4. Put executable commands in fenced code blocks (```sh ... ```) without trailing interactive prompts.";

const FORWARD_DRAFT_SYSTEM_PROMPT: &str = "\
Convert the user's port-forwarding request into ONE JSON object only (no markdown fences, no commentary).
Schema:
{\"type\":\"local\"|\"remote\"|\"dynamic\",\"bindHost\":\"127.0.0.1\",\"bindPort\":0,\"destHost\":\"...\",\"destPort\":5432,\"label\":\"...\"}
Use bindPort 0 when the user asks for any free/available local port.";

/// Keep the trailing `max_chars` Unicode scalar values of `input` without
/// splitting a multi-byte UTF-8 character.
pub fn truncate_utf8_tail(input: &str, max_chars: usize) -> &str {
    let char_count = input.chars().count();
    if char_count <= max_chars {
        return input;
    }
    let skip = char_count - max_chars;
    let byte_idx = input
        .char_indices()
        .nth(skip)
        .map(|(idx, _)| idx)
        .unwrap_or(0);
    &input[byte_idx..]
}

pub fn build_diagnose_messages(
    user_question: &str,
    terminal_excerpt: Option<&str>,
    file_excerpt: Option<(&str, &str)>,
    forwards_summary: Option<&str>,
    max_context_chars: usize,
) -> Vec<ChatMessage> {
    build_diagnose_messages_with_history(
        user_question,
        &[],
        terminal_excerpt,
        file_excerpt,
        forwards_summary,
        max_context_chars,
    )
}

/// Build diagnose messages including recent prior `user`/`assistant` turns,
/// bounded within half of `max_context_chars` so fresh context is never crowded out.
pub fn build_diagnose_messages_with_history(
    user_question: &str,
    history: &[ChatMessage],
    terminal_excerpt: Option<&str>,
    file_excerpt: Option<(&str, &str)>,
    forwards_summary: Option<&str>,
    max_context_chars: usize,
) -> Vec<ChatMessage> {
    let mut sections = Vec::new();
    let per_section = (max_context_chars / 2).max(1_000);
    if let Some(term) = terminal_excerpt.filter(|s| !s.trim().is_empty()) {
        sections.push(format!(
            "### Terminal Context\n```text\n{}\n```",
            truncate_utf8_tail(term, per_section)
        ));
    }
    if let Some((path, content)) = file_excerpt {
        if !content.trim().is_empty() {
            sections.push(format!(
                "### Open File: {path}\n```text\n{}\n```",
                truncate_utf8_tail(content, per_section)
            ));
        }
    }
    if let Some(fwds) = forwards_summary.filter(|s| !s.trim().is_empty()) {
        sections.push(format!(
            "### Active Port Forwards\n```text\n{}\n```",
            truncate_utf8_tail(fwds, 2_000)
        ));
    }

    let user_content = if sections.is_empty() {
        user_question.trim().to_string()
    } else {
        format!(
            "{}\n\n### Question\n{}",
            sections.join("\n\n"),
            user_question.trim()
        )
    };

    let mut messages = vec![ChatMessage {
        role: "system".into(),
        content: DIAGNOSE_SYSTEM_PROMPT.into(),
    }];

    // Walk backward keeping only valid user/assistant turns within budget.
    let history_budget = (max_context_chars / 2).max(1_000);
    let mut used = 0usize;
    let mut kept = Vec::new();
    for msg in history.iter().rev() {
        let role = msg.role.trim();
        if role != "user" && role != "assistant" {
            continue;
        }
        let text = msg.content.trim();
        if text.is_empty() {
            continue;
        }
        let chars = text.chars().count();
        if used + chars > history_budget {
            break;
        }
        used += chars;
        kept.push(ChatMessage {
            role: role.to_string(),
            content: text.to_string(),
        });
    }
    kept.reverse();
    messages.extend(kept);

    messages.push(ChatMessage {
        role: "user".into(),
        content: user_content,
    });
    messages
}

/// Structured port-forwarding draft returned by `ai_generate_forward`.
/// Never applied automatically; the renderer prefills the modal form for review.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardDraft {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default = "default_loopback")]
    pub bind_host: String,
    #[serde(default)]
    pub bind_port: u16,
    #[serde(default)]
    pub dest_host: Option<String>,
    #[serde(default)]
    pub dest_port: Option<u16>,
    #[serde(default)]
    pub label: String,
}

fn default_loopback() -> String {
    "127.0.0.1".to_string()
}

/// Extract and validate a single `ForwardDraft` JSON object from a model reply,
/// tolerating accidental markdown code fences.
pub fn parse_forward_draft(raw: &str) -> Result<ForwardDraft, String> {
    let trimmed = raw.trim();
    let candidate = if let Some(start) = trimmed.find('{') {
        if let Some(end) = trimmed.rfind('}') {
            &trimmed[start..=end]
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let mut draft: ForwardDraft = serde_json::from_str(candidate)
        .map_err(|e| format!("Invalid forward draft JSON: {e}"))?;
    draft.kind = draft.kind.trim().to_ascii_lowercase();
    if !matches!(draft.kind.as_str(), "local" | "remote" | "dynamic") {
        return Err(format!("Unsupported forward type: {}", draft.kind));
    }
    draft.bind_host = draft.bind_host.trim().to_string();
    if draft.bind_host.is_empty() {
        draft.bind_host = default_loopback();
    }
    if draft.kind == "dynamic" {
        draft.dest_host = None;
        draft.dest_port = None;
    } else {
        let host = draft
            .dest_host
            .take()
            .unwrap_or_default()
            .trim()
            .to_string();
        draft.dest_host = Some(if host.is_empty() {
            default_loopback()
        } else {
            host
        });
        let port = draft
            .dest_port
            .ok_or_else(|| "destPort is required for local/remote forwards".to_string())?;
        if port == 0 {
            return Err("destPort must be between 1 and 65535".to_string());
        }
    }
    draft.label = draft.label.trim().chars().take(80).collect();
    Ok(draft)
}

pub fn build_forward_draft_messages(user_request: &str) -> Vec<ChatMessage> {
    vec![
        ChatMessage {
            role: "system".into(),
            content: FORWARD_DRAFT_SYSTEM_PROMPT.into(),
        },
        ChatMessage {
            role: "user".into(),
            content: user_request.trim().to_string(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_utf8_tail_preserves_multibyte_boundaries() {
        let s = "报错日志：连接超时了";
        let tail = truncate_utf8_tail(s, 5);
        assert_eq!(tail, "连接超时了");
    }

    #[test]
    fn diagnose_messages_include_system_guard_and_sections() {
        let msgs = build_diagnose_messages(
            "Why is postgres timing out?",
            Some("ECONNREFUSED 127.0.0.1:5432"),
            Some(("/etc/app.env", "DB_HOST=127.0.0.1")),
            Some("-L 127.0.0.1:5432 -> 10.0.1.8:5432 (stopped)"),
            DEFAULT_CONTEXT_CHAR_BUDGET,
        );
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].role, "system");
        assert!(msgs[0].content.contains("NO autonomous execution rights"));
        assert!(msgs[1].content.contains("Terminal Context"));
        assert!(msgs[1].content.contains("Open File: /etc/app.env"));
        assert!(msgs[1].content.contains("Active Port Forwards"));
    }

    #[test]
    fn parses_and_validates_forward_draft_with_or_without_fences() {
        let raw = "```json\n{\"type\":\"local\",\"bindHost\":\"127.0.0.1\",\"bindPort\":15432,\"destHost\":\"10.0.0.9\",\"destPort\":5432,\"label\":\"pg-dev\"}\n```";
        let draft = parse_forward_draft(raw).unwrap();
        assert_eq!(draft.kind, "local");
        assert_eq!(draft.bind_port, 15432);
        assert_eq!(draft.dest_host.as_deref(), Some("10.0.0.9"));
        assert_eq!(draft.dest_port, Some(5432));

        let dyn_raw = r#"{"type":"dynamic","bindPort":1080,"destHost":"ignored","destPort":80}"#;
        let dyn_draft = parse_forward_draft(dyn_raw).unwrap();
        assert_eq!(dyn_draft.kind, "dynamic");
        assert_eq!(dyn_draft.bind_host, "127.0.0.1");
        assert!(dyn_draft.dest_host.is_none());
        assert!(dyn_draft.dest_port.is_none());

        assert!(parse_forward_draft(r#"{"type":"bogus","bindPort":80}"#).is_err());
        assert!(parse_forward_draft(r#"{"type":"local","bindPort":8080,"destPort":0}"#).is_err());
    }

    #[test]
    fn diagnose_messages_with_history_keeps_recent_valid_turns_within_budget() {
        let history = vec![
            ChatMessage { role: "system".into(), content: "ignored".into() },
            ChatMessage { role: "user".into(), content: "first question".into() },
            ChatMessage { role: "assistant".into(), content: "first answer".into() },
        ];
        let msgs = build_diagnose_messages_with_history(
            "follow up?",
            &history,
            None,
            None,
            None,
            DEFAULT_CONTEXT_CHAR_BUDGET,
        );
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[0].role, "system");
        assert_eq!(msgs[1].role, "user");
        assert_eq!(msgs[1].content, "first question");
        assert_eq!(msgs[2].role, "assistant");
        assert_eq!(msgs[2].content, "first answer");
        assert_eq!(msgs[3].content, "follow up?");
    }
}
