//! Loopback channel between `trama mcp` (the stdio MCP server an AI app runs)
//! and the running Trama window. One connection carries one tool call: a JSON
//! line with the token and the call, answered by one JSON line.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const IDENTIFIER: &str = "com.microboxlabs.trama";
pub const MAX_LINE: u64 = 32 * 1024 * 1024;
pub const CALL_TIMEOUT: Duration = Duration::from_secs(60);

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

pub fn endpoint_path() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join(IDENTIFIER).join("mcp-endpoint.json"))
}

pub fn write_endpoint(ep: &Endpoint) -> std::io::Result<()> {
    let path = endpoint_path().ok_or_else(|| std::io::Error::other("no data directory"))?;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("json.tmp");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut f = opts.open(&tmp)?;
        std::io::Write::write_all(&mut f, serde_json::to_string(ep)?.as_bytes())?;
    }
    std::fs::rename(tmp, path)
}

pub fn remove_endpoint(pid: u32) {
    if let Some(path) = endpoint_path() {
        if read_endpoint().is_some_and(|ep| ep.pid == pid) {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn read_endpoint() -> Option<Endpoint> {
    let text = std::fs::read_to_string(endpoint_path()?).ok()?;
    serde_json::from_str(&text).ok()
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
pub async fn send(ep: Option<Endpoint>, call: Call) -> Reply {
    let Some(ep) = ep else {
        return error("trama_not_running", NOT_RUNNING);
    };
    let attempt = async {
        let mut stream = TcpStream::connect(("127.0.0.1", ep.port)).await.ok()?;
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
        let r = send(None, Call { tool: "board_list".into(), args: json!({}), client: "t".into(), cwd: None }).await;
        assert_eq!(r["error"]["code"], "trama_not_running");
        let closed = Endpoint { port: 1, token: "x".into(), pid: 0 };
        let r = send(Some(closed), Call { tool: "board_list".into(), args: json!({}), client: "t".into(), cwd: None }).await;
        assert_eq!(r["error"]["code"], "trama_not_running");
    }
}
