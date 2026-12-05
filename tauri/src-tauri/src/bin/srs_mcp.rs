//! `srs-mcp` — Model Context Protocol server for SSH Remote Studio.
//!
//! The implementation lives in [`srs_tauri::agent::mcp`] so the whole protocol
//! can be exercised in-process by the test suite; this wrapper only forwards
//! argv and the process streams. stdout is the MCP channel, so the only thing
//! ever written there is the server's protocol JSON; failures go to stderr.

use std::io::{BufReader, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let stdin = std::io::stdin();
    let mut input = BufReader::new(stdin.lock());
    let mut stdout = std::io::stdout();
    let mut stderr = std::io::stderr();
    match srs_tauri::agent::mcp::run(&args, &mut input, &mut stdout, &mut stderr) {
        Ok(code) => ExitCode::from(code),
        Err(message) => {
            let _ = writeln!(stderr, "srs-mcp: {message}");
            ExitCode::from(1)
        }
    }
}
