//! Connections, credentials and operations, kept by a dashboard server. Only
//! the local one exists today, in process; every command names its server.

pub mod client;
pub mod connections;
pub mod mcp;
#[cfg(test)]
mod tests;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use connections::{Connection, SaveInput, Tests};
use dashboard_core::{ConnectionTest, Operation, QueryResult, Store};
use serde::Serialize;
use serde_json::{Map, Value};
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
        Ok(client::DashboardClient::new(slot.clone().expect("opened above"), TENANT))
    }
}

#[derive(Default)]
pub struct Dashboard {
    pub local: Local,
    pub tests: Tests,
}

impl Dashboard {
    pub fn client(&self, server: &str) -> Result<client::DashboardClient, String> {
        match server {
            LOCAL => self.local.client(),
            other => Err(format!("No hay un servidor llamado {other}")),
        }
    }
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

type State<'a> = tauri::State<'a, Dashboard>;

#[tauri::command]
pub async fn dashboard_connections(state: State<'_>, server: String) -> Result<Vec<Connection>, String> {
    let client = state.client(&server)?;
    connections::list(&client, &state.tests).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_save(state: State<'_>, server: String, input: SaveInput) -> Result<Connection, String> {
    let client = state.client(&server)?;
    connections::save(&client, &state.tests, input).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_delete(state: State<'_>, server: String, id: String) -> Result<(), String> {
    let client = state.client(&server)?;
    connections::delete(&client, &state.tests, &id).map_err(|e| e.message)
}

#[tauri::command]
pub async fn dashboard_connection_test(state: State<'_>, server: String, id: String) -> Result<ConnectionTest, String> {
    let client = state.client(&server)?;
    connections::test(&client, &state.tests, &id).await.map_err(|e| e.message)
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
    let result = client.run_operation(&connection_id, &id, &parameters).await.map_err(|e| e.message)?;
    Ok(preview(result, limit.unwrap_or(mcp::RUN_ROWS).clamp(1, mcp::MAX_RUN_ROWS)))
}
