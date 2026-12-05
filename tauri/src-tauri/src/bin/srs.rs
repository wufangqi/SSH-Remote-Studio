//! `srs` — local agent bridge CLI.
//!
//! The implementation lives in [`srs_tauri::agent::cli`] so the whole command
//! surface can be exercised in-process by the test suite; this wrapper only
//! forwards argv and process streams.

use std::io::Write;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut stdout = std::io::stdout();
    let mut stderr = std::io::stderr();
    match srs_tauri::agent::cli::run(&args, &mut stdout, &mut stderr) {
        Ok(code) => ExitCode::from(code),
        Err(message) => {
            let _ = writeln!(stderr, "srs: {message}");
            ExitCode::from(1)
        }
    }
}