use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardDefinition {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub bind_host: String,
    pub bind_port: u16,
    /// Dynamic (-D) definitions carry no destination, so the renderer omits
    /// both fields. They default to empty/0 and stay mandatory for local and
    /// remote kinds, which `store::validate_forwards` enforces.
    #[serde(default)]
    pub dest_host: String,
    #[serde(default)]
    pub dest_port: u16,
    #[serde(default)]
    pub group: String,
}

/// How often a forward may be retried before it is reported as failed. The
/// renderer never retries on its own; this is the budget the backend reports so
/// a row can show "attempt N of max" once automatic recovery lands.
pub const FORWARD_MAX_ATTEMPTS: u32 = 5;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardView {
    #[serde(flatten)]
    pub definition: ForwardDefinition,
    /// Persisted bind port. While an auto-port (0) forward runs, `bindPort`
    /// above is the real listener port; this field keeps the configured value
    /// so list->save round-trips do not persist the random port.
    pub configured_bind_port: u16,
    pub label: String,
    pub status: String,
    /// True when the persisted bind host leaves this machine (not empty, not
    /// 127.0.0.0/8, `localhost` or `::1`). Imported or restored dynamic/remote
    /// forwards can therefore open a listener on a local or remote network, and
    /// the row warns about it before the forward is ever started.
    pub exposed: bool,
    pub connections: u64,
    pub bytes_up: u64,
    pub bytes_down: u64,
    /// Last start failure, kept in memory only. `None` while the row is active
    /// or was never started.
    pub error: Option<String>,
    /// Contract error code of `error` (for example `forward` or `ETIMEDOUT`).
    pub error_code: Option<String>,
    pub attempts: u32,
    pub max_attempts: u32,
}

/// A persisted ProxyJump hop as returned to the renderer. Credential material
/// never lives here: only the `has_*` flags travel over IPC and into
/// config.json, while the secrets stay in the platform credential store keyed
/// by the hop identity (see `store`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JumpHost {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
    #[serde(default)]
    pub has_private_key: bool,
}

/// A ProxyJump hop as submitted by `connection_save`. Secret fields are
/// write-only input: `None` keeps the stored credential, `Some("")` or the
/// matching `clear_*` flag removes it, and `Some(value)` replaces it. They are
/// deliberately absent from [`JumpHost`] so nothing can serialize plaintext
/// into config.json.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JumpHostInput {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default = "default_auth_type")]
    pub auth_type: String,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub private_key: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    #[serde(default)]
    pub clear_passphrase: bool,
    #[serde(default)]
    pub clear_private_key: bool,
}

/// A ProxyJump hop handed to the (future) connection builder: the persisted hop
/// plus the credentials read back from the credential store for this connect
/// attempt.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpConnect {
    #[serde(flatten)]
    pub hop: JumpHost,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub private_key: String,
}

impl Default for JumpHostInput {
    fn default() -> Self {
        Self {
            host: String::new(),
            port: default_port(),
            username: String::new(),
            auth_type: default_auth_type(),
            private_key_path: String::new(),
            agent: String::new(),
            password: None,
            passphrase: None,
            private_key: None,
            clear_password: false,
            clear_passphrase: false,
            clear_private_key: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default = "default_host_key_policy")]
    pub host_key_policy: String,
    #[serde(default)]
    pub home_dir: String,
    #[serde(default)]
    pub jump: Vec<JumpHost>,
    #[serde(default = "default_true")]
    pub restore_forwards: bool,
    #[serde(default)]
    pub forwards: Vec<ForwardDefinition>,
    #[serde(default)]
    pub has_password: bool,
    #[serde(default)]
    pub has_passphrase: bool,
    #[serde(default)]
    pub has_private_key: bool,
}

fn default_host_key_policy() -> String {
    "tofu".into()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub username: String,
    #[serde(default = "default_auth_type")]
    pub auth_type: String,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default = "default_host_key_policy")]
    pub host_key_policy: String,
    #[serde(default)]
    pub home_dir: String,
    #[serde(default)]
    pub jump: Vec<JumpHostInput>,
    #[serde(default)]
    pub restore_forwards: Option<bool>,
    #[serde(default)]
    pub forwards: Option<Vec<ForwardDefinition>>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub private_key: Option<String>,
    #[serde(default)]
    pub clear_password: bool,
    #[serde(default)]
    pub clear_passphrase: bool,
    #[serde(default)]
    pub clear_private_key: bool,
}

fn default_port() -> u16 {
    22
}

fn default_auth_type() -> String {
    "password".into()
}

/// Test and internal construction helper: a blank profile that still carries
/// the serde defaults, so literal `ConnectionInput` values stay small.
impl Default for ConnectionInput {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            host: String::new(),
            port: default_port(),
            username: String::new(),
            auth_type: default_auth_type(),
            private_key_path: String::new(),
            agent: String::new(),
            host_key_policy: default_host_key_policy(),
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
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    #[serde(default)]
    pub connection_id: String,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default = "default_auth_type")]
    pub auth_type: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub credential_name: Option<String>,
    #[serde(default)]
    pub private_key_path: String,
    #[serde(default)]
    pub private_key: String,
    #[serde(default)]
    pub passphrase: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub jump: Vec<JumpConnect>,
    #[serde(default = "default_host_key_policy")]
    pub host_key_policy: String,
}

impl Default for ConnectRequest {
    fn default() -> Self {
        Self {
            connection_id: String::new(),
            host: String::new(),
            port: default_port(),
            username: String::new(),
            auth_type: default_auth_type(),
            password: String::new(),
            credential_name: None,
            private_key_path: String::new(),
            private_key: String::new(),
            passphrase: String::new(),
            agent: String::new(),
            jump: Vec::new(),
            host_key_policy: default_host_key_policy(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    pub id: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub has_key: bool,
    pub forwards: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigPreview {
    pub path: String,
    pub exists: bool,
    pub warnings: Vec<String>,
    pub hosts: Vec<SshConfigHost>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jump_host_input_defaults_match_the_connection_defaults() {
        let hop = JumpHostInput::default();
        assert_eq!(hop.port, 22);
        assert_eq!(hop.auth_type, "password");
        assert!(hop.password.is_none());
        assert!(!hop.clear_password && !hop.clear_passphrase && !hop.clear_private_key);
    }

    #[test]
    fn jump_connect_flattens_the_persisted_hop_fields() {
        let request: ConnectRequest = serde_json::from_value(serde_json::json!({
            "host": "target.example.com",
            "username": "deploy",
            "jump": [{
                "host": "bastion.example.com",
                "port": 2222,
                "username": "jump",
                "authType": "password",
                "hasPassword": true,
                "password": "srs-hop"
            }]
        }))
        .expect("connect request must deserialize");
        assert_eq!(request.port, 22);
        assert_eq!(request.jump.len(), 1);
        let hop = &request.jump[0];
        assert_eq!(hop.hop.host, "bastion.example.com");
        assert_eq!(hop.hop.port, 2222);
        assert_eq!(hop.hop.auth_type, "password");
        assert!(hop.hop.has_password);
        assert_eq!(hop.password, "srs-hop");
        assert!(hop.passphrase.is_empty());

        // Persisted hops travel to the renderer without secret fields.
        let value = serde_json::to_value(&hop.hop).expect("hop must serialize");
        assert_eq!(value["hasPassword"], true);
        assert!(value.get("password").is_none());
    }

    #[test]
    fn dynamic_forward_deserializes_without_destination_fields() {
        // The renderer submits -D definitions with no `destHost`/`destPort`
        // because SOCKS has no fixed destination; the model must accept that.
        let forward: ForwardDefinition = serde_json::from_value(serde_json::json!({
            "id": "fwd-dynamic",
            "type": "dynamic",
            "bindHost": "127.0.0.1",
            "bindPort": 0,
            "group": "socks"
        }))
        .expect("dynamic forward must not require a destination");
        assert_eq!(forward.kind, "dynamic");
        assert_eq!(forward.dest_host, "");
        assert_eq!(forward.dest_port, 0);
        assert_eq!(forward.group, "socks");

        // Round-tripping through config.json still writes both fields so the
        // saved object keeps the documented shape.
        let value = serde_json::to_value(&forward).expect("forward must serialize");
        assert_eq!(value["destHost"], "");
        assert_eq!(value["destPort"], 0);
    }

    #[test]
    fn local_forward_still_requires_an_explicit_destination_in_the_payload() {
        // `#[serde(default)]` only relaxes deserialization; a missing
        // destination reaches `store::validate_forwards` as empty/0 and is
        // rejected there for local and remote kinds.
        let forward: ForwardDefinition = serde_json::from_value(serde_json::json!({
            "id": "fwd-local",
            "type": "local",
            "bindHost": "127.0.0.1",
            "bindPort": 8080,
            "group": ""
        }))
        .expect("missing destination must not fail at the serde layer");
        assert!(forward.dest_host.is_empty());
        assert_eq!(forward.dest_port, 0);
    }
}
