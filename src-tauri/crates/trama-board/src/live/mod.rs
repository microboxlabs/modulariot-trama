//! Live queries of a board: a poller runs each one on a schedule and sends
//! updates to a sink. Queries are named by key; the same key on several nodes
//! is one run. Pause is part of the watched set because the board document keeps it.

pub mod cache;
pub mod poller;
pub mod runner;

use dashboard_core::{Error, ErrorKind, QueryResult, RunLimits, Stage, MAX_ROWS, MAX_TIMEOUT};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

pub const MIN_INTERVAL_S: u64 = 10;
pub const MAX_INTERVAL_S: u64 = 86_400;
pub const DEFAULT_TIMEOUT_S: u64 = 20;
pub const MIN_TIMEOUT_S: u64 = 5;
pub const MAX_TIMEOUT_S: u64 = MAX_TIMEOUT.as_secs();
pub const MAX_QUERIES: usize = 200;
pub const MAX_KEY: usize = 4096;

/// A declared parameter of a board query and the value the board binds to it.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Parameter {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

/// A board query with its own text; the connection is a reference to one on this computer.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Query {
    pub connection_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paging: Option<dashboard_core::operations::Paging>,
    #[serde(default)]
    pub parameters: Vec<Parameter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The organisation a query of a scoped connection runs for, set by the runtime, never by the board.
    #[serde(skip)]
    pub scope: Option<String>,
}

impl Query {
    /// The query body of `Store::run_query` and the values to bind.
    pub fn body(&self) -> (Value, Value) {
        let mut body = Map::new();
        body.insert("kind".into(), self.kind.clone().into());
        if let Some(s) = &self.statement {
            body.insert("statement".into(), s.clone().into());
        }
        if let Some(p) = &self.path {
            body.insert("path".into(), p.clone().into());
        }
        if let Some(r) = &self.rows {
            body.insert("rows".into(), r.clone().into());
        }
        if let Some(p) = &self.paging {
            body.insert("paging".into(), serde_json::to_value(p).unwrap_or(Value::Null));
        }
        if let Some(t) = &self.title {
            body.insert("title".into(), t.clone().into());
        }
        let declared: Vec<Value> = self
            .parameters
            .iter()
            .map(|p| serde_json::json!({ "name": p.name, "type": p.kind, "required": p.required }))
            .collect();
        body.insert("parameters".into(), declared.into());
        let values: Map<String, Value> = self.parameters.iter().filter_map(|p| Some((p.name.clone(), p.value.clone()?))).collect();
        (Value::Object(body), Value::Object(values))
    }
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Watched {
    pub key: String,
    #[serde(flatten)]
    pub query: Query,
    pub every_seconds: u64,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    /// Its query node or a view of it is in the viewport.
    pub visible: bool,
    /// Kept in the board document.
    #[serde(default)]
    pub paused: bool,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardRef {
    pub id: String,
    pub title: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WatchRequest {
    pub board: BoardRef,
    /// The webview's document is visible (window shown, not minimised).
    pub page_visible: bool,
    pub queries: Vec<Watched>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Cargando,
    Vivo,
    Atrasado,
    SinConexion,
    Error,
    FaltaCredencial,
}

/// A failed run as the person may see it: no secret and nothing the target sent.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub at: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<Stage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_code: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<u32>,
}

impl Failure {
    pub fn from_error(e: &Error) -> Self {
        Self { at: now(), kind: e.code(), stage: e.stage, status: e.status, engine_code: e.code.clone(), message: e.message.clone(), detail: e.detail.clone(), position: e.position }
    }
}

/// Rows of a project query that are not the complete data: a table it reads holds example rows or a sample.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Example,
    Sample,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub columns: Vec<String>,
    pub rows: Vec<Map<String, Value>>,
    pub at: String,
    pub row_count: usize,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<Quality>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Live,
    Cache,
    None,
    /// Rows the author's desktop read and sent to a sharing server.
    Snapshot,
}

/// The state of one query. `reading` is present when the rows changed or the
/// webview has not seen them yet; otherwise it keeps the rows it has.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub key: String,
    pub status: Status,
    pub paused: bool,
    pub every_seconds: u64,
    pub timeout_seconds: u64,
    pub origin: Origin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<Reading>,
    /// Time of the last successful run, cached or live.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Failure>,
    /// Start of the run in progress.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_since: Option<String>,
    /// Waiting for a free slot on its connection.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub queued: bool,
}

/// The run limits of a query that asks for `timeout_seconds`, within 5 to 120 s.
pub fn limits(timeout_seconds: Option<u64>) -> RunLimits {
    let s = timeout_seconds.unwrap_or(DEFAULT_TIMEOUT_S).clamp(MIN_TIMEOUT_S, MAX_TIMEOUT_S);
    RunLimits { timeout: Duration::from_secs(s), ..RunLimits::default() }
}

pub fn now() -> String {
    iso(std::time::SystemTime::now())
}

pub fn iso(t: std::time::SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// None for a refusal worth retrying soon without changing the state.
pub fn classify(e: &Error) -> Option<Status> {
    match e.kind {
        ErrorKind::Busy => None,
        ErrorKind::Credential => Some(Status::FaltaCredencial),
        ErrorKind::Upstream if matches!(e.stage, Some(Stage::Dns | Stage::Tcp)) => Some(Status::SinConexion),
        _ => Some(Status::Error),
    }
}

/// Whose data a connection reads: the same for everyone, the active organisation's (`None` when
/// signed out), or the open project's (`None` when none is open).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    Shared,
    Organization(Option<String>),
    Project(Option<String>),
}

impl Scope {
    /// The organisation or project a query of a scoped connection runs for; `None` for a shared connection.
    pub fn value(self) -> Option<Option<String>> {
        match self {
            Scope::Shared => None,
            Scope::Organization(v) | Scope::Project(v) => Some(v),
        }
    }
}

/// A query key of a scoped connection ends with `{"org": <slug or null>}`, so readings, the cache and lookups of two organisations never share a key.
pub fn key_names(key: &str, organization: Option<&str>) -> bool {
    key_ends_with(key, "org", organization)
}

/// A query key of the project connection ends with `{"project": <id or null>}`.
pub fn key_names_project(key: &str, project: Option<&str>) -> bool {
    key_ends_with(key, "project", project)
}

fn key_ends_with(key: &str, field: &str, value: Option<&str>) -> bool {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(key) else { return false };
    let Some(Value::Object(last)) = items.last() else { return false };
    last.len() == 1 && last.get(field) == Some(&value.map_or(Value::Null, |o| Value::String(o.into())))
}

/// The connection id a board query key starts with.
pub fn key_connection(key: &str) -> Option<String> {
    match serde_json::from_str::<Value>(key) {
        Ok(Value::Array(items)) => items.first().and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}

/// Whether `key` may be read now: a key of a scoped connection must name that connection first and the current organisation last.
pub fn key_allowed(source: &dyn Source, key: &str, connection_id: Option<&str>) -> bool {
    let named = key_connection(key);
    let conn = connection_id.map(str::to_string).or_else(|| named.clone());
    let Some(conn) = conn else { return true };
    match source.scope(&conn) {
        Scope::Shared => named.is_none_or(|n| matches!(source.scope(&n), Scope::Shared)),
        Scope::Organization(org) => named.as_deref() == Some(conn.as_str()) && key_names(key, org.as_deref()),
        Scope::Project(project) => named.as_deref() == Some(conn.as_str()) && key_names_project(key, project.as_deref()),
    }
}

pub type RunFuture = Pin<Box<dyn Future<Output = Result<Reading, Error>> + Send>>;

/// Runs one query once against a dashboard store.
pub trait Source: Send + Sync + 'static {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture;
    /// Queries the connection runs at once: the size of its pool.
    fn concurrency(&self, _connection_id: &str) -> usize {
        dashboard_core::DEFAULT_CONCURRENCY
    }
    /// The shortest interval the connection's type allows, in seconds; 0 when only the poller's minimum applies.
    fn min_interval(&self, _connection_id: &str) -> u64 {
        0
    }
    fn scope(&self, _connection_id: &str) -> Scope {
        Scope::Shared
    }
    /// False while the window is hidden or minimised.
    fn window_visible(&self) -> bool {
        true
    }
}

pub trait Sink: Send + Sync + 'static {
    fn send(&self, update: &Update);
}

/// How query updates reach a viewer. `poller::Poller` runs queries on a
/// schedule; a push channel would implement the same calls.
pub trait Transport: Send + Sync {
    /// Replaces the watched set and returns the state of keys that were not watched before.
    fn watch(&self, request: WatchRequest) -> Result<Vec<Update>, String>;
    fn refresh(&self, key: &str);
    /// The latest state with its reading, from memory or the cache.
    fn read(&self, key: &str) -> Option<Update>;
    /// A reading of `key` that ran elsewhere, such as the query editor.
    fn seed(&self, key: &str, reading: Reading);
    /// Runs `query` once, outside the schedule, with the same pools, limits and audit; recent answers are reused.
    fn lookup(&self, _query: Query, _board: BoardRef, _timeout_seconds: Option<u64>) -> RunFuture {
        Box::pin(async { Err(Error::new(ErrorKind::Unsupported, "Lookups do not run here")) })
    }
}

/// Text of a key cell as the board shows it: strings as they are, other values as JSON, empty as "—".
pub fn key_text(v: Option<&Value>) -> String {
    let text = match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    let trimmed = text.trim();
    if trimmed.is_empty() { "—".into() } else { trimmed.into() }
}

/// True when a row of `reading` has `key` in `column`.
pub fn has_key(reading: &Reading, column: &str, key: &str) -> bool {
    key != "—" && reading.rows.iter().any(|r| key_text(r.get(column)) == key)
}

/// `query` with parameter `name` bound to `raw`, read as the parameter's declared type. The board's stored value is not changed.
pub fn with_value(query: &Query, name: &str, raw: &str) -> Result<Query, String> {
    let mut q = query.clone();
    let p = q.parameters.iter_mut().find(|p| p.name == name).ok_or_else(|| format!("The query has no parameter {name}"))?;
    let value = match p.kind.as_str() {
        "string" => Value::String(raw.into()),
        "number" => match raw.trim().parse::<i64>() {
            Ok(i) => Value::from(i),
            Err(_) => raw.trim().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map(Value::Number).ok_or("The key is not a number")?,
        },
        "boolean" => match raw.trim() {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            _ => return Err("The key is not true or false".into()),
        },
        other => return Err(format!("Parameters of type {other} cannot take a key")),
    };
    p.value = Some(value);
    Ok(q)
}

pub fn check(request: &WatchRequest) -> Result<(), String> {
    if request.queries.len() > MAX_QUERIES {
        return Err(format!("At most {MAX_QUERIES} queries per board"));
    }
    if let Some(q) = request.queries.iter().find(|q| q.key.is_empty() || q.key.len() > MAX_KEY) {
        return Err(format!("Query key of {} characters", q.key.len()));
    }
    Ok(())
}

/// The first `limit` rows of a run and the column names of all of them, in order of first appearance.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunPreview {
    pub columns: Vec<String>,
    pub rows: Vec<Map<String, Value>>,
    pub row_count: usize,
    pub truncated: bool,
}

pub fn preview(result: QueryResult, limit: usize) -> RunPreview {
    let mut columns: Vec<String> = Vec::new();
    for row in &result.rows {
        for key in row.keys() {
            if !columns.contains(key) {
                columns.push(key.clone());
            }
        }
    }
    let row_count = result.rows.len();
    let rows: Vec<_> = result.rows.into_iter().take(limit).collect();
    RunPreview { columns, truncated: rows.len() < row_count, rows, row_count }
}

pub fn reading_of(result: QueryResult) -> Reading {
    let p = preview(result, MAX_ROWS);
    Reading { columns: p.columns, rows: p.rows, at: now(), row_count: p.row_count, truncated: p.truncated, quality: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn query() -> Query {
        let p = |name: &str, kind: &str, value: Value| Parameter { name: name.into(), kind: kind.into(), required: true, value: Some(value) };
        Query {
            connection_id: "c".into(),
            kind: "SQL".into(),
            statement: Some("select 1".into()),
            path: None,
            rows: None,
            paging: None,
            scope: None,
            parameters: vec![p("unidad", "string", json!("U-1")), p("n", "number", json!(1)), p("b", "boolean", json!(false))],
            title: None,
        }
    }

    #[test]
    fn binds_a_key_to_one_parameter_by_its_type() {
        let q = query();
        let u = with_value(&q, "unidad", "C-205").unwrap();
        assert_eq!(u.parameters[0].value, Some(json!("C-205")));
        assert_eq!(q.parameters[0].value, Some(json!("U-1")), "the stored query keeps its value");
        assert_eq!(u.parameters[1..], q.parameters[1..]);
        assert_eq!(with_value(&q, "n", "42").unwrap().parameters[1].value, Some(json!(42)));
        assert_eq!(with_value(&q, "n", "4.5").unwrap().parameters[1].value, Some(json!(4.5)));
        assert!(with_value(&q, "n", "C-205").is_err());
        assert_eq!(with_value(&q, "b", "true").unwrap().parameters[2].value, Some(json!(true)));
        assert!(with_value(&q, "otro", "x").is_err());
    }

    #[test]
    fn scoped_keys_name_their_organisation() {
        assert!(key_names(r#"["modulariot","HTTP_GET","p",[],{"org":"norte"}]"#, Some("norte")));
        assert!(!key_names(r#"["modulariot","HTTP_GET","p",[],{"org":"norte"}]"#, Some("sur")));
        assert!(!key_names(r#"["modulariot","HTTP_GET","p",[],{"org":"norte"}]"#, None));
        assert!(key_names(r#"["modulariot","HTTP_GET","p",[],{"org":null}]"#, None));
        assert!(!key_names(r#"["modulariot","HTTP_GET","p",[]]"#, Some("norte")));
        assert!(!key_names("not json", Some("norte")));
        assert!(!key_names(r#"["m",{"org":"norte","x":1}]"#, Some("norte")));
        assert!(key_names_project(r#"["proyecto","SQL","select 1",[],{"project":"p_1"}]"#, Some("p_1")));
        assert!(!key_names_project(r#"["proyecto","SQL","select 1",[],{"project":"p_1"}]"#, Some("p_2")));
        assert!(!key_names_project(r#"["proyecto","SQL","select 1",[],{"org":"p_1"}]"#, Some("p_1")));
    }

    #[test]
    fn finds_keys_as_the_board_shows_them() {
        let r = Reading { columns: vec!["u".into()], rows: vec![json!({ "u": " C-201 " }).as_object().unwrap().clone(), json!({ "u": 7 }).as_object().unwrap().clone(), json!({ "u": null }).as_object().unwrap().clone()], at: now(), row_count: 3, truncated: false, quality: None };
        assert!(has_key(&r, "u", "C-201"));
        assert!(has_key(&r, "u", "7"));
        assert!(!has_key(&r, "u", "—"), "an empty cell is no key");
        assert!(!has_key(&r, "u", "C-999"));
        assert!(!has_key(&r, "v", "C-201"));
    }
}
