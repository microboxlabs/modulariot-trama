//! Body checks with the server's messages. Messages name fields, never values.

use crate::error::{Error, Result};
use serde_json::{Map, Value};

pub fn as_object(body: &Value) -> Result<&Map<String, Value>> {
    body.as_object().ok_or_else(|| Error::invalid("Body must be a JSON object"))
}

pub fn reject_unknown(raw: &Map<String, Value>, allowed: &[&str]) -> Result<()> {
    match raw.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(key) => Err(Error::invalid(format!("Unknown field \"{key}\""))),
        None => Ok(()),
    }
}

pub fn require_string(raw: &Map<String, Value>, field: &str) -> Result<String> {
    match raw.get(field) {
        Some(Value::String(s)) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(Error::invalid(format!("\"{field}\" must be a non-empty string"))),
    }
}

pub fn optional_string(raw: &Map<String, Value>, field: &str) -> Result<Option<String>> {
    match raw.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(Error::invalid(format!("\"{field}\" must be a string"))),
    }
}

/// `^[A-Za-z_]\w{0,127}$`, the HTTP operation parameter name.
pub fn is_parameter_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && name.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Operation ids: 1 to 128 of `[A-Za-z0-9_.-]`, starting with a letter or digit.
pub fn is_operation_id(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric())
        && id.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The contract's text limit: 2048 code points and 4096 UTF-16 units.
pub fn text_fits(s: &str) -> bool {
    s.chars().count() <= 2048 && s.encode_utf16().count() <= 4096
}
