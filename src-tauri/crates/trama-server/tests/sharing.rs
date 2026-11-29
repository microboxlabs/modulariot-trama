//! The server in process with a test OIDC issuer on loopback. Tests that read
//! rows start a throwaway PostgreSQL cluster when TRAMA_TEST_LIVE_PG=1 and
//! `initdb`, `pg_ctl` and `psql` are on PATH.

use axum::routing::get;
use axum::Json;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use trama_server::auth::DevIssuer;
use trama_server::config::Config;
use trama_server::Running;

const SECRET: &str = "pw-S3CRET-do-not-leak-0123456789";
const AUDIENCE: &str = "trama-test-api";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

// ---- logs

#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl Write for Logs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn logs() -> &'static Logs {
    static LOGS: OnceLock<Logs> = OnceLock::new();
    LOGS.get_or_init(|| {
        let logs = Logs::default();
        let writer = logs.clone();
        tracing_subscriber::fmt().with_env_filter("trace").with_ansi(false).with_writer(move || writer.clone()).init();
        logs
    })
}

// ---- issuer

struct Issuer {
    keys: DevIssuer,
    url: String,
}

async fn issuer() -> &'static Issuer {
    static ISSUER: tokio::sync::OnceCell<Issuer> = tokio::sync::OnceCell::const_new();
    ISSUER
        .get_or_init(|| async {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let keys = DevIssuer::generate(&url, AUDIENCE);
            let (discovery, jwks) = (json!({ "issuer": url, "jwks_uri": format!("{url}/jwks.json") }), serde_json::to_value(keys.jwks()).unwrap());
            let app = axum::Router::new()
                .route("/.well-known/openid-configuration", get(move || async move { Json(discovery) }))
                .route("/jwks.json", get(move || async move { Json(jwks) }));
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
                rt.block_on(async move {
                    listener.set_nonblocking(true).unwrap();
                    axum::serve(tokio::net::TcpListener::from_std(listener).unwrap(), app).await.unwrap();
                });
            });
            Issuer { keys, url }
        })
        .await
}

impl Issuer {
    fn token(&self, sub: &str, email: Option<&str>, tenant: Option<&str>) -> String {
        self.token_with(sub, email, tenant, json!({}))
    }

    fn token_with(&self, sub: &str, email: Option<&str>, tenant: Option<&str>, extra: Value) -> String {
        let mut claims = json!({ "sub": sub, "name": format!("Persona {sub}"), "email_verified": true });
        for (k, v) in extra.as_object().unwrap() {
            claims[k] = v.clone();
        }
        if let Some(e) = email {
            claims["email"] = e.into();
        }
        if let Some(t) = tenant {
            claims["org_id"] = t.into();
        }
        self.keys.mint(&claims, Duration::from_secs(600))
    }
}

// ---- server

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-server-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn server(dir: &Path, allow_loopback: bool) -> Running {
    server_with(dir, allow_loopback, |_| {}).await
}

async fn server_with(dir: &Path, allow_loopback: bool, edit: impl FnOnce(&mut Config)) -> Running {
    logs();
    let issuer = issuer().await;
    let mut config = Config::defaults(dir.join("data"));
    config.bind = "127.0.0.1:0".parse().unwrap();
    config.oidc_issuer = Some(issuer.url.clone());
    config.oidc_audience = Some(AUDIENCE.into());
    config.secret_key = Some("k".repeat(40));
    config.viewer_grace_seconds = 1;
    config.public_base_url = "https://trama.example.com".into();
    if allow_loopback {
        config.allow_networks = vec!["127.0.0.0/8".parse().unwrap()];
    }
    edit(&mut config);
    trama_server::start(config, None).await.unwrap()
}

struct Client {
    http: reqwest::Client,
    base: String,
}

impl Client {
    fn new(running: &Running) -> Self {
        Self { http: reqwest::Client::new(), base: format!("http://{}", running.addr) }
    }

    async fn call(&self, method: reqwest::Method, path: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = self.http.request(method, format!("{}{path}", self.base));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        let text = res.text().await.unwrap();
        assert!(!text.contains(SECRET), "a response carries the secret: {text}");
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str, token: Option<&str>) -> (StatusCode, Value) {
        self.call(reqwest::Method::GET, path, token, None).await
    }

    async fn post(&self, path: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
        self.call(reqwest::Method::POST, path, token, Some(body)).await
    }

    async fn events(&self, path: &str, token: Option<&str>) -> Events {
        let mut req = self.http.get(format!("{}{path}", self.base));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let res = req.send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        assert_eq!(res.headers()["content-type"], "text/event-stream");
        Events { stream: Box::pin(res.bytes_stream()), buf: String::new() }
    }
}

struct Events {
    stream: std::pin::Pin<Box<dyn futures_util::Stream<Item = reqwest::Result<axum::body::Bytes>> + Send>>,
    buf: String,
}

impl Events {
    /// The next named event and its data, or None when the stream ended.
    async fn next(&mut self) -> Option<(String, Value)> {
        loop {
            if let Some(end) = self.buf.find("\n\n") {
                let block: String = self.buf.drain(..end + 2).collect();
                let mut name = String::new();
                let mut data = String::new();
                for line in block.lines() {
                    if let Some(n) = line.strip_prefix("event: ").or_else(|| line.strip_prefix("event:")) {
                        name = n.trim().into();
                    } else if let Some(d) = line.strip_prefix("data: ").or_else(|| line.strip_prefix("data:")) {
                        data.push_str(d);
                    }
                }
                if name.is_empty() {
                    continue;
                }
                assert!(!data.contains(SECRET));
                return Some((name, serde_json::from_str(&data).unwrap_or(Value::Null)));
            }
            match tokio::time::timeout(Duration::from_secs(20), self.stream.next()).await.expect("an event within 20 s") {
                Some(Ok(bytes)) => self.buf.push_str(&String::from_utf8_lossy(&bytes)),
                _ => return None,
            }
        }
    }

    async fn until(&mut self, what: &str, pred: impl Fn(&str, &Value) -> bool) -> Value {
        while let Some((name, data)) = self.next().await {
            if pred(&name, &data) {
                return data;
            }
        }
        panic!("the stream ended before {what}");
    }
}

// ---- documents

fn board(statement: &str, map: bool) -> Value {
    let mut nodes = json!({
        "n_q": { "id": "n_q", "kind": "query", "x": 0, "y": 0, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": "q_1" },
        "n_t": { "id": "n_t", "kind": "note", "x": 0, "y": 200, "w": 200, "h": 100, "z": 2, "spec": { "text": "Planta norte" } }
    });
    if map {
        nodes["n_m"] = json!({ "id": "n_m", "kind": "live", "x": 400, "y": 0, "w": 300, "h": 200, "z": 3, "spec": {}, "view": { "kind": "map", "spec": {} } });
    }
    json!({
        "format": "miot-board", "version": 5, "id": "b_planta", "title": "Planta",
        "createdAt": "2026-11-29T10:00:00Z", "updatedAt": "2026-11-29T10:00:00Z",
        "nodes": nodes, "edges": {}, "frames": {},
        "queries": { "q_1": { "connectionId": "c-pg", "kind": "SQL", "statement": statement, "parameters": [], "refresh": { "everySeconds": 10, "timeoutSeconds": 10 } } }
    })
}

fn pg_connection(host: &str, port: u16) -> Value {
    json!({ "id": "c-pg", "connection": { "name": "Sensores", "type": "POSTGRESQL", "isActive": true, "credentialRef": "cred-pg",
        "settings": { "host": host, "port": port, "database": "postgres", "tls": "disable" } } })
}

fn pg_credential() -> Value {
    json!({ "ref": "cred-pg", "credential": { "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": SECRET } })
}

fn publish(board: Value, connections: Vec<Value>, credentials: Vec<Value>) -> Value {
    let ids: Vec<Value> = connections.iter().map(|c| c["id"].clone()).collect();
    let refs: Vec<Value> = credentials.iter().map(|c| c["ref"].clone()).collect();
    json!({ "board": board, "connections": connections, "credentials": credentials, "confirm": { "connectionIds": ids, "credentialRefs": refs },
            "thumbnail": { "contentType": "image/png", "data": STANDARD.encode(PNG) } })
}

// ---- PostgreSQL

/// A loopback port nothing listens on, for connections that must fail.
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn tool(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|f| f.is_file()))
}

fn live_pg() -> bool {
    let on = std::env::var("TRAMA_TEST_LIVE_PG").as_deref() == Ok("1") && ["initdb", "pg_ctl", "psql"].iter().all(|t| tool(t).is_some());
    if !on {
        eprintln!("skipped: set TRAMA_TEST_LIVE_PG=1 with initdb, pg_ctl and psql on PATH");
    }
    on
}

struct Cluster {
    dir: PathBuf,
    port: u16,
}

impl Cluster {
    fn start(dir: &Path) -> Self {
        let data = dir.join("pg");
        let ok = std::process::Command::new(tool("initdb").unwrap())
            .args(["-D", data.to_str().unwrap(), "-U", "trama_test", "--auth=trust", "-E", "UTF8", "--no-instructions"])
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(ok.success());
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let log = data.with_extension("log");
        let started = std::process::Command::new(tool("pg_ctl").unwrap())
            .args(["-D", data.to_str().unwrap(), "-l", log.to_str().unwrap(), "start", "-w", "-o", &format!("-p {port} -k {} -c listen_addresses=127.0.0.1", dir.display())])
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(started.success());
        Self { dir: data, port }
    }

    fn sql(&self, statement: &str) {
        let out = std::process::Command::new(tool("psql").unwrap())
            .args(["-h", "127.0.0.1", "-p", &self.port.to_string(), "-U", "trama_test", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q", "-c", statement])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
}

impl Drop for Cluster {
    fn drop(&mut self) {
        let _ = std::process::Command::new(tool("pg_ctl").unwrap())
            .args(["-D", self.dir.to_str().unwrap(), "stop", "-m", "immediate", "-w"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(self.dir.parent().unwrap());
    }
}

fn rows(update: &Value) -> Vec<Value> {
    update["reading"]["rows"].as_array().cloned().unwrap_or_default()
}

fn use_count(running: &Running, scope: &str) -> u64 {
    running.app.store.health(scope, dashboard_core::Subject::Connection, "c-pg").map(|h| h.use_count).unwrap_or(0)
}

// ---- tests

#[tokio::test(flavor = "multi_thread")]
async fn publish_list_subscribe_republish_unpublish() {
    if !live_pg() {
        return;
    }
    let dir = temp("flow");
    let pg = Cluster::start(&dir);
    pg.sql("create table lecturas (sensor text, valor int); insert into lecturas values ('a', 1), ('b', 2);");
    let running = server_with(&dir, true, |c| c.mapbox_public_token = Some("pk.server-public-0123456789".into())).await;
    let c = Client::new(&running);
    let iss = issuer().await;
    let owner = iss.token("owner-1", Some("duena@example.com"), Some("org-a"));
    let guest = iss.token("guest-1", Some("Lectora@Example.com"), Some("org-b"));

    let req = publish(board("select sensor, valor from lecturas order by sensor", true), vec![pg_connection("127.0.0.1", pg.port)], vec![pg_credential()]);
    let (status, share) = c.post("/api/shares", Some(&owner), req).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    assert_eq!(id.len(), 22);
    assert_eq!(share["url"], format!("https://trama.example.com/{id}"));
    assert_eq!((share["version"].as_i64(), share["access"].as_str()), (Some(1), Some("solo_yo")));
    assert_eq!(share["connections"].as_array().unwrap().len(), 1);
    let (again, conflict) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", pg.port)], vec![pg_credential()])).await;
    assert_eq!((again, conflict["error"]["code"].as_str(), conflict["error"]["details"]["shareId"].as_str()), (StatusCode::CONFLICT, Some("already_shared"), Some(id.as_str())));

    let (_, mine) = c.get("/api/shares?scope=mine", Some(&owner)).await;
    assert_eq!(mine["items"][0]["id"], id.as_str());
    assert_eq!(mine["items"][0]["role"], "propietario");
    assert!(mine["items"][0]["thumbnailUrl"].as_str().unwrap().starts_with(&format!("/api/view/{id}/thumbnail")));
    let (_, none) = c.get("/api/shares?scope=withMe", Some(&guest)).await;
    assert!(none["items"].as_array().unwrap().is_empty());
    let (status, _) = c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "emails": ["lectora@example.com"], "role": "lector" })).await;
    assert_eq!(status, StatusCode::OK);
    let (_, with_me) = c.get("/api/shares?scope=withMe", Some(&guest)).await;
    assert_eq!((with_me["items"][0]["id"].as_str(), with_me["items"][0]["role"].as_str()), (Some(id.as_str()), Some("lector")));

    let (status, view) = c.get(&format!("/api/view/{id}"), Some(&guest)).await;
    assert_eq!(status, StatusCode::OK, "{view}");
    assert_eq!((view["role"].as_str(), view["mapboxToken"].as_str(), view["board"]["id"].as_str()), (Some("lector"), Some("pk.server-public-0123456789"), Some("b_planta")));
    let thumb = c.http.get(format!("{}/api/view/{id}/thumbnail", c.base)).bearer_auth(&guest).send().await.unwrap();
    assert_eq!(thumb.headers()["content-type"], "image/png");
    assert_eq!(thumb.bytes().await.unwrap().as_ref(), PNG);

    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&guest)).await;
    let ready = events.until("ready", |n, _| n == "ready").await;
    assert_eq!((ready["version"].as_i64(), ready["queries"][0].as_str()), (Some(1), Some("q_1")));
    let live = events.until("two rows", |n, d| n == "update" && rows(d).len() == 2).await;
    assert_eq!((live["key"].as_str(), live["status"].as_str()), (Some("q_1"), Some("vivo")));
    assert_eq!(rows(&live)[1]["valor"], 2);

    let (status, next) = c.post(&format!("/api/shares/{id}/versions"), Some(&owner), publish(board("select sensor, valor * 10 as valor from lecturas where sensor = 'b'", false), vec![pg_connection("127.0.0.1", pg.port)], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{next}");
    assert_eq!(next["version"], 2);
    assert_eq!(next["connections"].as_array().unwrap().len(), 1);
    let switched = events.until("version 2", |n, _| n == "version").await;
    assert_eq!(switched["version"], 2);
    let fresh = events.until("the new rows", |n, d| n == "update" && rows(d).len() == 1).await;
    assert_eq!(rows(&fresh)[0]["valor"], 20);

    let scope = "t:org-a:u:owner-1".to_string();
    assert!(running.app.store.get_datasource(&scope, "c-pg").unwrap().is_some());
    let gone = c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}"), Some(&owner), None).await;
    assert_eq!(gone.0, StatusCode::NO_CONTENT);
    let revoked = events.until("revoked", |n, _| n == "revoked").await;
    assert_eq!(revoked["reason"], "unpublished");
    assert!(events.next().await.is_none(), "the stream ends after revoked");
    assert_eq!(c.get(&format!("/api/view/{id}"), Some(&guest)).await.0, StatusCode::NOT_FOUND);
    assert!(running.app.store.list_datasources(&scope).unwrap().is_empty());
    assert!(running.app.store.list_credentials(&scope).unwrap().is_empty(), "server copies of credentials are deleted");
    let actions = running.app.db.audit_actions(&id).unwrap();
    for a in ["publish", "invite", "view", "republish", "unpublish"] {
        assert!(actions.iter().any(|x| x == a), "{a} in {actions:?}");
    }
    running.stop().await;
    drop(pg);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn one_poller_serves_two_viewers_and_stops_after_they_leave() {
    if !live_pg() {
        return;
    }
    let dir = temp("poller");
    let pg = Cluster::start(&dir);
    pg.sql("create table t (v int); insert into t values (7);");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-2", None, Some("org-a"));
    let colleague = issuer().await.token("colleague-2", None, Some("org-a"));
    let mut req = publish(board("select v from t", false), vec![pg_connection("127.0.0.1", pg.port)], vec![pg_credential()]);
    req["access"] = "organizacion".into();
    let (status, share) = c.post("/api/shares", Some(&owner), req).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let scope = "t:org-a:u:owner-2";

    let mut a = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    let (_, ticket) = c.post(&format!("/api/view/{id}/ticket"), Some(&colleague), json!({})).await;
    let t = ticket["ticket"].as_str().unwrap();
    let mut b = c.events(&format!("/api/view/{id}/events?ticket={t}"), None).await;
    assert_eq!(c.http.get(format!("{}/api/view/{id}/events?ticket={t}", c.base)).send().await.unwrap().status(), StatusCode::UNAUTHORIZED, "a ticket is used once");
    for e in [&mut a, &mut b] {
        e.until("the row", |n, d| n == "update" && rows(d).len() == 1).await;
    }
    assert_eq!(running.app.hub.pollers(), 1);
    assert_eq!(running.app.hub.viewers(), 2);
    assert_eq!(use_count(&running, scope), 1, "one run serves both viewers");

    drop(a);
    drop(b);
    for _ in 0..50 {
        if running.app.hub.pollers() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!((running.app.hub.pollers(), running.app.hub.viewers()), (0, 0), "the poller stops after the grace period");
    let runs = use_count(&running, scope);
    tokio::time::sleep(Duration::from_secs(11)).await;
    assert_eq!(use_count(&running, scope), runs, "no runs without viewers");
    running.stop().await;
    drop(pg);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn access_matrix() {
    let dir = temp("access");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let iss = issuer().await;
    let owner = iss.token("owner-3", Some("owner3@example.com"), Some("org-a"));
    let invited = iss.token("invited-3", Some("invited3@example.com"), Some("org-z"));
    let colleague = iss.token("colleague-3", Some("colleague3@example.com"), Some("org-a"));
    let stranger = iss.token("stranger-3", Some("stranger3@example.com"), Some("org-z"));
    let unverified = iss.keys.mint(&json!({ "sub": "unverified-3", "email": "invited3@example.com", "email_verified": false, "org_id": "org-z" }), Duration::from_secs(600));
    let expired = iss.keys.mint(&json!({ "sub": "owner-3", "org_id": "org-a", "exp": chrono::Utc::now().timestamp() - 3600 }), Duration::from_secs(600));
    let wrong_audience = iss.keys.mint(&json!({ "sub": "owner-3", "org_id": "org-a", "aud": "another-api" }), Duration::from_secs(600));
    let wrong_issuer = iss.keys.mint(&json!({ "sub": "owner-3", "org_id": "org-a", "iss": "https://elsewhere.example.com/" }), Duration::from_secs(600));
    let other_key = DevIssuer::generate(&iss.url, AUDIENCE).mint(&json!({ "sub": "owner-3", "org_id": "org-a" }), Duration::from_secs(600));
    let b64 = |v: Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string());
    let payload = b64(json!({ "sub": "owner-3", "org_id": "org-a", "iss": iss.url, "aud": AUDIENCE, "exp": chrono::Utc::now().timestamp() + 600 }));
    let alg_none = format!("{}.{payload}.", b64(json!({ "alg": "none", "typ": "JWT" })));
    let hs256 = {
        let parts: Vec<&str> = owner.split('.').collect();
        format!("{}.{}.{}", b64(json!({ "alg": "HS256", "typ": "JWT", "kid": "trama-dev-1" })), parts[1], parts[2])
    };

    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "emails": ["invited3@example.com"], "role": "lector" })).await;
    let view = format!("/api/view/{id}");
    let status = |t: Option<String>| {
        let (c, view) = (&c, &view);
        async move { c.get(view, t.as_deref()).await.0 }
    };

    assert_eq!(status(Some(owner.clone())).await, StatusCode::OK);
    assert_eq!(status(Some(invited.clone())).await, StatusCode::OK);
    assert_eq!(status(Some(unverified.clone())).await, StatusCode::FORBIDDEN, "an unverified email does not match an invitation");
    assert_eq!(status(Some(colleague.clone())).await, StatusCode::FORBIDDEN, "solo_yo keeps the organisation out");
    assert_eq!(status(Some(stranger.clone())).await, StatusCode::FORBIDDEN);
    assert_eq!(status(None).await, StatusCode::UNAUTHORIZED);
    for bad in [&expired, &wrong_audience, &wrong_issuer, &other_key, &alg_none, &hs256, &"not-a-token".to_string()] {
        assert_eq!(status(Some(bad.clone())).await, StatusCode::UNAUTHORIZED, "{bad}");
        assert_eq!(c.get("/api/me", Some(bad)).await.0, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(c.get(&format!("/api/shares/{id}"), Some(&invited)).await.0, StatusCode::FORBIDDEN, "only the owner reads the share's settings");
    assert_eq!(c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}"), Some(&invited), None).await.0, StatusCode::FORBIDDEN);

    let access_path = format!("/api/shares/{id}/access");
    let set = |a: &str| c.call(reqwest::Method::PATCH, &access_path, Some(&owner), Some(json!({ "access": a })));
    assert_eq!(set("organizacion").await.0, StatusCode::OK);
    assert_eq!(status(Some(colleague.clone())).await, StatusCode::OK);
    assert_eq!(status(Some(stranger.clone())).await, StatusCode::FORBIDDEN);
    let (_, with_me) = c.get("/api/shares?scope=withMe", Some(&colleague)).await;
    assert_eq!(with_me["items"][0]["id"], id.as_str());
    let mut watching = c.events(&format!("/api/view/{id}/events"), Some(&colleague)).await;
    watching.until("ready", |n, _| n == "ready").await;

    assert_eq!(set("enlace").await.0, StatusCode::OK);
    let (code, public) = c.get(&view, None).await;
    assert_eq!((code, public["role"].as_str()), (StatusCode::OK, Some("publico")));
    assert_eq!(status(Some(stranger.clone())).await, StatusCode::OK);
    assert_eq!(status(Some(expired.clone())).await, StatusCode::OK, "a link share reads a failed token as no session");
    let (_, with_me) = c.get("/api/shares?scope=withMe", Some(&stranger)).await;
    assert!(with_me["items"].as_array().unwrap().is_empty(), "a link share is not listed for strangers");

    assert_eq!(set("solo_yo").await.0, StatusCode::OK);
    let cut = watching.until("revoked", |n, _| n == "revoked").await;
    assert_eq!(cut["reason"], "access", "a viewer who lost access is cut off");
    assert_eq!(status(None).await, StatusCode::UNAUTHORIZED);
    let removed = c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}/invites/invited3@example.com"), Some(&owner), None).await;
    assert_eq!(removed.0, StatusCode::OK);
    assert_eq!(status(Some(invited.clone())).await, StatusCode::FORBIDDEN);
    assert_eq!(set("cualquiera").await.0, StatusCode::BAD_REQUEST);
    assert!(running.app.db.audit_actions(&id).unwrap().iter().filter(|a| *a == "access").count() >= 3);
    let mut open = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    open.until("ready", |n, _| n == "ready").await;
    tokio::time::timeout(Duration::from_secs(10), running.stop()).await.expect("shutdown ends open event streams");
    assert_eq!(open.until("revoked", |n, _| n == "revoked").await["reason"], "shutdown");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn rejects_connections_that_cannot_be_shared() {
    let dir = temp("reject");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-4", Some("owner4@example.com"), Some("org-a"));
    let code = |v: &Value| v["error"]["code"].as_str().unwrap_or_default().to_string();
    let try_publish = |req: Value| {
        let (c, owner) = (&c, &owner);
        async move {
            let (status, body) = c.post("/api/shares", Some(owner), req).await;
            assert_ne!(status, StatusCode::CREATED, "{body}");
            body
        }
    };
    let pg = || pg_connection("127.0.0.1", free_port());
    let cred = pg_credential;

    let sqlite = json!({ "id": "c-pg", "connection": { "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": "/tmp/x.db" } } });
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![sqlite], vec![])).await), "sqlite_not_publishable");
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![pg_connection("10.20.30.40", 5432)], vec![cred()])).await), "private_address");
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![pg_connection("169.254.169.254", 5432)], vec![cred()])).await), "private_address");
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![pg_connection("nothing.invalid", 5432)], vec![cred()])).await), "host_unresolvable");
    let mut ca = pg();
    ca["connection"]["settings"]["caCert"] = "/etc/ssl/ca.pem".into();
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![ca], vec![cred()])).await), "ca_cert_not_publishable");
    let bq = json!({ "id": "c-pg", "connection": { "name": "BQ", "type": "BIGQUERY", "isActive": true, "target": "p.d", "credentialRef": "cred-pg" } });
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![bq], vec![json!({ "ref": "cred-pg", "credential": { "kind": "BEARER", "token": SECRET } })])).await), "connection_type_not_publishable");
    let mapbox = json!({ "id": "c-map", "connection": { "name": "Mapas", "type": "MAPBOX", "isActive": true, "credentialRef": "cred-map" } });
    let public_map = json!({ "ref": "cred-map", "credential": { "kind": "API_KEY_QUERY", "param": "access_token", "value": "pk.public-0123456789" } });
    let refused = try_publish(publish(board("select 1 as v", true), vec![pg(), mapbox], vec![cred(), public_map])).await;
    assert_eq!((code(&refused).as_str(), refused["error"]["details"]["connectionId"].as_str()), ("connection_type_not_publishable", Some("c-map")), "Mapbox is never uploaded");
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![], vec![])).await), "connection_not_listed");
    let mut mismatch = publish(board("select 1 as v", false), vec![pg()], vec![cred()]);
    mismatch["confirm"]["connectionIds"] = json!([]);
    assert_eq!(code(&try_publish(mismatch).await), "upload_list_mismatch");
    let mut hidden_cred = publish(board("select 1 as v", false), vec![pg()], vec![cred()]);
    hidden_cred["confirm"]["credentialRefs"] = json!(["cred-pg", "cred-other"]);
    assert_eq!(code(&try_publish(hidden_cred).await), "upload_list_mismatch");
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![pg()], vec![])).await), "credential_not_listed");
    let other = json!({ "id": "c-other", "connection": { "name": "Otra", "type": "POSTGRESQL", "isActive": true, "settings": { "host": "127.0.0.1", "port": 5432, "database": "postgres", "tls": "disable" } } });
    assert_eq!(code(&try_publish(publish(board("select 1 as v", false), vec![pg(), other], vec![cred()])).await), "connection_unused");
    let mut broken = board("select 1 as v", false);
    broken["queries"]["q_1"]["refresh"]["everySeconds"] = 1.into();
    let body = try_publish(publish(broken, vec![pg()], vec![cred()])).await;
    assert_eq!((code(&body).as_str(), body["error"]["details"]["field"].as_str()), ("invalid_board", Some("queries.q_1.refresh.everySeconds")));
    let mut with_image = board("select 1 as v", false);
    with_image["nodes"]["n_t"]["spec"]["text"] = format!("![x](asset:{})", trama_board::assets::name_of(PNG).unwrap()).into();
    assert_eq!(code(&try_publish(publish(with_image.clone(), vec![pg()], vec![cred()])).await), "asset_missing");
    let name = trama_board::assets::name_of(PNG).unwrap();
    let wrong_name = c.http.put(format!("{}/api/assets/{}", c.base, name.replace(".png", ".gif"))).bearer_auth(&owner).body(PNG.to_vec()).send().await.unwrap();
    assert_eq!(wrong_name.status(), StatusCode::BAD_REQUEST);
    let up = c.http.put(format!("{}/api/assets/{name}", c.base)).bearer_auth(&owner).body(PNG.to_vec()).send().await.unwrap();
    assert_eq!(up.status(), StatusCode::CREATED);
    let (status, share) = c.post("/api/shares", Some(&owner), publish(with_image, vec![pg()], vec![cred()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let image = c.http.get(format!("{}/api/view/{}/assets/{name}", c.base, share["id"].as_str().unwrap())).bearer_auth(&owner).send().await.unwrap();
    assert_eq!((image.status(), image.headers()["content-type"].to_str().unwrap()), (StatusCode::OK, "image/png"));
    let too_big = c.http.post(format!("{}/api/shares", c.base)).bearer_auth(&owner).body(vec![b' '; 17 * 1024 * 1024]).header("content-type", "application/json").send().await.unwrap();
    assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);
    running.stop().await;

    let strict = server(&temp("strict"), false).await;
    let c = Client::new(&strict);
    let (_, body) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("localhost", 5432)], vec![pg_credential()])).await;
    assert_eq!(code(&body), "private_address", "loopback needs TRAMA_ALLOW_NETWORKS");
    strict.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_secret_is_in_no_response_log_or_plain_file() {
    let dir = temp("secret");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-5", Some("owner5@example.com"), Some("org-a"));
    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED);
    let id = share["id"].as_str().unwrap().to_string();
    assert_eq!(share["connections"][0]["credential"]["ref"], "cred-pg");
    assert!(share["connections"][0]["credential"].get("preview").is_none());
    for path in ["/api/me".to_string(), "/api/info".into(), "/api/connections".into(), "/api/shares?scope=mine".into(), format!("/api/shares/{id}"), format!("/api/view/{id}")] {
        let (status, _) = c.get(&path, Some(&owner)).await;
        assert_eq!(status, StatusCode::OK, "{path}");
    }
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    let failed = events.until("a failed run", |n, d| n == "update" && d.get("error").is_some()).await;
    assert!(!failed.to_string().contains(SECRET));
    drop(events);
    let (status, _) = c.post(&format!("/api/shares/{id}/versions"), Some(&owner), publish(board("select 2 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED);
    running.stop().await;

    let text = String::from_utf8_lossy(&logs().0.lock().unwrap()).to_string();
    assert!(text.contains("audit"), "logs were captured");
    assert!(!text.contains(SECRET), "a log line carries the secret");
    for entry in walk(&dir.join("data")) {
        let Ok(bytes) = std::fs::read(&entry) else { continue };
        assert!(!bytes.windows(SECRET.len()).any(|w| w == SECRET.as_bytes()), "{} holds the secret in plain text", entry.display());
    }
    let _ = std::fs::remove_dir_all(&dir);
}

fn walk(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(walk(&p));
        } else {
            out.push(p);
        }
    }
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn cors_and_security_headers() {
    let dir = temp("headers");
    std::fs::create_dir_all(dir.join("viewer")).unwrap();
    std::fs::write(dir.join("viewer").join("index.html"), "<!doctype html><title>Visor</title>").unwrap();
    let viewer_dir = dir.join("viewer");
    let running = server_with(&dir, true, |c| {
        c.cors_origins = vec!["https://viewer.example.com".into()];
        c.static_dir = Some(viewer_dir);
    })
    .await;
    let c = Client::new(&running);
    let preflight = |origin: &'static str| {
        c.http
            .request(reqwest::Method::OPTIONS, format!("{}/api/shares", c.base))
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "authorization,content-type")
            .send()
    };
    let ok = preflight("https://viewer.example.com").await.unwrap();
    assert_eq!(ok.headers()["access-control-allow-origin"], "https://viewer.example.com");
    let other = preflight("https://evil.example.com").await.unwrap();
    assert!(other.headers().get("access-control-allow-origin").is_none());
    let api = c.http.get(format!("{}/healthz", c.base)).send().await.unwrap();
    let h = api.headers();
    assert_eq!((h["x-content-type-options"].to_str().unwrap(), h["cache-control"].to_str().unwrap()), ("nosniff", "no-store"));
    assert!(h["content-security-policy"].to_str().unwrap().starts_with("default-src 'none'"));
    assert_eq!(h["strict-transport-security"], "max-age=31536000");
    let missing = c.get("/api/nothing", None).await;
    assert_eq!((missing.0, missing.1["error"]["code"].as_str()), (StatusCode::NOT_FOUND, Some("not_found")));
    let page = c.http.get(format!("{}/0123456789abcdefABCDEF", c.base)).send().await.unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert!(page.headers()["content-security-policy"].to_str().unwrap().contains("script-src 'self'"));
    assert!(page.text().await.unwrap().contains("Visor"));
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn viewers_get_the_board_without_statements_or_connections() {
    let dir = temp("stripped");
    std::fs::create_dir_all(dir.join("viewer")).unwrap();
    std::fs::write(dir.join("viewer").join("index.html"), "<!doctype html><title>Visor</title>").unwrap();
    let viewer_dir = dir.join("viewer");
    let running = server_with(&dir, true, |c| {
        c.static_dir = Some(viewer_dir);
        c.mapbox_public_token = Some("pk.server-public-0123456789".into());
    })
    .await;
    let c = Client::new(&running);
    let iss = issuer().await;
    let owner = iss.token("owner-7", Some("owner7@example.com"), Some("org-a"));
    let guest = iss.token("guest-7", Some("guest7@example.com"), Some("org-b"));
    let statement = "select sensor_secreto, valor from tabla_privada where planta = :planta";
    let mut doc = board(statement, true);
    doc["queries"]["q_1"]["parameters"] = json!([{ "name": "planta", "type": "string", "required": true, "value": "valor-oculto" }]);
    doc["queries"]["q_1"]["title"] = "Lecturas".into();
    let (status, share) = c.post("/api/shares", Some(&owner), publish(doc, vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "emails": ["guest7@example.com"], "role": "lector" })).await;

    for token in [&guest, &owner] {
        let res = c.http.get(format!("{}/api/view/{id}", c.base)).bearer_auth(token).send().await.unwrap();
        let text = res.text().await.unwrap();
        for hidden in ["sensor_secreto", "tabla_privada", "valor-oculto", "c-pg", "127.0.0.1", "Sensores"] {
            assert!(!text.contains(hidden), "the viewer document carries {hidden}: {text}");
        }
        let view: Value = serde_json::from_str(&text).unwrap();
        let q = &view["board"]["queries"]["q_1"];
        assert_eq!((q["title"].as_str(), q["kind"].as_str(), q["refresh"]["everySeconds"].as_i64(), q["connectionId"].as_str()), (Some("Lecturas"), Some("SQL"), Some(10), Some("")));
        assert_eq!(q["parameters"], json!([]));
        assert!(q.get("statement").is_none());
    }
    let (status, published) = c.get(&format!("/api/shares/{id}/board"), Some(&owner)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(published["queries"]["q_1"]["statement"], statement, "the owner reads the document as published");
    assert_eq!(c.get(&format!("/api/shares/{id}/board"), Some(&guest)).await.0, StatusCode::FORBIDDEN);

    let (_, mine) = c.get("/api/shares?scope=mine&boardId=b_planta", Some(&owner)).await;
    assert_eq!((mine["items"][0]["id"].as_str(), mine["items"][0]["boardId"].as_str()), (Some(id.as_str()), Some("b_planta")));
    let (_, other) = c.get("/api/shares?scope=mine&boardId=b_otra", Some(&owner)).await;
    assert!(other["items"].as_array().unwrap().is_empty());
    let (_, with_me) = c.get("/api/shares?scope=withMe", Some(&guest)).await;
    assert!(with_me["items"][0].get("boardId").is_none(), "a viewer does not learn the owner's local board id");

    let csp = |path: String| {
        let c = &c;
        async move { c.http.get(format!("{}{path}", c.base)).send().await.unwrap().headers()["content-security-policy"].to_str().unwrap().to_string() }
    };
    let with_map = csp(format!("/{id}")).await;
    assert!(with_map.contains("https://api.mapbox.com") && with_map.contains("worker-src blob:"), "{with_map}");
    let plain = csp("/0123456789abcdefABCDEF".into()).await;
    assert!(!plain.contains("mapbox") && plain.contains("connect-src 'self';"), "{plain}");
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&guest)).await;
    let failed = events.until("a failed run", |n, d| n == "update" && d.get("error").is_some()).await;
    assert_eq!(failed["error"]["message"], "El servidor no alcanza la base de datos.", "{failed}");
    assert!(failed["error"].get("detail").is_none() && !failed.to_string().contains("127.0.0.1"), "{failed}");
    drop(events);
    let (_, info) = c.get("/api/info", None).await;
    assert!(info["login"].is_null());
    assert_eq!(info["allowNetworks"], json!(["127.0.0.0/8"]), "the desktop checks hosts against the same ranges");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn mapbox_comes_from_the_server_configuration() {
    let dir = temp("mapbox");
    let secret = Config::defaults(dir.join("x"));
    let mut secret = secret;
    secret.bind = "127.0.0.1:0".parse().unwrap();
    secret.dev_auth = true;
    secret.secret_key = Some("k".repeat(40));
    secret.mapbox_public_token = Some("sk.secret-0123456789".into());
    assert!(trama_server::start(secret, None).await.err().unwrap().contains("TRAMA_MAPBOX_PUBLIC_TOKEN"), "a secret token is refused at start");

    let viewer_dir = dir.join("viewer");
    std::fs::create_dir_all(&viewer_dir).unwrap();
    std::fs::write(viewer_dir.join("index.html"), "<!doctype html><title>Visor</title>").unwrap();
    let running = server_with(&dir, true, |c| c.static_dir = Some(viewer_dir)).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-8", Some("owner8@example.com"), Some("org-a"));
    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", true), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let (_, view) = c.get(&format!("/api/view/{id}"), Some(&owner)).await;
    assert!(view["mapboxToken"].is_null(), "without a configured token maps have no tiles");
    let page = c.http.get(format!("{}/{id}", c.base)).send().await.unwrap();
    assert!(!page.headers()["content-security-policy"].to_str().unwrap().contains("mapbox"));

    let scope = "t:org-a:u:owner-8";
    let actor = dashboard_core::Actor::agent("Compartir", None);
    running.app.store.put_credential(scope, "cred-map", &json!({ "kind": "API_KEY_QUERY", "param": "access_token", "value": "pk.old-0123456789" }), &actor).unwrap();
    running.app.store.put_datasource(scope, "c-map", &json!({ "name": "Mapas", "type": "MAPBOX", "isActive": true, "credentialRef": "cred-map" }), &actor).unwrap();
    let (_, detail) = c.get(&format!("/api/shares/{id}"), Some(&owner)).await;
    assert_eq!(detail["connections"].as_array().unwrap().len(), 1, "a Mapbox connection uploaded earlier is not listed: {detail}");
    let (_, mine) = c.get("/api/connections", Some(&owner)).await;
    assert!(mine["items"].as_array().unwrap().iter().all(|x| x["type"] != "MAPBOX"));
    let (status, _) = c.post(&format!("/api/shares/{id}/versions"), Some(&owner), publish(board("select 2 as v", true), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(running.app.store.get_datasource(scope, "c-map").unwrap().is_none(), "a republish removes it");
    assert!(running.app.store.list_credentials(scope).unwrap().iter().all(|x| x.reference != "cred-map"));
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn team_invitations_and_the_directory() {
    let dir = temp("teams");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let iss = issuer().await;
    let owner = iss.token("owner-9", Some("owner9@example.com"), Some("org-a"));
    let member = iss.token_with("member-9", Some("miembro9@example.com"), Some("org-a"), json!({ "teams": ["operaciones", "ventas"], "name": "Miembro Nueve" }));
    let outsider = iss.token_with("outsider-9", Some("fuera9@example.com"), Some("org-z"), json!({ "teams": ["operaciones"] }));
    let colleague = iss.token("colleague-9", Some("colega9@example.com"), Some("org-a"));

    let (_, me) = c.get("/api/me", Some(&member)).await;
    assert_eq!(me["teams"], json!(["operaciones", "ventas"]));
    let mut req = publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()]);
    req["invites"] = json!({ "emails": ["Invitada9@example.com"], "teams": [] });
    let (status, share) = c.post("/api/shares", Some(&owner), req).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    assert_eq!(share["invites"], json!([{ "type": "email", "email": "invitada9@example.com", "role": "lector", "invitedAt": share["invites"][0]["invitedAt"] }]), "invites go with the first publish");
    let id = share["id"].as_str().unwrap().to_string();
    let view = format!("/api/view/{id}");
    assert_eq!(c.get(&view, Some(&member)).await.0, StatusCode::FORBIDDEN);

    let (_, found) = c.get("/api/directory?q=miem", Some(&owner)).await;
    assert_eq!(found["items"], json!([{ "type": "person", "email": "miembro9@example.com", "name": "Miembro Nueve" }]));
    let (_, teams) = c.get("/api/directory?q=opera", Some(&owner)).await;
    assert_eq!(teams["items"], json!([{ "type": "team", "id": "operaciones", "name": "operaciones", "members": 1 }]));
    let (_, recent) = c.get("/api/directory", Some(&owner)).await;
    assert_eq!(recent["items"][0]["email"], "invitada9@example.com", "an empty query lists recent invitees");
    assert!(c.get("/api/directory?q=fuera", Some(&owner)).await.1["items"].as_array().unwrap().is_empty(), "other tenants stay out");

    let (status, detail) = c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "teams": ["operaciones"], "role": "lector" })).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["invites"][1]["type"], "team");
    assert_eq!(detail["invites"][1]["team"], "operaciones");
    assert_eq!(c.get(&view, Some(&member)).await.0, StatusCode::OK, "a member of an invited team opens the board");
    assert_eq!(c.get(&view, Some(&outsider)).await.0, StatusCode::FORBIDDEN, "the same team id in another tenant does not");
    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::FORBIDDEN);
    let (_, with_me) = c.get("/api/shares?scope=withMe", Some(&member)).await;
    assert_eq!(with_me["items"][0]["id"], id.as_str());
    assert!(c.get("/api/shares?scope=withMe", Some(&outsider)).await.1["items"].as_array().unwrap().is_empty());
    let (_, mine) = c.get("/api/shares?scope=mine", Some(&owner)).await;
    assert_eq!(mine["items"][0]["access"]["invites"], 2);
    let bad = c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "teams": [" "], "role": "lector" })).await;
    assert_eq!(bad.0, StatusCode::BAD_REQUEST);

    let mut watching = c.events(&format!("/api/view/{id}/events"), Some(&member)).await;
    watching.until("ready", |n, _| n == "ready").await;
    let removed = c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}/teams/operaciones"), Some(&owner), None).await;
    assert_eq!(removed.0, StatusCode::OK);
    assert_eq!(watching.until("revoked", |n, _| n == "revoked").await["reason"], "access");
    assert_eq!(c.get(&view, Some(&member)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}/teams/operaciones"), Some(&owner), None).await.0, StatusCode::NOT_FOUND);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}
