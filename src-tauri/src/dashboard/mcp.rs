//! Connection and operation tools for AI apps. No argument carries a secret
//! and no answer contains one: credentials are typed by the person in Trama.

use super::client::{Error, ErrorKind};
use super::connections::{self, Connection, CredentialChange, SaveInput};
use super::{Dashboard, LOCAL};
use crate::mcp::channel::{error, Reply};
use serde_json::{json, Map, Value};
use dashboard_core::{ConnectionTest, DataSourceKind};
use tauri_plugin_http::reqwest::Url;

pub const TOOLS: [&str; 6] = ["connection_list", "connection_create", "connection_test", "operation_list", "operation_save", "operation_run"];

pub const RUN_ROWS: usize = 50;
pub const MAX_RUN_ROWS: usize = 500;

const ADD_SECRET: &str = "The connection waits for its credential. Ask the person to open Trama › Configuración › Conexiones and enter it there; never ask them to paste it in this chat.";

pub fn handles(tool: &str) -> bool {
    TOOLS.contains(&tool)
}

/// Scheme, host and path only: a query string or userinfo can hold a key.
pub fn safe_target(kind: DataSourceKind, target: &str) -> String {
    if kind != DataSourceKind::Postgrest {
        return target.to_string();
    }
    match Url::parse(target) {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        }
        Err(_) => "(not a valid URL)".into(),
    }
}

pub fn view(c: &Connection) -> Value {
    let d = &c.datasource;
    let mut v = json!({
        "id": d.id,
        "name": d.name,
        "type": d.kind,
        "target": safe_target(d.kind, &d.target),
        "isActive": d.is_active,
        "status": c.status,
        "credential": match (&d.credential_ref, &c.credential) {
            (None, _) => Value::from("none needed"),
            (Some(_), None) => Value::from("missing"),
            (Some(_), Some(s)) => Value::from(s.kind.as_str()),
        },
    });
    if let Some(desc) = &d.description {
        v["description"] = desc.clone().into();
    }
    if let Some(t) = &c.last_test {
        v["lastTest"] = test_view(t);
    }
    v
}

fn test_view(t: &ConnectionTest) -> Value {
    let t = serde_json::to_value(t).unwrap_or_default();
    let mut out = Map::new();
    for key in ["success", "status", "message", "testedAt"] {
        if let Some(v) = t.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    Value::Object(out)
}

fn invalid(message: &str) -> Reply {
    error("invalid_arguments", message)
}

fn server_error(e: Error) -> Reply {
    match e.kind {
        ErrorKind::NotFound => error("connection_not_found", "No connection has that id. Call connection_list."),
        ErrorKind::Invalid => error("invalid_connection", &e.message),
        _ => error("connections_unavailable", &e.message),
    }
}

fn operation_error(e: Error) -> Reply {
    let code = match e.kind {
        ErrorKind::NotFound => "not_found",
        ErrorKind::Invalid => "invalid_arguments",
        ErrorKind::Inactive => "inactive",
        ErrorKind::Unsupported => "not_supported",
        ErrorKind::Credential => "credential_unusable",
        ErrorKind::Upstream => "upstream_failed",
        ErrorKind::Limit => "limit_exceeded",
        ErrorKind::Busy => "busy",
        ErrorKind::Storage => "connections_unavailable",
    };
    let mut reply = error(code, &e.message);
    if let Some(status) = e.status {
        reply["error"]["status"] = status.into();
    }
    reply
}

fn only(args: &Map<String, Value>, allowed: &[&str]) -> Result<(), Reply> {
    match args.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(k) => Err(invalid(&format!("Unknown argument {k}. Credentials are never passed through tools."))),
        None => Ok(()),
    }
}

fn string_arg(args: &Map<String, Value>, key: &str) -> Result<Option<String>, Reply> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(invalid(&format!("{key} must be a string"))),
    }
}

pub async fn call(state: &Dashboard, tool: &str, args: &Value) -> Reply {
    let empty = Map::new();
    let args = args.as_object().unwrap_or(&empty);
    let client = match state.client(LOCAL) {
        Ok(c) => c,
        Err(e) => return error("connections_unavailable", &e),
    };
    let allowed: &[&str] = match tool {
        "connection_list" => &[],
        "connection_create" => &["name", "type", "target", "description", "needsCredential"],
        "connection_test" => &["id"],
        "operation_list" => &["connectionId"],
        "operation_save" => &["connectionId", "id", "name", "kind", "description", "isActive", "path", "parameters", "isolation"],
        "operation_run" => &["connectionId", "operationId", "parameters", "limit"],
        _ => &[],
    };
    if let Err(reply) = only(args, allowed) {
        return reply;
    }
    match tool {
        "connection_list" => match connections::list(&client, &state.tests) {
            Ok(list) => json!({ "ok": { "connections": list.iter().map(view).collect::<Vec<_>>() } }),
            Err(e) => server_error(e),
        },
        "connection_create" => {
            let (name, kind, target, description) = match (
                string_arg(args, "name"),
                string_arg(args, "type"),
                string_arg(args, "target"),
                string_arg(args, "description"),
            ) {
                (Ok(Some(n)), Ok(Some(k)), Ok(Some(t)), Ok(d)) => (n, k, t, d),
                _ => return invalid("name, type and target are required strings"),
            };
            let needs = match args.get("needsCredential") {
                None => true,
                Some(Value::Bool(b)) => *b,
                Some(_) => return invalid("needsCredential must be a boolean"),
            };
            let input = SaveInput {
                id: None,
                name,
                kind,
                description,
                is_active: true,
                target,
                credential: if needs { CredentialChange::Keep } else { CredentialChange::None },
            };
            match connections::save(&client, &state.tests, input) {
                Ok(c) => {
                    let mut ok = json!({ "connection": view(&c) });
                    if c.status == "missing_credential" {
                        ok["next"] = ADD_SECRET.into();
                    }
                    json!({ "ok": ok })
                }
                Err(e) => server_error(e),
            }
        }
        "connection_test" => {
            let Ok(Some(id)) = string_arg(args, "id") else { return invalid("id is required") };
            match connections::test(&client, &state.tests, &id).await {
                Ok(t) => json!({ "ok": test_view(&t) }),
                Err(e) => server_error(e),
            }
        }
        "operation_list" => {
            let Ok(Some(connection)) = string_arg(args, "connectionId") else { return invalid("connectionId is required") };
            match client.operations(&connection) {
                Ok(ops) => json!({ "ok": { "operations": ops } }),
                Err(e) => operation_error(e),
            }
        }
        "operation_save" => {
            let (Ok(Some(connection)), Ok(id)) = (string_arg(args, "connectionId"), string_arg(args, "id")) else {
                return invalid("connectionId is required; id must be a string");
            };
            let mut body = args.clone();
            body.remove("connectionId");
            body.remove("id");
            body.entry("kind").or_insert("HTTP_GET".into());
            match client.save_operation(&connection, id.as_deref(), &Value::Object(body)) {
                Ok(op) => json!({ "ok": { "operation": op } }),
                Err(e) => operation_error(e),
            }
        }
        "operation_run" => {
            let (Ok(Some(connection)), Ok(Some(id))) = (string_arg(args, "connectionId"), string_arg(args, "operationId")) else {
                return invalid("connectionId and operationId are required strings");
            };
            let limit = match args.get("limit") {
                None | Some(Value::Null) => RUN_ROWS,
                Some(v) => match v.as_u64() {
                    Some(n) if (1..=MAX_RUN_ROWS as u64).contains(&n) => n as usize,
                    _ => return invalid(&format!("limit must be an integer from 1 to {MAX_RUN_ROWS}")),
                },
            };
            let parameters = args.get("parameters").cloned().unwrap_or(Value::Null);
            match client.run_operation(&connection, &id, &parameters).await {
                Ok(result) => json!({ "ok": super::preview(result, limit) }),
                Err(e) => operation_error(e),
            }
        }
        _ => error("unknown_tool", tool),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_lose_query_and_userinfo() {
        assert_eq!(
            safe_target(DataSourceKind::Postgrest, "https://u:p@data.example/rest/v1?apikey=abc#x"),
            "https://data.example/rest/v1"
        );
        assert_eq!(safe_target(DataSourceKind::Bigquery, "project.dataset"), "project.dataset");
        assert_eq!(safe_target(DataSourceKind::Postgrest, "not a url"), "(not a valid URL)");
    }
}
