use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, OnceLock};

use keyring_core::{CredentialStore, Entry, Error as KeyringError};
use sha2::{Digest, Sha256};
use windows_native_keyring_store::Store;

const USER_SERVICE: &str = "srs-tauri-user";
const HOSTKEY_SERVICE: &str = "srs-tauri-internal-hostkey";

// Windows generic credentials cap the blob at CRED_MAX_CREDENTIAL_BLOB_SIZE
// (5 * 512 bytes) and the Windows backend measures the UTF-16 encoding of a
// password. An unencrypted RSA-2048 OpenSSH private key is ~1800 characters,
// i.e. ~3600 UTF-16 bytes, so it can never fit and is kept in the encrypted
// overflow file instead. Other platforms keep the previous behaviour until the
// cross-platform parity work (B6) revisits their native stores.
#[cfg(windows)]
const PLATFORM_SECRET_LIMIT: usize = 2560;
#[cfg(not(windows))]
const PLATFORM_SECRET_LIMIT: usize = usize::MAX;

static STORE: OnceLock<Arc<CredentialStore>> = OnceLock::new();
// The Windows backend documents that operations on the same credential from
// different threads are not reliably sequenced. Serialize every access.
static ACCESS_LOCK: StdMutex<()> = StdMutex::new(());
// Directory holding DPAPI-protected secrets that exceed the platform limit.
// Initialized from `Store::new(app_data_dir)`; NULL until then, in which case
// only the platform keyring is used.
static OVERFLOW_DIR: StdMutex<Option<PathBuf>> = StdMutex::new(None);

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
    let store: Arc<CredentialStore> =
        Store::new().map_err(|error| format!("Credential Manager unavailable: {error}"))?;
    let _ = STORE.set(store.clone());
    Ok(store)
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

fn entry(service: &str, user: &str, target: &str) -> Result<Entry, String> {
    let modifiers = HashMap::from([("target", target)]);
    Entry::new_in_store_with_modifiers(&store()?, service, user, &modifiers)
        .map_err(|error| format!("Could not open credential: {error}"))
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
/// stores passwords as UTF-16, so the limit applies to the encoded length.
fn fits_platform_limit(value: &str) -> bool {
    value
        .encode_utf16()
        .count()
        .saturating_mul(2)
        .le(&PLATFORM_SECRET_LIMIT)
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
    let plain = protect::unprotect(&cipher)?;
    String::from_utf8(plain)
        .map(Some)
        .map_err(|error| format!("Encrypted secret is not valid UTF-8: {error}"))
}

fn overflow_write(secret: &Secret, value: &str) -> Result<(), String> {
    let path = overflow_path(secret)
        .ok_or_else(|| "The encrypted secret store is not configured".to_string())?;
    let dir = path
        .parent()
        .ok_or_else(|| "The encrypted secret store path has no directory".to_string())?;
    fs::create_dir_all(dir).map_err(|error| {
        format!(
            "Could not create encrypted secret directory {}: {error}",
            dir.display()
        )
    })?;
    // Encrypt before touching the disk: the plaintext never reaches the file
    // system, not even in a temporary file.
    let cipher = protect::protect(value.as_bytes())?;
    let tmp = overflow_tmp_path(&path);
    let written = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|error| {
                format!(
                    "Could not write encrypted secret {}: {error}",
                    tmp.display()
                )
            })?;
        file.write_all(&cipher)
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
        fs::rename(&tmp, &path).map_err(|error| {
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

    pub(super) fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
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

    pub(super) fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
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

/// Non-Windows platforms keep the keyring-only behaviour: a value that does not
/// fit the native store fails explicitly instead of being written unprotected.
#[cfg(not(windows))]
mod protect {
    const UNSUPPORTED: &str =
        "Secrets that exceed the platform credential limit require the Windows DPAPI store; large secrets are not supported on this platform yet";

    pub(super) fn protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
        Err(UNSUPPORTED.into())
    }

    pub(super) fn unprotect(_cipher: &[u8]) -> Result<Vec<u8>, String> {
        Err(UNSUPPORTED.into())
    }
}

#[cfg(test)]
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
