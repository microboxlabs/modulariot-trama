//! The ModularIoT connection against a fake organisation API on loopback.

use dashboard_core::platform::{Session, CONNECTION_ID};
use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, Store, Subject};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const TOKEN: &str = "session-token-0123456789-SECRET";

type Seen = Arc<Mutex<Vec<String>>>;

fn reply(status: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())
}

async fn fake_platform() -> (u16, Seen) {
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
                let authorized = head.to_lowercase().contains(&format!("authorization: bearer {}", TOKEN.to_lowercase()));
                let res = match (authorized, target.as_str()) {
                    (false, _) => reply("401 Unauthorized", "{}"),
                    (true, "/api/v1/orgs/norte/control-tower/map/positions") => reply(
                        "200 OK",
                        r#"[{"asset_id":"AB12","latitude":-33.4,"longitude":-70.6,"speed":40,"sensors":{"engine_status":true,"acceleration":{"x_axis":0}},"signal":{"state":"online"},"symptoms":[]}]"#,
                    ),
                    (true, "/api/v1/orgs/norte/control-tower/map/assets/AB%2012/signal") => reply("200 OK", r#"{"state":"offline","offline_since":"2026-01-01T00:00:00Z"}"#),
                    (true, "/api/v1/orgs/sur/control-tower/map/positions") => reply("403 Forbidden", r#"{"error":"Forbidden"}"#),
                    (true, t) if t.starts_with("/api/v1/orgs/sur/places/items") => reply("403 Forbidden", r#"{"error":"Forbidden"}"#),
                    (true, t) if t.starts_with("/api/v1/orgs/norte/places/items?") => {
                        let arg = |k: &str| t.split(['?', '&']).find_map(|p| p.strip_prefix(&format!("{k}=")).and_then(|v| v.parse::<usize>().ok()));
                        let (page, size, total) = (arg("page").unwrap_or(0), arg("size").unwrap_or(500), arg("total").unwrap_or(5));
                        let items: Vec<String> = (page * size..((page + 1) * size).min(total))
                            .map(|i| format!(r#"{{"id":"p{i}","kind":"geofence","name":"Lugar {i}","geojson":{{"type":"Feature","properties":{{}},"geometry":{{"type":"Point","coordinates":[-70.1,-33.2]}}}}}}"#))
                            .collect();
                        reply("200 OK", &format!("[{}]", items.join(",")))
                    }
                    _ => reply("404 Not Found", r#"{"error":"nope"}"#),
                };
                let _ = stream.write_all(res.as_bytes()).await;
            });
        }
    });
    (port, seen)
}

fn store() -> Store {
    Store::open_in_memory(&"k".repeat(32)).unwrap()
}

fn query(path: &str, params: Value) -> Value {
    json!({ "kind": "HTTP_GET", "path": path, "parameters": params })
}

#[tokio::test]
async fn runs_under_the_active_organisation_with_the_session_token() {
    let (port, seen) = fake_platform().await;
    let base = format!("http://127.0.0.1:{port}");
    let store = store();
    let me = Actor::person();
    let norte = Session::new(&base, TOKEN, "norte").unwrap();
    let positions = query("control-tower/map/positions", json!([]));
    let rows = store.run_platform_query("local", Some(&norte), "t", &positions, &Value::Null, RunLimits::default(), &me).await.unwrap().rows;
    assert_eq!(rows[0]["sensors.engine_status"], json!(true));
    assert_eq!(rows[0]["signal.state"], json!("online"));
    assert_eq!(rows[0]["sensors.acceleration"], json!("{\"x_axis\":0}"));

    let signal = query("control-tower/map/assets/{unidad}/signal", json!([{ "name": "unidad", "type": "string", "required": true }]));
    let one = store.run_platform_query("local", Some(&norte), "t", &signal, &json!({ "unidad": "AB 12" }), RunLimits::default(), &me).await.unwrap().rows;
    assert_eq!(one[0]["state"], json!("offline"));

    let sur = Session::new(&base, TOKEN, "sur").unwrap();
    let e = store.run_platform_query("local", Some(&sur), "t", &positions, &Value::Null, RunLimits::default(), &me).await.unwrap_err();
    assert_eq!((e.kind, e.status), (ErrorKind::Upstream, Some(403)));
    assert!(e.message.contains("permiso"));

    let missing = query("control-tower/map/nada", json!([]));
    assert_eq!(store.run_platform_query("local", Some(&norte), "t", &missing, &Value::Null, RunLimits::default(), &me).await.unwrap_err().status, Some(404));

    let expired = Session::new(&base, "old-token", "norte").unwrap();
    let e = store.run_platform_query("local", Some(&expired), "t", &positions, &Value::Null, RunLimits::default(), &me).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.status), (ErrorKind::Credential, Some(Stage::Auth), Some(401)));
    assert!(!e.message.contains(TOKEN));

    let none = store.run_platform_query("local", None, "t", &positions, &Value::Null, RunLimits::default(), &me).await.unwrap_err();
    assert_eq!(none.kind, ErrorKind::Credential);

    let paths = seen.lock().unwrap().clone();
    assert!(paths.iter().all(|p| p.starts_with("/api/v1/orgs/")), "{paths:?}");
    let health = store.health("local", Subject::Connection, CONNECTION_ID).unwrap();
    assert_eq!(health.use_count, 6);
}

#[tokio::test]
async fn reads_every_page_of_a_paged_query_within_the_caps() {
    let (port, seen) = fake_platform().await;
    let base = format!("http://127.0.0.1:{port}");
    let store = store();
    let me = Actor::person();
    let norte = Session::new(&base, TOKEN, "norte").unwrap();
    let paged = |total: u32, page_size: u32| {
        json!({ "kind": "HTTP_GET", "path": "places/items", "paging": { "page": "page", "size": "size", "pageSize": page_size }, "parameters": [{ "name": "total", "type": "number" }] })
            .as_object()
            .cloned()
            .map(|q| (Value::Object(q), json!({ "total": total })))
            .unwrap()
    };
    let (q, v) = paged(5, 2);
    let rows = store.run_platform_query("local", Some(&norte), "t", &q, &v, RunLimits::default(), &me).await.unwrap().rows;
    assert_eq!(rows.iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), ["p0", "p1", "p2", "p3", "p4"]);
    assert_eq!(rows[0]["geojson.geometry"], json!("{\"type\":\"Point\",\"coordinates\":[-70.1,-33.2]}"));
    let asked: Vec<String> = seen.lock().unwrap().drain(..).collect();
    assert_eq!(asked, ["/api/v1/orgs/norte/places/items?total=5&page=0&size=2", "/api/v1/orgs/norte/places/items?total=5&page=1&size=2", "/api/v1/orgs/norte/places/items?total=5&page=2&size=2"]);

    let (q, v) = paged(4, 2);
    assert_eq!(store.run_platform_query("local", Some(&norte), "t", &q, &v, RunLimits::default(), &me).await.unwrap().rows.len(), 4);
    assert_eq!(seen.lock().unwrap().drain(..).count(), 3, "a full last page asks for one more");

    let (q, v) = paged(25, 2);
    let e = store.run_platform_query("local", Some(&norte), "t", &q, &v, RunLimits::default(), &me).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit);
    assert!(e.message.contains("10 pages"), "{}", e.message);
    let (q, v) = paged(9, 3);
    let few = RunLimits { max_rows: 7, ..Default::default() };
    assert!(store.run_platform_query("local", Some(&norte), "t", &q, &v, few, &me).await.unwrap_err().message.contains("more than 7 rows"));

    let sur = Session::new(&base, TOKEN, "sur").unwrap();
    let (q, v) = paged(3, 2);
    let e = store.run_platform_query("local", Some(&sur), "t", &q, &v, RunLimits::default(), &me).await.unwrap_err();
    assert_eq!(e.status, Some(403));
    assert!(e.message.contains("lugares"), "{}", e.message);

    let declared = json!({ "kind": "HTTP_GET", "path": "places/items", "paging": { "page": "page", "size": "size", "pageSize": 2 }, "parameters": [{ "name": "page", "type": "number" }] });
    assert_eq!(store.run_platform_query("local", Some(&norte), "t", &declared, &Value::Null, RunLimits::default(), &me).await.unwrap_err().kind, ErrorKind::Invalid);
    let sql = json!({ "kind": "SQL", "statement": "select 1", "paging": { "page": "page", "size": "size", "pageSize": 2 } });
    assert!(dashboard_core::operations::parse_query(&sql).is_err());
}

#[tokio::test]
async fn sql_and_stored_connections_cannot_take_its_place() {
    let store = store();
    let me = Actor::person();
    let s = Session::new("https://api.example.com", TOKEN, "norte").unwrap();
    let sql = json!({ "kind": "SQL", "statement": "select 1" });
    assert_eq!(store.run_platform_query("local", Some(&s), "t", &sql, &Value::Null, RunLimits::default(), &me).await.unwrap_err().kind, ErrorKind::Unsupported);
    assert!(store.create_datasource("local", &json!({ "name": "x", "type": "MODULARIOT", "isActive": true }), &me).is_err());
    assert!(store.put_datasource("local", CONNECTION_ID, &json!({ "name": "x", "type": "POSTGREST", "isActive": true, "target": "https://a.example.com" }), &me).is_err());
}
