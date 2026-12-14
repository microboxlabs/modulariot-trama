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
    config.oidc_audience = vec![AUDIENCE.into()];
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
async fn connections_the_server_cannot_run_keep_the_desktop_rows() {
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
    let desktop_only = |req: Value| {
        let (c, owner) = (&c, &owner);
        async move {
            let (status, share) = c.post("/api/shares", Some(owner), req).await;
            assert_eq!(status, StatusCode::CREATED, "{share}");
            assert_eq!((share["desktopQueries"].clone(), share["connections"].clone()), (json!(["q_1"]), json!([])), "{share}");
            let id = share["id"].as_str().unwrap().to_string();
            let (status, _) = c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}"), Some(owner), None).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
        }
    };
    let pg = || pg_connection("127.0.0.1", free_port());
    let cred = pg_credential;

    let sqlite = json!({ "id": "c-pg", "connection": { "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": "/tmp/x.db" } } });
    desktop_only(publish(board("select 1 as v", false), vec![sqlite], vec![])).await;
    desktop_only(publish(board("select 1 as v", false), vec![pg_connection("10.20.30.40", 5432)], vec![cred()])).await;
    desktop_only(publish(board("select 1 as v", false), vec![pg_connection("169.254.169.254", 5432)], vec![cred()])).await;
    desktop_only(publish(board("select 1 as v", false), vec![pg_connection("nothing.invalid", 5432)], vec![cred()])).await;
    let mut ca = pg();
    ca["connection"]["settings"]["caCert"] = "/etc/ssl/ca.pem".into();
    desktop_only(publish(board("select 1 as v", false), vec![ca], vec![cred()])).await;
    desktop_only(publish(board("select 1 as v", false), vec![], vec![])).await;
    let mut on_session = board("select 1 as v", false);
    on_session["queries"]["q_1"] = json!({ "connectionId": "modulariot", "kind": "HTTP_GET", "path": "control-tower/map/positions", "parameters": [], "refresh": { "everySeconds": 30 } });
    desktop_only(publish(on_session.clone(), vec![], vec![])).await;
    let uploaded = json!({ "id": "modulariot", "connection": { "name": "ModularIoT", "type": "MODULARIOT", "isActive": true } });
    desktop_only(publish(on_session, vec![uploaded], vec![])).await;
    assert!(running.app.store.list_credentials("t:org-a:u:owner-4").unwrap().is_empty(), "a credential of a connection the server does not run is not stored");
    let mapbox = json!({ "id": "c-map", "connection": { "name": "Mapas", "type": "MAPBOX", "isActive": true, "credentialRef": "cred-map" } });
    let public_map = json!({ "ref": "cred-map", "credential": { "kind": "API_KEY_QUERY", "param": "access_token", "value": "pk.public-0123456789" } });
    let refused = try_publish(publish(board("select 1 as v", true), vec![pg(), mapbox], vec![cred(), public_map])).await;
    assert_eq!((code(&refused).as_str(), refused["error"]["details"]["connectionId"].as_str()), ("connection_unused", Some("c-map")), "Mapbox is never uploaded");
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
    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("localhost", 5432)], vec![pg_credential()])).await;
    assert_eq!((status, share["desktopQueries"].clone()), (StatusCode::CREATED, json!(["q_1"])), "loopback without TRAMA_ALLOW_NETWORKS stays on the desktop");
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
async fn the_viewer_shell_answers_only_its_own_paths() {
    let dir = temp("viewer-paths");
    let viewer_dir = dir.join("viewer");
    std::fs::create_dir_all(viewer_dir.join("assets")).unwrap();
    for (name, body) in [("index.html", "<!doctype html><title>Visor</title>"), ("assets/app-1.js", "console.log(1)"), ("assets/app-1.css", "body{}"), ("favicon.svg", "<svg/>"), (".env", "SECRETO=1")] {
        std::fs::write(viewer_dir.join(name), body).unwrap();
    }
    let running = server_with(&dir, true, |c| {
        c.static_dir = Some(viewer_dir);
        c.rate_per_ip = 2;
    })
    .await;
    let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    let get = |path: &str| http.get(format!("http://{}{path}", running.addr)).send();

    let shell = ["/", "/0123456789abcdefABCDEF", "/auth/callback", "/auth/signed-out"];
    for path in shell {
        let res = get(path).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        let h = res.headers();
        assert_eq!(h["content-type"], "text/html; charset=utf-8", "{path}");
        assert!(h["content-security-policy"].to_str().unwrap().contains("script-src 'self'"), "{path}");
        assert_eq!((h["x-frame-options"].to_str().unwrap(), h["x-content-type-options"].to_str().unwrap()), ("DENY", "nosniff"));
        assert!(res.text().await.unwrap().contains("Visor"), "{path}");
    }
    tokio::time::sleep(Duration::from_secs(2)).await;
    for (path, kind) in [("/assets/app-1.js", "text/javascript"), ("/assets/app-1.css", "text/css"), ("/favicon.svg", "image/svg+xml")] {
        let res = get(path).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        assert!(res.headers()["content-type"].to_str().unwrap().starts_with(kind), "{path}: {:?}", res.headers()["content-type"]);
        assert!(res.headers()["content-security-policy"].to_str().unwrap().contains("script-src 'self'"), "{path}");
        assert!(!res.text().await.unwrap().contains("Visor"), "{path}");
    }

    let unknown = ["/.env", "/wp-login.php", "/admin", "/.git/config", "/abc", "/0123456789abcdefABCDEF/x", "/0123456789abcdefABCDE", "/assets/missing.js", "/assets/", "/assets/..%2f.env", "/%2e%2e/%2e%2e/etc/passwd", "/auth/other", "/auth/callback/x", "/dev/token", "/telemetria.html", "/descargar.html"];
    for chunk in unknown.chunks(3) {
        tokio::time::sleep(Duration::from_secs(2)).await;
        for path in chunk {
            let res = get(path).await.unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
            let h = res.headers();
            assert_eq!((h["cache-control"].to_str().unwrap(), h["content-type"].to_str().unwrap()), ("no-store", "text/plain; charset=utf-8"), "{path}");
            assert_eq!(h["x-content-type-options"], "nosniff");
            let body = res.text().await.unwrap();
            assert!(!body.contains("Visor") && !body.contains("SECRETO"), "{path}: {body}");
        }
    }
    let api = get("/api/nothing").await.unwrap();
    assert_eq!((api.status(), api.headers()["cache-control"].to_str().unwrap()), (StatusCode::NOT_FOUND, "no-store"));
    assert_eq!(api.json::<Value>().await.unwrap()["error"]["code"], "not_found");

    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut statuses = Vec::new();
    for _ in 0..8 {
        statuses.push(get("/wp-admin/setup-config.php").await.unwrap().status());
    }
    assert!(statuses.contains(&StatusCode::TOO_MANY_REQUESTS), "unknown paths are rate limited: {statuses:?}");
    running.stop().await;

    let text = String::from_utf8_lossy(&logs().0.lock().unwrap()).to_string();
    let lines = |path: &str| text.lines().filter(|l| l.contains("finished processing request") && l.contains(&format!("path={path}}}"))).map(String::from).collect::<Vec<_>>();
    let probe = lines("/wp-login.php");
    assert!(!probe.is_empty() && probe.iter().all(|l| l.contains("DEBUG")), "{probe:?}");
    let page = lines("/auth/signed-out");
    assert!(!page.is_empty() && page.iter().all(|l| l.contains("INFO")), "{page:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_public_site_answers_the_root_next_to_the_viewer() {
    let dir = temp("site");
    let (viewer_dir, site_dir) = (dir.join("viewer"), dir.join("site-out"));
    std::fs::create_dir_all(viewer_dir.join("assets")).unwrap();
    std::fs::create_dir_all(site_dir.join("site/media")).unwrap();
    for (name, body) in [("index.html", "<!doctype html><title>Visor</title>"), ("assets/app-1.js", "console.log('visor')")] {
        std::fs::write(viewer_dir.join(name), body).unwrap();
    }
    for (name, body) in [("index.html", "<!doctype html><title>Sitio</title>"), ("robots.txt", "User-agent: *\n"), ("site/app-1.css", "body{}"), ("site/media/clip.mp4", "0123456789"), ("assets/app-1.js", "console.log('sitio')")] {
        if let Some(parent) = site_dir.join(name).parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(site_dir.join(name), body).unwrap();
    }
    std::fs::write(site_dir.join("payment.html"), "<!doctype html><title>Pago</title>").unwrap();
    std::fs::write(site_dir.join("download.html"), "<!doctype html><title>Descargas</title>").unwrap();
    std::fs::write(site_dir.join("account.html"), "<!doctype html><title>Cuenta</title>").unwrap();
    std::fs::write(site_dir.join("telemetry.html"), "<!doctype html><title>Datos de uso</title>").unwrap();
    let site = site_dir.clone();
    let running = server_with(&dir, true, |c| {
        c.static_dir = Some(viewer_dir);
        c.site_dir = Some(site);
    })
    .await;
    let c = Client::new(&running);
    let get = |path: &str| c.http.get(format!("{}{path}", c.base)).send();

    let home = get("/").await.unwrap();
    assert_eq!(home.status(), StatusCode::OK);
    let h = home.headers();
    assert_eq!((h["content-type"].to_str().unwrap(), h["cache-control"].to_str().unwrap()), ("text/html; charset=utf-8", "no-cache"));
    let home_policy = h["content-security-policy"].to_str().unwrap();
    assert!(home_policy.contains("script-src 'self'"));
    assert!(!home_policy.contains("sdk.mercadopago.com"));
    assert!(home.text().await.unwrap().contains("Sitio"));

    let payment = get("/payment.html").await.unwrap();
    assert_eq!(payment.status(), StatusCode::OK);
    let h = payment.headers();
    let policy = h["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("https://sdk.mercadopago.com"));
    assert!(policy.contains("frame-ancestors 'none'"));
    assert!(policy.contains("worker-src 'none'"));
    assert_eq!(h["referrer-policy"], "strict-origin");
    assert_eq!(h["cross-origin-opener-policy"], "same-origin");
    assert!(payment.text().await.unwrap().contains("Pago"));

    let account = get("/account.html").await.unwrap();
    assert_eq!(account.status(), StatusCode::OK);
    let h = account.headers();
    let policy = h["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("connect-src 'self' https://*.modulariot.com"), "{policy}");
    assert!(!policy.contains("mercadopago"), "{policy}");
    assert!(policy.contains("frame-ancestors 'none'"));
    assert_eq!(h["referrer-policy"], "strict-origin");
    assert!(account.text().await.unwrap().contains("Cuenta"));

    let no_redirects = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    for (from, to) in [
        ("/descargar.html", "/download.html"),
        ("/descargar.html?utm_source=correo", "/download.html?utm_source=correo"),
        ("/telemetria.html", "/telemetry.html"),
        ("/telemetria.html?from=app&v=0.1.2", "/telemetry.html?from=app&v=0.1.2"),
    ] {
        let moved = no_redirects.get(format!("{}{from}", c.base)).send().await.unwrap();
        assert_eq!(moved.status(), StatusCode::PERMANENT_REDIRECT, "{from}");
        assert_eq!(moved.headers()["location"], to, "{from}");
        assert_eq!(moved.headers()["referrer-policy"], "strict-origin", "{from}");
    }
    assert!(get("/descargar.html").await.unwrap().text().await.unwrap().contains("Descargas"));
    let telemetry = get("/telemetria.html?from=test").await.unwrap();
    assert_eq!((telemetry.status(), telemetry.url().path(), telemetry.url().query()), (StatusCode::OK, "/telemetry.html", Some("from=test")));
    assert!(telemetry.text().await.unwrap().contains("Datos de uso"));
    assert_eq!(get("/pagar.html").await.unwrap().status(), StatusCode::NOT_FOUND);

    for path in ["/0123456789abcdefABCDEF", "/auth/callback", "/auth/signed-out"] {
        assert!(get(path).await.unwrap().text().await.unwrap().contains("Visor"), "{path}");
    }
    for (path, kind, body) in [("/robots.txt", "text/plain", "User-agent"), ("/site/app-1.css", "text/css", "body{}"), ("/site/media/clip.mp4", "video/mp4", "0123456789"), ("/assets/app-1.js", "text/javascript", "visor")] {
        let res = get(path).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        assert!(res.headers()["content-type"].to_str().unwrap().starts_with(kind), "{path}: {:?}", res.headers()["content-type"]);
        assert!(res.text().await.unwrap().contains(body), "{path}");
    }
    let part = c.http.get(format!("{}/site/media/clip.mp4", c.base)).header("range", "bytes=2-5").send().await.unwrap();
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.text().await.unwrap(), "2345");
    for path in ["/site/missing.css", "/site/", "/site/.env"] {
        assert_eq!(get(path).await.unwrap().status(), StatusCode::NOT_FOUND, "{path}");
    }

    std::fs::remove_file(site_dir.join("index.html")).unwrap();
    assert!(get("/").await.unwrap().text().await.unwrap().contains("Visor"), "without a site page the viewer answers /");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_desktop_sign_in_page_keeps_its_query_out_of_the_logs() {
    let dir = temp("desktop-callback");
    let viewer_dir = dir.join("viewer");
    std::fs::create_dir_all(&viewer_dir).unwrap();
    std::fs::write(viewer_dir.join("index.html"), "<!doctype html><title>Visor</title>").unwrap();
    let running = server_with(&dir, true, |c| c.static_dir = Some(viewer_dir)).await;
    let c = Client::new(&running);
    let (code, state) = ("Cod3-desktop-9f2e71", "St4te-desktop-0b8c35");

    let res = c.http.get(format!("{}/desktop/callback?code={code}&state={state}", c.base)).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let h = res.headers();
    assert_eq!(h["content-type"], "text/html; charset=utf-8");
    assert_eq!((h["cache-control"].to_str().unwrap(), h["referrer-policy"].to_str().unwrap(), h["x-content-type-options"].to_str().unwrap()), ("no-store", "no-referrer", "nosniff"));
    assert_eq!(h["content-security-policy"].to_str().unwrap(), trama_server::desktop::POLICY.as_str());
    let page = res.text().await.unwrap();
    assert!(page.contains("Volviendo a Trama") && page.contains("Abrir Trama") && page.contains("com.microboxlabs.trama://callback"));
    assert!(!page.contains(code) && !page.contains(state) && !page.contains("Visor"));

    let share = c.http.get(format!("{}/0123456789abcdefABCDEF", c.base)).send().await.unwrap();
    assert_eq!(share.status(), StatusCode::OK);
    assert!(share.text().await.unwrap().contains("Visor"));
    for path in ["/desktop", "/desktop/callback/x"] {
        assert_eq!(c.http.get(format!("{}{path}", c.base)).send().await.unwrap().status(), StatusCode::NOT_FOUND, "{path}");
    }
    running.stop().await;

    let text = String::from_utf8_lossy(&logs().0.lock().unwrap()).to_string();
    assert!(text.lines().any(|l| l.contains("finished processing request") && l.contains("path=/desktop/callback}")), "the request is logged by path");
    let leaks: Vec<&str> = text.lines().filter(|l| l.contains(code) || l.contains(state)).collect();
    assert!(leaks.is_empty(), "{leaks:?}");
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

// ---- platform

const TEAM_OPS: &str = "6f1c2a1e-0000-4000-8000-000000000001";
const TEAM_OTHER: &str = "6f1c2a1e-0000-4000-8000-000000000002";

#[derive(Default)]
struct FakeOrg {
    name: String,
    members: Vec<(String, String)>,
    teams: Vec<(String, String, Vec<String>)>,
}

/// The platform's org, access, members and teams routes with the shapes of the modulith's DTOs.
#[derive(Default)]
struct Fake {
    orgs: std::collections::BTreeMap<String, FakeOrg>,
    down: bool,
    /// When set, `/me/scopes` answers `403` with this body.
    scopes_refused: Option<Value>,
    /// `products/trama/plan` answers by organisation; an organisation without one answers `404`.
    plans: std::collections::BTreeMap<String, Value>,
    calls: Vec<(String, String)>,
}

type FakeState = Arc<Mutex<Fake>>;

fn email_of(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    claims["email"].as_str().map(str::to_string)
}

fn fake_reply(state: &FakeState, headers: &axum::http::HeaderMap, path: &str, answer: impl FnOnce(&Fake, &str) -> (u16, Value)) -> axum::response::Response {
    use axum::response::IntoResponse;
    let token = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or_default().to_string();
    let mut fake = state.lock().unwrap();
    fake.calls.push((path.to_string(), token.clone()));
    if fake.down {
        return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "down").into_response();
    }
    let Some(email) = email_of(&token) else { return (axum::http::StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response() };
    let (status, body) = answer(&fake, &email);
    (axum::http::StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
}

fn member_of<'a>(fake: &'a Fake, slug: &str, email: &str) -> Result<&'a FakeOrg, (u16, Value)> {
    match fake.orgs.get(slug) {
        Some(o) if o.members.iter().any(|(e, _)| e == email) => Ok(o),
        Some(_) => Err((403, json!({ "error": format!("User is not a member of organization: {slug}") }))),
        None => Err((403, json!({ "error": "Access denied" }))),
    }
}

fn user_id(email: &str) -> String {
    format!("00000000-0000-4000-8000-{:012x}", email.bytes().fold(0u64, |a, b| a.wrapping_mul(31).wrapping_add(u64::from(b))) & 0xffff_ffff_ffff)
}

async fn fake_platform() -> (String, FakeState) {
    use axum::extract::{Path as P, State as St};
    let state: FakeState = Arc::default();
    let access = |St(s): St<FakeState>, P(slug): P<String>, h: axum::http::HeaderMap| async move {
        fake_reply(&s, &h, &format!("/orgs/{slug}/me/access"), |f, email| match member_of(f, &slug, email) {
            Ok(org) => {
                let teams: Vec<Value> = org.teams.iter().filter(|(_, _, m)| m.iter().any(|x| x == email)).map(|(id, name, _)| json!({ "id": id, "name": name })).collect();
                (200, json!({ "organization": slug, "baseRole": "MEMBER", "roles": [], "permissions": ["members:read", "org:read"], "teams": teams }))
            }
            Err(e) => e,
        })
    };
    let members = |St(s): St<FakeState>, P(slug): P<String>, h: axum::http::HeaderMap| async move {
        fake_reply(&s, &h, &format!("/orgs/{slug}/team/members"), |f, email| match member_of(f, &slug, email) {
            Ok(org) => (200, json!({ "organization": slug, "members": org.members.iter().map(|(e, n)| json!({
                "userId": user_id(e), "email": e, "name": n, "baseRole": "MEMBER", "status": "ACTIVE", "source": "INVITATION",
                "roles": [], "joinedAt": "2026-11-01T10:00:00Z", "lastSeenAt": null })).collect::<Vec<_>>() })),
            Err(e) => e,
        })
    };
    let teams = |St(s): St<FakeState>, P(slug): P<String>, h: axum::http::HeaderMap| async move {
        fake_reply(&s, &h, &format!("/orgs/{slug}/team/teams"), |f, email| match member_of(f, &slug, email) {
            Ok(org) => (200, json!(org.teams.iter().map(|(id, name, m)| json!({
                "id": id, "name": name, "description": null, "source": "MANUAL", "members": m.iter().map(|e| user_id(e)).collect::<Vec<_>>(),
                "roles": [], "createdAt": "2026-11-01T10:00:00Z" })).collect::<Vec<_>>())),
            Err(e) => e,
        })
    };
    let scopes = |St(s): St<FakeState>, h: axum::http::HeaderMap| async move {
        fake_reply(&s, &h, "/me/scopes", |f, email| {
            if let Some(body) = &f.scopes_refused {
                return (403, body.clone());
            }
            let list: Vec<Value> = f.orgs.iter().enumerate().filter(|(_, (_, o))| o.members.iter().any(|(e, _)| e == email)).map(|(i, (slug, o))| json!({
                "organizationId": i + 1, "slug": slug, "displayName": o.name, "taxId": null, "role": "MEMBER", "isParent": true, "effectiveTaxIds": [], "modules": ["DASHBOARDS"] })).collect();
            (200, json!(list))
        })
    };
    let plan = |St(s): St<FakeState>, P(slug): P<String>, h: axum::http::HeaderMap| async move {
        fake_reply(&s, &h, &format!("/orgs/{slug}/products/trama/plan"), |f, email| match member_of(f, &slug, email) {
            Ok(_) => f.plans.get(&slug).map_or((404, json!({ "error": "x", "code": "product_not_found" })), |p| (200, p.clone())),
            Err(e) => e,
        })
    };
    let app = axum::Router::new()
        .route("/api/v1/orgs/{slug}/products/trama/plan", get(plan))
        .route("/api/v1/me/scopes", get(scopes))
        .route("/api/v1/orgs/{slug}/me/access", get(access))
        .route("/api/v1/orgs/{slug}/team/members", get(members))
        .route("/api/v1/orgs/{slug}/team/teams", get(teams))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, state)
}

fn org(name: &str, members: &[&str], teams: &[(&str, &str, &[&str])]) -> FakeOrg {
    FakeOrg {
        name: name.into(),
        members: members.iter().map(|e| (e.to_string(), format!("Persona {}", e.split('@').next().unwrap()))).collect(),
        teams: teams.iter().map(|(id, n, m)| (id.to_string(), n.to_string(), m.iter().map(ToString::to_string).collect())).collect(),
    }
}

async fn platform_server(dir: &Path, platform: &str, ttl: u64) -> Running {
    let platform = platform.to_string();
    server_with(dir, true, move |c| {
        c.identity = "platform".into();
        c.platform_url = Some(platform);
        c.platform_cache_seconds = ttl;
        c.platform_team_url = Some("https://platform.example.com/app/es/users/settings/team".into());
    })
    .await
}

impl Client {
    async fn org_call(&self, method: reqwest::Method, path: &str, token: &str, org: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut req = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token).header("x-trama-organization", org);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.unwrap();
        let status = res.status();
        (status, res.json().await.unwrap_or(Value::Null))
    }

    async fn org_get(&self, path: &str, token: &str, org: &str) -> (StatusCode, Value) {
        self.org_call(reqwest::Method::GET, path, token, org, None).await
    }

    async fn org_post(&self, path: &str, token: &str, org: &str, body: Value) -> (StatusCode, Value) {
        self.org_call(reqwest::Method::POST, path, token, org, Some(body)).await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn platform_membership_decides_access() {
    let dir = temp("platform");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    {
        let mut f = fake.lock().unwrap();
        f.orgs.insert("planta-norte".into(), org("Planta Norte", &["duena@example.com", "miembro@example.com", "colega@example.com"], &[(TEAM_OPS, "Operaciones", &["miembro@example.com"])]));
        f.orgs.insert("otra-org".into(), org("Otra", &["fuera@example.com"], &[(TEAM_OTHER, "Ventas", &["fuera@example.com"])]));
    }
    let running = platform_server(&dir, &url, 300).await;
    let c = Client::new(&running);
    let owner = iss.token("owner-p", Some("duena@example.com"), None);
    let member = iss.token("member-p", Some("miembro@example.com"), None);
    let colleague = iss.token("colleague-p", Some("colega@example.com"), None);
    let stranger = iss.token("stranger-p", Some("fuera@example.com"), None);
    let org_a = "planta-norte";

    let (_, info) = c.get("/api/info", None).await;
    assert_eq!((info["identity"].as_str(), info["teamUrl"].as_str()), (Some("platform"), Some("https://platform.example.com/app/es/users/settings/team")));
    let (_, me) = c.get("/api/me", Some(&owner)).await;
    assert!(me["tenant"].is_null(), "no organisation named, none assumed: {me}");
    let (status, me) = c.org_get("/api/me", &member, org_a).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    assert_eq!((me["tenant"].as_str(), me["tenantName"].as_str(), me["teams"].clone()), (Some(org_a), Some("Planta Norte"), json!([TEAM_OPS])));
    let (status, refused) = c.org_get("/api/me", &owner, "otra-org").await;
    assert_eq!((status, refused["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("not_member")));
    assert_eq!(c.org_get("/api/me", &owner, "_platform").await.0, StatusCode::BAD_REQUEST);

    let req = || publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()]);
    let (status, body) = c.post("/api/shares", Some(&owner), req()).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::BAD_REQUEST, Some("organization_required")));
    let mut first = req();
    first["invites"] = json!({ "emails": ["fuera@example.com"], "teams": [] });
    let (status, body) = c.org_post("/api/shares", &owner, org_a, first).await;
    assert_eq!((status, body["error"]["code"].as_str(), body["error"]["details"]["email"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("invitee_not_member"), Some("fuera@example.com")));
    assert_eq!(body["error"]["message"], "No es miembro de Planta Norte. Invítale a la organización desde ModularIoT.");
    assert_eq!(body["error"]["details"]["teamUrl"], "https://platform.example.com/app/es/users/settings/team");
    let (status, share) = c.org_post("/api/shares", &owner, org_a, req()).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    assert!(running.app.db.share(&id).unwrap().unwrap().owner_scope == "t:planta-norte:u:owner-p");
    let view = format!("/api/view/{id}");
    let invites = format!("/api/shares/{id}/invites");

    let (status, body) = c.post(&invites, Some(&owner), json!({ "emails": ["fuera@example.com"], "role": "lector" })).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("invitee_not_member")), "owner calls need no header: the share has its organisation");
    let (status, body) = c.post(&invites, Some(&owner), json!({ "teams": [TEAM_OTHER], "role": "lector" })).await;
    assert_eq!((status, body["error"]["details"]["team"].as_str()), (StatusCode::BAD_REQUEST, Some(TEAM_OTHER)), "a team of another organisation");
    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::FORBIDDEN);
    let (status, detail) = c.post(&invites, Some(&owner), json!({ "emails": ["colega@example.com"], "teams": [TEAM_OPS], "role": "lector" })).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["invites"][1], json!({ "type": "team", "team": TEAM_OPS, "name": "Operaciones", "role": "lector", "invitedAt": detail["invites"][1]["invitedAt"] }));
    let (status, seen) = c.get(&view, Some(&colleague)).await;
    assert_eq!((status, seen["role"].as_str()), (StatusCode::OK, Some("lector")));
    assert_eq!(c.get(&view, Some(&member)).await.0, StatusCode::OK, "a member of an invited team");
    assert_eq!(c.get(&view, Some(&stranger)).await.0, StatusCode::FORBIDDEN);
    let (_, with_me) = c.org_get("/api/shares?scope=withMe", &member, org_a).await;
    assert_eq!(with_me["items"][0]["id"], id.as_str());
    assert!(c.org_get("/api/shares?scope=withMe", &stranger, "otra-org").await.1["items"].as_array().unwrap().is_empty());

    let (_, found) = c.org_get("/api/directory?q=col", &owner, org_a).await;
    assert_eq!(found["items"], json!([{ "type": "person", "email": "colega@example.com", "name": "Persona colega" }]));
    let (_, teams) = c.org_get("/api/directory?q=opera", &owner, org_a).await;
    assert_eq!(teams["items"], json!([{ "type": "team", "id": TEAM_OPS, "name": "Operaciones", "members": 1 }]));
    assert!(c.org_get("/api/directory?q=duena", &owner, org_a).await.1["items"].as_array().unwrap().is_empty(), "not the caller");
    assert!(c.org_get("/api/directory?q=fuera", &owner, org_a).await.1["items"].as_array().unwrap().is_empty(), "another organisation stays out");
    let (_, recent) = c.org_get("/api/directory", &owner, org_a).await;
    assert_eq!(recent["items"][0]["email"], "colega@example.com");

    assert_eq!(c.call(reqwest::Method::PATCH, &format!("/api/shares/{id}/access"), Some(&owner), Some(json!({ "access": "organizacion" }))).await.0, StatusCode::OK);
    let all = iss.token("all-p", Some("todos@example.com"), None);
    fake.lock().unwrap().orgs.get_mut(org_a).unwrap().members.push(("todos@example.com".into(), "Todos".into()));
    assert_eq!(c.get(&view, Some(&all)).await.0, StatusCode::OK, "any member on organizacion");
    assert_eq!(c.get(&view, Some(&stranger)).await.0, StatusCode::FORBIDDEN, "not a member of the share's organisation");
    assert_eq!(c.get(&format!("/api/shares/{id}"), Some(&stranger)).await.0, StatusCode::FORBIDDEN);

    let (status, theirs) = c.org_post("/api/shares", &stranger, "otra-org", req()).await;
    assert_eq!(status, StatusCode::CREATED, "{theirs}");
    let theirs = theirs["id"].as_str().unwrap().to_string();
    assert_eq!(c.call(reqwest::Method::PATCH, &format!("/api/shares/{theirs}/access"), Some(&stranger), Some(json!({ "access": "organizacion" }))).await.0, StatusCode::OK);
    assert_eq!(c.get(&format!("/api/view/{theirs}"), Some(&owner)).await.0, StatusCode::FORBIDDEN, "cross-organisation");

    for (path, token) in fake.lock().unwrap().calls.iter() {
        assert!([&owner, &member, &colleague, &stranger, &all].contains(&token), "{path} was called with a token no caller sent");
    }
    assert!(fake.lock().unwrap().calls.iter().any(|(p, t)| p.ends_with("/me/access") && *t == colleague), "the caller's own token reaches the platform");
    running.stop().await;
    let text = String::from_utf8_lossy(&logs().0.lock().unwrap()).to_string();
    for t in [&owner, &member, &colleague, &stranger] {
        assert!(!text.contains(t.as_str()), "a log line carries a token");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn platform_cache_expires_and_revocation_ends_streams() {
    let dir = temp("platform-ttl");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    fake.lock().unwrap().orgs.insert("planta-sur".into(), org("Planta Sur", &["duena2@example.com", "colega2@example.com"], &[]));
    let running = platform_server(&dir, &url, 2).await;
    let c = Client::new(&running);
    let owner = iss.token("owner-t", Some("duena2@example.com"), None);
    let colleague = iss.token("colleague-t", Some("colega2@example.com"), None);
    let (status, share) = c.org_post("/api/shares", &owner, "planta-sur", publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "emails": ["colega2@example.com"], "role": "lector" })).await;
    let view = format!("/api/view/{id}");
    let access_calls = |t: &str| fake.lock().unwrap().calls.iter().filter(|(p, x)| p.ends_with("/me/access") && x == t).count();

    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::OK);
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&colleague)).await;
    events.until("ready", |n, _| n == "ready").await;
    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::OK);
    assert_eq!(access_calls(&colleague), 1, "one platform call within the cache time");

    fake.lock().unwrap().orgs.get_mut("planta-sur").unwrap().members.retain(|(e, _)| e != "colega2@example.com");
    let cut = tokio::time::timeout(Duration::from_secs(10), events.until("revoked", |n, _| n == "revoked")).await.expect("the stream ends within the cache time");
    assert_eq!(cut["reason"], "access");
    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::FORBIDDEN, "an email invitation needs membership");
    let calls = access_calls(&colleague);
    assert_eq!(c.get(&view, Some(&colleague)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(access_calls(&colleague), calls, "a refusal is cached too");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn platform_down_answers_directory_unavailable() {
    let dir = temp("platform-down");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    fake.lock().unwrap().orgs.insert("planta-este".into(), org("Planta Este", &["duena3@example.com", "colega3@example.com"], &[]));
    let running = platform_server(&dir, &url, 300).await;
    let c = Client::new(&running);
    let owner = iss.token("owner-d", Some("duena3@example.com"), None);
    let colleague = iss.token("colleague-d", Some("colega3@example.com"), None);
    let (status, share) = c.org_post("/api/shares", &owner, "planta-este", publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    fake.lock().unwrap().down = true;
    let (status, body) = c.org_get("/api/me", &colleague, "planta-este").await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("directory_unavailable")));
    assert_eq!(c.get(&format!("/api/view/{id}"), Some(&colleague)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(c.get(&format!("/api/view/{id}"), Some(&owner)).await.0, StatusCode::OK, "the owner's membership is cached");
    assert_eq!(c.call(reqwest::Method::PATCH, &format!("/api/shares/{id}/access"), Some(&owner), Some(json!({ "access": "enlace" }))).await.0, StatusCode::OK);
    let (status, public) = c.get(&format!("/api/view/{id}"), Some(&colleague)).await;
    assert_eq!((status, public["role"].as_str()), (StatusCode::OK, Some("publico")), "a link share opens while the platform is down");
    running.stop().await;

    let closed = platform_server(&temp("platform-closed"), &format!("http://127.0.0.1:{}", free_port()), 300).await;
    let c = Client::new(&closed);
    assert_eq!(c.org_get("/api/me", &colleague, "planta-este").await.0, StatusCode::SERVICE_UNAVAILABLE);
    closed.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn organizations_and_boards_published_in_another_organisation() {
    let dir = temp("platform-orgs");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    {
        let mut f = fake.lock().unwrap();
        f.orgs.insert("planta-oeste".into(), org("Planta Oeste", &["duena4@example.com"], &[]));
        f.orgs.insert("bodega-central".into(), org("Bodega Central", &["duena4@example.com"], &[]));
        f.orgs.insert("ajena".into(), org("Ajena", &["otra4@example.com"], &[]));
    }
    let running = platform_server(&dir, &url, 300).await;
    let c = Client::new(&running);
    let owner = iss.token("owner-o", Some("duena4@example.com"), None);
    let (status, orgs) = c.get("/api/organizations", Some(&owner)).await;
    assert_eq!(status, StatusCode::OK, "{orgs}");
    assert_eq!(orgs["items"], json!([{ "slug": "bodega-central", "name": "Bodega Central" }, { "slug": "planta-oeste", "name": "Planta Oeste" }]));
    assert_eq!(c.get("/api/organizations", None).await.0, StatusCode::UNAUTHORIZED);

    let unconfirmed = iss.token("unconfirmed-o", Some("nueva4@example.com"), None);
    fake.lock().unwrap().scopes_refused = Some(json!({ "error": "Email address is not verified", "code": "email_unverified" }));
    let (status, refused) = c.get("/api/organizations", Some(&unconfirmed)).await;
    assert_eq!((status, refused["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("email_unverified")), "{refused}");
    let other = iss.token("other-o", Some("otra4@example.com"), None);
    fake.lock().unwrap().scopes_refused = Some(json!({ "error": "Access denied", "code": "forbidden" }));
    let (status, empty) = c.get("/api/organizations", Some(&other)).await;
    assert_eq!((status, &empty["items"]), (StatusCode::OK, &json!([])), "other refusals still read as no organisations: {empty}");
    fake.lock().unwrap().scopes_refused = None;

    let req = || publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()]);
    let (status, share) = c.org_post("/api/shares", &owner, "planta-oeste", req()).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let board_id = share["boardId"].as_str().unwrap().to_string();

    let (_, found) = c.org_get(&format!("/api/shares?scope=mine&boardId={board_id}"), &owner, "bodega-central").await;
    assert_eq!((found["items"][0]["id"].as_str(), found["items"][0]["organization"].as_str(), found["items"][0]["role"].as_str()), (Some(id.as_str()), Some("planta-oeste"), Some("propietario")));
    let (_, mine) = c.org_get("/api/shares?scope=mine", &owner, "bodega-central").await;
    assert!(mine["items"].as_array().unwrap().is_empty(), "Por mí lists the active organisation only: {mine}");
    let (status, refused) = c.org_post("/api/shares", &owner, "bodega-central", req()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!((refused["error"]["code"].as_str(), refused["error"]["details"]["shareId"].as_str(), refused["error"]["details"]["organization"].as_str()), (Some("already_shared"), Some(id.as_str()), Some("planta-oeste")));
    let (_, own) = c.org_get(&format!("/api/shares?scope=mine&boardId={board_id}"), &owner, "planta-oeste").await;
    assert_eq!(own["items"][0]["organization"], "planta-oeste");
    running.stop().await;

    let claims = server(&temp("claims-orgs"), true).await;
    let c = Client::new(&claims);
    let tenant = iss.token("claims-o", Some("claims@example.com"), Some("acme"));
    assert_eq!(c.get("/api/organizations", Some(&tenant)).await.1["items"], json!([{ "slug": "acme", "name": "acme" }]));
    let none = iss.token("claims-n", Some("solo@example.com"), None);
    assert_eq!(c.get("/api/organizations", Some(&none)).await.1["items"], json!([]));
    claims.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn open_streams_close_after_the_offline_grace() {
    let dir = temp("platform-grace");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    fake.lock().unwrap().orgs.insert("planta-gracia".into(), org("Planta Gracia", &["duena5@example.com", "colega5@example.com"], &[]));
    let running = server_with(&dir, true, |c| {
        c.identity = "platform".into();
        c.platform_url = Some(url);
        c.platform_cache_seconds = 1;
        c.platform_offline_grace_seconds = 3;
    })
    .await;
    let c = Client::new(&running);
    let owner = iss.token("owner-g", Some("duena5@example.com"), None);
    let colleague = iss.token("colleague-g", Some("colega5@example.com"), None);
    let (status, share) = c.org_post("/api/shares", &owner, "planta-gracia", publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    c.post(&format!("/api/shares/{id}/invites"), Some(&owner), json!({ "emails": ["colega5@example.com"], "role": "lector" })).await;
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&colleague)).await;
    events.until("ready", |n, _| n == "ready").await;
    fake.lock().unwrap().down = true;
    let down_at = std::time::Instant::now();
    let end = tokio::time::timeout(Duration::from_secs(15), events.until("expired", |n, _| n == "expired" || n == "revoked")).await.expect("the stream ends after the grace");
    assert_eq!(end["reason"], "unverified", "{end}");
    assert!(down_at.elapsed() >= Duration::from_secs(2), "the stream stayed open during the grace: {:?}", down_at.elapsed());
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn id_tokens_of_every_configured_client_are_accepted() {
    let dir = temp("audiences");
    let iss = issuer().await;
    let token = |extra: Value| iss.token_with("aud-1", Some("aud1@example.com"), Some("org-a"), extra);
    let running = server_with(&dir, false, |c| {
        c.oidc_audience = vec![AUDIENCE.into(), " visor-web ".into()];
        c.viewer_client_id = Some("visor-web".into());
        c.viewer_connections = vec!["Google:google-oauth2".into(), " GitHub : github ".into(), "sin-etiqueta".into(), "Otro:a b".into()];
    })
    .await;
    let c = Client::new(&running);
    for (aud, want) in [
        (json!(AUDIENCE), StatusCode::OK),
        (json!("visor-web"), StatusCode::OK),
        (json!(["otra-api", "visor-web"]), StatusCode::OK),
        (json!("otra-api"), StatusCode::UNAUTHORIZED),
        (json!([]), StatusCode::UNAUTHORIZED),
    ] {
        assert_eq!(c.get("/api/me", Some(&token(json!({ "aud": aud.clone() })))).await.0, want, "{aud}");
    }
    let (_, info) = c.get("/api/info", None).await;
    assert_eq!(
        info["login"],
        json!({
            "issuer": iss.url, "clientId": "visor-web", "scope": "openid profile email",
            "connections": [{ "label": "Google", "connection": "google-oauth2" }, { "label": "GitHub", "connection": "github" }],
        })
    );
    running.stop().await;

    let strict = server_with(&dir, false, |c| {
        c.oidc_audience = vec![AUDIENCE.into(), "visor-web".into()];
        c.oidc_authorized_parties = vec!["visor-web".into(), AUDIENCE.into()];
    })
    .await;
    let c = Client::new(&strict);
    assert_eq!(c.get("/api/me", Some(&token(json!({ "aud": "visor-web", "azp": "visor-web" })))).await.0, StatusCode::OK);
    assert_eq!(c.get("/api/me", Some(&token(json!({ "aud": "visor-web" })))).await.0, StatusCode::OK, "without azp the only audience counts");
    assert_eq!(c.get("/api/me", Some(&token(json!({ "aud": "visor-web", "azp": "intruso" })))).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(c.get("/api/me", Some(&token(json!({ "aud": ["visor-web", AUDIENCE] })))).await.0, StatusCode::UNAUTHORIZED, "several audiences need azp");
    strict.stop().await;

    let mut config = Config::defaults(dir.join("data"));
    config.bind = "127.0.0.1:0".parse().unwrap();
    config.secret_key = Some("k".repeat(40));
    config.oidc_issuer = Some(iss.url.clone());
    config.oidc_audience = vec![AUDIENCE.into()];
    config.viewer_client_id = Some("visor-web".into());
    let refused = trama_server::start(config, None).await.err().expect("the viewer client must be an accepted audience");
    assert!(refused.contains("TRAMA_OIDC_VIEWER_CLIENT_ID"), "{refused}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_session_ends_the_stream_and_a_new_token_opens_it_again() {
    let dir = temp("renew");
    let running = server_with(&dir, true, |c| c.leeway_seconds = 0).await;
    let c = Client::new(&running);
    let iss = issuer().await;
    let owner = iss.token("renew-1", Some("renew1@example.com"), Some("org-a"));
    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let short = iss.keys.mint(&json!({ "sub": "renew-1", "org_id": "org-a", "email": "renew1@example.com", "email_verified": true }), Duration::from_secs(2));
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&short)).await;
    events.until("ready", |n, _| n == "ready").await;
    events.until("expired", |n, _| n == "expired").await;
    assert!(events.next().await.is_none(), "the stream ends at the token's exp");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(c.get(&format!("/api/view/{id}"), Some(&short)).await.0, StatusCode::UNAUTHORIZED);
    let renewed = iss.token("renew-1", Some("renew1@example.com"), Some("org-a"));
    let mut again = c.events(&format!("/api/view/{id}/events"), Some(&renewed)).await;
    assert_eq!(again.until("ready", |n, _| n == "ready").await["role"], "propietario");
    drop(again);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn event_streams_pass_through_buffering_proxies() {
    let dir = temp("sse-proxy");
    let running = server_with(&dir, true, |c| c.sse_heartbeat_seconds = 1).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("sse-1", None, Some("org-a"));
    let (status, share) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap();
    let res = c.http.get(format!("{}/api/view/{id}/events", c.base)).bearer_auth(&owner).header("accept-encoding", "gzip, br").send().await.unwrap();
    let h = res.headers();
    assert_eq!((h["content-type"].to_str().unwrap(), h["cache-control"].to_str().unwrap(), h["x-accel-buffering"].to_str().unwrap()), ("text/event-stream", "no-cache, no-transform", "no"));
    assert!(h.get("content-encoding").is_none(), "the event stream is never compressed");
    let mut stream = res.bytes_stream();
    let mut text = String::new();
    let found = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(Ok(chunk)) = stream.next().await {
            text.push_str(&String::from_utf8_lossy(&chunk));
            if text.contains("event: ready") && text.split("\n\n").any(|block| block.starts_with(':')) {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(found, Ok(true), "a comment heartbeat follows the events: {text}");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn rate_limits_key_on_the_client_behind_trusted_proxies_only() {
    let dir = temp("proxies");
    let hit = |c: &Client, forwarded: String| {
        let req = c.http.get(format!("{}/healthz", c.base)).header("x-forwarded-for", forwarded);
        async move { req.send().await.unwrap().status() }
    };

    let behind = server_with(&dir, false, |c| {
        c.rate_per_ip = 1;
        c.trusted_proxies = vec!["127.0.0.1/32".parse().unwrap()];
    })
    .await;
    let c = Client::new(&behind);
    for n in 0..3 {
        assert_eq!(hit(&c, format!("198.51.100.{n}, 203.0.113.5")).await, StatusCode::OK);
    }
    assert_eq!(hit(&c, "198.51.100.99, 203.0.113.5".into()).await, StatusCode::TOO_MANY_REQUESTS, "forged left entries do not make a new client");
    assert_eq!(hit(&c, "203.0.113.6".into()).await, StatusCode::OK, "another client has its own limit");
    behind.stop().await;

    let direct = server_with(&dir, false, |c| c.rate_per_ip = 1).await;
    let c = Client::new(&direct);
    for n in 0..3 {
        assert_eq!(hit(&c, format!("203.0.113.{n}")).await, StatusCode::OK);
    }
    assert_eq!(hit(&c, "203.0.113.50".into()).await, StatusCode::TOO_MANY_REQUESTS, "without trusted proxies the header is ignored");
    direct.stop().await;

    let mut config = Config::defaults(dir.join("data"));
    config.bind = "127.0.0.1:0".parse().unwrap();
    config.secret_key = Some("k".repeat(40));
    config.dev_auth = true;
    config.trust_proxy = Some("true".into());
    let refused = trama_server::start(config, None).await.err().expect("the retired setting stops the server");
    assert!(refused.contains("TRAMA_TRUSTED_PROXIES"), "{refused}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A fleet map of `positions` with a detail lookup on `fichas`, whose parameter takes the unit key.
fn fleet_board(positions: &str, fichas: &str) -> Value {
    json!({
        "format": "miot-board", "version": 5, "id": "b_flota", "title": "Flota",
        "createdAt": "2026-11-29T10:00:00Z", "updatedAt": "2026-11-29T10:00:00Z",
        "nodes": {
            "n_q": { "id": "n_q", "kind": "query", "x": 0, "y": 0, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": "q_pos" },
            "n_f": { "id": "n_f", "kind": "query", "x": 0, "y": 100, "w": 280, "h": 56, "z": 2, "spec": {}, "queryId": "q_ficha" },
            "n_m": { "id": "n_m", "kind": "live", "x": 400, "y": 0, "w": 300, "h": 200, "z": 3, "spec": {},
                     "view": { "kind": "map", "spec": { "key": "unidad", "lat": "lat", "lon": "lon", "detail": { "lookup": { "query": "q_ficha", "parameter": "unidad" } } } } },
            "n_t": { "id": "n_t", "kind": "live", "x": 400, "y": 300, "w": 300, "h": 200, "z": 4, "spec": {}, "view": { "kind": "table", "spec": {} } }
        },
        "edges": { "e_1": { "id": "e_1", "from": "n_q", "to": "n_m" }, "e_2": { "id": "e_2", "from": "n_f", "to": "n_t" } },
        "frames": {},
        "queries": {
            "q_pos": { "connectionId": "c-pg", "kind": "SQL", "statement": positions, "parameters": [], "refresh": { "everySeconds": 10, "timeoutSeconds": 10 } },
            "q_ficha": { "connectionId": "c-pg", "kind": "SQL", "statement": fichas, "parameters": [{ "name": "unidad", "type": "string", "required": true, "value": "C-201" }], "refresh": { "everySeconds": 60, "timeoutSeconds": 10 } }
        }
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn map_lookups_refuse_what_the_map_does_not_show() {
    let dir = temp("lookup-refusals");
    let running = server_with(&dir, true, |c| c.lookups_per_minute = 3).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-9", None, Some("org-a"));
    let doc = fleet_board("select unidad, lat, lon from posiciones", "select modelo from fichas where unidad = :unidad");
    let (status, share) = c.post("/api/shares", Some(&owner), publish(doc, vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let path = format!("/api/view/{id}/lookup");
    let code = |v: &Value| v["error"]["code"].as_str().map(String::from);

    let (status, v) = c.post(&path, Some(&owner), json!({ "node": "n_t", "key": "C-201" })).await;
    assert_eq!((status, code(&v)), (StatusCode::NOT_FOUND, Some("not_found".into())), "a table names no lookup");
    let (status, _) = c.post(&path, Some(&owner), json!({ "node": "n_m", "key": "C-201", "query": "q_pos" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a viewer cannot name the query");
    let (status, v) = c.post(&path, Some(&owner), json!({ "node": "n_m", "key": "C-201" })).await;
    assert_eq!((status, code(&v)), (StatusCode::CONFLICT, Some("not_live".into())), "no reading without a viewer");
    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    events.until("a failed run", |n, d| n == "update" && d["key"] == "q_pos" && d.get("error").is_some()).await;
    let (status, v) = c.post(&path, Some(&owner), json!({ "node": "n_m", "key": "C-201" })).await;
    assert_eq!((status, code(&v)), (StatusCode::CONFLICT, Some("not_live".into())), "a failed run shows no keys");
    let (status, v) = c.post(&path, Some(&owner), json!({ "node": "n_m", "key": "C-201" })).await;
    assert_eq!((status, code(&v)), (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited".into())));
    assert!(!running.app.db.audit_actions(&id).unwrap().iter().any(|a| a == "lookup"));
    drop(events);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn map_lookups_run_only_for_keys_of_the_latest_reading() {
    if !live_pg() {
        return;
    }
    let dir = temp("lookup");
    let pg = Cluster::start(&dir);
    pg.sql("create table posiciones (unidad text, lat float8, lon float8); insert into posiciones values ('C-201', -33.4, -70.6), ('C-202', -33.5, -70.7);
            create table fichas (unidad text, modelo text, anio int); insert into fichas values ('C-201', 'Furgón', 2019), ('C-202', 'Camión', 2021), ('C-900', 'Oculto', 2000);");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-10", None, Some("org-a"));
    let mut req = publish(fleet_board("select unidad, lat, lon from posiciones", "select modelo, anio from fichas where unidad = :unidad"), vec![pg_connection("127.0.0.1", pg.port)], vec![pg_credential()]);
    req["access"] = "enlace".into();
    let (status, share) = c.post("/api/shares", Some(&owner), req).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let path = format!("/api/view/{id}/lookup");

    let mut events = c.events(&format!("/api/view/{id}/events"), None).await;
    events.until("the positions", |n, d| n == "update" && d["key"] == "q_pos" && rows(d).len() == 2).await;
    let (status, v) = c.post(&path, None, json!({ "node": "n_m", "key": "C-202" })).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!((v["row"]["modelo"].as_str(), v["row"]["anio"].as_i64()), (Some("Camión"), Some(2021)));
    assert_eq!(v["columns"], json!(["modelo", "anio"]));
    let (status, v) = c.post(&path, None, json!({ "node": "n_m", "key": "C-900" })).await;
    assert_eq!((status, v["error"]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("key_not_shown")), "a key the map does not show");
    let (_, board) = c.get(&format!("/api/shares/{id}/board"), Some(&owner)).await;
    assert_eq!(board["queries"]["q_ficha"]["parameters"][0]["value"], "C-201", "the stored value stays");
    assert!(running.app.db.audit_actions(&id).unwrap().iter().any(|a| a == "lookup"));
    drop(events);
    running.stop().await;
    drop(pg);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_plan_limits_shared_boards_and_invited_readers() {
    let dir = temp("platform-plan");
    let iss = issuer().await;
    let (url, fake) = fake_platform().await;
    let slug = "planta-plan";
    let pro = |shared: Value, readers: Value| json!({ "product": "trama", "status": "ACTIVE", "offer": { "code": "PRO", "name": "Pro" },
        "limits": { "members": 1, "sharedBoards": shared, "invitedReaders": readers, "minRefreshSeconds": 10 }, "features": {}, "source": "SUBSCRIPTION" });
    {
        let mut f = fake.lock().unwrap();
        f.orgs.insert(slug.into(), org("Planta Plan", &["duena5@example.com", "socia5@example.com", "a5@example.com", "b5@example.com", "c5@example.com"], &[]));
        f.plans.insert(slug.into(), pro(json!(1), json!(2)));
    }
    let running = platform_server(&dir, &url, 1).await;
    let c = Client::new(&running);
    let owner = iss.token("owner-plan", Some("duena5@example.com"), None);
    let partner = iss.token("partner-plan", Some("socia5@example.com"), None);
    let req = |id: &str| {
        let mut b = board("select 1 as v", false);
        b["id"] = json!(id);
        publish(b, vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])
    };

    let (status, share) = c.org_post("/api/shares", &owner, slug, req("b_uno")).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let id = share["id"].as_str().unwrap().to_string();
    let (status, body) = c.org_post("/api/shares", &partner, slug, req("b_dos")).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("plan_limit")), "the limit counts every member's shares");
    assert_eq!(body["error"]["message"], "Tu plan Pro permite 1 pizarra compartida en la organización. Deja de compartir otra o cambia de plan en Tu plan.");
    assert_eq!((body["error"]["details"]["limit"].as_str(), body["error"]["details"]["allowed"].as_u64(), body["error"]["details"]["plan"].as_str()), (Some("sharedBoards"), Some(1), Some("Pro")));

    let invites = format!("/api/shares/{id}/invites");
    let invite = |emails: &[&str]| json!({ "emails": emails, "role": "lector" });
    assert_eq!(c.post(&invites, Some(&owner), invite(&["a5@example.com", "b5@example.com"])).await.0, StatusCode::OK);
    let (status, body) = c.post(&invites, Some(&owner), invite(&["c5@example.com"])).await;
    assert_eq!((status, body["error"]["code"].as_str(), body["error"]["details"]["limit"].as_str()), (StatusCode::FORBIDDEN, Some("plan_limit"), Some("invitedReaders")));
    assert_eq!(body["error"]["message"], "Tu plan Pro permite 2 lectores invitados en la organización. Quita una invitación o cambia de plan en Tu plan.");
    assert_eq!(c.post(&invites, Some(&owner), invite(&["a5@example.com"])).await.0, StatusCode::OK, "inviting someone already invited adds nobody");
    assert_eq!(c.call(reqwest::Method::DELETE, &format!("{invites}/b5@example.com"), Some(&owner), None).await.0, StatusCode::OK);
    assert_eq!(c.post(&invites, Some(&owner), invite(&["c5@example.com"])).await.0, StatusCode::OK, "a removed invitation makes room");

    fake.lock().unwrap().plans.insert(slug.into(), pro(Value::Null, Value::Null));
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let (status, body) = c.org_post("/api/shares", &partner, slug, req("b_dos")).await;
    assert_eq!(status, StatusCode::CREATED, "a null limit is unlimited, read again after the cache: {body}");

    fake.lock().unwrap().plans.insert(slug.into(), json!({ "product": "trama", "status": "NONE", "offer": null, "limits": null, "features": null }));
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let (status, body) = c.org_post("/api/shares", &owner, slug, req("b_tres")).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::FORBIDDEN, Some("plan_required")));
    assert_eq!(c.post(&invites, Some(&owner), invite(&["b5@example.com"])).await.1["error"]["code"], "plan_required");
    let plan_calls = fake.lock().unwrap().calls.iter().filter(|(p, _)| p.ends_with("/products/trama/plan")).count();
    assert!(plan_calls >= 3, "{plan_calls}");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn publishes_a_board_on_a_bigquery_connection() {
    let dir = temp("bigquery");
    let running = server(&dir, true).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-bq", Some("ownerbq@example.com"), Some("org-a"));
    let bq = json!({ "id": "c-pg", "connection": { "name": "BQ", "type": "BIGQUERY", "isActive": true, "target": "acme-project.sales", "settings": { "maxBytesBilledGb": 2 }, "credentialRef": "cred-pg" } });
    let bearer = json!({ "ref": "cred-pg", "credential": { "kind": "BEARER", "token": SECRET } });
    let (status, body) = c.post("/api/shares", Some(&owner), publish(board("select 1 as v", false), vec![bq], vec![bearer])).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    let mut other = board("select 1 as v", false);
    other["id"] = "b_otra".into();
    let (status, body) = c.post("/api/shares", Some(&owner), publish(other, vec![pg_connection("127.0.0.1", free_port())], vec![pg_credential()])).await;
    assert_eq!((status, body["desktopQueries"].clone()), (StatusCode::CREATED, json!(["q_1"])), "a published connection keeps its type; this board shows the desktop's rows: {body}");
    assert_eq!(running.app.store.get_datasource("t:org-a:u:owner-bq", "c-pg").unwrap().unwrap().kind, dashboard_core::DataSourceKind::Bigquery);
}

#[tokio::test(flavor = "multi_thread")]
async fn viewers_get_the_rows_the_desktop_read() {
    let dir = temp("desktop-rows");
    let running = server(&dir, false).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-d", Some("ownerd@example.com"), Some("org-a"));
    let reader = issuer().await.token("reader-d", Some("readerd@example.com"), Some("org-a"));
    let reading = |v: i64, at: &str| json!({ "columns": ["v"], "rows": [{ "v": v }], "at": at, "rowCount": 1, "truncated": false });
    let mut req = publish(board("select 1 as v", false), vec![pg_connection("127.0.0.1", 5432)], vec![pg_credential()]);
    req["data"] = json!({ "q_1": reading(1, "2026-12-05T14:32:00.000Z"), "q_otra": reading(9, "2026-12-05T14:32:00.000Z") });
    req["access"] = "organizacion".into();
    let (status, share) = c.post("/api/shares", Some(&owner), req).await;
    assert_eq!((status, share["desktopQueries"].clone()), (StatusCode::CREATED, json!(["q_1"])), "{share}");
    let id = share["id"].as_str().unwrap().to_string();

    let mut events = c.events(&format!("/api/view/{id}/events"), Some(&reader)).await;
    let first = events.until("the published rows", |n, _| n == "update").await;
    assert_eq!((first["key"].as_str(), first["origin"].as_str(), first["readingAt"].as_str()), (Some("q_1"), Some("snapshot"), Some("2026-12-05T14:32:00.000Z")));
    assert_eq!(rows(&first), vec![json!({ "v": 1 })]);

    let data = format!("/api/shares/{id}/data");
    let push = |v: i64| json!({ "data": { "q_1": reading(v, "2026-12-05T14:33:00.000Z"), "q_otra": reading(9, "2026-12-05T14:33:00.000Z") } });
    let (status, answer) = c.call(reqwest::Method::PUT, &data, Some(&owner), Some(push(2))).await;
    assert_eq!((status, answer["stored"].clone()), (StatusCode::OK, json!(["q_1"])));
    let next = events.until("the pushed rows", |n, d| n == "update" && rows(d) == vec![json!({ "v": 2 })]).await;
    assert_eq!(next["readingAt"], "2026-12-05T14:33:00.000Z");
    assert_eq!(c.call(reqwest::Method::PUT, &data, Some(&reader), Some(push(5))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(c.call(reqwest::Method::PUT, &data, Some(&owner), Some(push(3))).await.0, StatusCode::OK);
    let (status, body) = c.call(reqwest::Method::PUT, &data, Some(&owner), Some(push(4))).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::TOO_MANY_REQUESTS, Some("rate_limited")));
    drop(events);

    let mut again = c.events(&format!("/api/view/{id}/events"), Some(&reader)).await;
    let latest = again.until("the stored rows", |n, _| n == "update").await;
    assert_eq!(rows(&latest), vec![json!({ "v": 3 })], "a new viewer gets the last rows sent");
    drop(again);

    let (status, _) = c.post(&format!("/api/shares/{id}/versions"), Some(&owner), publish(board("select 2 as v", false), vec![], vec![])).await;
    assert_eq!(status, StatusCode::CREATED);
    let mut empty = c.events(&format!("/api/view/{id}/events"), Some(&reader)).await;
    let none = empty.until("the state without rows", |n, _| n == "update").await;
    assert_eq!((none["origin"].as_str(), none.get("reading")), (Some("snapshot"), None), "a version published without rows opens without them");
    drop(empty);

    let (status, _) = c.call(reqwest::Method::DELETE, &format!("/api/shares/{id}"), Some(&owner), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(running.app.db.readings(&id).unwrap().is_empty());
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}
