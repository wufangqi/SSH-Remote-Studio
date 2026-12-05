//! `srsd` — headless host for the local agent bridge (M1b).
//!
//! The implementation lives in [`srs_tauri::agent::daemon`] so argument
//! parsing, data-directory resolution and the startup/shutdown path can be
//! exercised in-process by the test suite; this wrapper only forwards argv and
//! process streams. stdout is not a protocol channel: diagnostics go to stderr.

use std::io::Write;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut stdout = std::io::stdout();
    let mut stderr = std::io::stderr();
    match srs_tauri::agent::daemon::run(&args, &mut stdout, &mut stderr) {
        Ok(code) => ExitCode::from(code),
        Err(message) => {
            let _ = writeln!(stderr, "srsd: {message}");
            ExitCode::from(1)
        }
    }
}
