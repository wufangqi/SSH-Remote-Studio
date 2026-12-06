//! In-app approvals for the local agent bridge (M1b-4b).
//!
//! The bridge/CLI writes one file per pending approval under
//! `<data dir>/agent/approvals/pending/<id>.json`; the app lists those files and
//! answers one with `<data dir>/agent/approvals/decisions/<id>.json`. The
//! bridge owns the request lifecycle: it removes the pending file after it
//! observes a decision, so neither command here deletes it.
//!
//! Safety posture: an id is only ever used after [`is_safe_id`] accepts the
//! `apr-…` shape, so a pending/decision path cannot traverse out of its
//! directory. A decision is written to a sibling temporary file, flushed and
//! renamed, so a reader never sees a half-written JSON document. Listing is
//! deliberately forgiving: a malformed, oversized, linked or mismatched file
//! is skipped instead of failing the whole list.
//!
//! An approval is a guard against mistakes and an audit trail, not a security
//! boundary: the pending and decision files are plain, user-writable files.
//! `decidedBy` records who answered ("ui" here) without verifying it.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::agent::tasks::now_millis;

/// Subdirectory of the agent directory that holds approval state.
pub const APPROVALS_DIR: &str = "approvals";
pub const PENDING_DIR: &str = "pending";
pub const DECISIONS_DIR: &str = "decisions";
/// One pending request is a small JSON object; anything larger is not ours.
const MAX_PENDING_BYTES: u64 = 64 * 1024;
/// Bounds on the id and the optional denial reason carried into the decision.
const MAX_ID_LEN: usize = 128;
/// The denial reason budget is measured in bytes, matching the bridge: a longer
/// text is refused instead of written into a decision nobody would read.
const MAX_REASON_BYTES: usize = crate::agent::approvals::MAX_REASON_BYTES;
/// The whole decision document. The bridge only reads a decision up to this
/// size (it is `reason` plus three short fields), so a decision past it would
/// be silently ignored and the request would time out.
const MAX_DECISION_BYTES: usize = 8 * 1024;
/// Who wrote the decision. Only the in-app UI writes today; the label is
/// self-declared and recorded for the audit trail, never verified.
pub const DECIDED_BY_UI: &str = "ui";

static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

/// One pending approval as the renderer displays it. Field order mirrors the
/// shared file format so the serialized list reads the same way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub host_id: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub dest: Option<String>,
    #[serde(default)]
    pub ttl_sec: Option<u64>,
    /// Optional human-readable admission text the bridge wrote for the decider.
    /// `agent.run` puts the agent, host, a bounded prompt preview, then
    /// cwd/model/sandbox here, because its command only names the prompt *file*.
    /// Older documents and the other methods do not carry it, so the renderer
    /// falls back to the command.
    #[serde(default)]
    pub display: Option<String>,
    pub created_at: u64,
}

/// The decision file both the app and the bridge read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub allow: bool,
    /// `null` when nothing was said; the field itself always stays present so
    /// the document keeps the shared four-field shape.
    pub reason: Option<String>,
    /// Self-declared writer label ("ui" from this module, "cli" or a `--by`
    /// label from the CLI). It is recorded for the audit trail, not verified.
    pub decided_by: &'static str,
    pub decided_at: u64,
}

/// An id is a single portable file segment: `apr-` followed by ASCII letters,
/// digits, `-` or `_`. That excludes `/`, `\`, `.` and therefore `..`.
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

fn approvals_root(data_dir: &Path) -> PathBuf {
    data_dir.join(crate::agent::AGENT_DIR).join(APPROVALS_DIR)
}

pub fn pending_dir(data_dir: &Path) -> PathBuf {
    approvals_root(data_dir).join(PENDING_DIR)
}

pub fn decisions_dir(data_dir: &Path) -> PathBuf {
    approvals_root(data_dir).join(DECISIONS_DIR)
}

pub fn pending_path(data_dir: &Path, id: &str) -> PathBuf {
    pending_dir(data_dir).join(format!("{id}.json"))
}

pub fn decision_path(data_dir: &Path, id: &str) -> PathBuf {
    decisions_dir(data_dir).join(format!("{id}.json"))
}

/// List every complete pending request, oldest first. A missing directory means
/// nothing is waiting; unreadable or malformed entries are skipped so one bad
/// file cannot hide the rest.
pub fn list_pending(data_dir: &Path) -> Result<Vec<PendingApproval>, String> {
    let directory = pending_dir(data_dir);
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(format!(
                "Could not read approvals {}: {error}",
                directory.display()
            ))
        }
    };

    let mut items = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        // The file name is the authoritative id: a decision is written next to
        // the same name, so a mismatch can never resolve a different request.
        if !is_safe_id(stem) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        // `symlink_metadata` does not follow a link, so a pending entry that is
        // (or became) a link to a file outside the queue is skipped — the same
        // file_type rule the bridge applies when it reads the queue.
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.file_type().is_file() {
            continue;
        }
        if metadata.len() > MAX_PENDING_BYTES {
            continue;
        }
        let Ok(mut file) = fs::File::open(&path) else {
            continue;
        };
        let mut bytes = Vec::new();
        let mut limited = std::io::Read::take(&mut file, MAX_PENDING_BYTES + 1);
        if limited.read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_PENDING_BYTES {
            continue;
        }
        let Ok(mut item) = serde_json::from_slice::<PendingApproval>(&bytes) else {
            continue;
        };
        if item.id != stem || item.method.trim().is_empty() {
            continue;
        }
        item.id = stem.to_string();
        items.push(item);
    }

    items.sort_by(|left, right| {
        left.created_at
            .cmp(&right.created_at)
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(items)
}

/// Answer one pending request. The pending file is only checked, never removed:
/// the bridge deletes it after it observes the decision.
pub fn decide(
    data_dir: &Path,
    id: &str,
    allow: bool,
    reason: Option<&str>,
) -> Result<ApprovalDecision, String> {
    let id = id.trim();
    if !is_safe_id(id) {
        return Err(format!(
            "EINVAL: Invalid approval id (expected the apr-… file name)"
        ));
    }
    let pending = pending_path(data_dir, id);
    match fs::symlink_metadata(&pending) {
        Ok(metadata) if metadata.file_type().is_file() => {}
        _ => return Err(format!("ENOENT: Approval {id} is no longer pending")),
    }

    let reason = reason
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(reason) = reason.as_deref() {
        // Bytes, not characters: the bridge and the CLI share this budget, and
        // a wide multi-byte reason must not slip past it.
        if reason.len() > MAX_REASON_BYTES {
            return Err(format!(
                "EINVAL: Approval reason is longer than {MAX_REASON_BYTES} bytes"
            ));
        }
    }

    let decision = ApprovalDecision {
        allow,
        reason,
        decided_by: DECIDED_BY_UI,
        decided_at: now_millis(),
    };
    let json = serde_json::to_vec(&decision)
        .map_err(|error| format!("Could not encode the approval decision: {error}"))?;
    // JSON escaping can grow a character (`"`/`\` double, other control
    // characters expand sixfold), so the byte budget alone does not bound the
    // document. Refuse a decision the bridge would skip as too large instead
    // of writing a file that is never read.
    if json.len() >= MAX_DECISION_BYTES {
        return Err(format!(
            "EINVAL: Approval reason is too long to record (the decision would be {} bytes, the format allows fewer than {MAX_DECISION_BYTES})",
            json.len()
        ));
    }
    write_atomic(
        &decisions_dir(data_dir),
        &decision_path(data_dir, id),
        id,
        &json,
    )?;
    Ok(decision)
}

/// Write `final_path` through a uniquely named sibling and rename it into
/// place. The temporary file is removed on every failure path.
fn write_atomic(directory: &Path, final_path: &Path, id: &str, json: &[u8]) -> Result<(), String> {
    fs::create_dir_all(directory).map_err(|error| {
        format!(
            "Could not create the approvals directory {}: {error}",
            directory.display()
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Decisions name a host and command; keep them private to the user.
        let _ = fs::set_permissions(directory, fs::Permissions::from_mode(0o700));
    }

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
            options.mode(0o600);
        }
        let mut file = options
            .open(&temp)
            .map_err(|error| format!("Could not write the approval decision: {error}"))?;
        file.write_all(json)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("Could not write the approval decision: {error}"))?;
        drop(file);
        // `rename` replaces an existing decision atomically on the platforms we
        // ship; never delete the destination first (that reopens a data-loss
        // window between a UI decision and the bridge reading it).
        fs::rename(&temp, final_path)
            .map_err(|error| format!("Could not commit the approval decision: {error}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        // Restricted Windows sandboxes can point `std::env::temp_dir()` at an
        // admin-only SystemTemp. The cargo target directory is always writable
        // by the test process, so stage there instead.
        let base = match std::env::var_os("CARGO_TARGET_DIR") {
            Some(dir) => {
                let dir = PathBuf::from(dir);
                if dir.is_absolute() {
                    dir
                } else {
                    Path::new(env!("CARGO_MANIFEST_DIR")).join(dir)
                }
            }
            None => Path::new(env!("CARGO_MANIFEST_DIR")).join("target"),
        }
        .join("srs-approvals-tests");
        let dir = base.join(format!("{label}-{}-{}", std::process::id(), now_millis()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("test dir");
        dir
    }

    fn pending_file(data_dir: &Path, name: &str, body: &str) {
        let directory = pending_dir(data_dir);
        fs::create_dir_all(&directory).expect("pending dir");
        fs::write(directory.join(name), body).expect("pending file");
    }

    fn pending_json(id: &str, created_at: u64) -> String {
        serde_json::json!({
            "id": id,
            "method": "ssh.exec",
            "requestId": "srs-12",
            "hostId": "conn-prod",
            "host": "Prod",
            "command": "rm -rf /tmp/x",
            "cwd": "/srv/app",
            "dest": null,
            "ttlSec": 600,
            "createdAt": created_at,
        })
        .to_string()
    }

    #[test]
    fn safe_ids_accept_the_apr_shape_only() {
        assert!(is_safe_id("apr-1790000000000-1"));
        assert!(is_safe_id("apr-A_b-2"));
        for id in [
            "",
            "apr-",
            "pr-1",
            "APR-1",
            "x-apr-1",
            "apr-1/2",
            r"apr-1\2",
            "apr-..",
            "..",
            "apr-1.json",
            "apr-1 2",
            "apr-1:2",
        ] {
            assert!(!is_safe_id(id), "{id} must be rejected");
        }
        assert!(!is_safe_id(&format!("apr-{}", "a".repeat(MAX_ID_LEN))));
    }

    #[test]
    fn a_missing_pending_directory_is_an_empty_list() {
        let dir = test_dir("missing");
        assert_eq!(list_pending(&dir).expect("missing dir"), Vec::new());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn listing_keeps_complete_requests_in_creation_order() {
        let dir = test_dir("list");
        pending_file(&dir, "apr-300-1.json", &pending_json("apr-300-1", 300));
        pending_file(&dir, "apr-100-1.json", &pending_json("apr-100-1", 100));
        // Skipped: malformed JSON, mismatched id, unsafe name, non-json file.
        pending_file(&dir, "apr-200-1.json", "{not json");
        pending_file(&dir, "apr-400-1.json", &pending_json("apr-other", 400));
        pending_file(&dir, "../apr-500-1.json", &pending_json("apr-500-1", 500));
        pending_file(&dir, "notes.txt", "ignored");

        let items = list_pending(&dir).expect("list");
        let ids: Vec<_> = items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, vec!["apr-100-1", "apr-300-1"]);
        assert_eq!(items[0].host.as_deref(), Some("Prod"));
        assert_eq!(items[0].command.as_deref(), Some("rm -rf /tmp/x"));
        assert_eq!(items[0].ttl_sec, Some(600));
        assert_eq!(items[0].request_id.as_deref(), Some("srs-12"));
        assert_eq!(items[0].dest, None);
        // A document written before `display` existed still parses.
        assert_eq!(items[0].display, None);
    }

    #[test]
    fn a_pending_request_may_carry_a_display_text_for_the_decider() {
        let dir = test_dir("display");
        let display =
            "Remote agent `codex` on Prod\ncwd: /srv/app\nprompt (24 bytes):\nreview the diff";
        let body = serde_json::json!({
            "id": "apr-100-1",
            "method": "agent.run",
            "requestId": "srs-13",
            "hostId": "conn-prod",
            "host": "Prod",
            "command": "SRS_AGENT_PROMPT_FILE=/tmp/p.md codex exec /tmp/p.md",
            "display": display,
            "createdAt": 100,
        })
        .to_string();
        pending_file(&dir, "apr-100-1.json", &body);

        let items = list_pending(&dir).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].display.as_deref(), Some(display));

        // The list is serialized straight to the renderer, so the field must
        // keep the shared camelCase spelling and survive untouched (newlines
        // included) instead of being normalized here.
        let encoded = serde_json::to_value(&items[0]).expect("serialize");
        assert_eq!(encoded["display"], display);
        assert_eq!(
            encoded["command"],
            "SRS_AGENT_PROMPT_FILE=/tmp/p.md codex exec /tmp/p.md"
        );

        // No display is `null`, never an empty string the UI would render.
        let plain = serde_json::to_value(
            serde_json::from_str::<PendingApproval>(&pending_json("apr-200-1", 200))
                .expect("older document"),
        )
        .expect("serialize");
        assert_eq!(plain["display"], serde_json::Value::Null);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deciding_rejects_unsafe_or_missing_requests() {
        let dir = test_dir("decide-reject");
        for id in ["", "../escape", "apr-1/2", "apr-..", "nope"] {
            let error = decide(&dir, id, true, None).expect_err("must reject");
            assert!(error.starts_with("EINVAL:"), "{id}: {error}");
        }
        let error = decide(&dir, "apr-1-1", true, None).expect_err("must be missing");
        assert!(error.starts_with("ENOENT:"), "{error}");
        // The rejected call must not have created a decisions directory.
        assert!(!decisions_dir(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_decision_is_camel_case_atomic_and_leaves_pending_alone() {
        let dir = test_dir("decide");
        pending_file(&dir, "apr-100-1.json", &pending_json("apr-100-1", 100));

        let decision = decide(&dir, "apr-100-1", true, None).expect("allow");
        assert!(decision.allow);
        assert_eq!(decision.reason, None);
        assert_eq!(decision.decided_by, "ui");
        assert!(decision.decided_at > 0);

        let raw = fs::read_to_string(decision_path(&dir, "apr-100-1")).expect("decision file");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(value["allow"], true);
        assert_eq!(value["reason"], serde_json::Value::Null);
        assert_eq!(value["decidedBy"], "ui");
        assert!(value["decidedAt"].as_u64().unwrap_or(0) > 0);
        assert_eq!(value.as_object().expect("object").len(), 4);

        // The pending file stays: the bridge removes it after it reads this.
        assert!(pending_path(&dir, "apr-100-1").exists());
        // No temporary sibling survives a successful commit.
        let leftovers: Vec<_> = fs::read_dir(decisions_dir(&dir))
            .expect("decisions")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name())
            .filter(|name| name != "apr-100-1.json")
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        // A changed mind overwrites the same decision file.
        let denied = decide(&dir, "apr-100-1", false, Some("  not now  ")).expect("deny");
        assert!(!denied.allow);
        assert_eq!(denied.reason.as_deref(), Some("not now"));
        let value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(decision_path(&dir, "apr-100-1")).unwrap())
                .expect("json");
        assert_eq!(value["allow"], false);
        assert_eq!(value["reason"], "not now");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_pending_files_are_ignored() {
        let dir = test_dir("oversized");
        let directory = pending_dir(&dir);
        fs::create_dir_all(&directory).expect("pending dir");
        fs::write(
            directory.join("apr-1-1.json"),
            vec![b' '; (MAX_PENDING_BYTES + 1) as usize],
        )
        .expect("oversized file");
        pending_file(&dir, "apr-2-1.json", &pending_json("apr-2-1", 2));
        let items = list_pending(&dir).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "apr-2-1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_reason_past_the_shared_byte_budget_is_refused() {
        let dir = test_dir("reason-budget");
        pending_file(&dir, "apr-100-1.json", &pending_json("apr-100-1", 100));

        // Bytes, not characters: 2048 wide characters are 6144 bytes.
        let wide = "命".repeat(2048);
        let error = decide(&dir, "apr-100-1", false, Some(wide.as_str()))
            .expect_err("a wide reason past the byte budget must be refused");
        assert!(error.starts_with("EINVAL:"), "{error}");
        assert!(error.contains(&format!("{MAX_REASON_BYTES} bytes")), "{error}");
        // Nothing was written: the request is still waiting for a usable answer.
        assert!(!decision_path(&dir, "apr-100-1").exists());

        // The byte budget alone does not bound the document: JSON escaping can
        // grow a character sixfold, so the serialized size is checked too.
        let escapes = "\u{1}".repeat(4096);
        let error = decide(&dir, "apr-100-1", false, Some(escapes.as_str()))
            .expect_err("an escape-heavy reason must not become an unreadable decision");
        assert!(error.starts_with("EINVAL:"), "{error}");
        assert!(error.contains("too long to record"), "{error}");
        assert!(!decision_path(&dir, "apr-100-1").exists());

        // Exactly at the budget is accepted and stays inside the format.
        let at_budget = "x".repeat(MAX_REASON_BYTES);
        let allowed = decide(&dir, "apr-100-1", false, Some(at_budget.as_str()))
            .expect("a reason at the budget is allowed");
        assert_eq!(
            allowed.reason.as_deref().map(str::len),
            Some(MAX_REASON_BYTES)
        );
        let written = fs::metadata(decision_path(&dir, "apr-100-1"))
            .expect("decision file")
            .len();
        assert!((written as usize) < MAX_DECISION_BYTES, "{written}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_pending_file_is_skipped_and_never_decided() {
        let dir = test_dir("symlink");
        let pending = pending_dir(&dir);
        let decisions = decisions_dir(&dir);
        fs::create_dir_all(&pending).expect("pending dir");
        fs::create_dir_all(&decisions).expect("decisions dir");
        // A real pending document outside the queue that a link points at.
        let outside = dir.join("outside.json");
        fs::write(&outside, pending_json("apr-500-1", 500)).expect("outside file");
        let link = pending.join("apr-500-1.json");
        std::os::unix::fs::symlink(&outside, &link).expect("symlink");
        pending_file(&dir, "apr-100-1.json", &pending_json("apr-100-1", 100));

        // Listing follows the bridge rule (file_type, no link resolution) and
        // skips the link while keeping the real request.
        let items = list_pending(&dir).expect("list");
        let ids: Vec<_> = items.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, vec!["apr-100-1"]);

        // Deciding the linked id is refused too: the link is not a pending file.
        let error = decide(&dir, "apr-500-1", true, None).expect_err("a link is not pending");
        assert!(error.starts_with("ENOENT:"), "{error}");
        assert!(!decision_path(&dir, "apr-500-1").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
