use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::credential_store;
use crate::model::{
    ConnectRequest, ConnectionInput, ConnectionProfile, ForwardDefinition, JumpConnect, JumpHost,
    JumpHostInput,
};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
const SECRET_FIELDS: [&str; 3] = ["password", "passphrase", "privateKey"];

#[derive(Default, Clone, Serialize, Deserialize)]
struct StoreData {
    connections: Vec<ConnectionProfile>,
    settings: HashMap<String, Value>,
}

/// Change detector for `config.json`: size plus a SHA-256 content digest.
///
/// Size plus mtime is not enough: two edits can keep the same length and land
/// in the same filesystem timestamp tick, which would keep a long-running
/// reader on the old snapshot. The app writes through an atomic rename, so a
/// different digest always describes a complete file. `None` means the file
/// does not exist (fresh store, or deleted from outside the app).
#[derive(Clone, PartialEq, Eq, Debug)]
struct FileSignature {
    len: u64,
    digest: [u8; 32],
}

pub struct Store {
    path: PathBuf,
    /// Directory of this store's DPAPI-encrypted overflow secrets. Kept
    /// per-store (instead of relying on the process-wide overflow directory) so
    /// two stores never read or delete each other's blobs.
    secret_dir: PathBuf,
    data: Mutex<StoreData>,
    mutation: Mutex<()>,
    /// Signature of `config.json` as last loaded or written by this store.
    /// Compared by [`Store::reload_if_changed`] so a process that shares the
    /// data directory with the app (long-running `srsd`) notices UI edits
    /// instead of serving the snapshot it read at startup.
    signature: Mutex<Option<FileSignature>>,
}

impl Store {
    pub fn new(dir: impl AsRef<Path>) -> Result<Self, String> {
        let dir = dir.as_ref();
        fs::create_dir_all(dir)
            .map_err(|error| format!("Could not create data directory: {error}"))?;
        // The configuration and its credential overflow are private to the
        // logged-in user. Windows protects the files with its user profile ACLs
        // and DPAPI; Unix makes the modes explicit instead of trusting umask.
        #[cfg(unix)]
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|error| {
            format!(
                "Could not restrict data directory {}: {error}",
                dir.display()
            )
        })?;
        // Secrets that do not fit the platform credential store (an RSA-2048
        // OpenSSH private key, for example) are kept encrypted beside the
        // configuration, never inside config.json. The global directory is still
        // configured for one-off `credential_name` secrets; everything this store
        // owns is addressed through `secret_dir`.
        let secret_dir = dir.join("secrets");
        #[cfg(unix)]
        {
            fs::create_dir_all(&secret_dir).map_err(|error| {
                format!(
                    "Could not create secret directory {}: {error}",
                    secret_dir.display()
                )
            })?;
            fs::set_permissions(&secret_dir, fs::Permissions::from_mode(0o700)).map_err(
                |error| {
                    format!(
                        "Could not restrict secret directory {}: {error}",
                        secret_dir.display()
                    )
                },
            )?;
        }
        credential_store::configure_overflow(&secret_dir);
        let path = dir.join("config.json");
        // Take the signature before reading. If another process writes during
        // startup, the stored signature describes an older file than `data`;
        // the next `reload_if_changed` then reads once more (self-healing). The
        // opposite order could record the newer signature next to older data
        // and keep a stale snapshot that looks current.
        let mut signature = file_signature(&path)?;
        let mut data = StoreData::default();
        if signature.is_some() {
            match fs::read(&path) {
                Ok(bytes) => match serde_json::from_slice::<StoreData>(&bytes) {
                    Ok(parsed) => data = parsed,
                    Err(error) => {
                        let backup = dir.join(format!("config.corrupt-{}.json", now_millis()));
                        let _ = fs::rename(&path, &backup);
                        return Err(format!(
                            "Could not parse configuration: {error}; corrupt file preserved at {}",
                            backup.display()
                        ));
                    }
                },
                // Deleted between the stat and the read: start empty instead of
                // failing startup over a file that is already gone.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => signature = None,
                Err(error) => {
                    return Err(format!("Could not read configuration: {error}"));
                }
            }
        }
        Ok(Self {
            path,
            secret_dir,
            data: Mutex::new(data),
            mutation: Mutex::new(()),
            signature: Mutex::new(signature),
        })
    }

    fn secret_dir(&self) -> &Path {
        &self.secret_dir
    }

    fn read_secret(&self, id: &str, field: &str) -> Result<Option<String>, String> {
        read_named_secret(self.secret_dir(), &secret_name(id, field))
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

    fn lock_signature(&self) -> Result<std::sync::MutexGuard<'_, Option<FileSignature>>, String> {
        self.signature
            .lock()
            .map_err(|_| "Configuration signature lock poisoned".to_string())
    }

    // The caller holds `mutation`. Build and persist a complete candidate first;
    // readers keep seeing the old in-memory state until the atomic rename wins.
    fn commit(&self, next: &StoreData) -> Result<(), String> {
        commit_file(&self.path, next)?;
        *self.lock_data()? = next.clone();
        // Remember what we just wrote so the next `reload_if_changed` does not
        // re-read our own commit. A failed read-back only costs one redundant
        // reload, so it must not turn a successful write into an error.
        *self.lock_signature()? = file_signature(&self.path).unwrap_or_default();
        Ok(())
    }

    /// Refresh the in-memory configuration when `config.json` changed on disk.
    ///
    /// The app and a long-running `srsd` share one data directory, so serving
    /// the snapshot read at startup would let the agent use hosts the user
    /// already edited or deleted. Every reader gets its store through
    /// `commands::store`, which calls this first, so the UI and the agent see
    /// the same refresh point.
    ///
    /// * `mutation` is taken first: a reload never interleaves with this
    ///   store's own `commit`, and the later data replacement is atomic for
    ///   readers.
    /// * An unchanged signature (size + SHA-256 of the contents) returns after one
    ///   read+hash; the common case does not parse the JSON.
    /// * A deleted `config.json` means "no saved connections": the profile list
    ///   is cleared instead of resurrecting hosts the user removed. The app
    ///   itself only replaces the file through an atomic rename, so a deletion
    ///   comes from outside (data reset, operator removing the file), and
    ///   keeping stale hosts would be the dangerous reading.
    /// * A file that does not parse is an error and leaves the previous
    ///   configuration untouched: silently applying a partial or hand-edited
    ///   file would hand the agent wrong hosts, and the app's atomic write never
    ///   produces a half-written file for us to tolerate.
    pub fn reload_if_changed(&self) -> Result<(), String> {
        let _mutation = self.lock_mutation()?;
        let current = file_signature(&self.path)?;
        if *self.lock_signature()? == current {
            return Ok(());
        }
        // Parse before taking the `data` lock so readers keep the previous
        // snapshot until a complete replacement is ready.
        let parsed = match &current {
            None => None,
            Some(_) => match fs::read(&self.path) {
                Ok(bytes) => Some(serde_json::from_slice::<StoreData>(&bytes).map_err(
                    |error| {
                        format!(
                            "Could not parse configuration {}: {error}",
                            self.path.display()
                        )
                    },
                )?),
                // Deleted between the stat and the read: the same "cleared"
                // case as above.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => return Err(format!("Could not read configuration: {error}")),
            },
        };
        let (data, signature) = match parsed {
            Some(data) => (data, current),
            None => (StoreData::default(), None),
        };
        *self.lock_data()? = data;
        *self.lock_signature()? = signature;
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
        // Key-auth validation for a hop needs the previous credential flags, so
        // validation runs against the pre-save snapshot.
        validate_profile_input(&input, previous.as_ref())?;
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
        // Hops keep their identity metadata in config.json; their credentials are
        // separate keyring entries keyed by the hop identity.
        let (jump, jump_changes) = normalize_jump_input(&id, &input.jump, previous.as_ref());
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
            jump,
            restore_forwards,
            forwards,
            has_password: previous.as_ref().is_some_and(|value| value.has_password),
            has_passphrase: previous.as_ref().is_some_and(|value| value.has_passphrase),
            has_private_key: previous.as_ref().is_some_and(|value| value.has_private_key),
        };
        let mut changes: Vec<SecretChange> = Vec::new();
        for (field, clear, value) in [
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
        ] {
            if clear || value == Some("") {
                set_secret_flag(&mut profile, field, false);
            } else if value.is_some() {
                set_secret_flag(&mut profile, field, true);
            }
            if clear || value.is_some() {
                changes.push(SecretChange {
                    name: secret_name(&id, field),
                    label: field.to_string(),
                    clear,
                    value: value.map(str::to_string),
                });
            }
        }
        changes.extend(jump_changes);

        // Configuration is the primary record: a failed commit leaves both
        // disk/memory configuration AND keyring credentials untouched. Once it
        // succeeds, credential changes are best-effort with rollback to the
        // pre-save snapshot. This is deliberately not a distributed transaction:
        // if the keyring also fails during compensation, the explicit error
        // tells the caller to repair credentials before reconnecting.
        self.commit(&data_connection(&mut data, profile.clone()))?;
        // Profiles with no credential changes need no keyring access at all.
        // `mutation` serializes store transactions; credential_store serializes
        // each individual keyring operation. Do not hold its non-reentrant
        // access lock while calling the credential helpers below.
        let snapshots = match changes
            .iter()
            .map(|change| {
                read_named_secret(self.secret_dir(), &change.name)
                    .map(|value| (change.name.clone(), value))
            })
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
            for change in &changes {
                if fail_injected_credential_write() {
                    return Err("injected credential write failure".to_string());
                }
                save_named_secret(
                    self.secret_dir(),
                    &change.name,
                    change.clear,
                    change.value.as_deref(),
                )
                .map_err(|error| format!("{}: {error}", change.label))?;
            }
            Ok::<(), String>(())
        };
        if let Err(error) = apply() {
            let rollback = restore_secrets(self.secret_dir(), &snapshots);
            return Err(self.compensate_credential_failure(
                &committed_before,
                previous.as_ref(),
                &profile,
                format!("credential update failed ({error})"),
                rollback,
            ));
        }
        // Best-effort: hops removed from the profile no longer own their stored
        // credentials, but failing the whole save here would leave the user
        // unable to edit the visible configuration.
        cleanup_removed_jump_secrets(self.secret_dir(), &id, previous.as_ref(), &profile);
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
                for hop in &mut repaired.jump {
                    hop.has_password = false;
                    hop.has_passphrase = false;
                    hop.has_private_key = false;
                }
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
        for hop in &mut repaired.jump {
            set_jump_flags_from_previous(hop, previous);
        }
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
        let mut data = self.lock_data()?.clone();
        // Hop secrets are keyed by hop identity, so the profile must be read
        // before it disappears from the configuration.
        let profile = data
            .connections
            .iter()
            .find(|connection| connection.id == id)
            .cloned();
        let mut names = SECRET_FIELDS
            .iter()
            .map(|field| secret_name(id, field))
            .collect::<Vec<_>>();
        if let Some(profile) = &profile {
            for hop in &profile.jump {
                let identity = jump_identity(&hop.host, &hop.username, hop.port);
                for field in SECRET_FIELDS {
                    let name = jump_secret_name(id, &identity, field);
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
            }
        }
        let snapshots = names
            .iter()
            .map(|name| {
                read_named_secret(self.secret_dir(), name).map(|value| (name.clone(), value))
            })
            .collect::<Result<Vec<_>, String>>()?;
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
        if let Err(error) = names
            .iter()
            .try_for_each(|name| delete_named_secret(self.secret_dir(), name))
        {
            let rollback = restore_secrets(self.secret_dir(), &snapshots);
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
        let password = self.read_secret(id, "password")?.unwrap_or_default();
        let private_key = self.read_secret(id, "privateKey")?.unwrap_or_default();
        let passphrase = self.read_secret(id, "passphrase")?.unwrap_or_default();
        let mut jump = Vec::with_capacity(profile.jump.len());
        for (index, hop) in profile.jump.iter().enumerate() {
            let identity = jump_identity(&hop.host, &hop.username, hop.port);
            let read_hop_secret = |field: &str| {
                let label = match field {
                    "password" => "password",
                    "passphrase" => "passphrase",
                    _ => "private key",
                };
                read_named_secret(self.secret_dir(), &jump_secret_name(id, &identity, field))
                    .map_err(|error| {
                        format!(
                            "Could not read the {label} of Jump host {} ({}:{}): {error}",
                            index + 1,
                            hop.host,
                            hop.port
                        )
                    })
            };
            jump.push(JumpConnect {
                password: read_hop_secret("password")?.unwrap_or_default(),
                passphrase: read_hop_secret("passphrase")?.unwrap_or_default(),
                private_key: read_hop_secret("privateKey")?.unwrap_or_default(),
                hop: hop.clone(),
            });
        }
        Ok(ConnectRequest {
            connection_id: profile.id,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            auth_type: profile.auth_type,
            password,
            credential_name: None,
            private_key_path: profile.private_key_path,
            private_key,
            passphrase,
            agent: profile.agent,
            jump,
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

fn set_jump_secret_flag(hop: &mut JumpHost, field: &str, present: bool) {
    match field {
        "password" => hop.has_password = present,
        "passphrase" => hop.has_passphrase = present,
        "privateKey" => hop.has_private_key = present,
        _ => unreachable!(),
    }
}

/// A credential write planned by one save. Kept separate from the hop/profile
/// shapes so main and per-hop credentials go through the same snapshot/apply/
/// rollback code path.
struct SecretChange {
    name: String,
    label: String,
    clear: bool,
    value: Option<String>,
}

/// Turn the submitted hops into the persisted shape (metadata plus `has_*`
/// flags only) and collect the credential writes they ask for.
///
/// A hop matches its previous version by identity (host, port, user): with no
/// match it starts without stored credentials, otherwise absent secret fields
/// keep the previous flags. `Some("")` or a `clear_*` flag removes a credential,
/// a non-empty value replaces it.
fn normalize_jump_input(
    connection_id: &str,
    hops: &[JumpHostInput],
    previous: Option<&ConnectionProfile>,
) -> (Vec<JumpHost>, Vec<SecretChange>) {
    let previous_hops = previous
        .map(|profile| profile.jump.as_slice())
        .unwrap_or(&[]);
    let mut normalized = Vec::with_capacity(hops.len());
    let mut changes = Vec::new();
    for (index, hop) in hops.iter().enumerate() {
        let identity = jump_identity(&hop.host, &hop.username, hop.port);
        let prior = previous_hops
            .iter()
            .find(|value| jump_identity(&value.host, &value.username, value.port) == identity);
        let mut stored = JumpHost {
            host: hop.host.trim().to_string(),
            port: normalized_port(hop.port),
            username: hop.username.trim().to_string(),
            auth_type: hop.auth_type.clone(),
            private_key_path: hop.private_key_path.trim().to_string(),
            agent: hop.agent.trim().to_string(),
            has_password: prior.is_some_and(|value| value.has_password),
            has_passphrase: prior.is_some_and(|value| value.has_passphrase),
            has_private_key: prior.is_some_and(|value| value.has_private_key),
        };
        for (field, clear, value) in [
            ("password", hop.clear_password, hop.password.as_deref()),
            (
                "passphrase",
                hop.clear_passphrase,
                hop.passphrase.as_deref(),
            ),
            (
                "privateKey",
                hop.clear_private_key,
                hop.private_key.as_deref(),
            ),
        ] {
            if clear || value == Some("") {
                set_jump_secret_flag(&mut stored, field, false);
            } else if value.is_some() {
                set_jump_secret_flag(&mut stored, field, true);
            }
            if clear || value.is_some() {
                changes.push(SecretChange {
                    name: jump_secret_name(connection_id, &identity, field),
                    label: format!("Jump host {} {field}", index + 1),
                    clear,
                    value: value.map(str::to_string),
                });
            }
        }
        normalized.push(stored);
    }
    (normalized, changes)
}

/// Restore hop credential flags from the pre-save profile after a failed
/// credential write, matching hops by identity rather than position.
fn set_jump_flags_from_previous(hop: &mut JumpHost, previous: &ConnectionProfile) {
    let identity = jump_identity(&hop.host, &hop.username, hop.port);
    let prior = previous
        .jump
        .iter()
        .find(|value| jump_identity(&value.host, &value.username, value.port) == identity);
    hop.has_password = prior.is_some_and(|value| value.has_password);
    hop.has_passphrase = prior.is_some_and(|value| value.has_passphrase);
    hop.has_private_key = prior.is_some_and(|value| value.has_private_key);
}

/// Delete credentials of hops that disappeared from the profile. Best-effort:
/// the configuration no longer references them, and a failing cleanup must not
/// fail a save that already committed.
fn cleanup_removed_jump_secrets(
    secret_dir: &Path,
    connection_id: &str,
    previous: Option<&ConnectionProfile>,
    profile: &ConnectionProfile,
) {
    let Some(previous) = previous else {
        return;
    };
    let retained = profile
        .jump
        .iter()
        .map(|hop| jump_identity(&hop.host, &hop.username, hop.port))
        .collect::<HashSet<_>>();
    let mut removed = HashSet::new();
    for hop in &previous.jump {
        let identity = jump_identity(&hop.host, &hop.username, hop.port);
        if retained.contains(&identity) || !removed.insert(identity.clone()) {
            continue;
        }
        for field in SECRET_FIELDS {
            let _ = delete_named_secret(
                secret_dir,
                &jump_secret_name(connection_id, &identity, field),
            );
        }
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

fn restore_secrets(
    secret_dir: &Path,
    snapshots: &[(String, Option<String>)],
) -> Result<(), String> {
    let mut failures = Vec::new();
    for (name, snapshot) in snapshots {
        let result = match snapshot {
            Some(value) => save_named_secret(secret_dir, name, false, Some(value)),
            None => save_named_secret(secret_dir, name, true, None),
        };
        if let Err(error) = result {
            failures.push(format!("{name}: {error}"));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

/// Signature of `config.json`, or `None` when it does not exist. A missing file
/// is not an inspection error; any other failure is, because it prevents us from
/// deciding whether the in-memory configuration is still current.
///
/// The file is small, so hashing it on every `store()` lookup is cheaper than
/// ever serving a stale host and avoids the mtime-resolution trap entirely.
fn file_signature(path: &Path) -> Result<Option<FileSignature>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(FileSignature {
            len: bytes.len() as u64,
            digest: Sha256::digest(&bytes).into(),
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "Could not read configuration {}: {error}",
            path.display()
        )),
    }
}

fn commit_file(path: &Path, data: &StoreData) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(data)
        .map_err(|error| format!("Could not serialize configuration: {error}"))?;
    let tmp = path.with_extension("json.tmp");
    let result = (|| -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        // config.json can contain host names, user names and forwarding rules;
        // on Unix it must never be group- or world-readable.
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .open(&tmp)
            .map_err(|error| format!("Could not write configuration: {error}"))?;
        #[cfg(unix)]
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Could not restrict configuration: {error}"))?;
        file.write_all(&json)
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("Could not write configuration: {error}"))?;
        drop(file);
        // rename replaces an existing file atomically on supported platforms;
        // never remove the destination first (that creates a data-loss window).
        fs::rename(&tmp, path)
            .map_err(|error| format!("Could not commit configuration: {error}"))?;
        // A pre-existing config.json may have been created with a broader mode;
        // the rename preserves the temporary file's mode, but make it explicit.
        #[cfg(unix)]
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Could not restrict configuration: {error}"))?;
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

/// Hop credentials are namespaced by the hop identity instead of its index, so
/// reordering hops keeps their secrets and renaming a hop starts fresh (and
/// leaves the old entry for the best-effort cleanup).
fn jump_secret_name(connection_id: &str, identity: &str, field: &str) -> String {
    format!("srs-tauri:connection:{connection_id}:jump:{identity}:{field}")
}

fn normalized_port(port: u16) -> u16 {
    if port == 0 {
        22
    } else {
        port
    }
}

/// Canonical host used for hop identity and self-loop/duplicate checks: trim,
/// drop IPv6 brackets, compress IPv6 literals and lower-case host names.
fn canonical_host(host: &str) -> String {
    let trimmed = host.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(trimmed);
    if let Ok(address) = unbracketed.parse::<std::net::Ipv6Addr>() {
        return address.to_string();
    }
    unbracketed.to_ascii_lowercase()
}

/// Stable per-hop credential identity:
/// `sha256(lower(username)@canonical_host:port)` truncated to 16 bytes (hex).
fn jump_identity(host: &str, username: &str, port: u16) -> String {
    let canonical = format!(
        "{}@{}:{}",
        username.trim().to_lowercase(),
        canonical_host(host),
        normalized_port(port)
    );
    let digest = Sha256::digest(canonical.as_bytes());
    let mut identity = String::with_capacity(32);
    for byte in digest.iter().take(16) {
        identity.push_str(&format!("{byte:02x}"));
    }
    identity
}

/// Secret helpers resolve the overflow directory from the calling store, so a
/// second store (tests, a second profile directory) never reads or deletes a
/// blob owned by another one.
fn save_named_secret(
    secret_dir: &Path,
    name: &str,
    clear: bool,
    value: Option<&str>,
) -> Result<(), String> {
    let secret = credential_store::user_secret_in(secret_dir, name)?;
    if clear || value == Some("") {
        credential_store::delete(&secret)
    } else if let Some(value) = value {
        credential_store::set(&secret, value)
    } else {
        Ok(())
    }
}

fn read_named_secret(secret_dir: &Path, name: &str) -> Result<Option<String>, String> {
    credential_store::get_optional(&credential_store::user_secret_in(secret_dir, name)?)
}

fn delete_named_secret(secret_dir: &Path, name: &str) -> Result<(), String> {
    credential_store::delete(&credential_store::user_secret_in(secret_dir, name)?)
}

#[cfg(test)]
fn secret_exists(secret_dir: &Path, id: &str, field: &str) -> Result<bool, String> {
    Ok(read_named_secret(secret_dir, &secret_name(id, field))?.is_some())
}

fn validate_profile_input(
    input: &ConnectionInput,
    previous: Option<&ConnectionProfile>,
) -> Result<(), String> {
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
    validate_jump_hosts(input, previous)?;
    validate_forwards(input.forwards.as_deref().unwrap_or(&[]))
}

const MAX_JUMP_HOSTS: usize = 4;

/// One ProxyJump hop reduced to the fields the chain checks need. `key_len`
/// bounds inline key material, `has_key_material` says whether a key path or
/// content is present, and `retained_key` says whether a key saved by an
/// earlier profile may satisfy a key hop (save path only).
struct JumpChainHop<'a> {
    host: &'a str,
    port: u16,
    username: &'a str,
    auth_type: &'a str,
    key_len: usize,
    has_key_material: bool,
    retained_key: bool,
}

/// Validate a ProxyJump chain against its target: hop count, per-hop fields,
/// key material, self-loops and adjacent duplicates. Both the save path and
/// the connect path use this so a chain that was never persisted is rejected
/// with the same rules.
///
/// Adjacent duplicates compare the hop credential identity (canonical host,
/// port, lower-case username): two users on the same jump host are distinct
/// hops, while repeating the same login is useless. The target self-loop stays
/// host/port only, because the target's username does not make a hop safe.
fn validate_jump_chain(
    target_host: &str,
    target_port: u16,
    hops: &[JumpChainHop<'_>],
) -> Result<(), String> {
    if hops.len() > MAX_JUMP_HOSTS {
        return Err(format!(
            "ProxyJump chain must not exceed {MAX_JUMP_HOSTS} hops"
        ));
    }
    let target_host = canonical_host(target_host);
    let mut previous_identity: Option<(String, u16, String)> = None;
    for (index, hop) in hops.iter().enumerate() {
        let number = index + 1;
        if hop.host.trim().is_empty() || hop.username.trim().is_empty() {
            return Err(format!(
                "Jump host {number}: host and username must not be empty"
            ));
        }
        if hop.port == 0 {
            return Err(format!(
                "Jump host {number}: port must be between 1 and 65535"
            ));
        }
        if !matches!(hop.auth_type, "password" | "key" | "agent") {
            return Err(format!(
                "Jump host {number}: authentication type must be password, key, or agent"
            ));
        }
        if hop.key_len > 1024 * 1024 {
            return Err(format!(
                "Jump host {number}: private key content exceeds the 1 MiB limit"
            ));
        }
        if hop.auth_type == "key" && !hop.has_key_material && !hop.retained_key {
            return Err(format!(
                "Jump host {number}: private key path or key content is required"
            ));
        }
        let key = (canonical_host(hop.host), normalized_port(hop.port));
        if key.0 == target_host && key.1 == target_port {
            return Err(format!(
                "Jump host {number}: hop must not point at the connection target"
            ));
        }
        let identity = (key.0, key.1, hop.username.trim().to_lowercase());
        if previous_identity.as_ref() == Some(&identity) {
            return Err(format!("Jump host {number}: duplicate of the previous hop"));
        }
        previous_identity = Some(identity);
    }
    Ok(())
}

/// ProxyJump structure validation for a persisted profile. `previous` supplies
/// the stored `has_private_key` flag for key hops that rely on a retained
/// credential.
fn validate_jump_hosts(
    input: &ConnectionInput,
    previous: Option<&ConnectionProfile>,
) -> Result<(), String> {
    let hops = input
        .jump
        .iter()
        .map(|hop| JumpChainHop {
            host: &hop.host,
            port: hop.port,
            username: &hop.username,
            auth_type: &hop.auth_type,
            key_len: hop.private_key.as_ref().map_or(0, String::len),
            has_key_material: hop
                .private_key
                .as_deref()
                .is_some_and(|key| !key.is_empty())
                || !hop.private_key_path.trim().is_empty(),
            retained_key: !hop.clear_private_key
                && previous
                    .map(|profile| {
                        let identity = jump_identity(&hop.host, &hop.username, hop.port);
                        profile
                            .jump
                            .iter()
                            .filter(|value| {
                                jump_identity(&value.host, &value.username, value.port) == identity
                            })
                            .any(|value| value.has_private_key)
                    })
                    .unwrap_or(false),
        })
        .collect::<Vec<_>>();
    validate_jump_chain(&input.host, input.port, &hops)
}

/// Validate the hop chain of a connect request. A request may be built without
/// saving a profile first, so the connect path cannot rely on the save-time
/// checks alone. Hop credentials are already resolved by `connect_request`;
/// `has_private_key` therefore cannot stand in for missing key material.
pub(crate) fn validate_jump_connect_chain(
    target_host: &str,
    target_port: u16,
    jumps: &[JumpConnect],
) -> Result<(), String> {
    let hops = jumps
        .iter()
        .map(|jump| JumpChainHop {
            host: &jump.hop.host,
            port: jump.hop.port,
            username: &jump.hop.username,
            auth_type: &jump.hop.auth_type,
            key_len: jump.private_key.len(),
            has_key_material: !jump.private_key.is_empty()
                || !jump.hop.private_key_path.trim().is_empty(),
            retained_key: false,
        })
        .collect::<Vec<_>>();
    validate_jump_chain(target_host, target_port, &hops)
}

fn validate_forwards(forwards: &[ForwardDefinition]) -> Result<(), String> {
    for forward in forwards {
        if !matches!(forward.kind.as_str(), "local" | "remote" | "dynamic") {
            return Err("Forward type must be local, remote, or dynamic".into());
        }
        // A dynamic (-D) definition may leave the listen host empty, which the
        // backend resolves to the loopback default; local/remote binds always
        // need an explicit address.
        if forward.kind != "dynamic" && forward.bind_host.trim().is_empty() {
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
        // Follow-terminal state (M0) and the per-document Markdown mode map
        // reserved for the deferred M3 work. Both stay narrow booleans/maps;
        // no other preference keys are opened here.
        "followTerminal",
        "mdModeByPath",
        // AI provider metadata (never key material) and per-host AI policy.
        "ai.providers",
        "ai.hostPolicies",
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
            username: "user".into(),
            auth_type: "agent".into(),
            ..Default::default()
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_configuration_and_directories_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = test_dir("unix-permissions");
        let store = Store::new(&dir).expect("store must initialize");
        store
            .save_connection(input("conn-unix-permissions", "Permissions"))
            .expect("profile must save");

        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700, "data directory must be owner-only");
        assert_eq!(
            mode(&dir.join("secrets")),
            0o700,
            "secret directory must be owner-only"
        );
        assert_eq!(
            mode(&dir.join("config.json")),
            0o600,
            "config.json must be owner-only"
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn sensitive_setting_keys_are_rejected() {
        for key in [
            "password",
            "privateKey",
            "credentialValue",
            "apiSecret",
            "ai.apiKey",
            "ai.apiKeys",
            "ai.privateKey",
            "ai.password",
            "ai.token",
            "ai.providersKey",
            "ai.unknownSetting",
        ] {
            assert!(validate_setting_key(key).is_err(), "{key} must stay rejected");
        }
        for key in [
            "theme",
            "language",
            "layout",
            "recentFiles",
            "activeSessions",
            "followTerminal",
            "mdModeByPath",
            "ai.providers",
            "ai.hostPolicies",
        ] {
            assert!(validate_setting_key(key).is_ok(), "{key} must be allowed");
        }
    }

    #[test]
    fn ai_settings_round_trip_and_reject_credential_keys() {
        let dir = test_dir("ai-settings");
        let store = Store::new(&dir).expect("store must initialize");
        let providers = serde_json::json!([{
            "id": "local-llm",
            "displayName": "Local LLM",
            "baseUrl": "http://127.0.0.1:11434/v1",
            "model": "qwen-test",
            "timeoutMs": 30000,
            "hasApiKey": false
        }]);
        store
            .set_setting("ai.providers", providers.clone())
            .expect("ai.providers must be allowed");
        assert_eq!(
            store.get_setting("ai.providers", Value::Null).unwrap(),
            providers
        );
        store
            .set_setting("ai.hostPolicies", serde_json::json!({ "host-a": "disabled" }))
            .expect("ai.hostPolicies must be allowed");
        assert_eq!(
            store.get_setting("ai.hostPolicies", Value::Null).unwrap(),
            serde_json::json!({ "host-a": "disabled" })
        );
        for key in [
            "ai.apiKey",
            "apiKey",
            "privateKey",
            "password",
            "ai.hostPolicySecrets",
        ] {
            assert!(store.set_setting(key, Value::String("secret".into())).is_err());
            assert!(store.get_setting(key, Value::Null).is_err());
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn follow_terminal_setting_round_trips_and_stays_whitelisted() {
        let dir = test_dir("follow-terminal-setting");
        let store = Store::new(&dir).expect("store must initialize");
        store
            .set_setting("followTerminal", Value::Bool(true))
            .expect("followTerminal must be allowed");
        assert_eq!(
            store
                .get_setting("followTerminal", Value::Bool(false))
                .unwrap(),
            Value::Bool(true)
        );
        store
            .set_setting("mdModeByPath", serde_json::json!({ "/a.md": "preview" }))
            .expect("mdModeByPath must be allowed");
        assert_eq!(
            store
                .get_setting("mdModeByPath", Value::Null)
                .unwrap()
                .as_object()
                .map(|map| map.len()),
            Some(1)
        );
        // The new keys must not widen the whitelist to credential fields.
        assert!(store.set_setting("password", Value::Bool(true)).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn profile_validation_rejects_unknown_policies() {
        let mut input = input("validation", "Validation");
        input.auth_type = "password".into();
        input.host_key_policy = "ask".into();
        assert!(validate_profile_input(&input, None).is_err());
        input.host_key_policy = "tofu".into();
        input.private_key = Some("x".repeat(1024 * 1024 + 1));
        assert!(validate_profile_input(&input, None)
            .unwrap_err()
            .contains("1 MiB limit"));
    }

    #[test]
    fn dynamic_forwards_save_without_a_destination_but_local_and_remote_do_not() {
        let dir = test_dir("forward-dest");
        let store = Store::new(&dir).expect("store must initialize");
        let id = "conn-forward-dest";
        store.save_connection(input(id, "Forwards")).unwrap();

        // The renderer submits -D rows without `destHost`/`destPort`.
        let dynamic: Vec<ForwardDefinition> = serde_json::from_value(serde_json::json!([{
            "id": "fwd-dynamic",
            "type": "dynamic",
            "bindHost": "127.0.0.1",
            "bindPort": 1080,
            "group": ""
        }]))
        .expect("dynamic forward payload must deserialize");
        let saved = store
            .save_forwards(id, dynamic)
            .expect("a dynamic forward needs no destination");
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].kind, "dynamic");
        assert_eq!(store.get_profile(id).unwrap().forwards, saved);

        // local/remote still carry a real destination and keep requiring it.
        for kind in ["local", "remote"] {
            let missing: Vec<ForwardDefinition> = serde_json::from_value(serde_json::json!([{
                "id": format!("fwd-{kind}"),
                "type": kind,
                "bindHost": "127.0.0.1",
                "bindPort": 8080,
                "group": ""
            }]))
            .expect("missing destination must deserialize so validation can reject it");
            assert!(missing[0].dest_host.is_empty() && missing[0].dest_port == 0);
            let error = store
                .save_forwards(id, missing)
                .expect_err("a local/remote forward without a destination must be rejected");
            assert!(
                error.contains("Forward destination host and port are required"),
                "unexpected error for {kind}: {error}"
            );
        }
        assert_eq!(store.get_profile(id).unwrap().forwards, saved);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_second_store_sees_connections_saved_by_the_first() {
        let dir = test_dir("reload-shared-save");
        let first = Store::new(&dir).expect("store must initialize");
        let second = Store::new(&dir).expect("store must initialize");
        assert!(second.list_connections().unwrap().is_empty());

        first
            .save_connection(input("conn-reload-save", "Reload save"))
            .expect("save must succeed");
        second
            .reload_if_changed()
            .expect("reload must succeed after a save");

        let seen = second.list_connections().expect("list must succeed");
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].id, "conn-reload-save");
        assert_eq!(seen[0].name, "Reload save");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reload_picks_up_an_edited_host_address() {
        let dir = test_dir("reload-shared-edit");
        let writer = Store::new(&dir).expect("store must initialize");
        writer
            .save_connection(input("conn-reload-edit", "Reload edit"))
            .expect("save must succeed");
        // The long-running reader loaded before the edit, like `srsd` at start.
        let reader = Store::new(&dir).expect("store must initialize");
        assert_eq!(
            reader.get_profile("conn-reload-edit").unwrap().host,
            "example.com"
        );

        let mut edited = input("conn-reload-edit", "Reload edit");
        edited.host = "edited.example.com".into();
        writer.save_connection(edited).expect("edit must succeed");
        reader
            .reload_if_changed()
            .expect("reload must succeed after an edit");

        assert_eq!(
            reader.get_profile("conn-reload-edit").unwrap().host,
            "edited.example.com"
        );
        // The connect request is what the agent actually dials.
        assert_eq!(
            reader.connect_request("conn-reload-edit").unwrap().host,
            "edited.example.com"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reload_clears_connections_after_configuration_is_deleted() {
        let dir = test_dir("reload-shared-delete");
        let writer = Store::new(&dir).expect("store must initialize");
        writer
            .save_connection(input("conn-reload-delete", "Reload delete"))
            .expect("save must succeed");
        let reader = Store::new(&dir).expect("store must initialize");
        assert!(reader.get_profile("conn-reload-delete").is_ok());

        // A deleted configuration means "no saved connections": keeping the
        // hosts would let the agent dial profiles the user removed.
        fs::remove_file(&writer.path).expect("configuration must exist");
        reader
            .reload_if_changed()
            .expect("a deleted configuration is not an error");
        assert!(reader.list_connections().unwrap().is_empty());
        assert!(reader.get_profile("conn-reload-delete").is_err());

        // The writer notices the deletion too, and a re-created configuration
        // is picked up again instead of being masked by the cleared signature.
        writer
            .reload_if_changed()
            .expect("reload after deletion must succeed");
        writer
            .save_connection(input("conn-reload-back", "Back"))
            .expect("save must recreate the configuration");
        reader
            .reload_if_changed()
            .expect("reload must succeed after the file reappears");
        let seen = reader.list_connections().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].id, "conn-reload-back");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reload_rejects_corrupt_configuration_without_discarding_memory() {
        let dir = test_dir("reload-corrupt");
        let writer = Store::new(&dir).expect("store must initialize");
        writer
            .save_connection(input("conn-reload-corrupt", "Corrupt"))
            .expect("save must succeed");
        let reader = Store::new(&dir).expect("store must initialize");
        assert!(reader.get_profile("conn-reload-corrupt").is_ok());

        // A hand-edited or truncated file must never be applied silently.
        fs::write(&writer.path, b"{\"connections\": [ truncated")
            .expect("corrupt configuration must be written");
        let error = reader
            .reload_if_changed()
            .expect_err("a corrupt configuration must be an error");
        assert!(
            error.contains("Could not parse configuration"),
            "unexpected error: {error}"
        );
        // The previous snapshot stays usable instead of becoming empty.
        assert_eq!(
            reader.get_profile("conn-reload-corrupt").unwrap().name,
            "Corrupt"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn reload_without_a_disk_change_keeps_the_loaded_snapshot() {
        let dir = test_dir("reload-unchanged");
        let writer = Store::new(&dir).expect("store must initialize");
        writer
            .save_connection(input("conn-reload-same", "Same"))
            .expect("save must succeed");
        let reader = Store::new(&dir).expect("store must initialize");
        reader
            .reload_if_changed()
            .expect("first reload must succeed");
        let before = reader.list_connections().unwrap();
        reader
            .reload_if_changed()
            .expect("an unchanged signature must reload without error");
        assert_eq!(reader.list_connections().unwrap(), before);
        let _ = fs::remove_dir_all(dir);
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
        assert!(!secret_exists(store.secret_dir(), &id, "password").unwrap());
        assert!(!secret_exists(store.secret_dir(), &id, "privateKey").unwrap());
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
        assert!(!secret_exists(store.secret_dir(), &id, "password").unwrap());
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
        assert!(!secret_exists(store.secret_dir(), &id, "privateKey").unwrap());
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
        assert!(!secret_exists(store.secret_dir(), &id, "password").unwrap());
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
        assert!(secret_exists(store.secret_dir(), &id, "password").unwrap());

        // The renderer's clear checkbox sends `password: null`, which bridge.js
        // turns into `clearPassword`; the profile must stop advertising the
        // credential and the keyring entry must be gone.
        let mut cleared = input(&id, "Clear test");
        cleared.auth_type = "password".into();
        cleared.clear_password = true;
        let profile = store.save_connection(cleared).expect("clear must save");
        assert!(!profile.has_password);
        assert!(!secret_exists(store.secret_dir(), &id, "password").unwrap());
        assert!(store.connect_request(&id).unwrap().password.is_empty());
        let persisted = Store::new(&dir)
            .unwrap()
            .get_profile(&id)
            .expect("cleared profile must persist");
        assert!(!persisted.has_password);
        let _ = fs::remove_dir_all(dir);
    }

    fn hop(host: &str, port: u16, username: &str) -> JumpHostInput {
        JumpHostInput {
            host: host.into(),
            port,
            username: username.into(),
            ..Default::default()
        }
    }

    fn jump_secret(secret_dir: &Path, id: &str, hop: &JumpHost, field: &str) -> Option<String> {
        read_named_secret(
            secret_dir,
            &jump_secret_name(
                id,
                &jump_identity(&hop.host, &hop.username, hop.port),
                field,
            ),
        )
        .expect("hop secret must be readable")
    }

    #[test]
    fn jump_credentials_round_trip_without_leaking_into_configuration() {
        let id = format!("conn-jump-{}-{}", std::process::id(), now_millis());
        let dir = test_dir("jump-secrets");
        let store = Store::new(&dir).expect("store must initialize");
        let mut candidate = input(&id, "Jump test");
        let mut password_hop = hop("bastion.example.com", 2222, "jump");
        password_hop.password = Some("srs-jump-password".into());
        let mut key_hop = hop("keyed.example.com", 22, "keyuser");
        key_hop.auth_type = "key".into();
        key_hop.private_key_path = "C:\\keys\\jump_key".into();
        key_hop.passphrase = Some("srs-jump-passphrase".into());
        candidate.jump = vec![password_hop, key_hop];
        let saved = store
            .save_connection(candidate)
            .expect("jump profile must save");
        assert!(saved.jump[0].has_password);
        assert!(!saved.jump[0].has_passphrase);
        assert_eq!(saved.jump[0].agent, "");
        assert!(saved.jump[1].has_passphrase);
        // A path-based key stores no credential content.
        assert!(!saved.jump[1].has_private_key);
        assert_eq!(saved.jump[1].auth_type, "key");

        let config = fs::read_to_string(&store.path).expect("configuration must exist");
        assert!(!config.contains("srs-jump-password"));
        assert!(!config.contains("srs-jump-passphrase"));
        let value: Value = serde_json::from_str(&config).expect("configuration must parse");
        let stored_hop = &value["connections"][0]["jump"][0];
        assert_eq!(stored_hop["hasPassword"], true);
        assert!(stored_hop.get("password").is_none());
        assert!(stored_hop.get("passphrase").is_none());
        assert!(stored_hop.get("privateKey").is_none());

        let request = store
            .connect_request(&id)
            .expect("connect request must load");
        assert_eq!(request.jump.len(), 2);
        assert_eq!(request.jump[0].hop.host, "bastion.example.com");
        assert_eq!(request.jump[0].password, "srs-jump-password");
        assert_eq!(request.jump[1].passphrase, "srs-jump-passphrase");
        assert!(request.jump[1].private_key.is_empty());

        // A restart rebuilds the same request from config.json + credentials.
        let reopened = Store::new(&dir).expect("store must reopen");
        let request = reopened
            .connect_request(&id)
            .expect("request must survive restart");
        assert_eq!(request.jump[0].password, "srs-jump-password");
        assert_eq!(request.jump[1].passphrase, "srs-jump-passphrase");

        assert!(reopened
            .delete_connection(&id)
            .expect("delete must succeed"));
        for hop in &saved.jump {
            for field in SECRET_FIELDS {
                assert_eq!(
                    jump_secret(store.secret_dir(), &id, hop, field),
                    None,
                    "{field} survived delete"
                );
            }
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn jump_credentials_are_kept_cleared_and_removed_by_identity() {
        let id = format!("conn-jump-life-{}-{}", std::process::id(), now_millis());
        let dir = test_dir("jump-lifecycle");
        let store = Store::new(&dir).expect("store must initialize");
        let mut candidate = input(&id, "Jump lifecycle");
        let mut first = hop("bastion.example.com", 22, "jump");
        first.password = Some("srs-hop-password".into());
        candidate.jump = vec![first];
        let saved = store.save_connection(candidate).expect("hop must save");
        assert!(saved.jump[0].has_password);

        // Re-saving the same hop without secret fields keeps the stored value.
        let mut unchanged = input(&id, "Jump lifecycle");
        unchanged.jump = vec![hop("bastion.example.com", 22, "jump")];
        let profile = store
            .save_connection(unchanged)
            .expect("unchanged hop must save");
        assert!(profile.jump[0].has_password);
        assert_eq!(
            store.connect_request(&id).unwrap().jump[0].password,
            "srs-hop-password"
        );

        // Hops are keyed by identity, not index: reordering keeps credentials.
        let mut other = hop("other.example.com", 22, "other");
        other.password = Some("srs-other-password".into());
        let mut reordered = input(&id, "Jump lifecycle");
        reordered.jump = vec![other, hop("bastion.example.com", 22, "jump")];
        let profile = store.save_connection(reordered).expect("reorder must save");
        assert!(profile.jump[0].has_password);
        assert!(profile.jump[1].has_password);
        let request = store.connect_request(&id).unwrap();
        assert_eq!(request.jump[0].password, "srs-other-password");
        assert_eq!(request.jump[1].password, "srs-hop-password");

        // Renaming the hop starts a new identity; the disappeared hop's secret
        // is cleaned up best-effort.
        let old_hop = profile.jump[1].clone();
        let mut renamed = input(&id, "Jump lifecycle");
        renamed.jump = vec![
            hop("other.example.com", 22, "other"),
            hop("bastion.example.com", 22, "ops"),
        ];
        let profile = store.save_connection(renamed).expect("rename must save");
        assert!(profile.jump[0].has_password);
        assert!(
            !profile.jump[1].has_password,
            "a renamed hop is a new identity"
        );
        assert_eq!(
            jump_secret(store.secret_dir(), &id, &old_hop, "password"),
            None
        );
        assert!(store.connect_request(&id).unwrap().jump[1]
            .password
            .is_empty());

        // The clear flag removes a credential just like an explicit empty value.
        let mut cleared = input(&id, "Jump lifecycle");
        let mut cleared_hop = hop("other.example.com", 22, "other");
        cleared_hop.clear_password = true;
        cleared.jump = vec![cleared_hop, hop("bastion.example.com", 22, "ops")];
        let profile = store.save_connection(cleared).expect("clear must save");
        assert!(!profile.jump[0].has_password);
        assert_eq!(
            jump_secret(store.secret_dir(), &id, &profile.jump[0], "password"),
            None
        );

        let mut empty = input(&id, "Jump lifecycle");
        let mut empty_hop = hop("bastion.example.com", 22, "ops");
        empty_hop.password = Some("srs-temporary".into());
        empty.jump = vec![empty_hop];
        let profile = store
            .save_connection(empty)
            .expect("temporary hop must save");
        assert!(profile.jump[0].has_password);
        let removed_hop = profile.jump[0].clone();

        // Dropping every hop removes the orphaned hop credentials.
        let mut without_hops = input(&id, "Jump lifecycle");
        without_hops.jump = Vec::new();
        let profile = store
            .save_connection(without_hops)
            .expect("hop removal must save");
        assert!(profile.jump.is_empty());
        assert_eq!(
            jump_secret(store.secret_dir(), &id, &removed_hop, "password"),
            None
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn key_hops_accept_a_retained_private_key() {
        let id = format!("conn-jump-key-{}-{}", std::process::id(), now_millis());
        let dir = test_dir("jump-retained-key");
        let store = Store::new(&dir).expect("store must initialize");
        let mut candidate = input(&id, "Key hop");
        let mut key_hop = hop("bastion.example.com", 22, "jump");
        key_hop.auth_type = "key".into();
        key_hop.private_key = Some(
            "-----BEGIN OPENSSH PRIVATE KEY-----\nplaceholder\n-----END OPENSSH PRIVATE KEY-----\n"
                .into(),
        );
        candidate.jump = vec![key_hop];
        let saved = store.save_connection(candidate).expect("key hop must save");
        assert!(saved.jump[0].has_private_key);

        // The following save omits the key material; the stored credential keeps
        // the hop usable and validation must accept it.
        let mut update = input(&id, "Key hop");
        let mut key_hop = hop("bastion.example.com", 22, "jump");
        key_hop.auth_type = "key".into();
        update.jump = vec![key_hop];
        let profile = store
            .save_connection(update)
            .expect("a retained key must satisfy validation");
        assert!(profile.jump[0].has_private_key);
        assert!(store.connect_request(&id).unwrap().jump[0]
            .private_key
            .starts_with("-----BEGIN"));
        store.delete_connection(&id).expect("delete must succeed");
        assert_eq!(
            jump_secret(store.secret_dir(), &id, &profile.jump[0], "privateKey"),
            None
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn jump_validation_rejects_unusable_chains() {
        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = (1..=5)
            .map(|index| hop(&format!("hop{index}.example.com"), 22, "jump"))
            .collect();
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("must not exceed"));

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![hop("EXAMPLE.com", 22, "jump")];
        let error = validate_profile_input(&candidate, None).unwrap_err();
        assert!(error.contains("Jump host 1"), "{error}");
        assert!(error.contains("target"), "{error}");

        // IPv6 loop detection compares canonical addresses, not spellings.
        let mut candidate = input("validation-jump", "Validation jump");
        candidate.host = "::1".into();
        candidate.jump = vec![hop("[::1]", 22, "jump")];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("target"));

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![hop("::2", 22, "jump"), hop("[0:0:0:0:0:0:0:2]", 22, "jump")];
        let error = validate_profile_input(&candidate, None).unwrap_err();
        assert!(error.contains("Jump host 2"), "{error}");
        assert!(error.contains("duplicate"), "{error}");

        // Adjacent hops on the same host/port are distinct identities when the
        // login user differs (host names are canonicalized, users lower-cased).
        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![
            hop("bastion.example.com", 22, "alice"),
            hop("BASTION.example.com", 22, "bob"),
        ];
        assert!(validate_profile_input(&candidate, None).is_ok());

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![
            hop("bastion.example.com", 22, "alice"),
            hop("bastion.example.com", 22, "ALICE"),
        ];
        let error = validate_profile_input(&candidate, None).unwrap_err();
        assert!(error.contains("Jump host 2"), "{error}");
        assert!(error.contains("duplicate"), "{error}");

        // The target self-loop ignores the username: a hop may not point at the
        // target endpoint even under a different login user.
        let mut candidate = input("validation-jump", "Validation jump");
        candidate.host = "target.example.com".into();
        candidate.jump = vec![hop("target.example.com", 22, "other-user")];
        let error = validate_profile_input(&candidate, None).unwrap_err();
        assert!(error.contains("Jump host 1"), "{error}");
        assert!(error.contains("target"), "{error}");

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![hop("", 22, "jump")];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("Jump host 1"));

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![hop("bastion.example.com", 22, "")];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("Jump host 1"));

        let mut candidate = input("validation-jump", "Validation jump");
        candidate.jump = vec![hop("bastion.example.com", 0, "jump")];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("Jump host 1"));

        let mut candidate = input("validation-jump", "Validation jump");
        let mut bad_auth = hop("bastion.example.com", 22, "jump");
        bad_auth.auth_type = "token".into();
        candidate.jump = vec![bad_auth];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("Jump host 1"));

        let mut candidate = input("validation-jump", "Validation jump");
        let mut key_hop = hop("bastion.example.com", 22, "jump");
        key_hop.auth_type = "key".into();
        candidate.jump = vec![key_hop];
        assert!(validate_profile_input(&candidate, None)
            .unwrap_err()
            .contains("Jump host 1"));
    }

    #[test]
    fn legacy_jump_configuration_deserializes_with_new_fields_defaulted() {
        let dir = test_dir("legacy-jump");
        fs::create_dir_all(&dir).expect("test directory must be creatable");
        let legacy = serde_json::json!({
            "connections": [{
                "id": "conn-legacy",
                "name": "Legacy",
                "host": "target.example.com",
                "port": 22,
                "username": "deploy",
                "authType": "password",
                "jump": [{
                    "host": "bastion.example.com",
                    "port": 2222,
                    "username": "jump",
                    "authType": "key",
                    "privateKeyPath": "C:\\keys\\id_ed25519"
                }]
            }],
            "settings": {}
        });
        fs::write(
            dir.join("config.json"),
            serde_json::to_vec_pretty(&legacy).expect("legacy configuration must serialize"),
        )
        .expect("legacy configuration must be written");

        let store = Store::new(&dir).expect("legacy configuration must load");
        let profile = store.get_profile("conn-legacy").expect("profile must load");
        assert_eq!(profile.jump.len(), 1);
        let hop = &profile.jump[0];
        assert_eq!(hop.agent, "");
        assert!(!hop.has_password);
        assert!(!hop.has_passphrase);
        assert!(!hop.has_private_key);

        let request = store
            .connect_request("conn-legacy")
            .expect("request must load");
        assert_eq!(request.jump.len(), 1);
        assert_eq!(request.jump[0].hop.auth_type, "key");
        assert_eq!(request.jump[0].hop.private_key_path, "C:\\keys\\id_ed25519");
        assert!(request.jump[0].password.is_empty());
        assert!(request.jump[0].private_key.is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}
