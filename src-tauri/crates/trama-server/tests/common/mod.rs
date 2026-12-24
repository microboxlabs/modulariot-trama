//! Helpers of the integration tests: the server in process with a test OIDC issuer on loopback,
//! an HTTP client, an event stream reader, documents, and a throwaway PostgreSQL cluster.
#![allow(dead_code)]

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

pub const SECRET: &str = "pw-S3CRET-do-not-leak-0123456789";
pub const AUDIENCE: &str = "trama-test-api";
pub const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

// ---- logs

#[derive(Clone, Default)]
pub struct Logs(pub Arc<Mutex<Vec<u8>>>);

impl Write for Logs {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub fn logs() -> &'static Logs {
    static LOGS: OnceLock<Logs> = OnceLock::new();
    LOGS.get_or_init(|| {
        let logs = Logs::default();
        let writer = logs.clone();
        tracing_subscriber::fmt().with_env_filter("trace").with_ansi(false).with_writer(move || writer.clone()).init();
        logs
    })
}

// ---- issuer

pub struct Issuer {
    pub keys: DevIssuer,
    pub url: String,
}

pub async fn issuer() -> &'static Issuer {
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
    pub fn token(&self, sub: &str, email: Option<&str>, tenant: Option<&str>) -> String {
        self.token_with(sub, email, tenant, json!({}))
    }

    pub fn token_with(&self, sub: &str, email: Option<&str>, tenant: Option<&str>, extra: Value) -> String {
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

pub fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-server-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

pub async fn server(dir: &Path, allow_loopback: bool) -> Running {
    server_with(dir, allow_loopback, |_| {}).await
}

pub async fn server_with(dir: &Path, allow_loopback: bool, edit: impl FnOnce(&mut Config)) -> Running {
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

pub struct Client {
    pub http: reqwest::Client,
    pub base: String,
}

impl Client {
    pub fn new(running: &Running) -> Self {
        Self { http: reqwest::Client::new(), base: format!("http://{}", running.addr) }
    }

    pub async fn call(&self, method: reqwest::Method, path: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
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

    pub async fn get(&self, path: &str, token: Option<&str>) -> (StatusCode, Value) {
        self.call(reqwest::Method::GET, path, token, None).await
    }

    pub async fn post(&self, path: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
        self.call(reqwest::Method::POST, path, token, Some(body)).await
    }

    pub async fn events(&self, path: &str, token: Option<&str>) -> Events {
        let mut req = self.http.get(format!("{}{path}", self.base));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        Events::new(req.send().await.unwrap())
    }
}

pub struct Events {
    stream: std::pin::Pin<Box<dyn futures_util::Stream<Item = reqwest::Result<axum::body::Bytes>> + Send>>,
    buf: String,
}

impl Events {
    pub fn new(res: reqwest::Response) -> Self {
        assert_eq!(res.status(), StatusCode::OK, "{}", res.url());
        assert_eq!(res.headers()["content-type"], "text/event-stream");
        Self { stream: Box::pin(res.bytes_stream()), buf: String::new() }
    }

    /// The next named event and its data, or None when the stream ended. Comment lines do not extend the wait.
    pub async fn next(&mut self) -> Option<(String, Value)> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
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
            match tokio::time::timeout_at(deadline, self.stream.next()).await.expect("an event within 30 s") {
                Some(Ok(bytes)) => self.buf.push_str(&String::from_utf8_lossy(&bytes)),
                _ => return None,
            }
        }
    }

    pub async fn until(&mut self, what: &str, pred: impl Fn(&str, &Value) -> bool) -> Value {
        while let Some((name, data)) = self.next().await {
            if pred(&name, &data) {
                return data;
            }
        }
        panic!("the stream ended before {what}");
    }
}

// ---- documents

pub fn board(statement: &str, map: bool) -> Value {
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

pub fn pg_connection(host: &str, port: u16) -> Value {
    json!({ "id": "c-pg", "connection": { "name": "Sensores", "type": "POSTGRESQL", "isActive": true, "credentialRef": "cred-pg",
        "settings": { "host": host, "port": port, "database": "postgres", "tls": "disable" } } })
}

pub fn pg_credential() -> Value {
    json!({ "ref": "cred-pg", "credential": { "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": SECRET } })
}

pub fn publish(board: Value, connections: Vec<Value>, credentials: Vec<Value>) -> Value {
    let ids: Vec<Value> = connections.iter().map(|c| c["id"].clone()).collect();
    let refs: Vec<Value> = credentials.iter().map(|c| c["ref"].clone()).collect();
    json!({ "board": board, "connections": connections, "credentials": credentials, "confirm": { "connectionIds": ids, "credentialRefs": refs },
            "thumbnail": { "contentType": "image/png", "data": STANDARD.encode(PNG) } })
}

// ---- PostgreSQL

/// A loopback port nothing listens on, for connections that must fail.
pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

pub fn tool(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|f| f.is_file()))
}

pub fn live_pg() -> bool {
    let on = std::env::var("TRAMA_TEST_LIVE_PG").as_deref() == Ok("1") && ["initdb", "pg_ctl", "psql"].iter().all(|t| tool(t).is_some());
    if !on {
        eprintln!("skipped: set TRAMA_TEST_LIVE_PG=1 with initdb, pg_ctl and psql on PATH");
    }
    on
}

pub struct Cluster {
    dir: PathBuf,
    pub port: u16,
}

impl Cluster {
    pub fn start(dir: &Path) -> Self {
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

    pub fn sql(&self, statement: &str) {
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

pub fn rows(update: &Value) -> Vec<Value> {
    update["reading"]["rows"].as_array().cloned().unwrap_or_default()
}

pub fn use_count(running: &Running, scope: &str) -> u64 {
    running.app.store.health(scope, dashboard_core::Subject::Connection, "c-pg").map(|h| h.use_count).unwrap_or(0)
}
