//! The synthetic local host (P0.2): one non-deletable host that runs a command
//! or an agent CLI on the machine the app is running on, instead of through SSH.
//!
//! The host exists only while `<data dir>/config.json` has
//! `settings.localHost: true`. It has no saved profile and no credential: the
//! id is [`LOCAL_HOST_ID`] (`local`), which every front end already uses for
//! this machine, and it is matched exactly — a host *name* that happens to read
//! `local` never routes a saved SSH host here, and there is no way to reach the
//! local executor except by that id.
//!
//! Gate order is the same as a remote dispatch, with one addition:
//!
//! 1. the request (and, for `agent.run`, the stored Agent Profile) is parsed and
//!    validated, so a malformed payload never reaches a process,
//! 2. the host/command rules of `agent-policy.json` run exactly as they do for a
//!    saved host,
//! 3. the **local** gate runs: [`super::policy::Policy::check_local_method`],
//!    i.e. the stricter of the global `mode` and `localMode` (default
//!    `read-only`). This is the one place a bridged caller could otherwise start
//!    something on the user's own machine with no SSH session in between, so it
//!    does not inherit the global default `allow`,
//! 4. `ask` parks the request in the approval queue like any other write,
//! 5. only then is a process started.
//!
//! Execution is argv-direct for the built-in agents: `codex`, `pi`, `claude`,
//! `cursor-agent` and `qoderclicn` are spawned as programs with the same
//! arguments the remote templates use, so there is no shell between the bridge
//! and the CLI and no POSIX quoting to get wrong. A prompt reaches the CLI the
//! way that CLI expects it: on stdin where the remote template redirects the
//! prompt file into stdin (`codex`, `claude`, `qoderclicn`), as one positional
//! argument where it redirects a command substitution (`pi`, `cursor-agent`).
//! Every prompt-carrying form is size-checked against the platform command-line
//! limit before the process starts.
//!
//! `agent=custom` is the one kind that needs a shell, because its command text
//! *is* caller shell syntax. It runs through the shell the request names
//! (`posix`, `cmd` or `powershell`), with
//!
//! * the prompt in a private file below `<data dir>/agent/prompts`, removed
//!   when the task ends or the run fails to start. The file is created
//!   owner-only (`0600` inside a `0700` directory) on Unix; on Windows it
//!   inherits the data directory's ACL, so its privacy is the privacy of the
//!   app's data directory and no `0600` is claimed there,
//! * that file written only after the policy gates and the approval allowed the
//!   request: a preview invocation carries the [`PROMPT_FILE_DISPLAY`]
//!   placeholder, so a refused dispatch leaves nothing on disk,
//! * `SRS_AGENT_PROMPT_FILE` in the child's environment (cmd.exe expands the
//!   variable from the environment it was started with, so no `set` line and no
//!   `%VAR%` substitution is needed),
//! * the working directory as the child's own cwd instead of a `cd` prefix.
//!
//! A request that names no shell gets the platform's own (cmd on Windows,
//! `/bin/sh` elsewhere); one that names a shell this machine cannot run is a
//! `validation` error before anything starts, never a PowerShell command line
//! handed to cmd.
//!
//! The default working directory is `~/.srs/sessions`, created on demand, so a
//! local run has a stable private place like the remote one. The task record
//! keeps the absolute path. A relative or missing `cwd` is a `validation` error:
//! the app's own working directory is an installation detail and must not
//! decide where an agent runs.
//!
//! A prompt file can outlive its task only when the bridge died in between.
//! [`sweep_stale_prompts`] collects those at bridge startup, after the instance
//! lock proves nothing else is using the directory, and only for files older
//! than [`PROMPT_MAX_AGE`].
//!
//! Stopping a local task stops its process tree, best effort: `taskkill /T /F`
//! on Windows and a process-group kill on Unix (the child leads its own group).
//! A detached runner does not exist locally — `task.run --detach` on the local
//! host is refused as a `validation` error, because a detached task is a script
//! started through a remote POSIX shell.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::commands::{self, AppState};

use super::adapters::{AgentKind, Sandbox};
use super::protocol::HostSummary;
use super::runtime_registry::LOCAL_HOST_ID;
use super::RemoteShell;

/// Parent of the prompt directory below the data directory.
const PROMPTS_ROOT: &str = "agent";
/// Name of the prompt directory below [`PROMPTS_ROOT`].
pub(crate) const PROMPTS_DIR: &str = "prompts";
/// Largest accepted `cwd` for a local run. The path becomes a child working
/// directory, not shell text, but a bound still keeps a malformed field from
/// growing the request.
const MAX_LOCAL_CWD_BYTES: usize = 4096;
/// How often the supervisor checks the child, the deadline and the output
/// budget. Short enough that a cancel stops a process promptly, long enough that
/// a quiet task costs almost nothing.
const POLL_INTERVAL: Duration = Duration::from_millis(50);
/// How long the pipes are drained after a stop. A grandchild can hold a pipe
/// open after its parent was killed; the task must still finish.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// Windows caps one CreateProcess command line at 32767 UTF-16 units including
/// the program and the terminating NUL. The conservative bound leaves room for
/// the executable path and the separators.
#[cfg(windows)]
const MAX_ARGV_CHARS: usize = 30_000;
/// Placeholder that stands for the prompt in the recorded/audited command line.
/// The prompt itself is never part of a record, an audit line or an approval.
pub(crate) const PROMPT_DISPLAY: &str = "<prompt>";
/// Placeholder that stands for the prompt file path before the file exists.
///
/// The preview invocation built before the gates run names this instead of a
/// real path, so policy, the approval and the record never mention a file that
/// was not written yet (or never will be, when the request is refused).
pub(crate) const PROMPT_FILE_DISPLAY: &str = "<prompt file>";
/// How old a prompt file must be before the startup sweep removes it. A prompt
/// lives for one task, so anything a day old is a leftover of a bridge that
/// died between writing the file and removing it.
pub(crate) const PROMPT_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Per-process part of a prompt file name, so two runs in the same millisecond
/// never share a file.
static NEXT_PROMPT: AtomicU64 = AtomicU64::new(1);

/// True for the synthetic local host id only.
///
/// The comparison is exact: a saved host is resolved by id/name elsewhere, and a
/// near miss (a name `Local`, an id `local-2`) must keep going to its own saved
/// profile instead of being turned into a local run.
pub(crate) fn is_local_host(host: &str) -> bool {
    host.trim() == LOCAL_HOST_ID
}

/// Whether the user enabled the local host (`settings.localHost`). Read through
/// the store on every request, so a switch flipped in the app applies to the
/// next call without restarting the bridge.
pub(crate) fn enabled(state: &AppState) -> Result<bool, String> {
    let store = commands::store(state)?;
    let value = store.get_setting("localHost", Value::Bool(false))?;
    Ok(value.as_bool().unwrap_or(false))
}

/// Name the local host is listed under, in the app's current language ("本机" /
/// "This machine"). It is display data only: every lookup uses
/// [`LOCAL_HOST_ID`].
pub(crate) fn display_name(state: &AppState) -> String {
    let language = commands::store(state)
        .and_then(|store| store.get_setting("language", Value::String("zh".into())))
        .ok()
        .and_then(|value| value.as_str().map(str::to_ascii_lowercase))
        .unwrap_or_else(|| "zh".into());
    if language.starts_with("zh") {
        "本机".into()
    } else {
        "This machine".into()
    }
}

/// The `hosts.list` row of the synthetic host. `authType: "local"` is how a
/// front end can tell that this host takes no SSH session, and
/// `hostKeyPolicy` is the store's default so the shape stays the one a saved
/// profile has.
pub(crate) fn host_summary(name: &str) -> HostSummary {
    HostSummary {
        id: LOCAL_HOST_ID.to_string(),
        name: name.to_string(),
        host: LOCAL_HOST_ID.to_string(),
        port: 0,
        username: String::new(),
        auth_type: "local".into(),
        host_key_policy: "tofu".into(),
        has_password: false,
        has_passphrase: false,
        has_private_key: false,
        jump_hops: 0,
    }
}

/// The local run's working directory.
///
/// A request with no `cwd` gets `~/.srs/sessions`, created here (`0700` on
/// Unix), and the caller records that absolute path. An explicit `cwd` must be
/// absolute and an existing directory: the app's process directory is an
/// installation detail, so a relative path is refused instead of being resolved
/// against it.
pub(crate) fn resolve_cwd(cwd: Option<&str>) -> Result<String, String> {
    let cwd = match cwd.map(str::trim).filter(|cwd| !cwd.is_empty()) {
        Some(cwd) => cwd.to_string(),
        None => return session_dir(),
    };
    if cwd.len() > MAX_LOCAL_CWD_BYTES {
        return Err(format!(
            "cwd is {} bytes, which is more than the {} KiB limit; shorten it",
            cwd.len(),
            MAX_LOCAL_CWD_BYTES / 1024
        ));
    }
    let path = PathBuf::from(&cwd);
    if !path.is_absolute() {
        return Err(format!(
            "cwd `{cwd}` must be an absolute path for a local run: the app's own working directory is not the user's document directory"
        ));
    }
    if !path.is_dir() {
        return Err(format!(
            "cwd `{cwd}` does not exist or is not a directory on this machine"
        ));
    }
    Ok(cwd)
}

/// `~/.srs/sessions`, created on first use.
pub(crate) fn session_dir() -> Result<String, String> {
    let home = home_dir()?;
    let directory = home.join(".srs").join("sessions");
    create_private_dir(&directory)?;
    Ok(directory.to_string_lossy().into_owned())
}

fn home_dir() -> Result<PathBuf, String> {
    let raw = if cfg!(windows) {
        std::env::var_os("USERPROFILE")
            .or_else(|| match (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH")) {
                (Some(drive), Some(path)) => {
                    let mut home = PathBuf::from(drive);
                    home.push(path);
                    Some(home.into_os_string())
                }
                _ => None,
            })
    } else {
        std::env::var_os("HOME")
    };
    let home = raw
        .map(PathBuf::from)
        .filter(|home| home.is_absolute())
        .ok_or_else(|| "The user home directory is unavailable".to_string())?;
    Ok(home)
}

fn create_private_dir(directory: &Path) -> Result<(), String> {
    std::fs::create_dir_all(directory).map_err(|error| {
        format!(
            "Could not create the local session directory {}: {error}",
            directory.display()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// One local process to start.
///
/// `display` is the command line policy, the audit trail and the task record
/// see: it names the program and its arguments with the prompt replaced by
/// [`PROMPT_DISPLAY`], so a prompt never leaks into a record or an audit line.
#[derive(Debug, Clone)]
pub(crate) struct LocalInvocation {
    pub(crate) program: String,
    pub(crate) args: Vec<String>,
    /// Text appended to the command line verbatim, after [`Self::args`], for a
    /// shell that re-parses its own command line instead of following the
    /// `CreateProcess` argument rules (`cmd.exe`). Only a shell command line
    /// uses it; an argv is complete in `args`.
    pub(crate) raw_tail: Option<String>,
    /// Prompt handed to the CLI on stdin. `None` closes stdin, which is what the
    /// remote template's `< /dev/null` does for a CLI that takes a positional
    /// prompt.
    pub(crate) stdin: Option<String>,
    pub(crate) env: Vec<(String, String)>,
    pub(crate) cwd: Option<PathBuf>,
    pub(crate) display: String,
}

impl LocalInvocation {
    /// The command line a human approves: program plus arguments, with any
    /// value that contains a space quoted so the text is unambiguous.
    fn display_line(program: &str, args: &[String]) -> String {
        let mut line = quote_arg(program);
        for arg in args {
            line.push(' ');
            line.push_str(&quote_arg(arg));
        }
        line
    }
}

fn quote_arg(value: &str) -> String {
    if value.is_empty() {
        return "\"\"".into();
    }
    if value
        .chars()
        .any(|ch| ch.is_whitespace() || ch == '"' || ch == '\'' || ch == '&' || ch == '|' || ch == ';')
    {
        format!("\"{}\"", value.replace('"', "\\\""))
    } else {
        value.to_string()
    }
}

/// Refuse a command line the platform cannot pass to a process, *before*
/// starting anything. Windows is the binding limit: CreateProcess caps one
/// command line at 32767 UTF-16 units.
fn check_argv_size(invocation: &LocalInvocation) -> Result<(), String> {
    #[cfg(windows)]
    {
        let length = invocation.program.chars().count()
            + invocation
                .args
                .iter()
                .map(|arg| arg.chars().count() + 1)
                .sum::<usize>()
            + invocation
                .raw_tail
                .as_ref()
                .map_or(0, |tail| tail.chars().count() + 1);
        if length > MAX_ARGV_CHARS {
            return Err(format!(
                "The prompt is too long for a local `{}` dispatch on Windows: the command line would need {length} characters and Windows accepts at most {MAX_ARGV_CHARS}. Shorten the prompt",
                invocation.program
            ));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = invocation;
    }
    Ok(())
}

/// The built-in agent as a local argv.
///
/// The arguments are the ones the remote template in [`super::adapters`] builds,
/// minus the shell: the same flags in the same order, with the prompt delivered
/// the way that CLI reads it.
pub(crate) fn agent_invocation(
    kind: AgentKind,
    prompt: &str,
    model: Option<&str>,
    sandbox: Sandbox,
    cwd: Option<&Path>,
) -> Result<LocalInvocation, String> {
    let (program, args, stdin, display_args) = match kind {
        AgentKind::Codex => {
            let mut args = vec![
                "exec".to_string(),
                "--json".to_string(),
                "--sandbox".to_string(),
                sandbox.as_str().to_string(),
                "--skip-git-repo-check".to_string(),
            ];
            if let Some(model) = model {
                args.push("-m".into());
                args.push(model.to_string());
            }
            // `codex exec` reads the instructions from stdin when it is given no
            // prompt argument.
            let display = args.clone();
            ("codex".to_string(), args, Some(prompt.to_string()), display)
        }
        AgentKind::Pi => {
            let mut args = vec!["-p".to_string(), "--mode".to_string(), "json".to_string()];
            if let Some(model) = model {
                args.push("--model".into());
                args.push(model.to_string());
            }
            // `--` keeps a prompt that starts with `-` from being an option.
            args.push("--".into());
            args.push(prompt.to_string());
            let mut display = args[..args.len() - 1].to_vec();
            display.push(PROMPT_DISPLAY.to_string());
            ("pi".to_string(), args, None, display)
        }
        AgentKind::Claude => {
            let mut args = vec![
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
                "--include-partial-messages".to_string(),
            ];
            if let Some(model) = model {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let display = args.clone();
            ("claude".to_string(), args, Some(prompt.to_string()), display)
        }
        AgentKind::Cursor => {
            let mut args = vec![
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--stream-partial-output".to_string(),
            ];
            if let Some(model) = model {
                args.push("--model".into());
                args.push(model.to_string());
            }
            args.push("--".into());
            args.push(prompt.to_string());
            let mut display = args[..args.len() - 1].to_vec();
            display.push(PROMPT_DISPLAY.to_string());
            (
                "cursor-agent".to_string(),
                args,
                None,
                display,
            )
        }
        AgentKind::Qoder => {
            let mut args = vec![
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
            ];
            if let Some(model) = model {
                args.push("--model".into());
                args.push(model.to_string());
            }
            let display = args.clone();
            (
                "qoderclicn".to_string(),
                args,
                Some(prompt.to_string()),
                display,
            )
        }
        // `custom` has its own builder: it needs a shell, a prompt file and the
        // `SRS_AGENT_PROMPT_FILE` environment.
        AgentKind::Custom => return Err("agent=custom needs custom_invocation".into()),
    };
    // The program name is never caller text: it comes from the adapter table.
    // A prompt that travels on stdin is shown as a redirect, so the recorded
    // command line still says what the process read.
    let mut display = LocalInvocation::display_line(&program, &display_args);
    if stdin.is_some() && !display_args.iter().any(|arg| arg == PROMPT_DISPLAY) {
        display.push_str(&format!(" < {PROMPT_DISPLAY}"));
    }
    let invocation = LocalInvocation {
        program,
        args,
        raw_tail: None,
        stdin,
        env: Vec::new(),
        cwd: cwd.map(Path::to_path_buf),
        display,
    };
    check_argv_size(&invocation)?;
    Ok(invocation)
}

/// A caller-supplied command run through the shell it was written for.
///
/// The prompt is not in the command line at all: it goes through
/// `SRS_AGENT_PROMPT_FILE`, exactly like the remote `custom` adapter, and the
/// recorded command names that variable instead of the real temporary path.
pub(crate) fn custom_invocation(
    shell: RemoteShell,
    command: &str,
    prompt_file_display: &str,
    cwd: Option<&Path>,
) -> Result<LocalInvocation, String> {
    if command.trim().is_empty() {
        return Err("agent=custom requires customCommand: the command to run".into());
    }
    let (program, mut args) = shell_command(shell)?;
    let raw_tail = shell_command_text(shell, &mut args, command);
    let invocation = LocalInvocation {
        program,
        args,
        raw_tail,
        stdin: None,
        env: vec![(
            "SRS_AGENT_PROMPT_FILE".to_string(),
            native_path_text(prompt_file_display),
        )],
        cwd: cwd.map(Path::to_path_buf),
        // The command text stays as the user wrote it; only the prompt file
        // reference is spelled out so the approval and the record do not look
        // like they carry a path that does not exist yet.
        display: command.to_string(),
    };
    check_argv_size(&invocation)?;
    Ok(invocation)
}

/// A plain `task.run` command. It is one shell line because that is what
/// `--command` means on a saved host too, so it runs through a shell on this
/// machine as well.
pub(crate) fn shell_invocation(
    shell: RemoteShell,
    command: &str,
    cwd: Option<&Path>,
) -> Result<LocalInvocation, String> {
    if command.trim().is_empty() {
        return Err("Command must not be empty".into());
    }
    let (program, mut args) = shell_command(shell)?;
    let raw_tail = shell_command_text(shell, &mut args, command);
    Ok(LocalInvocation {
        program,
        args,
        raw_tail,
        stdin: None,
        env: Vec::new(),
        cwd: cwd.map(Path::to_path_buf),
        display: command.to_string(),
    })
}

/// Place one command line after [`shell_command`]'s leading arguments, and say
/// whether it goes on the command line verbatim.
///
/// `cmd.exe` ignores the `CreateProcess` argument rules: it re-parses its own
/// command line, so a command handed over as an ordinary argument keeps the
/// backslashes Rust put before its quotes (`type \"%VAR%\"`) and fails with
/// `ERROR_INVALID_NAME`. The `/D /S /C "<command>"` recipe — quotes around the
/// whole text, `/S` stripping exactly those two — is what cmd documents for
/// this. Every other shell takes the command as one argument.
fn shell_command_text(shell: RemoteShell, args: &mut Vec<String>, command: &str) -> Option<String> {
    if shell == RemoteShell::Cmd {
        Some(format!("\"{command}\""))
    } else {
        args.push(command.to_string());
        None
    }
}

/// The platform's own shell, used when a request names none.
pub(crate) fn default_shell() -> RemoteShell {
    if cfg!(windows) {
        RemoteShell::Cmd
    } else {
        RemoteShell::Posix
    }
}

/// Program and leading arguments that run one command line in `shell`.
///
/// A shell this machine cannot run is a `validation` error naming the ones it
/// can: a PowerShell script must never be handed to cmd.exe, and a POSIX
/// command line on a Windows install without a POSIX shell has nothing to run.
fn shell_command(shell: RemoteShell) -> Result<(String, Vec<String>), String> {
    match shell {
        RemoteShell::Posix => {
            if cfg!(windows) {
                let program = find_on_path("sh").or_else(|| find_on_path("bash")).ok_or_else(
                    || {
                        "This Windows machine has no POSIX shell (sh/bash) on PATH, so --shell posix cannot run here; use --shell powershell or --shell cmd".to_string()
                    },
                )?;
                Ok((program, vec!["-c".into()]))
            } else {
                Ok(("/bin/sh".to_string(), vec!["-c".into()]))
            }
        }
        RemoteShell::Cmd => {
            if !cfg!(windows) {
                return Err(
                    "--shell cmd runs cmd.exe, which exists on Windows only; use --shell posix on this machine"
                        .into(),
                );
            }
            let program = std::env::var_os("ComSpec")
                .map(|value| value.to_string_lossy().into_owned())
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "cmd.exe".to_string());
            // `/D` skips AutoRun, `/S` keeps the command text exactly as given
            // (the surrounding quotes are stripped, nothing else is rewritten),
            // `/C` runs it and exits.
            Ok((program, vec!["/D".into(), "/S".into(), "/C".into()]))
        }
        RemoteShell::PowerShell => {
            // `powershell_path` is Windows-only, so the two branches have to be
            // compiled out rather than selected at run time.
            #[cfg(windows)]
            {
                Ok((
                    crate::local_terminal::powershell_path()
                        .to_string_lossy()
                        .into_owned(),
                    vec![
                        "-NoLogo".into(),
                        "-NoProfile".into(),
                        "-NonInteractive".into(),
                        "-Command".into(),
                    ],
                ))
            }
            #[cfg(not(windows))]
            {
                let program = find_on_path("pwsh").ok_or_else(|| {
                    "--shell powershell needs PowerShell, which is not installed on this machine; use --shell posix"
                        .to_string()
                })?;
                Ok((
                    program,
                    vec![
                        "-NoLogo".into(),
                        "-NoProfile".into(),
                        "-NonInteractive".into(),
                        "-Command".into(),
                    ],
                ))
            }
        }
    }
}

/// Extensions tried when `PATHEXT` is missing from the environment.
#[cfg(windows)]
const DEFAULT_PATHEXT: [&str; 4] = [".COM", ".EXE", ".BAT", ".CMD"];
/// Bound on the batch file read while looking for a shim's entry script.
#[cfg(windows)]
const MAX_SHIM_BYTES: u64 = 64 * 1024;

/// Windows only: the file a built-in agent's program name stands for.
///
/// `CreateProcess` does not apply `PATHEXT`, so `Command::new("pi")` fails even
/// though `pi.cmd` is on `PATH`. The bare name is never tried: an npm global
/// install puts an extension-less POSIX launcher next to the `.cmd` shim, and
/// that launcher is not a Windows program. Extensions are tried in `PATHEXT`
/// order so a native build wins over a shim when both are installed.
#[cfg(windows)]
pub(crate) fn find_agent_program(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let mut extensions: Vec<String> = Vec::new();
    match std::env::var_os("PATHEXT") {
        Some(pathext) => {
            for extension in pathext.to_string_lossy().split(';') {
                let extension = extension.trim();
                if extension.is_empty() {
                    continue;
                }
                if extension.starts_with('.') {
                    extensions.push(extension.to_string());
                } else {
                    extensions.push(format!(".{extension}"));
                }
            }
        }
        None => extensions.extend(DEFAULT_PATHEXT.iter().map(|ext| ext.to_string())),
    }
    if extensions.is_empty() {
        extensions.extend(DEFAULT_PATHEXT.iter().map(|ext| ext.to_string()));
    }
    for directory in std::env::split_paths(&path) {
        for extension in &extensions {
            let candidate = directory.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Windows only: the node entry script an npm-style `.cmd`/`.bat` shim runs.
///
/// The shim template ends with a line that runs the script and forwards the
/// caller's arguments (`... "%dp0%\...\cli.js" %*`); the script is the last
/// quoted path before `%*`, with `%dp0%` standing for the shim's directory.
/// Pure file-system work, so it is unit-testable without a shell.
#[cfg(windows)]
fn npm_shim_script(shim: &Path) -> Option<PathBuf> {
    let metadata = std::fs::metadata(shim).ok()?;
    if metadata.len() > MAX_SHIM_BYTES {
        return None;
    }
    let bytes = std::fs::read(shim).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let directory = shim.parent()?.to_string_lossy().into_owned();
    for line in text.lines() {
        let Some(tail) = line.find("%*") else {
            continue;
        };
        let head = &line[..tail];
        // The path is the last quoted run before `%*`; a line that does not
        // quote one is not a shim invocation.
        let Some(end) = head.rfind('"') else {
            continue;
        };
        let Some(start) = head[..end].rfind('"') else {
            continue;
        };
        let expanded = replace_ascii_ci(&head[start + 1..end], "%dp0%", &directory);
        if !expanded.to_ascii_lowercase().ends_with(".js") {
            continue;
        }
        let script = PathBuf::from(expanded);
        if script.is_file() {
            return Some(script);
        }
    }
    None
}

/// Case-insensitive replacement of an ASCII marker, used for `%dp0%` without
/// assuming the shim's casing.
#[cfg(windows)]
fn replace_ascii_ci(text: &str, marker: &str, value: &str) -> String {
    let lowered = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut rest = 0;
    while let Some(found) = lowered[rest..].find(marker) {
        let start = rest + found;
        out.push_str(&text[rest..start]);
        out.push_str(value);
        rest = start + marker.len();
    }
    out.push_str(&text[rest..]);
    out
}

/// Windows only: the node runtime that runs a shim's script. npm puts one next
/// to the shim when the install bundled it; otherwise the machine's own node.
#[cfg(windows)]
fn shim_node(shim: &Path) -> Option<PathBuf> {
    if let Some(directory) = shim.parent() {
        let bundled = directory.join("node.exe");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    find_on_path("node").map(PathBuf::from)
}

/// Turn a built-in agent's canonical name into something Windows can start.
///
/// The adapter table names the CLI the way its remote template does (`pi`,
/// `codex`, `cursor-agent`), but `CreateProcess` never applies `PATHEXT`. A
/// native build (`.exe`/`.com`) is used by its absolute path; an npm `.cmd`/`.bat`
/// shim is started as `node <script> <args...>` instead, because going through
/// `cmd.exe /c` would re-parse the prompt (`%`, quotes) and corrupt it. The
/// recorded `display` is left alone, so a task still reads `pi -p ...`.
///
/// A name that resolves to nothing keeps its old behaviour: the spawn reports
/// `program not found`.
#[cfg_attr(not(windows), allow(unused_mut))]
pub(crate) fn resolve_agent_invocation(
    mut invocation: LocalInvocation,
) -> Result<LocalInvocation, String> {
    #[cfg(windows)]
    {
        let direct = Path::new(&invocation.program);
        let found = if direct.is_absolute() && direct.is_file() {
            Some(direct.to_path_buf())
        } else {
            find_agent_program(&invocation.program)
        };
        let Some(found) = found else {
            return Ok(invocation);
        };
        let extension = found
            .extension()
            .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if extension != "cmd" && extension != "bat" {
            invocation.program = found.to_string_lossy().into_owned();
            check_argv_size(&invocation)?;
            return Ok(invocation);
        }
        let name = invocation.program.clone();
        let unavailable = |reason: String| {
            format!(
                "Could not resolve the Windows command shim `{}` for `{name}`: {reason}; install a native build of `{name}`, or dispatch it through `agent custom`",
                found.display()
            )
        };
        let script = npm_shim_script(&found).ok_or_else(|| {
            unavailable("the batch file does not name a node entry script".to_string())
        })?;
        let node = shim_node(&found)
            .ok_or_else(|| unavailable("no node runtime was found for the shim".to_string()))?;
        let mut args = Vec::with_capacity(invocation.args.len() + 1);
        args.push(script.to_string_lossy().into_owned());
        args.extend(invocation.args.iter().cloned());
        invocation.program = node.to_string_lossy().into_owned();
        invocation.args = args;
    }
    check_argv_size(&invocation)?;
    Ok(invocation)
}

/// Spell a path the way a child program on this platform expects it.
///
/// The data directory can be given with forward slashes (`--data-dir C:/tmp/data`),
/// and `PathBuf::join` then keeps them, yielding `C:/tmp/data\agent\prompts\x.md`.
/// cmd.exe refuses a `type` argument that mixes the two separators, so the
/// value handed to a child is normalized here. Only the environment value is
/// rewritten; the path used to write and remove the file stays a `PathBuf`.
fn native_path_text(text: &str) -> String {
    #[cfg(windows)]
    {
        text.replace('/', "\\")
    }
    #[cfg(not(windows))]
    {
        text.to_string()
    }
}

pub(crate) fn find_on_path(name: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    let extensions: Vec<String> = if cfg!(windows) {
        let mut list = vec![String::new()];
        if let Some(pathext) = std::env::var_os("PATHEXT") {
            for extension in pathext.to_string_lossy().split(';') {
                let extension = extension.trim();
                if !extension.is_empty() {
                    list.push(extension.to_string());
                }
            }
        }
        list
    } else {
        vec![String::new()]
    };
    for directory in std::env::split_paths(&path) {
        for extension in &extensions {
            let candidate = directory.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// The directory that holds the local prompt files, `<data dir>/agent/prompts`.
///
/// Built from path components instead of one `agent/prompts` string so the path
/// handed to a child process uses the platform's own separator: the value lands
/// in `SRS_AGENT_PROMPT_FILE`, and `cmd.exe` refuses a `type` argument that
/// mixes `\` and `/`.
pub(crate) fn prompts_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(PROMPTS_ROOT).join(PROMPTS_DIR)
}

/// Write one prompt to a private file below [`prompts_dir`] and return its
/// absolute path. The caller removes it when the task is over.
pub(crate) fn create_prompt_file(data_dir: &Path, prompt: &str) -> Result<PathBuf, String> {
    let directory = prompts_dir(data_dir);
    create_private_dir(&directory)?;
    let name = format!(
        "prompt-{}-{}-{}.md",
        std::process::id(),
        NEXT_PROMPT.fetch_add(1, Ordering::Relaxed),
        super::tasks::now_millis()
    );
    let path = directory.join(name);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&path)
        .map_err(|error| format!("Could not create the local prompt file: {error}"))?;
    if let Err(error) = file.write_all(prompt.as_bytes()).and_then(|()| file.flush()) {
        // A half-written prompt would be handed to a CLI as if it were whole.
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(format!("Could not write the local prompt file: {error}"));
    }
    Ok(path)
}

/// Remove a prompt file, best effort. Called after the task and eagerly when a
/// failure between creation and execution would otherwise leave it behind.
pub(crate) fn remove_prompt_file(path: &Path) {
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!(
                "srs local agent: could not remove the prompt file {}: {error}",
                path.display()
            );
        }
    }
}

/// Remove a prompt file after the task stream has finished, off the request
/// path.
pub(crate) fn spawn_prompt_cleanup(path: PathBuf) {
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || remove_prompt_file(&path)).await;
    });
}

/// Remove prompt files an earlier bridge left behind.
///
/// A prompt file is removed when its task ends and by the caller's guard on
/// every early return, so one that survives belongs to a bridge that died
/// between writing the file and running (or cleaning up) the task. This runs
/// once at startup, while this process holds the data directory's instance
/// lock — no other bridge can be creating one — and only for files older than
/// `max_age`, so a prompt of a task that is still starting is never touched.
///
/// Best effort: an entry that cannot be read or removed is reported on stderr
/// and skipped, and a missing directory is nothing to do. Returns how many
/// files were removed.
pub(crate) fn sweep_stale_prompts(data_dir: &Path, max_age: Duration) -> usize {
    let directory = prompts_dir(data_dir);
    let entries = match std::fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return 0,
        Err(error) => {
            eprintln!(
                "srs local agent: could not read the prompt directory {}: {error}",
                directory.display()
            );
            return 0;
        }
    };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                eprintln!(
                    "srs local agent: could not read an entry of {}: {error}",
                    directory.display()
                );
                continue;
            }
        };
        let path = entry.path();
        // Plain files only: the sweep is for prompt files, never for a
        // directory (or a link) a user may have put there.
        match entry.file_type() {
            Ok(file_type) if file_type.is_file() => {}
            Ok(_) => continue,
            Err(error) => {
                eprintln!(
                    "srs local agent: could not inspect {}: {error}",
                    path.display()
                );
                continue;
            }
        }
        let modified = match entry.metadata().and_then(|metadata| metadata.modified()) {
            Ok(modified) => modified,
            Err(error) => {
                eprintln!(
                    "srs local agent: could not read the age of {}: {error}",
                    path.display()
                );
                continue;
            }
        };
        // A timestamp in the future (a clock that moved, a copied tree) is not
        // an old file, so it is left alone instead of being read as ancient.
        let age = match now.duration_since(modified) {
            Ok(age) => age,
            Err(_) => continue,
        };
        if age < max_age {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => eprintln!(
                "srs local agent: could not remove the stale prompt file {}: {error}",
                path.display()
            ),
        }
    }
    if removed > 0 {
        eprintln!(
            "srs local agent: removed {removed} stale prompt file(s) from {}",
            directory.display()
        );
    }
    removed
}

/// One chunk of child output.
struct Chunk {
    data: Vec<u8>,
    is_stderr: bool,
}

/// Pump one pipe of the child into [`Chunk`]s on its own thread.
///
/// A dedicated thread per pipe keeps a full pipe from blocking the runtime, and
/// the byte budget is enforced by the consumer, so the reader keeps draining
/// even after the budget was reached.
fn spawn_reader<R: std::io::Read + Send + 'static>(
    mut pipe: R,
    is_stderr: bool,
    sender: tokio::sync::mpsc::UnboundedSender<Chunk>,
    readers: Arc<AtomicUsize>,
) {
    readers.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8 * 1024];
        loop {
            match pipe.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                // Keep draining after the budget was reached: stopping the read
                // would leave a chatty child blocked on a full pipe.
                Ok(read) => {
                    if sender
                        .send(Chunk {
                            data: buffer[..read].to_vec(),
                            is_stderr,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
        readers.fetch_sub(1, Ordering::SeqCst);
    });
}

/// Start one local process and stream it.
///
/// The contract, the deadline handling, the output budget and the result shape
/// are the ones [`commands::exec_streaming`] provides for a remote command, so a
/// local task's record ends with the same statuses a remote one does. Only the
/// transport differs: a child process on this machine instead of an SSH channel.
pub(crate) async fn exec_local<S, C>(
    invocation: LocalInvocation,
    timeout: Option<Duration>,
    max_output_bytes: Option<u64>,
    cancel: C,
    mut sink: S,
) -> Result<commands::ExecStreamResult, String>
where
    S: FnMut(&[u8], bool),
    C: std::future::Future<Output = ()>,
{
    let mut command = Command::new(&invocation.program);
    command
        .args(&invocation.args)
        .stdin(if invocation.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // A shell that re-parses its own command line needs the text untouched; see
    // [`shell_command_text`]. Elsewhere the tail cannot occur, and passing it
    // through the normal argument quoting would be the safe reading anyway.
    if let Some(tail) = invocation.raw_tail.as_deref() {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.raw_arg(tail);
        }
        #[cfg(not(windows))]
        {
            command.arg(tail);
        }
    }
    for (key, value) in &invocation.env {
        command.env(key, value);
    }
    if let Some(cwd) = invocation.cwd.as_deref() {
        command.current_dir(cwd);
    }
    // The release build has no console window, but a child would still get one
    // on Windows unless it is asked not to.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    // The child leads its own process group, so stopping it can stop the whole
    // tree a wrapper script started instead of only the shell.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start `{}`: {error}", invocation.program))?;

    // The prompt goes to stdin from a thread: a large prompt can fill the pipe
    // while the CLI is still starting, and a blocked write on the async thread
    // would stall the whole task.
    if let Some(prompt) = invocation.stdin.clone() {
        if let Some(mut stdin) = child.stdin.take() {
            std::thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
                let _ = stdin.flush();
            });
        }
    }

    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel::<Chunk>();
    let readers = Arc::new(AtomicUsize::new(0));
    if let Some(pipe) = child.stdout.take() {
        spawn_reader(pipe, false, sender.clone(), Arc::clone(&readers));
    }
    if let Some(pipe) = child.stderr.take() {
        spawn_reader(pipe, true, sender.clone(), Arc::clone(&readers));
    }
    // The only sender that survives is the one held by the reader threads; when
    // both are done the channel closes.
    drop(sender);

    let deadline = timeout.map(|limit| tokio::time::Instant::now() + limit);
    let budget = max_output_bytes.unwrap_or(u64::MAX);
    let mut output_bytes = 0_u64;
    let mut cancelled = false;
    let mut timed_out = false;
    let mut limit_exceeded = false;
    let mut exit: Option<std::process::ExitStatus> = None;
    let mut channel_closed = false;
    tokio::pin!(cancel);
    let mut ticker = tokio::time::interval(POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let drained = channel_closed || (exit.is_some() && receiver.is_empty());
        if exit.is_some() && drained {
            break;
        }
        tokio::select! {
            biased;
            _ = &mut cancel => {
                cancelled = true;
                break;
            }
            chunk = receiver.recv(), if !channel_closed => {
                match chunk {
                    Some(chunk) => {
                        output_bytes = output_bytes.saturating_add(chunk.data.len() as u64);
                        if output_bytes > budget {
                            limit_exceeded = true;
                            break;
                        }
                        sink(&chunk.data, chunk.is_stderr);
                    }
                    None => channel_closed = true,
                }
            }
            _ = ticker.tick() => {
                if exit.is_none() {
                    match child.try_wait() {
                        Ok(Some(status)) => exit = Some(status),
                        Ok(None) => {
                            if let Some(deadline) = deadline {
                                if tokio::time::Instant::now() >= deadline {
                                    timed_out = true;
                                    break;
                                }
                            }
                        }
                        // The status cannot be collected; treat the child as
                        // gone rather than polling forever.
                        Err(_) => break,
                    }
                }
            }
        }
    }

    let stopped = cancelled || timed_out || limit_exceeded || exit.is_none();
    if stopped {
        stop_tree(&mut child);
    }
    // Keep whatever the pipes already hold. Bounded, because a grandchild can
    // keep a pipe open after its parent was killed.
    let drain_deadline = tokio::time::Instant::now() + DRAIN_TIMEOUT;
    loop {
        if channel_closed {
            break;
        }
        match receiver.try_recv() {
            Ok(chunk) => {
                if !limit_exceeded {
                    output_bytes = output_bytes.saturating_add(chunk.data.len() as u64);
                    if output_bytes > budget {
                        limit_exceeded = true;
                    } else {
                        sink(&chunk.data, chunk.is_stderr);
                    }
                }
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Empty) => {
                if readers.load(Ordering::SeqCst) == 0 && receiver.is_empty() {
                    break;
                }
                if tokio::time::Instant::now() >= drain_deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => break,
        }
    }
    let status = match exit {
        Some(status) => Some(status),
        None => wait_briefly(&mut child),
    };
    let (code, signal) = match status {
        Some(status) => exit_parts(&status),
        None => (None, None),
    };
    Ok(commands::ExecStreamResult {
        code,
        signal,
        timed_out,
        cancelled,
        limit_exceeded,
        output_bytes,
    })
}

/// Collect the exit status of a child that was just stopped, without a chance
/// to block the task for good.
fn wait_briefly(child: &mut std::process::Child) -> Option<std::process::ExitStatus> {
    let deadline = std::time::Instant::now() + DRAIN_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => return None,
        }
    }
}

fn exit_parts(status: &std::process::ExitStatus) -> (Option<u32>, Option<String>) {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return (None, Some(format!("signal {signal}")));
        }
    }
    (status.code().map(|code| code as u32), None)
}

/// Stop a local process tree, best effort.
///
/// On Windows `taskkill /T /F` walks the tree; on Unix the child leads its own
/// process group, so a group kill reaches a wrapper script's children too. A
/// group that is already gone answers ESRCH, which is not an error worth
/// reporting.
pub(crate) fn stop_tree(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let killed = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !killed {
            let _ = child.kill();
        }
    }
    #[cfg(unix)]
    {
        // SAFETY: `kill` is passed a process group id this child was started as
        // the leader of, and a signal number from libc.
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
        let _ = child.kill();
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        let _ = child.kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_synthetic_id_is_local() {
        assert!(is_local_host("local"));
        assert!(is_local_host("  local  "));
        // A saved host whose *name* reads "Local", or an id that merely starts
        // with it, keeps going to its own profile.
        assert!(!is_local_host("Local"));
        assert!(!is_local_host("local-2"));
        assert!(!is_local_host("conn-local"));
        assert!(!is_local_host(""));
        assert!(!is_local_host("localhost"));
    }

    #[test]
    fn the_summary_has_the_shared_shape_and_no_credentials() {
        let summary = host_summary("本机");
        assert_eq!(summary.id, "local");
        assert_eq!(summary.name, "本机");
        assert_eq!(summary.host, "local");
        assert_eq!(summary.auth_type, "local");
        assert!(!summary.has_password);
        assert!(!summary.has_private_key);
        assert_eq!(summary.jump_hops, 0);
        let text = serde_json::to_string(&summary).expect("summary must encode");
        assert!(!text.contains("password"), "{text}");
        assert!(!text.contains("privateKey"), "{text}");
    }

    #[test]
    fn a_relative_or_missing_cwd_is_refused() {
        assert!(resolve_cwd(Some("relative/dir")).is_err());
        let missing = std::env::temp_dir()
            .join(format!("srs-local-missing-{}-{}", std::process::id(), super::super::tasks::now_millis()));
        assert!(resolve_cwd(Some(&missing.to_string_lossy())).is_err());
        // An existing absolute directory is accepted unchanged.
        let existing = std::env::temp_dir();
        assert_eq!(
            resolve_cwd(Some(&existing.to_string_lossy())).expect("an existing directory"),
            existing.to_string_lossy()
        );
    }

    #[test]
    fn the_default_cwd_is_the_shared_session_directory() {
        let directory = resolve_cwd(None).expect("the session directory must be usable");
        let path = Path::new(&directory);
        assert!(path.is_absolute(), "{directory}");
        assert!(path.ends_with(Path::new(".srs").join("sessions")), "{directory}");
        assert!(path.is_dir(), "{directory}");
    }

    #[test]
    fn the_prompt_directory_is_built_from_components() {
        let directory = prompts_dir(Path::new("data"));
        assert_eq!(directory, Path::new("data").join("agent").join("prompts"));
        // The value reaches a child as `SRS_AGENT_PROMPT_FILE`, and cmd.exe
        // refuses a `type` argument that mixes `\` and `/`.
        #[cfg(windows)]
        assert!(
            !directory.to_string_lossy().contains('/'),
            "{}",
            directory.display()
        );
    }

    #[test]
    fn a_prompt_file_is_private_and_removed() {
        let dir = std::env::temp_dir().join(format!(
            "srs-local-prompt-{}-{}",
            std::process::id(),
            super::super::tasks::now_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("test dir");
        let path = create_prompt_file(&dir, "hello").expect("prompt file");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "hello");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "the prompt file must be owner-only");
        }
        remove_prompt_file(&path);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_argv_of_the_preview_invocation_never_names_a_prompt_file() {
        // What the gates, the approval and the record see before the file
        // exists: the caller's command text, with the path placeholder only in
        // the child's environment.
        let invocation =
            custom_invocation(default_shell(), "my-agent --print", PROMPT_FILE_DISPLAY, None)
                .expect("custom invocation");
        assert_eq!(invocation.display, "my-agent --print");
        assert!(!invocation.display.contains('<'), "{}", invocation.display);
        assert!(invocation
            .env
            .iter()
            .any(|(key, value)| key == "SRS_AGENT_PROMPT_FILE" && value == PROMPT_FILE_DISPLAY));
    }

    #[test]
    fn the_stale_prompt_sweep_removes_only_old_regular_files() {
        let dir = std::env::temp_dir().join(format!(
            "srs-local-sweep-{}-{}",
            std::process::id(),
            super::super::tasks::now_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let prompts = prompts_dir(&dir);
        std::fs::create_dir_all(&prompts).expect("prompt directory");
        let old = create_prompt_file(&dir, "old prompt").expect("old prompt file");
        let fresh = create_prompt_file(&dir, "fresh prompt").expect("fresh prompt file");
        // A directory below the prompt root is never removed, however old.
        let nested = prompts.join("keep-me");
        std::fs::create_dir_all(&nested).expect("nested directory");

        let two_days = Duration::from_secs(2 * 24 * 60 * 60);
        let expired = std::time::SystemTime::now() - two_days;
        std::fs::File::options()
            .write(true)
            .open(&old)
            .expect("reopen the old prompt")
            .set_modified(expired)
            .expect("age the old prompt");

        // A missing directory is nothing to do, not an error.
        let missing = dir.join("no-such-data-dir");
        assert_eq!(sweep_stale_prompts(&missing, PROMPT_MAX_AGE), 0);

        assert_eq!(sweep_stale_prompts(&dir, PROMPT_MAX_AGE), 1);
        assert!(!old.exists(), "the expired prompt file must be removed");
        assert!(fresh.exists(), "a prompt file inside the age limit stays");
        assert!(nested.is_dir(), "the sweep only removes plain files");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_builtin_argv_matches_the_remote_template() {
        let invocation =
            agent_invocation(AgentKind::Codex, "do it", None, Sandbox::WorkspaceWrite, None)
                .expect("codex invocation");
        assert_eq!(invocation.program, "codex");
        assert_eq!(
            invocation.args,
            vec![
                "exec",
                "--json",
                "--sandbox",
                "workspace-write",
                "--skip-git-repo-check"
            ]
        );
        // codex reads the prompt from stdin.
        assert_eq!(invocation.stdin.as_deref(), Some("do it"));
        assert!(!invocation.display.contains("do it"), "{}", invocation.display);

        let invocation =
            agent_invocation(AgentKind::Pi, "do it", Some("gpt-5"), Sandbox::ReadOnly, None)
                .expect("pi invocation");
        assert_eq!(invocation.program, "pi");
        assert_eq!(
            invocation.args,
            vec!["-p", "--mode", "json", "--model", "gpt-5", "--", "do it"]
        );
        // pi takes the prompt as the last positional argument and must not wait
        // on an open stdin.
        assert!(invocation.stdin.is_none());
        assert!(!invocation.display.contains("do it"), "{}", invocation.display);

        let invocation = agent_invocation(AgentKind::Claude, "do it", None, Sandbox::ReadOnly, None)
            .expect("claude invocation");
        assert_eq!(invocation.stdin.as_deref(), Some("do it"));
        assert!(invocation.args.contains(&"--verbose".to_string()));

        let invocation = agent_invocation(AgentKind::Cursor, "do it", None, Sandbox::ReadOnly, None)
            .expect("cursor invocation");
        assert_eq!(invocation.program, "cursor-agent");
        assert_eq!(invocation.args.last().map(String::as_str), Some("do it"));
        assert!(invocation.stdin.is_none());

        let invocation = agent_invocation(AgentKind::Qoder, "do it", None, Sandbox::ReadOnly, None)
            .expect("qoder invocation");
        assert_eq!(invocation.program, "qoderclicn");
        assert_eq!(invocation.stdin.as_deref(), Some("do it"));
    }

    #[cfg(windows)]
    #[test]
    fn an_npm_shim_names_its_node_entry_script() {
        let dir = std::env::temp_dir().join(format!(
            "srs-local-shim-{}-{}",
            std::process::id(),
            super::super::tasks::now_millis()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let script = dir.join("node_modules").join("pkg").join("cli.js");
        std::fs::create_dir_all(script.parent().unwrap()).expect("shim tree");
        std::fs::write(&script, "console.log(1)\n").expect("entry script");
        let shim = dir.join("pi.cmd");
        std::fs::write(
            &shim,
            "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\n\
             SETLOCAL\r\nCALL :find_dp0\r\n\
             endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \
             \"%dp0%\\node_modules\\pkg\\cli.js\" %*\r\n",
        )
        .expect("npm shim");
        assert_eq!(npm_shim_script(&shim), Some(script.clone()));

        // A batch file that forwards no arguments is not the template.
        let other = dir.join("other.cmd");
        std::fs::write(&other, "@ECHO off\r\n\"%dp0%\\node_modules\\pkg\\cli.js\"\r\n")
            .expect("other batch file");
        assert_eq!(npm_shim_script(&other), None);

        // A shim whose entry script is gone resolves to nothing.
        std::fs::remove_file(&script).expect("remove entry script");
        assert_eq!(npm_shim_script(&shim), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_program_this_machine_does_not_have_keeps_its_name() {
        // No test touches PATH (it is process-global and other tests run in
        // parallel): a name nothing provides is left alone, not an error, so the
        // spawn still reports `program not found` as before.
        let invocation =
            agent_invocation(AgentKind::Pi, "do it", None, Sandbox::ReadOnly, None)
                .expect("pi invocation");
        let name = "srs-no-such-agent-binary-2b1f";
        let invocation = LocalInvocation {
            program: name.to_string(),
            display: name.to_string(),
            ..invocation
        };
        let resolved = resolve_agent_invocation(invocation).expect("an unknown name is not an error");
        assert_eq!(resolved.program, name);
        assert_eq!(resolved.args.last().map(String::as_str), Some("do it"));
    }

    #[test]
    fn an_absolute_program_is_started_as_given() {
        // A native program keeps its path and its argv; the platform's own shell
        // is an executable that exists on both platforms.
        let program = if cfg!(windows) {
            std::env::var("ComSpec").expect("ComSpec must be set on Windows")
        } else {
            "/bin/sh".to_string()
        };
        let invocation = LocalInvocation {
            program: program.clone(),
            args: vec!["-c".into(), "echo hi".into()],
            raw_tail: None,
            stdin: None,
            env: Vec::new(),
            cwd: None,
            display: "echo hi".into(),
        };
        let resolved = resolve_agent_invocation(invocation).expect("a native program resolves");
        assert_eq!(resolved.program, program);
        assert_eq!(resolved.args, vec!["-c", "echo hi"]);
        assert_eq!(resolved.display, "echo hi");
    }

    #[test]
    fn a_prompt_file_path_reaches_a_child_with_native_separators() {
        #[cfg(windows)]
        {
            assert_eq!(native_path_text("C:/a b/p.md"), "C:\\a b\\p.md");
            assert_eq!(native_path_text("C:\\a b\\p.md"), "C:\\a b\\p.md");
        }
        #[cfg(not(windows))]
        {
            assert_eq!(native_path_text("C:/a b/p.md"), "C:/a b/p.md");
        }
    }

    #[test]
    fn a_custom_command_carries_the_prompt_through_the_environment() {
        let invocation = custom_invocation(
            default_shell(),
            "echo custom",
            "/tmp/prompt.md",
            None,
        )
        .expect("custom invocation");
        assert!(invocation
            .env
            .iter()
            .any(|(key, value)| key == "SRS_AGENT_PROMPT_FILE"
                && *value == native_path_text("/tmp/prompt.md")));
        // cmd.exe needs the text as a raw command line; every other shell takes
        // it as one argument. Either way the command is not part of the argv.
        if default_shell() == RemoteShell::Cmd {
            assert_eq!(invocation.raw_tail.as_deref(), Some("\"echo custom\""));
            assert_eq!(invocation.args, vec!["/D", "/S", "/C"]);
        } else {
            assert_eq!(invocation.args.last().map(String::as_str), Some("echo custom"));
            assert!(invocation.raw_tail.is_none());
        }
        assert_eq!(invocation.display, "echo custom");
        assert!(custom_invocation(default_shell(), "   ", "x", None).is_err());
    }

    #[test]
    fn a_cmd_command_line_travels_verbatim() {
        // The documented cmd recipe: the whole text in quotes, `/S` stripping
        // exactly those, so an inner quote still reaches the command.
        let mut args = vec!["/D".to_string(), "/S".to_string(), "/C".to_string()];
        let tail = shell_command_text(RemoteShell::Cmd, &mut args, "type \"%SRS_AGENT_PROMPT_FILE%\"");
        assert_eq!(args, vec!["/D", "/S", "/C"]);
        assert_eq!(tail.as_deref(), Some("\"type \"%SRS_AGENT_PROMPT_FILE%\"\""));

        let mut args = vec!["-c".to_string()];
        let tail = shell_command_text(RemoteShell::Posix, &mut args, "echo hi");
        assert_eq!(args, vec!["-c", "echo hi"]);
        assert!(tail.is_none());
    }

    #[test]
    fn a_shell_this_machine_cannot_run_is_refused_before_starting() {
        // The other platform's shell is a validation error naming the ones that
        // exist here, never a command line handed to the wrong interpreter.
        if cfg!(windows) {
            let error = shell_command(RemoteShell::Cmd).err();
            assert!(error.is_none(), "cmd must exist on Windows");
        } else {
            let error = shell_command(RemoteShell::Cmd).expect_err("cmd is Windows-only");
            assert!(error.contains("Windows"), "{error}");
        }
    }
}
