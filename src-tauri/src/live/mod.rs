//! Live queries of the open board: the native side runs each one on a
//! schedule, keeps its last reading on disk and sends updates to the webview.
//! The webview names queries by key; the same key on several nodes is one run.
//! Pause is part of the watched set because the board document keeps it.

pub mod cache;
pub mod poller;
#[cfg(test)]
mod tests;

use crate::dashboard::{preview, Dashboard, LOCAL};
use dashboard_core::{Actor, Error, ErrorKind, RunLimits, Stage, MAX_ROWS, MAX_TIMEOUT};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const MIN_INTERVAL_S: u64 = 10;
pub const MAX_INTERVAL_S: u64 = 86_400;
pub const DEFAULT_TIMEOUT_S: u64 = 20;
pub const MIN_TIMEOUT_S: u64 = 5;
pub const MAX_TIMEOUT_S: u64 = MAX_TIMEOUT.as_secs();
pub const EVENT: &str = "live-update";
const ACTOR: &str = "Nodo vivo";
const MAX_QUERIES: usize = 200;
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
    #[serde(default)]
    pub parameters: Vec<Parameter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub columns: Vec<String>,
    pub rows: Vec<Map<String, Value>>,
    pub at: String,
    pub row_count: usize,
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Live,
    Cache,
    None,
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

pub type RunFuture = Pin<Box<dyn Future<Output = Result<Reading, Error>> + Send>>;

/// Runs one query once. The dashboard store is the only implementation; tests use the same one.
pub trait Source: Send + Sync + 'static {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture;
    /// Queries the connection runs at once: the size of its pool.
    fn concurrency(&self, _connection_id: &str) -> usize {
        dashboard_core::DEFAULT_CONCURRENCY
    }
    /// False while the window is hidden or minimised.
    fn window_visible(&self) -> bool {
        true
    }
}

pub trait Sink: Send + Sync + 'static {
    fn send(&self, update: &Update);
}

/// How query updates reach the webview. `poller::Poller` runs queries on a
/// schedule; a push channel would implement the same calls.
pub trait Transport: Send + Sync {
    /// Replaces the watched set and returns the state of keys that were not watched before.
    fn watch(&self, request: WatchRequest) -> Result<Vec<Update>, String>;
    fn refresh(&self, key: &str);
    /// The latest state with its reading, from memory or the cache.
    fn read(&self, key: &str) -> Option<Update>;
    /// A reading of `key` that ran elsewhere, such as the query editor.
    fn seed(&self, key: &str, reading: Reading);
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

pub fn reading_of(result: dashboard_core::QueryResult) -> Reading {
    let p = preview(result, MAX_ROWS);
    Reading { columns: p.columns, rows: p.rows, at: now(), row_count: p.row_count, truncated: p.truncated }
}

pub async fn run_on(dashboard: &Dashboard, query: &Query, board: &BoardRef, limits: RunLimits) -> Result<Reading, Error> {
    let client = dashboard.client(LOCAL).map_err(|e| Error::new(ErrorKind::Storage, e))?;
    let actor = Actor::agent(ACTOR, Some(board.title.clone()).filter(|t| !t.is_empty()));
    let (body, values) = query.body();
    Ok(reading_of(client.run_query(&query.connection_id, &body, &values, limits, &actor).await?))
}

struct AppSource<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Source for AppSource<R> {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture {
        let (app, query, board) = (self.0.clone(), query.clone(), board.clone());
        Box::pin(async move {
            let Some(state) = app.try_state::<Dashboard>() else { return Err(Error::new(ErrorKind::Storage, "Trama is starting")) };
            run_on(&state, &query, &board, limits).await
        })
    }

    fn concurrency(&self, connection_id: &str) -> usize {
        self.0.try_state::<Dashboard>().and_then(|d| d.client(LOCAL).ok()).map_or(dashboard_core::DEFAULT_CONCURRENCY, |c| c.concurrency(connection_id))
    }

    fn window_visible(&self) -> bool {
        self.0.get_webview_window("main").is_none_or(|w| w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false))
    }
}

struct AppSink<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Sink for AppSink<R> {
    fn send(&self, update: &Update) {
        let _ = self.0.emit_to("main", EVENT, update);
    }
}

pub struct Live(pub Box<dyn Transport>);

impl Live {
    pub fn start<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let dir = crate::projects::app_data()?.join("live-cache");
        let cache = cache::Cache::new(dir, cache::MAX_BYTES, cache::MAX_FILES);
        let poller = poller::Poller::new(Arc::new(AppSource(app.clone())), Arc::new(AppSink(app.clone())), cache, MIN_INTERVAL_S);
        Ok(Self(Box::new(poller)))
    }
}

type State<'a> = tauri::State<'a, Live>;

#[tauri::command]
pub fn live_watch(live: State<'_>, request: WatchRequest) -> Result<Vec<Update>, String> {
    live.0.watch(request)
}

#[tauri::command]
pub fn live_refresh(live: State<'_>, key: String) {
    live.0.refresh(&key);
}

#[tauri::command]
pub fn live_read(live: State<'_>, key: String) -> Option<Update> {
    live.0.read(&key)
}
