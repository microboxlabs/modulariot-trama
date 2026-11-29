use crate::audit::Health;
use crate::error::{Error, Result};
use crate::parse::{as_object, reject_unknown};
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
    UsernamePassword { username: String, password: String },
    CustomHeader { header: String, value: String },
    #[serde(rename = "OAUTH2_CLIENT_CREDENTIALS", rename_all = "camelCase")]
    OAuth2ClientCredentials {
        token_url: String,
        client_id: String,
        client_secret: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_auth: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SshKey {
        username: String,
        private_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        passphrase: Option<String>,
    },
}

impl fmt::Debug for CredentialInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CredentialInput({:?})", self.kind())
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CredentialKind {
    #[serde(rename = "NONE")]
    None,
    #[serde(rename = "BEARER")]
    Bearer,
    #[serde(rename = "API_KEY_HEADER")]
    ApiKeyHeader,
    #[serde(rename = "API_KEY_QUERY")]
    ApiKeyQuery,
    #[serde(rename = "BASIC")]
    Basic,
    #[serde(rename = "SERVICE_ACCOUNT")]
    ServiceAccount,
    #[serde(rename = "USERNAME_PASSWORD")]
    UsernamePassword,
    #[serde(rename = "CUSTOM_HEADER")]
    CustomHeader,
    #[serde(rename = "OAUTH2_CLIENT_CREDENTIALS")]
    OAuth2ClientCredentials,
    #[serde(rename = "SSH_KEY")]
    SshKey,
}

/// One field of a credential kind, beyond `kind` itself.
#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FieldSpec {
    pub key: &'static str,
    pub secret: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
}

const fn field(key: &'static str) -> FieldSpec {
    FieldSpec { key, secret: false, optional: false }
}
const fn secret(key: &'static str) -> FieldSpec {
    FieldSpec { key, secret: true, optional: false }
}
const fn optional(key: &'static str) -> FieldSpec {
    FieldSpec { key, secret: false, optional: true }
}

#[derive(Serialize, Clone, Copy, Debug)]
pub struct KindSpec {
    pub kind: CredentialKind,
    pub fields: &'static [FieldSpec],
}

/// Every credential kind and its fields. New kinds are new rows.
pub const KINDS: &[KindSpec] = &[
    KindSpec { kind: CredentialKind::None, fields: &[] },
    KindSpec { kind: CredentialKind::UsernamePassword, fields: &[field("username"), secret("password")] },
    KindSpec { kind: CredentialKind::Bearer, fields: &[secret("token")] },
    KindSpec { kind: CredentialKind::CustomHeader, fields: &[field("header"), secret("value")] },
    KindSpec { kind: CredentialKind::ApiKeyHeader, fields: &[field("header"), secret("value")] },
    KindSpec { kind: CredentialKind::ApiKeyQuery, fields: &[field("param"), secret("value")] },
    KindSpec { kind: CredentialKind::Basic, fields: &[field("username"), secret("password")] },
    KindSpec {
        kind: CredentialKind::OAuth2ClientCredentials,
        fields: &[field("tokenUrl"), field("clientId"), secret("clientSecret"), optional("scope"), optional("clientAuth")],
    },
    KindSpec { kind: CredentialKind::ServiceAccount, fields: &[field("projectId"), field("clientEmail"), secret("privateKey")] },
    KindSpec {
        kind: CredentialKind::SshKey,
        fields: &[field("username"), secret("privateKey"), FieldSpec { key: "passphrase", secret: true, optional: true }],
    },
];

impl CredentialKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CredentialKind::None => "NONE",
            CredentialKind::Bearer => "BEARER",
            CredentialKind::ApiKeyHeader => "API_KEY_HEADER",
            CredentialKind::ApiKeyQuery => "API_KEY_QUERY",
            CredentialKind::Basic => "BASIC",
            CredentialKind::ServiceAccount => "SERVICE_ACCOUNT",
            CredentialKind::UsernamePassword => "USERNAME_PASSWORD",
            CredentialKind::CustomHeader => "CUSTOM_HEADER",
            CredentialKind::OAuth2ClientCredentials => "OAUTH2_CLIENT_CREDENTIALS",
            CredentialKind::SshKey => "SSH_KEY",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        KINDS.iter().map(|k| k.kind).find(|k| k.as_str() == s)
    }

    pub fn fields(self) -> &'static [FieldSpec] {
        KINDS.iter().find(|k| k.kind == self).map(|k| k.fields).unwrap_or_default()
    }
}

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
    /// Display name. Older rows and server rows use the ref.
    #[serde(default)]
    pub name: String,
    /// The kind's non-secret fields, such as a username or a token URL.
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub fields: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<Health>,
}

/// Auth for an outbound request, resolved from a stored credential.
#[derive(Clone, PartialEq)]
pub enum Resolved {
    None,
    HttpAuth { headers: Vec<(String, String)>, query: Vec<(String, String)>, custom: bool },
    OAuth2 { token_url: String, client_id: String, client_secret: String, scope: Option<String>, body_auth: bool },
    Login { username: String, password: String },
    ServiceAccount,
    SshKey,
}

impl fmt::Debug for Resolved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Resolved::None => "None",
            Resolved::HttpAuth { .. } => "HttpAuth(..)",
            Resolved::OAuth2 { .. } => "OAuth2(..)",
            Resolved::Login { .. } => "Login(..)",
            Resolved::ServiceAccount => "ServiceAccount",
            Resolved::SshKey => "SshKey",
        })
    }
}

impl Resolved {
    /// The secret strings in it, to strip from any error text.
    pub fn secrets(&self) -> Vec<&str> {
        match self {
            Resolved::HttpAuth { headers, query, .. } => headers.iter().chain(query).map(|(_, v)| v.as_str()).collect(),
            Resolved::OAuth2 { client_secret, .. } => vec![client_secret],
            Resolved::Login { password, .. } => vec![password],
            _ => vec![],
        }
    }
}

/// Headers a custom-header credential may not set: hop-by-hop, framing,
/// cookies and the ones an operation sends itself.
pub const DENIED_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "content-type",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "upgrade",
    "te",
    "trailer",
    "expect",
    "cookie",
    "set-cookie",
    "accept",
    "accept-encoding",
    "cache-control",
    "prefer",
    "range",
    "origin",
];

pub fn header_problem(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let token = !name.is_empty() && name.len() <= 128 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
    if !token {
        return Some("\"header\" must be a header name such as x-api-key".into());
    }
    if DENIED_HEADERS.contains(&lower.as_str()) || lower.starts_with("proxy-") || lower.starts_with("sec-") {
        return Some(format!("The header \"{name}\" cannot be set by a credential"));
    }
    None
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
            CredentialInput::UsernamePassword { .. } => CredentialKind::UsernamePassword,
            CredentialInput::CustomHeader { .. } => CredentialKind::CustomHeader,
            CredentialInput::OAuth2ClientCredentials { .. } => CredentialKind::OAuth2ClientCredentials,
            CredentialInput::SshKey { .. } => CredentialKind::SshKey,
        }
    }

    /// At most the last four characters, nothing below 12; a username, client
    /// email or client id as it is.
    pub fn preview(&self) -> Option<String> {
        let tail = |s: &str| {
            let chars: Vec<char> = s.chars().collect();
            (s.encode_utf16().count() >= 12).then(|| format!("…{}", chars[chars.len().saturating_sub(4)..].iter().collect::<String>()))
        };
        match self {
            CredentialInput::None => None,
            CredentialInput::Bearer { token } => tail(token),
            CredentialInput::ApiKeyHeader { value, .. } | CredentialInput::ApiKeyQuery { value, .. } | CredentialInput::CustomHeader { value, .. } => tail(value),
            CredentialInput::Basic { username, .. } | CredentialInput::UsernamePassword { username, .. } | CredentialInput::SshKey { username, .. } => {
                Some(username.clone())
            }
            CredentialInput::ServiceAccount { client_email, .. } => Some(client_email.clone()),
            CredentialInput::OAuth2ClientCredentials { client_id, .. } => Some(client_id.clone()),
        }
    }

    pub fn public_fields(&self) -> Map<String, Value> {
        let Ok(Value::Object(all)) = serde_json::to_value(self) else { return Map::new() };
        let specs = self.kind().fields();
        all.into_iter().filter(|(k, _)| specs.iter().any(|f| f.key == k && !f.secret)).collect()
    }

    pub fn apply(&self) -> Resolved {
        let header = |name: &str, value: String| Resolved::HttpAuth { headers: vec![(name.into(), value)], query: vec![], custom: false };
        match self {
            CredentialInput::None => Resolved::None,
            CredentialInput::Bearer { token } => header("Authorization", format!("Bearer {token}")),
            CredentialInput::ApiKeyHeader { header: name, value } => header(name, value.clone()),
            CredentialInput::CustomHeader { header: name, value } => {
                Resolved::HttpAuth { headers: vec![(name.clone(), value.clone())], query: vec![], custom: true }
            }
            CredentialInput::ApiKeyQuery { param, value } => Resolved::HttpAuth { headers: vec![], query: vec![(param.clone(), value.clone())], custom: false },
            CredentialInput::Basic { username, password } => {
                header("Authorization", format!("Basic {}", STANDARD.encode(format!("{username}:{password}"))))
            }
            CredentialInput::UsernamePassword { username, password } => Resolved::Login { username: username.clone(), password: password.clone() },
            CredentialInput::OAuth2ClientCredentials { token_url, client_id, client_secret, scope, client_auth } => Resolved::OAuth2 {
                token_url: token_url.clone(),
                client_id: client_id.clone(),
                client_secret: client_secret.clone(),
                scope: scope.clone(),
                body_auth: client_auth.as_deref() == Some("body"),
            },
            CredentialInput::ServiceAccount { .. } => Resolved::ServiceAccount,
            CredentialInput::SshKey { .. } => Resolved::SshKey,
        }
    }
}

fn kind_list() -> String {
    KINDS.iter().map(|k| k.kind.as_str()).collect::<Vec<_>>().join(", ")
}

/// A known kind, exactly its fields, each a non-empty string. With
/// `existing` of the same kind, omitted secret fields keep their stored value.
pub fn parse_input_keeping(body: &Value, existing: Option<&CredentialInput>) -> Result<CredentialInput> {
    let raw = as_object(body)?;
    let kind = raw
        .get("kind")
        .and_then(Value::as_str)
        .and_then(CredentialKind::parse)
        .ok_or_else(|| Error::invalid(format!("\"kind\" must be one of {}", kind_list())))?;
    let fields = kind.fields();
    let allowed: Vec<&str> = std::iter::once("kind").chain(fields.iter().map(|f| f.key)).collect();
    reject_unknown(raw, &allowed)?;
    let kept = match existing {
        Some(e) if e.kind() == kind => serde_json::to_value(e).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default(),
        _ => Map::new(),
    };
    let mut clean = Map::new();
    clean.insert("kind".into(), kind.as_str().into());
    for f in fields {
        match raw.get(f.key) {
            Some(Value::String(s)) if !s.trim().is_empty() => {
                clean.insert(f.key.into(), s.clone().into());
            }
            None | Some(Value::Null) if f.secret && kept.contains_key(f.key) => {
                clean.insert(f.key.into(), kept[f.key].clone());
            }
            None | Some(Value::Null) if f.optional => {}
            _ => return Err(Error::invalid(format!("\"{}\" must be a non-empty string", f.key))),
        }
    }
    let input: CredentialInput = serde_json::from_value(Value::Object(clean)).map_err(|_| Error::invalid("Invalid credential"))?;
    check(&input)?;
    Ok(input)
}

/// The server's `parseCredentialInput`.
pub fn parse_input(body: &Value) -> Result<CredentialInput> {
    parse_input_keeping(body, None)
}

fn check(input: &CredentialInput) -> Result<()> {
    match input {
        CredentialInput::CustomHeader { header, .. } => header_problem(header).map_or(Ok(()), |p| Err(Error::invalid(p))),
        CredentialInput::OAuth2ClientCredentials { token_url, client_auth, .. } => {
            if let Some(problem) = crate::net::secure_url_problem(token_url, "The token URL") {
                return Err(Error::invalid(problem));
            }
            match client_auth.as_deref() {
                None | Some("basic") | Some("body") => Ok(()),
                Some(_) => Err(Error::invalid("\"clientAuth\" is basic or body")),
            }
        }
        _ => Ok(()),
    }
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
    fn new_kinds_and_their_checks() {
        let o = parse_input(&json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": "https://auth.example.com/token", "clientId": "app", "clientSecret": "s3cret-value" }))
            .unwrap();
        assert_eq!(o.public_fields(), json!({ "tokenUrl": "https://auth.example.com/token", "clientId": "app" }).as_object().unwrap().clone());
        assert!(parse_input(&json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": "http://auth.example.com/t", "clientId": "a", "clientSecret": "s" })).is_err());
        assert!(parse_input(&json!({ "kind": "CUSTOM_HEADER", "header": "X-Tenant-Key", "value": "v" })).is_ok());
        for bad in ["Host", "cookie", "Proxy-Authorization", "content-length", "bad header"] {
            assert!(parse_input(&json!({ "kind": "CUSTOM_HEADER", "header": bad, "value": "v" })).is_err(), "{bad}");
        }
        let ssh = parse_input(&json!({ "kind": "SSH_KEY", "username": "deploy", "privateKey": "-----BEGIN" })).unwrap();
        assert_eq!(ssh.preview().as_deref(), Some("deploy"));
        let up = parse_input(&json!({ "kind": "USERNAME_PASSWORD", "username": "reader", "password": "pw" })).unwrap();
        assert!(matches!(up.apply(), Resolved::Login { .. }));
    }

    #[test]
    fn omitted_secrets_keep_the_stored_value() {
        let old = parse_input(&json!({ "kind": "USERNAME_PASSWORD", "username": "reader", "password": "pw-1" })).unwrap();
        let new = parse_input_keeping(&json!({ "kind": "USERNAME_PASSWORD", "username": "reader2" }), Some(&old)).unwrap();
        assert_eq!(new, CredentialInput::UsernamePassword { username: "reader2".into(), password: "pw-1".into() });
        assert!(parse_input_keeping(&json!({ "kind": "USERNAME_PASSWORD" }), Some(&old)).is_err());
        assert!(parse_input_keeping(&json!({ "kind": "BASIC", "username": "x" }), Some(&old)).is_err());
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
        let o = CredentialInput::OAuth2ClientCredentials { token_url: "t".into(), client_id: "c".into(), client_secret: "s".into(), scope: None, client_auth: None };
        assert_eq!(serde_json::to_string(&o).unwrap(), r#"{"kind":"OAUTH2_CLIENT_CREDENTIALS","tokenUrl":"t","clientId":"c","clientSecret":"s"}"#);
    }
}
