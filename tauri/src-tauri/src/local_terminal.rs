//! Local (non-SSH) PTY terminals.
//!
//! This is deliberately separate from [`crate::terminal`]: the SSH session
//! state machine, disconnect/reconnect and per-connection limits must never be
//! able to terminate a local shell, and vice versa. The renderer receives raw
//! bytes and lifecycle events through the same channel shapes as SSH terminals,
//! so the future local view can reuse the terminal UI contract.
//!
//! Security boundary: the renderer only supplies dimensions and channels. The
//! program, working directory and environment are chosen here (PowerShell on
//! Windows, `$SHELL` on Unix). The directory holding the bundled `srs` sidecar
//! is prepended to the shell's PATH when the installed app really has it, so a
//! local terminal agent can call `srs` without an absolute path.
//!
//! Registry invariants mirror the SSH registry:
//! * an `Opening` entry exists before the PTY is spawned, so `close` /
//!   `close_all` / app exit can cancel a terminal that has no renderer id yet;
//! * the entry is re-validated after spawning before it becomes `Ready`;
//! * every end path removes its own entry and emits at most one `closed`.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex as StdMutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use portable_pty::{
    native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize,
};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::Mutex;

use crate::commands::AppState;
use crate::terminal::{
    clamp_dimension, TerminalEvent, TerminalOpenResult, TerminalSize, TERMINAL_ERROR_CODE,
};

/// Renderer-facing prefix. The local registry is independent of SSH ids, but
/// the prefix makes the origin obvious in logs and tests.
pub const LOCAL_TERMINAL_PREFIX: &str = "local-";
/// Global ceiling for local shells (not per connection: local has none).
pub const MAX_LOCAL_TERMINALS: usize = 8;
/// A close must never hang on a reader that ignores EOF/kill. After this the
/// thread is detached; the process (or the OS) reclaims it.
const READER_STOP_TIMEOUT: Duration = Duration::from_secs(2);

static NEXT_LOCAL_ID: AtomicU64 = AtomicU64::new(1);

/// One live local PTY. `master` stays in the registry for resizing/closing;
/// the reader thread owns the read half and the child.
pub struct LocalTerminalHandle {
    pub id: String,
    pub on_data: Channel<InvokeResponseBody>,
    pub control: Channel<TerminalEvent>,
    pub closed_sent: Arc<AtomicBool>,
    // `take()` closes the writer, which sends EOF to the shell.
    pub writer: StdMutex<Option<Box<dyn Write + Send>>>,
    // Dropping the master closes the ConPTY / PTY pair.
    pub master: StdMutex<Option<Box<dyn MasterPty + Send>>>,
    // Cloned so close can terminate a reader blocked on `read`.
    pub killer: StdMutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    pub reader: StdMutex<Option<JoinHandle<()>>>,
    // Reader completion signal. A close waits on this with a deadline instead
    // of joining the thread unboundedly (a stuck read must not hang shutdown).
    pub done: Arc<(StdMutex<bool>, Condvar)>,
    // Serializes `local_terminal_write` calls so keystrokes cannot reorder.
    pub write_lock: Mutex<()>,
}

pub enum LocalTerminalEntry {
    Opening {
        cancel: Arc<AtomicBool>,
    },
    Ready {
        handle: Arc<LocalTerminalHandle>,
    },
}

fn terminal_error(message: impl Into<String>) -> String {
    format!("{TERMINAL_ERROR_CODE}: {}", message.into())
}

fn not_found_error(message: impl Into<String>) -> String {
    format!("not_found: {}", message.into())
}

fn validation_error(message: impl Into<String>) -> String {
    format!("validation: {}", message.into())
}

fn next_terminal_id() -> String {
    format!(
        "{LOCAL_TERMINAL_PREFIX}{}",
        NEXT_LOCAL_ID.fetch_add(1, Ordering::Relaxed)
    )
}

fn pty_size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        rows: rows as u16,
        cols: cols as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Resolve PowerShell from %SystemRoot% first so a planted `powershell.exe`
/// next to the app (or on PATH) cannot hijack the local shell. Shared with the
/// local runtime probe so both spawn the same binary.
#[cfg(windows)]
pub(crate) fn powershell_path() -> std::ffi::OsString {
    use std::path::PathBuf;
    if let Some(root) = std::env::var_os("SystemRoot") {
        let candidate = PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if candidate.is_file() {
            return candidate.into_os_string();
        }
    }
    std::ffi::OsString::from("powershell.exe")
}

/// File name of the bundled `srs` sidecar for this platform.
fn sidecar_name() -> &'static str {
    if cfg!(windows) {
        "srs.exe"
    } else {
        "srs"
    }
}

/// The directory to expose on PATH, and only when `srs` really sits next to
/// this executable. Windows NSIS, the macOS `.app` and the Linux AppImage/deb
/// all install the sidecar in the executable's own directory; anything else
/// (a dev build, `tauri dev`, an unpacked layout without the sidecar) means no
/// PATH change at all.
fn sidecar_dir_from(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    dir.join(sidecar_name())
        .is_file()
        .then(|| dir.to_path_buf())
}

fn sidecar_dir() -> Option<PathBuf> {
    sidecar_dir_from(&std::env::current_exe().ok()?)
}

/// Prepend `dir` to a PATH value without rewriting the rest of it: the user's
/// entries stay in order and an empty value simply becomes `dir`.
fn path_with_sidecar(original: Option<OsString>, dir: &Path) -> OsString {
    let mut value = dir.as_os_str().to_os_string();
    if let Some(original) = original.filter(|value| !value.is_empty()) {
        value.push(if cfg!(windows) { ";" } else { ":" });
        value.push(original);
    }
    value
}

/// Let the local shell resolve `srs` as a bare command. Never overwrites the
/// user's PATH and never injects a directory that does not hold the sidecar.
fn expose_sidecar_on_path(command: &mut CommandBuilder) {
    if let Some(dir) = sidecar_dir() {
        command.env("PATH", path_with_sidecar(std::env::var_os("PATH"), &dir));
    }
}

/// portable-pty panics in its lazy loader when kernel32 lacks the ConPTY
/// exports. Probe first so an unsupported Windows gets a normal command error.
#[cfg(windows)]
fn conpty_available() -> bool {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
    unsafe {
        let module = GetModuleHandleA(b"kernel32.dll\0".as_ptr());
        if module.is_null() {
            return false;
        }
        GetProcAddress(module, b"CreatePseudoConsole\0".as_ptr()).is_some()
    }
}

/// Fixed PowerShell prompt hook: emits OSC 7 for the FileSystem provider and
/// then defers to the prompt the profile installed (oh-my-posh/Starship),
/// falling back to a plain prompt on any error. The renderer never controls
/// this script.
#[cfg(windows)]
const POWERSHELL_PROMPT_HOOK: &str = r#"
foreach ($__srs_profile in @($PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost)) {
    try { if (Test-Path -LiteralPath $__srs_profile) { . $__srs_profile } } catch { }
}
Remove-Variable __srs_profile -ErrorAction SilentlyContinue
$global:__SRS_OriginalPrompt = $function:prompt
function global:prompt {
    $osc = ''
    try {
        if ($PWD.Provider.Name -eq 'FileSystem') {
            $path = if ($PWD.ProviderPath) { $PWD.ProviderPath } else { $PWD.Path }
            $normalized = $path -replace '\\','/'
            if ($normalized -notmatch '^/') { $normalized = '/' + $normalized }
            $encoded = [uri]::EscapeDataString($normalized)
            $encoded = $encoded -replace '%2F','/'
            $encoded = $encoded -replace '^/([A-Za-z])%3A','/$1:'
            $hostName = if ($env:COMPUTERNAME) { [uri]::EscapeDataString($env:COMPUTERNAME) } else { 'localhost' }
            $osc = [char]27 + ']7;file://' + $hostName + $encoded + [char]7
        }
    } catch { $osc = '' }
    $base = 'PS ' + $PWD.Path + '> '
    try {
        if ($global:__SRS_OriginalPrompt) {
            $value = & $global:__SRS_OriginalPrompt
            if ($null -ne $value) {
                $base = if ($value -is [array]) { $value -join '' } else { [string]$value }
            }
        }
    } catch { }
    return $osc + $base
}
"#;

#[cfg(windows)]
fn encode_powershell(script: &str) -> String {
    use base64::Engine;
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Shell selection is local policy, never renderer input. The returned name is
/// derived from the same builder that spawns the shell so follow never trusts
/// an unrelated environment value.
#[cfg(windows)]
fn shell_command() -> (CommandBuilder, String) {
    let mut command = CommandBuilder::new(powershell_path());
    command.arg("-NoLogo");
    // Load profiles explicitly (below) before installing the hook so a custom
    // prompt (oh-my-posh/Starship) is captured; -NoExit keeps the interactive
    // shell alive after the encoded setup.
    command.arg("-NoProfile");
    command.arg("-NoExit");
    command.arg("-EncodedCommand");
    command.arg(encode_powershell(POWERSHELL_PROMPT_HOOK));
    if let Some(home) = std::env::var_os("USERPROFILE") {
        command.cwd(home);
    }
    expose_sidecar_on_path(&mut command);
    (command, "powershell".to_string())
}

/// BASENAME of a shell path, lowercased and without a login-shell leading dash.
#[cfg(any(unix, test))]
fn shell_name_from(value: Option<&std::ffi::OsStr>) -> String {
    value
        .and_then(|value| std::path::Path::new(value).file_name())
        .map(|name| {
            name.to_string_lossy()
                .trim_start_matches('-')
                .to_ascii_lowercase()
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "sh".to_string())
}

#[cfg(unix)]
fn shell_command() -> (CommandBuilder, String) {
    let mut command = CommandBuilder::new_default_prog();
    // `get_shell` applies portable-pty's own selection (executable $SHELL,
    // otherwise the passwd entry), exactly like `spawn_command` does.
    let shell = command.get_shell();
    let name = shell_name_from(Some(std::ffi::OsStr::new(&shell)));
    if let Some(home) = std::env::var_os("HOME") {
        command.cwd(home);
    }
    command.env("TERM", "xterm-256color");
    // Only PATH is touched, so the shell resolved above (and reported to follow)
    // is unaffected.
    expose_sidecar_on_path(&mut command);
    (command, name)
}

fn send_closed(handle: &LocalTerminalHandle, reason: &str, message: &str) {
    if handle.closed_sent.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = handle.control.send(TerminalEvent::Closed {
        terminal_id: handle.id.clone(),
        reason: reason.to_string(),
        message: message.to_string(),
    });
}

fn ready_handle(
    entries: &HashMap<String, LocalTerminalEntry>,
    terminal_id: &str,
) -> Option<Arc<LocalTerminalHandle>> {
    match entries.get(terminal_id) {
        Some(LocalTerminalEntry::Ready { handle }) => Some(Arc::clone(handle)),
        _ => None,
    }
}

fn registry(state: &AppState) -> std::sync::MutexGuard<'_, HashMap<String, LocalTerminalEntry>> {
    state
        .local_terminals
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn discard_opening(state: &AppState, terminal_id: &str, cancel: &Arc<AtomicBool>) {
    let mut entries = registry(state);
    let owned = matches!(
        entries.get(terminal_id),
        Some(LocalTerminalEntry::Opening { cancel: existing })
            if Arc::ptr_eq(existing, cancel)
    );
    if owned {
        entries.remove(terminal_id);
    }
}

/// RAII cleanup for an Opening slot: any early return or panic after the
/// reservation removes it, so eight failed opens cannot exhaust the registry.
struct OpeningGuard<'a> {
    state: &'a AppState,
    terminal_id: String,
    cancel: Arc<AtomicBool>,
    armed: bool,
}

impl Drop for OpeningGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            discard_opening(self.state, &self.terminal_id, &self.cancel);
        }
    }
}

/// Marks the reader as finished even when it unwinds; close waits on this
/// signal with a deadline instead of joining the thread.
struct ReaderDone(Arc<(StdMutex<bool>, Condvar)>);

impl Drop for ReaderDone {
    fn drop(&mut self) {
        let (lock, ready) = &*self.0;
        if let Ok(mut done) = lock.lock() {
            *done = true;
        }
        ready.notify_all();
    }
}

fn wait_reader(handle: &LocalTerminalHandle, timeout: Duration) -> bool {
    let (lock, ready) = &*handle.done;
    let mut done = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let deadline = Instant::now() + timeout;
    // `wait_timeout` may wake spuriously; keep waiting until the reader
    // signals completion or the deadline actually passes.
    while !*done {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let (guard, result) = ready
            .wait_timeout(done, deadline - now)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        done = guard;
        if result.timed_out() {
            break;
        }
    }
    *done
}

#[cfg(test)]
thread_local! {
    static FORCE_PTY_ERROR: std::cell::Cell<bool> = std::cell::Cell::new(false);
}

struct LocalPty {
    master: Box<dyn MasterPty + Send>,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    shell: String,
}

fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        return (*text).to_string();
    }
    if let Some(text) = payload.downcast_ref::<String>() {
        return text.clone();
    }
    "unknown panic".to_string()
}

/// Portable-pty setup, kept in one function so a loader panic can be caught
/// and the Opening reservation still released.
fn create_local_pty(cols: u32, rows: u32) -> Result<LocalPty, String> {
    #[cfg(test)]
    if FORCE_PTY_ERROR.with(|flag| flag.get()) {
        return Err(terminal_error("forced PTY failure for tests"));
    }
    #[cfg(windows)]
    if !conpty_available() {
        return Err(terminal_error("ConPTY requires Windows 10 1809+"));
    }
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(pty_size(cols, rows))
        .map_err(|error| terminal_error(format!("Could not open a local PTY: {error}")))?;
    let (command, shell) = shell_command();
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| terminal_error(format!("Could not start the local shell: {error}")))?;
    // The slave must be dropped after spawn or the PTY never reports EOF.
    drop(pair.slave);
    let master = pair.master;
    let reader = match master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            return Err(terminal_error(format!(
                "Could not read from the local PTY: {error}"
            )));
        }
    };
    let writer = match master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            return Err(terminal_error(format!(
                "Could not write to the local PTY: {error}"
            )));
        }
    };
    Ok(LocalPty {
        master,
        reader,
        writer,
        child,
        shell,
    })
}

/// Reader thread: forward PTY bytes to the renderer until EOF/error.
///
/// Exit detection deliberately lives in [`local_waiter`]: ConPTY can keep the
/// read end open after the shell exits, so waiting for EOF before `child.wait`
/// would never publish the exit. The reader only forwards data and signals
/// completion; the waiter owns Exit/Closed and the registry removal.
fn local_reader(handle: Arc<LocalTerminalHandle>, mut reader: Box<dyn Read + Send>) {
    // Signals completion on every exit path, including unwinding.
    let _done = ReaderDone(Arc::clone(&handle.done));
    let mut buffer = [0u8; 8192];
    let mut renderer_gone = false;

    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                // Follow-up (not in MVP): batch/coalesce output like the SSH
                // pump if a fast local build log makes IPC crossings hot.
                if handle
                    .on_data
                    .send(InvokeResponseBody::Raw(buffer[..count].to_vec()))
                    .is_err()
                {
                    renderer_gone = true;
                    break;
                }
            }
            // ConPTY reports an error instead of EOF when the master closes.
            Err(_) => break,
        }
    }

    if renderer_gone {
        // Nobody can consume output; do not leave the shell running.
        if let Ok(mut slot) = handle.killer.try_lock() {
            if let Some(mut killer) = slot.take() {
                let _ = killer.kill();
            }
        }
    }
}

/// Drop the writer/master without ever waiting on their locks. The waiter
/// calls this after the shell exits so a reader still blocked in `read` is
/// released even when ConPTY does not report EOF.
fn release_pty(handle: &LocalTerminalHandle) {
    if let Ok(mut slot) = handle.writer.try_lock() {
        slot.take();
    }
    // A resize may hold the master briefly; retry for a bounded 250ms.
    for _ in 0..25 {
        if let Ok(mut slot) = handle.master.try_lock() {
            slot.take();
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Owns the child and reports its exit as soon as the process ends. This is
/// independent of the read end so PowerShell `exit` frees the tab/slot even
/// when ConPTY keeps the reader blocked.
fn local_waiter(
    state: Arc<AppState>,
    handle: Arc<LocalTerminalHandle>,
    mut child: Box<dyn Child + Send + Sync>,
) {
    let status = child.wait().ok();
    release_pty(&handle);

    let removed = {
        let mut entries = registry(&state);
        let current = match entries.get(&handle.id) {
            Some(LocalTerminalEntry::Ready { handle: current }) => Some(Arc::clone(current)),
            _ => None,
        };
        let owned = current
            .as_ref()
            .map_or(false, |current| Arc::ptr_eq(current, &handle));
        if owned {
            entries.remove(&handle.id);
        }
        owned
    };
    if !removed {
        // A close/exit already removed the entry and reported the ending.
        return;
    }

    if let Some(status) = status {
        let _ = handle.control.send(TerminalEvent::Exit {
            terminal_id: handle.id.clone(),
            code: Some(status.exit_code()),
            signal: status.signal().map(str::to_string),
        });
    }
    send_closed(&handle, "local", "The local shell exited");
}

/// Stop a local PTY. `wait_for_reader` is false on app exit/window destroy:
/// there the process is going away, so only the visible end signal and the
/// process handles are needed. A normal close waits at most
/// [`READER_STOP_TIMEOUT`] for the reader, then detaches it.
fn stop_handle(handle: Arc<LocalTerminalHandle>, message: &str, wait_for_reader: bool) {
    send_closed(&handle, "local", message);
    // A blocking write/resize may own these locks. Close must never wait for
    // it: try_lock and, on contention, leave the resource to the handle/OS
    // cleanup instead of hanging tab close or application exit.
    if let Ok(mut slot) = handle.killer.try_lock() {
        if let Some(mut killer) = slot.take() {
            let _ = killer.kill();
        }
    }
    // Dropping the writer sends EOF, dropping the master closes the PTY pair.
    if let Ok(mut slot) = handle.writer.try_lock() {
        slot.take();
    }
    if let Ok(mut slot) = handle.master.try_lock() {
        slot.take();
    }
    if wait_for_reader {
        wait_reader(&handle, READER_STOP_TIMEOUT);
    }
    // Taking the JoinHandle exactly once detaches on timeout (drop != join).
    if let Ok(mut slot) = handle.reader.try_lock() {
        slot.take();
    }
}

/// Open one local shell. The renderer supplies only dimensions and channels.
pub async fn local_terminal_open(
    state: Arc<AppState>,
    cols: u32,
    rows: u32,
    on_data: Channel<InvokeResponseBody>,
    on_control: Channel<TerminalEvent>,
) -> Result<TerminalOpenResult, String> {
    let cols = clamp_dimension(cols);
    let rows = clamp_dimension(rows);
    let terminal_id = next_terminal_id();
    let cancel = Arc::new(AtomicBool::new(false));

    {
        let mut entries = registry(&state);
        if entries.len() >= MAX_LOCAL_TERMINALS {
            return Err(validation_error(format!(
                "at most {MAX_LOCAL_TERMINALS} local terminals can be open"
            )));
        }
        entries.insert(
            terminal_id.clone(),
            LocalTerminalEntry::Opening {
                cancel: Arc::clone(&cancel),
            },
        );
    }

    // Any return/panic below this point releases the Opening reservation.
    let mut opening = OpeningGuard {
        state: state.as_ref(),
        terminal_id: terminal_id.clone(),
        cancel: Arc::clone(&cancel),
        armed: true,
    };

    let setup = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        create_local_pty(cols, rows)
    }));
    let LocalPty {
        master,
        reader,
        writer,
        mut child,
        shell,
    } = match setup {
        Ok(Ok(pty)) => pty,
        Ok(Err(error)) => return Err(error),
        Err(payload) => {
            return Err(terminal_error(format!(
                "Local PTY setup failed: {}",
                panic_message(payload)
            )));
        }
    };
    let killer = child.clone_killer();

    let still_owned = {
        let entries = registry(&state);
        matches!(
            entries.get(&terminal_id),
            Some(LocalTerminalEntry::Opening { cancel: existing })
                if Arc::ptr_eq(existing, &cancel) && !cancel.load(Ordering::Acquire)
        )
    };
    if !still_owned {
        let _ = child.kill();
        return Err(not_found_error(
            "The local terminal was closed while it was opening",
        ));
    }

    let closed_sent = Arc::new(AtomicBool::new(false));
    let handle = Arc::new(LocalTerminalHandle {
        id: terminal_id.clone(),
        on_data,
        control: on_control.clone(),
        closed_sent: Arc::clone(&closed_sent),
        writer: StdMutex::new(Some(writer)),
        master: StdMutex::new(Some(master)),
        killer: StdMutex::new(Some(killer)),
        reader: StdMutex::new(None),
        done: Arc::new((StdMutex::new(false), Condvar::new())),
        write_lock: Mutex::new(()),
    });

    let registered = {
        let mut entries = registry(&state);
        let owned = matches!(
            entries.get(&terminal_id),
            Some(LocalTerminalEntry::Opening { cancel: existing })
                if Arc::ptr_eq(existing, &cancel) && !cancel.load(Ordering::Acquire)
        );
        if owned {
            entries.insert(
                terminal_id.clone(),
                LocalTerminalEntry::Ready {
                    handle: Arc::clone(&handle),
                },
            );
        }
        owned
    };
    if !registered {
        let _ = child.kill();
        return Err(not_found_error(
            "The local terminal was closed while it was opening",
        ));
    }

    // Announce before the reader can report an immediate failure.
    let _ = on_control.send(TerminalEvent::Started {
        terminal_id: terminal_id.clone(),
    });

    let reader_handle = Arc::clone(&handle);
    match std::thread::Builder::new()
        .name(format!("local-terminal-{terminal_id}"))
        .spawn(move || local_reader(reader_handle, reader))
    {
        Ok(thread) => {
            if let Ok(mut slot) = handle.reader.lock() {
                *slot = Some(thread);
            }
        }
        Err(error) => {
            {
                let mut entries = registry(&state);
                entries.remove(&terminal_id);
            }
            let _ = child.kill();
            stop_handle(
                handle,
                "Could not start the local terminal reader",
                false,
            );
            return Err(terminal_error(format!(
                "Could not start the local terminal reader: {error}"
            )));
        }
    }

    let waiter_state = Arc::clone(&state);
    let waiter_handle = Arc::clone(&handle);
    if let Err(error) = std::thread::Builder::new()
        .name(format!("local-terminal-waiter-{terminal_id}"))
        .spawn(move || local_waiter(waiter_state, waiter_handle, child))
    {
        {
            let mut entries = registry(&state);
            entries.remove(&terminal_id);
        }
        stop_handle(
            handle,
            "Could not start the local terminal waiter",
            false,
        );
        return Err(terminal_error(format!(
            "Could not start the local terminal waiter: {error}"
        )));
    }

    opening.armed = false;
    Ok(TerminalOpenResult {
        terminal_id,
        cols,
        rows,
        shell: Some(shell),
    })
}

pub async fn local_terminal_write(
    state: &AppState,
    terminal_id: String,
    data: String,
) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let handle = {
        let entries = registry(&state);
        ready_handle(&entries, &terminal_id)
    }
    .ok_or_else(|| not_found_error("Local terminal not found or still opening"))?;

    // Keystrokes stay ordered per terminal, but the potentially large/slow
    // PTY write runs on the blocking pool so a paste cannot pin an async
    // worker. Close uses try_lock and does not wait for this writer lock.
    let _guard = handle.write_lock.lock().await;
    let writer_handle = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        let mut guard = writer_handle
            .writer
            .lock()
            .map_err(|_| terminal_error("Local terminal writer is unavailable"))?;
        let writer = guard
            .as_mut()
            .ok_or_else(|| not_found_error("Local terminal is closing"))?;
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|error| {
                terminal_error(format!("Could not write to the local terminal: {error}"))
            })
    })
    .await
    .map_err(|error| terminal_error(format!("Local terminal writer task failed: {error}")))?
}

pub async fn local_terminal_resize(
    state: &AppState,
    terminal_id: String,
    cols: u32,
    rows: u32,
) -> Result<TerminalSize, String> {
    let cols = clamp_dimension(cols);
    let rows = clamp_dimension(rows);
    let handle = {
        let entries = registry(&state);
        ready_handle(&entries, &terminal_id)
    }
    .ok_or_else(|| not_found_error("Local terminal not found or still opening"))?;

    let guard = handle
        .master
        .lock()
        .map_err(|_| terminal_error("Local terminal master is unavailable"))?;
    let master = guard
        .as_ref()
        .ok_or_else(|| not_found_error("Local terminal is closing"))?;
    master
        .resize(pty_size(cols, rows))
        .map_err(|error| terminal_error(format!("Could not resize the local terminal: {error}")))?;
    Ok(TerminalSize { cols, rows })
}

/// Idempotent: a missing id (SSH or local) is a successful close.
pub async fn local_terminal_close(state: &AppState, terminal_id: String) -> Result<(), String> {
    let entry = {
        let mut entries = registry(&state);
        entries.remove(&terminal_id)
    };
    match entry {
        Some(LocalTerminalEntry::Opening { cancel }) => {
            cancel.store(true, Ordering::Release);
        }
        Some(LocalTerminalEntry::Ready { handle }) => {
            // Killing/joining a PTY is blocking; keep it off the runtime.
            let _ = tokio::task::spawn_blocking(move || stop_handle(handle, "Terminal closed", true))
                .await;
        }
        None => {}
    }
    Ok(())
}

/// Blocking teardown for `RunEvent::Exit`, where the async runtime may already
/// be winding down. Every handle is stopped in this thread.
pub fn local_terminal_close_all_blocking(state: &AppState) -> usize {
    let entries = {
        let mut entries = registry(state);
        entries.drain().collect::<Vec<_>>()
    };
    let count = entries.len();
    for (_, entry) in entries {
        match entry {
            LocalTerminalEntry::Opening { cancel } => {
                cancel.store(true, Ordering::Release);
            }
            LocalTerminalEntry::Ready { handle } => {
                // Exit/window-destroy: signal, kill, drop handles; never wait.
                stop_handle(handle, "Application is closing local terminals", false);
            }
        }
    }
    count
}

pub async fn local_terminal_close_all(state: &AppState) -> Result<usize, String> {
    let entries = {
        let mut entries = registry(&state);
        entries.drain().collect::<Vec<_>>()
    };
    let count = entries.len();
    let mut tasks = tokio::task::JoinSet::new();
    for (_, entry) in entries {
        match entry {
            LocalTerminalEntry::Opening { cancel } => {
                cancel.store(true, Ordering::Release);
            }
            LocalTerminalEntry::Ready { handle } => {
                tasks.spawn_blocking(move || {
                    stop_handle(handle, "Application is closing local terminals", true);
                });
            }
        }
    }
    while tasks.join_next().await.is_some() {}
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn test_channels() -> (Channel<InvokeResponseBody>, Channel<TerminalEvent>) {
        (
            Channel::new(|_| Ok(())),
            Channel::new(|_| Ok(())),
        )
    }

    fn opening() -> Arc<AtomicBool> {
        Arc::new(AtomicBool::new(false))
    }

    /// Isolated directory per test; nothing here depends on a real install.
    struct TempDir(PathBuf);

    /// `std::env::temp_dir()` follows `GetTempPath2W`, which restricted
    /// sandboxes point at an admin-only `SystemTemp`; the user's TMP/TEMP is
    /// writable there, so prefer it when present.
    fn temp_base() -> PathBuf {
        ["TEMP", "TMP"]
            .iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from)
            .find(|path| path.is_dir())
            .unwrap_or_else(std::env::temp_dir)
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = temp_base().join(format!(
                "srs-local-terminal-{tag}-{}-{:?}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_nanos())
                    .unwrap_or_default()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn sidecar_dir_is_exposed_only_when_srs_sits_next_to_the_exe() {
        let temp = TempDir::new("sidecar");
        let exe = temp.0.join("ssh-remote-studio");
        std::fs::write(&exe, b"").expect("write exe");
        assert_eq!(sidecar_dir_from(&exe), None);

        let srs = temp.0.join(sidecar_name());
        std::fs::write(&srs, b"").expect("write sidecar");
        assert_eq!(sidecar_dir_from(&exe), Some(temp.0.clone()));

        // A directory named like the sidecar is not executable; it must not
        // put the app directory on PATH either.
        std::fs::remove_file(&srs).expect("remove sidecar");
        std::fs::create_dir(&srs).expect("create sidecar dir");
        assert_eq!(sidecar_dir_from(&exe), None);
    }

    #[test]
    fn path_with_sidecar_keeps_the_existing_entries() {
        let temp = TempDir::new("path");
        let dir = temp.0.as_path();
        let separator = if cfg!(windows) { ';' } else { ':' };

        assert_eq!(path_with_sidecar(None, dir), dir.as_os_str().to_os_string());
        assert_eq!(
            path_with_sidecar(Some(OsString::new()), dir),
            dir.as_os_str().to_os_string()
        );
        assert_eq!(
            path_with_sidecar(Some(OsString::from(format!("a{separator}b"))), dir),
            OsString::from(format!("{}{separator}a{separator}b", dir.display()))
        );
        // An empty entry means "current directory" to a shell and must survive.
        assert_eq!(
            path_with_sidecar(Some(OsString::from(format!("{separator}"))), dir),
            OsString::from(format!("{}{separator}{separator}", dir.display()))
        );
    }

    #[test]
    fn shell_name_from_uses_the_shell_basename() {
        use std::ffi::OsStr;
        assert_eq!(shell_name_from(Some(OsStr::new("/bin/Zsh"))), "zsh");
        assert_eq!(shell_name_from(Some(OsStr::new("/usr/local/bin/-bash"))), "bash");
        assert_eq!(shell_name_from(Some(OsStr::new(""))), "sh");
        #[cfg(windows)]
        assert_eq!(shell_command().1, "powershell");
    }

    #[cfg(unix)]
    #[test]
    fn shell_name_comes_from_the_builder_that_spawns_it() {
        use std::ffi::OsStr;
        let (builder, name) = shell_command();
        assert_eq!(
            name,
            shell_name_from(Some(OsStr::new(&builder.get_shell())))
        );

        let mut forced = CommandBuilder::new_default_prog();
        forced.env("SHELL", "/bin/sh");
        assert_eq!(
            shell_name_from(Some(OsStr::new(&forced.get_shell()))),
            "sh"
        );

        let mut fallback = CommandBuilder::new_default_prog();
        fallback.env("SHELL", "/definitely/not/an/executable");
        let selected = shell_name_from(Some(OsStr::new(&fallback.get_shell())));
        assert!(!selected.is_empty());
        assert_ne!(selected, "executable", "unexecutable $SHELL must not name the shell");
    }

    #[test]
    fn local_ids_use_their_own_prefix_and_never_repeat() {
        let first = next_terminal_id();
        let second = next_terminal_id();
        assert!(first.starts_with(LOCAL_TERMINAL_PREFIX), "{first}");
        assert!(second.starts_with(LOCAL_TERMINAL_PREFIX), "{second}");
        assert_ne!(first, second);
    }

    #[test]
    fn sizes_are_clamped_to_the_shared_terminal_range() {
        assert_eq!(clamp_dimension(0), 1);
        assert_eq!(clamp_dimension(5000), 1000);
        let size = pty_size(clamp_dimension(0), clamp_dimension(5000));
        assert_eq!(size.cols, 1);
        assert_eq!(size.rows, 1000);
        assert_eq!(size.pixel_width, 0);
    }

    #[tokio::test]
    async fn the_registry_refuses_more_than_eight_local_terminals() {
        let state = Arc::new(AppState::default());
        {
            let mut entries = registry(&state);
            for index in 0..MAX_LOCAL_TERMINALS {
                entries.insert(
                    format!("{LOCAL_TERMINAL_PREFIX}test-{index}"),
                    LocalTerminalEntry::Opening {
                        cancel: opening(),
                    },
                );
            }
        }
        let (on_data, on_control) = test_channels();
        let error = local_terminal_open(Arc::clone(&state), 80, 24, on_data, on_control)
            .await
            .unwrap_err();
        assert!(error.starts_with("validation:"), "{error}");
        assert_eq!(registry(&state).len(), MAX_LOCAL_TERMINALS);
    }

    #[tokio::test]
    async fn close_all_drains_opening_entries_and_cancels_them() {
        let state = Arc::new(AppState::default());
        let mut cancels = Vec::new();
        {
            let mut entries = registry(&state);
            for index in 0..3 {
                let cancel = opening();
                cancels.push(Arc::clone(&cancel));
                entries.insert(
                    format!("{LOCAL_TERMINAL_PREFIX}cleanup-{index}"),
                    LocalTerminalEntry::Opening { cancel },
                );
            }
        }
        let closed = local_terminal_close_all(&state).await.unwrap();
        assert_eq!(closed, 3);
        assert!(registry(&state).is_empty());
        assert!(cancels.iter().all(|cancel| cancel.load(Ordering::Acquire)));
    }

    fn test_handle(id: &str) -> (Arc<LocalTerminalHandle>, Arc<StdMutex<Vec<String>>>) {
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&events);
        let control = Channel::new(move |message| {
            if let InvokeResponseBody::Json(json) = message {
                sink.lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(json);
            }
            Ok(())
        });
        (
            Arc::new(LocalTerminalHandle {
                id: id.to_string(),
                on_data: Channel::new(|_| Ok(())),
                control,
                closed_sent: Arc::new(AtomicBool::new(false)),
                writer: StdMutex::new(None),
                master: StdMutex::new(None),
                killer: StdMutex::new(None),
                reader: StdMutex::new(None),
                done: Arc::new((StdMutex::new(false), Condvar::new())),
                write_lock: Mutex::new(()),
            }),
            events,
        )
    }

    #[tokio::test]
    async fn close_while_opening_cancels_the_slot_and_stays_idempotent() {
        let state = Arc::new(AppState::default());
        let cancel = opening();
        {
            let mut entries = registry(&state);
            entries.insert(
                format!("{LOCAL_TERMINAL_PREFIX}opening"),
                LocalTerminalEntry::Opening {
                    cancel: Arc::clone(&cancel),
                },
            );
        }
        local_terminal_close(&state, format!("{LOCAL_TERMINAL_PREFIX}opening"))
            .await
            .unwrap();
        assert!(cancel.load(Ordering::Acquire));
        assert!(registry(&state).is_empty());
        // A second close (or a missing id) is a success, not an error.
        local_terminal_close(&state, format!("{LOCAL_TERMINAL_PREFIX}opening"))
            .await
            .unwrap();
    }

    #[test]
    fn closed_event_is_emitted_at_most_once() {
        let (handle, events) = test_handle("local-once");
        stop_handle(Arc::clone(&handle), "first", false);
        stop_handle(Arc::clone(&handle), "second", false);
        assert_eq!(events.lock().unwrap().len(), 1);
        assert!(events.lock().unwrap()[0].contains("\"type\":\"closed\""));
    }

    #[test]
    fn close_returns_within_the_reader_timeout_when_the_reader_is_stuck() {
        let (handle, _) = test_handle("local-stuck");
        let (release, blocked) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            let _ = blocked.recv();
        });
        *handle.reader.lock().unwrap() = Some(thread);

        let started = std::time::Instant::now();
        stop_handle(Arc::clone(&handle), "stuck", true);
        let elapsed = started.elapsed();

        assert!(
            elapsed >= Duration::from_secs(1),
            "close should wait briefly for the reader: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "close must not join an unbounded reader: {elapsed:?}"
        );
        assert!(handle.reader.lock().unwrap().is_none(), "JoinHandle taken exactly once");
        drop(release);
    }

    #[test]
    fn opening_guard_releases_the_slot_on_unwind() {
        let state = AppState::default();
        let cancel = opening();
        {
            let mut entries = registry(&state);
            entries.insert(
                format!("{LOCAL_TERMINAL_PREFIX}guard"),
                LocalTerminalEntry::Opening {
                    cancel: Arc::clone(&cancel),
                },
            );
        }
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = OpeningGuard {
                state: &state,
                terminal_id: format!("{LOCAL_TERMINAL_PREFIX}guard"),
                cancel: Arc::clone(&cancel),
                armed: true,
            };
            panic!("simulated PTY panic");
        }));
        assert!(result.is_err());
        assert!(registry(&state).is_empty(), "panic must not leak the slot");
    }

    #[tokio::test]
    async fn has_terminal_only_reports_ssh_registry_ids() {
        use crate::terminal::TerminalEntry;
        let state = AppState::default();
        {
            let mut ssh = state.terminals.lock().await;
            ssh.insert(
                "term-1".to_string(),
                TerminalEntry::Opening {
                    connection_id: "conn-1".to_string(),
                    cancel: opening(),
                },
            );
        }
        assert!(crate::terminal::has_terminal(&state, "term-1").await);
        assert!(!crate::terminal::has_terminal(&state, "local-1").await);
        {
            let mut local = registry(&state);
            local.insert(
                "local-1".to_string(),
                LocalTerminalEntry::Opening { cancel: opening() },
            );
        }
        assert!(
            !crate::terminal::has_terminal(&state, "local-1").await,
            "local ids must not be reported as SSH terminals"
        );
    }

    #[tokio::test]
    async fn exit_teardown_with_blocked_reader_and_writer_returns_quickly() {
        use crate::terminal::TerminalEntry;
        use std::time::Instant;
        let state = AppState::default();
        {
            let mut ssh = state.terminals.lock().await;
            ssh.insert(
                "term-keep".to_string(),
                TerminalEntry::Opening {
                    connection_id: "conn-1".to_string(),
                    cancel: opening(),
                },
            );
        }

        let (handle, _) = test_handle("local-exit-ready");
        let (release_reader, blocked_reader) = std::sync::mpsc::channel::<()>();
        *handle.reader.lock().unwrap() = Some(std::thread::spawn(move || {
            let _ = blocked_reader.recv();
        }));
        // Simulate a writer busy with a slow paste: close must not wait on it.
        let writer_handle = Arc::clone(&handle);
        let (release_writer, writer_blocked) = std::sync::mpsc::channel::<()>();
        let writer_thread = std::thread::spawn(move || {
            let _guard = writer_handle.writer.lock().unwrap();
            let _ = writer_blocked.recv();
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        while handle.writer.try_lock().is_ok() {
            assert!(Instant::now() < deadline, "writer lock was not taken");
            std::thread::yield_now();
        }
        {
            let mut local = registry(&state);
            local.insert(
                format!("{LOCAL_TERMINAL_PREFIX}exit"),
                LocalTerminalEntry::Ready {
                    handle: Arc::clone(&handle),
                },
            );
        }

        let started = Instant::now();
        let closed = local_terminal_close_all_blocking(&state);
        let elapsed = started.elapsed();
        assert_eq!(closed, 1);
        assert!(
            elapsed < Duration::from_millis(500),
            "exit teardown must not wait on writer/master or join: {elapsed:?}"
        );
        assert!(registry(&state).is_empty());
        assert_eq!(state.terminals.lock().await.len(), 1, "SSH registry is untouched");
        assert!(handle.reader.lock().unwrap().is_none(), "reader detached, not joined");

        drop(release_reader);
        drop(release_writer);
        let _ = writer_thread.join();
    }

    #[tokio::test]
    async fn close_with_blocked_writer_and_finished_reader_returns_quickly() {
        use std::time::Instant;
        let state = Arc::new(AppState::default());
        let (handle, _) = test_handle("local-close-ready");
        *handle
            .done
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;

        let writer_handle = Arc::clone(&handle);
        let (release_writer, writer_blocked) = std::sync::mpsc::channel::<()>();
        let writer_thread = std::thread::spawn(move || {
            let _guard = writer_handle.writer.lock().unwrap();
            let _ = writer_blocked.recv();
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        while handle.writer.try_lock().is_ok() {
            assert!(Instant::now() < deadline, "writer lock was not taken");
            std::thread::yield_now();
        }
        {
            let mut local = registry(&state);
            local.insert(
                format!("{LOCAL_TERMINAL_PREFIX}close"),
                LocalTerminalEntry::Ready {
                    handle: Arc::clone(&handle),
                },
            );
        }

        let started = Instant::now();
        local_terminal_close(&state, format!("{LOCAL_TERMINAL_PREFIX}close"))
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(500),
            "a finished reader must not wait the full timeout: {elapsed:?}"
        );
        assert!(registry(&state).is_empty());

        drop(release_writer);
        let _ = writer_thread.join();
    }

    #[tokio::test]
    async fn failed_pty_setup_releases_the_registry_slot() {
        struct ResetForcedFailure;
        impl Drop for ResetForcedFailure {
            fn drop(&mut self) {
                FORCE_PTY_ERROR.with(|flag| flag.set(false));
            }
        }
        let state = Arc::new(AppState::default());
        FORCE_PTY_ERROR.with(|flag| flag.set(true));
        let _reset = ResetForcedFailure;
        let (on_data, on_control) = test_channels();

        let error = local_terminal_open(Arc::clone(&state), 80, 24, on_data, on_control)
            .await
            .unwrap_err();
        assert!(error.contains("forced PTY failure"), "{error}");
        assert!(registry(&state).is_empty(), "a failed open must free its slot");
    }

    #[cfg(windows)]
    #[test]
    fn conpty_probe_and_powershell_path_are_available() {
        if !conpty_available() {
            eprintln!("skipping ConPTY/PowerShell test: ConPTY is unavailable");
            return;
        }
        let path = powershell_path().to_string_lossy().to_lowercase();
        assert!(path.ends_with("powershell.exe"), "{path}");
    }

    #[tokio::test]
    async fn ssh_disconnect_cleanup_leaves_local_terminals_untouched() {
        let state = Arc::new(AppState::default());
        let cancel = opening();
        {
            let mut entries = registry(&state);
            entries.insert(
                format!("{LOCAL_TERMINAL_PREFIX}keep-me"),
                LocalTerminalEntry::Opening {
                    cancel: Arc::clone(&cancel),
                },
            );
        }
        // This is the teardown path `ssh_disconnect` uses for its terminals.
        crate::terminal::close_terminals_for(&state, "conn-1").await;
        assert_eq!(registry(&state).len(), 1);
        assert!(!cancel.load(Ordering::Acquire));
    }

    /// Real PTY smoke: spawns PowerShell/$SHELL, runs `echo <marker>`, resizes
    /// and closes. Ignored by default because it starts a real shell; run with
    /// `cargo test -p ssh-remote-studio-tauri --lib smoke_local_pty_roundtrip -- --ignored`.
    #[tokio::test]
    #[ignore = "spawns a real local shell"]
    async fn smoke_local_pty_roundtrip() {
        let state = Arc::new(AppState::default());
        let data = Arc::new(StdMutex::new(Vec::<u8>::new()));
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let data_sink = Arc::clone(&data);
        let event_sink = Arc::clone(&events);
        let on_data = Channel::new(move |message| {
            if let InvokeResponseBody::Raw(bytes) = message {
                data_sink
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .extend_from_slice(&bytes);
            }
            Ok(())
        });
        let on_control = Channel::new(move |message| {
            if let InvokeResponseBody::Json(json) = message {
                event_sink
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(json);
            }
            Ok(())
        });

        let open = local_terminal_open(Arc::clone(&state), 100, 30, on_data, on_control)
            .await
            .expect("local terminal opens");
        assert!(open.terminal_id.starts_with(LOCAL_TERMINAL_PREFIX));
        assert_eq!((open.cols, open.rows), (100, 30));
        #[cfg(windows)]
        assert_eq!(open.shell.as_deref(), Some("powershell"));

        // PowerShell/PSReadLine may drop input written before it starts reading;
        // wait for the first PTY output (the terminal query) before typing.
        let startup_deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let ready = !data
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_empty();
            if ready {
                break;
            }
            assert!(
                std::time::Instant::now() < startup_deadline,
                "timed out waiting for the local shell to start"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // A real UI's xterm answers ConPTY's cursor-position query; this raw smoke
// test has to emulate that response before PSReadLine accepts typed input.
        local_terminal_write(&state, open.terminal_id.clone(), "\x1b[1;1R".to_string())
            .await
            .expect("DSR reply reaches the shell");
        tokio::time::sleep(Duration::from_millis(100)).await;

        // The fixed PowerShell prompt hook must emit OSC 7 with the virtual
        // /C:/... path; this is what the future local follow-terminal uses.
        let osc_deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let text = {
                let bytes = data
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                String::from_utf8_lossy(&bytes).into_owned()
            };
            if text.contains("]7;file://") && text.contains("/C:/") {
                break;
            }
            assert!(
                std::time::Instant::now() < osc_deadline,
                "timed out waiting for the OSC 7 prompt hook: {text:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        local_terminal_write(
            &state,
            open.terminal_id.clone(),
            "cd C:\\Windows\r".to_string(),
        )
        .await
        .expect("cd reaches the shell");
        let cd_deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let text = {
                let bytes = data
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                String::from_utf8_lossy(&bytes).into_owned()
            };
            if text.contains("/C:/Windows") {
                break;
            }
            assert!(
                std::time::Instant::now() < cd_deadline,
                "timed out waiting for the cd OSC 7: {text:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // URI-encode a path with a space so the frontend receives a valid OSC7
        // URL (C:\Program Files -> /C:/Program%20Files).
        local_terminal_write(
            &state,
            open.terminal_id.clone(),
            "cd 'C:\\Program Files'\r".to_string(),
        )
        .await
        .expect("cd with space reaches the shell");
        let space_deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let text = {
                let bytes = data
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                String::from_utf8_lossy(&bytes).into_owned()
            };
            if text.contains("/C:/Program%20Files") {
                break;
            }
            assert!(
                std::time::Instant::now() < space_deadline,
                "timed out waiting for the encoded OSC 7: {text:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let marker = format!("srs-local-{}", std::process::id());
        local_terminal_write(&state, open.terminal_id.clone(), format!("echo {marker}\r"))
            .await
            .expect("write reaches the shell");

        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            let seen = {
                let bytes = data
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                String::from_utf8_lossy(&bytes).contains(&marker)
            };
            if seen {
                break;
            }
            if std::time::Instant::now() >= deadline {
                let bytes = data
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let events = events
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                panic!(
                    "timed out waiting for the echoed marker; data={:?} events={:?}",
                    String::from_utf8_lossy(&bytes),
                    events
                );
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let size = local_terminal_resize(&state, open.terminal_id.clone(), 120, 40)
            .await
            .expect("resize lands");
        assert_eq!((size.cols, size.rows), (120, 40));

        // ConPTY does not immediately EOF the read end when PowerShell exits;
        // the independent waiter must still publish Exit + Closed and free the
        // registry slot.
        local_terminal_write(&state, open.terminal_id.clone(), "exit\r".to_string())
            .await
            .expect("exit reaches the shell");

        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            let (exited, closed) = {
                let events = events
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                (
                    events.iter().filter(|event| event.contains("\"type\":\"exit\"")).count(),
                    events.iter().filter(|event| event.contains("\"type\":\"closed\"")).count(),
                )
            };
            let freed = registry(&state).is_empty();
            if exited == 1 && closed == 1 && freed {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for exit/closed/slot release: exited={exited} closed={closed} freed={freed}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // A later close is idempotent and must not publish a second ending.
        local_terminal_close(&state, open.terminal_id.clone())
            .await
            .expect("close succeeds");
        tokio::time::sleep(Duration::from_millis(150)).await;
        let closed_after = events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .filter(|event| event.contains("\"type\":\"closed\""))
            .count();
        assert_eq!(closed_after, 1);
        assert!(registry(&state).is_empty());
    }
}