//! Accepts tool calls from `trama mcp` bridges on 127.0.0.1 and hands them to
//! the webview, which applies them to the board and answers through `mcp_reply`.

use super::channel::{self, Call, Endpoint, Reply, Request};
use super::presence::{self, Presence};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Host {
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next: AtomicU64,
    ready: AtomicBool,
}

#[derive(Serialize, Clone)]
struct CallEvent<'a> {
    id: u64,
    #[serde(flatten)]
    call: &'a Call,
}

/// Runs one call between its start and end presence events.
pub async fn traced<Fut: Future<Output = Reply>>(start: Option<Presence>, notify: impl Fn(&Presence), run: Fut) -> Reply {
    if let Some(p) = &start {
        notify(p);
    }
    let reply = run.await;
    if let Some(p) = &start {
        notify(&presence::end(p, &reply));
    }
    reply
}

impl Host {
    async fn dispatch<R: Runtime>(&self, app: &AppHandle<R>, call: Call) -> Reply {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let notify = |p: &Presence| {
            let _ = app.emit_to("main", presence::EVENT, p);
        };
        traced(presence::start(id, &call), notify, self.route(app, id, call)).await
    }

    async fn route<R: Runtime>(&self, app: &AppHandle<R>, id: u64, call: Call) -> Reply {
        if call.tool == "__hook" {
            let _ = app.emit_to("main", "agent-hook", &call.args);
            return serde_json::json!({ "ok": true });
        }
        if crate::dashboard::mcp::handles(&call.tool) {
            return match app.try_state::<crate::dashboard::Dashboard>() {
                Some(state) => {
                    let projects = app.state::<crate::projects::Projects>();
                    let project = call.cwd.as_deref().and_then(|cwd| projects.root_containing(Path::new(cwd))).or_else(|| projects.current_root());
                    crate::dashboard::mcp::call_in(&state, &call.tool, &call.args, &call.client, project).await
                }
                None => channel::error("not_ready", "Trama is still starting. Wait a second and retry."),
            };
        }
        if let Some((code, message)) = app.state::<crate::projects::Projects>()
            .board_call_block(call.cwd.as_deref().map(Path::new))
        {
            return channel::error(code, &message);
        }
        if !self.ready.load(Ordering::SeqCst) {
            return channel::error("not_ready", "The Trama window is still loading. Wait a second and retry.");
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if app.emit_to("main", "mcp-call", CallEvent { id, call: &call }).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return channel::error("not_ready", "The Trama window is not available.");
        }
        match tokio::time::timeout(channel::CALL_TIMEOUT, rx).await {
            Ok(Ok(reply)) => reply,
            _ => {
                self.pending.lock().unwrap().remove(&id);
                channel::error("timeout", "The Trama window did not answer in time. Retry once.")
            }
        }
    }

    fn reply(&self, id: u64, reply: Reply) {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(reply);
        }
    }
}

async fn serve<R: Runtime>(app: AppHandle<R>, host: Arc<Host>, token: Arc<String>, mut stream: TcpStream) {
    let reply = match channel::read_line(&mut stream).await {
        Err(_) => return,
        Ok(line) => match serde_json::from_str::<Request>(&line) {
            Err(_) => channel::error("invalid_request", "Malformed request."),
            Ok(req) if !channel::token_matches(&req.token, &token) => {
                channel::error("unauthorized", "The bridge's token does not match this Trama window. Restart the AI app's Trama server.")
            }
            Ok(req) => host.dispatch(&app, req.call).await,
        },
    };
    let mut out = serde_json::to_string(&reply).unwrap_or_default();
    out.push('\n');
    let _ = stream.write_all(out.as_bytes()).await;
    let _ = stream.shutdown().await;
}

pub fn start<R: Runtime>(app: &AppHandle<R>) -> std::io::Result<()> {
    let host = Arc::new(Host::default());
    app.manage(host.clone());
    let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    std_listener.set_nonblocking(true)?;
    let port = std_listener.local_addr()?.port();
    let token = Arc::new(channel::new_token());
    channel::write_endpoint(&Endpoint { port, token: (*token).clone(), pid: std::process::id() })?;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = TcpListener::from_std(std_listener) else { return };
        while let Ok((stream, peer)) = listener.accept().await {
            if !peer.ip().is_loopback() {
                continue;
            }
            tauri::async_runtime::spawn(serve(app.clone(), host.clone(), token.clone(), stream));
        }
    });
    Ok(())
}

pub fn stop() {
    channel::remove_endpoint(std::process::id());
}

#[tauri::command]
pub fn mcp_ready(host: tauri::State<'_, Arc<Host>>) {
    host.ready.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn mcp_reply(host: tauri::State<'_, Arc<Host>>, id: u64, reply: Value) {
    host.reply(id, reply);
}

#[derive(Serialize)]
pub struct BridgeCommand {
    command: String,
    args: Vec<String>,
}

/// The command AI apps run to reach this window: this same executable with `mcp`.
#[tauri::command]
pub fn mcp_bridge() -> Result<BridgeCommand, String> {
    let exe = crate::apps::launcher()?;
    Ok(BridgeCommand { command: exe.to_string_lossy().into_owned(), args: vec!["mcp".into()] })
}
