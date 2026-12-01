use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::credential_store;
use crate::model::{ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
const SECRET_FIELDS: [&str; 3] = ["password", "passphrase", "privateKey"];

#[derive(Default, Clone, Serialize, Deserialize)]
struct StoreData {
    connections: Vec<ConnectionProfile>,
    settings: HashMap<String, Value>,
}

pub struct Store {
    path: PathBuf,
    data: Mutex<StoreData>,
    mutation: Mutex<()>,
}

impl Store {
    pub fn new(dir: impl AsRef<Path>) -> Result<Self, String> {
        let dir = dir.as_ref();
        fs::create_dir_all(dir)
            .map_err(|error| format!("Could not create data directory: {error}"))?;
        // Secrets that do not fit the platform credential store (an RSA-2048
        // OpenSSH private key, for example) are kept DPAPI-encrypted beside the
        // configuration, never inside config.json.
        credential_store::configure_overflow(dir.join("secrets"));
        let path = dir.join("config.json");
        let mut data = StoreData::default();
        if path.exists() {
            match fs::read(&path)
                .map_err(|error| format!("Could not read configuration: {error}"))
                .and_then(|bytes| {
                    serde_json::from_slice::<StoreData>(&bytes)
                        .map_err(|error| format!("Could not parse configuration: {error}"))
                }) {
                Ok(parsed) => data = parsed,
                Err(error) => {
                    let backup = dir.join(format!("config.corrupt-{}.json", now_millis()));
                    let _ = fs::rename(&path, &backup);
                    return Err(format!(
                        "{error}; corrupt file preserved at {}",
                        backup.display()
                    ));
                }
            }
        }
        Ok(Self {
            path,
            data: Mutex::new(data),
            mutation: Mutex::new(()),
        })
    }

    fn lock_data(&self) -> Result<std::sync::MutexGuard<'_, StoreData>, String> {
        self.data
            .lock()
            .map_err(|_| "Configuration lock poisoned".to_string())
    }

    fn lock_mutation(&self) -> Result<std::sync::MutexGuard<'_, ()>, String> {
        self.mutation
            .lock()
            .map_err(|_| "Configuration mutation lock poisoned".to_string())
    }

    // The caller holds `mutation`. Build and persist a complete candidate first;
    // readers keep seeing the old in-memory state until the atomic rename wins.
    fn commit(&self, next: &StoreData) -> Result<(), String> {
        commit_file(&self.path, next)?;
        *self.lock_data()? = next.clone();
        Ok(())
    }

    pub fn list_connections(&self) -> Result<Vec<ConnectionProfile>, String> {
        Ok(self.lock_data()?.connections.clone())
    }

    pub fn get_profile(&self, id: &str) -> Result<ConnectionProfile, String> {
        self.lock_data()?
            .connections
            .iter()
            .find(|connection| connection.id == id)
            .cloned()
            .ok_or_else(|| format!("Connection not found: {id}"))
    }

    pub fn save_connection(&self, input: ConnectionInput) -> Result<ConnectionProfile, String> {
        validate_profile_input(&input)?;
        let _mutation = self.lock_mutation()?;
        let id = if input.id.trim().is_empty() {
            format!(
                "conn-{}-{}",
                now_millis(),
                NEXT_ID.fetch_add(1, Ordering::Relaxed)
            )
        } else {
            input.id.trim().to_string()
        };
        let mut data = self.lock_data()?.clone();
        // Compensation baseline: if the credential step below fails, a profile
        // that did not exist before this save must not be left behind as a
        // connection without usable credentials.
        let committed_before = data.clone();
        let previous = data
            .connections
            .iter()
            .find(|connection| connection.id == id)
            .cloned();
        if input.auth_type == "key"
            && input.private_key_path.trim().is_empty()
            && input.private_key.as_deref().unwrap_or("").is_empty()
            && !input.clear_private_key
            && !previous
                .as_ref()
                .is_some_and(|profile| profile.has_private_key)
        {
            return Err("Private key path or key content is required".into());
        }
        let name = if input.name.trim().is_empty() {
            format!(
                "{}@{}:{}",
                input.username.trim(),
                input.host.trim(),
                input.port
            )
        } else {
            input.name.trim().to_string()
        };
        let forwards = input.forwards.clone().unwrap_or_else(|| {
            previous
                .as_ref()
                .map(|value| value.forwards.clone())
                .unwrap_or_default()
        });
        let restore_forwards = input.restore_forwards.unwrap_or_else(|| {
            previous
                .as_ref()
                .map(|value| value.restore_forwards)
                .unwrap_or(true)
        });
        let mut profile = ConnectionProfile {
            id: id.clone(),
            name,
            host: input.host.trim().to_string(),
            port: input.port,
            username: input.username.trim().to_string(),
            auth_type: input.auth_type,
            private_key_path: input.private_key_path.trim().to_string(),
            agent: input.agent.trim().to_string(),
            host_key_policy: input.host_key_policy,
            home_dir: input.home_dir.trim().to_string(),
            jump: input.jump.clone(),
            restore_forwards,
            forwards,
            has_password: previous.as_ref().is_some_and(|value| value.has_password),
            has_passphrase: previous.as_ref().is_some_and(|value| value.has_passphrase),
            has_private_key: previous.as_ref().is_some_and(|value| value.has_private_key),
        };
        let changes = [
            ("password", input.clear_password, input.password.as_deref()),
            (
                "passphrase",
                input.clear_passphrase,
                input.passphrase.as_deref(),
            ),
            (
                "privateKey",
                input.clear_private_key,
                input.private_key.as_deref(),
            ),
        ];
        for (field, clear, value) in changes {
            if clear || value == Some("") {
                set_secret_flag(&mut profile, field, false);
            } else if value.is_some() {
                set_secret_flag(&mut profile, field, true);
            }
        }

        // Configuration is the primary record: a failed commit leaves both
        // disk/memory configuration AND keyring credentials untouched. Once it
        // succeeds, credential changes are best-effort with rollback to the
        // pre-save snapshot. This is deliberately not a distributed transaction:
        // if the keyring also fails during compensation, the explicit error
        // tells the caller to repair credentials before reconnecting.
        self.commit(&data_connection(&mut data, profile.clone()))?;
        // Profiles with no credential changes need no keyring access at all.
        let changed = changes
            .into_iter()
            .filter(|(_, clear, value)| *clear || value.is_some())
            .collect::<Vec<_>>();
        // `mutation` serializes store transactions; credential_store serializes
        // each individual keyring operation. Do not hold its non-reentrant
        // access lock while calling the credential helpers below.
        let snapshots = match changed
            .iter()
            .map(|(field, _, _)| read_secret(&id, field).map(|value| (*field, value)))
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(snapshots) => snapshots,
            Err(error) => {
                return Err(self.compensate_credential_failure(
                    &committed_before,
                    previous.as_ref(),
                    &profile,
                    format!("credential snapshot failed ({error}); no credential was changed"),
                    Ok(()),
                ));
            }
        };
        let apply = || {
            for (field, clear, value) in changed {
                if fail_injected_credential_write() {
                    return Err("injected credential write failure".to_string());
                }
                save_secret(&id, field, clear, value)?;
            }
            Ok::<(), String>(())
        };
        if let Err(error) = apply() {
            let rollback = restore_secrets(&id, &snapshots);
            return Err(self.compensate_credential_failure(
                &committed_before,
                previous.as_ref(),
                &profile,
                format!("credential update failed ({error})"),
                rollback,
            ));
        }
        Ok(profile)
    }

    /// Repair the configuration after a credential step failed, so a profile
    /// never claims credentials it does not have.
    ///
    /// * A brand-new profile whose credentials could not be stored is removed
    ///   again (nothing existed before this save), unless it does not depend on
    ///   the failed secret at all (agent auth or an explicit key file path).
    /// * An existing profile keeps its identity and returns to the `has_*`
    ///   flags of the credentials that were restored.
    fn compensate_credential_failure(
        &self,
        committed_before: &StoreData,
        previous: Option<&ConnectionProfile>,
        profile: &ConnectionProfile,
        cause: String,
        rollback: Result<(), String>,
    ) -> String {
        let rollback_note = match &rollback {
            Ok(()) => String::new(),
            Err(error) => format!(", and restoring the previous credentials also failed ({error})"),
        };
        let Some(previous) = previous else {
            let mut repaired = profile.clone();
            if rollback.is_ok() {
                // A new profile had no secrets before this save, so a successful
                // rollback means none of its credentials exist now.
                repaired.has_password = false;
                repaired.has_passphrase = false;
                repaired.has_private_key = false;
            }
            if authenticates_without_stored_secret(&repaired) {
                return match self.recommit_profile(repaired) {
                    Ok(()) => format!(
                        "Configuration was saved, but the {cause}{rollback_note}; this profile authenticates without the stored secret, so it remains available"
                    ),
                    Err(commit_error) => format!(
                        "Configuration was saved, but the {cause}{rollback_note}, and re-saving the corrected credential flags failed ({commit_error}); verify the connection before using it"
                    ),
                };
            }
            return match self.commit(committed_before) {
                Ok(()) => format!(
                    "Could not store the credentials of the new connection: {cause}{rollback_note}; the connection was not saved"
                ),
                Err(commit_error) => format!(
                    "Could not store the credentials of the new connection ({cause}){rollback_note}, and removing the partially saved configuration failed ({commit_error}); delete the connection before relying on it"
                ),
            };
        };
        let mut repaired = profile.clone();
        repaired.has_password = previous.has_password;
        repaired.has_passphrase = previous.has_passphrase;
        repaired.has_private_key = previous.has_private_key;
        match self.recommit_profile(repaired) {
            Ok(()) => format!(
                "Configuration was saved, but the {cause}{rollback_note}; the profile keeps its previous credential flags — re-enter its credentials if they no longer work"
            ),
            Err(commit_error) => format!(
                "Configuration was saved, but the {cause}{rollback_note}, and re-saving the previous credential flags failed ({commit_error}); the profile may report credentials that no longer exist — repair credentials before reconnecting"
            ),
        }
    }

    fn recommit_profile(&self, profile: ConnectionProfile) -> Result<(), String> {
        let mut data = self.lock_data()?.clone();
        self.commit(&data_connection(&mut data, profile))
    }

    pub fn delete_connection(&self, id: &str) -> Result<bool, String> {
        let _mutation = self.lock_mutation()?;
        let snapshots = SECRET_FIELDS
            .iter()
            .map(|field| read_secret(id, field).map(|value| (*field, value)))
            .collect::<Result<Vec<_>, String>>()?;
        let mut data = self.lock_data()?.clone();
        let before = data.connections.len();
        data.connections.retain(|connection| connection.id != id);
        if let Some(active) = data
            .settings
            .get_mut("activeSessions")
            .and_then(Value::as_array_mut)
        {
            active.retain(|value| value.as_str() != Some(id));
        }
        let removed = before != data.connections.len();
        // Commit first: a config failure cannot destroy the only usable copy of
        // credentials. If deletion then fails, restore them and return an
        // identifiable partial-delete error rather than silently succeeding.
        self.commit(&data)?;
        if let Err(error) = SECRET_FIELDS
            .iter()
            .try_for_each(|field| delete_secret(id, field))
        {
            let rollback = restore_secrets(id, &snapshots);
            return Err(match rollback {
                Ok(()) => format!(
                    "Connection configuration was deleted, but credential deletion failed and was rolled back: {error}"
                ),
                Err(restore_error) => format!(
                    "Connection configuration was deleted, but credential deletion failed ({error}) and credential rollback failed ({restore_error}); orphaned credentials may remain"
                ),
            });
        }
        Ok(removed)
    }

    pub fn set_restore_forwards(&self, id: &str, enabled: bool) -> Result<bool, String> {
        let _mutation = self.lock_mutation()?;
        let mut data = self.lock_data()?.clone();
        let connection = data
            .connections
            .iter_mut()
            .find(|connection| connection.id == id)
            .ok_or_else(|| format!("Connection not found: {id}"))?;
        connection.restore_forwards = enabled;
        self.commit(&data)?;
        Ok(true)
    }

    pub fn save_forwards(
        &self,
        id: &str,
        forwards: Vec<ForwardDefinition>,
    ) -> Result<Vec<ForwardDefinition>, String> {
        validate_forwards(&forwards)?;
        let _mutation = self.lock_mutation()?;
        let mut data = self.lock_data()?.clone();
        let connection = data
            .connections
            .iter_mut()
            .find(|connection| connection.id == id)
            .ok_or_else(|| format!("Connection not found: {id}"))?;
        connection.forwards = forwards.clone();
        self.commit(&data)?;
        Ok(forwards)
    }

    pub fn connect_request(&self, id: &str) -> Result<ConnectRequest, String> {
        let profile = self.get_profile(id)?;
        Ok(ConnectRequest {
            connection_id: profile.id,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            auth_type: profile.auth_type,
            password: read_secret(id, "password")?.unwrap_or_default(),
            credential_name: None,
            private_key_path: profile.private_key_path,
            private_key: read_secret(id, "privateKey")?.unwrap_or_default(),
            passphrase: read_secret(id, "passphrase")?.unwrap_or_default(),
            agent: profile.agent,
            jump: profile.jump,
            host_key_policy: profile.host_key_policy,
        })
    }

    pub fn get_setting(&self, key: &str, default: Value) -> Result<Value, String> {
        validate_setting_key(key)?;
        Ok(self
            .lock_data()?
            .settings
            .get(key)
            .cloned()
            .unwrap_or(default))
    }

    pub fn set_setting(&self, key: &str, value: Value) -> Result<Value, String> {
        validate_setting_key(key)?;
        let _mutation = self.lock_mutation()?;
        let mut data = self.lock_data()?.clone();
        data.settings.insert(key.to_string(), value.clone());
        self.commit(&data)?;
        Ok(value)
    }

    pub fn active_sessions(&self) -> Vec<String> {
        self.data
            .lock()
            .ok()
            .and_then(|data| data.settings.get("activeSessions").cloned())
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default()
    }

    pub fn set_active_sessions(&self, sessions: Vec<String>) -> Result<(), String> {
        self.set_setting(
            "activeSessions",
            Value::Array(sessions.into_iter().map(Value::String).collect()),
        )?;
        Ok(())
    }
}

fn data_connection(data: &mut StoreData, profile: ConnectionProfile) -> StoreData {
    if let Some(index) = data
        .connections
        .iter()
        .position(|connection| connection.id == profile.id)
    {
        data.connections[index] = profile;
    } else {
        data.connections.push(profile);
    }
    data.clone()
}

fn set_secret_flag(profile: &mut ConnectionProfile, field: &str, present: bool) {
    match field {
        "password" => profile.has_password = present,
        "passphrase" => profile.has_passphrase = present,
        "privateKey" => profile.has_private_key = present,
        _ => unreachable!(),
    }
}

// Whether the profile can survive a failed credential write because its
// authentication does not depend on a stored secret: agent auth, or key auth
// through an explicit key file path.
fn authenticates_without_stored_secret(profile: &ConnectionProfile) -> bool {
    match profile.auth_type.as_str() {
        "password" => false,
        "key" => !profile.private_key_path.trim().is_empty(),
        _ => true,
    }
}

// Test-only fault injection: the platform credential APIs cannot be made to
// fail deterministically, so the compensation paths above would otherwise be
// untestable. Thread-local so one test never affects another test's thread, and
// compiled out of production builds.
#[cfg(test)]
thread_local! {
    static FAIL_CREDENTIAL_WRITE_AFTER: std::cell::Cell<Option<usize>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn fail_injected_credential_write() -> bool {
    FAIL_CREDENTIAL_WRITE_AFTER.with(|state| match state.get() {
        Some(0) => {
            state.set(None);
            true
        }
        Some(remaining) => {
            state.set(Some(remaining - 1));
            false
        }
        None => false,
    })
}

#[cfg(not(test))]
fn fail_injected_credential_write() -> bool {
    false
}

#[cfg(test)]
fn fail_credential_write_after(writes: usize) {
    FAIL_CREDENTIAL_WRITE_AFTER.with(|state| state.set(Some(writes)));
}

fn restore_secrets(id: &str, snapshots: &[(&str, Option<String>)]) -> Result<(), String> {
    let mut failures = Vec::new();
    for (field, snapshot) in snapshots {
        let result = match snapshot {
            Some(value) => save_secret(id, field, false, Some(value)),
            None => save_secret(id, field, true, None),
        };
        if let Err(error) = result {
            failures.push(format!("{field}: {error}"));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

fn commit_file(path: &Path, data: &StoreData) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(data)
        .map_err(|error| format!("Could not serialize configuration: {error}"))?;
    let tmp = path.with_extension("json.tmp");
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|error| format!("Could not write configuration: {error}"))?;
        file.write_all(&json)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("Could not write configuration: {error}"))?;
        drop(file);
        // rename replaces an existing file atomically on supported platforms;
        // never remove the destination first (that creates a data-loss window).
        fs::rename(&tmp, path)
            .map_err(|error| format!("Could not commit configuration: {error}"))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn secret_name(id: &str, field: &str) -> String {
    format!("srs-tauri:connection:{id}:{field}")
}

fn save_secret(id: &str, field: &str, clear: bool, value: Option<&str>) -> Result<(), String> {
    let secret = credential_store::user_secret(&secret_name(id, field))?;
    if clear || value == Some("") {
        credential_store::delete(&secret)
    } else if let Some(value) = value {
        credential_store::set(&secret, value)
    } else {
        Ok(())
    }
}

fn read_secret(id: &str, field: &str) -> Result<Option<String>, String> {
    credential_store::get_optional(&credential_store::user_secret(&secret_name(id, field))?)
}

fn delete_secret(id: &str, field: &str) -> Result<(), String> {
    credential_store::delete(&credential_store::user_secret(&secret_name(id, field))?)
}

#[cfg(test)]
fn secret_exists(id: &str, field: &str) -> Result<bool, String> {
    Ok(read_secret(id, field)?.is_some())
}

fn validate_profile_input(input: &ConnectionInput) -> Result<(), String> {
    if input.host.trim().is_empty() || input.username.trim().is_empty() {
        return Err("Host and username must not be empty".into());
    }
    if input.port == 0 {
        return Err("Port must be between 1 and 65535".into());
    }
    if !matches!(input.auth_type.as_str(), "password" | "key" | "agent") {
        return Err("Authentication type must be password, key, or agent".into());
    }
    if !matches!(input.host_key_policy.as_str(), "tofu" | "strict" | "accept") {
        return Err("Host key policy must be tofu, strict, or accept".into());
    }
    if input
        .private_key
        .as_deref()
        .is_some_and(|key| key.len() > 1024 * 1024)
    {
        return Err("Private key content exceeds the 1 MiB limit".into());
    }
    validate_forwards(input.forwards.as_deref().unwrap_or(&[]))
}

fn validate_forwards(forwards: &[ForwardDefinition]) -> Result<(), String> {
    for forward in forwards {
        if !matches!(forward.kind.as_str(), "local" | "remote" | "dynamic") {
            return Err("Forward type must be local, remote, or dynamic".into());
        }
        if forward.bind_host.trim().is_empty() {
            return Err("Forward bind host must not be empty".into());
        }
        if forward.kind != "dynamic" {
            if forward.dest_host.trim().is_empty() || forward.dest_port == 0 {
                return Err("Forward destination host and port are required".into());
            }
        }
    }
    Ok(())
}

fn validate_setting_key(key: &str) -> Result<(), String> {
    const ALLOWED: &[&str] = &[
        "theme",
        "language",
        "layout",
        "recentFiles",
        "activeSessions",
        "restoreForwards",
        "autoStart",
        "miniPinned",
    ];
    if ALLOWED.contains(&key) {
        Ok(())
    } else {
        Err(format!("Setting is not allowed: {key}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "srs-store-test-{label}-{}-{}",
            std::process::id(),
            now_millis()
        ))
    }

    fn input(id: &str, name: &str) -> ConnectionInput {
        ConnectionInput {
            id: id.into(),
            name: name.into(),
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
        }
    }

    #[test]
    fn sensitive_setting_keys_are_rejected() {
        for key in ["password", "privateKey", "credentialValue", "apiSecret"] {
            assert!(validate_setting_key(key).is_err());
        }
        for key in [
            "theme",
            "language",
            "layout",
            "recentFiles",
            "activeSessions",
        ] {
            assert!(validate_setting_key(key).is_ok());
        }
    }

    #[test]
    fn profile_validation_rejects_unknown_policies() {
        let mut input = input("validation", "Validation");
        input.auth_type = "password".into();
        input.host_key_policy = "ask".into();
        assert!(validate_profile_input(&input).is_err());
        input.host_key_policy = "tofu".into();
        input.private_key = Some("x".repeat(1024 * 1024 + 1));
        assert!(validate_profile_input(&input)
            .unwrap_err()
            .contains("1 MiB limit"));
    }

    #[test]
    fn commit_failure_preserves_old_file_and_memory() {
        let dir = test_dir("atomic");
        let store = Store::new(&dir).unwrap();
        store.save_connection(input("conn-a", "Before")).unwrap();
        store
            .set_setting("theme", serde_json::json!("daylight"))
            .unwrap();
        let old_file = fs::read(&store.path).unwrap();
        let conflict = dir.join("config.json");
        let preserved = dir.join("config.old.json");
        fs::rename(&conflict, &preserved).unwrap();
        fs::create_dir(&conflict).unwrap();
        assert!(store.save_connection(input("conn-a", "After")).is_err());
        assert!(store
            .set_setting("theme", serde_json::json!("midnight"))
            .is_err());
        assert_eq!(store.get_profile("conn-a").unwrap().name, "Before");
        assert_eq!(
            store.get_setting("theme", Value::Null).unwrap(),
            serde_json::json!("daylight")
        );
        assert_eq!(fs::read(&preserved).unwrap(), old_file);
        assert!(conflict.is_dir());
        fs::remove_dir(&conflict).unwrap();
        fs::rename(&preserved, &conflict).unwrap();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn failed_credential_write_discards_a_brand_new_profile() {
        let dir = test_dir("new-profile-compensation");
        let store = Store::new(&dir).unwrap();
        let id = format!("conn-new-{}-{}", std::process::id(), now_millis());
        let mut candidate = input(&id, "New profile");
        candidate.auth_type = "password".into();
        candidate.password = Some("srs-new-secret".into());
        candidate.private_key = Some(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder\n-----END OPENSSH PRIVATE KEY-----\n"
                .into(),
        );
        // Let the password write succeed, then fail on the private key: the
        // compensation must delete the partial write and the profile together.
        fail_credential_write_after(1);
        let error = store.save_connection(candidate).unwrap_err();
        assert!(error.contains("not saved"), "unexpected error: {error}");
        assert!(
            store.get_profile(&id).is_err(),
            "a new profile without usable credentials survived"
        );
        assert!(store.list_connections().unwrap().is_empty());
        let json: Value = serde_json::from_slice(&fs::read(&store.path).unwrap()).unwrap();
        assert_eq!(json["connections"].as_array().unwrap().len(), 0);
        assert!(!secret_exists(&id, "password").unwrap());
        assert!(!secret_exists(&id, "privateKey").unwrap());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn failed_credential_write_keeps_agent_profiles_that_need_no_secret() {
        let dir = test_dir("agent-profile-compensation");
        let store = Store::new(&dir).unwrap();
        let id = format!("conn-agent-{}-{}", std::process::id(), now_millis());
        let mut candidate = input(&id, "Agent profile");
        // Agent authentication does not depend on the stored secret that fails.
        candidate.password = Some("srs-unused-secret".into());
        fail_credential_write_after(0);
        let error = store.save_connection(candidate).unwrap_err();
        assert!(
            error.contains("authenticates without the stored secret"),
            "unexpected error: {error}"
        );
        let profile = store.get_profile(&id).unwrap();
        assert!(!profile.has_password);
        assert_eq!(profile.auth_type, "agent");
        assert!(!secret_exists(&id, "password").unwrap());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn failed_credential_update_restores_the_existing_profile() {
        let dir = test_dir("existing-profile-compensation");
        let store = Store::new(&dir).unwrap();
        let id = format!("conn-existing-{}-{}", std::process::id(), now_millis());
        let mut first = input(&id, "Existing profile");
        first.auth_type = "password".into();
        first.password = Some("srs-original-secret".into());
        assert!(store.save_connection(first).unwrap().has_password);

        let mut update = input(&id, "Existing profile");
        update.auth_type = "key".into();
        update.private_key = Some(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder\n-----END OPENSSH PRIVATE KEY-----\n"
                .into(),
        );
        // The key write fails; the profile must keep its identity and the
        // password that was never touched, not the aborted key intent.
        fail_credential_write_after(0);
        let error = store.save_connection(update).unwrap_err();
        assert!(
            error.contains("previous credential flags"),
            "unexpected error: {error}"
        );
        let profile = store.get_profile(&id).unwrap();
        assert_eq!(profile.name, "Existing profile");
        assert_eq!(profile.auth_type, "key");
        assert!(profile.has_password);
        assert!(!profile.has_private_key);
        assert_eq!(
            store.connect_request(&id).unwrap().password,
            "srs-original-secret"
        );
        assert!(!secret_exists(&id, "privateKey").unwrap());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn successful_commit_updates_memory_and_disk_together() {
        let dir = test_dir("success");
        let store = Store::new(&dir).unwrap();
        let saved = store.save_connection(input("conn-b", "After")).unwrap();
        assert_eq!(store.get_profile("conn-b").unwrap(), saved);
        store
            .set_setting("theme", serde_json::json!("daylight"))
            .unwrap();
        let reopened = Store::new(&dir).unwrap();
        assert_eq!(reopened.get_profile("conn-b").unwrap(), saved);
        assert_eq!(
            reopened.get_setting("theme", Value::Null).unwrap(),
            serde_json::json!("daylight")
        );
        assert!(!store.path.with_extension("json.tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn secrets_are_redacted_and_deleted_with_the_profile() {
        let id = format!("test-{}-{}", std::process::id(), now_millis());
        let dir = test_dir("secret");
        let store = Store::new(&dir).expect("store must initialize");
        let mut input = input(&id, "Secret test");
        input.auth_type = "password".into();
        input.password = Some("srs-test-secret-value".into());
        let saved = store.save_connection(input).expect("profile must save");
        assert!(saved.has_password);
        let json = fs::read_to_string(&store.path).expect("configuration must exist");
        assert!(!json.contains("srs-test-secret-value"));
        assert_eq!(
            store.connect_request(&id).unwrap().password,
            "srs-test-secret-value"
        );
        store.set_active_sessions(vec![id.clone()]).unwrap();
        assert!(store.delete_connection(&id).unwrap());
        assert!(!secret_exists(&id, "password").unwrap());
        assert!(store.active_sessions().is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn clearing_a_credential_drops_the_flag_and_the_stored_secret() {
        let id = format!("test-clear-{}-{}", std::process::id(), now_millis());
        let dir = test_dir("clear-secret");
        let store = Store::new(&dir).expect("store must initialize");
        let mut first = input(&id, "Clear test");
        first.auth_type = "password".into();
        first.password = Some("srs-clear-secret".into());
        let saved = store.save_connection(first).expect("profile must save");
        assert!(saved.has_password);
        assert_eq!(
            store.connect_request(&id).unwrap().password,
            "srs-clear-secret"
        );
        assert!(secret_exists(&id, "password").unwrap());

        // The renderer's clear checkbox sends `password: null`, which bridge.js
        // turns into `clearPassword`; the profile must stop advertising the
        // credential and the keyring entry must be gone.
        let mut cleared = input(&id, "Clear test");
        cleared.auth_type = "password".into();
        cleared.clear_password = true;
        let profile = store.save_connection(cleared).expect("clear must save");
        assert!(!profile.has_password);
        assert!(!secret_exists(&id, "password").unwrap());
        assert!(store.connect_request(&id).unwrap().password.is_empty());
        let persisted = Store::new(&dir)
            .unwrap()
            .get_profile(&id)
            .expect("cleared profile must persist");
        assert!(!persisted.has_password);
        let _ = fs::remove_dir_all(dir);
    }
}
