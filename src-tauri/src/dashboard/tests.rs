//! End to end against the built sidecar (`node sidecar/build.mjs`) and a fake
//! PostgREST on loopback. Skipped when the sidecar has not been built.

use super::connections::{self, CredentialChange, SaveInput};
use super::sidecar::Sidecar;
use super::{mcp, Dashboard};
use serde_json::{json, Value};
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "tok-0123456789-abcdef-SECRETVALUE";

fn built_sidecar() -> Option<PathBuf> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
    std::fs::read_dir(dir).ok()?.filter_map(Result::ok).map(|e| e.path()).find(|p| {
        p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("miot-dashboard-server-"))
    })
}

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
async fn connections_round_trip_through_the_sidecar_without_leaking_the_secret() {
    let Some(bin) = built_sidecar() else {
        eprintln!("skipped: run node sidecar/build.mjs first");
        return;
    };
    std::env::set_var("TRAMA_DASHBOARD_SERVER_BIN", &bin);
    let dir = std::env::temp_dir().join(format!("trama-dashboard-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let state = Dashboard {
        local: Sidecar::for_test(dir.clone(), "k".repeat(44)),
        tests: Default::default(),
    };
    let port = fake_postgrest().await;
    let target = format!("http://127.0.0.1:{port}/rest/v1");
    let client = state.client("local").await.unwrap();

    let saved = connections::save(&client, &state.tests, SaveInput {
        id: None,
        name: "Flota".into(),
        kind: "POSTGREST".into(),
        description: None,
        is_active: true,
        target: target.clone(),
        credential: CredentialChange::Set { value: json!({ "kind": "BEARER", "token": SECRET }) },
    })
    .await
    .unwrap();
    assert_eq!(saved.status, "ok");
    let summary = serde_json::to_value(&saved).unwrap();
    assert_eq!(summary["credential"]["kind"], "BEARER");
    assert!(!contains_secret(&summary), "{summary}");

    let test = connections::test(&client, &state.tests, &saved.datasource.id).await.unwrap();
    assert_eq!(test["success"], true, "{test}");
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

    let wrong = connections::save(&client, &state.tests, SaveInput {
        id: Some(saved.datasource.id.clone()),
        name: "Flota".into(),
        kind: "POSTGREST".into(),
        description: None,
        is_active: true,
        target: target.clone(),
        credential: CredentialChange::Set { value: json!({ "kind": "BEARER", "token": "a-wrong-token-value" }) },
    })
    .await
    .unwrap();
    assert_eq!(wrong.credential.as_ref().unwrap().reference, saved.credential.as_ref().unwrap().reference);
    let failed = mcp::call(&state, "connection_test", &json!({ "id": saved.datasource.id })).await;
    assert_eq!(failed["ok"]["success"], false, "{failed}");
    assert_eq!(failed["ok"]["status"], 401);
    let after = connections::list(&client, &state.tests).await.unwrap();
    assert_eq!(after.iter().find(|c| c.datasource.id == saved.datasource.id).unwrap().status, "test_failed");

    connections::delete(&client, &state.tests, &saved.datasource.id).await.unwrap();
    connections::delete(&client, &state.tests, &pending_id).await.unwrap();
    assert!(connections::list(&client, &state.tests).await.unwrap().is_empty());
    assert!(client.credentials().await.unwrap().is_empty());

    state.local.stop();
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}
