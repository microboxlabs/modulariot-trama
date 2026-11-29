//! The local store end to end, against a fake PostgREST on loopback.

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

#[tokio::test(flavor = "multi_thread")]
async fn connections_round_trip_without_leaking_the_secret() {
    let dir = std::env::temp_dir().join(format!("trama-dashboard-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = Dashboard {
        local: Local::for_test(dir.clone(), "k".repeat(44)),
        tests: Default::default(),
    };
    let port = fake_postgrest().await;
    let target = format!("http://127.0.0.1:{port}/rest/v1");
    let client = state.client("local").unwrap();

    let saved = connections::save(&client, &state.tests, SaveInput {
        id: None,
        name: "Flota".into(),
        kind: "POSTGREST".into(),
        description: None,
        is_active: true,
        target: target.clone(),
        credential: CredentialChange::Set { value: json!({ "kind": "BEARER", "token": SECRET }) },
    })
    .unwrap();
    assert_eq!(saved.status, "ok");
    let summary = serde_json::to_value(&saved).unwrap();
    assert_eq!(summary["credential"]["kind"], "BEARER");
    assert!(!contains_secret(&summary), "{summary}");

    let test = connections::test(&client, &state.tests, &saved.datasource.id).await.unwrap();
    assert!(test.success, "{test:?}");
    files_without_secret(&dir);

    let listed = mcp::call(&state, "connection_list", &json!({})).await;
    assert_eq!(listed["ok"]["connections"][0]["status"], "ok", "{listed}");
    assert!(!contains_secret(&listed));

    let refused = mcp::call(&state, "connection_create", &json!({ "name": "x", "type": "POSTGREST", "target": target, "token": SECRET })).await;
    assert_eq!(refused["error"]["code"], "invalid_arguments");

    let pending = mcp::call(&state, "connection_create", &json!({ "name": "Ventas", "type": "POSTGREST", "target": format!("{target}?apikey=abc") })).await;
    assert_eq!(pending["ok"]["connection"]["status"], "missing_credential", "{pending}");
    assert_eq!(pending["ok"]["connection"]["target"], target);
    let pending_id = pending["ok"]["connection"]["id"].as_str().unwrap().to_string();

    let conn = saved.datasource.id.clone();
    let refused = mcp::call(&state, "operation_save", &json!({ "connectionId": conn, "name": "x", "path": "x", "token": SECRET })).await;
    assert_eq!(refused["error"]["code"], "invalid_arguments", "{refused}");
    let op = mcp::call(
        &state,
        "operation_save",
        &json!({ "connectionId": conn, "id": "trips", "name": "Viajes", "path": "rpc/trips", "parameters": [{ "name": "day", "type": "string", "required": true }] }),
    )
    .await;
    assert_eq!(op["ok"]["operation"]["kind"], "HTTP_GET", "{op}");
    let listed_ops = mcp::call(&state, "operation_list", &json!({ "connectionId": conn })).await;
    assert_eq!(listed_ops["ok"]["operations"][0]["id"], "trips", "{listed_ops}");
    let missing = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips" })).await;
    assert_eq!(missing["error"]["code"], "invalid_arguments", "{missing}");
    let run = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "2026-01-01" } })).await;
    assert_eq!(run["ok"]["columns"], json!(["id"]), "{run}");
    assert_eq!(run["ok"]["rowCount"], 2);
    assert_eq!(run["ok"]["truncated"], false);
    let one = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "x" }, "limit": 1 })).await;
    assert_eq!((one["ok"]["rows"].as_array().unwrap().len(), &one["ok"]["truncated"]), (1, &json!(true)));
    let over = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "limit": 501 })).await;
    assert_eq!(over["error"]["code"], "invalid_arguments");
    for answer in [&refused, &op, &listed_ops, &missing, &run, &one] {
        assert!(!contains_secret(answer), "{answer}");
    }

    let wrong = connections::save(&client, &state.tests, SaveInput {
        id: Some(saved.datasource.id.clone()),
        name: "Flota".into(),
        kind: "POSTGREST".into(),
        description: None,
        is_active: true,
        target: target.clone(),
        credential: CredentialChange::Set { value: json!({ "kind": "BEARER", "token": "a-wrong-token-value" }) },
    })
    .unwrap();
    assert_eq!(wrong.credential.as_ref().unwrap().reference, saved.credential.as_ref().unwrap().reference);
    let failed = mcp::call(&state, "connection_test", &json!({ "id": saved.datasource.id })).await;
    assert_eq!(failed["ok"]["success"], false, "{failed}");
    assert_eq!(failed["ok"]["status"], 401);
    let after = connections::list(&client, &state.tests).unwrap();
    assert_eq!(after.iter().find(|c| c.datasource.id == saved.datasource.id).unwrap().status, "test_failed");
    let rejected = mcp::call(&state, "operation_run", &json!({ "connectionId": conn, "operationId": "trips", "parameters": { "day": "x" } })).await;
    assert_eq!((&rejected["error"]["code"], &rejected["error"]["status"]), (&json!("upstream_failed"), &json!(401)), "{rejected}");
    assert!(!contains_secret(&rejected));

    connections::delete(&client, &state.tests, &saved.datasource.id).unwrap();
    connections::delete(&client, &state.tests, &pending_id).unwrap();
    assert!(connections::list(&client, &state.tests).unwrap().is_empty());
    assert!(client.credentials().unwrap().is_empty());

    drop(client);
    drop(state);
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}
