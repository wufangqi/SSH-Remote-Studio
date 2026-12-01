use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForwardDefinition {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub bind_host: String,
    pub bind_port: u16,
    pub dest_host: String,
    pub dest_port: u16,
    #[serde(default)]
    pub group: String,
}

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
    pub connections: u64,
    pub bytes_up: u64,
    pub bytes_down: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JumpHost {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    #[serde(default)]
    pub private_key_path: String,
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
    pub jump: Vec<JumpHost>,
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
    pub jump: Vec<JumpHost>,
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
