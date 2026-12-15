//! Newsletter double opt-in in process, with a fake Resend (emails and contacts) on loopback.

use axum::extract::{Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode as AxumStatus};
use axum::routing::{get, post};
use axum::Json;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use trama_server::config::Config;
use trama_server::Running;

const KEY: &str = "re_test_key_0123456789";
const SEGMENT: &str = "78261eea-8f8b-4381-83c6-79fa7120f1cf";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-newsletter-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Contacts by email: unsubscribed, segments.
type Contacts = HashMap<String, (bool, Vec<String>)>;

#[derive(Clone, Default)]
struct Resend {
    /// Method, path and body of every call.
    calls: Arc<Mutex<Vec<(String, String, Value)>>>,
    contacts: Arc<Mutex<Contacts>>,
    contacts_status: Arc<AtomicU16>,
    create_status: Arc<AtomicU16>,
    lookup_status: Arc<AtomicU16>,
    pause_create: Arc<tokio::sync::Notify>,
    resume_create: Arc<tokio::sync::Notify>,
    url: String,
}

impl Resend {
    async fn start() -> Self {
        let mut fake = Resend { contacts_status: Arc::new(AtomicU16::new(200)), ..Default::default() };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        fake.url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route(
                "/emails",
                post(|State(f): State<Resend>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
                    assert!(headers.contains_key("idempotency-key"));
                    f.record("POST", "/emails", body);
                    Json(json!({ "id": "email" }))
                }),
            )
            .route(
                "/contacts",
                post(|State(f): State<Resend>, Json(body): Json<Value>| async move {
                    f.record("POST", "/contacts", body.clone());
                    match f.create_status.load(Ordering::SeqCst) {
                        0 => {}
                        200 => {
                            f.pause_create.notify_one();
                            f.resume_create.notified().await;
                        }
                        status => return (AxumStatus::from_u16(status).unwrap(), Json(json!({}))),
                    }
                    if let Some(s) = f.failing() {
                        return (s, Json(json!({})));
                    }
                    let email = body["email"].as_str().unwrap().to_string();
                    let segments = body["segments"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap().to_string()).collect();
                    f.contacts.lock().unwrap().insert(email, (body["unsubscribed"] == true, segments));
                    (AxumStatus::OK, Json(json!({ "object": "contact", "id": "c1" })))
                }),
            )
            .route(
                "/contacts/{email}",
                get(|State(f): State<Resend>, UrlPath(email): UrlPath<String>| async move {
                    f.record("GET", &format!("/contacts/{email}"), Value::Null);
                    if f.lookup_status.load(Ordering::SeqCst) == 200 {
                        return (AxumStatus::OK, Json(json!({"id": "c1"})));
                    }
                    if let Some(s) = f.failing() {
                        return (s, Json(json!({})));
                    }
                    match f.contacts.lock().unwrap().get(&email) {
                        Some((unsubscribed, _)) => (AxumStatus::OK, Json(json!({ "object": "contact", "id": "c1", "email": email, "unsubscribed": unsubscribed }))),
                        None => (AxumStatus::NOT_FOUND, Json(json!({ "statusCode": 404, "name": "not_found" }))),
                    }
                }),
            )
            .route(
                "/contacts/{email}/segments/{segment}",
                post(|State(f): State<Resend>, UrlPath((email, segment)): UrlPath<(String, String)>| async move {
                    f.record("POST", &format!("/contacts/{email}/segments/{segment}"), Value::Null);
                    if let Some(s) = f.failing() {
                        return (s, Json(json!({})));
                    }
                    match f.contacts.lock().unwrap().get_mut(&email) {
                        Some((_, segments)) => {
                            if !segments.contains(&segment) {
                                segments.push(segment.clone());
                            }
                            (AxumStatus::OK, Json(json!({ "id": segment })))
                        }
                        None => (AxumStatus::NOT_FOUND, Json(json!({}))),
                    }
                }),
            )
            .with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        fake
    }

    fn record(&self, method: &str, path: &str, body: Value) {
        self.calls.lock().unwrap().push((method.into(), path.into(), body));
    }

    fn failing(&self) -> Option<AxumStatus> {
        let s = AxumStatus::from_u16(self.contacts_status.load(Ordering::SeqCst)).unwrap();
        (s != AxumStatus::OK).then_some(s)
    }

    fn calls(&self) -> Vec<(String, String, Value)> {
        self.calls.lock().unwrap().clone()
    }

    fn mails(&self) -> Vec<Value> {
        self.calls().into_iter().filter(|(_, p, _)| p == "/emails").map(|(_, _, b)| b).collect()
    }

    fn contact_calls(&self) -> Vec<(String, String)> {
        self.calls().into_iter().filter(|(_, p, _)| p.starts_with("/contacts")).map(|(m, p, _)| (m, p)).collect()
    }

    fn add_contact(&self, email: &str, unsubscribed: bool) {
        self.contacts.lock().unwrap().insert(email.into(), (unsubscribed, vec![]));
    }

    fn contact(&self, email: &str) -> Option<(bool, Vec<String>)> {
        self.contacts.lock().unwrap().get(email).cloned()
    }

    async fn wait_mails(&self, n: usize) -> Vec<Value> {
        for _ in 0..200 {
            if self.mails().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.mails()
    }

    /// The token of the n-th mailed link.
    async fn token(&self, n: usize) -> String {
        let mails = self.wait_mails(n + 1).await;
        let text = mails[n]["text"].as_str().unwrap();
        let at = text.find("https://trama.example.com/newsletter/confirm?token=").expect("link") + "https://trama.example.com/newsletter/confirm?token=".len();
        text[at..at + 44].to_string()
    }
}

fn config(dir: &Path, resend: &Resend, segment: bool) -> Config {
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c.site_dir = Some(dir.join("site"));
    c.public_base_url = "https://trama.example.com".into();
    c.resend_api_key = Some(KEY.to_string().into());
    c.mail_from = Some("Trama <no-reply@example.com>".into());
    c.resend_url = resend.url.clone();
    if segment {
        c.newsletter_segment_id = Some(SEGMENT.into());
    }
    c
}

struct Server {
    running: Running,
    base: String,
    http: reqwest::Client,
}

impl Server {
    async fn start(c: Config) -> Self {
        let running = trama_server::start(c, None).await.unwrap();
        let base = format!("http://{}", running.addr);
        Self { running, base, http: reqwest::Client::new() }
    }

    async fn subscribe(&self, body: Value) -> (StatusCode, Value) {
        let res = self.http.post(format!("{}/api/newsletter/subscribe", self.base)).json(&body).send().await.unwrap();
        let status = res.status();
        (status, res.json().await.unwrap_or(Value::Null))
    }

    /// A request from another client address each time, through a trusted proxy.
    async fn subscribe_from(&self, ip: &mut u8, body: Value) -> (StatusCode, Value) {
        *ip += 1;
        let res = self.http.post(format!("{}/api/newsletter/subscribe", self.base)).header("x-forwarded-for", format!("203.0.113.{ip}")).json(&body).send().await.unwrap();
        let status = res.status();
        (status, res.json().await.unwrap_or(Value::Null))
    }

    async fn confirm(&self, token: &str) -> (StatusCode, String) {
        let res = self.http.post(format!("{}/newsletter/confirm", self.base)).form(&[("token", token)]).send().await.unwrap();
        (res.status(), res.text().await.unwrap())
    }

    fn sql(&self, sql: &str, email: &str) {
        let db = rusqlite::Connection::open(self.running.app.config.data_dir.join("sharing.db")).unwrap();
        db.execute(sql, [email]).unwrap();
    }

    fn confirmed(&self, email: &str) -> bool {
        self.running.app.db.newsletter_row(email).unwrap().is_some_and(|(c, _)| c.is_some())
    }
}

fn received() -> (StatusCode, Value) {
    (StatusCode::ACCEPTED, json!({ "status": "received" }))
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(150)).await;
}

#[tokio::test]
async fn a_confirmed_link_adds_the_address_to_the_segment_once() {
    let dir = temp("happy");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;

    assert_eq!(s.subscribe(json!({ "email": "  Ana@Example.COM ", "website": "" })).await, received());
    let token = resend.token(0).await;
    let mail = &resend.mails()[0];
    assert_eq!(mail["to"], json!(["ana@example.com"]));
    assert_eq!(mail["from"], "Trama <no-reply@example.com>");
    assert_eq!(mail["subject"], "Confirm your subscription to the Trama blog");
    assert!(mail["text"].as_str().unwrap().contains("valid for 24 hours"));
    assert!(mail["html"].as_str().unwrap().contains(&format!("https://trama.example.com/newsletter/confirm?token={token}")));
    assert_eq!(resend.contact_calls(), vec![("GET".into(), "/contacts/ana@example.com".into())], "the link only checks for an unsubscribe");
    assert!(resend.contact("ana@example.com").is_none());

    let res = reqwest::get(format!("{}/newsletter/confirm?token={token}", s.base)).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()["cache-control"], "no-store");
    assert!(res.headers()["content-security-policy"].to_str().unwrap().contains("form-action 'self'"));
    let page = res.text().await.unwrap();
    assert!(page.contains("<html lang=\"en\">") && page.contains("Confirm your subscription") && page.contains("method=\"post\""), "{page}");
    assert!(resend.contact("ana@example.com").is_none(), "opening the link does not subscribe");
    assert!(!s.confirmed("ana@example.com"));

    let (status, page) = s.confirm(&token).await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains("Subscription confirmed"), "{page}");
    assert_eq!(resend.contact("ana@example.com"), Some((false, vec![SEGMENT.to_string()])));
    let create = resend.calls().into_iter().find(|(_, p, _)| p == "/contacts").unwrap().2;
    assert_eq!(create, json!({ "email": "ana@example.com", "unsubscribed": false, "segments": [{ "id": SEGMENT }] }));
    assert!(s.confirmed("ana@example.com"));

    let calls = resend.calls().len();
    let (status, page) = s.confirm(&token).await;
    assert_eq!(status, StatusCode::OK, "a link used again answers the same");
    assert!(page.contains("Subscription confirmed"));
    assert_eq!(s.subscribe(json!({ "email": "ana@example.com" })).await, received(), "a confirmed address answers the same");
    settle().await;
    assert_eq!(resend.calls().len(), calls, "nothing more reaches Resend");
    s.running.stop().await;
}

#[tokio::test]
async fn a_pending_address_gets_a_new_link_only_after_the_cooldown_and_three_a_day() {
    let dir = temp("resend");
    let resend = Resend::start().await;
    let mut c = config(&dir, &resend, true);
    c.trusted_proxies = vec!["127.0.0.0/8".parse().unwrap()];
    let s = Server::start(c).await;
    let ana = json!({ "email": "ana@example.com" });
    let mut ip = 0u8;

    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    let first = resend.token(0).await;
    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    settle().await;
    assert_eq!(resend.mails().len(), 1, "no second link within ten minutes");

    let past = "UPDATE newsletter_subscriptions SET last_sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-11 minutes') WHERE email = ?1";
    s.sql(past, "ana@example.com");
    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    let second = resend.token(1).await;
    assert_ne!(first, second);
    assert_eq!(s.confirm(&first).await.0, StatusCode::NOT_FOUND, "a new link replaces the old one");

    s.sql(past, "ana@example.com");
    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    resend.token(2).await;
    s.sql(past, "ana@example.com");
    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    settle().await;
    assert_eq!(resend.mails().len(), 3, "three links a day at most");

    s.sql("UPDATE newsletter_subscriptions SET third_sent_at = '2000-01-01T00:00:00.000Z' WHERE email = ?1", "ana@example.com");
    assert_eq!(s.subscribe_from(&mut ip, ana.clone()).await, received());
    let fourth = resend.token(3).await;
    s.sql(past, "ana@example.com");
    assert_eq!(s.subscribe_from(&mut ip, ana).await, received());
    settle().await;
    assert_eq!(resend.mails().len(), 4, "only the oldest of the three sends left the 24-hour window");
    assert_eq!(s.confirm(&fourth).await.0, StatusCode::OK);
    s.running.stop().await;
}

#[tokio::test]
async fn an_expired_link_answers_gone_and_reaches_no_contact() {
    let dir = temp("expired");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    s.subscribe(json!({ "email": "ana@example.com" })).await;
    let token = resend.token(0).await;
    s.sql("UPDATE newsletter_subscriptions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE email = ?1", "ana@example.com");
    let before = resend.contact_calls().len();

    let (status, page) = s.confirm(&token).await;
    assert_eq!(status, StatusCode::GONE);
    assert!(page.contains("Link expired"));
    assert_eq!(resend.contact_calls().len(), before);
    assert!(!s.confirmed("ana@example.com"));

    trama_server::newsletter::forget(&s.running.app);
    assert!(s.running.app.db.newsletter_row("ana@example.com").unwrap().is_none(), "requests expired more than a week ago are deleted");
    s.running.stop().await;
}

#[tokio::test]
async fn unsubscribed_contacts_are_never_mailed_or_subscribed_again() {
    let dir = temp("unsubscribed");
    let resend = Resend::start().await;
    resend.add_contact("baja@example.com", true);
    let s = Server::start(config(&dir, &resend, true)).await;

    assert_eq!(s.subscribe(json!({ "email": "baja@example.com" })).await, received(), "the answer does not tell");
    settle().await;
    assert!(resend.mails().is_empty());

    s.subscribe(json!({ "email": "luego@example.com" })).await;
    let token = resend.token(0).await;
    resend.add_contact("luego@example.com", true);
    let (status, page) = s.confirm(&token).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(page.contains("Address unsubscribed"), "{page}");
    assert_eq!(resend.contact("luego@example.com"), Some((true, vec![])), "left unsubscribed and out of the segment");
    assert!(!s.confirmed("luego@example.com"));
    s.running.stop().await;
}

#[tokio::test]
async fn an_existing_contact_joins_the_segment_without_being_created_again() {
    let dir = temp("existing");
    let resend = Resend::start().await;
    resend.add_contact("cliente@example.com", false);
    let s = Server::start(config(&dir, &resend, true)).await;
    s.subscribe(json!({ "email": "cliente@example.com" })).await;
    let token = resend.token(0).await;
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    assert_eq!(resend.contact("cliente@example.com"), Some((false, vec![SEGMENT.to_string()])));
    assert!(!resend.calls().iter().any(|(_, p, _)| p == "/contacts"));
    s.running.stop().await;
}

#[tokio::test]
async fn a_resend_failure_keeps_the_link_usable() {
    let dir = temp("failure");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    s.subscribe(json!({ "email": "ana@example.com" })).await;
    let token = resend.token(0).await;

    resend.contacts_status.store(500, Ordering::SeqCst);
    let (status, page) = s.confirm(&token).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(page.contains("Open the link again in a few minutes"));
    assert!(!s.confirmed("ana@example.com"));

    resend.contacts_status.store(200, Ordering::SeqCst);
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    assert!(s.confirmed("ana@example.com"));

    resend.contacts_status.store(500, Ordering::SeqCst);
    assert_eq!(s.subscribe(json!({ "email": "otra@example.com" })).await, received());
    settle().await;
    assert_eq!(resend.mails().len(), 1, "no link when Resend cannot say whether the address unsubscribed");
    resend.contacts_status.store(200, Ordering::SeqCst);
    assert_eq!(s.subscribe(json!({ "email": "otra@example.com" })).await, received());
    let token = resend.token(1).await;
    assert_eq!(resend.mails()[1]["to"], json!(["otra@example.com"]), "a failed send leaves no cooldown");
    assert_eq!(s.running.app.db.newsletter_row("otra@example.com").unwrap().unwrap().1, 1, "nor counts against the daily limit");
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    s.running.stop().await;
}

#[tokio::test]
async fn an_ambiguous_contact_is_not_mailed_or_added_and_a_failed_resend_keeps_the_old_link() {
    let dir = temp("ambiguous-contact");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    let ana = json!({ "email": "ana@example.com" });
    assert_eq!(s.subscribe(ana.clone()).await, received());
    let token = resend.token(0).await;
    s.sql("UPDATE newsletter_subscriptions SET last_sent_at = '2000-01-01T00:00:00.000Z' WHERE email = ?1", "ana@example.com");

    resend.lookup_status.store(200, Ordering::SeqCst);
    assert_eq!(s.subscribe(ana).await, received());
    settle().await;
    assert_eq!(resend.mails().len(), 1);
    assert_eq!(s.confirm(&token).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(resend.contact("ana@example.com").is_none());

    resend.lookup_status.store(0, Ordering::SeqCst);
    resend.create_status.store(500, Ordering::SeqCst);
    assert_eq!(s.confirm(&token).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(!resend.contact_calls().iter().any(|(_, path)| path.contains("/segments/")));

    resend.create_status.store(0, Ordering::SeqCst);
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    s.running.stop().await;
}

#[tokio::test]
async fn a_confirmation_prevents_another_confirmation_and_token_rotation_in_flight() {
    let dir = temp("confirm-in-flight");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    s.subscribe(json!({ "email": "ana@example.com" })).await;
    let token = resend.token(0).await;
    s.sql("UPDATE newsletter_subscriptions SET last_sent_at = '2000-01-01T00:00:00.000Z' WHERE email = ?1", "ana@example.com");
    resend.create_status.store(200, Ordering::SeqCst);
    let during = async {
        tokio::time::timeout(Duration::from_secs(3), resend.pause_create.notified()).await.unwrap();
        assert_eq!(s.confirm(&token).await.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(s.subscribe(json!({ "email": "ana@example.com" })).await, received());
        resend.resume_create.notify_one();
    };
    let (first, ()) = tokio::join!(s.confirm(&token), during);
    assert_eq!(first.0, StatusCode::OK);
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    assert_eq!(resend.mails().len(), 1);
    assert_eq!(resend.contact_calls().iter().filter(|(_, path)| path == "/contacts").count(), 1);
    s.running.stop().await;
}

#[tokio::test]
async fn a_failed_local_confirmation_can_be_retried_after_resend_accepted() {
    let dir = temp("confirm-storage");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    let email = "ana@example.com";
    s.subscribe(json!({ "email": email })).await;
    let token = resend.token(0).await;
    let db = rusqlite::Connection::open(s.running.app.config.data_dir.join("sharing.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_confirm BEFORE UPDATE OF confirmed_at ON newsletter_subscriptions
        WHEN NEW.confirmed_at IS NOT NULL BEGIN SELECT RAISE(FAIL, 'write failed'); END;").unwrap();

    assert_eq!(s.confirm(&token).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(!s.confirmed(email));
    assert_eq!(resend.contact(email), Some((false, vec![SEGMENT.to_string()])));

    db.execute_batch("DROP TRIGGER fail_confirm").unwrap();
    s.sql("UPDATE newsletter_subscriptions SET confirming_until = '2000-01-01T00:00:00.000Z' WHERE email = ?1", email);
    assert_eq!(s.confirm(&token).await.0, StatusCode::OK);
    assert!(s.confirmed(email));
    assert_eq!(resend.contact(email), Some((false, vec![SEGMENT.to_string()])));
    s.running.stop().await;
}

#[tokio::test]
async fn old_pending_addresses_are_removed_after_turning_off_the_site() {
    let dir = temp("retention");
    let resend = Resend::start().await;
    let mut cfg = config(&dir, &resend, true);
    let s = Server::start(cfg.clone()).await;
    let email = "ana@example.com";
    s.subscribe(json!({ "email": email })).await;
    resend.token(0).await;
    s.sql("UPDATE newsletter_subscriptions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE email = ?1", email);
    s.running.stop().await;

    cfg.site_dir = None;
    let off = Server::start(cfg).await;
    for _ in 0..50 {
        if off.running.app.db.newsletter_row(email).unwrap().is_none() {
            off.running.stop().await;
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    off.running.stop().await;
    panic!("the server retained an expired newsletter request");
}

#[tokio::test]
async fn without_a_segment_or_mail_subscriptions_are_off_and_beta_requests_still_work() {
    let dir = temp("off");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, false)).await;
    let (status, body) = s.subscribe(json!({ "email": "ana@example.com" })).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "newsletter_unavailable");
    let beta = s.http.post(format!("{}/api/beta-requests", s.base)).json(&json!({ "email": "ana@example.com", "name": "Ana" })).send().await.unwrap();
    assert_eq!(beta.status(), StatusCode::ACCEPTED);
    assert_eq!(s.running.app.db.newsletter_row("ana@example.com").unwrap(), None, "a beta request does not subscribe");
    s.running.stop().await;

    let mut c = config(&temp("no-mail"), &resend, true);
    c.resend_api_key = None;
    let s = Server::start(c).await;
    assert_eq!(s.subscribe(json!({ "email": "ana@example.com" })).await.0, StatusCode::SERVICE_UNAVAILABLE);
    s.running.stop().await;
}

#[tokio::test]
async fn invalid_requests_and_links_are_refused_without_detail() {
    let dir = temp("invalid");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    for body in [json!({ "email": "sin-arroba" }), json!({ "email": "ana@example.com\r\nBcc: x@example.com" }), json!({}), json!("text")] {
        let (status, err) = s.subscribe(body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(err["error"]["code"], "invalid_request", "{body}");
    }
    assert_eq!(s.subscribe(json!({ "email": "bot@example.com", "website": "https://spam.example.com" })).await, received());
    settle().await;
    assert!(s.running.app.db.newsletter_row("bot@example.com").unwrap().is_none());
    assert!(resend.calls().is_empty());

    for token in ["", "short", &"a".repeat(44), &format!("{}\"><script>", "a".repeat(35))] {
        let (status, page) = s.confirm(token).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{token}");
        assert!(page.contains("Invalid link") && !page.contains("<script>"), "{token}");
    }
    let res = reqwest::get(format!("{}/newsletter/confirm", s.base)).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    s.running.stop().await;
}

#[tokio::test]
async fn an_address_may_send_five_subscriptions_an_hour() {
    let dir = temp("rate");
    let resend = Resend::start().await;
    let s = Server::start(config(&dir, &resend, true)).await;
    for i in 0..5 {
        assert_eq!(s.subscribe(json!({ "email": format!("p{i}@example.com") })).await, received(), "request {i}");
    }
    let (status, err) = s.subscribe(json!({ "email": "p5@example.com" })).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(err["error"]["code"], "rate_limited");
    s.running.stop().await;
}

#[tokio::test]
async fn the_routes_exist_only_with_the_site_or_the_blog() {
    let dir = temp("routes");
    let resend = Resend::start().await;
    let mut c = config(&dir, &resend, true);
    c.site_dir = None;
    let s = Server::start(c).await;
    assert_eq!(s.subscribe(json!({ "email": "ana@example.com" })).await.0, StatusCode::NOT_FOUND);
    s.running.stop().await;

    let mut c = config(&temp("routes-blog"), &resend, true);
    c.site_dir = None;
    c.blog_dir = Some(dir.join("blog"));
    let s = Server::start(c).await;
    assert_eq!(s.subscribe(json!({ "email": "ana@example.com" })).await, received());
    s.running.stop().await;
}
