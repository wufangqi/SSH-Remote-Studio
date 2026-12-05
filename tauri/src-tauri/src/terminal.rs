//! Interactive SSH terminals.
//!
//! A connection can own up to [`MAX_TERMINALS_PER_CONNECTION`] PTY-backed
//! shells. The renderer owns the xterm views and receives raw bytes through a
//! Tauri `Channel`; this module owns the SSH channel halves, the terminal
//! registry and lifecycle events.
//!
//! Registry invariants:
//! * an entry exists as `Opening` *before* the SSH channel is requested, so
//!   `terminal_close` / `close_all` / disconnect can cancel it;
//! * after the channel is established the entry is re-validated (still the same
//!   Opening, connection still the same handle) before it becomes `Ready`;
//! * every terminal end path removes its own entry and emits at most one
//!   `closed` event.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use russh::client;
use russh::{ChannelMsg, ChannelWriteHalf, Pty};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::{mpsc, Mutex};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::timeout;

use crate::commands::{signal_label, AppState, SESSION_NOT_FOUND};

/// Marker shared with api.rs so PTY/shell/transport failures surface as the
/// renderer's `terminal` error code.
pub const TERMINAL_ERROR_CODE: &str = "terminal";
/// Per-connection ceiling, mirrored by the renderer's disabled `+` button.
pub const MAX_TERMINALS_PER_CONNECTION: usize = 8;

const TERMINAL_TERM: &str = "xterm-256color";
// Queued chunks smaller than this are merged to reduce IPC crossings.
const FLUSH_BYTES: usize = 32 * 1024;
const OUTPUT_QUEUE_BLOCKS: usize = 128;
// The SSH session lock is held only for the channel open; a server that never
// answers a channel request must not stall exec/disconnect/status polling.
const CHANNEL_OPEN_TIMEOUT: Duration = Duration::from_secs(12);
// PTY/shell requests are queued onto an already-open channel.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
const TASK_STOP_TIMEOUT: Duration = Duration::from_secs(1);

static NEXT_TERMINAL_ID: AtomicU64 = AtomicU64::new(1);

/// Events pushed through the control channel. The tag is `type`; the renderer
/// switches on `started` / `exit` / `closed` / `error`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TerminalEvent {
    #[serde(rename_all = "camelCase")]
    Started { terminal_id: String },
    #[serde(rename_all = "camelCase")]
    Exit {
        terminal_id: String,
        code: Option<u32>,
        signal: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Closed {
        terminal_id: String,
        reason: String,
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        terminal_id: String,
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenResult {
    pub terminal_id: String,
    pub cols: u32,
    pub rows: u32,
    // Local shells expose their fixed backend-selected shell name so the
    // renderer can decide whether OSC7 integration is available. SSH leaves it
    // absent (the remote shell is detected through exec).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSize {
    pub cols: u32,
    pub rows: u32,
}

/// One live PTY channel. The reader task owns the read half; the write half is
/// shared by `terminal_write` / `terminal_resize` / teardown.
pub struct TerminalHandle {
    pub id: String,
    pub write: Arc<ChannelWriteHalf<client::Msg>>,
    // Serializes `terminal_write` calls so keystrokes cannot reorder inside the
    // SSH channel when two IPC invocations overlap.
    pub write_lock: Arc<Mutex<()>>,
    pub control: Channel<TerminalEvent>,
    pub task: StdMutex<Option<JoinHandle<()>>>,
    // Set before the first `closed` event, so a local close racing a reader
    // that already reported EOF never emits two terminal endings.
    pub closed_sent: Arc<AtomicBool>,
}

/// Registry entry. `Opening` exists before any SSH channel is requested, so a
/// concurrent close/disconnect can cancel a terminal that has no id in the
/// renderer yet.
pub enum TerminalEntry {
    Opening {
        connection_id: String,
        cancel: Arc<AtomicBool>,
    },
    Ready {
        connection_id: String,
        handle: Arc<TerminalHandle>,
    },
}

impl TerminalEntry {
    pub fn connection_id(&self) -> &str {
        match self {
            Self::Opening { connection_id, .. } | Self::Ready { connection_id, .. } => {
                connection_id
            }
        }
    }
}

pub(crate) fn clamp_dimension(value: u32) -> u32 {
    value.clamp(1, 1000)
}

/// Registry probe used by the IPC dispatcher to route shared terminal
/// commands (write/resize/close) to the SSH or local implementation.
pub async fn has_terminal(state: &AppState, terminal_id: &str) -> bool {
    state.terminals.lock().await.contains_key(terminal_id)
}

fn terminal_error(message: impl Into<String>) -> String {
    format!("{TERMINAL_ERROR_CODE}: {}", message.into())
}

fn not_found_error(message: impl Into<String>) -> String {
    format!("not_found: {}", message.into())
}

fn validation_error(message: impl Into<String>) -> String {
    format!("validation: {}", message.into())
}

fn send_closed(
    control: &Channel<TerminalEvent>,
    closed_sent: &AtomicBool,
    terminal_id: &str,
    reason: &str,
    message: &str,
) {
    if closed_sent.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = control.send(TerminalEvent::Closed {
        terminal_id: terminal_id.to_string(),
        reason: reason.to_string(),
        message: message.to_string(),
    });
}

fn take_task(handle: &TerminalHandle) -> Option<JoinHandle<()>> {
    handle
        .task
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
}

async fn stop_handle(handle: Arc<TerminalHandle>, reason: &str, message: &str) {
    send_closed(
        &handle.control,
        &handle.closed_sent,
        &handle.id,
        reason,
        message,
    );
    if let Some(task) = take_task(&handle) {
        task.abort();
        let _ = timeout(TASK_STOP_TIMEOUT, task).await;
    }
    let _ = timeout(STOP_TIMEOUT, handle.write.close()).await;
}

/// Close both directions of a channel this task still owns. `ChannelWriteHalf`
/// has no Drop-driven close, so a reader that reclaims its own registry entry
/// must say EOF/CHANNEL_CLOSE explicitly or the peer keeps the channel open.
async fn close_channel(write: &Arc<ChannelWriteHalf<client::Msg>>) {
    let _ = timeout(STOP_TIMEOUT, write.eof()).await;
    let _ = timeout(STOP_TIMEOUT, write.close()).await;
}

/// Remove an Opening entry if it is still the one this request owns.
async fn discard_opening(state: &AppState, terminal_id: &str, cancel: &Arc<AtomicBool>) {
    let mut entries = state.terminals.lock().await;
    let owned = matches!(
        entries.get(terminal_id),
        Some(TerminalEntry::Opening { cancel: existing, .. })
            if Arc::ptr_eq(existing, cancel)
    );
    if owned {
        entries.remove(terminal_id);
    }
}

/// Reader task: poll the channel until EOF/close/failure, forwarding data into
/// the bounded queue. On exit it reclaims its own registry entry and reports
/// `error` (rejected PTY/shell), `exit`, and exactly one `closed`.
async fn terminal_reader(
    state: Arc<AppState>,
    handle: Arc<TerminalHandle>,
    mut read_half: russh::ChannelReadHalf,
    data_tx: mpsc::Sender<Vec<u8>>,
    pump: JoinHandle<()>,
) {
    let mut code: Option<u32> = None;
    let mut signal: Option<String> = None;
    let mut rejection: Option<String> = None;
    let mut saw_eof = false;
    let mut transport_gone = false;

    loop {
        match read_half.wait().await {
            None => {
                transport_gone = true;
                break;
            }
            Some(ChannelMsg::Data { data }) => {
                if data_tx.send(data.to_vec()).await.is_err() {
                    transport_gone = true;
                    break;
                }
            }
            // A PTY has one stream; stderr is merged by the server into it, but
            // an extended-data server still has bytes the user must see.
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                if data_tx.send(data.to_vec()).await.is_err() {
                    transport_gone = true;
                    break;
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                signal = Some(signal_label(&signal_name));
            }
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) => {
                saw_eof = true;
                break;
            }
            Some(ChannelMsg::Failure) => {
                rejection = Some("The server rejected the PTY or shell request".to_string());
                break;
            }
            Some(ChannelMsg::Success) => {}
            Some(ChannelMsg::OpenFailure(failure)) => {
                rejection = Some(format!("SSH channel open failed: {failure:?}"));
                break;
            }
            // `ChannelMsg` is non_exhaustive and future variants are not part
            // of the terminal contract.
            _ => {}
        }
    }

    drop(data_tx);
    // Let the pump publish the final queued bytes before exit/closed/error.
    let _ = pump.await;

    let removed = {
        let mut entries = state.terminals.lock().await;
        let owned = matches!(
            entries.get(&handle.id),
            Some(TerminalEntry::Ready { handle: current, .. })
                if Arc::ptr_eq(current, &handle)
        );
        if owned {
            entries.remove(&handle.id);
        }
        owned
    };
    if !removed {
        // A local close/disconnect already removed the entry and reported the
        // ending (or aborted this task); never duplicate it.
        return;
    }

    if let Some(message) = rejection {
        let _ = handle.control.send(TerminalEvent::Error {
            terminal_id: handle.id.clone(),
            code: TERMINAL_ERROR_CODE.to_string(),
            message: message.clone(),
        });
        send_closed(
            &handle.control,
            &handle.closed_sent,
            &handle.id,
            "rejected",
            &message,
        );
        // The renderer's later terminal_close(terminalId) finds no registry
        // entry, so this reader must emit EOF/CHANNEL_CLOSE itself (NEW-1).
        close_channel(&handle.write).await;
        return;
    }

    if code.is_some() || signal.is_some() {
        let _ = handle.control.send(TerminalEvent::Exit {
            terminal_id: handle.id.clone(),
            code,
            signal,
        });
    }

    if saw_eof {
        send_closed(
            &handle.control,
            &handle.closed_sent,
            &handle.id,
            "remote",
            "The remote shell exited",
        );
    } else if transport_gone {
        send_closed(
            &handle.control,
            &handle.closed_sent,
            &handle.id,
            "transport",
            "The SSH transport closed",
        );
    } else {
        send_closed(
            &handle.control,
            &handle.closed_sent,
            &handle.id,
            "transport",
            "The terminal channel closed",
        );
        // Defensive: the loop only exits without EOF/transport loss when a new
        // non_exhaustive variant appeared, so close our side explicitly too.
        close_channel(&handle.write).await;
    }
}

/// Open one terminal. Every call creates a new terminal id; the renderer owns
/// tab ordering. The registry entry is inserted as Opening before any network
/// open so close/disconnect can cancel it (P1).
pub async fn terminal_open(
    state: Arc<AppState>,
    connection_id: String,
    cols: u32,
    rows: u32,
    on_data: Channel<InvokeResponseBody>,
    on_control: Channel<TerminalEvent>,
) -> Result<TerminalOpenResult, String> {
    let cols = clamp_dimension(cols);
    let rows = clamp_dimension(rows);

    let ssh = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .map(|connection| connection.ssh.clone())
            .ok_or_else(|| SESSION_NOT_FOUND.to_string())?
    };

    let terminal_id = format!("term-{}", NEXT_TERMINAL_ID.fetch_add(1, Ordering::Relaxed));
    let cancel = Arc::new(AtomicBool::new(false));

    // Limit and Opening insertion happen under one lock so two concurrent
    // opens cannot both pass the 8-terminal check.
    {
        let mut entries = state.terminals.lock().await;
        let count = entries
            .values()
            .filter(|entry| entry.connection_id() == connection_id)
            .count();
        if count >= MAX_TERMINALS_PER_CONNECTION {
            return Err(validation_error(format!(
                "each connection supports at most {MAX_TERMINALS_PER_CONNECTION} terminals"
            )));
        }
        entries.insert(
            terminal_id.clone(),
            TerminalEntry::Opening {
                connection_id: connection_id.clone(),
                cancel: Arc::clone(&cancel),
            },
        );
    }

    // P2: the SSH lock is held only for channel_open_session, and the whole
    // acquisition + request is bounded. No PTY/shell request runs under it.
    let opened = timeout(CHANNEL_OPEN_TIMEOUT, async {
        let ssh = ssh.lock().await;
        ssh.channel_open_session().await
    })
    .await;
    let channel = match opened {
        Ok(Ok(channel)) => channel,
        Ok(Err(error)) => {
            discard_opening(&state, &terminal_id, &cancel).await;
            return Err(terminal_error(format!(
                "Could not open terminal channel: {error}"
            )));
        }
        Err(_) => {
            discard_opening(&state, &terminal_id, &cancel).await;
            return Err(terminal_error(
                "Timed out opening the terminal channel (the server did not answer)",
            ));
        }
    };

    let (read_half, write_half) = channel.split();
    let write_half = Arc::new(write_half);

    // Re-validate after the network wait: the entry must still be this Opening,
    // cancellation must not have been requested and the connection must still
    // be the exact same SSH handle (P1).
    let still_owned = {
        let entries = state.terminals.lock().await;
        matches!(
            entries.get(&terminal_id),
            Some(TerminalEntry::Opening { cancel: existing, .. })
                if Arc::ptr_eq(existing, &cancel)
        )
    };
    let same_connection = {
        let connections = state.connections.lock().await;
        connections
            .get(&connection_id)
            .map(|connection| Arc::ptr_eq(&connection.ssh, &ssh))
            .unwrap_or(false)
    };
    if !still_owned || cancel.load(Ordering::Acquire) || !same_connection {
        discard_opening(&state, &terminal_id, &cancel).await;
        let _ = timeout(STOP_TIMEOUT, write_half.close()).await;
        return Err(not_found_error(
            "The terminal was closed while it was opening",
        ));
    }

    let requested = timeout(REQUEST_TIMEOUT, async {
        write_half
            .request_pty(
                true,
                TERMINAL_TERM,
                cols,
                rows,
                0,
                0,
                &[(Pty::TTY_OP_END, 0)],
            )
            .await?;
        write_half.request_shell(true).await
    })
    .await;
    match requested {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            discard_opening(&state, &terminal_id, &cancel).await;
            let _ = timeout(STOP_TIMEOUT, write_half.close()).await;
            return Err(terminal_error(format!(
                "Could not start the remote shell: {error}"
            )));
        }
        Err(_) => {
            discard_opening(&state, &terminal_id, &cancel).await;
            let _ = timeout(STOP_TIMEOUT, write_half.close()).await;
            return Err(terminal_error(
                "Timed out requesting a PTY/shell from the server",
            ));
        }
    }

    let closed_sent = Arc::new(AtomicBool::new(false));
    let (data_tx, mut data_rx) = mpsc::channel::<Vec<u8>>(OUTPUT_QUEUE_BLOCKS);
    let pump = tokio::spawn(async move {
        loop {
            let Some(first) = data_rx.recv().await else {
                break;
            };
            let mut buffer = first;
            while buffer.len() < FLUSH_BYTES {
                match data_rx.try_recv() {
                    Ok(next) => buffer.extend_from_slice(&next),
                    Err(_) => break,
                }
            }
            if on_data.send(InvokeResponseBody::Raw(buffer)).is_err() {
                break;
            }
        }
    });

    let handle = Arc::new(TerminalHandle {
        id: terminal_id.clone(),
        write: Arc::clone(&write_half),
        write_lock: Arc::new(Mutex::new(())),
        control: on_control.clone(),
        task: StdMutex::new(None),
        closed_sent: Arc::clone(&closed_sent),
    });

    let registered = {
        let mut entries = state.terminals.lock().await;
        let owned = matches!(
            entries.get(&terminal_id),
            Some(TerminalEntry::Opening { cancel: existing, .. })
                if Arc::ptr_eq(existing, &cancel) && !cancel.load(Ordering::Acquire)
        );
        if owned {
            entries.insert(
                terminal_id.clone(),
                TerminalEntry::Ready {
                    connection_id: connection_id.clone(),
                    handle: Arc::clone(&handle),
                },
            );
        }
        owned
    };
    if !registered {
        drop(data_tx);
        let _ = timeout(STOP_TIMEOUT, write_half.close()).await;
        return Err(not_found_error(
            "The terminal was closed while it was opening",
        ));
    }

    // Announce the terminal before the reader can report an immediate failure,
    // so the renderer always sees `started` first.
    let _ = on_control.send(TerminalEvent::Started {
        terminal_id: terminal_id.clone(),
    });

    let reader = tokio::spawn(terminal_reader(
        state.clone(),
        Arc::clone(&handle),
        read_half,
        data_tx,
        pump,
    ));
    if let Ok(mut slot) = handle.task.lock() {
        *slot = Some(reader);
    }

    Ok(TerminalOpenResult {
        terminal_id,
        cols,
        rows,
        shell: None,
    })
}

fn ready_handle(
    entries: &HashMap<String, TerminalEntry>,
    terminal_id: &str,
) -> Option<Arc<TerminalHandle>> {
    match entries.get(terminal_id) {
        Some(TerminalEntry::Ready { handle, .. }) => Some(Arc::clone(handle)),
        _ => None,
    }
}

pub async fn terminal_write(
    state: &AppState,
    terminal_id: String,
    data: String,
) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let handle = {
        let entries = state.terminals.lock().await;
        ready_handle(&entries, &terminal_id)
    }
    .ok_or_else(|| not_found_error("Terminal not found or still opening"))?;
    let _guard = handle.write_lock.lock().await;
    handle
        .write
        .data_bytes(data.into_bytes())
        .await
        .map_err(|error| terminal_error(format!("Could not write to the terminal: {error}")))
}

pub async fn terminal_resize(
    state: &AppState,
    terminal_id: String,
    cols: u32,
    rows: u32,
) -> Result<TerminalSize, String> {
    let cols = clamp_dimension(cols);
    let rows = clamp_dimension(rows);
    let handle = {
        let entries = state.terminals.lock().await;
        ready_handle(&entries, &terminal_id)
    }
    .ok_or_else(|| not_found_error("Terminal not found or still opening"))?;
    handle
        .write
        .window_change(cols, rows, 0, 0)
        .await
        .map_err(|error| terminal_error(format!("Could not resize the terminal: {error}")))?;
    Ok(TerminalSize { cols, rows })
}

/// Idempotent: a missing terminal id is a successful close.
pub async fn terminal_close(state: &AppState, terminal_id: String) -> Result<(), String> {
    let entry = {
        let mut entries = state.terminals.lock().await;
        entries.remove(&terminal_id)
    };
    match entry {
        Some(TerminalEntry::Opening { cancel, .. }) => {
            cancel.store(true, Ordering::Release);
        }
        Some(TerminalEntry::Ready { handle, .. }) => {
            stop_handle(handle, "local", "Terminal closed").await;
        }
        None => {}
    }
    Ok(())
}

/// Remove every terminal of one connection (disconnect / reap / delete).
/// Ready terminals are stopped concurrently; each has its own 5 s ceiling, so
/// eight wedged shells cannot serialize into a 40 s disconnect.
pub async fn close_terminals_for(state: &AppState, connection_id: &str) {
    let entries = {
        let mut entries = state.terminals.lock().await;
        let ids = entries
            .iter()
            .filter(|(_, entry)| entry.connection_id() == connection_id)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        ids.into_iter()
            .filter_map(|id| entries.remove(&id).map(|entry| (id, entry)))
            .collect::<Vec<_>>()
    };
    let mut tasks = JoinSet::new();
    for (_, entry) in entries {
        match entry {
            TerminalEntry::Opening { cancel, .. } => {
                cancel.store(true, Ordering::Release);
            }
            TerminalEntry::Ready { handle, .. } => {
                tasks.spawn(async move {
                    let _ = timeout(
                        STOP_TIMEOUT,
                        stop_handle(handle, "local", "The SSH session ended"),
                    )
                    .await;
                });
            }
        }
    }
    while tasks.join_next().await.is_some() {}
}

pub async fn terminal_close_all(state: &AppState) -> Result<usize, String> {
    let entries = {
        let mut entries = state.terminals.lock().await;
        entries.drain().collect::<Vec<_>>()
    };
    let count = entries.len();
    let mut tasks = JoinSet::new();
    for (_, entry) in entries {
        match entry {
            TerminalEntry::Opening { cancel, .. } => {
                cancel.store(true, Ordering::Release);
            }
            TerminalEntry::Ready { handle, .. } => {
                tasks.spawn(async move {
                    let _ = timeout(
                        STOP_TIMEOUT,
                        stop_handle(handle, "local", "Application is closing terminals"),
                    )
                    .await;
                });
            }
        }
    }
    while tasks.join_next().await.is_some() {}
    Ok(count)
}