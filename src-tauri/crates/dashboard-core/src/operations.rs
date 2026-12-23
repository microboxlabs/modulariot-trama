//! Stored read-only operations under a datasource. See CONTRACT.md.

use crate::error::{Error, Result};
use crate::parse::{is_parameter_name, text_fits};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const MAX_PARAMETERS: usize = 100;
pub const MAX_OPERATIONS: usize = 100;
pub const MAX_PATH: usize = 1024;
pub const MAX_URL: usize = 16_384;
pub const MAX_STATEMENT: usize = 20_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationKind {
    #[serde(rename = "HTTP_GET")]
    HttpGet,
    #[serde(rename = "SQL")]
    Sql,
    /// An SAP OData read: `<service>/<EntitySet>?<options>`.
    #[serde(rename = "ODATA")]
    Odata,
    /// A Salesforce SOQL query.
    #[serde(rename = "SOQL")]
    Soql,
    /// An Odoo `search_read` as JSON: model, fields, domain, order.
    #[serde(rename = "ODOO")]
    Odoo,
}

impl OperationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OperationKind::HttpGet => "HTTP_GET",
            OperationKind::Sql => "SQL",
            OperationKind::Odata => "ODATA",
            OperationKind::Soql => "SOQL",
            OperationKind::Odoo => "ODOO",
        }
    }

    /// Kinds whose text is `statement`; `HTTP_GET` has `path`.
    pub fn takes_statement(self) -> bool {
        self != OperationKind::HttpGet
    }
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

/// Pages of an `HTTP_GET` answer read in one run: `page` and `size` are query
/// parameters the engine adds; it stops at a page shorter than `page_size`.
/// See `run::execute_paged` for the caps.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Paging {
    pub page: String,
    pub size: String,
    pub page_size: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first: Option<u32>,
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
    /// `HTTP_GET` only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// `HTTP_GET` only: dot path to the rows in the answer; see `run::shape`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<String>,
    /// `HTTP_GET` only, on the ModularIoT connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paging: Option<Paging>,
    /// `SQL` only: one read-only statement; parameters bind in declaration order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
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

/// The parameter a `{name}` segment takes its value from.
pub fn placeholder(segment: &str) -> Option<&str> {
    segment.strip_prefix('{')?.strip_suffix('}').filter(|n| is_parameter_name(n))
}

pub const MAX_PATH_VALUE: usize = 256;

/// A parameter value placed in the path: one segment, URL-encoded when the URL is built.
pub fn path_value(name: &str, v: &Value) -> Result<String> {
    let text = match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return Err(Error::invalid(format!("\"{name}\" goes in the path and must be text or a number"))),
    };
    let ok = !text.trim().is_empty()
        && text.chars().count() <= MAX_PATH_VALUE
        && text != "."
        && text != ".."
        && !text.chars().any(|c| c == '/' || c == '\\' || c.is_control());
    if ok {
        Ok(text)
    } else {
        Err(Error::invalid(format!("\"{name}\" goes in the path: one segment of 1 to {MAX_PATH_VALUE} characters, without / or \\, and not . or ..")))
    }
}

/// `rows`: 1 to 8 keys of letters, digits, _ or -, joined by dots.
pub fn is_rows_path(path: &str) -> bool {
    let keys: Vec<&str> = path.split('.').collect();
    path.len() <= 128 && keys.len() <= 8 && keys.iter().all(|k| !k.is_empty() && k.len() <= 64 && k.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
}

fn path_segments(path: &str) -> Result<Vec<&str>> {
    let path = path.strip_prefix('/').unwrap_or(path);
    let bad = || {
        Error::invalid(
            "\"path\" must be a relative path such as rpc/trips_by_day: segments of letters, digits, _ . ~ - or a {parameter}, without .., ? or #",
        )
    };
    if path.is_empty() || path.len() > MAX_PATH {
        return Err(bad());
    }
    let segments: Vec<&str> = path.split('/').collect();
    let segment_ok = |s: &&str| {
        placeholder(s).is_some()
            || (!s.is_empty() && *s != "." && *s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '~' | '-')))
    };
    if segments.iter().all(segment_ok) {
        Ok(segments)
    } else {
        Err(bad())
    }
}

/// A query a board keeps with its own text: an operation that is not stored.
#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryInput {
    pub kind: OperationKind,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub rows: Option<String>,
    #[serde(default)]
    pub paging: Option<Paging>,
    #[serde(default)]
    pub statement: Option<String>,
    #[serde(default)]
    pub parameters: Vec<Parameter>,
}

/// Name a query without a title runs under in the activity log.
pub const QUERY_NAME: &str = "Consulta de pizarra";

pub fn parse_input(body: &Value) -> Result<OperationInput> {
    if !body.is_object() {
        return Err(Error::invalid("Body must be a JSON object"));
    }
    let op: OperationInput = serde_json::from_value(body.clone()).map_err(|e| Error::invalid(format!("Invalid operation: {e}")))?;
    check(op)
}

/// The query body as the operation it runs as, with the same rules.
pub fn parse_query(body: &Value) -> Result<OperationInput> {
    if !body.is_object() {
        return Err(Error::invalid("Query must be a JSON object"));
    }
    let q: QueryInput = serde_json::from_value(body.clone()).map_err(|e| Error::invalid(format!("Invalid query: {e}")))?;
    let name = q.title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| QUERY_NAME.into());
    check(OperationInput {
        name,
        kind: q.kind,
        description: None,
        is_active: true,
        path: q.path,
        rows: q.rows,
        paging: q.paging,
        statement: q.statement,
        parameters: q.parameters,
        isolation: Isolation::default(),
    })
}

fn check(mut op: OperationInput) -> Result<OperationInput> {
    op.name = op.name.trim().to_string();
    if op.name.is_empty() || op.name.chars().count() > 200 {
        return Err(Error::invalid("\"name\" must be a non-empty string of at most 200 characters"));
    }
    match op.kind {
        OperationKind::HttpGet => check_http(&mut op)?,
        OperationKind::Sql => check_sql(&mut op)?,
        OperationKind::Odata | OperationKind::Soql | OperationKind::Odoo => check_app(&mut op)?,
    }
    let seen = check_parameters(&op.parameters)?;
    if let Some(p) = &op.paging {
        check_paging(p, &seen)?;
    }
    check_path_parameters(&op)?;
    check_isolation(&op.isolation, &seen)?;
    Ok(op)
}

fn check_http(op: &mut OperationInput) -> Result<()> {
    if op.statement.is_some() {
        return Err(Error::invalid("An HTTP_GET operation takes \"path\", not \"statement\""));
    }
    let path = op.path.as_deref().ok_or_else(|| Error::invalid("\"path\" is required for HTTP_GET"))?;
    path_segments(path)?;
    op.path = Some(path.trim_start_matches('/').to_string());
    if op.rows.as_deref().is_some_and(|r| !is_rows_path(r)) {
        return Err(Error::invalid("\"rows\" is a dot path such as data or data.items: 1 to 8 keys of letters, digits, _ or -"));
    }
    Ok(())
}

fn check_sql(op: &mut OperationInput) -> Result<()> {
    if op.rows.is_some() || op.paging.is_some() {
        return Err(Error::invalid("A SQL operation takes no \"rows\" or \"paging\""));
    }
    if op.path.is_some() {
        return Err(Error::invalid("A SQL operation takes \"statement\", not \"path\""));
    }
    let statement = op.statement.as_deref().map(str::trim).unwrap_or_default();
    if statement.is_empty() || statement.chars().count() > MAX_STATEMENT || statement.contains('\0') {
        return Err(Error::invalid(format!("\"statement\" must be one SQL statement of at most {MAX_STATEMENT} characters")));
    }
    if op.isolation.tenant_parameter.is_some() {
        return Err(Error::invalid("SQL operations take no tenantParameter; scope the data with the database user's grants"));
    }
    op.statement = Some(statement.to_string());
    Ok(())
}

/// ODATA, SOQL and ODOO: one statement, no parameters.
fn check_app(op: &mut OperationInput) -> Result<()> {
    let kind = op.kind.as_str();
    if op.rows.is_some() || op.paging.is_some() || op.path.is_some() {
        return Err(Error::invalid(format!("A {kind} query takes \"statement\" only, not \"path\", \"rows\" or \"paging\"")));
    }
    let statement = op.statement.as_deref().map(str::trim).unwrap_or_default();
    if statement.is_empty() || statement.chars().count() > MAX_STATEMENT || statement.contains('\0') {
        return Err(Error::invalid(format!("\"statement\" must be one {kind} statement of at most {MAX_STATEMENT} characters")));
    }
    if !op.parameters.is_empty() {
        return Err(Error::invalid(format!("A {kind} query takes no parameters; write the values in the statement")));
    }
    if op.kind == OperationKind::Odoo {
        crate::odoo::check(statement)?;
    }
    if op.isolation.tenant_parameter.is_some() {
        return Err(Error::invalid(format!("{kind} operations take no tenantParameter; scope the data with the credential")));
    }
    op.statement = Some(statement.to_string());
    Ok(())
}

/// The declared parameter names, once each checked.
fn check_parameters(parameters: &[Parameter]) -> Result<HashSet<&str>> {
    if parameters.len() > MAX_PARAMETERS {
        return Err(Error::invalid(format!("An operation declares at most {MAX_PARAMETERS} parameters")));
    }
    let mut seen = HashSet::new();
    for p in parameters {
        if !is_parameter_name(&p.name) {
            return Err(Error::invalid(format!("Parameter \"{}\" must match [A-Za-z_][A-Za-z0-9_]* (at most 128)", p.name)));
        }
        if !seen.insert(p.name.as_str()) {
            return Err(Error::invalid(format!("Parameter \"{}\" is declared twice", p.name)));
        }
        if p.constant.as_ref().is_some_and(|c| !type_matches(p.kind, c)) {
            return Err(Error::invalid(format!("The const of \"{}\" must be a {}", p.name, type_name(p.kind))));
        }
    }
    Ok(seen)
}

fn check_paging(p: &Paging, seen: &HashSet<&str>) -> Result<()> {
    let ok = is_parameter_name(&p.page)
        && is_parameter_name(&p.size)
        && p.page != p.size
        && !seen.contains(p.page.as_str())
        && !seen.contains(p.size.as_str())
        && (1..=crate::run::MAX_ROWS as u32).contains(&p.page_size)
        && p.first.is_none_or(|f| f <= 1);
    if !ok {
        return Err(Error::invalid(
            "\"paging\" is {\"page\", \"size\", \"pageSize\", \"first\"?}: two query parameter names the operation does not declare, a page size of 1 to 5,000 and a first page of 0 or 1",
        ));
    }
    Ok(())
}

fn check_path_parameters(op: &OperationInput) -> Result<()> {
    for name in op.path.as_deref().into_iter().flat_map(|p| p.split('/')).filter_map(placeholder) {
        let Some(p) = op.parameters.iter().find(|p| p.name == name) else {
            return Err(Error::invalid(format!("The path uses {{{name}}} but no parameter \"{name}\" is declared")));
        };
        if p.kind == ParameterType::Boolean {
            return Err(Error::invalid(format!("\"{name}\" goes in the path and must be a string or number parameter")));
        }
    }
    Ok(())
}

fn check_isolation(isolation: &Isolation, seen: &HashSet<&str>) -> Result<()> {
    match (&isolation.credential_scoped, &isolation.tenant_parameter) {
        (Some(true), None) => Ok(()),
        (None, Some(name)) if is_parameter_name(name) && !seen.contains(name.as_str()) => Ok(()),
        _ => Err(Error::invalid(
            "\"isolation\" is {\"credentialScoped\": true} or {\"tenantParameter\": \"<name>\"} with a name no parameter declares",
        )),
    }
}

/// Each declared parameter with its value: the const, the supplied value, or
/// `None` when it is optional and missing. Fails on undeclared, mistyped,
/// missing required or changed const values.
pub fn resolve_values<'a>(op: &'a OperationInput, supplied: &Value) -> Result<Vec<(&'a Parameter, Option<Value>)>> {
    let empty = Map::new();
    let supplied = match supplied {
        Value::Null => &empty,
        Value::Object(m) => m,
        _ => return Err(Error::invalid("\"parameters\" must be an object")),
    };
    if let Some(k) = supplied.keys().find(|k| !op.parameters.iter().any(|p| &p.name == *k)) {
        return Err(Error::invalid(format!("The operation does not declare a parameter \"{k}\"")));
    }
    let mut out = Vec::with_capacity(op.parameters.len());
    for p in &op.parameters {
        let value = match (&p.constant, supplied.get(&p.name)) {
            (Some(c), Some(v)) if v != c => return Err(Error::invalid(format!("\"{}\" has a fixed value and cannot be changed", p.name))),
            (Some(c), _) => c.clone(),
            (None, Some(Value::Null)) | (None, None) if p.required => return Err(Error::invalid(format!("\"{}\" is required", p.name))),
            (None, Some(Value::Null)) | (None, None) => {
                out.push((p, None));
                continue;
            }
            (None, Some(v)) => v.clone(),
        };
        if !type_matches(p.kind, &value) {
            return Err(Error::invalid(format!("\"{}\" must be a {}", p.name, type_name(p.kind))));
        }
        out.push((p, Some(value)));
    }
    Ok(out)
}

/// The path's segments with each `{name}` replaced by its value, and the names it used.
pub fn resolved_path<'a>(op: &'a OperationInput, values: &[(&Parameter, Option<Value>)]) -> Result<(Vec<String>, Vec<&'a str>)> {
    let path = op.path.as_deref().ok_or_else(|| Error::invalid("The operation has no path"))?;
    let mut used = Vec::new();
    let mut out = Vec::new();
    for segment in path_segments(path)? {
        match placeholder(segment) {
            Some(name) => {
                let value = values.iter().find(|(p, _)| p.name == name).and_then(|(_, v)| v.as_ref());
                let value = value.ok_or_else(|| Error::invalid(format!("\"{name}\" is required: the path uses it")))?;
                out.push(path_value(name, value)?);
                used.push(name);
            }
            None => out.push(segment.to_string()),
        }
    }
    Ok((out, used))
}

/// The URL to call: the datasource target, the operation path as segments,
/// then the parameters as query pairs. Every value is encoded by `url`.
pub fn request_url(target: &str, op: &OperationInput, tenant: &str, supplied: &Value) -> Result<Url> {
    let mut url = Url::parse(target).map_err(|_| Error::invalid("The connection URL is not a URL"))?;
    if url.query().is_some() {
        return Err(Error::invalid("The connection URL has a query string; operations need a base URL without one"));
    }
    let values = resolve_values(op, supplied)?;
    let (segments, in_path) = resolved_path(op, &values)?;
    url.path_segments_mut().map_err(|_| Error::invalid("The connection URL cannot take a path"))?.pop_if_empty().extend(&segments);
    {
        let mut query = url.query_pairs_mut();
        for (p, value) in &values {
            if in_path.contains(&p.name.as_str()) {
                continue;
            }
            let Some(value) = value else { continue };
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
        assert_eq!(parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "/rpc/f" })).unwrap().path.as_deref(), Some("rpc/f"));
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
    fn sql_operations_take_a_statement_only() {
        let sql = |b: Value| parse_input(&b);
        let ok = sql(json!({ "name": "x", "kind": "SQL", "statement": "  select * from t where id = $1 ", "parameters": [{ "name": "id", "type": "number" }] })).unwrap();
        assert_eq!(ok.statement.as_deref(), Some("select * from t where id = $1"));
        assert!(sql(json!({ "name": "x", "kind": "SQL", "statement": "select 1", "path": "a" })).is_err());
        assert!(sql(json!({ "name": "x", "kind": "SQL", "statement": " " })).is_err());
        assert!(sql(json!({ "name": "x", "kind": "SQL", "statement": "select 1", "isolation": { "tenantParameter": "t" } })).is_err());
        assert!(sql(json!({ "name": "x", "kind": "HTTP_GET", "path": "a", "statement": "select 1" })).is_err());
        assert!(sql(json!({ "name": "x", "kind": "HTTP_GET" })).is_err());
        let values = resolve_values(&ok, &json!({})).unwrap();
        assert_eq!(values.len(), 1);
        assert_eq!(values[0].1, None);
    }

    #[test]
    fn queries_follow_the_operation_rules() {
        let q = parse_query(&json!({ "kind": "SQL", "statement": " select $1 ", "parameters": [{ "name": "a", "type": "number", "required": true }] })).unwrap();
        assert_eq!((q.name.as_str(), q.statement.as_deref(), q.is_active), (QUERY_NAME, Some("select $1"), true));
        assert_eq!(parse_query(&json!({ "kind": "HTTP_GET", "path": "/rpc/f", "title": "Viajes" })).unwrap().name, "Viajes");
        for bad in [
            json!({ "kind": "SQL", "statement": "select 1", "operationId": "x" }),
            json!({ "kind": "SQL", "statement": " " }),
            json!({ "kind": "SQL", "path": "a" }),
            json!({ "kind": "HTTP_GET", "path": "../a" }),
            json!({ "kind": "SQL", "statement": "select 1", "parameters": [{ "name": "a", "type": "string" }, { "name": "a", "type": "string" }] }),
            json!({ "kind": "SQL", "statement": "select 1", "title": "x".repeat(201) }),
            json!("select 1"),
        ] {
            assert!(parse_query(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn substitutes_path_parameters_as_one_encoded_segment() {
        let q = |path: &str, params: Value| parse_query(&json!({ "kind": "HTTP_GET", "path": path, "parameters": params }));
        let o = q("assets/{unidad}/signal", json!([{ "name": "unidad", "type": "string", "required": true }, { "name": "n", "type": "number" }])).unwrap();
        let url = request_url("https://data.example.com/v1", &o, "local", &json!({ "unidad": "C 20%?#", "n": 2 })).unwrap();
        assert_eq!(url.as_str(), "https://data.example.com/v1/assets/C%2020%25%3F%23/signal?n=2");
        for bad in ["a/b", "..", ".", "", " ", "a\\b", "a\u{0}"] {
            assert!(request_url("https://data.example.com/v1", &o, "local", &json!({ "unidad": bad })).is_err(), "{bad:?}");
        }
        assert!(request_url("https://data.example.com/v1", &o, "local", &json!({})).is_err());
        assert!(request_url("https://data.example.com/v1", &o, "local", &json!({ "unidad": "x".repeat(257) })).is_err());
        let n = q("assets/{id}", json!([{ "name": "id", "type": "number", "required": true }])).unwrap();
        assert_eq!(request_url("https://data.example.com/v1", &n, "local", &json!({ "id": 7 })).unwrap().path(), "/v1/assets/7");
        assert!(q("assets/{otro}", json!([])).is_err(), "undeclared placeholder");
        assert!(q("assets/{b}", json!([{ "name": "b", "type": "boolean" }])).is_err());
        assert!(q("assets/x{a}", json!([{ "name": "a", "type": "string" }])).is_err(), "a placeholder is a whole segment");
    }

    #[test]
    fn rows_is_a_dot_path_of_http_queries() {
        let q = |b: Value| parse_query(&b);
        assert_eq!(q(json!({ "kind": "HTTP_GET", "path": "a", "rows": "data.items" })).unwrap().rows.as_deref(), Some("data.items"));
        for bad in ["", "a..b", "a b", "a[0]", "$.a", &"a.".repeat(9)] {
            assert!(q(json!({ "kind": "HTTP_GET", "path": "a", "rows": bad })).is_err(), "{bad}");
        }
        assert!(q(json!({ "kind": "SQL", "statement": "select 1", "rows": "data" })).is_err());
    }

    #[test]
    fn inserts_the_tenant_parameter() {
        let o = parse_input(&json!({ "name": "x", "kind": "HTTP_GET", "path": "rpc/f", "isolation": { "tenantParameter": "p_org" } })).unwrap();
        let url = request_url("http://127.0.0.1:9/", &o, "local", &Value::Null).unwrap();
        assert_eq!(url.as_str(), "http://127.0.0.1:9/rpc/f?p_org=local");
    }
}
