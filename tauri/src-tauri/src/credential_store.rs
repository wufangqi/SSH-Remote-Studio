use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, OnceLock};

use keyring_core::{CredentialStore, Entry, Error as KeyringError};
use windows_native_keyring_store::Store;

const USER_SERVICE: &str = "srs-tauri-user";
const HOSTKEY_SERVICE: &str = "srs-tauri-internal-hostkey";

static STORE: OnceLock<Arc<CredentialStore>> = OnceLock::new();
// The Windows backend documents that operations on the same credential from
// different threads are not reliably sequenced. Serialize every access.
static ACCESS_LOCK: StdMutex<()> = StdMutex::new(());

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

fn entry(service: &str, user: &str, target: &str) -> Result<Entry, String> {
    let modifiers = HashMap::from([("target", target)]);
    Entry::new_in_store_with_modifiers(&store()?, service, user, &modifiers)
        .map_err(|error| format!("Could not open credential: {error}"))
}

pub(crate) fn user_entry(name: &str) -> Result<Entry, String> {
    entry(USER_SERVICE, "password", name)
}

pub(crate) fn hostkey_entry(name: &str) -> Result<Entry, String> {
    entry(HOSTKEY_SERVICE, "hostkey", name)
}

pub(crate) fn get_optional(entry: &Entry) -> Result<Option<String>, String> {
    let _guard = access_lock();
    match entry.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(KeyringError::NoEntry) => Ok(None),
        Err(error) => Err(format!("Could not read credential: {error}")),
    }
}

pub(crate) fn get(entry: &Entry) -> Result<String, String> {
    get_optional(entry)?.ok_or_else(|| "No matching credential found".into())
}

pub(crate) fn set(entry: &Entry, value: &str) -> Result<(), String> {
    let _guard = access_lock();
    entry
        .set_password(value)
        .map_err(|error| format!("Could not save credential: {error}"))
}

pub(crate) fn delete(entry: &Entry) -> Result<(), String> {
    let _guard = access_lock();
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(KeyringError::NoEntry) => Ok(()),
        Err(error) => Err(format!("Could not delete credential: {error}")),
    }
}
