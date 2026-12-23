use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read as StdRead, SeekFrom};
use std::path::{Path, PathBuf};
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
use russh::{Channel, ChannelMsg, ChannelOpenFailure, ChannelStream, Disconnect};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio::task::{JoinHandle, JoinSet};

use crate::model::{
    ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition, ForwardView,
    JumpConnect, JumpHost, SessionStatus, FORWARD_MAX_ATTEMPTS,
};
use crate::local_fs::LocalUploadHandle;
use crate::local_terminal::LocalTerminalEntry;
use crate::store::Store;
use crate::terminal::{self, TerminalEntry};
use crate::{hostkeys, reconnect, secrets};

// Absolute SFTP read ceiling. Markdown image previews explicitly request
// IMAGE_READ_BYTES (20 MiB, matching the README); ordinary editor reads keep
// the smaller DEFAULT_TEXT_READ_BYTES default so text files stay responsive.
const MAX_READ_BYTES: usize = 20 * 1024 * 1024;
const DEFAULT_TEXT_READ_BYTES: usize = 8 * 1024 * 1024;
const MAX_WRITE_BYTES: usize = 8 * 1024 * 1024;
const MAX_BASE64_BYTES: usize = (MAX_WRITE_BYTES + 2) / 3 * 4;

// Remote exec mirrors the legacy baseline (`exec(command, {maxBytes,
// timeoutMs})`): stdout and stderr share one byte budget, an over-budget
// command is reported as truncated but keeps draining, and a nonzero exit code
// is data rather than an error. The caps only bound what one request may ask
// for; the renderer default stays at 1 MiB / 30 s.
const EXEC_DEFAULT_MAX_BYTES: usize = 1024 * 1024;
const EXEC_MAX_BYTES: usize = 4 * 1024 * 1024;
const EXEC_DEFAULT_TIMEOUT_MS: u64 = 30_000;
const EXEC_MAX_TIMEOUT_MS: u64 = 300_000;
// After a timeout the channel is closed and drained for at most this long, so
// a hung remote command cannot keep the request (or the SSH lock) alive.
const EXEC_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
// A server reports exit-status before EOF. If one sends EOF first, wait briefly
// for a trailing status instead of failing or hanging on the full timeout.
const EXEC_EXIT_GRACE: Duration = Duration::from_millis(250);
// Prefix shared with api.rs so a timed-out command surfaces as code ETIMEDOUT
// while the message stays human readable.
pub const EXEC_TIMEOUT_CODE: &str = "ETIMEDOUT";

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
// A remote (-R) bind is one SSH global request with no protocol-level deadline.
// It is bounded like the legacy baseline (remoteRequestTimeoutMs = 5000) so a
// silent server cannot keep the command (and the SSH handle) waiting forever.
const REMOTE_FORWARD_TIMEOUT: Duration = Duration::from_secs(5);

// A dynamic (-D) peer may open the listener and never speak. The greeting and
// the CONNECT request share one deadline, so a stalled handshake cannot pin a
// connection task (or a forwarder registry entry) forever.
const SOCKS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const SOCKS_VERSION: u8 = 0x05;

// Marker shared with api.rs so a refused remote bind surfaces as code `forward`
// (the port is in use or the server disabled forwarding) instead of a generic
// internal error.
pub const FORWARD_ERROR_CODE: &str = "forward";

// Marker shared with api.rs so a stale-mtime write surfaces as code ECONFLICT,
// which the renderer already handles with its overwrite-confirmation dialog.
pub const CONFLICT_ERROR_CODE: &str = "ECONFLICT";

// B2 SFTP write-side limits. Transfers share one 512 MiB ceiling with the
// renderer's download flow; uploads are chunked so no single IPC message grows
// past 1 MiB of decoded bytes. Recursive deletes are bounded so a runaway tree
// cannot pin the request (or the SFTP session) forever.
const MAX_TRANSFER_BYTES: u64 = 512 * 1024 * 1024;
const MAX_UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_UPLOAD_CHUNK_BASE64: usize = (MAX_UPLOAD_CHUNK_BYTES + 2) / 3 * 4;
const MAX_TREE_DEPTH: u32 = 64;
const MAX_TREE_ENTRIES: u32 = 50_000;
// Copies a remote file in bounded steps; the watcher keeps the local `.part`
// file removable even when the buffered reader returns short reads.
const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;
const DOWNLOAD_TEMP_SUFFIX: &str = ".part";
// Cleanup of temp files after a disconnect must stay bounded: a dead peer
// cannot keep the session registry entry around.
const TEMP_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

// Error markers shared with api.rs. They travel as a `CODE: detail` prefix and
// are lifted into the structured AppError code at the IPC boundary.
pub const EXISTS_ERROR_CODE: &str = "EEXIST";
pub const NOT_EMPTY_ERROR_CODE: &str = "ENOTEMPTY";
pub const IS_DIRECTORY_ERROR_CODE: &str = "EISDIR";
pub const TOO_LARGE_ERROR_CODE: &str = "ETOOLARGE";
// Recursive deletes have their own ceiling; reporting it as ETOOLARGE reused a
// byte-oriented message for a count/depth limit. The marker carries the observed
// counts, the maxima and how many entries were already deleted.
pub const TREE_LIMIT_ERROR_CODE: &str = "ETREELIMIT";
pub const NOT_FOUND_ERROR_CODE: &str = "ENOENT";
pub const INVALID_INPUT_ERROR_CODE: &str = "EINVAL";

// Session lookups that race with an automatic reap fail with this message. It
// is also the text api.rs maps to the renderer's `not_found` error code.
pub(crate) const SESSION_NOT_FOUND: &str = "SSH connection not found";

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
    /// Only the target connection of a session carries a router: a
    /// ProxyJump hop never terminates a remote (-R) forward, so a channel that
    /// reaches a hop is rejected as unrouteable.
    remote_router: Option<Arc<RemoteForwardRouter>>,
}

impl ClientHandler {
    fn new(host: &str, port: u16, policy: hostkeys::HostKeyPolicy) -> Self {
        Self {
            host: host.to_owned(),
            port,
            policy,
            remote_router: None,
        }
    }

    /// Attach the router that maps `forwarded-tcpip` channels back to the
    /// remote forward that asked the server for the listener.
    fn with_remote_router(mut self, router: Arc<RemoteForwardRouter>) -> Self {
        self.remote_router = Some(router);
        self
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

    /// A server-bound (-R) listener accepted a peer and asks us for the channel
    /// that carries it. The session loop is blocked here, so routing is a
    /// synchronous lookup and the connection to the destination is handed to a
    /// task; nothing slow may be awaited on this path.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let route = self.remote_router.as_ref().and_then(|router| {
            let port = u16::try_from(connected_port).ok()?;
            router.resolve(connected_address, port)
        });
        let Some(route) = route else {
            // No forward owns this address/port: refuse instead of opening an
            // unaccounted channel. Dropping `reply` would reject the same way.
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        // The route may resolve while a stop is already in progress: the flag is
        // published before the route is detached, so refuse instead of opening
        // a channel no forward will own.
        if route.abandoned.load(Ordering::Acquire) {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        // Accept first so the peer's socket is not stalled, then splice in a
        // task. Registration happens synchronously: stop/disconnect cannot miss
        // a task that was already spawned.
        reply.accept().await;
        // A stop may have won the race while the accept was in flight. Dropping
        // the channel here closes the peer without ever dialling the destination.
        if route.abandoned.load(Ordering::Acquire) {
            drop(channel);
            return Ok(());
        }
        let task = tokio::spawn(forward_remote_channel(channel.into_stream(), route.clone()));
        // The flag is checked again under the registry lock stop() drains, so a
        // channel accepted during the stop is aborted instead of being spliced
        // after the forward ended.
        register_forwarder(&route, task);
        Ok(())
    }
}

/// Register one live forwarded channel. The abandoned check and the insertion
/// happen under the same lock `stop_forwarders` takes to drain, which closes the
/// window where a stop could publish its flag after this check but before the
/// task is registered.
fn register_forwarder(route: &RemoteForwardRoute, task: JoinHandle<()>) -> bool {
    let mut registry = route
        .forwarders
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if route.abandoned.load(Ordering::Acquire) {
        task.abort();
        return false;
    }
    registry.retain(|_, task| !task.is_finished());
    registry.insert(NEXT_FORWARD_ID.fetch_add(1, Ordering::Relaxed), task);
    true
}

pub struct Connection {
    pub ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    pub sftp: Arc<SftpSession>,
    /// Established ProxyJump hops, outermost first. They own the transports the
    /// target runs over, so every teardown path must close them too.
    pub jumps: Vec<client::Handle<ClientHandler>>,
    /// Routes the target's `forwarded-tcpip` channels to the remote forwards
    /// this session started. A reconnect builds a new router, so a stale
    /// transport can never serve a new forward.
    pub remote_router: Arc<RemoteForwardRouter>,
}

type ForwarderRegistry = Arc<StdMutex<HashMap<u64, JoinHandle<()>>>>;

#[derive(Default)]
pub struct ForwardStats {
    pub bytes_up: Arc<AtomicU64>,
    pub bytes_down: Arc<AtomicU64>,
}

/// One live remote (-R) binding: what the server bound and where the channels
/// it opens must be spliced. The handler resolves this synchronously, so it
/// holds only `std` locks.
pub struct RemoteForwardRoute {
    pub forward_id: String,
    pub connection_id: String,
    pub bind_host: String,
    pub bound_port: u16,
    pub dest_host: String,
    pub dest_port: u16,
    pub stats: Arc<ForwardStats>,
    /// Set by stop/disconnect before the route is detached and its forwarders
    /// drained. The session loop re-checks it after resolving, after accepting
    /// and at registration, so a channel that raced the stop is closed instead
    /// of being spliced into the destination after the forward ended.
    pub abandoned: AtomicBool,
    pub forwarders: ForwarderRegistry,
}

/// Routes the `forwarded-tcpip` channels a server opens for active remote
/// forwards. Synchronous on purpose: `server_channel_open_forwarded_tcpip` runs
/// on the session loop and must answer without awaiting a tokio mutex.
#[derive(Default)]
pub struct RemoteForwardRouter {
    routes: StdMutex<Vec<Arc<RemoteForwardRoute>>>,
}

impl RemoteForwardRouter {
    fn routes(&self) -> std::sync::MutexGuard<'_, Vec<Arc<RemoteForwardRoute>>> {
        self.routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn register(&self, route: Arc<RemoteForwardRoute>) {
        let mut routes = self.routes();
        routes.retain(|existing| existing.forward_id != route.forward_id);
        routes.push(route);
    }

    pub fn remove(&self, forward_id: &str) -> Option<Arc<RemoteForwardRoute>> {
        let mut routes = self.routes();
        let position = routes
            .iter()
            .position(|route| route.forward_id == forward_id)?;
        Some(routes.remove(position))
    }

    pub fn remove_connection(&self, connection_id: &str) -> Vec<Arc<RemoteForwardRoute>> {
        let mut routes = self.routes();
        let mut removed = Vec::new();
        let mut index = 0;
        while index < routes.len() {
            if routes[index].connection_id == connection_id {
                removed.push(routes.remove(index));
            } else {
                index += 1;
            }
        }
        removed
    }

    /// Exact (bind host, bound port) first. A server may report the address it
    /// actually listened on (`0.0.0.0` mapped to `127.0.0.1`, `localhost` to a
    /// literal), so a port that matches exactly one route also resolves.
    /// An ambiguous port resolves to nothing: guessing would splice the peer
    /// into the wrong destination.
    pub fn resolve(&self, bind_host: &str, port: u16) -> Option<Arc<RemoteForwardRoute>> {
        let routes = self.routes();
        if let Some(exact) = routes
            .iter()
            .find(|route| route.bound_port == port && route.bind_host == bind_host)
        {
            return Some(Arc::clone(exact));
        }
        let mut candidates = routes.iter().filter(|route| route.bound_port == port);
        let only = candidates.next()?;
        if candidates.next().is_some() {
            return None;
        }
        Some(Arc::clone(only))
    }
}

/// A remote forward the server accepted and the handler can route. `router` and
/// `ssh` are kept so stopping never has to look the connection up again: a
/// disconnect may already have removed it.
pub struct RemoteForward {
    pub connection_id: String,
    pub route: Arc<RemoteForwardRoute>,
    pub router: Arc<RemoteForwardRouter>,
    pub ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
}

/// Last start failure of one forward. Kept in memory only: a restart starts with
/// a clean slate, which matches the legacy baseline.
#[derive(Debug, Clone)]
pub struct ForwardError {
    pub code: String,
    pub message: String,
}

pub struct Tunnel {
    connection_id: String,
    listener: Arc<TcpListener>,
    cancelled: Arc<AtomicBool>,
    accept: JoinHandle<()>,
    forwarders: ForwarderRegistry,
    pub stats: Arc<ForwardStats>,
    /// True for a dynamic (-D) SOCKS5 listener. Local (-L) tunnels leave it
    /// false so a descriptor can never mistake one kind for the other.
    dynamic: bool,
}

impl Tunnel {
    async fn stop(self) {
        self.cancelled.store(true, Ordering::Release);
        drop(self.listener);
        self.accept.abort();
        let _ = self.accept.await;
        stop_forwarders(&self.forwarders).await;
    }
}

/// Abort every live connection task of one forward and wait for them. The
/// registry lock is released before awaiting so a task that is still running
/// cannot deadlock the caller.
async fn stop_forwarders(forwarders: &ForwarderRegistry) {
    let tasks = {
        let mut registry = forwarders
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registry.drain().map(|(_, task)| task).collect::<Vec<_>>()
    };
    for task in &tasks {
        task.abort();
    }
    for task in tasks {
        let _ = task.await;
    }
}

fn forwarder_count(forwarders: &ForwarderRegistry) -> u64 {
    forwarders
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .values()
        .filter(|task| !task.is_finished())
        .count() as u64
}

#[derive(Default)]
pub struct AppState {
    pub connections: Mutex<HashMap<String, Connection>>,
    // One entry per terminal id (a connection may own up to eight). Opening
    // entries exist before their SSH channel so disconnect/close can cancel
    // them; `ssh_disconnect` drains the connection's entries.
    pub terminals: Mutex<HashMap<String, TerminalEntry>>,
    // Local PTYs have their own registry: disconnecting an SSH session (or
    // draining its terminals) must never terminate a local shell.
    pub local_terminals: StdMutex<HashMap<String, LocalTerminalEntry>>,
    // Local chunked uploads keyed by upload id. App exit drains this registry
    // and removes the sibling `.part` files.
    pub local_uploads: StdMutex<HashMap<String, Arc<LocalUploadHandle>>>,
    pub tunnels: Mutex<HashMap<String, Tunnel>>,
    // Remote (-R) forwards the server accepted, keyed by forward definition id.
    // Every entry owns its router registration, so stopping or disconnecting
    // only has to drain this map.
    pub remote_forwards: Mutex<HashMap<String, RemoteForward>>,
    // Last start failure per forward id. Memory only: it explains a stopped row
    // until the next successful start, and never reaches config.json.
    pub forward_errors: StdMutex<HashMap<String, ForwardError>>,
    // Chunked uploads owned by a live session. `ssh_disconnect` (and therefore
    // the closed-session reaper) drops the owning connection's entries and
    // removes their remote `.part` files, so an aborted app never leaves
    // partial payloads behind. The map lock only guards the registry: each
    // upload has its own session lock so one slow transfer (or a dead network)
    // never serializes other uploads or a disconnect.
    pub uploads: Mutex<HashMap<String, Arc<UploadHandle>>>,
    // Local `.part` files of in-flight downloads, keyed by connection. A single
    // download cleans up after itself; this registry exists so a disconnect can
    // also clear a transfer whose IPC caller vanished mid-flight.
    pub download_temps: Mutex<HashMap<String, Vec<PathBuf>>>,
    // Readers resolve the store through `store()` below, which refreshes the
    // snapshot from config.json first; code that clones the Arc directly
    // bypasses that refresh and can serve a stale configuration.
    pub store: StdMutex<Option<Arc<Store>>>,
    pub mini: AtomicBool,
    pub mini_pinned: AtomicBool,
    pub restore_size: StdMutex<Option<(u32, u32)>>,
    // Forward restores currently running, keyed by connection id. The value is
    // the generation that owns the run, so a disconnect can invalidate it and a
    // reconnect may start a fresh one without duplicating the old loop.
    pub restoring: StdMutex<HashMap<String, u64>>,
    pub restore_generation: AtomicU64,
    // Serializes connection/tunnel registration and removal so a tunnel cannot
    // be registered after its connection has been disconnected.
    pub lifecycle: Mutex<()>,
    // Local transfer station. Optional so unit tests/smoke helpers that build
    // a bare AppState still work; commands report an error when it is absent.
    pub transfer: StdMutex<Option<Arc<crate::transfer::TransferManager>>>,
    // Optional Tauri AppHandle for pushing lifecycle/reconnect events to the UI.
    // Absent in unit tests and headless `srsd`.
    pub app_handle: StdMutex<Option<tauri::AppHandle>>,
    // Active automatic reconnect loops keyed by connection id -> generation.
    // User disconnect or a manual connect bumps/removes the entry to cancel.
    pub reconnect_tasks: StdMutex<HashMap<String, u64>>,
    pub reconnect_generation: AtomicU64,
    // Connections explicitly disconnected by the user; transport reap will not
    // schedule automatic reconnect for these until the user connects again.
    pub user_disconnected: StdMutex<HashSet<String>>,
    // Active AI streaming request cancellation registry (zero threads when idle).
    pub ai_cancel: crate::ai::provider::CancelRegistry,
}

#[derive(Debug, Clone)]
pub struct UploadSession {
    pub path: String,
    pub size: u64,
    pub received: u64,
    pub overwrite: bool,
    // Permissions of the file being replaced, applied to the finished upload so
    // an overwrite does not silently reset the mode to the server default.
    pub mode: Option<u32>,
}

/// One chunked upload. Immutable routing fields and the cancellation flag live
/// outside `session` so disconnect/abort can cancel an upload and reap its
/// `.part` file without waiting for an in-flight chunk's network I/O.
pub struct UploadHandle {
    pub connection_id: String,
    pub temp_path: String,
    pub cancelled: AtomicBool,
    pub session: Mutex<UploadSession>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    // lstat semantics: a symlink is reported as itself, not as its target, so
    // the renderer can show a distinct type and never recurses into it.
    pub is_symlink: bool,
    pub len: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpPathResult {
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpRenameResult {
    pub old_path: String,
    pub new_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpRemoveResult {
    pub path: String,
    pub removed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpUploadBegin {
    pub upload_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpUploadChunk {
    pub received: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpUploadAbort {
    pub removed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadDir {
    pub dir: String,
    pub source: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpDownload {
    pub local_path: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct SftpContent {
    pub bytes: usize,
    pub base64: String,
    pub mtime: Option<u64>,
    pub mode: Option<u32>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub code: Option<u32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub duration_ms: u64,
}

/// Resolve the per-request exec budget. Omitted values keep the legacy
/// defaults; explicit values are clamped into the supported range so a caller
/// can never disable the cap or ask for an unbounded wait.
fn exec_limits(max_bytes: Option<usize>, timeout_ms: Option<u64>) -> (usize, u64) {
    let limit = max_bytes
        .unwrap_or(EXEC_DEFAULT_MAX_BYTES)
        .clamp(1, EXEC_MAX_BYTES);
    let timeout = timeout_ms
        .unwrap_or(EXEC_DEFAULT_TIMEOUT_MS)
        .clamp(1, EXEC_MAX_TIMEOUT_MS);
    (limit, timeout)
}

/// Captured stdout/stderr for one exec request. stdout and stderr share a single
/// byte budget; once it is exhausted the extra bytes are discarded (the caller
/// keeps draining the channel) and `truncated` records the loss.
#[derive(Debug)]
struct ExecOutput {
    limit: usize,
    captured: usize,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
}

impl ExecOutput {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            captured: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
            truncated: false,
        }
    }

    fn push(&mut self, chunk: &[u8], to_stderr: bool) {
        let remaining = self.limit.saturating_sub(self.captured);
        let take = chunk.len().min(remaining);
        if to_stderr {
            self.stderr.extend_from_slice(&chunk[..take]);
        } else {
            self.stdout.extend_from_slice(&chunk[..take]);
        }
        self.captured += take;
        if chunk.len() > remaining {
            self.truncated = true;
        }
    }

    fn stdout_text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    fn stderr_text(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

/// `Sig::name()` is private in russh; keep the protocol spelling for the
/// renderer without depending on Debug formatting of `Custom` signals.
pub(crate) fn signal_label(signal: &russh::Sig) -> String {
    use russh::Sig;
    match signal {
        Sig::ABRT => "ABRT".into(),
        Sig::ALRM => "ALRM".into(),
        Sig::FPE => "FPE".into(),
        Sig::HUP => "HUP".into(),
        Sig::ILL => "ILL".into(),
        Sig::INT => "INT".into(),
        Sig::KILL => "KILL".into(),
        Sig::PIPE => "PIPE".into(),
        Sig::QUIT => "QUIT".into(),
        Sig::SEGV => "SEGV".into(),
        Sig::TERM => "TERM".into(),
        Sig::USR1 => "USR1".into(),
        Sig::Custom(name) => name.clone(),
    }
}

#[derive(Debug, Default)]
struct ExecOutcome {
    code: Option<u32>,
    signal: Option<String>,
    rejected: bool,
    timed_out: bool,
    /// Set when the caller's output budget ran out: reading stopped early and
    /// the channel must be closed so the remote command stops too.
    limit_exceeded: bool,
}

/// Hand one chunk to the sink, honouring an optional byte budget. Returns
/// false once the budget is exhausted (the caller then stops reading, which
/// applies backpressure instead of letting a command flood the caller).
fn deliver_exec_chunk<S>(
    chunk: &[u8],
    to_stderr: bool,
    sink: &mut S,
    budget: &mut Option<&mut u64>,
    outcome: &mut ExecOutcome,
) -> bool
where
    S: FnMut(&[u8], bool),
{
    let Some(remaining) = budget.as_deref_mut() else {
        sink(chunk, to_stderr);
        return true;
    };
    let room = (*remaining).min(chunk.len() as u64) as usize;
    if room > 0 {
        sink(&chunk[..room], to_stderr);
        *remaining -= room as u64;
    }
    if room < chunk.len() {
        outcome.limit_exceeded = true;
        return false;
    }
    true
}

/// Read one exec channel until exit/eof/close or the deadline. stdout data,
/// stderr extended data, exit status and eof are all multiplexed over the same
/// channel receiver, so a single select over `wait()` and the deadline covers
/// every message class without holding the SSH handle.
///
/// Output is handed to `sink` as it arrives (`true` for stderr), so the
/// collecting `exec` and the streaming agent bridge share one protocol loop.
/// A `budget` (remaining bytes) stops the loop as soon as it is exhausted.
async fn collect_exec<S>(
    read_half: &mut russh::ChannelReadHalf,
    sink: &mut S,
    mut deadline: tokio::time::Instant,
    mut budget: Option<&mut u64>,
) -> ExecOutcome
where
    S: FnMut(&[u8], bool),
{
    let mut outcome = ExecOutcome::default();
    let mut eof_seen = false;
    loop {
        let message = tokio::select! {
            message = read_half.wait() => message,
            _ = tokio::time::sleep_until(deadline) => {
                // EOF means all output arrived; a missing exit status after it
                // is not a timeout.
                outcome.timed_out = !eof_seen;
                break;
            }
        };
        match message {
            None => break,
            Some(ChannelMsg::Data { data }) => {
                if !deliver_exec_chunk(&data, false, sink, &mut budget, &mut outcome) {
                    break;
                }
            }
            Some(ChannelMsg::ExtendedData { data, ext }) => {
                if !deliver_exec_chunk(&data, ext == 1, sink, &mut budget, &mut outcome) {
                    break;
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => outcome.code = Some(exit_status),
            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                outcome.signal = Some(signal_label(&signal_name));
            }
            Some(ChannelMsg::Failure) => outcome.rejected = true,
            Some(ChannelMsg::Success) => {}
            Some(ChannelMsg::Eof) if !eof_seen => {
                eof_seen = true;
                if outcome.code.is_some() || outcome.signal.is_some() {
                    break;
                }
                let grace = tokio::time::Instant::now() + EXEC_EXIT_GRACE;
                if grace < deadline {
                    deadline = grace;
                }
            }
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => break,
            _ => {}
        }
    }
    outcome
}

pub async fn exec(
    state: &AppState,
    connection_id: String,
    command: String,
    timeout_ms: Option<u64>,
    max_bytes: Option<usize>,
) -> Result<ExecResult, String> {
    if command.trim().is_empty() {
        return Err("Command must not be empty".into());
    }
    let (limit, timeout) = exec_limits(max_bytes, timeout_ms);
    let started = tokio::time::Instant::now();
    let ssh = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .map(|connection| connection.ssh.clone())
            .ok_or_else(|| SESSION_NOT_FOUND.to_string())?
    };
    // Hold the SSH handle only while the session channel is opened and the exec
    // request is sent. Reading happens on the channel halves, so a long-running
    // command never blocks ssh_disconnect or other session commands.
    let (mut read_half, write_half) = {
        let ssh = ssh.lock().await;
        let channel = ssh
            .channel_open_session()
            .await
            .map_err(|error| format!("Could not open SSH channel: {error}"))?;
        channel
            .exec(true, command.as_bytes().to_vec())
            .await
            .map_err(|error| format!("Remote command execution failed: {error}"))?;
        channel.split()
    };
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout);
    let mut output = ExecOutput::new(limit);
    let outcome = {
        let mut sink = |chunk: &[u8], to_stderr: bool| output.push(chunk, to_stderr);
        collect_exec(&mut read_half, &mut sink, deadline, None).await
    };
    if outcome.timed_out {
        // Close our side and drain whatever is already in flight, then report a
        // timeout. Both steps are bounded so a wedged transport cannot hold the
        // request open; the connection itself stays usable for the next command.
        let _ = tokio::time::timeout(EXEC_DRAIN_TIMEOUT, write_half.close()).await;
        let drain_deadline = tokio::time::Instant::now() + EXEC_DRAIN_TIMEOUT;
        let mut sink = |_: &[u8], _: bool| {};
        let _ = collect_exec(&mut read_half, &mut sink, drain_deadline, None).await;
        return Err(format!(
            "{EXEC_TIMEOUT_CODE}: command timed out after {timeout} ms"
        ));
    }
    if outcome.rejected {
        return Err("Remote command execution was rejected by the server".into());
    }
    Ok(ExecResult {
        code: outcome.code,
        signal: outcome.signal,
        stdout: output.stdout_text(),
        stderr: output.stderr_text(),
        truncated: output.truncated,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

/// Outcome of [`exec_streaming`]. A timeout ends the stream with `timed_out`
/// and no exit code (a timeout is not a result the remote command produced);
/// `code` then stays whatever the server had reported before the deadline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecStreamResult {
    pub code: Option<u32>,
    pub signal: Option<String>,
    pub timed_out: bool,
    /// The caller cancelled (its IPC peer disconnected). The channel was
    /// closed, which stops the remote command.
    pub cancelled: bool,
    /// The output budget ran out. The channel was closed for the same reason,
    /// so a runaway command cannot fill memory or disk.
    pub limit_exceeded: bool,
    /// Bytes handed to the sink before the stream ended.
    pub output_bytes: u64,
}

/// Stream one exec channel into `sink` instead of capturing it.
///
/// Used by the local agent bridge, which forwards every chunk to its IPC peer
/// and (for tasks) appends it to the task log. The channel setup, the deadline
/// handling and the exit-status rules are the same ones [`exec`] uses, so a
/// bridged command behaves exactly like one the UI runs.
///
/// `max_output_bytes` caps everything the sink may receive. Exceeding it stops
/// reading and closes the channel (the remote command is cancelled), which is
/// what keeps a bridged command's memory and log files bounded.
///
/// `cancel` resolves when the caller is gone; dropping the read loop and
/// closing the channel then cancels the remote command instead of running it
/// for a peer that can no longer read the output.
pub async fn exec_streaming<S, C>(
    state: &AppState,
    connection_id: &str,
    command: &str,
    timeout: Option<Duration>,
    max_output_bytes: Option<u64>,
    cancel: C,
    mut sink: S,
) -> Result<ExecStreamResult, String>
where
    S: FnMut(&[u8], bool),
    C: std::future::Future<Output = ()>,
{
    if command.trim().is_empty() {
        return Err("Command must not be empty".into());
    }
    let ssh = {
        let connections = state.connections.lock().await;
        connections
            .get(connection_id)
            .map(|connection| connection.ssh.clone())
            .ok_or_else(|| SESSION_NOT_FOUND.to_string())?
    };
    let (mut read_half, write_half) = {
        let ssh = ssh.lock().await;
        let channel = ssh
            .channel_open_session()
            .await
            .map_err(|error| format!("Could not open SSH channel: {error}"))?;
        channel
            .exec(true, command.as_bytes().to_vec())
            .await
            .map_err(|error| format!("Remote command execution failed: {error}"))?;
        channel.split()
    };
    // "No timeout" still needs a deadline instant for the shared collect loop;
    // a year is effectively unbounded for a single command.
    let deadline = tokio::time::Instant::now()
        + timeout.unwrap_or_else(|| Duration::from_secs(365 * 24 * 60 * 60));
    let total = max_output_bytes.unwrap_or(u64::MAX);
    let mut remaining = total;
    let mut cancelled = false;
    let outcome = tokio::select! {
        outcome = collect_exec(&mut read_half, &mut sink, deadline, Some(&mut remaining)) => outcome,
        _ = cancel => {
            cancelled = true;
            // The peer is gone: close the channel so the server stops the
            // command instead of running it to completion for nobody.
            let _ = tokio::time::timeout(EXEC_DRAIN_TIMEOUT, write_half.close()).await;
            ExecOutcome::default()
        }
    };
    let output_bytes = total.saturating_sub(remaining);
    if outcome.timed_out {
        // Close our side so the server stops the command; draining is pointless
        // because nothing would read the output.
        let _ = tokio::time::timeout(EXEC_DRAIN_TIMEOUT, write_half.close()).await;
    }
    if outcome.limit_exceeded {
        // Same reasoning as a timeout: stop the producer rather than let it run
        // against a channel nobody reads any more.
        let _ = tokio::time::timeout(EXEC_DRAIN_TIMEOUT, write_half.close()).await;
    }
    if outcome.rejected {
        return Err("Remote command execution was rejected by the server".into());
    }
    Ok(ExecStreamResult {
        code: outcome.code,
        signal: outcome.signal,
        timed_out: outcome.timed_out,
        cancelled,
        limit_exceeded: outcome.limit_exceeded,
        output_bytes,
    })
}

pub(crate) async fn connection(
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

fn emit_ui_event<S: Serialize + Clone>(state: &AppState, event: &str, payload: S) {
    use tauri::Emitter;
    let handle = state
        .app_handle
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if let Some(app) = handle {
        let _ = app.emit(event, payload);
    }
}

fn cancel_auto_reconnect(state: &AppState, connection_id: &str) {
    state
        .reconnect_tasks
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(connection_id);
}

fn schedule_auto_reconnect(state: Arc<AppState>, connection_id: String) {
    let user_closed = state
        .user_disconnected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(&connection_id);
    if user_closed {
        return;
    }
    let has_profile = store(&state)
        .and_then(|s| s.connect_request(&connection_id))
        .is_ok();
    if !has_profile {
        return;
    }
    let generation = state.reconnect_generation.fetch_add(1, Ordering::AcqRel) + 1;
    {
        let mut tasks = state
            .reconnect_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if tasks.contains_key(&connection_id) {
            return;
        }
        tasks.insert(connection_id.clone(), generation);
    }

    emit_ui_event(&state, "close", serde_json::json!({ "id": connection_id }));

    tokio::spawn(async move {
        let mut attempt: u32 = 1;
        loop {
            let still_owned = {
                let tasks = state
                    .reconnect_tasks
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                tasks.get(&connection_id).copied() == Some(generation)
            };
            if !still_owned {
                return;
            }
            let delay_ms = reconnect::backoff_delay_ms(attempt);
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            emit_ui_event(
                &state,
                "reconnect",
                reconnect::ReconnectEvent {
                    id: connection_id.clone(),
                    state: Some("waiting".into()),
                    attempt,
                    delay_ms,
                    next_retry_at: now_ms.saturating_add(delay_ms),
                    last_error: None,
                },
            );

            tokio::time::sleep(Duration::from_millis(delay_ms)).await;

            let still_owned = {
                let tasks = state
                    .reconnect_tasks
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                tasks.get(&connection_id).copied() == Some(generation)
            };
            if !still_owned {
                return;
            }

            emit_ui_event(
                &state,
                "reconnect",
                reconnect::ReconnectEvent {
                    id: connection_id.clone(),
                    state: Some("connecting".into()),
                    attempt,
                    delay_ms: 0,
                    next_retry_at: 0,
                    last_error: None,
                },
            );

            let request = match store(&state).and_then(|s| s.connect_request(&connection_id)) {
                Ok(req) => req,
                Err(error) => {
                    cancel_auto_reconnect(&state, &connection_id);
                    emit_ui_event(
                        &state,
                        "reconnect",
                        reconnect::ReconnectEvent {
                            id: connection_id.clone(),
                            state: Some("failed".into()),
                            attempt,
                            delay_ms: 0,
                            next_retry_at: 0,
                            last_error: Some(reconnect::ReconnectError {
                                code: reconnect::classify_error_code(&error).into(),
                                message: error,
                            }),
                        },
                    );
                    return;
                }
            };

            match session_connect_restore(Arc::clone(&state), request).await {
                Ok(_) => {
                    cancel_auto_reconnect(&state, &connection_id);
                    emit_ui_event(
                        &state,
                        "reconnect",
                        reconnect::ReconnectEvent {
                            id: connection_id.clone(),
                            state: None,
                            attempt,
                            delay_ms: 0,
                            next_retry_at: 0,
                            last_error: None,
                        },
                    );
                    emit_ui_event(&state, "ready", serde_json::json!({ "id": connection_id }));
                    return;
                }
                Err(error) => {
                    let code = reconnect::classify_error_code(&error).to_string();
                    if !reconnect::is_retryable_error(&error) || attempt >= reconnect::MAX_RECONNECT_ATTEMPTS {
                        cancel_auto_reconnect(&state, &connection_id);
                        emit_ui_event(
                            &state,
                            "reconnect",
                            reconnect::ReconnectEvent {
                                id: connection_id.clone(),
                                state: Some("failed".into()),
                                attempt,
                                delay_ms: 0,
                                next_retry_at: 0,
                                last_error: Some(reconnect::ReconnectError { code, message: error }),
                            },
                        );
                        return;
                    }
                    attempt += 1;
                }
            }
        }
    });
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

pub fn hostkey_reset(host: String, port: u16) -> Result<bool, String> {
    validate_port(port)?;
    hostkeys::reset_host_key(&host, port)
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

/// The credentials of one authentication step: either the final target or a
/// single ProxyJump hop. Every field is borrowed, so the same routine serves
/// both without copying secret material. A hop never falls back to the
/// target's password, key or agent.
struct AuthSpec<'a> {
    auth_type: &'a str,
    username: &'a str,
    password: &'a str,
    credential_name: Option<&'a str>,
    private_key: &'a str,
    private_key_path: &'a str,
    passphrase: &'a str,
    agent: &'a str,
}

impl<'a> AuthSpec<'a> {
    fn target(request: &'a ConnectRequest) -> Self {
        Self {
            auth_type: &request.auth_type,
            username: &request.username,
            password: &request.password,
            credential_name: request.credential_name.as_deref(),
            private_key: &request.private_key,
            private_key_path: &request.private_key_path,
            passphrase: &request.passphrase,
            agent: &request.agent,
        }
    }

    fn hop(jump: &'a JumpConnect) -> Self {
        Self {
            auth_type: &jump.hop.auth_type,
            username: &jump.hop.username,
            password: &jump.password,
            credential_name: None,
            private_key: &jump.private_key,
            private_key_path: &jump.hop.private_key_path,
            passphrase: &jump.passphrase,
            agent: &jump.hop.agent,
        }
    }
}

async fn authenticate(
    ssh: &mut client::Handle<ClientHandler>,
    spec: AuthSpec<'_>,
) -> Result<(), String> {
    let success = match spec.auth_type {
        "password" => {
            let password = if spec.password.is_empty() {
                let name = spec
                    .credential_name
                    .filter(|name| !name.trim().is_empty())
                    .ok_or_else(|| "Password or credential name is required".to_string())?;
                secrets::get(name)?
            } else {
                spec.password.to_owned()
            };
            ssh.authenticate_password(spec.username.to_owned(), password)
                .await
                .map_err(|error| format!("SSH authentication failed: {error}"))?
                .success()
        }
        "key" => {
            let encoded = if !spec.private_key.is_empty() {
                if spec.private_key.len() > 1024 * 1024 {
                    return Err("Private key content exceeds the 1 MiB limit".to_string());
                }
                spec.private_key.to_owned()
            } else if !spec.private_key_path.trim().is_empty() {
                let key_path = expand_local_path(spec.private_key_path.trim());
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
                if spec.passphrase.is_empty() {
                    return Err("Private key passphrase is required".into());
                }
                key = key
                    .decrypt(spec.passphrase.as_bytes())
                    .map_err(|error| format!("Could not decrypt private key: {error}"))?;
            }
            let hash_alg = rsa_hash_alg(ssh, key.public_key()).await;
            ssh.authenticate_publickey(
                spec.username.to_owned(),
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
                        authenticate_agent(ssh, spec.username, $agent.dynamic()).await
                    };
                }
                if spec.agent.trim().is_empty() {
                    let agent = AgentClient::connect_pageant()
                        .await
                        .map_err(|error| format!("Could not connect to Pageant: {error}"))?;
                    authenticate_with!(agent)?
                } else {
                    let agent = AgentClient::connect_named_pipe(spec.agent.trim())
                        .await
                        .map_err(|error| format!("Could not connect to SSH agent pipe: {error}"))?;
                    authenticate_with!(agent)?
                }
            }
            #[cfg(not(windows))]
            {
                let path = if spec.agent.trim().is_empty() {
                    std::env::var("SSH_AUTH_SOCK")
                        .map_err(|_| "SSH_AUTH_SOCK is not set".to_string())?
                } else {
                    spec.agent.to_owned()
                };
                let agent = AgentClient::connect_uds(path)
                    .await
                    .map_err(|error| format!("Could not connect to SSH agent: {error}"))?;
                authenticate_agent(ssh, spec.username, agent.dynamic()).await?
            }
        }
        _ => return Err("Authentication type must be password, key, or agent".into()),
    };
    if !success {
        return Err("SSH authentication was rejected".into());
    }
    Ok(())
}

pub(crate) fn store(state: &AppState) -> Result<Arc<Store>, String> {
    // Clone the Arc and drop the registry lock before refreshing: the reload
    // takes the store's own locks, and holding `AppState.store` across it would
    // serialize every reader (and could deadlock a re-entrant caller).
    let store = state
        .store
        .lock()
        .map_err(|_| "Store lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "Configuration store is not initialized".to_string())?;
    // The app UI and the long-running agent share one `config.json`. Refresh
    // through this single entry point so a host edited or deleted in the UI is
    // never served to `srsd` from the snapshot it read at startup.
    store.reload_if_changed()?;
    Ok(store)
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

fn jump_label(number: usize, hop: &JumpHost) -> String {
    format!("Jump host {number} ({}:{})", hop.host.trim(), hop.port)
}

/// A hop credential failure names the hop so a multi-hop chain stays
/// diagnosable, and stays classified as an authentication error even when the
/// underlying message (missing password, unreadable key, agent error) does not
/// spell "authentication" itself.
fn jump_auth_error(number: usize, hop: &JumpHost, error: String) -> String {
    let label = jump_label(number, hop);
    if error.contains("authentication") || error.contains("Authentication") {
        format!("{label}: {error}")
    } else {
        format!("{label}: SSH authentication failed: {error}")
    }
}

/// Host text handed to the SSH transport. Brackets are display/URL notation for
/// an IPv6 literal (`[::1]`), not part of the host name, so direct dials,
/// direct-tcpip channel targets and host-key lookups use the unbracketed form.
/// Callers keep the typed text for labels and error messages.
fn dial_host(host: &str) -> &str {
    let trimmed = host.trim();
    trimmed
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(trimmed)
}

/// Open one ProxyJump hop. The first hop is dialed directly; every later hop is
/// reached through a direct-tcpip channel on the previous hop, so the chain is
/// built strictly outermost to innermost. Host-key verification, keepalives
/// and channel multiplexing stay bound to the hop that owns them.
async fn connect_hop(
    previous: Option<&client::Handle<ClientHandler>>,
    hop: &JumpHost,
    number: usize,
    policy: hostkeys::HostKeyPolicy,
) -> Result<client::Handle<ClientHandler>, String> {
    let host = dial_host(hop.host.trim());
    let label = jump_label(number, hop);
    let handler = ClientHandler::new(host, hop.port, policy);
    match previous {
        Some(previous) => {
            let channel = tokio::time::timeout(
                CONNECT_TIMEOUT,
                previous.channel_open_direct_tcpip(host, u32::from(hop.port), "127.0.0.1", 0),
            )
            .await
            .map_err(|_| {
                format!(
                    "{label}: channel timed out after {} seconds",
                    CONNECT_TIMEOUT.as_secs()
                )
            })?
            .map_err(|error| format!("{label}: could not open the next hop channel: {error}"))?;
            tokio::time::timeout(
                CONNECT_TIMEOUT,
                client::connect_stream(transport_config(), channel.into_stream(), handler),
            )
            .await
            .map_err(|_| {
                format!(
                    "{label}: SSH handshake timed out after {} seconds",
                    CONNECT_TIMEOUT.as_secs()
                )
            })?
            .map_err(|error| format!("{label}: SSH connection failed: {error}"))
        }
        None => tokio::time::timeout(
            CONNECT_TIMEOUT,
            client::connect(transport_config(), (host, hop.port), handler),
        )
        .await
        .map_err(|_| {
            format!(
                "{label}: SSH connection timed out after {} seconds",
                CONNECT_TIMEOUT.as_secs()
            )
        })?
        .map_err(|error| format!("{label}: SSH connection failed: {error}")),
    }
}

/// Connect to the final target. Without hops this dials it directly; with hops
/// it opens a direct-tcpip channel on the innermost hop and runs the SSH
/// handshake over that channel, so exec, SFTP and local forwards all ride the
/// chain through the single final handle.
async fn connect_target(
    previous: Option<&client::Handle<ClientHandler>>,
    host: &str,
    port: u16,
    policy: hostkeys::HostKeyPolicy,
    remote_router: Arc<RemoteForwardRouter>,
) -> Result<client::Handle<ClientHandler>, String> {
    let display_host = host;
    let host = dial_host(host);
    let handler = ClientHandler::new(host, port, policy).with_remote_router(remote_router);
    match previous {
        Some(previous) => {
            let channel = tokio::time::timeout(
                CONNECT_TIMEOUT,
                previous.channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0),
            )
            .await
            .map_err(|_| {
                format!(
                    "ProxyJump channel to {display_host}:{port} timed out after {} seconds",
                    CONNECT_TIMEOUT.as_secs()
                )
            })?
            .map_err(|error| {
                format!("ProxyJump channel to {display_host}:{port} failed: {error}")
            })?;
            tokio::time::timeout(
                CONNECT_TIMEOUT,
                client::connect_stream(transport_config(), channel.into_stream(), handler),
            )
            .await
            .map_err(|_| {
                format!(
                    "SSH connection to {display_host}:{port} timed out after {} seconds",
                    CONNECT_TIMEOUT.as_secs()
                )
            })?
            .map_err(|error| format!("SSH connection failed: {error}"))
        }
        None => tokio::time::timeout(
            CONNECT_TIMEOUT,
            client::connect(transport_config(), (host, port), handler),
        )
        .await
        .map_err(|_| {
            format!(
                "SSH connection timed out after {} seconds",
                CONNECT_TIMEOUT.as_secs()
            )
        })?
        .map_err(|error| format!("SSH connection failed: {error}")),
    }
}

/// Build the complete transport for one session: every hop, then the target and
/// its SFTP subsystem. `jumps` receives each hop as soon as it is connected so a
/// later failure can tear the partial chain down.
async fn build_session(
    request: &ConnectRequest,
    host: &str,
    port: u16,
    policy: hostkeys::HostKeyPolicy,
    remote_router: Arc<RemoteForwardRouter>,
    jumps: &mut Vec<client::Handle<ClientHandler>>,
) -> Result<(client::Handle<ClientHandler>, SftpSession), String> {
    for (index, jump) in request.jump.iter().enumerate() {
        let number = index + 1;
        let hop = connect_hop(jumps.last(), &jump.hop, number, policy).await?;
        jumps.push(hop);
        let hop_handle = jumps.last_mut().expect("the hop was just pushed");
        authenticate(hop_handle, AuthSpec::hop(jump))
            .await
            .map_err(|error| jump_auth_error(number, &jump.hop, error))?;
    }
    let mut ssh = connect_target(jumps.last(), host, port, policy, remote_router).await?;
    authenticate(&mut ssh, AuthSpec::target(request)).await?;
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
    Ok((ssh, sftp))
}

/// Close every ProxyJump hop. Each disconnect is bounded by TEARDOWN_TIMEOUT
/// and the whole sweep shares one deadline, so a black-holed hop cannot keep a
/// session registered or stall an unrelated teardown.
async fn teardown_jumps(jumps: Vec<client::Handle<ClientHandler>>) {
    if jumps.is_empty() {
        return;
    }
    let mut cleanup = JoinSet::new();
    for jump in jumps {
        cleanup.spawn(async move {
            let _ = tokio::time::timeout(
                TEARDOWN_TIMEOUT,
                jump.disconnect(Disconnect::ByApplication, "ProxyJump teardown", ""),
            )
            .await;
        });
    }
    let _ = tokio::time::timeout(TEARDOWN_TIMEOUT, async {
        while cleanup.join_next().await.is_some() {}
    })
    .await;
}

pub async fn session_connect(
    state: &AppState,
    request: ConnectRequest,
) -> Result<String, String> {
    session_connect_inner(state, request, true).await
}

/// Connect without adding the host to the persisted `activeSessions` list.
///
/// The local agent bridge uses this: an agent command must not make the next
/// app start reconnect (and auto-restore forwards for) a host the user never
/// opened. A host that was already active stays active because it was recorded
/// by the UI path, and this call is a no-op for it.
pub async fn session_connect_transient(
    state: &AppState,
    request: ConnectRequest,
) -> Result<String, String> {
    session_connect_inner(state, request, false).await
}

async fn session_connect_inner(
    state: &AppState,
    mut request: ConnectRequest,
    persist_active: bool,
) -> Result<String, String> {
    if !request.connection_id.trim().is_empty() {
        request = store(state)?.connect_request(request.connection_id.trim())?;
    }
    let host = request.host.trim().to_owned();
    let username = request.username.trim().to_owned();
    if host.is_empty() || username.is_empty() {
        return Err("Host and username must not be empty".into());
    }
    validate_port(request.port)?;
    let policy = hostkeys::HostKeyPolicy::parse(&request.host_key_policy)?;
    // A request may never have been saved, so the chain is validated here even
    // though connection_save enforces the same rules for persisted profiles.
    crate::store::validate_jump_connect_chain(&host, request.port, &request.jump)?;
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
            // An agent-created transient session may already be registered when
            // the user explicitly connects the same host. The UI path must still
            // persist the active session, otherwise the next start would not
            // restore a host the user really opened.
            if persist_active {
                record_active_session(state, &id, true)?;
            }
            return Ok(id);
        }
        let _ = ssh_disconnect(state, id.clone()).await;
    }
    let mut jumps = Vec::new();
    // One router per transport: a reconnect builds a new one, so a channel the
    // old server instance still has queued can never reach a new forward.
    let remote_router = Arc::new(RemoteForwardRouter::default());
    let (ssh, sftp) = match build_session(
        &request,
        &host,
        request.port,
        policy,
        Arc::clone(&remote_router),
        &mut jumps,
    )
    .await
    {
        Ok(built) => built,
        Err(error) => {
            // A failed target or SFTP step must not leave half of the chain
            // connected behind an unregistered session.
            teardown_jumps(jumps).await;
            return Err(error);
        }
    };

    let _lifecycle = state.lifecycle.lock().await;
    state.connections.lock().await.insert(
        id.clone(),
        Connection {
            ssh: Arc::new(Mutex::new(ssh)),
            sftp: Arc::new(sftp),
            jumps,
            remote_router,
        },
    );
    // A successful connect cancels any lingering user-disconnect flag or
    // auto-reconnect loop for this connection id.
    state
        .user_disconnected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&id);
    cancel_auto_reconnect(state, &id);
    // An agent-driven (transient) session is deliberately not persisted: only
    // the UI connect path may schedule a restart-time reconnect.
    if persist_active {
        record_active_session(state, &id, true)?;
    }
    Ok(id)
}

/// Connect and, when the saved profile allows it, restore its forwards in the
/// background. The session is returned as soon as it is registered: forward
/// startup is serial and never delays the caller, and a refused forward only
/// records itself in `forward_errors` instead of failing the connection.
pub async fn session_connect_restore(
    state: Arc<AppState>,
    request: ConnectRequest,
) -> Result<String, String> {
    let id = session_connect(&state, request).await?;
    schedule_forward_restore(&state, &id);
    Ok(id)
}

/// Owns one restore run. The generation is reserved before the profile is read,
/// so two concurrent connects cannot start the same restore twice; a disconnect
/// (or a newer connect) removes the entry and makes the run stop.
fn schedule_forward_restore(state: &Arc<AppState>, connection_id: &str) {
    let id = connection_id.to_owned();
    let generation = state.restore_generation.fetch_add(1, Ordering::AcqRel) + 1;
    {
        let mut restoring = state
            .restoring
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if restoring.contains_key(&id) {
            return;
        }
        restoring.insert(id.clone(), generation);
    }
    let forwards = match store(state).and_then(|store| store.get_profile(&id)) {
        Ok(profile) if profile.restore_forwards => profile.forwards,
        _ => {
            release_forward_restore(state, &id, generation);
            return;
        }
    };
    if forwards.is_empty() {
        release_forward_restore(state, &id, generation);
        return;
    }
    let state = Arc::clone(state);
    tauri::async_runtime::spawn(async move {
        for definition in forwards {
            if !forward_restore_is_current(&state, &id, generation) {
                // A disconnect or a newer restore owns the connection now.
                return;
            }
            // Idempotent when the forward is already live; a failure is kept in
            // forward_errors for the row and never fails the session.
            if let Err(error) = forward_start(&state, id.clone(), definition.id.clone()).await {
                let (code, message) = match split_coded_error(&error) {
                    Some((code, detail)) => (code.to_owned(), detail.to_owned()),
                    None => (FORWARD_ERROR_CODE.to_owned(), error),
                };
                // Remote starts record their own message; rewriting it with the
                // same detail keeps one observable shape for all three kinds.
                record_forward_error(&state, &definition.id, &code, &message);
            }
        }
        release_forward_restore(&state, &id, generation);
    });
}

fn forward_restore_is_current(state: &AppState, id: &str, generation: u64) -> bool {
    state
        .restoring
        .lock()
        .map(|restoring| restoring.get(id) == Some(&generation))
        .unwrap_or(false)
}

fn release_forward_restore(state: &AppState, id: &str, generation: u64) {
    if let Ok(mut restoring) = state.restoring.lock() {
        if restoring.get(id) == Some(&generation) {
            restoring.remove(id);
        }
    }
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
    let mut views = Vec::with_capacity(profile.forwards.len());
    for definition in profile.forwards {
        views.push(describe_forward(state, &id, definition).await);
    }
    Ok(views)
}

/// True when a configured bind host stays on this machine: an empty value means
/// the loopback default, and any 127.0.0.0/8 IPv4 address, `localhost` or `::1`
/// (optionally bracketed) is loopback. Every other host is reachable from a
/// local or remote network, which is what `ForwardView::exposed` reports.
fn is_loopback_bind_host(bind_host: &str) -> bool {
    let host = bind_host.trim();
    if host.is_empty() {
        return true;
    }
    let host = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .map(|address| address.is_loopback())
            .unwrap_or(false)
}

/// Build the view of one saved definition: live port/connection/byte counters
/// when it runs, the remembered failure when a remote start was refused, and
/// `stopped` otherwise. Persisted values are never mutated.
async fn describe_forward(
    state: &AppState,
    connection_id: &str,
    mut definition: ForwardDefinition,
) -> ForwardView {
    // Keep the persisted value before an active forward replaces bind_port with
    // the real port. A configured 0 (ephemeral) must survive list->save
    // round-trips instead of turning into the port that happened to be bound.
    let configured_bind_port = definition.bind_port;
    // Imported or restored definitions may point at a network interface; the
    // persisted host is what the row warns about, even before any start.
    let exposed = !is_loopback_bind_host(&definition.bind_host);
    let mut connections = 0;
    let mut bytes_up = 0;
    let mut bytes_down = 0;
    let status = match definition.kind.as_str() {
        "remote" => {
            let remotes = state.remote_forwards.lock().await;
            match remotes
                .get(&definition.id)
                .filter(|active| active.connection_id == connection_id)
            {
                Some(active) => {
                    definition.bind_port = active.route.bound_port;
                    connections = forwarder_count(&active.route.forwarders);
                    bytes_up = active.route.stats.bytes_up.load(Ordering::Acquire);
                    bytes_down = active.route.stats.bytes_down.load(Ordering::Acquire);
                    "active"
                }
                None => "stopped",
            }
        }
        "dynamic" => {
            // A SOCKS5 listener lives in the same registry as local tunnels but
            // may bind any interface, so it is described without the loopback
            // guard and keeps the persisted host untouched.
            let tunnels = state.tunnels.lock().await;
            match tunnels.get(&definition.id).filter(|tunnel| tunnel.dynamic) {
                Some(tunnel) => {
                    if let Ok(address) = tunnel.listener.local_addr() {
                        definition.bind_port = address.port();
                    }
                    connections = forwarder_count(&tunnel.forwarders);
                    bytes_up = tunnel.stats.bytes_up.load(Ordering::Acquire);
                    bytes_down = tunnel.stats.bytes_down.load(Ordering::Acquire);
                    "active"
                }
                None => "stopped",
            }
        }
        "local" if is_loopback_bind_host(&definition.bind_host) => {
            let tunnels = state.tunnels.lock().await;
            match tunnels.get(&definition.id) {
                Some(tunnel) => {
                    if let Ok(address) = tunnel.listener.local_addr() {
                        definition.bind_port = address.port();
                    }
                    connections = forwarder_count(&tunnel.forwarders);
                    bytes_up = tunnel.stats.bytes_up.load(Ordering::Acquire);
                    bytes_down = tunnel.stats.bytes_down.load(Ordering::Acquire);
                    "active"
                }
                None => "stopped",
            }
        }
        _ => "unsupported",
    };
    // Only a stopped remote row can explain itself: while it runs there is no
    // failure to report, and every other kind still fails at start time.
    let error = if status == "stopped" && definition.kind == "remote" {
        state
            .forward_errors
            .lock()
            .ok()
            .and_then(|errors| errors.get(&definition.id).cloned())
    } else {
        None
    };
    let label = if definition.kind == "dynamic" {
        format!(
            "SOCKS5 {}:{}",
            dynamic_bind_host(&definition.bind_host),
            definition.bind_port
        )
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
    ForwardView {
        definition,
        configured_bind_port,
        label,
        status: status.into(),
        exposed,
        connections,
        bytes_up,
        bytes_down,
        error: error.as_ref().map(|error| error.message.clone()),
        error_code: error.map(|error| error.code),
        attempts: 0,
        max_attempts: FORWARD_MAX_ATTEMPTS,
    }
}

fn record_forward_error(state: &AppState, forward_id: &str, code: &str, message: &str) {
    if let Ok(mut errors) = state.forward_errors.lock() {
        errors.insert(
            forward_id.to_owned(),
            ForwardError {
                code: code.to_owned(),
                message: message.to_owned(),
            },
        );
    }
}

fn clear_forward_error(state: &AppState, forward_id: &str) {
    if let Ok(mut errors) = state.forward_errors.lock() {
        errors.remove(forward_id);
    }
}

/// Start a saved forward definition and report its live view. Remote (-R) asks
/// the server to bind, local (-L) reuses the loopback tunnel path, and dynamic
/// (-D) starts a local SOCKS5 listener that dials through the session.
pub async fn forward_start(
    state: &AppState,
    connection_id: String,
    forward_id: String,
) -> Result<ForwardView, String> {
    let profile = store(state)?.get_profile(&connection_id)?;
    let definition = profile
        .forwards
        .iter()
        .find(|forward| forward.id == forward_id)
        .cloned()
        .ok_or_else(|| "Forward definition not found".to_string())?;
    match definition.kind.as_str() {
        "remote" => start_remote_forward(state, &connection_id, definition.clone()).await?,
        "local" => {
            if !matches!(
                definition.bind_host.as_str(),
                "127.0.0.1" | "localhost" | "::1"
            ) {
                return Err(coded_error(
                    INVALID_INPUT_ERROR_CODE,
                    "Local forwards must bind a loopback address",
                ));
            }
            // Idempotent like the remote path: a second start returns the live
            // view instead of failing on the already-registered listener.
            if !state.tunnels.lock().await.contains_key(&definition.id) {
                tunnel_start(
                    state,
                    connection_id.clone(),
                    definition.bind_port,
                    definition.dest_host.clone(),
                    definition.dest_port,
                    Some(definition.id.clone()),
                )
                .await?;
            }
        }
        "dynamic" => {
            // Idempotent like the local path: a repeated start returns the live
            // listener's real port instead of binding a second one.
            start_dynamic_tunnel(state, &connection_id, &definition).await?;
        }
        other => {
            return Err(coded_error(
                INVALID_INPUT_ERROR_CODE,
                format!("Unsupported forward type: {other}"),
            ));
        }
    }
    Ok(describe_forward(state, &connection_id, definition).await)
}

/// Ask the server to bind a remote (-R) listener, then register the route that
/// turns its `forwarded-tcpip` channels into connections to `dest_host`. The
/// request itself runs outside `lifecycle`; registration re-enters it, so a
/// disconnect that wins the race always wins completely.
async fn start_remote_forward(
    state: &AppState,
    connection_id: &str,
    definition: ForwardDefinition,
) -> Result<(), String> {
    let bind_host = definition.bind_host.trim().to_owned();
    let dest_host = definition.dest_host.trim().to_owned();
    if bind_host.is_empty() {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Remote forward bind host must not be empty",
        ));
    }
    if dest_host.is_empty() {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Remote forward destination host must not be empty",
        ));
    }
    if definition.dest_port == 0 {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Remote forward destination port must be between 1 and 65535",
        ));
    }
    let (ssh, router) = {
        let connections = state.connections.lock().await;
        connections
            .get(connection_id)
            .map(|connection| (connection.ssh.clone(), connection.remote_router.clone()))
            .ok_or_else(|| SESSION_NOT_FOUND.to_string())?
    };
    // Already running: a double click (or a retried IPC call) must not ask the
    // server to bind the same address twice.
    {
        let remotes = state.remote_forwards.lock().await;
        if remotes
            .get(&definition.id)
            .is_some_and(|active| active.connection_id == connection_id)
        {
            drop(remotes);
            clear_forward_error(state, &definition.id);
            return Ok(());
        }
    }
    let requested_port = u32::from(definition.bind_port);
    let request = tokio::time::timeout(REMOTE_FORWARD_TIMEOUT, async {
        ssh.lock()
            .await
            .tcpip_forward(bind_host.clone(), requested_port)
            .await
    })
    .await;
    let returned_port = match request {
        Ok(Ok(port)) => port,
        Ok(Err(error)) => {
            let message = format!(
                "Remote forward was refused ({error}); the port may already be in use or the server may have disabled remote forwarding"
            );
            record_forward_error(state, &definition.id, FORWARD_ERROR_CODE, &message);
            return Err(coded_error(FORWARD_ERROR_CODE, message));
        }
        Err(_) => {
            // A global request has no protocol-level deadline. An ephemeral
            // bind cannot be cancelled afterwards (the server never told us
            // which port it picked), so a late success would leave a listener
            // this client can never release; that transport is invalidated.
            // A fixed port is known, so the session (and every other forward)
            // must survive: the listener is released best-effort instead.
            let disconnect = timed_out_remote_forward_disconnects(requested_port);
            let message = if disconnect {
                format!(
                    "Remote forward request timed out after {} seconds",
                    REMOTE_FORWARD_TIMEOUT.as_secs()
                )
            } else {
                fixed_remote_forward_timeout_message()
            };
            record_forward_error(state, &definition.id, EXEC_TIMEOUT_CODE, &message);
            if disconnect {
                let _ = ssh_disconnect(state, connection_id.to_owned()).await;
            } else {
                let ssh = Arc::clone(&ssh);
                let host = bind_host.clone();
                let port = definition.bind_port;
                tokio::spawn(async move { cancel_remote_bind(&ssh, &host, port).await });
            }
            return Err(coded_error(EXEC_TIMEOUT_CODE, message));
        }
    };
    // russh reports the assigned port only for a bindPort=0 request and 0
    // otherwise, so an explicit port answers with the requested one.
    let bound_port = if returned_port > 0 {
        returned_port
    } else {
        requested_port
    };
    let bound_port = match u16::try_from(bound_port) {
        Ok(port) if port != 0 => port,
        _ => {
            // A successful ephemeral bind that reports no port can never be
            // routed: every forwarded channel would miss its route.
            let message =
                "The server accepted the remote forward but reported no bound port".to_string();
            record_forward_error(state, &definition.id, FORWARD_ERROR_CODE, &message);
            return Err(coded_error(FORWARD_ERROR_CODE, message));
        }
    };
    let route = Arc::new(RemoteForwardRoute {
        forward_id: definition.id.clone(),
        connection_id: connection_id.to_owned(),
        bind_host: bind_host.clone(),
        bound_port,
        dest_host,
        dest_port: definition.dest_port,
        stats: Arc::new(ForwardStats::default()),
        abandoned: AtomicBool::new(false),
        forwarders: Arc::new(StdMutex::new(HashMap::new())),
    });
    enum Registration {
        Registered,
        Duplicate,
        Stale,
    }
    let registration = {
        let _lifecycle = state.lifecycle.lock().await;
        // The bind may have finished after a disconnect swept this connection.
        // Registering then would route channels from a transport nobody owns,
        // and the server-side listener would survive the session.
        let same_transport = {
            let connections = state.connections.lock().await;
            connections
                .get(connection_id)
                .is_some_and(|connection| Arc::ptr_eq(&connection.ssh, &ssh))
        };
        let live = same_transport && !ssh.lock().await.is_closed();
        let mut remotes = state.remote_forwards.lock().await;
        if remotes
            .get(&definition.id)
            .is_some_and(|active| active.connection_id == connection_id)
        {
            Registration::Duplicate
        } else if !live {
            Registration::Stale
        } else {
            remotes.insert(
                definition.id.clone(),
                RemoteForward {
                    connection_id: connection_id.to_owned(),
                    route: Arc::clone(&route),
                    router: Arc::clone(&router),
                    ssh: Arc::clone(&ssh),
                },
            );
            drop(remotes);
            router.register(route);
            Registration::Registered
        }
    };
    match registration {
        Registration::Registered => {
            clear_forward_error(state, &definition.id);
            Ok(())
        }
        Registration::Duplicate => {
            // A concurrent start registered first and owns the route; release
            // the extra bind this call created so the server does not keep a
            // second owner for the same port.
            cancel_remote_bind(&ssh, &bind_host, bound_port).await;
            clear_forward_error(state, &definition.id);
            Ok(())
        }
        Registration::Stale => {
            let message =
                "The SSH connection closed while the remote forward was starting".to_string();
            record_forward_error(state, &definition.id, FORWARD_ERROR_CODE, &message);
            cancel_remote_bind(&ssh, &bind_host, bound_port).await;
            Err(coded_error(FORWARD_ERROR_CODE, message))
        }
    }
}

/// A timed-out `tcpip-forward` on a fixed port can be released with
/// `cancel-tcpip-forward`, so the session and its other forwards stay up. An
/// ephemeral bind (0) reports its port only in the reply, so an abandoned
/// request leaves a listener this client can never name or release; that
/// transport must be invalidated instead.
fn timed_out_remote_forward_disconnects(requested_port: u32) -> bool {
    requested_port == 0
}

/// Message for a timed-out `tcpip-forward` on a fixed port. It names the
/// operation so a remote-forward row never reports a generic connection
/// timeout, and states that the session survived.
pub(crate) fn fixed_remote_forward_timeout_message() -> String {
    format!(
        "远端转发请求超时：the server did not answer the remote forward request within {} seconds; the session stays connected",
        REMOTE_FORWARD_TIMEOUT.as_secs()
    )
}

/// Best-effort `cancel-tcpip-forward` for a bind this app is abandoning. A dead
/// transport needs no round-trip: the server drops its listeners on close.
async fn cancel_remote_bind(
    ssh: &Arc<Mutex<client::Handle<ClientHandler>>>,
    bind_host: &str,
    bound_port: u16,
) {
    let closed = ssh.lock().await.is_closed();
    if closed {
        return;
    }
    let _ = tokio::time::timeout(REMOTE_FORWARD_TIMEOUT, async {
        ssh.lock()
            .await
            .cancel_tcpip_forward(bind_host.to_owned(), u32::from(bound_port))
            .await
    })
    .await;
}

/// Stop one remote forward: detach the route first so a channel that is still
/// being opened stops resolving, abort its connection tasks, then ask the
/// server to release the listener.
async fn stop_remote_forward(remote: RemoteForward) {
    // Publish the stop before detaching and draining: a channel that already
    // resolved (or is being accepted) fails its later abandoned checks instead
    // of registering a forwarder after `stop_forwarders` emptied the registry.
    remote.route.abandoned.store(true, Ordering::Release);
    remote.router.remove(&remote.route.forward_id);
    stop_forwarders(&remote.route.forwarders).await;
    cancel_remote_bind(
        &remote.ssh,
        &remote.route.bind_host,
        remote.route.bound_port,
    )
    .await;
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
        if session_connect_restore(Arc::clone(&state), request)
            .await
            .is_err()
        {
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

/// Same as `session_status`, but when an unexpected transport drop is reaped,
/// kicks off the exponential-backoff auto-reconnect state machine and emits
/// `close` / `reconnect` / `ready` events to the renderer.
pub async fn session_status_with_reconnect(
    state: Arc<AppState>,
) -> Result<Vec<SessionStatus>, String> {
    let profiles = store(&state)?.list_connections()?;
    let mut statuses = Vec::with_capacity(profiles.len());
    for profile in profiles {
        let reaped = reap_closed_session(&state, &profile.id).await;
        if reaped {
            schedule_auto_reconnect(Arc::clone(&state), profile.id.clone());
        }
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

/// Explicit user-initiated disconnect: cancels any active auto-reconnect loop
/// and prevents the closed-session reaper from restarting the session.
pub async fn ssh_disconnect_user(state: &AppState, connection_id: String) -> Result<(), String> {
    state
        .user_disconnected
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(connection_id.clone());
    cancel_auto_reconnect(state, &connection_id);
    let result = ssh_disconnect(state, connection_id.clone()).await;
    emit_ui_event(
        state,
        "reconnect",
        reconnect::ReconnectEvent {
            id: connection_id,
            state: None,
            attempt: 0,
            delay_ms: 0,
            next_retry_at: 0,
            last_error: None,
        },
    );
    result
}

pub async fn ssh_disconnect(state: &AppState, connection_id: String) -> Result<(), String> {
    let (removed_tunnels, removed_remotes, connection) = {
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
        let removed_remotes = {
            let mut remotes = state.remote_forwards.lock().await;
            let ids = remotes
                .iter()
                .filter(|(_, remote)| remote.connection_id == connection_id)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            let mut removed = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(remote) = remotes.remove(&id) {
                    // Abandon the route as soon as the registry entry is gone:
                    // a channel being opened during the disconnect must not be
                    // spliced once the session starts winding down.
                    remote.route.abandoned.store(true, Ordering::Release);
                    removed.push(remote);
                }
            }
            removed
        };
        let connection = state.connections.lock().await.remove(&connection_id);
        // An in-flight restore belongs to the session that just ended: drop it
        // so a reconnect schedules a fresh run and the old loop stops.
        if let Ok(mut restoring) = state.restoring.lock() {
            restoring.remove(&connection_id);
        }
        (removed_tunnels, removed_remotes, connection)
    };

    // Fail queued/running transfers that targeted this host without touching
    // the cached copies. A reconnect never resumes them automatically.
    let transfer = state
        .transfer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if let Some(manager) = transfer {
        manager.on_connection_closed(&connection_id);
    }

    // Terminals are closed *after* the connection entry is removed: an open
    // that registered after this point can no longer revalidate the same SSH
    // handle, and any Opening entry registered before it is cancelled here
    // (P1 race). The registry entry is gone even when the session was already
    // reaped, so this also covers a concurrent teardown.
    terminal::close_terminals_for(state, &connection_id).await;

    // Cleanup can block on network IO. The lifecycle lock only protects map
    // mutation; releasing it here lets unrelated connections/tunnels proceed.
    for tunnel in removed_tunnels {
        tunnel.stop().await;
    }
    // A remote forward's route disappears before its server-side listener is
    // released, so no channel can be spliced while the session winds down. The
    // cancel is skipped when the transport is already gone (the server drops
    // its listeners on close).
    for remote in removed_remotes {
        stop_remote_forward(remote).await;
    }
    // Drop this connection's upload sessions and download temp files before the
    // SFTP handle is closed. The registry entries disappear even when the
    // transport is already gone, so no stale session survives a reap. Draining
    // the map takes only the registry lock; in-flight chunk I/O never runs
    // while that lock is held, so this cannot wait on a dead network.
    let upload_handles = drain_upload_sessions(state, &connection_id).await;
    let download_temps = state
        .download_temps
        .lock()
        .await
        .remove(&connection_id)
        .unwrap_or_default();
    for temp in &download_temps {
        let _ = tokio::fs::remove_file(temp).await;
    }
    let connection = connection.ok_or_else(|| SESSION_NOT_FOUND.to_string())?;
    // Remove the remote `.part` files concurrently with one overall deadline.
    // Each task waits for that upload's in-flight chunk to release its session
    // lock, but a wedged transport can never extend teardown beyond
    // TEMP_CLEANUP_TIMEOUT: dropping the JoinSet aborts whatever is still left.
    let mut cleanup = JoinSet::new();
    for handle in upload_handles {
        let sftp = Arc::clone(&connection.sftp);
        cleanup.spawn(async move {
            let _guard = handle.session.lock().await;
            sftp.remove_file(&handle.temp_path).await
        });
    }
    let _ = tokio::time::timeout(TEMP_CLEANUP_TIMEOUT, async {
        while cleanup.join_next().await.is_some() {}
    })
    .await;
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
    // The target's transport runs over the hop channels, so the hops are closed
    // after it. A closed-session reap lands here too, which is why every jump
    // is disconnected with its own bounded call.
    teardown_jumps(connection.jumps).await;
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
    let entries = sftp.read_dir(&resolved).await.map_err(|error| {
        // Even when a server resolves realpath leniently, opening a missing
        // directory must still surface as ENOENT rather than a transport error.
        if sftp_status_code(&error) == Some(StatusCode::NoSuchFile) {
            return coded_error(
                NOT_FOUND_ERROR_CODE,
                format!("{resolved}: no such file or directory"),
            );
        }
        format!("SFTP list failed for {resolved}: {error}")
    })?;
    // READDIR attributes come from the server. With lstat semantics a symlink
    // is reported as itself (isSymlink) and never as the directory it targets.
    let mut entries = entries
        .map(|entry| {
            let metadata = entry.metadata();
            SftpEntry {
                name: entry.file_name().to_string(),
                path: entry.path().to_string(),
                is_dir: metadata.is_dir() && !metadata.is_symlink(),
                is_symlink: metadata.is_symlink(),
                len: metadata.len(),
            }
        })
        .collect::<Vec<_>>();
    // Directories first, then a case-insensitive name order; the case-sensitive
    // tie-break keeps the order deterministic for names differing only by case.
    sort_sftp_entries(&mut entries);
    Ok(entries)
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

/// `CODE: detail` errors stay plain strings on the command boundary (like the
/// existing ECONFLICT/ETIMEDOUT markers); api.rs lifts the prefix into the
/// structured AppError code so the renderer can localize it.
fn coded_error(code: &str, message: impl AsRef<str>) -> String {
    format!("{code}: {}", message.as_ref())
}

/// Split a `CODE: detail` marker without mistaking ordinary prose that happens
/// to contain a colon (`SFTP open failed: denied`) for a code.
pub fn split_coded_error(message: &str) -> Option<(&str, &str)> {
    let (code, detail) = message.split_once(": ")?;
    if code.is_empty() || code.contains(char::is_whitespace) || detail.is_empty() {
        return None;
    }
    Some((code, detail))
}

fn too_large_error(size: u64, max_bytes: u64, reason: &str) -> String {
    // size/maxBytes stay parseable: the renderer interpolates them into its
    // localized ETOOLARGE message.
    format!("{TOO_LARGE_ERROR_CODE}: size={size} maxBytes={max_bytes} ({reason})")
}

fn sftp_status_code(error: &russh_sftp::client::error::Error) -> Option<StatusCode> {
    match error {
        russh_sftp::client::error::Error::Status(status) => Some(status.status_code),
        _ => None,
    }
}

fn sftp_path_error(action: &str, path: &str, error: russh_sftp::client::error::Error) -> String {
    if sftp_status_code(&error) == Some(StatusCode::NoSuchFile) {
        return coded_error(
            NOT_FOUND_ERROR_CODE,
            format!("{path}: no such file or directory ({action})"),
        );
    }
    format!("SFTP {action} failed for {path}: {error}")
}

fn remote_path_argument(path: &str) -> Result<&str, String> {
    if path.trim().is_empty() {
        return Err("Path must not be empty".into());
    }
    if path.contains('\0') {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Path must not contain a NUL byte",
        ));
    }
    Ok(path)
}

/// Destructive operations must never target the remote root, the current
/// directory, the user's home alias or traverse upwards: a renderer bug must
/// not be able to wipe a home directory. Any `..` component is rejected before
/// normalizing, so `/a/../..`, `a/..` and `../x` cannot climb out of a tree.
fn mutable_remote_path(path: &str) -> Result<&str, String> {
    let path = remote_path_argument(path)?;
    for segment in path.split('/') {
        if segment == ".." {
            return Err(coded_error(
                INVALID_INPUT_ERROR_CODE,
                "Refusing to modify a path that contains a '..' component",
            ));
        }
    }
    // Normalize redundant separators and `.` components so `/./`, `//` and `~`
    // are still recognized as the root or home directory.
    let mut normalized = String::new();
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        normalized.push('/');
        normalized.push_str(segment);
    }
    if normalized.is_empty() || normalized == "/~" {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Refusing to modify the remote root",
        ));
    }
    Ok(path)
}

fn upload_not_found() -> String {
    "Upload session not found".to_string()
}

/// Look up one upload and release the registry lock immediately. The returned
/// handle owns the per-upload session lock, so chunk I/O for one upload never
/// holds the global map (and never blocks other uploads or a disconnect).
async fn upload_handle(
    state: &AppState,
    connection_id: &str,
    upload_id: &str,
) -> Result<Arc<UploadHandle>, String> {
    let uploads = state.uploads.lock().await;
    uploads
        .get(upload_id)
        .filter(|handle| handle.connection_id == connection_id)
        .cloned()
        .ok_or_else(upload_not_found)
}

/// Remove every upload owned by a connection and mark it cancelled. This only
/// takes the registry lock for the map mutation; deleting the remote `.part`
/// files is the caller's bounded, separate step.
async fn drain_upload_sessions(state: &AppState, connection_id: &str) -> Vec<Arc<UploadHandle>> {
    let drained = {
        let mut uploads = state.uploads.lock().await;
        let ids = uploads
            .iter()
            .filter(|(_, handle)| handle.connection_id == connection_id)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        ids.into_iter()
            .filter_map(|id| uploads.remove(&id))
            .collect::<Vec<_>>()
    };
    for handle in &drained {
        handle.cancelled.store(true, Ordering::Release);
    }
    drained
}

/// Cancel one upload and delete its remote `.part` file. The wait for an
/// in-flight chunk is bounded so an abort request cannot hang on a dead link.
async fn discard_upload(sftp: &SftpSession, handle: &UploadHandle) -> bool {
    handle.cancelled.store(true, Ordering::Release);
    match tokio::time::timeout(TEMP_CLEANUP_TIMEOUT, async {
        let _guard = handle.session.lock().await;
        sftp.remove_file(&handle.temp_path).await.is_ok()
    })
    .await
    {
        Ok(removed) => removed,
        Err(_) => false,
    }
}

/// Mirrors the remote file with `symlink_metadata`: a missing path is `None`,
/// while any other failure stays an error.
async fn sftp_lstat_optional(
    sftp: &SftpSession,
    path: &str,
) -> Result<Option<FileAttributes>, String> {
    match sftp.symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if sftp_status_code(&error) == Some(StatusCode::NoSuchFile) => Ok(None),
        Err(error) => Err(format!("SFTP lstat failed for {path}: {error}")),
    }
}

fn tree_limit_error(entries: u32, depth: u32, removed: u32, partial: bool) -> String {
    // Counts and limits stay parseable for the renderer's localized message;
    // none of them are bytes. `partial` records whether any entry was already
    // deleted when a concurrently growing tree tripped the limit.
    format!(
        "{TREE_LIMIT_ERROR_CODE}: entries={entries} maxEntries={MAX_TREE_ENTRIES} depth={depth} maxDepth={MAX_TREE_DEPTH} removed={removed} partial={partial} (directory tree exceeds the entry/depth limit)"
    )
}

fn check_tree_limits(entries: u32, depth: u32) -> Result<(), String> {
    if depth > MAX_TREE_DEPTH || entries > MAX_TREE_ENTRIES {
        return Err(tree_limit_error(entries, depth, 0, false));
    }
    Ok(())
}

fn check_upload_progress(received: u64, chunk_len: usize, declared: u64) -> Result<u64, String> {
    let limit = declared.min(MAX_TRANSFER_BYTES);
    let chunk_len = u64::try_from(chunk_len)
        .map_err(|_| too_large_error(limit, limit, "upload chunk is too large"))?;
    let next = received.checked_add(chunk_len).ok_or_else(|| {
        too_large_error(u64::MAX, limit, "upload size overflowed the declared size")
    })?;
    if next > limit {
        return Err(too_large_error(
            next,
            limit,
            "upload chunk exceeds the declared size",
        ));
    }
    Ok(next)
}

/// Remove one remote file or directory tree without ever following a symlink:
/// deleting a link must unlink the link itself, never its target.
async fn remove_remote_path(sftp: &SftpSession, path: &str) -> Result<(), String> {
    let Some(metadata) = sftp_lstat_optional(sftp, path).await? else {
        return Ok(());
    };
    if metadata.is_dir() && !metadata.is_symlink() {
        remove_remote_tree(sftp, path).await
    } else {
        sftp.remove_file(path)
            .await
            .map_err(|error| format!("SFTP remove failed for {path}: {error}"))
    }
}

/// Count a tree without deleting anything. A tree above the depth/entry
/// ceilings is rejected here, before the first unlink, so an oversized delete
/// never leaves a half-removed tree behind.
async fn measure_remote_tree(sftp: &SftpSession, root: &str) -> Result<(), String> {
    let mut stack = vec![(root.to_string(), 1u32)];
    let mut entries = 0u32;
    while let Some((path, depth)) = stack.pop() {
        check_tree_limits(entries, depth)?;
        let Some(metadata) = sftp_lstat_optional(sftp, &path).await? else {
            return Err(coded_error(
                NOT_FOUND_ERROR_CODE,
                format!("{path}: no such file or directory"),
            ));
        };
        if metadata.is_dir() && !metadata.is_symlink() {
            let children = sftp
                .read_dir(&path)
                .await
                .map_err(|error| format!("SFTP list failed for {path}: {error}"))?;
            let mut paths = Vec::new();
            for child in children {
                entries = entries.saturating_add(1);
                check_tree_limits(entries, depth)?;
                paths.push(child.path().to_string());
            }
            for child in paths.into_iter().rev() {
                stack.push((child, depth + 1));
            }
        }
    }
    Ok(())
}

/// Iterative post-order traversal: an explicit stack keeps async recursion out
/// of the picture while still enforcing the depth/entry ceilings.
async fn remove_remote_tree(sftp: &SftpSession, root: &str) -> Result<(), String> {
    // Pre-flight count first. A concurrently growing tree can still trip the
    // re-check below; that error then carries the removed count and the
    // partial flag so the caller can explain the half-deleted result.
    measure_remote_tree(sftp, root).await?;

    enum Task {
        Inspect(String, u32),
        RemoveDir(String),
    }

    let mut stack = vec![Task::Inspect(root.to_string(), 1)];
    let mut entries = 0u32;
    let mut removed = 0u32;
    while let Some(task) = stack.pop() {
        match task {
            Task::Inspect(path, depth) => {
                if depth > MAX_TREE_DEPTH {
                    return Err(tree_limit_error(entries, depth, removed, true));
                }
                let Some(metadata) = sftp_lstat_optional(sftp, &path).await? else {
                    return Err(coded_error(
                        NOT_FOUND_ERROR_CODE,
                        format!("{path}: no such file or directory"),
                    ));
                };
                if metadata.is_dir() && !metadata.is_symlink() {
                    let children = sftp
                        .read_dir(&path)
                        .await
                        .map_err(|error| format!("SFTP list failed for {path}: {error}"))?;
                    let mut paths = Vec::new();
                    for child in children {
                        entries = entries.saturating_add(1);
                        if entries > MAX_TREE_ENTRIES {
                            return Err(tree_limit_error(entries, depth, removed, true));
                        }
                        paths.push(child.path().to_string());
                    }
                    stack.push(Task::RemoveDir(path));
                    for child in paths.into_iter().rev() {
                        stack.push(Task::Inspect(child, depth + 1));
                    }
                } else {
                    sftp.remove_file(&path)
                        .await
                        .map_err(|error| format!("SFTP remove failed for {path}: {error}"))?;
                    removed = removed.saturating_add(1);
                }
            }
            Task::RemoveDir(path) => {
                sftp.remove_dir(&path)
                    .await
                    .map_err(|error| format!("SFTP rmdir failed for {path}: {error}"))?;
                removed = removed.saturating_add(1);
            }
        }
    }
    Ok(())
}

fn sort_sftp_entries(entries: &mut [SftpEntry]) {
    entries.sort_by(|left, right| {
        right
            .is_dir
            .cmp(&left.is_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
}

fn invalid_download_name(reason: &str) -> String {
    coded_error(
        "validation",
        format!("Invalid download file name: {reason}"),
    )
}

/// A download file name is a single portable segment: it must not traverse, it
/// must be valid on Windows (the renderer's home platform) and it must not hit
/// a reserved device name.
pub(crate) fn validate_download_file_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err(invalid_download_name("the name must not be empty"));
    }
    if name == "." || name == ".." {
        return Err(invalid_download_name("the name must not be a directory"));
    }
    if name.len() > 255 {
        return Err(invalid_download_name("the name is too long"));
    }
    // Windows silently strips these suffixes and can resolve a different file
    // than the user asked for. Unix has no such rule, so this check is
    // deliberately Windows-only.
    #[cfg(windows)]
    if name.ends_with('.') || name.ends_with(' ') {
        return Err(invalid_download_name(
            "the name must not end with a dot or a space",
        ));
    }
    for character in name.chars() {
        if character == '/' || character == '\\' {
            return Err(invalid_download_name(
                "the name must not contain a separator",
            ));
        }
        if character.is_control() {
            return Err(invalid_download_name(
                "the name must not contain control characters",
            ));
        }
        #[cfg(windows)]
        if matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
            return Err(invalid_download_name(
                "the name contains a character Windows forbids",
            ));
        }
    }
    #[cfg(windows)]
    {
        const RESERVED_NAMES: [&str; 22] = [
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ];
        let stem = name
            .split('.')
            .next()
            .unwrap_or(name)
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        if RESERVED_NAMES.contains(&stem.as_str()) {
            return Err(invalid_download_name("the name is a reserved device name"));
        }
    }
    Ok(())
}

/// Download directory resolution: an explicit override wins, then the user's
/// Downloads folder, then the temp directory. The source label is reported so
/// the UI can explain where the file went.
fn default_download_dir() -> (PathBuf, &'static str) {
    if let Some(value) = std::env::var_os("SRS_DOWNLOAD_DIR").filter(|value| !value.is_empty()) {
        return (PathBuf::from(value), "env");
    }
    // Linux desktops publish the localized download directory through
    // XDG_DOWNLOAD_DIR; ~/Downloads is only the fallback.
    #[cfg(target_os = "linux")]
    if let Some(value) = std::env::var_os("XDG_DOWNLOAD_DIR").filter(|value| !value.is_empty()) {
        return (PathBuf::from(value), "xdg");
    }
    if let Some(home) = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|value| !value.is_empty())
    {
        return (PathBuf::from(home).join("Downloads"), "home");
    }
    (std::env::temp_dir().join("srs-downloads"), "temp")
}

pub(crate) fn prepare_download_dir() -> Result<PathBuf, String> {
    let (dir, _) = default_download_dir();
    fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "Could not create download directory {}: {error}",
            dir.display()
        )
    })?;
    Ok(dir)
}

pub fn local_download_dir() -> Result<DownloadDir, String> {
    let (dir, source) = default_download_dir();
    fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "Could not create download directory {}: {error}",
            dir.display()
        )
    })?;
    Ok(DownloadDir {
        dir: dir.to_string_lossy().into_owned(),
        source: source.to_string(),
    })
}

fn decode_upload_chunk(encoded: &str) -> Result<Vec<u8>, String> {
    if encoded.len() > MAX_UPLOAD_CHUNK_BASE64 {
        return Err(too_large_error(
            encoded.len() as u64,
            MAX_UPLOAD_CHUNK_BASE64 as u64,
            "upload chunk exceeds the 1 MiB base64 limit",
        ));
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|error| format!("Invalid base64 payload: {error}"))?;
    if data.len() > MAX_UPLOAD_CHUNK_BYTES {
        return Err(too_large_error(
            data.len() as u64,
            MAX_UPLOAD_CHUNK_BYTES as u64,
            "upload chunk exceeds the 1 MiB limit",
        ));
    }
    Ok(data)
}

/// Cumulative prefixes of a remote path, in creation order: "/a/b/" yields
/// "/a" and "/a/b". Keeping this pure makes the recursive-mkdir ordering
/// testable without a server.
fn recursive_dir_paths(path: &str) -> Vec<String> {
    let mut current = if path.starts_with('/') {
        String::from("/")
    } else {
        String::new()
    };
    let mut levels = Vec::new();
    for segment in path.split('/') {
        if segment.is_empty() {
            continue;
        }
        if current.is_empty() {
            current.push_str(segment);
        } else if current == "/" {
            current.push_str(segment);
        } else {
            current.push('/');
            current.push_str(segment);
        }
        levels.push(current.clone());
    }
    levels
}

async fn create_dir_if_missing(sftp: &SftpSession, path: &str) -> Result<(), String> {
    if let Some(metadata) = sftp_lstat_optional(sftp, path).await? {
        if metadata.is_dir() && !metadata.is_symlink() {
            return Ok(());
        }
        return Err(coded_error(
            EXISTS_ERROR_CODE,
            format!("{path} already exists and is not a directory"),
        ));
    }
    match sftp.create_dir(path).await {
        Ok(()) => Ok(()),
        Err(error) => {
            // Tolerate a concurrent creation by another client, but report a
            // real failure (missing parent, permission) instead of hiding it.
            if let Ok(Some(metadata)) = sftp_lstat_optional(sftp, path).await {
                if metadata.is_dir() && !metadata.is_symlink() {
                    return Ok(());
                }
                return Err(coded_error(
                    EXISTS_ERROR_CODE,
                    format!("{path} already exists and is not a directory"),
                ));
            }
            Err(format!("SFTP mkdir failed for {path}: {error}"))
        }
    }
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
    sftp.canonicalize(&resolved)
        .await
        .map(|path| path.to_string())
        .map_err(|error| {
            // A missing path is a first-class ENOENT so list/realpath callers
            // can tell it apart from a transport failure.
            if sftp_status_code(&error) == Some(StatusCode::NoSuchFile) {
                return coded_error(
                    NOT_FOUND_ERROR_CODE,
                    format!("{resolved}: no such file or directory"),
                );
            }
            format!("SFTP realpath failed: {error}")
        })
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
        .map_err(|error| sftp_path_error("stat", &path, error))?;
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
        .map_err(|error| sftp_path_error("stat", &path, error))?;
    // Opening a directory for reading reads nothing useful; report it as such
    // instead of a generic protocol failure.
    if metadata.is_dir() {
        return Err(coded_error(
            IS_DIRECTORY_ERROR_CODE,
            format!("{path} is a directory"),
        ));
    }
    if metadata.len() > limit as u64 {
        return Err(too_large_error(
            metadata.len(),
            limit as u64,
            "file exceeds the read limit",
        ));
    }
    let metadata = sftp_metadata(None, metadata)?;
    let mut file = sftp
        .open(&path)
        .await
        .map_err(|error| sftp_path_error("open", &path, error))?;
    // Read one extra byte to enforce the cap even if the file grows after stat.
    let mut data = Vec::new();
    (&mut file)
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| format!("SFTP read failed: {error}"))?;
    let _ = file.close().await;
    if data.len() > limit {
        return Err(too_large_error(
            data.len() as u64,
            limit as u64,
            "file exceeds the read limit",
        ));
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
    mode: Option<u32>,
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
    // chmod only takes permission bits; attrs.mode carries the file-type bits.
    if let Some(mode) = mode {
        let attributes = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..Default::default()
        };
        sftp.set_metadata(&path, attributes)
            .await
            .map_err(|error| format!("SFTP chmod failed for {path}: {error}"))?;
    }
    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|error| format!("SFTP write succeeded but stat failed: {error}"))?;
    Ok(sftp_metadata(Some(path), metadata)?)
}

pub async fn sftp_mkdir(
    state: &AppState,
    connection_id: String,
    path: String,
    recursive: bool,
) -> Result<SftpPathResult, String> {
    let path = remote_path_argument(&path)?.to_string();
    let (_, sftp) = connection(state, &connection_id).await?;
    if recursive {
        // Create each missing level in order. Existing directories are accepted
        // so a retry after a partial failure converges instead of erroring.
        let levels = recursive_dir_paths(&path);
        if levels.is_empty() {
            // A path without segments ("/", "///") still has to exist.
            create_dir_if_missing(&sftp, &path).await?;
        } else {
            for level in levels {
                create_dir_if_missing(&sftp, &level).await?;
            }
        }
    } else {
        create_dir_if_missing(&sftp, &path).await?;
    }
    Ok(SftpPathResult { path })
}

pub async fn sftp_rename(
    state: &AppState,
    connection_id: String,
    old_path: String,
    new_path: String,
    overwrite: bool,
) -> Result<SftpRenameResult, String> {
    let old_path = mutable_remote_path(&old_path)?.to_string();
    let new_path = mutable_remote_path(&new_path)?.to_string();
    let (_, sftp) = connection(state, &connection_id).await?;
    if sftp_lstat_optional(&sftp, &old_path).await?.is_none() {
        return Err(coded_error(
            NOT_FOUND_ERROR_CODE,
            format!("{old_path}: no such file or directory"),
        ));
    }
    if sftp_lstat_optional(&sftp, &new_path).await?.is_some() {
        if !overwrite {
            return Err(coded_error(
                EXISTS_ERROR_CODE,
                format!("{new_path} already exists"),
            ));
        }
        // Removing the destination first is what makes `overwrite` safe: a
        // symlink target is unlinked itself, never its target tree.
        remove_remote_path(&sftp, &new_path).await?;
    }
    sftp.rename(&old_path, &new_path)
        .await
        .map_err(|error| format!("SFTP rename failed: {error}"))?;
    Ok(SftpRenameResult { old_path, new_path })
}

pub async fn sftp_remove(
    state: &AppState,
    connection_id: String,
    path: String,
    recursive: bool,
) -> Result<SftpRemoveResult, String> {
    let path = mutable_remote_path(&path)?.to_string();
    let (_, sftp) = connection(state, &connection_id).await?;
    let Some(metadata) = sftp_lstat_optional(&sftp, &path).await? else {
        return Err(coded_error(
            NOT_FOUND_ERROR_CODE,
            format!("{path}: no such file or directory"),
        ));
    };
    if metadata.is_dir() && !metadata.is_symlink() {
        if recursive {
            remove_remote_tree(&sftp, &path).await?;
        } else {
            // Report ENOTEMPTY ourselves: SFTP only carries a generic FAILURE,
            // which the renderer could not distinguish from a transport error.
            let mut children = sftp
                .read_dir(&path)
                .await
                .map_err(|error| format!("SFTP list failed for {path}: {error}"))?;
            if children.next().is_some() {
                return Err(coded_error(
                    NOT_EMPTY_ERROR_CODE,
                    format!("{path}: directory not empty"),
                ));
            }
            sftp.remove_dir(&path)
                .await
                .map_err(|error| format!("SFTP rmdir failed for {path}: {error}"))?;
        }
    } else {
        sftp.remove_file(&path)
            .await
            .map_err(|error| format!("SFTP remove failed for {path}: {error}"))?;
    }
    Ok(SftpRemoveResult {
        path,
        removed: true,
    })
}

pub async fn sftp_upload_begin(
    state: &AppState,
    connection_id: String,
    path: String,
    size: u64,
    overwrite: bool,
) -> Result<SftpUploadBegin, String> {
    let path = remote_path_argument(&path)?.to_string();
    if path.ends_with('/') {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Upload path must name a file",
        ));
    }
    if size > MAX_TRANSFER_BYTES {
        return Err(too_large_error(
            size,
            MAX_TRANSFER_BYTES,
            "upload exceeds the 512 MiB transfer limit",
        ));
    }
    let (_, sftp) = connection(state, &connection_id).await?;
    let mut inherited_mode = None;
    if let Some(metadata) = sftp_lstat_optional(&sftp, &path).await? {
        if metadata.is_dir() && !metadata.is_symlink() {
            return Err(coded_error(
                EXISTS_ERROR_CODE,
                format!("{path} is a directory"),
            ));
        }
        if !overwrite {
            return Err(coded_error(
                EXISTS_ERROR_CODE,
                format!("{path} already exists"),
            ));
        }
        // Inherit the replaced file's permissions. A symlink carries link
        // permissions rather than the target's mode, so it is skipped.
        if !metadata.is_symlink() {
            inherited_mode = metadata.permissions;
        }
    }
    let upload_id = next_id("upload");
    // Upload into a sibling `.part` file so a failed transfer never truncates
    // the existing destination; `finish` renames it into place.
    let temp_path = format!("{path}.{upload_id}{DOWNLOAD_TEMP_SUFFIX}");
    let file = sftp
        .open_with_flags(
            &temp_path,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
        )
        .await
        .map_err(|error| format!("SFTP upload temp file failed for {temp_path}: {error}"))?;
    // Closing here proves the temp file is writable before any bytes are sent.
    file.close()
        .await
        .map_err(|error| format!("SFTP upload temp file failed for {temp_path}: {error}"))?;
    state.uploads.lock().await.insert(
        upload_id.clone(),
        Arc::new(UploadHandle {
            connection_id,
            temp_path,
            cancelled: AtomicBool::new(false),
            session: Mutex::new(UploadSession {
                path,
                size,
                received: 0,
                overwrite,
                mode: inherited_mode,
            }),
        }),
    );
    Ok(SftpUploadBegin { upload_id })
}

pub async fn sftp_upload_chunk(
    state: &AppState,
    connection_id: String,
    upload_id: String,
    base64: String,
) -> Result<SftpUploadChunk, String> {
    let data = decode_upload_chunk(&base64)?;
    let handle = upload_handle(state, &connection_id, &upload_id).await?;
    let (_, sftp) = connection(state, &connection_id).await?;
    // The global registry lock is already released: only this upload's session
    // lock is held across the network I/O, so different uploads proceed in
    // parallel and a disconnect never waits on a wedged transfer.
    let mut session = handle.session.lock().await;
    if handle.cancelled.load(Ordering::Acquire) {
        return Err(upload_not_found());
    }
    let next = check_upload_progress(session.received, data.len(), session.size)?;
    // Every chunk carries an explicit offset, so the handle is opened for plain
    // writing: an APPEND handle makes the server move each write to EOF, and a
    // client that pipelines write requests (russh-sftp does) can then have those
    // writes land out of order, silently scrambling the file.
    let mut file = sftp
        .open_with_flags(&handle.temp_path, OpenFlags::WRITE)
        .await
        .map_err(|error| {
            format!(
                "SFTP upload temp file failed for {}: {error}",
                handle.temp_path
            )
        })?;
    file.seek(SeekFrom::Start(session.received))
        .await
        .map_err(|error| format!("SFTP upload seek failed: {error}"))?;
    file.write_all(&data)
        .await
        .map_err(|error| format!("SFTP upload write failed: {error}"))?;
    file.close()
        .await
        .map_err(|error| format!("SFTP upload write failed: {error}"))?;
    // A disconnect that raced with the write has removed the registry entry and
    // is deleting the `.part` file; do not commit progress for it.
    if handle.cancelled.load(Ordering::Acquire) {
        return Err(upload_not_found());
    }
    session.received = next;
    Ok(SftpUploadChunk { received: next })
}

pub async fn sftp_upload_finish(
    state: &AppState,
    connection_id: String,
    upload_id: String,
) -> Result<SftpMetadata, String> {
    // Resolve the SFTP handle before removing the registry entry. If the
    // connection is already gone, the upload stays registered so a concurrent
    // disconnect/reap can still reap its `.part` file.
    let (_, sftp) = connection(state, &connection_id).await?;
    let handle = {
        let mut uploads = state.uploads.lock().await;
        match uploads.get(&upload_id) {
            Some(handle) if handle.connection_id == connection_id => uploads.remove(&upload_id),
            _ => None,
        }
    };
    let handle = handle.ok_or_else(upload_not_found)?;
    let session = handle.session.lock().await;
    if session.received != session.size {
        let _ = sftp.remove_file(&handle.temp_path).await;
        return Err(coded_error(
            "validation",
            format!(
                "Upload received {} of {} bytes",
                session.received, session.size
            ),
        ));
    }
    if let Some(metadata) = sftp_lstat_optional(&sftp, &session.path).await? {
        if metadata.is_dir() && !metadata.is_symlink() {
            let _ = sftp.remove_file(&handle.temp_path).await;
            return Err(coded_error(
                EXISTS_ERROR_CODE,
                format!("{} is a directory", session.path),
            ));
        }
        if !session.overwrite {
            let _ = sftp.remove_file(&handle.temp_path).await;
            return Err(coded_error(
                EXISTS_ERROR_CODE,
                format!("{} already exists", session.path),
            ));
        }
        // Apply the replaced file's mode to the temp file before the rename so
        // the finished upload keeps it. Best-effort: a chmod failure must not
        // lose an otherwise complete upload.
        if let Some(mode) = session.mode {
            let attributes = FileAttributes {
                permissions: Some(mode & 0o7777),
                ..Default::default()
            };
            let _ = sftp.set_metadata(&handle.temp_path, attributes).await;
        }
        // The destination is a file or a symlink: unlink it right before the
        // rename so a failed transfer leaves the original untouched.
        sftp.remove_file(&session.path)
            .await
            .map_err(|error| format!("SFTP could not replace {}: {error}", session.path))?;
    }
    if let Err(error) = sftp.rename(&handle.temp_path, &session.path).await {
        let _ = sftp.remove_file(&handle.temp_path).await;
        return Err(format!("SFTP upload rename failed: {error}"));
    }
    let metadata = sftp
        .metadata(&session.path)
        .await
        .map_err(|error| format!("SFTP upload succeeded but stat failed: {error}"))?;
    Ok(sftp_metadata(Some(session.path.clone()), metadata)?)
}

pub async fn sftp_upload_abort(
    state: &AppState,
    connection_id: String,
    upload_id: String,
) -> Result<SftpUploadAbort, String> {
    let handle = {
        let mut uploads = state.uploads.lock().await;
        match uploads.get(&upload_id) {
            Some(handle) if handle.connection_id == connection_id => uploads.remove(&upload_id),
            _ => None,
        }
    };
    // An unknown or already-finished id is an idempotent no-op so a renderer
    // retry cannot turn a cleanup into a user-visible error.
    let Some(handle) = handle else {
        return Ok(SftpUploadAbort { removed: false });
    };
    let removed = match connection(state, &connection_id).await {
        Ok((_, sftp)) => discard_upload(&sftp, &handle).await,
        Err(_) => false,
    };
    Ok(SftpUploadAbort { removed })
}

async fn write_download(
    sftp: &SftpSession,
    remote_path: &str,
    temp: &Path,
    target: &Path,
    overwrite: bool,
) -> Result<u64, String> {
    let mut remote = sftp
        .open(remote_path)
        .await
        .map_err(|error| sftp_path_error("open", remote_path, error))?;
    let mut local = tokio::fs::File::create(temp)
        .await
        .map_err(|error| format!("Could not create download file {}: {error}", temp.display()))?;
    let mut buffer = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    let mut copied = 0u64;
    loop {
        let read = match remote.read(&mut buffer).await {
            Ok(read) => read,
            Err(error) => {
                let _ = remote.close().await;
                return Err(format!(
                    "SFTP download read failed for {remote_path}: {error}"
                ));
            }
        };
        if read == 0 {
            break;
        }
        copied = copied.saturating_add(read as u64);
        if copied > MAX_TRANSFER_BYTES {
            let _ = remote.close().await;
            return Err(too_large_error(
                copied,
                MAX_TRANSFER_BYTES,
                "remote file grew past the 512 MiB download limit",
            ));
        }
        if let Err(error) = local.write_all(&buffer[..read]).await {
            let _ = remote.close().await;
            return Err(format!("Could not write the download file: {error}"));
        }
    }
    let _ = remote.close().await;
    local
        .sync_all()
        .await
        .map_err(|error| format!("Could not flush the download file: {error}"))?;
    drop(local);
    if overwrite {
        match tokio::fs::symlink_metadata(target).await {
            Ok(existing) => {
                if existing.is_dir() {
                    return Err(coded_error(
                        EXISTS_ERROR_CODE,
                        format!("{} is a directory", target.display()),
                    ));
                }
                tokio::fs::remove_file(target)
                    .await
                    .map_err(|error| format!("Could not replace {}: {error}", target.display()))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Could not inspect {}: {error}", target.display())),
        }
    }
    tokio::fs::rename(temp, target)
        .await
        .map_err(|error| format!("Could not move the downloaded file into place: {error}"))?;
    Ok(copied)
}

pub async fn sftp_download(
    state: &AppState,
    connection_id: String,
    remote_path: String,
    file_name: String,
    overwrite: bool,
) -> Result<SftpDownload, String> {
    let remote_path = remote_path_argument(&remote_path)?.to_string();
    validate_download_file_name(&file_name)?;
    let dir = prepare_download_dir()?;
    let target = dir.join(&file_name);
    // The name is validated as one segment, so this is a defence-in-depth
    // check that the resolved target really stays inside the download dir.
    if target.parent() != Some(dir.as_path()) {
        return Err(coded_error(
            INVALID_INPUT_ERROR_CODE,
            "Download path escapes the download directory",
        ));
    }
    let (_, sftp) = connection(state, &connection_id).await?;
    let metadata = sftp
        .metadata(&remote_path)
        .await
        .map_err(|error| sftp_path_error("stat", &remote_path, error))?;
    if metadata.is_dir() {
        return Err(coded_error(
            IS_DIRECTORY_ERROR_CODE,
            format!("{remote_path} is a directory"),
        ));
    }
    if metadata.len() > MAX_TRANSFER_BYTES {
        return Err(too_large_error(
            metadata.len(),
            MAX_TRANSFER_BYTES,
            "remote file exceeds the 512 MiB download limit",
        ));
    }
    match tokio::fs::symlink_metadata(&target).await {
        Ok(existing) => {
            if existing.is_dir() {
                return Err(coded_error(
                    EXISTS_ERROR_CODE,
                    format!("{} is a directory", target.display()),
                ));
            }
            if !overwrite {
                return Err(coded_error(
                    EXISTS_ERROR_CODE,
                    format!("{} already exists", target.display()),
                ));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Could not inspect download target {}: {error}",
                target.display()
            ))
        }
    }
    let download_id = next_id("download");
    let temp = dir.join(format!("{file_name}.{download_id}{DOWNLOAD_TEMP_SUFFIX}"));
    state
        .download_temps
        .lock()
        .await
        .entry(connection_id.clone())
        .or_default()
        .push(temp.clone());
    let result = write_download(&sftp, &remote_path, &temp, &target, overwrite).await;
    {
        let mut temps = state.download_temps.lock().await;
        if let Some(list) = temps.get_mut(&connection_id) {
            list.retain(|path| path != &temp);
            if list.is_empty() {
                temps.remove(&connection_id);
            }
        }
    }
    match result {
        Ok(size) => Ok(SftpDownload {
            local_path: target.to_string_lossy().into_owned(),
            size,
        }),
        Err(error) => {
            // A half-written `.part` file must never outlive the failed request.
            let _ = tokio::fs::remove_file(&temp).await;
            Err(error)
        }
    }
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

#[derive(Debug, Serialize)]
pub struct TunnelStarted {
    pub id: String,
    pub local_port: u16,
}

/// Splice one server-forwarded channel to the remote forward's destination.
/// Runs entirely in its own task: neither the destination dial nor the copy may
/// ever block the SSH session loop that accepted the channel.
async fn forward_remote_channel(
    stream: ChannelStream<client::Msg>,
    route: Arc<RemoteForwardRoute>,
) {
    let destination = match TcpStream::connect((route.dest_host.as_str(), route.dest_port)).await {
        Ok(destination) => destination,
        // Dropping the stream closes the channel, which is how the peer that
        // connected on the server learns the destination is unreachable.
        Err(_) => return,
    };
    // Same accounting as the local path: `bytesUp` is data flowing towards the
    // destination, `bytesDown` data flowing back to the connecting peer.
    let mut up = CountingReader {
        inner: stream,
        bytes: Arc::clone(&route.stats.bytes_up),
    };
    let mut down = CountingReader {
        inner: destination,
        bytes: Arc::clone(&route.stats.bytes_down),
    };
    let _ = tokio::io::copy_bidirectional(&mut up, &mut down).await;
}

/// Effective listen address of a dynamic (-D) forward. An empty persisted host
/// means the loopback default; every other value (including a non-loopback
/// interface) is honoured as configured.
fn dynamic_bind_host(bind_host: &str) -> String {
    let trimmed = bind_host.trim();
    if trimmed.is_empty() {
        "127.0.0.1".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// SOCKS5 method-selection reply: VER plus the chosen method (0x00) or 0xFF.
async fn socks5_method_reply(stream: &mut TcpStream, method: u8) -> std::io::Result<()> {
    stream.write_all(&[SOCKS_VERSION, method]).await
}

/// SOCKS5 CONNECT reply: VER, REP, RSV, ATYP=IPv4 and an all-zero bound
/// address. The bound address is not meaningful for a proxy dial, so a fixed
/// `0.0.0.0:0` keeps the frame valid and small.
async fn socks5_reply(stream: &mut TcpStream, code: u8) -> std::io::Result<()> {
    stream
        .write_all(&[SOCKS_VERSION, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await
}

fn socks_error(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message.to_owned())
}

/// Refuse a CONNECT with `code` and close without resetting the client. A
/// refusal is sent before the request's address is (or can be) parsed, so bytes
/// may still be queued in the receive buffer; Windows answers a close with RST
/// when that happens and the RST can discard the reply the peer has not read
/// yet. Draining briefly lets the refusal land as a clean FIN.
async fn socks5_reject(stream: &mut TcpStream, code: u8) -> std::io::Result<()> {
    socks5_reply(stream, code).await?;
    let mut discard = [0u8; 64];
    let _ = tokio::time::timeout(Duration::from_millis(250), async {
        loop {
            match stream.read(&mut discard).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
        }
    })
    .await;
    Ok(())
}

async fn read_socks_port(stream: &mut TcpStream) -> std::io::Result<u16> {
    let mut port = [0u8; 2];
    stream.read_exact(&mut port).await?;
    Ok(u16::from_be_bytes(port))
}

/// Drive the unauthenticated SOCKS5 CONNECT handshake on an accepted socket.
/// Returns the SSH direct-tcpip channel once the client may start relaying, or
/// `None` when a protocol-level refusal was sent and the socket must close.
/// Counting is deliberately absent here: handshake bytes never reach the
/// traffic stats, only the payload the caller copies afterwards.
async fn socks5_connect(
    stream: &mut TcpStream,
    ssh: &Arc<Mutex<client::Handle<ClientHandler>>>,
) -> std::io::Result<Option<ChannelStream<client::Msg>>> {
    // Greeting: VER, NMETHODS, METHODS.
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await?;
    if greeting[0] != SOCKS_VERSION {
        return Err(socks_error("unsupported SOCKS version"));
    }
    let mut methods = vec![0u8; usize::from(greeting[1])];
    stream.read_exact(&mut methods).await?;
    if !methods.contains(&0x00) {
        socks5_method_reply(stream, 0xFF).await?;
        return Ok(None);
    }
    socks5_method_reply(stream, 0x00).await?;

    // Request: VER, CMD, RSV, ATYP, DST.ADDR, DST.PORT.
    let mut header = [0u8; 4];
    stream.read_exact(&mut header).await?;
    if header[0] != SOCKS_VERSION {
        return Err(socks_error("unsupported SOCKS version"));
    }
    if header[1] != 0x01 {
        socks5_reject(stream, 0x07).await?;
        return Ok(None);
    }
    let (host, port) = match header[3] {
        0x01 => {
            let mut address = [0u8; 4];
            stream.read_exact(&mut address).await?;
            let port = read_socks_port(stream).await?;
            (std::net::Ipv4Addr::from(address).to_string(), port)
        }
        0x03 => {
            let mut length = [0u8; 1];
            stream.read_exact(&mut length).await?;
            let mut name = vec![0u8; usize::from(length[0])];
            stream.read_exact(&mut name).await?;
            let port = read_socks_port(stream).await?;
            let name = String::from_utf8(name).map_err(|_| socks_error("invalid domain name"))?;
            if name.is_empty() {
                socks5_reply(stream, 0x05).await?;
                return Ok(None);
            }
            (name, port)
        }
        0x04 => {
            let mut address = [0u8; 16];
            stream.read_exact(&mut address).await?;
            let port = read_socks_port(stream).await?;
            (std::net::Ipv6Addr::from(address).to_string(), port)
        }
        _ => {
            // The address length of an unknown type is unknown, so answer and
            // close instead of trying to consume a frame we cannot parse.
            socks5_reject(stream, 0x08).await?;
            return Ok(None);
        }
    };
    if port == 0 {
        socks5_reply(stream, 0x05).await?;
        return Ok(None);
    }
    let (originator_host, originator_port) = match stream.peer_addr() {
        Ok(peer) => (peer.ip().to_string(), u32::from(peer.port())),
        Err(_) => ("127.0.0.1".to_owned(), 0),
    };
    let channel = ssh
        .lock()
        .await
        .channel_open_direct_tcpip(host, u32::from(port), originator_host, originator_port)
        .await;
    match channel {
        Ok(channel) => {
            socks5_reply(stream, 0x00).await?;
            Ok(Some(channel.into_stream()))
        }
        Err(_) => {
            // The server refused the direct-tcpip channel (unreachable target,
            // policy): tell the client instead of leaving it waiting.
            socks5_reply(stream, 0x05).await?;
            Ok(None)
        }
    }
}

/// One accepted SOCKS5 connection: handshake under a single deadline, then a
/// byte-counted bidirectional copy. Any handshake failure simply drops the
/// local socket, and because the counters are attached only after a successful
/// CONNECT, handshake traffic is never reported as forward traffic.
async fn forward_socks_connection(
    ssh: Arc<Mutex<client::Handle<ClientHandler>>>,
    mut local: TcpStream,
    stats: Arc<ForwardStats>,
) {
    let handshake =
        tokio::time::timeout(SOCKS_HANDSHAKE_TIMEOUT, socks5_connect(&mut local, &ssh)).await;
    let Ok(Ok(Some(remote))) = handshake else {
        return;
    };
    let mut up = CountingReader {
        inner: local,
        bytes: Arc::clone(&stats.bytes_up),
    };
    let mut down = CountingReader {
        inner: remote,
        bytes: Arc::clone(&stats.bytes_down),
    };
    let _ = tokio::io::copy_bidirectional(&mut up, &mut down).await;
}

/// Start a dynamic (-D) SOCKS5 listener. The bind host defaults to loopback but
/// any configured interface is accepted, and a configured port 0 reports the
/// real ephemeral port back to the caller. Idempotent: a second start returns
/// the live listener's port instead of binding again.
async fn start_dynamic_tunnel(
    state: &AppState,
    connection_id: &str,
    definition: &ForwardDefinition,
) -> Result<TunnelStarted, String> {
    let id = definition.id.clone();
    let bind_host = dynamic_bind_host(&definition.bind_host);
    let _lifecycle = state.lifecycle.lock().await;
    {
        let tunnels = state.tunnels.lock().await;
        if let Some(tunnel) = tunnels.get(&id) {
            let local_port = tunnel
                .listener
                .local_addr()
                .map_err(|error| error.to_string())?
                .port();
            return Ok(TunnelStarted { id, local_port });
        }
    }
    let (ssh, _) = connection(state, connection_id).await?;
    let listener = Arc::new(
        TcpListener::bind((bind_host.as_str(), definition.bind_port))
            .await
            .map_err(|error| {
                format!(
                    "Could not bind SOCKS5 listener on {bind_host}:{}: {error}",
                    definition.bind_port
                )
            })?,
    );
    let actual_port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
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
                    let task = tokio::spawn(forward_socks_connection(
                        ssh.clone(),
                        local,
                        accept_stats.clone(),
                    ));
                    // Registration is synchronous: stop/disconnect cannot miss
                    // a task that was already spawned.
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
            connection_id: connection_id.to_owned(),
            listener,
            cancelled,
            accept,
            forwarders,
            stats,
            dynamic: true,
        },
    );
    Ok(TunnelStarted {
        id,
        local_port: actual_port,
    })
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
            return Err("This forward definition is not a loopback local tunnel".into());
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
            dynamic: false,
        },
    );
    Ok(TunnelStarted {
        id,
        local_port: actual_port,
    })
}

pub async fn tunnel_stop(state: &AppState, tunnel_id: String) -> Result<(), String> {
    // One id space for both kinds: a local tunnel lives in `tunnels`, a remote
    // forward in `remote_forwards`. Removal is atomic with registration so a
    // stop cannot miss a forward that is finishing its bind.
    let (tunnel, remote) = {
        let _lifecycle = state.lifecycle.lock().await;
        let tunnel = state.tunnels.lock().await.remove(&tunnel_id);
        let remote = if tunnel.is_none() {
            state.remote_forwards.lock().await.remove(&tunnel_id)
        } else {
            None
        };
        (tunnel, remote)
    };
    if let Some(tunnel) = tunnel {
        tunnel.stop().await;
        return Ok(());
    }
    match remote {
        Some(remote) => {
            // Route first, forwarders next, then the server-side release; all
            // three are bounded so a dead transport cannot stall the call.
            stop_remote_forward(remote).await;
            Ok(())
        }
        None => Err("Tunnel not found".into()),
    }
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

    /// The warning only appears for hosts reachable from a network: any
    /// 127.0.0.0/8 address, `localhost` and `::1` stay loopback, while an
    /// empty (default) host is loopback for dynamic forwards.
    #[test]
    fn bind_host_exposure_matches_loopback_ranges() {
        for host in [
            "",
            "   ",
            "127.0.0.1",
            "127.18.2.3",
            "localhost",
            "LOCALHOST",
            "::1",
            "[::1]",
        ] {
            assert!(
                is_loopback_bind_host(host),
                "{host:?} must be classified as loopback"
            );
        }
        for host in [
            "0.0.0.0",
            "::",
            "192.168.1.10",
            "10.0.0.5",
            "example.com",
            "127.example.com",
        ] {
            assert!(
                !is_loopback_bind_host(host),
                "{host:?} must be classified as exposed"
            );
        }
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

    /// `store()` is the single refresh point shared by the UI and a
    /// long-running `srsd`: a profile another process writes, edits or deletes
    /// must be visible on the next lookup instead of the startup snapshot.
    #[test]
    fn store_lookup_refreshes_profiles_written_by_another_store() {
        let (state, dir) = delete_test_state("reload");
        let writer = Store::new(&dir).expect("second store");
        let profile = || ConnectionInput {
            id: "conn-refresh".into(),
            name: "Written elsewhere".into(),
            host: "old.example.com".into(),
            username: "deploy".into(),
            auth_type: "agent".into(),
            ..Default::default()
        };
        writer.save_connection(profile()).expect("profile save");
        assert_eq!(
            store(&state)
                .expect("lookup must refresh")
                .get_profile("conn-refresh")
                .unwrap()
                .host,
            "old.example.com"
        );

        writer
            .save_connection(ConnectionInput {
                host: "new.example.com".into(),
                ..profile()
            })
            .expect("edit save");
        assert_eq!(
            store(&state)
                .expect("lookup must refresh after an edit")
                .get_profile("conn-refresh")
                .unwrap()
                .host,
            "new.example.com"
        );

        assert!(writer.delete_connection("conn-refresh").expect("delete"));
        assert!(store(&state)
            .expect("lookup must refresh after a delete")
            .get_profile("conn-refresh")
            .is_err());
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
    fn exec_limits_apply_defaults_and_clamp_requested_values() {
        assert_eq!(
            exec_limits(None, None),
            (EXEC_DEFAULT_MAX_BYTES, EXEC_DEFAULT_TIMEOUT_MS)
        );
        // A caller cannot disable the cap or ask for an unbounded wait.
        assert_eq!(exec_limits(Some(0), Some(0)), (1, 1));
        assert_eq!(exec_limits(Some(512), Some(1_500)), (512, 1_500));
        assert_eq!(
            exec_limits(Some(EXEC_MAX_BYTES + 1), Some(EXEC_MAX_TIMEOUT_MS + 1)),
            (EXEC_MAX_BYTES, EXEC_MAX_TIMEOUT_MS)
        );
        assert_eq!(
            exec_limits(Some(usize::MAX), Some(u64::MAX)),
            (EXEC_MAX_BYTES, EXEC_MAX_TIMEOUT_MS)
        );
        // The legacy baseline defaults and the agreed ceilings.
        assert_eq!(EXEC_DEFAULT_MAX_BYTES, 1024 * 1024);
        assert_eq!(EXEC_DEFAULT_TIMEOUT_MS, 30_000);
        assert_eq!(EXEC_MAX_BYTES, 4 * 1024 * 1024);
        assert_eq!(EXEC_MAX_TIMEOUT_MS, 300_000);
    }

    #[test]
    fn exec_output_shares_one_budget_across_stdout_and_stderr() {
        let mut output = ExecOutput::new(5);
        output.push(b"ab", false);
        output.push(b"cd", true);
        assert!(!output.truncated);
        assert_eq!(output.stdout_text(), "ab");
        assert_eq!(output.stderr_text(), "cd");
        // The budget spans both streams: this chunk only fits one byte.
        output.push(b"ef", true);
        assert!(output.truncated);
        assert_eq!(output.stdout_text(), "ab");
        assert_eq!(output.stderr_text(), "cde");
        // Further output is drained but never stored, and truncation sticks.
        output.push(b"more", false);
        assert!(output.truncated);
        assert_eq!(output.stdout_text(), "ab");
        assert_eq!(output.stderr_text(), "cde");

        // Filling the budget exactly is not truncation.
        let mut exact = ExecOutput::new(2);
        exact.push(b"ab", false);
        assert!(!exact.truncated);
        assert_eq!(exact.stdout_text(), "ab");
    }

    #[test]
    fn exec_output_decodes_utf8_lossily_across_chunk_boundaries() {
        // U+1F4A9 split across two channel reads still decodes once both chunks
        // are buffered; invalid bytes become the replacement character.
        let mut split = ExecOutput::new(4);
        split.push(&[0xF0, 0x9F], false);
        split.push(&[0x92, 0xA9], false);
        assert_eq!(split.stdout_text(), "💩");

        let mut invalid = ExecOutput::new(2);
        invalid.push(&[0xFF, b'a'], true);
        assert_eq!(invalid.stderr_text(), "\u{FFFD}a");
    }

    #[test]
    fn exec_result_serializes_camel_case_and_keeps_signal_names() {
        let result = ExecResult {
            code: Some(3),
            signal: None,
            stdout: "out".into(),
            stderr: "err".into(),
            truncated: true,
            duration_ms: 12,
        };
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            serde_json::json!({
                "code": 3,
                "signal": null,
                "stdout": "out",
                "stderr": "err",
                "truncated": true,
                "durationMs": 12,
            })
        );
        assert_eq!(signal_label(&russh::Sig::TERM), "TERM");
        assert_eq!(signal_label(&russh::Sig::Custom("USR2".into())), "USR2");
    }

    #[test]
    fn sftp_entries_serialize_camel_case_directory_flag() {
        // bridge.js maps `entry.isDir`/`entry.isSymlink` to the renderer's
        // dir/file/symlink type; snake_case would silently flatten every entry.
        let entries = vec![
            SftpEntry {
                name: "docs".into(),
                path: "/docs".into(),
                is_dir: true,
                is_symlink: false,
                len: 0,
            },
            SftpEntry {
                name: "hello.txt".into(),
                path: "/hello.txt".into(),
                is_dir: false,
                is_symlink: false,
                len: 24,
            },
            SftpEntry {
                name: "link".into(),
                path: "/link".into(),
                is_dir: false,
                is_symlink: true,
                len: 0,
            },
        ];
        assert_eq!(
            serde_json::to_value(&entries).unwrap(),
            serde_json::json!([
                { "name": "docs", "path": "/docs", "isDir": true, "isSymlink": false, "len": 0 },
                { "name": "hello.txt", "path": "/hello.txt", "isDir": false, "isSymlink": false, "len": 24 },
                { "name": "link", "path": "/link", "isDir": false, "isSymlink": true, "len": 0 },
            ])
        );
        let value = serde_json::to_value(&entries[0]).unwrap();
        assert_eq!(value["isDir"], true);
        assert!(value.get("is_dir").is_none());
        assert!(value.get("is_symlink").is_none());
    }

    fn entry(name: &str, is_dir: bool, is_symlink: bool) -> SftpEntry {
        SftpEntry {
            name: name.into(),
            path: format!("/{name}"),
            is_dir,
            is_symlink,
            len: 0,
        }
    }

    #[test]
    fn sftp_entries_sort_directories_first_then_names() {
        let mut entries = vec![
            entry("zeta.txt", false, false),
            entry("Alpha", true, false),
            entry("link", false, true),
            entry("beta.txt", false, false),
            entry("alpha", true, false),
        ];
        sort_sftp_entries(&mut entries);
        let names = entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>();
        // Directories lead; the case-insensitive name order is stabilized by a
        // case-sensitive tie-break so "Alpha" sorts before "alpha".
        assert_eq!(names, ["Alpha", "alpha", "beta.txt", "link", "zeta.txt"]);
        assert!(!entries[3].is_dir && entries[3].is_symlink);
    }

    #[test]
    fn remote_path_arguments_reject_unsafe_roots() {
        assert!(remote_path_argument("").is_err());
        assert!(remote_path_argument("   ").is_err());
        assert!(remote_path_argument("/a\0b").is_err());
        assert_eq!(remote_path_argument("/a/b").unwrap(), "/a/b");
        for unsafe_root in ["/", "///", ".", "..", "./", "~", "~/", "~//"] {
            let error = mutable_remote_path(unsafe_root).unwrap_err();
            assert!(
                error.starts_with(INVALID_INPUT_ERROR_CODE),
                "{unsafe_root} must be rejected: {error}"
            );
        }
        // Any `..` component can climb out of the tree, even when the path
        // still looks anchored or ends in a normal segment.
        for traversal in ["../x", "/a/../b", "a/..", "/a/b/../../c", ".."] {
            let error = mutable_remote_path(traversal).unwrap_err();
            assert!(
                error.starts_with(INVALID_INPUT_ERROR_CODE),
                "{traversal} must be rejected: {error}"
            );
        }
        // Dot-prefixed names are ordinary files, not traversal.
        assert_eq!(mutable_remote_path("/a/..hidden").unwrap(), "/a/..hidden");
        assert_eq!(mutable_remote_path("/a/b..c").unwrap(), "/a/b..c");
        assert_eq!(mutable_remote_path("/a/b/").unwrap(), "/a/b/");
    }

    #[test]
    fn download_file_names_are_single_portable_segments() {
        for valid in ["notes.txt", "报告 2026.md", ".hidden", "a.b.c", "COM10.txt"] {
            assert!(validate_download_file_name(valid).is_ok(), "{valid}");
        }
        for invalid in [
            "",
            ".",
            "..",
            "../escape.txt",
            "nested/file.txt",
            "nested\\file.txt",
            "line\nbreak",
        ] {
            let error = validate_download_file_name(invalid).unwrap_err();
            assert!(
                error.starts_with("validation: "),
                "{invalid:?} must be rejected: {error}"
            );
        }
        // Reserved device names, Windows-forbidden characters and trailing
        // dots/spaces only invert the meaning of a path on Windows.
        #[cfg(windows)]
        for invalid in [
            "CON",
            "con.txt",
            "LPT1.tar.gz",
            "trailing.",
            "trailing ",
            "bad:name",
            "quote\"name",
            "star*",
        ] {
            let error = validate_download_file_name(invalid).unwrap_err();
            assert!(
                error.starts_with("validation: "),
                "{invalid:?} must be rejected: {error}"
            );
        }
        #[cfg(not(windows))]
        for valid in ["CON", "trailing.", "bad:name", "quote\"name", "star*"] {
            assert!(
                validate_download_file_name(valid).is_ok(),
                "{valid:?} is valid outside Windows"
            );
        }
        assert!(validate_download_file_name(&"a".repeat(256)).is_err());
    }

    #[test]
    fn upload_progress_enforces_the_declared_and_transfer_limits() {
        assert_eq!(check_upload_progress(0, 0, 0).unwrap(), 0);
        assert_eq!(
            check_upload_progress(0, MAX_UPLOAD_CHUNK_BYTES, MAX_UPLOAD_CHUNK_BYTES as u64)
                .unwrap(),
            MAX_UPLOAD_CHUNK_BYTES as u64
        );
        assert_eq!(
            check_upload_progress(4, 4, 8).unwrap(),
            8,
            "filling the declared size exactly is valid"
        );
        let too_big = check_upload_progress(4, 5, 8).unwrap_err();
        assert!(too_big.starts_with(TOO_LARGE_ERROR_CODE));
        assert!(too_big.contains("size=9"));
        assert!(too_big.contains("maxBytes=8"));
        // Even when the declared size field is absurd, the 512 MiB cap wins.
        let capped =
            check_upload_progress(MAX_TRANSFER_BYTES - 1, MAX_UPLOAD_CHUNK_BYTES, u64::MAX)
                .unwrap_err();
        assert!(capped.contains(&format!("maxBytes={MAX_TRANSFER_BYTES}")));
        assert!(check_upload_progress(u64::MAX, 1, u64::MAX).is_err());
    }

    #[test]
    fn recursive_mkdir_creates_each_level_in_order() {
        let levels = |path: &str| recursive_dir_paths(path);
        // Each cumulative prefix is created once, parents first.
        assert_eq!(levels("/a/b/c"), ["/a", "/a/b", "/a/b/c"]);
        // Repeated and trailing separators collapse instead of yielding an
        // empty segment (which would try to create "").
        assert_eq!(levels("/a//b/"), ["/a", "/a/b"]);
        // A relative path keeps its relative spelling.
        assert_eq!(levels("a/b"), ["a", "a/b"]);
        assert_eq!(levels("/one"), ["/one"]);
        // Root-only and empty inputs have no levels; the caller still verifies
        // the directory itself exists.
        assert!(levels("/").is_empty());
        assert!(levels("").is_empty());
        assert!(levels("///").is_empty());
    }

    #[test]
    fn upload_chunks_enforce_the_encoded_and_decoded_limits() {
        let exact = vec![7u8; MAX_UPLOAD_CHUNK_BYTES];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&exact);
        assert_eq!(decode_upload_chunk(&encoded).unwrap(), exact);

        // One byte over the decoded ceiling: the base64 length still fits, so
        // the decoded-size check (not the encoded one) has to reject it.
        let oversized = vec![7u8; MAX_UPLOAD_CHUNK_BYTES + 1];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&oversized);
        assert_eq!(encoded.len(), MAX_UPLOAD_CHUNK_BASE64);
        let error = decode_upload_chunk(&encoded).unwrap_err();
        assert!(error.starts_with(TOO_LARGE_ERROR_CODE), "{error}");
        assert!(error.contains(&format!("maxBytes={MAX_UPLOAD_CHUNK_BYTES}")));

        // An over-long encoded payload is rejected before decoding.
        let too_long = "A".repeat(MAX_UPLOAD_CHUNK_BASE64 + 4);
        let error = decode_upload_chunk(&too_long).unwrap_err();
        assert!(error.starts_with(TOO_LARGE_ERROR_CODE), "{error}");
        assert!(error.contains(&format!("maxBytes={MAX_UPLOAD_CHUNK_BASE64}")));

        assert!(decode_upload_chunk("not base64!").is_err());
    }

    #[test]
    fn recursive_tree_limits_are_enforced() {
        assert!(check_tree_limits(0, 1).is_ok());
        assert!(check_tree_limits(MAX_TREE_ENTRIES, MAX_TREE_DEPTH).is_ok());
        let depth = check_tree_limits(1, MAX_TREE_DEPTH + 1).unwrap_err();
        assert_eq!(TREE_LIMIT_ERROR_CODE, "ETREELIMIT");
        assert!(depth.starts_with(TREE_LIMIT_ERROR_CODE));
        assert!(depth.contains(&format!("maxDepth={MAX_TREE_DEPTH}")));
        assert!(depth.contains("depth=65"));
        assert!(depth.contains("removed=0"));
        // A count/depth ceiling is not a byte-size failure.
        assert!(!depth.contains(TOO_LARGE_ERROR_CODE));
        assert!(!depth.contains("Bytes"));
        let entries = check_tree_limits(MAX_TREE_ENTRIES + 1, 1).unwrap_err();
        assert!(entries.starts_with(TREE_LIMIT_ERROR_CODE));
        assert!(entries.contains(&format!("maxEntries={MAX_TREE_ENTRIES}")));
        assert!(entries.contains("partial=false"));
        // A tree that outgrew the limit while it was being deleted reports how
        // much was already removed.
        let partial = tree_limit_error(MAX_TREE_ENTRIES + 1, 3, 42, true);
        assert!(partial.contains("removed=42"));
        assert!(partial.contains("partial=true"));
    }

    fn test_upload_handle(connection_id: &str, temp_path: &str) -> Arc<UploadHandle> {
        Arc::new(UploadHandle {
            connection_id: connection_id.into(),
            temp_path: temp_path.into(),
            cancelled: AtomicBool::new(false),
            session: Mutex::new(UploadSession {
                path: temp_path.trim_end_matches(DOWNLOAD_TEMP_SUFFIX).to_string(),
                size: 8,
                received: 0,
                overwrite: true,
                mode: None,
            }),
        })
    }

    /// A chunk holds only its own upload's session lock across network I/O, so
    /// a slow or dead transfer must not serialize unrelated uploads.
    #[tokio::test]
    async fn upload_registry_never_serializes_per_upload_io() {
        let state = AppState::default();
        let first = test_upload_handle("conn-a", "/a.part");
        let second = test_upload_handle("conn-b", "/b.part");
        {
            let mut uploads = state.uploads.lock().await;
            uploads.insert("up-a".into(), first.clone());
            uploads.insert("up-b".into(), second.clone());
        }
        // Simulate a chunk on the first upload holding its session lock.
        let in_flight = first.session.lock().await;
        let started = tokio::time::Instant::now();
        let other = upload_handle(&state, "conn-b", "up-b")
            .await
            .expect("the second upload must stay reachable");
        let other_guard = other.session.lock().await;
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "a slow upload serialized another: {elapsed:?}"
        );
        // The registry lock stays free while both session locks are held.
        assert_eq!(state.uploads.lock().await.len(), 2);
        drop(other_guard);
        drop(in_flight);
    }

    /// Disconnect must drain the registry and cancel every session without
    /// waiting for an in-flight chunk, which may be stuck on a dead network.
    #[tokio::test]
    async fn disconnect_drains_uploads_without_waiting_for_inflight_io() {
        let state = AppState::default();
        let first = test_upload_handle("conn-a", "/a.part");
        let second = test_upload_handle("conn-a", "/b.part");
        let other = test_upload_handle("conn-b", "/c.part");
        {
            let mut uploads = state.uploads.lock().await;
            uploads.insert("up-a".into(), first.clone());
            uploads.insert("up-b".into(), second.clone());
            uploads.insert("up-c".into(), other.clone());
        }
        // One chunk is wedged in network I/O holding its session lock.
        let in_flight = first.session.lock().await;
        let started = tokio::time::Instant::now();
        let drained = drain_upload_sessions(&state, "conn-a").await;
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(1),
            "draining waited on chunk I/O: {elapsed:?}"
        );
        assert_eq!(drained.len(), 2);
        assert!(first.cancelled.load(Ordering::Acquire));
        assert!(second.cancelled.load(Ordering::Acquire));
        // Another connection's upload is untouched and still registered.
        assert!(!other.cancelled.load(Ordering::Acquire));
        let uploads = state.uploads.lock().await;
        assert_eq!(uploads.len(), 1);
        assert!(uploads.contains_key("up-c"));
        drop(uploads);
        drop(in_flight);
        // A cancelled handle is refused by the chunk lookup path.
        assert!(upload_handle(&state, "conn-a", "up-a").await.is_err());
    }

    #[test]
    fn coded_errors_split_without_mistaking_prose_for_a_code() {
        assert_eq!(
            split_coded_error("EEXIST: /a already exists"),
            Some(("EEXIST", "/a already exists"))
        );
        assert_eq!(split_coded_error("SSH connection not found"), None);
        assert_eq!(split_coded_error("SFTP open failed: denied"), None);
        assert_eq!(split_coded_error("EEXIST: "), None);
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

    #[test]
    fn dial_host_strips_only_ipv6_brackets() {
        assert_eq!(dial_host("[::1]"), "::1");
        assert_eq!(dial_host("  [2001:db8::1]  "), "2001:db8::1");
        assert_eq!(dial_host("bastion.example.com"), "bastion.example.com");
        // Unbalanced brackets are not an IPv6 literal and stay untouched (the
        // later connection failure reports the value the user typed).
        assert_eq!(dial_host("[bastion.example.com"), "[bastion.example.com");
        assert_eq!(dial_host("bastion.example.com]"), "bastion.example.com]");
    }

    fn hop_connect(host: &str, port: u16, username: &str) -> crate::model::JumpConnect {
        crate::model::JumpConnect {
            hop: crate::model::JumpHost {
                host: host.into(),
                port,
                username: username.into(),
                auth_type: "password".into(),
                private_key_path: String::new(),
                agent: String::new(),
                has_password: true,
                has_passphrase: false,
                has_private_key: false,
            },
            password: "secret".into(),
            passphrase: String::new(),
            private_key: String::new(),
        }
    }

    /// Connect requests may bypass connection_save, so the chain rules must be
    /// enforced before any socket is opened.
    #[test]
    fn connect_validates_an_unsaved_jump_chain() {
        let four = (1..=4)
            .map(|index| hop_connect(&format!("hop{index}.example.com"), 22, "jump"))
            .collect::<Vec<_>>();
        assert!(crate::store::validate_jump_connect_chain("target.example.com", 22, &four).is_ok());

        let mut five = four.clone();
        five.push(hop_connect("hop5.example.com", 22, "jump"));
        assert!(
            crate::store::validate_jump_connect_chain("target.example.com", 22, &five)
                .unwrap_err()
                .contains("must not exceed")
        );

        assert!(crate::store::validate_jump_connect_chain(
            "Target.Example.com",
            22,
            &[hop_connect("target.example.com", 22, "jump")]
        )
        .unwrap_err()
        .contains("target"));

        assert!(crate::store::validate_jump_connect_chain(
            "target.example.com",
            22,
            &[
                hop_connect("hop.example.com", 22, "jump"),
                hop_connect("HOP.example.com", 22, "jump")
            ]
        )
        .unwrap_err()
        .contains("duplicate"));

        // Adjacent duplicates compare the credential identity: the same endpoint
        // with another login user is a distinct hop, the same login is a repeat.
        assert!(crate::store::validate_jump_connect_chain(
            "target.example.com",
            22,
            &[
                hop_connect("hop.example.com", 22, "alice"),
                hop_connect("HOP.example.com", 22, "bob")
            ]
        )
        .is_ok());
        assert!(crate::store::validate_jump_connect_chain(
            "target.example.com",
            22,
            &[
                hop_connect("hop.example.com", 22, "alice"),
                hop_connect("hop.example.com", 22, "ALICE")
            ]
        )
        .unwrap_err()
        .contains("duplicate"));

        // The target self-loop ignores the hop username.
        assert!(crate::store::validate_jump_connect_chain(
            "target.example.com",
            22,
            &[hop_connect("target.example.com", 22, "another-user")]
        )
        .unwrap_err()
        .contains("target"));

        assert!(crate::store::validate_jump_connect_chain(
            "target.example.com",
            22,
            &[hop_connect("", 22, "jump")]
        )
        .unwrap_err()
        .contains("must not be empty"));

        let mut key_hop = hop_connect("hop.example.com", 22, "jump");
        key_hop.hop.auth_type = "key".into();
        key_hop.password.clear();
        assert!(
            crate::store::validate_jump_connect_chain("target.example.com", 22, &[key_hop])
                .unwrap_err()
                .contains("private key path or key content is required")
        );
    }

    fn remote_route_for_test(forward_id: &str, port: u16) -> Arc<RemoteForwardRoute> {
        Arc::new(RemoteForwardRoute {
            forward_id: forward_id.into(),
            connection_id: "conn-remote-race".into(),
            bind_host: "127.0.0.1".into(),
            bound_port: port,
            dest_host: "127.0.0.1".into(),
            dest_port: 80,
            stats: Arc::new(ForwardStats::default()),
            abandoned: AtomicBool::new(false),
            forwarders: Arc::new(StdMutex::new(HashMap::new())),
        })
    }

    /// The fixed-port timeout policy: a known port is cancellable, so the
    /// session must survive; an ephemeral bind is not, so it still tears the
    /// transport down. The message keeps the operation name visible.
    #[test]
    fn remote_forward_timeout_keeps_fixed_port_sessions_alive() {
        assert!(!timed_out_remote_forward_disconnects(9000));
        assert!(!timed_out_remote_forward_disconnects(1));
        assert!(timed_out_remote_forward_disconnects(0));

        let message = fixed_remote_forward_timeout_message();
        assert!(message.contains("远端转发请求超时"));
        assert!(message.contains("session stays connected"));
        assert!(message.contains("5 seconds"));
    }

    /// Stop publishes `abandoned` before detaching/draining. A channel that
    /// resolved earlier must be refused at registration instead of being
    /// spliced after the forward ended.
    #[tokio::test]
    async fn abandoned_remote_route_refuses_late_forwarders() {
        let router = RemoteForwardRouter::default();
        let route = remote_route_for_test("fwd-remote-race", 9123);
        router.register(Arc::clone(&route));
        assert!(router.resolve("127.0.0.1", 9123).is_some());

        // A live forwarder registered before the stop is drained with the route.
        assert!(register_forwarder(
            &route,
            tokio::spawn(async { std::future::pending::<()>().await })
        ));
        assert_eq!(forwarder_count(&route.forwarders), 1);

        // stop(): flag first, then detach and drain.
        route.abandoned.store(true, Ordering::Release);
        assert!(router.remove("fwd-remote-race").is_some());
        stop_forwarders(&route.forwarders).await;
        assert!(router.resolve("127.0.0.1", 9123).is_none());
        assert_eq!(forwarder_count(&route.forwarders), 0);

        // The same route cannot accept a channel that lost the race: the late
        // task is aborted and never enters the registry.
        let late = tokio::spawn(async { std::future::pending::<()>().await });
        assert!(!register_forwarder(&route, late));
        assert_eq!(forwarder_count(&route.forwarders), 0);
    }
}
