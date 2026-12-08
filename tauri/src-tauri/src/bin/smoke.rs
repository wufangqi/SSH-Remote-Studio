use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use srs_tauri::commands::{self, AppState};
use srs_tauri::secrets;
use srs_tauri::terminal;
use srs_tauri::{
    smoke_configure_store, smoke_connect_request, ConnectRequest, ConnectionInput,
    ForwardDefinition, JumpConnect, JumpHost, JumpHostInput,
};
use srs_tauri::{smoke_delete_hostkey, smoke_hostkey_exists, smoke_overwrite_hostkey};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Debug, Deserialize)]
struct Endpoint {
    host: String,
    port: u16,
    username: String,
    password: String,
    #[serde(rename = "echoPort")]
    echo_port: u16,
    #[serde(rename = "userPrivateKey")]
    user_private_key: String,
    #[serde(rename = "rsaUserPrivateKey", default)]
    rsa_user_private_key: String,
    /// ProxyJump hops, outermost first. Each hop is an independent SSH server
    /// with its own credentials and host key.
    #[serde(default)]
    jumps: Vec<JumpEndpoint>,
    root: String,
}

#[derive(Debug, Deserialize)]
struct JumpEndpoint {
    host: String,
    port: u16,
    username: String,
    password: String,
    #[serde(rename = "userPrivateKey")]
    user_private_key: String,
    root: String,
}

struct ServerProcess(Child);
impl Drop for ServerProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Debug builds keep the whole suite in one flat async state machine, and
    // Windows starts the process with a 1 MiB main-thread stack. The suite is
    // large enough to overflow it, so poll it on a thread with a known stack
    // instead of relaxing any assertion.
    std::thread::Builder::new()
        .name("smoke-suite".into())
        .stack_size(16 * 1024 * 1024)
        .spawn(|| run().map_err(|error| error.to_string()))?
        .join()
        .map_err(|_| "smoke suite thread panicked")?
        .map_err(|message| -> Box<dyn std::error::Error> { message.into() })?;
    Ok(())
}

#[tokio::main]
async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let wrapper = manifest.join("../smoke-server.js");
    let mut child = ServerProcess(
        Command::new("node")
            .arg(wrapper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let mut lines = BufReader::new(child.0.stdout.take().expect("server stdout"));
    let mut line = String::new();
    lines.read_line(&mut line)?;
    let endpoint: Endpoint = serde_json::from_str(&line)?;
    let mut control = child.0.stdin.take().expect("server stdin");
    let unique = format!("srs-tauri:smoke:{}:{}", std::process::id(), endpoint.port);
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);
    for jump in &endpoint.jumps {
        let _ = smoke_delete_hostkey(&jump.host, jump.port);
    }
    let state = Arc::new(AppState::default());
    let store_dir = std::env::temp_dir().join(format!(
        "srs-tauri-smoke-store-{}-{}",
        std::process::id(),
        endpoint.port
    ));
    let _ = std::fs::remove_dir_all(&store_dir);
    smoke_configure_store(&state, &store_dir)?;
    let mut connection_id = None;
    let result = smoke(
        &state,
        &endpoint,
        &unique,
        &store_dir,
        &mut connection_id,
        &mut control,
    )
    .await;
    if let Some(id) = connection_id {
        let _ = commands::ssh_disconnect(&state, id).await;
    }
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);
    for jump in &endpoint.jumps {
        let _ = smoke_delete_hostkey(&jump.host, jump.port);
    }
    drop(child);
    let _ = std::fs::remove_dir_all(&endpoint.root);
    for jump in &endpoint.jumps {
        let _ = std::fs::remove_dir_all(&jump.root);
    }
    let _ = std::fs::remove_dir_all(&store_dir);
    let evidence = serde_json::json!({
        "status": if result.is_ok() { "pass" } else { "fail" },
        "checks": [
            "credential_manager_set_exists_read_delete",
            "password_auth_via_internal_secret",
            "private_key_auth",
            "rsa_private_key_auth",
            "large_rsa_private_key_persisted_encrypted",
            "rsa_login_with_stored_large_key",
            "strict_host_key_rejects_first_contact",
            "agent_error_is_explicit",
            "hostkey_prefix_rejected",
            "host_key_tofu_persisted",
            "changed_host_key_rejected",
            "sftp_list_read_write",
            "sftp_realpath_home_tilde_relative",
            "sftp_stat_and_write_metadata",
            "sftp_write_conflict_rejected",
            "sftp_write_conflict_forced_overwrite",
            "sftp_mkdir_recursive_and_conflict",
            "sftp_rename_and_overwrite",
            "sftp_remove_file_and_directory",
            "sftp_remove_directory_not_empty",
            "sftp_remove_tree_depth_limit_etreelimit",
            "sftp_remove_symlink_keeps_target",
            "sftp_list_directory_first_and_symlink",
            "sftp_upload_download_roundtrip",
            "sftp_upload_conflict_and_overwrite",
            "sftp_upload_abort_and_incomplete_cleanup",
            "sftp_upload_cleanup_on_disconnect",
            "sftp_download_validation",
            "sftp_read_isdir_and_etoolarge",
            "exec_echo_stdout_and_exit_code",
            "exec_stderr_and_nonzero_exit",
            "exec_timeout_etimedout_recovers",
            "exec_output_truncated",
            "exec_empty_command_validation",
            "exec_disconnected_not_found",
            "terminal_pty_echo_resize_exit",
            "terminal_multi_tab_limit_and_close_all",
            "image_read_limit_20mib",
            "forward_traffic_visible_before_disconnect",
            "read_limit_rejected",
            "sftp_write_limit_rejected",
            "auto_bind_port_survives_forward_save",
            "loopback_direct_tcpip_echo",
            "tunnel_stop",
            "tunnel_stop_terminates_active_connection",
            "disconnect_terminates_active_connection",
            "disconnect_start_race_no_orphans",
            "closed_session_reaped_and_reconnectable",
            "remote_forward_auto_port_echo",
            "remote_forward_stop_releases_port",
            "remote_forward_fixed_port",
            "remote_forward_reject_policy_error",
            "remote_forward_proxyjump_chain",
            "remote_forward_disconnect_cleanup",
            "dynamic_socks_ipv4_and_domain_echo",
            "dynamic_socks_missing_no_auth_method",
            "dynamic_socks_rejects_unsupported_command",
            "dynamic_socks_rejects_unsupported_address_type",
            "dynamic_socks_target_refused",
            "dynamic_socks_traffic_payload_only",
            "dynamic_socks_auto_port_and_idempotent_start",
            "dynamic_socks_stop_releases_port",
            "dynamic_socks_proxyjump_chain",
            "dynamic_socks_disconnect_cleanup",
            "forward_restore_on_reconnect",
            "forward_restore_disabled",
            "jump_one_hop_sftp_exec",
            "jump_two_hop_chain",
            "jump_key_auth",
            "jump_wrong_password_names_hop",
            "jump_host_key_per_hop",
            "jump_failure_no_session",
            "jump_disconnect_teardown",
            "jump_credentials_persisted_no_plaintext",
            "jump_validation_limits",
            "jump_clear_password"
        ]
    });
    println!("{}", serde_json::to_string_pretty(&evidence)?);
    result?;
    Ok(())
}

async fn smoke(
    state: &Arc<AppState>,
    endpoint: &Endpoint,
    credential_name: &str,
    store_dir: &std::path::Path,
    active_connection: &mut Option<String>,
    control: &mut ChildStdin,
) -> Result<(), Box<dyn std::error::Error>> {
    commands::credential_set(credential_name, "testpass")?;
    assert!(commands::credential_exists(credential_name)?);
    assert_eq!(secrets::get(credential_name)?, "testpass");

    let reserved = format!(
        "srs-tauri-internal:hostkey:v1:{}:{}",
        endpoint.host, endpoint.port
    );
    assert!(commands::credential_set(&reserved, "SHA256:attacker").is_err());
    assert!(commands::credential_delete(&reserved).is_err());
    assert!(commands::credential_exists(&reserved).is_err());

    let id = commands::ssh_connect(
        state,
        endpoint.host.clone(),
        endpoint.port,
        endpoint.username.clone(),
        String::new(),
        Some(credential_name.to_owned()),
    )
    .await?;
    *active_connection = Some(id.clone());
    assert!(smoke_hostkey_exists(&endpoint.host, endpoint.port)?);

    let entries = commands::sftp_list(state, id.clone(), "/".into()).await?;
    assert!(entries.iter().any(|entry| entry.name == "hello.txt"));
    let hello = commands::sftp_read(state, id.clone(), "/hello.txt".into(), None).await?;
    assert_eq!(
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&hello.base64)?)?,
        "hello from test server\n"
    );
    let hello_stat = commands::sftp_stat(state, id.clone(), "/hello.txt".into()).await?;
    assert_eq!(hello.mtime, hello_stat.mtime);
    assert_eq!(hello.mode, hello_stat.mode);
    let hello_metadata = serde_json::to_value(&hello)?;
    assert_eq!(
        hello_metadata["mtime"],
        serde_json::to_value(hello_stat.mtime)?
    );
    assert_eq!(
        hello_metadata["mode"],
        serde_json::to_value(hello_stat.mode)?
    );

    let home = commands::sftp_realpath(state, id.clone(), ".".into()).await?;
    assert_eq!(
        commands::sftp_realpath(state, id.clone(), "~".into()).await?,
        home
    );
    assert_eq!(
        commands::sftp_realpath(state, id.clone(), "~/hello.txt".into()).await?,
        format!("{}/hello.txt", home.trim_end_matches('/'))
    );
    assert_eq!(
        commands::sftp_realpath(state, id.clone(), "hello.txt".into()).await?,
        format!("{}/hello.txt", home.trim_end_matches('/'))
    );
    let stat = commands::sftp_stat(state, id.clone(), "/hello.txt".into()).await?;
    assert!(!stat.is_dir);
    assert_eq!(stat.size, "hello from test server\n".len() as u64);
    let stat_mtime = stat.mtime.expect("hello.txt mtime must be present");
    assert!(
        stat_mtime >= 1_000_000_000_000,
        "SFTP mtime must be milliseconds"
    );
    assert_eq!(stat_mtime % 1000, 0);
    assert!(stat.mode.is_some());

    let payload = b"Tauri v2 SFTP smoke\n";
    let write_result = commands::sftp_write(
        state,
        id.clone(),
        "/written.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(payload),
        None,
        None,
    )
    .await?;
    assert_eq!(write_result.size, payload.len() as u64);
    assert!(!write_result.is_dir);
    assert!(write_result.mtime.is_some());
    assert!(write_result.mode.is_some());
    let written = commands::sftp_read(state, id.clone(), "/written.txt".into(), None).await?;
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(written.base64)?,
        payload
    );

    // B2 remote exec: stdout, exit status, stderr, timeout, truncation and
    // validation against a real SSH session channel.
    assert!(
        commands::exec(state, id.clone(), "   ".into(), None, None)
            .await
            .unwrap_err()
            .contains("must not be empty"),
        "an empty command must be rejected as validation"
    );
    let echoed = commands::exec(state, id.clone(), "echo tauri-exec".into(), None, None).await?;
    assert_eq!(echoed.stdout, "tauri-exec\n");
    assert_eq!(echoed.code, Some(0));
    assert_eq!(echoed.signal, None);
    assert!(!echoed.truncated);
    assert!(echoed.stderr.is_empty());
    assert!(echoed.duration_ms < 30_000);

    // A nonzero exit code is a result, not an error.
    let exited = commands::exec(state, id.clone(), "exit 3".into(), None, None).await?;
    assert_eq!(exited.code, Some(3));
    assert!(exited.stdout.is_empty());

    let stderr = commands::exec(state, id.clone(), "stderr boom".into(), None, None).await?;
    assert_eq!(stderr.stderr, "boom\n");
    assert_eq!(stderr.code, Some(0));
    assert!(stderr.stdout.is_empty());

    // A bounded command that overruns reports ETIMEDOUT, and the same
    // connection must stay usable for the next exec afterwards.
    let timed_out = commands::exec(state, id.clone(), "sleep 5".into(), Some(200), None).await;
    let message = timed_out.expect_err("a sleeping command must time out");
    assert!(
        message.starts_with(commands::EXEC_TIMEOUT_CODE),
        "timeout must carry the ETIMEDOUT marker: {message}"
    );
    let recovered =
        commands::exec(state, id.clone(), "echo still-alive".into(), None, None).await?;
    assert_eq!(recovered.stdout, "still-alive\n");
    assert_eq!(recovered.code, Some(0));

    // stdout and stderr share the byte budget: the captured prefix is capped
    // and the command still runs to completion.
    let truncated =
        commands::exec(state, id.clone(), "yes 262144".into(), None, Some(1024)).await?;
    assert!(truncated.truncated, "output over the cap must be truncated");
    assert_eq!(truncated.stdout.len(), 1024);
    assert_eq!(truncated.code, Some(0));

    // Interactive terminals: real PTY + persistent shells over the same handle.
    // Each open is a new terminal id; two shells must be independent, closing
    // one must not affect the other, and the registry must be bounded.
    let (first, first_sink) = open_terminal(state, &id, 100, 30).await?;
    let (second, second_sink) = open_terminal(state, &id, 100, 30).await?;
    assert_ne!(first, second, "each open must create a new terminal id");
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&first_sink.out).contains("$ "))
            .await,
        "the first PTY shell must print its prompt"
    );
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&second_sink.out).contains("$ "))
            .await,
        "the second PTY shell must print its prompt"
    );

    terminal::terminal_write(state, first.clone(), "pwd\r\n".into()).await?;
    terminal::terminal_write(state, second.clone(), "pwd\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&first_sink.out).contains("\r\n/\r\n"))
            .await,
        "the first shell must stream its stdout"
    );
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&second_sink.out).contains("\r\n/\r\n"))
            .await,
        "the second shell must stream its stdout"
    );

    // Resize is per terminal: the first reports 120x40, the second keeps 100x30.
    let resized = terminal::terminal_resize(state, first.clone(), 120, 40).await?;
    assert_eq!((resized.cols, resized.rows), (120, 40));
    terminal::terminal_write(state, first.clone(), "resize\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&first_sink.out).contains("120x40"))
            .await,
        "a window-change must reach the resized shell"
    );
    terminal::terminal_write(state, second.clone(), "resize\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&second_sink.out).contains("100x30"))
            .await,
        "the other terminal keeps its own window size"
    );

    // A large shell burst (>4 KiB) must arrive intact with both markers.
    terminal::terminal_write(state, second.clone(), "emit-big 8192\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || {
            let text = terminal_text(&second_sink.out);
            text.contains("SRS-BIG-START") && text.contains("SRS-BIG-END")
        })
        .await,
        "a large PTY frame must arrive with both markers: {:?}",
        terminal_text(&second_sink.out)
    );

    // Exit + events for the first shell; the second stays usable.
    terminal::terminal_write(state, first.clone(), "exit 7\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || terminal_events(&first_sink.events)
            .iter()
            .any(|event| event["type"] == "exit" && event["code"].as_u64() == Some(7)))
        .await,
        "the shell exit status must arrive on the control channel"
    );
    assert!(
        wait_until(Duration::from_secs(5), || terminal_events(&first_sink.events)
            .iter()
            .any(|event| event["type"] == "closed" && event["reason"] == "remote"))
        .await,
        "EOF must report a remote terminal close"
    );
    terminal::terminal_close(state, first.clone()).await?;
    terminal::terminal_close(state, first.clone()).await?;
    terminal::terminal_write(state, second.clone(), "echo still-alive\r\n".into()).await?;
    assert!(
        wait_until(Duration::from_secs(5), || terminal_text(&second_sink.out).contains("still-alive\r\n"))
            .await,
        "closing one terminal must not affect another"
    );

    // The ninth terminal is rejected before any channel is opened.
    let mut extra = Vec::new();
    for _ in 0..7 {
        extra.push(open_terminal(state, &id, 80, 24).await?);
    }
    let ninth = open_terminal(state, &id, 80, 24).await;
    let rejection = match ninth {
        Ok((terminal_id, _sink)) => {
            let _ = terminal::terminal_close(state, terminal_id).await;
            panic!("a ninth terminal must be rejected");
        }
        Err(error) => error,
    };
    assert!(
        rejection.contains("at most 8 terminals"),
        "the limit error must name the ceiling: {rejection}"
    );
    // Exactly eight terminals remain and close_all drains them.
    let closed = terminal::terminal_close_all(state).await?;
    assert_eq!(closed, 8, "close_all must report every live terminal");
    assert!(state.terminals.lock().await.is_empty());

    // Optimistic concurrency: a write that carries the mtime read at open time
    // must be rejected after an out-of-band change, while omitting expected_mtime
    // still performs an explicit overwrite.
    let conflict_path = std::path::Path::new(&endpoint.root).join("conflict.txt");
    commands::sftp_write(
        state,
        id.clone(),
        "/conflict.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"v1\n"),
        None,
        None,
    )
    .await?;
    let before = commands::sftp_stat(state, id.clone(), "/conflict.txt".into())
        .await?
        .mtime
        .expect("conflict.txt mtime must be present");
    // SFTP v3 reports mtime in whole seconds. Write the out-of-band change in a
    // later second, otherwise both writes carry the same timestamp and no
    // conflict is observable at all.
    let second_deadline = std::time::Instant::now() + Duration::from_secs(3);
    while now_seconds() <= before / 1000 {
        assert!(
            std::time::Instant::now() < second_deadline,
            "system clock did not advance to the next second"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    std::fs::write(&conflict_path, b"out-of-band\n")?;
    // SFTP v3 reports mtime in whole seconds; wait until the server sees the
    // change so the conflict is decided by the mtime comparison, not a race.
    let changed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let stat = commands::sftp_stat(state, id.clone(), "/conflict.txt".into()).await?;
            if stat.mtime != Some(before) {
                break Ok::<_, String>(stat.mtime);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("remote mtime never changed for the conflict check")?;
    assert!(changed.is_some());
    let conflict = commands::sftp_write(
        state,
        id.clone(),
        "/conflict.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"mine\n"),
        Some(before),
        None,
    )
    .await
    .expect_err("stale expectedMtime must be rejected");
    assert!(
        conflict.starts_with(commands::CONFLICT_ERROR_CODE),
        "conflict must carry the ECONFLICT marker: {conflict}"
    );
    commands::sftp_write(
        state,
        id.clone(),
        "/conflict.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"mine\n"),
        None,
        None,
    )
    .await?;
    let forced = commands::sftp_read(state, id.clone(), "/conflict.txt".into(), None).await?;
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(forced.base64)?,
        b"mine\n"
    );

    std::fs::write(
        std::path::Path::new(&endpoint.root).join("too-big.bin"),
        vec![0u8; 8 * 1024 * 1024 + 1],
    )?;
    let oversized = commands::sftp_read(state, id.clone(), "/too-big.bin".into(), None).await;
    assert!(oversized.is_err(), "8 MiB text read cap was not enforced");

    // Markdown images may request 20 MiB (matching the README); the same file
    // is still rejected by the default text-read limit.
    std::fs::write(
        std::path::Path::new(&endpoint.root).join("image.bin"),
        vec![0u8; 8 * 1024 * 1024 + 1024],
    )?;
    let image = commands::sftp_read(
        state,
        id.clone(),
        "/image.bin".into(),
        Some(20 * 1024 * 1024),
    )
    .await?;
    assert_eq!(image.bytes, 8 * 1024 * 1024 + 1024);
    assert!(
        commands::sftp_read(state, id.clone(), "/image.bin".into(), None)
            .await
            .is_err(),
        "default text read limit must stay below the image limit"
    );
    std::fs::write(
        std::path::Path::new(&endpoint.root).join("image-too-big.bin"),
        vec![0u8; 20 * 1024 * 1024 + 1],
    )?;
    assert!(
        commands::sftp_read(
            state,
            id.clone(),
            "/image-too-big.bin".into(),
            Some(20 * 1024 * 1024)
        )
        .await
        .is_err(),
        "20 MiB image read cap was not enforced"
    );

    let oversized_write = vec![0u8; 8 * 1024 * 1024 + 1];
    let oversized_write = commands::sftp_write(
        state,
        id.clone(),
        "/too-big-write.bin".into(),
        base64::engine::general_purpose::STANDARD.encode(oversized_write),
        None,
        None,
    )
    .await;
    assert!(
        oversized_write.unwrap_err().contains("8388608-byte limit"),
        "8 MiB write cap was not enforced"
    );

    // ---- B2 SFTP write side: mkdir/rename/remove/upload/download ----
    // Recursive mkdir creates every missing level and tolerates an existing
    // directory, while a file at the target path is a conflict.
    assert!(
        commands::sftp_mkdir(state, id.clone(), "/b2/deep/tree".into(), true)
            .await?
            .path
            == "/b2/deep/tree"
    );
    let deep = commands::sftp_stat(state, id.clone(), "/b2/deep/tree".into()).await?;
    assert!(deep.is_dir);
    commands::sftp_mkdir(state, id.clone(), "/b2/deep/tree".into(), true).await?;
    commands::sftp_mkdir(state, id.clone(), "/b2/deep/tree".into(), false).await?;
    commands::sftp_write(
        state,
        id.clone(),
        "/b2/deep/tree/keep.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"keep\n"),
        None,
        Some(0o600),
    )
    .await?;
    let mkdir_conflict =
        commands::sftp_mkdir(state, id.clone(), "/b2/deep/tree/keep.txt".into(), true)
            .await
            .unwrap_err();
    assert!(
        mkdir_conflict.starts_with(commands::EXISTS_ERROR_CODE),
        "mkdir over a file must report EEXIST: {mkdir_conflict}"
    );

    // Rename without overwrite refuses an existing destination; with overwrite
    // it replaces it. The source must survive the refused attempt.
    commands::sftp_write(
        state,
        id.clone(),
        "/b2/rename-src.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"renamed\n"),
        None,
        None,
    )
    .await?;
    commands::sftp_write(
        state,
        id.clone(),
        "/b2/rename-dst.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"existing\n"),
        None,
        None,
    )
    .await?;
    let rename_conflict = commands::sftp_rename(
        state,
        id.clone(),
        "/b2/rename-src.txt".into(),
        "/b2/rename-dst.txt".into(),
        false,
    )
    .await
    .unwrap_err();
    assert!(
        rename_conflict.starts_with(commands::EXISTS_ERROR_CODE),
        "rename without overwrite must report EEXIST: {rename_conflict}"
    );
    assert_eq!(
        commands::sftp_read(state, id.clone(), "/b2/rename-src.txt".into(), None)
            .await?
            .bytes,
        "renamed\n".len()
    );
    let renamed = commands::sftp_rename(
        state,
        id.clone(),
        "/b2/rename-src.txt".into(),
        "/b2/rename-dst.txt".into(),
        true,
    )
    .await?;
    assert_eq!(renamed.new_path, "/b2/rename-dst.txt");
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(
            commands::sftp_read(state, id.clone(), "/b2/rename-dst.txt".into(), None)
                .await?
                .base64
        )?,
        b"renamed\n"
    );

    // Removing a non-empty directory needs `recursive`; a file needs no flag.
    let non_empty = commands::sftp_remove(state, id.clone(), "/b2/deep".into(), false)
        .await
        .unwrap_err();
    assert!(
        non_empty.starts_with(commands::NOT_EMPTY_ERROR_CODE),
        "a non-empty directory must report ENOTEMPTY: {non_empty}"
    );
    let removed_tree = commands::sftp_remove(state, id.clone(), "/b2/deep".into(), true).await?;
    assert!(removed_tree.removed);
    assert!(commands::sftp_stat(state, id.clone(), "/b2/deep".into())
        .await
        .is_err());
    assert!(
        commands::sftp_remove(state, id.clone(), "/b2/rename-dst.txt".into(), false)
            .await?
            .removed
    );

    // A tree deeper than the recursion ceiling is rejected with its own code
    // before anything is deleted: the pre-flight count reports removed=0 and
    // the deepest directory still exists afterwards.
    let mut nested = String::from("/b2/depth");
    commands::sftp_mkdir(state, id.clone(), nested.clone(), true).await?;
    let mut nested_paths = vec![nested.clone()];
    for level in 1..=65 {
        nested = format!("{nested}/{level}");
        commands::sftp_mkdir(state, id.clone(), nested.clone(), false).await?;
        nested_paths.push(nested.clone());
    }
    let tree_limit = commands::sftp_remove(state, id.clone(), "/b2/depth".into(), true)
        .await
        .unwrap_err();
    assert!(
        tree_limit.starts_with(commands::TREE_LIMIT_ERROR_CODE),
        "an over-deep tree must report ETREELIMIT: {tree_limit}"
    );
    assert!(
        tree_limit.contains("maxDepth=64") && tree_limit.contains("removed=0"),
        "the pre-flight limit must not delete anything: {tree_limit}"
    );
    assert!(
        !tree_limit.contains("bytes"),
        "a count/depth limit must not be described in bytes: {tree_limit}"
    );
    let deepest = commands::sftp_stat(state, id.clone(), nested.clone()).await?;
    assert!(
        deepest.is_dir,
        "the rejected delete must leave the tree intact"
    );
    // Remove the deliberately deep tree from the leaves up so the later
    // recursive cleanup of /b2 can proceed.
    for path in nested_paths.iter().rev() {
        assert!(
            commands::sftp_remove(state, id.clone(), path.clone(), false)
                .await?
                .removed,
            "{path} must be removable once it is empty"
        );
    }

    // A symlink must be removed as the link itself: the target directory and
    // its contents stay reachable afterwards.
    commands::sftp_mkdir(state, id.clone(), "/b2/link-target".into(), true).await?;
    commands::sftp_write(
        state,
        id.clone(),
        "/b2/link-target/inside.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(b"inside\n"),
        None,
        None,
    )
    .await?;
    write_control(control, "symlink /b2/link-target /b2/link");
    let listing = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let listing = commands::sftp_list(state, id.clone(), "/b2".into()).await?;
            if listing
                .iter()
                .any(|entry| entry.name == "link" && entry.is_symlink)
            {
                break Ok::<_, String>(listing);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the fixture never created the symlink")?;
    let link = listing
        .iter()
        .find(|entry| entry.name == "link")
        .expect("symlink entry must be listed");
    assert!(link.is_symlink, "the link must be listed as a symlink");
    assert!(
        !link.is_dir,
        "a link must not be listed as its target directory"
    );
    // Directories sort ahead of files.
    let mut seen_file = false;
    for entry in &listing {
        if entry.is_dir {
            assert!(
                !seen_file,
                "directories must sort before files: {listing:?}"
            );
        } else {
            seen_file = true;
        }
    }
    assert!(
        commands::sftp_remove(state, id.clone(), "/b2/link".into(), false)
            .await?
            .removed
    );
    assert!(
        commands::sftp_stat(state, id.clone(), "/b2/link".into())
            .await
            .is_err(),
        "the link itself must be gone"
    );
    let target = commands::sftp_stat(state, id.clone(), "/b2/link-target".into()).await?;
    assert!(target.is_dir, "removing a link must not delete its target");
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(
            commands::sftp_read(state, id.clone(), "/b2/link-target/inside.txt".into(), None)
                .await?
                .base64
        )?,
        b"inside\n"
    );

    // Upload/download round-trip at 1 MiB and 9 MiB in 512 KiB chunks. The
    // bytes must match exactly in both directions.
    let download_root = std::env::temp_dir().join(format!(
        "srs-tauri-smoke-download-{}-{}",
        std::process::id(),
        endpoint.port
    ));
    let _ = std::fs::remove_dir_all(&download_root);
    std::env::set_var("SRS_DOWNLOAD_DIR", &download_root);
    let download_dir = commands::local_download_dir()?;
    assert_eq!(download_dir.source, "env");
    assert_eq!(
        std::path::Path::new(&download_dir.dir),
        download_root.as_path()
    );
    assert!(
        download_root.is_dir(),
        "the download directory must be created"
    );

    let chunk_bytes = 512 * 1024;
    for size in [1024usize * 1024, 9 * 1024 * 1024] {
        let payload = (0..size)
            .map(|index| (index % 251) as u8)
            .collect::<Vec<_>>();
        let label = format!("{size}.bin");
        let upload = commands::sftp_upload_begin(
            state,
            id.clone(),
            format!("/b2/{label}"),
            payload.len() as u64,
            false,
        )
        .await?;
        let mut offset = 0usize;
        while offset < payload.len() {
            let end = (offset + chunk_bytes).min(payload.len());
            let chunk = commands::sftp_upload_chunk(
                state,
                id.clone(),
                upload.upload_id.clone(),
                base64::engine::general_purpose::STANDARD.encode(&payload[offset..end]),
            )
            .await?;
            offset = end;
            assert_eq!(chunk.received, offset as u64);
        }
        let finished = commands::sftp_upload_finish(state, id.clone(), upload.upload_id).await?;
        assert_eq!(finished.size, payload.len() as u64);
        assert!(!finished.is_dir);
        let remote = commands::sftp_read(
            state,
            id.clone(),
            format!("/b2/{label}"),
            Some(20 * 1024 * 1024),
        )
        .await?;
        assert_bytes_eq(
            &base64::engine::general_purpose::STANDARD.decode(remote.base64)?,
            &payload,
            &format!("uploaded {label} read back over SFTP"),
        );

        let downloaded = commands::sftp_download(
            state,
            id.clone(),
            format!("/b2/{label}"),
            format!("smoke-{label}"),
            false,
        )
        .await?;
        assert_eq!(downloaded.size, payload.len() as u64);
        assert!(std::path::Path::new(&downloaded.local_path).starts_with(&download_root));
        assert_bytes_eq(
            &std::fs::read(&downloaded.local_path)?,
            &payload,
            &format!("downloaded {label}"),
        );

        // The .part temp never replaces the destination early, and an existing
        // download target is a conflict unless overwrite is requested.
        let duplicate = commands::sftp_download(
            state,
            id.clone(),
            format!("/b2/{label}"),
            format!("smoke-{label}"),
            false,
        )
        .await
        .unwrap_err();
        assert!(
            duplicate.starts_with(commands::EXISTS_ERROR_CODE),
            "an existing download target must report EEXIST: {duplicate}"
        );
        let replaced = commands::sftp_download(
            state,
            id.clone(),
            format!("/b2/{label}"),
            format!("smoke-{label}"),
            true,
        )
        .await?;
        assert_eq!(replaced.size, payload.len() as u64);
    }

    // Empty payloads are valid uploads.
    let empty =
        commands::sftp_upload_begin(state, id.clone(), "/b2/empty.bin".into(), 0, false).await?;
    let empty = commands::sftp_upload_finish(state, id.clone(), empty.upload_id).await?;
    assert_eq!(empty.size, 0);

    // A second upload to an existing path needs overwrite, and the destination
    // keeps its content until `finish` swaps the finished .part into place.
    let original = commands::sftp_stat(state, id.clone(), "/b2/1048576.bin".into()).await?;
    let overwrite =
        commands::sftp_upload_begin(state, id.clone(), "/b2/1048576.bin".into(), 1024, false)
            .await
            .unwrap_err();
    assert!(
        overwrite.starts_with(commands::EXISTS_ERROR_CODE),
        "upload without overwrite must report EEXIST: {overwrite}"
    );
    let replacing =
        commands::sftp_upload_begin(state, id.clone(), "/b2/1048576.bin".into(), 1024, true)
            .await?;
    commands::sftp_upload_chunk(
        state,
        id.clone(),
        replacing.upload_id.clone(),
        base64::engine::general_purpose::STANDARD.encode(vec![0x5au8; 1024]),
    )
    .await?;
    let untouched = commands::sftp_stat(state, id.clone(), "/b2/1048576.bin".into()).await?;
    assert_eq!(
        untouched.size, original.size,
        "the destination must stay untouched until finish"
    );
    let finished = commands::sftp_upload_finish(state, id.clone(), replacing.upload_id).await?;
    assert_eq!(finished.size, 1024);
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(
            commands::sftp_read(state, id.clone(), "/b2/1048576.bin".into(), None)
                .await?
                .base64
        )?,
        vec![0x5au8; 1024]
    );

    // Abort removes the remote .part file and the session; a repeated abort is a
    // no-op. An incomplete finish is rejected and also cleans its temp file.
    let aborting =
        commands::sftp_upload_begin(state, id.clone(), "/b2/abort.bin".into(), 2048, false).await?;
    commands::sftp_upload_chunk(
        state,
        id.clone(),
        aborting.upload_id.clone(),
        base64::engine::general_purpose::STANDARD.encode(vec![7u8; 1024]),
    )
    .await?;
    assert!(
        commands::sftp_upload_abort(state, id.clone(), aborting.upload_id.clone())
            .await?
            .removed
    );
    assert!(
        !commands::sftp_upload_abort(state, id.clone(), aborting.upload_id)
            .await?
            .removed
    );
    let incomplete =
        commands::sftp_upload_begin(state, id.clone(), "/b2/incomplete.bin".into(), 4, false)
            .await?;
    commands::sftp_upload_chunk(
        state,
        id.clone(),
        incomplete.upload_id.clone(),
        base64::engine::general_purpose::STANDARD.encode(b"ab"),
    )
    .await?;
    let incomplete_error = commands::sftp_upload_finish(state, id.clone(), incomplete.upload_id)
        .await
        .unwrap_err();
    assert!(
        incomplete_error.starts_with("validation: "),
        "an incomplete upload must be rejected: {incomplete_error}"
    );
    let upload_limit =
        commands::sftp_upload_begin(state, id.clone(), "/b2/chunk-limit.bin".into(), 4, false)
            .await?;
    let chunk_error = commands::sftp_upload_chunk(
        state,
        id.clone(),
        upload_limit.upload_id.clone(),
        base64::engine::general_purpose::STANDARD.encode(vec![1u8; 5]),
    )
    .await
    .unwrap_err();
    assert!(
        chunk_error.starts_with(commands::TOO_LARGE_ERROR_CODE),
        "an oversized chunk must report ETOOLARGE: {chunk_error}"
    );
    let _ = commands::sftp_upload_abort(state, id.clone(), upload_limit.upload_id).await;
    let listing = commands::sftp_list(state, id.clone(), "/b2".into()).await?;
    assert!(
        listing.iter().all(|entry| !entry.name.contains(".part")),
        "no upload temp file may remain: {listing:?}"
    );
    assert!(
        commands::sftp_stat(state, id.clone(), "/b2/abort.bin".into())
            .await
            .is_err()
    );
    assert!(
        commands::sftp_stat(state, id.clone(), "/b2/incomplete.bin".into())
            .await
            .is_err()
    );

    // Download validation: directory targets, traversal and Windows-invalid
    // names are rejected before anything is written.
    let directory_download = commands::sftp_download(
        state,
        id.clone(),
        "/b2/link-target".into(),
        "dir.bin".into(),
        true,
    )
    .await
    .unwrap_err();
    assert!(
        directory_download.starts_with(commands::IS_DIRECTORY_ERROR_CODE),
        "downloading a directory must report EISDIR: {directory_download}"
    );
    // A missing source and a missing directory are first-class ENOENT errors,
    // not opaque transport failures.
    let missing_download = commands::sftp_download(
        state,
        id.clone(),
        "/b2/does-not-exist.bin".into(),
        "missing.bin".into(),
        true,
    )
    .await
    .unwrap_err();
    assert!(
        missing_download.starts_with(commands::NOT_FOUND_ERROR_CODE),
        "downloading a missing file must report ENOENT: {missing_download}"
    );
    let missing_list = commands::sftp_list(state, id.clone(), "/b2/does-not-exist".into())
        .await
        .unwrap_err();
    assert!(
        missing_list.starts_with(commands::NOT_FOUND_ERROR_CODE),
        "listing a missing directory must report ENOENT: {missing_list}"
    );
    let invalid_names: &[&str] = if cfg!(windows) {
        &["../escape.bin", "nested/escape.bin", "CON.txt", "trailing."]
    } else {
        &["../escape.bin", "nested/escape.bin"]
    };
    for invalid in invalid_names {
        let error = commands::sftp_download(
            state,
            id.clone(),
            "/b2/1048576.bin".into(),
            (*invalid).to_string(),
            true,
        )
        .await
        .unwrap_err();
        assert!(
            error.starts_with("validation: "),
            "{invalid:?} must be rejected as validation: {error}"
        );
    }
    assert!(
        std::fs::read_dir(&download_root)?
            .flatten()
            .all(|entry| !entry.file_name().to_string_lossy().ends_with(".part")),
        "no download temp file may remain"
    );

    // Reading a directory is EISDIR, and an oversized read carries the
    // ETOOLARGE marker with parseable size/maxBytes.
    let read_directory = commands::sftp_read(state, id.clone(), "/b2/link-target".into(), None)
        .await
        .unwrap_err();
    assert!(
        read_directory.starts_with(commands::IS_DIRECTORY_ERROR_CODE),
        "reading a directory must report EISDIR: {read_directory}"
    );
    let read_limit = commands::sftp_read(state, id.clone(), "/too-big.bin".into(), None)
        .await
        .unwrap_err();
    assert!(
        read_limit.starts_with(commands::TOO_LARGE_ERROR_CODE)
            && read_limit.contains("size=")
            && read_limit.contains("maxBytes="),
        "the read limit must be a parseable ETOOLARGE: {read_limit}"
    );
    // The truncating variant returns only the requested prefix and reports the
    // opened file size so the renderer can label the preview.
    let prefix = commands::sftp_read_with(
        state,
        id.clone(),
        "/b2/1048576.bin".into(),
        Some(4),
        true,
    )
    .await?;
    assert_eq!(prefix.bytes, 4);
    assert_eq!(prefix.total_size, 1024);
    assert!(prefix.truncated);
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(prefix.base64)?,
        vec![0x5au8; 4]
    );

    commands::sftp_remove(state, id.clone(), "/b2".into(), true).await?;
    std::env::remove_var("SRS_DOWNLOAD_DIR");
    let _ = std::fs::remove_dir_all(&download_root);

    // Auto-port round-trip: a saved bind_port of 0 must stay 0 after the UI
    // lists the running forward (where bindPort is the real random port) and
    // saves the list back (bridge.saveForwards uses configuredBindPort).
    let auto_forward = ForwardDefinition {
        id: "fwd-auto-port".into(),
        kind: "local".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "smoke".into(),
    };
    commands::connection_save(
        state,
        ConnectionInput {
            id: id.clone(),
            name: "Smoke auto-port".into(),
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "agent".into(),
            private_key_path: String::new(),
            agent: String::new(),
            host_key_policy: "accept".into(),
            home_dir: String::new(),
            jump: Vec::new(),
            restore_forwards: None,
            forwards: Some(vec![auto_forward.clone()]),
            password: None,
            passphrase: None,
            private_key: None,
            clear_password: false,
            clear_passphrase: false,
            clear_private_key: false,
        },
    )?;
    let auto_tunnel = commands::tunnel_start(
        state,
        id.clone(),
        0,
        endpoint.host.clone(),
        endpoint.echo_port,
        Some(auto_forward.id.clone()),
    )
    .await?;
    assert_ne!(auto_tunnel.local_port, 0);
    let views = commands::forwards_list(state, id.clone()).await?;
    let view = views
        .iter()
        .find(|view| view.definition.id == auto_forward.id)
        .expect("auto-port forward must be listed");
    assert_eq!(view.definition.bind_port, auto_tunnel.local_port);
    assert_eq!(view.configured_bind_port, 0);
    let normalized = views
        .iter()
        .map(|view| {
            let mut definition = view.definition.clone();
            definition.bind_port = view.configured_bind_port;
            definition
        })
        .collect::<Vec<_>>();
    commands::forwards_save(state, id.clone(), normalized)?;
    let persisted = commands::connections_list(state)?
        .into_iter()
        .find(|profile| profile.id == id)
        .expect("smoke profile must persist");
    assert_eq!(
        persisted
            .forwards
            .iter()
            .find(|forward| forward.id == auto_forward.id)
            .expect("auto-port definition must persist")
            .bind_port,
        0,
        "saving the listed forwards must not persist the random bind port"
    );
    commands::tunnel_stop(state, auto_tunnel.id.clone()).await?;

    // Force the internal server-key comparison to fail, then explicitly clear
    // the smoke-only pin and verify that a fresh first contact can pin again.
    smoke_overwrite_hostkey(&endpoint.host, endpoint.port, "SHA256:deliberately-changed")?;
    let changed = commands::ssh_connect(
        state,
        endpoint.host.clone(),
        endpoint.port,
        endpoint.username.clone(),
        "testpass".into(),
        None,
    )
    .await;
    assert!(changed.is_err(), "changed host key was accepted");
    smoke_delete_hostkey(&endpoint.host, endpoint.port)?;
    let strict = commands::session_connect(
        state,
        ConnectRequest {
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            password: "testpass".into(),
            host_key_policy: "strict".into(),
            ..Default::default()
        },
    )
    .await;
    assert!(
        strict.is_err(),
        "strict policy accepted an unknown host key"
    );

    let key_id = commands::session_connect(
        state,
        ConnectRequest {
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "key".into(),
            private_key: endpoint.user_private_key.clone(),
            host_key_policy: "accept".into(),
            ..Default::default()
        },
    )
    .await?;
    assert!(commands::sftp_list(state, key_id.clone(), "/".into())
        .await?
        .iter()
        .any(|entry| entry.name == "hello.txt"));
    commands::ssh_disconnect(state, key_id).await?;

    // RSA keys must negotiate rsa-sha2-* instead of legacy ssh-rsa/SHA-1.
    assert!(
        !endpoint.rsa_user_private_key.is_empty(),
        "smoke server must expose an RSA user key"
    );
    let rsa_id = commands::session_connect(
        state,
        ConnectRequest {
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "key".into(),
            private_key: endpoint.rsa_user_private_key.clone(),
            host_key_policy: "accept".into(),
            ..Default::default()
        },
    )
    .await?;
    assert!(commands::sftp_list(state, rsa_id.clone(), "/".into())
        .await?
        .iter()
        .any(|entry| entry.name == "hello.txt"));
    commands::ssh_disconnect(state, rsa_id).await?;

    // ---- ProxyJump: a real multi-hop chain against independent SSH servers ----
    // Kept on the heap: this suite is large enough that an inline nested
    // future exhausts the debug-build stack of the whole smoke harness.
    Box::pin(smoke_jumps(state, endpoint, store_dir)).await?;

    // ---- Remote (-R): real server-bound listeners ----
    // The async block keeps the concrete future inside the boxed state machine;
    // a bare Box::pin would first materialize it on this large stack frame.
    Box::pin(async { smoke_remote_forwards(state, endpoint, control).await }).await?;

    // ---- Dynamic (-D): a local SOCKS5 listener that dials through the session ----
    Box::pin(async { smoke_dynamic_forwards(state, endpoint, control).await }).await?;

    // ---- Restore: saved local/remote/dynamic forwards come back on reconnect ----
    Box::pin(async { smoke_forward_restore(state, endpoint).await }).await?;

    // B1: an RSA-2048 OpenSSH key is ~1800 characters (~3600 UTF-16 bytes) and
    // cannot fit the 2560-byte Windows credential blob. It must survive the
    // normal save path through the DPAPI-encrypted overflow store, stay out of
    // config.json, and authenticate through the stored profile with no inline
    // key material.
    let stored_key_profile = commands::connection_save(
        state,
        ConnectionInput {
            id: String::new(),
            name: "Smoke stored RSA key".into(),
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "key".into(),
            private_key_path: String::new(),
            agent: String::new(),
            host_key_policy: "accept".into(),
            home_dir: String::new(),
            jump: Vec::new(),
            restore_forwards: None,
            forwards: None,
            password: None,
            passphrase: None,
            private_key: Some(endpoint.rsa_user_private_key.clone()),
            clear_password: false,
            clear_passphrase: false,
            clear_private_key: false,
        },
    )?;
    assert!(stored_key_profile.has_private_key);
    assert!(!stored_key_profile.has_password);
    assert!(!stored_key_profile.has_passphrase);
    let config_text = std::fs::read_to_string(store_dir.join("config.json"))?;
    assert!(
        !config_text.contains("PRIVATE KEY"),
        "private key material leaked into config.json"
    );
    assert!(!config_text.contains(&endpoint.rsa_user_private_key));
    let secret_dir = store_dir.join("secrets");
    let secret_files_after_save = count_secret_files(&secret_dir);
    #[cfg(windows)]
    assert_eq!(
        secret_files_after_save, 1,
        "the oversized key must be stored in exactly one encrypted overflow file"
    );
    #[cfg(not(windows))]
    assert!(
        secret_files_after_save <= 1,
        "a secret must never be duplicated across both stores"
    );
    for entry in std::fs::read_dir(&secret_dir)? {
        let stored = std::fs::read(entry?.path())?;
        let stored = String::from_utf8_lossy(&stored);
        assert!(!stored.contains("PRIVATE KEY"));
        assert!(!stored.contains(&endpoint.rsa_user_private_key));
    }
    // On Unix the 2048-byte threshold can leave the ~1800-character RSA key in
    // the platform keyring, so exercise the AES-256-GCM overflow path with a
    // deliberately oversized value against the same per-store directory.
    #[cfg(not(windows))]
    {
        let overflow_name = format!(
            "srs-tauri:smoke-overflow:{}:{}",
            std::process::id(),
            endpoint.port
        );
        let overflow_marker = "SRS-UNIX-OVERFLOW-MARKER-1234567890";
        let overflow_value = format!(
            "{overflow_marker}\n{}\n",
            "-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder\n".repeat(80)
        );
        secrets::set(&overflow_name, &overflow_value)?;
        assert_eq!(
            count_secret_files(&secret_dir),
            secret_files_after_save + 1,
            "an oversized value must be written to exactly one encrypted overflow file"
        );
        assert_eq!(secrets::get(&overflow_name)?, overflow_value);
        for entry in std::fs::read_dir(&secret_dir)? {
            let stored = std::fs::read(entry?.path())?;
            let stored_text = String::from_utf8_lossy(&stored);
            assert!(!stored_text.contains(overflow_marker));
            assert!(!stored_text.contains("BEGIN OPENSSH PRIVATE KEY"));
            if stored.len() > 4 {
                assert_eq!(&stored[..4], b"SRS1", "Unix overflow blobs must use SRS1");
            }
        }
        secrets::delete(&overflow_name)?;
        assert_eq!(count_secret_files(&secret_dir), secret_files_after_save);
    }
    let stored_id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: stored_key_profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    assert!(commands::sftp_list(state, stored_id.clone(), "/".into())
        .await?
        .iter()
        .any(|entry| entry.name == "hello.txt"));
    commands::ssh_disconnect(state, stored_id).await?;
    assert!(commands::connection_delete(state, stored_key_profile.id.clone()).await?);
    assert_eq!(
        count_secret_files(&secret_dir),
        0,
        "deleting the profile must remove the encrypted secret"
    );

    // A transport that closes under the app (peer EOF) must stop being reported
    // as connected, must leave the registry and activeSessions, and must be
    // rebuilt by session_connect from the saved profile instead of returning
    // the dead handle.
    let reap_profile = commands::connection_save(
        state,
        ConnectionInput {
            id: String::new(),
            name: "Smoke closed session".into(),
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "password".into(),
            private_key_path: String::new(),
            agent: String::new(),
            host_key_policy: "accept".into(),
            home_dir: String::new(),
            jump: Vec::new(),
            restore_forwards: None,
            forwards: None,
            password: Some("testpass".into()),
            passphrase: None,
            private_key: None,
            clear_password: false,
            clear_passphrase: false,
            clear_private_key: false,
        },
    )?;
    let reap_id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: reap_profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(reap_id, reap_profile.id);
    assert_eq!(session_state(state, &reap_id).await?, "connected");
    assert!(active_sessions(store_dir)?.iter().any(|id| id == &reap_id));
    disconnect_fixture_client(control);
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if session_state(state, &reap_id).await? == "disconnected" {
                break Ok::<_, String>(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("a closed SSH session was never reported disconnected")?;
    assert!(
        !state.connections.lock().await.contains_key(&reap_id),
        "a closed session must be removed from the registry"
    );
    assert!(
        !active_sessions(store_dir)?.iter().any(|id| id == &reap_id),
        "a reaped session must leave activeSessions so restart recovery skips it"
    );
    let reconnected = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: reap_profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(
        reconnected, reap_id,
        "reconnect must keep the profile id while rebuilding the transport"
    );
    assert!(commands::sftp_list(state, reconnected.clone(), "/".into())
        .await?
        .iter()
        .any(|entry| entry.name == "hello.txt"));
    assert!(active_sessions(store_dir)?.iter().any(|id| id == &reap_id));
    commands::ssh_disconnect(state, reconnected).await?;
    assert!(commands::connection_delete(state, reap_profile.id.clone()).await?);

    let agent_error = commands::session_connect(
        state,
        ConnectRequest {
            host: endpoint.host.clone(),
            port: endpoint.port,
            username: endpoint.username.clone(),
            auth_type: "agent".into(),
            agent: "srs-nonexistent-agent".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(agent_error.to_lowercase().contains("agent"));

    let tunnel = commands::tunnel_start(
        state,
        id.clone(),
        0,
        endpoint.host.clone(),
        endpoint.echo_port,
        None,
    )
    .await?;
    let mut stream = TcpStream::connect(("127.0.0.1", tunnel.local_port)).await?;
    tokio::time::timeout(Duration::from_secs(10), async {
        stream.write_all(b"poc\n").await?;
        let mut echoed = vec![0; 4];
        stream.read_exact(&mut echoed).await?;
        assert_eq!(&echoed, b"poc\n");
        Ok::<_, std::io::Error>(())
    })
    .await??;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let (up, down) = {
                let tunnels = state.tunnels.lock().await;
                let active = tunnels
                    .get(&tunnel.id)
                    .expect("tunnel must remain registered");
                (
                    active
                        .stats
                        .bytes_up
                        .load(std::sync::atomic::Ordering::Acquire),
                    active
                        .stats
                        .bytes_down
                        .load(std::sync::atomic::Ordering::Acquire),
                )
            };
            if up >= 4 && down >= 4 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("traffic counters must update while the connection is still open");
    commands::tunnel_stop(state, tunnel.id.clone()).await?;
    assert_stream_terminates(&mut stream).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut refused = false;
    while tokio::time::Instant::now() < deadline {
        let result = tokio::time::timeout(
            Duration::from_millis(200),
            TcpStream::connect(("127.0.0.1", tunnel.local_port)),
        )
        .await;
        if !matches!(result, Ok(Ok(_))) {
            refused = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(refused, "the stopped tunnel must stop accepting connections");

    let tunnel = commands::tunnel_start(
        state,
        id.clone(),
        0,
        endpoint.host.clone(),
        endpoint.echo_port,
        None,
    )
    .await?;
    let mut stream = TcpStream::connect(("127.0.0.1", tunnel.local_port)).await?;
    stream.write_all(b"poc\n").await?;
    let mut echoed = vec![0; 4];
    stream.read_exact(&mut echoed).await?;
    assert_eq!(&echoed, b"poc\n");
    // An in-flight upload must not outlive its connection: the disconnect drops
    // the session and removes the remote `.part` payload.
    let orphan =
        commands::sftp_upload_begin(state, id.clone(), "/upload-cleanup.bin".into(), 2048, false)
            .await?;
    commands::sftp_upload_chunk(
        state,
        id.clone(),
        orphan.upload_id.clone(),
        base64::engine::general_purpose::STANDARD.encode(vec![9u8; 1024]),
    )
    .await?;
    commands::ssh_disconnect(state, id.clone()).await?;
    *active_connection = None;
    assert!(
        state.uploads.lock().await.is_empty(),
        "a disconnect must drop the connection's upload sessions"
    );
    let verifier = commands::ssh_connect(
        state,
        endpoint.host.clone(),
        endpoint.port,
        endpoint.username.clone(),
        "testpass".into(),
        None,
    )
    .await?;
    let root_entries = commands::sftp_list(state, verifier.clone(), "/".into()).await?;
    assert!(
        root_entries
            .iter()
            .all(|entry| !entry.name.starts_with("upload-cleanup.bin")),
        "the disconnect must remove the upload temp file: {root_entries:?}"
    );
    assert!(
        commands::sftp_stat(state, verifier.clone(), "/upload-cleanup.bin".into())
            .await
            .is_err()
    );
    commands::ssh_disconnect(state, verifier).await?;
    assert_stream_terminates(&mut stream).await;

    // A disconnected session must surface as a missing connection, not an exec
    // transport failure.
    assert_eq!(
        commands::exec(
            state,
            id.clone(),
            "echo after-disconnect".into(),
            None,
            None
        )
        .await
        .unwrap_err(),
        "SSH connection not found"
    );

    // Race tunnel registration against disconnect. Either start loses the
    // lifecycle lock and reports no connection, or disconnect removes the
    // fully registered tunnel. No orphan listener may remain.
    for _ in 0..3 {
        let race_id = commands::ssh_connect(
            state,
            endpoint.host.clone(),
            endpoint.port,
            endpoint.username.clone(),
            "testpass".into(),
            None,
        )
        .await?;
        let (started, disconnected) = tokio::join!(
            commands::tunnel_start(
                state,
                race_id.clone(),
                0,
                endpoint.host.clone(),
                endpoint.echo_port,
                None,
            ),
            commands::ssh_disconnect(state, race_id.clone())
        );
        assert!(disconnected.is_ok());
        if let Ok(tunnel) = started {
            // A loopback connect can report success transiently while Windows
            // tears down loopback sockets. Prove listener closure directly by
            // requiring the exact port to become bindable again within the same
            // deadline; an orphan listener keeps the port reserved.
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    match tokio::net::TcpListener::bind(("127.0.0.1", tunnel.local_port)).await {
                        Ok(reopened) => {
                            drop(reopened);
                            break;
                        }
                        Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
                    }
                }
            })
            .await
            .expect("disconnected tunnel listener remained reachable");
        }
        assert!(state.tunnels.lock().await.is_empty());
    }

    commands::credential_delete(credential_name)?;
    assert!(!commands::credential_exists(credential_name)?);
    Ok(())
}

fn jump_host(jump: &JumpEndpoint, auth_type: &str) -> JumpHost {
    JumpHost {
        host: jump.host.clone(),
        port: jump.port,
        username: jump.username.clone(),
        auth_type: auth_type.into(),
        private_key_path: String::new(),
        agent: String::new(),
        has_password: auth_type == "password",
        has_passphrase: false,
        has_private_key: auth_type == "key",
    }
}

fn password_hop(jump: &JumpEndpoint) -> JumpConnect {
    JumpConnect {
        hop: jump_host(jump, "password"),
        password: jump.password.clone(),
        passphrase: String::new(),
        private_key: String::new(),
    }
}

fn wrong_password_hop(jump: &JumpEndpoint) -> JumpConnect {
    JumpConnect {
        password: "srs-wrong-jump-password".into(),
        ..password_hop(jump)
    }
}

fn key_hop(jump: &JumpEndpoint) -> JumpConnect {
    JumpConnect {
        hop: jump_host(jump, "key"),
        password: String::new(),
        passphrase: String::new(),
        private_key: jump.user_private_key.clone(),
    }
}

fn named_hop(host: &str, port: u16) -> JumpConnect {
    JumpConnect {
        hop: JumpHost {
            host: host.into(),
            port,
            username: "jump".into(),
            auth_type: "password".into(),
            private_key_path: String::new(),
            agent: String::new(),
            has_password: true,
            has_passphrase: false,
            has_private_key: false,
        },
        password: "srs-validation-password".into(),
        passphrase: String::new(),
        private_key: String::new(),
    }
}

fn jump_request(endpoint: &Endpoint, jumps: Vec<JumpConnect>, policy: &str) -> ConnectRequest {
    ConnectRequest {
        host: endpoint.host.clone(),
        port: endpoint.port,
        username: endpoint.username.clone(),
        auth_type: "password".into(),
        password: endpoint.password.clone(),
        jump: jumps,
        host_key_policy: policy.into(),
        ..Default::default()
    }
}

fn jump_input(jump: &JumpEndpoint, password: Option<&str>) -> JumpHostInput {
    JumpHostInput {
        host: jump.host.clone(),
        port: jump.port,
        username: jump.username.clone(),
        auth_type: "password".into(),
        private_key_path: String::new(),
        agent: String::new(),
        password: password.map(str::to_string),
        passphrase: None,
        private_key: None,
        clear_password: false,
        clear_passphrase: false,
        clear_private_key: false,
    }
}

fn clear_jump_input(jump: &JumpEndpoint) -> JumpHostInput {
    JumpHostInput {
        clear_password: true,
        ..jump_input(jump, None)
    }
}

fn jump_profile(endpoint: &Endpoint, name: &str, jump: JumpHostInput) -> ConnectionInput {
    ConnectionInput {
        id: String::new(),
        name: name.into(),
        host: endpoint.host.clone(),
        port: endpoint.port,
        username: endpoint.username.clone(),
        auth_type: "password".into(),
        private_key_path: String::new(),
        agent: String::new(),
        host_key_policy: "accept".into(),
        home_dir: String::new(),
        jump: vec![jump],
        restore_forwards: None,
        forwards: None,
        password: Some(endpoint.password.clone()),
        passphrase: None,
        private_key: None,
        clear_password: false,
        clear_passphrase: false,
        clear_private_key: false,
    }
}

/// SFTP and exec must both ride the final handle, which travels the chain.
async fn assert_chain_reaches_target(
    state: &AppState,
    id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let entries = commands::sftp_list(state, id.to_string(), "/".into()).await?;
    assert!(
        entries.iter().any(|entry| entry.name == "hello.txt"),
        "SFTP must list the target through the chain"
    );
    let echoed = commands::exec(state, id.to_string(), "echo jump-exec".into(), None, None).await?;
    assert_eq!(echoed.stdout, "jump-exec\n");
    assert_eq!(echoed.code, Some(0));
    // The target session runs over the hop's direct-tcpip ChannelStream. A
    // payload larger than one SSH channel window (2 MiB) proves the nested
    // stream keeps flowing after the window is replenished instead of stalling
    // or truncating mid-chain.
    let bulk = commands::exec(
        state,
        id.to_string(),
        "yes 3145728".into(),
        None,
        Some(4 * 1024 * 1024),
    )
    .await?;
    assert_eq!(bulk.code, Some(0));
    assert!(
        !bulk.truncated,
        "a 3 MiB exec payload must arrive complete through the chain"
    );
    assert_eq!(bulk.stdout.len(), 3 * 1024 * 1024);
    Ok(())
}

/// ProxyJump coverage against independent SSH servers: one and two hops,
/// per-hop key authentication and host keys, failure isolation, persistence
/// without plaintext, teardown/reconnect and structural validation.
async fn smoke_jumps(
    state: &AppState,
    endpoint: &Endpoint,
    store_dir: &std::path::Path,
) -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(
        endpoint.jumps.len(),
        2,
        "the fixture must expose two independent jump hosts"
    );
    let jump_one = &endpoint.jumps[0];
    let jump_two = &endpoint.jumps[1];

    // A single hop carries SFTP and exec. The hop pins its own host key while
    // the target keeps its own.
    let one_hop = commands::session_connect(
        state,
        jump_request(endpoint, vec![password_hop(jump_one)], "tofu"),
    )
    .await?;
    assert_chain_reaches_target(state, &one_hop).await?;
    assert!(
        smoke_hostkey_exists(&jump_one.host, jump_one.port)?,
        "a jump host must pin its own host key"
    );
    assert!(smoke_hostkey_exists(&endpoint.host, endpoint.port)?);
    commands::ssh_disconnect(state, one_hop.clone()).await?;
    assert!(!state.connections.lock().await.contains_key(&one_hop));

    // Two hops, outermost first. An inner credential failure is reported as
    // Jump host 2 (which is only reachable through hop 1), an outer one as
    // Jump host 1 without ever contacting hop 2.
    let two_hop = commands::session_connect(
        state,
        jump_request(
            endpoint,
            vec![password_hop(jump_one), password_hop(jump_two)],
            "tofu",
        ),
    )
    .await?;
    assert_chain_reaches_target(state, &two_hop).await?;
    assert!(
        smoke_hostkey_exists(&jump_two.host, jump_two.port)?,
        "the inner hop must pin its own host key too"
    );
    let inner_wrong = commands::session_connect(
        state,
        jump_request(
            endpoint,
            vec![password_hop(jump_one), wrong_password_hop(jump_two)],
            "tofu",
        ),
    )
    .await
    .unwrap_err();
    assert!(inner_wrong.contains("Jump host 2"), "{inner_wrong}");
    assert!(
        inner_wrong.contains(&format!("{}:{}", jump_two.host, jump_two.port)),
        "{inner_wrong}"
    );
    let outer_wrong = commands::session_connect(
        state,
        jump_request(
            endpoint,
            vec![wrong_password_hop(jump_one), password_hop(jump_two)],
            "tofu",
        ),
    )
    .await
    .unwrap_err();
    assert!(outer_wrong.contains("Jump host 1"), "{outer_wrong}");
    assert!(
        !outer_wrong.contains("Jump host 2"),
        "the chain must stop at the first rejected hop: {outer_wrong}"
    );
    commands::ssh_disconnect(state, two_hop).await?;

    // A hop authenticates with its own key, not the target's credentials.
    let key_hop_id = commands::session_connect(
        state,
        jump_request(endpoint, vec![key_hop(jump_one)], "tofu"),
    )
    .await?;
    assert_chain_reaches_target(state, &key_hop_id).await?;
    commands::ssh_disconnect(state, key_hop_id).await?;

    // A wrong hop password is an authentication failure that names the hop.
    let wrong_password = commands::session_connect(
        state,
        jump_request(endpoint, vec![wrong_password_hop(jump_one)], "tofu"),
    )
    .await
    .unwrap_err();
    assert!(wrong_password.contains("Jump host 1"), "{wrong_password}");
    assert!(
        wrong_password.contains(&format!("{}:{}", jump_one.host, jump_one.port)),
        "{wrong_password}"
    );
    assert!(
        wrong_password.to_lowercase().contains("authentication"),
        "a rejected hop credential must be an authentication error: {wrong_password}"
    );

    // Each hop verifies its own host key. Tampering with the hop pin fails the
    // chain before the target is contacted, so no target key gets written.
    smoke_delete_hostkey(&endpoint.host, endpoint.port)?;
    smoke_overwrite_hostkey(&jump_one.host, jump_one.port, "SHA256:deliberately-changed")?;
    let tampered = commands::session_connect(
        state,
        jump_request(endpoint, vec![password_hop(jump_one)], "tofu"),
    )
    .await
    .unwrap_err();
    assert!(tampered.contains("Jump host 1"), "{tampered}");
    assert!(tampered.to_lowercase().contains("host key"), "{tampered}");
    assert!(
        !smoke_hostkey_exists(&endpoint.host, endpoint.port)?,
        "a rejected hop must not pin the target"
    );
    smoke_delete_hostkey(&jump_one.host, jump_one.port)?;

    // A failed chain must leave neither a registry entry nor an active session.
    let failing = commands::connection_save(
        state,
        jump_profile(
            endpoint,
            "Smoke jump failure",
            jump_input(jump_one, Some("srs-wrong-jump-password")),
        ),
    )?;
    let failure = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: failing.id.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(failure.contains("Jump host 1"), "{failure}");
    assert!(!state.connections.lock().await.contains_key(&failing.id));
    assert!(
        !active_sessions(store_dir)?
            .iter()
            .any(|id| id == &failing.id),
        "a failed chain must not be recorded as active"
    );
    assert!(commands::connection_delete(state, failing.id.clone()).await?);

    // Persisted hop credentials: the password lives in the credential store,
    // never in config.json, and the restart request reads it back.
    let saved = commands::connection_save(
        state,
        jump_profile(
            endpoint,
            "Smoke persisted jump",
            jump_input(jump_one, Some(&jump_one.password)),
        ),
    )?;
    assert!(saved.jump[0].has_password);
    let config_text = std::fs::read_to_string(store_dir.join("config.json"))?;
    assert!(
        !config_text.contains(&jump_one.password),
        "a jump password leaked into config.json"
    );
    let request = smoke_connect_request(state, &saved.id)?;
    assert_eq!(request.jump.len(), 1);
    assert_eq!(request.jump[0].password, jump_one.password);
    assert_eq!(request.password, endpoint.password);
    let persisted = commands::session_connect(state, request).await?;
    assert_eq!(persisted, saved.id);
    assert_chain_reaches_target(state, &persisted).await?;
    assert_eq!(session_state(state, &persisted).await?, "connected");
    assert!(active_sessions(store_dir)?
        .iter()
        .any(|id| id == &persisted));

    // Disconnect closes the whole chain: no registry entry, not active, and the
    // same profile connects again with its stored hop credential.
    commands::ssh_disconnect(state, persisted.clone()).await?;
    assert_eq!(session_state(state, &persisted).await?, "disconnected");
    assert!(!state.connections.lock().await.contains_key(&persisted));
    assert!(
        !active_sessions(store_dir)?
            .iter()
            .any(|id| id == &persisted),
        "a disconnected chain must leave activeSessions"
    );
    let reconnected = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: saved.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(reconnected, persisted);
    assert_eq!(
        state
            .connections
            .lock()
            .await
            .get(&reconnected)
            .map(|connection| connection.jumps.len()),
        Some(1),
        "a reconnected session must own its hop"
    );
    assert_chain_reaches_target(state, &reconnected).await?;

    // Restart recovery rebuilds the chain from the stored request.
    let restored = Arc::new(AppState::default());
    smoke_configure_store(&restored, store_dir)?;
    commands::restore_sessions(restored.clone()).await;
    assert!(
        restored.connections.lock().await.contains_key(&saved.id),
        "restart recovery must rebuild the ProxyJump chain"
    );
    assert_chain_reaches_target(&restored, &saved.id).await?;
    commands::ssh_disconnect(&restored, saved.id.clone()).await?;
    commands::ssh_disconnect(state, reconnected).await?;
    assert!(commands::connection_delete(state, saved.id.clone()).await?);

    // Structural validation runs before any socket is opened.
    let too_many = (1..=5)
        .map(|index| named_hop(&format!("hop{index}.example.com"), 22))
        .collect::<Vec<_>>();
    let error = commands::session_connect(state, jump_request(endpoint, too_many, "accept"))
        .await
        .unwrap_err();
    assert!(error.contains("must not exceed"), "{error}");
    let self_loop = commands::session_connect(
        state,
        jump_request(
            endpoint,
            vec![named_hop(&endpoint.host, endpoint.port)],
            "accept",
        ),
    )
    .await
    .unwrap_err();
    assert!(
        self_loop.contains("Jump host 1") && self_loop.contains("target"),
        "{self_loop}"
    );
    let mut empty = named_hop("", 22);
    empty.hop.username = String::new();
    let empty_error =
        commands::session_connect(state, jump_request(endpoint, vec![empty], "accept"))
            .await
            .unwrap_err();
    assert!(
        empty_error.contains("Jump host 1") && empty_error.contains("must not be empty"),
        "{empty_error}"
    );
    let port_error = commands::session_connect(
        state,
        jump_request(
            endpoint,
            vec![named_hop("bastion.example.com", 0)],
            "accept",
        ),
    )
    .await
    .unwrap_err();
    assert!(
        port_error.contains("Jump host 1") && port_error.contains("must be between"),
        "{port_error}"
    );

    // Clearing the stored hop password makes the next connect fail at hop 1
    // instead of silently reusing the removed credential.
    let clear_saved = commands::connection_save(
        state,
        jump_profile(
            endpoint,
            "Smoke cleared jump",
            jump_input(jump_one, Some(&jump_one.password)),
        ),
    )?;
    let mut update = jump_profile(endpoint, "Smoke cleared jump", clear_jump_input(jump_one));
    update.id = clear_saved.id.clone();
    update.password = None;
    let cleared = commands::connection_save(state, update)?;
    assert!(!cleared.jump[0].has_password);
    let cleared_error = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: cleared.id.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(cleared_error.contains("Jump host 1"), "{cleared_error}");
    assert!(
        cleared_error.to_lowercase().contains("authentication"),
        "{cleared_error}"
    );
    assert!(!state.connections.lock().await.contains_key(&cleared.id));
    assert!(commands::connection_delete(state, cleared.id.clone()).await?);
    Ok(())
}

fn remote_profile(
    endpoint: &Endpoint,
    name: &str,
    forwards: Vec<ForwardDefinition>,
) -> ConnectionInput {
    ConnectionInput {
        id: String::new(),
        name: name.into(),
        host: endpoint.host.clone(),
        port: endpoint.port,
        username: endpoint.username.clone(),
        auth_type: "password".into(),
        private_key_path: String::new(),
        agent: String::new(),
        host_key_policy: "accept".into(),
        home_dir: String::new(),
        jump: Vec::new(),
        restore_forwards: None,
        forwards: Some(forwards),
        password: Some(endpoint.password.clone()),
        passphrase: None,
        private_key: None,
        clear_password: false,
        clear_passphrase: false,
        clear_private_key: false,
    }
}

async fn forward_view(
    state: &AppState,
    connection_id: &str,
    forward_id: &str,
) -> Result<srs_tauri::ForwardView, String> {
    commands::forwards_list(state, connection_id.to_string())
        .await?
        .into_iter()
        .find(|view| view.definition.id == forward_id)
        .ok_or_else(|| format!("forward {forward_id} is missing from forwards_list"))
}

/// Raw + control sinks of one smoke terminal. Keeping both channels alive for
/// the test scope mirrors the renderer owning them per tab.
struct TerminalSink {
    out: Arc<StdMutex<Vec<u8>>>,
    events: Arc<StdMutex<Vec<serde_json::Value>>>,
}

async fn open_terminal(
    state: &Arc<AppState>,
    connection_id: &str,
    cols: u32,
    rows: u32,
) -> Result<(String, TerminalSink), String> {
    let out = Arc::new(StdMutex::new(Vec::<u8>::new()));
    let events = Arc::new(StdMutex::new(Vec::<serde_json::Value>::new()));
    let data_sink = Arc::clone(&out);
    let on_data = Channel::<InvokeResponseBody>::new(move |body| {
        if let InvokeResponseBody::Raw(bytes) = body {
            data_sink
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .extend_from_slice(&bytes);
        }
        Ok(())
    });
    let event_sink = Arc::clone(&events);
    let on_control = Channel::<terminal::TerminalEvent>::new(move |body| {
        if let InvokeResponseBody::Json(json) = body {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&json) {
                event_sink
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(value);
            }
        }
        Ok(())
    });
    let opened = terminal::terminal_open(
        Arc::clone(state),
        connection_id.to_string(),
        cols,
        rows,
        on_data,
        on_control,
    )
    .await?;
    Ok((opened.terminal_id, TerminalSink { out, events }))
}

fn terminal_events(events: &Arc<StdMutex<Vec<serde_json::Value>>>) -> Vec<serde_json::Value> {
    events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Decode the PTY bytes accumulated by the smoke channel sink.
fn terminal_text(buffer: &Arc<StdMutex<Vec<u8>>>) -> String {
    String::from_utf8_lossy(
        &buffer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    )
    .into_owned()
}

/// Poll a predicate against data fed by background channel/reader tasks.
async fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut predicate: F) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if predicate() {
            return true;
        }
        if tokio::time::Instant::now() > deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Poll one forward until `ready` holds. Byte counters and the connection count
/// are updated by the forwarding tasks, so they are asserted after a bounded
/// wait instead of racing the first scheduled poll.
async fn wait_forward_view<F>(
    state: &AppState,
    connection_id: &str,
    forward_id: &str,
    ready: F,
) -> Result<srs_tauri::ForwardView, String>
where
    F: Fn(&srs_tauri::ForwardView) -> bool,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let view = forward_view(state, connection_id, forward_id).await?;
        if ready(&view) {
            return Ok(view);
        }
        if tokio::time::Instant::now() > deadline {
            return Err(format!(
                "forward {forward_id} never reached the expected state: {view:?}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_port_released(port: u16) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => {
                drop(listener);
                return Ok(());
            }
            Err(error) => {
                if tokio::time::Instant::now() > deadline {
                    return Err(format!("port {port} was never released: {error}").into());
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }
}

/// Connect to a server-bound (-R) listener and expect a byte-exact echo. The
/// fixture's echo service replies with what it received, so this proves the
/// whole path: listener -> forwarded-tcpip -> handler -> destination.
async fn remote_echo(port: u16, payload: &[u8]) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut stream = tokio::time::timeout(
        Duration::from_secs(5),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await??;
    stream.write_all(payload).await?;
    let mut echoed = vec![0; payload.len()];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut echoed)).await??;
    Ok(echoed)
}

fn free_loopback_port() -> Result<u16, Box<dyn std::error::Error>> {
    let probe = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = probe.local_addr()?.port();
    drop(probe);
    Ok(port)
}

/// Remote (-R) coverage against a real fixture listener: an ephemeral port, a
/// fixed port, the strict duplicate-bind policy, a ProxyJump chain and the
/// disconnect cleanup path. Every listener is a real TCP socket on loopback, so
/// a refused channel or a leaked bind fails the run instead of passing silently.
async fn smoke_remote_forwards(
    state: &AppState,
    endpoint: &Endpoint,
    control: &mut ChildStdin,
) -> Result<(), Box<dyn std::error::Error>> {
    let fixed_port = free_loopback_port()?;
    let auto = ForwardDefinition {
        id: "fwd-remote-auto".into(),
        kind: "remote".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "smoke".into(),
    };
    let fixed = ForwardDefinition {
        id: "fwd-remote-fixed".into(),
        kind: "remote".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: fixed_port,
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "smoke".into(),
    };
    // A second definition aimed at the same address:port. The strict policy of
    // the fixture refuses the duplicate bind exactly like a real sshd.
    let duplicate = ForwardDefinition {
        id: "fwd-remote-duplicate".into(),
        ..fixed.clone()
    };
    let profile = commands::connection_save(
        state,
        remote_profile(
            endpoint,
            "Smoke remote forwards",
            vec![auto.clone(), fixed.clone(), duplicate.clone()],
        ),
    )?;
    let id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;

    // Ephemeral bind: the server assigns the port, the view reports it while the
    // persisted value stays 0, and a second start is idempotent.
    let started = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    assert_eq!(started.status, "active");
    assert_eq!(started.configured_bind_port, 0);
    assert_eq!(started.max_attempts, 5);
    assert!(started.error.is_none() && started.error_code.is_none());
    let auto_port = started.definition.bind_port;
    assert_ne!(auto_port, 0, "a bindPort=0 forward must report its port");
    let repeated = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    assert_eq!(
        repeated.definition.bind_port, auto_port,
        "a repeated start must reuse the live bind instead of asking for another port"
    );
    let mut stream = TcpStream::connect(("127.0.0.1", auto_port)).await?;
    stream.write_all(b"remote-auto\n").await?;
    let mut echoed = vec![0; 12];
    stream.read_exact(&mut echoed).await?;
    assert_eq!(&echoed, b"remote-auto\n");
    let live = wait_forward_view(state, &id, &auto.id, |view| {
        view.connections >= 1 && view.bytes_up >= 12 && view.bytes_down >= 12
    })
    .await?;
    assert_eq!(live.definition.bind_port, auto_port);
    assert_eq!(live.configured_bind_port, 0);
    drop(stream);

    // Stop releases the server-side listener, so the exact port becomes
    // bindable again and the row falls back to its configured (persisted) port.
    commands::tunnel_stop(state, auto.id.clone()).await?;
    let stopped = forward_view(state, &id, &auto.id).await?;
    assert_eq!(stopped.status, "stopped");
    assert_eq!(stopped.definition.bind_port, 0);
    assert_eq!(stopped.connections, 0);
    wait_port_released(auto_port).await?;

    // A fixed port binds as requested and carries traffic.
    let view = commands::forward_start(state, id.clone(), fixed.id.clone()).await?;
    assert_eq!(view.definition.bind_port, fixed_port);
    assert_eq!(view.configured_bind_port, fixed_port);
    assert_eq!(
        remote_echo(fixed_port, b"remote-fixed").await?,
        b"remote-fixed"
    );

    // Strict duplicate-bind policy: the second definition is refused with the
    // `forward` code, the row stays stopped and explains itself, and the
    // original forward keeps serving.
    write_control(control, "remotepolicy reject");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let rejection = loop {
        match commands::forward_start(state, id.clone(), duplicate.id.clone()).await {
            Ok(view) => {
                // The control line had not been applied yet (or the bind was
                // shared): release the extra bind and try again briefly.
                assert_eq!(view.status, "active");
                commands::tunnel_stop(state, duplicate.id.clone()).await?;
                if tokio::time::Instant::now() > deadline {
                    return Err("the fixture never applied the reject policy".into());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => break error,
        }
    };
    assert!(
        rejection.contains("refused"),
        "a refused remote bind must explain itself: {rejection}"
    );
    let failed = forward_view(state, &id, &duplicate.id).await?;
    assert_eq!(failed.status, "stopped");
    assert_eq!(failed.error_code.as_deref(), Some("forward"));
    assert!(failed.error.is_some(), "the failure must stay observable");
    assert_eq!(
        remote_echo(fixed_port, b"still-served").await?,
        b"still-served",
        "a refused duplicate must not disturb the live forward"
    );

    // Restore the lenient policy, release the original bind, then prove the
    // failed row recovers: the identical definition now binds and echoes.
    write_control(control, "remotepolicy allow");
    commands::tunnel_stop(state, fixed.id.clone()).await?;
    wait_port_released(fixed_port).await?;
    let recovered = commands::forward_start(state, id.clone(), duplicate.id.clone()).await?;
    assert_eq!(recovered.status, "active");
    assert!(
        recovered.error.is_none() && recovered.error_code.is_none(),
        "a successful start must clear the remembered failure"
    );
    assert_eq!(remote_echo(fixed_port, b"recovered").await?, b"recovered");
    commands::tunnel_stop(state, duplicate.id.clone()).await?;
    wait_port_released(fixed_port).await?;

    // The same contract rides a ProxyJump chain: the bind is negotiated on the
    // target session, which itself runs over the hop's channel.
    let jump_one = endpoint
        .jumps
        .first()
        .ok_or("the fixture must expose a jump host")?;
    let chain_definition = ForwardDefinition {
        id: "fwd-remote-chain".into(),
        kind: "remote".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: 0,
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "smoke".into(),
    };
    let mut chain_input = jump_profile(
        endpoint,
        "Smoke remote through jump",
        jump_input(jump_one, Some(&jump_one.password)),
    );
    chain_input.forwards = Some(vec![chain_definition.clone()]);
    let chain_profile = commands::connection_save(state, chain_input)?;
    let chain_id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: chain_profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    let chained =
        commands::forward_start(state, chain_id.clone(), chain_definition.id.clone()).await?;
    assert_eq!(chained.status, "active");
    assert_ne!(chained.definition.bind_port, 0);
    assert_eq!(
        remote_echo(chained.definition.bind_port, b"remote-chain").await?,
        b"remote-chain",
        "a remote forward through ProxyJump must reach the target's destination"
    );
    commands::tunnel_stop(state, chain_definition.id.clone()).await?;
    commands::ssh_disconnect(state, chain_id).await?;
    assert!(commands::connection_delete(state, chain_profile.id.clone()).await?);

    // Disconnect is a cleanup path of its own: the server-side listener is
    // released, the registry forgets the forward and no router route survives.
    let view = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    let leaked_port = view.definition.bind_port;
    commands::ssh_disconnect(state, id.clone()).await?;
    assert!(
        state.remote_forwards.lock().await.is_empty(),
        "a disconnect must drop every remote forward of the connection"
    );
    wait_port_released(leaked_port).await?;
    assert!(commands::connection_delete(state, profile.id.clone()).await?);
    Ok(())
}

/// Address carried by a SOCKS5 CONNECT request. The domain variant exercises
/// the length-prefixed ATYP=3 encoding instead of a literal IPv4 address.
enum SocksTarget<'a> {
    Ipv4([u8; 4]),
    Domain(&'a str),
}

async fn socks5_greet(
    stream: &mut TcpStream,
    methods: &[u8],
) -> Result<[u8; 2], Box<dyn std::error::Error>> {
    let mut frame = vec![5u8, methods.len() as u8];
    frame.extend_from_slice(methods);
    stream.write_all(&frame).await?;
    let mut reply = [0u8; 2];
    stream.read_exact(&mut reply).await?;
    Ok(reply)
}

/// Send a CONNECT request. For an unknown ATYP only the four-byte header is
/// sent (the server answers 0x08 and closes without reading an address).
async fn socks5_request(
    stream: &mut TcpStream,
    command: u8,
    address_type: u8,
    address: &[u8],
    port: u16,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut frame = vec![5u8, command, 0, address_type];
    if matches!(address_type, 0x01 | 0x03 | 0x04) {
        if address_type == 0x03 {
            frame.push(u8::try_from(address.len())?);
        }
        frame.extend_from_slice(address);
        frame.extend_from_slice(&port.to_be_bytes());
    }
    stream.write_all(&frame).await?;
    Ok(())
}

/// Read the fixed 10-byte CONNECT reply this backend emits (ATYP=IPv4).
async fn socks5_reply(stream: &mut TcpStream) -> Result<[u8; 10], Box<dyn std::error::Error>> {
    let mut reply = [0u8; 10];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut reply)).await??;
    Ok(reply)
}

/// Full SOCKS5 round trip through the local proxy: greet with "no auth", ask
/// for the fixture echo service, then require a byte-exact echo.
async fn socks5_echo(
    proxy_port: u16,
    target: SocksTarget<'_>,
    target_port: u16,
    payload: &[u8],
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut stream = tokio::time::timeout(
        Duration::from_secs(5),
        TcpStream::connect(("127.0.0.1", proxy_port)),
    )
    .await??;
    assert_eq!(socks5_greet(&mut stream, &[0x00]).await?, [5, 0]);
    match target {
        SocksTarget::Ipv4(address) => {
            socks5_request(&mut stream, 0x01, 0x01, &address, target_port).await?
        }
        SocksTarget::Domain(name) => {
            socks5_request(&mut stream, 0x01, 0x03, name.as_bytes(), target_port).await?
        }
    }
    let reply = socks5_reply(&mut stream).await?;
    assert_eq!(reply[0], 5, "unexpected SOCKS version in the CONNECT reply");
    assert_eq!(
        reply[1], 0x00,
        "SOCKS5 CONNECT was refused for {target_port}"
    );
    stream.write_all(payload).await?;
    let mut echoed = vec![0u8; payload.len()];
    tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut echoed)).await??;
    Ok(echoed)
}

async fn dynamic_counters(state: &AppState, tunnel_id: &str) -> (u64, u64) {
    let tunnels = state.tunnels.lock().await;
    let tunnel = tunnels
        .get(tunnel_id)
        .expect("dynamic tunnel must stay registered");
    (
        tunnel
            .stats
            .bytes_up
            .load(std::sync::atomic::Ordering::Acquire),
        tunnel
            .stats
            .bytes_down
            .load(std::sync::atomic::Ordering::Acquire),
    )
}

/// Dynamic (-D) coverage against the real fixture: IPv4 and domain CONNECTs,
/// protocol refusals, an open-time channel refusal, payload-only accounting,
/// the ephemeral bind/stop lifecycle, a ProxyJump chain and disconnect cleanup.
async fn smoke_dynamic_forwards(
    state: &AppState,
    endpoint: &Endpoint,
    control: &mut ChildStdin,
) -> Result<(), Box<dyn std::error::Error>> {
    let auto = ForwardDefinition {
        id: "fwd-dynamic-auto".into(),
        kind: "dynamic".into(),
        // Empty means the loopback default; the listed view must not rewrite it.
        bind_host: String::new(),
        bind_port: 0,
        dest_host: String::new(),
        dest_port: 0,
        group: "smoke".into(),
    };
    let fixed_port = free_loopback_port()?;
    let fixed = ForwardDefinition {
        id: "fwd-dynamic-fixed".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: fixed_port,
        ..auto.clone()
    };
    let profile = commands::connection_save(
        state,
        remote_profile(
            endpoint,
            "Smoke dynamic forwards",
            vec![auto.clone(), fixed.clone()],
        ),
    )?;
    let id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;

    // Ephemeral bind: the real port is reported, the persisted host/port stay
    // untouched, and a repeated start is idempotent.
    let started = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    assert_eq!(started.status, "active");
    assert_eq!(started.configured_bind_port, 0);
    assert_eq!(
        started.definition.bind_host, "",
        "the default loopback host must not be persisted by listing"
    );
    let proxy_port = started.definition.bind_port;
    assert_ne!(
        proxy_port, 0,
        "a bindPort=0 SOCKS listener must report its port"
    );
    assert!(started.label.starts_with("SOCKS5 "), "{}", started.label);
    assert!(
        started.label.ends_with(&format!(":{proxy_port}")),
        "{}",
        started.label
    );
    assert!(
        started.label.contains("127.0.0.1"),
        "the default host must be rendered: {}",
        started.label
    );
    let repeated = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    assert_eq!(
        repeated.definition.bind_port, proxy_port,
        "a repeated start must reuse the live SOCKS listener"
    );

    let ipv4_payload = b"dynamic-ipv4".to_vec();
    assert_bytes_eq(
        &socks5_echo(
            proxy_port,
            SocksTarget::Ipv4([127, 0, 0, 1]),
            endpoint.echo_port,
            &ipv4_payload,
        )
        .await?,
        &ipv4_payload,
        "SOCKS5 IPv4 CONNECT echo",
    );
    let domain_payload = b"dynamic-domain".to_vec();
    assert_bytes_eq(
        &socks5_echo(
            proxy_port,
            SocksTarget::Domain("127.0.0.1"),
            endpoint.echo_port,
            &domain_payload,
        )
        .await?,
        &domain_payload,
        "SOCKS5 domain (ATYP=3) CONNECT echo",
    );

    // Only post-handshake payload is counted: no greeting/request/reply bytes.
    let payload_total = (ipv4_payload.len() + domain_payload.len()) as u64;
    let view = wait_forward_view(state, &id, &auto.id, |view| {
        view.bytes_up == payload_total && view.bytes_down == payload_total
    })
    .await?;
    assert_eq!(view.status, "active");
    assert_eq!(view.definition.bind_port, proxy_port);
    assert_eq!(view.configured_bind_port, 0);

    // No 0x00 method offered: 05 FF, close, and no traffic.
    let mut no_method = TcpStream::connect(("127.0.0.1", proxy_port)).await?;
    assert_eq!(socks5_greet(&mut no_method, &[0x02]).await?, [5, 0xFF]);
    assert_stream_terminates(&mut no_method).await;

    // CMD other than CONNECT: 0x07 and close.
    let mut wrong_command = TcpStream::connect(("127.0.0.1", proxy_port)).await?;
    assert_eq!(socks5_greet(&mut wrong_command, &[0x00]).await?, [5, 0]);
    socks5_request(
        &mut wrong_command,
        0x02,
        0x01,
        &[127, 0, 0, 1],
        endpoint.echo_port,
    )
    .await?;
    assert_eq!(socks5_reply(&mut wrong_command).await?[1], 0x07);
    assert_stream_terminates(&mut wrong_command).await;

    // Unsupported ATYP: 0x08 and close.
    let mut wrong_type = TcpStream::connect(("127.0.0.1", proxy_port)).await?;
    assert_eq!(socks5_greet(&mut wrong_type, &[0x00]).await?, [5, 0]);
    socks5_request(&mut wrong_type, 0x01, 0x05, &[], 0).await?;
    assert_eq!(socks5_reply(&mut wrong_type).await?[1], 0x08);
    assert_stream_terminates(&mut wrong_type).await;

    // A refused direct-tcpip channel becomes 0x05. The fixture denies the port
    // at open time (a real sshd refuses when the destination is unreachable);
    // the control line is applied asynchronously, so retry briefly.
    let refused_port = free_loopback_port()?;
    write_control(control, &format!("directdeny {refused_port}"));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let mut stream = TcpStream::connect(("127.0.0.1", proxy_port)).await?;
        assert_eq!(socks5_greet(&mut stream, &[0x00]).await?, [5, 0]);
        socks5_request(&mut stream, 0x01, 0x01, &[127, 0, 0, 1], refused_port).await?;
        let reply = socks5_reply(&mut stream).await?;
        if reply[1] == 0x05 {
            assert_stream_terminates(&mut stream).await;
            break;
        }
        // The deny policy had not been applied yet: the fixture accepted the
        // channel and only then failed to connect.
        assert_eq!(reply[1], 0x00);
        drop(stream);
        if tokio::time::Instant::now() > deadline {
            return Err("the fixture never applied the direct-tcpip deny policy".into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    write_control(control, &format!("directdeny {refused_port} allow"));

    // Handshake-only exchanges and a refused target must not move the counters.
    assert_eq!(
        dynamic_counters(state, &auto.id).await,
        (payload_total, payload_total),
        "handshake bytes and refused CONNECTs must not count as traffic"
    );

    // A fixed port binds as requested, proxies traffic, then stop releases it.
    let fixed_view = commands::forward_start(state, id.clone(), fixed.id.clone()).await?;
    assert_eq!(fixed_view.status, "active");
    assert_eq!(fixed_view.definition.bind_port, fixed_port);
    assert_eq!(fixed_view.configured_bind_port, fixed_port);
    let fixed_payload = b"fixed-socks".to_vec();
    assert_bytes_eq(
        &socks5_echo(
            fixed_port,
            SocksTarget::Ipv4([127, 0, 0, 1]),
            endpoint.echo_port,
            &fixed_payload,
        )
        .await?,
        &fixed_payload,
        "fixed-port SOCKS5 echo",
    );
    commands::tunnel_stop(state, fixed.id.clone()).await?;
    let stopped = forward_view(state, &id, &fixed.id).await?;
    assert_eq!(stopped.status, "stopped");
    assert_eq!(stopped.definition.bind_port, fixed_port);
    assert_eq!(stopped.connections, 0);
    wait_port_released(fixed_port).await?;

    // The same contract rides a ProxyJump chain: the CONNECT is dialled from the
    // target session, which itself runs over the hop's channel.
    let jump_one = endpoint
        .jumps
        .first()
        .ok_or("the fixture must expose a jump host")?;
    let chain_definition = ForwardDefinition {
        id: "fwd-dynamic-chain".into(),
        kind: "dynamic".into(),
        bind_host: String::new(),
        bind_port: 0,
        dest_host: String::new(),
        dest_port: 0,
        group: "smoke".into(),
    };
    let mut chain_input = jump_profile(
        endpoint,
        "Smoke dynamic through jump",
        jump_input(jump_one, Some(&jump_one.password)),
    );
    chain_input.forwards = Some(vec![chain_definition.clone()]);
    let chain_profile = commands::connection_save(state, chain_input)?;
    let chain_id = commands::session_connect(
        state,
        ConnectRequest {
            connection_id: chain_profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    let chained =
        commands::forward_start(state, chain_id.clone(), chain_definition.id.clone()).await?;
    assert_eq!(chained.status, "active");
    assert_ne!(chained.definition.bind_port, 0);
    let chain_payload = b"dynamic-chain".to_vec();
    assert_bytes_eq(
        &socks5_echo(
            chained.definition.bind_port,
            SocksTarget::Ipv4([127, 0, 0, 1]),
            endpoint.echo_port,
            &chain_payload,
        )
        .await?,
        &chain_payload,
        "SOCKS5 through ProxyJump must reach the target's destination",
    );
    commands::tunnel_stop(state, chain_definition.id.clone()).await?;
    commands::ssh_disconnect(state, chain_id).await?;
    assert!(commands::connection_delete(state, chain_profile.id.clone()).await?);

    // Disconnect is a cleanup path of its own: the listener is released and the
    // registry forgets every dynamic tunnel of the connection.
    let restarted = commands::forward_start(state, id.clone(), auto.id.clone()).await?;
    let leaked_port = restarted.definition.bind_port;
    commands::ssh_disconnect(state, id.clone()).await?;
    assert!(
        state.tunnels.lock().await.is_empty(),
        "a disconnect must drop every dynamic tunnel of the connection"
    );
    wait_port_released(leaked_port).await?;
    assert!(commands::connection_delete(state, profile.id.clone()).await?);
    Ok(())
}

/// Three loopback ports reserved at once, so a test can hand out distinct ports
/// without a released probe being handed out again.
fn free_loopback_ports(count: usize) -> Result<Vec<u16>, Box<dyn std::error::Error>> {
    let probes = (0..count)
        .map(|_| std::net::TcpListener::bind(("127.0.0.1", 0)))
        .collect::<Result<Vec<_>, _>>()?;
    let ports = probes
        .iter()
        .map(|probe| probe.local_addr().map(|address| address.port()))
        .collect::<Result<Vec<_>, _>>()?;
    drop(probes);
    Ok(ports)
}

/// Poll the saved views until every named forward reports `expected`. Restore
/// runs in the background, so the assertion waits instead of racing it.
async fn wait_forward_status(
    state: &AppState,
    connection_id: &str,
    forward_ids: &[&str],
    expected: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let views = commands::forwards_list(state, connection_id.to_owned()).await?;
        let all = forward_ids.iter().all(|forward_id| {
            views
                .iter()
                .any(|view| view.definition.id == *forward_id && view.status == expected)
        });
        if all {
            return Ok(());
        }
        if tokio::time::Instant::now() > deadline {
            return Err(format!("forward restore never reached {expected}: {views:?}").into());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Restore contract against a real fixture: a saved profile with one forward of
/// each kind comes back after a disconnect/reconnect, the same profile with
/// `restoreForwards = false` stays stopped, and both paths leave no listener
/// behind. The traffic checks prove the restored forwards are usable, not just
/// listed as active.
async fn smoke_forward_restore(
    state: &Arc<AppState>,
    endpoint: &Endpoint,
) -> Result<(), Box<dyn std::error::Error>> {
    let ports = free_loopback_ports(3)?;
    let local = ForwardDefinition {
        id: "fwd-restore-local".into(),
        kind: "local".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: ports[0],
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "restore".into(),
    };
    let dynamic = ForwardDefinition {
        id: "fwd-restore-dynamic".into(),
        kind: "dynamic".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: ports[1],
        dest_host: String::new(),
        dest_port: 0,
        group: "restore".into(),
    };
    let remote = ForwardDefinition {
        id: "fwd-restore-remote".into(),
        kind: "remote".into(),
        bind_host: "127.0.0.1".into(),
        bind_port: ports[2],
        dest_host: endpoint.host.clone(),
        dest_port: endpoint.echo_port,
        group: "restore".into(),
    };
    let profile = commands::connection_save(
        state,
        remote_profile(
            endpoint,
            "Smoke forward restore",
            vec![local.clone(), dynamic.clone(), remote.clone()],
        ),
    )?;
    assert!(
        profile.restore_forwards,
        "new profiles default to restoring their forwards"
    );
    let ids = [local.id.as_str(), dynamic.id.as_str(), remote.id.as_str()];

    // A connect restores every saved forward without the caller asking again.
    let id = commands::session_connect_restore(
        Arc::clone(state),
        ConnectRequest {
            connection_id: profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    wait_forward_status(state, &id, &ids, "active").await?;

    // Disconnect/reconnect is the restart path: listeners are released with the
    // session and the restore run rebuilds all three.
    commands::ssh_disconnect(state, id.clone()).await?;
    assert!(
        state.tunnels.lock().await.is_empty(),
        "a disconnect must drop the restored local and dynamic listeners"
    );
    assert!(
        state.remote_forwards.lock().await.is_empty(),
        "a disconnect must drop the restored remote listener"
    );
    for port in ports.iter() {
        wait_port_released(*port).await?;
    }
    let reconnected = commands::session_connect_restore(
        Arc::clone(state),
        ConnectRequest {
            connection_id: profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    assert_eq!(reconnected, id);
    wait_forward_status(state, &reconnected, &ids, "active").await?;

    // Each restored forward carries real traffic through the fixture.
    assert_eq!(
        remote_echo(ports[0], b"restore-local").await?,
        b"restore-local",
        "the restored local forward must reach the destination"
    );
    let socks_payload = b"restore-dynamic".to_vec();
    assert_bytes_eq(
        &socks5_echo(
            ports[1],
            SocksTarget::Ipv4([127, 0, 0, 1]),
            endpoint.echo_port,
            &socks_payload,
        )
        .await?,
        &socks_payload,
        "the restored dynamic SOCKS5 forward must reach the destination",
    );
    assert_eq!(
        remote_echo(ports[2], b"restore-remote").await?,
        b"restore-remote",
        "the restored remote listener must reach the destination"
    );

    // Turning the switch off makes the same profile reconnect without starting
    // anything, and no listener may linger on the three ports.
    assert!(commands::connection_set_restore_forwards(
        state,
        profile.id.clone(),
        false
    )?);
    commands::ssh_disconnect(state, id.clone()).await?;
    let disabled = commands::session_connect_restore(
        Arc::clone(state),
        ConnectRequest {
            connection_id: profile.id.clone(),
            ..Default::default()
        },
    )
    .await?;
    // Give a (wrong) background restore the same window a correct one needs.
    tokio::time::sleep(Duration::from_millis(500)).await;
    wait_forward_status(state, &disabled, &ids, "stopped").await?;
    assert!(
        state.tunnels.lock().await.is_empty(),
        "restoreForwards=false must not start local or dynamic listeners"
    );
    assert!(
        state.remote_forwards.lock().await.is_empty(),
        "restoreForwards=false must not bind the remote listener"
    );
    for port in ports.iter() {
        wait_port_released(*port).await?;
    }

    commands::ssh_disconnect(state, disabled).await?;
    assert!(commands::connection_delete(state, profile.id.clone()).await?);
    Ok(())
}

async fn session_state(state: &AppState, id: &str) -> Result<String, String> {
    commands::session_status(state)
        .await?
        .into_iter()
        .find(|status| status.id == id)
        .map(|status| status.state)
        .ok_or_else(|| format!("session {id} is missing from session_status"))
}

fn active_sessions(store_dir: &std::path::Path) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(store_dir.join("config.json"))?)?;
    Ok(config["settings"]["activeSessions"]
        .as_array()
        .map(|values| {
            values
                .iter()
                .filter_map(|value| value.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default())
}

fn disconnect_fixture_client(stdin: &mut ChildStdin) {
    write_control(stdin, "disconnect");
}

fn write_control(stdin: &mut ChildStdin, line: &str) {
    use std::io::Write;
    let _ = stdin.write_all(format!("{line}\n").as_bytes());
    let _ = stdin.flush();
}

/// Byte-exact comparison with a locatable failure: a multi-megabyte transfer
/// must report the first differing offset instead of dumping both payloads.
fn assert_bytes_eq(actual: &[u8], expected: &[u8], context: &str) {
    if actual == expected {
        return;
    }
    let shared = actual.len().min(expected.len());
    let first = (0..shared)
        .find(|index| actual[*index] != expected[*index])
        .unwrap_or(shared);
    panic!(
        "{context}: bytes differ at offset {first} (actual {} bytes, expected {} bytes)",
        actual.len(),
        expected.len()
    );
}

fn now_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn count_secret_files(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_file())
                .count()
        })
        .unwrap_or(0)
}

async fn assert_stream_terminates(stream: &mut TcpStream) {
    let result = tokio::time::timeout(Duration::from_secs(2), async {
        let mut byte = [0u8; 1];
        stream.read(&mut byte).await
    })
    .await
    .expect("forwarding connection did not terminate after stop/disconnect");
    match result {
        Ok(0) => {}
        Err(_) => {}
        Ok(_) => panic!("forwarding connection remained open after stop/disconnect"),
    }
}
