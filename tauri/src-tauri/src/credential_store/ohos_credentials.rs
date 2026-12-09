//! Sandbox credential store for HarmonyOS.
//!
//! HarmonyOS HAPs have no desktop keyring (and the Linux Secret Service path
//! must never be used there). Entries are persisted as one AES-256-GCM blob in
//! the app-private data directory. The wrapping key is a random 256-bit key in
//! a 0600 file beside it. This keeps secrets encrypted at rest and isolated to
//! the HAP sandbox; moving the wrapping key into HUKS is a device-phase
//! upgrade and does not change the on-disk entry format.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

use base64::Engine as _;
use keyring_core::api::{CredentialApi, CredentialStoreApi};
use keyring_core::{Entry, Error, Result};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};

const MAGIC: &[u8; 6] = b"SRSOH1";
const AAD: &[u8] = b"srs-ohos-credentials-v1";
const KEY_LEN: usize = 32;
const TAG_LEN: usize = 16;
const KEY_FILE: &str = "ohos-credentials.key";
const DATA_FILE: &str = "ohos-credentials.bin";

pub(crate) struct Store {
    id: String,
    dir: PathBuf,
    key: [u8; KEY_LEN],
    entries: Mutex<BTreeMap<String, String>>,
    self_ref: Mutex<Weak<Store>>,
}

impl Store {
    pub(crate) fn new(dir: PathBuf) -> std::result::Result<Arc<Self>, String> {
        fs::create_dir_all(&dir).map_err(|error| {
            format!(
                "Could not create HarmonyOS credential directory {}: {error}",
                dir.display()
            )
        })?;
        // The HAP sandbox already isolates this directory; chmod is best-effort
        // because HarmonyOS may accept the call without changing the mode.
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        let key = load_or_create_key(&dir)?;
        let entries = read_entries(&dir, &key)?;
        Ok(Arc::new_cyclic(|weak| Self {
            id: format!("ohos-sandbox-v1:{}", dir.display()),
            dir,
            key,
            entries: Mutex::new(entries),
            self_ref: Mutex::new(weak.clone()),
        }))
    }

    fn strong_ref(&self) -> Result<Arc<Store>> {
        self.self_ref
            .lock()
            .map_err(|_| store_error("HarmonyOS credential store lock is poisoned"))?
            .upgrade()
            .ok_or_else(|| store_error("HarmonyOS credential store is no longer alive"))
    }

    fn read(&self, identity: &str) -> Result<Option<Vec<u8>>> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| store_error("HarmonyOS credential store lock is poisoned"))?;
        match entries.get(identity) {
            Some(encoded) => base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map(Some)
                .map_err(|error| store_error(format!("Stored secret is not valid base64: {error}"))),
            None => Ok(None),
        }
    }

    fn write(&self, identity: &str, secret: &[u8]) -> Result<()> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| store_error("HarmonyOS credential store lock is poisoned"))?;
        entries.insert(
            identity.to_string(),
            base64::engine::general_purpose::STANDARD.encode(secret),
        );
        write_entries(&self.dir, &self.key, &entries)
    }

    fn remove(&self, identity: &str) -> Result<()> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| store_error("HarmonyOS credential store lock is poisoned"))?;
        if entries.remove(identity).is_none() {
            return Err(Error::NoEntry);
        }
        write_entries(&self.dir, &self.key, &entries)
    }
}

impl CredentialStoreApi for Store {
    fn vendor(&self) -> String {
        "SSH Remote Studio HarmonyOS sandbox store".to_string()
    }

    fn id(&self) -> String {
        self.id.clone()
    }

    fn build(
        &self,
        service: &str,
        user: &str,
        modifiers: Option<&std::collections::HashMap<&str, &str>>,
    ) -> Result<Entry> {
        if modifiers.is_some_and(|mods| !mods.is_empty()) {
            return Err(Error::NotSupportedByStore(
                "The HarmonyOS credential store does not support entry modifiers".to_string(),
            ));
        }
        Ok(Entry::new_with_credential(Arc::new(OhosCredential {
            store: self.strong_ref()?,
            service: service.to_string(),
            user: user.to_string(),
        })))
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

/// Each entry keeps the store alive independently, so an entry can outlive the
/// temporary `&Store` used to build it.
struct OhosCredential {
    store: Arc<Store>,
    service: String,
    user: String,
}

impl OhosCredential {
    fn identity(&self) -> String {
        format!("{}\u{1f}{}", self.service, self.user)
    }

    fn store(&self) -> &Store {
        &self.store
    }
}

impl std::fmt::Debug for OhosCredential {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OhosCredential")
            .field("service", &self.service)
            .field("user", &self.user)
            .finish()
    }
}

impl CredentialApi for OhosCredential {
    fn set_secret(&self, secret: &[u8]) -> Result<()> {
        self.store().write(&self.identity(), secret)
    }

    fn get_secret(&self) -> Result<Vec<u8>> {
        self.store()
            .read(&self.identity())?
            .ok_or(Error::NoEntry)
    }

    fn delete_credential(&self) -> Result<()> {
        self.store().remove(&self.identity())
    }

    fn get_credential(&self) -> Result<Option<Arc<keyring_core::Credential>>> {
        Ok(None)
    }

    fn get_specifiers(&self) -> Option<(String, String)> {
        Some((self.service.clone(), self.user.clone()))
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}

fn load_or_create_key(dir: &Path) -> std::result::Result<[u8; KEY_LEN], String> {
    let path = dir.join(KEY_FILE);
    match fs::read(&path) {
        Ok(bytes) if bytes.len() == KEY_LEN => {
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&bytes);
            Ok(key)
        }
        Ok(_) => Err(format!(
            "The HarmonyOS credential key {} is corrupt (expected {KEY_LEN} bytes)",
            path.display()
        )),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => create_key(&path),
        Err(error) => Err(format!(
            "Could not read the HarmonyOS credential key {}: {error}",
            path.display()
        )),
    }
}

fn create_key(path: &Path) -> std::result::Result<[u8; KEY_LEN], String> {
    let mut key = [0u8; KEY_LEN];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "Could not generate the HarmonyOS credential key".to_string())?;
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
    {
        Ok(mut file) => {
            file.write_all(&key)
                .and_then(|_| file.sync_all())
                .map_err(|error| {
                    format!(
                        "Could not write the HarmonyOS credential key {}: {error}",
                        path.display()
                    )
                })?;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
            Ok(key)
        }
        // Two processes racing at first launch: the winner's key is the real
        // one, so read it back instead of generating a second key.
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => load_or_create_key(
            path.parent()
                .ok_or_else(|| "HarmonyOS credential key path has no directory".to_string())?,
        ),
        Err(error) => Err(format!(
            "Could not create the HarmonyOS credential key {}: {error}",
            path.display()
        )),
    }
}

fn read_entries(
    dir: &Path,
    key: &[u8; KEY_LEN],
) -> std::result::Result<BTreeMap<String, String>, String> {
    let path = dir.join(DATA_FILE);
    let blob = match fs::read(&path) {
        Ok(blob) => blob,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(error) => {
            return Err(format!(
                "Could not read the HarmonyOS credential store {}: {error}",
                path.display()
            ))
        }
    };
    let header = MAGIC.len() + NONCE_LEN;
    if blob.len() < header + TAG_LEN || &blob[..MAGIC.len()] != MAGIC {
        return Err(
            "The HarmonyOS credential store has an unsupported or truncated format".to_string(),
        );
    }
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&blob[MAGIC.len()..header]);
    let cipher = LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, key)
            .map_err(|_| "Could not initialize the HarmonyOS credential cipher".to_string())?,
    );
    let mut sealed = blob[header..].to_vec();
    let plain = cipher
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut sealed,
        )
        .map_err(|_| {
            "Could not decrypt the HarmonyOS credential store: the key is missing, the file was tampered with, or it belongs to another install"
                .to_string()
        })?;
    serde_json::from_slice(plain)
        .map_err(|error| format!("The HarmonyOS credential store is not valid JSON: {error}"))
}

fn write_entries(
    dir: &Path,
    key: &[u8; KEY_LEN],
    entries: &BTreeMap<String, String>,
) -> Result<()> {
    let json = serde_json::to_vec(entries)
        .map_err(|error| store_error(format!("Could not encode credentials: {error}")))?;
    let cipher = LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, key)
            .map_err(|_| store_error("Could not initialize the credential cipher"))?,
    );
    let mut nonce = [0u8; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| store_error("Could not generate a credential nonce"))?;
    let mut sealed = json;
    cipher
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut sealed,
        )
        .map_err(|_| store_error("Could not encrypt the credential store"))?;
    let mut blob = Vec::with_capacity(MAGIC.len() + NONCE_LEN + sealed.len());
    blob.extend_from_slice(MAGIC);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&sealed);

    let path = dir.join(DATA_FILE);
    let tmp = dir.join(format!("{DATA_FILE}.tmp"));
    let written = (|| -> std::result::Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|error| {
                format!(
                    "Could not write the HarmonyOS credential store {}: {error}",
                    tmp.display()
                )
            })?;
        file.write_all(&blob)
            .and_then(|_| file.sync_all())
            .map_err(|error| {
                format!(
                    "Could not write the HarmonyOS credential store {}: {error}",
                    tmp.display()
                )
            })?;
        drop(file);
        fs::rename(&tmp, &path).map_err(|error| {
            format!(
                "Could not commit the HarmonyOS credential store {}: {error}",
                path.display()
            )
        })
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written.map_err(store_error)
}

fn store_error(message: impl Into<String>) -> Error {
    Error::PlatformFailure(Box::new(std::io::Error::other(message.into())))
}