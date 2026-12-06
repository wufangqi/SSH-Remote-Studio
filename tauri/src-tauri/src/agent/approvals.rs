//! File-based approval queue for `mode: "ask"` (M1b-4a).
//!
//! The policy gate in [`super::policy`] can be set to `"ask"`: instead of
//! running a write method straight away, the bridge parks the request in a
//! file the user can see and answer from either front end. The on-disk format is
//! shared with the app UI, so both sides read and write the same documents:
//!
//! ```text
//! <data dir>/agent/approvals/pending/<id>.json     one waiting request
//! <data dir>/agent/approvals/decisions/<id>.json   the answer to it
//! ```
//!
//! * A pending document is camelCase JSON: `id`, `method`, `requestId`,
//!   `hostId`, `host`, `command`, `cwd`, `dest`, `ttlSec`, `display`,
//!   `createdAt`. The command text is stored in full because a human has to
//!   read it before deciding; the file is therefore `0600` inside a `0700`
//!   directory on Unix. `display` is an optional human-readable summary (used
//!   by `agent.run` for a bounded prompt preview); older documents without it
//!   still parse.
//! * A decision document is `{ "allow": bool, "reason": null|string,
//!   "decidedBy": "ui"|"cli"|<label>, "decidedAt": <ms> }`. A reason is bounded
//!   by bytes ([`MAX_REASON_BYTES`]) and the encoded document must stay below
//!   [`MAX_DECISION_BYTES`]; [`Queue::decide`] refuses anything larger instead
//!   of writing a decision the waiter would have to skip.
//! * Both files are written through a uniquely named sibling and `rename`d into
//!   place, so a reader never observes a half-written document. A pending or
//!   decision file that cannot be parsed is ignored: an incomplete answer must
//!   not be able to authorize anything.
//! * The bridge owns the lifecycle: it creates the pending file, polls for the
//!   decision every [`POLL_INTERVAL`], and removes both files once it observed
//!   an answer, ran out of time, or the requesting client disconnected. `srs
//!   approvals` and the UI only write decisions; they never delete a pending
//!   request. On start, every leftover file is removed by [`Queue::cleanup`]
//!   because the host that was waiting for it is gone.
//! * An id is a single portable file segment (`apr-<ms>-<counter>`, ASCII
//!   letters/digits/`-`/`_` only), so a name can never traverse out of the
//!   pending/decisions directory. Every id read back is validated again.
//!
//! # What `ask` is, and what it is not
//!
//! This queue is a human-in-the-loop speed bump with an audit trail, **not** a
//! security boundary. Every writer of a decision runs as the same user as the
//! bridge: the app's Approvals panel, `srs approvals`, the agent that asked, or
//! any other program the user runs can create `decisions/<id>.json` and
//! authorize the request. A decision's `decidedBy` label is likewise
//! self-reported and unauthenticated — it says what the writer claimed, not who
//! was verified. `ask` exists so an accidental `rm -rf`, a wrong host or an
//! open-ended forward stops until a person looks at it, and so the audit trail
//! records that someone (allegedly) answered. It cannot stop a process that
//! deliberately writes a decision; real isolation has to come from OS
//! permissions or from the remote host.
//!
//! The policy's static rules still run first — a statically denied request
//! never reaches the queue at all.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::tasks::now_millis;

/// Subdirectory of the agent directory that holds approval state.
pub const APPROVALS_DIR: &str = "approvals";
pub const PENDING_DIR: &str = "pending";
pub const DECISIONS_DIR: &str = "decisions";
/// How often a waiting request looks for its decision.
pub const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Labels the two front ends write when the caller names none. A `--by <label>`
/// on the CLI replaces the CLI label with the human/agent name that decided.
pub const DECIDED_BY_UI: &str = "ui";
pub const DECIDED_BY_CLI: &str = "cli";
/// Upper bound of an id, mirroring the shared file format. A name longer than
/// this is not ours and is skipped instead of read.
const MAX_ID_LEN: usize = 128;
/// A pending document is a small JSON object; anything larger is not ours.
const MAX_PENDING_BYTES: u64 = 64 * 1024;
/// A decision is a boolean, a short reason and a label.
const MAX_DECISION_BYTES: u64 = 8 * 1024;
/// Upper bound of a denial reason, measured in **bytes**: a multi-byte reason
/// must not be able to fill the decision file, so the limit is checked against
/// the UTF-8 length and then again against the encoded document size.
pub const MAX_REASON_BYTES: usize = 4096;

/// Monotonic per-process part of an id. Combined with the millisecond stamp it
/// keeps two approvals of the same request in the same millisecond apart.
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
/// Unique temporary file suffix, so concurrent writers never share one.
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

/// One waiting request, exactly as the shared file format defines it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub id: String,
    pub method: String,
    /// Bridge request id (`srs-12`), so the audit trail can be correlated.
    #[serde(default)]
    pub request_id: String,
    #[serde(default)]
    pub host_id: String,
    /// Host text for a human: the saved host name.
    #[serde(default)]
    pub host: String,
    /// Full command text, kept for the person deciding.
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub dest: Option<String>,
    #[serde(default)]
    pub ttl_sec: Option<u64>,
    /// Human-readable admission text a method wants the decider to see. Today
    /// `agent.run` uses it for the agent/host/cwd/model and a bounded prompt
    /// preview: the command template names the prompt *file*, so the prompt
    /// itself would otherwise be invisible in the queue. Absent (`null`) for
    /// the other methods.
    #[serde(default)]
    pub display: Option<String>,
    /// Unix milliseconds (UTC).
    pub created_at: u64,
}

/// The fields the bridge fills in when it parks a request.
#[derive(Debug, Clone, Default)]
pub struct PendingDraft {
    pub method: String,
    pub request_id: String,
    pub host_id: String,
    pub host: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub dest: Option<String>,
    pub ttl_sec: Option<u64>,
    pub display: Option<String>,
}

/// A decision as read back. Only `allow` is mandatory: an answer without it is
/// incomplete and is ignored by [`Queue::wait`].
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub allow: bool,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub decided_by: Option<String>,
    #[serde(default)]
    pub decided_at: u64,
}

/// A decision as written by [`Queue::decide`]. Field order and names are the
/// shared format; `reason` stays `null` when nothing was said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct DecisionFile<'a> {
    allow: bool,
    reason: Option<&'a str>,
    decided_by: &'a str,
    decided_at: u64,
}

/// How waiting for a decision ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Allowed(Decision),
    Denied(Decision),
    Timeout,
}

/// One request a previous host left behind, as [`Queue::cleanup`] saw it.
///
/// `pending` and `decision` are the parsed documents; a file that existed but
/// could not be parsed is only counted in [`CleanupReport`]. A decision is kept
/// so the audit line can say allow/deny and who claims to have answered, even
/// though nobody is waiting for it any more.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbandonedApproval {
    pub id: String,
    pub pending: Option<PendingApproval>,
    pub decision: Option<Decision>,
}

/// What [`Queue::cleanup`] removed, for the startup log/audit line.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CleanupReport {
    /// Leftover requests (with or without a decision) that could be named.
    pub abandoned: Vec<AbandonedApproval>,
    /// Leftover pending files that could not be parsed (count only).
    pub unreadable_pending: usize,
    /// Leftover decision files that were removed, parsed or not.
    pub decisions: usize,
    /// Files that could not be removed (logged, never fatal).
    pub failed: usize,
}

impl CleanupReport {
    pub fn removed_any(&self) -> bool {
        !self.abandoned.is_empty()
            || self.unreadable_pending > 0
            || self.decisions > 0
            || self.failed > 0
    }
}

/// An id is a single portable file segment: `apr-` followed by ASCII letters,
/// digits, `-` or `_`. That excludes `/`, `\`, `.` and therefore `..`, so an id
/// can never name a file outside the pending/decisions directory.
pub fn is_safe_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return false;
    }
    let Some(rest) = id.strip_prefix("apr-") else {
        return false;
    };
    !rest.is_empty()
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// The approval queue of one data directory.
#[derive(Debug, Clone)]
pub struct Queue {
    data_dir: PathBuf,
}

impl Queue {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn root(&self) -> PathBuf {
        self.data_dir.join(super::AGENT_DIR).join(APPROVALS_DIR)
    }

    pub fn pending_dir(&self) -> PathBuf {
        self.root().join(PENDING_DIR)
    }

    pub fn decisions_dir(&self) -> PathBuf {
        self.root().join(DECISIONS_DIR)
    }

    pub fn pending_path(&self, id: &str) -> PathBuf {
        self.pending_dir().join(format!("{id}.json"))
    }

    pub fn decision_path(&self, id: &str) -> PathBuf {
        self.decisions_dir().join(format!("{id}.json"))
    }

    /// Park one request and return the document that is now on disk.
    ///
    /// The id is unique per process and millisecond and is re-checked against
    /// the two directories, so an approval can never overwrite another one. The
    /// pending file is published atomically and is only readable by the user.
    pub fn create(&self, draft: PendingDraft) -> Result<PendingApproval, String> {
        self.ensure_dirs()?;
        for _ in 0..64 {
            let id = next_id();
            if !is_safe_id(&id) {
                // Only possible if the clock is wildly wrong; refuse loudly
                // rather than write a file the reader would skip.
                return Err(format!("generated an unsafe approval id `{id}`"));
            }
            if self.pending_path(&id).exists() || self.decision_path(&id).exists() {
                continue;
            }
            let pending = PendingApproval {
                id: id.clone(),
                method: draft.method.clone(),
                request_id: draft.request_id.clone(),
                host_id: draft.host_id.clone(),
                host: draft.host.clone(),
                command: draft.command.clone(),
                cwd: draft.cwd.clone(),
                dest: draft.dest.clone(),
                ttl_sec: draft.ttl_sec,
                display: draft.display.clone(),
                created_at: now_millis(),
            };
            let json = serde_json::to_vec(&pending)
                .map_err(|error| format!("could not encode the approval request: {error}"))?;
            // The shared format caps a pending document so neither front end
            // has to read an unbounded file. A command whose escaping pushes it
            // past the cap is refused here instead of being parked as a request
            // the UI would silently skip (and then time out).
            if json.len() as u64 > MAX_PENDING_BYTES {
                return Err(format!(
                    "the {} request is too large to record for approval ({} bytes, the queue accepts {MAX_PENDING_BYTES}); shorten the command",
                    draft.method,
                    json.len()
                ));
            }
            match self.write_atomic(&self.pending_path(&id), &id, &json) {
                Ok(()) => return Ok(pending),
                // Another process claimed this id in the window between the
                // existence check and the rename: try the next one.
                Err(_) if self.pending_path(&id).exists() => continue,
                // Anything else (a full disk, a revoked permission) will not
                // get better on a retry.
                Err(error) => return Err(error),
            }
        }
        Err("could not choose a free approval id".to_string())
    }

    /// Every complete pending request, oldest first. A missing directory means
    /// nothing is waiting; malformed, oversized, mismatched or unsafely named
    /// entries are skipped so one bad file cannot hide the rest.
    pub fn list(&self) -> Result<Vec<PendingApproval>, String> {
        let directory = self.pending_dir();
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(format!(
                    "could not read the approval queue {}: {error}",
                    directory.display()
                ))
            }
        };
        let mut items = Vec::new();
        for entry in entries {
            let Ok(entry) = entry else { continue };
            let Some(stem) = pending_stem(&entry.file_name()) else {
                continue;
            };
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_file() {
                continue;
            }
            let Some(item) = read_pending(&entry.path(), &stem) else {
                continue;
            };
            items.push(item);
        }
        items.sort_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(items)
    }

    /// The pending request with this id, if it is still waiting.
    pub fn read_pending(&self, id: &str) -> Option<PendingApproval> {
        let id = id.trim();
        if !is_safe_id(id) {
            return None;
        }
        read_pending(&self.pending_path(id), id)
    }

    /// Answer a waiting request. The pending file is only checked, never
    /// removed: the bridge deletes it once it observed this decision.
    ///
    /// Writing the same decision twice is allowed (a repeated `approve` is not
    /// an error while the bridge still has the request); answering a request
    /// that is no longer pending is refused.
    ///
    /// The reason is bounded in **bytes**, and the encoded decision must still
    /// fit the shared file format. A reason that is too long, or that JSON
    /// escaping would push past [`MAX_DECISION_BYTES`], is refused with an
    /// error and nothing is written — a decision the waiter would skip is worse
    /// than a refusal the writer can see.
    pub fn decide(
        &self,
        id: &str,
        allow: bool,
        reason: Option<&str>,
        decided_by: &str,
    ) -> Result<Decision, String> {
        let id = id.trim();
        if !is_safe_id(id) {
            return Err(format!(
                "invalid approval id `{id}`: expected the apr-… file name of a pending request"
            ));
        }
        if !self.pending_path(id).is_file() {
            return Err(format!("approval {id} is no longer pending"));
        }
        let reason = reason
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if let Some(text) = reason.as_deref() {
            if text.len() > MAX_REASON_BYTES {
                return Err(format!(
                    "the approval reason is {} bytes, which is more than the {MAX_REASON_BYTES}-byte limit; shorten it (nothing was written)",
                    text.len()
                ));
            }
        }
        let decided_by = sane_label(decided_by).unwrap_or_else(|| DECIDED_BY_CLI.to_string());
        let decided_at = now_millis();
        let json = {
            let decision = DecisionFile {
                allow,
                reason: reason.as_deref(),
                decided_by: &decided_by,
                decided_at,
            };
            serde_json::to_vec(&decision)
                .map_err(|error| format!("could not encode the approval decision: {error}"))?
        };
        // The byte cap alone is not enough: JSON escaping can multiply a reason
        // of control characters sixfold. The file format caps a decision at
        // `MAX_DECISION_BYTES`, and a document the reader would skip must never
        // be published.
        if json.len() as u64 >= MAX_DECISION_BYTES {
            return Err(format!(
                "the approval decision would be {} bytes, which does not fit the {MAX_DECISION_BYTES}-byte decision file; shorten the reason (nothing was written)",
                json.len()
            ));
        }
        self.write_atomic(&self.decision_path(id), id, &json)?;
        Ok(Decision {
            allow,
            reason,
            decided_by: Some(decided_by),
            decided_at,
        })
    }

    /// Poll for the decision of `id` for at most `timeout`.
    ///
    /// A decision file that exists but cannot be parsed is ignored: a half
    /// written or hand-edited document must never authorize a command, and the
    /// next poll sees the completed rename.
    ///
    /// The deadline is tracked as elapsed time instead of an instant + duration:
    /// the caller's timeout comes from a policy value, and elapsed-time
    /// accounting cannot overflow an instant no matter what it names.
    pub async fn wait(&self, id: &str, timeout: Duration) -> Outcome {
        let started = tokio::time::Instant::now();
        loop {
            if let Some(decision) = self.read_decision(id) {
                return if decision.allow {
                    Outcome::Allowed(decision)
                } else {
                    Outcome::Denied(decision)
                };
            }
            if started.elapsed() >= timeout {
                return Outcome::Timeout;
            }
            tokio::time::sleep(POLL_INTERVAL.min(timeout)).await;
        }
    }

    /// The complete decision for `id`, if one was written.
    pub fn read_decision(&self, id: &str) -> Option<Decision> {
        let id = id.trim();
        if !is_safe_id(id) {
            return None;
        }
        let bytes = read_limited(&self.decision_path(id), MAX_DECISION_BYTES).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    /// Remove the pending request and its decision. Missing files are success.
    pub fn remove(&self, id: &str) {
        if !is_safe_id(id) {
            return;
        }
        let _ = fs::remove_file(self.pending_path(id));
        let _ = fs::remove_file(self.decision_path(id));
    }

    /// Remove **every** pending request and decision left behind.
    ///
    /// This runs once, when a host starts serving the data directory after the
    /// instance lock is held. At that point no bridge can be waiting for an
    /// entry — its connection and its poll loop died with the previous process
    /// — so nothing here is "still in time" and even a request that is younger
    /// than the approval timeout is abandoned: keeping it would put a request
    /// in the UI that no live waiter can execute.
    ///
    /// A decision that was already written is returned with the request, so the
    /// audit trail can record allow/deny and the self-reported `decidedBy` of
    /// whoever answered; it is still not executed, because the client that
    /// asked is gone.
    ///
    /// Failures are counted, never returned: a leftover file that cannot be
    /// removed must not keep the bridge from starting.
    pub fn cleanup(&self) -> CleanupReport {
        let mut report = CleanupReport::default();
        let mut pending_ids = BTreeSet::new();
        let mut pending_docs: BTreeMap<String, PendingApproval> = BTreeMap::new();
        let mut decision_ids = BTreeSet::new();
        let mut decision_docs: BTreeMap<String, Decision> = BTreeMap::new();

        if let Ok(entries) = fs::read_dir(self.pending_dir()) {
            for entry in entries.flatten() {
                let Some(stem) = pending_stem(&entry.file_name()) else {
                    continue;
                };
                if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                    continue;
                }
                pending_ids.insert(stem.clone());
                if let Some(item) = read_pending(&entry.path(), &stem) {
                    pending_docs.insert(stem, item);
                }
            }
        }

        if let Ok(entries) = fs::read_dir(self.decisions_dir()) {
            for entry in entries.flatten() {
                let Some(stem) = pending_stem(&entry.file_name()) else {
                    continue;
                };
                if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                    continue;
                }
                decision_ids.insert(stem.clone());
                let decision = read_limited(&entry.path(), MAX_DECISION_BYTES)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Decision>(&bytes).ok());
                if let Some(decision) = decision {
                    decision_docs.insert(stem, decision);
                }
            }
        }

        let mut ids = pending_ids.clone();
        ids.extend(decision_ids.iter().cloned());
        for id in ids {
            let had_pending = pending_ids.contains(&id);
            let pending = pending_docs.remove(&id);
            let decision = decision_docs.remove(&id);
            if had_pending && pending.is_none() {
                report.unreadable_pending += 1;
            }
            let mut failed = false;
            if had_pending {
                match fs::remove_file(self.pending_path(&id)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        failed = true;
                        eprintln!(
                            "srs agent: could not remove the abandoned approval {}: {error}",
                            self.pending_path(&id).display()
                        );
                    }
                }
            }
            if decision_ids.contains(&id) {
                match fs::remove_file(self.decision_path(&id)) {
                    Ok(()) => report.decisions += 1,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        failed = true;
                        eprintln!(
                            "srs agent: could not remove the leftover approval decision {}: {error}",
                            self.decision_path(&id).display()
                        );
                    }
                }
            }
            if failed {
                report.failed += 1;
            }
            if pending.is_some() || decision.is_some() {
                report.abandoned.push(AbandonedApproval {
                    id,
                    pending,
                    decision,
                });
            }
        }
        report
    }

    /// Create the two directories (and the intermediate `agent/` one) private to
    /// the user. A pending request names a host and its command text, so the
    /// directory must not be world-readable on Unix.
    fn ensure_dirs(&self) -> Result<(), String> {
        for directory in [self.pending_dir(), self.decisions_dir()] {
            fs::create_dir_all(&directory).map_err(|error| {
                format!(
                    "could not create the approval directory {}: {error}",
                    directory.display()
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;

                // Best effort: a pre-existing mode is not worth failing the
                // request over, and the file itself is written 0600.
                let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
            }
        }
        Ok(())
    }

    /// Write `final_path` through a uniquely named sibling and rename it into
    /// place. The temporary file is removed on every failure path.
    fn write_atomic(&self, final_path: &Path, id: &str, json: &[u8]) -> Result<(), String> {
        let directory = final_path.parent().ok_or_else(|| {
            format!(
                "the approval file {} has no directory",
                final_path.display()
            )
        })?;
        fs::create_dir_all(directory).map_err(|error| {
            format!(
                "could not create the approval directory {}: {error}",
                directory.display()
            )
        })?;
        let counter = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let temp = directory.join(format!(
            ".{id}.json.{}-{}-{}.tmp",
            std::process::id(),
            now_millis(),
            counter
        ));
        let result = (|| -> Result<(), String> {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;

                // `create` honours the umask; a command text must not inherit a
                // more permissive mode.
                options.mode(0o600);
            }
            let mut file = options.open(&temp).map_err(|error| {
                format!(
                    "could not write the approval file {}: {error}",
                    temp.display()
                )
            })?;
            file.write_all(json)
                .and_then(|_| file.sync_all())
                .map_err(|error| {
                    format!(
                        "could not write the approval file {}: {error}",
                        temp.display()
                    )
                })?;
            drop(file);
            // `rename` replaces an existing destination atomically on the
            // platforms we ship; never delete it first (that reopens a window
            // with no file at all).
            fs::rename(&temp, final_path).map_err(|error| {
                format!(
                    "could not publish the approval file {}: {error}",
                    final_path.display()
                )
            })
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }
}

/// `apr-<unix ms>-<counter>`, the shared id shape.
fn next_id() -> String {
    format!(
        "apr-{}-{}",
        now_millis(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    )
}

/// The id a pending/decision file name encodes, when it is safe to use.
fn pending_stem(name: &std::ffi::OsStr) -> Option<String> {
    let name = name.to_str()?;
    let stem = name.strip_suffix(".json")?;
    if !is_safe_id(stem) {
        return None;
    }
    Some(stem.to_string())
}

fn read_pending(path: &Path, id: &str) -> Option<PendingApproval> {
    let bytes = read_limited(path, MAX_PENDING_BYTES).ok()?;
    let mut item: PendingApproval = serde_json::from_slice(&bytes).ok()?;
    // The file name is authoritative: a decision is written under the same id,
    // so a document that names another request can never resolve this one.
    if item.id != id || item.method.trim().is_empty() {
        return None;
    }
    item.id = id.to_string();
    Some(item)
}

/// Read a file without ever buffering more than `limit` bytes.
fn read_limited(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;

    let metadata = fs::metadata(path)?;
    if metadata.len() > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the file is larger than the approval format allows",
        ));
    }
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    // `take` consumes the handle, so the bounded read cannot grow past the
    // format's ceiling even for a file whose size changed after `metadata`.
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the file is larger than the approval format allows",
        ));
    }
    Ok(bytes)
}

/// A `--by` label is shown in the audit trail and the UI, so control characters
/// are replaced and the length is capped. An empty or unusable label falls back
/// to the writer's default instead of producing an empty `decidedBy`.
fn sane_label(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(64)
        .collect();
    if cleaned.trim().is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Resolve the data directory for file-only commands (`srs approvals …`), which
/// must work whether or not a bridge is running.
///
/// Order: `SRS_DATA_DIR`, then the parent of the agent directory named by
/// `SRS_AGENT_ENDPOINT` (a descriptor file or the data directory itself), then
/// the platform default the app resolves. An `IP:port` endpoint carries no data
/// directory, so it is refused with the variable to set instead of guessing.
pub fn resolve_data_dir() -> Result<PathBuf, String> {
    if let Some(dir) = env_value("SRS_DATA_DIR") {
        return absolute(&PathBuf::from(dir));
    }
    if let Some(raw) = env_value("SRS_AGENT_ENDPOINT") {
        let path = PathBuf::from(&raw);
        if path.is_dir() {
            return absolute(&path);
        }
        if path.is_file() {
            // `<data dir>/agent/endpoint.json` → its grandparent is the data
            // directory. A descriptor in an unexpected place is still resolved
            // relative to `agent/` above it, which is the only layout the app
            // publishes.
            let agent_dir = path.parent().ok_or_else(|| {
                format!(
                    "SRS_AGENT_ENDPOINT `{raw}` has no parent directory to locate the data directory"
                )
            })?;
            let data_dir = agent_dir.parent().ok_or_else(|| {
                format!(
                    "SRS_AGENT_ENDPOINT `{raw}` is not <data dir>/agent/endpoint.json; set SRS_DATA_DIR to the data directory instead"
                )
            })?;
            return absolute(data_dir);
        }
        return Err(format!(
            "SRS_AGENT_ENDPOINT `{raw}` names no directory on disk (an IP:port endpoint has no approvals); set SRS_DATA_DIR to the data directory whose approvals you want to read"
        ));
    }
    super::daemon::resolve_data_dir(None)
}

fn absolute(path: &Path) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(path.to_path_buf());
    }
    std::path::absolute(path)
        .map_err(|error| format!("could not resolve {}: {error}", path.display()))
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-approvals-queue-{label}-{}-{}",
            std::process::id(),
            now_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("test dir");
        dir
    }

    fn draft(method: &str) -> PendingDraft {
        PendingDraft {
            method: method.into(),
            request_id: "srs-12".into(),
            host_id: "conn-prod".into(),
            host: "Prod".into(),
            command: Some("rm -rf /tmp/x".into()),
            cwd: Some("/srv/app".into()),
            dest: None,
            ttl_sec: None,
            display: None,
        }
    }

    #[test]
    fn ids_are_safe_file_segments() {
        assert!(is_safe_id("apr-1790000000000-1"));
        assert!(is_safe_id("apr-A_b-2"));
        for id in [
            "",
            "apr-",
            "pr-1",
            "APR-1",
            "apr-1/2",
            r"apr-1\2",
            "apr-..",
            "..",
            "apr-1.json",
            "apr-1 2",
        ] {
            assert!(!is_safe_id(id), "{id} must be rejected");
        }
        assert!(!is_safe_id(&format!("apr-{}", "a".repeat(MAX_ID_LEN))));
    }

    #[test]
    fn a_pending_file_is_camel_case_and_private() {
        let dir = test_dir("create");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("ssh.exec")).expect("create");
        assert!(is_safe_id(&pending.id), "{}", pending.id);
        assert_eq!(pending.host_id, "conn-prod");
        let path = queue.pending_path(&pending.id);
        assert!(path.is_file());

        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("pending file")).expect("json");
        for key in [
            "id",
            "method",
            "requestId",
            "hostId",
            "host",
            "command",
            "cwd",
            "dest",
            "ttlSec",
            "display",
            "createdAt",
        ] {
            assert!(value.get(key).is_some(), "{key} is missing: {value}");
        }
        assert_eq!(value["method"], "ssh.exec");
        assert_eq!(value["command"], "rm -rf /tmp/x");
        assert!(value["dest"].is_null());
        assert!(value["display"].is_null());
        assert!(value["createdAt"].as_u64().unwrap_or(0) > 0);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let mode = fs::metadata(&path).expect("metadata").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "a pending request must be private");
            let dir_mode = fs::metadata(queue.pending_dir())
                .expect("dir metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pending_request_can_carry_a_display_text() {
        // M1b-5a: `agent.run` keeps the prompt *file* in `command`, so the
        // decider needs the separate, bounded `display` to see the prompt.
        let dir = test_dir("display");
        let queue = Queue::new(&dir);
        let mut draft = draft("agent.run");
        draft.command = Some("SRS_AGENT_PROMPT_FILE='/home/u/.srs-agent/p.md' deploy".into());
        draft.display = Some(
            "Remote agent `codex` on Prod\ncwd: /srv/app\nprompt (9 bytes):\nfix it now".into(),
        );
        let pending = queue.create(draft).expect("create");
        let value: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(queue.pending_path(&pending.id)).expect("pending file"),
        )
        .expect("json");
        assert_eq!(
            value["display"],
            "Remote agent `codex` on Prod\ncwd: /srv/app\nprompt (9 bytes):\nfix it now"
        );
        assert!(value["command"]
            .as_str()
            .unwrap_or_default()
            .contains("SRS_AGENT_PROMPT_FILE"));
        assert_eq!(
            queue.list().expect("list")[0].display.as_deref(),
            value["display"].as_str()
        );

        // A document written before `display` existed still parses.
        let old: PendingApproval =
            serde_json::from_str(r#"{"id":"apr-1-1","method":"ssh.exec","createdAt":1}"#)
                .expect("older documents must still parse");
        assert_eq!(old.display, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_requests_get_different_ids() {
        let dir = test_dir("unique");
        let queue = Queue::new(&dir);
        let first = queue.create(draft("ssh.exec")).expect("first");
        let second = queue.create(draft("ssh.exec")).expect("second");
        assert_ne!(first.id, second.id);
        assert_eq!(queue.list().expect("list").len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn listing_skips_incomplete_and_unsafe_files() {
        let dir = test_dir("list");
        let queue = Queue::new(&dir);
        let kept = queue.create(draft("ssh.exec")).expect("create");
        let directory = queue.pending_dir();
        fs::write(directory.join("apr-1-1.json"), "{not json").expect("malformed");
        fs::write(
            directory.join("apr-2-1.json"),
            serde_json::json!({"id": "apr-other", "method": "ssh.exec", "createdAt": 1}).to_string(),
        )
        .expect("mismatched id");
        fs::write(directory.join("notes.txt"), "ignored").expect("non-json");

        let items = queue.list().expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, kept.id);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_decision_round_trips_and_keeps_the_pending_file() {
        let dir = test_dir("decide");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("task.run")).expect("create");

        let decision = queue
            .decide(&pending.id, true, None, DECIDED_BY_CLI)
            .expect("allow");
        assert!(decision.allow);
        assert_eq!(decision.decided_by.as_deref(), Some("cli"));
        let value: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(queue.decision_path(&pending.id)).expect("decision file"),
        )
        .expect("json");
        assert_eq!(value["allow"], true);
        assert!(value["reason"].is_null());
        assert_eq!(value["decidedBy"], "cli");
        assert!(value["decidedAt"].as_u64().unwrap_or(0) > 0);
        assert!(
            queue.pending_path(&pending.id).is_file(),
            "the CLI must leave the pending file to the bridge"
        );
        assert!(queue
            .decisions_dir()
            .read_dir()
            .expect("decisions")
            .all(|entry| entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .ends_with(".json")));

        // A changed mind overwrites the same decision file.
        let denied = queue
            .decide(&pending.id, false, Some("  not now  "), "alice")
            .expect("deny");
        assert!(!denied.allow);
        assert_eq!(denied.reason.as_deref(), Some("not now"));
        assert_eq!(denied.decided_by.as_deref(), Some("alice"));
        let read = queue.read_decision(&pending.id).expect("decision reads back");
        assert!(!read.allow);
        assert_eq!(read.reason.as_deref(), Some("not now"));

        queue.remove(&pending.id);
        assert!(!queue.pending_path(&pending.id).exists());
        assert!(!queue.decision_path(&pending.id).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deciding_requires_a_safe_id_and_a_pending_request() {
        let dir = test_dir("decide-reject");
        let queue = Queue::new(&dir);
        for id in ["", "../escape", "apr-1/2", "apr-..", "nope"] {
            let error = queue
                .decide(id, true, None, DECIDED_BY_CLI)
                .expect_err("must reject");
            assert!(error.contains("invalid approval id"), "{id}: {error}");
        }
        let error = queue
            .decide("apr-1-1", true, None, DECIDED_BY_CLI)
            .expect_err("must be missing");
        assert!(error.contains("no longer pending"), "{error}");
        assert!(
            !queue.decisions_dir().exists(),
            "a rejected decision must not create the decisions directory"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn waiting_ignores_an_incomplete_decision_and_times_out() {
        let dir = test_dir("wait-malformed");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("ssh.exec")).expect("create");
        fs::create_dir_all(queue.decisions_dir()).expect("decisions dir");
        fs::write(queue.decision_path(&pending.id), r#"{"allow": tr"#).expect("partial json");

        let outcome = queue
            .wait(&pending.id, Duration::from_millis(300))
            .await;
        assert_eq!(outcome, Outcome::Timeout);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn waiting_sees_a_decision_written_by_another_writer() {
        let dir = test_dir("wait-decision");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("net.open")).expect("create");
        let writer_dir = dir.clone();
        let writer_id = pending.id.clone();
        // The bridge polls a file another process writes: emulate the writer on
        // a second task and let the poll observe it.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            Queue::new(&writer_dir)
                .decide(&writer_id, true, None, DECIDED_BY_UI)
                .expect("ui decision");
        });
        match queue.wait(&pending.id, Duration::from_secs(5)).await {
            Outcome::Allowed(decision) => {
                assert_eq!(decision.decided_by.as_deref(), Some("ui"));
            }
            other => panic!("expected an allow, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_deny_is_reported_as_denied() {
        let dir = test_dir("wait-deny");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("task.run")).expect("create");
        queue
            .decide(&pending.id, false, Some("wrong host"), "cli")
            .expect("deny");
        match queue.wait(&pending.id, Duration::from_secs(1)).await {
            Outcome::Denied(decision) => {
                assert_eq!(decision.reason.as_deref(), Some("wrong host"));
            }
            other => panic!("expected a denial, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_abandons_every_leftover_and_reports_the_answer() {
        let dir = test_dir("cleanup");
        let queue = Queue::new(&dir);
        let answered = queue.create(draft("ssh.exec")).expect("answered");
        let waiting = queue.create(draft("task.run")).expect("waiting");
        queue
            .decide(&answered.id, false, Some("wrong host"), "alice")
            .expect("deny");
        // A file a crashed host left behind that cannot be parsed is removed too.
        fs::write(queue.pending_dir().join("apr-1-1.json"), "{broken").expect("broken pending");
        // A decision whose pending file is already gone is still a leftover.
        fs::create_dir_all(queue.decisions_dir()).expect("decisions dir");
        fs::write(
            queue.decision_path("apr-1790000000000-9"),
            serde_json::json!({
                "allow": true,
                "reason": null,
                "decidedBy": "cli",
                "decidedAt": now_millis(),
            })
            .to_string(),
        )
        .expect("orphan decision");

        let report = queue.cleanup();
        assert_eq!(report.abandoned.len(), 3, "{report:?}");
        assert_eq!(report.unreadable_pending, 1);
        assert_eq!(report.decisions, 2);
        assert_eq!(report.failed, 0);
        assert!(report.removed_any());
        let orphan_id = "apr-1790000000000-9".to_string();
        for id in [&answered.id, &waiting.id, &orphan_id] {
            assert!(!queue.pending_path(id).exists(), "{id} pending must go");
            assert!(!queue.decision_path(id).exists(), "{id} decision must go");
        }
        assert!(
            !queue.pending_dir().join("apr-1-1.json").exists(),
            "an unreadable pending file is abandoned too"
        );
        assert!(queue.list().expect("list").is_empty());

        // The answer is reported with the request so the startup audit line can
        // name allow/deny and the self-reported writer.
        let item = report
            .abandoned
            .iter()
            .find(|item| item.id == answered.id)
            .expect("the answered request must be reported");
        assert_eq!(
            item.pending.as_ref().and_then(|pending| pending.command.as_deref()),
            Some("rm -rf /tmp/x")
        );
        let decision = item.decision.as_ref().expect("its decision must be read");
        assert!(!decision.allow);
        assert_eq!(decision.reason.as_deref(), Some("wrong host"));
        assert_eq!(decision.decided_by.as_deref(), Some("alice"));

        let item = report
            .abandoned
            .iter()
            .find(|item| item.id == waiting.id)
            .expect("the unanswered request must be reported");
        assert!(item.decision.is_none(), "nothing was decided about it");

        let orphan = report
            .abandoned
            .iter()
            .find(|item| item.id == "apr-1790000000000-9")
            .expect("the orphan decision must be reported");
        assert!(orphan.pending.is_none());
        assert_eq!(
            orphan.decision.as_ref().map(|decision| decision.allow),
            Some(true)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_decision_reason_is_bounded_in_bytes() {
        let dir = test_dir("reason-bytes");
        let queue = Queue::new(&dir);
        let pending = queue.create(draft("ssh.exec")).expect("create");

        // Multi-byte reasons are measured in bytes, not characters: 1366
        // Chinese characters are 4098 bytes and must be refused even though
        // `chars().count()` is far below the limit.
        let chinese = "拒".repeat(MAX_REASON_BYTES / 3 + 1);
        assert!(chinese.len() > MAX_REASON_BYTES);
        let error = queue
            .decide(&pending.id, false, Some(&chinese), DECIDED_BY_CLI)
            .expect_err("an oversized reason must be refused");
        assert!(error.contains("bytes"), "{error}");
        assert!(error.contains(&MAX_REASON_BYTES.to_string()), "{error}");
        assert!(
            !queue.decision_path(&pending.id).exists(),
            "a refused reason must not write a decision"
        );
        assert!(
            queue
                .decide(&pending.id, false, Some("   "), DECIDED_BY_CLI)
                .is_ok(),
            "the pending request must still be answerable"
        );

        // Exactly the cap is accepted, and the document stays inside the
        // shared decision-file ceiling.
        let at_cap = "x".repeat(MAX_REASON_BYTES);
        let decision = queue
            .decide(&pending.id, false, Some(&at_cap), DECIDED_BY_CLI)
            .expect("the byte cap itself must be accepted");
        assert_eq!(decision.reason.as_deref().map(str::len), Some(MAX_REASON_BYTES));
        let bytes = fs::read(queue.decision_path(&pending.id)).expect("decision file");
        assert!(
            (bytes.len() as u64) < MAX_DECISION_BYTES,
            "the encoded decision must stay under {MAX_DECISION_BYTES} bytes, got {}",
            bytes.len()
        );

        // 4096 bytes of control characters fit the byte cap but escape to six
        // bytes each in JSON, so the encoded size is checked as well.
        let controls = "\u{1}".repeat(MAX_REASON_BYTES);
        let error = queue
            .decide(&pending.id, false, Some(&controls), DECIDED_BY_CLI)
            .expect_err("a reason whose encoding overflows the file must be refused");
        assert!(error.contains("decision file"), "{error}");
        let unchanged = fs::read(queue.decision_path(&pending.id)).expect("decision file");
        assert_eq!(
            unchanged, bytes,
            "the refused decision must leave the previous one in place"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_oversized_request_is_refused_instead_of_parked() {
        // The shared format caps a pending document; a request the UI would
        // silently skip must fail here, not wait out its timeout.
        let dir = test_dir("oversized-create");
        let queue = Queue::new(&dir);
        let mut huge = draft("ssh.exec");
        huge.command = Some("q".repeat(MAX_PENDING_BYTES as usize));
        let error = queue
            .create(huge)
            .expect_err("a request past the queue cap must be refused");
        assert!(error.contains("too large"), "{error}");
        assert!(queue.list().expect("list").is_empty());
        let _ = fs::remove_dir_all(&dir);
    }


    #[test]
    fn labels_are_sanitised_and_never_empty() {
        assert_eq!(sane_label("alice"), Some("alice".into()));
        assert_eq!(sane_label("  alice  "), Some("alice".into()));
        assert_eq!(sane_label("a\u{7}b"), Some("ab".into()));
        assert_eq!(sane_label("   "), None);
        assert_eq!(sane_label("").map(|label| label.len()), None);
        assert_eq!(sane_label(&"x".repeat(100)).expect("label").len(), 64);
    }
}