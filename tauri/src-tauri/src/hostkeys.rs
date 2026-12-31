use std::net::IpAddr;
use std::sync::{Mutex as StdMutex, OnceLock};

use crate::credential_store;
use crate::secrets::INTERNAL_HOSTKEY_PREFIX;

static TOFU_LOCK: OnceLock<StdMutex<()>> = OnceLock::new();

fn tofu_lock() -> &'static StdMutex<()> {
    TOFU_LOCK.get_or_init(|| StdMutex::new(()))
}

pub(crate) fn canonical_host(host: &str) -> Result<String, String> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Err("Host must not be empty".into());
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        Ok(ip.to_string())
    } else {
        // DNS names are case-insensitive and a single trailing dot denotes the
        // same absolute name. IDNA is intentionally deferred to auth parity.
        // Unicode names are lowercased but otherwise preserved.
        let lower = trimmed.to_ascii_lowercase();
        let dns = lower.strip_suffix('.').unwrap_or(&lower);
        if dns.is_empty() {
            Err("Host must not be empty".into())
        } else {
            Ok(dns.to_owned())
        }
    }
}

pub(crate) fn credential_name(host: &str, port: u16) -> Result<String, String> {
    if port == 0 {
        return Err("Port must be between 1 and 65535".into());
    }
    Ok(format!(
        "{INTERNAL_HOSTKEY_PREFIX}{}:{}",
        canonical_host(host)?,
        port
    ))
}

fn entry(host: &str, port: u16) -> Result<credential_store::Secret, String> {
    credential_store::hostkey_secret(&credential_name(host, port)?)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HostKeyPolicy {
    Tofu,
    Strict,
    Accept,
}

impl HostKeyPolicy {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "tofu" => Ok(Self::Tofu),
            "strict" => Ok(Self::Strict),
            "accept" => Ok(Self::Accept),
            _ => Err("Host key policy must be tofu, strict, or accept".into()),
        }
    }
}

#[cfg(test)]
pub(crate) fn verify_or_pin(host: &str, port: u16, actual: &str) -> Result<(), String> {
    verify_with_policy(host, port, actual, HostKeyPolicy::Tofu)
}

pub(crate) fn verify_with_policy(
    host: &str,
    port: u16,
    actual: &str,
    policy: HostKeyPolicy,
) -> Result<(), String> {
    if actual.is_empty() {
        return Err("SSH host key fingerprint must not be empty".into());
    }
    // Serialize the complete read/compare/write/re-read transaction. The
    // keyring API has no create-if-absent operation, and the Windows backend
    // explicitly warns about concurrent access to the same credential.
    let _guard = tofu_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = entry(host, port)?;
    match credential_store::get_optional(&entry)? {
        Some(expected) if expected == actual => Ok(()),
        Some(_) => Err(
            "SSH host key changed; connection rejected (stored credential was not replaced)".into(),
        ),
        None => {
            if policy == HostKeyPolicy::Strict {
                return Err(
                    "SSH host key is not pinned; strict policy rejected first contact".into(),
                );
            }
            credential_store::set(&entry, actual)?;
            match credential_store::get_optional(&entry)? {
                Some(stored) if stored == actual => Ok(()),
                Some(_) => Err("SSH host key TOFU write verification failed".into()),
                None => Err("SSH host key TOFU pin disappeared after writing".into()),
            }
        }
    }
}

/// Explicitly remove a pinned host key fingerprint under the same TOFU lock
/// used by `verify_with_policy`. Returns `true` if a stored key was removed.
/// Intended strictly for explicit user-confirmed resets after verifying that
/// the server was rebuilt or legitimately rotated its host key.
pub(crate) fn reset_host_key(host: &str, port: u16) -> Result<bool, String> {
    let _guard = tofu_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let target = entry(host, port)?;
    let existed = credential_store::get_optional(&target)?.is_some();
    if existed {
        credential_store::delete(&target)?;
    }
    Ok(existed)
}

#[cfg(feature = "smoke-bin")]
pub fn smoke_exists(host: &str, port: u16) -> Result<bool, String> {
    Ok(credential_store::get_optional(&entry(host, port)?)?.is_some())
}

#[cfg(feature = "smoke-bin")]
pub fn smoke_overwrite(host: &str, port: u16, value: &str) -> Result<(), String> {
    let _guard = tofu_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    credential_store::set(&entry(host, port)?, value)
}

#[cfg(feature = "smoke-bin")]
pub fn smoke_delete(host: &str, port: u16) -> Result<(), String> {
    let _guard = tofu_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    credential_store::delete(&entry(host, port)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn host_key_policy_parser_rejects_unknown_values() {
        assert_eq!(HostKeyPolicy::parse("tofu"), Ok(HostKeyPolicy::Tofu));
        assert_eq!(HostKeyPolicy::parse("strict"), Ok(HostKeyPolicy::Strict));
        assert_eq!(HostKeyPolicy::parse("accept"), Ok(HostKeyPolicy::Accept));
        assert!(HostKeyPolicy::parse("ask").is_err());
    }

    #[test]
    fn host_names_are_canonicalized() {
        assert_eq!(canonical_host(" Example.COM ").unwrap(), "example.com");
        assert_eq!(canonical_host("Example.COM.").unwrap(), "example.com");
        assert_eq!(canonical_host("example.com..").unwrap(), "example.com.");
        assert!(canonical_host(".").is_err());
        assert_eq!(canonical_host("127.0.0.1").unwrap(), "127.0.0.1");
        assert_eq!(
            canonical_host("2001:0db8:0:0:0:0:0:1").unwrap(),
            "2001:db8::1"
        );
        assert_eq!(
            credential_name(" EXAMPLE.com ", 22).unwrap(),
            credential_name("example.com", 22).unwrap()
        );
        assert_eq!(
            credential_name("example.com.", 22).unwrap(),
            credential_name("example.com", 22).unwrap()
        );
        assert!(canonical_host("   ").is_err());
    }

    #[test]
    fn concurrent_first_contact_accepts_exactly_one_key() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let host = format!("tofu-concurrent-{}-{nonce}", std::process::id());
        let port = 65535;
        let barrier = Arc::new(Barrier::new(8));
        let mut workers = Vec::new();
        for index in 0..8 {
            let host = if index % 2 == 0 {
                host.clone()
            } else {
                format!(" {} ", host.to_ascii_uppercase())
            };
            let barrier = barrier.clone();
            workers.push(thread::spawn(move || {
                barrier.wait();
                verify_or_pin(&host, port, &format!("SHA256:concurrent-key-{index}"))
            }));
        }

        let mut accepted = Vec::new();
        for (index, worker) in workers.into_iter().enumerate() {
            if worker.join().expect("TOFU worker panicked").is_ok() {
                accepted.push(index);
            }
        }
        let name = credential_name(&host, port).unwrap();
        let stored =
            credential_store::get_optional(&credential_store::hostkey_secret(&name).unwrap());
        let _ = credential_store::delete(&credential_store::hostkey_secret(&name).unwrap());
        let stored = stored.unwrap();

        assert_eq!(accepted.len(), 1, "exactly one first-contact key must win");
        assert_eq!(
            stored,
            Some(format!("SHA256:concurrent-key-{}", accepted[0]))
        );
    }

    #[test]
    fn reset_host_key_removes_existing_pin_and_allows_repin() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let host = format!("tofu-reset-{}-{nonce}", std::process::id());
        let port = 2222;

        verify_or_pin(&host, port, "SHA256:old-key").unwrap();
        assert!(verify_or_pin(&host, port, "SHA256:new-key").is_err());

        assert!(reset_host_key(&host, port).unwrap());
        assert!(!reset_host_key(&host, port).unwrap());

        verify_or_pin(&host, port, "SHA256:new-key").unwrap();
        assert!(reset_host_key(&host, port).unwrap());
    }
}
