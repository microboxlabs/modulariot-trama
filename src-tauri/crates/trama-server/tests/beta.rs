//! `POST /api/beta-requests` in process, with a fake Resend on loopback.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode as AxumStatus};
use axum::routing::post;
use axum::Json;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use trama_server::config::Config;
use trama_server::Running;

const KEY: &str = "re_test_key_0123456789";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-beta-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Authorization header and JSON body of each mail.
type Sent = Vec<(Option<String>, Value)>;

#[derive(Clone, Default)]
struct Resend {
    sent: Arc<Mutex<Sent>>,
    status: Arc<AtomicU16>,
    url: String,
}

impl Resend {
    async fn start() -> Self {
        let mut fake = Resend { status: Arc::new(AtomicU16::new(200)), ..Default::default() };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        fake.url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route(
                "/emails",
                post(|State(f): State<Resend>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string);
                    f.sent.lock().unwrap().push((auth, body));
                    let status = AxumStatus::from_u16(f.status.load(Ordering::SeqCst)).unwrap();
                    (status, Json(json!({ "id": "fake" })))
                }),
            )
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    fn sent(&self) -> Sent {
        self.sent.lock().unwrap().clone()
    }

    async fn wait_for(&self, n: usize) -> Sent {
        for _ in 0..200 {
            if self.sent().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.sent()
    }
}

fn config(dir: &Path, resend: Option<&Resend>) -> Config {
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c.site_dir = Some(dir.join("site"));
    c.public_base_url = "https://trama.example.com".into();
    if let Some(r) = resend {
        c.resend_api_key = Some(KEY.to_string().into());
        c.mail_from = Some("Trama <no-reply@example.com>".into());
        c.beta_notify_to = vec!["equipo@example.com".into(), " ventas@example.com ".into()];
        c.resend_url = r.url.clone();
    }
    c
}

async fn post_form(running: &Running, body: Value) -> (StatusCode, Value) {
    let res = reqwest::Client::new().post(format!("http://{}/api/beta-requests", running.addr)).json(&body).send().await.unwrap();
    let status = res.status();
    (status, res.json().await.unwrap_or(Value::Null))
}

fn form(email: &str) -> Value {
    json!({ "email": email, "name": "Ana <Pérez>", "company": "Acme", "use": "Tableros de flota\ncon mapas" })
}

async fn row_mailed(running: &Running, email: &str) -> trama_server::db::BetaRequest {
    for _ in 0..200 {
        let row = running.app.db.beta_request(email).unwrap().unwrap();
        if row.attempts > 0 || row.confirmed_at.is_some() {
            return row;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the mail of {email} was never recorded");
}

#[tokio::test]
async fn a_request_is_stored_once_and_mailed_to_the_team_and_the_requester() {
    let dir = temp("happy");
    let resend = Resend::start().await;
    let running = trama_server::start(config(&dir, Some(&resend)), None).await.unwrap();

    let (status, body) = post_form(&running, json!({ "email": "  Ana@Example.COM ", "name": " Ana <Pérez> ", "company": "Acme", "use": "Tableros", "website": "" })).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(body, json!({ "status": "received" }));
    let row = row_mailed(&running, "ana@example.com").await;
    assert_eq!((row.name.as_str(), row.company.as_deref(), row.use_case.as_deref(), row.attempts), ("Ana <Pérez>", Some("Acme"), Some("Tableros"), 0));
    assert!(row.notified_at.is_some() && row.confirmed_at.is_some());

    let sent = resend.wait_for(2).await;
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(|(auth, _)| auth.as_deref() == Some(&format!("Bearer {KEY}"))));
    let notice = sent.iter().map(|(_, b)| b).find(|b| b["subject"] == "Solicitud de beta de Trama").unwrap();
    assert_eq!(notice["to"], json!(["equipo@example.com", "ventas@example.com"]));
    assert_eq!(notice["reply_to"], "ana@example.com");
    assert_eq!(notice["from"], "Trama <no-reply@example.com>");
    assert!(notice["text"].as_str().unwrap().contains("Ana <Pérez>"));
    assert!(notice["html"].as_str().unwrap().contains("Ana &lt;Pérez&gt;"), "user text is escaped in html");
    let confirmation = sent.iter().map(|(_, b)| b).find(|b| b["subject"] == "Recibimos tu solicitud de acceso a Trama").unwrap();
    assert_eq!(confirmation["to"], json!(["ana@example.com"]));
    assert!(confirmation.get("reply_to").is_none());
    assert!(confirmation["text"].as_str().unwrap().contains("https://trama.example.com"));

    let (status, body) = post_form(&running, json!({ "email": "ana@example.com", "name": "Otra" })).await;
    assert_eq!((status, body), (StatusCode::ACCEPTED, json!({ "status": "received" })), "a repeat answers the same");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(running.app.db.beta_request_count().unwrap(), 1);
    assert_eq!(running.app.db.beta_request("ana@example.com").unwrap().unwrap().name, "Ana <Pérez>");
    assert_eq!(resend.sent().len(), 2, "a repeat sends no mail");
    running.stop().await;
}

#[tokio::test]
async fn invalid_forms_answer_400() {
    let dir = temp("invalid");
    let running = trama_server::start(config(&dir, None), None).await.unwrap();
    for body in [
        json!({ "email": "sin-arroba", "name": "Ana" }),
        json!({ "email": "ana@localhost", "name": "Ana" }),
        json!({ "email": "a@b@example.com", "name": "Ana" }),
        json!({ "email": "ana maria@example.com", "name": "Ana" }),
        json!({ "email": "ana@example.com\r\nBcc: x@example.com", "name": "Ana" }),
        json!({ "email": format!("{}@example.com", "a".repeat(250)), "name": "Ana" }),
        json!({ "email": "ana@example.com" }),
        json!({ "email": "ana@example.com", "name": "   " }),
        json!({ "email": "ana@example.com", "name": "Ana\r\nBcc: x" }),
        json!({ "email": "ana@example.com", "name": "a".repeat(121) }),
        json!({ "email": "ana@example.com", "name": "Ana", "company": "Acme\nBcc" }),
        json!({ "email": "ana@example.com", "name": "Ana", "company": "a".repeat(161) }),
        json!({ "email": "ana@example.com", "name": "Ana", "use": "a".repeat(1001) }),
    ] {
        let (status, err) = post_form(&running, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(err["error"]["code"], "invalid_request", "{body}");
    }
    assert_eq!(running.app.db.beta_request_count().unwrap(), 0);
    running.stop().await;
}

#[tokio::test]
async fn the_honeypot_answers_like_success_and_keeps_nothing() {
    let dir = temp("honeypot");
    let resend = Resend::start().await;
    let running = trama_server::start(config(&dir, Some(&resend)), None).await.unwrap();
    let mut body = form("bot@example.com");
    body["website"] = "https://spam.example.com".into();
    let (status, answer) = post_form(&running, body).await;
    assert_eq!((status, answer), (StatusCode::ACCEPTED, json!({ "status": "received" })));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(running.app.db.beta_request_count().unwrap(), 0);
    assert!(resend.sent().is_empty());
    running.stop().await;
}

#[tokio::test]
async fn without_mail_settings_requests_are_stored_and_nothing_is_sent() {
    let dir = temp("mail-off");
    let resend = Resend::start().await;
    let mut c = config(&dir, None);
    c.resend_url = resend.url.clone();
    c.mail_from = Some("Trama <no-reply@example.com>".into());
    let running = trama_server::start(c, None).await.unwrap();
    assert!(running.app.mailer.is_none(), "a sender without a key leaves mail off");
    let (status, _) = post_form(&running, form("ana@example.com")).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    trama_server::mail::retry(&running.app).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let row = running.app.db.beta_request("ana@example.com").unwrap().unwrap();
    assert_eq!((row.notified_at, row.confirmed_at, row.attempts), (None, None, 0));
    assert!(resend.sent().is_empty());
    running.stop().await;
}

#[tokio::test]
async fn failed_mail_keeps_the_request_and_the_retry_sends_it() {
    let dir = temp("retry");
    let resend = Resend::start().await;
    resend.status.store(500, Ordering::SeqCst);
    let running = trama_server::start(config(&dir, Some(&resend)), None).await.unwrap();
    let (status, _) = post_form(&running, form("ana@example.com")).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let row = row_mailed(&running, "ana@example.com").await;
    assert_eq!((row.notified_at, row.confirmed_at, row.attempts), (None, None, 1));
    assert_eq!(resend.sent().len(), 2);

    resend.status.store(200, Ordering::SeqCst);
    trama_server::mail::retry(&running.app).await;
    let row = running.app.db.beta_request("ana@example.com").unwrap().unwrap();
    assert!(row.notified_at.is_some() && row.confirmed_at.is_some());
    assert_eq!(row.attempts, 1);
    assert_eq!(resend.sent().len(), 4);

    trama_server::mail::retry(&running.app).await;
    assert_eq!(resend.sent().len(), 4, "a mailed request is not sent again");
    running.stop().await;
}

#[tokio::test]
async fn the_route_exists_only_with_the_site() {
    let dir = temp("no-site");
    let mut c = config(&dir, None);
    c.site_dir = None;
    let running = trama_server::start(c, None).await.unwrap();
    let (status, err) = post_form(&running, form("ana@example.com")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(err["error"]["code"], "not_found");
    running.stop().await;
}

#[tokio::test]
async fn an_address_may_send_five_requests_an_hour() {
    let dir = temp("rate");
    let running = trama_server::start(config(&dir, None), None).await.unwrap();
    for i in 0..5 {
        let (status, _) = post_form(&running, form(&format!("p{i}@example.com"))).await;
        assert_eq!(status, StatusCode::ACCEPTED, "request {i}");
    }
    let (status, err) = post_form(&running, form("p5@example.com")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err["error"]["code"], "rate_limited");
    assert_eq!(running.app.db.beta_request_count().unwrap(), 5);
    running.stop().await;
}
