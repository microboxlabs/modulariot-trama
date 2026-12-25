//! Runners: processes on an owner's network that run the queries of the owner's shared boards on
//! connections the server does not run. SHARING.md, "Runners", has the endpoints and the routing.

use crate::api::{self, S};
use crate::db::Runner;
use crate::error::{ApiError, ApiResult};
use crate::ids::{is_share_id, random_id};
use crate::readings::{self, MAX_DATA_BYTES};
use crate::App;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use dashboard_core::{DataSourceKind, Error, ErrorKind, RunLimits, Stage};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::convert::Infallible;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::sync::{mpsc, oneshot, watch};
use trama_board::document::{self, Board};
use trama_board::live::runner::{Hello, Job, Limits, Outcome, Ready, Revoked, Served};
use trama_board::live::{BoardRef, Query, Reading, RunFuture};

pub const MAX_RUNNERS: usize = 10;
pub const MAX_RUNNER_CONNECTIONS: usize = 50;
pub const MAX_JOBS: usize = 32;
pub const MAX_NAME: usize = 80;
/// How long past the query's own timeout a job waits for its result.
pub const JOB_GRACE: Duration = Duration::from_secs(10);

type Answer = oneshot::Sender<Result<Reading, Error>>;

enum Push {
    Run(Box<Job>),
    Revoke(&'static str),
}

/// The open stream of a runner.
struct Stream {
    /// Higher for a stream opened later.
    serial: u64,
    scope: String,
    name: String,
    connections: Vec<Served>,
    tx: mpsc::UnboundedSender<Push>,
    jobs: HashMap<String, Answer>,
}

impl Stream {
    fn serves(&self, scope: &str, connection: &str) -> bool {
        self.scope == scope && self.connections.iter().any(|c| c.id == connection)
    }

    /// Ends the stream with `revoked`; its pending jobs fail. Call it after the rooms were planned again,
    /// so the stopped pollers do not show those failures to viewers.
    fn end(self, reason: &'static str) {
        let _ = self.tx.send(Push::Revoke(reason));
    }
}

/// Who runs each query of a share version: the server, a runner of the owner, or the owner's desktop.
#[derive(Default, Debug)]
pub struct Split {
    pub server: BTreeSet<String>,
    /// Query id → the id and name of its runner.
    pub runner: BTreeMap<String, (String, String)>,
    pub desktop: BTreeSet<String>,
}

impl Split {
    /// The share's poller runs it, on the server or through a runner.
    pub fn polled(&self, query: &str) -> bool {
        self.server.contains(query) || self.runner.contains_key(query)
    }
}

/// The open runner streams, by runner id.
#[derive(Default)]
pub struct Runners {
    streams: Mutex<HashMap<String, Stream>>,
    serial: AtomicU64,
    planning: Mutex<()>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn newest<'a>(streams: &'a HashMap<String, Stream>, scope: &str, connection: &str) -> Option<(&'a String, &'a Stream)> {
    streams.iter().filter(|(_, s)| s.serves(scope, connection)).max_by_key(|(_, s)| s.serial)
}

fn gone() -> Error {
    Error::new(ErrorKind::Upstream, "La isla se desconectó.")
}

impl Runners {
    /// Held while a plan is made and given to the hub, and while a stream opens or a runner is deleted,
    /// so the hub never keeps a plan older than the streams.
    pub fn planning(&self) -> MutexGuard<'_, ()> {
        lock(&self.planning)
    }

    pub fn online(&self, runner: &str) -> bool {
        lock(&self.streams).contains_key(runner)
    }

    /// The server runs the queries on `connections`, the newest open stream of `scope` the ones on a connection it
    /// declares, and the desktop the rest.
    pub fn split(&self, scope: &str, board: &Board, connections: &[String]) -> Split {
        let streams = lock(&self.streams);
        let mut out = Split::default();
        for (id, q) in &board.queries {
            let connection = &q.query.connection_id;
            if connections.contains(connection) {
                out.server.insert(id.clone());
            } else if let Some((runner, s)) = newest(&streams, scope, connection) {
                out.runner.insert(id.clone(), (runner.clone(), s.name.clone()));
            } else {
                out.desktop.insert(id.clone());
            }
        }
        out
    }

    /// The refresh floor of the connection's declared type; the longest of any type when no stream declares it.
    pub fn min_interval(&self, scope: &str, connection: &str) -> u64 {
        let streams = lock(&self.streams);
        let declared = newest(&streams, scope, connection).and_then(|(_, s)| s.connections.iter().find(|c| c.id == connection));
        match declared.and_then(|c| DataSourceKind::parse(&c.kind)) {
            Some(kind) => kind.spec().min_refresh_seconds.map_or(0, u64::from),
            None => dashboard_core::registry::longest_min_refresh_seconds(),
        }
    }

    /// Registers a new stream of the runner, and gives back the one it replaces.
    fn open(&self, runner: &Runner, connections: Vec<Served>) -> (u64, mpsc::UnboundedReceiver<Push>, Option<Stream>) {
        let serial = self.serial.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::unbounded_channel();
        let stream = Stream { serial, scope: runner.owner_scope.clone(), name: runner.name.clone(), connections, tx, jobs: HashMap::new() };
        let replaced = lock(&self.streams).insert(runner.id.clone(), stream);
        (serial, rx, replaced)
    }

    fn remove(&self, runner: &str) -> Option<Stream> {
        lock(&self.streams).remove(runner)
    }

    /// Takes stream `serial` of the runner out after it ended; None when another stream replaced it.
    fn close(&self, runner: &str, serial: u64) -> Option<Stream> {
        let mut streams = lock(&self.streams);
        if !streams.get(runner).is_some_and(|s| s.serial == serial) {
            return None;
        }
        streams.remove(runner)
    }

    /// Sends `query` to the newest stream of `scope` that serves its connection, and waits for the result.
    pub fn run(self: &Arc<Self>, scope: &str, board: &BoardRef, query: &Query, limits: RunLimits) -> RunFuture {
        let sent = self.send(scope, board, query, limits);
        Box::pin(async move {
            let (_pending, answer) = sent?;
            match tokio::time::timeout(limits.timeout + JOB_GRACE, answer).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(gone()),
                Err(_) => {
                    let mut e = Error::new(ErrorKind::Upstream, "La isla no respondió a tiempo.");
                    e.stage = Some(Stage::Timeout);
                    Err(e)
                }
            }
        })
    }

    fn send(self: &Arc<Self>, scope: &str, board: &BoardRef, query: &Query, limits: RunLimits) -> Result<(Pending, oneshot::Receiver<Result<Reading, Error>>), Error> {
        let mut streams = lock(&self.streams);
        let (runner, stream) = streams
            .iter_mut()
            .filter(|(_, s)| s.serves(scope, &query.connection_id))
            .max_by_key(|(_, s)| s.serial)
            .ok_or_else(|| Error::new(ErrorKind::Unsupported, "Ninguna isla atiende esta conexión."))?;
        if stream.jobs.len() >= MAX_JOBS {
            return Err(Error::new(ErrorKind::Busy, "La isla tiene demasiadas consultas en curso."));
        }
        let job = random_id();
        let (tx, rx) = oneshot::channel();
        stream.jobs.insert(job.clone(), tx);
        let run = Job { job: job.clone(), share: board.id.clone(), board: board.title.clone(), request: query.clone(), limits: Limits::from(limits) };
        if stream.tx.send(Push::Run(Box::new(run))).is_err() {
            stream.jobs.remove(&job);
            return Err(gone());
        }
        Ok((Pending { runners: self.clone(), runner: runner.clone(), job }, rx))
    }

    fn pending(&self, runner: &str, job: &str) -> bool {
        lock(&self.streams).get(runner).is_some_and(|s| s.jobs.contains_key(job))
    }

    /// Gives the result to the run waiting for it; false when the job is no longer pending.
    fn deliver(&self, runner: &str, job: &str, result: Result<Reading, Error>) -> bool {
        let answer = lock(&self.streams).get_mut(runner).and_then(|s| s.jobs.remove(job));
        answer.is_some_and(|a| a.send(result).is_ok())
    }

    fn forget(&self, runner: &str, job: &str) {
        if let Some(s) = lock(&self.streams).get_mut(runner) {
            s.jobs.remove(job);
        }
    }
}

/// A job waiting for its result. Dropped at the result, at the timeout or with a cancelled run, it frees its place.
struct Pending {
    runners: Arc<Runners>,
    runner: String,
    job: String,
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.runners.forget(&self.runner, &self.job);
    }
}

// ---- tokens

fn refused() -> ApiError {
    ApiError::new("unauthenticated", "La clave de la isla no es válida.")
}

fn digest(secret: &str) -> String {
    Sha256::digest(secret.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// 32 random bytes in base64url, and the hash the database keeps.
fn new_secret() -> (String, String) {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("system randomness");
    let secret = URL_SAFE_NO_PAD.encode(bytes);
    let hash = digest(&secret);
    (secret, hash)
}

/// The runner of the request's token, `Bearer <runner id>.<secret>`.
fn authenticate(app: &App, headers: &HeaderMap) -> ApiResult<Runner> {
    let value = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).ok_or_else(refused)?;
    let token = value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")).ok_or_else(refused)?;
    let (id, secret) = token.trim().split_once('.').ok_or_else(refused)?;
    if !is_share_id(id) {
        return Err(refused());
    }
    let runner = app.db.runner(id)?.ok_or_else(refused)?;
    if !bool::from(digest(secret).as_bytes().ct_eq(runner.secret_hash.as_bytes())) {
        return Err(refused());
    }
    Ok(runner)
}

// ---- owner endpoints

fn summary(app: &App, r: &Runner) -> Value {
    json!({ "id": r.id, "name": r.name, "createdAt": r.created_at, "lastSeenAt": r.last_seen_at, "online": app.runners.online(&r.id), "connections": r.connections })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateRequest {
    name: String,
}

pub async fn create(State(app): S, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Response> {
    let who = api::signed_in(&app, &headers).await?;
    api::writes(&app, &who)?;
    let req: CreateRequest = api::body(raw)?;
    let name = req.name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(ApiError::invalid(format!("El nombre de la isla tiene de 1 a {MAX_NAME} caracteres.")));
    }
    let (secret, secret_hash) = new_secret();
    let runner = Runner { id: random_id(), owner_scope: who.scope(), name: name.into(), secret_hash, connections: Vec::new(), created_at: api::now(), last_seen_at: None };
    if !app.db.create_runner(&runner, MAX_RUNNERS)? {
        return Err(ApiError::new("runner_limit", format!("Puedes tener a lo más {MAX_RUNNERS} islas conectadas. Quita una para agregar otra.")));
    }
    tracing::info!(runner = %runner.id, "runner created");
    let mut created = summary(&app, &runner);
    created["token"] = format!("{}.{secret}", runner.id).into();
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

pub async fn list(State(app): S, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let who = api::signed_in(&app, &headers).await?;
    let items: Vec<Value> = app.db.runners(&who.scope())?.iter().map(|r| summary(&app, r)).collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn delete(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<StatusCode> {
    let who = api::signed_in(&app, &headers).await?;
    api::writes(&app, &who)?;
    remove(&app, &id, &who.scope())?;
    tracing::info!(runner = %id, "runner deleted");
    Ok(StatusCode::NO_CONTENT)
}

fn remove(app: &App, id: &str, scope: &str) -> ApiResult<()> {
    let _planning = app.runners.planning();
    if !is_share_id(id) || !app.db.delete_runner(id, scope)? {
        return Err(ApiError::not_found());
    }
    let removed = app.runners.remove(id);
    api::replan(app, scope);
    if let Some(s) = removed {
        s.end("deleted");
    }
    Ok(())
}

// ---- runner endpoints

fn check(hello: &Hello) -> ApiResult<()> {
    if hello.connections.is_empty() || hello.connections.len() > MAX_RUNNER_CONNECTIONS {
        return Err(ApiError::invalid(format!("Una isla atiende de 1 a {MAX_RUNNER_CONNECTIONS} conexiones.")));
    }
    let mut seen = BTreeSet::new();
    for c in &hello.connections {
        if !document::is_id(&c.id) || !seen.insert(c.id.as_str()) {
            return Err(ApiError::invalid("Cada conexión de la isla necesita un identificador válido y distinto.").with("connectionId", &c.id));
        }
        if DataSourceKind::parse(&c.kind).is_none() {
            return Err(ApiError::invalid(format!("«{}» no es un tipo de conexión.", c.kind)).with("connectionId", &c.id));
        }
    }
    Ok(())
}

type SseEvent = axum::response::sse::Event;

/// Takes the stream out of the registry once its response is dropped, and plans the owner's rooms again.
struct Open {
    app: Arc<App>,
    runner: String,
    scope: String,
    serial: u64,
    runtime: tokio::runtime::Handle,
}

impl Drop for Open {
    fn drop(&mut self) {
        let (app, runner, scope, serial) = (self.app.clone(), std::mem::take(&mut self.runner), std::mem::take(&mut self.scope), self.serial);
        self.runtime.spawn_blocking(move || {
            let _planning = app.runners.planning();
            let Some(stream) = app.runners.close(&runner, serial) else { return };
            tracing::info!(runner = %runner, "runner stream closed");
            if !*app.shutdown.borrow() {
                api::replan(&app, &scope);
            }
            drop(stream);
        });
    }
}

struct Feed {
    pending: VecDeque<SseEvent>,
    rx: mpsc::UnboundedReceiver<Push>,
    shutdown: watch::Receiver<bool>,
    done: bool,
    _open: Open,
}

impl Feed {
    fn finish(&mut self, reason: &str) {
        self.pending.push_back(api::sse("revoked", &Revoked { reason: reason.into() }));
        self.done = true;
    }

    async fn next(&mut self) -> Option<SseEvent> {
        loop {
            if let Some(e) = self.pending.pop_front() {
                return Some(e);
            }
            if self.done {
                return None;
            }
            tokio::select! {
                _ = self.shutdown.changed() => self.finish("shutdown"),
                push = self.rx.recv() => match push {
                    Some(Push::Run(job)) => return Some(api::sse("run", &job)),
                    Some(Push::Revoke(reason)) => self.finish(reason),
                    None => self.done = true,
                },
            }
        }
    }
}

/// Saves what the runner declared, registers its stream and plans the owner's rooms again.
fn open(app: &App, runner: &Runner, hello: &Hello) -> ApiResult<(u64, mpsc::UnboundedReceiver<Push>)> {
    let _planning = app.runners.planning();
    if !app.db.runner_seen(&runner.id, &api::now(), Some(&hello.connections))? {
        return Err(refused());
    }
    let (serial, rx, replaced) = app.runners.open(runner, hello.connections.clone());
    api::replan(app, &runner.owner_scope);
    if let Some(s) = replaced {
        s.end("replaced");
    }
    Ok((serial, rx))
}

pub async fn stream(State(app): S, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Response> {
    let runner = authenticate(&app, &headers)?;
    let hello: Hello = api::body(raw)?;
    check(&hello)?;
    let (serial, rx) = open(&app, &runner, &hello)?;
    let version: String = hello.version.chars().take(32).collect();
    tracing::info!(runner = %runner.id, %version, connections = hello.connections.len(), "runner stream opened");
    let ready = Ready { runner: runner.id.clone(), name: runner.name, connections: hello.connections.into_iter().map(|c| c.id).collect() };
    let (heartbeat, shutdown) = (app.config.heartbeat(), app.shutdown.clone());
    let open = Open { app, runner: runner.id, scope: runner.owner_scope, serial, runtime: tokio::runtime::Handle::current() };
    let feed = Feed { pending: VecDeque::from([api::sse("ready", &ready)]), rx, shutdown, done: false, _open: open };
    let stream = futures_util::stream::unfold(feed, |mut f| async move { f.next().await.map(|e| (Ok::<_, Infallible>(e), f)) });
    Ok(api::unbuffered(Sse::new(stream).keep_alive(KeepAlive::new().interval(heartbeat))))
}

/// What the job ends with, and the refusal the runner receives when the body is not a valid outcome.
fn outcome(raw: Result<Bytes, BytesRejection>) -> (Result<Reading, Error>, Option<ApiError>) {
    let too_large = || (Err(Error::new(ErrorKind::Limit, "La lectura de la isla pesa más de 8 MB.")), Some(ApiError::new("body_too_large", "La lectura pesa más de 8 MB.")));
    let invalid = |refusal: ApiError| (Err(Error::new(ErrorKind::Invalid, "La isla envió una lectura no válida.")), Some(refusal));
    let posted: Outcome = match api::body(raw) {
        Ok(o) => o,
        Err(e) if e.code == "body_too_large" => return too_large(),
        Err(e) => return invalid(e),
    };
    match posted {
        Outcome::Error(f) => (Err(Error::from(f)), None),
        Outcome::Reading(r) if !readings::valid(&r) => invalid(ApiError::invalid("La lectura no es válida.")),
        Outcome::Reading(r) if serde_json::to_vec(&r).map_or(usize::MAX, |b| b.len()) > MAX_DATA_BYTES => too_large(),
        Outcome::Reading(r) => (Ok(r), None),
    }
}

pub async fn result(State(app): S, Path(job): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<StatusCode> {
    let runner = authenticate(&app, &headers)?;
    if !app.runners.pending(&runner.id, &job) {
        return Err(ApiError::not_found());
    }
    let (result, refusal) = outcome(raw);
    let delivered = app.runners.deliver(&runner.id, &job, result);
    app.db.runner_seen(&runner.id, &api::now(), None)?;
    if !delivered {
        return Err(ApiError::not_found());
    }
    refusal.map_or(Ok(StatusCode::NO_CONTENT), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn runner(id: &str, scope: &str) -> Runner {
        Runner { id: id.into(), owner_scope: scope.into(), name: format!("Isla {id}"), secret_hash: digest("s"), connections: vec![], created_at: api::now(), last_seen_at: None }
    }

    fn served(ids: &[(&str, &str)]) -> Vec<Served> {
        ids.iter().map(|(id, kind)| Served { id: (*id).into(), kind: (*kind).into() }).collect()
    }

    fn board() -> Board {
        let q = |c: &str| json!({ "connectionId": c, "kind": "SQL", "statement": "select 1 as v", "parameters": [], "refresh": { "everySeconds": 60 } });
        let node = |q: &str| json!({ "id": format!("n_{q}"), "kind": "query", "x": 0, "y": 0, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": q });
        document::check(&json!({
            "format": "miot-board", "version": 5, "id": "b_1", "title": "Planta",
            "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z",
            "nodes": { "n_q_pg": node("q_pg"), "n_q_crm": node("q_crm"), "n_q_erp": node("q_erp") }, "edges": {}, "frames": {},
            "queries": { "q_pg": q("c-pg"), "q_crm": q("c-crm"), "q_erp": q("c-erp") }
        }))
        .unwrap()
    }

    fn query(connection: &str) -> Query {
        Query { connection_id: connection.into(), kind: "SQL".into(), statement: Some("select 1".into()), path: None, rows: None, paging: None, parameters: vec![], title: None, scope: None }
    }

    #[test]
    fn the_server_runs_its_connections_the_newest_stream_the_ones_it_declares_and_the_desktop_the_rest() {
        let runners = Runners::default();
        let _a = runners.open(&runner("a", "t:o:u:1"), served(&[("c-crm", "SALESFORCE"), ("c-pg", "POSTGRESQL")]));
        let _b = runners.open(&runner("b", "t:o:u:1"), served(&[("c-crm", "SALESFORCE")]));
        let _c = runners.open(&runner("c", "t:o:u:2"), served(&[("c-erp", "ODOO")]));
        let split = runners.split("t:o:u:1", &board(), &["c-pg".into()]);
        assert_eq!(split.server.iter().collect::<Vec<_>>(), ["q_pg"], "the server first");
        assert_eq!(split.runner.get("q_crm"), Some(&("b".to_string(), "Isla b".to_string())), "the newest stream");
        assert_eq!(split.desktop.iter().collect::<Vec<_>>(), ["q_erp"], "another owner's runner serves nobody else");
        assert!(split.polled("q_pg") && split.polled("q_crm") && !split.polled("q_erp"));
        assert_eq!((runners.min_interval("t:o:u:1", "c-crm"), runners.min_interval("t:o:u:2", "c-erp")), (60, 60));
        assert_eq!(runners.min_interval("t:o:u:1", "c-x"), dashboard_core::registry::longest_min_refresh_seconds());
    }

    #[test]
    fn a_new_stream_replaces_the_runners_previous_one() {
        let runners = Runners::default();
        let (first, mut old, _) = runners.open(&runner("a", "s"), served(&[("c-crm", "SALESFORCE")]));
        let (second, _new, replaced) = runners.open(&runner("a", "s"), served(&[("c-erp", "ODOO")]));
        replaced.expect("the first stream").end("replaced");
        assert!(matches!(old.try_recv(), Ok(Push::Revoke("replaced"))));
        assert!(runners.close("a", first).is_none(), "the old stream does not close the new one");
        assert!(runners.online("a"));
        assert!(runners.close("a", second).is_some());
        assert!(!runners.online("a"));
    }

    #[tokio::test]
    async fn jobs_wait_for_their_result_and_at_most_32_are_in_flight() {
        let runners = Arc::new(Runners::default());
        let (_, mut rx, _) = runners.open(&runner("a", "s"), served(&[("c-crm", "SALESFORCE")]));
        let board = BoardRef { id: "share".into(), title: "Planta".into() };
        let limits = RunLimits::default();
        let mut runs: Vec<RunFuture> = (0..MAX_JOBS).map(|_| runners.run("s", &board, &query("c-crm"), limits)).collect();
        let busy = runners.run("s", &board, &query("c-crm"), limits).await.unwrap_err();
        assert_eq!(busy.kind, ErrorKind::Busy);
        let unknown = runners.run("s", &board, &query("c-otra"), limits).await.unwrap_err();
        assert_eq!((unknown.kind, unknown.message.as_str()), (ErrorKind::Unsupported, "Ninguna isla atiende esta conexión."));

        let Ok(Push::Run(job)) = rx.try_recv() else { panic!("a run") };
        assert_eq!((job.share.as_str(), job.board.as_str(), job.request.connection_id.as_str()), ("share", "Planta", "c-crm"));
        let reading = Reading { columns: vec!["v".into()], rows: vec![], at: api::now(), row_count: 0, truncated: false, quality: None };
        assert!(runners.deliver("a", &job.job, Ok(reading.clone())));
        assert_eq!(runs.remove(0).await.unwrap(), reading);
        assert!(!runners.deliver("a", &job.job, Ok(reading)), "a job is answered once");
        runs.push(runners.run("s", &board, &query("c-crm"), limits));
        assert_eq!(lock(&runners.streams)["a"].jobs.len(), MAX_JOBS, "an answer frees a place");
        drop(runs.pop());
        assert_eq!(lock(&runners.streams)["a"].jobs.len(), MAX_JOBS - 1, "a cancelled run frees its place");

        runners.remove("a").unwrap().end("deleted");
        for run in runs {
            assert_eq!(run.await.unwrap_err().message, "La isla se desconectó.");
        }
    }

    #[test]
    fn hellos_declare_1_to_50_distinct_connections_of_known_types() {
        let hello = |connections: Vec<Served>| Hello { connections, version: "0.1.0".into() };
        assert!(check(&hello(served(&[("c-crm", "SALESFORCE")]))).is_ok());
        assert!(check(&hello(vec![])).is_err());
        let many: Vec<Served> = (0..=MAX_RUNNER_CONNECTIONS).map(|i| Served { id: format!("c-{i}"), kind: "ODOO".into() }).collect();
        assert!(check(&hello(many)).is_err());
        assert!(check(&hello(served(&[("c-crm", "SALESFORCE"), ("c-crm", "ODOO")]))).is_err());
        assert!(check(&hello(served(&[("con espacio", "ODOO")]))).is_err());
        assert!(check(&hello(vec![Served { id: "c".repeat(document::MAX_ID + 1), kind: "ODOO".into() }])).is_err());
        assert!(check(&hello(served(&[("c-crm", "ORACLE")]))).is_err());
    }
}
