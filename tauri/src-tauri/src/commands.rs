use std::collections::HashMap;
use std::fs;
use std::io::Read as StdRead;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use anyhow::Error as ClientError;
use base64::read::DecoderReader;
use base64::Engine;
use russh::client::{self, Handler};
use russh::keys::agent::client::AgentClient;
use russh::keys::{PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::Disconnect;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use crate::model::{
    ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition, ForwardView,
    SessionStatus,
};
use crate::store::Store;
use crate::{hostkeys, secrets};

// Absolute SFTP read ceiling. Markdown image previews explicitly request
// IMAGE_READ_BYTES (20 MiB, matching the README); ordinary editor reads keep
// the smaller DEFAULT_TEXT_READ_BYTES default so text files stay responsive.
const MAX_READ_BYTES: usize = 20 * 1024 * 1024;
const DEFAULT_TEXT_READ_BYTES: usize = 8 * 1024 * 1024;
const MAX_WRITE_BYTES: usize = 8 * 1024 * 1024;
const MAX_BASE64_BYTES: usize = (MAX_WRITE_BYTES + 2) / 3 * 4;

// Network liveness. Keepalives detect a silently dead peer; the inactivity
// reaper then drops a connection that stops answering them, so a dead network
// cannot leave a session registered forever. Both are generous enough that an
// idle connection that still answers keepalives stays open.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const INACTIVITY_TIMEOUT: Duration = Duration::from_secs(120);
// Teardown is best-effort: closing SFTP or sending Disconnect must never block
// removing a connection/tunnel from the registry on a black-holed network.
const TEARDOWN_TIMEOUT: Duration = Duration::from_secs(5);

// Marker shared with api.rs so a stale-mtime write surfaces as code ECONFLICT,
// which the renderer already handles with its overwrite-confirmation dialog.
pub const CONFLICT_ERROR_CODE: &str = "ECONFLICT";

// Session lookups that race with an automatic reap fail with this message. It
// is also the text api.rs maps to the renderer's `not_found` error code.
const SESSION_NOT_FOUND: &str = "SSH connection not found";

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
    policy: hostkeys::HostKeyPolicy,
}

impl ClientHandler {
    fn new(host: &str, port: u16, policy: hostkeys::HostKeyPolicy) -> Self {
        Self {
            host: host.to_owned(),
            port,
            policy,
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
        hostkeys::verify_with_policy(&self.host, self.port, &actual, self.policy)
            .map_err(anyhow::Error::msg)?;
        Ok(true)
    }
}

pub struct Connection {
    pub ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    pub sftp: Arc<SftpSession>,
}

type ForwarderRegistry = Arc<StdMutex<HashMap<u64, JoinHandle<()>>>>;

#[derive(Default)]
pub struct ForwardStats {
    pub bytes_up: Arc<AtomicU64>,
    pub bytes_down: Arc<AtomicU64>,
}

pub struct Tunnel {
    connection_id: String,
    listener: Arc<TcpListener>,
    cancelled: Arc<AtomicBool>,
    accept: JoinHandle<()>,
    forwarders: ForwarderRegistry,
    pub stats: Arc<ForwardStats>,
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
    pub store: StdMutex<Option<Arc<Store>>>,
    pub mini: AtomicBool,
    pub mini_pinned: AtomicBool,
    pub restore_size: StdMutex<Option<(u32, u32)>>,
    // Serializes connection/tunnel registration and removal so a tunnel cannot
    // be registered after its connection has been disconnected.
    pub lifecycle: Mutex<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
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
    pub mtime: Option<u64>,
    pub mode: Option<u32>,
}

async fn connection(
    state: &AppState,
    id: &str,
) -> Result<(Arc<Mutex<client::Handle<ClientHandler>>>, Arc<SftpSession>), String> {
    let connections = state.connections.lock().await;
    let connection = connections
        .get(id)
        .ok_or_else(|| SESSION_NOT_FOUND.to_string())?;
    Ok((connection.ssh.clone(), connection.sftp.clone()))
}

/// A registered handle whose transport already closed (peer reset, keepalive
/// expiry, server shutdown) can no longer serve SFTP or tunnels. Such a stale
/// entry must never be reported as connected, and a reconnect request must not
/// reuse it.
async fn session_transport_closed(state: &AppState, id: &str) -> bool {
    let ssh = {
        let connections = state.connections.lock().await;
        connections.get(id).map(|connection| connection.ssh.clone())
    };
    match ssh {
        Some(ssh) => ssh.lock().await.is_closed(),
        None => false,
    }
}

/// Tear down a session whose transport closed through the normal disconnect
/// path, so its tunnels stop, the registry entry disappears and activeSessions
/// stops advertising it. Returns true when a stale session was reaped.
async fn reap_closed_session(state: &AppState, id: &str) -> bool {
    if !session_transport_closed(state, id).await {
        return false;
    }
    // ssh_disconnect reports "not found" when a concurrent teardown already
    // removed the entry; the session is gone either way.
    let _ = ssh_disconnect(state, id.to_string()).await;
    true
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
    session_connect(
        state,
        ConnectRequest {
            connection_id: String::new(),
            host,
            port,
            username,
            auth_type: "password".into(),
            password,
            credential_name,
            private_key_path: String::new(),
            private_key: String::new(),
            passphrase: String::new(),
            agent: String::new(),
            jump: Vec::new(),
            host_key_policy: "tofu".into(),
        },
    )
    .await
}

/// RSA signature hash selection (RFC 8332). Passing `None` to russh for an RSA
/// key means the legacy `ssh-rsa`/SHA-1 signature, which modern servers reject.
/// Ask the server which `rsa-sha2-*` algorithms it accepts and use the best one;
/// non-RSA keys (where the hash is ignored) and servers without the
/// `server-sig-algs` extension keep the default `None`.
async fn rsa_hash_alg(
    ssh: &client::Handle<ClientHandler>,
    public_key: &ssh_key::PublicKey,
) -> Option<ssh_key::HashAlg> {
    if !public_key.algorithm().is_rsa() {
        return None;
    }
    // russh returns `Option<Option<HashAlg>>`: the outer option reports whether
    // the server advertised `server-sig-algs`, the inner one the chosen hash.
    ssh.best_supported_rsa_hash().await.ok().flatten().flatten()
}

async fn authenticate_agent<S>(
    ssh: &mut client::Handle<ClientHandler>,
    username: &str,
    mut agent: AgentClient<S>,
) -> Result<bool, String>
where
    S: russh::keys::agent::client::AgentStream + Send + Unpin + 'static,
{
    use russh::keys::agent::AgentIdentity;
    let identities = agent
        .request_identities()
        .await
        .map_err(|error| format!("Could not list SSH agent identities: {error}"))?;
    let mut usable = false;
    for identity in identities {
        let AgentIdentity::PublicKey { key, .. } = identity else {
            continue;
        };
        usable = true;
        let hash_alg = rsa_hash_alg(ssh, &key).await;
        if ssh
            .authenticate_publickey_with(username, key, hash_alg, &mut agent)
            .await
            .map_err(|error| format!("SSH agent authentication failed: {error}"))?
            .success()
        {
            return Ok(true);
        }
    }
    if !usable {
        return Err("SSH agent has no usable public-key identities".to_string());
    }
    Ok(false)
}

fn expand_local_path(value: &str) -> std::path::PathBuf {
    let path = std::path::PathBuf::from(value);
    if value == "~" || value.starts_with("~/") || value.starts_with("~\\") {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let suffix = value[1..].trim_start_matches(&['/', '\\'][..]);
            return std::path::PathBuf::from(home).join(suffix);
        }
    }
    path
}

async fn authenticate(
    ssh: &mut client::Handle<ClientHandler>,
    request: &ConnectRequest,
) -> Result<(), String> {
    let success = match request.auth_type.as_str() {
        "password" => {
            let password = if request.password.is_empty() {
                let name = request
                    .credential_name
                    .as_deref()
                    .filter(|name| !name.trim().is_empty())
                    .ok_or_else(|| "Password or credential name is required".to_string())?;
                secrets::get(name)?
            } else {
                request.password.clone()
            };
            ssh.authenticate_password(request.username.clone(), password)
                .await
                .map_err(|error| format!("SSH authentication failed: {error}"))?
                .success()
        }
        "key" => {
            let encoded = if !request.private_key.is_empty() {
                if request.private_key.len() > 1024 * 1024 {
                    return Err("Private key content exceeds the 1 MiB limit".to_string());
                }
                request.private_key.clone()
            } else if !request.private_key_path.trim().is_empty() {
                let key_path = expand_local_path(request.private_key_path.trim());
                let metadata = fs::metadata(&key_path)
                    .map_err(|error| format!("Could not read private key: {error}"))?;
                if metadata.len() > 1024 * 1024 {
                    return Err("Private key file exceeds the 1 MiB limit".into());
                }
                fs::read_to_string(&key_path)
                    .map_err(|error| format!("Could not read private key: {error}"))?
            } else {
                return Err("Private key path or key content is required".into());
            };
            let mut key = ssh_key::PrivateKey::from_openssh(encoded.as_bytes())
                .map_err(|error| format!("Invalid private key: {error}"))?;
            if key.is_encrypted() {
                if request.passphrase.is_empty() {
                    return Err("Private key passphrase is required".into());
                }
                key = key
                    .decrypt(request.passphrase.as_bytes())
                    .map_err(|error| format!("Could not decrypt private key: {error}"))?;
            }
            let hash_alg = rsa_hash_alg(ssh, key.public_key()).await;
            ssh.authenticate_publickey(
                request.username.clone(),
                PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
            )
            .await
            .map_err(|error| format!("SSH authentication failed: {error}"))?
            .success()
        }
        "agent" => {
            #[cfg(windows)]
            {
                macro_rules! authenticate_with {
                    ($agent:expr) => {
                        authenticate_agent(ssh, &request.username, $agent.dynamic()).await
                    };
                }
                if request.agent.trim().is_empty() {
                    let agent = AgentClient::connect_pageant()
                        .await
                        .map_err(|error| format!("Could not connect to Pageant: {error}"))?;
                    authenticate_with!(agent)?
                } else {
                    let agent = AgentClient::connect_named_pipe(request.agent.trim())
                        .await
                        .map_err(|error| format!("Could not connect to SSH agent pipe: {error}"))?;
                    authenticate_with!(agent)?
                }
            }
            #[cfg(not(windows))]
            {
                let path = if request.agent.trim().is_empty() {
                    std::env::var("SSH_AUTH_SOCK")
                        .map_err(|_| "SSH_AUTH_SOCK is not set".to_string())?
                } else {
                    request.agent.clone()
                };
                let agent = AgentClient::connect_uds(path)
                    .await
                    .map_err(|error| format!("Could not connect to SSH agent: {error}"))?;
                authenticate_agent(ssh, &request.username, agent.dynamic()).await?
            }
        }
        _ => return Err("Authentication type must be password, key, or agent".into()),
    };
    if !success {
        return Err("SSH authentication was rejected".into());
    }
    Ok(())
}

fn store(state: &AppState) -> Result<Arc<Store>, String> {
    state
        .store
        .lock()
        .map_err(|_| "Store lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "Configuration store is not initialized".to_string())
}

/// Transport liveness settings applied to every SSH connection: keepalives keep
/// an idle but healthy link alive, while the inactivity timeout reaps a peer
/// that stopped answering them.
fn transport_config() -> Arc<client::Config> {
    let mut config = client::Config::default();
    config.keepalive_interval = Some(KEEPALIVE_INTERVAL);
    config.inactivity_timeout = Some(INACTIVITY_TIMEOUT);
    Arc::new(config)
}

fn record_active_session(state: &AppState, id: &str, active: bool) -> Result<(), String> {
    let Ok(store) = store(state) else {
        return Ok(());
    };
    // Legacy one-off smoke connections are not persisted profiles and must not
    // pollute restart recovery.
    if store.get_profile(id).is_err() {
        return Ok(());
    }
    let mut sessions = store.active_sessions();
    if active {
        if !sessions.iter().any(|value| value == id) {
            sessions.push(id.to_string());
        }
    } else {
        sessions.retain(|value| value != id);
    }
    store.set_active_sessions(sessions)
}

pub async fn session_connect(
    state: &AppState,
    mut request: ConnectRequest,
) -> Result<String, String> {
    if !request.connection_id.trim().is_empty() {
        request = store(state)?.connect_request(request.connection_id.trim())?;
    }
    if !request.jump.is_empty() {
        return Err("ProxyJump connections require the B2 implementation".into());
    }
    let host = request.host.trim().to_owned();
    let username = request.username.trim().to_owned();
    if host.is_empty() || username.is_empty() {
        return Err("Host and username must not be empty".into());
    }
    validate_port(request.port)?;
    let policy = hostkeys::HostKeyPolicy::parse(&request.host_key_policy)?;
    let id = if request.connection_id.trim().is_empty() {
        next_id("conn")
    } else {
        request.connection_id.trim().to_string()
    };
    if state.connections.lock().await.contains_key(&id) {
        // A closed handle cannot be reused: the caller may have edited the
        // saved profile, so tear the dead session down and authenticate again
        // with the (already reloaded) request instead of returning the stale id.
        if !session_transport_closed(state, &id).await {
            return Ok(id);
        }
        let _ = ssh_disconnect(state, id.clone()).await;
    }
    let config = transport_config();
    let mut ssh = tokio::time::timeout(
        CONNECT_TIMEOUT,
        client::connect(
            config,
            (host.as_str(), request.port),
            ClientHandler::new(&host, request.port, policy),
        ),
    )
    .await
    .map_err(|_| {
        format!(
            "SSH connection timed out after {} seconds",
            CONNECT_TIMEOUT.as_secs()
        )
    })?
    .map_err(|error| format!("SSH connection failed: {error}"))?;
    authenticate(&mut ssh, &request).await?;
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

    let _lifecycle = state.lifecycle.lock().await;
    state.connections.lock().await.insert(
        id.clone(),
        Connection {
            ssh: Arc::new(Mutex::new(ssh)),
            sftp: Arc::new(sftp),
        },
    );
    record_active_session(state, &id, true)?;
    Ok(id)
}

pub fn connections_list(state: &AppState) -> Result<Vec<ConnectionProfile>, String> {
    store(state)?.list_connections()
}

pub fn connection_save(
    state: &AppState,
    input: ConnectionInput,
) -> Result<ConnectionProfile, String> {
    store(state)?.save_connection(input)
}

pub async fn connection_delete(state: &AppState, id: String) -> Result<bool, String> {
    // Use the normal disconnect path first so tunnels and the SSH handle are
    // fully torn down before credentials/configuration disappear. The registry
    // cannot be inspected atomically with the teardown, though: an automatic
    // reap of a closed transport may remove the handle in between, and
    // ssh_disconnect then reports "not found". That session is already gone, so
    // deletion must continue instead of leaving an undeletable profile behind.
    match ssh_disconnect(state, id.clone()).await {
        Ok(()) => {}
        Err(error) if error == SESSION_NOT_FOUND => {}
        Err(error) => return Err(error),
    }
    store(state)?.delete_connection(&id)
}

pub fn connection_set_restore_forwards(
    state: &AppState,
    id: String,
    enabled: bool,
) -> Result<bool, String> {
    store(state)?.set_restore_forwards(&id, enabled)
}

pub async fn forwards_list(state: &AppState, id: String) -> Result<Vec<ForwardView>, String> {
    let profile = store(state)?.get_profile(&id)?;
    let tunnels = state.tunnels.lock().await;
    Ok(profile
        .forwards
        .into_iter()
        .map(|mut definition| {
            // Keep the persisted value before an active tunnel replaces
            // bind_port with the real listener port. A configured 0 (ephemeral)
            // must survive list->save round-trips instead of turning into the
            // random port that happened to be allocated.
            let configured_bind_port = definition.bind_port;
            let status = if definition.kind != "local"
                || !matches!(
                    definition.bind_host.as_str(),
                    "127.0.0.1" | "localhost" | "::1"
                ) {
                "unsupported"
            } else if let Some(tunnel) = tunnels.get(&definition.id) {
                if let Ok(address) = tunnel.listener.local_addr() {
                    definition.bind_port = address.port();
                }
                "active"
            } else {
                "stopped"
            };
            let label = if definition.kind == "dynamic" {
                format!("dynamic {}:{}", definition.bind_host, definition.bind_port)
            } else {
                format!(
                    "{} {}:{} → {}:{}",
                    definition.kind,
                    definition.bind_host,
                    definition.bind_port,
                    definition.dest_host,
                    definition.dest_port
                )
            };
            let (connections, bytes_up, bytes_down) = tunnels
                .get(&definition.id)
                .map(|tunnel| {
                    let connections = tunnel
                        .forwarders
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .values()
                        .filter(|task| !task.is_finished())
                        .count() as u64;
                    (
                        connections,
                        tunnel.stats.bytes_up.load(Ordering::Acquire),
                        tunnel.stats.bytes_down.load(Ordering::Acquire),
                    )
                })
                .unwrap_or_default();
            ForwardView {
                definition,
                configured_bind_port,
                label,
                status: status.into(),
                connections,
                bytes_up,
                bytes_down,
            }
        })
        .collect())
}

pub fn forwards_save(
    state: &AppState,
    id: String,
    forwards: Vec<ForwardDefinition>,
) -> Result<Vec<ForwardDefinition>, String> {
    store(state)?.save_forwards(&id, forwards)
}

pub fn settings_get(
    state: &AppState,
    key: String,
    default: serde_json::Value,
) -> Result<serde_json::Value, String> {
    store(state)?.get_setting(&key, default)
}

pub fn settings_set(
    state: &AppState,
    key: String,
    value: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if key == "autoStart" {
        let enabled = value
            .as_bool()
            .ok_or_else(|| "autoStart must be a boolean".to_string())?;
        crate::system::set_auto_start(enabled)?;
    }
    store(state)?.set_setting(&key, value)
}

pub fn ssh_config_preview() -> crate::model::SshConfigPreview {
    crate::sshconfig::preview()
}

pub fn ssh_config_import(
    state: &AppState,
    names: Vec<String>,
) -> Result<Vec<ConnectionProfile>, String> {
    crate::sshconfig::import(&names)
        .into_iter()
        .map(|input| store(state)?.save_connection(input))
        .collect()
}

pub async fn restore_sessions(state: Arc<AppState>) {
    let Ok(store) = store(&state) else { return };
    let ids = store.active_sessions();
    for id in ids {
        let Ok(request) = store.connect_request(&id) else {
            continue;
        };
        if session_connect(&state, request).await.is_err() {
            // A persisted session may target an offline host. Leave it in the
            // configuration; the sidebar can reconnect it when the host returns.
        }
    }
}

pub async fn session_status(state: &AppState) -> Result<Vec<SessionStatus>, String> {
    let profiles = store(state)?.list_connections()?;
    let mut statuses = Vec::with_capacity(profiles.len());
    for profile in profiles {
        // A transport closed under us must not keep reporting "connected":
        // reap it first so the sidebar and mini monitor see the truth.
        reap_closed_session(state, &profile.id).await;
        let connected = state.connections.lock().await.contains_key(&profile.id);
        statuses.push(SessionStatus {
            state: if connected {
                "connected".into()
            } else {
                "disconnected".into()
            },
            id: profile.id,
        });
    }
    Ok(statuses)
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
    let connection = connection.ok_or_else(|| SESSION_NOT_FOUND.to_string())?;
    // The handle is discarded either way, so teardown is best-effort: a dead
    // network can make close/disconnect hang far past any useful wait. Bound
    // each call and ignore its outcome so deleting an active connection never
    // blocks on an unreachable host.
    let _ = tokio::time::timeout(TEARDOWN_TIMEOUT, connection.sftp.close()).await;
    let _ = tokio::time::timeout(TEARDOWN_TIMEOUT, async {
        connection
            .ssh
            .lock()
            .await
            .disconnect(Disconnect::ByApplication, "Application disconnect", "")
            .await
    })
    .await;
    record_active_session(state, &connection_id, false)?;
    Ok(())
}

pub async fn sftp_list(
    state: &AppState,
    connection_id: String,
    path: String,
) -> Result<Vec<SftpEntry>, String> {
    let (_, sftp) = connection(state, &connection_id).await?;
    // Resolve first so relative inputs still produce absolute tree paths and
    // the result reflects the server's realpath (including symlinks).
    let resolved = sftp_resolve(&sftp, &path).await?;
    let entries = sftp
        .read_dir(resolved)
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpMetadata {
    pub path: Option<String>,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: Option<u64>, // Milliseconds since the Unix epoch, matching renderer fmtTime.
    pub mode: Option<u32>,
}

fn sftp_mtime_ms(seconds: Option<u32>) -> Result<Option<u64>, String> {
    seconds
        .map(|seconds| {
            // SFTP v3 mtime is in seconds; renderer fmtTime and expectedMtime use
            // milliseconds. Never truncate back to seconds or silently wrap.
            u64::from(seconds)
                .checked_mul(1000)
                .ok_or_else(|| "SFTP mtime exceeds the millisecond timestamp range".to_string())
        })
        .transpose()
}

fn sftp_metadata(
    path: Option<String>,
    metadata: russh_sftp::protocol::FileAttributes,
) -> Result<SftpMetadata, String> {
    Ok(SftpMetadata {
        path,
        is_dir: metadata.is_dir(),
        size: metadata.len(),
        mtime: sftp_mtime_ms(metadata.mtime)?,
        mode: metadata.permissions,
    })
}

async fn sftp_resolve(sftp: &SftpSession, path: &str) -> Result<String, String> {
    // SFTP itself does not guarantee shell-style tilde expansion. Resolve the
    // initial ~ against the server's real home, then canonicalize the result.
    let resolved = if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        let home = sftp
            .canonicalize(".")
            .await
            .map_err(|error| format!("SFTP home realpath failed: {error}"))?
            .to_string();
        let suffix = path[1..].trim_start_matches(&['/', '\\'][..]);
        format!("{}/{}", home.trim_end_matches('/'), suffix)
    } else {
        path.to_string()
    };
    sftp.canonicalize(resolved)
        .await
        .map(|path| path.to_string())
        .map_err(|error| format!("SFTP realpath failed: {error}"))
}

pub async fn sftp_realpath(
    state: &AppState,
    connection_id: String,
    path: String,
) -> Result<String, String> {
    let (_, sftp) = connection(state, &connection_id).await?;
    sftp_resolve(&sftp, &path).await
}

pub async fn sftp_stat(
    state: &AppState,
    connection_id: String,
    path: String,
) -> Result<SftpMetadata, String> {
    let (_, sftp) = connection(state, &connection_id).await?;
    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|error| format!("SFTP stat failed: {error}"))?;
    Ok(sftp_metadata(None, metadata)?)
}

pub async fn sftp_read(
    state: &AppState,
    connection_id: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<SftpContent, String> {
    let limit = max_bytes
        .unwrap_or(DEFAULT_TEXT_READ_BYTES)
        .min(MAX_READ_BYTES);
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
    let metadata = sftp_metadata(None, metadata)?;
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
        mtime: metadata.mtime,
        mode: metadata.mode,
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

fn conflict_error(expected: u64, actual: Option<u64>) -> String {
    format!(
        "{CONFLICT_ERROR_CODE}: remote file changed since it was opened (expected mtime {expected} ms, actual {})",
        actual.map_or_else(|| "missing".to_string(), |value| format!("{value} ms"))
    )
}

pub async fn sftp_write(
    state: &AppState,
    connection_id: String,
    path: String,
    base64: String,
    expected_mtime: Option<u64>,
) -> Result<SftpMetadata, String> {
    let data = decode_sftp_write(&base64)?;
    let (_, sftp) = connection(state, &connection_id).await?;
    // Optimistic concurrency: the renderer passes the millisecond mtime it read
    // when the editor opened the file. A mismatch (or a now-missing file) means
    // someone else changed it; refuse instead of silently clobbering. Omitting
    // expected_mtime keeps the previous unconditional-write behaviour.
    if let Some(expected) = expected_mtime {
        let current = match sftp.metadata(&path).await {
            Ok(metadata) => sftp_mtime_ms(metadata.mtime)?,
            Err(_) => None,
        };
        if current != Some(expected) {
            return Err(conflict_error(expected, current));
        }
    }
    sftp.write(&path, &data)
        .await
        .map_err(|error| format!("SFTP write failed: {error}"))?;
    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|error| format!("SFTP write succeeded but stat failed: {error}"))?;
    Ok(sftp_metadata(Some(path), metadata)?)
}

struct CountingReader<R> {
    inner: R,
    bytes: Arc<AtomicU64>,
}

impl<R: AsyncWrite + Unpin> AsyncWrite for CountingReader<R> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(context, buffer)
    }

    fn poll_flush(
        mut self: Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(context)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(context)
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for CountingReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buffer.filled().len();
        let result = Pin::new(&mut self.inner).poll_read(context, buffer);
        let read = (buffer.filled().len() - before) as u64;
        if read > 0 {
            self.bytes.fetch_add(read, Ordering::Acquire);
        }
        result
    }
}

async fn forward_one(
    ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    local: TcpStream,
    host: String,
    port: u16,
    stats: Arc<ForwardStats>,
) {
    // The wrapper counts each read, not the final copy result: an abort/error
    // after partially transferring data still leaves its bytes visible.
    let mut up = CountingReader {
        inner: local,
        bytes: Arc::clone(&stats.bytes_up),
    };
    let _ = forward_bytes(ssh, &mut up, host, port, Arc::clone(&stats.bytes_down)).await;
}

async fn forward_bytes(
    ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    local: &mut (impl AsyncRead + AsyncWrite + Unpin),
    host: String,
    port: u16,
    bytes_down: Arc<AtomicU64>,
) -> std::io::Result<(u64, u64)> {
    let remote = match ssh
        .lock()
        .await
        .channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0)
        .await
    {
        Ok(channel) => channel.into_stream(),
        Err(error) => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                error.to_string(),
            ));
        }
    };
    let mut down = CountingReader {
        inner: remote,
        bytes: bytes_down,
    };
    tokio::io::copy_bidirectional(local, &mut down).await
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
    forward_id: Option<String>,
) -> Result<TunnelStarted, String> {
    let remote_host = remote_host.trim().to_owned();
    if remote_host.is_empty() {
        return Err("Remote host must not be empty".into());
    }
    validate_port(remote_port)?;
    let _lifecycle = state.lifecycle.lock().await;
    let id = if let Some(id) = forward_id.filter(|id| !id.trim().is_empty()) {
        let profile = store(state)?.get_profile(&connection_id)?;
        let definition = profile
            .forwards
            .into_iter()
            .find(|forward| forward.id == id)
            .ok_or_else(|| "Forward definition not found".to_string())?;
        if definition.kind != "local"
            || !matches!(
                definition.bind_host.as_str(),
                "127.0.0.1" | "localhost" | "::1"
            )
        {
            return Err("This forward type requires the B3 implementation".into());
        }
        if definition.bind_port != local_port
            || definition.dest_host != remote_host
            || definition.dest_port != remote_port
        {
            return Err("Forward runtime parameters do not match its saved definition".into());
        }
        if state.tunnels.lock().await.contains_key(&id) {
            return Err("Forward is already active".into());
        }
        id
    } else {
        next_id("tunnel")
    };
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
    let cancelled = Arc::new(AtomicBool::new(false));
    let forwarders: ForwarderRegistry = Arc::new(StdMutex::new(HashMap::new()));
    let stats = Arc::new(ForwardStats::default());
    let accept_listener = listener.clone();
    let accept_cancelled = cancelled.clone();
    let accept_forwarders = forwarders.clone();
    let accept_stats = stats.clone();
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
                        accept_stats.clone(),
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
            stats,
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

    fn delete_test_state(label: &str) -> (AppState, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "srs-commands-delete-{label}-{}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let store = Arc::new(Store::new(&dir).expect("test store"));
        (
            AppState {
                store: StdMutex::new(Some(store)),
                ..Default::default()
            },
            dir,
        )
    }

    /// Deleting a profile whose session was already torn down (an automatic
    /// reap of a closed transport, or a second delete) must still remove the
    /// configuration. `ssh_disconnect` answers "not found" on that path; letting
    /// it escape would leave an undeletable profile behind.
    #[tokio::test]
    async fn connection_delete_finishes_when_the_session_is_already_gone() {
        let (state, dir) = delete_test_state("gone");
        let profile = connection_save(
            &state,
            ConnectionInput {
                id: "conn-delete-gone".into(),
                name: "Delete race".into(),
                host: "example.com".into(),
                port: 22,
                username: "user".into(),
                auth_type: "agent".into(),
                private_key_path: String::new(),
                agent: String::new(),
                host_key_policy: "tofu".into(),
                home_dir: String::new(),
                jump: Vec::new(),
                restore_forwards: None,
                forwards: None,
                password: None,
                passphrase: None,
                private_key: None,
                clear_password: false,
                clear_passphrase: false,
                clear_private_key: false,
            },
        )
        .expect("profile save");
        assert!(!state.connections.lock().await.contains_key(&profile.id));
        assert!(connection_delete(&state, profile.id.clone())
            .await
            .expect("delete without a live session"));
        assert!(store(&state).unwrap().get_profile(&profile.id).is_err());
        // A repeated delete is idempotent instead of surfacing a stale error.
        assert!(!connection_delete(&state, profile.id.clone())
            .await
            .expect("repeated delete"));
        let _ = fs::remove_dir_all(dir);
    }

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
    fn counting_reader_accumulates_before_completion_and_on_error() {
        use std::task::{Context, Poll, Waker};

        let bytes = Arc::new(AtomicU64::new(0));
        let mut reader = CountingReader {
            inner: &b"abc"[..],
            bytes: bytes.clone(),
        };
        let mut buffer = [0u8; 2];
        let mut read_buf = ReadBuf::new(&mut buffer);
        assert!(matches!(
            Pin::new(&mut reader)
                .poll_read(&mut Context::from_waker(&Waker::noop()), &mut read_buf),
            Poll::Ready(Ok(()))
        ));
        assert_eq!(bytes.load(Ordering::Acquire), 2);
        assert_eq!(read_buf.filled(), b"ab");
        drop(read_buf);
        let mut next_buffer = [0u8; 2];
        let mut next = ReadBuf::new(&mut next_buffer);
        let _ =
            Pin::new(&mut reader).poll_read(&mut Context::from_waker(&Waker::noop()), &mut next);
        assert_eq!(bytes.load(Ordering::Acquire), 3);
        drop(reader);

        struct FailingReader {
            data: Option<&'static [u8]>,
        }
        impl AsyncRead for FailingReader {
            fn poll_read(
                mut self: Pin<&mut Self>,
                _: &mut Context<'_>,
                buffer: &mut ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                if let Some(data) = self.data.take() {
                    buffer.put_slice(data);
                    Poll::Ready(Ok(()))
                } else {
                    Poll::Ready(Err(std::io::Error::other("injected read failure")))
                }
            }
        }
        let mut failing = CountingReader {
            inner: FailingReader { data: Some(b"xy") },
            bytes: bytes.clone(),
        };
        let mut output = [0u8; 8];
        let mut first = ReadBuf::new(&mut output);
        assert!(Pin::new(&mut failing)
            .poll_read(&mut Context::from_waker(&Waker::noop()), &mut first)
            .is_ready());
        assert_eq!(bytes.load(Ordering::Acquire), 5);
        let mut second_output = [0u8; 8];
        let mut second = ReadBuf::new(&mut second_output);
        assert!(matches!(
            Pin::new(&mut failing).poll_read(&mut Context::from_waker(&Waker::noop()), &mut second),
            Poll::Ready(Err(_))
        ));
        assert_eq!(bytes.load(Ordering::Acquire), 5);
    }

    #[tokio::test]
    async fn bidirectional_copy_counts_each_direction_before_eof() {
        use tokio::io::{duplex, AsyncWriteExt};
        let (local_read, mut local_write) = duplex(64);
        let (mut remote_write, remote_read) = duplex(64);
        let up = Arc::new(AtomicU64::new(0));
        let down = Arc::new(AtomicU64::new(0));
        let mut local = CountingReader {
            inner: local_read,
            bytes: up.clone(),
        };
        let mut remote = CountingReader {
            inner: remote_read,
            bytes: down.clone(),
        };
        let copy =
            tokio::spawn(
                async move { tokio::io::copy_bidirectional(&mut local, &mut remote).await },
            );
        local_write.write_all(b"ping").await.unwrap();
        let mut received = [0u8; 4];
        remote_write.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"ping");
        // The connection is still open, yet the transferred bytes are visible.
        assert_eq!(up.load(Ordering::Acquire), 4);
        remote_write.write_all(b"pong").await.unwrap();
        local_write.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"pong");
        assert_eq!(down.load(Ordering::Acquire), 4);
        local_write.shutdown().await.unwrap();
        remote_write.shutdown().await.unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), copy)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(result, (4, 4));
        assert_eq!(up.load(Ordering::Acquire), 4);
        assert_eq!(down.load(Ordering::Acquire), 4);
    }

    #[test]
    fn sftp_entries_serialize_camel_case_directory_flag() {
        // bridge.js maps `entry.isDir` to the renderer's dir/file type; a
        // snake_case `is_dir` silently turns every directory into a file.
        let entries = vec![
            SftpEntry {
                name: "docs".into(),
                path: "/docs".into(),
                is_dir: true,
                len: 0,
            },
            SftpEntry {
                name: "hello.txt".into(),
                path: "/hello.txt".into(),
                is_dir: false,
                len: 24,
            },
        ];
        assert_eq!(
            serde_json::to_value(&entries).unwrap(),
            serde_json::json!([
                { "name": "docs", "path": "/docs", "isDir": true, "len": 0 },
                { "name": "hello.txt", "path": "/hello.txt", "isDir": false, "len": 24 },
            ])
        );
        let value = serde_json::to_value(&entries[0]).unwrap();
        assert_eq!(value["isDir"], true);
        assert!(value.get("is_dir").is_none());
    }

    #[test]
    fn sftp_metadata_converts_seconds_to_milliseconds() {
        let attributes = russh_sftp::protocol::FileAttributes {
            size: Some(42),
            permissions: Some(0o100644),
            mtime: Some(1_735_689_600),
            ..Default::default()
        };
        let metadata = sftp_metadata(None, attributes).unwrap();
        assert_eq!(metadata.size, 42);
        assert_eq!(metadata.mtime, Some(1_735_689_600_000));
        assert_eq!(metadata.mode, Some(0o100644));
        assert!(!metadata.is_dir);
        assert_eq!(
            serde_json::to_value(metadata).unwrap(),
            serde_json::json!({
                "path": null,
                "isDir": false,
                "size": 42,
                "mtime": 1_735_689_600_000u64,
                "mode": 0o100644,
            })
        );

        let missing = sftp_metadata(None, russh_sftp::protocol::FileAttributes::default()).unwrap();
        assert_eq!(missing.mtime, None);
        assert_eq!(missing.mode, None);
    }

    #[test]
    fn read_limits_match_documented_text_and_image_caps() {
        assert_eq!(MAX_READ_BYTES, 20 * 1024 * 1024);
        assert_eq!(DEFAULT_TEXT_READ_BYTES, 8 * 1024 * 1024);
        assert!(DEFAULT_TEXT_READ_BYTES < MAX_READ_BYTES);
        assert_eq!(MAX_WRITE_BYTES, 8 * 1024 * 1024);
    }

    #[test]
    fn transport_config_applies_keepalive_and_inactivity_timeouts() {
        let config = transport_config();
        // Guards the wiring, not just the constants: dropping either assignment
        // would silently leave a dead peer registered forever.
        assert_eq!(config.keepalive_interval, Some(KEEPALIVE_INTERVAL));
        assert_eq!(config.inactivity_timeout, Some(INACTIVITY_TIMEOUT));
        assert!(KEEPALIVE_INTERVAL < INACTIVITY_TIMEOUT);
        assert!(CONNECT_TIMEOUT > Duration::ZERO);
        // Teardown must stay bounded so disconnect cannot hang on a dead link.
        assert!(TEARDOWN_TIMEOUT < INACTIVITY_TIMEOUT);
    }

    #[test]
    fn conflict_errors_carry_the_econflict_marker() {
        assert_eq!(CONFLICT_ERROR_CODE, "ECONFLICT");
        let message = conflict_error(1_700_000_000_000, Some(1_700_000_001_000));
        assert!(message.starts_with("ECONFLICT: "));
        assert!(message.contains("1700000000000"));
        assert!(conflict_error(1, None).contains("missing"));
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
