//! `serve`: a runner of shared boards. It keeps a stream open to the sharing server, runs the
//! queries the server sends on the connections of the config and posts each result back.

use crate::config::Config;
use crate::events::network;
use crate::source::Connections;
use crate::sse::{Event, Parser};
use dashboard_core::{Actor, Error, ErrorKind, RunLimits};
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde::Serialize;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Semaphore};
use trama_board::document::{is_id, MAX_ID};
use trama_board::live::runner::{Failure, Hello, Job, Outcome, Ready, Revoked, Served, JOBS_PATH, STREAM_PATH};
use trama_board::live::{now, reading_of, Query};

/// Queries in progress at once; a query beyond them is answered `busy`.
pub const MAX_JOBS: u32 = 32;
pub const MAX_CONNECTIONS: usize = 50;
const ACTOR: &str = "Nodo Trama";
const FIRST_WAIT: Duration = Duration::from_secs(1);
const MAX_WAIT: Duration = Duration::from_secs(60);
/// A stream open this long sets the wait back to the first one.
const STABLE: Duration = Duration::from_secs(60);
/// This long without a byte ends the stream; the server writes a comment every
/// `TRAMA_SSE_HEARTBEAT_SECONDS`, 20 by default.
const SILENCE: Duration = Duration::from_secs(90);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long Ctrl-C or SIGTERM waits for the queries in progress.
const DRAIN: Duration = Duration::from_secs(30);

pub fn query_log_path(project: &Path) -> PathBuf {
    project.join("datos").join("isla").join("consultas.jsonl")
}

#[derive(Debug, PartialEq)]
pub enum Exit {
    /// Ctrl-C or SIGTERM.
    Stopped,
    /// The server refused the stream or the token, removed the runner, or another process took its place.
    Refused(String),
}

enum End {
    /// Reconnect after the wait.
    Retry(String),
    Exit(String),
}

/// The wait before each reconnection, doubling from the first up to `MAX_WAIT`.
struct Backoff {
    first: Duration,
    next: Duration,
}

impl Backoff {
    fn new(first: Duration) -> Backoff {
        Backoff { first, next: first }
    }

    /// `lasted`: how long the stream that ended was open; zero when none opened.
    fn wait(&mut self, lasted: Duration) -> Duration {
        if lasted >= STABLE {
            self.next = self.first;
        }
        let wait = self.next;
        self.next = (wait * 2).min(MAX_WAIT);
        wait
    }
}

/// What the task of each query uses.
struct Jobs {
    connections: Connections,
    client: reqwest::Client,
    url: String,
    token: String,
    log: PathBuf,
    writing: Mutex<()>,
    slots: Arc<Semaphore>,
}

pub struct Runner {
    jobs: Arc<Jobs>,
    served: Vec<Served>,
    url: String,
    token_env: String,
    first_wait: Duration,
}

/// One line of `consultas.jsonl`.
#[derive(Serialize)]
struct Line<'a> {
    at: &'a str,
    share: &'a str,
    board: &'a str,
    connection: &'a str,
    request: &'a Query,
    rows: usize,
    ms: u64,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// `error.message` of a sharing server answer, or the answer's text.
fn server_message(body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    let text = parsed.as_ref().and_then(|v| v["error"]["message"].as_str()).unwrap_or(body.trim());
    text.chars().take(500).collect()
}

fn failure_text(f: &Failure) -> String {
    match (&f.detail, &f.code) {
        (Some(d), Some(c)) => format!("{}: {} ({c}): {d}", f.kind, f.message),
        (Some(d), None) => format!("{}: {}: {d}", f.kind, f.message),
        _ => format!("{}: {}", f.kind, f.message),
    }
}

fn shown(d: Duration) -> String {
    if d < Duration::from_secs(1) {
        format!("{} ms", d.as_millis())
    } else {
        format!("{} s", d.as_secs())
    }
}

/// Returns once `stop` is true or its sender is gone.
async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

impl Runner {
    /// The token and the secrets come from `env`.
    pub fn new(config: Config, env: &dyn Fn(&str) -> Option<String>) -> Result<Runner, String> {
        let server = config.server.clone().ok_or("Falta [server] en la configuración: serve necesita url y token_env")?;
        let n = config.connections.len();
        if !(1..=MAX_CONNECTIONS).contains(&n) {
            return Err(format!("Un nodo sirve de 1 a {MAX_CONNECTIONS} conexiones; la configuración tiene {n}"));
        }
        if let Some(id) = config.connections.keys().find(|id| !is_id(id)) {
            return Err(format!("connections.\"{id}\" no es un id de conexión de Trama (letras, números, _, - y .; hasta {MAX_ID} caracteres): copia los bloques que muestra Trama al agregar el nodo"));
        }
        let token = env(&server.token_env).filter(|t| !t.is_empty()).ok_or_else(|| format!("Falta la variable de entorno {} con la clave del nodo (server.token_env)", server.token_env))?;
        let connections = Connections::open_all(&config, MAX_JOBS as usize, env)?;
        let served = connections.served()?;
        let log = query_log_path(&config.project);
        let dir = log.parent().unwrap_or(&config.project);
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("No se pudo crear el cliente HTTP: {e}"))?;
        let url = server.url.trim_end_matches('/').to_string();
        let jobs = Jobs { connections, client, url: url.clone(), token, log, writing: Mutex::new(()), slots: Arc::new(Semaphore::new(MAX_JOBS as usize)) };
        Ok(Runner { jobs: Arc::new(jobs), served, url, token_env: server.token_env, first_wait: FIRST_WAIT })
    }

    /// The first wait before reconnecting; it doubles up to 60 s.
    pub fn with_backoff(mut self, first: Duration) -> Runner {
        self.first_wait = first;
        self
    }

    /// Serves until `stop` turns true or the server ends this runner.
    pub async fn serve(&self, mut stop: watch::Receiver<bool>) -> Exit {
        let mut backoff = Backoff::new(self.first_wait);
        loop {
            let opened = tokio::select! {
                biased;
                _ = stopped(&mut stop) => return self.stop().await,
                opened = self.open() => opened,
            };
            let (end, lasted) = match opened {
                Ok(mut response) => {
                    let since = Instant::now();
                    match self.read(&mut response, &mut stop).await {
                        Some(end) => (end, since.elapsed()),
                        None => {
                            // The stream stays open until the queries in progress post their results.
                            let exit = self.stop().await;
                            drop(response);
                            return exit;
                        }
                    }
                }
                Err(end) => (end, Duration::ZERO),
            };
            let why = match end {
                End::Exit(message) => return Exit::Refused(message),
                End::Retry(why) => why,
            };
            let wait = backoff.wait(lasted);
            eprintln!("{why}; reintento en {}", shown(wait));
            tokio::select! {
                biased;
                _ = stopped(&mut stop) => return self.stop().await,
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    async fn open(&self) -> Result<reqwest::Response, End> {
        let hello = Hello { connections: self.served.clone(), version: env!("CARGO_PKG_VERSION").into() };
        let request = self
            .jobs
            .client
            .post(format!("{}{STREAM_PATH}", self.url))
            .bearer_auth(&self.jobs.token)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "text/event-stream")
            .body(serde_json::to_vec(&hello).unwrap_or_default());
        let response = match tokio::time::timeout(ANSWER_TIMEOUT, request.send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => return Err(End::Retry(format!("Sin conexión con el servidor ({})", network(&e)))),
            Err(_) => return Err(End::Retry(format!("El servidor no respondió en {} s", ANSWER_TIMEOUT.as_secs()))),
        };
        match response.status().as_u16() {
            200..=299 => Ok(response),
            status @ (401 | 403) => Err(End::Exit(format!("El servidor rechazó la clave del nodo ({status}): revisa la variable {} (server.token_env)", self.token_env))),
            404 => Err(End::Exit(format!("{}{STREAM_PATH} respondió 404: revisa server.url", self.url))),
            status @ 500..=599 => Err(End::Retry(format!("El servidor respondió {status}"))),
            status => Err(End::Exit(format!("El servidor rechazó el flujo ({status}): {}", server_message(&response.text().await.unwrap_or_default())))),
        }
    }

    /// How the stream ended; `None` once `stop` is true.
    async fn read(&self, response: &mut reqwest::Response, stop: &mut watch::Receiver<bool>) -> Option<End> {
        let mut parser = Parser::default();
        loop {
            let chunk = tokio::select! {
                biased;
                _ = stopped(stop) => return None,
                chunk = tokio::time::timeout(SILENCE, response.chunk()) => chunk,
            };
            let bytes = match chunk {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => return Some(End::Retry("El servidor cerró el flujo".into())),
                Ok(Err(e)) => return Some(End::Retry(format!("Se cortó el flujo ({})", network(&e)))),
                Err(_) => return Some(End::Retry(format!("El servidor no envió nada en {} s", SILENCE.as_secs()))),
            };
            for event in parser.feed(&bytes) {
                if let Some(end) = self.event(event) {
                    return Some(end);
                }
            }
        }
    }

    fn event(&self, event: Event) -> Option<End> {
        match event.name.as_str() {
            "ready" => match serde_json::from_str::<Ready>(&event.data) {
                Ok(r) => {
                    let n = r.connections.len();
                    println!("Nodo «{}» conectado a {} · {n} {}: {}", r.name, self.url, if n == 1 { "conexión" } else { "conexiones" }, r.connections.join(", "));
                }
                Err(e) => eprintln!("El aviso de conexión del servidor no se entiende: {e}"),
            },
            "run" => self.start(&event.data),
            "revoked" => {
                let reason = serde_json::from_str::<Revoked>(&event.data).map(|r| r.reason).unwrap_or_default();
                return Some(match reason.as_str() {
                    "deleted" => End::Exit("Este nodo se quitó en Trama: su clave ya no sirve".into()),
                    "replaced" => End::Exit("Otro proceso se conectó con la clave de este nodo; este se detiene".into()),
                    _ => End::Retry("El servidor se está deteniendo".into()),
                });
            }
            _ => {}
        }
        None
    }

    fn start(&self, data: &str) {
        let jobs = self.jobs.clone();
        let job = match serde_json::from_str::<Job>(data) {
            Ok(job) => job,
            Err(e) => {
                eprintln!("Una consulta del servidor no se entiende: {e}");
                let Some(id) = serde_json::from_str::<Value>(data).ok().and_then(|v| v["job"].as_str().map(str::to_string)) else { return };
                let failure = Error::new(ErrorKind::Invalid, format!("El nodo no entiende la consulta ({e}); actualiza trama-island"));
                tokio::spawn(async move { jobs.post(&id, &Outcome::Error(Failure::from(&failure))).await });
                return;
            }
        };
        match jobs.slots.clone().try_acquire_owned() {
            Ok(slot) => tokio::spawn(async move {
                jobs.run(job).await;
                drop(slot);
            }),
            Err(_) => tokio::spawn(async move { jobs.busy(job).await }),
        };
    }

    /// Waits up to `DRAIN` for the queries in progress.
    async fn stop(&self) -> Exit {
        if tokio::time::timeout(DRAIN, self.jobs.slots.acquire_many(MAX_JOBS)).await.is_err() {
            let left = MAX_JOBS as usize - self.jobs.slots.available_permits();
            eprintln!("El nodo se detuvo con {left} consultas en curso");
        }
        Exit::Stopped
    }
}

impl Jobs {
    async fn run(&self, job: Job) {
        let at = now();
        let started = Instant::now();
        let actor = Actor::agent(ACTOR, Some(job.board.clone()).filter(|b| !b.is_empty()));
        let result = self.connections.run_query(&job.request, RunLimits::from(job.limits), &actor).await;
        let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let (outcome, rows) = match result {
            Ok(r) => {
                let reading = reading_of(r);
                let rows = reading.row_count;
                (Outcome::Reading(reading), rows)
            }
            Err(e) => (Outcome::Error(Failure::from(&e)), 0),
        };
        self.answer(&job, &at, ms, rows, outcome).await;
    }

    async fn busy(&self, job: Job) {
        let e = Error::new(ErrorKind::Busy, format!("El nodo ya ejecuta {MAX_JOBS} consultas; reintenta en un momento"));
        self.answer(&job, &now(), 0, 0, Outcome::Error(Failure::from(&e))).await;
    }

    /// Posts `outcome` and writes the job's line in the log.
    async fn answer(&self, job: &Job, at: &str, ms: u64, rows: usize, outcome: Outcome) {
        let failed = match &outcome {
            Outcome::Error(f) => Some(failure_text(f)),
            Outcome::Reading(_) => None,
        };
        let errors: Vec<String> = failed.into_iter().chain(self.post(&job.job, &outcome).await.err()).collect();
        let line = Line {
            at,
            share: &job.share,
            board: &job.board,
            connection: &job.request.connection_id,
            request: &job.request,
            rows,
            ms,
            status: if errors.is_empty() { "ok" } else { "error" },
            error: (!errors.is_empty()).then(|| errors.join("; ")),
        };
        self.log(&line);
    }

    async fn post(&self, job: &str, outcome: &Outcome) -> Result<(), String> {
        let body = serde_json::to_vec(outcome).map_err(|e| e.to_string())?;
        let answer = self
            .client
            .post(format!("{}{JOBS_PATH}/{job}", self.url))
            .bearer_auth(&self.token)
            .header(CONTENT_TYPE, "application/json")
            .timeout(ANSWER_TIMEOUT)
            .body(body)
            .send()
            .await;
        let response = answer.map_err(|e| format!("No se pudo enviar el resultado ({})", network(&e)))?;
        match response.status().as_u16() {
            200..=299 => Ok(()),
            404 => Err("El servidor ya no espera este resultado (404)".into()),
            status => Err(format!("El servidor rechazó el resultado ({status}): {}", server_message(&response.text().await.unwrap_or_default()))),
        }
    }

    fn log(&self, line: &Line) {
        let mut text = serde_json::to_string(line).unwrap_or_default();
        text.push('\n');
        let _one_writer = self.writing.lock().unwrap_or_else(PoisonError::into_inner);
        let written = std::fs::OpenOptions::new().create(true).append(true).open(&self.log).and_then(|mut f| f.write_all(text.as_bytes()));
        if let Err(e) = written {
            eprintln!("No se pudo escribir el registro de consultas {}: {e}", self.log.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wait_doubles_up_to_a_minute_and_a_long_stream_resets_it() {
        let mut b = Backoff::new(FIRST_WAIT);
        let waits: Vec<u64> = (0..8).map(|_| b.wait(Duration::ZERO).as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(b.wait(Duration::from_secs(59)).as_secs(), 60);
        assert_eq!(b.wait(STABLE).as_secs(), 1);
        assert_eq!(b.wait(Duration::ZERO).as_secs(), 2);
    }

    #[test]
    fn messages_of_the_server_and_of_a_failed_query() {
        assert_eq!(server_message(r#"{"error": {"code": "invalid_request", "message": "Conexiones repetidas."}}"#), "Conexiones repetidas.");
        assert_eq!(server_message(" Bad Gateway \n"), "Bad Gateway");
        let mut e = Error::new(ErrorKind::Upstream, "The statement failed");
        assert_eq!(failure_text(&Failure::from(&e)), "upstream: The statement failed");
        e.code = Some("42P01".into());
        e.detail = Some("relation \"x\" does not exist".into());
        assert_eq!(failure_text(&Failure::from(&e)), "upstream: The statement failed (42P01): relation \"x\" does not exist");
    }
}
