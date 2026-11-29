//! Live queries of the open board on this computer: the shared poller runs
//! them against the local dashboard store, keeps the last reading on disk and
//! sends updates to the webview.

#[cfg(test)]
mod tests;

use crate::dashboard::{Dashboard, LOCAL};
use dashboard_core::{Actor, Error, ErrorKind, RunLimits};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use trama_board::live::{cache, poller, reading_of, BoardRef, Query, Reading, RunFuture, Sink, Source, Transport, Update, WatchRequest, MIN_INTERVAL_S};

pub const EVENT: &str = "live-update";
const ACTOR: &str = "Nodo vivo";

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
