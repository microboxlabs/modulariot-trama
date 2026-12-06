//! Publishes a board with its connections and credentials to a sharing server
//! (trama-server, SHARING.md). Credential secrets leave the local store only here.

use crate::dashboard::client::DashboardClient;
use crate::dashboard::Dashboard;
use dashboard_core::DataSourceKind;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::time::Duration;
use tauri::Url;
use tauri_plugin_http::reqwest;

const TIMEOUT: Duration = Duration::from_secs(120);
const SHARE_ID_LEN: usize = 22;

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishInput {
    pub server: String,
    pub token: String,
    /// The active organisation, sent as `X-Trama-Organization`.
    #[serde(default)]
    pub organization: Option<String>,
    #[serde(default)]
    pub share_id: Option<String>,
    pub board: Value,
    pub connection_ids: Vec<String>,
    pub credential_refs: Vec<String>,
    #[serde(default)]
    pub thumbnail: Option<Value>,
    #[serde(default)]
    pub access: Option<String>,
    #[serde(default)]
    pub invites: Option<Value>,
    /// The rows this computer last read, by query id.
    #[serde(default)]
    pub data: Option<Value>,
}

/// The server's error shape, or one of ours with status 0.
#[derive(Serialize, Debug, PartialEq)]
pub struct PublishFailure {
    pub status: u16,
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

fn fail(code: &str, message: impl Into<String>) -> PublishFailure {
    PublishFailure { status: 0, code: code.into(), message: message.into(), details: None }
}

/// https anywhere; http only to this computer, for a development server.
pub fn server_url(raw: &str) -> Result<Url, PublishFailure> {
    let url = Url::parse(raw.trim()).map_err(|_| fail("invalid_server", "La dirección del servidor de compartir no es válida."))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"));
    match url.scheme() {
        "https" => Ok(url),
        "http" if loopback => Ok(url),
        _ => Err(fail("invalid_server", "El servidor de compartir debe usar https.")),
    }
}

fn connection_body(ds: &dashboard_core::DataSource) -> Value {
    let mut body = Map::new();
    body.insert("name".into(), ds.name.clone().into());
    body.insert("type".into(), json!(ds.kind));
    body.insert("isActive".into(), ds.is_active.into());
    match ds.kind {
        DataSourceKind::Postgrest => {
            body.insert("target".into(), ds.target.clone().into());
        }
        DataSourceKind::Bigquery => {
            body.insert("target".into(), ds.target.clone().into());
            if let Some(s) = &ds.settings {
                body.insert("settings".into(), Value::Object(s.clone()));
            }
        }
        _ => {
            if let Some(s) = &ds.settings {
                body.insert("settings".into(), Value::Object(s.clone()));
            }
        }
    }
    if let Some(d) = &ds.description {
        body.insert("description".into(), d.clone().into());
    }
    if let Some(r) = &ds.credential_ref {
        body.insert("credentialRef".into(), r.clone().into());
    }
    Value::Object(body)
}

/// The publish body for exactly the confirmed connections and credentials.
pub fn request_body(client: &DashboardClient, input: &PublishInput) -> Result<Value, PublishFailure> {
    let ids: BTreeSet<&String> = input.connection_ids.iter().collect();
    let refs: BTreeSet<&String> = input.credential_refs.iter().collect();
    if ids.len() != input.connection_ids.len() || refs.len() != input.credential_refs.len() {
        return Err(fail("upload_list_mismatch", "La lista confirmada repite elementos."));
    }
    let mut named = BTreeSet::new();
    let mut connections = Vec::new();
    for id in &input.connection_ids {
        let ds = client.datasource(id).map_err(|e| fail("internal", e.message))?.ok_or_else(|| fail("connection_missing", format!("La conexión {id} ya no existe en este equipo.")))?;
        if ds.kind == DataSourceKind::Mapbox {
            return Err(fail("connection_type_not_publishable", "Las conexiones de Mapbox no se publican con la pizarra."));
        }
        if let Some(r) = &ds.credential_ref {
            if !refs.contains(r) {
                return Err(fail("credential_not_listed", format!("La credencial de «{}» no está en la lista confirmada.", ds.name)));
            }
            named.insert(r.clone());
        }
        connections.push(json!({ "id": id, "connection": connection_body(&ds) }));
    }
    let mut credentials = Vec::new();
    for r in &input.credential_refs {
        if !named.contains(r) {
            return Err(fail("upload_list_mismatch", "La lista confirmada tiene una credencial que ninguna conexión usa."));
        }
        let mut body = client.export_credential(r).map_err(|e| fail("internal", e.message))?.ok_or_else(|| fail("credential_missing", "Una credencial ya no existe en este equipo."))?;
        if let (Some(obj), Ok(Some(summary))) = (body.as_object_mut(), client.credential(r)) {
            obj.insert("name".into(), summary.name.into());
        }
        credentials.push(json!({ "ref": r, "credential": body }));
    }
    let mut body = json!({
        "board": input.board,
        "connections": connections,
        "credentials": credentials,
        "confirm": { "connectionIds": input.connection_ids, "credentialRefs": input.credential_refs },
    });
    if let Some(t) = &input.thumbnail {
        body["thumbnail"] = t.clone();
    }
    if let Some(a) = &input.access {
        body["access"] = a.clone().into();
    }
    if let Some(i) = &input.invites {
        body["invites"] = i.clone();
    }
    if let Some(d) = &input.data {
        body["data"] = d.clone();
    }
    Ok(body)
}

/// Posts a first publish or a new version and returns the server's `ShareDetail`.
pub async fn send(server: &Url, token: &str, organization: Option<&str>, share_id: Option<&str>, body: &Value) -> Result<Value, PublishFailure> {
    let path = match share_id {
        Some(id) if id.len() == SHARE_ID_LEN && id.bytes().all(|b| b.is_ascii_alphanumeric()) => format!("api/shares/{id}/versions"),
        Some(_) => return Err(fail("invalid_request", "El enlace compartido no es válido.")),
        None => "api/shares".into(),
    };
    let base = if server.path().ends_with('/') { server.clone() } else { Url::parse(&format!("{server}/")).map_err(|_| fail("invalid_server", "La dirección del servidor de compartir no es válida."))? };
    let url = base.join(&path).map_err(|_| fail("invalid_server", "La dirección del servidor de compartir no es válida."))?;
    let http = reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| fail("internal", e.to_string()))?;
    let mut req = http.post(url).bearer_auth(token).header(reqwest::header::CONTENT_TYPE, "application/json");
    if let Some(org) = organization.map(str::trim).filter(|o| !o.is_empty()) {
        req = req.header("x-trama-organization", org);
    }
    let res = req
        .body(serde_json::to_vec(body).map_err(|e| fail("internal", e.to_string()))?)
        .send()
        .await
        .map_err(|_| fail("unreachable", "No se pudo contactar al servidor de compartir."))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return Ok(value);
    }
    let e = &value["error"];
    Err(PublishFailure {
        status,
        code: e["code"].as_str().unwrap_or("http").into(),
        message: e["message"].as_str().map(String::from).unwrap_or_else(|| format!("El servidor respondió {status}.")),
        details: e.get("details").cloned(),
    })
}

#[tauri::command]
pub async fn share_publish(state: tauri::State<'_, Dashboard>, webview: tauri::Webview, input: PublishInput) -> Result<Value, PublishFailure> {
    let page = webview.url().map_err(|e| fail("internal", e.to_string()))?;
    if webview.label() != "main" || !crate::dashboard::app_page(&page) {
        return Err(fail("forbidden", "Solo la ventana de Trama puede publicar."));
    }
    let server = server_url(&input.server)?;
    let client = state.local.client().map_err(|e| fail("internal", e))?;
    let body = request_body(&client, &input)?;
    send(&server, &input.token, input.organization.as_deref(), input.share_id.as_deref(), &body).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dashboard::client::Actor;
    use crate::dashboard::connections::{self, CredentialChange, SaveInput};
    use crate::dashboard::Local;

    const SECRET: &str = "pw-local-SECRET-0123456789";

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("trama-sharing-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn postgres(local: &Local, port: u16) -> (String, String) {
        let client = local.client().unwrap();
        let mut settings = Map::new();
        settings.insert("host".into(), "127.0.0.1".into());
        settings.insert("port".into(), port.into());
        settings.insert("database".into(), "postgres".into());
        settings.insert("tls".into(), "disable".into());
        let input = SaveInput {
            id: None,
            name: "Sensores".into(),
            kind: "POSTGRESQL".into(),
            description: None,
            is_active: true,
            target: None,
            settings: Some(settings),
            credential: CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "lector", "password": SECRET }), name: Some("Lector".into()) },
        };
        let saved = connections::save(&client, &local.guard(), input, &Actor::person()).unwrap();
        (saved.datasource.id.clone(), saved.credential.unwrap().reference)
    }

    fn board(connection: &str) -> Value {
        json!({
            "format": "miot-board", "version": 5, "id": "b_planta", "title": "Planta",
            "createdAt": "2026-11-29T10:00:00Z", "updatedAt": "2026-11-29T10:00:00Z",
            "nodes": { "n_q": { "id": "n_q", "kind": "query", "x": 0, "y": 0, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": "q_1" } },
            "edges": {}, "frames": {},
            "queries": { "q_1": { "connectionId": connection, "kind": "SQL", "statement": "select 1 as v", "parameters": [], "refresh": { "everySeconds": 30 } } }
        })
    }

    fn input(server: &str, token: &str, board: Value, ids: Vec<String>, refs: Vec<String>) -> PublishInput {
        PublishInput { server: server.into(), token: token.into(), organization: None, share_id: None, board, connection_ids: ids, credential_refs: refs, thumbnail: None, access: None, invites: None, data: None }
    }

    #[test]
    fn only_https_or_loopback_http() {
        assert!(server_url("https://trama.example.com").is_ok());
        assert!(server_url("http://127.0.0.1:8787").is_ok());
        assert!(server_url("http://localhost:8787/").is_ok());
        assert_eq!(server_url("http://trama.example.com").unwrap_err().code, "invalid_server");
        assert_eq!(server_url("ftp://127.0.0.1").unwrap_err().code, "invalid_server");
    }

    #[test]
    fn the_body_carries_exactly_the_confirmed_items() {
        let dir = temp("body");
        let local = Local::for_test(dir.clone(), "k".repeat(44));
        let (id, cred) = postgres(&local, 5999);
        let client = local.client().unwrap();

        let body = request_body(&client, &input("https://x", "t", board(&id), vec![id.clone()], vec![cred.clone()])).unwrap();
        assert_eq!(body["connections"][0]["connection"]["settings"]["host"], "127.0.0.1");
        assert!(body["connections"][0]["connection"].get("target").is_none(), "database types send settings only");
        assert_eq!(body["credentials"][0]["credential"]["password"], SECRET);
        assert_eq!(body["credentials"][0]["credential"]["name"], "Lector");
        assert_eq!(body["confirm"], json!({ "connectionIds": [id], "credentialRefs": [cred] }));
        assert!(body.get("data").is_none());
        let mut with_rows = input("https://x", "t", board(&id), vec![], vec![]);
        with_rows.data = Some(json!({ "q_1": { "columns": ["v"], "rows": [{ "v": 1 }], "at": "2026-12-05T14:32:00.000Z", "rowCount": 1, "truncated": false } }));
        assert_eq!(request_body(&client, &with_rows).unwrap()["data"]["q_1"]["rows"][0]["v"], 1);

        let missing_cred = request_body(&client, &input("https://x", "t", board(&id), vec![id.clone()], vec![])).unwrap_err();
        assert_eq!(missing_cred.code, "credential_not_listed");
        let extra_cred = request_body(&client, &input("https://x", "t", board(&id), vec![], vec![cred.clone()])).unwrap_err();
        assert_eq!(extra_cred.code, "upload_list_mismatch");
        let gone = request_body(&client, &input("https://x", "t", board(&id), vec!["c-nada".into()], vec![])).unwrap_err();
        assert_eq!(gone.code, "connection_missing");
        let twice = request_body(&client, &input("https://x", "t", board(&id), vec![id.clone(), id.clone()], vec![cred])).unwrap_err();
        assert_eq!(twice.code, "upload_list_mismatch");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn publishes_to_a_development_server() {
        let dir = temp("send");
        std::fs::create_dir_all(dir.join("local")).unwrap();
        let local = Local::for_test(dir.join("local"), "k".repeat(44));
        let (id, cred) = postgres(&local, 5999);
        let mut config = trama_server::config::Config::defaults(dir.join("server"));
        config.bind = "127.0.0.1:0".parse().unwrap();
        config.dev_auth = true;
        config.secret_key = Some("s".repeat(40));
        config.allow_networks = vec!["127.0.0.0/8".parse().unwrap()];
        let running = trama_server::start(config, None).await.unwrap();
        let token = running.app.dev.as_ref().unwrap().mint(&json!({ "sub": "dev-1", "name": "Dueña", "org_id": "org-dev" }), Duration::from_secs(600));
        let server = server_url(&format!("http://{}", running.addr)).unwrap();
        let client = local.client().unwrap();

        let body = request_body(&client, &input("", "", board(&id), vec![id.clone()], vec![cred.clone()])).unwrap();
        let share = send(&server, &token, Some("org-dev"), None, &body).await.unwrap();
        assert_eq!((share["version"].as_i64(), share["connections"][0]["credential"]["name"].as_str()), (Some(1), Some("Lector")));
        assert!(!share.to_string().contains(SECRET));
        let share_id = share["id"].as_str().unwrap().to_string();

        let next = send(&server, &token, None, Some(&share_id), &body).await.unwrap();
        assert_eq!(next["version"], 2);
        let refused = send(&server, "not-a-token", None, None, &body).await.unwrap_err();
        assert_eq!((refused.status, refused.code.as_str()), (401, "unauthenticated"));
        let again = send(&server, &token, Some("org-dev"), None, &body).await.unwrap_err();
        assert_eq!((again.code.as_str(), again.details.as_ref().and_then(|d| d["shareId"].as_str())), ("already_shared", Some(share_id.as_str())));
        running.stop().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
