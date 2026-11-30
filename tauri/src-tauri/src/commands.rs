use std::collections::HashMap;
use std::io::Read as StdRead;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use anyhow::Error as ClientError;
use base64::read::DecoderReader;
use base64::Engine;
use russh::client::{self, Handler};
use russh::keys::PublicKeyOrCertificate;
use russh::Disconnect;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::{hostkeys, secrets};

const MAX_READ_BYTES: usize = 8 * 1024 * 1024;
const MAX_WRITE_BYTES: usize = MAX_READ_BYTES;
const MAX_BASE64_BYTES: usize = (MAX_WRITE_BYTES + 2) / 3 * 4;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_FORWARD_ID: AtomicU64 = AtomicU64::new(1);

fn next_id(prefix: &str) -> String {
    format!("{prefix}-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed))
}

fn fingerprint_bytes(encoded: &[u8]) -> String {
    format!(
        "SHA256:{}",
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(Sha256::digest(encoded))
    )
}

fn fingerprint(public_key: &ssh_key::PublicKey) -> Result<String, ClientError> {
    let encoded = public_key
        .to_bytes()
        .map_err(|error| anyhow::Error::msg(format!("Could not encode SSH host key: {error}")))?;
    Ok(fingerprint_bytes(&encoded))
}

pub struct ClientHandler {
    host: String,
    port: u16,
}

impl ClientHandler {
    fn new(host: &str, port: u16) -> Self {
        Self {
            host: host.to_owned(),
            port,
        }
    }
}

impl Handler for ClientHandler {
    type Error = ClientError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let actual = fingerprint(&server_public_key.public_key())?;
        hostkeys::verify_or_pin(&self.host, self.port, &actual).map_err(anyhow::Error::msg)?;
        Ok(true)
    }
}

pub struct Connection {
    pub ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    pub sftp: Arc<SftpSession>,
}

type ForwarderRegistry = Arc<StdMutex<HashMap<u64, JoinHandle<()>>>>;

pub struct Tunnel {
    connection_id: String,
    listener: Arc<TcpListener>,
    cancelled: Arc<AtomicBool>,
    accept: JoinHandle<()>,
    forwarders: ForwarderRegistry,
}

impl Tunnel {
    async fn stop(self) {
        self.cancelled.store(true, Ordering::Release);
        drop(self.listener);
        self.accept.abort();
        let _ = self.accept.await;

        let forwarders = {
            let mut registry = self
                .forwarders
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            registry.drain().map(|(_, task)| task).collect::<Vec<_>>()
        };
        for task in &forwarders {
            task.abort();
        }
        for task in forwarders {
            let _ = task.await;
        }
    }
}

#[derive(Default)]
pub struct AppState {
    pub connections: Mutex<HashMap<String, Connection>>,
    pub tunnels: Mutex<HashMap<String, Tunnel>>,
    // Serializes connection/tunnel registration and removal so a tunnel cannot
    // be registered after its connection has been disconnected.
    pub lifecycle: Mutex<()>,
}

#[derive(Serialize)]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub len: u64,
}

#[derive(Serialize)]
pub struct SftpContent {
    pub bytes: usize,
    pub base64: String,
}

async fn connection(
    state: &AppState,
    id: &str,
) -> Result<(Arc<Mutex<client::Handle<ClientHandler>>>, Arc<SftpSession>), String> {
    let connections = state.connections.lock().await;
    let connection = connections
        .get(id)
        .ok_or_else(|| "SSH connection not found".to_string())?;
    Ok((connection.ssh.clone(), connection.sftp.clone()))
}

fn validate_port(port: u16) -> Result<(), String> {
    if port == 0 {
        Err("Port must be between 1 and 65535".into())
    } else {
        Ok(())
    }
}

pub async fn ssh_connect(
    state: &AppState,
    host: String,
    port: u16,
    username: String,
    password: String,
    credential_name: Option<String>,
) -> Result<String, String> {
    let host = host.trim().to_owned();
    let username = username.trim().to_owned();
    if host.is_empty() || username.is_empty() {
        return Err("Host and username must not be empty".into());
    }
    validate_port(port)?;
    // A blank password asks Rust to load the named credential; it is never returned to JS.
    let password = if password.is_empty() {
        let name = credential_name
            .filter(|name| !name.trim().is_empty())
            .ok_or_else(|| "Password or secret name is required".to_string())?;
        secrets::get(&name)?
    } else {
        password
    };
    let config = Arc::new(client::Config::default());
    let mut ssh = client::connect(
        config,
        (host.as_str(), port),
        ClientHandler::new(&host, port),
    )
    .await
    .map_err(|error| format!("SSH connection failed: {error}"))?;
    let authenticated = ssh
        .authenticate_password(username, password)
        .await
        .map_err(|error| format!("SSH authentication failed: {error}"))?;
    if !authenticated.success() {
        return Err("SSH authentication was rejected".into());
    }
    let channel = ssh
        .channel_open_session()
        .await
        .map_err(|error| format!("Could not open SSH channel: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("Could not start SFTP: {error}"))?;
    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("SFTP initialization failed: {error}"))?;

    let id = next_id("conn");
    let _lifecycle = state.lifecycle.lock().await;
    state.connections.lock().await.insert(
        id.clone(),
        Connection {
            ssh: Arc::new(Mutex::new(ssh)),
            sftp: Arc::new(sftp),
        },
    );
    Ok(id)
}

pub async fn ssh_disconnect(state: &AppState, connection_id: String) -> Result<(), String> {
    let (removed_tunnels, connection) = {
        let _lifecycle = state.lifecycle.lock().await;
        let removed_tunnels = {
            let mut tunnels = state.tunnels.lock().await;
            let ids = tunnels
                .iter()
                .filter(|(_, tunnel)| tunnel.connection_id == connection_id)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| tunnels.remove(&id))
                .collect::<Vec<_>>()
        };
        let connection = state.connections.lock().await.remove(&connection_id);
        (removed_tunnels, connection)
    };

    // Cleanup can block on network IO. The lifecycle lock only protects map
    // mutation; releasing it here lets unrelated connections/tunnels proceed.
    for tunnel in removed_tunnels {
        tunnel.stop().await;
    }
    let connection = connection.ok_or_else(|| "SSH connection not found".to_string())?;
    let _ = connection.sftp.close().await;
    let _ = connection
        .ssh
        .lock()
        .await
        .disconnect(Disconnect::ByApplication, "Application disconnect", "")
        .await;
    Ok(())
}

pub async fn sftp_list(
    state: &AppState,
    connection_id: String,
    path: String,
) -> Result<Vec<SftpEntry>, String> {
    let (_, sftp) = connection(state, &connection_id).await?;
    let entries = sftp
        .read_dir(path)
        .await
        .map_err(|error| format!("SFTP list failed: {error}"))?;
    Ok(entries
        .map(|entry| SftpEntry {
            name: entry.file_name().to_string(),
            path: entry.path().to_string(),
            is_dir: entry.file_type().is_dir(),
            len: entry.metadata().len(),
        })
        .collect())
}

pub async fn sftp_read(
    state: &AppState,
    connection_id: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<SftpContent, String> {
    let limit = max_bytes.unwrap_or(MAX_READ_BYTES).min(MAX_READ_BYTES);
    let (_, sftp) = connection(state, &connection_id).await?;
    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|error| format!("SFTP stat failed: {error}"))?;
    if metadata.len() > limit as u64 {
        return Err(format!(
            "File is {} bytes; limit is {limit} bytes",
            metadata.len()
        ));
    }
    let mut file = sftp
        .open(&path)
        .await
        .map_err(|error| format!("SFTP open failed: {error}"))?;
    // Read one extra byte to enforce the cap even if the file grows after stat.
    let mut data = Vec::new();
    (&mut file)
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| format!("SFTP read failed: {error}"))?;
    let _ = file.close().await;
    if data.len() > limit {
        return Err(format!("File exceeds {limit}-byte read limit"));
    }
    Ok(SftpContent {
        bytes: data.len(),
        base64: base64::engine::general_purpose::STANDARD.encode(data),
    })
}

fn decode_sftp_write(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > MAX_BASE64_BYTES {
        return Err(format!(
            "SFTP write payload exceeds the {MAX_WRITE_BYTES}-byte limit"
        ));
    }
    let decoder = DecoderReader::new(
        std::io::Cursor::new(encoded.as_bytes()),
        &base64::engine::general_purpose::STANDARD,
    );
    let mut data = Vec::new();
    decoder
        .take(MAX_WRITE_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|error| format!("Invalid base64 payload: {error}"))?;
    if data.len() > MAX_WRITE_BYTES {
        return Err(format!(
            "SFTP write payload exceeds the {MAX_WRITE_BYTES}-byte limit"
        ));
    }
    Ok(data)
}

pub async fn sftp_write(
    state: &AppState,
    connection_id: String,
    path: String,
    base64: String,
) -> Result<(), String> {
    let data = decode_sftp_write(&base64)?;
    let (_, sftp) = connection(state, &connection_id).await?;
    sftp.write(path, &data)
        .await
        .map_err(|error| format!("SFTP write failed: {error}"))
}

async fn forward_one(
    ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    mut local: TcpStream,
    host: String,
    port: u16,
) {
    let remote = match ssh
        .lock()
        .await
        .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
        .await
    {
        Ok(channel) => channel.into_stream(),
        Err(_) => return,
    };
    let mut remote = remote;
    let _ = tokio::io::copy_bidirectional(&mut local, &mut remote).await;
}

#[derive(Serialize)]
pub struct TunnelStarted {
    pub id: String,
    pub local_port: u16,
}

pub async fn tunnel_start(
    state: &AppState,
    connection_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<TunnelStarted, String> {
    let remote_host = remote_host.trim().to_owned();
    if remote_host.is_empty() {
        return Err("Remote host must not be empty".into());
    }
    validate_port(remote_port)?;
    let _lifecycle = state.lifecycle.lock().await;
    // The production baseline remains loopback-only until forwarding parity lands.
    let listener = Arc::new(
        TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|error| format!("Could not bind loopback tunnel: {error}"))?,
    );
    let actual_port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let (ssh, _) = connection(state, &connection_id).await?;
    let id = next_id("tunnel");
    let cancelled = Arc::new(AtomicBool::new(false));
    let forwarders: ForwarderRegistry = Arc::new(StdMutex::new(HashMap::new()));
    let accept_listener = listener.clone();
    let accept_cancelled = cancelled.clone();
    let accept_forwarders = forwarders.clone();
    let accept = tokio::spawn(async move {
        loop {
            if accept_cancelled.load(Ordering::Acquire) {
                break;
            }
            match accept_listener.accept().await {
                Ok((local, _)) => {
                    if accept_cancelled.load(Ordering::Acquire) {
                        break;
                    }
                    let forward_id = NEXT_FORWARD_ID.fetch_add(1, Ordering::Relaxed);
                    let task = tokio::spawn(forward_one(
                        ssh.clone(),
                        local,
                        remote_host.clone(),
                        remote_port,
                    ));
                    // Registration is synchronous: there is no await gap in
                    // which stop/disconnect could miss a newly spawned task.
                    let mut registry = accept_forwarders
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    registry.retain(|_, task| !task.is_finished());
                    registry.insert(forward_id, task);
                    drop(registry);
                    if accept_cancelled.load(Ordering::Acquire) {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    state.tunnels.lock().await.insert(
        id.clone(),
        Tunnel {
            connection_id,
            listener,
            cancelled,
            accept,
            forwarders,
        },
    );
    Ok(TunnelStarted {
        id,
        local_port: actual_port,
    })
}

pub async fn tunnel_stop(state: &AppState, tunnel_id: String) -> Result<(), String> {
    let tunnel = {
        let _lifecycle = state.lifecycle.lock().await;
        state
            .tunnels
            .lock()
            .await
            .remove(&tunnel_id)
            .ok_or_else(|| "Tunnel not found".to_string())?
    };
    tunnel.stop().await;
    Ok(())
}

pub fn credential_set(name: &str, value: &str) -> Result<(), String> {
    secrets::set(name, value)
}
pub fn credential_delete(name: &str) -> Result<(), String> {
    secrets::delete(name)
}
pub fn credential_exists(name: &str) -> Result<bool, String> {
    secrets::exists(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{INTERNAL_HOSTKEY_PREFIX, LEGACY_HOSTKEY_PREFIX};

    #[test]
    fn sha256_fingerprint_is_stable() {
        assert_eq!(
            fingerprint_bytes(b"test host key"),
            fingerprint_bytes(b"test host key")
        );
        assert_eq!(
            fingerprint_bytes(b"test host key"),
            "SHA256:mMqNFkZX1musX+JNx4OV7g8Qo14Z0TWl8OwJN0GrZcY"
        );
        assert_ne!(fingerprint_bytes(b"key one"), fingerprint_bytes(b"key two"));
    }

    #[test]
    fn credential_commands_reject_hostkey_prefixes() {
        let names = [
            format!("{LEGACY_HOSTKEY_PREFIX}example.com:22"),
            format!(
                "  {}EXAMPLE.com:22  ",
                LEGACY_HOSTKEY_PREFIX.to_ascii_uppercase()
            ),
            format!("{INTERNAL_HOSTKEY_PREFIX}example.com:22"),
        ];
        for name in names {
            assert!(credential_set(&name, "SHA256:attacker").is_err());
            assert!(credential_delete(&name).is_err());
            assert!(credential_exists(&name).is_err());
        }
    }

    #[test]
    fn sftp_write_boundaries_are_enforced_before_io() {
        let exact = vec![0u8; MAX_WRITE_BYTES];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&exact);
        assert_eq!(decode_sftp_write(&encoded).unwrap(), exact);

        let oversized = vec![0u8; MAX_WRITE_BYTES + 1];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&oversized);
        assert!(decode_sftp_write(&encoded)
            .unwrap_err()
            .contains(&format!("{MAX_WRITE_BYTES}-byte limit")));
        assert!(decode_sftp_write("not valid base64!").is_err());
    }
}
