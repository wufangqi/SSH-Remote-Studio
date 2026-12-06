//! Headless `srsd` integration smoke (M1b-1).
//!
//! These tests run the real binaries (`CARGO_BIN_EXE_srsd`, `CARGO_BIN_EXE_srs`)
//! against a temporary data directory, so endpoint discovery, the bridge
//! instance lock and the shutdown cleanup are exercised end to end instead of
//! through the library only.
//!
//! `SRS_DATA_DIR` is only ever set on child processes; the tests never mutate
//! the test process environment, so they can run in parallel. The two tests
//! that start an in-process bridge share the process-global agent handle and are
//! serialized by [`BRIDGE`].

use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SRSD: &str = env!("CARGO_BIN_EXE_srsd");
const SRS: &str = env!("CARGO_BIN_EXE_srs");

static BRIDGE: Mutex<()> = Mutex::new(());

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
        // Build output, not the system temp directory: the test harness may be
        // started from a shell whose TEMP is a MSYS path, and the Windows temp
        // directory is not always writable for the sandboxed test process.
        let base = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/srsd-tests");
        fs::create_dir_all(&base).expect("the test data root must be creatable");
        let path = base.join(format!("srsd-{label}-{}-{unique}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn agent_dir(&self) -> PathBuf {
        self.path.join("agent")
    }

    fn endpoint(&self) -> PathBuf {
        self.agent_dir().join("endpoint.json")
    }

    fn token(&self) -> PathBuf {
        self.agent_dir().join("token")
    }
}

impl Drop for TempDataDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Kill a child that is still alive when a test unwinds, so a failed assertion
/// cannot leave a bridge process holding the temporary directory.
struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn spawn(mut command: Command) -> Self {
        Self {
            child: Some(command.spawn().expect("srsd must spawn")),
        }
    }

    fn child(&mut self) -> &mut Child {
        self.child.as_mut().expect("child is present")
    }

    fn take(mut self) -> Child {
        self.child.take().expect("child is present")
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            if child.try_wait().ok().flatten().is_none() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn srsd_command(data_dir: &Path) -> Command {
    let mut command = Command::new(SRSD);
    command
        .arg("--data-dir")
        .arg(data_dir)
        .env_remove("SRS_DATA_DIR")
        .env_remove("SRS_AGENT_ENDPOINT")
        .env_remove("SRS_AGENT_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn path_arg(path: &Path) -> &str {
    path.to_str().expect("the test data directory is UTF-8")
}

/// The stop request the daemon polls for.
fn stop_file(data_dir: &Path) -> PathBuf {
    data_dir
        .join("agent")
        .join(srs_tauri::agent::daemon::STOP_FILE)
}

/// Ask the daemon serving `data_dir` to stop, as an operator would from a
/// second shell (the only portable stop on Windows without a console).
fn run_srsd_stop(data_dir: &Path) -> Output {
    run_binary(SRSD, &["--stop", "--data-dir", path_arg(data_dir)])
}

fn run_binary(binary: &str, args: &[&str]) -> Output {
    Command::new(binary)
        .args(args)
        .env_remove("SRS_DATA_DIR")
        .env_remove("SRS_AGENT_ENDPOINT")
        .env_remove("SRS_AGENT_TOKEN")
        .stdin(Stdio::null())
        .output()
        .expect("binary must run")
}

fn run_srs(data_dir: &Path, args: &[&str]) -> Output {
    Command::new(SRS)
        .args(args)
        .env("SRS_DATA_DIR", data_dir)
        .env_remove("SRS_AGENT_ENDPOINT")
        .env_remove("SRS_AGENT_TOKEN")
        // `hosts list` never opens the platform keyring (the headless store
        // only configures the overflow directory), so Linux CI needs no Secret
        // Service. The switch is inert for a release-profile binary but keeps a
        // smoke-bin build of the same flow off the keyring as well.
        .env("SRS_TAURI_TEST_MOCK_KEYRING", "1")
        .stdin(Stdio::null())
        .output()
        .expect("srs must run")
}

fn wait_with_deadline(child: &mut Child, limit: Duration) -> ExitStatus {
    let deadline = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait().expect("try_wait must work") {
            return status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("srsd did not exit within {limit:?}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Drain whatever a child that already exited wrote to its pipes.
fn collect_output(child: &mut Child) -> String {
    let mut text = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut text);
    }
    text.push_str("\n-- stderr --\n");
    if let Some(mut stderr) = child.stderr.take() {
        let _ = stderr.read_to_string(&mut text);
    }
    text
}

/// Wait for the descriptor and for a listener that actually accepts connections,
/// so the CLI cannot race the bind.
fn wait_for_endpoint(data_dir: &Path, child: &mut Child) {
    let endpoint = data_dir.join("agent").join("endpoint.json");
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(status) = child.try_wait().expect("try_wait must work") {
            let output = collect_output(child);
            panic!("srsd exited ({status}) before publishing its endpoint\n{output}");
        }
        if let Ok(bytes) = fs::read(&endpoint) {
            let descriptor: serde_json::Value =
                serde_json::from_slice(&bytes).expect("endpoint.json must be JSON");
            assert_eq!(descriptor["transport"], "tcp");
            let address = descriptor["address"]
                .as_str()
                .expect("endpoint address must be a string");
            assert!(
                address.starts_with("127.0.0.1:"),
                "the bridge must stay on loopback: {address}"
            );
            if TcpStream::connect(address).is_ok() {
                // The descriptor is published by rename, so no temporary file
                // survives a successful publication.
                let temp = data_dir.join("agent").join("endpoint.tmp");
                assert!(
                    !temp.exists(),
                    "the descriptor must be renamed into place, not written in place: {}",
                    temp.display()
                );
                return;
            }
        }
        assert!(
            Instant::now() < deadline,
            "srsd did not publish a reachable {}",
            endpoint.display()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
fn terminate_gracefully(child: &mut Child) {
    // SIGTERM, so the daemon's own cleanup path runs (Child::kill would send
    // SIGKILL and leave the descriptor behind).
    let status = Command::new("kill")
        .arg("-TERM")
        .arg(child.id().to_string())
        .status()
        .expect("kill must run");
    assert!(status.success(), "kill -TERM failed: {status}");
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if child.try_wait().expect("try_wait must work").is_some() {
            return;
        }
        assert!(Instant::now() < deadline, "srsd did not exit after SIGTERM");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn srsd_help_version_and_usage_errors() {
    let help = run_binary(SRSD, &["--help"]);
    assert!(help.status.success(), "{:?}", help.status);
    let text = String::from_utf8_lossy(&help.stdout);
    assert!(text.contains("srsd"), "{text}");
    assert!(text.contains("--data-dir"), "{text}");
    assert!(text.contains("--stop"), "{text}");
    assert!(text.contains("SRS_DATA_DIR"), "{text}");
    assert!(
        help.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&help.stderr)
    );

    let version = run_binary(SRSD, &["--version"]);
    assert!(version.status.success(), "{:?}", version.status);
    let text = String::from_utf8_lossy(&version.stdout);
    assert!(text.trim().starts_with("srsd "), "{text}");

    let missing = run_binary(SRSD, &["--data-dir"]);
    assert!(!missing.status.success(), "a missing value must fail");
    assert!(
        String::from_utf8_lossy(&missing.stderr).contains("--data-dir needs a directory"),
        "{}",
        String::from_utf8_lossy(&missing.stderr)
    );

    let unknown = run_binary(SRSD, &["--serve"]);
    assert!(!unknown.status.success(), "an unknown option must fail");
    assert!(
        String::from_utf8_lossy(&unknown.stderr).contains("unknown option"),
        "{}",
        String::from_utf8_lossy(&unknown.stderr)
    );
}

#[test]
fn srsd_process_serves_the_bridge_headless() {
    let dir = TempDataDir::new("headless");
    let mut guard = ChildGuard::spawn(srsd_command(dir.path()));
    wait_for_endpoint(dir.path(), guard.child());
    assert!(dir.endpoint().is_file(), "the descriptor must be published");
    assert!(dir.token().is_file(), "the token must be published");

    // The real CLI resolves the descriptor through SRS_DATA_DIR and speaks to
    // the daemon exactly as it speaks to the app.
    let output = run_srs(dir.path(), &["hosts", "list"]);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "srs hosts list failed: {stderr}");
    assert!(stdout.starts_with("ID\tNAME\tENDPOINT"), "{stdout}");
    assert_eq!(stdout.trim_end().lines().count(), 1, "{stdout}");

    let output = run_srs(dir.path(), &["hosts", "list", "--json"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let json: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("--json output must be JSON");
    assert_eq!(json["hosts"].as_array().map(Vec::len), Some(0));

    #[cfg(unix)]
    {
        let mut child = guard.take();
        terminate_gracefully(&mut child);
        let output = child.wait_with_output().expect("output must be readable");
        assert!(
            output.status.success(),
            "SIGTERM must be a clean exit: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !dir.endpoint().exists() && !dir.token().exists(),
            "srsd must remove its descriptor/token on exit"
        );

        // The removed descriptor must look gone, not point at a dead port.
        let gone = Command::new(SRS)
            .args(["hosts", "list"])
            .env_remove("SRS_DATA_DIR")
            .env("SRS_AGENT_ENDPOINT", dir.endpoint())
            .env_remove("SRS_AGENT_TOKEN")
            .stdin(Stdio::null())
            .output()
            .expect("srs must run");
        assert!(!gone.status.success(), "a removed descriptor must fail");
    }
    #[cfg(not(unix))]
    {
        // Windows has no portable way to deliver Ctrl+C to this child, so the
        // supported stop is the request file; it must also be a clean exit.
        let stop = run_srsd_stop(dir.path());
        assert!(
            stop.status.success(),
            "{}",
            String::from_utf8_lossy(&stop.stderr)
        );
        let status = wait_with_deadline(guard.child(), Duration::from_secs(30));
        assert!(status.success(), "a stop request must be a clean exit");
        assert!(
            !dir.endpoint().exists() && !dir.token().exists(),
            "srsd must remove its descriptor/token on exit"
        );
        let mut child = guard.take();
        let _ = child.wait();
    }
}

#[test]
fn srsd_stop_cleans_up_a_running_daemon_cross_platform() {
    let dir = TempDataDir::new("stop");
    let mut guard = ChildGuard::spawn(srsd_command(dir.path()));
    wait_for_endpoint(dir.path(), guard.child());

    let stop = run_srsd_stop(dir.path());
    assert!(
        stop.status.success(),
        "srsd --stop failed: {}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(
        String::from_utf8_lossy(&stop.stdout).contains("stopped"),
        "{}",
        String::from_utf8_lossy(&stop.stdout)
    );

    let status = wait_with_deadline(guard.child(), Duration::from_secs(30));
    let child = guard.take();
    let output = child.wait_with_output().expect("output must be readable");
    assert!(
        status.success(),
        "a stop request must be a clean exit: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !dir.endpoint().exists() && !dir.token().exists(),
        "srsd must remove its descriptor/token after --stop"
    );
    assert!(
        !stop_file(dir.path()).exists(),
        "srsd must remove the stop request it acted on"
    );

    // Once stopped, a second request is a no-op instead of an error.
    let again = run_srsd_stop(dir.path());
    assert!(again.status.success(), "a repeated stop must be idempotent");
    assert!(
        String::from_utf8_lossy(&again.stdout).contains("not running"),
        "{}",
        String::from_utf8_lossy(&again.stdout)
    );
}

#[test]
fn srsd_stop_on_a_stale_endpoint_cleans_up_without_waiting() {
    let dir = TempDataDir::new("stop-stale-endpoint");
    fs::create_dir_all(dir.agent_dir()).expect("the agent directory must be creatable");
    // A descriptor nothing listens on is what a crashed daemon leaves behind:
    // take a port, release it, and publish it as the endpoint address.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a probe port must be available")
        .port();
    fs::write(
        dir.endpoint(),
        format!(
            r#"{{"transport":"tcp","address":"127.0.0.1:{port}","protocol":1,"pid":0,"tokenFile":"token"}}"#
        ),
    )
    .expect("the descriptor must be writable");
    fs::write(dir.token(), b"0123456789abcdef").expect("the token must be writable");
    fs::write(stop_file(dir.path()), b"stop\n").expect("the request must be writable");

    let started = Instant::now();
    let stop = run_srsd_stop(dir.path());
    let elapsed = started.elapsed();
    let stdout = String::from_utf8_lossy(&stop.stdout).to_string();
    assert!(
        stop.status.success(),
        "a stale descriptor must not fail the stop: {stdout}{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(
        stdout.contains("not running (stale descriptor removed)"),
        "{stdout}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "a stale descriptor must not be waited out: {elapsed:?}"
    );
    assert!(
        !dir.endpoint().exists(),
        "the stale descriptor must be removed"
    );
    assert!(!dir.token().exists(), "the stale token must be removed");
    assert!(
        !stop_file(dir.path()).exists(),
        "the leftover request must be removed"
    );

    // The next stop (and the installer hook that runs it) finds a clean state.
    let again = run_srsd_stop(dir.path());
    assert!(again.status.success(), "a repeated stop must be idempotent");
    assert!(
        String::from_utf8_lossy(&again.stdout).contains("not running"),
        "{}",
        String::from_utf8_lossy(&again.stdout)
    );
}

#[test]
fn srsd_stop_without_a_running_daemon_is_idempotent() {
    let dir = TempDataDir::new("stop-idle");
    let stop = run_srsd_stop(dir.path());
    assert!(stop.status.success(), "a stop without a daemon must succeed");
    assert!(
        String::from_utf8_lossy(&stop.stdout).contains("not running"),
        "{}",
        String::from_utf8_lossy(&stop.stdout)
    );
    assert!(
        !dir.agent_dir().exists(),
        "a lookup that finds nothing must not create the data directory"
    );
}

#[test]
fn a_leftover_stop_request_does_not_stop_a_new_daemon() {
    let dir = TempDataDir::new("stop-stale");
    fs::create_dir_all(dir.agent_dir()).expect("the agent directory must be creatable");
    fs::write(stop_file(dir.path()), b"stop\n").expect("the request must be writable");

    let mut guard = ChildGuard::spawn(srsd_command(dir.path()));
    wait_for_endpoint(dir.path(), guard.child());
    // Give the daemon several poll intervals to act on the stale request; it
    // must still be serving instead.
    for _ in 0..8 {
        assert!(
            guard.child().try_wait().expect("try_wait must work").is_none(),
            "a request left by a previous run must not stop a new daemon"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(
        !stop_file(dir.path()).exists(),
        "the stale request must be discarded once the daemon owns the bridge"
    );
    assert!(dir.endpoint().is_file(), "the descriptor must still be published");

    let stop = run_srsd_stop(dir.path());
    assert!(
        stop.status.success(),
        "{}",
        String::from_utf8_lossy(&stop.stderr)
    );
    let status = wait_with_deadline(guard.child(), Duration::from_secs(30));
    assert!(status.success(), "a stop request must be a clean exit");
    let _child = guard.take();
    assert!(!dir.endpoint().exists() && !dir.token().exists());
}

#[test]
fn stopping_the_headless_bridge_removes_its_descriptor() {
    let _serial = BRIDGE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDataDir::new("shutdown");

    let bridge = srs_tauri::agent::daemon::start(dir.path()).expect("the bridge must start");
    assert!(bridge.address().ip().is_loopback());
    assert!(dir.endpoint().is_file());
    assert!(dir.token().is_file());

    let output = run_srs(dir.path(), &["hosts", "list"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    // The binary's exit path (agent::shutdown) must clean up after itself.
    srs_tauri::agent::shutdown();
    assert!(!dir.endpoint().exists(), "the descriptor must be removed");
    assert!(!dir.token().exists(), "the token must be removed");
}

#[test]
fn a_second_bridge_is_refused_without_touching_the_endpoint() {
    let _serial = BRIDGE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDataDir::new("lock");

    let _bridge = srs_tauri::agent::daemon::start(dir.path()).expect("the bridge must start");
    let endpoint_before = fs::read(dir.endpoint()).expect("descriptor must be readable");
    let token_before = fs::read(dir.token()).expect("token must be readable");

    let mut guard = ChildGuard::spawn(srsd_command(dir.path()));
    let status = wait_with_deadline(guard.child(), Duration::from_secs(60));
    let child = guard.take();
    let output = child.wait_with_output().expect("output must be readable");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!status.success(), "the second bridge must fail: {stderr}");
    assert_eq!(status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("already serves the agent bridge"),
        "the lock error must be explicit: {stderr}"
    );
    assert!(
        !stderr.contains("serving the local agent bridge"),
        "the second bridge must not report that it serves: {stderr}"
    );

    // The running bridge keeps its endpoint and token untouched.
    assert_eq!(
        fs::read(dir.endpoint()).expect("descriptor must still exist"),
        endpoint_before
    );
    assert_eq!(
        fs::read(dir.token()).expect("token must still exist"),
        token_before
    );

    srs_tauri::agent::shutdown();
    assert!(!dir.endpoint().exists());
    assert!(!dir.token().exists());
}
