//! Against a fake PostgREST on loopback.

use dashboard_core::{ErrorKind, RunLimits, Store};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "tok-0123456789-abcdef-SECRETVALUE";
const T: &str = "local";

type Seen = Arc<Mutex<Vec<String>>>;

fn reply(status: &str, extra: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n{extra}\r\n{body}", body.len())
}

async fn fake_postgrest() -> (u16, Seen) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Seen = Default::default();
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                log.lock().unwrap().push(target.clone());
                let path = target.split('?').next().unwrap().to_string();
                let authorized = head.to_lowercase().contains(&format!("authorization: bearer {}", SECRET.to_lowercase()));
                let res = if !authorized {
                    reply("401 Unauthorized", "", r#"{"message":"bad token"}"#)
                } else {
                    match path.as_str() {
                        "/rest/v1" | "/rest/v1/" => reply("200 OK", "", "[]"),
                        "/rest/v1/rpc/trips" => reply("200 OK", "", r#"[{"id":1,"plate":"AB-12"},{"id":2,"plate":"CD-34","tags":["a","b"]}]"#),
                        "/rest/v1/moved" | "/rest/v1/rpc/moved" => {
                            reply("302 Found", &format!("location: http://127.0.0.1:{port}/rest/v1/rpc/trips\r\n"), "[]")
                        }
                        "/rest/v1/rpc/many" => {
                            let rows: Vec<Value> = (0..5_001).map(|i| json!({ "i": i })).collect();
                            reply("200 OK", "", &Value::from(rows).to_string())
                        }
                        "/rest/v1/rpc/big" => reply("200 OK", "", &Value::from(vec![json!({ "t": "x".repeat(2000) }); 1100]).to_string()),
                        "/rest/v1/rpc/nested" => reply("200 OK", "", r#"[{"a":{"b":1}}]"#),
                        "/rest/v1/rpc/partial" => reply("200 OK", "content-range: 0-1/10\r\n", r#"[{"i":1},{"i":2}]"#),
                        "/rest/v1/rpc/echo" => reply("200 OK", "", &format!(r#"[{{"body":"{SECRET} echoed"}}, {{"x":{{}}}}]"#)),
                        "/rest/v1/rpc/slow" => {
                            tokio::time::sleep(Duration::from_secs(3)).await;
                            reply("200 OK", "", "[]")
                        }
                        _ => reply("404 Not Found", "", "{}"),
                    }
                };
                let _ = stream.write_all(res.as_bytes()).await;
            });
        }
    });
    (port, seen)
}

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dashboard-core-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn files_without_secret(dir: &Path) -> usize {
    let mut n = 0;
    for entry in std::fs::read_dir(dir).unwrap().filter_map(Result::ok) {
        let bytes = std::fs::read(entry.path()).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains(SECRET) && !text.contains("SECRETVALUE"), "{:?} holds the secret", entry.path());
        n += 1;
    }
    n
}

fn op(path: &str) -> Value {
    json!({ "name": path, "kind": "HTTP_GET", "path": format!("rpc/{path}") })
}

#[tokio::test(flavor = "multi_thread")]
async fn credential_connection_and_operation_against_a_fake_postgrest() {
    let dir = temp_dir();
    let db = dir.join("connections.db");
    let mut store = Store::open(&db, &"k".repeat(44)).unwrap();
    store.set_test_timeout(Duration::from_secs(2));
    let (port, seen) = fake_postgrest().await;
    let target = format!("http://127.0.0.1:{port}/rest/v1");

    let summary = store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET })).unwrap();
    assert!(!serde_json::to_string(&summary).unwrap().contains("SECRETVALUE"));
    let ds = store
        .create_datasource(T, &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": target, "credentialRef": "fleet" }))
        .unwrap();

    let test = store.test_datasource(T, &ds.id).await.unwrap();
    assert!(test.success, "{test:?}");
    assert_eq!(test.status, Some(200));

    let trips = store
        .put_operation(
            T,
            &ds.id,
            "trips",
            &json!({
                "name": "Viajes", "kind": "HTTP_GET", "path": "rpc/trips",
                "parameters": [
                    { "name": "q", "type": "string", "required": true },
                    { "name": "p_client", "type": "string", "const": "c-1" }
                ]
            }),
        )
        .unwrap();
    let rows = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "a&b=c" }), RunLimits::default()).await.unwrap();
    assert_eq!(rows.rows.len(), 2);
    assert_eq!(rows.rows[1]["plate"], "CD-34");
    assert!(seen.lock().unwrap().iter().any(|t| t == "/rest/v1/rpc/trips?q=a%26b%3Dc&p_client=c-1"), "{:?}", seen.lock().unwrap());

    let missing = store.run_operation(T, &ds.id, &trips.id, &json!({}), RunLimits::default()).await.unwrap_err();
    assert_eq!(missing.kind, ErrorKind::Invalid);
    let unknown = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "x", "token": SECRET }), RunLimits::default()).await.unwrap_err();
    assert!(!unknown.message.contains("SECRETVALUE"));

    let mut errors = vec![missing, unknown];
    for (name, kind) in [
        ("moved", ErrorKind::Upstream),
        ("many", ErrorKind::Limit),
        ("big", ErrorKind::Limit),
        ("nested", ErrorKind::Upstream),
        ("partial", ErrorKind::Limit),
        ("echo", ErrorKind::Upstream),
    ] {
        store.put_operation(T, &ds.id, name, &op(name)).unwrap();
        let e = store.run_operation(T, &ds.id, name, &Value::Null, RunLimits::default()).await.unwrap_err();
        assert_eq!(e.kind, kind, "{name}: {e:?}");
        errors.push(e);
    }
    assert_eq!(errors[2].status, Some(302));

    store.put_operation(T, &ds.id, "slow", &op("slow")).unwrap();
    let started = std::time::Instant::now();
    let quick = RunLimits { timeout: Duration::from_millis(300), ..Default::default() };
    let e = store.run_operation(T, &ds.id, "slow", &Value::Null, quick).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit);
    assert!(started.elapsed() < Duration::from_secs(2));
    errors.push(e);

    let moved = store
        .create_datasource(T, &json!({ "name": "Movida", "type": "POSTGREST", "isActive": true, "target": format!("{target}/moved"), "credentialRef": "fleet" }))
        .unwrap();
    let redirect = store.test_datasource(T, &moved.id).await.unwrap();
    assert!(!redirect.success);
    assert_eq!(redirect.status, Some(302));

    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": "a-wrong-token-value" })).unwrap();
    let refused = store.test_datasource(T, &ds.id).await.unwrap();
    assert_eq!((refused.success, refused.status), (false, Some(401)));
    let e = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "x" }), RunLimits::default()).await.unwrap_err();
    assert_eq!((e.kind, e.status), (ErrorKind::Upstream, Some(401)));
    errors.push(e);

    let unresolved = store
        .create_datasource(T, &json!({ "name": "Sin", "type": "POSTGREST", "isActive": true, "target": target, "credentialRef": "gone" }))
        .unwrap();
    let t = store.test_datasource(T, &unresolved.id).await.unwrap();
    assert!(!t.success && t.status.is_none(), "{t:?}");

    for e in &errors {
        let shown = format!("{e} {e:?}");
        assert!(!shown.contains("SECRETVALUE") && !shown.contains("bad token"), "{shown}");
    }

    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET })).unwrap();
    assert!(files_without_secret(&dir) >= 2, "expected the database and its WAL");
    drop(store);
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn bigquery_is_stored_but_not_run_or_tested() {
    let store = Store::open_in_memory(&"k".repeat(44)).unwrap();
    store.put_credential(T, "sa", &json!({ "kind": "SERVICE_ACCOUNT", "projectId": "p1", "clientEmail": "a@p1.example.com", "privateKey": SECRET })).unwrap();
    let ds = store.create_datasource(T, &json!({ "name": "Ventas", "type": "BIGQUERY", "isActive": true, "target": "p1.sales", "credentialRef": "sa" })).unwrap();
    let t = store.test_datasource(T, &ds.id).await.unwrap();
    assert!(!t.testable && !t.success);
    let e = store.run_operation(T, &ds.id, "x", &Value::Null, RunLimits::default()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Unsupported);
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrency_is_capped() {
    let store = Arc::new(Store::open_in_memory(&"k".repeat(44)).unwrap());
    let (port, _) = fake_postgrest().await;
    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET })).unwrap();
    let ds = store
        .create_datasource(T, &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": format!("http://127.0.0.1:{port}/rest/v1"), "credentialRef": "fleet" }))
        .unwrap();
    store.put_operation(T, &ds.id, "slow", &op("slow")).unwrap();
    let limits = RunLimits { timeout: Duration::from_secs(1), ..Default::default() };
    let runs: Vec<_> = (0..9)
        .map(|_| {
            let (store, id) = (store.clone(), ds.id.clone());
            tokio::spawn(async move { store.run_operation(T, &id, "slow", &Value::Null, limits).await.unwrap_err().kind })
        })
        .collect();
    let mut kinds = Vec::new();
    for r in runs {
        kinds.push(r.await.unwrap());
    }
    assert_eq!(kinds.iter().filter(|k| **k == ErrorKind::Busy).count(), 1, "{kinds:?}");
}
