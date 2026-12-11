//! `POST /api/telemetry` in process, with `--dev-auth` tokens.

use reqwest::StatusCode;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use trama_server::config::Config;
use trama_server::Running;

const INSTALLATION: &str = "6f1c2a9e-0b7d-4e2a-9c1f-1234567890ab";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-telemetry-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn config(dir: &Path) -> Config {
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c.public_base_url = "https://trama.example.com".into();
    c
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

fn batch(events: Value) -> Value {
    json!({ "installation": INSTALLATION, "appVersion": "0.1.1", "platform": "macos", "events": events })
}

async fn post(running: &Running, token: Option<&str>, body: &Value) -> (StatusCode, Value) {
    let mut req = reqwest::Client::new().post(format!("http://{}/api/telemetry", running.addr)).json(body);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, res.json().await.unwrap_or(Value::Null))
}

async fn dev_token(running: &Running, sub: &str, tenant: &str) -> String {
    let res = reqwest::Client::new()
        .post(format!("http://{}/dev/token", running.addr))
        .json(&json!({ "sub": sub, "email": "ana@example.com", "tenant": tenant }))
        .send()
        .await
        .unwrap();
    res.json::<Value>().await.unwrap()["accessToken"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn stores_listed_events_and_drops_the_rest() {
    let dir = temp("store");
    let running = trama_server::start(config(&dir), None).await.unwrap();
    let events = json!([
        { "name": "app_opened", "at": now() },
        { "name": "connection_tested", "at": now(), "props": { "kind": "POSTGRESQL", "ok": true } },
        { "name": "connection_tested", "at": now(), "props": { "kind": "POSTGRESQL", "ok": true, "host": "db.example.com" } },
        { "name": "query_text", "at": now(), "props": { "text": "select * from secrets" } },
        { "name": "board_exported", "at": "2020-01-01T00:00:00Z", "props": { "format": "png" } },
    ]);
    let (status, body) = post(&running, None, &batch(events)).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(body, json!({ "status": "received" }));

    let rows = running.app.db.telemetry().unwrap();
    assert_eq!(rows.iter().map(|r| r.row.name.as_str()).collect::<Vec<_>>(), ["app_opened", "connection_tested"]);
    assert_eq!(rows[1].row.props, r#"{"kind":"POSTGRESQL","ok":true}"#);
    assert!(rows.iter().all(|r| r.installation == INSTALLATION && r.subject.is_none() && r.organization.is_none() && r.platform == "macos" && r.app_version == "0.1.1"));
    running.stop().await;
}

#[tokio::test]
async fn a_valid_token_names_the_subject_and_an_invalid_one_is_anonymous() {
    let dir = temp("identity");
    let running = trama_server::start(config(&dir), None).await.unwrap();
    let token = dev_token(&running, "user-1", "acme").await;
    let signed = batch(json!([{ "name": "signed_in", "at": now(), "props": { "provider": "google" } }]));
    assert_eq!(post(&running, Some(&token), &signed).await.0, StatusCode::ACCEPTED);
    assert_eq!(post(&running, Some("not-a-token"), &batch(json!([{ "name": "sign_in_failed", "at": now() }]))).await.0, StatusCode::ACCEPTED);

    let rows = running.app.db.telemetry().unwrap();
    assert_eq!((rows[0].subject.as_deref(), rows[0].organization.as_deref()), (Some("user-1"), Some("acme")));
    assert_eq!((rows[1].subject.as_deref(), rows[1].organization.as_deref()), (None, None));
    running.stop().await;
}

#[tokio::test]
async fn refuses_a_malformed_batch() {
    let dir = temp("malformed");
    let running = trama_server::start(config(&dir), None).await.unwrap();
    let one = json!([{ "name": "app_opened", "at": now() }]);
    for body in [
        json!({ "installation": "short", "appVersion": "0.1.1", "platform": "macos", "events": one }),
        json!({ "installation": INSTALLATION, "appVersion": "0.1.1", "platform": "android", "events": one }),
        json!({ "installation": INSTALLATION, "appVersion": "0 1", "platform": "macos", "events": one }),
        json!({ "installation": INSTALLATION, "appVersion": "0.1.1", "platform": "macos", "events": one, "email": "ana@example.com" }),
        batch(Value::Array(vec![json!({ "name": "app_opened", "at": now() }); 51])),
    ] {
        let (status, err) = post(&running, None, &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(err["error"]["code"], "invalid_request");
    }
    let big = batch(json!([{ "name": "app_opened", "at": now(), "props": { "pad": "x".repeat(20_000) } }]));
    assert_eq!(post(&running, None, &big).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(running.app.db.telemetry().unwrap().is_empty());
    running.stop().await;
}

#[tokio::test]
async fn an_address_may_send_sixty_batches_an_hour() {
    let dir = temp("rate");
    let mut c = config(&dir);
    c.rate_per_ip = 1000;
    let running = trama_server::start(c, None).await.unwrap();
    let body = batch(json!([{ "name": "app_opened", "at": now() }]));
    for i in 0..trama_server::telemetry::PER_HOUR {
        assert_eq!(post(&running, None, &body).await.0, StatusCode::ACCEPTED, "batch {i}");
    }
    let (status, err) = post(&running, None, &body).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err["error"]["code"], "rate_limited");
    running.stop().await;
}
