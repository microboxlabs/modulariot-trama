//! Live queries of the open board on this computer: the shared poller runs
//! them against the local dashboard store, keeps the last reading on disk and
//! sends updates to the webview.

#[cfg(test)]
pub(crate) mod tests;

use crate::dashboard::{Dashboard, LOCAL};
use crate::projects::Projects;
use dashboard_core::platform::CONNECTION_ID;
use dashboard_core::project::CONNECTION_ID as PROJECT_ID;
use std::path::PathBuf;
use dashboard_core::{Actor, Error, ErrorKind, RunLimits};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use trama_board::live::{cache, now, poller, reading_of, with_value, BoardRef, Failure, Query, Reading, RunFuture, Scope, Sink, Source, Transport, Update, WatchRequest, MIN_INTERVAL_S};

pub const EVENT: &str = "live-update";
const ACTOR: &str = "Nodo vivo";

/// `project` is the folder of the project a query on the project connection reads.
pub async fn run_on(dashboard: &Dashboard, query: &Query, board: &BoardRef, limits: RunLimits, project: Option<PathBuf>) -> Result<Reading, Error> {
    let client = dashboard.client(LOCAL).map_err(|e| Error::new(ErrorKind::Storage, e))?;
    let actor = Actor::agent(ACTOR, Some(board.title.clone()).filter(|t| !t.is_empty()));
    let (body, values) = query.body();
    if query.connection_id == CONNECTION_ID {
        let result = client.run_platform_query(&body, &values, limits, &actor, Some(query.scope.as_deref())).await?;
        return Ok(reading_of(result));
    }
    if query.connection_id == PROJECT_ID {
        let r = client.in_project(project).run_project_query(&body, limits).await?;
        return Ok(Reading { quality: r.quality, ..reading_of(r.result) });
    }
    Ok(reading_of(client.run_query(&query.connection_id, &body, &values, limits, &actor).await?))
}

struct AppSource<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Source for AppSource<R> {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture {
        let (app, query, board) = (self.0.clone(), query.clone(), board.clone());
        Box::pin(async move {
            let Some(state) = app.try_state::<Dashboard>() else { return Err(Error::new(ErrorKind::Storage, "Trama is starting")) };
            let project = match (query.connection_id == PROJECT_ID, query.scope.as_deref()) {
                (true, Some(id)) => app.try_state::<Projects>().and_then(|p| p.root(id).ok()),
                _ => None,
            };
            run_on(&state, &query, &board, limits, project).await
        })
    }

    fn concurrency(&self, connection_id: &str) -> usize {
        self.0.try_state::<Dashboard>().and_then(|d| d.client(LOCAL).ok()).map_or(dashboard_core::DEFAULT_CONCURRENCY, |c| c.concurrency(connection_id))
    }

    fn min_interval(&self, connection_id: &str) -> u64 {
        self.0.try_state::<Dashboard>().and_then(|d| d.client(LOCAL).ok()).map_or_else(dashboard_core::registry::longest_min_refresh_seconds, |c| c.min_refresh_seconds(connection_id))
    }

    fn scope(&self, connection_id: &str) -> Scope {
        match connection_id {
            CONNECTION_ID => Scope::Organization(self.0.try_state::<Dashboard>().and_then(|d| d.platform.organization())),
            PROJECT_ID => Scope::Project(self.0.try_state::<Projects>().and_then(|p| p.snapshot().current)),
            _ => Scope::Shared,
        }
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

/// Lookups in progress by the webview's id, so closing a card cancels its run.
#[derive(Default)]
pub struct Lookups(Mutex<HashMap<String, tokio::task::AbortHandle>>);

impl Live {
    pub fn start<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let dir = crate::projects::app_data()?.join("live-cache");
        let cache = cache::Cache::new(dir, cache::MAX_BYTES, cache::MAX_FILES);
        let poller = poller::Poller::new(tauri::async_runtime::handle().inner().clone(), Arc::new(AppSource(app.clone())), Arc::new(AppSink(app.clone())), cache, MIN_INTERVAL_S);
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

/// A one-off run of a board query with one parameter bound to a unit's key.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookupRequest {
    pub id: String,
    pub board: BoardRef,
    pub query: Query,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    pub parameter: String,
    pub value: String,
}

fn failure(kind: &'static str, message: &str) -> Failure {
    Failure { at: now(), kind, stage: None, status: None, engine_code: None, message: message.into(), detail: None, position: None }
}

pub async fn lookup(transport: &dyn Transport, lookups: &Lookups, request: LookupRequest) -> Result<Reading, Failure> {
    let query = with_value(&request.query, &request.parameter, &request.value).map_err(|m| failure("invalid", &m))?;
    let run = transport.lookup(query, request.board, request.timeout_seconds);
    let task = tauri::async_runtime::spawn(run);
    lookups.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(request.id.clone(), task.inner().abort_handle());
    let out = task.await;
    lookups.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&request.id);
    match out {
        Ok(Ok(reading)) => Ok(reading),
        Ok(Err(e)) => Err(Failure::from_error(&e)),
        Err(_) => Err(failure("cancelled", "Lookup cancelled")),
    }
}

#[tauri::command]
pub async fn live_lookup(live: State<'_>, lookups: tauri::State<'_, Lookups>, request: LookupRequest) -> Result<Reading, Failure> {
    lookup(live.0.as_ref(), &lookups, request).await
}

#[tauri::command]
pub fn live_lookup_cancel(lookups: tauri::State<'_, Lookups>, id: String) {
    if let Some(h) = lookups.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&id) {
        h.abort();
    }
}
