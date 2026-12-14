//! Structured agent output, stage 2: one JSONL parser per adapter family, the
//! per-task event log and the read side the desktop app polls.
//!
//! The agent CLIs this app dispatches (codex, pi, claude, cursor-agent,
//! qoderclicn) can all print machine-readable events instead of a text
//! transcript. This module owns that wire format so the task stream never has to
//! know which CLI produced a line:
//!
//! * [`StreamParser`] takes raw stdout bytes (chunks may split a line anywhere)
//!   and turns them into [`StructuredEvent`]s with a stable kind vocabulary
//!   (`session`, `message`, `reasoning`, `tool`, `usage`, `error`, `notice`,
//!   `result`, `raw`). A line that is not JSON — codex mixes plain diagnostics
//!   into stdout — becomes a `raw` event, never a panic.
//! * [`EventLog`] appends those events to `<task>/events.jsonl` with a hard byte
//!   budget, like the text logs in `mod.rs`.
//! * [`read_task_events`] answers one poll: the events after `since`, bounded by
//!   `limit`, read from the tail of the file only.
//!
//! The old `Event` enum in `protocol.rs` is deliberately untouched: it has no
//! unknown variant, so adding a structured-output variant would break clients
//! built against it. They keep receiving normalized text through `Event::Stdout`;
//! the structured events are additional files read through a new command.
//!
//! Wire schemas were taken from the installed CLIs on the test host
//! (`/home/zx/.local/bin/{claude,cursor-agent,qoderclicn}`,
//! `/home/zx/.nvm/versions/node/v24.14.0/bin/{codex,pi}`):
//!
//! * codex `exec --json`: `thread.started`, `turn.started`, `item.completed`
//!   (`item.type`: `agent_message`, `reasoning`, `command_execution`,
//!   `file_change`, `mcp_tool_call`, `web_search`, `todo_list`), `turn.completed`
//!   (`usage.input_tokens`/`output_tokens`), `turn.failed`, `error`,
//!   `stream_error`.
//! * pi `--mode json`: a `session` header, then agent events from
//!   `@earendil-works/pi-agent-core`; streaming text arrives as
//!   `message_update.assistantMessageEvent` with `type` `text_delta`,
//!   `thinking_delta` or `toolcall_start` (the JSON variant adds `toolName`),
//!   followed by `message_end.message`, plus `tool_execution_start/end`,
//!   `agent_end` and `auto_retry_start/end`.
//! * claude `-p --output-format stream-json`: `system`/`init`, `stream_event`
//!   wrapping Anthropic stream events (`content_block_delta` with
//!   `text_delta`/`thinking_delta`), full `assistant` messages, `result`
//!   (`result`, `usage`, `total_cost_usd`, `is_error`) and `error`.
//! * cursor-agent `-p --output-format stream-json --stream-partial-output`:
//!   claude-shaped `system`/`result` frames plus `assistant` text frames, which
//!   are individual deltas until the final accumulated snapshot of a model call
//!   is written, plus `thinking`/`tool_call`/`usage` frames.
//! * qoderclicn is a claude-code fork: `system`, `stream_event`, `assistant`,
//!   `result` frames.
//!
//! Everything unconfirmed by those sources is mapped conservatively: an unknown
//! frame becomes a `raw` event carrying a short JSON summary, so a newer CLI
//! version loses structure but never output.

use std::collections::HashSet;
use std::fs;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::tasks::{now_millis, validate_task_id};

/// Task file holding one structured event per line.
pub(crate) const EVENTS_LOG: &str = "events.jsonl";
/// Largest accepted output line. A JSON event for one tool result can be large,
/// but a single line past this bound is treated as damaged output instead of
/// growing the parser buffer without limit.
pub(crate) const MAX_EVENT_LINE_BYTES: usize = 1024 * 1024;
/// Byte budget of one task's `events.jsonl`. It matches `EXEC_OUTPUT_BUDGET`:
/// the event log is a second view of the same stdout, so it gets its own bounded
/// file rather than sharing the text log's 64 MiB ceiling.
pub(crate) const EVENTS_LOG_BUDGET: u64 = 8 * 1024 * 1024;
/// Tail window [`read_task_events`] reads. Polling only needs what is new, and
/// a full 8 MiB read on every tick would ship the whole log through IPC.
pub(crate) const EVENTS_READ_WINDOW: u64 = 512 * 1024;
/// Default and maximum page size for one events read.
pub(crate) const DEFAULT_EVENTS_LIMIT: usize = 200;
pub(crate) const MAX_EVENTS_LIMIT: usize = 1000;
/// How much of an unstructured line a `raw` event keeps.
const RAW_TEXT_CHARS: usize = 500;
/// How much of a command a `tool` event shows in its text. The full value stays
/// in `data`.
const TOOL_TEXT_CHARS: usize = 400;

pub(crate) const KIND_SESSION: &str = "session";
pub(crate) const KIND_MESSAGE: &str = "message";
pub(crate) const KIND_REASONING: &str = "reasoning";
pub(crate) const KIND_TOOL: &str = "tool";
pub(crate) const KIND_USAGE: &str = "usage";
pub(crate) const KIND_ERROR: &str = "error";
pub(crate) const KIND_NOTICE: &str = "notice";
pub(crate) const KIND_RESULT: &str = "result";
pub(crate) const KIND_RAW: &str = "raw";

/// Which JSONL dialect the stdout of one agent run speaks. `Text` keeps the
/// pre-stage-2 behaviour: bytes go to the text logs unchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamFormat {
    Text,
    CodexJson,
    PiJson,
    ClaudeStreamJson,
    CursorStreamJson,
    QoderStreamJson,
}

impl StreamFormat {
    /// True for the unchanged text path.
    pub(crate) fn is_text(self) -> bool {
        matches!(self, Self::Text)
    }
}

/// One persisted event. `kind` is one of the `KIND_*` constants; `data` carries
/// the structured fields a renderer may want (exit status, usage, cost) while
/// `text` is the short human-readable summary the text log shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StructuredEvent {
    /// 1-based, monotonic within one task.
    pub seq: u64,
    /// Unix milliseconds when the event was parsed.
    pub at: u64,
    pub kind: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Incremental JSONL parser. Holds only the unterminated tail of the current
/// line plus the small amount of state the family mappings need.
#[derive(Debug)]
pub(crate) struct StreamParser {
    format: StreamFormat,
    buffer: Vec<u8>,
    /// An oversized line was dropped; bytes are discarded until its newline.
    skipping: bool,
    seq: u64,
    /// Text already emitted for the current claude/qoder assistant message
    /// (built from `content_block_delta` frames) or for the current cursor model
    /// call (built from `assistant` frames).
    live_text: String,
    /// Tool-use ids already reported by a claude/qoder `assistant` snapshot.
    /// Claude repeats the full message in the final frame, so one tool call can
    /// otherwise appear twice.
    seen_tool_ids: HashSet<String>,
}

impl StreamParser {
    pub(crate) fn new(format: StreamFormat) -> Self {
        Self {
            format,
            buffer: Vec::new(),
            skipping: false,
            seq: 0,
            live_text: String::new(),
            seen_tool_ids: HashSet::new(),
        }
    }

    /// Consume one stdout chunk and return the events it completed. A chunk may
    /// split a line anywhere, including inside a multi-byte character, so the
    /// tail is kept as bytes and decoded per finished line.
    pub(crate) fn feed(&mut self, chunk: &[u8]) -> Vec<StructuredEvent> {
        let mut events = Vec::new();
        for &byte in chunk {
            if byte == b'\n' {
                if self.skipping {
                    // The oversized line ends here; it was already reported.
                    self.skipping = false;
                    self.buffer.clear();
                    continue;
                }
                let line = std::mem::take(&mut self.buffer);
                self.handle_line(line, &mut events);
                continue;
            }
            if self.skipping {
                continue;
            }
            self.buffer.push(byte);
            if self.buffer.len() > MAX_EVENT_LINE_BYTES {
                self.buffer.clear();
                self.skipping = true;
                let event = self.event(
                    KIND_ERROR,
                    format!(
                        "Dropped one output line longer than {} KiB",
                        MAX_EVENT_LINE_BYTES / 1024
                    ),
                    None,
                );
                events.push(event);
            }
        }
        events
    }

    /// Flush the last line when the stream ended without a trailing newline.
    pub(crate) fn finish(&mut self) -> Vec<StructuredEvent> {
        let mut events = Vec::new();
        if self.skipping {
            self.skipping = false;
            self.buffer.clear();
            return events;
        }
        if !self.buffer.is_empty() {
            let line = std::mem::take(&mut self.buffer);
            self.handle_line(line, &mut events);
        }
        events
    }

    fn handle_line(&mut self, mut line: Vec<u8>, out: &mut Vec<StructuredEvent>) {
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let value = match serde_json::from_str::<Value>(trimmed) {
            Ok(value) if value.is_object() => value,
            // codex interleaves plain text with its JSONL, and a truncated or
            // corrupt line is not an error the task should fail on.
            _ => {
                let event = self.event(KIND_RAW, summarise_text(trimmed), None);
                out.push(event);
                return;
            }
        };
        match self.format {
            StreamFormat::Text => {
                let event = self.event(KIND_RAW, summarise_text(trimmed), None);
                out.push(event);
            }
            StreamFormat::CodexJson => self.codex_event(value, out),
            StreamFormat::PiJson => self.pi_event(value, out),
            StreamFormat::ClaudeStreamJson | StreamFormat::QoderStreamJson => {
                self.claude_event(value, out)
            }
            StreamFormat::CursorStreamJson => self.cursor_event(value, out),
        }
    }

    fn event(
        &mut self,
        kind: &str,
        text: impl Into<String>,
        data: Option<Value>,
    ) -> StructuredEvent {
        self.seq += 1;
        StructuredEvent {
            seq: self.seq,
            at: now_millis(),
            kind: kind.to_string(),
            text: text.into(),
            data,
        }
    }

    /// codex `exec --json` frames. `item.updated` is deliberately silent: the
    /// body was already streamed by `item.started`/`item.completed`, and the
    /// update only carries progress.
    fn codex_event(&mut self, value: Value, out: &mut Vec<StructuredEvent>) {
        match value.get("type").and_then(Value::as_str) {
            Some("thread.started") => {
                let id = string_at(&value, &["thread_id", "threadId", "id"]);
                let text = match id {
                    Some(id) => format!("session {id} started"),
                    None => "session started".to_string(),
                };
                let event = self.event(KIND_SESSION, text, Some(value));
                out.push(event);
            }
            Some("turn.started") => {
                let event = self.event(KIND_NOTICE, "turn started", None);
                out.push(event);
            }
            Some("turn.completed") => {
                let usage = value.get("usage").cloned().unwrap_or(Value::Null);
                let text = usage_summary(&usage, "tokens");
                let event = self.event(KIND_USAGE, text, Some(usage));
                out.push(event);
            }
            Some("turn.failed") | Some("error") | Some("stream_error") => {
                let text = error_message(&value);
                let event = self.event(KIND_ERROR, text, Some(value));
                out.push(event);
            }
            Some("item.completed") => {
                let item = value.get("item").cloned().unwrap_or(Value::Null);
                self.codex_item(item, out);
            }
            Some("item.started") | Some("item.updated") => {}
            _ => {
                let event = self.event(KIND_RAW, summarise_value(&value), None);
                out.push(event);
            }
        }
    }

    fn codex_item(&mut self, item: Value, out: &mut Vec<StructuredEvent>) {
        let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
        match item_type {
            "agent_message" => {
                let text = string_at(&item, &["text"]).unwrap_or_default();
                if !text.is_empty() {
                    let event = self.event(KIND_MESSAGE, text, None);
                    out.push(event);
                }
            }
            "reasoning" => {
                let text = string_at(&item, &["text"]).unwrap_or_default();
                if !text.is_empty() {
                    let event = self.event(KIND_REASONING, text, None);
                    out.push(event);
                }
            }
            "command_execution" => {
                let command = string_at(&item, &["command"]).unwrap_or_default();
                let status = string_at(&item, &["status"]).unwrap_or_default();
                let exit_code = item.get("exit_code").cloned().unwrap_or(Value::Null);
                let mut text = truncate_text(&command, TOOL_TEXT_CHARS);
                if !status.is_empty() {
                    text.push_str(&format!(" ({status})"));
                }
                let event = self.event(
                    KIND_TOOL,
                    text,
                    Some(json!({
                        "command": command,
                        "status": status,
                        "exitCode": exit_code,
                    })),
                );
                out.push(event);
            }
            "file_change" => {
                let changes = item.get("changes").cloned().unwrap_or(Value::Null);
                let paths = changes
                    .as_array()
                    .map(|changes| {
                        changes
                            .iter()
                            .filter_map(|change| string_at(change, &["path"]))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let text = if paths.is_empty() {
                    "file change".to_string()
                } else {
                    truncate_text(&paths.join(", "), TOOL_TEXT_CHARS)
                };
                let event = self.event(KIND_TOOL, text, Some(changes));
                out.push(event);
            }
            "mcp_tool_call" => {
                let server = string_at(&item, &["server"]).unwrap_or_default();
                let tool = string_at(&item, &["tool"]).unwrap_or_default();
                let text = match (server.is_empty(), tool.is_empty()) {
                    (false, false) => format!("{server}.{tool}"),
                    (true, false) => tool,
                    _ => "mcp tool call".to_string(),
                };
                let event = self.event(KIND_TOOL, text, Some(item));
                out.push(event);
            }
            "web_search" => {
                let query = string_at(&item, &["query"]).unwrap_or_default();
                let text = truncate_text(&query, TOOL_TEXT_CHARS);
                let event = self.event(KIND_TOOL, text, Some(item));
                out.push(event);
            }
            "todo_list" => {
                let count = item
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|items| items.len())
                    .unwrap_or(0);
                let event = self.event(
                    KIND_TOOL,
                    format!("todo list ({count} items)"),
                    Some(item),
                );
                out.push(event);
            }
            other => {
                let text = if other.is_empty() {
                    summarise_value(&item)
                } else {
                    format!("{other}: {}", summarise_value(&item))
                };
                let event = self.event(KIND_RAW, text, None);
                out.push(event);
            }
        }
    }

    /// pi `--mode json` events. Text deltas are streamed from
    /// `message_update`; `message_end` only adds what the deltas did not cover
    /// (and the whole message when a provider sent no deltas at all).
    fn pi_event(&mut self, value: Value, out: &mut Vec<StructuredEvent>) {
        match value.get("type").and_then(Value::as_str) {
            Some("session") => {
                let id = string_at(&value, &["id"]).unwrap_or_default();
                let text = if id.is_empty() {
                    "session started".to_string()
                } else {
                    format!("session {id} started")
                };
                let event = self.event(KIND_SESSION, text, Some(value));
                out.push(event);
            }
            Some("message_start") => {
                self.live_text.clear();
            }
            Some("message_update") => {
                let update = match value.get("assistantMessageEvent") {
                    Some(update) => update.clone(),
                    None => {
                        let event = self.event(KIND_RAW, summarise_value(&value), None);
                        out.push(event);
                        return;
                    }
                };
                match update.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        let delta = string_at(&update, &["delta"]).unwrap_or_default();
                        if !delta.is_empty() {
                            self.live_text.push_str(&delta);
                            let event = self.event(KIND_MESSAGE, delta, None);
                            out.push(event);
                        }
                    }
                    Some("thinking_delta") => {
                        let delta = string_at(&update, &["delta"]).unwrap_or_default();
                        if !delta.is_empty() {
                            let event = self.event(KIND_REASONING, delta, None);
                            out.push(event);
                        }
                    }
                    Some("toolcall_start") => {
                        let name = string_at(&update, &["toolName"]).unwrap_or_default();
                        let id = string_at(&update, &["id"]).unwrap_or_default();
                        let text = if name.is_empty() {
                            "tool call".to_string()
                        } else {
                            name.clone()
                        };
                        let event =
                            self.event(KIND_TOOL, text, Some(json!({"tool": name, "id": id})));
                        out.push(event);
                    }
                    _ => {}
                }
            }
            Some("message_end") => {
                let message = value.get("message").cloned().unwrap_or(Value::Null);
                if message.get("role").and_then(Value::as_str) == Some("assistant") {
                    let full = assistant_text(&message);
                    let remaining = if self.live_text.is_empty() {
                        full.clone()
                    } else if full.starts_with(&self.live_text) {
                        full[self.live_text.len()..].to_string()
                    } else {
                        String::new()
                    };
                    if !remaining.is_empty() {
                        let event = self.event(KIND_MESSAGE, remaining, Some(message.clone()));
                        out.push(event);
                    }
                }
                self.live_text.clear();
            }
            Some("tool_execution_start") => {
                let name = string_at(&value, &["toolName"]).unwrap_or_default();
                let text = if name.is_empty() {
                    "tool call".to_string()
                } else {
                    name.clone()
                };
                let data = json!({
                    "tool": name,
                    "toolCallId": string_at(&value, &["toolCallId"]).unwrap_or_default(),
                    "status": "started",
                });
                let event = self.event(KIND_TOOL, text, Some(data));
                out.push(event);
            }
            Some("tool_execution_end") => {
                let name = string_at(&value, &["toolName"]).unwrap_or_default();
                let is_error = value
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let text = if name.is_empty() {
                    "tool call".to_string()
                } else {
                    name.clone()
                };
                let data = json!({
                    "tool": name,
                    "toolCallId": string_at(&value, &["toolCallId"]).unwrap_or_default(),
                    "status": if is_error { "error" } else { "completed" },
                });
                let event = self.event(KIND_TOOL, text, Some(data));
                out.push(event);
            }
            Some("agent_end") => {
                let event = self.event(KIND_NOTICE, "agent finished", None);
                out.push(event);
            }
            Some("auto_retry_start") => {
                let attempt = value.get("attempt").and_then(Value::as_u64).unwrap_or(0);
                let max = value
                    .get("maxAttempts")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let error = string_at(&value, &["errorMessage"]).unwrap_or_default();
                let text = if error.is_empty() {
                    format!("retrying ({attempt}/{max})")
                } else {
                    format!("retrying ({attempt}/{max}): {error}")
                };
                let event = self.event(KIND_NOTICE, text, None);
                out.push(event);
            }
            Some("auto_retry_end") => {
                let success = value
                    .get("success")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if success {
                    let event = self.event(KIND_NOTICE, "retry succeeded", None);
                    out.push(event);
                } else {
                    let text = string_at(&value, &["finalError"])
                        .unwrap_or_else(|| "retry failed".to_string());
                    let event = self.event(KIND_ERROR, text, Some(value));
                    out.push(event);
                }
            }
            Some("agent_start") | Some("turn_start") | Some("turn_end") => {}
            _ => {
                let event = self.event(KIND_RAW, summarise_value(&value), None);
                out.push(event);
            }
        }
    }

    /// Tool-use blocks in a claude/qoder assistant message. `id` deduplicates a
    /// message that is repeated across frames; `input` is kept structured so
    /// the renderer can show the arguments without re-parsing the text.
    fn claude_tools(&mut self, message: &Value, out: &mut Vec<StructuredEvent>) {
        let Some(blocks) = message.get("content").and_then(Value::as_array) else {
            return;
        };
        for block in blocks {
            if block.get("type").and_then(Value::as_str) != Some("tool_use") {
                continue;
            }
            let id = string_at(block, &["id"]).unwrap_or_default();
            if !id.is_empty() && !self.seen_tool_ids.insert(id.clone()) {
                continue;
            }
            let name = string_at(block, &["name"]).unwrap_or_default();
            let text = if name.is_empty() {
                "tool call".to_string()
            } else {
                truncate_text(&name, TOOL_TEXT_CHARS)
            };
            let input = block.get("input").cloned().unwrap_or(Value::Null);
            let event = self.event(
                KIND_TOOL,
                text,
                Some(json!({ "tool": name, "id": id, "input": input })),
            );
            out.push(event);
        }
    }

    /// claude/qoder `stream-json` frames.
    fn claude_event(&mut self, value: Value, out: &mut Vec<StructuredEvent>) {
        match value.get("type").and_then(Value::as_str) {
            Some("system") => {
                if value.get("subtype").and_then(Value::as_str) == Some("init") {
                    let model = string_at(&value, &["model"]).unwrap_or_default();
                    let text = if model.is_empty() {
                        "session started".to_string()
                    } else {
                        format!("session started ({model})")
                    };
                    let event = self.event(KIND_SESSION, text, Some(value));
                    out.push(event);
                }
            }
            Some("stream_event") => {
                let inner = match value.get("event") {
                    Some(inner) => inner.clone(),
                    None => return,
                };
                match inner.get("type").and_then(Value::as_str) {
                    Some("message_start") => self.live_text.clear(),
                    Some("content_block_delta") => {
                        let delta = inner.get("delta").cloned().unwrap_or(Value::Null);
                        match delta.get("type").and_then(Value::as_str) {
                            Some("text_delta") => {
                                let text = string_at(&delta, &["text"]).unwrap_or_default();
                                if !text.is_empty() {
                                    self.live_text.push_str(&text);
                                    let event = self.event(KIND_MESSAGE, text, None);
                                    out.push(event);
                                }
                            }
                            Some("thinking_delta") => {
                                let text = string_at(&delta, &["thinking"]).unwrap_or_default();
                                if !text.is_empty() {
                                    let event = self.event(KIND_REASONING, text, None);
                                    out.push(event);
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            Some("assistant") => {
                let message = value.get("message").cloned().unwrap_or(Value::Null);
                let full = assistant_text(&message);
                if !full.is_empty() {
                    let remaining = if self.live_text.is_empty() {
                        full.clone()
                    } else if full.starts_with(&self.live_text) {
                        full[self.live_text.len()..].to_string()
                    } else {
                        String::new()
                    };
                    if !remaining.is_empty() {
                        let event = self.event(KIND_MESSAGE, remaining, None);
                        out.push(event);
                    }
                }
                self.live_text.clear();
                // The full message is also where tool_use blocks appear;
                // without this, claude/qoder runs showed text but no tool
                // steps (cursor has its own `tool_call` frames).
                self.claude_tools(&message, out);
            }
            Some("result") => {
                let text = string_at(&value, &["result"]).unwrap_or_default();
                let data = json!({
                    "subtype": value.get("subtype").cloned().unwrap_or(Value::Null),
                    "isError": value.get("is_error").cloned().unwrap_or(Value::Null),
                    "usage": value.get("usage").cloned().unwrap_or(Value::Null),
                    "totalCostUsd": value.get("total_cost_usd").cloned().unwrap_or(Value::Null),
                    "durationMs": value.get("duration_ms").cloned().unwrap_or(Value::Null),
                });
                let event = self.event(KIND_RESULT, text, Some(data));
                out.push(event);
            }
            Some("error") => {
                let text = error_message(&value);
                let event = self.event(KIND_ERROR, text, Some(value));
                out.push(event);
            }
            Some("user") => {
                // Tool results; the tool events already carry what matters.
            }
            _ => {
                let event = self.event(KIND_RAW, summarise_value(&value), None);
                out.push(event);
            }
        }
    }

    /// cursor-agent frames. Text arrives as individual `assistant` deltas and,
    /// once per model call, as an accumulated snapshot of everything that call
    /// said. `live_text` is the text already emitted for the current model call,
    /// so the snapshot only contributes its suffix; a frame that repeats it
    /// exactly is the snapshot and adds nothing.
    fn cursor_event(&mut self, value: Value, out: &mut Vec<StructuredEvent>) {
        match value.get("type").and_then(Value::as_str) {
            Some("system") => {
                if value.get("subtype").and_then(Value::as_str) == Some("init") {
                    let model = string_at(&value, &["model"]).unwrap_or_default();
                    let text = if model.is_empty() {
                        "session started".to_string()
                    } else {
                        format!("session started ({model})")
                    };
                    let event = self.event(KIND_SESSION, text, Some(value));
                    out.push(event);
                }
            }
            Some("assistant") => {
                let message = value.get("message").cloned().unwrap_or(Value::Null);
                let frame = assistant_text(&message);
                if frame.is_empty() {
                    return;
                }
                if frame == self.live_text {
                    // The accumulated snapshot of what was already streamed.
                    return;
                }
                if frame.starts_with(&self.live_text) && frame.len() > self.live_text.len() {
                    let rest = frame[self.live_text.len()..].to_string();
                    self.live_text = frame;
                    let event = self.event(KIND_MESSAGE, rest, None);
                    out.push(event);
                } else {
                    // A plain delta: this call has not seen it yet.
                    self.live_text.push_str(&frame);
                    let event = self.event(KIND_MESSAGE, frame, None);
                    out.push(event);
                }
            }
            Some("thinking") => {
                let subtype = value.get("subtype").and_then(Value::as_str).unwrap_or_default();
                if subtype == "delta" {
                    let text = string_at(&value, &["text"]).unwrap_or_default();
                    if !text.is_empty() {
                        let event = self.event(KIND_REASONING, text, None);
                        out.push(event);
                    }
                }
            }
            Some("tool_call") => {
                let subtype = value.get("subtype").and_then(Value::as_str).unwrap_or_default();
                let call = value.get("tool_call").cloned().unwrap_or(Value::Null);
                let name = string_at(&call, &["name"])
                    .or_else(|| string_at(&call, &["tool"]))
                    .or_else(|| string_at(&value, &["toolName"]))
                    .unwrap_or_default();
                let text = if name.is_empty() {
                    "tool call".to_string()
                } else {
                    name.clone()
                };
                let data = json!({
                    "tool": name,
                    "callId": string_at(&value, &["call_id"]).unwrap_or_default(),
                    "status": subtype,
                });
                let event = self.event(KIND_TOOL, text, Some(data));
                out.push(event);
            }
            Some("usage") => {
                let usage = value.get("usage").cloned().unwrap_or(Value::Null);
                let text = usage_summary(&usage, "tokens");
                let event = self.event(KIND_USAGE, text, Some(usage));
                out.push(event);
                // One model call ended; the next one starts with an empty
                // accumulated text again.
                self.live_text.clear();
            }
            Some("result") => {
                let text = string_at(&value, &["result"]).unwrap_or_default();
                let data = json!({
                    "subtype": value.get("subtype").cloned().unwrap_or(Value::Null),
                    "isError": value.get("is_error").cloned().unwrap_or(Value::Null),
                    "usage": value.get("usage").cloned().unwrap_or(Value::Null),
                    "totalCostUsd": value.get("total_cost_usd").cloned().unwrap_or(Value::Null),
                    "durationMs": value.get("duration_ms").cloned().unwrap_or(Value::Null),
                });
                let event = self.event(KIND_RESULT, text, Some(data));
                out.push(event);
            }
            Some("error") => {
                let text = error_message(&value);
                let event = self.event(KIND_ERROR, text, Some(value));
                out.push(event);
            }
            Some("user") => {}
            _ => {
                let event = self.event(KIND_RAW, summarise_value(&value), None);
                out.push(event);
            }
        }
    }
}

/// `<task>/events.jsonl` writer. Buffered like `LogFile`, with an independent
/// budget: when the budget is spent one `notice` event says so and the file
/// stops growing. A spent budget is *not* a task failure — the CLI itself may
/// still succeed — so [`Self::budget_reached`] reports it separately from the
/// real write errors [`Self::finish`] returns. A failed write is never a panic.
pub(crate) struct EventLog {
    path: String,
    file: BufWriter<fs::File>,
    written: u64,
    limit: u64,
    last_seq: u64,
    error: Option<String>,
    stopped: bool,
    budget_spent: bool,
}

impl EventLog {
    pub(crate) fn open(path: &str, limit: u64) -> Result<Self, String> {
        let file = fs::OpenOptions::new()
            .append(true)
            .open(path)
            .map_err(|error| format!("Could not open the task event log {path}: {error}"))?;
        Ok(Self {
            path: path.to_string(),
            file: BufWriter::new(file),
            written: 0,
            limit,
            last_seq: 0,
            error: None,
            stopped: false,
            budget_spent: false,
        })
    }

    /// True once the byte budget was spent and only the notice event was
    /// appended. The task may still have succeeded; this is reported in the text
    /// log and visible as the last event, not as an `io_error`.
    pub(crate) fn budget_reached(&self) -> bool {
        self.budget_spent
    }

    /// Append one event. Returns false once this log can no longer accept
    /// events; a real failure is kept for [`Self::finish`], a spent budget is
    /// reported by [`Self::budget_reached`].
    pub(crate) fn write(&mut self, event: &StructuredEvent) -> bool {
        if self.stopped {
            return false;
        }
        let mut line = match serde_json::to_vec(event) {
            Ok(line) => line,
            Err(error) => {
                self.error = Some(format!(
                    "Could not encode an event for the task event log {}: {error}",
                    self.path
                ));
                self.stopped = true;
                return false;
            }
        };
        line.push(b'\n');
        if self.written + line.len() as u64 > self.limit {
            self.stopped = true;
            self.budget_spent = true;
            self.write_budget_notice();
            return false;
        }
        match self.file.write_all(&line) {
            Ok(()) => {
                self.written += line.len() as u64;
                self.last_seq = event.seq;
                true
            }
            Err(error) => {
                self.error = Some(format!(
                    "Could not write the task event log {}: {error}",
                    self.path
                ));
                self.stopped = true;
                false
            }
        }
    }

    /// The single event that marks a spent budget. It is written with the next
    /// seq so a reader sees the break as a gap and reports `truncated`.
    fn write_budget_notice(&mut self) {
        let notice = StructuredEvent {
            seq: self.last_seq + 1,
            at: now_millis(),
            kind: KIND_NOTICE.to_string(),
            text: "event log budget reached; later events were not stored".to_string(),
            data: None,
        };
        let Ok(mut line) = serde_json::to_vec(&notice) else {
            return;
        };
        line.push(b'\n');
        if self.file.write_all(&line).is_ok() {
            self.written += line.len() as u64;
            self.last_seq = notice.seq;
        }
    }

    /// Make the appended events readable through another handle while the task
    /// still runs; the first failure is kept for [`Self::finish`].
    pub(crate) fn flush(&mut self) -> bool {
        if self.error.is_some() {
            return false;
        }
        match self.file.flush() {
            Ok(()) => true,
            Err(error) => {
                self.error = Some(format!(
                    "Could not flush the task event log {}: {error}",
                    self.path
                ));
                false
            }
        }
    }

    /// Flush the buffered tail and return the first failure seen by this log.
    pub(crate) fn finish(&mut self) -> Option<String> {
        if let Err(error) = self.file.flush() {
            if self.error.is_none() {
                self.error = Some(format!(
                    "Could not flush the task event log {}: {error}",
                    self.path
                ));
            }
        }
        self.error.take()
    }
}

/// One page of task events plus what the caller needs to poll again.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskEventsPage {
    pub events: Vec<StructuredEvent>,
    /// The seq to pass as `since` on the next poll.
    pub next: u64,
    /// Some seq in the requested range was not returned (the read window starts
    /// after it, or `limit` cut it off).
    pub truncated: bool,
    /// `events.jsonl` exists. A task created before stage 2 has no file, which
    /// is different from a file that exists with no events. (The command layer
    /// also answers `false` for a task with no structured adapter, even though
    /// the repository pre-creates the file.)
    pub available: bool,
}

/// Read the events after `since` for one task.
///
/// Only the last [`EVENTS_READ_WINDOW`] bytes of the file are read, so a poll
/// stays cheap even when the log is at its 8 MiB budget. The first line of that
/// window is skipped when the window did not start at the file's beginning (it
/// is very likely a partial line), and `truncated` is set when the requested
/// range reaches further back than the window. `limit` is clamped to
/// `1..=`[`MAX_EVENTS_LIMIT`]; the first matching events are returned so `next`
/// advances and the caller can page forward.
///
/// A missing file answers `available: false` with an empty page (a task that
/// predates this feature). Any other read error is the error.
pub(crate) fn read_task_events(
    root: &Path,
    id: &str,
    since: u64,
    limit: usize,
) -> Result<TaskEventsPage, String> {
    validate_task_id(id)?;
    let limit = limit.clamp(1, MAX_EVENTS_LIMIT);
    let path = root.join(id).join(EVENTS_LOG);
    let mut file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(TaskEventsPage {
                events: Vec::new(),
                next: since,
                truncated: false,
                available: false,
            });
        }
        Err(error) => {
            return Err(format!(
                "Could not read the task event log {}: {error}",
                path.display()
            ))
        }
    };
    let length = file
        .metadata()
        .map_err(|error| {
            format!(
                "Could not read the task event log {}: {error}",
                path.display()
            )
        })?
        .len();
    let window_start = length.saturating_sub(EVENTS_READ_WINDOW);
    file.seek(SeekFrom::Start(window_start)).map_err(|error| {
        format!(
            "Could not read the task event log {}: {error}",
            path.display()
        )
    })?;
    let mut tail = Vec::new();
    file.take(EVENTS_READ_WINDOW)
        .read_to_end(&mut tail)
        .map_err(|error| {
            format!(
                "Could not read the task event log {}: {error}",
                path.display()
            )
        })?;
    // A window that starts mid-file begins mid-line; that first fragment is not
    // a record, so drop through its newline.
    let tail = if window_start > 0 {
        match tail.iter().position(|byte| *byte == b'\n') {
            Some(end) => &tail[end + 1..],
            None => &tail[tail.len()..],
        }
    } else {
        &tail[..]
    };

    let mut first_seq = None;
    let mut matching: Vec<StructuredEvent> = Vec::new();
    for line in tail.split(|byte| *byte == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        // A corrupt line is skipped rather than failing the poll: the rest of
        // the events are still readable.
        let Ok(event) = serde_json::from_slice::<StructuredEvent>(line) else {
            continue;
        };
        if first_seq.is_none() {
            first_seq = Some(event.seq);
        }
        if event.seq > since {
            matching.push(event);
        }
    }
    // A window that did not cover the file can only be reported as truncated
    // when the requested range reaches before the first event it could see.
    let mut truncated = window_start > 0 && first_seq.is_some_and(|first| since.saturating_add(1) < first);
    if matching.len() > limit {
        matching.truncate(limit);
        truncated = true;
    }
    let next = matching.last().map(|event| event.seq).unwrap_or(since);
    Ok(TaskEventsPage {
        events: matching,
        next,
        truncated,
        available: true,
    })
}

/// Concatenated text blocks of an assistant/claude message.
fn assistant_text(message: &Value) -> String {
    let mut text = String::new();
    if let Some(blocks) = message.get("content").and_then(Value::as_array) {
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(part) = block.get("text").and_then(Value::as_str) {
                        text.push_str(part);
                    }
                }
                _ => {}
            }
        }
    }
    text
}

/// First non-empty string among `keys` on `value`.
fn string_at(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// Human-readable error text from any of the shapes the CLIs use.
fn error_message(value: &Value) -> String {
    if let Some(message) = string_at(value, &["message", "errorMessage", "finalError"]) {
        return truncate_text(&message, RAW_TEXT_CHARS);
    }
    if let Some(error) = value.get("error") {
        if let Some(message) = string_at(error, &["message"]) {
            return truncate_text(&message, RAW_TEXT_CHARS);
        }
        if let Some(message) = error.as_str() {
            if !message.is_empty() {
                return truncate_text(message, RAW_TEXT_CHARS);
            }
        }
    }
    summarise_value(value)
}

/// `in 10, out 20, total 30` style summary of a usage object, tolerant of the
/// snake_case and camelCase spellings the CLIs use.
fn usage_summary(usage: &Value, label: &str) -> String {
    let number = |keys: &[&str]| -> Option<u64> {
        for key in keys {
            if let Some(value) = usage.get(*key) {
                if let Some(number) = value.as_u64() {
                    return Some(number);
                }
            }
        }
        None
    };
    let mut parts = Vec::new();
    if let Some(input) = number(&["input_tokens", "inputTokens", "input"]) {
        parts.push(format!("in {input}"));
    }
    if let Some(output) = number(&["output_tokens", "outputTokens", "output"]) {
        parts.push(format!("out {output}"));
    }
    if let Some(total) = number(&["total_tokens", "totalTokens", "total"]) {
        parts.push(format!("total {total}"));
    }
    if parts.is_empty() {
        label.to_string()
    } else {
        format!("{label}: {}", parts.join(", "))
    }
}

/// A short single-line JSON summary for an unstructured frame.
fn summarise_value(value: &Value) -> String {
    match serde_json::to_string(value) {
        Ok(text) => truncate_text(&text, RAW_TEXT_CHARS),
        Err(_) => "unstructured event".to_string(),
    }
}

/// A short single-line form of raw stdout text.
fn summarise_text(text: &str) -> String {
    truncate_text(text, RAW_TEXT_CHARS)
}

/// Cut `text` at `limit` characters and flatten control characters so one
/// event's text stays one readable line.
fn truncate_text(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut count = 0;
    for character in text.chars() {
        if count >= limit {
            out.push('…');
            break;
        }
        count += 1;
        match character {
            '\n' | '\t' => out.push(' '),
            other if other.is_control() => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parser(format: StreamFormat) -> StreamParser {
        StreamParser::new(format)
    }

    fn kinds(events: &[StructuredEvent]) -> Vec<&str> {
        events.iter().map(|event| event.kind.as_str()).collect()
    }

    fn texts(events: &[StructuredEvent]) -> Vec<&str> {
        events.iter().map(|event| event.text.as_str()).collect()
    }

    #[test]
    fn lines_split_across_chunks_and_crlf_are_one_event() {
        let mut parser = parser(StreamFormat::CodexJson);
        assert!(parser.feed(br#"{"type":"thread.star"#).is_empty());
        let events = parser.feed(b"ted\",\"thread_id\":\"t1\"}\r\n");
        assert_eq!(kinds(&events), ["session"], "{events:?}");
        assert!(events[0].text.contains("t1"), "{events:?}");
        let events = parser.feed(b"{\"type\":\"turn.started\"}\n{\"type\":");
        assert_eq!(kinds(&events), ["notice"], "{events:?}");
        let events = parser.finish();
        // The last line has no newline and is not valid JSON: a raw event.
        assert_eq!(kinds(&events), ["raw"], "{events:?}");
    }

    #[test]
    fn seq_starts_at_one_and_increases_monotonically() {
        let mut parser = parser(StreamFormat::CodexJson);
        let events = parser.feed(
            b"{\"type\":\"thread.started\",\"thread_id\":\"t\"}\n\
              {\"type\":\"turn.started\"}\n\
              {\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":1}}\n",
        );
        assert_eq!(
            events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert_eq!(
            kinds(&events),
            ["session", "notice", "usage"],
            "{events:?}"
        );
    }

    #[test]
    fn non_json_lines_become_raw_events_and_never_panic() {
        let mut parser = parser(StreamFormat::CodexJson);
        let events = parser.feed(
            b"plain diagnostic text\n\
              not json at all\n\
              {\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"hi\"}}\n",
        );
        assert_eq!(kinds(&events), ["raw", "raw", "message"], "{events:?}");
        assert_eq!(texts(&events)[0], "plain diagnostic text");
        assert_eq!(texts(&events)[2], "hi");
        // Invalid UTF-8 is replaced, not rejected.
        let events = parser.feed(b"\xff\xfe stray\n");
        assert_eq!(kinds(&events), ["raw"], "{events:?}");
    }

    #[test]
    fn an_oversized_line_is_dropped_once_and_the_parser_continues() {
        let mut parser = parser(StreamFormat::CodexJson);
        let mut chunk = vec![b'x'; MAX_EVENT_LINE_BYTES + 1024];
        chunk.push(b'\n');
        chunk.extend_from_slice(b"{\"type\":\"turn.started\"}\n");
        let events = parser.feed(&chunk);
        assert_eq!(kinds(&events), ["error", "notice"], "{events:?}");
        assert!(events[0].text.contains("longer than"), "{events:?}");
    }

    #[test]
    fn codex_items_map_to_their_event_kinds() {
        let mut parser = parser(StreamFormat::CodexJson);
        let events = parser.feed(
            br#"{"type":"thread.started","thread_id":"t1"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"hello"}}
{"type":"item.completed","item":{"id":"i2","type":"reasoning","text":"thinking"}}
{"type":"item.completed","item":{"id":"i3","type":"command_execution","command":"ls -la","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"id":"i4","type":"file_change","changes":[{"path":"a.rs","kind":"update"}]}}
{"type":"item.completed","item":{"id":"i5","type":"mcp_tool_call","server":"srv","tool":"read"}}
{"type":"item.completed","item":{"id":"i6","type":"web_search","query":"rust"}}
{"type":"item.completed","item":{"id":"i7","type":"todo_list","items":[{"text":"a","completed":false}]}}
{"type":"item.updated","item":{"id":"i1","type":"agent_message","text":"hello"}}
{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30}}
{"type":"error","message":"boom"}
"#,
        );
        assert_eq!(
            kinds(&events),
            [
                "session", "notice", "message", "reasoning", "tool", "tool", "tool", "tool",
                "tool", "usage", "error"
            ],
            "{events:?}"
        );
        // item.updated must not repeat the body.
        assert_eq!(
            events
                .iter()
                .filter(|event| event.text == "hello")
                .count(),
            1
        );
        let command = &events[4];
        assert_eq!(command.text, "ls -la (completed)");
        assert_eq!(command.data.as_ref().unwrap()["exitCode"], 0);
        assert_eq!(command.data.as_ref().unwrap()["status"], "completed");
        assert!(events[9].text.contains("in 10"), "{events:?}");
        assert!(events[9].text.contains("out 20"), "{events:?}");
        assert_eq!(events[10].text, "boom");
    }

    #[test]
    fn codex_unknown_items_and_frames_stay_raw() {
        let mut parser = parser(StreamFormat::CodexJson);
        let events = parser.feed(
            b"{\"type\":\"item.completed\",\"item\":{\"type\":\"future_thing\",\"x\":1}}\n\
              {\"type\":\"future.frame\",\"x\":1}\n",
        );
        assert_eq!(kinds(&events), ["raw", "raw"], "{events:?}");
        assert!(events[0].text.contains("future_thing"), "{events:?}");
    }

    #[test]
    fn pi_streams_deltas_and_only_adds_the_missing_tail_at_message_end() {
        let mut parser = parser(StreamFormat::PiJson);
        let events = parser.feed(
            br#"{"type":"session","id":"s1","cwd":"/tmp"}
{"type":"message_start","message":{"role":"assistant"}}
{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hel"}}
{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"plan"}}
{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","id":"c1","toolName":"bash"}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]}}
"#,
        );
        assert_eq!(
            kinds(&events),
            ["session", "message", "reasoning", "tool", "message"],
            "{events:?}"
        );
        // "Hel" was streamed, so message_end only adds "lo".
        assert_eq!(texts(&events), ["session s1 started", "Hel", "plan", "bash", "lo"]);
    }

    #[test]
    fn pi_message_end_without_deltas_emits_the_whole_message() {
        let mut parser = parser(StreamFormat::PiJson);
        let events = parser.feed(
            b"{\"type\":\"message_end\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"whole\"}]}}\n",
        );
        assert_eq!(kinds(&events), ["message"], "{events:?}");
        assert_eq!(events[0].text, "whole");
    }

    #[test]
    fn pi_tool_retry_and_agent_end_events_are_mapped() {
        let mut parser = parser(StreamFormat::PiJson);
        let events = parser.feed(
            br#"{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{}}
{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{},"isError":true}
{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":10,"errorMessage":"rate limit"}
{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"gave up"}
{"type":"agent_end","messages":[]}
"#,
        );
        assert_eq!(
            kinds(&events),
            ["tool", "tool", "notice", "error", "notice"],
            "{events:?}"
        );
        assert_eq!(events[1].data.as_ref().unwrap()["status"], "error");
        assert_eq!(events[3].text, "gave up");
    }

    #[test]
    fn claude_deltas_suppress_the_duplicate_assistant_body() {
        let mut parser = parser(StreamFormat::ClaudeStreamJson);
        let events = parser.feed(
            br#"{"type":"system","subtype":"init","model":"claude-sonnet","session_id":"s1"}
{"type":"stream_event","event":{"type":"message_start"}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi "}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"there"}}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hi there"}]}}
{"type":"result","subtype":"success","result":"Hi there","is_error":false,"total_cost_usd":0.01,"usage":{"input_tokens":5}}
"#,
        );
        assert_eq!(
            kinds(&events),
            ["session", "message", "reasoning", "message", "result"],
            "{events:?}"
        );
        assert_eq!(texts(&events)[1..4], ["Hi ", "hmm", "there"]);
        let result = &events[4];
        assert_eq!(result.text, "Hi there");
        let data = result.data.as_ref().unwrap();
        assert_eq!(data["totalCostUsd"], 0.01);
        assert_eq!(data["usage"]["input_tokens"], 5);
    }

    #[test]
    fn claude_without_partial_messages_emits_the_assistant_body_once() {
        let mut parser = parser(StreamFormat::QoderStreamJson);
        let events = parser.feed(
            b"{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"full answer\"}]}}\n\
              {\"type\":\"result\",\"subtype\":\"success\",\"result\":\"full answer\"}\n",
        );
        assert_eq!(kinds(&events), ["message", "result"], "{events:?}");
        assert_eq!(events[0].text, "full answer");
    }

    #[test]
    fn claude_tool_use_blocks_become_tool_events_once() {
        let mut parser = parser(StreamFormat::ClaudeStreamJson);
        let events = parser.feed(
            br#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Running it"},{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"Read","input":{"path":"a.txt"}}]}}
"#,
        );
        assert_eq!(
            kinds(&events),
            ["message", "tool", "tool"],
            "{events:?}"
        );
        assert_eq!(events[1].text, "Bash");
        assert_eq!(events[1].data.as_ref().unwrap()["input"]["command"], "ls");
        assert_eq!(events[2].text, "Read");
    }

    #[test]
    fn claude_error_and_unknown_frames_are_mapped() {
        let mut parser = parser(StreamFormat::ClaudeStreamJson);
        let events = parser.feed(
            b"{\"type\":\"error\",\"error\":{\"message\":\"api down\"}}\n\
              {\"type\":\"mystery\"}\n\
              {\"type\":\"user\",\"message\":{\"role\":\"user\"}}\n",
        );
        assert_eq!(kinds(&events), ["error", "raw"], "{events:?}");
        assert_eq!(events[0].text, "api down");
    }

    #[test]
    fn cursor_deltas_and_the_accumulated_snapshot_are_not_duplicated() {
        let mut parser = parser(StreamFormat::CursorStreamJson);
        let events = parser.feed(
            br#"{"type":"system","subtype":"init","model":"Grok","session_id":"s1"}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hel"}]},"timestamp_ms":1}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"lo"}]},"timestamp_ms":2}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]}}
{"type":"thinking","subtype":"delta","text":"pondering"}
{"type":"tool_call","subtype":"started","call_id":"c1","tool_call":{"name":"Shell"}}
{"type":"usage","subtype":"model_call","usage":{"inputTokens":3,"outputTokens":4}}
{"type":"result","subtype":"success","result":"Hello","is_error":false}
"#,
        );
        assert_eq!(
            kinds(&events),
            ["session", "message", "message", "reasoning", "tool", "usage", "result"],
            "{events:?}"
        );
        assert_eq!(texts(&events)[1..3], ["Hel", "lo"]);
        assert!(events[5].text.contains("in 3"), "{events:?}");
    }

    #[test]
    fn cursor_snapshot_starting_a_message_emits_it_once() {
        let mut parser = parser(StreamFormat::CursorStreamJson);
        let events = parser.feed(
            b"{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"whole\"}]}}\n\
              {\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"whole\"}]}}\n",
        );
        assert_eq!(kinds(&events), ["message"], "{events:?}");
        assert_eq!(events[0].text, "whole");
    }

    #[test]
    fn event_texts_are_bounded_and_flat() {
        let long = format!("{}{}", "x".repeat(RAW_TEXT_CHARS + 100), "\n\tsecond");
        let raw = summarise_text(&long);
        assert!(raw.ends_with('…'), "{raw}");
        assert!(!raw.contains('\n'), "{raw}");
        assert!(raw.len() <= RAW_TEXT_CHARS + 4, "{raw}");
    }

    fn test_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-events-test-{label}-{}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir_all(&dir).expect("test directory");
        dir
    }

    fn event(seq: u64, text: &str) -> StructuredEvent {
        StructuredEvent {
            seq,
            at: 1,
            kind: KIND_MESSAGE.to_string(),
            text: text.to_string(),
            data: None,
        }
    }

    fn write_events(root: &Path, id: &str, events: &[StructuredEvent]) {
        let dir = root.join(id);
        fs::create_dir_all(&dir).expect("task directory");
        let mut body = String::new();
        for event in events {
            body.push_str(&serde_json::to_string(event).expect("event"));
            body.push('\n');
        }
        fs::write(dir.join(EVENTS_LOG), body).expect("events file");
    }

    #[test]
    fn an_event_log_writes_json_lines_and_reports_its_budget() {
        let root = test_dir("budget");
        let path = root.join("events.jsonl");
        fs::write(&path, b"").expect("events file");
        let mut log = EventLog::open(path.to_str().unwrap(), 200).expect("log must open");
        let mut written = 0;
        for seq in 1..=50 {
            if log.write(&event(seq, "some message text that takes up budget")) {
                written += 1;
            }
        }
        assert!(written > 0, "the small budget still accepts one event");
        assert!(written < 50, "the budget must stop the file growing");
        assert!(log.budget_reached());
        // A spent budget is not a write failure: the task can still succeed.
        assert_eq!(log.finish(), None);
        let body = fs::read_to_string(&path).expect("events file");
        let mut parsed = Vec::new();
        for line in body.lines() {
            parsed.push(serde_json::from_str::<StructuredEvent>(line).expect("valid line"));
        }
        assert_eq!(parsed.len(), written + 1, "one budget notice is appended");
        let last = parsed.last().unwrap();
        assert_eq!(last.kind, KIND_NOTICE);
        assert!(last.text.contains("budget"), "{last:?}");
        assert_eq!(last.seq, parsed[parsed.len() - 2].seq + 1);
        // The event after the notice is refused without touching the file.
        assert!(!log.write(&event(99, "late")));
        assert_eq!(
            fs::read_to_string(&path).expect("events file").lines().count(),
            written + 1
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_event_log_within_budget_is_readable_after_flush() {
        let root = test_dir("flush");
        let path = root.join("events.jsonl");
        fs::write(&path, b"").expect("events file");
        let mut log = EventLog::open(path.to_str().unwrap(), EVENTS_LOG_BUDGET).expect("open");
        assert!(log.write(&event(1, "one")));
        assert!(log.flush());
        // A second handle sees the event while the writer is still open.
        let body = fs::read_to_string(&path).expect("events file");
        assert_eq!(body.lines().count(), 1, "{body}");
        assert!(!log.budget_reached());
        assert_eq!(log.finish(), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reading_events_from_a_missing_file_marks_it_unavailable() {
        let root = test_dir("missing");
        let page = read_task_events(&root, "task-404", 0, 10).expect("a missing file is a page");
        assert!(!page.available);
        assert!(page.events.is_empty());
        assert_eq!(page.next, 0);
        assert!(!page.truncated);
        // A task with an empty file is available but has no events.
        write_events(&root, "task-empty", &[]);
        let page = read_task_events(&root, "task-empty", 7, 10).expect("empty page");
        assert!(page.available);
        assert!(page.events.is_empty());
        assert_eq!(page.next, 7);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reading_events_filters_by_since_and_skips_corrupt_lines() {
        let root = test_dir("filter");
        let dir = root.join("task-a");
        fs::create_dir_all(&dir).expect("task dir");
        let mut body = String::new();
        for seq in 1..=5 {
            body.push_str(&serde_json::to_string(&event(seq, &format!("m{seq}"))).unwrap());
            body.push('\n');
        }
        body.push_str("{ not json\n");
        body.push_str("\n");
        body.push_str(&serde_json::to_string(&event(6, "m6")).unwrap());
        body.push('\n');
        fs::write(dir.join(EVENTS_LOG), body).expect("events file");

        let page = read_task_events(&root, "task-a", 3, 200).expect("page");
        assert!(page.available);
        let seqs: Vec<u64> = page.events.iter().map(|event| event.seq).collect();
        assert_eq!(seqs, [4, 5, 6]);
        assert_eq!(page.next, 6);
        assert!(!page.truncated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reading_events_honours_the_limit_and_reports_truncation() {
        let root = test_dir("limit");
        let events: Vec<StructuredEvent> = (1..=20).map(|seq| event(seq, "x")).collect();
        write_events(&root, "task-a", &events);
        let page = read_task_events(&root, "task-a", 0, 5).expect("page");
        let seqs: Vec<u64> = page.events.iter().map(|event| event.seq).collect();
        assert_eq!(seqs, [1, 2, 3, 4, 5]);
        assert_eq!(page.next, 5);
        assert!(page.truncated, "dropped events must be reported");

        // A limit past the maximum is clamped, not trusted.
        let page = read_task_events(&root, "task-a", 0, 100_000).expect("page");
        assert_eq!(page.events.len(), 20);
        assert_eq!(page.next, 20);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reading_events_only_sees_the_tail_window_and_says_so() {
        let root = test_dir("window");
        // 1 KiB per event so the file is well over the 512 KiB window.
        let text = "y".repeat(1024);
        let events: Vec<StructuredEvent> = (1..=800).map(|seq| event(seq, &text)).collect();
        write_events(&root, "task-a", &events);
        let page = read_task_events(&root, "task-a", 0, 1000).expect("page");
        assert!(page.available);
        assert!(page.truncated, "the window dropped earlier events");
        assert!(!page.events.is_empty());
        assert!(
            page.events.first().unwrap().seq > 1,
            "the window starts after the first events"
        );
        // Asking for what the window does contain is not truncated.
        let first = page.events.first().unwrap().seq;
        let page = read_task_events(&root, "task-a", first - 1, 1000).expect("page");
        assert!(!page.truncated);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reading_events_rejects_a_bad_task_id() {
        let root = test_dir("bad-id");
        for id in ["", "..", "../escape", "a/b", ".hidden"] {
            assert!(
                read_task_events(&root, id, 0, 10).is_err(),
                "{id} must be refused"
            );
        }
        let _ = fs::remove_dir_all(&root);
    }
}
