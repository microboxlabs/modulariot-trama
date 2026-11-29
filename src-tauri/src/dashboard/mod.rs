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
use dashboard_core::{ConnectionTest, Store};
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
