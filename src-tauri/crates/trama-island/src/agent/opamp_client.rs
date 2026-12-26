//! The OpAMP connection to the platform: the island's state, the remote config, the restart
//! command, heartbeats and reconnection. WebSocket first; when it does not connect, plain HTTP
//! polls every heartbeat and WebSocket is tried again every `websocket_again`.

use super::status::Remote;
use super::{say, unix_nanos, Agent, Ending};
use crate::opamp::proto::{AgentConfigMap, AgentConfigObject, AgentDisconnect, AgentToServer, CommandType, ComponentHealth, EffectiveConfig, RemoteConfigStatus, RemoteConfigStatuses, ServerToAgent, ServerToAgentFlags};
use crate::opamp::{self, CAPABILITIES, CONTENT_TYPE, PATH};
use crate::runner::{stopped, shown, Backoff};
use futures_util::{SinkExt, StreamExt};
use prost::Message as _;
use reqwest_websocket::{CloseCode, Message, Upgrade, WebSocket};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

enum End {
    Retry(String),
    /// A 401 on the upgrade or a 1008 close.
    Refused(String),
    /// `agent_disconnect` went out.
    Disconnected,
    /// The HTTP session ends to try WebSocket again.
    WebSocketAgain,
}

/// What the platform heard last on this connection.
#[derive(Default)]
struct Heard {
    health: Option<ComponentHealth>,
    effective: Option<Vec<u8>>,
    remote: Option<RemoteConfigStatus>,
    /// When the island last wrote to this connection.
    sent: Option<Instant>,
}

pub(crate) fn ws_url(platform: &str) -> String {
    let base = match (platform.strip_prefix("https://"), platform.strip_prefix("http://")) {
        (Some(rest), _) => format!("wss://{rest}"),
        (_, Some(rest)) => format!("ws://{rest}"),
        _ => platform.to_string(),
    };
    format!("{base}{PATH}")
}

fn effective_config(body: &[u8]) -> EffectiveConfig {
    let file = AgentConfigObject { body: body.to_vec(), content_type: "application/json".into(), role: String::new() };
    EffectiveConfig { config_map: Some(AgentConfigMap { config_map: HashMap::from([("effective.json".to_string(), file)]) }) }
}

fn stamped(mut health: ComponentHealth, at: u64) -> ComponentHealth {
    health.status_time_unix_nano = at;
    for c in health.component_health_map.values_mut() {
        c.status_time_unix_nano = at;
    }
    health
}

impl Agent {
    fn message(&self) -> AgentToServer {
        AgentToServer { instance_uid: self.identity().instance_uid_bytes(), sequence_num: self.next_sequence(), capabilities: CAPABILITIES, ..Default::default() }
    }

    fn full(&self, heard: &mut Heard) -> AgentToServer {
        let (health, effective, remote) = (self.health(), self.effective(), self.remote().proto());
        let mut m = self.message();
        m.agent_description = Some(opamp::description(env!("CARGO_PKG_VERSION"), &self.identity().instance_uid));
        m.health = Some(stamped(health.clone(), unix_nanos()));
        m.effective_config = Some(effective_config(&effective));
        m.remote_config_status = Some(remote.clone());
        *heard = Heard { health: Some(health), effective: Some(effective), remote: Some(remote), sent: heard.sent };
        m
    }

    /// The parts that changed since `heard`; `None` when none did.
    fn changes(&self, heard: &mut Heard) -> Option<AgentToServer> {
        let (health, effective, remote) = (self.health(), self.effective(), self.remote().proto());
        let health = (heard.health.as_ref() != Some(&health)).then_some(health);
        let effective = (heard.effective.as_ref() != Some(&effective)).then_some(effective);
        let remote = (heard.remote.as_ref() != Some(&remote)).then_some(remote);
        if health.is_none() && effective.is_none() && remote.is_none() {
            return None;
        }
        let mut m = self.message();
        if let Some(h) = health {
            m.health = Some(stamped(h.clone(), unix_nanos()));
            heard.health = Some(h);
        }
        if let Some(e) = effective {
            m.effective_config = Some(effective_config(&e));
            heard.effective = Some(e);
        }
        if let Some(r) = remote {
            m.remote_config_status = Some(r.clone());
            heard.remote = Some(r);
        }
        Some(m)
    }
}

/// Where the island's messages go: a WebSocket, or HTTP posts whose replies wait in a queue.
trait Link: Send {
    fn deliver(&mut self, heard: &mut Heard, m: &AgentToServer) -> impl Future<Output = Result<(), End>> + Send;
}

impl Link for WebSocket {
    async fn deliver(&mut self, heard: &mut Heard, m: &AgentToServer) -> Result<(), End> {
        SinkExt::send(self, Message::Binary(opamp::encode(m).into())).await.map_err(|e| End::Retry(format!("No se pudo escribir a la plataforma ({e})")))?;
        heard.sent = Some(Instant::now());
        Ok(())
    }
}

/// OpAMP over plain HTTP: each message is a POST whose body is the bare protobuf; the reply is one `ServerToAgent`.
struct Http<'a> {
    agent: &'a Agent,
    url: &'a str,
    replies: VecDeque<ServerToAgent>,
    /// Whether the platform answered a post of this session.
    answered: bool,
}

impl Link for Http<'_> {
    async fn deliver(&mut self, heard: &mut Heard, m: &AgentToServer) -> Result<(), End> {
        let response = self
            .agent
            .client
            .post(self.url)
            .bearer_auth(self.agent.token())
            .header(reqwest::header::CONTENT_TYPE, CONTENT_TYPE)
            .body(m.encode_to_vec())
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| End::Retry(format!("No se pudo conectar con la plataforma ({})", crate::events::network(&e))))?;
        heard.sent = Some(Instant::now());
        match response.status().as_u16() {
            200 | 400 => {}
            401 => return Err(End::Refused("La plataforma rechazó la credencial de la isla (401)".into())),
            status => return Err(End::Retry(format!("La plataforma respondió {status} a OpAMP por HTTP"))),
        }
        let body = response.bytes().await.map_err(|e| End::Retry(format!("Se cortó la respuesta de la plataforma ({})", crate::events::network(&e))))?;
        self.answered = true;
        match ServerToAgent::decode(body.as_ref()) {
            Ok(reply) => self.replies.push_back(reply),
            Err(e) => say(format!("Un mensaje de la plataforma no se entiende: {e}")),
        }
        Ok(())
    }
}

async fn send_changes<L: Link>(agent: &Agent, link: &mut L, heard: &mut Heard) -> Result<(), End> {
    match agent.changes(heard) {
        Some(m) => link.deliver(heard, &m).await,
        None => Ok(()),
    }
}

/// Applies a remote config the island does not have yet: `APPLYING`, then `APPLIED` or `FAILED`.
async fn remote_config<L: Link>(agent: &Agent, link: &mut L, heard: &mut Heard, config: Option<&AgentConfigMap>, hash: Vec<u8>) -> Result<(), End> {
    let now = agent.remote();
    if now.hash == hash && now.status == RemoteConfigStatuses::Applied {
        return Ok(());
    }
    agent.set_remote(Remote { hash: hash.clone(), status: RemoteConfigStatuses::Applying, error: String::new() });
    send_changes(agent, link, heard).await?;
    let remote = match agent.apply(config, &hash) {
        Ok(applied) => {
            let p = &applied.plan;
            say(format!("Plan {} aplicado: {} recetas, {} conexiones", p.number, p.recipes.len(), applied.entries.len()));
            for e in applied.entries.iter().filter(|e| !e.usable) {
                say(format!("La conexión {} no se puede usar: {}", e.name, applied.unusable.get(&e.name).map_or("", String::as_str)));
            }
            Remote { hash, status: RemoteConfigStatuses::Applied, error: String::new() }
        }
        Err(why) => {
            say(format!("La configuración de la plataforma no se aplicó: {why}"));
            Remote { hash, status: RemoteConfigStatuses::Failed, error: why }
        }
    };
    agent.set_remote(remote);
    send_changes(agent, link, heard).await
}

struct Session<'a> {
    agent: &'a Agent,
    quit: &'a watch::Sender<bool>,
    ending: &'a Mutex<Ending>,
    /// The platform refused the island and it was said once.
    refused: AtomicBool,
}

impl Session<'_> {
    fn connected(&self, how: String) {
        if self.refused.swap(false, Ordering::Relaxed) {
            say("La plataforma acepta la isla otra vez");
        }
        say(how);
    }

    async fn handle<L: Link>(&self, link: &mut L, heard: &mut Heard, m: ServerToAgent) -> Result<(), End> {
        if let Some(e) = &m.error_response {
            say(format!("La plataforma respondió con un error: {}", e.error_message));
        }
        if let Some(rc) = m.remote_config {
            remote_config(self.agent, link, heard, rc.config.as_ref(), rc.config_hash).await?;
        }
        if m.flags & ServerToAgentFlags::ReportFullState as u64 != 0 {
            let full = self.agent.full(heard);
            link.deliver(heard, &full).await?;
        }
        if m.command.is_some_and(|c| c.r#type == CommandType::Restart as i32) && !*self.quit.borrow() {
            say("La plataforma pidió reiniciar la isla");
            *self.ending.lock().unwrap_or_else(PoisonError::into_inner) = Ending::Restart;
            self.quit.send_replace(true);
        }
        Ok(())
    }

    async fn serve(&self, ws: &mut WebSocket, disconnect: &mut watch::Receiver<bool>) -> End {
        let agent = self.agent;
        let mut heard = Heard::default();
        let mut changes = agent.changed.subscribe();
        let first = agent.full(&mut heard);
        if let Err(end) = ws.deliver(&mut heard, &first).await {
            return end;
        }
        loop {
            let beat = tokio::time::sleep_until((heard.sent.unwrap_or_else(Instant::now) + agent.timing.heartbeat).into());
            let done = tokio::select! {
                _ = stopped(disconnect) => {
                    let mut m = agent.changes(&mut heard).unwrap_or_else(|| agent.message());
                    m.agent_disconnect = Some(AgentDisconnect {});
                    if ws.deliver(&mut heard, &m).await.is_ok() {
                        let _ = SinkExt::send(ws, Message::Close { code: CloseCode::Normal, reason: "La isla se detiene".into() }).await;
                    }
                    return End::Disconnected;
                }
                received = ws.next() => match received {
                    None => return End::Retry("La plataforma cerró la conexión".into()),
                    Some(Err(e)) => return End::Retry(format!("Se cortó la conexión con la plataforma ({e})")),
                    Some(Ok(Message::Close { code, reason })) => {
                        let code = u16::from(code);
                        return if code == 1008 { End::Refused(format!("La plataforma revocó la isla ({reason})")) } else { End::Retry(format!("La plataforma cerró la conexión ({code} {reason})")) };
                    }
                    Some(Ok(Message::Binary(frame))) => match opamp::decode::<ServerToAgent>(&frame) {
                        Ok(m) => self.handle(ws, &mut heard, m).await,
                        Err(why) => {
                            say(format!("Un mensaje de la plataforma no se entiende: {why}"));
                            continue;
                        }
                    },
                    Some(Ok(_)) => continue,
                },
                changed = changes.changed() => match changed {
                    Ok(()) => send_changes(agent, ws, &mut heard).await,
                    Err(_) => return End::Retry("La isla se detiene".into()),
                },
                _ = beat => ws.deliver(&mut heard, &agent.message()).await,
            };
            if let Err(end) = done {
                return end;
            }
        }
    }

    /// Posts the full state, then a message every heartbeat and on every change, until `websocket_again` passes.
    async fn poll(&self, http: &mut Http<'_>, disconnect: &mut watch::Receiver<bool>, announce: bool) -> End {
        let agent = self.agent;
        let mut heard = Heard::default();
        let mut changes = agent.changed.subscribe();
        let again = tokio::time::sleep(agent.timing.websocket_again);
        tokio::pin!(again);
        let first = agent.full(&mut heard);
        if let Err(end) = http.deliver(&mut heard, &first).await {
            return end;
        }
        if announce {
            self.connected(format!("Conectada a {} por HTTP; consulta cada {}", http.url, shown(agent.timing.heartbeat)));
        }
        loop {
            while let Some(reply) = http.replies.pop_front() {
                if let Err(end) = self.handle(http, &mut heard, reply).await {
                    return end;
                }
            }
            let beat = tokio::time::sleep_until((heard.sent.unwrap_or_else(Instant::now) + agent.timing.heartbeat).into());
            let done = tokio::select! {
                _ = stopped(disconnect) => {
                    let mut m = agent.changes(&mut heard).unwrap_or_else(|| agent.message());
                    m.agent_disconnect = Some(AgentDisconnect {});
                    let _ = http.deliver(&mut heard, &m).await;
                    return End::Disconnected;
                }
                changed = changes.changed() => match changed {
                    Ok(()) => send_changes(agent, http, &mut heard).await,
                    Err(_) => return End::Retry("La isla se detiene".into()),
                },
                _ = beat => http.deliver(&mut heard, &agent.message()).await,
                () = &mut again => return End::WebSocketAgain,
            };
            if let Err(end) = done {
                return end;
            }
        }
    }
}

fn reason(e: &reqwest_websocket::Error) -> String {
    match e {
        reqwest_websocket::Error::Reqwest(e) => crate::events::network(e).to_string(),
        other => other.to_string(),
    }
}

async fn connect(agent: &Agent, url: &str) -> Result<WebSocket, End> {
    tokio::time::timeout(REQUEST_TIMEOUT, upgrade(agent, url)).await.unwrap_or_else(|_| Err(End::Retry("La plataforma no respondió a la conexión".into())))
}

async fn upgrade(agent: &Agent, url: &str) -> Result<WebSocket, End> {
    let response = agent.client.get(url).bearer_auth(agent.token()).upgrade().send().await.map_err(|e| End::Retry(format!("No se pudo conectar con la plataforma ({})", reason(&e))))?;
    match response.status().as_u16() {
        101 => response.into_websocket().await.map_err(|e| End::Retry(format!("La conexión con la plataforma falló ({})", reason(&e)))),
        401 => Err(End::Refused("La plataforma rechazó la credencial de la isla (401)".into())),
        status => Err(End::Retry(format!("La plataforma respondió {status} a la conexión"))),
    }
}

pub(crate) fn http_url(platform: &str) -> String {
    format!("{}{PATH}", platform.trim_end_matches('/'))
}

#[derive(Clone, Copy)]
enum Transport {
    WebSocket,
    Http,
}

/// Connects until `disconnect` turns true, then sends `agent_disconnect`. A WebSocket that does not
/// connect is replaced at once by HTTP; a 401 is not.
pub(crate) async fn run(agent: Arc<Agent>, mut disconnect: watch::Receiver<bool>, quit: watch::Sender<bool>, ending: Arc<Mutex<Ending>>) {
    let ws_url = ws_url(&agent.identity().platform);
    let http_url = http_url(&agent.identity().platform);
    let session = Session { agent: &agent, quit: &quit, ending: &ending, refused: AtomicBool::new(false) };
    let mut backoff = Backoff::new(agent.timing.first_wait);
    let mut transport = Transport::WebSocket;
    // The last session polled over HTTP: a failed WebSocket attempt goes back to it quietly.
    let mut on_http = false;
    loop {
        let (end, lasted) = match transport {
            Transport::WebSocket => {
                let connected = tokio::select! {
                    _ = stopped(&mut disconnect) => return,
                    connected = connect(&agent, &ws_url) => connected,
                };
                match connected {
                    Ok(mut ws) => {
                        on_http = false;
                        session.connected(format!("Conectada a {ws_url}"));
                        let since = Instant::now();
                        (session.serve(&mut ws, &mut disconnect).await, since.elapsed())
                    }
                    Err(End::Retry(why)) => {
                        say(if on_http { format!("{why}; la isla sigue por HTTP") } else { format!("{why}; la isla prueba OpAMP por HTTP") });
                        transport = Transport::Http;
                        continue;
                    }
                    Err(end) => (end, Duration::ZERO),
                }
            }
            Transport::Http => {
                let mut http = Http { agent: &agent, url: &http_url, replies: VecDeque::new(), answered: false };
                let since = Instant::now();
                let end = session.poll(&mut http, &mut disconnect, !on_http).await;
                on_http = http.answered;
                (end, since.elapsed())
            }
        };
        transport = Transport::WebSocket;
        let wait = match end {
            End::Disconnected => return,
            End::WebSocketAgain => continue,
            End::Refused(why) => {
                on_http = false;
                if !session.refused.swap(true, Ordering::Relaxed) {
                    say(format!("{why}; la isla lo intenta otra vez cada {}", shown(agent.timing.refused_wait)));
                }
                agent.timing.refused_wait
            }
            End::Retry(why) => {
                on_http = false;
                let wait = backoff.wait(lasted);
                say(format!("{why}; reintento en {}", shown(wait)));
                wait
            }
        };
        tokio::select! {
            _ = stopped(&mut disconnect) => return,
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_websocket_url_uses_the_ws_schemes() {
        assert_eq!(ws_url("https://api.example.com"), "wss://api.example.com/api/v1/trama/opamp");
        assert_eq!(ws_url("http://localhost:8080"), "ws://localhost:8080/api/v1/trama/opamp");
    }

    #[test]
    fn the_http_url_is_the_same_path() {
        assert_eq!(http_url("https://api.example.com/"), "https://api.example.com/api/v1/trama/opamp");
        assert_eq!(http_url("http://localhost:8080"), "http://localhost:8080/api/v1/trama/opamp");
    }
}
