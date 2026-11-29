use crate::error::{Error, Result};
use crate::parse::{as_object, reject_unknown, require_string};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// A credential as an operator supplies it. Serialized only to be encrypted.
#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CredentialInput {
    None,
    Bearer { token: String },
    ApiKeyHeader { header: String, value: String },
    ApiKeyQuery { param: String, value: String },
    Basic { username: String, password: String },
    #[serde(rename_all = "camelCase")]
    ServiceAccount { project_id: String, client_email: String, private_key: String },
}

impl fmt::Debug for CredentialInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CredentialInput({:?})", self.kind())
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CredentialKind {
    None,
    Bearer,
    ApiKeyHeader,
    ApiKeyQuery,
    Basic,
    ServiceAccount,
}

impl CredentialKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CredentialKind::None => "NONE",
            CredentialKind::Bearer => "BEARER",
            CredentialKind::ApiKeyHeader => "API_KEY_HEADER",
            CredentialKind::ApiKeyQuery => "API_KEY_QUERY",
            CredentialKind::Basic => "BASIC",
            CredentialKind::ServiceAccount => "SERVICE_ACCOUNT",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        FIELDS.iter().find(|(k, _)| k.as_str() == s).map(|(k, _)| *k)
    }
}

/// The fields each kind takes, beyond `kind` itself.
const FIELDS: [(CredentialKind, &[&str]); 6] = [
    (CredentialKind::None, &[]),
    (CredentialKind::Bearer, &["token"]),
    (CredentialKind::ApiKeyHeader, &["header", "value"]),
    (CredentialKind::ApiKeyQuery, &["param", "value"]),
    (CredentialKind::Basic, &["username", "password"]),
    (CredentialKind::ServiceAccount, &["projectId", "clientEmail", "privateKey"]),
];

/// What may be told about a stored credential.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialSummary {
    #[serde(rename = "ref")]
    pub reference: String,
    pub kind: CredentialKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    pub updated_at: String,
}

/// Auth to put on an outbound request, resolved from a stored credential.
#[derive(Clone, PartialEq)]
pub enum Resolved {
    None,
    HttpAuth { headers: Vec<(String, String)>, query: Vec<(String, String)> },
    ServiceAccount,
}

impl fmt::Debug for Resolved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Resolved::None => f.write_str("None"),
            Resolved::HttpAuth { .. } => f.write_str("HttpAuth(..)"),
            Resolved::ServiceAccount => f.write_str("ServiceAccount"),
        }
    }
}

impl CredentialInput {
    pub fn kind(&self) -> CredentialKind {
        match self {
            CredentialInput::None => CredentialKind::None,
            CredentialInput::Bearer { .. } => CredentialKind::Bearer,
            CredentialInput::ApiKeyHeader { .. } => CredentialKind::ApiKeyHeader,
            CredentialInput::ApiKeyQuery { .. } => CredentialKind::ApiKeyQuery,
            CredentialInput::Basic { .. } => CredentialKind::Basic,
            CredentialInput::ServiceAccount { .. } => CredentialKind::ServiceAccount,
        }
    }

    /// At most the last four characters, nothing below 12; the BASIC username;
    /// the service account's client email.
    pub fn preview(&self) -> Option<String> {
        let tail = |s: &str| {
            let chars: Vec<char> = s.chars().collect();
            (s.encode_utf16().count() >= 12).then(|| format!("…{}", chars[chars.len().saturating_sub(4)..].iter().collect::<String>()))
        };
        match self {
            CredentialInput::None => None,
            CredentialInput::Bearer { token } => tail(token),
            CredentialInput::ApiKeyHeader { value, .. } | CredentialInput::ApiKeyQuery { value, .. } => tail(value),
            CredentialInput::Basic { username, .. } => Some(username.clone()),
            CredentialInput::ServiceAccount { client_email, .. } => Some(client_email.clone()),
        }
    }

    pub fn apply(&self) -> Resolved {
        let header = |name: &str, value: String| Resolved::HttpAuth { headers: vec![(name.into(), value)], query: vec![] };
        match self {
            CredentialInput::None => Resolved::None,
            CredentialInput::Bearer { token } => header("Authorization", format!("Bearer {token}")),
            CredentialInput::ApiKeyHeader { header: name, value } => header(name, value.clone()),
            CredentialInput::ApiKeyQuery { param, value } => Resolved::HttpAuth { headers: vec![], query: vec![(param.clone(), value.clone())] },
            CredentialInput::Basic { username, password } => {
                header("Authorization", format!("Basic {}", STANDARD.encode(format!("{username}:{password}"))))
            }
            CredentialInput::ServiceAccount { .. } => Resolved::ServiceAccount,
        }
    }
}

/// The server's `parseCredentialInput`: a known kind, exactly its fields, each a non-empty string.
pub fn parse_input(body: &Value) -> Result<CredentialInput> {
    let raw = as_object(body)?;
    let kind = raw.get("kind").and_then(Value::as_str).and_then(CredentialKind::parse).ok_or_else(|| {
        Error::invalid("\"kind\" must be one of NONE, BEARER, API_KEY_HEADER, API_KEY_QUERY, BASIC, SERVICE_ACCOUNT")
    })?;
    let fields = FIELDS.iter().find(|(k, _)| *k == kind).map(|(_, f)| *f).unwrap_or_default();
    let allowed: Vec<&str> = std::iter::once("kind").chain(fields.iter().copied()).collect();
    reject_unknown(raw, &allowed)?;
    let mut clean = Map::new();
    clean.insert("kind".into(), kind.as_str().into());
    for field in fields {
        clean.insert((*field).into(), require_string(raw, field)?.into());
    }
    serde_json::from_value(Value::Object(clean)).map_err(|_| Error::invalid("Invalid credential"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_each_kind_and_refuses_unknown_or_empty_fields() {
        assert_eq!(parse_input(&json!({ "kind": "NONE" })).unwrap(), CredentialInput::None);
        let basic = parse_input(&json!({ "kind": "BASIC", "username": "u", "password": "p" })).unwrap();
        assert_eq!(basic.kind(), CredentialKind::Basic);
        let sa = parse_input(&json!({ "kind": "SERVICE_ACCOUNT", "projectId": "p", "clientEmail": "a@p", "privateKey": "k" })).unwrap();
        assert_eq!(sa.preview().as_deref(), Some("a@p"));
        let e = parse_input(&json!({ "kind": "BEARER", "tokn": "x" })).unwrap_err();
        assert_eq!(e.message, "Unknown field \"tokn\"");
        let e = parse_input(&json!({ "kind": "BEARER", "token": "  " })).unwrap_err();
        assert_eq!(e.message, "\"token\" must be a non-empty string");
        assert!(parse_input(&json!({ "kind": "constructor" })).is_err());
        assert!(parse_input(&json!({ "kind": "secret-looking-kind" })).unwrap_err().message.contains("must be one of"));
        assert!(parse_input(&json!([])).is_err());
    }

    #[test]
    fn previews_show_at_most_four_characters_of_long_secrets() {
        let bearer = |t: &str| CredentialInput::Bearer { token: t.into() };
        assert_eq!(bearer("0123456789abcdef").preview().as_deref(), Some("…cdef"));
        assert_eq!(bearer("short-token").preview(), None);
        assert_eq!(format!("{:?}", bearer("0123456789abcdef")), "CredentialInput(Bearer)");
    }

    #[test]
    fn plaintext_keeps_the_server_field_names() {
        let sa = CredentialInput::ServiceAccount { project_id: "p".into(), client_email: "e".into(), private_key: "k".into() };
        assert_eq!(serde_json::to_string(&sa).unwrap(), r#"{"kind":"SERVICE_ACCOUNT","projectId":"p","clientEmail":"e","privateKey":"k"}"#);
        let basic = CredentialInput::Basic { username: "u".into(), password: "p".into() };
        match basic.apply() {
            Resolved::HttpAuth { headers, .. } => assert_eq!(headers, [("Authorization".to_string(), "Basic dTpw".to_string())]),
            _ => panic!(),
        }
    }
}
