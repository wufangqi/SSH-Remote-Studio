//! Deterministic, zero-dependency sensitive-data redaction pipeline run
//! locally in Rust before any prompt leaves the machine.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactResult {
    pub text: String,
    pub redacted_count: usize,
    pub categories: Vec<&'static str>,
}

fn push_cat(categories: &mut Vec<&'static str>, cat: &'static str) {
    if !categories.contains(&cat) {
        categories.push(cat);
    }
}

/// Mask PEM / OpenSSH private key blocks (`-----BEGIN ... PRIVATE KEY-----`).
fn redact_private_keys(input: &str, count: &mut usize, categories: &mut Vec<&'static str>) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_block = false;
    for line in input.split_inclusive('\n') {
        let trimmed = line.trim();
        if !in_block && trimmed.starts_with("-----BEGIN ") && trimmed.contains("PRIVATE KEY-----") {
            in_block = true;
            *count += 1;
            push_cat(categories, "private_key");
            out.push_str("[REDACTED_PRIVATE_KEY]");
            if line.ends_with('\n') {
                out.push('\n');
            }
            continue;
        }
        if in_block {
            if trimmed.starts_with("-----END ") && trimmed.contains("PRIVATE KEY-----") {
                in_block = false;
            }
            continue;
        }
        out.push_str(line);
    }
    out
}

/// Mask `Bearer <token>` values.
fn redact_bearer_tokens(input: &str, count: &mut usize, categories: &mut Vec<&'static str>) -> String {
    let mut out = String::with_capacity(input.len());
    let lower = input.to_ascii_lowercase();
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find("bearer ") {
        let start = cursor + rel;
        let token_start = start + "bearer ".len();
        out.push_str(&input[cursor..token_start]);
        let mut end = token_start;
        for ch in input[token_start..].chars() {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '+' | '/' | '=') {
                end += ch.len_utf8();
            } else {
                break;
            }
        }
        if end - token_start >= 8 {
            out.push_str("[REDACTED_TOKEN]");
            *count += 1;
            push_cat(categories, "bearer_token");
        } else {
            out.push_str(&input[token_start..end]);
        }
        cursor = end;
    }
    out.push_str(&input[cursor..]);
    out
}

/// Mask passwords inside common database / cache / broker URLs.
fn redact_connection_urls(input: &str, count: &mut usize, categories: &mut Vec<&'static str>) -> String {
    const SCHEMES: &[&str] = &[
        "postgres://",
        "postgresql://",
        "mysql://",
        "mariadb://",
        "redis://",
        "rediss://",
        "mongodb://",
        "mongodb+srv://",
        "amqp://",
        "amqps://",
    ];
    let mut current = input.to_owned();
    for scheme in SCHEMES {
        let mut out = String::with_capacity(current.len());
        let lower = current.to_ascii_lowercase();
        let mut cursor = 0;
        while let Some(rel) = lower[cursor..].find(scheme) {
            let start = cursor + rel;
            let auth_start = start + scheme.len();
            out.push_str(&current[cursor..auth_start]);
            // Authority ends at whitespace, slash, query, or quote.
            let auth_end = current[auth_start..]
                .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\''))
                .map(|off| auth_start + off)
                .unwrap_or(current.len());
            let authority = &current[auth_start..auth_end];
            if let Some(at_pos) = authority.rfind('@') {
                let userinfo = &authority[..at_pos];
                if let Some(colon_pos) = userinfo.find(':') {
                    out.push_str(&userinfo[..=colon_pos]);
                    out.push_str("[REDACTED_PASSWORD]");
                    out.push_str(&authority[at_pos..]);
                    *count += 1;
                    push_cat(categories, "connection_password");
                } else {
                    out.push_str(authority);
                }
            } else {
                out.push_str(authority);
            }
            cursor = auth_end;
        }
        out.push_str(&current[cursor..]);
        current = out;
    }
    current
}

/// Mask `.env`-style secret assignments (`API_KEY=...`, `PASSWORD=...`, etc.).
fn redact_env_secrets(input: &str, count: &mut usize, categories: &mut Vec<&'static str>) -> String {
    const SECRET_KEY_HINTS: &[&str] = &[
        "PASSWORD",
        "PASSWD",
        "SECRET",
        "API_KEY",
        "APIKEY",
        "ACCESS_KEY",
        "PRIVATE_KEY",
        "AUTH_TOKEN",
        "ACCESS_TOKEN",
        "REFRESH_TOKEN",
        "TOKEN",
    ];
    let mut out = String::with_capacity(input.len());
    for line in input.split_inclusive('\n') {
        let newline = if line.ends_with("\r\n") {
            "\r\n"
        } else if line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let body = &line[..line.len() - newline.len()];
        if let Some(eq) = body.find('=') {
            let key_part = body[..eq].trim();
            let clean_key = key_part
                .strip_prefix("export ")
                .unwrap_or(key_part)
                .trim()
                .to_ascii_uppercase();
            let val_part = body[eq + 1..].trim();
            let looks_like_key = !clean_key.is_empty()
                && clean_key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_');
            let is_secret = looks_like_key
                && SECRET_KEY_HINTS.iter().any(|hint| clean_key.contains(hint));
            if is_secret && !val_part.is_empty() && !val_part.starts_with("[REDACTED") {
                out.push_str(&body[..=eq]);
                out.push_str("[REDACTED_SECRET]");
                out.push_str(newline);
                *count += 1;
                push_cat(categories, "env_secret");
                continue;
            }
        }
        out.push_str(line);
    }
    out
}

pub fn redact_text(input: &str) -> RedactResult {
    let mut count = 0;
    let mut categories = Vec::new();
    let step1 = redact_private_keys(input, &mut count, &mut categories);
    let step2 = redact_bearer_tokens(&step1, &mut count, &mut categories);
    let step3 = redact_connection_urls(&step2, &mut count, &mut categories);
    let step4 = redact_env_secrets(&step3, &mut count, &mut categories);
    RedactResult {
        text: step4,
        redacted_count: count,
        categories,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_private_key_blocks() {
        let input = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\ndef456\n-----END OPENSSH PRIVATE KEY-----\nafter\n";
        let res = redact_text(input);
        assert!(!res.text.contains("abc123"));
        assert!(res.text.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(res.text.contains("before"));
        assert!(res.text.contains("after"));
        assert_eq!(res.redacted_count, 1);
    }

    #[test]
    fn redacts_bearer_and_connection_passwords_and_env_secrets() {
        let input = concat!(
            "Authorization: Bearer sk-live-1234567890abcdef\n",
            "DATABASE_URL=postgres://admin:supersecret@db.internal:5432/app\n",
            "REDIS_URL=redis://:redispass@127.0.0.1:6379/0\n",
            "export OPENAI_API_KEY=sk-proj-xyz987654\n",
            "SAFE_HOST=10.0.0.8\n"
        );
        let res = redact_text(input);
        assert!(!res.text.contains("sk-live-1234567890abcdef"));
        assert!(!res.text.contains("supersecret"));
        assert!(!res.text.contains("redispass"));
        assert!(!res.text.contains("sk-proj-xyz987654"));
        assert!(res.text.contains("SAFE_HOST=10.0.0.8"));
        assert!(res.redacted_count >= 4);
    }
}
