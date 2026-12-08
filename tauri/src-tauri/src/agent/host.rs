//! App-side lifecycle for the headless bridge host (`srsd`) — M1b-2.
//!
//! M1b gave the agent bridge a host that outlives the UI ([`super::daemon`]).
//! This module is the app's side of that deal: at startup it adopts a bridge
//! that already serves the data directory, otherwise it starts the bundled
//! `srsd` as a detached process, and only when neither is possible does it
//! serve the bridge in-process exactly as before M1b. At exit it stops the
//! bridge *only if this process owns it*, so the tasks the daemon runs keep
//! running after the window closes.
//!
//! Adoption is a proof, not a guess: [`probe_bridge`] reads
//! `<data>/agent/endpoint.json`, checks transport/protocol/loopback (and, when
//! the descriptor names one, that its pid is still alive), then connects and
//! reads the first line the listener sends. Only a `hello` event that repeats
//! this build's protocol version and the `tcp` transport makes the listener a
//! bridge. A stale descriptor whose port was reused by an unrelated process
//! fails that check, so the app neither adopts a stranger nor keeps treating a
//! dead bridge as live — and the reason is kept, because a version mismatch
//! has to tell the user which host to stop, not just log "unreachable".
//!
//! Order of preference, and why:
//!
//! 1. A `hello`-verified `<data>/agent/endpoint.json` wins. Someone (a
//!    previous app run's `srsd`, an operator-started daemon, a second app
//!    instance) already serves this data directory; starting a second server
//!    would fight over [`super::LOCK_FILE`] and could replace a live descriptor
//!    or token.
//! 2. Otherwise the `srsd` that ships beside the app binary is started
//!    detached with `SRS_DATA_DIR` pointing at the same directory, and the app
//!    waits up to [`STARTUP_TIMEOUT`] for its endpoint. A debug build
//!    (`cargo run`, `tauri dev`) spawns nothing unless `SRSD_SPAWN_IN_DEV=1`:
//!    otherwise it would adopt whatever `target/debug/srsd` a previous build
//!    left behind, and that sidecar would keep serving the real data directory
//!    after the development binary exits.
//! 3. If `srsd` is missing, may not be spawned, fails to start or never
//!    publishes a usable endpoint, the app starts the bridge in-process. A
//!    spawned process that does not become reachable is killed and reaped
//!    before the fallback, so a broken `srsd` cannot linger.
//!
//! A spawned `srsd` outlives the app, so its exit is watched instead of waited
//! for: when it goes away while the app is running, that is logged and
//! [`BridgeOwner::Unavailable`] records that the bridge is gone. It is not
//! restarted automatically; [`owner`] keeps the state for diagnostics and a
//! later UI.
//!
//! Failure never propagates: a bridge is optional, the window is not. Every
//! error is logged (stderr plus [`SRSD_LOG_FILE`]) and turns into an in-process
//! attempt or [`BridgeOwner::None`].
//!
//! Logging: the daemon's stdout and stderr both go to `<data>/logs/srsd.log`
//! (created on demand, appended to). Nothing here reads or writes the endpoint
//! token, and no log line contains it; the `pid` that identifies the serving
//! process stays in `endpoint.json`, written by the host that owns it.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::agent::protocol;
use crate::commands::AppState;

/// Directory under the data directory that holds app-level logs.
pub const LOGS_DIR: &str = "logs";
/// File the spawned daemon writes its stdout/stderr to.
pub const SRSD_LOG_FILE: &str = "srsd.log";
/// How long the reachability probe waits for a TCP handshake. A dead loopback
/// port refuses immediately; the timeout only bounds a hung peer so a broken
/// bridge cannot delay the window.
const CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
/// How long the probe waits for the bridge to send the first line of the
/// connection (its `hello`). A real bridge writes it before reading anything,
/// so this only bounds a listener that is not a bridge.
const HELLO_TIMEOUT: Duration = Duration::from_millis(500);
/// Upper bound for that first line. The real hello is well under 200 bytes; the
/// cap stops an unrelated service from making the probe buffer without bound.
const MAX_HELLO_BYTES: usize = 64 * 1024;
/// How long a freshly spawned `srsd` may take to publish a usable endpoint
/// before it is killed and the app falls back to the in-process bridge. Kept
/// short: startup is latency-sensitive and a healthy `srsd` publishes within a
/// fraction of this.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(2);
/// Endpoint poll interval while waiting for the daemon to become reachable.
const STARTUP_POLL: Duration = Duration::from_millis(100);
/// After the spawned process exits on its own, keep polling for this long: a
/// sibling host (a second app instance, an operator's `srsd`) may have won the
/// bridge lock just before publishing its endpoint.
const EXIT_GRACE: Duration = Duration::from_secs(1);
/// `CREATE_NO_WINDOW`: start the console daemon without a console window and
/// without attaching to the app's (GUI apps have none). The process is not
/// tied to the app, so it keeps serving after the UI exits.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Name of the daemon the installer places beside the app binary.
#[cfg(windows)]
const SRSD_FILE_NAME: &str = "srsd.exe";
#[cfg(not(windows))]
const SRSD_FILE_NAME: &str = "srsd";

/// Who serves the agent bridge for this app run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeOwner {
    /// A process other than the app (usually `srsd`) serves the endpoint. The
    /// app must neither stop it nor remove its descriptor/token.
    External,
    /// This process serves the bridge; teardown stops it and removes its
    /// descriptor/token through [`super::shutdown`].
    InProcess,
    /// No bridge is available. The UI keeps working without one.
    None,
    /// This app spawned `srsd` and it exited while the app was running (an
    /// operator ran `srsd --stop`, the daemon crashed). Nothing serves the
    /// bridge now; it is not restarted automatically. The state is kept so
    /// diagnostics (log, a later UI) can say what happened instead of showing
    /// a bridge that silently disappeared.
    Unavailable,
}

impl Default for BridgeOwner {
    fn default() -> Self {
        BridgeOwner::None
    }
}

/// Outcome of [`start`]. The app logs it and uses it at teardown through the
/// process-global authority ([`owner`], [`shutdown`]).
#[derive(Debug, Clone)]
pub struct Launch {
    pub owner: BridgeOwner,
    /// Loopback address the bridge answers on, when one is available.
    pub address: Option<SocketAddr>,
    /// One-line description for logs; never contains the endpoint token.
    pub detail: String,
}

/// What [`start`] decided before doing any work. Split out so the preference
/// order can be tested without spawning a process or starting a bridge.
#[derive(Debug, PartialEq, Eq)]
enum Decision {
    /// A bridge already answers on the published endpoint.
    UseExternal(SocketAddr),
    /// Nothing serves the endpoint and this `srsd` exists: spawn it.
    Spawn(PathBuf),
    /// Serve the bridge in this process (no `srsd`, it may not be spawned, or
    /// it is not installed).
    InProcess,
}

/// The recorded bridge authority.
///
/// `generation` is bumped by every [`record`], so a reaper thread started for
/// one spawn can tell whether its daemon is still the bridge this app decided
/// to use. A thread left over from an earlier start (or an earlier test) must
/// not overwrite a newer decision, and a decision that was superseded must not
/// be reported as a loss.
#[derive(Debug, Clone, Copy, Default)]
struct Authority {
    owner: BridgeOwner,
    address: Option<SocketAddr>,
    generation: u64,
}

static AUTHORITY: OnceLock<StdMutex<Authority>> = OnceLock::new();

fn authority() -> Authority {
    AUTHORITY
        .get()
        .map(|slot| *slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
        .unwrap_or_default()
}

/// Bridge authority recorded by [`start`]. Defaults to
/// [`BridgeOwner::None`] when startup never ran (tests, a failed setup).
pub fn owner() -> BridgeOwner {
    authority().owner
}

/// Loopback address of the bridge this app decided to use, when one is
/// available. `None` after teardown or a failed start.
pub fn address() -> Option<SocketAddr> {
    authority().address
}

/// Record that the bridge was stopped deliberately (or was already gone), so a
/// daemon reaper thread from an earlier spawn cannot report the exit as an
/// unexpected loss. Bumps the generation like every other decision.
pub fn mark_stopped() {
    record(BridgeOwner::None, None);
}

/// Record the authority and return its generation (see [`Authority`]).
fn record(owner: BridgeOwner, address: Option<SocketAddr>) -> u64 {
    let slot = AUTHORITY.get_or_init(|| StdMutex::new(Authority::default()));
    let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.generation = guard.generation.wrapping_add(1);
    guard.owner = owner;
    guard.address = address;
    guard.generation
}

/// Start the bridge for this app run: adopt, spawn or serve in-process.
///
/// Never fails: a bridge problem is logged and the app continues without one.
pub fn start(state: Arc<AppState>, data_dir: impl AsRef<Path>) -> Launch {
    start_with_spawn(state, data_dir, spawn_allowed_in_this_build())
}

/// Whether this build may start the bundled daemon.
///
/// Release builds always may. A debug build starts nothing unless
/// `SRSD_SPAWN_IN_DEV=1` is set: `cargo run`/`tauri dev` should not adopt a
/// `target/debug/srsd` left behind by a previous build (or launch a debug
/// daemon against the real data directory). The value is computed in the app
/// entry point and passed to [`start_with_spawn`], so the policy stays out of
/// the decision logic and can be tested.
pub fn spawn_allowed_in_this_build() -> bool {
    spawn_allowed(
        cfg!(debug_assertions),
        std::env::var_os("SRSD_SPAWN_IN_DEV").is_some_and(|value| value.to_str() == Some("1")),
    )
}

/// Pure policy behind [`spawn_allowed_in_this_build`].
fn spawn_allowed(debug_build: bool, opted_in: bool) -> bool {
    !debug_build || opted_in
}

/// Same decision and execution as [`start`], with the spawn permission supplied
/// by the caller. The app passes [`spawn_allowed_in_this_build`].
#[doc(hidden)]
pub fn start_with_spawn(state: Arc<AppState>, data_dir: impl AsRef<Path>, spawn: bool) -> Launch {
    let data_dir = absolute(data_dir.as_ref());
    let srsd = bundled_srsd(&data_dir);
    launch(state, data_dir, srsd, spawn)
}

/// Same decision and execution as [`start`], with the daemon candidate
/// supplied by the caller and spawning allowed. The app always derives it from
/// its own executable ([`srsd_path_from`]); integration tests inject
/// `CARGO_BIN_EXE_srsd` here so the real spawn, fallback and teardown paths run
/// without a GUI.
#[doc(hidden)]
pub fn start_with_daemon(
    state: Arc<AppState>,
    data_dir: impl AsRef<Path>,
    srsd: Option<PathBuf>,
) -> Launch {
    start_with_daemon_and_spawn(state, data_dir, srsd, true)
}

/// [`start_with_daemon`] with an explicit spawn permission, so tests can run
/// the development-sidecar policy against the real binaries.
#[doc(hidden)]
pub fn start_with_daemon_and_spawn(
    state: Arc<AppState>,
    data_dir: impl AsRef<Path>,
    srsd: Option<PathBuf>,
    spawn: bool,
) -> Launch {
    launch(state, absolute(data_dir.as_ref()), srsd, spawn)
}

/// Absolute once, so the store the app already opened, the child's
/// `--data-dir`/`SRS_DATA_DIR` and every log line name the same directory even
/// when `SRS_DATA_DIR` came in relative.
fn absolute(data_dir: &Path) -> PathBuf {
    std::path::absolute(data_dir).unwrap_or_else(|_| data_dir.to_path_buf())
}

fn launch(state: Arc<AppState>, data_dir: PathBuf, srsd: Option<PathBuf>, spawn: bool) -> Launch {
    let probe = probe_bridge(&data_dir);
    // Kept for every path that does *not* adopt: "nothing to adopt" alone is
    // not actionable, the reason (a foreign listener, an older protocol, a
    // stale pid) is.
    let unreachable = match &probe {
        Ok(address) => format!("the bridge at {address} answered with a matching hello"),
        Err(reason) => reason.clone(),
    };
    if let Err(reason) = &probe {
        log(&data_dir, &format!("no bridge to adopt: {reason}"));
    }
    match decide(probe, srsd.as_deref(), spawn) {
        Decision::UseExternal(address) => {
            log(
                &data_dir,
                &format!(
                    "using the bridge another process already publishes at {address} ({})",
                    endpoint_path(&data_dir).display()
                ),
            );
            adopt(
                BridgeOwner::External,
                address,
                format!("external bridge at {address}"),
            )
        }
        Decision::InProcess => {
            let reason = if !spawn && srsd.as_ref().is_some_and(|path| path.is_file()) {
                format!(
                    "{unreachable}; the bundled {SRSD_FILE_NAME} is not started in a development build (set SRSD_SPAWN_IN_DEV=1 to spawn it)"
                )
            } else {
                unreachable
            };
            log(
                &data_dir,
                &format!("serving the bridge in this process ({reason})"),
            );
            in_process(state, &data_dir, &reason)
        }
        Decision::Spawn(srsd) => match spawn_daemon(&srsd, &data_dir) {
            Ok((child, address)) => {
                // The daemon is meant to keep serving after this app exits, so
                // startup does not wait for it. Its exit is still observed: a
                // bridge that disappears while the app is open must not stay
                // recorded as working.
                let generation = record(BridgeOwner::External, Some(address));
                watch_daemon(child, data_dir.clone(), address, generation);
                log(
                    &data_dir,
                    &format!(
                        "{SRSD_FILE_NAME} is serving at {address}; it keeps running after the app exits (`srsd --stop` ends it)"
                    ),
                );
                Launch {
                    owner: BridgeOwner::External,
                    address: Some(address),
                    detail: format!("spawned srsd at {address}"),
                }
            }
            Err(error) => {
                log(
                    &data_dir,
                    &format!("{error}; falling back to the in-process bridge ({unreachable})"),
                );
                in_process(state, &data_dir, &error)
            }
        },
    }
}

/// App teardown.
///
/// Only a bridge this process owns is stopped. An external `srsd` is somebody
/// else's process: it keeps serving, and its `endpoint.json`/token must not be
/// removed by a process that does not hold its lock.
pub fn shutdown() {
    if owner() == BridgeOwner::InProcess {
        super::shutdown();
        record(BridgeOwner::None, None);
    }
}

/// Adopt a bridge that is already serving `data_dir` without starting one.
/// Used when "Start with the app" is off: the setting stops this app from
/// launching `srsd`, not from reporting and managing one an earlier session (or
/// the operator) left running.
pub fn adopt_existing(data_dir: impl AsRef<Path>) -> bool {
    let data_dir = absolute(data_dir.as_ref());
    match probe_bridge(&data_dir) {
        Ok(address) => {
            log(
                &data_dir,
                &format!("adopting the bridge already serving at {address} (auto-start is off)"),
            );
            adopt(
                BridgeOwner::External,
                address,
                format!("external bridge at {address}"),
            );
            true
        }
        Err(reason) => {
            log(
                &data_dir,
                &format!("auto-start is off and no bridge is serving this directory: {reason}"),
            );
            false
        }
    }
}

/// Path of the daemon that ships beside the app binary: `<exe dir>/srsd.exe` on
/// Windows, `<exe dir>/srsd` on macOS/Linux. Pure, so the layout can be pinned
/// by a test without touching the filesystem.
pub fn srsd_path_from(exe: &Path) -> PathBuf {
    match exe.parent() {
        Some(directory) => directory.join(SRSD_FILE_NAME),
        None => PathBuf::from(SRSD_FILE_NAME),
    }
}

/// `<data>/agent/endpoint.json`, the descriptor a bridge publishes.
fn endpoint_path(data_dir: &Path) -> PathBuf {
    data_dir.join(super::AGENT_DIR).join(super::ENDPOINT_FILE)
}

/// `<data>/logs/srsd.log`, the daemon's stdout/stderr sink.
pub fn log_path(data_dir: &Path) -> PathBuf {
    data_dir.join(LOGS_DIR).join(SRSD_LOG_FILE)
}

/// Probe the descriptor for `data_dir` and return the address of a bridge that
/// proves it is one.
///
/// See [`probe_bridge`]; kept as the name callers already use.
pub fn endpoint_reachable(data_dir: &Path) -> Result<SocketAddr, String> {
    probe_bridge(data_dir)
}

/// Decide whether a bridge actually serves `data_dir`, and return its address.
///
/// A descriptor alone proves nothing: a crashed host leaves it behind, its port
/// can be reused by an unrelated process, and a descriptor can name a protocol
/// this app cannot speak. The probe therefore:
///
/// 1. reads [`super::ENDPOINT_FILE`] and refuses a non-`tcp` transport, a
///    protocol other than [`protocol::PROTOCOL_VERSION`], a non-loopback
///    address, and (when the descriptor names one) a pid that is not running,
/// 2. connects with [`CONNECT_TIMEOUT`],
/// 3. reads the first line within [`HELLO_TIMEOUT`], capped at
///    [`MAX_HELLO_BYTES`], and requires a `hello` event whose protocol and
///    transport match this build.
///
/// Every rejection returns `Err` with the reason, so the caller can log *why*
/// a bridge was not adopted.
pub fn probe_bridge(data_dir: &Path) -> Result<SocketAddr, String> {
    let path = endpoint_path(data_dir);
    let bytes = fs::read(&path)
        .map_err(|error| format!("no bridge descriptor at {} ({error})", path.display()))?;
    let descriptor: protocol::EndpointFile = serde_json::from_slice(&bytes).map_err(|error| {
        format!(
            "the bridge descriptor {} is not readable: {error}",
            path.display()
        )
    })?;
    if descriptor.transport != "tcp" {
        return Err(format!(
            "the bridge descriptor {} names the unsupported transport `{}`",
            path.display(),
            descriptor.transport
        ));
    }
    if descriptor.protocol != protocol::PROTOCOL_VERSION {
        return Err(format!(
            "the bridge descriptor {} speaks protocol {}, this app speaks {}; stop the old host with `srsd --stop` and start the app again",
            path.display(),
            descriptor.protocol,
            protocol::PROTOCOL_VERSION
        ));
    }
    let address: SocketAddr = descriptor.address.trim().parse().map_err(|_| {
        format!(
            "the bridge descriptor {} address `{}` must be an IP:port such as 127.0.0.1:4321",
            path.display(),
            descriptor.address
        )
    })?;
    let address = super::require_loopback_address(address)?;
    if descriptor.pid != 0 && !process_alive(descriptor.pid) {
        return Err(format!(
            "the bridge descriptor {} names pid {}, which is not running; the descriptor is stale (`srsd --stop` or a restart replaces it)",
            path.display(),
            descriptor.pid
        ));
    }
    let stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)
        .map_err(|error| format!("nothing accepts connections at {address} ({error})"))?;
    let hello = read_hello(stream, address)?;
    let envelope: protocol::Envelope = serde_json::from_str(&hello).map_err(|error| {
        format!(
            "the process at {address} is not the agent bridge: its first line is not a protocol message ({error})"
        )
    })?;
    match envelope.event {
        protocol::Event::Hello {
            protocol,
            transport,
            ..
        } => {
            if protocol != protocol::PROTOCOL_VERSION {
                return Err(format!(
                    "the bridge at {address} speaks protocol {protocol}, this app speaks {}; stop the old host with `srsd --stop` and start the app again",
                    protocol::PROTOCOL_VERSION
                ));
            }
            if transport != "tcp" {
                return Err(format!(
                    "the bridge at {address} speaks over `{transport}`, this app needs `tcp`"
                ));
            }
        }
        _ => return Err(not_a_bridge(address)),
    }
    Ok(address)
}

/// Read the first line a listener sends, bounded in time and length.
fn read_hello(stream: TcpStream, address: SocketAddr) -> Result<String, String> {
    stream
        .set_read_timeout(Some(HELLO_TIMEOUT))
        .map_err(|error| format!("could not bound the hello read from {address}: {error}"))?;
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    let read = reader
        .by_ref()
        .take(MAX_HELLO_BYTES as u64)
        .read_until(b'\n', &mut line)
        .map_err(|error| {
            format!(
                "no hello from {address} within {} ms; it is not the agent bridge ({error})",
                HELLO_TIMEOUT.as_millis()
            )
        })?;
    if read == 0 {
        return Err(format!(
            "the process at {address} accepted the connection and closed it without a hello; it is not the agent bridge"
        ));
    }
    if line.len() >= MAX_HELLO_BYTES && !line.ends_with(b"\n") {
        return Err(format!(
            "the first line from {address} exceeds {MAX_HELLO_BYTES} bytes; it is not the agent bridge"
        ));
    }
    while matches!(line.last().copied(), Some(b'\n' | b'\r')) {
        line.pop();
    }
    String::from_utf8(line).map_err(|_| {
        format!("the first line from {address} is not UTF-8; it is not the agent bridge")
    })
}

/// The first line was a protocol message, but not a `hello`: the listener is
/// not this bridge (a reused port, a proxy, another service).
fn not_a_bridge(address: SocketAddr) -> String {
    format!("the process at {address} is not the agent bridge (no hello)")
}

/// Whether `pid` names a running process.
///
/// Only used to reject a descriptor whose host is certainly gone; an
/// unreadable answer is treated as "alive" so an unusual permission setup can
/// never make the app declare a working bridge stale. The hello probe still
/// decides whether the endpoint really is a bridge.
#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    const EPERM: i32 = 1;
    const ESRCH: i32 = 3;
    // SAFETY: signal 0 performs the existence/permission check and delivers
    // nothing.
    if unsafe { kill(pid as i32, 0) } == 0 {
        return true;
    }
    match std::io::Error::last_os_error().raw_os_error() {
        // Exists, owned by another user (a service-installed `srsd`).
        Some(EPERM) => true,
        // No such process.
        Some(ESRCH) => false,
        _ => true,
    }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use std::ffi::c_void;

    // kernel32 is linked directly instead of adding a crate for two entry
    // points, the same way `credential_store` links crypt32.
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }
    // The least right that answers "does this pid exist", and one a service
    // process grants to an ordinary user.
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const ERROR_ACCESS_DENIED: u32 = 5;
    const ERROR_INVALID_PARAMETER: u32 = 87;
    // SAFETY: standard process query; the handle is closed when non-null and
    // never dereferenced.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if !handle.is_null() {
        unsafe { CloseHandle(handle) };
        return true;
    }
    match unsafe { GetLastError() } {
        // Exists, but belongs to another user/protected process.
        ERROR_ACCESS_DENIED => true,
        // No process with this id.
        ERROR_INVALID_PARAMETER => false,
        // Unknown failure: do not call a live bridge stale.
        _ => true,
    }
}

#[cfg(not(any(unix, windows)))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// The preference order documented on the module. `endpoint` is the probe
/// result; `srsd` is the candidate from [`srsd_path_from`]; `spawn` is whether
/// this build may start it.
fn decide(endpoint: Result<SocketAddr, String>, srsd: Option<&Path>, spawn: bool) -> Decision {
    if let Ok(address) = endpoint {
        // Anything already serving this data directory wins: a second server
        // would block on the bridge lock and could not replace the descriptor
        // anyway, and an app that starts one would only log a failure.
        return Decision::UseExternal(address);
    }
    match srsd {
        Some(path) if spawn && path.is_file() => Decision::Spawn(path.to_path_buf()),
        _ => Decision::InProcess,
    }
}

/// The bundled daemon, or `None` when it is not beside the executable (the
/// development `cargo run` case).
fn bundled_srsd(data_dir: &Path) -> Option<PathBuf> {
    match std::env::current_exe() {
        Ok(exe) => Some(srsd_path_from(&exe)),
        Err(error) => {
            log(
                data_dir,
                &format!("could not locate the app executable ({error}); not starting srsd"),
            );
            None
        }
    }
}

fn adopt(owner: BridgeOwner, address: SocketAddr, detail: String) -> Launch {
    record(owner, Some(address));
    Launch {
        owner,
        address: Some(address),
        detail,
    }
}

/// Serve the bridge from this process. `reason` explains why the daemon path
/// was skipped or failed, so the log line tells the whole story.
fn in_process(state: Arc<AppState>, data_dir: &Path, reason: &str) -> Launch {
    match super::start(state, data_dir) {
        Ok(handle) => {
            let address = handle.address();
            super::install(handle);
            log(
                data_dir,
                &format!("in-process bridge serving at {address} ({reason})"),
            );
            adopt(
                BridgeOwner::InProcess,
                address,
                format!("in-process bridge at {address} ({reason})"),
            )
        }
        Err(error) => {
            // The lock can be taken between our probe and this attempt (a
            // second app instance, an operator starting `srsd`). Adopt that
            // bridge instead of reporting none: the CLI already works.
            if let Ok(address) = probe_bridge(data_dir) {
                log(
                    data_dir,
                    &format!(
                        "the in-process bridge failed ({error}), but {address} serves this data directory; using it"
                    ),
                );
                return adopt(
                    BridgeOwner::External,
                    address,
                    format!("external bridge at {address} (in-process failed: {error})"),
                );
            }
            log(
                data_dir,
                &format!("no bridge available: {error} ({reason})"),
            );
            record(BridgeOwner::None, None);
            Launch {
                owner: BridgeOwner::None,
                address: None,
                detail: format!("no bridge: {error} ({reason})"),
            }
        }
    }
}

/// Watch the spawned daemon without holding up startup, and report it when it
/// goes away.
///
/// The daemon is meant to outlive the app, so waiting on the main path would
/// tie startup to the daemon's lifetime; never waiting would leave it unreaped
/// and its exit unnoticed. `Builder` (not `thread::spawn`) so a failed thread
/// start cannot panic app startup: the daemon then simply runs unreaped.
fn watch_daemon(child: Child, data_dir: PathBuf, address: SocketAddr, generation: u64) {
    let _ = std::thread::Builder::new()
        .name("srsd-reaper".into())
        .spawn(move || reap_daemon(child, &data_dir, address, generation));
}

fn reap_daemon(mut child: Child, data_dir: &Path, address: SocketAddr, generation: u64) {
    let outcome = child.wait();
    let current = authority();
    if current.generation != generation
        || current.owner != BridgeOwner::External
        || current.address != Some(address)
    {
        // A later start (another launch, a test, teardown) already replaced
        // this decision; reporting it as lost would be wrong.
        return;
    }
    let status = match outcome {
        Ok(status) => format!("exited ({status})"),
        Err(error) => format!("could not be observed ({error})"),
    };
    // A sibling host may have taken the data directory over (another app
    // instance, an operator's `srsd`) before our child exited; that bridge is
    // still serving and should be kept, not reported as lost.
    if let Ok(served) = probe_bridge(data_dir) {
        log(
            data_dir,
            &format!(
                "{SRSD_FILE_NAME} {status}, but {served} still serves this data directory; keeping that bridge"
            ),
        );
        record(BridgeOwner::External, Some(served));
        return;
    }
    log(
        data_dir,
        &format!(
            "{SRSD_FILE_NAME} {status} while the app is running; the agent bridge at {address} is no longer served, so tasks cannot be started or observed until a host serves this directory again. Start it with `srsd --data-dir {}` (run `srsd --stop` first if a stale descriptor remains), or restart the app",
            data_dir.display()
        ),
    );
    record(BridgeOwner::Unavailable, Some(address));
}

/// Spawn `srsd` detached, wait for its endpoint, and hand the handle back so the
/// caller can either detach from it or kill it. On failure the child is killed
/// and reaped here, so no half-started daemon holds the bridge lock.
fn spawn_daemon(srsd: &Path, data_dir: &Path) -> Result<(Child, SocketAddr), String> {
    let sink = open_log(data_dir)?;
    log(
        data_dir,
        &format!(
            "starting {} for {} (stdout/stderr -> {})",
            srsd.display(),
            data_dir.display(),
            log_path(data_dir).display()
        ),
    );
    let mut command = Command::new(srsd);
    command
        // The argument is authoritative for this process; the variable is
        // also set because `srs`/`srs-mcp` started by a task inherit it and
        // then resolve the same data directory.
        .arg("--data-dir")
        .arg(data_dir)
        .env("SRS_DATA_DIR", data_dir)
        .stdin(Stdio::null());
    command
        .stdout(Stdio::from(sink.try_clone().map_err(|error| {
            format!("could not share the srsd log: {error}")
        })?));
    command.stderr(Stdio::from(sink));
    detach(&mut command);

    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start {}: {error}", srsd.display()))?;
    match wait_for_bridge(data_dir, &mut child) {
        Ok(address) => Ok((child, address)),
        Err(error) => {
            // Kill and reap: a daemon that never published an endpoint may
            // still be starting, and leaving it would compete for the bridge
            // lock with the in-process fallback.
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
    }
}

/// Wait for the spawned daemon to publish a probe-verified endpoint.
///
/// The last probe error is kept: "did not publish" is far less useful than
/// "the descriptor it published speaks protocol 1".
fn wait_for_bridge(data_dir: &Path, child: &mut Child) -> Result<SocketAddr, String> {
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    let mut exit_deadline = deadline;
    let mut exited: Option<String> = None;
    let mut last_error: Option<String>;
    loop {
        match probe_bridge(data_dir) {
            Ok(address) => return Ok(address),
            Err(reason) => last_error = Some(reason),
        }
        let reason = last_error.as_deref().unwrap_or_default();
        if let Some(status) = exited.as_ref() {
            if Instant::now() >= exit_deadline {
                return Err(format!(
                    "srsd exited ({status}) before publishing a usable {} ({reason})",
                    endpoint_path(data_dir).display()
                ));
            }
        } else {
            match child.try_wait() {
                Ok(Some(status)) => {
                    // Give a sibling host that won the lock time to publish.
                    exited = Some(status.to_string());
                    exit_deadline = (Instant::now() + EXIT_GRACE).min(deadline);
                }
                Ok(None) => {}
                Err(error) => return Err(format!("could not observe the srsd process: {error}")),
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "srsd did not publish a usable {} within {}s ({reason})",
                endpoint_path(data_dir).display(),
                STARTUP_TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(STARTUP_POLL);
    }
}

/// Smallest platform-specific detachment that keeps the daemon alive (and
/// quiet) after the app exits: on Windows no console window, on Unix its own
/// process group so a terminal signal aimed at the app does not reach it.
/// Standard input is `/dev/null`/`NUL` either way, and the parent never waits.
fn detach(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = command;
    }
}

/// Open (create, append) the daemon log.
fn open_log(data_dir: &Path) -> Result<File, String> {
    let directory = data_dir.join(LOGS_DIR);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("could not create {}: {error}", directory.display()))?;
    let path = directory.join(SRSD_LOG_FILE);
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("could not open {}: {error}", path.display()))
}

/// Record one lifecycle line on stderr and in [`SRSD_LOG_FILE`]. Diagnostics
/// only: callers never pass an endpoint token, and the daemon's own log lines
/// are appended by the child itself.
fn log(data_dir: &Path, message: &str) {
    // Deliberately not `eprintln!`: a GUI run on Windows has no usable stderr
    // handle, and the macro panics when the write fails, which would abort
    // `setup` and keep the window from opening. Logging never fails the app.
    let _ = writeln!(std::io::stderr(), "srs agent bridge: {message}");
    if let Ok(mut file) = open_log(data_dir) {
        let _ = writeln!(file, "[app] unix={} {message}", unix_seconds());
    }
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::process::Command;

    fn write_endpoint(dir: &Path, address: &str) -> PathBuf {
        write_descriptor(dir, address, protocol::PROTOCOL_VERSION, 0)
    }

    fn write_descriptor(dir: &Path, address: &str, protocol_version: u32, pid: u32) -> PathBuf {
        let agent_dir = dir.join(crate::agent::AGENT_DIR);
        fs::create_dir_all(&agent_dir).expect("agent dir");
        let path = agent_dir.join(crate::agent::ENDPOINT_FILE);
        let descriptor = format!(
            r#"{{"transport":"tcp","address":"{address}","protocol":{protocol_version},"pid":{pid},"tokenFile":"token"}}"#
        );
        fs::write(&path, descriptor).expect("endpoint file");
        path
    }

    fn cleanup(dir: &Path) {
        let _ = fs::remove_dir_all(dir);
    }

    /// A loopback listener that answers the probe with `hello` (or closes the
    /// connection immediately when it is `None`), so the probe's reply parsing
    /// is tested without a real bridge.
    fn fake_bridge(hello: Option<String>) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        listener
            .set_nonblocking(true)
            .expect("nonblocking listener");
        std::thread::spawn(move || {
            // Serve every probe for a while (the address is probed more than
            // once when adoption and logging are both asserted), then stop.
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        if let Some(line) = hello.as_deref() {
                            let _ = stream.write_all(line.as_bytes());
                            let _ = stream.write_all(b"\n");
                            let _ = stream.flush();
                        }
                        // Closing here is the "silent listener" case: no hello
                        // was sent, so the probe must read EOF.
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return,
                }
            }
        });
        address
    }

    fn hello(protocol_version: u32, transport: &str) -> String {
        format!(
            r#"{{"id":"","event":"hello","protocol":{protocol_version},"app":"srsd","transport":"{transport}"}}"#
        )
    }

    #[test]
    fn the_daemon_lives_beside_the_app_executable() {
        let exe = Path::new("/opt/ssh-remote-studio/ssh-remote-studio-tauri");
        let srsd = srsd_path_from(exe);
        assert_eq!(srsd.parent(), exe.parent());
        assert_eq!(
            srsd.file_name(),
            Some(std::ffi::OsStr::new(SRSD_FILE_NAME)),
            "{}",
            srsd.display()
        );
        #[cfg(windows)]
        assert_eq!(SRSD_FILE_NAME, "srsd.exe");
        #[cfg(not(windows))]
        assert_eq!(SRSD_FILE_NAME, "srsd");
    }

    #[test]
    fn a_listening_endpoint_that_says_hello_is_the_bridge() {
        let dir = crate::agent::tests::test_dir("host-reachable");
        let address = fake_bridge(Some(hello(protocol::PROTOCOL_VERSION, "tcp")));
        write_endpoint(&dir, &address.to_string());
        assert_eq!(endpoint_reachable(&dir), Ok(address));
        assert_eq!(probe_bridge(&dir), Ok(address));
        cleanup(&dir);
    }

    #[test]
    fn a_listener_with_another_protocol_is_not_adopted() {
        let dir = crate::agent::tests::test_dir("host-hello-protocol");
        let address = fake_bridge(Some(hello(protocol::PROTOCOL_VERSION + 1, "tcp")));
        write_endpoint(&dir, &address.to_string());
        let error = endpoint_reachable(&dir).expect_err("a foreign protocol is not a bridge");
        assert!(error.contains("speaks protocol"), "{error}");
        assert!(error.contains("srsd --stop"), "{error}");
        cleanup(&dir);
    }

    #[test]
    fn a_listener_with_another_transport_is_not_adopted() {
        let dir = crate::agent::tests::test_dir("host-hello-transport");
        let address = fake_bridge(Some(hello(protocol::PROTOCOL_VERSION, "pipe")));
        write_endpoint(&dir, &address.to_string());
        let error = endpoint_reachable(&dir).expect_err("a foreign transport is not a bridge");
        assert!(error.contains("`pipe`"), "{error}");
        assert!(error.contains("tcp"), "{error}");
        cleanup(&dir);
    }

    #[test]
    fn a_listener_that_never_says_hello_is_not_a_bridge() {
        let dir = crate::agent::tests::test_dir("host-hello-absent");
        // Closes the connection without a word: the "port reused by an
        // unrelated service" case.
        let address = fake_bridge(None);
        write_endpoint(&dir, &address.to_string());
        let error = endpoint_reachable(&dir).expect_err("a silent listener is not a bridge");
        assert!(error.contains("without a hello"), "{error}");
        cleanup(&dir);
    }

    #[test]
    fn a_listener_that_says_something_else_is_not_a_bridge() {
        let dir = crate::agent::tests::test_dir("host-hello-garbage");
        let address = fake_bridge(Some("HTTP/1.1 400 Bad Request".into()));
        write_endpoint(&dir, &address.to_string());
        let error = endpoint_reachable(&dir).expect_err("a foreign protocol is not a bridge");
        assert!(error.contains("not a protocol message"), "{error}");
        cleanup(&dir);
    }

    #[test]
    fn a_dead_or_absent_endpoint_is_not_reachable() {
        let dir = crate::agent::tests::test_dir("host-unreachable");
        // No descriptor yet (a first run).
        let error = endpoint_reachable(&dir).expect_err("a missing descriptor is not a bridge");
        assert!(error.contains("no bridge descriptor"), "{error}");

        // A descriptor whose port was closed again: the crashed-host case.
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        drop(listener);
        write_endpoint(&dir, &address.to_string());
        let error = endpoint_reachable(&dir).expect_err("a closed port is not a bridge");
        assert!(error.contains("nothing accepts connections"), "{error}");

        // A descriptor that points off the loopback interface is refused
        // before any connection is attempted.
        write_endpoint(&dir, "10.255.255.1:4321");
        let error = endpoint_reachable(&dir).expect_err("a remote address is refused");
        assert!(error.contains("not loopback"), "{error}");

        // A descriptor for a protocol this build cannot speak is refused
        // without connecting.
        write_descriptor(&dir, "127.0.0.1:1", protocol::PROTOCOL_VERSION + 1, 0);
        let error = endpoint_reachable(&dir).expect_err("a foreign protocol is refused");
        assert!(error.contains("speaks protocol"), "{error}");

        cleanup(&dir);
    }

    #[test]
    fn a_descriptor_naming_a_dead_pid_is_stale() {
        let dir = crate::agent::tests::test_dir("host-stale-pid");
        // A child that has been reaped: its pid is gone.
        let mut child = if cfg!(windows) {
            Command::new("cmd")
                .args(["/C", "exit"])
                .spawn()
                .expect("a short-lived child")
        } else {
            Command::new("true").spawn().expect("a short-lived child")
        };
        let pid = child.id();
        child.wait().expect("reaped");
        if process_alive(pid) {
            // The pid was reused before we could look at it; nothing to test.
            cleanup(&dir);
            return;
        }
        write_descriptor(&dir, "127.0.0.1:9", protocol::PROTOCOL_VERSION, pid);
        let error = endpoint_reachable(&dir).expect_err("a dead pid is not a bridge");
        assert!(error.contains("not running"), "{error}");
        cleanup(&dir);
    }

    #[test]
    fn this_process_is_alive() {
        assert!(process_alive(std::process::id()));
    }

    #[test]
    fn a_reachable_endpoint_wins_over_a_bundled_daemon() {
        let dir = crate::agent::tests::test_dir("host-decide-external");
        let address = fake_bridge(Some(hello(protocol::PROTOCOL_VERSION, "tcp")));
        write_endpoint(&dir, &address.to_string());
        let srsd = dir.join(SRSD_FILE_NAME);
        fs::write(&srsd, b"not really a daemon").expect("fake srsd");

        assert_eq!(
            decide(endpoint_reachable(&dir), Some(&srsd), true),
            Decision::UseExternal(address),
            "an already serving bridge must be adopted, never duplicated"
        );
        cleanup(&dir);
    }

    #[test]
    fn without_a_daemon_the_bridge_runs_in_process() {
        let dir = crate::agent::tests::test_dir("host-decide-in-process");
        assert_eq!(
            decide(endpoint_reachable(&dir), None, true),
            Decision::InProcess
        );

        // A path that does not exist (development builds ship no srsd) is the
        // same case as no path at all.
        let missing = dir.join(SRSD_FILE_NAME);
        assert_eq!(
            decide(endpoint_reachable(&dir), Some(&missing), true),
            Decision::InProcess
        );
        cleanup(&dir);
    }

    #[test]
    fn an_unserved_endpoint_with_a_daemon_beside_the_app_is_spawned() {
        let dir = crate::agent::tests::test_dir("host-decide-spawn");
        fs::create_dir_all(&dir).expect("temporary directory");
        let srsd = dir.join(SRSD_FILE_NAME);
        fs::write(&srsd, b"not really a daemon").expect("fake srsd");
        assert_eq!(
            decide(endpoint_reachable(&dir), Some(&srsd), true),
            Decision::Spawn(srsd.clone())
        );
        // A build that may not spawn (a debug build without
        // SRSD_SPAWN_IN_DEV=1) serves in-process even though the sidecar is
        // there, so a leftover development `srsd` is never adopted.
        assert_eq!(
            decide(endpoint_reachable(&dir), Some(&srsd), false),
            Decision::InProcess
        );
        cleanup(&dir);
    }

    #[test]
    fn only_release_builds_or_an_explicit_opt_in_may_spawn_the_sidecar() {
        assert!(spawn_allowed(false, false), "release builds always spawn");
        assert!(spawn_allowed(false, true));
        assert!(
            !spawn_allowed(true, false),
            "a debug build spawns nothing by default"
        );
        assert!(
            spawn_allowed(true, true),
            "SRSD_SPAWN_IN_DEV=1 opts a debug build in"
        );
        // The build this test runs in (a debug test binary unless the profile
        // says otherwise) follows the same policy. Skipped when the caller set
        // the opt-in, so a developer environment does not fail the test.
        if std::env::var_os("SRSD_SPAWN_IN_DEV").is_none() {
            assert_eq!(spawn_allowed_in_this_build(), !cfg!(debug_assertions));
        }
    }

    #[test]
    fn adopting_an_external_bridge_never_stops_it() {
        let dir = crate::agent::tests::test_dir("host-external-teardown");
        let address = fake_bridge(Some(hello(protocol::PROTOCOL_VERSION, "tcp")));
        let endpoint = write_endpoint(&dir, &address.to_string());
        let token = dir
            .join(crate::agent::AGENT_DIR)
            .join(crate::agent::TOKEN_FILE);
        fs::write(&token, "secret\n").expect("token");

        let state = Arc::new(AppState::default());
        let launch = start(state, &dir);
        assert_eq!(launch.owner, BridgeOwner::External, "{}", launch.detail);
        assert_eq!(launch.address, Some(address));
        assert_eq!(owner(), BridgeOwner::External);

        // App exit: the descriptor and token belong to the external host.
        shutdown();
        assert!(
            endpoint.is_file(),
            "an external descriptor must survive app exit"
        );
        assert!(token.is_file(), "an external token must survive app exit");
        assert!(
            log_path(&dir).is_file(),
            "lifecycle decisions must be logged"
        );

        cleanup(&dir);
    }
}
