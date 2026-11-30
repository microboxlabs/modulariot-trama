//! The local store end to end, against a fake PostgREST on loopback.

use super::client::Actor;
use super::connections::{self, CredentialChange, SaveInput};
use super::{mcp, Dashboard, Local};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "tok-0123456789-abcdef-SECRETVALUE";

/// Answers 200 with two rows to `Authorization: Bearer SECRET`, 401 otherwise.
async fn fake_postgrest() -> u16 {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_lowercase();
                let ok = head.contains(&format!("authorization: bearer {}", SECRET.to_lowercase()));
                let (status, body) = if ok { ("200 OK", r#"[{"id":1},{"id":2}]"#) } else { ("401 Unauthorized", "{}") };
                let res = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(res.as_bytes()).await;
            });
        }
    });
    port
}

fn files_without_secret(dir: &std::path::Path) {
    for entry in std::fs::read_dir(dir).unwrap().filter_map(Result::ok) {
        let text = String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).into_owned();
        assert!(!text.contains(SECRET) && !text.contains("SECRETVALUE"), "{:?} holds the secret", entry.path());
    }
}

fn contains_secret(v: &Value) -> bool {
    v.to_string().contains(SECRET) || v.to_string().contains("SECRETVALUE")
}

fn input(id: Option<String>, target: &str, credential: CredentialChange) -> SaveInput {
    SaveInput { id, name: "Flota".into(), kind: "POSTGREST".into(), description: None, is_active: true, target: Some(target.into()), settings: None, credential }
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_round_trip_without_leaking_the_secret() {
    let dir = std::env::temp_dir().join(format!("trama-dashboard-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = Dashboard { local: Local::for_test(dir.clone(), "k".repeat(44)), ..Default::default() };
    let port = fake_postgrest().await;
    let target = format!("http://127.0.0.1:{port}/rest/v1");
    let client = state.client("local").unwrap();
    let guard = state.local.guard();
    let me = Actor::person();

    let saved = connections::save(&client, &guard, input(None, &target, CredentialChange::Set { value: json!({ "kind": "BEARER", "token": SECRET }), name: None }), &me).unwrap();
    assert_eq!((saved.status, saved.origin), ("untested", "local"));
    let summary = serde_json::to_value(&saved).unwrap();
    assert_eq!(summary["credential"]["kind"], "BEARER");
    assert_eq!(summary["credential"]["name"], "Credencial de Flota");
    assert!(!contains_secret(&summary), "{summary}");
    let cred_ref = saved.credential.as_ref().unwrap().reference.clone();

    let test = connections::test(&client, &saved.datasource.id, &me).await.unwrap();
    assert!(test.success, "{test:?}");
    assert_eq!(connections::one(&client, &saved.datasource.id).unwrap().status, "active");
    files_without_secret(&dir);

    let listed = mcp::call(&state, "connection_list", &json!({}), "Claude Code").await;
    assert_eq!(listed["ok"]["connections"][0]["status"], "active", "{listed}");
    assert_eq!(listed["ok"]["connections"][0]["credential"]["ref"], cred_ref.as_str());
    let creds = mcp::call(&state, "credential_list", &json!({}), "Claude Code").await;
    assert_eq!(creds["ok"]["credentials"][0]["usedBy"], json!(["Flota"]), "{creds}");
    assert!(creds["ok"]["credentials"][0].get("preview").is_none());
    let types = mcp::call(&state, "connection_types", &json!({}), "Claude Code").await;
    assert_eq!(types["ok"]["types"][1]["id"], "POSTGRESQL");
    assert_eq!(types["ok"]["types"][1]["fields"][3]["choices"], json!(["disable", "allow", "prefer", "require", "verify-ca", "verify-full"]));
    assert_eq!(types["ok"]["types"][2]["fields"][3]["default"], "verify-identity");
    for answer in [&listed, &creds, &types] {
        assert!(!contains_secret(answer));
    }

    let refused = mcp::call(&state, "connection_create", &json!({ "name": "x", "type": "POSTGREST", "target": target, "token": SECRET }), "Claude Code").await;
    assert_eq!(refused["error"]["code"], "invalid_arguments");
    let sqlite = mcp::call(&state, "connection_create", &json!({ "name": "x", "type": "SQLITE", "settings": { "path": "/tmp/x.db" } }), "Claude Code").await;
    assert_eq!(sqlite["error"]["code"], "invalid_arguments");

    let pending = mcp::call(&state, "connection_create", &json!({ "name": "Ventas", "type": "POSTGREST", "target": format!("{target}?apikey=abc") }), "Claude Code").await;
    assert_eq!(pending["ok"]["connection"]["status"], "missing_credential", "{pending}");
    assert_eq!(pending["ok"]["connection"]["target"], target);
    let pending_id = pending["ok"]["connection"]["id"].as_str().unwrap().to_string();
    let shared = mcp::call(&state, "connection_create", &json!({ "name": "Ventas 2", "type": "POSTGREST", "target": target, "credentialRef": cred_ref }), "Claude Code").await;
    assert_eq!(shared["ok"]["connection"]["credential"]["ref"], cred_ref.as_str(), "{shared}");
    let shared_id = shared["ok"]["connection"]["id"].as_str().unwrap().to_string();
    let db = mcp::call(&state, "connection_create", &json!({ "name": "Bodega", "type": "POSTGRESQL", "settings": { "host": "db.example.com", "database": "bodega" } }), "Claude Code").await;
    assert_eq!((&db["ok"]["connection"]["status"], &db["ok"]["connection"]["target"]), (&json!("missing_credential"), &json!("db.example.com:5432/bodega")), "{db}");
    let wrong = mcp::call(&state, "connection_create", &json!({ "name": "Mala", "type": "POSTGRESQL", "credentialRef": cred_ref, "settings": { "host": "db.example.com", "database": "b" } }), "Claude Code").await;
    assert_eq!(wrong["error"]["code"], "invalid_connection", "{wrong}");

    let in_use = connections::delete_credential(&client, &cred_ref).unwrap_err();
    assert!(in_use.message.contains("Flota") && in_use.message.contains("Ventas 2"), "{}", in_use.message);

    let conn = saved.datasource.id.clone();
    let refused = mcp::call(&state, "operation_save", &json!({ "connectionId": conn, "name": "x", "path": "x", "token": SECRET }), "Claude Code").await;
    assert_eq!(refused["error"]["code"], "invalid_arguments", "{refused}");
    let op = mcp::call(
        &state,
        "operation_save",
        &json!({ "connectionId": conn, "id": "trips", "name": "Viajes", "path": "rpc/trips", "parameters": [{ "name": "day", "type": "string", "required": true }] }),
        "Claude Code",
    )
    .await;
    assert_eq!(op["ok"]["operation"]["kind"], "HTTP_GET", "{op}");
    let sql_on_http = mcp::call(&state, "operation_save", &json!({ "connectionId": conn, "name": "q", "kind": "SQL", "statement": "select 1" }), "Claude Code").await;
    assert_eq!(sql_on_http["error"]["code"], "not_supported", "{sql_on_http}");
    let listed_ops = mcp::call(&state, "operation_list", &json!({ "connectionId": conn }), "Claude Code").await;
    assert_eq!(listed_ops["ok"]["operations"][0]["id"], "trips", "{listed_ops}");
    let missing = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips" }), "Claude Code").await;
    assert_eq!(missing["error"]["code"], "invalid_arguments", "{missing}");
    let run = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "2026-01-01" }, "boardId": "b_1" }), "Claude Code").await;
    assert_eq!(run["ok"]["columns"], json!(["id"]), "{run}");
    assert_eq!(run["ok"]["rowCount"], 2);
    assert_eq!(run["ok"]["truncated"], false);
    let used = connections::one(&client, &conn).unwrap();
    assert_eq!((used.health.last_used_by.as_deref(), used.health.last_used_board.as_deref()), (Some("Claude Code"), Some("b_1")));
    let one = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "x" }, "limit": 1 }), "Claude Code").await;
    assert_eq!((one["ok"]["rows"].as_array().unwrap().len(), &one["ok"]["truncated"]), (1, &json!(true)));
    let over = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "limit": 501 }), "Claude Code").await;
    assert_eq!(over["error"]["code"], "invalid_arguments");
    let adhoc = mcp::call(
        &state,
        "query_run",
        &json!({ "connectionId": conn, "path": "rpc/trips", "parameters": [{ "name": "day", "type": "string", "required": true, "value": "2026-01-01" }], "limit": 1 }),
        "Claude Code",
    )
    .await;
    assert_eq!((&adhoc["ok"]["columns"], &adhoc["ok"]["rowCount"]), (&json!(["id"]), &json!(2)), "{adhoc}");
    let adhoc_sql = mcp::call(&state, "query_run", &json!({ "connectionId": conn, "kind": "SQL", "statement": "select 1" }), "Claude Code").await;
    assert_eq!(adhoc_sql["error"]["code"], "not_supported", "{adhoc_sql}");
    let adhoc_extra = mcp::call(&state, "query_run", &json!({ "connectionId": conn, "path": "a", "token": SECRET }), "Claude Code").await;
    assert_eq!(adhoc_extra["error"]["code"], "invalid_arguments", "{adhoc_extra}");
    let adhoc_missing = mcp::call(&state, "query_run", &json!({ "connectionId": conn, "path": "rpc/trips", "parameters": [{ "name": "day", "type": "string", "required": true }] }), "Claude Code").await;
    assert_eq!(adhoc_missing["error"]["code"], "invalid_arguments", "{adhoc_missing}");
    for answer in [&refused, &op, &listed_ops, &missing, &run, &one, &adhoc, &adhoc_sql, &adhoc_extra] {
        assert!(!contains_secret(answer), "{answer}");
    }

    connections::save_credential(&client, Some(&cred_ref), &json!({ "kind": "BEARER", "token": "a-wrong-token-value" }), &me).unwrap();
    let failed = mcp::call(&state, "connection_test", &json!({ "id": saved.datasource.id }), "Claude Code").await;
    assert_eq!((&failed["ok"]["success"], &failed["ok"]["status"], &failed["ok"]["stage"]), (&json!(false), &json!(401), &json!("auth")), "{failed}");
    assert_eq!(connections::one(&client, &saved.datasource.id).unwrap().status, "failing");
    assert_eq!(connections::credentials(&client).unwrap()[0].status, "failing");
    let rejected = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "x" } }), "Claude Code").await;
    assert_eq!((&rejected["error"]["code"], &rejected["error"]["status"]), (&json!("upstream_failed"), &json!(401)), "{rejected}");
    assert!(!contains_secret(&rejected));
    let activity = serde_json::to_value(client.activity(dashboard_core::Subject::Connection, &conn).unwrap()).unwrap();
    assert!(!contains_secret(&activity) && activity.as_array().unwrap().len() >= 5, "{activity}");

    let inside = SaveInput {
        id: None,
        name: "Propia".into(),
        kind: "SQLITE".into(),
        description: None,
        is_active: true,
        target: None,
        settings: Some(json!({ "path": dir.join("connections.db").to_str().unwrap() }).as_object().unwrap().clone()),
        credential: CredentialChange::None,
    };
    assert!(connections::save(&client, &guard, inside, &me).unwrap_err().message.contains("datos de Trama"));

    for id in [&saved.datasource.id, &pending_id, &shared_id, db["ok"]["connection"]["id"].as_str().unwrap()] {
        connections::delete(&client, id).unwrap();
    }
    assert!(connections::list(&client).unwrap().is_empty());
    connections::delete_credential(&client, &cred_ref).unwrap();
    assert!(client.credentials().unwrap().is_empty());

    drop(client);
    drop(state);
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_mapbox_token_reaches_the_app_only() {
    const TOKEN: &str = "pk.public-0123456789-MAPTOKEN";
    let dir = std::env::temp_dir().join(format!("trama-mapbox-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = Dashboard { local: Local::for_test(dir.clone(), "k".repeat(44)), ..Default::default() };
    let client = state.client("local").unwrap();
    let guard = state.local.guard();
    let me = Actor::person();
    let mapbox = |value: &str| SaveInput {
        id: None,
        name: "Mapas".into(),
        kind: "MAPBOX".into(),
        description: None,
        is_active: true,
        target: None,
        settings: None,
        credential: CredentialChange::Set { value: json!({ "kind": "API_KEY_QUERY", "param": "access_token", "value": value }), name: None },
    };

    let refused = connections::save(&client, &guard, mapbox("sk.secret-0123456789"), &me).unwrap_err();
    assert!(refused.message.contains("sk."), "{}", refused.message);
    assert!(client.credentials().unwrap().is_empty(), "the refused credential is removed");
    assert_eq!(client.mapbox_token().unwrap(), None);

    connections::save(&client, &guard, mapbox(TOKEN), &me).unwrap();
    assert_eq!(client.mapbox_token().unwrap().as_deref(), Some(TOKEN));
    let listed = mcp::call(&state, "connection_list", &json!({}), "Claude Code").await;
    assert_eq!(listed["ok"]["connections"][0]["type"], "MAPBOX", "{listed}");
    let creds = mcp::call(&state, "credential_list", &json!({}), "Claude Code").await;
    for answer in [&listed, &creds] {
        assert!(!answer.to_string().contains("MAPTOKEN"), "{answer}");
    }
    for entry in std::fs::read_dir(&dir).unwrap().filter_map(Result::ok) {
        assert!(!String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).contains("MAPTOKEN"), "{:?}", entry.path());
    }

    let page = |u: &str| super::app_page(&tauri::Url::parse(u).unwrap());
    assert!(page("tauri://localhost/") && page("http://localhost:1420/") && page("http://tauri.localhost/"));
    assert!(!page("https://example.com/") && !page("http://localhost.example.com/"));

    drop(client);
    drop(state);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_modulariot_connection_follows_the_session_and_never_shows_the_token() {
    let dir = std::env::temp_dir().join(format!("trama-platform-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = Dashboard { local: Local::for_test(dir.clone(), "k".repeat(44)), ..Default::default() };
    let types = mcp::call(&state, "connection_types", &json!({}), "Claude Code").await;
    assert!(!types.to_string().contains("MODULARIOT"), "no platform, no type");
    let listed = mcp::call(&state, "connection_list", &json!({}), "Claude Code").await;
    assert!(!listed.to_string().contains("modulariot"));

    let port = fake_postgrest().await;
    let base = format!("http://127.0.0.1:{port}");
    let session = |token: Option<&str>, org: &str| super::platform::SessionInput {
        api_base: Some(base.clone()),
        token: token.map(Into::into),
        organization: Some(org.into()),
        organization_name: Some("Flota Norte".into()),
        expired: false,
    };
    state.platform.set(session(Some(SECRET), "norte")).unwrap();
    assert!(mcp::call(&state, "connection_types", &json!({}), "Claude Code").await.to_string().contains("MODULARIOT"));
    let listed = mcp::call(&state, "connection_list", &json!({}), "Claude Code").await;
    let conn = listed["ok"]["connections"].as_array().unwrap().iter().find(|c| c["id"] == "modulariot").unwrap().clone();
    assert_eq!((conn["session"].as_str(), conn["organization"]["name"].as_str(), conn["type"].as_str()), (Some("signed_in"), Some("Flota Norte"), Some("MODULARIOT")));
    assert!(!contains_secret(&listed));

    let run = mcp::call(&state, "query_run", &json!({ "connectionId": "modulariot", "path": "control-tower/map/positions" }), "Claude Code").await;
    assert_eq!(run["ok"]["rowCount"], 2, "{run}");
    assert!(!contains_secret(&run));
    let ops = mcp::call(&state, "operation_save", &json!({ "connectionId": "modulariot", "name": "x", "path": "a" }), "Claude Code").await;
    assert_eq!(ops["error"]["code"], "not_supported");
    let escape = mcp::call(&state, "query_run", &json!({ "connectionId": "modulariot", "path": "../../iam/token" }), "Claude Code").await;
    assert_eq!(escape["error"]["code"], "invalid_arguments");

    let client = state.client("local").unwrap();
    let body = json!({ "kind": "HTTP_GET", "path": "control-tower/map/positions", "parameters": [] });
    let me = Actor::person();
    let moved = client.run_platform_query(&body, &Value::Null, dashboard_core::RunLimits::default(), &me, Some(Some("sur"))).await.unwrap_err();
    assert_eq!(moved.kind, dashboard_core::ErrorKind::Credential, "a run for another organisation does not start");

    state.platform.set(session(Some("old-token"), "norte")).unwrap();
    let expired = mcp::call(&state, "query_run", &json!({ "connectionId": "modulariot", "path": "control-tower/map/positions" }), "Claude Code").await;
    assert_eq!((expired["error"]["code"].as_str(), expired["error"]["status"].as_u64()), (Some("credential_unusable"), Some(401)));
    let after = connections::list(&client).unwrap().into_iter().find(|c| c.datasource.id == "modulariot").unwrap();
    assert_eq!((after.status, after.session.unwrap().state), ("missing_credential", super::platform::SessionState::Expired));
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}
