//! Connections and credentials, kept by a dashboard server. Only the local
//! sidecar exists today; every command names the server it talks to.

pub mod client;
pub mod connections;
pub mod mcp;
pub mod sidecar;

#[cfg(test)]
mod tests;

use connections::{Connection, SaveInput, Tests};
use serde_json::Value;

pub const LOCAL: &str = "local";

#[derive(Default)]
pub struct Dashboard {
    pub local: sidecar::Sidecar,
    pub tests: Tests,
}

impl Dashboard {
    pub async fn client(&self, server: &str) -> Result<client::DashboardClient, String> {
        match server {
            LOCAL => self.local.client().await,
            other => Err(format!("No hay un servidor llamado {other}")),
        }
    }
}

type State<'a> = tauri::State<'a, Dashboard>;

#[tauri::command]
pub async fn dashboard_connections(state: State<'_>, server: String) -> Result<Vec<Connection>, String> {
    let client = state.client(&server).await?;
    Ok(connections::list(&client, &state.tests).await?)
}

#[tauri::command]
pub async fn dashboard_connection_save(state: State<'_>, server: String, input: SaveInput) -> Result<Connection, String> {
    let client = state.client(&server).await?;
    Ok(connections::save(&client, &state.tests, input).await?)
}

#[tauri::command]
pub async fn dashboard_connection_delete(state: State<'_>, server: String, id: String) -> Result<(), String> {
    let client = state.client(&server).await?;
    Ok(connections::delete(&client, &state.tests, &id).await?)
}

#[tauri::command]
pub async fn dashboard_connection_test(state: State<'_>, server: String, id: String) -> Result<Value, String> {
    let client = state.client(&server).await?;
    Ok(connections::test(&client, &state.tests, &id).await?)
}
