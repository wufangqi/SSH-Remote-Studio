use crate::credential_store;

pub(crate) const LEGACY_HOSTKEY_PREFIX: &str = "srs-tauri-poc:hostkey:";
pub(crate) const INTERNAL_HOSTKEY_PREFIX: &str = "srs-tauri-internal:hostkey:v1:";
pub(crate) const INTERNAL_AI_PROVIDER_PREFIX: &str = "srs-tauri-internal:ai-provider:v1:";

fn validated_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Credential name must not be empty".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with(&LEGACY_HOSTKEY_PREFIX.to_ascii_lowercase())
        || lower.starts_with(&INTERNAL_HOSTKEY_PREFIX.to_ascii_lowercase())
        || lower.starts_with(&INTERNAL_AI_PROVIDER_PREFIX.to_ascii_lowercase())
    {
        return Err(
            "Reserved internal credential names cannot be accessed through secret commands".into(),
        );
    }
    Ok(trimmed)
}

pub fn set(name: &str, value: &str) -> Result<(), String> {
    credential_store::set(
        &credential_store::user_secret(validated_name(name)?)?,
        value,
    )
}

pub fn get_optional(name: &str) -> Result<Option<String>, String> {
    credential_store::get_optional(&credential_store::user_secret(validated_name(name)?)?)
}

pub fn get(name: &str) -> Result<String, String> {
    credential_store::get(&credential_store::user_secret(validated_name(name)?)?)
}

pub fn exists(name: &str) -> Result<bool, String> {
    Ok(get_optional(name)?.is_some())
}

pub fn delete(name: &str) -> Result<(), String> {
    credential_store::delete(&credential_store::user_secret(validated_name(name)?)?)
}
