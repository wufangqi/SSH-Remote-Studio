#[cfg(target_env = "ohos")]
mod ohos_credentials;

#[cfg(windows)]
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, OnceLock};

#[cfg(target_os = "macos")]
use apple_native_keyring_store::keychain::Store;
#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
use dbus_secret_service_keyring_store::Store;
use keyring_core::{CredentialStore, Entry, Error as KeyringError};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use windows_native_keyring_store::Store;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

const USER_SERVICE: &str = "srs-tauri-user";
const HOSTKEY_SERVICE: &str = "srs-tauri-internal-hostkey";
// The 32-byte overflow master key is stored as 64 lowercase hex characters so
// every native store (including KDE Wallet, which only accepts UTF-8) can hold
// it. It is a fixed identity shared by every process of this app.
#[cfg(unix)]
const MASTER_SERVICE: &str = "srs-tauri-master";
#[cfg(unix)]
const MASTER_USER: &str = "overflow-v1";

// Windows generic credentials cap the blob at CRED_MAX_CREDENTIAL_BLOB_SIZE
// (5 * 512 bytes) and the Windows backend measures the UTF-16 encoding of a
// password. An unencrypted RSA-2048 OpenSSH private key is ~1800 characters,
// i.e. ~3600 UTF-16 bytes, so it can never fit and is kept in the DPAPI-
// protected overflow file instead.
#[cfg(windows)]
const PLATFORM_SECRET_LIMIT: usize = 2560;
// macOS Keychain and the Linux Secret Service accept larger values, but very
// large values are still kept out of the platform store. Unix overflow files
// are AES-256-GCM protected with a per-user master key held by the platform
// keyring.
#[cfg(not(windows))]
const PLATFORM_SECRET_LIMIT: usize = 2048;

static STORE: OnceLock<Arc<CredentialStore>> = OnceLock::new();
// The Windows backend documents that operations on the same credential from
// different threads are not reliably sequenced. Serialize every access.
static ACCESS_LOCK: StdMutex<()> = StdMutex::new(());
// Directory holding DPAPI-protected secrets that exceed the platform limit.
// Initialized from `Store::new(app_data_dir)`; NULL until then, in which case
// only the platform keyring is used.
static OVERFLOW_DIR: StdMutex<Option<PathBuf>> = StdMutex::new(None);

#[cfg(target_env = "ohos")]
fn configured_secret_dir() -> Result<PathBuf, String> {
    OVERFLOW_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
        .ok_or_else(|| "The HarmonyOS credential store is not configured yet".to_string())
}

/// A logical credential: the platform keyring entry plus the identity used to
/// derive its overflow file name.
pub(crate) struct Secret {
    entry: Entry,
    key: String,
    // A pinned directory is only used by tests, so a unit test can prove the
    // overflow round trip without depending on process-wide initialization.
    overflow_dir: Option<PathBuf>,
}

fn store() -> Result<Arc<CredentialStore>, String> {
    if let Some(store) = STORE.get() {
        return Ok(store.clone());
    }
    // Tests and the Linux smoke run need a store that exists without a live
    // desktop keyring. The switch is compiled into test/smoke builds only, so
    // a production binary can never silently fall back to mock storage.
    #[cfg(any(test, feature = "smoke-bin"))]
    if mock_keyring_requested() {
        let store: Arc<CredentialStore> = keyring_core::mock::Store::new()
            .map_err(|error| format!("Mock credential store unavailable: {error}"))?;
        let _ = STORE.set(store.clone());
        return Ok(store);
    }
    #[cfg(windows)]
    let store: Arc<CredentialStore> =
        Store::new().map_err(|error| format!("Credential Manager unavailable: {error}"))?;
    #[cfg(target_os = "macos")]
    let store: Arc<CredentialStore> =
        Store::new().map_err(|error| format!("macOS Keychain unavailable: {error}"))?;
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    let store: Arc<CredentialStore> =
        Store::new().map_err(|error| format!("Secret Service unavailable: {error}"))?;
    // HarmonyOS has no desktop keyring. The sandbox store keeps every entry
    // encrypted at rest; HUKS-backed key wrapping is the device-phase upgrade.
    #[cfg(target_env = "ohos")]
    let store: Arc<CredentialStore> = {
        let dir = configured_secret_dir()?;
        ohos_credentials::Store::new(dir)
            .map_err(|error| format!("HarmonyOS credential store unavailable: {error}"))?
    };
    let _ = STORE.set(store.clone());
    Ok(store)
}

#[cfg(any(test, feature = "smoke-bin"))]
fn mock_keyring_requested() -> bool {
    #[cfg(test)]
    if std::env::var_os("SRS_TAURI_TEST_MOCK_KEYRING").is_some_and(|value| !value.is_empty()) {
        return true;
    }
    #[cfg(feature = "smoke-bin")]
    if std::env::var_os("SRS_SMOKE_MOCK_KEYRING").is_some_and(|value| !value.is_empty()) {
        return true;
    }
    false
}

/// Windows opens every credential through the `target` modifier, which is what
/// keeps two services with the same name apart. The macOS Keychain and the
/// Linux Secret Service identify an item by service and user directly, so the
/// name becomes the user and no target (a Secret Service collection) is
/// requested.
#[cfg(windows)]
fn entry(service: &str, user: &str, target: &str) -> Result<Entry, String> {
    let modifiers = HashMap::from([("target", target)]);
    Entry::new_in_store_with_modifiers(&store()?, service, user, &modifiers)
        .map_err(|error| format!("Could not open credential: {error}"))
}

#[cfg(not(windows))]
fn entry(service: &str, _user: &str, name: &str) -> Result<Entry, String> {
    Entry::new_in_store(&store()?, service, name)
        .map_err(|error| format!("Could not open credential: {error}"))
}

fn access_lock() -> MutexGuard<'static, ()> {
    ACCESS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Point the encrypted overflow store at the application data directory. Called
/// once per process from `Store::new`; the app has exactly one configuration
/// store, so the last configured directory is the one used.
pub(crate) fn configure_overflow(dir: impl AsRef<Path>) {
    let mut configured = OVERFLOW_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *configured = Some(dir.as_ref().to_path_buf());
}

fn secret(service: &str, user: &str, name: &str) -> Result<Secret, String> {
    Ok(Secret {
        entry: entry(service, user, name)?,
        // The name alone is not unique across services (user secrets and pinned
        // host keys use different services), so include it in the identity.
        key: format!("{service}\u{1f}{name}"),
        overflow_dir: None,
    })
}

pub(crate) fn user_secret(name: &str) -> Result<Secret, String> {
    secret(USER_SERVICE, "password", name)
}

pub(crate) fn hostkey_secret(name: &str) -> Result<Secret, String> {
    secret(HOSTKEY_SERVICE, "hostkey", name)
}

/// Whether a value fits the platform credential blob after encoding. Windows
/// stores passwords as UTF-16, so the limit applies to the encoded length;
/// the macOS Keychain and the Linux Secret Service have no comparable cap, so
/// the 2048-byte threshold is measured in UTF-8 bytes.
#[cfg(windows)]
fn fits_platform_limit(value: &str) -> bool {
    value
        .encode_utf16()
        .count()
        .saturating_mul(2)
        .le(&PLATFORM_SECRET_LIMIT)
}

#[cfg(not(windows))]
fn fits_platform_limit(value: &str) -> bool {
    value.len() <= PLATFORM_SECRET_LIMIT
}

fn keyring_optional(secret: &Secret) -> Result<Option<String>, String> {
    match secret.entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(format!("Could not read credential: {error}")),
    }
}

fn overflow_dir(secret: &Secret) -> Option<PathBuf> {
    if let Some(dir) = &secret.overflow_dir {
        return Some(dir.clone());
    }
    OVERFLOW_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

fn overflow_path(secret: &Secret) -> Option<PathBuf> {
    let dir = overflow_dir(secret)?;
    let digest = Sha256::digest(secret.key.as_bytes());
    let mut name = String::with_capacity(64 + ".secret".len());
    for byte in digest {
        name.push_str(&format!("{byte:02x}"));
    }
    name.push_str(".secret");
    Some(dir.join(name))
}

fn overflow_read(secret: &Secret) -> Result<Option<String>, String> {
    let Some(path) = overflow_path(secret) else {
        return Ok(None);
    };
    let cipher = match fs::read(&path) {
        Ok(cipher) => cipher,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "Could not read encrypted secret {}: {error}",
                path.display()
            ))
        }
    };
    let plain = protect::unprotect(secret.key.as_bytes(), &cipher)?;
    String::from_utf8(plain)
        .map(Some)
        .map_err(|error| format!("Encrypted secret is not valid UTF-8: {error}"))
}

fn overflow_write(secret: &Secret, value: &str) -> Result<(), String> {
    let path = overflow_path(secret)
        .ok_or_else(|| "The encrypted secret store is not configured".to_string())?;
    // Encrypt before touching the disk: the plaintext never reaches the file
    // system, not even in a temporary file.
    let cipher = protect::protect(secret.key.as_bytes(), value.as_bytes())?;
    overflow_write_cipher(&path, &cipher)
}

fn overflow_write_cipher(path: &Path, cipher: &[u8]) -> Result<(), String> {
    let dir = path
        .parent()
        .ok_or_else(|| "The encrypted secret store path has no directory".to_string())?;
    fs::create_dir_all(dir).map_err(|error| {
        format!(
            "Could not create encrypted secret directory {}: {error}",
            dir.display()
        )
    })?;
    // The directory holds only ciphertext, but it must never be world- or
    // group-readable: an attacker with the keyring master key would otherwise
    // get every overflow blob for free.
    #[cfg(unix)]
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|error| {
        format!(
            "Could not restrict encrypted secret directory {}: {error}",
            dir.display()
        )
    })?;
    let tmp = overflow_tmp_path(path);
    let written = (|| -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        // Create owner-only from the first byte, then make the mode explicit so
        // a pre-existing temporary file cannot keep broader permissions.
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&tmp).map_err(|error| {
            format!(
                "Could not write encrypted secret {}: {error}",
                tmp.display()
            )
        })?;
        #[cfg(unix)]
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|error| {
            format!(
                "Could not restrict encrypted secret {}: {error}",
                tmp.display()
            )
        })?;
        file.write_all(cipher)
            .and_then(|_| file.sync_all())
            .map_err(|error| {
                format!(
                    "Could not write encrypted secret {}: {error}",
                    tmp.display()
                )
            })?;
        drop(file);
        // Replace atomically so a crash leaves either the old secret or the new
        // one, never a truncated blob.
        fs::rename(&tmp, path).map_err(|error| {
            format!(
                "Could not commit encrypted secret {}: {error}",
                path.display()
            )
        })
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

fn overflow_tmp_path(path: &Path) -> PathBuf {
    path.with_extension("secret.tmp")
}

fn overflow_remove(secret: &Secret) -> Result<(), String> {
    let Some(path) = overflow_path(secret) else {
        return Ok(());
    };
    // Both the committed blob and a leftover temporary from an interrupted
    // write must disappear with the credential.
    let mut failure = None;
    for candidate in [path.clone(), overflow_tmp_path(&path)] {
        match fs::remove_file(&candidate) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                failure = Some(format!(
                    "Could not delete encrypted secret {}: {error}",
                    candidate.display()
                ));
            }
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(crate) fn get_optional(secret: &Secret) -> Result<Option<String>, String> {
    let _guard = access_lock();
    if let Some(value) = keyring_optional(secret)? {
        return Ok(Some(value));
    }
    overflow_read(secret)
}

pub(crate) fn get(secret: &Secret) -> Result<String, String> {
    get_optional(secret)?.ok_or_else(|| "No matching credential found".into())
}

pub(crate) fn set(secret: &Secret, value: &str) -> Result<(), String> {
    let _guard = access_lock();
    if fits_platform_limit(value) {
        match secret.entry.set_password(value) {
            // A stale overflow copy would be shadowed by the keyring value, but
            // it must not survive a later delete of the keyring entry.
            Ok(()) => return overflow_remove(secret),
            // Defensive: a store with a different limit than the constant above
            // still falls back instead of failing the save.
            Err(KeyringError::TooLong(_, _)) => {}
            Err(error) => return Err(format!("Could not save credential: {error}")),
        }
    }
    // Write the new secret first, then drop the superseded copy, so an
    // interruption cannot leave the credential missing altogether.
    overflow_write(secret, value)?;
    match secret.entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(format!(
            "Secret was saved to the encrypted overflow store, but the superseded keyring credential could not be removed: {error}"
        )),
    }
}

pub(crate) fn delete(secret: &Secret) -> Result<(), String> {
    let _guard = access_lock();
    // Delete both copies: a value may have been migrated between the keyring and
    // the overflow file, and no residue may outlive the credential.
    let keyring = match secret.entry.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(format!("Could not delete credential: {error}")),
    };
    let overflow = overflow_remove(secret);
    match (keyring, overflow) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
        (Err(keyring_error), Err(overflow_error)) => {
            Err(format!("{keyring_error}; {overflow_error}"))
        }
    }
}

/// A user secret whose overflow blob is pinned to `dir`. The configuration
/// store uses this so its secrets always resolve beside its own configuration:
/// the process-wide [`configure_overflow`] directory only serves one-off
/// credentials (`ssh_connect` with a credential name) and is last-writer-wins.
pub(crate) fn user_secret_in(dir: &Path, name: &str) -> Result<Secret, String> {
    Ok(Secret {
        overflow_dir: Some(dir.to_path_buf()),
        ..secret(USER_SERVICE, "password", name)?
    })
}

#[cfg(test)]
pub(crate) fn keyring_value(secret: &Secret) -> Result<Option<String>, String> {
    let _guard = access_lock();
    keyring_optional(secret)
}

/// DPAPI (Windows Data Protection API) wrapper for the overflow secrets.
///
/// The overflow file must never contain plaintext and must not be readable by a
/// different Windows user. `CryptProtectData`/`CryptUnprotectData` with user
/// scope (no `CRYPTPROTECT_LOCAL_MACHINE`) does exactly that, and
/// `CRYPTPROTECT_UI_FORBIDDEN` keeps a background credential read/write from
/// ever opening a prompt. crypt32 is linked directly instead of adding a crate
/// for two entry points.
#[cfg(windows)]
mod protect {
    use std::ffi::c_void;
    use std::io::Error as IoError;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_description: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_description: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    // CRYPTPROTECT_UI_FORBIDDEN: never prompt. User scope is the default (the
    // LOCAL_MACHINE flag is deliberately not passed), so only the current
    // Windows user can decrypt the blobs.
    const UI_FORBIDDEN: u32 = 0x1;
    // Application-specific entropy binds the blob to this feature, so another
    // program running as the same user cannot unprotect a copied file with a
    // generic DPAPI call.
    const ENTROPY: &[u8] = b"srs-tauri:secret-overflow:v1";

    fn blob(bytes: &[u8]) -> DataBlob {
        DataBlob {
            cb_data: bytes.len() as u32,
            pb_data: bytes.as_ptr() as *mut u8,
        }
    }

    fn last_error(action: &str) -> String {
        format!("DPAPI {action} failed: {}", IoError::last_os_error())
    }

    pub(super) fn protect(_aad: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(plain);
        let entropy = blob(ENTROPY);
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        // SAFETY: both input blobs point at live slices for the duration of the
        // call, `output` is a valid writable DataBlob, and the returned buffer
        // is owned by the local allocator until LocalFree.
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(last_error("encryption"));
        }
        // SAFETY: on success DPAPI filled `output` with a LocalAlloc buffer of
        // `cb_data` bytes.
        let cipher =
            unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
        unsafe {
            LocalFree(output.pb_data as *mut c_void);
        }
        Ok(cipher)
    }

    pub(super) fn unprotect(_aad: &[u8], cipher: &[u8]) -> Result<Vec<u8>, String> {
        let input = blob(cipher);
        let entropy = blob(ENTROPY);
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        // SAFETY: see `protect`; the description pointer is optional and null.
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null(),
                ptr::null(),
                UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(last_error("decryption"));
        }
        // SAFETY: DPAPI returned a LocalAlloc buffer of `cb_data` bytes.
        let plain =
            unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
        unsafe {
            LocalFree(output.pb_data as *mut c_void);
        }
        Ok(plain)
    }
}

/// The macOS Keychain and the Linux Secret Service hold a 32-byte master key
/// (stored as 64 hex characters) and overflow files are AES-256-GCM sealed with
/// it. The AAD binds every blob to its credential identity, so a copied blob
/// cannot be replayed under another service/name. There is deliberately no
/// plaintext or DPAPI-style fallback: a missing or unreadable master key is an
/// error, never a reason to store the secret in the clear.
#[cfg(unix)]
mod protect {
    use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
    use ring::rand::{SecureRandom, SystemRandom};

    use super::{Entry, KeyringError, MASTER_SERVICE, MASTER_USER};

    const MAGIC: &[u8; 4] = b"SRS1";
    const MASTER_KEY_LEN: usize = 32;
    const TAG_LEN: usize = 16;

    fn master_key() -> Result<[u8; MASTER_KEY_LEN], String> {
        let entry = Entry::new_in_store(&super::store()?, MASTER_SERVICE, MASTER_USER)
            .map_err(|error| format!("Could not open the overflow master key: {error}"))?;
        match entry.get_password() {
            Ok(encoded) => decode_master(&encoded),
            Err(KeyringError::NoEntry) => create_master(&entry),
            Err(error) => Err(format!(
                "Could not read the overflow master key from the platform keyring: {error}"
            )),
        }
    }

    fn create_master(entry: &Entry) -> Result<[u8; MASTER_KEY_LEN], String> {
        let mut key = [0u8; MASTER_KEY_LEN];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| "Could not generate the overflow master key".to_string())?;
        let encoded = encode_master(&key);
        entry
            .set_password(&encoded)
            .map_err(|error| format!("Could not save the overflow master key: {error}"))?;
        // Read back immediately: a store that silently truncated or transformed
        // the value must fail now, not after the first overflow file is written
        // with a key nobody can recover.
        let readback = entry
            .get_password()
            .map_err(|error| format!("Could not verify the overflow master key: {error}"))?;
        if readback != encoded {
            return Err(
                "The overflow master key did not read back identically from the platform keyring; refusing to encrypt secrets"
                    .into(),
            );
        }
        Ok(key)
    }

    fn encode_master(key: &[u8; MASTER_KEY_LEN]) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut encoded = String::with_capacity(MASTER_KEY_LEN * 2);
        for byte in key {
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
        encoded
    }

    fn decode_master(value: &str) -> Result<[u8; MASTER_KEY_LEN], String> {
        let value = value.trim();
        if value.len() != MASTER_KEY_LEN * 2 {
            return Err(format!(
                "The overflow master key in the platform keyring is corrupt (expected {} hex characters, found {}); encrypted secrets cannot be read",
                MASTER_KEY_LEN * 2,
                value.len()
            ));
        }
        let mut key = [0u8; MASTER_KEY_LEN];
        for (index, pair) in value.as_bytes().chunks_exact(2).enumerate() {
            let high = hex_value(pair[0]).ok_or_else(|| corrupt_master())?;
            let low = hex_value(pair[1]).ok_or_else(|| corrupt_master())?;
            key[index] = (high << 4) | low;
        }
        Ok(key)
    }

    fn hex_value(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }

    fn corrupt_master() -> String {
        "The overflow master key in the platform keyring is corrupt; encrypted secrets cannot be read".into()
    }

    pub(super) fn protect(aad: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
        encrypt(&master_key()?, aad, plain)
    }

    pub(super) fn unprotect(aad: &[u8], cipher: &[u8]) -> Result<Vec<u8>, String> {
        decrypt(&master_key()?, aad, cipher)
    }

    fn encrypt(master: &[u8; MASTER_KEY_LEN], aad: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
        let key = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, master)
                .map_err(|_| "Could not initialize the overflow cipher".to_string())?,
        );
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "Could not generate an overflow nonce".to_string())?;
        let mut sealed = plain.to_vec();
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(aad),
            &mut sealed,
        )
        .map_err(|_| "Could not encrypt the overflow secret".to_string())?;
        let mut blob = Vec::with_capacity(MAGIC.len() + NONCE_LEN + sealed.len());
        blob.extend_from_slice(MAGIC);
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&sealed);
        Ok(blob)
    }

    fn decrypt(master: &[u8; MASTER_KEY_LEN], aad: &[u8], blob: &[u8]) -> Result<Vec<u8>, String> {
        let header = MAGIC.len() + NONCE_LEN;
        if blob.len() < header + TAG_LEN {
            return Err(
                "The encrypted secret file is truncated or not an SRS1 overflow blob".into(),
            );
        }
        if &blob[..MAGIC.len()] != MAGIC {
            return Err(
                "The encrypted secret file has an unsupported format; refusing to read it".into(),
            );
        }
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&blob[MAGIC.len()..header]);
        let key = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, master)
                .map_err(|_| "Could not initialize the overflow cipher".to_string())?,
        );
        let mut sealed = blob[header..].to_vec();
        let plain = key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(aad),
                &mut sealed,
            )
            .map_err(|_| {
                "Could not decrypt the overflow secret: the master key is missing, the file was tampered with, or it belongs to a different credential"
                    .to_string()
            })?;
        Ok(plain.to_vec())
    }

    #[cfg(test)]
    pub(super) fn encrypt_for_test(
        master: &[u8; MASTER_KEY_LEN],
        aad: &[u8],
        plain: &[u8],
    ) -> Result<Vec<u8>, String> {
        encrypt(master, aad, plain)
    }

    #[cfg(test)]
    pub(super) fn decrypt_for_test(
        master: &[u8; MASTER_KEY_LEN],
        aad: &[u8],
        blob: &[u8],
    ) -> Result<Vec<u8>, String> {
        decrypt(master, aad, blob)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn master_key_hex_round_trips_and_rejects_corruption() {
            let key = [0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77]
                .into_iter()
                .cycle()
                .take(MASTER_KEY_LEN)
                .collect::<Vec<_>>()
                .try_into()
                .expect("32-byte key");
            let encoded = encode_master(&key);
            assert_eq!(encoded.len(), MASTER_KEY_LEN * 2);
            assert_eq!(decode_master(&encoded).unwrap(), key);
            assert!(decode_master(&encoded[..encoded.len() - 1]).is_err());
            assert!(decode_master(&format!("{encoded}zz")).is_err());
            assert!(decode_master(&"z".repeat(MASTER_KEY_LEN * 2)).is_err());
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-credential-test-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("test directory must be creatable");
        dir
    }

    fn unique_name(label: &str) -> String {
        format!(
            "srs-tauri:test:overflow:{label}:{}:{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        )
    }

    // Shaped like an unencrypted OpenSSH RSA-2048 key: ~1800 characters, well
    // past the 2560-byte Windows credential blob limit once encoded as UTF-16.
    fn large_rsa_private_key(marker: &str) -> String {
        let mut key = String::from("-----BEGIN OPENSSH PRIVATE KEY-----\n");
        key.push_str(&format!("{marker}\n"));
        while key.len() < 1800 {
            key.push_str(
                "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn\n",
            );
        }
        key.push_str("-----END OPENSSH PRIVATE KEY-----\n");
        key
    }

    fn overflow_files(dir: &Path) -> Vec<PathBuf> {
        let mut files = Vec::new();
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                files.push(entry.path());
            }
        }
        files
    }

    #[test]
    fn large_secret_round_trips_through_the_encrypted_overflow_file() {
        let dir = test_dir("round-trip");
        let secret = user_secret_in(&dir, &unique_name("round-trip")).unwrap();
        let key = large_rsa_private_key("round-trip-marker");
        assert!(key.len() > PLATFORM_SECRET_LIMIT / 2);

        set(&secret, &key).expect("large secret must be storable");
        // The platform keyring rejects the value itself, so the encrypted file is
        // the only copy.
        assert_eq!(keyring_value(&secret).unwrap(), None);
        assert_eq!(get_optional(&secret).unwrap(), Some(key.clone()));
        assert_eq!(get(&secret).unwrap(), key);
        assert_eq!(overflow_files(&dir).len(), 1);

        delete(&secret).expect("large secret must be deletable");
        assert_eq!(get_optional(&secret).unwrap(), None);
        assert!(overflow_files(&dir).is_empty(), "delete left residue");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overflow_secret_is_readable_from_a_fresh_handle() {
        // Models a restart: nothing but the encrypted file and the credential
        // identity carry the secret over.
        let dir = test_dir("fresh-handle");
        let name = unique_name("fresh-handle");
        let key = large_rsa_private_key("fresh-handle-marker");
        set(&user_secret_in(&dir, &name).unwrap(), &key).expect("large secret must be storable");

        let reopened = user_secret_in(&dir, &name).unwrap();
        assert_eq!(get(&reopened).unwrap(), key);

        delete(&reopened).unwrap();
        assert!(overflow_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overflow_file_never_contains_the_plaintext() {
        let dir = test_dir("no-plaintext");
        let secret = user_secret_in(&dir, &unique_name("no-plaintext")).unwrap();
        let key = large_rsa_private_key("plaintext-detector-1234567890");
        set(&secret, &key).unwrap();

        let files = overflow_files(&dir);
        assert_eq!(files.len(), 1);
        assert!(!files[0]
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .contains("private"));
        let stored = fs::read(&files[0]).unwrap();
        assert!(!stored.is_empty());
        let stored_text = String::from_utf8_lossy(&stored);
        assert!(!stored_text.contains("plaintext-detector-1234567890"));
        assert!(!stored_text.contains("BEGIN OPENSSH PRIVATE KEY"));
        assert!(!stored_text.contains("b3BlbnNzaC1rZXkt"));
        // DPAPI output is opaque; it must differ from the encoded plaintext.
        assert_ne!(stored, key.as_bytes());

        delete(&secret).unwrap();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn migrating_between_stores_removes_the_superseded_copy() {
        let dir = test_dir("migrate");
        let secret = user_secret_in(&dir, &unique_name("migrate")).unwrap();
        let key = large_rsa_private_key("migrate-marker");

        // Large -> overflow, then small -> keyring: the stale overflow copy must
        // not survive to shadow a later keyring delete.
        set(&secret, &key).unwrap();
        set(&secret, "small-value").unwrap();
        assert_eq!(keyring_value(&secret).unwrap(), Some("small-value".into()));
        assert!(overflow_files(&dir).is_empty());
        assert_eq!(get(&secret).unwrap(), "small-value");
        assert_eq!(delete(&secret), Ok(()));
        assert_eq!(keyring_value(&secret).unwrap(), None);

        // Small -> keyring, then large -> overflow: the keyring copy must go.
        set(&secret, "small-value").unwrap();
        set(&secret, &key).unwrap();
        assert_eq!(keyring_value(&secret).unwrap(), None);
        assert_eq!(get(&secret).unwrap(), key);
        assert_eq!(overflow_files(&dir).len(), 1);
        delete(&secret).unwrap();
        assert!(overflow_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}

/// Unix covers the platform store with AEAD and file-permission tests that
/// inject the master key directly, so `cargo test` never needs a live macOS
/// Keychain or Linux Secret Service just to prove the overflow format.
#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const MASTER: [u8; 32] = [0x42; 32];

    fn test_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "srs-credential-unix-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).expect("test directory must be creatable");
        dir
    }

    #[test]
    fn unix_threshold_is_2048_utf8_bytes() {
        assert_eq!(PLATFORM_SECRET_LIMIT, 2048);
        assert!(fits_platform_limit(&"a".repeat(2048)));
        assert!(!fits_platform_limit(&"a".repeat(2049)));
        let multibyte = "\u{4f60}".repeat(683); // 2049 UTF-8 bytes
        assert!(!fits_platform_limit(&multibyte));
    }

    #[test]
    fn aead_round_trip_binds_the_credential_identity() {
        let aad = b"srs-tauri-user\x1fsrs-tauri:connection:test:password";
        let plain = large_private_key("aead-marker");
        let blob = protect::encrypt_for_test(&MASTER, aad, plain.as_bytes()).unwrap();
        assert_eq!(&blob[..4], b"SRS1");
        assert!(blob.len() > 4 + 12);
        assert_eq!(
            protect::decrypt_for_test(&MASTER, aad, &blob).unwrap(),
            plain.as_bytes()
        );

        let other_aad = b"srs-tauri-user\x1fsrs-tauri:connection:other:password";
        assert!(protect::decrypt_for_test(&MASTER, other_aad, &blob).is_err());
        let other_key = [0x43; 32];
        assert!(protect::decrypt_for_test(&other_key, aad, &blob).is_err());

        let mut tampered = blob.clone();
        *tampered.last_mut().unwrap() ^= 0x01;
        assert!(protect::decrypt_for_test(&MASTER, aad, &tampered).is_err());

        assert!(protect::decrypt_for_test(&MASTER, aad, b"SRS1short").is_err());
        let mut foreign = blob.clone();
        foreign[..4].copy_from_slice(b"SRS2");
        assert!(protect::decrypt_for_test(&MASTER, aad, &foreign).is_err());
    }

    #[test]
    fn overflow_file_is_owner_only_and_never_plaintext() {
        let dir = test_dir("permissions");
        let path = dir.join("secret");
        let aad = b"srs-tauri-user\x1fsrs-tauri:connection:permissions:privateKey";
        let plain = large_private_key("owner-only-marker-1234567890");
        let blob = protect::encrypt_for_test(&MASTER, aad, plain.as_bytes()).unwrap();

        overflow_write_cipher(&path, &blob).expect("cipher text must be written");
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700,
            "secret directory must be owner-only"
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600,
            "secret file must be owner-only"
        );
        assert!(
            !overflow_tmp_path(&path).exists(),
            "temporary file left behind"
        );

        let stored = fs::read(&path).unwrap();
        assert_eq!(&stored[..4], b"SRS1");
        let stored_text = String::from_utf8_lossy(&stored);
        assert!(!stored_text.contains("owner-only-marker-1234567890"));
        assert!(!stored_text.contains("BEGIN OPENSSH PRIVATE KEY"));
        assert_eq!(
            protect::decrypt_for_test(&MASTER, aad, &stored).unwrap(),
            plain.as_bytes()
        );

        // Rewriting an existing blob must not inherit broader permissions.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        overflow_write_cipher(&path, &blob).expect("cipher text must be replaced");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let _ = fs::remove_dir_all(dir);
    }

    fn large_private_key(marker: &str) -> String {
        let mut key = String::from("-----BEGIN OPENSSH PRIVATE KEY-----\n");
        key.push_str(marker);
        key.push('\n');
        while key.len() < 2500 {
            key.push_str("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n");
        }
        key.push_str("-----END OPENSSH PRIVATE KEY-----\n");
        key
    }
}
