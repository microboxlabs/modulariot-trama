//! Connections, credentials and operations, kept by a dashboard server. Only
//! the local one exists today, in process; every command names its server.

pub mod client;
pub mod connections;
pub mod mcp;
pub mod platform;
#[cfg(test)]
mod tests;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use client::Actor;
use connections::{Connection, Credential, Guard, SaveInput};
use dashboard_core::{ConnectionTest, Event, Operation, Store, Subject};

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
pub const LOCAL: &str = "local";
pub const TENANT: &str = "local";
const KEY_ACCOUNT: &str = "dashboard-credentials-key";
const DB_FILE: &str = "connections.db";

pub fn random_ref() -> String {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("system randomness");
    format!("trama-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

fn data_dir() -> Result<PathBuf, String> {
    let dir = dirs::data_dir()
        .map(|d| d.join(crate::mcp::channel::IDENTIFIER).join("dashboard-server"))
        .ok_or("Sin carpeta de datos")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

/// The local store, opened on first use with the key kept in the secret store.
#[derive(Default)]
pub struct Local {
    store: Mutex<Option<Arc<Store>>>,
    #[cfg(test)]
    place: Option<(PathBuf, String)>,
}

impl Local {
    #[cfg(test)]
    pub fn for_test(dir: PathBuf, key: String) -> Self {
        Self { store: Default::default(), place: Some((dir, key)) }
    }

    fn place(&self) -> Result<(PathBuf, String), String> {
        #[cfg(test)]
        if let Some(p) = &self.place {
            return Ok(p.clone());
        }
        let key = crate::secrets::get_or_create(KEY_ACCOUNT, || {
            let mut b = [0u8; 32];
            getrandom::fill(&mut b).expect("system randomness");
            STANDARD.encode(b)
        })?;
        Ok((data_dir()?, key))
    }

    pub fn client(&self) -> Result<client::DashboardClient, String> {
        let mut slot = self.store.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_none() {
            let (dir, key) = self.place()?;
            let store = Store::open(&dir.join(DB_FILE), &key).map_err(|e| format!("No se pudo abrir las conexiones: {e}"))?;
            *slot = Some(Arc::new(store));
        }
        Ok(client::DashboardClient::new(slot.clone().expect("opened above"), TENANT, "local"))
    }

    /// The client of the store when it is already open; never opens it.
    pub fn opened(&self) -> Result<client::DashboardClient, String> {
        let slot = self.store.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let store = slot.clone().ok_or("The store is not open")?;
        Ok(client::DashboardClient::new(store, TENANT, "local"))
    }

    /// The folder of the local store, which SQLite connections may not open.
    pub fn guard(&self) -> Guard {
        #[cfg(test)]
        if let Some((dir, _)) = &self.place {
            return Guard { private: vec![dir.clone()] };
        }
        Guard { private: data_dir().into_iter().collect() }
    }
}

#[derive(Default)]
pub struct Dashboard {
    pub local: Local,
    pub platform: Arc<platform::Platform>,
    /// The data engine of the project connection, set once at start.
    pub prep: std::sync::OnceLock<trama_prep::Prep>,
}

impl Dashboard {
    pub fn client(&self, server: &str) -> Result<client::DashboardClient, String> {
        match server {
            LOCAL => {
                let client = self.local.client()?.with_platform(self.platform.clone());
                Ok(match self.prep.get() {
                    Some(prep) => client.with_prep(prep.clone()),
                    None => client,
                })
            }
            other => Err(format!("No hay un servidor llamado {other}")),
        }
    }
}

/// The connection types and credential kinds, for the UI and the AI tools. The ModularIoT type only with a platform.
pub fn registry(platform: bool) -> Value {
    let types: Vec<_> = dashboard_core::registry::TYPES.iter().filter(|t| platform || t.id != dashboard_core::DataSourceKind::Modulariot.as_str()).collect();
    json!({ "types": types, "credentials": dashboard_core::credentials::KINDS })
}

fn subject(s: &str) -> Result<Subject, String> {
    match s {
        "connection" => Ok(Subject::Connection),
        "credential" => Ok(Subject::Credential),
        _ => Err("subject is connection or credential".into()),
    }
}

use trama_board::live::{preview, RunPreview};

type State<'a> = tauri::State<'a, Dashboard>;

#[tauri::command]
pub fn dashboard_connection_types(state: State<'_>) -> Value {
    registry(state.platform.configured())
}

/// The window's ModularIoT session: platform API base, token and active organisation. Kept in memory only.
#[tauri::command]
pub fn platform_session_set(state: State<'_>, webview: tauri::Webview, session: platform::SessionInput) -> Result<(), String> {
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !app_page(&page) {
        return Err("Solo la ventana de Trama puede fijar la sesión".into());
    }
    state.platform.set(session)
}

#[tauri::command]
pub async fn dashboard_connections(state: State<'_>, server: String) -> Result<Vec<Connection>, String> {
    connections::list(&state.client(&server)?).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_save(state: State<'_>, server: String, input: SaveInput) -> Result<Connection, String> {
    let guard = state.local.guard();
    connections::save(&state.client(&server)?, &guard, input, &Actor::person()).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_delete(state: State<'_>, server: String, id: String) -> Result<(), String> {
    connections::delete(&state.client(&server)?, &id).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_test(state: State<'_>, server: String, id: String) -> Result<ConnectionTest, String> {
    connections::test(&state.client(&server)?, &id, &Actor::person()).await.map_err(|e| e.message)
}

/// Tests an unsaved connection body with `{"ref": …}`, a credential body or null. Nothing is stored.
#[tauri::command]
pub async fn dashboard_connection_test_draft(state: State<'_>, server: String, body: Value, credential: Value) -> Result<ConnectionTest, String> {
    let client = state.client(&server)?;
    state.local.guard().check_body(&body).map_err(|e| e.message)?;
    client.test_draft(&body, &credential).await.map_err(|e| e.message)
}

/// The app's own pages: the bundled `tauri://` origin, or the dev server on loopback.
pub fn app_page(url: &tauri::Url) -> bool {
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "tauri.localhost"));
    url.scheme() == "tauri" || (matches!(url.scheme(), "http" | "https") && loopback)
}

/// The public token of the Mapbox connection, for the board's tiled maps. Never logged or given to AI tools.
#[tauri::command]
pub async fn mapbox_public_token(state: State<'_>, webview: tauri::Webview) -> Result<Option<String>, String> {
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !app_page(&page) {
        return Err("Solo la ventana de Trama puede pedir el token del mapa".into());
    }
    state.local.client()?.mapbox_token().map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_credentials(state: State<'_>, server: String) -> Result<Vec<Credential>, String> {
    connections::credentials(&state.client(&server)?).map_err(|e| e.message)
}

/// `value` is a credential body with an optional `name`; omitted secret fields keep their stored value.
#[tauri::command]
pub async fn dashboard_credential_save(state: State<'_>, server: String, reference: Option<String>, value: Value) -> Result<Credential, String> {
    connections::save_credential(&state.client(&server)?, reference.as_deref(), &value, &Actor::person()).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_credential_delete(state: State<'_>, server: String, reference: String) -> Result<(), String> {
    connections::delete_credential(&state.client(&server)?, &reference).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_credential_test(state: State<'_>, server: String, reference: String) -> Result<ConnectionTest, String> {
    state.client(&server)?.test_credential(&reference, &Actor::person()).await.map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_activity(state: State<'_>, server: String, subject: String, id: String) -> Result<Vec<Event>, String> {
    state.client(&server)?.activity(self::subject(&subject)?, &id).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_operations(state: State<'_>, server: String, connection_id: String) -> Result<Vec<Operation>, String> {
    state.client(&server)?.operations(&connection_id).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_operation_save(
    state: State<'_>,
    server: String,
    connection_id: String,
    id: Option<String>,
    input: Value,
) -> Result<Operation, String> {
    state.client(&server)?.save_operation(&connection_id, id.as_deref(), &input).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_operation_delete(state: State<'_>, server: String, connection_id: String, id: String) -> Result<(), String> {
    state.client(&server)?.delete_operation(&connection_id, &id).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_operation_run(
    state: State<'_>,
    server: String,
    connection_id: String,
    id: String,
    parameters: Value,
    limit: Option<usize>,
) -> Result<RunPreview, String> {
    let client = state.client(&server)?;
    let result = client.run_operation(&connection_id, &id, &parameters, &Actor::person()).await.map_err(|e| e.message)?;
    Ok(preview(result, limit.unwrap_or(mcp::RUN_ROWS).clamp(1, mcp::MAX_RUN_ROWS)))
}

/// Fails with the same error shape as a live query, so the editor shows the stage and the engine's text.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn dashboard_query_run(
    state: State<'_>,
    server: String,
    connection_id: String,
    query: Value,
    parameters: Value,
    limit: Option<usize>,
    timeout_seconds: Option<u64>,
    live_key: Option<String>,
    live: tauri::State<'_, crate::live::Live>,
    projects: tauri::State<'_, crate::projects::Projects>,
) -> Result<RunPreview, trama_board::live::Failure> {
    let failure = |e: dashboard_core::Error| trama_board::live::Failure::from_error(&e);
    let client = state.client(&server).map_err(|e| failure(dashboard_core::Error::new(dashboard_core::ErrorKind::Storage, e)))?.in_project(projects.current_root());
    let limits = trama_board::live::limits(timeout_seconds);
    let (result, quality) = if connection_id == dashboard_core::project::CONNECTION_ID {
        let r = client.run_project_query(&query, limits).await.map_err(failure)?;
        (r.result, r.quality)
    } else {
        (client.run_query(&connection_id, &query, &parameters, limits, &Actor::person()).await.map_err(failure)?, None)
    };
    if let Some(key) = live_key.filter(|k| !k.is_empty() && k.len() <= trama_board::live::MAX_KEY) {
        live.0.seed(&key, trama_board::live::Reading { quality, ..trama_board::live::reading_of(result.clone()) });
    }
    Ok(preview(result, limit.unwrap_or(mcp::RUN_ROWS).clamp(1, mcp::MAX_RUN_ROWS)))
}

#[tauri::command]
pub async fn dashboard_connection_schema(
    state: State<'_>,
    server: String,
    connection_id: String,
    refresh: Option<bool>,
    projects: tauri::State<'_, crate::projects::Projects>,
) -> Result<dashboard_core::Schema, trama_board::live::Failure> {
    let client = state.client(&server).map_err(|e| trama_board::live::Failure::from_error(&dashboard_core::Error::new(dashboard_core::ErrorKind::Storage, e)))?.in_project(projects.current_root());
    let schema = client.schema(&connection_id, refresh.unwrap_or(false), &Actor::person()).await.map_err(|e| trama_board::live::Failure::from_error(&e))?;
    Ok((*schema).clone())
}
