use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use srs_tauri::commands::{self, AppState};
use srs_tauri::secrets;
use srs_tauri::{smoke_configure_store, ConnectRequest, ConnectionInput, ForwardDefinition};
use srs_tauri::{smoke_delete_hostkey, smoke_hostkey_exists, smoke_overwrite_hostkey};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Debug, Deserialize)]
struct Endpoint {
    host: String,
    port: u16,
    username: String,
    #[serde(rename = "echoPort")]
    echo_port: u16,
    #[serde(rename = "userPrivateKey")]
    user_private_key: String,
    #[serde(rename = "rsaUserPrivateKey", default)]
    rsa_user_private_key: String,
    root: String,
}

struct ServerProcess(Child);
impl Drop for ServerProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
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
    let state = AppState::default();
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
    drop(child);
    let _ = std::fs::remove_dir_all(&endpoint.root);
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
            "closed_session_reaped_and_reconnectable"
        ]
    });
    println!("{}", serde_json::to_string_pretty(&evidence)?);
    result?;
    Ok(())
}

async fn smoke(
    state: &AppState,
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
    )
    .await;
    assert!(
        oversized_write.unwrap_err().contains("8388608-byte limit"),
        "8 MiB write cap was not enforced"
    );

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
    assert_eq!(
        count_secret_files(&secret_dir),
        1,
        "the oversized key must be stored in exactly one encrypted overflow file"
    );
    for entry in std::fs::read_dir(&secret_dir)? {
        let stored = std::fs::read(entry?.path())?;
        let stored = String::from_utf8_lossy(&stored);
        assert!(!stored.contains("PRIVATE KEY"));
        assert!(!stored.contains(&endpoint.rsa_user_private_key));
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
    assert!(tokio::time::timeout(
        Duration::from_secs(2),
        TcpStream::connect(("127.0.0.1", tunnel.local_port))
    )
    .await
    .is_err());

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
    commands::ssh_disconnect(state, id.clone()).await?;
    *active_connection = None;
    assert_stream_terminates(&mut stream).await;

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
    use std::io::Write;
    let _ = stdin.write_all(b"disconnect\n");
    let _ = stdin.flush();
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
