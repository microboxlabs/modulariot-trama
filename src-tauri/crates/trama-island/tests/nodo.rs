//! `serve` against a sharing server that this file plays on 127.0.0.1: the stream, queries on a
//! SQLite connection, the posted results, the log, reconnects and exits.

mod support;

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use trama_board::live::runner::{JOBS_PATH, STREAM_PATH};
use trama_island::{query_log_path, Config, Exit, Runner};

const TOKEN: &str = "r_1.clave-de-prueba";
const WAIT: Duration = Duration::from_secs(10);

fn env(name: &str) -> Option<String> {
    (name == "NODO_TOKEN").then(|| TOKEN.to_string())
}

/// An open stream: its request and the events to write. Dropping it closes the connection
/// without ending the body.
struct Stream {
    request: Value,
    events: mpsc::UnboundedSender<String>,
}

impl Stream {
    fn send(&self, name: &str, data: Value) {
        self.events.send(format!("event: {name}\ndata: {data}\n\n")).unwrap();
    }
}

/// Stream requests get the statuses of `script` first, then 200 and the events the test
/// writes, as chunks. Posted results get 204.
struct Server {
    url: String,
    streams: mpsc::UnboundedReceiver<Stream>,
    posts: mpsc::UnboundedReceiver<Value>,
}

impl Server {
    async fn start(script: Vec<u16>) -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (stream_tx, streams) = mpsc::unbounded_channel();
        let (post_tx, posts) = mpsc::unbounded_channel();
        let script = Arc::new(Mutex::new(VecDeque::from(script)));
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (stream_tx, post_tx, script) = (stream_tx.clone(), post_tx.clone(), script.clone());
                tokio::spawn(async move {
                    let Some(request) = support::request(&mut sock).await else { return };
                    if request["path"] != STREAM_PATH {
                        let _ = post_tx.send(request);
                        let _ = sock.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let status = script.lock().unwrap().pop_front();
                    if let Some(status) = status {
                        let body = json!({ "error": { "code": "unauthenticated", "message": "Inicia sesión para continuar." } }).to_string();
                        let answer = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = sock.write_all(answer.as_bytes()).await;
                        return;
                    }
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";
                    if sock.write_all(head.as_bytes()).await.is_err() {
                        return;
                    }
                    let (events, mut queued) = mpsc::unbounded_channel::<String>();
                    if stream_tx.send(Stream { request, events }).is_err() {
                        return;
                    }
                    while let Some(text) = queued.recv().await {
                        if sock.write_all(format!("{:x}\r\n{text}\r\n", text.len()).as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Server { url, streams, posts }
    }

    async fn stream(&mut self) -> Stream {
        tokio::time::timeout(WAIT, self.streams.recv()).await.expect("the runner opens a stream").unwrap()
    }

    async fn post(&mut self) -> Value {
        tokio::time::timeout(WAIT, self.posts.recv()).await.expect("the runner posts a result").unwrap()
    }
}

struct Setup {
    _dir: tempfile::TempDir,
    root: PathBuf,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let db = rusqlite::Connection::open(root.join("inventario.sqlite")).unwrap();
    db.execute_batch(&std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/inventario.sql")).unwrap()).unwrap();
    Setup { _dir: dir, root }
}

fn config_text(url: &str) -> String {
    format!("project = \"nodo\"\n\n[server]\nurl = \"{url}\"\ntoken_env = \"NODO_TOKEN\"\n\n[connections.inventario]\ntype = \"SQLITE\"\nsettings = {{ path = \"inventario.sqlite\" }}\n")
}

fn config(s: &Setup, url: &str) -> Config {
    Config::parse(&config_text(url), &s.root).unwrap()
}

/// The runner in a task until the sender turns true.
fn serve(config: Config) -> (watch::Sender<bool>, JoinHandle<Exit>) {
    let runner = Runner::new(config, &env).unwrap().with_backoff(Duration::from_millis(20));
    let (stop, stopped) = watch::channel(false);
    (stop, tokio::spawn(async move { runner.serve(stopped).await }))
}

async fn exit(serving: JoinHandle<Exit>) -> Exit {
    tokio::time::timeout(WAIT, serving).await.expect("serve ends").unwrap()
}

fn ready() -> Value {
    json!({ "runner": "r_1", "name": "Bodega central", "connections": ["inventario"] })
}

fn job(id: &str, connection: &str, statement: &str) -> Value {
    json!({
        "job": id, "share": "s_1", "board": "Inventario",
        "request": {
            "connectionId": connection, "kind": "SQL", "statement": statement,
            "parameters": [{ "name": "bodega", "type": "string", "required": true, "value": "Central" }]
        },
        "limits": { "maxRows": 5000, "maxBytes": 2097152, "timeoutMs": 20000 }
    })
}

/// The lines of the query log once it has `n`.
async fn lines(path: &Path, n: usize) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        if text.lines().count() >= n || tokio::time::Instant::now() > deadline {
            return text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_posts_its_rows_and_writes_one_log_line() {
    let s = setup();
    let mut server = Server::start(vec![]).await;
    let (stop, serving) = serve(config(&s, &server.url));
    let stream = server.stream().await;
    assert_eq!(stream.request["authorization"], format!("Bearer {TOKEN}"));
    assert_eq!(stream.request["body"], json!({ "connections": [{ "id": "inventario", "type": "SQLITE" }], "version": env!("CARGO_PKG_VERSION") }));
    stream.send("ready", ready());
    stream.send("run", job("j_1", "inventario", "select producto, stock from stock where bodega = ?1 order by producto"));
    stream.send("run", job("j_2", "ventas", "select 1"));
    stream.send("run", json!({ "job": "j_3", "share": "s_1" }));

    let mut posts = [server.post().await, server.post().await, server.post().await];
    posts.sort_by_key(|p| p["path"].as_str().unwrap().to_string());
    assert_eq!(posts[0]["path"], format!("{JOBS_PATH}/j_1"));
    assert_eq!(posts[0]["authorization"], format!("Bearer {TOKEN}"));
    let reading = &posts[0]["body"]["reading"];
    assert_eq!(reading["columns"], json!(["producto", "stock"]));
    assert_eq!(reading["rows"], json!([{ "producto": "P-1", "stock": 2 }, { "producto": "P-2", "stock": 10 }, { "producto": "P-3", "stock": 5 }]));
    assert_eq!((&reading["rowCount"], &reading["truncated"]), (&json!(3), &json!(false)));
    assert_eq!(posts[1]["path"], format!("{JOBS_PATH}/j_2"));
    assert_eq!(posts[1]["body"]["error"]["kind"], "not_found", "a connection the config lacks: {}", posts[1]);
    assert_eq!((&posts[2]["path"], &posts[2]["body"]["error"]["kind"]), (&json!(format!("{JOBS_PATH}/j_3")), &json!("invalid")), "a job this build cannot read");

    let log = lines(&query_log_path(&s.root.join("nodo")), 2).await;
    assert_eq!(log.len(), 2);
    let ok = log.iter().find(|l| l["status"] == "ok").unwrap();
    assert_eq!((&ok["share"], &ok["board"], &ok["connection"], &ok["rows"]), (&json!("s_1"), &json!("Inventario"), &json!("inventario"), &json!(3)));
    assert_eq!(ok["request"]["statement"], "select producto, stock from stock where bodega = ?1 order by producto");
    assert!(ok["ms"].is_u64() && ok["at"].as_str().unwrap().ends_with('Z'), "{ok}");
    assert!(ok.get("error").is_none());
    let failed = log.iter().find(|l| l["status"] == "error").unwrap();
    assert_eq!((&failed["connection"], &failed["rows"]), (&json!("ventas"), &json!(0)));
    assert!(failed["error"].as_str().unwrap().starts_with("not_found: "), "{failed}");

    stop.send_replace(true);
    assert_eq!(exit(serving).await, Exit::Stopped);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_runner_reconnects_until_another_process_takes_its_place() {
    let s = setup();
    let mut server = Server::start(vec![503]).await;
    let (_stop, serving) = serve(config(&s, &server.url));
    let first = server.stream().await;
    first.send("ready", ready());
    drop(first);
    let second = server.stream().await;
    assert_eq!(second.request["body"]["connections"][0]["id"], "inventario");
    second.send("revoked", json!({ "reason": "shutdown" }));
    let third = server.stream().await;
    third.send("revoked", json!({ "reason": "replaced" }));
    let Exit::Refused(message) = exit(serving).await else { panic!("a replaced runner exits") };
    assert!(message.contains("Otro proceso"), "{message}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_token_or_a_deleted_runner_ends_serve() {
    let s = setup();
    let server = Server::start(vec![401]).await;
    let (_stop, serving) = serve(config(&s, &server.url));
    let Exit::Refused(message) = exit(serving).await else { panic!("a refused token exits") };
    assert!(message.contains("401") && message.contains("NODO_TOKEN"), "{message}");

    let mut server = Server::start(vec![]).await;
    let (_stop, serving) = serve(config(&s, &server.url));
    let stream = server.stream().await;
    stream.send("revoked", json!({ "reason": "deleted" }));
    let Exit::Refused(message) = exit(serving).await else { panic!("a deleted runner exits") };
    assert!(message.contains("se quitó"), "{message}");
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_waits_for_the_queries_in_progress() {
    let s = setup();
    let mut server = Server::start(vec![]).await;
    let (stop, serving) = serve(config(&s, &server.url));
    let stream = server.stream().await;
    let mut slow = job("j_lento", "inventario", "with recursive n(i) as (select 1 union all select i + 1 from n where i < 3000000) select count(*) as n from n");
    slow["request"]["parameters"] = json!([]);
    stream.send("run", slow);
    stream.send("run", job("j_1", "inventario", "select producto from stock where bodega = ?1"));
    assert_eq!(server.post().await["path"], format!("{JOBS_PATH}/j_1"), "the quick query answers first");
    stop.send_replace(true);
    assert_eq!(exit(serving).await, Exit::Stopped);
    let slow = server.posts.try_recv().expect("serve returns after the slow query posted its result");
    assert_eq!(slow["body"]["reading"]["rows"], json!([{ "n": 3000000 }]));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_binary_exits_0_on_sigterm_1_when_refused_and_2_without_the_token() {
    use std::io::{BufRead, Read};
    use std::process::{Command, Stdio};
    let s = setup();
    let file = s.root.join("nodo.toml");
    let serve = |token: Option<&str>| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_trama-island"));
        c.args(["serve", "--config"]).arg(&file).env_remove("NODO_TOKEN").stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(t) = token {
            c.env("NODO_TOKEN", t);
        }
        c
    };
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).to_string();

    let refusing = Server::start(vec![401]).await;
    std::fs::write(&file, config_text(&refusing.url)).unwrap();
    let missing = serve(None).output().unwrap();
    assert_eq!(missing.status.code(), Some(2));
    assert!(text(&missing.stderr).contains("NODO_TOKEN"), "{}", text(&missing.stderr));
    let refused = serve(Some(TOKEN)).output().unwrap();
    assert_eq!(refused.status.code(), Some(1));
    assert!(text(&refused.stderr).contains("rechazó la clave del nodo (401)"), "{}", text(&refused.stderr));

    let mut server = Server::start(vec![]).await;
    std::fs::write(&file, config_text(&server.url)).unwrap();
    let mut child = serve(Some(TOKEN)).spawn().unwrap();
    let stream = server.stream().await;
    stream.send("ready", ready());
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = std::io::BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    let connected = rx.recv_timeout(WAIT).expect("serve prints a line when connected");
    assert_eq!(connected.trim(), format!("Nodo «Bodega central» conectado a {} · 1 conexión: inventario", server.url));
    Command::new("kill").args(["-TERM", &child.id().to_string()]).status().unwrap();
    let deadline = std::time::Instant::now() + WAIT;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("serve did not exit after SIGTERM");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let mut stderr = String::new();
    child.stderr.take().unwrap().read_to_string(&mut stderr).unwrap();
    assert_eq!(status.code(), Some(0), "{stderr}");
    assert!(stderr.contains("Registro de consultas: ") && stderr.contains("espera las que están en curso"), "{stderr}");
}

#[test]
fn serve_needs_a_server_a_token_and_valid_connection_ids() {
    let s = setup();
    let url = "http://127.0.0.1:9";
    let refused = |c: Config, env: &dyn Fn(&str) -> Option<String>| Runner::new(c, env).err().unwrap();
    let mut no_server = config(&s, url);
    no_server.server = None;
    assert!(refused(no_server, &env).contains("[server]"));
    assert!(refused(config(&s, url), &|_| None).contains("NODO_TOKEN"));
    let mut spaced = config(&s, url);
    let inventario = spaced.connections.remove("inventario").unwrap();
    spaced.connections.insert("mi conexión".into(), inventario.clone());
    assert!(refused(spaced, &env).contains("mi conexión"));
    let mut many = config(&s, url);
    many.connections.extend((0..50).map(|i| (format!("c{i}"), inventario.clone())));
    assert!(refused(many, &env).contains("de 1 a 50"));
    let mut none = config(&s, url);
    none.connections.clear();
    assert!(refused(none, &env).contains("de 1 a 50"));
    assert!(Runner::new(config(&s, url), &env).is_ok(), "serve needs no duckdb");
}
