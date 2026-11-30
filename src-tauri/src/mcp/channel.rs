//! Loopback channel between `trama mcp` (the stdio MCP server an AI app runs)
//! and the running Trama window. One connection carries one tool call: a JSON
//! line with the token and the call, answered by one JSON line.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const IDENTIFIER: &str = "com.microboxlabs.trama";
pub const HOST_PID_ENV: &str = "TRAMA_MCP_HOST_PID";
pub const MAX_LINE: u64 = 32 * 1024 * 1024;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(60);
const ENDPOINT_PREFIX: &str = "mcp-endpoint-";
const LEGACY_ENDPOINT: &str = "mcp-endpoint.json";

#[derive(Serialize, Deserialize, Clone)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Call {
    pub tool: String,
    pub args: Value,
    pub client: String,
    /// Working directory of the bridge, so the app can tell which project the agent is in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Request {
    pub token: String,
    #[serde(flatten)]
    pub call: Call,
}

/// `{"ok": …}` or `{"error": {"code", "message", …}}`.
pub type Reply = Value;

pub fn error(code: &str, message: &str) -> Reply {
    json!({ "error": { "code": code, "message": message } })
}

fn endpoint_dir() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join(IDENTIFIER))
}

fn endpoint_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("{ENDPOINT_PREFIX}{pid}.json"))
}

pub fn write_endpoint(ep: &Endpoint) -> std::io::Result<()> {
    let dir = endpoint_dir().ok_or_else(|| std::io::Error::other("no data directory"))?;
    write_endpoint_in(&dir, ep)
}

fn write_endpoint_in(dir: &Path, ep: &Endpoint) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(file.as_file_mut(), ep)?;
    file.persist(endpoint_path(dir, ep.pid))?;
    Ok(())
}

pub fn remove_endpoint(pid: u32) {
    if let Some(dir) = endpoint_dir() {
        remove_endpoint_in(&dir, pid);
    }
}

fn remove_endpoint_in(dir: &Path, pid: u32) {
    let _ = fs::remove_file(endpoint_path(dir, pid));
}

fn read_endpoint(path: &Path) -> Option<Endpoint> {
    serde_json::from_reader(std::io::BufReader::new(fs::File::open(path).ok()?)).ok()
}

fn read_endpoints(dir: &Path, pinned: Option<u32>) -> Vec<Endpoint> {
    if let Some(pid) = pinned {
        return read_endpoint(&endpoint_path(dir, pid)).filter(|ep| ep.pid == pid).into_iter().collect();
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut endpoints: Vec<_> = entries.filter_map(Result::ok).filter_map(|entry| {
        let name = entry.file_name();
        let pid: u32 = name.to_str()?.strip_prefix(ENDPOINT_PREFIX)?.strip_suffix(".json")?.parse().ok()?;
        let endpoint = read_endpoint(&entry.path()).filter(|ep| ep.pid == pid)?;
        Some((entry.metadata().ok()?.modified().ok()?, endpoint))
    }).collect();
    endpoints.sort_by(|a, b| (b.0, b.1.pid).cmp(&(a.0, a.1.pid)));
    endpoints.into_iter().map(|(_, ep)| ep)
        .chain(read_endpoint(&dir.join(LEGACY_ENDPOINT)))
        .collect()
}

pub fn token_matches(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("system randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn read_line<R: tokio::io::AsyncRead + Unpin>(r: R) -> std::io::Result<String> {
    let mut line = String::new();
    BufReader::new(r.take(MAX_LINE)).read_line(&mut line).await?;
    Ok(line)
}

const NOT_RUNNING: &str = "Trama is not open on this computer. Ask the person to open the Trama app, then call the tool again.";

/// Sends one call to the running app. Every failure becomes a structured error reply.
pub async fn send(call: Call) -> Reply {
    let Ok(pinned) = std::env::var(HOST_PID_ENV).ok().map(|pid| pid.parse::<u32>()).transpose() else {
        return error("trama_not_running", NOT_RUNNING);
    };
    let endpoints = endpoint_dir().map_or_else(Vec::new, |dir| read_endpoints(&dir, pinned));
    send_to(endpoints, call).await
}

async fn connect(endpoints: Vec<Endpoint>) -> Option<(TcpStream, Endpoint)> {
    for endpoint in endpoints {
        if let Ok(stream) = TcpStream::connect(("127.0.0.1", endpoint.port)).await {
            return Some((stream, endpoint));
        }
    }
    None
}

async fn send_to(endpoints: Vec<Endpoint>, call: Call) -> Reply {
    let Ok(Some((mut stream, ep))) = tokio::time::timeout(Duration::from_secs(2), connect(endpoints)).await else {
        return error("trama_not_running", NOT_RUNNING);
    };
    let attempt = async {
        let mut line = serde_json::to_string(&Request { token: ep.token.clone(), call }).ok()?;
        line.push('\n');
        stream.write_all(line.as_bytes()).await.ok()?;
        Some(read_line(&mut stream).await)
    };
    match tokio::time::timeout(CALL_TIMEOUT + Duration::from_secs(5), attempt).await {
        Err(_) => error("timeout", "The Trama window did not answer in time. Retry once."),
        Ok(None) => error("trama_not_running", NOT_RUNNING),
        Ok(Some(Err(_))) => error("trama_not_running", NOT_RUNNING),
        Ok(Some(Ok(text))) if text.trim().is_empty() => error("trama_not_running", NOT_RUNNING),
        Ok(Some(Ok(text))) => serde_json::from_str(&text)
            .unwrap_or_else(|_| error("internal", "Trama sent a reply the bridge could not read.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_tokens_by_value() {
        let t = new_token();
        assert_eq!(t.len(), 64);
        assert!(token_matches(&t, &t.clone()));
        assert!(!token_matches(&t, &new_token()));
        assert!(!token_matches(&t, &t[..63]));
    }

    #[test]
    fn request_flattens_the_call() {
        let req = Request {
            token: "x".into(),
            call: Call { tool: "board_list".into(), args: json!({}), client: "claude-code".into(), cwd: None },
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v, json!({ "token": "x", "tool": "board_list", "args": {}, "client": "claude-code" }));
    }

    #[tokio::test]
    async fn missing_app_is_a_structured_error() {
        let r = send_to(vec![], Call { tool: "board_list".into(), args: json!({}), client: "t".into(), cwd: None }).await;
        assert_eq!(r["error"]["code"], "trama_not_running");
        let closed = Endpoint { port: 1, token: "x".into(), pid: 0 };
        let r = send_to(vec![closed], Call { tool: "board_list".into(), args: json!({}), client: "t".into(), cwd: None }).await;
        assert_eq!(r["error"]["code"], "trama_not_running");
    }

    #[tokio::test]
    async fn sessions_keep_their_host_and_discovery_skips_closed_instances() {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let active = Endpoint { port: listener.local_addr().unwrap().port(), token: "active".into(), pid: 101 };
        let closed = Endpoint { port: 0, token: "closed".into(), pid: 102 };
        write_endpoint_in(dir.path(), &active).unwrap();
        write_endpoint_in(dir.path(), &closed).unwrap();
        assert_eq!(read_endpoints(dir.path(), Some(active.pid))[0].token, active.token);
        assert_eq!(read_endpoints(dir.path(), Some(closed.pid))[0].token, closed.token);

        let call = Call { tool: "board_list".into(), args: json!({}), client: "t".into(), cwd: None };
        let result = send_to(read_endpoints(dir.path(), Some(closed.pid)), call.clone()).await;
        assert_eq!(result["error"]["code"], "trama_not_running");

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request: Request = serde_json::from_str(&read_line(&mut stream).await.unwrap()).unwrap();
            assert_eq!(request.token, "active");
            stream.write_all(b"{\"ok\":true}\n").await.unwrap();
        });
        fs::OpenOptions::new().write(true).open(endpoint_path(dir.path(), active.pid)).unwrap()
            .set_modified(std::time::SystemTime::UNIX_EPOCH).unwrap();
        let endpoints = read_endpoints(dir.path(), None);
        assert_eq!(endpoints[0].pid, closed.pid);
        let result = send_to(endpoints, call).await;
        assert_eq!(result["ok"], true);
        server.await.unwrap();

        remove_endpoint_in(dir.path(), closed.pid);
        assert!(read_endpoints(dir.path(), Some(closed.pid)).is_empty());
        let remaining = read_endpoints(dir.path(), None);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].pid, active.pid);
    }
}
