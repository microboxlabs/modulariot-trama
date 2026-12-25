//! The runner of shared boards: a stream open to the board server. Each query it sends runs on
//! the island's connections, or on the published tables for `proyecto`, and its result is
//! posted back.

use crate::events::network;
use crate::source::{current, Catalog};
use crate::sse::{Event, Parser};
use dashboard_core::operations::{parse_query, OperationKind};
use dashboard_core::{Actor, Error, ErrorKind, RunLimits, Stage};
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Semaphore};
use trama_board::document::{is_id, MAX_ID};
use trama_board::live::runner::{Failure, Hello, Job, Outcome, Ready, Revoked, Served, JOBS_PATH, STREAM_PATH};
use trama_board::live::{now, reading_of, Quality, Query, Reading};
use trama_prep::{Cancel, Prep};

/// Queries in progress at once; a query beyond them is answered `busy`.
pub const MAX_JOBS: u32 = 32;
pub const MAX_CONNECTIONS: usize = 50;
/// The connection id of the published tables.
pub const PROJECT: &str = dashboard_core::project::CONNECTION_ID;
pub const PROJECT_TYPE: &str = "PROJECT";
const ACTOR: &str = "Isla Trama";
const FIRST_WAIT: Duration = Duration::from_secs(1);
const MAX_WAIT: Duration = Duration::from_secs(60);
/// A connection open this long sets the wait back to the first one.
pub const STABLE: Duration = Duration::from_secs(60);
/// This long without a byte ends the stream; the server writes a comment every
/// `TRAMA_SSE_HEARTBEAT_SECONDS`, 20 by default.
const SILENCE: Duration = Duration::from_secs(90);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a stop waits for the queries in progress.
const DRAIN: Duration = Duration::from_secs(30);

pub fn query_log_path(project: &Path) -> PathBuf {
    project.join("datos").join("isla").join("consultas.jsonl")
}

#[derive(Debug, PartialEq)]
pub enum Exit {
    Stopped,
    /// The server refused the stream or the key, removed the runner, or another process took its place.
    Refused(String),
}

enum End {
    /// Reconnect after the wait.
    Retry(String),
    Exit(String),
}

/// The wait before each reconnection, doubling from the first up to 60 s.
pub struct Backoff {
    first: Duration,
    next: Duration,
}

impl Backoff {
    pub fn new(first: Duration) -> Backoff {
        Backoff { first, next: first }
    }

    /// `lasted`: how long the connection that ended was open; zero when none opened.
    pub fn wait(&mut self, lasted: Duration) -> Duration {
        if lasted >= STABLE {
            self.next = self.first;
        }
        let wait = self.next;
        self.next = (wait * 2).min(MAX_WAIT);
        wait
    }
}

/// The published tables `proyecto` queries read.
#[derive(Clone)]
pub struct Tables {
    pub prep: Prep,
    pub project: PathBuf,
}

/// What the task of each query uses.
struct Jobs {
    catalog: Catalog,
    tables: Option<Tables>,
    client: reqwest::Client,
    url: String,
    token: String,
    log: PathBuf,
    writing: Mutex<()>,
    slots: Arc<Semaphore>,
}

/// Called with true when the server accepts the stream, false when it ends.
pub type OnOpen = Arc<dyn Fn(bool) + Send + Sync>;

pub struct Runner {
    jobs: Arc<Jobs>,
    served: Vec<Served>,
    first_wait: Duration,
    on_open: OnOpen,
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

/// `error.message` of a board server answer, or the answer's text.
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

pub(crate) fn shown(d: Duration) -> String {
    if d < Duration::from_secs(1) {
        format!("{} ms", d.as_millis())
    } else {
        format!("{} s", d.as_secs())
    }
}

/// Returns once `stop` is true or its sender is gone.
pub(crate) async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

fn coded(kind: ErrorKind, stage: Stage, code: &str, message: impl Into<String>) -> Error {
    Error { kind, message: message.into(), status: None, stage: Some(stage), code: Some(code.into()), detail: None, position: None }
}

fn engine_error(e: trama_prep::Error, timeout: Duration) -> Error {
    match e.code.as_str() {
        "engine_missing" => coded(ErrorKind::Unsupported, Stage::Config, "engine_missing", "La isla no tiene el motor DuckDB para leer sus tablas"),
        "timeout" => coded(ErrorKind::Limit, Stage::Timeout, "timeout", format!("The statement did not finish within {} seconds", timeout.as_secs())),
        "io" => Error { kind: ErrorKind::Storage, code: Some(e.code), ..Error::new(ErrorKind::Storage, e.message) },
        _ => coded(ErrorKind::Upstream, Stage::Query, &e.code, e.message),
    }
}

fn quality(q: Option<trama_prep::Quality>) -> Option<Quality> {
    match q? {
        trama_prep::Quality::Example => Some(Quality::Example),
        trama_prep::Quality::Sample => Some(Quality::Sample),
        trama_prep::Quality::Complete => None,
    }
}

impl Runner {
    /// `served`: the connections to declare, 1 to 50 with Trama ids.
    pub fn new(client: reqwest::Client, url: &str, token: String, served: Vec<Served>, catalog: Catalog, tables: Option<Tables>, log: PathBuf) -> Result<Runner, String> {
        let n = served.len();
        if !(1..=MAX_CONNECTIONS).contains(&n) {
            return Err(format!("Un runner sirve de 1 a {MAX_CONNECTIONS} conexiones; hay {n}"));
        }
        if let Some(s) = served.iter().find(|s| !is_id(&s.id)) {
            return Err(format!("\"{}\" no es un id de conexión de Trama (letras, números, _, - y .; hasta {MAX_ID} caracteres)", s.id));
        }
        if let Some(dir) = log.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let url = url.trim_end_matches('/').to_string();
        let jobs = Jobs { catalog, tables, client, url, token, log, writing: Mutex::new(()), slots: Arc::new(Semaphore::new(MAX_JOBS as usize)) };
        Ok(Runner { jobs: Arc::new(jobs), served, first_wait: FIRST_WAIT, on_open: Arc::new(|_| {}) })
    }

    /// The first wait before reconnecting; it doubles up to 60 s.
    pub fn with_backoff(mut self, first: Duration) -> Runner {
        self.first_wait = first;
        self
    }

    pub fn on_open(mut self, f: OnOpen) -> Runner {
        self.on_open = f;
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
                    let read = self.read(&mut response, &mut stop).await;
                    (self.on_open)(false);
                    match read {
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
        let url = &self.jobs.url;
        let request = self
            .jobs
            .client
            .post(format!("{url}{STREAM_PATH}"))
            .bearer_auth(&self.jobs.token)
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "text/event-stream")
            .body(serde_json::to_vec(&hello).unwrap_or_default());
        let response = match tokio::time::timeout(ANSWER_TIMEOUT, request.send()).await {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => return Err(End::Retry(format!("Sin conexión con el servidor de pizarras ({})", network(&e)))),
            Err(_) => return Err(End::Retry(format!("El servidor de pizarras no respondió en {} s", ANSWER_TIMEOUT.as_secs()))),
        };
        match response.status().as_u16() {
            200..=299 => Ok(response),
            status @ (401 | 403) => Err(End::Exit(format!("El servidor de pizarras rechazó la clave del runner ({status}): crea la clave otra vez en Trama"))),
            404 => Err(End::Exit(format!("{url}{STREAM_PATH} respondió 404: revisa la dirección del servidor de pizarras"))),
            status @ 500..=599 => Err(End::Retry(format!("El servidor de pizarras respondió {status}"))),
            status => Err(End::Exit(format!("El servidor de pizarras rechazó el flujo ({status}): {}", server_message(&response.text().await.unwrap_or_default())))),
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
                Ok(Ok(None)) => return Some(End::Retry("El servidor de pizarras cerró el flujo".into())),
                Ok(Err(e)) => return Some(End::Retry(format!("Se cortó el flujo con el servidor de pizarras ({})", network(&e)))),
                Err(_) => return Some(End::Retry(format!("El servidor de pizarras no envió nada en {} s", SILENCE.as_secs()))),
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
                    println!("Runner «{}» conectado a {} · {n} {}: {}", r.name, self.jobs.url, if n == 1 { "conexión" } else { "conexiones" }, r.connections.join(", "));
                    (self.on_open)(true);
                }
                Err(e) => eprintln!("El aviso de conexión del servidor de pizarras no se entiende: {e}"),
            },
            "run" => self.start(&event.data),
            "revoked" => {
                let reason = serde_json::from_str::<Revoked>(&event.data).map(|r| r.reason).unwrap_or_default();
                return Some(match reason.as_str() {
                    "deleted" => End::Exit("El runner se quitó en Trama: su clave ya no sirve".into()),
                    "replaced" => End::Exit("Otro proceso se conectó con la clave de este runner; este se detiene".into()),
                    _ => End::Retry("El servidor de pizarras se está deteniendo".into()),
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
                eprintln!("Una consulta del servidor de pizarras no se entiende: {e}");
                let Some(id) = serde_json::from_str::<Value>(data).ok().and_then(|v| v["job"].as_str().map(str::to_string)) else { return };
                let failure = Error::new(ErrorKind::Invalid, format!("La isla no entiende la consulta ({e}); actualiza trama-island"));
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
            eprintln!("El runner se detuvo con {left} consultas en curso");
        }
        Exit::Stopped
    }
}

impl Jobs {
    async fn run(&self, job: Job) {
        let at = now();
        let started = Instant::now();
        let result = match (&self.tables, job.request.connection_id.as_str()) {
            (Some(tables), PROJECT) => self.project(tables, &job).await,
            _ => {
                let actor = Actor::agent(ACTOR, Some(job.board.clone()).filter(|b| !b.is_empty()));
                current(&self.catalog).run_query(&job.request, RunLimits::from(job.limits), &actor).await.map(reading_of)
            }
        };
        let ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let (outcome, rows) = match result {
            Ok(reading) => {
                let rows = reading.row_count;
                (Outcome::Reading(reading), rows)
            }
            Err(e) => (Outcome::Error(Failure::from(&e)), 0),
        };
        self.answer(&job, &at, ms, rows, outcome).await;
    }

    /// One SQL statement without parameters on the published tables.
    async fn project(&self, tables: &Tables, job: &Job) -> Result<Reading, Error> {
        let (body, _) = job.request.body();
        let op = parse_query(&body)?;
        if op.kind != OperationKind::Sql {
            return Err(Error::new(ErrorKind::Unsupported, "The project connection runs SQL queries"));
        }
        if !op.parameters.is_empty() {
            return Err(Error::new(ErrorKind::Unsupported, "Queries on the project connection take no parameters"));
        }
        let limits = RunLimits::from(job.limits);
        let statement = op.statement.as_deref().unwrap_or_default();
        let reading = tables.prep.project_query(&tables.project, statement, limits.max_rows as u64, limits.timeout, &Cancel::default()).await.map_err(|e| engine_error(e, limits.timeout))?;
        let result = dashboard_core::rows_within(reading.rows.rows, &limits)?;
        Ok(Reading { quality: quality(reading.quality), ..reading_of(result) })
    }

    async fn busy(&self, job: Job) {
        let e = Error::new(ErrorKind::Busy, format!("La isla ya ejecuta {MAX_JOBS} consultas; reintenta en un momento"));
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
        let _one_writer = self.writing.lock().unwrap_or_else(PoisonError::into_inner);
        if let Err(e) = crate::run::append_line(&self.log, &line) {
            eprintln!("No se pudo escribir el registro de consultas {}: {e}", self.log.display());
        }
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
            404 => Err("El servidor de pizarras ya no espera este resultado (404)".into()),
            status => Err(format!("El servidor de pizarras rechazó el resultado ({status}): {}", server_message(&response.text().await.unwrap_or_default()))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wait_doubles_up_to_a_minute_and_a_long_connection_resets_it() {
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
