//! Stored read-only operations under a datasource. See CONTRACT.md.

use crate::error::{Error, Result};
use crate::parse::{is_parameter_name, text_fits};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const MAX_PARAMETERS: usize = 100;
pub const MAX_OPERATIONS: usize = 100;
pub const MAX_PATH: usize = 1024;
pub const MAX_URL: usize = 16_384;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationKind {
    #[serde(rename = "HTTP_GET")]
    HttpGet,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ParameterType {
    String,
    Number,
    Boolean,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Parameter {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ParameterType,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
    pub constant: Option<Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Isolation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_scoped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_parameter: Option<String>,
}

impl Default for Isolation {
    fn default() -> Self {
        Self { credential_scoped: Some(true), tenant_parameter: None }
    }
}

fn yes() -> bool {
    true
}

/// The body that creates or replaces an operation.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationInput {
    pub name: String,
    pub kind: OperationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "yes")]
    pub is_active: bool,
    pub path: String,
    #[serde(default)]
    pub parameters: Vec<Parameter>,
    #[serde(default)]
    pub isolation: Isolation,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub id: String,
    pub connection_id: String,
    #[serde(flatten)]
    pub input: OperationInput,
    pub updated_at: String,
}

fn type_name(kind: ParameterType) -> &'static str {
    match kind {
        ParameterType::String => "string",
        ParameterType::Number => "number",
        ParameterType::Boolean => "boolean",
    }
}

fn type_matches(kind: ParameterType, v: &Value) -> bool {
    match (kind, v) {
        (ParameterType::String, Value::String(s)) => text_fits(s),
        (ParameterType::Number, Value::Number(_)) => true,
        (ParameterType::Boolean, Value::Bool(_)) => true,
        _ => false,
    }
}

fn path_segments(path: &str) -> Result<Vec<&str>> {
    let path = path.strip_prefix('/').unwrap_or(path);
    let bad = || {
        Error::invalid(
            "\"path\" must be a relative path such as rpc/trips_by_day: segments of letters, digits, _ . ~ -, without .., ? or #",
        )
    };
    if path.is_empty() || path.len() > MAX_PATH {
        return Err(bad());
    }
    let segments: Vec<&str> = path.split('/').collect();
    let segment_ok = |s: &&str| {
        !s.is_empty() && *s != "." && *s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '~' | '-'))
    };
    if segments.iter().all(segment_ok) {
        Ok(segments)
    } else {
        Err(bad())
    }
}

pub fn parse_input(body: &Value) -> Result<OperationInput> {
    if !body.is_object() {
        return Err(Error::invalid("Body must be a JSON object"));
    }
    let mut op: OperationInput = serde_json::from_value(body.clone()).map_err(|e| Error::invalid(format!("Invalid operation: {e}")))?;
    op.name = op.name.trim().to_string();
    if op.name.is_empty() || op.name.chars().count() > 200 {
        return Err(Error::invalid("\"name\" must be a non-empty string of at most 200 characters"));
    }
    path_segments(&op.path)?;
    op.path = op.path.trim_start_matches('/').to_string();
    if op.parameters.len() > MAX_PARAMETERS {
        return Err(Error::invalid(format!("An operation declares at most {MAX_PARAMETERS} parameters")));
    }
    let mut seen = std::collections::HashSet::new();
    for p in &op.parameters {
        if !is_parameter_name(&p.name) {
            return Err(Error::invalid(format!("Parameter \"{}\" must match [A-Za-z_][A-Za-z0-9_]* (at most 128)", p.name)));
        }
        if !seen.insert(p.name.as_str()) {
            return Err(Error::invalid(format!("Parameter \"{}\" is declared twice", p.name)));
        }
        if let Some(c) = &p.constant {
            if !type_matches(p.kind, c) {
                return Err(Error::invalid(format!("The const of \"{}\" must be a {}", p.name, type_name(p.kind))));
            }
        }
    }
    match (&op.isolation.credential_scoped, &op.isolation.tenant_parameter) {
        (Some(true), None) => {}
        (None, Some(name)) if is_parameter_name(name) && !seen.contains(name.as_str()) => {}
        _ => {
            return Err(Error::invalid(
                "\"isolation\" is {\"credentialScoped\": true} or {\"tenantParameter\": \"<name>\"} with a name no parameter declares",
            ))
        }
    }
    Ok(op)
}

/// The URL to call: the datasource target, the operation path as segments,
/// then the parameters as query pairs. Every value is encoded by `url`.
pub fn request_url(target: &str, op: &OperationInput, tenant: &str, supplied: &Value) -> Result<Url> {
    let mut url = Url::parse(target).map_err(|_| Error::invalid("The connection URL is not a URL"))?;
    if url.query().is_some() {
        return Err(Error::invalid("The connection URL has a query string; operations need a base URL without one"));
    }
    let empty = Map::new();
    let supplied = match supplied {
        Value::Null => &empty,
        Value::Object(m) => m,
        _ => return Err(Error::invalid("\"parameters\" must be an object")),
    };
    if let Some(k) = supplied.keys().find(|k| !op.parameters.iter().any(|p| &p.name == *k)) {
        return Err(Error::invalid(format!("The operation does not declare a parameter \"{k}\"")));
    }
    url.path_segments_mut()
        .map_err(|_| Error::invalid("The connection URL cannot take a path"))?
        .pop_if_empty()
        .extend(path_segments(&op.path)?);
    {
        let mut query = url.query_pairs_mut();
        for p in &op.parameters {
            let value = match (&p.constant, supplied.get(&p.name)) {
                (Some(c), Some(v)) if v != c => {
                    return Err(Error::invalid(format!("\"{}\" has a fixed value and cannot be changed", p.name)))
                }
                (Some(c), _) => c,
                (None, Some(Value::Null)) | (None, None) if p.required => {
                    return Err(Error::invalid(format!("\"{}\" is required", p.name)))
                }
                (None, Some(Value::Null)) | (None, None) => continue,
                (None, Some(v)) => v,
            };
            if !type_matches(p.kind, value) {
                return Err(Error::invalid(format!("\"{}\" must be a {}", p.name, type_name(p.kind))));
            }
            let text = match value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            query.append_pair(&p.name, &text);
        }
        if let Some(name) = &op.isolation.tenant_parameter {
            query.append_pair(name, tenant);
        }
    }
    if url.query() == Some("") {
        url.set_query(None);
    }
    if url.as_str().len() > MAX_URL {
        return Err(Error::invalid("The request URL is too long"));
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn op(parameters: Value) -> OperationInput {
        parse_input(&json!({ "name": "Viajes", "kind": "HTTP_GET", "path": "rpc/trips", "parameters": parameters })).unwrap()
    }

    #[test]
    fn parses_defaults_and_refuses_unknown_fields() {
        let o = op(json!([]));
        assert!(o.is_active);
        assert_eq!(o.isolation, Isolation::default());
        let e = parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "a", "token": "s" })).unwrap_err();
        assert!(e.message.contains("unknown field `token`"), "{}", e.message);
        assert!(parse_input(&json!({ "name": "x", "kind": "HTTP_POST", "path": "a" })).is_err());
        assert!(parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "a", "parameters": [{ "name": "a", "type": "string", "pattern": "." }] })).is_err());
    }

    #[test]
    fn refuses_paths_that_leave_the_connection() {
        for path in ["", "../admin", "a/../b", "a?x=1", "a#b", "https://evil.example/x", "a//b", "a b", "%2e%2e"] {
            assert!(parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": path })).is_err(), "{path}");
        }
        assert_eq!(parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "/rpc/f" })).unwrap().path, "rpc/f");
    }

    #[test]
    fn checks_parameters_and_isolation() {
        let bad = |p: Value| parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "a", "parameters": p })).is_err();
        assert!(bad(json!([{ "name": "1a", "type": "string" }])));
        assert!(bad(json!([{ "name": "a", "type": "string" }, { "name": "a", "type": "number" }])));
        assert!(bad(json!([{ "name": "a", "type": "number", "const": "1" }])));
        assert!(bad(json!([{ "name": "a", "type": "object" }])));
        let iso = |i: Value| parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "a", "parameters": [{ "name": "a", "type": "string" }], "isolation": i }));
        assert!(iso(json!({ "tenantParameter": "p_org" })).is_ok());
        assert!(iso(json!({ "tenantParameter": "a" })).is_err());
        assert!(iso(json!({ "credentialScoped": false })).is_err());
        assert!(iso(json!({ "credentialScoped": true, "tenantParameter": "p_org" })).is_err());
    }

    #[test]
    fn encodes_values_into_the_query_and_keeps_consts() {
        let o = op(json!([
            { "name": "q", "type": "string", "required": true },
            { "name": "n", "type": "number" },
            { "name": "client", "type": "string", "const": "c-1" }
        ]));
        let url = request_url("https://data.example.com/rest/v1/", &o, "local", &json!({ "q": "a&b=c /?#", "n": 5 })).unwrap();
        assert_eq!(url.as_str(), "https://data.example.com/rest/v1/rpc/trips?q=a%26b%3Dc+%2F%3F%23&n=5&client=c-1");
        assert!(request_url("https://data.example.com/rest/v1", &o, "local", &json!({})).unwrap_err().message.contains("required"));
        assert!(request_url("https://data.example.com/rest/v1", &o, "local", &json!({ "q": "x", "client": "c-2" })).is_err());
        assert!(request_url("https://data.example.com/rest/v1", &o, "local", &json!({ "q": "x", "client": "c-1" })).is_ok());
        assert!(request_url("https://data.example.com/rest/v1", &o, "local", &json!({ "q": "x", "other": 1 })).is_err());
        assert!(request_url("https://data.example.com/rest/v1", &o, "local", &json!({ "q": 1 })).is_err());
        assert!(request_url("https://data.example.com/rest/v1?apikey=x", &o, "local", &json!({ "q": "x" })).is_err());
    }

    #[test]
    fn inserts_the_tenant_parameter() {
        let o = parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "rpc/f", "isolation": { "tenantParameter": "p_org" } })).unwrap();
        let url = request_url("http://127.0.0.1:9/", &o, "local", &Value::Null).unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:9/rpc/f?p_org=local");
    }
}
