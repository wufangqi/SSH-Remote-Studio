//! Real model lists per runtime and host (`runtimes.models`).
//!
//! Four built-in runtimes have a fixed, argument-free command that prints the
//! models their CLI can run:
//!
//! * `codex debug models` — JSON `{models:[{slug, display_name, visibility}]}`,
//! * `pi --list-models` — a fixed-width table (provider, model, context, …),
//! * `cursor-agent --list-models` — `id - Label` rows (a bare id is accepted),
//! * `qoderclicn --list-models` — one model per line; a line the CLI truncated
//!   (`…` or `...`) is dropped instead of offering a cut-off id or label.
//!
//! `claude`, `gemini` and custom definitions have no such command: they are
//! refused with `validation` before any process or SSH channel is touched.
//!
//! Security posture:
//!
//! * every command is a literal from [`MODEL_LISTINGS`]; the caller names the
//!   runtime and the host, never an argument or a shell word,
//! * errors are fixed descriptions built here; CLI stdout/stderr (which may
//!   carry account names, paths or environment values) is only logged locally
//!   on failure and never becomes a message, a model row or an audit field,
//! * no credential or config file (`endpoint.json`, `token`, `config.json`, …)
//!   is read,
//! * model listing is a read: it is dispatched outside the approval queue and
//!   is not a write method, so a `read-only` policy allows it,
//! * nothing is cached here: every call runs the CLI again (the page caches a
//!   list in its own storage for 30 minutes, keyed by `host|agent`).
//!
//! Remote hosts go through `commands::exec` with the same login-shell `PATH`
//! fallback `agent.run` uses ([`runtime_registry::login_shell_lookup_command`]
//! plus [`adapters::with_login_path`]), so a CLI the runtime probe found
//! through `$SHELL -ilc` (nvm, `~/.pi/agent/bin`) is found here as well. This
//! machine (`hostId: "local"`) runs the command through `cmd.exe /D /S /C` on
//! Windows, where npm and vendor CLIs are `.cmd` shims, and directly on POSIX
//! with the same login-shell fallback when the app's own `PATH` misses a
//! profile-only install.

use std::collections::HashSet;
use std::ffi::OsString;

use serde::Serialize;
use serde_json::Value;

use super::adapters;
use super::local;
use super::protocol;
use super::runtime_registry::{self, BoundedCommand};
use crate::commands::{self, AppState};

/// Wall-clock budget for one model-list command (and for its `PATH` precheck).
pub const MODEL_TIMEOUT_MS: u64 = 15_000;
/// Output cap for one model-list command. `codex debug models` is the largest
/// answer (a real catalog is 600KB+); 1 MiB leaves room while staying bounded.
pub const MODEL_MAX_BYTES: usize = 1_048_576;
/// Output cap for the `command -v` / login-shell `PATH` precheck: one line.
const PRECHECK_MAX_BYTES: usize = 64 * 1024;
/// Longest id or table token accepted from a CLI listing.
const MAX_TOKEN_CHARS: usize = 200;

/// One fixed model-list command: a literal from [`MODEL_LISTINGS`], never
/// caller text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelListing {
    /// Canonical runtime id (descriptor `id`, `agent` of the answer).
    pub agent: &'static str,
    /// Executable name looked up on `PATH`.
    pub binary: &'static str,
    /// Fixed arguments, in order.
    pub args: &'static [&'static str],
}

impl ModelListing {
    /// The fixed command as one line: executable plus fixed arguments. Used for
    /// the local Windows `cmd.exe /C` wrapper, the remote command and the audit
    /// row; deriving it from `binary`/`args` keeps what runs and what is
    /// audited the same text.
    pub fn command_line(&self) -> String {
        let mut line = self.binary.to_string();
        for arg in self.args {
            line.push(' ');
            line.push_str(arg);
        }
        line
    }
}

/// The one table of model-list commands. `claude`, `gemini` and `custom` are
/// deliberately absent: they have no live listing command and are refused.
pub static MODEL_LISTINGS: [ModelListing; 4] = [
    ModelListing {
        agent: "codex",
        binary: "codex",
        args: &["debug", "models"],
    },
    ModelListing {
        agent: "pi",
        binary: "pi",
        args: &["--list-models"],
    },
    ModelListing {
        agent: "cursor-agent",
        binary: "cursor-agent",
        args: &["--list-models"],
    },
    ModelListing {
        agent: "qoderclicn",
        binary: "qoderclicn",
        args: &["--list-models"],
    },
];

/// Runtime ids with a model-list command, in table order.
pub fn supported_agents() -> Vec<&'static str> {
    MODEL_LISTINGS
        .iter()
        .map(|listing| listing.agent)
        .collect()
}

/// The fixed listing for `agent`, or `None` for anything without one.
pub fn model_listing(agent: &str) -> Option<&'static ModelListing> {
    let key = agent.trim().to_ascii_lowercase();
    MODEL_LISTINGS
        .iter()
        .find(|listing| listing.agent == key)
}

/// Resolve `agent` to its fixed listing, refusing everything else with fixed
/// text. Only canonical ids (`claude`, `gemini`, `custom`) are named in a
/// refusal; unknown caller text is never echoed back.
pub fn resolve_listing(agent: &str) -> Result<&'static ModelListing, ModelError> {
    if let Some(listing) = model_listing(agent) {
        return Ok(listing);
    }
    let key = agent.trim().to_ascii_lowercase();
    if key == "custom" {
        return Err(ModelError::validation(
            "`custom` does not support automatic model listing (supported: codex, pi, cursor-agent, qoderclicn)",
        ));
    }
    if let Some(runtime) = runtime_registry::RUNTIMES
        .iter()
        .find(|runtime| runtime.id == key && !runtime.models)
    {
        return Err(ModelError::validation(format!(
            "`{}` does not support automatic model listing (supported: codex, pi, cursor-agent, qoderclicn)",
            runtime.id
        )));
    }
    Err(ModelError::validation(
        "agent must be one of codex, pi, cursor-agent or qoderclicn",
    ))
}

fn listing_for(agent: &str) -> &'static ModelListing {
    MODEL_LISTINGS
        .iter()
        .find(|listing| listing.agent == agent)
        .expect("parsers are only bound to table entries")
}

/// One sanitized `runtimes.models` failure. `code` is a protocol error code
/// and `message` is fixed text: it never includes CLI stdout/stderr, paths,
/// account names or environment values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelError {
    pub code: &'static str,
    pub message: String,
}

impl ModelError {
    fn validation(message: impl Into<String>) -> Self {
        Self {
            code: protocol::CODE_VALIDATION,
            message: message.into(),
        }
    }

    fn unreadable(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_INTERNAL,
            message: format!(
                "The `{}` model list output could not be read",
                listing.agent
            ),
        }
    }

    fn empty(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_INTERNAL,
            message: format!("`{}` reported no models on the host", listing.agent),
        }
    }

    fn too_large(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_INTERNAL,
            message: format!(
                "The `{}` model list output exceeded the {MODEL_MAX_BYTES} byte limit",
                listing.agent
            ),
        }
    }

    fn command_failed(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_INTERNAL,
            message: format!(
                "The `{}` model list command failed on the host",
                listing.agent
            ),
        }
    }

    fn could_not_run(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_INTERNAL,
            message: format!(
                "The `{}` model list command could not run on the host",
                listing.agent
            ),
        }
    }

    fn timeout(agent: &str) -> Self {
        Self {
            code: protocol::CODE_TIMEOUT,
            message: format!("Listing models for `{agent}` timed out after {MODEL_TIMEOUT_MS} ms"),
        }
    }

    fn not_installed(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_AGENT_NOT_INSTALLED,
            message: format!(
                "agent_not_installed: the `{}` CLI is not on the host's PATH or login-shell PATH",
                listing.binary
            ),
        }
    }

    fn not_logged_in(listing: &ModelListing) -> Self {
        Self {
            code: protocol::CODE_AGENT_NOT_LOGGED_IN,
            message: format!(
                "agent_not_logged_in: `{}` reported that a login is required on the host; log in with `{}` there first",
                listing.agent, listing.binary
            ),
        }
    }
}

/// One model row: `{id, label, provider?}`. `provider` is omitted (not null)
/// for runtimes that have no provider column.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

/// One `runtimes.models` answer: `{hostId, agent, models}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeModels {
    pub host_id: String,
    pub agent: String,
    pub models: Vec<ModelInfo>,
}

// ---------------------------------------------------------------------------
// Pure parsers
// ---------------------------------------------------------------------------

/// Parse JSON from command output, tolerating a banner around the object (a
/// CLI update notice, for example). The whole text is tried first; then the
/// first `{` through the last `}`.
fn parse_json_object(stdout: &str) -> Option<Value> {
    let trimmed = stdout.trim().trim_start_matches('\u{feff}');
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if value.is_object() {
            return Some(value);
        }
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    let value = serde_json::from_str::<Value>(&trimmed[start..=end]).ok()?;
    value.is_object().then_some(value)
}

/// Parse `codex debug models`: JSON `{models:[{slug, display_name, visibility,
/// …}]}`. A model whose `visibility` is present and not `"list"` is hidden
/// (`"hide"` is what Codex sends) and dropped; a model without `visibility`
/// stays. `id` is `slug`, `label` is `display_name` falling back to `slug`.
/// An answer with no `models` array is unreadable; an empty array is `Ok([])`
/// (the caller decides between "failed" and "no models").
pub fn parse_codex_models(stdout: &str) -> Result<Vec<ModelInfo>, ModelError> {
    let listing = listing_for("codex");
    let value = parse_json_object(stdout).ok_or_else(|| ModelError::unreadable(listing))?;
    let items = value
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| ModelError::unreadable(listing))?;
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        let Some(slug) = object
            .get("slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|slug| !slug.is_empty())
        else {
            continue;
        };
        let visible = match object.get("visibility") {
            None | Some(Value::Null) => true,
            Some(Value::String(visibility)) => visibility.eq_ignore_ascii_case("list"),
            Some(_) => false,
        };
        if !visible || !seen.insert(slug.to_string()) {
            continue;
        }
        let label = object
            .get("display_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .unwrap_or(slug);
        models.push(ModelInfo {
            id: slug.to_string(),
            label: label.to_string(),
            provider: None,
        });
    }
    Ok(models)
}

/// A line made only of rule characters (table separators such as `────`).
fn is_separator_line(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty()
        && trimmed.chars().all(|character| {
            character.is_whitespace()
                || matches!(
                    character,
                    '-' | '='
                        | '_'
                        | '*'
                        | '+'
                        | '|'
                        | '─'
                        | '━'
                        | '═'
                        | '┄'
                        | '┅'
                        | '┈'
                        | '┉'
                        | '│'
                        | '┃'
                        | '┏'
                        | '┓'
                        | '┗'
                        | '┛'
                        | '├'
                        | '┤'
                        | '┬'
                        | '┴'
                        | '┼'
                )
        })
}

/// One identifier-like token: starts with an ASCII letter or digit, uses only
/// id characters, does not end in `:` (a header such as `models:`), bounded.
fn is_model_id(value: &str) -> bool {
    let value = value.trim();
    !value.is_empty()
        && value.chars().count() <= MAX_TOKEN_CHARS
        && !value.ends_with(':')
        && value
            .chars()
            .next()
            .map(|character| character.is_ascii_alphanumeric())
            .unwrap_or(false)
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric()
                || matches!(
                    character,
                    '-' | '_' | '.' | '/' | ':' | '@' | '+' | '[' | ']'
                )
        })
}

/// A line that is a heading, a notice or prose common to the list commands.
/// Only phrases no model row can start with are matched.
fn is_notice_line(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    let first_word = lower
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_matches(|character: char| matches!(character, ':' | ',' | '.'));
    const PROSE_FIRST_WORDS: [&str; 22] = [
        "tip",
        "note",
        "use",
        "run",
        "see",
        "visit",
        "example",
        "hint",
        "update",
        "warning",
        "error",
        "fatal",
        "info",
        "please",
        "loading",
        "fetching",
        "showing",
        "total",
        "available",
        "models",
        "model",
        "usage",
    ];
    PROSE_FIRST_WORDS.contains(&first_word)
        || lower.starts_with("no models")
        || lower.starts_with("not logged in")
        || lower.starts_with("login required")
        || lower.starts_with("please log")
        || lower.contains("--help")
        || lower.contains('`')
}

/// Drop a leading bullet (`- `, `* `, `• `, …) from a row.
fn strip_bullet(line: &str) -> &str {
    for bullet in ["- ", "* ", "• ", "· ", "› ", "▸ ", "▪ "] {
        if let Some(rest) = line.strip_prefix(bullet) {
            let rest = rest.trim();
            if !rest.is_empty() {
                return rest;
            }
        }
    }
    line.trim()
}

/// Split `id - label` (or an en/em dash, a tab, or a double-space column)
/// from a row. A row with no separator is one token; a row with single spaces
/// is prose, not a model.
fn split_id_label(line: &str) -> (&str, Option<&str>) {
    for separator in [" - ", " – ", " — ", "\t"] {
        if let Some((id, label)) = line.split_once(separator) {
            return (id.trim(), Some(label.trim()));
        }
    }
    (line.trim(), None)
}

/// Split one `qoderclicn` row: the [`split_id_label`] separators or a run of
/// two or more spaces between the id column and the label column.
fn split_qoder_row(line: &str) -> (&str, Option<&str>) {
    let (id, label) = split_id_label(line);
    if label.is_some() {
        return (id, label);
    }
    if let Some((id, label)) = line.split_once("  ") {
        return (id.trim(), Some(label.trim()));
    }
    (id, None)
}

/// Prose a `pi --list-models` answer prints around the table.
fn is_pi_noise(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("no models match pattern")
        || lower.starts_with("warning:")
        || lower.starts_with("error:")
        || lower.starts_with("info:")
        || lower.starts_with("available models")
        || lower.contains('`')
        || lower.contains("--help")
        || lower.contains("usage:")
        || lower.contains("unknown flag")
        || lower.contains("unknown command")
}

/// Parse `pi --list-models`. The table header is `provider model context
/// max-out thinking images`; rows are whitespace-separated columns with
/// arbitrary alignment. Blank lines, the header, separator rules and prose
/// (warnings, usage hints) are skipped. `id` is `provider/model`, `label` is
/// the model column, and `provider` is kept separately. A row cut off with
/// `…` is dropped: its model column may be incomplete.
pub fn parse_pi_models(stdout: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty()
            || line.contains('…')
            || is_separator_line(line)
            || is_pi_noise(line)
        {
            continue;
        }
        let fields = line.split_whitespace().collect::<Vec<_>>();
        // A row has at least provider, model and one more column; that is what
        // keeps a two-word prose line out.
        if fields.len() < 3 {
            continue;
        }
        if fields[0].eq_ignore_ascii_case("provider") && fields[1].eq_ignore_ascii_case("model") {
            continue;
        }
        let provider = fields[0];
        let model = fields[1];
        if !is_model_id(provider) || !is_model_id(model) {
            continue;
        }
        let id = format!("{provider}/{model}");
        if !seen.insert(id.clone()) {
            continue;
        }
        models.push(ModelInfo {
            id,
            label: model.to_string(),
            provider: Some(provider.to_string()),
        });
    }
    models
}

/// Login prompts a `cursor-agent` answer may carry instead of a model list.
const CURSOR_LOGIN_MARKERS: [&str; 12] = [
    "not logged in",
    "logged out",
    "login required",
    "login is required",
    "please login",
    "please log in",
    "log in to",
    "sign in to",
    "not signed in",
    "not authenticated",
    "authentication required",
    "unauthorized",
];

/// Failure prompts a `cursor-agent` answer may carry.
const CURSOR_ERROR_MARKERS: [&str; 10] = [
    "error:",
    "fatal:",
    "failed to",
    "could not ",
    "unknown option",
    "unrecognized",
    "invalid option",
    "usage:",
    "no models available",
    "no models found",
];

/// A login or error prompt in `cursor-agent` output (stdout or stderr), as a
/// fixed error. A login prompt is checked first so it wins over a generic
/// error; output text is never echoed back.
pub fn cursor_output_error(stdout: &str, stderr: &str) -> Option<ModelError> {
    let listing = listing_for("cursor-agent");
    for raw in stdout.lines().chain(stderr.lines()) {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if CURSOR_LOGIN_MARKERS
            .iter()
            .any(|marker| lower.contains(marker))
            || lower.starts_with("login")
            || lower.starts_with("sign in")
        {
            return Some(ModelError::not_logged_in(listing));
        }
    }
    for raw in stdout.lines().chain(stderr.lines()) {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("error")
            || lower.starts_with("fatal")
            || lower.starts_with("failed")
            || CURSOR_ERROR_MARKERS
                .iter()
                .any(|marker| lower.contains(marker))
        {
            return Some(ModelError::command_failed(listing));
        }
    }
    None
}

/// Parse `cursor-agent --list-models`: `id - Label` rows, with a bare `id`
/// line accepted as `id`/`id`. Headings (`Available models`), rules, blank
/// lines and prose are skipped. Login and error prompts are handled by
/// [`cursor_output_error`] before this runs.
pub fn parse_cursor_models(stdout: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty()
            || line.starts_with('#')
            || line.ends_with(':')
            || is_separator_line(line)
            || is_notice_line(line)
        {
            continue;
        }
        let (id_part, label_part) = split_id_label(line);
        if !is_model_id(id_part) {
            continue;
        }
        let label = label_part
            .filter(|label| !label.is_empty())
            .unwrap_or(id_part);
        if !seen.insert(id_part.to_string()) {
            continue;
        }
        models.push(ModelInfo {
            id: id_part.to_string(),
            label: label.to_string(),
            provider: None,
        });
    }
    models
}

/// Parse `qoderclicn --list-models`: one model per line, either `id` or
/// `id - label` (an en/em dash, a tab or a double-space column also separate
/// the two). A row is dropped only when the id/model column itself was cut off
/// (`…` or `...`): that id does not exist and dispatching it would fail. A
/// truncated label never hides a usable id — the label falls back to the id.
/// Headings, rules and prose are skipped.
pub fn parse_qoder_models(stdout: &str) -> Vec<ModelInfo> {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for raw in stdout.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#')
            || line.ends_with(':')
            || is_separator_line(line)
            || is_notice_line(line)
        {
            continue;
        }
        let line = strip_bullet(line);
        let (id_part, label_part) = split_qoder_row(line);
        if id_part.contains('…') || id_part.contains("...") || !is_model_id(id_part) {
            continue;
        }
        let label = label_part
            .filter(|label| {
                !label.is_empty() && !label.contains('…') && !label.contains("...")
            })
            .unwrap_or(id_part);
        if !seen.insert(id_part.to_string()) {
            continue;
        }
        models.push(ModelInfo {
            id: id_part.to_string(),
            label: label.to_string(),
            provider: None,
        });
    }
    models
}

fn finish_listing(
    listing: &ModelListing,
    models: Vec<ModelInfo>,
) -> Result<Vec<ModelInfo>, ModelError> {
    if models.is_empty() {
        return Err(ModelError::empty(listing));
    }
    Ok(models)
}

/// Turn one finished model-list run into the model list.
///
/// `code` is the exit status the platform reported (`None` when it reported
/// none, which counts as failure) and `truncated` means the output hit the
/// capture limit and cannot be trusted. The exit status is consulted only when
/// nothing parseable was printed, so a CLI that prints its catalog and still
/// exits non-zero (an older `pi` over a stale warning) keeps its answer.
///
/// `cursor-agent` parses stdout first: a clean exit with at least one model
/// row wins over anything on stderr, so a telemetry or update notice cannot
/// erase a real catalog. Its login/error prompts are consulted only when
/// stdout yields no models or the exit status is non-zero, and a non-zero
/// exit without a prompt is a failure even if some lines look like ids.
pub fn parse_listing_output(
    listing: &'static ModelListing,
    stdout: &str,
    stderr: &str,
    code: Option<i32>,
    truncated: bool,
) -> Result<Vec<ModelInfo>, ModelError> {
    if truncated {
        return Err(ModelError::too_large(listing));
    }
    if listing.agent == "cursor-agent" {
        let parsed = parse_cursor_models(stdout);
        if code == Some(0) && !parsed.is_empty() {
            return finish_listing(listing, parsed);
        }
        if let Some(error) = cursor_output_error(stdout, stderr) {
            return Err(error);
        }
        if code != Some(0) {
            return Err(ModelError::command_failed(listing));
        }
        return finish_listing(listing, parsed);
    }
    match listing.agent {
        "codex" => {
            let parsed = parse_codex_models(stdout);
            if !matches!(&parsed, Ok(models) if !models.is_empty()) && code != Some(0) {
                return Err(ModelError::command_failed(listing));
            }
            finish_listing(listing, parsed?)
        }
        "pi" => {
            let models = parse_pi_models(stdout);
            if models.is_empty() && code != Some(0) {
                return Err(ModelError::command_failed(listing));
            }
            finish_listing(listing, models)
        }
        "qoderclicn" => {
            let models = parse_qoder_models(stdout);
            if models.is_empty() && code != Some(0) {
                return Err(ModelError::command_failed(listing));
            }
            finish_listing(listing, models)
        }
        _ => Err(ModelError::unreadable(listing)),
    }
}

// ---------------------------------------------------------------------------
// Remote execution
// ---------------------------------------------------------------------------

/// Map a `commands::exec` transport failure onto a fixed error. The raw text
/// only goes to stderr: it can name the host, a path or an SSH detail that
/// must not reach a caller.
fn exec_failure(listing: &ModelListing, message: String) -> ModelError {
    eprintln!(
        "runtimes.models `{}` exec failed: {message}",
        listing.agent
    );
    let lower = message.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        ModelError::timeout(listing.agent)
    } else if lower.contains("not initialized") || lower.contains("connection not found") {
        ModelError {
            code: protocol::CODE_NOT_READY,
            message: "The host session is not ready".to_string(),
        }
    } else if lower.contains("authentication") || lower.contains("host key") {
        ModelError {
            code: protocol::CODE_AUTHENTICATION,
            message: "The host session could not be authenticated".to_string(),
        }
    } else {
        ModelError::could_not_run(listing)
    }
}

/// List the real model ids `agent` reports on the saved host `connection_id`.
///
/// The caller has already checked the host rules and ensured the session. The
/// fixed command runs through the plain non-interactive `PATH`; when the CLI
/// is not there, the login shell's `PATH` is resolved once (the same fallback
/// as `agent.run`'s precheck) and the command runs with it. Nothing is cached.
pub async fn list_remote_models(
    state: &AppState,
    connection_id: &str,
    agent: &str,
) -> Result<Vec<ModelInfo>, ModelError> {
    let listing = resolve_listing(agent)?;
    let precheck = commands::exec(
        state,
        connection_id.to_string(),
        adapters::command_v_command(listing.binary),
        Some(MODEL_TIMEOUT_MS),
        Some(PRECHECK_MAX_BYTES),
    )
    .await
    .map_err(|message| exec_failure(listing, message))?;
    let login_path = if precheck.code == Some(0) {
        None
    } else {
        let lookup = commands::exec(
            state,
            connection_id.to_string(),
            runtime_registry::login_shell_lookup_command(listing.binary),
            Some(MODEL_TIMEOUT_MS),
            Some(PRECHECK_MAX_BYTES),
        )
        .await
        .map_err(|message| exec_failure(listing, message))?;
        match runtime_registry::parse_login_shell_lookup(&lookup.stdout) {
            Some(found) if found.binary.is_some() => Some(found.path),
            _ => return Err(ModelError::not_installed(listing)),
        }
    };
    let fixed_command = listing.command_line();
    let command = adapters::with_login_path(&fixed_command, login_path.as_deref());
    let result = commands::exec(
        state,
        connection_id.to_string(),
        command,
        Some(MODEL_TIMEOUT_MS),
        Some(MODEL_MAX_BYTES),
    )
    .await
    .map_err(|message| exec_failure(listing, message))?;
    parse_listing_output(
        listing,
        &result.stdout,
        &result.stderr,
        result.code.and_then(|code| i32::try_from(code).ok()),
        result.truncated,
    )
}

// ---------------------------------------------------------------------------
// Local execution
// ---------------------------------------------------------------------------

/// One local model-list process: the program, its fixed arguments, and (on
/// Windows) the verbatim `cmd.exe /C` tail.
struct LocalModelCommand {
    program: OsString,
    args: Vec<String>,
    raw_tail: Option<String>,
    env: Vec<(OsString, OsString)>,
}

/// The local invocation for one fixed listing.
///
/// Windows: the CLI exists when [`local::find_agent_program`] finds a native
/// binary or a `.cmd`/`.bat` shim on `PATH`; the command then runs through
/// `cmd.exe /D /S /C "<fixed command>"` so npm and vendor shims work (and the
/// text is passed verbatim with `raw_arg`, exactly as `local::exec_local`
/// does). POSIX: the binary found on `PATH` is run directly; when the app's
/// own `PATH` missed a profile-only install, the login shell resolves the
/// binary once and the command runs with its `PATH` in front.
fn local_invocation(listing: &'static ModelListing) -> Result<LocalModelCommand, ModelError> {
    #[cfg(windows)]
    {
        if local::find_agent_program(listing.binary).is_none() {
            return Err(ModelError::not_installed(listing));
        }
        let program = std::env::var_os("ComSpec")
            .filter(|value| !value.to_string_lossy().trim().is_empty())
            .unwrap_or_else(|| OsString::from("cmd.exe"));
        Ok(LocalModelCommand {
            program,
            // `/D` skips AutoRun, `/S` keeps the quoted text exactly as given,
            // `/C` runs it and exits. The text is the fixed table command: no
            // caller word ever reaches cmd.exe.
            args: vec!["/D".into(), "/S".into(), "/C".into()],
            raw_tail: Some(format!("\"{}\"", listing.command_line())),
            env: Vec::new(),
        })
    }
    #[cfg(not(windows))]
    {
        let fixed_args = || listing.args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        if let Some(found) = local::find_on_path(listing.binary) {
            return Ok(LocalModelCommand {
                program: OsString::from(found),
                args: fixed_args(),
                raw_tail: None,
                env: Vec::new(),
            });
        }
        let (shell, flag) = runtime_registry::posix_login_shell(std::env::var("SHELL").ok().as_deref());
        let lookup = runtime_registry::login_shell_lookup_script(listing.binary);
        let output = runtime_registry::run_bounded_process(&BoundedCommand {
            program: std::ffi::OsStr::new(&shell),
            args: &[flag.to_string(), lookup],
            raw_tail: None,
            env: &[],
            timeout_ms: MODEL_TIMEOUT_MS,
            max_bytes: PRECHECK_MAX_BYTES,
            label: &format!("{} login-shell lookup", listing.agent),
            capture_stderr: false,
        })
        .map_err(|message| {
            eprintln!(
                "runtimes.models local `{}` login lookup failed: {message}",
                listing.agent
            );
            if message.contains("timed out") {
                ModelError::timeout(listing.agent)
            } else {
                ModelError::could_not_run(listing)
            }
        })?;
        let Some(found) = runtime_registry::parse_login_shell_lookup(&output.stdout) else {
            return Err(ModelError::not_installed(listing));
        };
        let Some(binary) = found.binary else {
            return Err(ModelError::not_installed(listing));
        };
        let mut path = found.path;
        if let Some(existing) = std::env::var_os("PATH") {
            path.push(':');
            path.push_str(&existing.to_string_lossy());
        }
        Ok(LocalModelCommand {
            program: OsString::from(binary),
            args: fixed_args(),
            raw_tail: None,
            env: vec![(OsString::from("PATH"), OsString::from(path))],
        })
    }
}

fn list_local_blocking(listing: &'static ModelListing) -> Result<Vec<ModelInfo>, ModelError> {
    let invocation = local_invocation(listing)?;
    let label = format!("{} model list", listing.agent);
    let output = runtime_registry::run_bounded_process(&BoundedCommand {
        program: &invocation.program,
        args: &invocation.args,
        raw_tail: invocation.raw_tail.as_deref(),
        env: &invocation.env,
        timeout_ms: MODEL_TIMEOUT_MS,
        max_bytes: MODEL_MAX_BYTES,
        label: &label,
        capture_stderr: true,
    })
    .map_err(|message| {
        eprintln!("runtimes.models local `{}` failed: {message}", listing.agent);
        if message.contains("timed out") {
            ModelError::timeout(listing.agent)
        } else {
            ModelError::could_not_run(listing)
        }
    })?;
    parse_listing_output(
        listing,
        &output.stdout,
        &output.stderr,
        output.code,
        output.stdout_truncated || output.stderr_truncated,
    )
}

/// List the real model ids `agent` reports on this machine (`hostId: local`).
///
/// The caller has already checked `localHost`, the host rules and `localMode`.
/// The blocking process work runs off the async runtime.
pub async fn list_local_models(agent: &str) -> Result<Vec<ModelInfo>, ModelError> {
    let listing = resolve_listing(agent)?;
    tauri::async_runtime::spawn_blocking(move || list_local_blocking(listing))
        .await
        .map_err(|error| {
            eprintln!(
                "runtimes.models local `{}` did not finish: {error}",
                listing.agent
            );
            ModelError::could_not_run(listing)
        })?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(id: &str, label: &str, provider: Option<&str>) -> ModelInfo {
        ModelInfo {
            id: id.to_string(),
            label: label.to_string(),
            provider: provider.map(str::to_string),
        }
    }

    #[test]
    fn the_answer_has_the_documented_shape() {
        let answer = RuntimeModels {
            host_id: "local".into(),
            agent: "pi".into(),
            models: vec![
                model("openai/gpt-5", "gpt-5", Some("openai")),
                model("auto", "Auto", None),
            ],
        };
        let value = serde_json::to_value(&answer).expect("serializes");
        assert_eq!(
            value,
            serde_json::json!({
                "hostId": "local",
                "agent": "pi",
                "models": [
                    { "id": "openai/gpt-5", "label": "gpt-5", "provider": "openai" },
                    { "id": "auto", "label": "Auto" },
                ],
            })
        );
        // `provider` is omitted, not null, when the runtime has no providers.
        assert!(value["models"][1].get("provider").is_none());
    }

    #[test]
    fn every_listing_is_one_fixed_command_without_caller_arguments() {
        assert_eq!(
            MODEL_LISTINGS
                .iter()
                .map(ModelListing::command_line)
                .collect::<Vec<_>>(),
            vec![
                "codex debug models",
                "pi --list-models",
                "cursor-agent --list-models",
                "qoderclicn --list-models",
            ]
        );
        assert_eq!(
            supported_agents(),
            vec!["codex", "pi", "cursor-agent", "qoderclicn"]
        );
        for listing in MODEL_LISTINGS.iter() {
            assert_eq!(listing.binary, listing.agent);
            assert!(!listing.args.is_empty());
            // The table is exactly the descriptors that claim `models`, and the
            // executable is the descriptor's detected command.
            let descriptor = runtime_registry::RUNTIMES
                .iter()
                .find(|runtime| runtime.id == listing.agent)
                .expect("listing has a descriptor");
            assert!(descriptor.models, "{}", listing.agent);
            assert_eq!(descriptor.command, listing.binary);
            assert_eq!(resolve_listing(listing.agent).unwrap(), listing);
        }
        let claimed = runtime_registry::RUNTIMES
            .iter()
            .filter(|runtime| runtime.models)
            .map(|runtime| runtime.id)
            .collect::<Vec<_>>();
        assert_eq!(claimed, supported_agents());
    }

    #[test]
    fn runtimes_without_a_listing_command_are_refused_with_fixed_text() {
        for agent in ["claude", "gemini", "custom"] {
            let error = resolve_listing(agent).expect_err("refused");
            assert_eq!(error.code, protocol::CODE_VALIDATION, "{agent}");
            assert!(
                error.message.contains(&format!("`{agent}` does not support")),
                "{}",
                error.message
            );
            assert!(error.message.contains("supported:"), "{}", error.message);
        }
        // Unknown words, shell-looking text and empty input are refused with
        // the same fixed sentence: caller text is never echoed back.
        for agent in ["", "   ", "python", "codex; rm -rf /", "$(id)", "gpt-5"] {
            let error = resolve_listing(agent).expect_err("refused");
            assert_eq!(error.code, protocol::CODE_VALIDATION, "{agent:?}");
            assert_eq!(
                error.message,
                "agent must be one of codex, pi, cursor-agent or qoderclicn"
            );
            if !agent.trim().is_empty() {
                assert!(!error.message.contains(agent), "{agent}");
            }
        }
        // Case and surrounding whitespace are tolerated for the four supported
        // ids, and the answer always carries the canonical id.
        assert_eq!(resolve_listing(" Codex ").unwrap().agent, "codex");
        assert_eq!(resolve_listing("CURSOR-AGENT").unwrap().agent, "cursor-agent");
        assert_eq!(model_listing("pi").unwrap().binary, "pi");
        assert!(model_listing("claude").is_none());
    }

    #[test]
    fn codex_json_keeps_listed_models_and_drops_hidden_ones() {
        let stdout = r#"{
          "models": [
            { "slug": "gpt-5.4", "display_name": "GPT-5.4", "visibility": "list", "context_window": 400000 },
            { "slug": "gpt-5.4-mini", "display_name": "GPT-5.4 Mini", "visibility": "list" },
            { "slug": "codex-internal", "display_name": "Internal", "visibility": "hide" },
            { "slug": "unnamed" },
            { "slug": "empty-name", "display_name": "  ", "visibility": "list" },
            { "slug": "gpt-5.4", "display_name": "Duplicate", "visibility": "list" },
            "not an object",
            { "display_name": "No Slug", "visibility": "list" }
          ]
        }"#;
        let models = parse_codex_models(stdout).unwrap();
        assert_eq!(
            models,
            vec![
                model("gpt-5.4", "GPT-5.4", None),
                model("gpt-5.4-mini", "GPT-5.4 Mini", None),
                model("unnamed", "unnamed", None),
                model("empty-name", "empty-name", None),
            ]
        );
    }

    #[test]
    fn codex_json_tolerates_a_banner_and_reads_a_large_catalog() {
        // A real `codex debug models` answer is 600KB+; the parser must read it
        // whole instead of stalling or cutting it off.
        let mut items = Vec::new();
        for index in 0..4000 {
            items.push(format!(
                "{{\"slug\":\"model-{index:04}\",\"display_name\":\"Model {index}\",\"visibility\":\"list\",\"description\":\"{}\"}}",
                "x".repeat(200)
            ));
        }
        let mut stdout = String::from("tip: a new codex version is available\n");
        stdout.push_str(&format!("{{\"models\":[{}]}}", items.join(",")));
        stdout.push('\n');
        assert!(
            stdout.len() > 600 * 1024,
            "fixture is {} bytes",
            stdout.len()
        );
        let models = parse_codex_models(&stdout).unwrap();
        assert_eq!(models.len(), 4000);
        assert_eq!(models[0], model("model-0000", "Model 0", None));
        assert_eq!(models[3999].label, "Model 3999");
    }

    #[test]
    fn codex_json_without_a_models_array_is_unreadable() {
        for stdout in [
            "",
            "not json",
            "{\"error\":\"who am i\"}",
            "{\"models\":\"nope\"}",
            "{}",
            "[1, 2, 3]",
        ] {
            let error = parse_codex_models(stdout).expect_err("rejected");
            assert_eq!(error.code, protocol::CODE_INTERNAL);
            assert_eq!(
                error.message,
                "The `codex` model list output could not be read"
            );
            assert!(!error.message.contains(stdout) || stdout.is_empty());
        }
        // All hidden models parse to an empty list; the exit status / empty
        // decision belongs to `parse_listing_output`.
        assert!(parse_codex_models(r#"{"models":[{"slug":"x","visibility":"hide"}]}"#)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn pi_table_rows_become_provider_slash_model_ids() {
        let stdout = "\
provider              model                        context  max-out  thinking  images
openai                gpt-5                        400K     128K     yes       yes
bailian-coding-plan   glm-4.7                      202.8K   16.4K    no        no
opencode-go           qwen3.6-plus                 1M       64K      yes       no
Anthropic             Claude-Sonnet-4-6            200K     64K      yes       yes
";
        let models = parse_pi_models(stdout);
        assert_eq!(
            models,
            vec![
                model("openai/gpt-5", "gpt-5", Some("openai")),
                model("bailian-coding-plan/glm-4.7", "glm-4.7", Some("bailian-coding-plan")),
                model("opencode-go/qwen3.6-plus", "qwen3.6-plus", Some("opencode-go")),
                model("Anthropic/Claude-Sonnet-4-6", "Claude-Sonnet-4-6", Some("Anthropic")),
            ]
        );
    }

    #[test]
    fn pi_skips_headers_noise_truncated_rows_and_duplicates() {
        let stdout = "\
Warning: No models match pattern \"foo\"
provider model context max-out thinking images
──────────────────────────────────────────────
openai              gpt-5                     400K     128K     yes       yes
openai              gpt-5                     400K     128K     yes       yes
modelscope          qwen3-max                 256K     32K      yes       no
Available models:
run `pi --help` for usage.
Error: something odd
info: 3 models loaded
ver…               broken                    400K     128K     yes       yes
";
        let models = parse_pi_models(stdout);
        assert_eq!(
            models,
            vec![
                model("openai/gpt-5", "gpt-5", Some("openai")),
                model("modelscope/qwen3-max", "qwen3-max", Some("modelscope")),
            ]
        );
    }

    #[test]
    fn cursor_rows_keep_id_and_label_and_accept_id_only_lines() {
        let stdout = "\
Available models

auto - Auto
composer-2-fast - Composer 2 Fast (current, default)
composer-2 - Composer 2
sonnet-4.6-thinking
gpt-5 - GPT-5
";
        let models = parse_cursor_models(stdout);
        assert_eq!(
            models,
            vec![
                model("auto", "Auto", None),
                model(
                    "composer-2-fast",
                    "Composer 2 Fast (current, default)",
                    None
                ),
                model("composer-2", "Composer 2", None),
                model("sonnet-4.6-thinking", "sonnet-4.6-thinking", None),
                model("gpt-5", "GPT-5", None),
            ]
        );
    }

    #[test]
    fn cursor_skips_prose_and_rejects_login_and_error_prompts() {
        // A login prompt is a failure, never a near-empty list.
        let error =
            cursor_output_error("Not logged in. Run cursor-agent login to sign in.", "")
                .expect("login prompt");
        assert_eq!(error.code, protocol::CODE_AGENT_NOT_LOGGED_IN);
        assert!(error.message.contains("`cursor-agent`"), "{}", error.message);
        assert!(!error.message.contains("Not logged in"), "{}", error.message);

        let error = cursor_output_error("", "Error: You are not authenticated").expect("stderr");
        assert_eq!(error.code, protocol::CODE_AGENT_NOT_LOGGED_IN);

        let error =
            cursor_output_error("", "error: unknown option '--list-models'").expect("error line");
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        assert_eq!(
            error.message,
            "The `cursor-agent` model list command failed on the host"
        );

        // A clean list has no prompt.
        assert!(cursor_output_error("Available models\n\nauto - Auto\n", "").is_none());

        // Prose never becomes a model row, even with a dash in it.
        let prose = "\
Available models

Tip - use /model to switch.
Enter your prompt
Use cursor-agent login to switch accounts.
";
        assert!(parse_cursor_models(prose).is_empty());
    }

    #[test]
    fn cursor_real_sample_structure_parses_every_row() {
        // Structure of a real `cursor-agent --list-models` run (exit 0, blank
        // stderr): one heading line, a blank line, then `id - Label` rows
        // whose ids are lowercase words joined by dashes/dots and whose
        // labels are mixed case, some with parenthesised notes.
        let stdout = "\
Available models

auto - Auto
composer-2 - Composer 2
composer-2-fast - Composer 2 Fast (current, default)
claude-4.5-sonnet - Claude 4.5 Sonnet
claude-4.5-sonnet-thinking - Claude 4.5 Sonnet Thinking
gpt-5 - GPT-5
gpt-5-codex - GPT-5 Codex (high)
gemini-2.5-pro - Gemini 2.5 Pro
grok-code-fast-1 - Grok Code Fast 1
";
        let models = parse_cursor_models(stdout);
        assert_eq!(
            models,
            vec![
                model("auto", "Auto", None),
                model("composer-2", "Composer 2", None),
                model(
                    "composer-2-fast",
                    "Composer 2 Fast (current, default)",
                    None
                ),
                model("claude-4.5-sonnet", "Claude 4.5 Sonnet", None),
                model(
                    "claude-4.5-sonnet-thinking",
                    "Claude 4.5 Sonnet Thinking",
                    None
                ),
                model("gpt-5", "GPT-5", None),
                model("gpt-5-codex", "GPT-5 Codex (high)", None),
                model("gemini-2.5-pro", "Gemini 2.5 Pro", None),
                model("grok-code-fast-1", "Grok Code Fast 1", None),
            ]
        );
        let listing = resolve_listing("cursor-agent").unwrap();
        assert!(cursor_output_error(stdout, "").is_none());
        assert_eq!(
            parse_listing_output(listing, stdout, "", Some(0), false).unwrap(),
            models
        );
        // stderr noise (an update or telemetry notice) does not erase a list.
        assert_eq!(
            parse_listing_output(listing, stdout, "Error: telemetry flush failed\n", Some(0), false)
                .unwrap(),
            models
        );
    }

    #[test]
    fn qoder_rows_drop_only_truncated_ids_and_fall_back_to_the_id_for_truncated_labels() {
        // The id column is the data: a row whose id is cut off (`…` or `...`)
        // cannot be selected and is dropped. A row whose id is intact keeps
        // its model even when the label is cut off; the label falls back to
        // the id instead of showing the ellipsis.
        let stdout = "\
Available models:

auto
gpt-5.4 - GPT-5.4
qwen3.7-plus\tQwen 3.7 Plus
glm-5  GLM-5
sonnet-4.5 – Claude Sonnet 4.5
deepseek-v4 - DeepSeek V4 (trunc…
kimi-k2.5 - Kimi K2.5...
gpt-5… - Truncated Id
kimi-k3... - Also Truncated Id
- padded-id - Padded Label
kimi-k2  - Kimi K2
kimi-k2 - duplicate
Tip - use /model to switch
";
        let models = parse_qoder_models(stdout);
        assert_eq!(
            models,
            vec![
                model("auto", "auto", None),
                model("gpt-5.4", "GPT-5.4", None),
                model("qwen3.7-plus", "Qwen 3.7 Plus", None),
                model("glm-5", "GLM-5", None),
                model("sonnet-4.5", "Claude Sonnet 4.5", None),
                model("deepseek-v4", "deepseek-v4", None),
                model("kimi-k2.5", "kimi-k2.5", None),
                model("padded-id", "Padded Label", None),
                model("kimi-k2", "Kimi K2", None),
            ]
        );
    }

    #[test]
    fn listing_output_maps_exit_status_truncation_and_empty_answers() {
        let codex = resolve_listing("codex").unwrap();
        let pi = resolve_listing("pi").unwrap();
        let cursor = resolve_listing("cursor-agent").unwrap();
        let qoder = resolve_listing("qoderclicn").unwrap();

        let catalog = "{\"models\":[{\"slug\":\"gpt-5.4\",\"display_name\":\"GPT-5.4\"}]}";
        assert_eq!(
            parse_listing_output(codex, catalog, "", Some(0), false).unwrap(),
            vec![model("gpt-5.4", "GPT-5.4", None)]
        );

        // A cut-off answer is refused, never parsed.
        let error = parse_listing_output(codex, catalog, "", Some(0), true).unwrap_err();
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        assert!(error.message.contains("1048576"), "{}", error.message);

        // A failed run is a fixed sentence: stderr never reaches the caller.
        let error =
            parse_listing_output(codex, "", "secret-token-abc /home/alice", Some(1), false)
                .unwrap_err();
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        assert_eq!(
            error.message,
            "The `codex` model list command failed on the host"
        );
        assert!(!error.message.contains("secret-token-abc"));
        let error = parse_listing_output(codex, "", "noise", Some(0), false).unwrap_err();
        assert_eq!(
            error.message,
            "The `codex` model list output could not be read"
        );
        let error = parse_listing_output(codex, "{\"models\":[]}", "", Some(0), false).unwrap_err();
        assert_eq!(error.message, "`codex` reported no models on the host");

        // pi may print its catalog and still exit non-zero over a stale
        // warning; a non-zero exit without rows is a failed command.
        let rows = "provider model context max-out thinking images\nopenai gpt-5 400K 128K yes yes\n";
        assert_eq!(
            parse_listing_output(pi, rows, "", Some(1), false).unwrap(),
            vec![model("openai/gpt-5", "gpt-5", Some("openai"))]
        );
        let error = parse_listing_output(pi, "Warning: stale\n", "", Some(1), false).unwrap_err();
        assert_eq!(
            error.message,
            "The `pi` model list command failed on the host"
        );
        let error = parse_listing_output(pi, "Warning: stale\n", "", Some(0), false).unwrap_err();
        assert_eq!(error.message, "`pi` reported no models on the host");

        // cursor: a login prompt wins over the exit status; an error prompt
        // fails when stdout yields no models; both stay fixed sentences.
        let error = parse_listing_output(cursor, "Not logged in\n", "", Some(1), false).unwrap_err();
        assert_eq!(error.code, protocol::CODE_AGENT_NOT_LOGGED_IN);
        assert!(error.message.contains("`cursor-agent`"), "{}", error.message);
        let error = parse_listing_output(cursor, "", "Error: boom\n", Some(0), false).unwrap_err();
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        // A clean run that printed models is not erased by stderr noise.
        let catalog = "Available models\n\nauto - Auto\ncomposer-2-fast - Composer 2 Fast (current, default)\n";
        assert_eq!(
            parse_listing_output(cursor, catalog, "Error: update check failed\n", Some(0), false)
                .unwrap(),
            vec![
                model("auto", "Auto", None),
                model(
                    "composer-2-fast",
                    "Composer 2 Fast (current, default)",
                    None
                ),
            ]
        );
        // A non-zero exit is still a failure, prompt or not.
        let error = parse_listing_output(cursor, catalog, "", Some(1), false).unwrap_err();
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        assert_eq!(
            error.message,
            "The `cursor-agent` model list command failed on the host"
        );
        let error =
            parse_listing_output(cursor, catalog, "Error: boom\n", Some(1), false).unwrap_err();
        assert_eq!(error.code, protocol::CODE_INTERNAL);
        let error = parse_listing_output(cursor, "", "", Some(1), false).unwrap_err();
        assert_eq!(
            error.message,
            "The `cursor-agent` model list command failed on the host"
        );
        let list = "Available models\n\nauto - Auto\n";
        assert_eq!(
            parse_listing_output(cursor, list, "", Some(0), false).unwrap(),
            vec![model("auto", "Auto", None)]
        );
        let error = parse_listing_output(cursor, "Available models\n", "", Some(0), false).unwrap_err();
        assert_eq!(error.message, "`cursor-agent` reported no models on the host");

        // qoder: a truncated id is dropped (a lone one is no model); a
        // truncated label keeps the model under its id.
        let error = parse_listing_output(qoder, "gpt-5… - GPT\n", "", Some(0), false).unwrap_err();
        assert_eq!(error.message, "`qoderclicn` reported no models on the host");
        assert_eq!(
            parse_listing_output(qoder, "gpt-5 - GPT…\n", "", Some(0), false).unwrap(),
            vec![model("gpt-5", "gpt-5", None)]
        );
        let error = parse_listing_output(qoder, "usage: qoderclicn --list-models\n", "", Some(2), false)
            .unwrap_err();
        assert_eq!(
            error.message,
            "The `qoderclicn` model list command failed on the host"
        );
        let error = parse_listing_output(qoder, "gpt-5\n", "", Some(0), true).unwrap_err();
        assert!(error.message.contains("1048576"), "{}", error.message);
    }

    #[cfg(not(windows))]
    #[test]
    fn local_posix_login_lookup_reuses_the_supported_shell_rule() {
        let listing = resolve_listing("pi").unwrap();
        let script = runtime_registry::login_shell_lookup_script(listing.binary);
        // The lookup is the probe's fixed login lookup for this one binary.
        assert!(script.contains("printf 'SRSENV|%s\\n' \"$PATH\""), "{script}");
        assert!(script.contains("command -v 'pi'"), "{script}");
        assert!(script.contains("printf 'SRSBIN|%s\\n' \"$p\""), "{script}");
        let (program, flag) = runtime_registry::posix_login_shell(Some("/bin/zsh"));
        assert_eq!((program.as_str(), flag), ("/bin/zsh", "-ilc"));
        let (program, flag) = runtime_registry::posix_login_shell(Some("/usr/bin/fish"));
        assert_eq!((program.as_str(), flag), ("/bin/sh", "-lc"));
    }
}
