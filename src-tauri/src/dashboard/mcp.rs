//! Connection, credential, operation and query tools for AI apps. No argument
//! carries a secret and no answer contains one: credentials are typed by the
//! person in Trama. Runs are recorded under the AI app's name.

use super::client::{Actor, Error, ErrorKind};
use super::connections::{self, Connection, CredentialChange, SaveInput};
use super::{Dashboard, LOCAL};
use crate::mcp::channel::{error, Reply};
use dashboard_core::{DataSourceKind, Problem};
use serde_json::{json, Map, Value};
use tauri_plugin_http::reqwest::Url;

pub const TOOLS: [&str; 10] = [
    "connection_types",
    "credential_list",
    "connection_list",
    "connection_create",
    "connection_test",
    "operation_list",
    "operation_save",
    "operation_run",
    "query_run",
    "connection_schema",
];

pub const RUN_ROWS: usize = 50;
pub const MAX_RUN_ROWS: usize = 500;

const ADD_SECRET: &str = "The connection waits for its credential. Call connection_open with its id so the person types it in the form it opens; never ask them to paste a secret in this chat.";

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

fn problem_view(p: &Problem) -> Value {
    serde_json::to_value(p).unwrap_or_default()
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
        "origin": c.origin,
        "credential": match (&d.credential_ref, &c.credential) {
            _ if c.session.is_some() => Value::from("the person's ModularIoT session"),
            (_, Some(s)) => json!({ "ref": s.reference, "name": s.name, "kind": s.kind }),
            (None, None) if !d.kind.spec().credential_required => Value::from("none needed"),
            (_, None) => Value::from("missing"),
        },
        "useCount": c.health.use_count,
    });
    if let Some(s) = &d.settings {
        v["settings"] = Value::Object(s.clone());
    }
    if let Some(s) = &c.session {
        v["session"] = json!(s.state);
        if let Some(o) = &s.organization {
            v["organization"] = json!({ "slug": o, "name": s.organization_name.as_deref().unwrap_or(o) });
        }
    }
    if let Some(desc) = &d.description {
        v["description"] = desc.clone().into();
    }
    if let Some(p) = &c.pool {
        v["pool"] = json!(p);
    }
    if let Some(at) = &c.health.last_used_at {
        v["lastUsedAt"] = at.clone().into();
        v["lastUsedBy"] = c.health.last_used_by.clone().into();
    }
    if let Some(at) = &c.health.last_test_at {
        v["lastTest"] = json!({ "at": at, "success": c.health.last_test_ok });
    }
    if let Some(p) = &c.health.last_error {
        v["lastError"] = problem_view(p);
    }
    v
}

fn invalid(message: &str) -> Reply {
    error("invalid_arguments", message)
}

fn server_error(e: Error) -> Reply {
    match e.kind {
        ErrorKind::NotFound => error("connection_not_found", "No connection or credential has that id. Call connection_list or credential_list."),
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
        ErrorKind::Conflict | ErrorKind::Storage => "connections_unavailable",
    };
    let mut reply = error(code, &e.message);
    if let Some(status) = e.status {
        reply["error"]["status"] = status.into();
    }
    if let Some(stage) = e.stage {
        reply["error"]["stage"] = serde_json::to_value(stage).unwrap_or_default();
    }
    if let Some(c) = &e.code {
        reply["error"]["engineCode"] = c.clone().into();
    }
    if let Some(d) = &e.detail {
        reply["error"]["detail"] = d.clone().into();
    }
    if let Some(p) = e.position {
        reply["error"]["position"] = p.into();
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

/// `client` is the AI app's name, recorded as the user of a run.
#[cfg(test)]
pub async fn call(state: &Dashboard, tool: &str, args: &Value, client_name: &str) -> Reply {
    call_in(state, tool, args, client_name, None).await
}

/// `call`, with the folder of the project the project connection reads.
pub async fn call_in(state: &Dashboard, tool: &str, args: &Value, client_name: &str, project: Option<std::path::PathBuf>) -> Reply {
    let empty = Map::new();
    let args = args.as_object().unwrap_or(&empty);
    let allowed: &[&str] = match tool {
        "connection_types" | "credential_list" | "connection_list" => &[],
        "connection_create" => &["name", "type", "target", "settings", "description", "needsCredential", "credentialRef"],
        "connection_test" => &["id"],
        "operation_list" => &["connectionId"],
        "operation_save" => &["connectionId", "id", "name", "kind", "description", "isActive", "path", "statement", "parameters", "isolation"],
        "operation_run" => &["connectionId", "operationId", "parameters", "limit", "boardId"],
        "query_run" => &["connectionId", "kind", "statement", "path", "rows", "paging", "parameters", "limit", "timeoutSeconds", "boardId"],
        "connection_schema" => &["connectionId", "schema", "table", "refresh"],
        _ => &[],
    };
    if let Err(reply) = only(args, allowed) {
        return reply;
    }
    if tool == "connection_types" {
        return json!({ "ok": super::registry(state.platform.configured()) });
    }
    let client = match state.client(LOCAL) {
        Ok(c) => c.in_project(project),
        Err(e) => return error("connections_unavailable", &e),
    };
    let actor = Actor::agent(client_name, None);
    let on_platform = ["connectionId", "id"].iter().any(|k| args.get(*k).and_then(Value::as_str) == Some(dashboard_core::platform::CONNECTION_ID));
    if on_platform && matches!(tool, "connection_test" | "operation_list" | "operation_save" | "operation_run" | "connection_schema") {
        return error("not_supported", "The ModularIoT connection keeps no operations and has no schema or test: use query_run with a path and add_query.");
    }
    let on_project = args.get("connectionId").and_then(Value::as_str) == Some(dashboard_core::project::CONNECTION_ID);
    if on_project && matches!(tool, "operation_list" | "operation_save" | "operation_run") {
        return error("not_supported", "The project connection keeps no operations: use query_run with a SQL statement on the project's tables and add_query.");
    }
    match tool {
        "credential_list" => match connections::credentials(&client) {
            Ok(list) => {
                let creds: Vec<Value> = list
                    .iter()
                    .map(|c| {
                        json!({
                            "ref": c.summary.reference,
                            "name": c.summary.name,
                            "kind": c.summary.kind,
                            "status": c.status,
                            "origin": c.origin,
                            "usedBy": c.used_by.iter().map(|u| u.name.clone()).collect::<Vec<_>>(),
                            "lastUsedAt": c.summary.health.as_ref().and_then(|h| h.last_used_at.clone()),
                        })
                    })
                    .collect();
                json!({ "ok": { "credentials": creds } })
            }
            Err(e) => server_error(e),
        },
        "connection_list" => match connections::list(&client) {
            Ok(list) => json!({ "ok": { "connections": list.iter().map(view).collect::<Vec<_>>() } }),
            Err(e) => server_error(e),
        },
        "connection_create" => create_connection(state, &client, args, &actor),
        "connection_test" => test_connection(&client, args, &actor).await,
        "operation_list" => {
            let Ok(Some(connection)) = string_arg(args, "connectionId") else { return invalid("connectionId is required") };
            match client.operations(&connection) {
                Ok(ops) => json!({ "ok": { "operations": ops } }),
                Err(e) => operation_error(e),
            }
        }
        "operation_save" => save_operation(&client, args),
        "operation_run" => run_operation(&client, args, client_name).await,
        "query_run" => run_query(&client, args, client_name).await,
        "connection_schema" => connection_schema(&client, args, &actor).await,
        _ => error("unknown_tool", tool),
    }
}

fn create_connection(state: &Dashboard, client: &super::client::DashboardClient, args: &Map<String, Value>, actor: &Actor) -> Reply {
    let (name, kind, target, description, reference) = match (
        string_arg(args, "name"),
        string_arg(args, "type"),
        string_arg(args, "target"),
        string_arg(args, "description"),
        string_arg(args, "credentialRef"),
    ) {
        (Ok(Some(n)), Ok(Some(k)), Ok(t), Ok(d), Ok(r)) => (n, k, t, d, r),
        _ => return invalid("name and type are required strings; target, description and credentialRef are strings"),
    };
    if kind == "SQLITE" {
        return invalid("SQLite connections read a file on this computer; the person adds them in Trama › Conexiones.");
    }
    let settings = match args.get("settings") {
        None | Some(Value::Null) => None,
        Some(Value::Object(m)) => Some(m.clone()),
        Some(_) => return invalid("settings must be an object"),
    };
    let needs = match args.get("needsCredential") {
        None => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return invalid("needsCredential must be a boolean"),
    };
    let credential = match (reference, needs) {
        (Some(r), _) => CredentialChange::Use { reference: r },
        (None, true) => CredentialChange::Pending,
        (None, false) => CredentialChange::None,
    };
    let input = SaveInput { id: None, name, kind, description, is_active: true, target, settings, credential };
    match connections::save(client, &state.local.guard(), input, actor) {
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

async fn test_connection(client: &super::client::DashboardClient, args: &Map<String, Value>, actor: &Actor) -> Reply {
    let Ok(Some(id)) = string_arg(args, "id") else { return invalid("id is required") };
    match connections::test(client, &id, actor).await {
        Ok(t) => {
            let mut out = serde_json::to_value(&t).unwrap_or_default();
            if let Some(o) = out.as_object_mut() {
                o.remove("testable");
            }
            json!({ "ok": out })
        }
        Err(e) => server_error(e),
    }
}

fn save_operation(client: &super::client::DashboardClient, args: &Map<String, Value>) -> Reply {
    let (Ok(Some(connection)), Ok(id)) = (string_arg(args, "connectionId"), string_arg(args, "id")) else {
        return invalid("connectionId is required; id must be a string");
    };
    let default_kind = match client.datasource(&connection) {
        Ok(Some(ds)) => ds.kind.spec().operation.unwrap_or("HTTP_GET"),
        Ok(None) => return operation_error(Error::not_found("Datasource not found")),
        Err(e) => return operation_error(e),
    };
    let mut body = args.clone();
    body.remove("connectionId");
    body.remove("id");
    body.entry("kind").or_insert(default_kind.into());
    match client.save_operation(&connection, id.as_deref(), &Value::Object(body)) {
        Ok(op) => json!({ "ok": { "operation": op } }),
        Err(e) => operation_error(e),
    }
}

async fn run_operation(client: &super::client::DashboardClient, args: &Map<String, Value>, client_name: &str) -> Reply {
    let (Ok(Some(connection)), Ok(Some(id)), Ok(board)) = (string_arg(args, "connectionId"), string_arg(args, "operationId"), string_arg(args, "boardId")) else {
        return invalid("connectionId and operationId are required strings; boardId is a string");
    };
    let limit = match limit_arg(args) {
        Ok(l) => l,
        Err(r) => return r,
    };
    let parameters = args.get("parameters").cloned().unwrap_or(Value::Null);
    let actor = Actor::agent(client_name, board);
    match client.run_operation(&connection, &id, &parameters, &actor).await {
        Ok(result) => json!({ "ok": super::preview(result, limit) }),
        Err(e) => operation_error(e),
    }
}

async fn connection_schema(client: &super::client::DashboardClient, args: &Map<String, Value>, actor: &Actor) -> Reply {
    let (Ok(Some(connection)), Ok(schema), Ok(table)) = (string_arg(args, "connectionId"), string_arg(args, "schema"), string_arg(args, "table")) else {
        return invalid("connectionId is a required string; schema and table are strings");
    };
    let refresh = match args.get("refresh") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return invalid("refresh must be a boolean"),
    };
    match client.schema(&connection, refresh, actor).await {
        Ok(s) => json!({ "ok": schema_view(&s, schema.as_deref(), table.as_deref()) }),
        Err(e) => operation_error(e),
    }
}

pub const SCHEMA_TABLES: usize = 300;
pub const SCHEMA_COLUMNS: usize = 3_000;

/// The schema filtered by case-insensitive substrings of schema and table names, within the answer caps.
pub fn schema_view(s: &dashboard_core::Schema, schema: Option<&str>, table: Option<&str>) -> Value {
    let low = |f: Option<&str>| f.map(str::to_lowercase).filter(|f| !f.is_empty());
    let (schema, table) = (low(schema), low(table));
    let fits = |name: &str, f: &Option<String>| f.as_ref().is_none_or(|f| name.to_lowercase().contains(f.as_str()));
    let (mut tables, mut columns, mut cut) = (0usize, 0usize, false);
    let mut out = Vec::new();
    for ns in s.schemas.iter().filter(|ns| fits(&ns.name, &schema)) {
        let mut shown = Vec::new();
        for t in ns.tables.iter().filter(|t| fits(&t.name, &table)) {
            if tables >= SCHEMA_TABLES || columns + t.columns.len() > SCHEMA_COLUMNS {
                cut = true;
                break;
            }
            tables += 1;
            columns += t.columns.len();
            let mut v = json!({ "name": t.name, "kind": t.kind, "columns": t.columns });
            if let Some(d) = &t.description {
                v["description"] = d.clone().into();
            }
            shown.push(v);
        }
        if !shown.is_empty() {
            out.push(json!({ "name": ns.name, "tables": shown }));
        }
        if cut {
            break;
        }
    }
    json!({
        "readAt": s.read_at,
        "defaultSchema": s.default_schema,
        "truncated": s.truncated || cut,
        "totalTables": s.table_count(),
        "totalColumns": s.column_count(),
        "shownTables": tables,
        "schemas": out,
    })
}

fn limit_arg(args: &Map<String, Value>) -> Result<usize, Reply> {
    match args.get("limit") {
        None | Some(Value::Null) => Ok(RUN_ROWS),
        Some(v) => match v.as_u64() {
            Some(n) if (1..=MAX_RUN_ROWS as u64).contains(&n) => Ok(n as usize),
            _ => Err(invalid(&format!("limit must be an integer from 1 to {MAX_RUN_ROWS}"))),
        },
    }
}

/// Splits board parameters (`{name, type, required, value}`) into the declarations and the values to bind.
fn split_parameters(list: Option<&Value>) -> Result<(Vec<Value>, Map<String, Value>), Reply> {
    let items = match list {
        None | Some(Value::Null) => return Ok((vec![], Map::new())),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(invalid("parameters must be a list of {name, type, required?, value?}")),
    };
    let mut declared = Vec::with_capacity(items.len());
    let mut values = Map::new();
    for item in items {
        let Some(p) = item.as_object() else { return Err(invalid("each parameter is an object")) };
        if let Some(k) = p.keys().find(|k| !["name", "type", "required", "value"].contains(&k.as_str())) {
            return Err(invalid(&format!("Unknown parameter field {k}")));
        }
        let mut decl = p.clone();
        if let (Some(Value::String(name)), Some(value)) = (p.get("name"), decl.remove("value")) {
            values.insert(name.clone(), value);
        }
        declared.push(Value::Object(decl));
    }
    Ok((declared, values))
}

async fn run_query(client: &super::client::DashboardClient, args: &Map<String, Value>, client_name: &str) -> Reply {
    let (Ok(Some(connection)), Ok(board), Ok(kind)) = (string_arg(args, "connectionId"), string_arg(args, "boardId"), string_arg(args, "kind")) else {
        return invalid("connectionId is a required string; kind and boardId are strings");
    };
    let limit = match limit_arg(args) {
        Ok(l) => l,
        Err(r) => return r,
    };
    let timeout = match args.get("timeoutSeconds") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_u64() {
            Some(n) if (trama_board::live::MIN_TIMEOUT_S..=trama_board::live::MAX_TIMEOUT_S).contains(&n) => Some(n),
            _ => return invalid(&format!("timeoutSeconds must be an integer from {} to {}", trama_board::live::MIN_TIMEOUT_S, trama_board::live::MAX_TIMEOUT_S)),
        },
    };
    let kind = match kind {
        Some(k) => k,
        None => match client.datasource(&connection) {
            Ok(Some(ds)) => ds.kind.spec().operation.unwrap_or("HTTP_GET").to_string(),
            Ok(None) => return operation_error(Error::not_found("Datasource not found")),
            Err(e) => return operation_error(e),
        },
    };
    let (declared, values) = match split_parameters(args.get("parameters")) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let mut body = Map::new();
    body.insert("kind".into(), kind.into());
    for key in ["statement", "path", "rows", "paging"] {
        if let Some(v) = args.get(key) {
            body.insert(key.into(), v.clone());
        }
    }
    body.insert("parameters".into(), declared.into());
    let actor = Actor::agent(client_name, board);
    let limits = trama_board::live::limits(timeout);
    if connection == dashboard_core::project::CONNECTION_ID {
        return match client.run_project_query(&Value::Object(body), limits).await {
            Ok(r) => {
                let mut ok = serde_json::to_value(super::preview(r.result, limit)).unwrap_or_default();
                if let Some(q) = r.quality {
                    ok["quality"] = json!(q);
                }
                json!({ "ok": ok })
            }
            Err(e) => operation_error(e),
        };
    }
    match client.run_query(&connection, &Value::Object(body), &Value::Object(values), limits, &actor).await {
        Ok(result) => json!({ "ok": super::preview(result, limit) }),
        Err(e) => operation_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_answers_filter_and_stay_bounded() {
        use dashboard_core::schema::{Column, Namespace, Schema, Table};
        let table = |name: &str, n: usize| Table {
            name: name.into(),
            kind: "table".into(),
            columns: (0..n).map(|i| Column { name: format!("c{i}"), ty: "integer".into(), description: None }).collect(),
            description: None,
        };
        let s = Schema {
            read_at: "2026-01-01T00:00:00Z".into(),
            truncated: false,
            default_schema: Some("public".into()),
            schemas: vec![
                Namespace { name: "public".into(), tables: (0..400).map(|i| table(&format!("t{i}"), 2)).collect() },
                Namespace { name: "Miot".into(), tables: vec![table("Symptoms", 3)] },
            ],
        };
        let all = schema_view(&s, None, None);
        assert_eq!(all["shownTables"], SCHEMA_TABLES);
        assert_eq!(all["truncated"], true);
        assert_eq!(all["totalTables"], 401);
        let one = schema_view(&s, Some("miot"), Some("SYMP"));
        assert_eq!(one["truncated"], false);
        assert_eq!(one["schemas"][0]["tables"][0]["columns"][2], json!({ "name": "c2", "type": "integer" }));
        let wide = Schema { schemas: vec![Namespace { name: "w".into(), tables: vec![table("a", 2_000), table("b", 2_000)] }], ..s.clone() };
        assert_eq!(schema_view(&wide, None, None)["shownTables"], 1);
    }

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
