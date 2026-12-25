//! An HTTP/1.1 server on loopback for connector tests: each request goes to a handler and is logged.

use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Clone, Debug)]
pub(crate) struct Req {
    pub method: String,
    pub path: String,
    pub query: String,
    head: String,
    pub body: String,
}

impl Req {
    pub fn header(&self, name: &str) -> Option<String> {
        let prefix = format!("{}:", name.to_ascii_lowercase());
        self.head.lines().find(|l| l.to_ascii_lowercase().starts_with(&prefix)).map(|l| l[prefix.len()..].trim().to_string())
    }

    /// A query parameter, decoded.
    pub fn param(&self, name: &str) -> Option<String> {
        url::form_urlencoded::parse(self.query.as_bytes()).find(|(n, _)| n == name).map(|(_, v)| v.into_owned())
    }
}

pub(crate) struct Answer {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
    pub delay: Duration,
}

pub(crate) fn json(status: u16, body: &Value) -> Answer {
    Answer { status, content_type: "application/json", body: body.to_string().into_bytes(), delay: Duration::ZERO }
}

pub(crate) fn text(status: u16, content_type: &'static str, body: &str) -> Answer {
    Answer { status, content_type, body: body.as_bytes().to_vec(), delay: Duration::ZERO }
}

pub(crate) type Log = Arc<Mutex<Vec<Req>>>;
pub(crate) type Handler = Arc<dyn Fn(&Req) -> Answer + Send + Sync>;

async fn read_request(stream: &mut tokio::net::TcpStream) -> Option<Req> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = stream.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let length: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0))).unwrap_or(0);
    while buf.len() < head_end + length {
        let n = stream.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
    }
    let mut first = head.split_whitespace();
    let method = first.next()?.to_string();
    let target = first.next()?.to_string();
    let (path, query) = target.split_once('?').map_or((target.clone(), String::new()), |(p, q)| (p.to_string(), q.to_string()));
    let body = String::from_utf8_lossy(&buf[head_end..head_end + length]).to_string();
    Some(Req { method, path, query, head, body })
}

/// Serves `handler` on a free loopback port: the base URL and the request log.
pub(crate) async fn serve(handler: Handler) -> (String, Log) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let log: Log = Arc::default();
    let seen = log.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (seen, handler) = (seen.clone(), handler.clone());
            tokio::spawn(async move {
                let Some(req) = read_request(&mut stream).await else { return };
                seen.lock().unwrap().push(req.clone());
                let answer = handler(&req);
                if !answer.delay.is_zero() {
                    tokio::time::sleep(answer.delay).await;
                }
                let head = format!("HTTP/1.1 {} X\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", answer.status, answer.content_type, answer.body.len());
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&answer.body).await;
            });
        }
    });
    (base, log)
}
