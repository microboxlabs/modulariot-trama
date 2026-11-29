//! Against a fake PostgREST on loopback.

use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, State, Store, Subject};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const SECRET: &str = "tok-0123456789-abcdef-SECRETVALUE";
const T: &str = "local";
const CLIENT_SECRET: &str = "client-secret-0123456789-CSECRET";

fn me() -> Actor {
    Actor::person()
}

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
                let basic = base64_basic("app", CLIENT_SECRET);
                let res = if path == "/token" {
                    if head.contains(&format!("authorization: Basic {basic}")) || head.contains(&format!("Authorization: Basic {basic}")) {
                        reply("200 OK", "", &format!(r#"{{"access_token":"{SECRET}","token_type":"bearer","expires_in":3600}}"#))
                    } else {
                        reply("401 Unauthorized", "", r#"{"error":"invalid_client","error_description":"bad client"}"#)
                    }
                } else if path == "/rest/v1/rpc/custom" {
                    if head.to_lowercase().contains(&format!("x-tenant-key: {}", SECRET.to_lowercase())) {
                        reply("200 OK", "", r#"[{"ok":true}]"#)
                    } else {
                        reply("403 Forbidden", "", "{}")
                    }
                } else if !authorized {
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

fn base64_basic(user: &str, password: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"))
}

fn temp_dir() -> PathBuf {
    temp_dir_named("main")
}

fn temp_dir_named(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dashboard-core-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn files_without_secret(dir: &Path) -> usize {
    let mut n = 0;
    for entry in std::fs::read_dir(dir).unwrap().filter_map(Result::ok) {
        let bytes = std::fs::read(entry.path()).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains(SECRET) && !text.contains("SECRETVALUE") && !text.contains("CSECRET"), "{:?} holds the secret", entry.path());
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

    let summary = store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET }), &me()).unwrap();
    assert!(!serde_json::to_string(&summary).unwrap().contains("SECRETVALUE"));
    let ds = store
        .create_datasource(T, &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": target, "credentialRef": "fleet" }), &me())
        .unwrap();

    let test = store.test_datasource(T, &ds.id, &me()).await.unwrap();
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
    let rows = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "a&b=c" }), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(rows.rows.len(), 2);
    assert_eq!(rows.rows[1]["plate"], "CD-34");
    assert!(seen.lock().unwrap().iter().any(|t| t == "/rest/v1/rpc/trips?q=a%26b%3Dc&p_client=c-1"), "{:?}", seen.lock().unwrap());

    let missing = store.run_operation(T, &ds.id, &trips.id, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(missing.kind, ErrorKind::Invalid);
    let unknown = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "x", "token": SECRET }), RunLimits::default(), &me()).await.unwrap_err();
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
        let e = store.run_operation(T, &ds.id, name, &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(e.kind, kind, "{name}: {e:?}");
        errors.push(e);
    }
    assert_eq!(errors[2].status, Some(302));

    store.put_operation(T, &ds.id, "slow", &op("slow")).unwrap();
    let started = std::time::Instant::now();
    let quick = RunLimits { timeout: Duration::from_millis(300), ..Default::default() };
    let e = store.run_operation(T, &ds.id, "slow", &Value::Null, quick, &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit);
    assert!(started.elapsed() < Duration::from_secs(2));
    errors.push(e);

    let moved = store
        .create_datasource(T, &json!({ "name": "Movida", "type": "POSTGREST", "isActive": true, "target": format!("{target}/moved"), "credentialRef": "fleet" }), &me())
        .unwrap();
    let redirect = store.test_datasource(T, &moved.id, &me()).await.unwrap();
    assert!(!redirect.success);
    assert_eq!(redirect.status, Some(302));

    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": "a-wrong-token-value" }), &me()).unwrap();
    let refused = store.test_datasource(T, &ds.id, &me()).await.unwrap();
    assert_eq!((refused.success, refused.status), (false, Some(401)));
    let e = store.run_operation(T, &ds.id, &trips.id, &json!({ "q": "x" }), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!((e.kind, e.status), (ErrorKind::Upstream, Some(401)));
    errors.push(e);

    let unresolved = store
        .create_datasource(T, &json!({ "name": "Sin", "type": "POSTGREST", "isActive": true, "target": target, "credentialRef": "gone" }), &me())
        .unwrap();
    let t = store.test_datasource(T, &unresolved.id, &me()).await.unwrap();
    assert!(!t.success && t.status.is_none(), "{t:?}");

    for e in &errors {
        let shown = format!("{e} {e:?}");
        assert!(!shown.contains("SECRETVALUE") && !shown.contains("bad token"), "{shown}");
    }

    let health = store.health(T, Subject::Connection, &ds.id).unwrap();
    assert_eq!(health.state, State::Failing);
    assert_eq!(health.last_error.as_ref().unwrap().stage, Stage::Auth);
    assert_eq!(health.last_used_by.as_deref(), Some("usuario"));
    let cred = store.health(T, Subject::Credential, "fleet").unwrap();
    assert_eq!(cred.state, State::Failing);
    let log = serde_json::to_string(&store.activity(T, Subject::Connection, &ds.id).unwrap()).unwrap();
    assert!(!log.contains("SECRETVALUE") && log.contains("\"run\""), "{log}");

    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET }), &me()).unwrap();
    assert!(files_without_secret(&dir) >= 2, "expected the database and its WAL");
    drop(store);
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn bigquery_is_stored_but_not_run_or_tested() {
    let store = Store::open_in_memory(&"k".repeat(44)).unwrap();
    store.put_credential(T, "sa", &json!({ "kind": "SERVICE_ACCOUNT", "projectId": "p1", "clientEmail": "a@p1.example.com", "privateKey": SECRET }), &me()).unwrap();
    let ds = store.create_datasource(T, &json!({ "name": "Ventas", "type": "BIGQUERY", "isActive": true, "target": "p1.sales", "credentialRef": "sa" }), &me()).unwrap();
    let t = store.test_datasource(T, &ds.id, &me()).await.unwrap();
    assert!(!t.testable && !t.success);
    let e = store.run_operation(T, &ds.id, "x", &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Unsupported);
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrency_is_capped() {
    let store = Arc::new(Store::open_in_memory(&"k".repeat(44)).unwrap());
    let (port, _) = fake_postgrest().await;
    store.put_credential(T, "fleet", &json!({ "kind": "BEARER", "token": SECRET }), &me()).unwrap();
    let ds = store
        .create_datasource(T, &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": format!("http://127.0.0.1:{port}/rest/v1"), "credentialRef": "fleet" }), &me())
        .unwrap();
    store.put_operation(T, &ds.id, "slow", &op("slow")).unwrap();
    let limits = RunLimits { timeout: Duration::from_secs(1), ..Default::default() };
    let runs: Vec<_> = (0..9)
        .map(|_| {
            let (store, id) = (store.clone(), ds.id.clone());
            tokio::spawn(async move { store.run_operation(T, &id, "slow", &Value::Null, limits, &me()).await.unwrap_err().kind })
        })
        .collect();
    let mut kinds = Vec::new();
    for r in runs {
        kinds.push(r.await.unwrap());
    }
    assert_eq!(kinds.iter().filter(|k| **k == ErrorKind::Busy).count(), 1, "{kinds:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn oauth_client_credentials_and_custom_headers() {
    let dir = temp_dir_named("oauth");
    let mut store = Store::open(&dir.join("connections.db"), &"k".repeat(44)).unwrap();
    store.set_test_timeout(Duration::from_secs(2));
    let (port, seen) = fake_postgrest().await;
    let base = format!("http://127.0.0.1:{port}");
    let oauth = |secret: &str| json!({ "name": "App", "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": format!("{base}/token"), "clientId": "app", "clientSecret": secret, "scope": "read" });
    store.put_credential(T, "app", &oauth(CLIENT_SECRET), &me()).unwrap();
    let ok = store.test_credential(T, "app", &me()).await.unwrap();
    assert!(ok.success, "{ok:?}");
    let ds = store
        .create_datasource(T, &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": format!("{base}/rest/v1"), "credentialRef": "app" }), &me())
        .unwrap();
    store.put_operation(T, &ds.id, "trips", &op("trips")).unwrap();
    let agent = Actor::agent("Claude Code", Some("tablero-1".into()));
    for _ in 0..2 {
        let rows = store.run_operation(T, &ds.id, "trips", &Value::Null, RunLimits::default(), &agent).await.unwrap();
        assert_eq!(rows.rows.len(), 2);
    }
    let tokens = seen.lock().unwrap().iter().filter(|t| t.starts_with("/token")).count();
    assert_eq!(tokens, 2, "one for the credential test and one cached for both runs");
    let h = store.health(T, Subject::Connection, &ds.id).unwrap();
    assert_eq!((h.state, h.use_count, h.last_used_by.as_deref(), h.last_used_board.as_deref()), (State::Active, 2, Some("Claude Code"), Some("tablero-1")));

    store.put_credential(T, "app", &oauth("wrong-client-secret-value"), &me()).unwrap();
    let refused = store.test_credential(T, "app", &me()).await.unwrap();
    assert_eq!((refused.success, refused.stage, refused.code.as_deref()), (false, Some(Stage::Auth), Some("invalid_client")), "{refused:?}");
    let e = store.run_operation(T, &ds.id, "trips", &Value::Null, RunLimits::default(), &agent).await.unwrap_err();
    assert_eq!(e.stage, Some(Stage::Auth));

    store.put_credential(T, "key", &json!({ "kind": "CUSTOM_HEADER", "header": "X-Tenant-Key", "value": SECRET }), &me()).unwrap();
    let custom = store
        .create_datasource(T, &json!({ "name": "Propia", "type": "POSTGREST", "isActive": true, "target": format!("{base}/rest/v1"), "credentialRef": "key" }), &me())
        .unwrap();
    store.put_operation(T, &custom.id, "custom", &op("custom")).unwrap();
    let rows = store.run_operation(T, &custom.id, "custom", &Value::Null, RunLimits::default(), &me()).await.unwrap();
    assert_eq!(rows.rows[0]["ok"], true);
    store.put_credential(T, "apikey", &json!({ "kind": "API_KEY_HEADER", "header": "X-Tenant-Key", "value": SECRET }), &me()).unwrap();
    let strict = store
        .create_datasource(T, &json!({ "name": "Clave", "type": "POSTGREST", "isActive": true, "target": format!("{base}/rest/v1"), "credentialRef": "apikey" }), &me())
        .unwrap();
    store.put_operation(T, &strict.id, "custom", &op("custom")).unwrap();
    let e = store.run_operation(T, &strict.id, "custom", &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Credential);

    let everything = format!(
        "{:?}{:?}{}",
        store.list_credentials(T).unwrap(),
        store.health_all(T, Subject::Connection).unwrap(),
        serde_json::to_string(&store.activity(T, Subject::Credential, "app").unwrap()).unwrap()
    );
    assert!(!everything.contains("SECRETVALUE") && !everything.contains("CSECRET"), "{everything}");
    drop(store);
    files_without_secret(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}
