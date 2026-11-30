use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use srs_tauri::commands::{self, AppState};
use srs_tauri::secrets;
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
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let mut lines = BufReader::new(child.0.stdout.take().expect("server stdout"));
    let mut line = String::new();
    lines.read_line(&mut line)?;
    let endpoint: Endpoint = serde_json::from_str(&line)?;
    let unique = format!("srs-tauri:smoke:{}:{}", std::process::id(), endpoint.port);
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);
    let state = AppState::default();
    let mut connection_id = None;
    let result = smoke(&state, &endpoint, &unique, &mut connection_id).await;
    if let Some(id) = connection_id {
        let _ = commands::ssh_disconnect(&state, id).await;
    }
    let _ = secrets::delete(&unique);
    let _ = smoke_delete_hostkey(&endpoint.host, endpoint.port);
    drop(child);
    let _ = std::fs::remove_dir_all(&endpoint.root);
    let evidence = serde_json::json!({
        "status": if result.is_ok() { "pass" } else { "fail" },
        "checks": [
            "credential_manager_set_exists_read_delete",
            "password_auth_via_internal_secret",
            "hostkey_prefix_rejected",
            "host_key_tofu_persisted",
            "changed_host_key_rejected",
            "sftp_list_read_write",
            "read_limit_rejected",
            "sftp_write_limit_rejected",
            "loopback_direct_tcpip_echo",
            "tunnel_stop",
            "tunnel_stop_terminates_active_connection",
            "disconnect_terminates_active_connection",
            "disconnect_start_race_no_orphans"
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
    active_connection: &mut Option<String>,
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
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(hello.base64)?)?,
        "hello from test server\n"
    );

    let payload = b"Tauri v2 SFTP smoke\n";
    commands::sftp_write(
        state,
        id.clone(),
        "/written.txt".into(),
        base64::engine::general_purpose::STANDARD.encode(payload),
    )
    .await?;
    let written = commands::sftp_read(state, id.clone(), "/written.txt".into(), None).await?;
    assert_eq!(
        base64::engine::general_purpose::STANDARD.decode(written.base64)?,
        payload
    );

    std::fs::write(
        std::path::Path::new(&endpoint.root).join("too-big.bin"),
        vec![0u8; 8 * 1024 * 1024 + 1],
    )?;
    let oversized = commands::sftp_read(state, id.clone(), "/too-big.bin".into(), None).await;
    assert!(oversized.is_err(), "8 MiB read cap was not enforced");

    let oversized_write = vec![0u8; 8 * 1024 * 1024 + 1];
    let oversized_write = commands::sftp_write(
        state,
        id.clone(),
        "/too-big-write.bin".into(),
        base64::engine::general_purpose::STANDARD.encode(oversized_write),
    )
    .await;
    assert!(
        oversized_write.unwrap_err().contains("8388608-byte limit"),
        "8 MiB write cap was not enforced"
    );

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
    let second = commands::ssh_connect(
        state,
        endpoint.host.clone(),
        endpoint.port,
        endpoint.username.clone(),
        "testpass".into(),
        None,
    )
    .await?;
    commands::ssh_disconnect(state, second).await?;

    let tunnel = commands::tunnel_start(
        state,
        id.clone(),
        0,
        endpoint.host.clone(),
        endpoint.echo_port,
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
            ),
            commands::ssh_disconnect(state, race_id.clone())
        );
        assert!(disconnected.is_ok());
        if let Ok(tunnel) = started {
            assert!(tokio::time::timeout(
                Duration::from_secs(2),
                TcpStream::connect(("127.0.0.1", tunnel.local_port))
            )
            .await
            .is_err());
        }
        assert!(state.tunnels.lock().await.is_empty());
    }

    commands::credential_delete(credential_name)?;
    assert!(!commands::credential_exists(credential_name)?);
    Ok(())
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
