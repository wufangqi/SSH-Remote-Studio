//! Serde models shared by the transfer manager, persistence and Tauri IPC.
//!
//! Everything crossing the IPC boundary uses camelCase field names. Internal
//! runtime-only data (cancellation flags, queue targets) stays in `mod.rs` and
//! is deliberately not serializable.

use serde::{Deserialize, Serialize};

pub const INDEX_VERSION: u32 = 1;
pub const DEFAULT_QUOTA_BYTES: u64 = 10 * 1024 * 1024 * 1024;
pub const MAX_STAGE_BYTES: u64 = 512 * 1024 * 1024;
pub const STAGE_CHUNK_BYTES: usize = 1024 * 1024;
pub const STAGE_CHUNK_BASE64: usize = (STAGE_CHUNK_BYTES + 2) / 3 * 4;
pub const COPY_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryStatus {
    Fetching,
    Ready,
    Sending,
    Error,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    Remote,
    LocalNative,
    LocalVirtual,
    LocalStaged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferError {
    pub code: String,
    pub message: String,
}

impl TransferError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn interrupted() -> Self {
        Self::new(
            "interrupted",
            "Transfer was interrupted by app exit or restart",
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryStatus {
    Delivered,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub connection_id: String,
    pub target_dir: String,
    pub target_path: String,
    pub name: String,
    pub completed_at: u64,
    pub status: DeliveryStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferEntry {
    pub id: String,
    /// Safe display name (also the cache file name).
    pub name: String,
    pub size: u64,
    pub source_kind: SourceKind,
    pub source_path: String,
    pub connection_id: Option<String>,
    pub status: EntryStatus,
    pub error: Option<TransferError>,
    pub cache_file: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub deliveries: Vec<Delivery>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferSettings {
    pub station_dir: String,
    pub quota_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobKind {
    Fetch,
    Send,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Queued,
    Running,
    Done,
    Failed,
    Cancelled,
    Interrupted,
}

impl JobState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Done | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub entry_id: String,
    pub kind: JobKind,
    pub connection_id: Option<String>,
    pub state: JobState,
    pub bytes: u64,
    pub total: u64,
    pub error: Option<TransferError>,
    pub batch_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferSnapshot {
    pub version: u32,
    pub settings: TransferSettings,
    /// Directory the manager is actually using. This differs from
    /// `settings.station_dir` when startup had to fall back to a safe site.
    pub active_dir: String,
    pub fallback: bool,
    pub degraded: bool,
    pub init_error: Option<String>,
    pub entries: Vec<TransferEntry>,
    pub jobs: Vec<JobView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddRejected {
    pub path: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResult {
    pub added: Vec<TransferEntry>,
    pub rejected: Vec<AddRejected>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendPlanItem {
    pub entry_id: String,
    pub name: String,
    pub size: u64,
    pub target_path: String,
    pub exists: bool,
    pub kind: Option<TargetKind>,
    pub suggested_name: String,
    /// False for directories (and any other target that must not be replaced).
    pub overwrite_allowed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendPlan {
    pub plan_id: String,
    pub connection_id: String,
    pub target_dir: String,
    pub items: Vec<SendPlanItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SendAction {
    Skip,
    Overwrite,
    Rename,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendDecision {
    pub entry_id: String,
    pub action: SendAction,
    pub new_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchStarted {
    pub batch_id: String,
    pub job_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingBegin {
    pub staging_id: String,
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingChunk {
    pub received: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagingAbort {
    pub removed: bool,
}

/// Events pushed through `transfer_subscribe`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TransferEvent {
    #[serde(rename_all = "camelCase")]
    EntryUpdated { entry: TransferEntry },
    #[serde(rename_all = "camelCase")]
    EntryRemoved { entry_id: String },
    #[serde(rename_all = "camelCase")]
    JobProgress { job: JobView },
    #[serde(rename_all = "camelCase")]
    JobState { job: JobView },
    #[serde(rename_all = "camelCase")]
    BatchDone {
        batch_id: String,
        succeeded: u32,
        failed: u32,
        cancelled: u32,
        skipped: u32,
    },
    #[serde(rename_all = "camelCase")]
    SettingsChanged { settings: TransferSettings },
    #[serde(rename_all = "camelCase")]
    Cleared { entries: u64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexFile {
    pub version: u32,
    pub entries: Vec<TransferEntry>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_state_terminality_matches_contract() {
        assert!(!JobState::Queued.is_terminal());
        assert!(!JobState::Running.is_terminal());
        for state in [
            JobState::Done,
            JobState::Failed,
            JobState::Cancelled,
            JobState::Interrupted,
        ] {
            assert!(state.is_terminal(), "{state:?}");
        }
    }

    #[test]
    fn event_tags_and_payloads_are_camel_case() {
        let event = TransferEvent::JobState {
            job: JobView {
                id: "j1".into(),
                entry_id: "e1".into(),
                kind: JobKind::Send,
                connection_id: Some("c1".into()),
                state: JobState::Running,
                bytes: 1,
                total: 2,
                error: None,
                batch_id: Some("b1".into()),
                created_at: 3,
                updated_at: 4,
            },
        };
        let value = serde_json::to_value(event).unwrap();
        assert_eq!(value["type"], "jobState");
        assert_eq!(value["job"]["entryId"], "e1");
        assert_eq!(value["job"]["batchId"], "b1");
        assert_eq!(value["job"]["kind"], "send");
    }

    #[test]
    fn entry_json_is_camel_case() {
        let entry = TransferEntry {
            id: "tr-1".into(),
            name: "a.txt".into(),
            size: 1,
            source_kind: SourceKind::Remote,
            source_path: "/a.txt".into(),
            connection_id: Some("c1".into()),
            status: EntryStatus::Ready,
            error: None,
            cache_file: "a.txt".into(),
            created_at: 1,
            updated_at: 2,
            deliveries: Vec::new(),
        };
        let value = serde_json::to_value(entry).unwrap();
        assert_eq!(value["sourceKind"], "remote");
        assert_eq!(value["cacheFile"], "a.txt");
        assert_eq!(value["connectionId"], "c1");
        assert_eq!(value["updatedAt"], 2);
    }
}
