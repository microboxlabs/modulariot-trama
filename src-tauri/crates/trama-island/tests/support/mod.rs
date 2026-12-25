#![allow(dead_code)]

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// The DuckDB CLI of the desktop app, or `TRAMA_DUCKDB`; `None` prints why the test is skipped.
pub fn duckdb() -> Option<PathBuf> {
    let path = std::env::var_os("TRAMA_DUCKDB")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support/com.microboxlabs.trama/capacidades/engine/2.0.1/duckdb")))?;
    if path.is_file() {
        Some(path)
    } else {
        eprintln!("skipped: no DuckDB CLI at {}; set TRAMA_DUCKDB", path.display());
        None
    }
}

/// An events endpoint that records each request and answers the next status of its
/// script, then 202.
pub struct Events {
    pub url: String,
    received: Arc<Mutex<Vec<Value>>>,
}

/// One HTTP/1.1 request: its path, authorization header and JSON body.
pub async fn request(sock: &mut TcpStream) -> Option<Value> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let (head, length) = loop {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let text = String::from_utf8_lossy(&buf[..i]).to_string();
            let length = text.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length")).and_then(|(_, v)| v.trim().parse().ok())).unwrap_or(0);
            break (i + 4, length);
        }
    };
    while buf.len() < head + length {
        let n = sock.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let text = String::from_utf8_lossy(&buf[..head]).to_string();
    let path = text.lines().next()?.split_whitespace().nth(1)?.to_string();
    let auth = text.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).map(|(_, v)| v.trim().to_string())).unwrap_or_default();
    let body: Value = serde_json::from_slice(&buf[head..head + length]).unwrap_or(Value::Null);
    Some(json!({ "path": path, "authorization": auth, "body": body }))
}

impl Events {
    pub async fn start(script: Vec<u16>) -> Events {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(vec![]));
        let script = Arc::new(Mutex::new(VecDeque::from(script)));
        let log = received.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (log, script) = (log.clone(), script.clone());
                tokio::spawn(async move {
                    let Some(req) = request(&mut sock).await else { return };
                    log.lock().unwrap().push(req);
                    let status = script.lock().unwrap().pop_front().unwrap_or(202);
                    let reply = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
                    let _ = sock.write_all(reply.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        Events { url, received }
    }

    pub fn received(&self) -> Vec<Value> {
        self.received.lock().unwrap().clone()
    }
}
