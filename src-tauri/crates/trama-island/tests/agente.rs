//! `agent` against a platform this file plays on 127.0.0.1: enrollment, OpAMP over WebSocket and HTTP,
//! the remote config, a scheduled run of the `isla-demo` fixture (skipped without the DuckDB
//! CLI), run reports, findings, the restart command and refusals.

mod support;

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use prost::Message as _;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use trama_island::agent::{self, Ending, Options, Timing};
use trama_island::install::Install;
use trama_island::opamp::proto::{
    any_value, AgentConfigMap, AgentConfigObject, AgentRemoteConfig, AgentToServer, CommandType, RemoteConfigStatuses, ServerToAgent, ServerToAgentCommand,
};
use trama_island::opamp::{self, CAPABILITIES};

const WAIT: Duration = Duration::from_secs(20);
const ENROLLMENT: &str = "mti_dG9rZW4tZGUtcHJ1ZWJh";

struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_request(sock: &mut TcpStream) -> Option<Request> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let head = loop {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
    };
    let text = String::from_utf8_lossy(&buf[..head]).to_string();
    let mut lines = text.lines();
    let mut first = lines.next()?.split_whitespace();
    let (method, path) = (first.next()?.to_string(), first.next()?.to_string());
    let headers: HashMap<String, String> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    while buf.len() < head + length {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Some(Request { method, path, headers, body: buf[head..head + length].to_vec() })
}

enum In {
    Message(Box<AgentToServer>),
    Close(Option<u16>),
    Gone,
}

enum Out {
    Message(Box<ServerToAgent>),
    Close(u16, String),
}

/// One OpAMP connection the platform accepted.
struct Connection {
    authorization: String,
    from: mpsc::UnboundedReceiver<In>,
    to: std::sync::mpsc::Sender<Out>,
}

impl Connection {
    async fn next(&mut self) -> AgentToServer {
        match tokio::time::timeout(WAIT, self.from.recv()).await.expect("the island sends a message") {
            Some(In::Message(m)) => *m,
            Some(In::Close(code)) => panic!("the island closed the connection ({code:?})"),
            _ => panic!("the connection ended"),
        }
    }

    /// The first message that matches, skipping the others.
    async fn until(&mut self, what: impl Fn(&AgentToServer) -> bool) -> AgentToServer {
        let deadline = Instant::now() + WAIT;
        loop {
            assert!(Instant::now() < deadline, "no message matched");
            let m = self.next().await;
            if what(&m) {
                return m;
            }
        }
    }

    async fn closed(&mut self) -> Option<u16> {
        loop {
            match tokio::time::timeout(WAIT, self.from.recv()).await.expect("the island closes the connection") {
                Some(In::Message(_)) => {}
                Some(In::Close(code)) => return code,
                Some(In::Gone) | None => return None,
            }
        }
    }

    fn send(&self, m: ServerToAgent) {
        self.to.send(Out::Message(Box::new(m))).unwrap();
    }

    fn close(&self, code: u16, reason: &str) {
        self.to.send(Out::Close(code, reason.into())).unwrap();
    }
}

/// Speaks WebSocket on the accepted socket until either side closes it.
fn websocket(stream: std::net::TcpStream, from: mpsc::UnboundedSender<In>, to: std::sync::mpsc::Receiver<Out>) {
    use tungstenite::protocol::{frame::coding::CloseCode, CloseFrame, Role};
    stream.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
    let mut ws = tungstenite::WebSocket::from_raw_socket(stream, Role::Server, None);
    loop {
        loop {
            let sent = match to.try_recv() {
                Ok(Out::Message(m)) => ws.send(tungstenite::Message::Binary(opamp::encode(&m).into())),
                Ok(Out::Close(code, reason)) => ws.close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => return,
            };
            if sent.is_err() {
                let _ = from.send(In::Gone);
                return;
            }
        }
        match ws.read() {
            Ok(tungstenite::Message::Binary(b)) => {
                let _ = from.send(In::Message(Box::new(opamp::decode(&b).expect("an OpAMP frame"))));
            }
            Ok(tungstenite::Message::Close(frame)) => {
                let _ = from.send(In::Close(frame.map(|f| u16::from(f.code))));
                let _ = ws.flush();
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => {
                let _ = from.send(In::Gone);
                return;
            }
        }
    }
}

#[derive(Default)]
struct Script {
    /// The status of the enrollment answer; 200 when unset.
    enroll: Option<u16>,
    /// Statuses for the first upgrades; after them every upgrade is accepted.
    upgrades: VecDeque<u16>,
}

/// One OpAMP post the platform answered.
struct Poll {
    authorization: String,
    content_type: String,
    message: AgentToServer,
}

struct Platform {
    url: String,
    polls: mpsc::UnboundedReceiver<Poll>,
    /// Answers for the next posts; a post finds none gets 200 and an empty reply.
    answers: Arc<Mutex<VecDeque<(u16, ServerToAgent)>>>,
    enrolls: mpsc::UnboundedReceiver<Value>,
    runs: mpsc::UnboundedReceiver<Value>,
    events: mpsc::UnboundedReceiver<Value>,
    /// When each upgrade arrived and its answer.
    upgrades: Arc<Mutex<Vec<(Instant, u16)>>>,
    connections: mpsc::UnboundedReceiver<Connection>,
}

fn answer(status: u16, body: &str) -> String {
    format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

impl Platform {
    async fn start(script: Script) -> Platform {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (enroll_tx, enrolls) = mpsc::unbounded_channel();
        let (runs_tx, runs) = mpsc::unbounded_channel();
        let (events_tx, events) = mpsc::unbounded_channel();
        let (conn_tx, connections) = mpsc::unbounded_channel();
        let (polls_tx, polls) = mpsc::unbounded_channel();
        let answers: Arc<Mutex<VecDeque<(u16, ServerToAgent)>>> = Arc::default();
        let queued = answers.clone();
        let upgrades = Arc::new(Mutex::new(vec![]));
        let script = Arc::new(Mutex::new(script));
        let seen = upgrades.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (enroll_tx, runs_tx, events_tx, conn_tx, script, seen) = (enroll_tx.clone(), runs_tx.clone(), events_tx.clone(), conn_tx.clone(), script.clone(), seen.clone());
                let (polls_tx, queued) = (polls_tx.clone(), queued.clone());
                tokio::spawn(async move {
                    let Some(req) = read_request(&mut sock).await else { return };
                    let auth = req.headers.get("authorization").cloned().unwrap_or_default();
                    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
                    let reply = match (req.method.as_str(), req.path.as_str()) {
                        ("POST", "/api/v1/trama/islands/enroll") => {
                            let _ = enroll_tx.send(body);
                            match script.lock().unwrap().enroll {
                                Some(status) => answer(status, r#"{"error":"enrollment_invalid"}"#),
                                None => answer(200, &json!({ "island": { "id": "i-1", "name": "Bodega de prueba" }, "organization": { "slug": "demo", "name": "Organización de prueba" }, "serviceAccountId": "sa-1", "keyId": "k-1" }).to_string()),
                            }
                        }
                        ("POST", "/api/v1/trama/islands/runs") => {
                            let _ = runs_tx.send(json!({ "authorization": auth, "body": body }));
                            "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n".to_string()
                        }
                        ("POST", "/api/v1/orgs/demo/integrations/events") => {
                            let _ = events_tx.send(json!({ "authorization": auth, "body": body }));
                            answer(202, "{}")
                        }
                        ("POST", "/api/v1/trama/opamp") => {
                            let message = AgentToServer::decode(req.body.as_slice()).expect("a bare AgentToServer");
                            let content_type = req.headers.get("content-type").cloned().unwrap_or_default();
                            let _ = polls_tx.send(Poll { authorization: auth, content_type, message });
                            let (status, reply) = queued.lock().unwrap().pop_front().unwrap_or((200, ServerToAgent { capabilities: 7, ..Default::default() }));
                            let body = reply.encode_to_vec();
                            let mut out = format!("HTTP/1.1 {status} X\r\nContent-Type: application/x-protobuf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
                            out.extend(body);
                            let _ = sock.write_all(&out).await;
                            let _ = sock.shutdown().await;
                            return;
                        }
                        ("GET", "/api/v1/trama/opamp") => {
                            let status = script.lock().unwrap().upgrades.pop_front();
                            seen.lock().unwrap().push((Instant::now(), status.unwrap_or(101)));
                            if let Some(status) = status {
                                answer(status, "")
                            } else {
                                let key = req.headers.get("sec-websocket-key").cloned().unwrap_or_default();
                                let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
                                let head = format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
                                if sock.write_all(head.as_bytes()).await.is_err() {
                                    return;
                                }
                                let stream = sock.into_std().unwrap();
                                stream.set_nonblocking(false).unwrap();
                                let (from_tx, from) = mpsc::unbounded_channel();
                                let (to, to_rx) = std::sync::mpsc::channel();
                                std::thread::spawn(move || websocket(stream, from_tx, to_rx));
                                let _ = conn_tx.send(Connection { authorization: auth, from, to });
                                return;
                            }
                        }
                        _ => answer(404, "{}"),
                    };
                    let _ = sock.write_all(reply.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        Platform { url, polls, answers, enrolls, runs, events, upgrades, connections }
    }

    async fn poll(&mut self) -> Poll {
        tokio::time::timeout(WAIT, self.polls.recv()).await.expect("the island posts").unwrap()
    }

    /// The first post that matches, skipping the others.
    async fn poll_until(&mut self, what: impl Fn(&AgentToServer) -> bool) -> Poll {
        let deadline = Instant::now() + WAIT;
        loop {
            assert!(Instant::now() < deadline, "no post matched");
            let p = self.poll().await;
            if what(&p.message) {
                return p;
            }
        }
    }

    fn answer(&self, status: u16, m: ServerToAgent) {
        self.answers.lock().unwrap().push_back((status, m));
    }

    async fn enroll(&mut self) -> Value {
        tokio::time::timeout(WAIT, self.enrolls.recv()).await.expect("the island enrolls").unwrap()
    }

    async fn connection(&mut self) -> Connection {
        tokio::time::timeout(WAIT, self.connections.recv()).await.expect("the island connects").unwrap()
    }

    async fn runs(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(60), self.runs.recv()).await.expect("the island posts its run reports").unwrap()
    }
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

struct Setup {
    _dir: tempfile::TempDir,
    root: PathBuf,
    data: PathBuf,
    base: PathBuf,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let base = root.join("inventario.sqlite");
    let db = rusqlite::Connection::open(&base).unwrap();
    db.execute_batch(&std::fs::read_to_string(fixtures().join("inventario.sql")).unwrap()).unwrap();
    std::fs::copy(fixtures().join("minimos.csv"), root.join("minimos.csv")).unwrap();
    Setup { data: root.join("isla"), _dir: dir, root, base }
}

fn timing() -> Timing {
    Timing { heartbeat: Duration::from_millis(300), first_wait: Duration::from_millis(20), refused_wait: Duration::from_millis(800), drain: Duration::from_secs(5), reports_every: Duration::from_millis(200), websocket_again: Duration::from_secs(60) }
}

fn options(s: &Setup, platform: &str, duckdb: Option<PathBuf>) -> Options {
    let install = Install { duckdb: duckdb.or_else(|| Some(PathBuf::from("/no/existe/duckdb"))), recipes_dir: Some(fixtures()), send_error_text: false, connections: Default::default() };
    Options { data: s.data.clone(), install, platform: Some(platform.into()), enrollment: Some(ENROLLMENT.into()), env: Arc::new(|_| None), timing: timing() }
}

fn start(options: Options) -> (watch::Sender<bool>, tokio::task::JoinHandle<Result<Ending, agent::Fatal>>) {
    let (stop, stopped) = watch::channel(false);
    (stop, tokio::spawn(agent::run(options, stopped)))
}

/// The claims of a token signed by the island's key.
fn claims(authorization: &str, signing_key: &str, platform: &str) -> Value {
    let token = authorization.strip_prefix("Bearer ").expect("a bearer token");
    let public = URL_SAFE_NO_PAD.decode(signing_key).unwrap();
    let header = jsonwebtoken::decode_header(token).unwrap();
    assert_eq!((header.alg, header.kid.as_deref()), (Algorithm::EdDSA, Some("k-1")));
    let mut v = Validation::new(Algorithm::EdDSA);
    v.set_audience(&[platform]);
    v.set_issuer(&["sa-1"]);
    jsonwebtoken::decode::<Value>(token, &DecodingKey::from_ed_der(&public), &v).expect("a token of the island").claims
}

fn seal(public: &str, plaintext: &Value) -> String {
    let key: [u8; 32] = URL_SAFE_NO_PAD.decode(public).unwrap().try_into().unwrap();
    STANDARD.encode(crypto_box::PublicKey::from(key).seal(&mut crypto_box::aead::OsRng, &serde_json::to_vec(plaintext).unwrap()).unwrap())
}

/// A remote config of `plan` with the `inventario` connection sealed for the island.
fn remote(s: &Setup, encryption_key: &str, plan: &Value) -> (ServerToAgent, Vec<u8>) {
    let path = s.base.to_string_lossy().to_string();
    let inventario = seal(encryption_key, &json!({ "format": 1, "name": "inventario", "type": "SQLITE", "target": path, "settings": { "path": path }, "credential": null }));
    let connections = json!({ "format": 1, "connections": [{ "name": "inventario", "type": "SQLITE", "sealed": inventario }], "boardServer": null });
    let (plan, connections) = (serde_json::to_vec(plan).unwrap(), serde_json::to_vec(&connections).unwrap());
    let hash = trama_island::plan::hash(&plan, &connections);
    let file = |body: Vec<u8>| AgentConfigObject { body, content_type: "application/json".into(), role: String::new() };
    let config = AgentConfigMap { config_map: HashMap::from([("plan.json".to_string(), file(plan)), ("connections.json".to_string(), file(connections))]) };
    let message = ServerToAgent { remote_config: Some(AgentRemoteConfig { config: Some(config), config_hash: hash.clone() }), capabilities: 7, ..Default::default() };
    (message, hash)
}

fn plan(s: &Setup, schedule: Value, requests: Value) -> Value {
    json!({
        "format": 1, "number": 1,
        "recipes": [{
            "recipe": "isla-demo",
            "connections": { "inventario": "inventario" },
            "parameters": {},
            "files": { "minimos": s.root.join("minimos.csv").to_string_lossy() },
            "schedule": schedule
        }],
        "requests": requests,
        "limits": {},
        "serveTables": false
    })
}

fn effective(m: &AgentToServer) -> Option<Value> {
    let body = &m.effective_config.as_ref()?.config_map.as_ref()?.config_map.get("effective.json")?.body;
    serde_json::from_slice(body).ok()
}

fn status(m: &AgentToServer) -> Option<RemoteConfigStatuses> {
    m.remote_config_status.as_ref().and_then(|s| RemoteConfigStatuses::try_from(s.status).ok())
}

fn attribute(m: &AgentToServer, key: &str) -> Option<String> {
    let d = m.agent_description.as_ref()?;
    let kv = d.identifying_attributes.iter().chain(&d.non_identifying_attributes).find(|kv| kv.key == key)?;
    match kv.value.as_ref()?.value.as_ref()? {
        any_value::Value::StringValue(s) => Some(s.clone()),
        _ => None,
    }
}

fn restart() -> ServerToAgent {
    ServerToAgent { command: Some(ServerToAgentCommand { r#type: CommandType::Restart as i32, command_id: vec![] }), capabilities: 7, ..Default::default() }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_island_enrolls_applies_its_plan_runs_a_recipe_and_restarts_on_command() {
    let s = setup();
    let duckdb = support::duckdb();
    let mut platform = Platform::start(Script::default()).await;
    let (_stop, running) = start(options(&s, &platform.url, duckdb.clone()));

    let enroll = platform.enroll().await;
    assert_eq!(enroll["token"], ENROLLMENT);
    let signing_key = enroll["signingKey"].as_str().unwrap().to_string();
    let encryption_key = enroll["encryptionKey"].as_str().unwrap().to_string();
    assert_eq!((URL_SAFE_NO_PAD.decode(&signing_key).unwrap().len(), URL_SAFE_NO_PAD.decode(&encryption_key).unwrap().len()), (32, 32));
    assert_eq!(enroll["agent"]["version"], env!("CARGO_PKG_VERSION"));
    assert!(enroll["agent"]["os"].is_string() && enroll["agent"]["arch"].is_string(), "{enroll}");

    let mut conn = platform.connection().await;
    let token = claims(&conn.authorization, &signing_key, &platform.url);
    assert_eq!(token["sub"], "sa-1");
    assert_eq!(token["exp"].as_u64().unwrap() - token["iat"].as_u64().unwrap(), 60);
    let identity: Value = serde_json::from_str(&std::fs::read_to_string(s.data.join("datos/isla/identidad.json")).unwrap()).unwrap();
    assert_eq!((&identity["islandId"], &identity["organization"]["slug"], &identity["keyId"], &identity["platform"]), (&json!("i-1"), &json!("demo"), &json!("k-1"), &json!(platform.url)));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &str| std::fs::metadata(s.data.join(p)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode("datos/isla/claves"), mode("datos/isla/claves/firma.key"), mode("datos/isla/claves/sobre.key")), (0o700, 0o600, 0o600));
    }

    let first = conn.next().await;
    let uid = uuid::Uuid::parse_str(identity["instanceUid"].as_str().unwrap()).unwrap();
    assert_eq!((first.sequence_num, first.capabilities, first.instance_uid.as_slice()), (0, CAPABILITIES, uid.as_bytes().as_slice()));
    assert_eq!(attribute(&first, "service.name").as_deref(), Some("trama-island"));
    assert_eq!(attribute(&first, "service.instance.id"), Some(uid.to_string()));
    assert!(attribute(&first, "os.type").is_some() && attribute(&first, "host.arch").is_some());
    assert!(first.health.as_ref().unwrap().healthy);
    assert_eq!(effective(&first).unwrap(), json!({ "format": 1, "plan": 0, "connections": [], "recipes": [], "tables": [], "serveTables": false, "boardServer": "none" }));
    assert_eq!(status(&first), Some(RemoteConfigStatuses::Unset));

    let (message, hash) = remote(&s, &encryption_key, &plan(&s, json!({ "every": "1h" }), json!([])));
    conn.send(message);
    let applying = conn.until(|m| m.remote_config_status.is_some()).await;
    assert_eq!(status(&applying), Some(RemoteConfigStatuses::Applying));
    let applied = conn.until(|m| status(m) == Some(RemoteConfigStatuses::Applied)).await;
    assert_eq!(applied.remote_config_status.as_ref().unwrap().last_remote_config_hash, hash);
    let shown = effective(&applied).expect("the new plan is in the effective config");
    assert_eq!(shown["plan"], 1);
    assert_eq!(shown["connections"], json!([{ "name": "inventario", "type": "SQLITE", "source": "plan", "host": null, "usable": true }]));
    assert_eq!(shown["recipes"], json!([{ "recipe": "isla-demo", "schedule": { "every": "1h" } }]));
    assert!(s.data.join("datos/isla/plan.json").is_file());

    if duckdb.is_some() {
        let posted = platform.runs().await;
        claims(posted["authorization"].as_str().unwrap(), &signing_key, &platform.url);
        let run = &posted["body"]["runs"][0];
        assert_eq!((&run["recipe"], &run["status"], &run["requestId"], &run["error"]), (&json!("isla-demo"), &json!("ok"), &Value::Null, &Value::Null), "{run}");
        assert!(run["scheduledAt"].is_string() && run["finishedAt"].is_string(), "{run}");
        assert_eq!(uuid::Uuid::parse_str(run["id"].as_str().unwrap()).unwrap().get_version_num(), 7);
        assert_eq!((&run["rowsRead"], &run["findingsOpen"]), (&json!(7), &json!(2)));
        assert_eq!((&run["tables"][0]["table"], &run["tables"][0]["rows"]), (&json!("isla_stock"), &json!(3)));
        let stock = run["sources"].as_array().unwrap().iter().find(|x| x["source"] == "stock_bodega").unwrap();
        assert_eq!((&stock["connection"], &stock["rows"]), (&json!("inventario"), &json!(3)));

        let event = tokio::time::timeout(WAIT, platform.events.recv()).await.unwrap().unwrap();
        claims(event["authorization"].as_str().unwrap(), &signing_key, &platform.url);
        assert_eq!((&event["body"]["eventType"], &event["body"]["context"]["proyecto"]), (&json!("trama.hallazgo.abierto"), &json!("Bodega de prueba")));
        let reported = conn.until(|m| effective(m).is_some_and(|e| e["tables"] == json!(["isla_stock"]))).await;
        let recetas = reported.health.as_ref().map(|h| h.component_health_map["recetas"].healthy);
        assert!(recetas.unwrap_or(true));
        let log = std::fs::read_to_string(s.data.join("datos/isla/ejecuciones.jsonl")).unwrap();
        assert_eq!(serde_json::from_str::<Value>(log.lines().next().unwrap()).unwrap()["id"], run["id"]);
    }

    conn.send(ServerToAgent { flags: 1, capabilities: 7, ..Default::default() });
    let full = conn.until(|m| m.agent_description.is_some()).await;
    assert!(full.health.is_some() && full.effective_config.is_some() && full.remote_config_status.is_some());

    conn.send(restart());
    let last = conn.until(|m| m.agent_disconnect.is_some()).await;
    assert!(last.sequence_num > full.sequence_num);
    assert_eq!(conn.closed().await, Some(1000));
    let ended = tokio::time::timeout(WAIT, running).await.expect("the agent ends").unwrap();
    assert_eq!(ended, Ok(Ending::Restart));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_runs_once_also_after_a_restart() {
    let Some(duckdb) = support::duckdb() else { return };
    let s = setup();
    let mut platform = Platform::start(Script::default()).await;
    let (stop, running) = start(options(&s, &platform.url, Some(duckdb.clone())));
    let encryption_key = platform.enroll().await["encryptionKey"].as_str().unwrap().to_string();
    let mut conn = platform.connection().await;
    conn.next().await;
    let requests = json!([{ "id": "pedido-1", "recipe": "isla-demo", "at": "2026-12-24T10:00:00Z" }]);
    let (message, hash) = remote(&s, &encryption_key, &plan(&s, Value::Null, requests));
    conn.send(message);
    let run = platform.runs().await;
    assert_eq!((&run["body"]["runs"][0]["requestId"], &run["body"]["runs"][0]["scheduledAt"]), (&json!("pedido-1"), &Value::Null), "{run}");
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));
    assert!(conn.until(|m| m.agent_disconnect.is_some()).await.agent_disconnect.is_some());

    let (stop, running) = start(options(&s, &platform.url, Some(duckdb)));
    let mut again = platform.connection().await;
    let first = again.next().await;
    assert_eq!(first.remote_config_status.as_ref().map(|r| (r.last_remote_config_hash.clone(), r.status)), Some((hash, RemoteConfigStatuses::Applied as i32)), "the saved plan is in force");
    assert_eq!(effective(&first).unwrap()["plan"], 1);
    assert!(platform.enrolls.try_recv().is_err(), "an enrolled island does not enroll again");
    assert!(tokio::time::timeout(Duration::from_secs(2), platform.runs.recv()).await.is_err(), "the request ran before the restart");
    let agenda: Value = serde_json::from_str(&std::fs::read_to_string(s.data.join("datos/isla/agenda.json")).unwrap()).unwrap();
    assert!(agenda["requests"]["pedido-1"].is_string(), "{agenda}");
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_enrollment_sets_the_previous_plan_aside() {
    let s = setup();
    let mut platform = Platform::start(Script::default()).await;
    let (stop, running) = start(options(&s, &platform.url, None));
    let encryption_key = platform.enroll().await["encryptionKey"].as_str().unwrap().to_string();
    let mut conn = platform.connection().await;
    conn.next().await;
    let (message, _) = remote(&s, &encryption_key, &plan(&s, Value::Null, json!([])));
    conn.send(message);
    conn.until(|m| status(m) == Some(RemoteConfigStatuses::Applied)).await;
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));

    std::fs::remove_file(s.data.join("datos/isla/identidad.json")).unwrap();
    let (stop, running) = start(options(&s, &platform.url, None));
    platform.enroll().await;
    let first = platform.connection().await.next().await;
    assert_eq!((effective(&first).unwrap()["plan"].clone(), status(&first)), (json!(0), Some(RemoteConfigStatuses::Unset)), "the new identity waits for its own plan");
    let aside: Vec<PathBuf> = std::fs::read_dir(s.data.join("datos/isla")).unwrap().flatten().map(|e| e.path()).filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("anterior-")).collect();
    assert_eq!(aside.len(), 1, "{aside:?}");
    assert!(aside[0].join("plan.json").is_file() && !s.data.join("datos/isla/plan.json").exists());
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_upgrade_or_a_revoked_island_waits_before_trying_again() {
    let s = setup();
    let mut platform = Platform::start(Script { upgrades: VecDeque::from([401]), ..Default::default() }).await;
    let (stop, running) = start(options(&s, &platform.url, None));
    platform.enroll().await;
    let mut conn = platform.connection().await;
    conn.next().await;
    conn.close(1008, "revoked");
    let mut again = platform.connection().await;
    again.next().await;
    let attempts = platform.upgrades.lock().unwrap().clone();
    let answers: Vec<u16> = attempts.iter().map(|(_, a)| *a).collect();
    assert_eq!(answers, [401, 101, 101]);
    let refused_wait = timing().refused_wait;
    assert!(attempts[1].0 - attempts[0].0 >= refused_wait, "a 401 waits the refused time: {:?}", attempts[1].0 - attempts[0].0);
    assert!(attempts[2].0 - attempts[1].0 >= refused_wait, "a 1008 close waits the refused time");
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));
    assert!(again.until(|m| m.agent_disconnect.is_some()).await.agent_disconnect.is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_remote_config_keeps_the_plan_in_force() {
    let s = setup();
    let mut platform = Platform::start(Script::default()).await;
    let (stop, running) = start(options(&s, &platform.url, None));
    let encryption_key = platform.enroll().await["encryptionKey"].as_str().unwrap().to_string();
    let mut conn = platform.connection().await;
    conn.next().await;
    let mut bad = plan(&s, json!({ "every": "1m" }), json!([]));
    bad["number"] = json!(2);
    let (message, hash) = remote(&s, &encryption_key, &bad);
    conn.send(message);
    let failed = conn.until(|m| status(m) == Some(RemoteConfigStatuses::Failed)).await;
    let reported = failed.remote_config_status.unwrap();
    assert_eq!(reported.last_remote_config_hash, hash);
    assert!(reported.error_message.contains("schedule"), "{}", reported.error_message);
    assert!(!failed.health.as_ref().is_some_and(|h| h.healthy), "a failed plan makes the island unhealthy");
    assert!(!s.data.join("datos/isla/plan.json").exists());
    stop.send_replace(true);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Stopped));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_binary_exits_0_on_the_restart_command_and_2_when_it_cannot_enroll() {
    use std::process::Stdio;
    use tokio::process::Command;
    let s = setup();
    let agent = |platform: Option<&str>| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_trama-island"));
        c.args(["agent", "--data"]).arg(&s.data).env_remove("TRAMA_PLATFORM_URL").env("TRAMA_ISLAND_ENROLLMENT", ENROLLMENT).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        if let Some(p) = platform {
            c.env("TRAMA_PLATFORM_URL", p);
        }
        c
    };
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).to_string();

    let missing = agent(None).output().await.unwrap();
    assert_eq!(missing.status.code(), Some(2));
    assert!(text(&missing.stderr).contains("TRAMA_PLATFORM_URL"), "{}", text(&missing.stderr));
    let refusing = Platform::start(Script { enroll: Some(401), ..Default::default() }).await;
    let refused = agent(Some(&refusing.url)).output().await.unwrap();
    assert_eq!(refused.status.code(), Some(2));
    assert!(text(&refused.stderr).contains("token de alta"), "{}", text(&refused.stderr));

    let mut platform = Platform::start(Script::default()).await;
    let child = agent(Some(&platform.url)).spawn().unwrap();
    let mut conn = platform.connection().await;
    conn.next().await;
    conn.send(restart());
    let out = tokio::time::timeout(WAIT, child.wait_with_output()).await.expect("the agent exits after the restart command").unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert!(text(&out.stderr).contains("reiniciar"), "{}", text(&out.stderr));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_websocket_refused_by_a_proxy_falls_back_to_http_and_comes_back() {
    let s = setup();
    let mut platform = Platform::start(Script { upgrades: VecDeque::from([400, 400]), ..Default::default() }).await;
    let mut o = options(&s, &platform.url, None);
    o.timing.websocket_again = Duration::from_millis(1500);
    let (_stop, running) = start(o);
    let enroll = platform.enroll().await;
    let signing_key = enroll["signingKey"].as_str().unwrap().to_string();
    let encryption_key = enroll["encryptionKey"].as_str().unwrap().to_string();

    let first = platform.poll().await;
    assert_eq!(first.content_type, "application/x-protobuf");
    assert_eq!(claims(&first.authorization, &signing_key, &platform.url)["sub"], "sa-1");
    assert_eq!(first.message.sequence_num, 0);
    assert!(first.message.agent_description.is_some() && first.message.health.is_some() && first.message.effective_config.is_some());

    let (message, hash) = remote(&s, &encryption_key, &plan(&s, json!({ "every": "1h" }), json!([])));
    platform.answer(200, message);
    let applied = platform.poll_until(|m| status(m) == Some(RemoteConfigStatuses::Applied)).await;
    assert_eq!(applied.message.remote_config_status.as_ref().unwrap().last_remote_config_hash, hash);
    assert_eq!(effective(&applied.message).unwrap()["plan"], 1);

    platform.answer(200, ServerToAgent { flags: 1, capabilities: 7, ..Default::default() });
    let full = platform.poll_until(|m| m.agent_description.is_some()).await;
    assert!(full.message.sequence_num > applied.message.sequence_num);

    let mut conn = platform.connection().await;
    let back = conn.next().await;
    assert!(back.agent_description.is_some(), "the WebSocket starts with the full state");
    let attempts = platform.upgrades.lock().unwrap().clone();
    assert_eq!(attempts.iter().map(|(_, a)| *a).collect::<Vec<_>>(), [400, 400, 101]);
    assert!(attempts[1].0 - attempts[0].0 >= Duration::from_millis(1500), "WebSocket is tried again after websocket_again");

    conn.send(restart());
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Restart));
}

#[tokio::test(flavor = "multi_thread")]
async fn over_http_the_restart_comes_in_a_reply_and_a_401_waits_the_refused_time() {
    let s = setup();
    let mut platform = Platform::start(Script { upgrades: VecDeque::from([400, 400]), ..Default::default() }).await;
    let (_stop, running) = start(options(&s, &platform.url, None));
    platform.enroll().await;
    let first = platform.poll().await;
    platform.answer(401, ServerToAgent::default());
    let refused = platform.poll().await;
    let again = platform.poll().await;
    assert!(again.message.agent_description.is_some(), "a new session starts with the full state");
    assert!(again.message.sequence_num > refused.message.sequence_num && refused.message.sequence_num > first.message.sequence_num);
    let upgrades = platform.upgrades.lock().unwrap().clone();
    assert!(upgrades[1].0 - upgrades[0].0 >= timing().refused_wait, "a 401 waits the refused time");

    platform.answer(200, restart());
    let last = platform.poll_until(|m| m.agent_disconnect.is_some()).await;
    assert!(last.message.sequence_num > again.message.sequence_num);
    assert_eq!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap(), Ok(Ending::Restart));
}
