//! App-side `srsd` lifecycle (M1b-2) against the real binaries, no GUI.
//!
//! `host::start` normally derives the daemon from the app's own executable;
//! [`host::start_with_daemon`] injects the path instead, so these tests can
//! spawn the real `srsd` (or a stand-in that cannot start) and assert what the
//! app decides, what it logs and what app exit leaves behind.
//!
//! Both tests touch the process-global bridge authority (and one installs an
//! in-process bridge), so they are serialized by [`LIFECYCLE`].

use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use srs_tauri::agent::host::{self, BridgeOwner};
use srs_tauri::agent::protocol;
use srs_tauri::commands::AppState;

const SRSD: &str = env!("CARGO_BIN_EXE_srsd");

static LIFECYCLE: Mutex<()> = Mutex::new(());

fn lifecycle() -> std::sync::MutexGuard<'static, ()> {
    LIFECYCLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A throwaway data directory, removed on drop.
struct TempDataDir {
    path: PathBuf,
}

impl TempDataDir {
    fn new(label: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock")
            .as_millis();
        // Build output rather than the system temp directory: the test harness
        // may run at a lower integrity level than the Windows temp directory.
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("host-tests");
        std::fs::create_dir_all(&base).expect("the test data root must be creatable");
        let path = base.join(format!("host-{label}-{}-{unique}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("the test data directory must be creatable");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn endpoint(&self) -> PathBuf {
        self.path.join("agent").join("endpoint.json")
    }

    fn token(&self) -> PathBuf {
        self.path.join("agent").join("token")
    }
}

impl Drop for TempDataDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Stops the daemon serving `data_dir` when the test ends, including on an
/// assertion failure: a `srsd` left behind would hold the temporary directory
/// and the test harness' output pipe (Windows inherits it into the child), so
/// a failed run would hang the harness instead of reporting the failure.
struct StopOnDrop<'a> {
    data_dir: &'a Path,
}

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        let _ = Command::new(SRSD)
            .args(["--stop", "--data-dir", path_arg(self.data_dir)])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

fn path_arg(path: &Path) -> &str {
    path.to_str().expect("the test data directory is UTF-8")
}

/// Write `<data>/agent/endpoint.json` the way a bridge would, so the probe has
/// something to accept or reject. `pid` 0 skips the liveness check (the test
/// process is not the host named there).
fn write_descriptor(dir: &Path, address: &str, protocol_version: u32, pid: u32) {
    let agent_dir = dir.join("agent");
    std::fs::create_dir_all(&agent_dir).expect("agent dir");
    std::fs::write(
        agent_dir.join("endpoint.json"),
        format!(
            r#"{{"transport":"tcp","address":"{address}","protocol":{protocol_version},"pid":{pid},"tokenFile":"token"}}"#
        ),
    )
    .expect("descriptor");
}

/// The lifecycle log as text. The daemon writes UTF-8, but a stand-in program
/// may write its diagnostics in the OEM code page, so decoding is lossy.
fn lifecycle_log(data_dir: &Path) -> String {
    let path = data_dir.join("logs").join("srsd.log");
    let bytes = std::fs::read(&path)
        .unwrap_or_else(|error| panic!("the lifecycle log {} must exist: {error}", path.display()));
    String::from_utf8_lossy(&bytes).into_owned()
}

#[test]
fn the_app_spawns_the_daemon_and_leaves_it_serving_after_exit() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("spawn");

    let launch = host::start_with_daemon(
        Arc::new(AppState::default()),
        dir.path(),
        Some(PathBuf::from(SRSD)),
    );
    let _stop = StopOnDrop {
        data_dir: dir.path(),
    };
    assert_eq!(launch.owner, BridgeOwner::External, "{}", launch.detail);
    let address = launch.address.expect("a spawned daemon has an address");
    assert_eq!(
        host::owner(),
        BridgeOwner::External,
        "ownership is recorded for teardown"
    );
    assert!(
        dir.endpoint().is_file(),
        "the daemon publishes its descriptor"
    );
    assert!(dir.token().is_file(), "the daemon publishes its token");
    assert!(
        TcpStream::connect(address).is_ok(),
        "the spawned daemon must answer on {address}"
    );

    // App exit: the daemon keeps serving, and its files are not the app's to
    // delete (shutdown must be a no-op for an external bridge).
    host::shutdown();
    assert!(
        dir.endpoint().is_file(),
        "app exit must not remove the daemon's descriptor"
    );
    assert!(
        dir.token().is_file(),
        "app exit must not remove the daemon's token"
    );
    assert!(
        TcpStream::connect(address).is_ok(),
        "the daemon must keep serving after the app exits"
    );

    // stdout/stderr landed in logs/srsd.log, and the token never does.
    let log = lifecycle_log(dir.path());
    let served = std::path::absolute(dir.path())
        .expect("the data directory must resolve")
        .display()
        .to_string();
    assert!(log.contains("srsd"), "{log:?}");
    assert!(
        log.contains(&served),
        "the daemon must log the data directory it serves: expected {served:?} in {log:?}"
    );
    let token = std::fs::read_to_string(dir.token())
        .expect("token")
        .trim()
        .to_string();
    assert!(!token.is_empty());
    assert!(
        !log.contains(&token),
        "the log must never contain the endpoint token"
    );

    // Stop what this test started (`srsd --stop` is the portable stop).
    let stop = Command::new(SRSD)
        .args(["--stop", "--data-dir", path_arg(dir.path())])
        .output()
        .expect("srsd --stop must run");
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );

    // `--stop` waits for the descriptor, so the daemon is gone for good.
    assert!(
        !dir.endpoint().exists(),
        "a stopped daemon removes its descriptor"
    );
    assert!(!dir.token().exists(), "a stopped daemon removes its token");

    // The daemon exited while the app was "running": the reaper must report it
    // instead of leaving the app convinced a bridge is there.
    let deadline = Instant::now() + Duration::from_secs(5);
    while host::owner() != BridgeOwner::Unavailable {
        assert!(
            Instant::now() < deadline,
            "the reaper must record the lost bridge, owner is {:?}",
            host::owner()
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    let log = lifecycle_log(dir.path());
    assert!(log.contains("no longer served"), "{log}");
}

#[test]
fn a_daemon_that_cannot_start_falls_back_to_the_in_process_bridge() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("fallback");
    // An empty file is not an executable: spawning it fails on every platform,
    // which is the "broken sidecar" case the fallback exists for.
    let broken = dir
        .path()
        .join(if cfg!(windows) { "srsd.exe" } else { "srsd" });
    std::fs::write(&broken, b"").expect("broken daemon stand-in");

    let launch = host::start_with_daemon(Arc::new(AppState::default()), dir.path(), Some(broken));
    assert_eq!(launch.owner, BridgeOwner::InProcess, "{}", launch.detail);
    let address = launch.address.expect("an in-process bridge has an address");
    assert_eq!(host::owner(), BridgeOwner::InProcess);
    assert!(
        dir.endpoint().is_file(),
        "the in-process bridge publishes its descriptor"
    );
    assert!(
        TcpStream::connect(address).is_ok(),
        "the fallback bridge must answer on {address}"
    );

    // App exit stops the bridge this process owns.
    host::shutdown();
    assert!(
        !dir.endpoint().exists(),
        "app exit removes an in-process descriptor"
    );
    assert!(
        !dir.token().exists(),
        "app exit removes an in-process token"
    );

    // The daemon attempt is still explained in the log.
    let log = lifecycle_log(dir.path());
    assert!(log.contains("falling back"), "{log}");
    assert!(log.contains("could not start"), "{log}");
}

/// An executable that accepts any argument and exits immediately, so it starts
/// successfully but never publishes an endpoint: the "spawned daemon that never
/// serves" case that must be noticed, killed and replaced by the fallback.
fn exiting_program() -> PathBuf {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:/Windows"));
        root.join("System32").join("whoami.exe")
    }
    #[cfg(unix)]
    {
        PathBuf::from("/usr/bin/false")
    }
}

#[test]
fn a_daemon_that_exits_without_serving_is_not_left_running() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("exited");
    let program = exiting_program();
    assert!(
        program.is_file(),
        "the stand-in program must exist: {}",
        program.display()
    );

    let launch = host::start_with_daemon(Arc::new(AppState::default()), dir.path(), Some(program));
    assert_eq!(launch.owner, BridgeOwner::InProcess, "{}", launch.detail);
    assert!(dir.endpoint().is_file());

    // The failure came from the child exiting, not from the startup timeout, so
    // the app did not wait the full window before falling back.
    let log = lifecycle_log(dir.path());
    assert!(log.contains("exited"), "{log}");
    assert!(log.contains("falling back"), "{log}");

    host::shutdown();
    assert!(!dir.endpoint().exists() && !dir.token().exists());
}

#[test]
fn an_already_serving_daemon_is_adopted_without_spawning() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("adopt");
    // Start the daemon the way an operator would, then let the app find it.
    let mut daemon = Command::new(SRSD)
        .arg("--data-dir")
        .arg(dir.path())
        .env("SRS_DATA_DIR", dir.path())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("srsd must spawn");
    let _stop = StopOnDrop {
        data_dir: dir.path(),
    };
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if host::endpoint_reachable(dir.path()).is_ok() {
            break;
        }
        assert!(
            daemon.try_wait().expect("try_wait").is_none(),
            "the daemon exited before publishing its endpoint"
        );
        assert!(
            Instant::now() < deadline,
            "the daemon did not publish a reachable endpoint"
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    let launch = host::start_with_daemon(
        Arc::new(AppState::default()),
        dir.path(),
        Some(PathBuf::from(SRSD)),
    );
    assert_eq!(launch.owner, BridgeOwner::External, "{}", launch.detail);
    let address = launch.address.expect("the adopted bridge has an address");
    assert!(TcpStream::connect(address).is_ok());
    // The app adopted the running bridge instead of starting a second one.
    let log = lifecycle_log(dir.path());
    assert!(log.contains("already publishes"), "{log}");
    assert!(
        !log.contains("starting "),
        "no second daemon may be spawned: {log}"
    );
    // Adoption leaves the descriptor alone; only a stop request ends it.
    host::shutdown();
    assert!(dir.endpoint().is_file());

    let stop = Command::new(SRSD)
        .args(["--stop", "--data-dir", path_arg(dir.path())])
        .output()
        .expect("srsd --stop must run");
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    let _ = daemon.wait();
}

#[test]
fn a_stale_descriptor_pointing_at_a_stranger_is_not_adopted() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("stale");
    let _stop = StopOnDrop {
        data_dir: dir.path(),
    };
    // A port that accepts connections but never says hello: the "crashed host
    // left a descriptor and the port was reused by an unrelated process" case.
    // The listener stays bound for the whole test, so only the probe's hello
    // check can tell it apart from a bridge.
    let stranger = std::net::TcpListener::bind("127.0.0.1:0").expect("stranger listener");
    let stale = stranger.local_addr().expect("address");
    write_descriptor(
        dir.path(),
        &stale.to_string(),
        protocol::PROTOCOL_VERSION,
        0,
    );

    let error =
        host::endpoint_reachable(dir.path()).expect_err("a silent listener is not a bridge");
    assert!(error.contains("hello"), "{error}");

    let launch = host::start_with_daemon(
        Arc::new(AppState::default()),
        dir.path(),
        Some(PathBuf::from(SRSD)),
    );
    assert_eq!(launch.owner, BridgeOwner::External, "{}", launch.detail);
    let address = launch.address.expect("the spawned daemon has an address");
    assert_ne!(address, stale, "the stale address must not be adopted");
    assert!(
        TcpStream::connect(address).is_ok(),
        "the spawned daemon must answer on {address}"
    );

    let log = lifecycle_log(dir.path());
    assert!(
        log.contains("hello"),
        "the probe's reason must be logged: {log}"
    );
    assert!(log.contains("starting "), "{log}");

    host::shutdown();
    assert!(
        dir.endpoint().is_file(),
        "the spawned daemon keeps its descriptor"
    );
}

#[test]
fn a_descriptor_from_another_protocol_falls_back_with_the_reason() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("old-protocol");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
    let address = listener.local_addr().expect("address");
    // A previous host with a different wire version: the app must not adopt it,
    // and the fallback must say why instead of "no bridge".
    write_descriptor(
        dir.path(),
        &address.to_string(),
        protocol::PROTOCOL_VERSION + 1,
        0,
    );

    let launch =
        host::start_with_daemon_and_spawn(Arc::new(AppState::default()), dir.path(), None, true);
    assert_eq!(launch.owner, BridgeOwner::InProcess, "{}", launch.detail);
    assert_eq!(host::owner(), BridgeOwner::InProcess);

    let log = lifecycle_log(dir.path());
    assert!(log.contains("speaks protocol"), "{log}");
    assert!(log.contains("srsd --stop"), "{log}");
    assert!(log.contains("in-process bridge serving"), "{log}");

    host::shutdown();
    assert!(
        !dir.endpoint().exists() && !dir.token().exists(),
        "app exit removes an in-process descriptor and token"
    );
}

#[test]
fn a_development_build_does_not_spawn_the_daemon_without_consent() {
    let _lifecycle = lifecycle();
    let dir = TempDataDir::new("no-dev-spawn");
    // The real daemon is available, but this "development build" may not spawn
    // it: a leftover debug sidecar must not serve the data directory.
    let launch = host::start_with_daemon_and_spawn(
        Arc::new(AppState::default()),
        dir.path(),
        Some(PathBuf::from(SRSD)),
        false,
    );
    assert_eq!(launch.owner, BridgeOwner::InProcess, "{}", launch.detail);
    let log = lifecycle_log(dir.path());
    assert!(log.contains("not started in a development build"), "{log}");
    assert!(log.contains("SRSD_SPAWN_IN_DEV=1"), "{log}");
    assert!(
        !log.contains("starting "),
        "no daemon may be spawned: {log}"
    );

    host::shutdown();
    assert!(!dir.endpoint().exists() && !dir.token().exists());
}

#[test]
fn the_spawn_policy_follows_the_build_and_the_explicit_opt_in() {
    // The test binary is a debug build unless the profile says otherwise, so
    // the policy must be "no" here unless the caller opted in explicitly.
    if std::env::var_os("SRSD_SPAWN_IN_DEV").is_none() {
        assert_eq!(
            host::spawn_allowed_in_this_build(),
            !cfg!(debug_assertions),
            "a debug build must not spawn the sidecar without SRSD_SPAWN_IN_DEV=1"
        );
    }
}
