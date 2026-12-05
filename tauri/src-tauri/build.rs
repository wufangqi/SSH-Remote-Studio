use std::path::PathBuf;

fn main() {
    // The sidecar requirement depends on this flag, so the app build must not
    // reuse a build-script result produced by `scripts/build-agent-cli.cjs`.
    println!("cargo:rerun-if-env-changed=SRS_AGENT_CLI_BUILD");
    allow_missing_agent_cli_sidecar();
    tauri_build::build()
}

/// `bundle > externalBin` makes `tauri-build` copy `binaries/srs-<triple>[.exe]`
/// next to the compiled binary and fail hard when it is not there. Two builds
/// legitimately cannot provide it:
///
/// * `scripts/build-agent-cli.cjs` compiles the `srs` bin itself; that build
///   runs this same build script, so requiring the sidecar there would be a
///   cycle (it sets `SRS_AGENT_CLI_BUILD=1` to say so);
/// * debug builds (`cargo check`, `cargo test`, `cargo run`) never bundle, so
///   developers and the CI test job need no prebuilt sidecar.
///
/// A release build that is bundled keeps the hard error: shipping an installer
/// without `srs` would leave the local terminal without the agent CLI.
fn allow_missing_agent_cli_sidecar() {
    let building_agent_cli = std::env::var_os("SRS_AGENT_CLI_BUILD").is_some();
    if !building_agent_cli && std::env::var("PROFILE").as_deref() != Ok("debug") {
        return;
    }
    // Never override a `tauri build --config ...` merge: that would drop the
    // platform configuration the CLI injected.
    if std::env::var_os("TAURI_CONFIG").is_some() {
        return;
    }
    let Some(sidecar) = sidecar_path() else {
        return;
    };
    if sidecar.is_file() {
        return;
    }
    std::env::set_var("TAURI_CONFIG", r#"{"bundle":{"externalBin":[]}}"#);
}

fn sidecar_path() -> Option<PathBuf> {
    let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR")?);
    let triple = std::env::var("TARGET").ok()?;
    let extension = if cfg!(windows) { ".exe" } else { "" };
    Some(
        manifest_dir
            .join("binaries")
            .join(format!("srs-{triple}{extension}")),
    )
}
