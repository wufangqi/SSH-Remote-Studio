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

    vec![
        ChatMessage {
            role: "system".into(),
            content: DIAGNOSE_SYSTEM_PROMPT.into(),
        },
        ChatMessage {
            role: "user".into(),
            content: user_content,
        },
    ]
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
}
