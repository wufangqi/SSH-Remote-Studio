//! Runtime compatibility layer, stage 1: one descriptor table is the single
//! source of truth for the agent CLIs this app knows about.
//!
//! The table answers three questions the rest of the bridge used to answer in
//! scattered places:
//!
//! * which CLIs are detected ([`probe_candidates`], and the two detection
//!   scripts generated from it),
//! * which of them the legacy `builtins` inventory lists
//!   ([`builtin_runtimes`], still `{kind, name, command}` for `agent.run`),
//! * what the stable runtime inventory looks like ([`runtimes_json`], the
//!   `runtimes` array of `runtimes.list`).
//!
//! Detection has two passes because one shell is not enough:
//!
//! * the plain pass runs the non-interactive SSH command's own `PATH`. It is
//!   cheap and cannot hang, but a CLI installed by nvm (`ZXdev`: `codex`,
//!   `pi`) or by another profile-only toolchain is invisible there.
//! * the login-shell pass runs `$SHELL -ilc` and therefore reads the profile a
//!   person gets in a terminal. `unalias`/`unset -f` keep a profile alias or
//!   function from answering instead of a real executable, only absolute paths
//!   are accepted, the directory is resolved with `pwd -P`, and only bash,
//!   zsh, sh, dash and ksh are tried; anything else is skipped quietly.
//!
//! The login pass is best effort: an interactive profile can hang (the shared
//! `commands::exec` timeout closes the channel) or fail, and that must not
//! erase what the plain pass already found. Both passes print the same
//! `SRSRT|cmd|path|version` line, and each parsed entry carries the `source`
//! that found it (`path`, `loginShell`, or `local` for the Windows local pass).
//!
//! Everything that reaches a shell is fixed text built from the table: no
//! caller input is interpolated, and the only variable is the remote `$SHELL`
//! the login pass reads itself. The local Windows pass calls PowerShell with
//! the script as one argument (no shell string is assembled), and the local
//! POSIX pass reuses the same login script through a supported `$SHELL`.
//!
//! Stage 1 only detects. Dispatching to a runtime beyond `codex`/`pi` and the
//! structured adapters of later stages are represented by the descriptor
//! fields so the contract can be consumed before it is implemented.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::commands::{self, AppState};

/// Budget for the plain `PATH` pass. It runs up to six `--version` calls, so a
/// single slow CLI must not eat the whole budget; a hung one still cannot keep
/// the page waiting longer than this.
pub const PROBE_TIMEOUT_MS: u64 = 8_000;
/// Budget for the login-shell pass. A profile may run slower than a plain
/// command, so it gets the same room; `commands::exec` still closes the channel
/// and drains when the deadline passes.
pub const LOGIN_SHELL_PROBE_TIMEOUT_MS: u64 = 8_000;
/// Budget for a local probe. One interactive shell startup plus a few
/// `--version` calls, bounded so the command cannot hang the page.
pub const LOCAL_PROBE_TIMEOUT_MS: u64 = 10_000;
/// Output budget for every probe. The scripts print one short line per CLI;
/// the cap only keeps a chatty `--version` from growing without bound.
pub const PROBE_MAX_BYTES: usize = 16_384;

/// `source` of an entry found by the plain non-interactive pass.
pub const SOURCE_PATH: &str = "path";
/// `source` of an entry found by the login-shell pass.
pub const SOURCE_LOGIN_SHELL: &str = "loginShell";
/// `source` of an entry found by the Windows local `Get-Command` pass.
pub const SOURCE_LOCAL: &str = "local";

/// Host id the local probe answers with, so both probe payloads share a shape.
pub const LOCAL_HOST_ID: &str = "local";

/// Shells the login pass may run under. Anything else is skipped quietly
/// rather than being handed options it does not understand.
pub const LOGIN_SHELLS: [&str; 5] = ["bash", "zsh", "sh", "dash", "ksh"];

/// One known agent CLI. The fields are the stable contract between detection,
/// the inventory payload and the later dispatch stages.
#[derive(Debug, Clone, Copy)]
pub struct RuntimeDescriptor {
    /// Stable id, equal to the executable name this build detects.
    pub id: &'static str,
    /// Label for the page and the CLI table.
    pub display_name: &'static str,
    /// Executable name on `PATH`. Detection candidates and the probe scripts
    /// are generated from this field, so it is the only name ever sent.
    pub command: &'static str,
    /// Adapter family. CLIs that share a dispatch adapter share a family.
    pub family: &'static str,
    /// Listed in the legacy `builtins` inventory, i.e. `agent.run` can dispatch
    /// to it today (`kind` + `command`).
    pub builtin: bool,
    /// May be dispatched by a later stage (or by a custom command today).
    pub dispatchable: bool,
    /// The later adapter is expected to produce structured output. Detection
    /// itself never claims the CLI can.
    pub structured: bool,
    /// This build can ask the CLI for the real model list it can run
    /// (`runtimes.models`, [`super::runtime_models`]). Only runtimes with a
    /// fixed, argument-free listing command are true; `claude`, `gemini` and
    /// custom definitions are refused instead of being probed.
    pub models: bool,
    /// What this build can do with the CLI, derived from the booleans above.
    pub capabilities: &'static [&'static str],
    /// Oldest version the adapter is known to work with. `None` means no
    /// verified minimum yet; it is never a guess.
    pub min_version: Option<&'static str>,
    /// Prefix of the environment variables SRS passes when dispatching this
    /// runtime (stage 2). Owned by this app, never a vendor convention.
    pub env_prefix: Option<&'static str>,
}

/// The one table. Order is the probe/candidate order and therefore the order
/// every inventory and probe answer uses.
pub const RUNTIMES: [RuntimeDescriptor; 6] = [
    RuntimeDescriptor {
        id: "codex",
        display_name: "Codex",
        command: "codex",
        family: "codex",
        builtin: true,
        dispatchable: true,
        structured: true,
        models: true,
        capabilities: &["detect", "dispatch", "structured"],
        min_version: None,
        env_prefix: Some("SRS_CODEX_"),
    },
    RuntimeDescriptor {
        id: "pi",
        display_name: "Pi",
        command: "pi",
        family: "pi",
        builtin: true,
        dispatchable: true,
        structured: true,
        models: true,
        capabilities: &["detect", "dispatch", "structured"],
        min_version: None,
        env_prefix: Some("SRS_PI_"),
    },
    RuntimeDescriptor {
        id: "claude",
        display_name: "Claude",
        command: "claude",
        family: "claude",
        builtin: false,
        dispatchable: true,
        structured: true,
        models: false,
        capabilities: &["detect", "dispatch", "structured"],
        min_version: None,
        env_prefix: Some("SRS_CLAUDE_"),
    },
    RuntimeDescriptor {
        id: "cursor-agent",
        display_name: "Cursor Agent",
        command: "cursor-agent",
        family: "cursor",
        builtin: false,
        dispatchable: true,
        structured: true,
        models: true,
        capabilities: &["detect", "dispatch", "structured"],
        min_version: None,
        env_prefix: Some("SRS_CURSOR_"),
    },
    RuntimeDescriptor {
        id: "qoderclicn",
        display_name: "Qoder CLI",
        command: "qoderclicn",
        family: "qoder",
        builtin: false,
        dispatchable: true,
        structured: true,
        models: true,
        capabilities: &["detect", "dispatch", "structured"],
        min_version: None,
        env_prefix: Some("SRS_QODER_"),
    },
    RuntimeDescriptor {
        id: "gemini",
        display_name: "Gemini",
        command: "gemini",
        family: "gemini",
        builtin: false,
        dispatchable: false,
        structured: false,
        models: false,
        capabilities: &["detect"],
        min_version: None,
        env_prefix: Some("SRS_GEMINI_"),
    },
];

/// Executable names every probe looks for, in table order.
pub fn probe_candidates() -> Vec<&'static str> {
    RUNTIMES.iter().map(|runtime| runtime.command).collect()
}

/// Position of one candidate in the table; `None` for anything else.
fn candidate_index(command: &str) -> Option<usize> {
    RUNTIMES
        .iter()
        .position(|runtime| runtime.command == command)
}

/// Whether a command name is one this build detects. Probe output never
/// contains anything else: the scripts only print table entries, and the
/// parser refuses the rest so profile noise cannot fabricate a runtime.
pub fn is_probe_candidate(command: &str) -> bool {
    candidate_index(command).is_some()
}

/// The legacy `builtins` inventory (`{kind, name, command}`), unchanged in
/// shape: every entry is one `agent.run` can dispatch without a stored
/// definition.
pub fn builtin_runtimes() -> Value {
    Value::Array(
        RUNTIMES
            .iter()
            .filter(|runtime| runtime.builtin)
            .map(|runtime| {
                json!({
                    "kind": runtime.id,
                    "name": runtime.display_name,
                    "command": runtime.command,
                })
            })
            .collect(),
    )
}

/// One descriptor as the stable inventory JSON.
pub fn descriptor_json(runtime: &RuntimeDescriptor) -> Value {
    json!({
        "id": runtime.id,
        "name": runtime.display_name,
        "command": runtime.command,
        "family": runtime.family,
        "source": "builtin",
        "dispatchable": runtime.dispatchable,
        "structured": runtime.structured,
        "models": runtime.models,
        "capabilities": runtime.capabilities,
        "minVersion": runtime.min_version,
        "envPrefix": runtime.env_prefix,
    })
}

/// Every descriptor, in table order, for `runtimes.list`.
pub fn runtimes_json() -> Value {
    Value::Array(RUNTIMES.iter().map(descriptor_json).collect())
}

/// The plain `PATH` detection script (`SRSRT|cmd|path|version`).
///
/// Fixed text generated from the table: no caller input, no `eval`, and one
/// line per executable that answers `command -v`.
pub fn runtimes_probe_script() -> String {
    let mut script = String::from("for c in");
    for candidate in probe_candidates() {
        script.push(' ');
        script.push_str(candidate);
    }
    script.push_str("; do\n");
    script.push_str("  if p=$(command -v \"$c\" 2>/dev/null); then\n");
    script.push_str("    v=$(\"$c\" --version 2>&1 | head -n 1)\n");
    script.push_str("    printf 'SRSRT|%s|%s|%s\\n' \"$c\" \"$p\" \"$v\"\n");
    script.push_str("  fi\ndone");
    script
}

/// The login-shell detection script (`SRSRT|cmd|path|version`), run with
/// `$SHELL -ilc` so a profile that only terminal sessions see is read.
///
/// A profile alias or function must not answer for the real executable, so
/// each name is unaliased and its function removed first. Only absolute paths
/// are accepted, the directory is resolved with `pwd -P` to a physical path,
/// and the version is the first line of `--version`. The candidate list is
/// fixed; the script takes no arguments.
pub fn login_shell_probe_script() -> String {
    let mut script = String::from("for n in");
    for candidate in probe_candidates() {
        script.push(' ');
        script.push_str(candidate);
    }
    script.push_str("; do\n");
    script.push_str("  unalias \"$n\" 2>/dev/null\n");
    script.push_str("  unset -f \"$n\" 2>/dev/null\n");
    script.push_str("  p=$(command -v \"$n\" 2>/dev/null) || continue\n");
    script.push_str("  case \"$p\" in\n");
    script.push_str("    /*) ;;\n");
    script.push_str("    *) continue ;;\n");
    script.push_str("  esac\n");
    script.push_str("  if d=$(cd \"$(dirname \"$p\")\" 2>/dev/null && pwd -P); then\n");
    script.push_str("    p=\"$d/$(basename \"$p\")\"\n");
    script.push_str("  fi\n");
    script.push_str("  v=$(\"$p\" --version 2>&1 | head -n 1)\n");
    script.push_str("  printf 'SRSRT|%s|%s|%s\\n' \"$n\" \"$p\" \"$v\"\n");
    script.push_str("done");
    script
}

/// Quote one shell word with single quotes.
///
/// Every `'` inside becomes `'\''`, so the result is exactly one word no matter
/// what the script contains. The login script is fixed text, but quoting it as
/// data keeps the outer command free of any injection surface.
fn shell_single_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for character in value.chars() {
        if character == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(character);
        }
    }
    quoted.push('\'');
    quoted
}

/// The remote login-shell pass as one command string for `commands::exec`.
///
/// The remote exec runs this under the account's non-interactive shell. It
/// first checks that `$SHELL` is one of [`LOGIN_SHELLS`] and exits 0 otherwise,
/// so a fish/csh account is skipped instead of being handed `-ilc`; then it
/// executes the fixed script through that login shell. `$SHELL` is the only
/// variable and is always quoted as a word.
pub fn login_shell_probe_command() -> String {
    login_shell_wrap(&login_shell_probe_script())
}

/// Wrap one fixed script in the guarded login-shell invocation. The script is
/// data: it is single-quoted into one `-ilc` argument.
fn login_shell_wrap(script: &str) -> String {
    let mut command = String::from("s=${SHELL:-/bin/sh}\n");
    command.push_str("case \"${s##*/}\" in\n");
    command.push_str("  bash|zsh|sh|dash|ksh) ;;\n");
    command.push_str("  *) exit 0 ;;\n");
    command.push_str("esac\n");
    command.push_str("exec \"$s\" -ilc ");
    command.push_str(&shell_single_quote(script));
    command
}

/// One `SRSENV`/`SRSBIN` answer from [`login_shell_lookup_command`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginLookup {
    /// The login shell's `PATH`, used to dispatch a CLI the plain pass missed.
    pub path: String,
    /// Absolute executable path the login shell resolves, when it found one.
    pub binary: Option<String>,
}

/// Script used when a dispatch precheck missed a CLI on the non-interactive
/// `PATH`: print the login shell's `PATH` and, when it resolves, the binary.
pub fn login_shell_lookup_script(binary: &str) -> String {
    let mut script = String::from("printf 'SRSENV|%s\\n' \"$PATH\"\n");
    script.push_str(&format!("unalias {} 2>/dev/null\n", shell_single_quote(binary)));
    script.push_str(&format!("unset -f {} 2>/dev/null\n", shell_single_quote(binary)));
    script.push_str(&format!(
        "p=$(command -v {} 2>/dev/null) || exit 0\n",
        shell_single_quote(binary)
    ));
    // Same absolute-path rule as the probe: a profile could still print a
    // relative name through an exported function or alias we failed to unset.
    script.push_str("case \"$p\" in /*) ;; *) exit 0 ;; esac\n");
    script.push_str("printf 'SRSBIN|%s\\n' \"$p\"\n");
    script
}

/// The guarded login-shell command for [`login_shell_lookup_script`].
pub fn login_shell_lookup_command(binary: &str) -> String {
    login_shell_wrap(&login_shell_lookup_script(binary))
}

/// Parse `SRSENV|PATH` plus optional `SRSBIN|path` from a login-shell answer.
/// Blank/other lines are ignored; the last `PATH` row wins because a profile
/// may print earlier ones.
pub fn parse_login_shell_lookup(stdout: &str) -> Option<LoginLookup> {
    let mut path = None;
    let mut binary = None;
    for line in stdout.lines() {
        if let Some(value) = line.trim().strip_prefix("SRSENV|") {
            if !value.trim().is_empty() {
                path = Some(value.to_string());
            }
        } else if let Some(value) = line.trim().strip_prefix("SRSBIN|") {
            if value.starts_with('/') {
                binary = Some(value.to_string());
            }
        }
    }
    path.map(|path| LoginLookup { path, binary })
}

/// Both scripts as one audit string.
///
/// The audit row has one command field, and a probe may run two commands: the
/// plain pass always, the login pass when a candidate was missing. Recording
/// only the first would hide the fallback that actually found nvm- or
/// profile-only CLIs, so the field names both in execution order.
pub fn probe_audit_command() -> String {
    format!(
        "{}\n# login-shell fallback when a candidate is missing:\n{}",
        runtimes_probe_script(),
        login_shell_probe_command()
    )
}

/// Audit text for a probe of this machine (the synthetic local host).
///
/// The local probe runs the platform's own probe script through PowerShell or
/// the login shell, so there is no single SSH command line to record. The
/// audit row still names what was detected, without the script body: the
/// candidates come from the same table the remote probe uses, and a probe is a
/// read, so it carries no caller text.
pub fn probe_local_audit_command() -> String {
    format!(
        "for each of: {}  # --version on this machine, no SSH",
        probe_candidates().join(" ")
    )
}

/// Parse `SRSRT|cmd|path|version` lines, tagging every entry with `path` (the
/// plain non-interactive pass). This is the shape a caller that has only one
/// pass needs; [`parse_runtime_probe_with_source`] names another source.
pub fn parse_runtime_probe(stdout: &str) -> Vec<Value> {
    parse_runtime_probe_with_source(stdout, SOURCE_PATH)
}

/// Parse `SRSRT|cmd|path|version` lines.
///
/// Blank lines, other text, malformed rows, unknown command names and repeats
/// are skipped; `version` may be empty (a CLI that answers `command -v` but no
/// `--version`). Every entry is tagged with `source`.
pub fn parse_runtime_probe_with_source(stdout: &str, source: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let Some(rest) = line.trim().strip_prefix("SRSRT|") else {
            continue;
        };
        let mut parts = rest.splitn(3, '|');
        let cmd = parts.next().unwrap_or_default().trim();
        let path = parts.next().unwrap_or_default().trim();
        let version = parts.next().unwrap_or_default().trim();
        if cmd.is_empty()
            || path.is_empty()
            || !is_probe_candidate(cmd)
            || !seen.insert(cmd.to_string())
        {
            continue;
        }
        entries.push(json!({
            "cmd": cmd,
            "path": path,
            "version": version,
            "source": source,
        }));
    }
    entries
}

/// Merge the plain pass and the login-shell pass.
///
/// The plain pass wins (it is the non-interactive `PATH` the app itself would
/// use); the login pass only fills candidates the plain pass missed. The result
/// keeps table order so two probes of the same host answer alike.
pub fn merge_probe_entries(plain: Vec<Value>, login: Vec<Value>) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for entry in plain.into_iter().chain(login) {
        let Some(cmd) = entry.get("cmd").and_then(Value::as_str) else {
            continue;
        };
        if seen.insert(cmd.to_string()) {
            merged.push(entry);
        }
    }
    merged.sort_by_key(|entry| {
        entry
            .get("cmd")
            .and_then(Value::as_str)
            .and_then(candidate_index)
            .unwrap_or(usize::MAX)
    });
    merged
}

/// One probe answer, shaped like the `probe` member of `runtimes.list` so the
/// page reads the remote and the local probe the same way.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProbe {
    pub host_id: String,
    pub entries: Vec<Value>,
}

/// Probe one connected host: plain `PATH` pass first, login-shell pass only for
/// candidates still missing.
///
/// A failed plain pass is the request's error (the caller classifies it as
/// before). A failed login-shell pass is swallowed into stderr: the host is
/// still reachable, and the plain entries it already returned are the answer.
pub async fn probe_remote_runtimes(
    state: &AppState,
    connection_id: &str,
) -> Result<Vec<Value>, String> {
    let plain = commands::exec(
        state,
        connection_id.to_string(),
        runtimes_probe_script(),
        Some(PROBE_TIMEOUT_MS),
        Some(PROBE_MAX_BYTES),
    )
    .await?;
    let plain_entries = parse_runtime_probe_with_source(&plain.stdout, SOURCE_PATH);
    let missing = RUNTIMES.iter().any(|runtime| {
        !plain_entries
            .iter()
            .any(|entry| entry.get("cmd").and_then(Value::as_str) == Some(runtime.command))
    });
    if !missing {
        return Ok(plain_entries);
    }
    let login = commands::exec(
        state,
        connection_id.to_string(),
        login_shell_probe_command(),
        Some(LOGIN_SHELL_PROBE_TIMEOUT_MS),
        Some(PROBE_MAX_BYTES),
    )
    .await;
    let login_entries = match login {
        Ok(result) => parse_runtime_probe_with_source(&result.stdout, SOURCE_LOGIN_SHELL),
        Err(message) => {
            // A login profile that hangs or fails only loses the fallback.
            eprintln!("runtime login-shell fallback did not answer: {message}");
            Vec::new()
        }
    };
    Ok(merge_probe_entries(plain_entries, login_entries))
}

/// The fixed PowerShell script for the local Windows pass.
///
/// `Get-Command <fixed names> -CommandType Application` ignores aliases and
/// functions, and the version is the first `--version` line. Every name is a
/// literal from the table: no caller text reaches PowerShell.
pub fn windows_probe_script() -> String {
    let names = probe_candidates()
        .into_iter()
        .map(|candidate| format!("'{candidate}'"))
        .collect::<Vec<_>>()
        .join(",");
    // Windows PowerShell 5.1 decodes native output with the console code page
    // by default, which mangles a non-ASCII install path or version. Set both
    // encodings before the first native call so the SRSRT row reaches Rust as
    // UTF-8. The pipeline is UTF-8 regardless, so `Write-Output` needs no change.
    let mut script = String::from(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n\
         $OutputEncoding = [Console]::OutputEncoding\n",
    );
    script.push_str(&format!("$names = @({names})\n"));
    script.push_str("foreach ($n in $names) {\n");
    script.push_str(
        "  $found = Get-Command $n -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1\n",
    );
    script.push_str("  if ($null -eq $found) { continue }\n");
    script.push_str("  $p = [string]$found.Source\n");
    script.push_str("  if (-not $p) { continue }\n");
    script.push_str("  $v = ''\n");
    script.push_str(
        "  try { $v = [string](& $p --version 2>&1 | Select-Object -First 1) } catch { $v = '' }\n",
    );
    script.push_str("  $v = $v.Trim()\n");
    script.push_str("  Write-Output ('SRSRT|{0}|{1}|{2}' -f $n, $p, $v)\n");
    script.push('}');
    script
}

/// Arguments for the local Windows pass. `-NoProfile` keeps a machine profile
/// out of detection, `-NonInteractive` refuses prompts, and the script is one
/// argument (this process spawns PowerShell directly, never through a shell).
pub fn windows_probe_args(script: &str) -> Vec<String> {
    vec![
        "-NoProfile".into(),
        "-NonInteractive".into(),
        "-ExecutionPolicy".into(),
        "Bypass".into(),
        "-Command".into(),
        script.to_string(),
    ]
}

/// Whether a `$SHELL` value is one the login pass may run.
fn is_login_shell(shell: &str) -> bool {
    Path::new(shell)
        .file_name()
        .and_then(OsStr::to_str)
        .map(|name| LOGIN_SHELLS.contains(&name))
        .unwrap_or(false)
}

/// Program and login flag for a local POSIX shell invocation.
///
/// `$SHELL` is used only when it is one of [`LOGIN_SHELLS`]; a missing or
/// unsupported value falls back to `/bin/sh -lc`. That fallback is a
/// non-interactive shell (not a login shell) and therefore sees no zsh-only
/// profile, but it always exists and cannot turn detection into an error.
/// Shared by the local probe and the local model-list `PATH` fallback.
pub fn posix_login_shell(shell: Option<&str>) -> (String, &'static str) {
    let configured = shell.map(str::trim).filter(|shell| !shell.is_empty());
    match configured {
        Some(shell) if is_login_shell(shell) => (shell.to_string(), "-ilc"),
        _ => ("/bin/sh".to_string(), "-lc"),
    }
}

/// Build the local POSIX probe command: `$SHELL -ilc <fixed script>`.
pub fn posix_local_probe_command(shell: Option<&str>) -> Vec<String> {
    let (program, flag) = posix_login_shell(shell);
    vec![program, flag.to_string(), login_shell_probe_script()]
}

/// `source` tag of a local pass entry. Both local backends tag their rows
/// `local`: on POSIX that pass is a login-shell invocation, but whether it
/// really was a login shell depends on `$SHELL`, so the page must not claim a
/// pass the probe cannot prove.
fn local_probe_source() -> &'static str {
    SOURCE_LOCAL
}

/// One finished bounded process run ([`run_bounded_process`]).
///
/// `stdout`/`stderr` hold at most the requested byte budget; `*_truncated`
/// says the stream had at least one more byte, so a caller cannot mistake a
/// cut-off answer for a complete one.
#[derive(Debug, Clone)]
pub(crate) struct ProcessOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i32>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

/// Drain one stream on its own thread, keeping at most `max_bytes + 1` bytes.
///
/// Reading continues after the budget is reached: stopping would leave a
/// chatty child blocked on a full pipe until the deadline. The extra byte only
/// reports truncation; it is cut before the bytes become a string.
fn drain_bounded<R: Read>(mut stream: R, max_bytes: usize) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut chunk = [0_u8; 8 * 1024];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                if bytes.len() <= max_bytes {
                    let take = (max_bytes + 1 - bytes.len()).min(read);
                    bytes.extend_from_slice(&chunk[..take]);
                }
            }
            Err(_) => break,
        }
    }
    bytes
}

/// One fixed local command line for [`run_bounded_process`].
///
/// `label` is fixed caller text for error strings ("codex model list",
/// "codex runtime probe"); it is never a command or an argument.
pub(crate) struct BoundedCommand<'a> {
    pub program: &'a OsStr,
    pub args: &'a [String],
    /// Text appended verbatim to the Windows command line. Used only for the
    /// `cmd.exe /D /S /C "<command>"` recipe (`local::shell_command_text`):
    /// cmd.exe re-parses its own command line, so an ordinary argument would
    /// keep the backslashes Rust put before its quotes. `None` elsewhere.
    pub raw_tail: Option<&'a str>,
    /// Extra variables for the inherited environment; nothing is removed.
    pub env: &'a [(OsString, OsString)],
    pub timeout_ms: u64,
    pub max_bytes: usize,
    pub label: &'a str,
    pub capture_stderr: bool,
}

/// Run one fixed local command line with a deadline and bounded capture.
///
/// stdout is always captured on a reader thread so a chatty child cannot fill
/// the pipe and deadlock against the wait loop; stderr is captured on its own
/// reader thread when `capture_stderr` is true and goes to `Stdio::null()`
/// otherwise, so a noisy profile cannot fill a pipe nobody reads. The child is
/// killed at the deadline instead of being left behind.
pub(crate) fn run_bounded_process(command: &BoundedCommand<'_>) -> Result<ProcessOutput, String> {
    let BoundedCommand {
        program,
        args,
        raw_tail,
        env,
        timeout_ms,
        max_bytes,
        label,
        capture_stderr,
    } = *command;
    let mut child_command = Command::new(program);
    child_command
        .args(args)
        .envs(env.iter().map(|(key, value)| (key, value)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    if capture_stderr {
        child_command.stderr(Stdio::piped());
    } else {
        child_command.stderr(Stdio::null());
    }
    if let Some(tail) = raw_tail {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            child_command.raw_arg(tail);
        }
        #[cfg(not(windows))]
        {
            child_command.arg(tail);
        }
    }
    // The release build has no console window (`windows_subsystem = "windows"`),
    // but a child would still get one on Windows unless it is asked not to.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        child_command.creation_flags(CREATE_NO_WINDOW);
    }
    // The child leads its own process group so a timeout or error can stop the
    // whole tree a wrapper script started (a Windows `cmd.exe` running a node
    // CLI leaves the CLI behind otherwise, holding the pipes open).
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        child_command.process_group(0);
    }
    let mut child = child_command
        .spawn()
        .map_err(|error| format!("could not start {label}: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("could not capture {label} output"))?;
    let (stdout_sender, stdout_receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = stdout_sender.send(drain_bounded(stdout, max_bytes));
    });
    let stderr_receiver = if capture_stderr {
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| format!("could not capture {label} error output"))?;
        let (stderr_sender, stderr_receiver) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = stderr_sender.send(drain_bounded(stderr, max_bytes));
        });
        Some(stderr_receiver)
    } else {
        None
    };
    let code = wait_with_deadline(&mut child, timeout_ms, label)?;
    // The child exited, so it closed its own pipes. A grandchild could still
    // hold one open, so wait for each drainer with a short deadline rather
    // than joining it unbounded.
    let mut stdout = stdout_receiver
        .recv_timeout(Duration::from_secs(1))
        .map_err(|_| format!("{label} left its output pipe open"))?;
    let mut stderr = match stderr_receiver {
        Some(receiver) => receiver
            .recv_timeout(Duration::from_secs(1))
            .map_err(|_| format!("{label} left its error output pipe open"))?,
        None => Vec::new(),
    };
    let stdout_truncated = stdout.len() > max_bytes;
    stdout.truncate(max_bytes);
    let stderr_truncated = stderr.len() > max_bytes;
    stderr.truncate(max_bytes);
    Ok(ProcessOutput {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        code,
        stdout_truncated,
        stderr_truncated,
    })
}

fn wait_with_deadline(child: &mut Child, timeout_ms: u64, label: &str) -> Result<Option<i32>, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    super::local::stop_tree(child);
                    let _ = child.wait();
                    return Err(format!("{label} timed out after {timeout_ms} ms"));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                super::local::stop_tree(child);
                let _ = child.wait();
                return Err(format!("{label} failed: {error}"));
            }
        }
    };
    let _ = child.wait();
    Ok(status.code())
}

/// Run one probe process with a deadline, return at most [`PROBE_MAX_BYTES`]
/// of stdout.
///
/// stdout is the only captured stream: stderr goes to `Stdio::null()` so a
/// noisy profile cannot fill a pipe nobody reads. A reader thread drains stdout
/// while the process runs, so a chatty `--version` cannot fill the pipe and
/// deadlock against the wait loop. The child is killed at the deadline instead
/// of being left behind.
fn run_probe_process(program: &OsStr, args: &[String], timeout_ms: u64) -> Result<String, String> {
    let name = program.to_string_lossy().into_owned();
    let label = format!("{name} runtime probe");
    let output = run_bounded_process(&BoundedCommand {
        program,
        args,
        raw_tail: None,
        env: &[],
        timeout_ms,
        max_bytes: PROBE_MAX_BYTES,
        label: &label,
        capture_stderr: false,
    })?;
    if output.stdout_truncated {
        eprintln!("{label} output was truncated to {PROBE_MAX_BYTES} bytes");
    }
    Ok(output.stdout)
}

fn probe_local_blocking() -> Result<String, String> {
    #[cfg(windows)]
    {
        let script = windows_probe_script();
        let args = windows_probe_args(&script);
        let program = crate::local_terminal::powershell_path();
        run_probe_process(&program, &args, LOCAL_PROBE_TIMEOUT_MS)
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").ok();
        let command = posix_local_probe_command(shell.as_deref());
        run_probe_process(
            OsStr::new(&command[0]),
            &command[1..],
            LOCAL_PROBE_TIMEOUT_MS,
        )
    }
}

/// Detect the agent CLIs installed on this machine.
///
/// The candidate list is the fixed table; the caller passes nothing. Windows
/// uses PowerShell (`Get-Command`, no shell string), POSIX shells out to the
/// user's login shell. The blocking process runs off the async runtime.
pub async fn probe_local_runtimes() -> Result<RuntimeProbe, String> {
    let stdout = tauri::async_runtime::spawn_blocking(probe_local_blocking)
        .await
        .map_err(|error| format!("Local runtime probe did not finish: {error}"))??;
    Ok(RuntimeProbe {
        host_id: LOCAL_HOST_ID.to_string(),
        entries: parse_runtime_probe_with_source(&stdout, local_probe_source()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_is_the_single_source_of_the_candidates() {
        assert_eq!(
            probe_candidates(),
            vec![
                "codex",
                "pi",
                "claude",
                "cursor-agent",
                "qoderclicn",
                "gemini"
            ]
        );
        assert!(is_probe_candidate("codex"));
        assert!(!is_probe_candidate("python"));
        // The descriptors keep the stage-1 capability contract.
        let flags = RUNTIMES
            .iter()
            .map(|runtime| {
                (
                    runtime.id,
                    runtime.dispatchable,
                    runtime.structured,
                    runtime.models,
                    runtime.capabilities,
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            flags,
            vec![
                (
                    "codex",
                    true,
                    true,
                    true,
                    &["detect", "dispatch", "structured"][..]
                ),
                (
                    "pi",
                    true,
                    true,
                    true,
                    &["detect", "dispatch", "structured"][..]
                ),
                (
                    "claude",
                    true,
                    true,
                    false,
                    &["detect", "dispatch", "structured"][..]
                ),
                (
                    "cursor-agent",
                    true,
                    true,
                    true,
                    &["detect", "dispatch", "structured"][..]
                ),
                (
                    "qoderclicn",
                    true,
                    true,
                    true,
                    &["detect", "dispatch", "structured"][..]
                ),
                ("gemini", false, false, false, &["detect"][..]),
            ]
        );
        // `models` is derived from the same table: exactly the runtimes with
        // a fixed model-list command claim it.
        let models = RUNTIMES
            .iter()
            .filter(|runtime| runtime.models)
            .map(|runtime| runtime.id)
            .collect::<Vec<_>>();
        assert_eq!(models, vec!["codex", "pi", "cursor-agent", "qoderclicn"]);
    }

    #[test]
    fn the_builtin_inventory_keeps_its_legacy_shape() {
        assert_eq!(
            builtin_runtimes(),
            json!([
                { "kind": "codex", "name": "Codex", "command": "codex" },
                { "kind": "pi", "name": "Pi", "command": "pi" },
            ])
        );
        let runtimes = runtimes_json();
        let entries = runtimes.as_array().expect("runtimes must be an array");
        assert_eq!(entries.len(), RUNTIMES.len());
        assert_eq!(entries[0]["id"], "codex");
        assert_eq!(entries[0]["source"], "builtin");
        assert_eq!(entries[0]["dispatchable"], true);
        assert_eq!(entries[0]["structured"], true);
        assert_eq!(entries[0]["models"], true);
        assert_eq!(entries[0]["minVersion"], Value::Null);
        assert_eq!(entries[5]["id"], "gemini");
        assert_eq!(entries[5]["dispatchable"], false);
        assert_eq!(entries[5]["models"], false);
        // Every descriptor carries `models`; the inventory never omits it.
        for entry in entries {
            assert!(entry["models"].is_boolean(), "{entry}");
        }
        let claude = entries
            .iter()
            .find(|entry| entry["id"] == "claude")
            .expect("claude descriptor");
        assert_eq!(claude["models"], false);
        let cursor = entries
            .iter()
            .find(|entry| entry["id"] == "cursor-agent")
            .expect("cursor-agent descriptor");
        assert_eq!(cursor["models"], true);
    }

    #[test]
    fn the_plain_script_is_fixed_text_without_caller_input() {
        let script = runtimes_probe_script();
        assert_eq!(
            script,
            "for c in codex pi claude cursor-agent qoderclicn gemini; do\n\
             \x20 if p=$(command -v \"$c\" 2>/dev/null); then\n\
             \x20   v=$(\"$c\" --version 2>&1 | head -n 1)\n\
             \x20   printf 'SRSRT|%s|%s|%s\\n' \"$c\" \"$p\" \"$v\"\n\
             \x20 fi\ndone"
        );
        for candidate in probe_candidates() {
            assert_eq!(script.matches(candidate).count(), 1, "{candidate}");
        }
        for forbidden in ["$1", "$@", "$*", "eval", "`"] {
            assert!(!script.contains(forbidden), "{forbidden}");
        }
    }

    #[test]
    fn the_login_script_unsets_aliases_and_functions_and_normalizes_paths() {
        let script = login_shell_probe_script();
        assert!(script.contains("unalias \"$n\" 2>/dev/null"), "{script}");
        assert!(script.contains("unset -f \"$n\" 2>/dev/null"), "{script}");
        assert!(script.contains("command -v \"$n\""), "{script}");
        assert!(script.contains("/*) ;;"), "{script}");
        assert!(script.contains("pwd -P"), "{script}");
        assert!(script.contains("head -n 1"), "{script}");
        for candidate in probe_candidates() {
            assert_eq!(script.matches(candidate).count(), 1, "{candidate}");
        }
        for forbidden in ["$1", "$@", "eval", "`"] {
            assert!(!script.contains(forbidden), "{forbidden}");
        }
    }

    #[test]
    fn the_login_command_quotes_the_fixed_script_into_one_word() {
        let command = login_shell_probe_command();
        assert!(command.contains("s=${SHELL:-/bin/sh}"), "{command}");
        assert!(command.contains("bash|zsh|sh|dash|ksh"), "{command}");
        assert!(command.contains("exec \"$s\" -ilc '"), "{command}");
        // The inner printf's single quotes are escaped, so the script stays one
        // argument and no quote can end it early.
        assert!(command.contains("printf '\\''SRSRT"), "{command}");
        assert!(command.ends_with("done'"), "{command}");
    }

    #[test]
    fn the_login_lookup_prints_the_path_and_only_an_absolute_binary() {
        let script = login_shell_lookup_script("codex");
        assert!(script.contains("printf 'SRSENV|%s\\n' \"$PATH\""), "{script}");
        assert!(script.contains("command -v 'codex'"), "{script}");
        assert!(script.contains("case \"$p\" in /*) ;; *) exit 0 ;; esac"), "{script}");
        assert!(script.contains("printf 'SRSBIN|%s\\n' \"$p\""), "{script}");
        let command = login_shell_lookup_command("codex");
        assert!(command.contains("exec \"$s\" -ilc '"), "{command}");
        // The lookup reuses the guarded shell list instead of trusting $SHELL.
        assert!(command.contains("bash|zsh|sh|dash|ksh"), "{command}");
    }

    #[test]
    fn the_login_lookup_answer_keeps_the_last_path_and_ignores_relative_noise() {
        let found = parse_login_shell_lookup(
            "banner\nSRSENV|/first/bin\nSRSENV|/home/u/.nvm/bin:/usr/bin\nSRSBIN|codex\nSRSBIN|relative/codex\n",
        )
        .expect("a PATH row");
        assert_eq!(found.path, "/home/u/.nvm/bin:/usr/bin");
        assert_eq!(found.binary, None, "the relative row is refused");

        let found = parse_login_shell_lookup(
            "SRSENV|/home/u/.pi/agent/bin:/usr/bin\nSRSBIN|/home/u/.pi/agent/bin/pi\n",
        )
        .expect("a PATH row");
        assert_eq!(found.binary.as_deref(), Some("/home/u/.pi/agent/bin/pi"));

        assert!(parse_login_shell_lookup("no rows").is_none());
        assert!(parse_login_shell_lookup("SRSENV|   ").is_none());
    }

    #[test]
    fn the_audit_row_names_both_passes() {
        let audit = probe_audit_command();
        assert!(audit.starts_with(&runtimes_probe_script()), "{audit}");
        assert!(audit.contains("# login-shell fallback"), "{audit}");
        assert!(audit.ends_with(&login_shell_probe_command()), "{audit}");
    }

    #[test]
    fn the_parser_tolerates_noise_duplicates_and_empty_versions() {
        let stdout = "\n\
             profile banner: welcome\n\
             SRSRT|codex|/opt/nvm/bin/codex|codex 0.21.0\n\
             \n\
             SRSRT|codex|/second/codex|codex 9\n\
             SRSRT|pi|/home/u/.pi/agent/bin/pi|\n\
             SRSRT||/no/cmd|1\n\
             SRSRT|unknown|/bin/unknown|1\n\
             not a probe row\n";
        // The one-argument form is the plain pass: `source` defaults to `path`.
        let entries = parse_runtime_probe(stdout);
        assert_eq!(entries.len(), 2, "{entries:?}");
        assert_eq!(entries[0]["cmd"], "codex");
        assert_eq!(entries[0]["path"], "/opt/nvm/bin/codex");
        assert_eq!(entries[0]["source"], SOURCE_PATH);
        // A CLI without --version is still a runtime.
        assert_eq!(entries[1]["cmd"], "pi");
        assert_eq!(entries[1]["version"], "");
        assert_eq!(
            parse_runtime_probe_with_source("garbage", SOURCE_LOCAL).len(),
            0,
            "only SRSRT rows are parsed"
        );
    }

    #[test]
    fn merging_keeps_plain_results_and_fills_from_the_login_shell() {
        let plain = parse_runtime_probe_with_source(
            "SRSRT|codex|/usr/local/bin/codex|codex 0.21.0\n",
            SOURCE_PATH,
        );
        let login = parse_runtime_probe_with_source(
            "SRSRT|pi|/home/u/.pi/agent/bin/pi|pi 1.2\n\
             SRSRT|codex|/home/u/nvm/bin/codex|codex 0.22.0\n",
            SOURCE_LOGIN_SHELL,
        );
        let merged = merge_probe_entries(plain, login);
        assert_eq!(merged.len(), 2, "{merged:?}");
        assert_eq!(merged[0]["cmd"], "codex");
        assert_eq!(merged[0]["path"], "/usr/local/bin/codex");
        assert_eq!(merged[0]["source"], SOURCE_PATH);
        assert_eq!(merged[1]["cmd"], "pi");
        assert_eq!(merged[1]["source"], SOURCE_LOGIN_SHELL);
        // Table order, not arrival order.
        let only_login = merge_probe_entries(
            Vec::new(),
            parse_runtime_probe_with_source(
                "SRSRT|gemini|/usr/bin/gemini|1\nSRSRT|claude|/usr/bin/claude|2\n",
                SOURCE_LOGIN_SHELL,
            ),
        );
        assert_eq!(only_login[0]["cmd"], "claude");
        assert_eq!(only_login[1]["cmd"], "gemini");
    }

    #[test]
    fn duplicated_entries_keep_the_first_source() {
        let plain = parse_runtime_probe_with_source("SRSRT|pi|/a/pi|1\n", SOURCE_PATH);
        let login = parse_runtime_probe_with_source("SRSRT|pi|/b/pi|2\n", SOURCE_LOGIN_SHELL);
        let merged = merge_probe_entries(plain, login);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0]["path"], "/a/pi");
        assert_eq!(merged[0]["source"], SOURCE_PATH);
    }

    #[test]
    fn the_windows_local_probe_is_fixed_powershell() {
        let script = windows_probe_script();
        let args = windows_probe_args(&script);
        assert_eq!(
            args,
            vec![
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script.as_str()
            ]
        );
        // Native output must be decoded as UTF-8 or a non-ASCII path/version is
        // mangled by the console code page.
        assert!(
            script.starts_with(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n\
                 $OutputEncoding = [Console]::OutputEncoding\n"
            ),
            "{script}"
        );
        assert!(
            script
                .contains("$names = @('codex','pi','claude','cursor-agent','qoderclicn','gemini')"),
            "{script}"
        );
        assert!(
            script.contains("Get-Command $n -CommandType Application"),
            "{script}"
        );
        assert!(script.contains("Select-Object -First 1"), "{script}");
        assert!(
            script.contains("Write-Output ('SRSRT|{0}|{1}|{2}' -f $n, $p, $v)"),
            "{script}"
        );
        for forbidden in ["Invoke-Expression", "iex", "$args", "& $n"] {
            assert!(!script.contains(forbidden), "{forbidden}");
        }
    }

    #[test]
    fn the_posix_local_probe_uses_a_supported_login_shell() {
        let login = login_shell_probe_script();
        assert_eq!(
            posix_local_probe_command(Some("/bin/zsh")),
            vec!["/bin/zsh".to_string(), "-ilc".to_string(), login.clone()]
        );
        assert_eq!(
            posix_local_probe_command(Some("/usr/local/bin/bash")),
            vec![
                "/usr/local/bin/bash".to_string(),
                "-ilc".to_string(),
                login.clone()
            ]
        );
        // Missing, blank or unsupported shells never get `-ilc`; a login
        // script is not assumed to be zsh.
        assert_eq!(
            posix_local_probe_command(None),
            vec!["/bin/sh".to_string(), "-lc".to_string(), login.clone()]
        );
        assert_eq!(
            posix_local_probe_command(Some(" ")),
            vec!["/bin/sh".to_string(), "-lc".to_string(), login.clone()]
        );
        assert_eq!(
            posix_local_probe_command(Some("/usr/bin/fish")),
            vec!["/bin/sh".to_string(), "-lc".to_string(), login]
        );
    }

    #[test]
    fn a_local_probe_answer_uses_the_shared_shape() {
        // Every local pass is tagged `local`, Windows or POSIX: the POSIX
        // fallback may be a non-login `/bin/sh`, so the page cannot claim a
        // login-shell source it did not prove.
        assert_eq!(local_probe_source(), SOURCE_LOCAL);
        let probe = RuntimeProbe {
            host_id: LOCAL_HOST_ID.to_string(),
            entries: parse_runtime_probe_with_source("SRSRT|pi|/bin/pi|1\n", SOURCE_LOCAL),
        };
        let value = serde_json::to_value(&probe).expect("probe must serialize");
        assert_eq!(value["hostId"], "local");
        assert_eq!(value["entries"][0]["cmd"], "pi");
        assert_eq!(value["entries"][0]["source"], SOURCE_LOCAL);
    }

    /// A timed-out wrapper must take its whole process tree down before the
    /// output pipes are drained: killing only the direct child would leave the
    /// grandchild holding stdout open, so the call would end with "left its
    /// output pipe open" instead of the timeout error.
    #[cfg(windows)]
    #[test]
    fn a_timed_out_process_tree_is_killed_and_releases_the_pipes() {
        let dir = std::env::temp_dir().join(format!(
            "srs-probe-tree-{}-{}",
            std::process::id(),
            crate::agent::tasks::now_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let pid_file = dir.join("child.pid");
        let script = format!(
            "$p = Start-Process -FilePath 'ping.exe' -ArgumentList '-n','30','127.0.0.1' -PassThru -NoNewWindow; Set-Content -LiteralPath '{}' -Value $p.Id; Wait-Process -Id $p.Id",
            pid_file.display()
        );
        let args = vec![
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            script,
        ];
        let started = Instant::now();
        let result = run_bounded_process(&BoundedCommand {
            program: OsStr::new("powershell.exe"),
            args: &args,
            raw_tail: None,
            env: &[],
            timeout_ms: 2_500,
            max_bytes: 4_096,
            label: "process tree timeout test",
            capture_stderr: false,
        });
        let elapsed = started.elapsed();
        let error = result.expect_err("the wrapper must time out");
        assert!(
            error.contains("timed out"),
            "the tree must die before the pipes are drained: {error}"
        );
        assert!(
            elapsed < Duration::from_secs(6),
            "timeout handling took too long: {elapsed:?}"
        );
        let pid = std::fs::read_to_string(&pid_file)
            .ok()
            .and_then(|text| text.trim().parse::<u32>().ok());
        let Some(pid) = pid else {
            eprintln!("skipping process-tree death check: the wrapper wrote no pid in time");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let mut alive = true;
        for _ in 0..50 {
            let output = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
                .output();
            match output {
                Ok(output) => {
                    let text = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
                    alive = text.contains("ping.exe");
                }
                Err(_) => {
                    alive = false;
                }
            }
            if !alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!alive, "the grandchild ping process must not survive the timeout");
    }
}
