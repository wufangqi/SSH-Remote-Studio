use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::model::{
    ConnectionInput, ForwardDefinition, JumpHostInput, SshConfigHost, SshConfigPreview,
};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
struct Block {
    patterns: Vec<String>,
    options: HashMap<String, Vec<String>>,
}

#[derive(Debug, Default)]
struct Parsed {
    blocks: Vec<Block>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone)]
struct Resolved {
    alias: String,
    host: String,
    port: u16,
    username: String,
    identity_file: String,
    jump: Vec<JumpHostInput>,
    forwards: Vec<ForwardDefinition>,
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn config_path() -> PathBuf {
    home_dir().join(".ssh").join("config")
}

fn default_user() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "root".into())
}

fn strip_comment(line: &str) -> &str {
    let mut quote = None;
    let mut escaped = false;
    for (index, ch) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if let Some(active) = quote {
            if ch == active {
                quote = None;
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch == '#' {
            return &line[..index];
        }
    }
    line
}

fn unquote(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 2 {
        let bytes = value.as_bytes();
        let first = bytes[0];
        let last = bytes[value.len() - 1];
        if first == last && (first == b'\'' || first == b'"') {
            return value[1..value.len() - 1]
                .replace("\\\"", "\"")
                .replace("\\'", "'");
        }
    }
    value.to_string()
}

fn split_tokens(value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    for ch in value.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if let Some(active) = quote {
            if ch == active {
                quote = None;
            } else {
                current.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn parse_line(raw: &str) -> Option<(String, String)> {
    let line = strip_comment(raw).trim();
    if line.is_empty() {
        return None;
    }
    let eq = line.find('=');
    let space = line.find(char::is_whitespace);
    let (key, value) = match (eq, space) {
        (Some(eq), Some(space)) if eq < space => (&line[..eq], &line[eq + 1..]),
        (Some(eq), None) => (&line[..eq], &line[eq + 1..]),
        (_, Some(space)) => (&line[..space], &line[space..]),
        _ => (line, ""),
    };
    let key = key.trim().to_ascii_lowercase();
    if key.is_empty() {
        None
    } else {
        Some((key, unquote(value)))
    }
}

fn parse(text: &str) -> Parsed {
    let mut parsed = Parsed::default();
    let mut current: Option<Block> = None;
    let mut skipping_match = false;
    let mut warned_include = false;
    let mut warned_match = false;
    for raw in text.lines() {
        let Some((key, value)) = parse_line(raw) else {
            continue;
        };
        if key == "host" {
            if let Some(block) = current.take() {
                parsed.blocks.push(block);
            }
            current = Some(Block {
                patterns: split_tokens(&value),
                options: HashMap::new(),
            });
            skipping_match = false;
            continue;
        }
        if key == "match" {
            skipping_match = true;
            current = None;
            if !warned_match {
                parsed
                    .warnings
                    .push("Match blocks were not imported".into());
                warned_match = true;
            }
            continue;
        }
        if key == "include" {
            if !warned_include {
                parsed
                    .warnings
                    .push("Include directives were not expanded".into());
                warned_include = true;
            }
            continue;
        }
        if skipping_match {
            continue;
        }
        if current.is_none() {
            parsed.blocks.push(Block {
                patterns: vec!["*".into()],
                options: HashMap::new(),
            });
            current = parsed.blocks.last().cloned();
        }
        if let Some(block) = current.as_mut() {
            block.options.entry(key).or_default().push(value);
        }
    }
    if let Some(block) = current {
        parsed.blocks.push(block);
    }
    parsed
}

fn glob_matches(pattern: &str, value: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let value = value.to_ascii_lowercase();
    let p = pattern.as_bytes();
    let v = value.as_bytes();
    let (mut pi, mut vi) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while vi < v.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == v[vi]) {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star = Some(pi);
            pi += 1;
            mark = vi;
        } else if let Some(index) = star {
            pi = index + 1;
            mark += 1;
            vi = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

fn host_matches(block: &Block, alias: &str) -> bool {
    let mut positive = false;
    for pattern in &block.patterns {
        if let Some(negative) = pattern.strip_prefix('!') {
            if glob_matches(negative, alias) {
                return false;
            }
        } else if glob_matches(pattern, alias) {
            positive = true;
        }
    }
    positive
}

fn expand_tokens(value: &str, alias: &str, username: &str, port: u16) -> String {
    let home = home_dir().display().to_string();
    value
        .replace("%d", &home)
        .replace("%h", alias)
        .replace("%r", username)
        .replace("%p", &port.to_string())
        .replace("%%", "%")
}

fn expand_home(value: &str) -> String {
    if value == "~" {
        return home_dir().display().to_string();
    }
    if let Some(rest) = value
        .strip_prefix("~/")
        .or_else(|| value.strip_prefix("~\\"))
    {
        return home_dir().join(rest).display().to_string();
    }
    value.to_string()
}

fn parse_host_port(value: &str) -> Option<(String, u16)> {
    let value = value.trim();
    if let Some(rest) = value.strip_prefix('[') {
        let close = value.find(']')?;
        let host = rest[..close].to_string();
        let tail = value[close + 1..].strip_prefix(':')?;
        return Some((host, tail.parse().ok()?));
    }
    let colon = value.rfind(':')?;
    if colon == 0 || value[..colon].contains(':') {
        return None;
    }
    Some((value[..colon].to_string(), value[colon + 1..].parse().ok()?))
}

fn parse_listen(value: &str) -> Option<(String, u16)> {
    let value = value.trim();
    if value.chars().all(|ch| ch.is_ascii_digit()) {
        return Some(("127.0.0.1".into(), value.parse().ok()?));
    }
    let (host, port) = parse_host_port(value)?;
    Some((if host == "*" { "0.0.0.0".into() } else { host }, port))
}

fn parse_forward(spec: &str, kind: &str, id: String) -> Option<ForwardDefinition> {
    let parts = split_tokens(spec);
    if kind == "dynamic" {
        let (bind_host, bind_port) = parse_listen(parts.first()?)?;
        return Some(ForwardDefinition {
            id,
            kind: kind.into(),
            bind_host,
            bind_port,
            dest_host: String::new(),
            dest_port: 0,
            group: String::new(),
        });
    }
    if parts.len() < 2 {
        return None;
    }
    let (bind_host, bind_port) = parse_listen(&parts[0])?;
    let (dest_host, dest_port) = parse_host_port(&parts[1])?;
    Some(ForwardDefinition {
        id,
        kind: kind.into(),
        bind_host,
        bind_port,
        dest_host,
        dest_port,
        group: String::new(),
    })
}

fn parse_jump_spec(spec: &str) -> Option<(String, Option<String>, Option<u16>)> {
    let mut rest = spec.trim().to_string();
    let username = if let Some(at) = rest.rfind('@') {
        let username = rest[..at].to_string();
        rest = rest[at + 1..].to_string();
        Some(username)
    } else {
        None
    };
    if let Some(rest) = rest.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = rest[..close].to_string();
        let port = rest[close + 1..]
            .strip_prefix(':')
            .and_then(|value| value.parse().ok());
        Some((host, username, port))
    } else if rest.matches(':').count() == 1 {
        let (host, port) = parse_host_port(&rest)?;
        Some((host, username, Some(port)))
    } else {
        Some((rest, username, None))
    }
}

fn resolve(
    parsed: &Parsed,
    alias: &str,
    seen: &mut HashSet<String>,
    warnings: &mut Vec<String>,
) -> Resolved {
    let key = alias.to_ascii_lowercase();
    if !seen.insert(key.clone()) {
        warnings.push(format!("ProxyJump cycle detected: {alias}"));
        return Resolved {
            alias: alias.into(),
            host: alias.into(),
            port: 22,
            username: default_user(),
            identity_file: String::new(),
            jump: Vec::new(),
            forwards: Vec::new(),
        };
    }
    let mut scalar: HashMap<String, String> = HashMap::new();
    let mut lists: HashMap<String, Vec<String>> = HashMap::new();
    for block in &parsed.blocks {
        if !host_matches(block, alias) {
            continue;
        }
        for (key, values) in &block.options {
            if matches!(key.as_str(), "hostname" | "user" | "port" | "proxyjump") {
                scalar
                    .entry(key.clone())
                    .or_insert_with(|| values[0].clone());
            } else if matches!(
                key.as_str(),
                "identityfile" | "localforward" | "remoteforward" | "dynamicforward"
            ) {
                lists.entry(key.clone()).or_default().extend(values.clone());
            }
        }
    }
    let username = scalar.get("user").cloned().unwrap_or_else(default_user);
    let port = scalar
        .get("port")
        .and_then(|value| value.parse().ok())
        .unwrap_or(22);
    let host = expand_tokens(
        scalar.get("hostname").map(String::as_str).unwrap_or(alias),
        alias,
        &username,
        port,
    );
    let identity_file = lists
        .get("identityfile")
        .and_then(|values| values.first())
        .map(|value| expand_home(&expand_tokens(value, alias, &username, port)))
        .unwrap_or_default();
    let mut jump = Vec::new();
    if let Some(proxy) = scalar.get("proxyjump") {
        if !proxy.eq_ignore_ascii_case("none") {
            for token in proxy
                .split(',')
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let Some((jump_alias, jump_user, jump_port)) = parse_jump_spec(token) else {
                    continue;
                };
                let mut nested = resolve(parsed, &jump_alias, &mut seen.clone(), warnings);
                jump.append(&mut nested.jump);
                // Imported hops keep their key/agent semantics; credentials are
                // not part of an ssh config, so the secret fields stay empty and
                // the store starts the hop without stored credentials.
                jump.push(JumpHostInput {
                    host: nested.host,
                    port: jump_port.unwrap_or(nested.port),
                    username: jump_user.unwrap_or(nested.username),
                    auth_type: if nested.identity_file.is_empty() {
                        "agent".into()
                    } else {
                        "key".into()
                    },
                    private_key_path: nested.identity_file,
                    agent: String::new(),
                    password: None,
                    passphrase: None,
                    private_key: None,
                    clear_password: false,
                    clear_passphrase: false,
                    clear_private_key: false,
                });
            }
        }
    }
    let mut forwards = Vec::new();
    for (key, kind) in [
        ("localforward", "local"),
        ("remoteforward", "remote"),
        ("dynamicforward", "dynamic"),
    ] {
        if let Some(values) = lists.get(key) {
            for value in values {
                if let Some(forward) = parse_forward(
                    value,
                    kind,
                    format!(
                        "fwd-{}-{}",
                        now_millis(),
                        NEXT_ID.fetch_add(1, Ordering::Relaxed)
                    ),
                ) {
                    forwards.push(forward);
                }
            }
        }
    }
    seen.remove(&key);
    Resolved {
        alias: alias.into(),
        host,
        port,
        username,
        identity_file,
        jump,
        forwards,
    }
}

fn aliases(parsed: &Parsed) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for block in &parsed.blocks {
        for pattern in &block.patterns {
            if pattern.starts_with('!') || pattern.contains('*') || pattern.contains('?') {
                continue;
            }
            if seen.insert(pattern.to_ascii_lowercase()) {
                out.push(pattern.clone());
            }
        }
    }
    out
}

fn load() -> (Parsed, PathBuf, bool) {
    let path = config_path();
    if !path.exists() {
        return (Parsed::default(), path, false);
    }
    let text = std::fs::read_to_string(&path).unwrap_or_default();
    (parse(&text), path, true)
}

pub fn preview() -> SshConfigPreview {
    let (parsed, path, exists) = load();
    let hosts = aliases(&parsed)
        .into_iter()
        .map(|alias| {
            let mut warnings = Vec::new();
            let host = resolve(&parsed, &alias, &mut HashSet::new(), &mut warnings);
            SshConfigHost {
                name: host.alias,
                host: host.host,
                port: host.port,
                username: host.username,
                auth_type: if host.identity_file.is_empty() {
                    "agent".into()
                } else {
                    "key".into()
                },
                has_key: !host.identity_file.is_empty(),
                forwards: host.forwards.len(),
            }
        })
        .collect();
    SshConfigPreview {
        path: path.display().to_string(),
        exists,
        warnings: parsed.warnings,
        hosts,
    }
}

pub fn import(names: &[String]) -> Vec<ConnectionInput> {
    let (parsed, _, _) = load();
    aliases(&parsed)
        .into_iter()
        .filter(|alias| names.iter().any(|name| name.eq_ignore_ascii_case(alias)))
        .map(|alias| {
            let mut warnings = Vec::new();
            let host = resolve(&parsed, &alias, &mut HashSet::new(), &mut warnings);
            ConnectionInput {
                id: String::new(),
                name: host.alias,
                host: host.host,
                port: host.port,
                username: host.username,
                auth_type: if host.identity_file.is_empty() {
                    "agent".into()
                } else {
                    "key".into()
                },
                private_key_path: host.identity_file,
                agent: String::new(),
                host_key_policy: "tofu".into(),
                home_dir: String::new(),
                jump: host.jump,
                restore_forwards: Some(true),
                forwards: Some(host.forwards),
                password: None,
                passphrase: None,
                private_key: None,
                clear_password: false,
                clear_passphrase: false,
                clear_private_key: false,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parser_honors_first_scalar_and_accumulates_forwards() {
        let parsed = parse("Host example\n HostName first.example\n HostName second.example\n LocalForward 8080 db:5432\n LocalForward 8081 db:5433\n");
        let mut warnings = Vec::new();
        let host = resolve(&parsed, "example", &mut HashSet::new(), &mut warnings);
        assert_eq!(host.host, "first.example");
        assert_eq!(host.forwards.len(), 2);
    }

    #[test]
    fn negated_host_pattern_wins() {
        let block = Block {
            patterns: vec!["*".into(), "!secret".into()],
            options: HashMap::new(),
        };
        assert!(host_matches(&block, "example"));
        assert!(!host_matches(&block, "secret"));
    }

    #[test]
    fn forward_parser_supports_dynamic_and_ipv6() {
        assert!(parse_forward("1080", "dynamic", "f1".into()).is_some());
        assert!(parse_forward("[::1]:8080 [::1]:5432", "local", "f2".into()).is_some());
    }

    #[test]
    fn proxy_jump_hops_keep_key_and_agent_semantics_without_secrets() {
        let parsed = parse(
            "Host target\n HostName target.example\n ProxyJump bastion,keyed\n\
             Host bastion\n HostName bastion.example\n Port 2222\n\
             Host keyed\n HostName keyed.example\n IdentityFile ~/.ssh/id_jump\n",
        );
        let mut warnings = Vec::new();
        let host = resolve(&parsed, "target", &mut HashSet::new(), &mut warnings);
        assert_eq!(host.jump.len(), 2);
        assert_eq!(host.jump[0].host, "bastion.example");
        assert_eq!(host.jump[0].port, 2222);
        assert_eq!(host.jump[0].auth_type, "agent");
        assert!(host.jump[0].private_key_path.is_empty());
        assert_eq!(host.jump[1].host, "keyed.example");
        assert_eq!(host.jump[1].auth_type, "key");
        assert!(host.jump[1].private_key_path.ends_with("id_jump"));
        // A ProxyJump import never carries credential material.
        for hop in &host.jump {
            assert!(hop.agent.is_empty());
            assert!(hop.password.is_none());
            assert!(hop.passphrase.is_none());
            assert!(hop.private_key.is_none());
            assert!(!hop.clear_password && !hop.clear_passphrase && !hop.clear_private_key);
        }
    }
}
