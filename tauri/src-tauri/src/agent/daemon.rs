//! `srsd` — headless host for the local agent bridge (M1b).
//!
//! The app publishes the bridge from its Tauri `setup` hook, which ties the
//! bridge (and every task it runs) to the UI process. `srsd` serves the exact
//! same endpoint from a plain process: it owns the store, publishes
//! `agent/endpoint.json` through [`super::start`], and keeps serving until it is
//! asked to stop, so `srs` and `srs-mcp` do not notice which process hosts the
//! bridge.
//!
//! Scope of this module: data-directory resolution, argument parsing and the
//! wait/cleanup path. The wire protocol, service dispatch and task repository
//! stay in the modules the app already uses.
//!
//! Deliberate boundaries:
//!
//! * the data directory is never derived from the working directory — an
//!   explicit `--data-dir`/`SRS_DATA_DIR` wins, otherwise the platform default
//!   the app resolves is used,
//! * the bridge instance lock is taken by [`super::start`], so a second `srsd`
//!   (or the app) that finds the lock held fails without touching the existing
//!   descriptor/token,
//! * `restore_sessions` is *not* called: the bridge's host connections are
//!   transient, so a headless start must not silently reconnect saved profiles,
//! * stdout is not a protocol channel; diagnostics go to stderr (the caller
//!   passes its stderr writer in, the same way [`super::cli`] does).
//!
//! Stopping: the serving process waits for SIGINT, SIGTERM or SIGHUP (Unix) or
//! Ctrl+C (Windows) and, on every platform, for `<data>/agent/srsd.stop`. The
//! stop request file exists because a Windows start without a console (service,
//! scheduled task, installer upgrade) cannot receive Ctrl+C; `srsd --stop`
//! writes that file and waits for the descriptor/token to disappear. A request
//! found while starting belongs to a previous run and is discarded once this
//! process owns the bridge, so it cannot stop the new daemon.
//!
//! `--stop` first checks that the published descriptor still has a listener
//! behind it: a crash (or a `kill -9`) leaves `endpoint.json` pointing at a dead
//! port, and waiting for a stop request that nobody reads would always run into
//! the timeout — an installer hook would then stall for 15 s on every upgrade.
//! A refused probe means "stale descriptor", so the descriptor, token and a
//! leftover request are removed and the command reports `not running`.

use std::fs;
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::commands::AppState;
use crate::store::Store;

/// Name `srsd` uses in `--version` and diagnostics.
pub const SERVER_NAME: &str = "srsd";

/// Cross-platform stop request inside `agent/`. `srsd --stop` creates it; the
/// serving process polls for it, deletes it and shuts the bridge down.
pub const STOP_FILE: &str = "srsd.stop";
/// How long `--stop` waits for the serving process to withdraw its descriptor
/// and token before reporting that the daemon did not respond.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(15);
/// How long `--stop` waits for a TCP handshake against the address a published
/// descriptor names before deciding that nothing serves it. A loopback connect
/// to a dead port is refused immediately, so this only bounds a hung listener;
/// it is deliberately far below [`STOP_TIMEOUT`] because it runs before the
/// stop request is even written.
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);
/// How often a serving process looks for a stop request.
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// How often `--stop` re-checks the endpoint and refreshes its request.
const STOP_CHECK_INTERVAL: Duration = Duration::from_millis(50);
/// Consecutive failed writes of the stop request tolerated before `--stop`
/// gives up. Re-creating the file can race the daemon deleting it, so a single
/// failure is not conclusive.
const STOP_WRITE_ATTEMPTS: u32 = 10;

pub const USAGE: &str = "\
srsd — headless host for the SSH Remote Studio agent bridge

Usage:
  srsd [--data-dir <path>]
  srsd --stop [--data-dir <path>]

Options:
  --data-dir <path>   Data directory that holds the bridge descriptor, token,
                      task records and configuration. Relative paths resolve
                      against the caller's working directory.
                      Defaults to SRS_DATA_DIR when set, otherwise to the same
                      directory the app resolves:
                        Windows  <directory of srsd.exe>/startup-data
                        macOS    $HOME/Library/Application Support/com.sshremotestudio.tauri
                        Linux    $XDG_DATA_HOME/com.sshremotestudio.tauri or
                                 $HOME/.local/share/com.sshremotestudio.tauri
  --stop              Ask the srsd serving the data directory to stop and wait
                      (up to 15 s) for agent/endpoint.json and agent/token to be
                      removed. Idempotent: prints `not running` and exits 0 when
                      no endpoint is published there, and also when the published
                      endpoint has no listener (a stale descriptor left by a
                      crash), in which case the descriptor, token and a leftover
                      stop request are removed instead of waiting. Exits 1 when
                      the endpoint is still present after the wait; another host
                      (the app) may own it, or the daemon is unresponsive.
  --help              Print this help.
  --version           Print the version.

srsd publishes the same loopback, token-authenticated endpoint the app does
(<data dir>/agent/endpoint.json), so `srs` and `srs-mcp` connect to either host
without changes. The working directory is never probed for the data directory.

Discovery: `srs` and `srs-mcp` probe SRS_DATA_DIR and the platform default.
After `srsd --data-dir X`, run them with SRS_DATA_DIR=X (or start srsd with the
default directory); otherwise they will not find this bridge.

Only one bridge owns a data directory. If the app (or another srsd) is already
serving it, srsd reports the lock and exits non-zero without replacing the
existing endpoint or token.

Logs go to stderr. Stop srsd with Ctrl+C, or SIGTERM/SIGHUP on Unix. A start
without a console (a Windows service, a scheduled task, an installer upgrade)
cannot receive Ctrl+C and must use `srsd --stop`, which works on every platform
and removes agent/endpoint.json and agent/token before the process exits. Run
`srsd --stop` before upgrading SSH Remote Studio on Windows.
";

/// A running headless bridge.
pub struct Bridge {
    address: SocketAddr,
}

impl Bridge {
    /// Loopback address the bridge listens on.
    pub fn address(&self) -> SocketAddr {
        self.address
    }
}

/// Start the bridge for a headless run: a state with a store and nothing else.
///
/// The handle is published through [`super::install`] so [`super::shutdown`]
/// (the app's teardown path) removes the descriptor/token on exit.
pub fn start(data_dir: &Path) -> Result<Bridge, String> {
    let store = Store::new(data_dir)?;
    let state = Arc::new(AppState::default());
    state
        .store
        .lock()
        .map_err(|_| "Store lock poisoned".to_string())?
        .replace(Arc::new(store));
    let handle = super::start(Arc::clone(&state), data_dir)?;
    let address = handle.address();
    super::install(handle);
    Ok(Bridge { address })
}

/// Run one `srsd` invocation. `out` receives `--help`/`--version` text and the
/// `--stop` status line, `err` receives the serving log; the returned value is
/// the process exit code.
///
/// Serving blocks until a termination signal or a stop request arrives, so this
/// is only called from the binary wrapper.
pub fn run(args: &[String], out: &mut dyn Write, err: &mut dyn Write) -> Result<u8, String> {
    let mut explicit: Option<PathBuf> = None;
    let mut stop = false;
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        match arg {
            "-h" | "--help" | "help" => {
                out.write_all(USAGE.as_bytes())
                    .and_then(|_| out.flush())
                    .map_err(|error| format!("could not write output: {error}"))?;
                return Ok(0);
            }
            "-V" | "--version" | "version" => {
                writeln!(out, "{SERVER_NAME} {}", env!("CARGO_PKG_VERSION"))
                    .and_then(|_| out.flush())
                    .map_err(|error| format!("could not write output: {error}"))?;
                return Ok(0);
            }
            "--stop" => {
                stop = true;
                index += 1;
            }
            "--data-dir" => {
                let value = args.get(index + 1).map(String::as_str);
                explicit = Some(parse_data_dir(value)?);
                index += 2;
            }
            other if other.starts_with("--data-dir=") => {
                explicit = Some(parse_data_dir(Some(&other["--data-dir=".len()..]))?);
                index += 1;
            }
            other => return Err(format!("unknown option `{other}`\n\n{USAGE}")),
        }
    }

    let data_dir = resolve_data_dir(explicit.as_deref())?;
    if stop {
        request_stop(&data_dir, out)
    } else {
        serve(&data_dir, err)
    }
}

fn parse_data_dir(value: Option<&str>) -> Result<PathBuf, String> {
    let Some(value) = value else {
        return Err("--data-dir needs a directory: `srsd --data-dir <path>`".into());
    };
    // A following option is a missing value, not a directory named `--help`.
    // (`--data-dir=./-name` still allows a path that starts with a dash.)
    if value.is_empty() || value.starts_with('-') {
        return Err(format!(
            "--data-dir needs a directory, got `{value}`: `srsd --data-dir <path>`"
        ));
    }
    Ok(PathBuf::from(value))
}

/// Resolve the data directory in the documented order: explicit argument,
/// `SRS_DATA_DIR`, then the platform default the app resolves. A relative
/// result is resolved against the caller's working directory once, so the log
/// line, the descriptor and the stop request all name the same directory even
/// if the process later changes its working directory.
pub fn resolve_data_dir(explicit: Option<&Path>) -> Result<PathBuf, String> {
    let resolved = if let Some(dir) = explicit {
        if dir.as_os_str().is_empty() {
            return Err("the data directory must not be empty".into());
        }
        dir.to_path_buf()
    } else if let Some(dir) = super::env_value("SRS_DATA_DIR") {
        PathBuf::from(dir)
    } else {
        default_data_dir()?
    };
    absolute_path(&resolved)
}

fn absolute_path(path: &Path) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    std::path::absolute(path).map_err(|error| {
        format!(
            "Could not resolve {} against the working directory: {error}",
            path.display()
        )
    })
}

/// The directory the app uses when nothing overrides it. Mirrors
/// `tauri.conf.json` `appDirectoriesOverride`: `startup-data` beside the EXE on
/// Windows, the platform app data directory on macOS/Linux.
#[cfg(windows)]
pub fn default_data_dir() -> Result<PathBuf, String> {
    // The Windows install keeps its data beside the binary (portable layout);
    // `srsd` ships in the same directory as the app, so current_exe points at
    // the installation, not at the caller's working directory.
    let executable = std::env::current_exe().map_err(|error| {
        format!("Could not locate the srsd executable to derive the data directory: {error}")
    })?;
    let directory = executable.parent().ok_or_else(|| {
        format!(
            "Could not derive the data directory: {} has no parent directory",
            executable.display()
        )
    })?;
    Ok(directory.join("startup-data"))
}

#[cfg(target_os = "macos")]
pub fn default_data_dir() -> Result<PathBuf, String> {
    let home = super::env_value("HOME")
        .ok_or_else(|| "HOME is not set; pass --data-dir or set SRS_DATA_DIR".to_string())?;
    Ok(PathBuf::from(home)
        .join("Library/Application Support")
        .join(super::APP_IDENTIFIER))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn default_data_dir() -> Result<PathBuf, String> {
    if let Some(data) = super::env_value("XDG_DATA_HOME") {
        return Ok(PathBuf::from(data).join(super::APP_IDENTIFIER));
    }
    let home = super::env_value("HOME")
        .ok_or_else(|| "HOME is not set; pass --data-dir or set SRS_DATA_DIR".to_string())?;
    Ok(PathBuf::from(home)
        .join(".local/share")
        .join(super::APP_IDENTIFIER))
}

fn serve(data_dir: &Path, err: &mut dyn Write) -> Result<u8, String> {
    let bridge = start(data_dir)?;
    let stop = stop_path(data_dir);
    // This process owns the bridge now, so a request file found here belongs to
    // a previous run; leaving it would stop the new daemon immediately.
    let _ = fs::remove_file(&stop);
    let _ = writeln!(
        err,
        "{SERVER_NAME} {} serving the local agent bridge on {} (data dir {})",
        env!("CARGO_PKG_VERSION"),
        bridge.address(),
        data_dir.display()
    );
    let waited = wait_for_shutdown(&stop);
    // Remove the request before and after cleanup: `--stop` re-creates it while
    // the endpoint is still published, so the last remove settles any request
    // written between the daemon's wake-up and the descriptor removal.
    let _ = fs::remove_file(&stop);
    // Remove the descriptor/token on every exit path, including a failed signal
    // listener: a stale endpoint would point at a dead port.
    super::shutdown();
    let _ = fs::remove_file(&stop);
    let _ = writeln!(err, "{SERVER_NAME}: stopped");
    waited?;
    Ok(0)
}

fn stop_path(data_dir: &Path) -> PathBuf {
    data_dir.join(super::AGENT_DIR).join(STOP_FILE)
}

/// Ask the daemon serving `data_dir` to stop and wait until it withdraws its
/// descriptor and token. Idempotent: a directory with no published endpoint is
/// already stopped.
///
/// The CLI's `srsd --stop` and the app's Settings → Agent service action share
/// this one implementation, so both wait for the same observable outcome.
pub fn stop(data_dir: &Path) -> Result<(), String> {
    let mut out = Vec::new();
    let code = request_stop(data_dir, &mut out)?;
    if code == 0 {
        Ok(())
    } else {
        let detail = String::from_utf8_lossy(&out).trim().to_string();
        Err(if detail.is_empty() {
            format!("{SERVER_NAME} did not stop")
        } else {
            detail
        })
    }
}

/// Create the stop request and wait for the serving process to withdraw its
/// descriptor and token. Returns 0 both when the daemon stops and when nothing
/// was running (idempotent), so a repeated stop during an upgrade succeeds.
///
/// A published descriptor is probed first (see [`PROBE_TIMEOUT`]): a descriptor
/// nobody listens on is stale, and removing it is both correct (no client can
/// use it) and what keeps an upgrade from stalling for [`STOP_TIMEOUT`].
fn request_stop(data_dir: &Path, out: &mut dyn Write) -> Result<u8, String> {
    let agent_dir = data_dir.join(super::AGENT_DIR);
    let endpoint = agent_dir.join(super::ENDPOINT_FILE);
    let token = agent_dir.join(super::TOKEN_FILE);
    let stop = stop_path(data_dir);
    if !endpoint.is_file() {
        // No descriptor, so nothing can be serving this directory. A leftover
        // token or request file is left alone on purpose: a starting host
        // writes the token before the descriptor, so removing it here could
        // break a bridge that is one step away from being published. Waiting
        // would not help either, because a serving process discards every
        // request found before it owned the bridge.
        writeln!(
            out,
            "{SERVER_NAME}: not running (no endpoint at {})",
            endpoint.display()
        )
        .and_then(|_| out.flush())
        .map_err(|error| format!("could not write output: {error}"))?;
        return Ok(0);
    }

    // The descriptor is attacker-reachable and may be stale, so liveness is
    // decided by an actual connect instead of by trusting the file. The bytes
    // are compared again before deleting: a host that republished the
    // descriptor between the probe and now must not lose it to this cleanup.
    match fs::read(&endpoint) {
        Ok(published)
            if !descriptor_is_live(&published)
                && fs::read(&endpoint).ok().as_deref() == Some(published.as_slice()) =>
        {
            remove_stale_agent_state(&endpoint, &token, &stop)?;
            writeln!(out, "{SERVER_NAME}: not running (stale descriptor removed)")
                .and_then(|_| out.flush())
                .map_err(|error| format!("could not write output: {error}"))?;
            return Ok(0);
        }
        // Unreadable, live, or republished meanwhile: fall through to the
        // request/wait path, which is the only place that can tell what is
        // actually wrong.
        _ => {}
    }

    let deadline = Instant::now() + STOP_TIMEOUT;
    let mut failures = 0;
    let mut write_error = String::new();
    loop {
        // Re-create the request on every pass: a daemon that has just started
        // discards the file it found at startup, and a request written while
        // that cleanup runs must still reach it.
        match fs::write(&stop, b"stop\n") {
            Ok(()) => {
                failures = 0;
                write_error.clear();
            }
            Err(error) => {
                // Re-creating the file can race the daemon deleting it; only a
                // run of failures means the directory is really unwritable.
                failures += 1;
                write_error = format!(
                    "could not write the stop request {}: {error}",
                    stop.display()
                );
                if failures >= STOP_WRITE_ATTEMPTS && (endpoint.exists() || token.exists()) {
                    return Err(write_error);
                }
            }
        }
        if !endpoint.exists() && !token.exists() {
            break;
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "did not stop within {}s: {} is still published. Another host (the SSH Remote Studio app?) may serve this endpoint, or the daemon is unresponsive; quit that host, or remove the file once nothing serves it{}",
                STOP_TIMEOUT.as_secs(),
                endpoint.display(),
                if write_error.is_empty() {
                    String::new()
                } else {
                    format!(" ({write_error})")
                }
            ));
        }
        std::thread::sleep(STOP_CHECK_INTERVAL);
    }
    // The daemon removes the request itself; this covers the window where it
    // exited before its last remove, so no stale request is left behind.
    let _ = fs::remove_file(&stop);
    writeln!(out, "{SERVER_NAME}: stopped")
        .and_then(|_| out.flush())
        .map_err(|error| format!("could not write output: {error}"))?;
    Ok(0)
}

/// True when a descriptor's address still accepts a loopback connection, i.e.
/// the app or a daemon is listening there.
///
/// Only the `address` field is read: the rest of the document belongs to the
/// protocol module, and a descriptor from another protocol version must still
/// be recognised as live (removing it would strip a working host of its
/// discovery file). A document that cannot be read as JSON, an address that is
/// not `IP:port` and an address that is not loopback are all "not live": no
/// client can use such a descriptor, so there is nothing to stop either.
fn descriptor_is_live(published: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct AddressOnly {
        address: String,
    }

    let Ok(descriptor) = serde_json::from_slice::<AddressOnly>(published) else {
        return false;
    };
    let Ok(address) = descriptor.address.trim().parse::<SocketAddr>() else {
        return false;
    };
    if !address.ip().is_loopback() {
        return false;
    }
    TcpStream::connect_timeout(&address, PROBE_TIMEOUT).is_ok()
}

/// Remove the files a crashed host left behind, so the next start (or the next
/// `srsd --stop`) begins from a clean state. A missing file is success; a file
/// that cannot be removed is reported, because silently keeping a descriptor
/// that points at a dead port would make every later stop look broken.
fn remove_stale_agent_state(endpoint: &Path, token: &Path, stop: &Path) -> Result<(), String> {
    for path in [endpoint, token, stop] {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "a stale agent endpoint was found but {} could not be removed: {error}",
                    path.display()
                ))
            }
        }
    }
    Ok(())
}

/// Block until a termination signal or a stop request arrives.
///
/// The bridge runner owns its own Tauri async runtime, so this uses the same
/// lazy global runtime `super::start` spawns the listener on. The request file
/// is polled on every platform because a Windows process started without a
/// console cannot receive Ctrl+C at all.
fn wait_for_shutdown(stop: &Path) -> Result<(), String> {
    tauri::async_runtime::block_on(async {
        let mut ticker = tokio::time::interval(STOP_POLL_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};

            let mut interrupt = signal(SignalKind::interrupt())
                .map_err(|error| format!("Could not listen for SIGINT: {error}"))?;
            let mut terminate = signal(SignalKind::terminate())
                .map_err(|error| format!("Could not listen for SIGTERM: {error}"))?;
            // Closing a terminal window sends SIGHUP; treat it like SIGTERM so
            // the descriptor is removed instead of left behind.
            let mut hangup = signal(SignalKind::hangup())
                .map_err(|error| format!("Could not listen for SIGHUP: {error}"))?;
            loop {
                tokio::select! {
                    _ = interrupt.recv() => return Ok(()),
                    _ = terminate.recv() => return Ok(()),
                    _ = hangup.recv() => return Ok(()),
                    _ = ticker.tick() => {
                        if stop.is_file() {
                            return Ok(());
                        }
                    }
                }
            }
        }
        #[cfg(windows)]
        {
            let ctrl_c = tokio::signal::ctrl_c();
            tokio::pin!(ctrl_c);
            loop {
                tokio::select! {
                    result = &mut ctrl_c => {
                        result.map_err(|error| format!("Could not listen for Ctrl+C: {error}"))?;
                        return Ok(());
                    }
                    _ = ticker.tick() => {
                        if stop.is_file() {
                            return Ok(());
                        }
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn help_and_version_do_not_touch_the_bridge() {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["--help"]), &mut out, &mut err).expect("help must succeed");
        assert_eq!(code, 0);
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("srsd"), "{text}");
        assert!(text.contains("--data-dir"), "{text}");
        assert!(text.contains("--stop"), "{text}");
        assert!(err.is_empty(), "help must not log to stderr");

        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(&args(&["--version"]), &mut out, &mut err).expect("version must succeed");
        assert_eq!(code, 0);
        assert_eq!(
            String::from_utf8_lossy(&out).trim(),
            format!("srsd {}", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn a_stop_without_a_running_daemon_is_idempotent() {
        let dir = crate::agent::tests::test_dir("srsd-stop-idle");
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "--stop",
                "--data-dir",
                dir.to_str().expect("temporary path is UTF-8"),
            ]),
            &mut out,
            &mut err,
        )
        .expect("a stop without a daemon must succeed");
        assert_eq!(code, 0);
        assert!(
            String::from_utf8_lossy(&out).contains("not running"),
            "{}",
            String::from_utf8_lossy(&out)
        );
        assert!(err.is_empty(), "a status line is not a diagnostic");
        assert!(
            !dir.join(crate::agent::AGENT_DIR).exists(),
            "a stop request must not create the data directory"
        );
    }

    #[test]
    fn a_stop_on_a_stale_descriptor_cleans_up_instead_of_waiting() {
        let dir = crate::agent::tests::test_dir("srsd-stop-stale-descriptor");
        let agent_dir = dir.join(crate::agent::AGENT_DIR);
        fs::create_dir_all(&agent_dir).expect("the agent directory must be creatable");
        // A port that was bound and released: nothing listens on it now, which
        // is exactly the state a crashed daemon leaves behind.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|listener| listener.local_addr())
            .expect("a probe port must be available")
            .port();
        let endpoint = agent_dir.join(crate::agent::ENDPOINT_FILE);
        let token = agent_dir.join(crate::agent::TOKEN_FILE);
        let stop = stop_path(&dir);
        fs::write(
            &endpoint,
            format!(
                r#"{{"transport":"tcp","address":"127.0.0.1:{port}","protocol":1,"pid":0,"tokenFile":"token"}}"#
            ),
        )
        .expect("the descriptor must be writable");
        fs::write(&token, b"0123456789abcdef").expect("the token must be writable");
        fs::write(&stop, b"stop\n").expect("the request must be writable");

        let started = Instant::now();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = run(
            &args(&[
                "--stop",
                "--data-dir",
                dir.to_str().expect("temporary path is UTF-8"),
            ]),
            &mut out,
            &mut err,
        )
        .expect("a stop on a stale descriptor must succeed");
        let stdout = String::from_utf8_lossy(&out).to_string();
        assert_eq!(code, 0, "{stdout}");
        assert!(
            stdout.contains("not running (stale descriptor removed)"),
            "{stdout}"
        );
        assert!(err.is_empty(), "a status line is not a diagnostic");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a stale descriptor must not be waited out ({} ms)",
            started.elapsed().as_millis()
        );
        assert!(!endpoint.exists(), "the stale descriptor must be removed");
        assert!(!token.exists(), "the stale token must be removed");
        assert!(!stop.exists(), "the leftover request must be removed");

        // Idempotent: the second stop finds nothing at all.
        let mut out = Vec::new();
        let code = run(
            &args(&[
                "--stop",
                "--data-dir",
                dir.to_str().expect("temporary path is UTF-8"),
            ]),
            &mut out,
            &mut Vec::new(),
        )
        .expect("a repeated stop must succeed");
        assert_eq!(code, 0);
        assert!(
            String::from_utf8_lossy(&out).contains("not running"),
            "{}",
            String::from_utf8_lossy(&out)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_leftover_token_without_a_descriptor_is_not_waited_for() {
        let dir = crate::agent::tests::test_dir("srsd-stop-orphan-token");
        let agent_dir = dir.join(crate::agent::AGENT_DIR);
        fs::create_dir_all(&agent_dir).expect("the agent directory must be creatable");
        fs::write(
            agent_dir.join(crate::agent::TOKEN_FILE),
            b"0123456789abcdef",
        )
        .expect("the token must be writable");

        let started = Instant::now();
        let mut out = Vec::new();
        let code = run(
            &args(&[
                "--stop",
                "--data-dir",
                dir.to_str().expect("temporary path is UTF-8"),
            ]),
            &mut out,
            &mut Vec::new(),
        )
        .expect("a stop without a descriptor must succeed");
        assert_eq!(code, 0);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a token alone must not be waited out ({} ms)",
            started.elapsed().as_millis()
        );
        assert!(
            agent_dir.join(crate::agent::TOKEN_FILE).is_file(),
            "a host that is about to publish its descriptor must not lose its token"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_relative_data_dir_resolves_against_the_working_directory() {
        let resolved =
            resolve_data_dir(Some(Path::new("relative-srsd-data"))).expect("a relative dir");
        assert!(resolved.is_absolute(), "{}", resolved.display());
        let expected = std::env::current_dir()
            .expect("cwd")
            .join("relative-srsd-data");
        assert_eq!(resolved, expected);
    }

    #[test]
    fn unknown_options_are_rejected() {
        let error = run(&args(&["--serve"]), &mut Vec::new(), &mut Vec::new())
            .expect_err("an unknown option must fail");
        assert!(error.contains("unknown option `--serve`"), "{error}");

        let error = run(&args(&["--data-dir"]), &mut Vec::new(), &mut Vec::new())
            .expect_err("a missing value must fail");
        assert!(error.contains("--data-dir needs a directory"), "{error}");

        // A following option is a missing value, not a directory name.
        let error = run(
            &args(&["--data-dir", "--help"]),
            &mut Vec::new(),
            &mut Vec::new(),
        )
        .expect_err("an option is not a directory");
        assert!(error.contains("--data-dir needs a directory"), "{error}");
    }

    #[test]
    fn explicit_data_dir_wins_over_the_environment() {
        let _env = crate::agent::tests::env_guard();
        let previous = std::env::var_os("SRS_DATA_DIR");
        let env_dir = std::env::temp_dir().join("srs-env-data-dir");
        std::env::set_var("SRS_DATA_DIR", &env_dir);
        let explicit = std::env::temp_dir().join("srs-explicit-data-dir");
        let resolved = resolve_data_dir(Some(&explicit)).expect("explicit dir must resolve");
        assert_eq!(resolved, explicit);
        match previous {
            Some(value) => std::env::set_var("SRS_DATA_DIR", value),
            None => std::env::remove_var("SRS_DATA_DIR"),
        }
    }

    #[test]
    fn environment_overrides_the_platform_default() {
        let _env = crate::agent::tests::env_guard();
        let previous = std::env::var_os("SRS_DATA_DIR");
        let env_dir = std::env::temp_dir().join("srs-env-data-dir");
        std::env::set_var("SRS_DATA_DIR", &env_dir);
        let resolved = resolve_data_dir(None).expect("env dir must resolve");
        assert_eq!(resolved, env_dir);
        match previous {
            Some(value) => std::env::set_var("SRS_DATA_DIR", value),
            None => std::env::remove_var("SRS_DATA_DIR"),
        }
    }

    #[test]
    fn platform_default_matches_the_directory_the_app_uses() {
        let _env = crate::agent::tests::env_guard();
        let previous = std::env::var_os("SRS_DATA_DIR");
        std::env::remove_var("SRS_DATA_DIR");
        let resolved = resolve_data_dir(None).expect("the platform default must resolve");

        #[cfg(windows)]
        {
            assert_eq!(
                resolved.file_name(),
                Some(std::ffi::OsStr::new("startup-data")),
                "{}",
                resolved.display()
            );
            let executable = std::env::current_exe().expect("test executable path");
            assert_eq!(
                resolved.parent(),
                executable.parent(),
                "the Windows default must sit beside the executable"
            );
        }
        #[cfg(target_os = "macos")]
        {
            let home = std::env::var("HOME").expect("HOME");
            assert_eq!(
                resolved,
                PathBuf::from(home)
                    .join("Library/Application Support")
                    .join(crate::agent::APP_IDENTIFIER)
            );
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let expected = match std::env::var_os("XDG_DATA_HOME") {
                Some(data) => PathBuf::from(data).join(crate::agent::APP_IDENTIFIER),
                None => PathBuf::from(std::env::var("HOME").expect("HOME"))
                    .join(".local/share")
                    .join(crate::agent::APP_IDENTIFIER),
            };
            assert_eq!(resolved, expected);
        }

        match previous {
            Some(value) => std::env::set_var("SRS_DATA_DIR", value),
            None => std::env::remove_var("SRS_DATA_DIR"),
        }
    }
}
