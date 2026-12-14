//! Remote agent adapters (M1b-5a).
//!
//! `agent.run` lets a local Pi/Codex (through `srs`/`srs-mcp`) hand one prompt to
//! a `codex`, `pi`, `claude`, `cursor-agent` or `qoderclicn` CLI that runs *on a
//! saved remote host*, and stream the result back through the same task machinery
//! `task.run` uses. This module owns everything that is specific to that flow:
//!
//! * parameter validation (`agent`, `prompt`, `sandbox`, `customCommand`,
//!   `shell`), so a malformed payload is refused before any SSH dial,
//! * the remote command templates, built from quoted pieces only (the prompt is
//!   never interpolated into a command line),
//! * the SFTP upload of the prompt to `<home>/.srs-agent/<unique>.md` (created
//!   with `0600`; a server that cannot honour or verify that is reported, never
//!   silently left at a world-readable mode), and its best-effort removal
//!   afterwards,
//! * the precheck commands (`command -v`, `codex login status`) whose *results*
//!   are interpreted by the bridge.
//!
//! Why a file: a prompt can be tens of kilobytes. Passing it as an argument
//! would hit the remote shell's argument/command-line limits and would have to
//! survive several layers of quoting. A file in the remote home (never in the
//! `cwd`, which may be a shared checkout) keeps the command line short and lets
//! the CLI read the prompt the way it reads any other input file.
//!
//! The templates, as the CLIs actually parse them:
//!
//! * `codex exec --json --sandbox <level> --skip-git-repo-check [-m <model>] < <prompt>`:
//!   with no `PROMPT` argument codex reads the instructions from stdin. There is
//!   no `--stdin` flag (`codex-cli 0.162.1` rejects it as an unexpected
//!   argument). `--skip-git-repo-check` is what lets codex run from a directory
//!   that is not a trusted git checkout (`codex-cli 0.162.1` otherwise refuses a
//!   plain `$HOME` with "Not inside a trusted directory and
//!   --skip-git-repo-check was not specified"); it only skips that trust check,
//!   the `--sandbox` level still governs the run. `--json` selects the JSONL
//!   stream `stream_events.rs` parses.
//! * `pi -p --mode json [--model <model>] -- "$(cat <prompt>)" < /dev/null`:
//!   `-p` is the non-interactive flag, `--mode json` selects pi's JSONL stream,
//!   and the `--` end-of-options marker keeps a prompt whose first line starts
//!   with `-` (or `---`) from being parsed as an option. The trailing
//!   `< /dev/null` is not optional: the SSH task channel keeps stdin open, and
//!   Pi 1.9.0 blocks on stdin even when it is given a prompt argument (on Linux
//!   ZXdev the same command with stdin open hung at 0 bytes, with
//!   `< /dev/null` exited 0 and emitted its JSONL stream), so the template
//!   closes stdin explicitly.
//! * `claude -p --output-format stream-json --verbose --include-partial-messages
//!   [--model <model>] < <prompt>`: claude 2.1.296 refuses `stream-json` in
//!   print mode without `--verbose`; `--include-partial-messages` is what makes
//!   the per-token `stream_event` frames appear.
//! * `cursor-agent -p --output-format stream-json --stream-partial-output
//!   [--model <model>] -- "$(cat <prompt>)" < /dev/null`: cursor-agent takes the
//!   prompt as a positional argument, not stdin. `--` before it was verified on
//!   cursor-agent 2026.12.10. Like pi it gets a positional prompt that the
//!   adapter redirects into the command line, so it keeps that positional form
//!   and closes the channel's open stdin with `< /dev/null` instead of feeding
//!   the prompt file into stdin.
//! * `qoderclicn -p --output-format stream-json [--model <model>] < <prompt>`:
//!   a claude-code fork; it reads stdin in print mode and needs no `--verbose`.
//! * `agent=custom` gets an `SRS_AGENT_PROMPT_FILE` environment value and the
//!   user's own command. POSIX uses `export ...; <command>` so the variable
//!   survives a multi-command body such as `cd x && ./agent.sh`; PowerShell
//!   keeps its per-shell assignment. With a `cwd`, a bare `<cd> && export ...;
//!   <command>` prefix would only guard the `export`: the command after `;`
//!   would run in the old directory when the `cd` failed. So the custom command
//!   is grouped behind its own `cd <cwd> && { ... }` (POSIX) or a terminating
//!   `Set-Location -LiteralPath <cwd> -ErrorAction Stop` (PowerShell).
//!   cmd.exe expands a whole line before it runs any of it, so
//!   `set "X=path" && type "%X%"` reads the *old* `%X%` (an earlier `cmd /c` or
//!   `call` does not fix that). The command text that actually runs therefore
//!   spells the path in place of `"%SRS_AGENT_PROMPT_FILE%"`; the `set` is kept
//!   so a wrapper script still sees the variable. With a `cwd` the `cd /d` is
//!   followed by `|| exit /b 1`, so a failed `cd` ends the cmd script before the
//!   `set` or the user command can run. There is no `( ... )` group: cmd ends a
//!   group at the first unquoted `)`, so `echo draft) & echo LEAK` escaped it
//!   while `echo (draft)` was a syntax error. Both are plain text now. The task
//!   channel's stdin stays open, so the custom command must not wait on stdin:
//!   the prompt is delivered through `SRS_AGENT_PROMPT_FILE`, and a command that
//!   would read stdin has to add `</dev/null` itself.
//!
//! POSIX is the only template family implemented for `codex`/`pi`: both
//! documented forms use POSIX input redirection / command substitution, which
//! `cmd.exe` and PowerShell do not share. `agent=custom` is the escape hatch for
//! a Windows remote. SFTP `realpath` on a Windows server commonly reports the
//! home as `/C:/Users/...`; the SFTP write/remove keep that original path, while
//! the command side uses what those shells understand: PowerShell gets
//! `C:/Users/...`, cmd gets backslashes (`C:\Users\...`, its `type`/`cd` do not
//! accept a forward-slash path). `shell` is still
//! parsed with the same [`RemoteShell`] rules the `task.run` working-directory
//! prefix uses, so invalid values fail the same way.
//!
//! Security posture: the prompt file lives in the remote user's home under a
//! hidden directory with a generated name, is created `0600` in a `0700`
//! directory, and is removed after the task. The command line contains the
//! path, never the prompt text. Static policy rules still gate the host and the
//! command template; the prompt itself is shown to a human in the approval
//! queue (`display`) rather than matched against command rules, which the prompt
//! is data for, not part of.

use std::sync::atomic::{AtomicU64, Ordering};

use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::AsyncWriteExt;

use crate::commands::{self, AppState};

use super::protocol::AgentRunParams;
use super::{cmd_quote, shell_quote, with_working_dir, RemoteShell};

/// Remote directory, relative to the SFTP home, that holds prompt files.
pub(crate) const PROMPT_DIR: &str = ".srs-agent";
/// Private directory below the SFTP home that holds the shared session folder.
const SESSION_ROOT: &str = ".srs";
/// Remote directory a dispatch with no `cwd` runs in. It is deliberately one
/// shared directory below the SFTP home: the agent's own files survive the
/// task, and the path is stable across app restarts.
pub(crate) const SESSION_DIR: &str = ".srs/sessions";
/// Largest accepted prompt, in UTF-8 bytes.
pub(crate) const MAX_PROMPT_BYTES: usize = 48 * 1024;
/// Largest accepted prompt *after JSON escaping*, in bytes. This is the form the
/// request line carries: quotes, backslashes and control characters grow 2–6×,
/// so a prompt under the raw cap can still build an oversized line. `agent.run`
/// validates this while parsing, i.e. before the prompt file is uploaded, so a
/// request that arrives as one readable line is refused with `validation`
/// instead of being uploaded and failing later.
///
/// It does not protect the line reader itself: a caller that writes a longer
/// line straight to the bridge hits the 64 KiB request-line cap first, and the
/// bridge answers `bad_request` and closes the connection. That is why `srs` and
/// `srs-mcp` also check the escaped size on their side.
pub(crate) const MAX_PROMPT_ESCAPED_BYTES: usize = 48 * 1024;
/// Largest accepted `cwd`, in bytes. The command line carries it, so it is far
/// smaller than the prompt; the bound only keeps a malformed field from growing
/// the request line.
pub(crate) const MAX_CWD_BYTES: usize = 4 * 1024;
/// Largest accepted `model`, in bytes.
pub(crate) const MAX_MODEL_BYTES: usize = 4 * 1024;
/// Largest accepted `customCommand`, in bytes. It is the command the caller
/// owns, but it still travels inside one request line.
pub(crate) const MAX_CUSTOM_COMMAND_BYTES: usize = 8 * 1024;
/// Stand-in for the upload path when the command is built *before* any remote
/// side effect. It is a plain path segment with no shell metacharacters: the
/// POSIX/PowerShell template is the command with only the path swapped out,
/// while cmd keeps the `%SRS_AGENT_PROMPT_FILE%` reference and substitutes the
/// real path in the command that runs. A custom `cwd` adds its shell guard only
/// to that running command too. Static policy checks and an `ask` approval run
/// against this template; the upload then rebuilds the command with the real
/// path, without a second gate.
pub(crate) const PROMPT_PLACEHOLDER: &str = "__SRS_AGENT_PROMPT__";
/// How cmd.exe spells the prompt file inside a custom command. cmd expands the
/// whole line before it runs any of it, so the variable cannot be read in the
/// same line that sets it; [`fill_cmd_prompt_references`] replaces the
/// reference with the path in the command that actually runs.
const CMD_PROMPT_REFERENCE: &str = "%SRS_AGENT_PROMPT_FILE%";
/// How many prompt characters an approval `display` previews. A human decides
/// on the shape of the request; the whole prompt is already in memory and the
/// preview must not turn the pending file into a second copy of it.
pub(crate) const PROMPT_PREVIEW_CHARS: usize = 400;
/// Suffix of a prompt file. Markdown is what codex/pi prompts are written in.
const PROMPT_EXTENSION: &str = "md";
/// Default `codex exec --sandbox` level when the caller names none.
const DEFAULT_SANDBOX: &str = "workspace-write";
/// Character ceiling for the (small) `codex login status` diagnostics quoted
/// into an error message. The bound is applied with `chars().take`, so it counts
/// characters, not bytes.
const PRECHECK_DIAGNOSTIC_CHARS: usize = 300;

/// Per-process part of a prompt file name, so two runs in the same millisecond
/// (or two app instances serving one host) never share a file.
static NEXT_PROMPT: AtomicU64 = AtomicU64::new(1);

/// The agent the prompt is handed to. `custom` runs a caller-supplied command
/// and is the only kind that may use a non-POSIX `shell`.
///
/// The variants mirror the runtimes the app ships descriptors for
/// (`runtime_registry.rs`); [`Self::as_str`] must keep returning the same ids.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentKind {
    Pi,
    Codex,
    Claude,
    Cursor,
    Qoder,
    Custom,
}

impl AgentKind {
    pub(crate) fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pi" => Ok(Self::Pi),
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            // `cursor` is the binary stem; `cursor-agent` is what the CLI answers
            // to and what the runtime table lists.
            "cursor-agent" | "cursor" => Ok(Self::Cursor),
            "qoderclicn" | "qoder" => Ok(Self::Qoder),
            "custom" => Ok(Self::Custom),
            other => Err(format!(
                "agent must be `codex`, `pi`, `claude`, `cursor-agent`, `qoderclicn` or `custom`, got `{other}`"
            )),
        }
    }

    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::Pi => "pi",
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Cursor => "cursor-agent",
            Self::Qoder => "qoderclicn",
            Self::Custom => "custom",
        }
    }

    /// Binary whose presence the bridge checks before building the command.
    /// `custom` is not checked: the caller owns that command.
    pub(crate) fn precheck_binary(&self) -> Option<&'static str> {
        match self {
            Self::Pi => Some("pi"),
            Self::Codex => Some("codex"),
            Self::Claude => Some("claude"),
            Self::Cursor => Some("cursor-agent"),
            Self::Qoder => Some("qoderclicn"),
            Self::Custom => None,
        }
    }

    /// Structured-output dialect of this agent's stdout. The CLIs are started in
    /// their JSONL mode by [`AgentRequest::command_body`]; the task stream uses
    /// this to parse one line at a time (`stream_events.rs`).
    pub(crate) fn stream_format(&self) -> super::stream_events::StreamFormat {
        use super::stream_events::StreamFormat;
        match self {
            Self::Codex => StreamFormat::CodexJson,
            Self::Pi => StreamFormat::PiJson,
            Self::Claude => StreamFormat::ClaudeStreamJson,
            Self::Cursor => StreamFormat::CursorStreamJson,
            Self::Qoder => StreamFormat::QoderStreamJson,
            Self::Custom => StreamFormat::Text,
        }
    }
}

/// `codex exec --sandbox` level. The bridge default is the documented one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sandbox {
    ReadOnly,
    WorkspaceWrite,
}

impl Sandbox {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).unwrap_or("") {
            "" | DEFAULT_SANDBOX => Ok(Self::WorkspaceWrite),
            "read-only" => Ok(Self::ReadOnly),
            other => Err(format!(
                "sandbox must be `read-only` or `workspace-write`, got `{other}`"
            )),
        }
    }

    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite => "workspace-write",
        }
    }
}

/// A validated `agent.run` request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentRequest {
    pub(crate) kind: AgentKind,
    /// Prompt text exactly as the caller sent it (already non-empty and within
    /// [`MAX_PROMPT_BYTES`]).
    pub(crate) prompt: String,
    pub(crate) cwd: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) sandbox: Sandbox,
    /// Set only for [`AgentKind::Custom`]; a non-empty value is refused for the
    /// other agents (the shared contract gives that command only to `custom`).
    pub(crate) custom_command: Option<String>,
    pub(crate) shell: RemoteShell,
    pub(crate) timeout_sec: Option<u64>,
}

/// Validate one agent prompt without a host: non-empty, within the raw 48 KiB
/// cap, no NUL byte, and within the JSON-escaped 48 KiB cap. Shared by
/// `agent.run` and `task.delegate` (the child `run_agent` re-checks the merged
/// profile + delegation prompt itself).
pub(crate) fn validate_prompt(prompt: &str) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Err("prompt must not be empty".into());
    }
    if prompt.len() > MAX_PROMPT_BYTES {
        return Err(format!(
            "prompt is {} bytes, which is more than the {} KiB agent limit; shorten it",
            prompt.len(),
            MAX_PROMPT_BYTES / 1024
        ));
    }
    if prompt.contains('\0') {
        return Err("prompt must not contain a NUL byte".into());
    }
    // The request travels as one JSON line. The reader answers a line over
    // 64 KiB with `bad_request` and closes the connection before the line is
    // parsed, so an escaped prompt that big is refused here as a validation
    // error instead. This cannot rescue a caller that writes such a line
    // straight to the bridge: the line cap fires first. `srs`/`srs-mcp`
    // check the escaped size on their side for that case.
    let escaped = serde_json::to_string(prompt)
        .map_err(|error| format!("prompt could not be JSON-encoded: {error}"))?;
    // `serde_json` always wraps the string in quotes; count the content.
    let escaped_len = escaped.len().saturating_sub(2);
    if escaped_len > MAX_PROMPT_ESCAPED_BYTES {
        return Err(format!(
            "prompt is {escaped_len} bytes after JSON escaping, which is more than the {} KiB agent limit; shorten it or remove characters a JSON string has to escape",
            MAX_PROMPT_ESCAPED_BYTES / 1024
        ));
    }
    Ok(())
}

impl AgentRequest {
    /// Validate and normalise the wire parameters.
    ///
    /// Everything checkable without a host is checked here: the kind, the
    /// prompt size, the sandbox, the shell, `customCommand`, and the `cwd`
    /// quoting for that shell. A refusal is a `validation` error the agent can
    /// fix, and it never causes an SSH dial.
    pub(crate) fn parse(raw: &AgentRunParams) -> Result<Self, String> {
        let kind = AgentKind::parse(&raw.agent)?;
        let prompt = raw.prompt.clone();
        validate_prompt(&prompt)?;
        let cwd = clean_field(raw.cwd.as_deref(), "cwd", MAX_CWD_BYTES)?;
        let model = clean_field(raw.model.as_deref(), "model", MAX_MODEL_BYTES)?;
        if model.as_deref().is_some_and(|value| value.starts_with('-')) {
            // A model that looks like a flag would be parsed as one by the CLI.
            return Err("model must not start with `-`".into());
        }
        let sandbox = Sandbox::parse(raw.sandbox.as_deref())?;
        let shell = RemoteShell::parse(raw.shell.as_deref())?;
        let custom_command = match kind {
            AgentKind::Custom => {
                let command = raw
                    .custom_command
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or_default();
                if command.is_empty() {
                    return Err(
                        "agent=custom requires customCommand: the remote command to run".into(),
                    );
                }
                if command.contains('\0') {
                    return Err("customCommand must not contain a NUL byte".into());
                }
                if command.len() > MAX_CUSTOM_COMMAND_BYTES {
                    return Err(format!(
                        "customCommand is {} bytes, which is more than the {} KiB limit; shorten it",
                        command.len(),
                        MAX_CUSTOM_COMMAND_BYTES / 1024
                    ));
                }
                Some(command.to_string())
            }
            // `customCommand` belongs to `custom` alone: the built-in agents run
            // their own command, so a caller that still sends one is told instead
            // of having it silently dropped (and the front ends reject it too).
            AgentKind::Pi | AgentKind::Codex | AgentKind::Claude | AgentKind::Cursor
            | AgentKind::Qoder => {
                if raw
                    .custom_command
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
                {
                    return Err(format!(
                        "customCommand is only valid for agent=custom; agent={} runs its own command",
                        kind.as_str()
                    ));
                }
                None
            }
        };
        if shell != RemoteShell::Posix && kind != AgentKind::Custom {
            return Err(format!(
                "agent={} supports only --shell posix: its command template uses POSIX input redirection or command substitution; use agent=custom for cmd/powershell remotes",
                kind.as_str()
            ));
        }
        // Validate the cwd quoting now, before any remote side effect, using the
        // same `cd` prefix the task will get.
        with_working_dir(cwd.as_deref(), "agent.run", shell)?;
        Ok(Self {
            kind,
            prompt,
            cwd,
            model,
            sandbox,
            custom_command,
            shell,
            timeout_sec: raw.timeout_sec,
        })
    }

    /// The agent command without the `cwd` prefix. `prompt_path` is the absolute
    /// remote path the prompt was uploaded to; it is always shell quoted. For
    /// `cmd`/`powershell`, a Windows SFTP home that starts with `/C:/...` is
    /// normalized to `C:/...` for the command; the SFTP side keeps the original
    /// path (see [`upload_prompt`]).
    pub(crate) fn command_body(&self, prompt_path: &str) -> Result<String, String> {
        let quoted_path = shell_quote(prompt_path);
        match self.kind {
            AgentKind::Codex => {
                // `--json` makes stdout JSONL (`stream_events.rs`, `codex exec`
                // schema). `--skip-git-repo-check` only skips codex's trust/git
                // repo check; `--sandbox` still applies to the run.
                let mut command = format!(
                    "codex exec --json --sandbox {} --skip-git-repo-check",
                    self.sandbox.as_str()
                );
                if let Some(model) = self.model.as_deref() {
                    command.push_str(&format!(" -m {}", shell_quote(model)));
                }
                // No `PROMPT` argument: `codex exec` reads stdin. `--stdin` is
                // not a flag (codex 0.162.1 refuses it as unexpected).
                command.push_str(&format!(" < {quoted_path}"));
                Ok(command)
            }
            AgentKind::Pi => {
                // `-p` is non-interactive, `--mode json` is pi's JSONL stream.
                // The options must sit before `--`, and `--` keeps a prompt that
                // starts with `-` from being read as one.
                //
                // `--` and the prompt are followed by an explicit stdin close.
                // The SSH task channel keeps the remote stdin open, and Pi
                // 1.9.0 blocks waiting on it even though the prompt arrives as
                // an argument: on Linux ZXdev the same command hung with an
                // empty stdout, while `sleep 20 | pi ...` with `< /dev/null`
                // exited 0 and streamed its JSONL. The prompt is still read from
                // the file through `$(cat ...)`, so nothing is lost.
                let mut command = String::from("pi -p --mode json");
                if let Some(model) = self.model.as_deref() {
                    command.push_str(&format!(" --model {}", shell_quote(model)));
                }
                command.push_str(&format!(" -- \"$(cat {quoted_path})\" < /dev/null"));
                Ok(command)
            }
            AgentKind::Claude => {
                // `stream-json` needs `--verbose` in print mode (claude 2.1.296
                // refuses the combination without it). `--include-partial-messages`
                // turns on the `stream_event` frames the parser streams; without
                // it only whole `assistant` messages arrive. Claude reads the
                // prompt from stdin in `-p` mode.
                let mut command = String::from(
                    "claude -p --output-format stream-json --verbose --include-partial-messages",
                );
                if let Some(model) = self.model.as_deref() {
                    command.push_str(&format!(" --model {}", shell_quote(model)));
                }
                command.push_str(&format!(" < {quoted_path}"));
                Ok(command)
            }
            AgentKind::Cursor => {
                // `--stream-partial-output` emits per-token `assistant` frames;
                // `--` ends option parsing so a prompt that starts with `-` is a
                // message (verified on cursor-agent 2026.12.10). cursor-agent
                // takes the prompt as a positional argument, not stdin, so the
                // prompt stays in the command line and the channel's open stdin
                // is closed with `< /dev/null` (same Pi 1.9.0 finding: a CLI
                // given a prompt argument can still block on an open stdin).
                //
                // Deliberately no `-f`/force: Cursor's workspace trust is a
                // product and safety decision of the CLI, so the adapter must
                // not pre-approve a directory on the user's behalf. The default
                // cwd `~/.srs/sessions` is a fresh directory, so the first run
                // there can stop at a trust prompt or fail on it; acceptance has
                // to record that outcome instead of silently bypassing trust.
                let mut command = String::from(
                    "cursor-agent -p --output-format stream-json --stream-partial-output",
                );
                if let Some(model) = self.model.as_deref() {
                    command.push_str(&format!(" --model {}", shell_quote(model)));
                }
                command.push_str(&format!(" -- \"$(cat {quoted_path})\" < /dev/null"));
                Ok(command)
            }
            AgentKind::Qoder => {
                // qoderclicn is a claude-code fork: same flags, and it reads the
                // prompt from stdin when stdin is not a TTY. `--verbose` is only
                // required by claude, so it is not added here.
                let mut command = String::from("qoderclicn -p --output-format stream-json");
                if let Some(model) = self.model.as_deref() {
                    command.push_str(&format!(" --model {}", shell_quote(model)));
                }
                command.push_str(&format!(" < {quoted_path}"));
                Ok(command)
            }
            AgentKind::Custom => self.custom_body(prompt_path, false),
        }
    }

    /// The custom command plus the prompt file variable. `with_cwd` adds a
    /// directory guard *inside* the command; every shell needs it, because the
    /// user command may contain `;` or `&` and must not run when the `cd`
    /// failed.
    fn custom_body(&self, prompt_path: &str, with_cwd: bool) -> Result<String, String> {
        let command = self.custom_command.as_deref().unwrap_or_default();
        let cwd = if with_cwd {
            self.cwd
                .as_deref()
                .map(str::trim)
                .filter(|cwd| !cwd.is_empty())
        } else {
            None
        };
        Ok(match self.shell {
            RemoteShell::Posix => {
                // `export` (not a per-command assignment) so the variable also
                // reaches a `cd x && ./agent.sh` body.
                let export = format!("export SRS_AGENT_PROMPT_FILE={};", shell_quote(prompt_path));
                match cwd {
                    // The group must hold the complete user command: a plain
                    // `cd x; <command>` would run the command in the old
                    // directory when the `cd` failed.
                    Some(cwd) => format!("{export} cd {} && {{ {command}\n}}", shell_quote(cwd)),
                    None => format!("{export} {command}"),
                }
            }
            RemoteShell::Cmd => {
                let path = cmd_agent_path(prompt_path);
                // The template is built before the upload, so it keeps the
                // reference a human can read; the command that actually runs
                // spells the path out, because cmd expands the whole line
                // before running the `set` on the same line.
                let command = if prompt_path == PROMPT_PLACEHOLDER {
                    command.to_string()
                } else {
                    fill_cmd_prompt_references(command, &path)
                };
                let assignment = cmd_assignment(&path)?;
                match cwd {
                    // `cd /d <cwd> || exit /b 1 & set ... & <command>`: `||`
                    // binds to the `cd` alone, so a failed `cd` runs `exit /b 1`
                    // and the cmd script ends before the `set` or the user
                    // command. On success the user command runs as written,
                    // including an unquoted `(` or `)`. There is deliberately no
                    // `( ... )` group: cmd closes a group at the first unquoted
                    // `)`, so `echo draft) & echo LEAK` escaped it and
                    // `echo (draft)` was a syntax error. `&&` (not `&`) with no
                    // `cwd` is unchanged: the `set` cannot fail in practice.
                    Some(cwd) => format!(
                        "cd /d {} || exit /b 1 & {assignment} & {command}",
                        cmd_quote(cwd)?
                    ),
                    None => format!("{assignment} && {command}"),
                }
            }
            RemoteShell::PowerShell => {
                let assignment = format!(
                    "$env:SRS_AGENT_PROMPT_FILE = {}",
                    powershell_quote(&windows_agent_path(prompt_path))
                );
                match cwd {
                    // `-ErrorAction Stop` turns a missing directory into a
                    // terminating error, so the command never runs elsewhere.
                    Some(cwd) => format!(
                        "Set-Location -LiteralPath {} -ErrorAction Stop; {assignment}; {command}",
                        powershell_quote(cwd)
                    ),
                    None => format!("{assignment}; {command}"),
                }
            }
        })
    }

    /// The command the task actually runs: [`AgentRequest::command_body`] plus
    /// the `cwd` prefix of the selected shell.
    ///
    /// For `custom` the body is user text that may contain `;`, `&` or `|`, so
    /// the generic `cd <cwd> && <body>` prefix would only guard the
    /// export/assignment. Every shell therefore gets
    /// [`AgentRequest::custom_body`] with the working directory inside the
    /// command: POSIX and PowerShell end the script on a failed `cd`, and cmd
    /// uses `cd /d <cwd> || exit /b 1 & set ... & <command>` (no bracket group,
    /// so the user's own `(`/`)` stay literal).
    pub(crate) fn remote_command(&self, prompt_path: &str) -> Result<String, String> {
        let has_cwd = self
            .cwd
            .as_deref()
            .map(str::trim)
            .is_some_and(|cwd| !cwd.is_empty());
        if self.kind == AgentKind::Custom && has_cwd {
            return self.custom_body(prompt_path, true);
        }
        let body = self.command_body(prompt_path)?;
        with_working_dir(self.cwd.as_deref(), &body, self.shell)
    }

    /// Human-readable admission text for `mode: "ask"`. The pending approval
    /// file keeps this so the person deciding sees the prompt, not only the
    /// command template. The preview is bounded so a large prompt cannot make
    /// the pending document unreadable.
    pub(crate) fn approval_display(&self, host_label: &str) -> String {
        self.approval_display_scoped("Remote agent", host_label)
    }

    /// The same text for a local dispatch (P0.2). The CLI starts on this
    /// machine, so the first line must not call the run remote; every following
    /// line is identical, because the person deciding reads the same fields.
    pub(crate) fn local_approval_display(&self, host_label: &str) -> String {
        self.approval_display_scoped("Local agent", host_label)
    }

    fn approval_display_scoped(&self, scope: &str, host_label: &str) -> String {
        let mut text = format!("{scope} `{}`", self.kind.as_str());
        // Every field but the agent kind is caller text: flatten it to one line
        // and drop bidi controls, or a newline/bidi override in `cwd` could
        // forge an extra approval row.
        let host_label = flat_field(host_label);
        if !host_label.is_empty() {
            text.push_str(&format!(" on {host_label}"));
        }
        // The prompt preview comes directly after the agent/host line: a table
        // row is truncated at 80 columns, so a prompt placed after cwd/model/
        // sandbox would be cut off in the Approvals list.
        text.push_str(&format!(
            "\nprompt ({} bytes):\n{}",
            self.prompt.len(),
            prompt_preview(&self.prompt)
        ));
        if let Some(cwd) = self.cwd.as_deref() {
            text.push_str(&format!("\ncwd: {}", flat_field(cwd)));
        }
        if let Some(model) = self.model.as_deref() {
            text.push_str(&format!("\nmodel: {}", flat_field(model)));
        }
        if self.kind == AgentKind::Codex {
            text.push_str(&format!("\nsandbox: {}", self.sandbox.as_str()));
        }
        text
    }
}

/// A trimmed optional parameter; empty means "not set", a NUL is refused
/// because it cannot survive an SSH command or a JSON file name, and `limit`
/// bounds it before any remote side effect.
fn clean_field(raw: Option<&str>, name: &str, limit: usize) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.contains('\0') {
        return Err(format!("{name} must not contain a NUL byte"));
    }
    if value.len() > limit {
        return Err(format!(
            "{name} is {} bytes, which is more than the {} KiB limit; shorten it",
            value.len(),
            limit / 1024
        ));
    }
    Ok(Some(value.to_string()))
}

/// SFTP `realpath` on a Windows server usually reports the home as
/// `/C:/Users/<user>`. `cmd.exe` and PowerShell address that drive by its
/// `C:/...` spelling, so a leading `/` in front of a drive letter is dropped for
/// the command side. Any other path is returned unchanged; this only rewrites
/// the command text, never the path used for the SFTP write/remove.
fn windows_agent_path(path: &str) -> String {
    let trimmed = path.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        trimmed[1..].to_string()
    } else {
        trimmed.to_string()
    }
}

/// The prompt path as cmd.exe needs it: no leading drive slash and backslashes
/// throughout. `type "C:/Users/u/p.md"` is refused by cmd ("The system cannot
/// find the path specified"), while `type "C:\Users\u\p.md"` works. Only the
/// command text is rewritten; the SFTP write/remove keep the server's path.
fn cmd_agent_path(path: &str) -> String {
    windows_agent_path(path).replace('/', "\\")
}

/// Replace `%SRS_AGENT_PROMPT_FILE%` references in a cmd custom command with
/// the real prompt path. cmd expands a whole line before running any part of it,
/// so `set "X=path" && type "%X%"` reads the old value (`cmd /c` or `call` do
/// not defer that expansion either). The command text must already carry the
/// path. The quoted reference keeps its quotes around the path, so a path with
/// spaces stays one argument; a bare reference becomes the path itself. The
/// `set` assignment stays in the command so a wrapper script started by the
/// user still sees the variable.
fn fill_cmd_prompt_references(command: &str, path: &str) -> String {
    let quoted_reference = format!("\"{CMD_PROMPT_REFERENCE}\"");
    let quoted_path = format!("\"{path}\"");
    let command = command.replace(&quoted_reference, &quoted_path);
    command.replace(CMD_PROMPT_REFERENCE, path)
}

/// `set "SRS_AGENT_PROMPT_FILE=<path>"`, the cmd.exe spelling of an environment
/// assignment that only applies to the following command.
fn cmd_assignment(path: &str) -> Result<String, String> {
    if path.contains('"') || path.contains('%') || path.contains(['\r', '\n']) {
        return Err(
            "the agent prompt path must not contain `\"`, `%` or newlines for --shell cmd".into(),
        );
    }
    Ok(format!("set \"SRS_AGENT_PROMPT_FILE={path}\""))
}

/// PowerShell single-quote quoting (same rules as the `cwd` prefix).
fn powershell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// True for the Unicode bidirectional formatting controls that can reorder the
/// text around them without being `char::is_control`: the embedding/override
/// range (U+202A–U+202E), the isolate range (U+2066–U+2069) and the two
/// directional marks (U+200E/U+200F). Shared with `srs approvals list`, whose
/// pending files are user-writable.
pub(crate) fn is_bidi_control(character: char) -> bool {
    matches!(
        character,
        '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}'
    )
}

/// Collapse one display field to a single flat line: control characters and bidi
/// controls become spaces, whitespace runs collapse, and the result is trimmed.
fn flat_field(value: &str) -> String {
    let mut text = String::with_capacity(value.len());
    let mut pending_space = false;
    for character in value.chars() {
        if character.is_whitespace() || character.is_control() || is_bidi_control(character) {
            pending_space = !text.is_empty();
            continue;
        }
        if pending_space {
            text.push(' ');
            pending_space = false;
        }
        text.push(character);
    }
    text
}

/// Replace control characters (except newline/tab) and bidi controls with a
/// space and cut the preview at [`PROMPT_PREVIEW_CHARS`] characters, marking the
/// cut.
fn prompt_preview(prompt: &str) -> String {
    let mut text = String::new();
    let mut truncated = false;
    for (index, character) in prompt.chars().enumerate() {
        if index >= PROMPT_PREVIEW_CHARS {
            truncated = true;
            break;
        }
        match character {
            '\n' | '\t' => text.push(character),
            other if other.is_control() || is_bidi_control(other) => text.push(' '),
            other => text.push(other),
        }
    }
    if truncated {
        text.push('…');
    }
    text
}

/// `prompt-<unix ms>-<pid>-<counter>.md`: a single portable path segment.
fn prompt_file_name(now_millis: u64, pid: u32, counter: u64) -> String {
    format!("prompt-{now_millis}-{pid}-{counter}.{PROMPT_EXTENSION}")
}

/// Join the remote home and one child segment with forward slashes. The home is
/// what the server's SFTP `realpath(".")` reported, so it is already absolute;
/// a trailing separator is dropped instead of producing `//`.
fn join_remote(home: &str, child: &str) -> Result<String, String> {
    let home = home.trim();
    if home.is_empty() {
        return Err("the remote home directory resolved to an empty path".into());
    }
    if home.contains('\0') || child.contains('\0') {
        return Err("the remote prompt path must not contain a NUL byte".into());
    }
    let base = home.trim_end_matches(['/', '\\']);
    if base.is_empty() {
        Ok(format!("/{child}"))
    } else {
        Ok(format!("{base}/{child}"))
    }
}

/// The remote directory that holds prompt files.
pub(crate) fn prompt_directory(home: &str) -> Result<String, String> {
    join_remote(home, PROMPT_DIR)
}

/// The full remote path of one prompt file.
pub(crate) fn prompt_path(home: &str, file_name: &str) -> Result<String, String> {
    let directory = prompt_directory(home)?;
    join_remote(&directory, file_name)
}

/// The shared directory a task without `cwd` runs in: `<home>/.srs/sessions`.
pub(crate) fn session_directory(home: &str) -> Result<String, String> {
    join_remote(home, SESSION_DIR)
}

/// The parent of the session directory, created and tightened alongside it.
fn session_root(home: &str) -> Result<String, String> {
    join_remote(home, SESSION_ROOT)
}

/// Create `<home>/.srs/sessions` (and `.srs`) on the remote host and return the
/// directory as the command should spell it. A Windows SFTP home reported as
/// `/C:/Users/...` is rewritten to `C:/...` for cmd/PowerShell; only the command
/// path is rewritten, the SFTP calls keep the server's spelling.
///
/// The directories are created 0700 where the server honors it. A server that
/// refuses the mode is logged, not fatal: the task is still useful, and the
/// files the agent writes remain governed by the remote account's umask.
pub(crate) async fn ensure_session_directory(
    state: &AppState,
    connection_id: &str,
) -> Result<String, String> {
    let home = commands::sftp_realpath(state, connection_id.to_string(), ".".to_string())
        .await
        .map_err(|error| {
            format!("Could not resolve the remote home directory for the default session directory: {error}")
        })?;
    let directory = session_directory(&home)?;
    commands::sftp_mkdir(
        state,
        connection_id.to_string(),
        directory.clone(),
        true,
    )
    .await
    .map_err(|error| {
        format!("Could not create the default session directory {directory}: {error}")
    })?;
    let root = session_root(&home)?;
    if let Ok((_, sftp)) = commands::connection(state, connection_id).await {
        for path in [root, directory.clone()] {
            if let Err(error) = sftp
                .set_metadata(
                    &path,
                    FileAttributes {
                        permissions: Some(0o700),
                        ..Default::default()
                    },
                )
                .await
            {
                eprintln!(
                    "srs agent: could not set 0700 on the remote session directory {path}: {error}"
                );
            }
        }
    }
    Ok(windows_agent_path(&directory))
}

/// Upload `prompt` and return its absolute remote path (the path reported by
/// the server, which the SFTP cleanup also uses).
///
/// Order matters: resolve the home, create `.srs-agent`, tighten it to `0700`,
/// open the file with `CREATE 0600`, write, then verify the mode. A directory
/// whose `chmod` is refused is logged (the file inside is still `0600`); a file
/// that ends up group/other-accessible is repaired with `chmod`, and if that is
/// refused the partial upload is removed and the request fails: a prompt can
/// contain source code or secrets and must not be left world-readable.
pub(crate) async fn upload_prompt(
    state: &AppState,
    connection_id: &str,
    prompt: &str,
) -> Result<String, String> {
    let home = commands::sftp_realpath(state, connection_id.to_string(), ".".to_string())
        .await
        .map_err(|error| {
            format!("Could not resolve the remote home directory for the agent prompt: {error}")
        })?;
    let file_name = prompt_file_name(
        super::tasks::now_millis(),
        std::process::id(),
        NEXT_PROMPT.fetch_add(1, Ordering::Relaxed),
    );
    let directory = prompt_directory(&home)?;
    let path = prompt_path(&home, &file_name)?;
    commands::sftp_mkdir(state, connection_id.to_string(), directory.clone(), false)
        .await
        .map_err(|error| {
            format!("Could not create the remote agent prompt directory {directory}: {error}")
        })?;
    let (_, sftp) = commands::connection(state, connection_id)
        .await
        .map_err(|error| {
            format!("Could not open the SFTP session for the agent prompt: {error}")
        })?;
    if let Err(error) = sftp
        .set_metadata(
            &directory,
            FileAttributes {
                permissions: Some(0o700),
                ..Default::default()
            },
        )
        .await
    {
        eprintln!(
            "srs agent: could not set 0700 on the remote agent prompt directory {directory}: {error}"
        );
    }
    let mut file = match sftp
        .open_with_flags_and_attributes(
            &path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            FileAttributes {
                permissions: Some(0o600),
                ..Default::default()
            },
        )
        .await
    {
        Ok(file) => file,
        Err(error) => {
            return Err(format!(
                "Could not create the agent prompt {path} with 0600: {error}"
            ));
        }
    };
    if let Err(error) = file.write_all(prompt.as_bytes()).await {
        let _ = sftp.remove_file(&path).await;
        return Err(format!(
            "Could not upload the agent prompt to {path}: {error}"
        ));
    }
    if let Err(error) = file.close().await {
        let _ = sftp.remove_file(&path).await;
        return Err(format!(
            "Could not finish the agent prompt upload to {path}: {error}"
        ));
    }
    // Some servers ignore the attributes of OPEN. Check the mode and repair it;
    // a server that reports no mode cannot be verified, which is logged too.
    match sftp.metadata(&path).await {
        Ok(metadata) => match metadata.permissions {
            Some(mode) if mode & 0o077 == 0 => {}
            Some(mode) => {
                let repair = sftp
                    .set_metadata(
                        &path,
                        FileAttributes {
                            permissions: Some(0o600),
                            ..Default::default()
                        },
                    )
                    .await;
                if let Err(error) = repair {
                    let _ = sftp.remove_file(&path).await;
                    return Err(format!(
                        "The remote agent prompt {path} was created with mode {:o}, and changing it to 0600 failed: {error}. The prompt was removed",
                        mode & 0o7777
                    ));
                }
                eprintln!(
                    "srs agent: the remote agent prompt {path} was created with mode {:o} and repaired to 0600",
                    mode & 0o7777
                );
            }
            None => eprintln!(
                "srs agent: the remote server did not report a mode for the agent prompt {path}; 0600 was requested on create but cannot be verified"
            ),
        },
        Err(error) => eprintln!(
            "srs agent: could not verify the mode of the remote agent prompt {path}: {error}"
        ),
    }
    Ok(path)
}

/// Remove one prompt file. Best effort: a vanished session or a rejected
/// remove only costs a leftover file in the remote home, so it is logged.
pub(crate) async fn remove_prompt(state: &AppState, connection_id: &str, path: &str) {
    let Ok((_, sftp)) = commands::connection(state, connection_id).await else {
        eprintln!(
            "srs agent: could not remove the remote agent prompt {path}: the SSH session is gone"
        );
        return;
    };
    if let Err(error) = sftp.remove_file(path).await {
        eprintln!("srs agent: could not remove the remote agent prompt {path}: {error}");
    }
}

/// Clean up off the request path: the task's final events must not wait for an
/// SFTP round trip, and a failed cleanup is not a task failure.
pub(crate) fn spawn_prompt_cleanup(
    state: std::sync::Arc<AppState>,
    connection_id: String,
    path: String,
) {
    tokio::spawn(async move {
        remove_prompt(&state, &connection_id, &path).await;
    });
}

/// The precheck for "is the CLI there": `command -v <binary>`.
pub(crate) fn command_v_command(binary: &str) -> String {
    format!("command -v {}", shell_quote(binary))
}

/// Prefix a POSIX command with the login shell's `PATH`.
///
/// A CLI installed by nvm or below a profile-only directory (ZXdev `codex`/`pi`,
/// mac `~/.pi/agent/bin`) is found by the runtime probe's login-shell pass but
/// not by the non-interactive shell that runs a task. When the precheck needed
/// that fallback, the command runs with the same `PATH` the probe saw. `PATH` is
/// already exported, so the assignment carries into the `cd` and the agent
/// command. The value is one quoted shell word; without a fallback the command
/// is unchanged.
pub(crate) fn with_login_path(command: &str, path: Option<&str>) -> String {
    let Some(path) = path.map(str::trim).filter(|path| !path.is_empty()) else {
        return command.to_string();
    };
    format!("PATH={}:\"$PATH\"; {command}", shell_quote(path))
}

/// The second codex precheck. A non-zero status means "not logged in"; the
/// bridge turns that into `agent_not_logged_in` with the diagnostic tail.
pub(crate) const CODEX_LOGIN_STATUS_COMMAND: &str = "codex login status";

/// The diagnostic tail quoted into a precheck error. Control characters are
/// flattened and the text is bounded so one chatty CLI cannot bloat an error.
pub(crate) fn precheck_diagnostic(stdout: &str, stderr: &str) -> String {
    let raw = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    };
    let mut text: String = raw
        .trim()
        .chars()
        .map(|character| {
            if character.is_control() && character != '\t' {
                ' '
            } else {
                character
            }
        })
        .take(PRECHECK_DIAGNOSTIC_CHARS)
        .collect();
    text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        "no diagnostic output".to_string()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(agent: &str, prompt: &str) -> AgentRunParams {
        AgentRunParams {
            host: "Fixture".into(),
            agent: agent.into(),
            prompt: prompt.into(),
            cwd: None,
            model: None,
            sandbox: None,
            custom_command: None,
            shell: None,
            timeout_sec: None,
            profile_id: None,
            delegates: Vec::new(),
        }
    }

    fn request(agent: &str, prompt: &str) -> AgentRequest {
        AgentRequest::parse(&params(agent, prompt)).expect("parameters must validate")
    }

    #[test]
    fn the_documented_agents_and_their_aliases_are_accepted() {
        assert_eq!(AgentKind::parse("pi").unwrap(), AgentKind::Pi);
        assert_eq!(AgentKind::parse(" codex ").unwrap(), AgentKind::Codex);
        assert_eq!(AgentKind::parse("CUSTOM").unwrap(), AgentKind::Custom);
        assert_eq!(AgentKind::parse("claude").unwrap(), AgentKind::Claude);
        assert_eq!(AgentKind::parse("cursor-agent").unwrap(), AgentKind::Cursor);
        assert_eq!(AgentKind::parse(" cursor ").unwrap(), AgentKind::Cursor);
        assert_eq!(AgentKind::parse("qoderclicn").unwrap(), AgentKind::Qoder);
        assert_eq!(AgentKind::parse("QODER").unwrap(), AgentKind::Qoder);
        for raw in ["", "gpt", "pii", "custom agent", "gemini"] {
            let error = AgentKind::parse(raw).expect_err("must be refused");
            assert!(error.contains("agent must be"), "{raw}: {error}");
        }
    }

    /// The ids the parser accepts and the ids it prints are the same ones the
    /// runtime table lists (`runtime_registry.rs`), so a persisted task record
    /// can always be parsed back.
    #[test]
    fn the_agent_ids_round_trip_through_the_parser() {
        for kind in [
            AgentKind::Pi,
            AgentKind::Codex,
            AgentKind::Claude,
            AgentKind::Cursor,
            AgentKind::Qoder,
            AgentKind::Custom,
        ] {
            assert_eq!(AgentKind::parse(kind.as_str()).unwrap(), kind);
        }
        assert_eq!(AgentKind::Cursor.as_str(), "cursor-agent");
        assert_eq!(AgentKind::Qoder.as_str(), "qoderclicn");
    }

    #[test]
    fn each_agent_selects_its_own_structured_stream() {
        use super::super::stream_events::StreamFormat;
        assert_eq!(AgentKind::Codex.stream_format(), StreamFormat::CodexJson);
        assert_eq!(AgentKind::Pi.stream_format(), StreamFormat::PiJson);
        assert_eq!(
            AgentKind::Claude.stream_format(),
            StreamFormat::ClaudeStreamJson
        );
        assert_eq!(
            AgentKind::Cursor.stream_format(),
            StreamFormat::CursorStreamJson
        );
        assert_eq!(
            AgentKind::Qoder.stream_format(),
            StreamFormat::QoderStreamJson
        );
        // A custom command's stdout is not a known dialect; it stays text.
        assert_eq!(AgentKind::Custom.stream_format(), StreamFormat::Text);
    }

    #[test]
    fn a_prompt_must_be_present_and_fit_the_48_kib_limit() {
        for prompt in ["", "   ", "\n\t "] {
            let error =
                AgentRequest::parse(&params("pi", prompt)).expect_err("an empty prompt must fail");
            assert!(error.contains("prompt"), "{error}");
        }
        let at_cap = "x".repeat(MAX_PROMPT_BYTES);
        assert!(AgentRequest::parse(&params("pi", &at_cap)).is_ok());
        let too_long = "x".repeat(MAX_PROMPT_BYTES + 1);
        let error =
            AgentRequest::parse(&params("pi", &too_long)).expect_err("over the cap must fail");
        assert!(error.contains("48"), "{error}");
        // The limit is bytes, not characters: 16 KiB of 3-byte characters is
        // 48 KiB, one more character is over.
        let multibyte_at_cap = "拒".repeat(MAX_PROMPT_BYTES / 3);
        assert_eq!(multibyte_at_cap.len(), MAX_PROMPT_BYTES);
        assert!(AgentRequest::parse(&params("pi", &multibyte_at_cap)).is_ok());
        let multibyte_over = format!("{multibyte_at_cap}拒");
        let error = AgentRequest::parse(&params("pi", &multibyte_over))
            .expect_err("a multi-byte prompt over the byte cap must fail");
        assert!(error.contains("bytes"), "{error}");
    }

    #[test]
    fn custom_needs_a_command_and_the_other_agents_refuse_it() {
        let error = AgentRequest::parse(&params("custom", "hi"))
            .expect_err("custom without a command must fail");
        assert!(error.contains("customCommand"), "{error}");
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("   ".into());
        assert!(AgentRequest::parse(&raw).is_err());

        let mut raw = params("custom", "hi");
        raw.custom_command = Some("  sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'  ".into());
        let parsed = AgentRequest::parse(&raw).expect("custom with a command must pass");
        assert_eq!(
            parsed.custom_command.as_deref(),
            Some("sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'")
        );

        // The built-in agents run their own command, so a customCommand is
        // refused here exactly as `srs agent run` and `srs_agent_run` refuse it:
        // one shared contract instead of a field the bridge silently drops.
        for agent in ["pi", "codex", "claude", "cursor-agent", "qoderclicn"] {
            let mut raw = params(agent, "hi");
            raw.custom_command = Some("ignored".into());
            let error = AgentRequest::parse(&raw)
                .expect_err("customCommand must be refused for a built-in agent");
            assert!(error.contains("customCommand"), "{agent}: {error}");
            assert!(error.contains("agent=custom"), "{agent}: {error}");
        }
        // An empty/blank field is "not set", not a refusal.
        for agent in ["pi", "codex", "claude", "cursor-agent", "qoderclicn"] {
            let mut raw = params(agent, "hi");
            raw.custom_command = Some("   ".into());
            assert!(AgentRequest::parse(&raw).is_ok(), "{agent}");
        }
    }

    #[test]
    fn non_prompt_fields_are_bounded_before_any_remote_step() {
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("x".repeat(MAX_CUSTOM_COMMAND_BYTES + 1));
        let error = AgentRequest::parse(&raw).expect_err("a huge customCommand must be refused");
        assert!(error.contains("customCommand"), "{error}");
        assert!(error.contains("8 KiB"), "{error}");
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("x".repeat(MAX_CUSTOM_COMMAND_BYTES));
        assert!(AgentRequest::parse(&raw).is_ok());

        let mut raw = params("pi", "hi");
        raw.cwd = Some("x".repeat(MAX_CWD_BYTES + 1));
        let error = AgentRequest::parse(&raw).expect_err("a huge cwd must be refused");
        assert!(error.contains("cwd"), "{error}");
        assert!(error.contains("4 KiB"), "{error}");

        let mut raw = params("pi", "hi");
        raw.model = Some("x".repeat(MAX_MODEL_BYTES + 1));
        let error = AgentRequest::parse(&raw).expect_err("a huge model must be refused");
        assert!(error.contains("model"), "{error}");
        assert!(error.contains("4 KiB"), "{error}");
        let mut raw = params("pi", "hi");
        raw.model = Some("x".repeat(MAX_MODEL_BYTES));
        assert!(AgentRequest::parse(&raw).is_ok());
    }

    #[test]
    fn the_sandbox_defaults_to_workspace_write() {
        assert_eq!(Sandbox::parse(None).unwrap(), Sandbox::WorkspaceWrite);
        assert_eq!(Sandbox::parse(Some("")).unwrap(), Sandbox::WorkspaceWrite);
        assert_eq!(
            Sandbox::parse(Some("workspace-write")).unwrap(),
            Sandbox::WorkspaceWrite
        );
        assert_eq!(
            Sandbox::parse(Some("read-only")).unwrap(),
            Sandbox::ReadOnly
        );
        let error = Sandbox::parse(Some("danger-full-access")).expect_err("must be refused");
        assert!(error.contains("sandbox"), "{error}");
    }

    #[test]
    fn the_codex_template_matches_the_shared_contract() {
        let request = request("codex", "prompt");
        // `codex exec` reads stdin when it gets no PROMPT argument; `--stdin`
        // does not exist and is rejected as an unexpected argument.
        // `--skip-git-repo-check` keeps codex from refusing a directory outside
        // a trusted git checkout; it does not replace `--sandbox`. `--json` is
        // the JSONL stream `stream_events.rs` parses.
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-1.md")
                .unwrap(),
            "codex exec --json --sandbox workspace-write --skip-git-repo-check < '/home/u/.srs-agent/prompt-1.md'"
        );
        assert!(!request
            .command_body("/home/u/.srs-agent/prompt-1.md")
            .unwrap()
            .contains("--stdin"));
    }

    #[test]
    fn the_codex_template_carries_model_and_cwd() {
        let mut raw = params("codex", "prompt");
        raw.cwd = Some("/srv/app".into());
        raw.model = Some("gpt-5-codex".into());
        raw.sandbox = Some("read-only".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let body = request
            .command_body("/home/u/.srs-agent/prompt-2.md")
            .unwrap();
        assert_eq!(
            body,
            "codex exec --json --sandbox read-only --skip-git-repo-check -m 'gpt-5-codex' < '/home/u/.srs-agent/prompt-2.md'"
        );
        assert_eq!(
            request
                .remote_command("/home/u/.srs-agent/prompt-2.md")
                .unwrap(),
            format!("cd '/srv/app' && {body}")
        );
    }

    #[test]
    fn the_pi_template_matches_the_shared_contract() {
        let mut raw = params("pi", "prompt");
        raw.model = Some("gpt-5".into());
        let request = AgentRequest::parse(&raw).unwrap();
        // The trailing `< /dev/null` is what keeps Pi from blocking on the SSH
        // channel's open stdin (Pi 1.9.0 waits on stdin even with a prompt
        // argument).
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-3.md")
                .unwrap(),
            "pi -p --mode json --model 'gpt-5' -- \"$(cat '/home/u/.srs-agent/prompt-3.md')\" < /dev/null"
        );
    }

    #[test]
    fn a_prompt_that_starts_with_a_dash_stays_a_pi_message() {
        // The prompt text only exists remotely, inside `$(cat ...)`, so the
        // option guard must be in the template: everything after `--` is a
        // message, including `-` and `---help`.
        for prompt in ["-", "---help", "-p --dangerously"] {
            let request = request("pi", prompt);
            let command = request
                .command_body("/home/u/.srs-agent/prompt-dash.md")
                .unwrap();
            assert!(command.starts_with("pi -p --mode json -- \""), "{prompt}: {command}");
            assert_eq!(
                command,
                "pi -p --mode json -- \"$(cat '/home/u/.srs-agent/prompt-dash.md')\" < /dev/null"
            );
        }
        // Options stay before the marker even when a model is given.
        let mut raw = params("pi", "---");
        raw.model = Some("gpt-5".into());
        let command = AgentRequest::parse(&raw)
            .unwrap()
            .command_body("/home/u/p.md")
            .unwrap();
        assert_eq!(
            command,
            "pi -p --mode json --model 'gpt-5' -- \"$(cat '/home/u/p.md')\" < /dev/null"
        );
    }

    #[test]
    fn the_claude_template_matches_the_shared_contract() {
        let request = request("claude", "prompt");
        // `stream-json` in print mode requires `--verbose` (claude 2.1.296
        // refuses the combination without it). `--include-partial-messages` is
        // what makes the `stream_event`/`content_block_delta` frames appear; the
        // parser streams those and uses the whole `assistant` message as a
        // backstop. Claude reads the prompt from stdin.
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-5.md")
                .unwrap(),
            "claude -p --output-format stream-json --verbose --include-partial-messages < '/home/u/.srs-agent/prompt-5.md'"
        );
        assert!(!request
            .command_body("/home/u/.srs-agent/prompt-5.md")
            .unwrap()
            .contains("--sandbox"));

        let mut raw = params("claude", "prompt");
        raw.model = Some("claude-sonnet-4-5".into());
        raw.cwd = Some("/srv/app".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let body = request
            .command_body("/home/u/.srs-agent/prompt-6.md")
            .unwrap();
        assert_eq!(
            body,
            "claude -p --output-format stream-json --verbose --include-partial-messages --model 'claude-sonnet-4-5' < '/home/u/.srs-agent/prompt-6.md'"
        );
        assert_eq!(
            request
                .remote_command("/home/u/.srs-agent/prompt-6.md")
                .unwrap(),
            format!("cd '/srv/app' && {body}")
        );
    }

    #[test]
    fn the_cursor_template_matches_the_shared_contract() {
        let request = request("cursor-agent", "prompt");
        // cursor-agent takes the prompt positionally; `--` ends option parsing so
        // a prompt starting with `-` is not read as a flag (verified against
        // cursor-agent 2026.12.10). `--stream-partial-output` adds the per-token
        // `assistant` frames. `< /dev/null` closes the SSH channel's open stdin,
        // as for pi.
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-8.md")
                .unwrap(),
            "cursor-agent -p --output-format stream-json --stream-partial-output -- \"$(cat '/home/u/.srs-agent/prompt-8.md')\" < /dev/null"
        );

        let mut raw = params("cursor-agent", "prompt");
        raw.model = Some("gpt-5".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-9.md")
                .unwrap(),
            "cursor-agent -p --output-format stream-json --stream-partial-output --model 'gpt-5' -- \"$(cat '/home/u/.srs-agent/prompt-9.md')\" < /dev/null"
        );
    }

    #[test]
    fn a_prompt_that_starts_with_a_dash_stays_a_cursor_message() {
        // Same guard as pi: the prompt text only exists remotely, inside
        // `$(cat ...)`, so `--` must sit in the template. cursor-agent takes the
        // prompt positionally and still needs the trailing stdin close.
        for prompt in ["-", "---help", "-p --dangerously"] {
            let request = request("cursor-agent", prompt);
            let command = request
                .command_body("/home/u/.srs-agent/prompt-dash.md")
                .unwrap();
            assert!(
                command.starts_with(
                    "cursor-agent -p --output-format stream-json --stream-partial-output -- \""
                ),
                "{prompt}: {command}"
            );
            assert_eq!(
                command,
                "cursor-agent -p --output-format stream-json --stream-partial-output -- \"$(cat '/home/u/.srs-agent/prompt-dash.md')\" < /dev/null"
            );
        }
        // Options stay before the marker even when a model is given.
        let mut raw = params("cursor-agent", "---");
        raw.model = Some("gpt-5".into());
        let command = AgentRequest::parse(&raw)
            .unwrap()
            .command_body("/home/u/p.md")
            .unwrap();
        assert_eq!(
            command,
            "cursor-agent -p --output-format stream-json --stream-partial-output --model 'gpt-5' -- \"$(cat '/home/u/p.md')\" < /dev/null"
        );
    }

    /// The SSH task channel keeps stdin open. The agents that read the prompt
    /// file into stdin only work because of that redirection; pi and
    /// cursor-agent take a positional prompt instead and must close stdin
    /// explicitly, or they block on it (Pi 1.9.0 hung at 0 bytes on Linux ZXdev
    /// until `< /dev/null` was added).
    #[test]
    fn the_positional_prompt_templates_close_stdin() {
        for agent in ["pi", "cursor-agent"] {
            let body = request(agent, "prompt")
                .command_body("/home/u/.srs-agent/prompt-stdin.md")
                .unwrap();
            assert!(
                body.ends_with(" < /dev/null"),
                "{agent} must close stdin: {body}"
            );
            assert!(body.contains("$(cat "), "{agent}: {body}");
        }
        for agent in ["claude", "codex", "qoderclicn"] {
            let body = request(agent, "prompt")
                .command_body("/home/u/.srs-agent/prompt-stdin.md")
                .unwrap();
            assert!(
                body.ends_with(" < '/home/u/.srs-agent/prompt-stdin.md'"),
                "{agent} must redirect its prompt file into stdin: {body}"
            );
        }
    }

    /// With a `cwd` the positional-prompt templates keep the shared
    /// `cd '<cwd>' && <body>` prefix, and the stdin close stays last so the
    /// redirect belongs to the agent command, not to the `cd` guard.
    #[test]
    fn the_positional_prompt_templates_keep_the_cwd_prefix_and_the_redirect_last() {
        for agent in ["pi", "cursor-agent"] {
            let mut raw = params(agent, "prompt");
            raw.cwd = Some("/srv/app".into());
            let request = AgentRequest::parse(&raw).unwrap();
            let body = request
                .command_body("/home/u/.srs-agent/prompt-cwd.md")
                .unwrap();
            let remote = request
                .remote_command("/home/u/.srs-agent/prompt-cwd.md")
                .unwrap();
            assert_eq!(
                remote,
                format!("cd '/srv/app' && {body}"),
                "{agent}: {remote}"
            );
            assert!(remote.ends_with(" < /dev/null"), "{agent}: {remote}");
        }
    }

    #[test]
    fn the_qoder_template_matches_the_shared_contract() {
        let request = request("qoderclicn", "prompt");
        // qoderclicn is a claude-code fork; it reads stdin when stdin is not a
        // TTY and needs no `--verbose` for `stream-json`.
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-10.md")
                .unwrap(),
            "qoderclicn -p --output-format stream-json < '/home/u/.srs-agent/prompt-10.md'"
        );

        let mut raw = params("qoderclicn", "prompt");
        raw.model = Some("qwen3-coder".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request
                .command_body("/home/u/.srs-agent/prompt-11.md")
                .unwrap(),
            "qoderclicn -p --output-format stream-json --model 'qwen3-coder' < '/home/u/.srs-agent/prompt-11.md'"
        );
    }

    /// Only codex has a sandbox level. The field is accepted for every agent
    /// (the desktop sends its sandbox selector with the whole form), but it must
    /// only reach the codex command line.
    #[test]
    fn only_the_codex_template_carries_the_sandbox_flag() {
        for agent in ["pi", "claude", "cursor-agent", "qoderclicn"] {
            let mut raw = params(agent, "prompt");
            raw.sandbox = Some("read-only".into());
            let request =
                AgentRequest::parse(&raw).expect("the field is accepted for every agent");
            let body = request.command_body("/home/u/p.md").unwrap();
            assert!(!body.contains("--sandbox"), "{agent}: {body}");
        }
        let mut raw = params("codex", "prompt");
        raw.sandbox = Some("read-only".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert!(request
            .command_body("/home/u/p.md")
            .unwrap()
            .contains("--sandbox read-only"));
    }

    /// The three new templates use POSIX input redirection or command
    /// substitution, so a cmd/powershell remote must be refused as for pi/codex.
    #[test]
    fn the_new_agents_refuse_non_posix_shells() {
        for agent in ["claude", "cursor-agent", "qoderclicn"] {
            for shell in ["cmd", "powershell"] {
                let mut raw = params(agent, "prompt");
                raw.shell = Some(shell.into());
                let error = AgentRequest::parse(&raw)
                    .expect_err("a non-POSIX shell must be refused");
                assert!(error.contains("posix"), "{agent}/{shell}: {error}");
            }
        }
    }

    /// Model and prompt path are caller/remote text: both must survive a shell
    /// quoting round trip in every template.
    #[test]
    fn models_and_prompt_paths_are_shell_quoted_in_every_template() {
        let prompt = "/home/u/it's a dir/p.md";
        let model = "vendor/it's-model";
        for agent in ["codex", "pi", "claude", "cursor-agent", "qoderclicn"] {
            let mut raw = params(agent, "prompt");
            raw.model = Some(model.into());
            let request = AgentRequest::parse(&raw).unwrap();
            let body = request.command_body(prompt).unwrap();
            assert!(
                body.contains("'vendor/it'\\''s-model'"),
                "{agent}: {body}"
            );
            assert!(
                body.contains("'/home/u/it'\\''s a dir/p.md'"),
                "{agent}: {body}"
            );
        }
    }

    #[test]
    fn a_prompt_whose_json_escaping_exceeds_the_line_budget_is_refused() {
        // Half the raw cap of quotes doubles under JSON escaping, so the
        // escaped check has to refuse it before the bridge reads the line.
        let prompt = "\"".repeat(MAX_PROMPT_BYTES / 2 + 1);
        assert!(
            prompt.len() <= MAX_PROMPT_BYTES,
            "the raw cap must allow it"
        );
        let error = AgentRequest::parse(&params("pi", &prompt))
            .expect_err("an escape-heavy prompt must be refused");
        assert!(error.contains("prompt"), "{error}");
        assert!(error.contains("escaping"), "{error}");
        // 24 KiB of quotes is still under the escaped budget.
        let quotes = "\"".repeat(MAX_PROMPT_ESCAPED_BYTES / 2);
        assert!(AgentRequest::parse(&params("pi", &quotes)).is_ok());
    }

    #[test]
    fn the_custom_template_exports_the_prompt_file_per_shell() {
        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'".into());
        let posix = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            posix.command_body("/home/u/.srs-agent/prompt-4.md").unwrap(),
            "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/prompt-4.md'; sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'"
        );

        let mut windows = raw.clone();
        windows.shell = Some("cmd".into());
        windows.cwd = Some("C:\\work".into());
        let cmd = AgentRequest::parse(&windows).unwrap();
        assert_eq!(
            cmd.remote_command("C:/Users/u/.srs-agent/prompt-4.md").unwrap(),
            "cd /d \"C:\\work\" || exit /b 1 & set \"SRS_AGENT_PROMPT_FILE=C:\\Users\\u\\.srs-agent\\prompt-4.md\" & sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'"
        );

        let mut powershell = raw.clone();
        powershell.shell = Some("powershell".into());
        powershell.cwd = Some("C:\\work".into());
        let ps = AgentRequest::parse(&powershell).unwrap();
        assert_eq!(
            ps.remote_command("C:/Users/u/.srs-agent/prompt-4.md")
                .unwrap(),
            "Set-Location -LiteralPath 'C:\\work' -ErrorAction Stop; $env:SRS_AGENT_PROMPT_FILE = 'C:/Users/u/.srs-agent/prompt-4.md'; sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'"
        );
        // The approval/policy template (`command_body`) stays cwd-free: only the
        // command that actually runs carries the directory guard.
        assert_eq!(
            ps.command_body("C:/Users/u/.srs-agent/prompt-4.md").unwrap(),
            "$env:SRS_AGENT_PROMPT_FILE = 'C:/Users/u/.srs-agent/prompt-4.md'; sh -c 'cat \"$SRS_AGENT_PROMPT_FILE\"'"
        );
    }

    #[test]
    fn custom_with_a_cwd_runs_only_inside_that_directory() {
        // A custom command may itself contain `;`, so `cd <cwd> && export ...;
        // <command>` would run the command in the old directory when the `cd`
        // failed. The whole user command sits inside `cd <cwd> && { ... \n}`,
        // with the newline before `}` closing the group.
        let mut raw = params("custom", "prompt");
        raw.cwd = Some("/srv/app".into());
        raw.custom_command = Some("cd sub; ./agent.sh; cat \"$SRS_AGENT_PROMPT_FILE\"".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let prompt = "/home/u/.srs-agent/prompt-7.md";
        assert_eq!(
            request.remote_command(prompt).unwrap(),
            "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/prompt-7.md'; cd '/srv/app' && { cd sub; ./agent.sh; cat \"$SRS_AGENT_PROMPT_FILE\"\n}"
        );
        // The policy/approval template has no cwd and no group: a human decides
        // on the same text as before, and the actual command is not re-gated.
        assert_eq!(
            request.command_body(prompt).unwrap(),
            "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/prompt-7.md'; cd sub; ./agent.sh; cat \"$SRS_AGENT_PROMPT_FILE\""
        );

        // No cwd keeps the old shape exactly.
        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("./agent.sh".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request.remote_command(prompt).unwrap(),
            "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/prompt-7.md'; ./agent.sh"
        );

        // cmd keeps the `cd /d` prefix inside the body, stops on a failed `cd`
        // with `exit /b 1`, and then runs the set and the user command (whose
        // `;` does not chain in cmd and whose `&` must not escape the guard).
        let mut raw = params("custom", "prompt");
        raw.shell = Some("cmd".into());
        raw.cwd = Some("C:\\work".into());
        raw.custom_command = Some("my-agent; echo after".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request.remote_command("C:/Users/u/p.md").unwrap(),
            "cd /d \"C:\\work\" || exit /b 1 & set \"SRS_AGENT_PROMPT_FILE=C:\\Users\\u\\p.md\" & my-agent; echo after"
        );
        // Without a cwd the assignment and the user command are the whole
        // command, with no prefix and no group.
        let mut raw = params("custom", "prompt");
        raw.shell = Some("cmd".into());
        raw.custom_command = Some("my-agent & echo after".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request.remote_command("C:/Users/u/p.md").unwrap(),
            "set \"SRS_AGENT_PROMPT_FILE=C:\\Users\\u\\p.md\" && my-agent & echo after"
        );
    }

    #[test]
    fn a_multi_command_custom_body_still_sees_the_prompt_file() {
        // A per-command assignment would only reach the `cd`; `export` keeps
        // the variable for the rest of the command.
        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("cd /srv/app && ./agent.sh".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request.command_body("/home/u/.srs-agent/prompt-5.md").unwrap(),
            "export SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/prompt-5.md'; cd /srv/app && ./agent.sh"
        );
    }

    #[test]
    fn a_windows_sftp_home_is_normalized_for_the_command() {
        // SFTP realpath reports `/C:/Users/u`; PowerShell addresses the same
        // file as `C:/Users/u`, cmd as `C:\Users\u` (its `type` refuses a
        // forward-slash path). The artifact directory keeps the original path,
        // so only the command side is normalized.
        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("type \"%SRS_AGENT_PROMPT_FILE%\"".into());
        raw.shell = Some("cmd".into());
        let cmd = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            cmd.command_body("/C:/Users/u/.srs-agent/prompt-6.md").unwrap(),
            "set \"SRS_AGENT_PROMPT_FILE=C:\\Users\\u\\.srs-agent\\prompt-6.md\" && type \"C:\\Users\\u\\.srs-agent\\prompt-6.md\""
        );
        // The pre-upload template keeps the reference: a human approves that
        // text, and the path does not exist yet.
        assert_eq!(
            cmd.command_body(PROMPT_PLACEHOLDER).unwrap(),
            "set \"SRS_AGENT_PROMPT_FILE=__SRS_AGENT_PROMPT__\" && type \"%SRS_AGENT_PROMPT_FILE%\""
        );

        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("Get-Content $env:SRS_AGENT_PROMPT_FILE".into());
        raw.shell = Some("powershell".into());
        let ps = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            ps.command_body("/C:/Users/u/.srs-agent/prompt-6.md").unwrap(),
            "$env:SRS_AGENT_PROMPT_FILE = 'C:/Users/u/.srs-agent/prompt-6.md'; Get-Content $env:SRS_AGENT_PROMPT_FILE"
        );

        // A POSIX path (and a Windows path that is already normalized) is left
        // exactly as the server reported it.
        assert_eq!(windows_agent_path("/C:/Users/u/p.md"), "C:/Users/u/p.md");
        assert_eq!(windows_agent_path("/home/u/p.md"), "/home/u/p.md");
        assert_eq!(windows_agent_path("C:/Users/u/p.md"), "C:/Users/u/p.md");
        assert_eq!(windows_agent_path("/C:/p.md"), "C:/p.md");
        assert_eq!(windows_agent_path("/srv/p.md"), "/srv/p.md");
        assert_eq!(cmd_agent_path("/C:/Users/u/p.md"), "C:\\Users\\u\\p.md");
        assert_eq!(cmd_agent_path("C:/Users/u/p.md"), "C:\\Users\\u\\p.md");
        assert_eq!(cmd_agent_path("/home/u/p.md"), "\\home\\u\\p.md");
    }

    #[test]
    fn cmd_prompt_references_are_replaced_but_the_assignment_stays() {
        let path = "C:\\Users\\u\\p.md";
        assert_eq!(
            fill_cmd_prompt_references("type \"%SRS_AGENT_PROMPT_FILE%\"", path),
            "type \"C:\\Users\\u\\p.md\""
        );
        assert_eq!(
            fill_cmd_prompt_references("type %SRS_AGENT_PROMPT_FILE%", path),
            "type C:\\Users\\u\\p.md"
        );
        // Two references, one quoted and one bare, both get the path.
        assert_eq!(
            fill_cmd_prompt_references(
                "fc \"%SRS_AGENT_PROMPT_FILE%\" %SRS_AGENT_PROMPT_FILE%",
                path
            ),
            "fc \"C:\\Users\\u\\p.md\" C:\\Users\\u\\p.md"
        );
        // A command without a reference is untouched.
        assert_eq!(
            fill_cmd_prompt_references("my-agent --print", path),
            "my-agent --print"
        );
    }

    #[test]
    fn pi_and_codex_refuse_non_posix_shells_while_custom_accepts_them() {
        for agent in ["pi", "codex"] {
            let mut raw = params(agent, "hi");
            raw.shell = Some("cmd".into());
            let error = AgentRequest::parse(&raw).expect_err("cmd must be refused");
            assert!(error.contains("posix"), "{agent}: {error}");
        }
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("echo hi".into());
        raw.shell = Some("powershell".into());
        assert!(AgentRequest::parse(&raw).is_ok());
        // An unknown shell is still the same validation error task.run gives.
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("echo hi".into());
        raw.shell = Some("fish".into());
        let error = AgentRequest::parse(&raw).expect_err("unknown shell must be refused");
        assert!(error.contains("--shell"), "{error}");
    }

    #[test]
    fn a_cwd_that_cannot_be_quoted_is_refused_before_any_connection() {
        let mut raw = params("custom", "hi");
        raw.custom_command = Some("echo hi".into());
        raw.shell = Some("cmd".into());
        raw.cwd = Some("C:\\a\"b".into());
        let error = AgentRequest::parse(&raw).expect_err("cmd cannot quote a quote");
        assert!(error.contains("cwd"), "{error}");
    }

    #[test]
    fn paths_and_arguments_are_shell_quoted() {
        let mut raw = params("codex", "hi");
        raw.model = Some("my model's".into());
        let request = AgentRequest::parse(&raw).unwrap();
        assert_eq!(
            request.command_body("/home/u/my prompts/p.md").unwrap(),
            "codex exec --json --sandbox workspace-write --skip-git-repo-check -m 'my model'\\''s' < '/home/u/my prompts/p.md'"
        );
        assert!(request
            .command_body("/home/u/it's here/p.md")
            .unwrap()
            .contains("'/home/u/it'\\''s here/p.md'"));
    }

    #[test]
    fn prompt_paths_live_in_a_hidden_home_directory() {
        assert_eq!(
            prompt_path("/", "prompt-1.md").unwrap(),
            "/.srs-agent/prompt-1.md"
        );
        assert_eq!(
            prompt_path("/home/u", "prompt-1.md").unwrap(),
            "/home/u/.srs-agent/prompt-1.md"
        );
        assert_eq!(
            prompt_path("/home/u/", "prompt-1.md").unwrap(),
            "/home/u/.srs-agent/prompt-1.md"
        );
        assert_eq!(prompt_directory("/home/u\\").unwrap(), "/home/u/.srs-agent");
        assert!(prompt_path("", "p.md").is_err());
        assert!(prompt_path("/home/u", "a\0b").is_err());
    }

    #[test]
    fn the_default_session_directory_lives_below_the_remote_home() {
        assert_eq!(session_directory("/home/u").unwrap(), "/home/u/.srs/sessions");
        assert_eq!(session_directory("/home/u/").unwrap(), "/home/u/.srs/sessions");
        assert_eq!(session_directory("/").unwrap(), "/.srs/sessions");
        // The SFTP home keeps its leading slash; the shell path drops it.
        assert_eq!(
            windows_agent_path(&session_directory("/C:/Users/u").unwrap()),
            "C:/Users/u/.srs/sessions"
        );
        assert!(session_directory("").is_err());
        // The chmod target is the hidden `.srs`, never a user's plain `~/srs`.
        assert_eq!(session_root("/home/u").unwrap(), "/home/u/.srs");
        assert_eq!(session_root("/").unwrap(), "/.srs");
        assert_eq!(
            format!("{SESSION_ROOT}/sessions"),
            SESSION_DIR,
            "the session directory must stay inside the private root"
        );
        assert!(session_root("").is_err());
    }

    #[test]
    fn prompt_file_names_are_safe_path_segments() {
        let name = prompt_file_name(1_790_000_000_000, 4242, 7);
        assert!(name.ends_with(".md"), "{name}");
        assert!(name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')));
        assert!(!name.starts_with('.'));
        assert_ne!(name, prompt_file_name(1_790_000_000_000, 4242, 8));
    }

    #[test]
    fn the_approval_display_names_agent_host_cwd_model_and_prompt() {
        let mut raw = params("codex", "Fix the failing test in parser.rs");
        raw.cwd = Some("/srv/app".into());
        raw.model = Some("gpt-5-codex".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let display = request.approval_display("Prod");
        assert!(display.contains("`codex`"), "{display}");
        assert!(display.contains("on Prod"), "{display}");
        assert!(display.contains("cwd: /srv/app"), "{display}");
        assert!(display.contains("model: gpt-5-codex"), "{display}");
        assert!(display.contains("sandbox: workspace-write"), "{display}");
        assert!(display.contains("Fix the failing test"), "{display}");
        // The prompt preview sits between agent/host and cwd/model/sandbox, so
        // an 80-column table row (which truncates the display) still shows the
        // beginning of the prompt instead of only the metadata lines.
        let prompt_at = display.find("prompt (").expect("prompt header");
        assert!(prompt_at > display.find("on Prod").unwrap(), "{display}");
        assert!(
            prompt_at < display.find("cwd: /srv/app").unwrap(),
            "{display}"
        );

        let long = "a".repeat(PROMPT_PREVIEW_CHARS + 50);
        let mut long_request = AgentRequest::parse(&params("codex", "x")).unwrap();
        long_request.prompt = long;
        let display = long_request.approval_display("Prod");
        assert!(display.contains('…'), "{display}");
        assert!(!display.contains(&"a".repeat(PROMPT_PREVIEW_CHARS + 1)));
    }

    #[test]
    fn the_display_flattens_control_characters() {
        let mut raw = params("custom", "line\u{7}one\nline two");
        raw.custom_command = Some("echo hi".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let display = request.approval_display("");
        assert!(display.contains("line one"), "{display}");
        assert!(!display.contains('\u{7}'), "{display}");
        assert!(display.contains("\nline two"), "{display}");
        assert!(!display.contains("on "), "no empty host label: {display}");
    }

    #[test]
    fn display_fields_cannot_forge_rows_or_reorder_text() {
        // cwd/model/host are caller text too: a newline would add an approval
        // row that looks like bridge output, and a bidi override would reorder
        // the line around it. Both are flattened to single spaces.
        let mut raw = params("custom", "prompt");
        raw.custom_command = Some("echo hi".into());
        raw.cwd = Some("/srv/app\n  approved: yes\ttab".into());
        raw.model = Some("gpt-5\u{202e}evil".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let display = request.approval_display("Prod\nfake host\u{202a}");
        assert!(display.contains("on Prod fake host"), "{display}");
        assert!(
            display.contains("cwd: /srv/app approved: yes tab"),
            "{display}"
        );
        assert!(display.contains("model: gpt-5 evil"), "{display}");
        for control in ['\u{202a}', '\u{202e}'] {
            assert!(!display.contains(control), "{display}");
        }
        // Only the one line per field plus the prompt header remain.
        assert_eq!(display.matches('\n').count(), 4, "{display}");

        // The prompt preview drops bidi controls as well.
        let mut raw = params("pi", "a\u{202e}b");
        raw.model = None;
        let request = AgentRequest::parse(&raw).unwrap();
        let display = request.approval_display("");
        assert!(display.contains("a b"), "{display}");
        assert!(!display.contains('\u{202e}'), "{display}");
    }

    #[test]
    fn precheck_diagnostics_are_bounded_and_flat() {
        assert_eq!(precheck_diagnostic("", ""), "no diagnostic output");
        assert_eq!(
            precheck_diagnostic("ignored", "  not\nlogged\tin  "),
            "not logged in"
        );
        let long = "x".repeat(PRECHECK_DIAGNOSTIC_CHARS + 100);
        assert_eq!(
            precheck_diagnostic("", &long).len(),
            PRECHECK_DIAGNOSTIC_CHARS
        );
    }

    #[test]
    fn the_precheck_commands_are_fixed_and_quoted() {
        assert_eq!(command_v_command("codex"), "command -v 'codex'");
        assert_eq!(CODEX_LOGIN_STATUS_COMMAND, "codex login status");
        assert_eq!(AgentKind::Pi.precheck_binary(), Some("pi"));
        assert_eq!(AgentKind::Codex.precheck_binary(), Some("codex"));
        assert_eq!(AgentKind::Claude.precheck_binary(), Some("claude"));
        assert_eq!(AgentKind::Cursor.precheck_binary(), Some("cursor-agent"));
        assert_eq!(AgentKind::Qoder.precheck_binary(), Some("qoderclicn"));
        assert_eq!(AgentKind::Custom.precheck_binary(), None);
        // No fallback leaves the command alone; a fallback prefixes one quoted
        // PATH word and keeps the inherited remainder.
        assert_eq!(with_login_path("codex exec", None), "codex exec");
        assert_eq!(with_login_path("codex exec", Some("  ")), "codex exec");
        assert_eq!(
            with_login_path("codex exec", Some("/home/u/.nvm/bin:/usr/bin")),
            "PATH='/home/u/.nvm/bin:/usr/bin':\"$PATH\"; codex exec"
        );
        assert_eq!(
            with_login_path("codex exec", Some("/tmp/it's")),
            "PATH='/tmp/it'\\''s':\"$PATH\"; codex exec"
        );
    }

    #[test]
    fn a_model_that_looks_like_a_flag_is_refused() {
        let mut raw = params("codex", "hi");
        raw.model = Some("--dangerously-bypass".into());
        let error = AgentRequest::parse(&raw).expect_err("a flag model must be refused");
        assert!(error.contains("model"), "{error}");
    }

    /// Run a built command through the real `cmd.exe` and return
    /// `(success, stdout)`. The command is passed raw after `/C`: cmd does not
    /// use the MSVCRT quoting rules, so Rust's normal argument quoting would
    /// mangle the inner quotes.
    #[cfg(windows)]
    fn run_cmd(command: &str) -> (bool, String) {
        let (code, stdout) = run_cmd_code(command);
        (code == 0, stdout)
    }

    /// [`run_cmd`] without the bool: the exit code is what proves `exit /b 1`
    /// and a user command's own `exit /b N` reach the caller.
    #[cfg(windows)]
    fn run_cmd_code(command: &str) -> (i32, String) {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        let output = Command::new("cmd")
            .raw_arg(" /C")
            .raw_arg(format!(" {command}"))
            .output()
            .expect("cmd must start");
        (
            output.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&output.stdout).into_owned(),
        )
    }

    /// A unique scratch directory plus a prompt file with a space in its path,
    /// spelled the way SFTP would report the upload (`/C:/...`).
    #[cfg(windows)]
    fn cmd_scratch() -> (std::path::PathBuf, std::path::PathBuf, String) {
        let base = std::env::temp_dir().join(format!(
            "srs cmd test {}-{}",
            std::process::id(),
            NEXT_PROMPT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&base).expect("test directory");
        let prompt = base.join("prompt with space.md");
        std::fs::write(&prompt, "prompt body from a spaced path\n").expect("prompt file");
        let uploaded = format!("/{}", prompt.to_string_lossy().replace('\\', "/"));
        (base, prompt, uploaded)
    }

    #[cfg(windows)]
    #[test]
    fn cmd_reads_the_prompt_file_and_a_failed_cd_stops_the_command() {
        // Real cmd, a path with spaces, and the `/C:/...` spelling SFTP
        // reports: `type "%SRS_AGENT_PROMPT_FILE%"` must read the prompt even
        // though `set` and `type` share one line, because the command carries
        // the path instead of relying on cmd's expansion.
        let (base, prompt, uploaded) = cmd_scratch();
        let work = base.join("cwd with space");
        std::fs::create_dir_all(&work).expect("test directory");

        let mut raw = params("custom", "prompt");
        raw.shell = Some("cmd".into());
        raw.cwd = Some(work.to_string_lossy().into_owned());
        raw.custom_command = Some("type \"%SRS_AGENT_PROMPT_FILE%\"".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        assert!(
            command.contains(&format!("\"{}\"", prompt.to_string_lossy())),
            "the path must be backslashed: {command}"
        );
        let (ok, stdout) = run_cmd(&command);
        assert!(ok, "cmd failed: {command}");
        assert!(
            stdout.contains("prompt body from a spaced path"),
            "stdout: {stdout}\ncommand: {command}"
        );
        eprintln!("cmd: {command}\nstdout: {stdout}");

        // A missing cwd stops at `exit /b 1`: the `&` in the user command never
        // runs, so nothing leaks into the old directory.
        let missing = base.join("missing cwd");
        let mut raw = params("custom", "prompt");
        raw.shell = Some("cmd".into());
        raw.cwd = Some(missing.to_string_lossy().into_owned());
        raw.custom_command =
            Some("type \"%SRS_AGENT_PROMPT_FILE%\" & echo SRS_GROUP_LEAKED".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        assert!(
            command.starts_with("cd /d ") && command.contains("|| exit /b 1 & set "),
            "no bracket group, an explicit exit on a failed cd: {command}"
        );
        let (code, stdout) = run_cmd_code(&command);
        assert_ne!(code, 0, "a failed cd must fail the command: {command}");
        assert!(
            !stdout.contains("SRS_GROUP_LEAKED"),
            "stdout: {stdout}\ncommand: {command}"
        );
        eprintln!("cmd: {command}\nexit: {code}\nstdout: {stdout:?}");

        // The user command's own exit code still reaches the caller.
        raw.cwd = Some(work.to_string_lossy().into_owned());
        raw.custom_command = Some("exit /b 7".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        assert_eq!(run_cmd_code(&command).0, 7, "{command}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn cmd_bracket_text_in_a_custom_command_stays_literal() {
        // No `( ... )` group wraps the user command any more. A stray `)` used
        // to close the group and let the rest of the line run even though the
        // `cd` failed; an unquoted `(draft)` used to be a syntax error.
        let (base, _prompt, uploaded) = cmd_scratch();
        let missing = base.join("missing cwd");

        let mut raw = params("custom", "prompt");
        raw.shell = Some("cmd".into());
        raw.cwd = Some(missing.to_string_lossy().into_owned());
        raw.custom_command = Some("echo draft) & echo LEAK".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        assert!(!command.contains("( "), "no group: {command}");
        let (code, stdout) = run_cmd_code(&command);
        assert_ne!(code, 0, "a failed cd must fail the command: {command}");
        assert!(
            !stdout.contains("LEAK"),
            "an unquoted `)` must not escape: {stdout:?}\ncommand: {command}"
        );
        eprintln!("cmd: {command}\nexit: {code}\nstdout: {stdout:?}");

        // The same text with a missing cwd is refused before it runs at all.
        raw.custom_command = Some("echo (draft)".into());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        let (code, stdout) = run_cmd_code(&command);
        assert_ne!(code, 0, "a failed cd must fail the command: {command}");
        assert!(
            !stdout.contains("(draft)"),
            "the command must not run: {stdout:?}\ncommand: {command}"
        );
        eprintln!("cmd: {command}\nexit: {code}\nstdout: {stdout:?}");

        // In an existing cwd the brackets are plain text, not a group.
        let work = base.join("cwd with space");
        std::fs::create_dir_all(&work).expect("test directory");
        raw.cwd = Some(work.to_string_lossy().into_owned());
        let request = AgentRequest::parse(&raw).unwrap();
        let command = request.remote_command(&uploaded).unwrap();
        let (code, stdout) = run_cmd_code(&command);
        assert_eq!(code, 0, "{stdout}\ncommand: {command}");
        assert!(
            stdout.contains("(draft)"),
            "stdout: {stdout:?}\ncommand: {command}"
        );
        eprintln!("cmd: {command}\nexit: {code}\nstdout: {stdout:?}");

        let _ = std::fs::remove_dir_all(&base);
    }
}
