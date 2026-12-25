//! The poller end to end against the local dashboard store: a SQLite file
//! always, and a throwaway PostgreSQL cluster when TRAMA_TEST_LIVE_PG=1 and
//! `initdb`, `pg_ctl` and `psql` are on PATH.

use super::run_on;
use trama_board::live::cache::Cache;
use trama_board::live::poller::Poller;
use trama_board::live::{BoardRef, Origin, Query, RunFuture, Sink, Source, Status, Transport, Update, WatchRequest, Watched};
use crate::dashboard::client::Actor;
use crate::dashboard::connections::{self, CredentialChange, SaveInput};
use crate::dashboard::{Dashboard, Local};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Direct(Arc<Dashboard>);

impl Source for Direct {
    fn run(&self, query: &Query, board: &BoardRef, limits: dashboard_core::RunLimits) -> RunFuture {
        let (d, q, b) = (self.0.clone(), query.clone(), board.clone());
        Box::pin(async move { run_on(&d, &q, &b, limits, None).await })
    }

    fn concurrency(&self, connection_id: &str) -> usize {
        self.0.client("local").unwrap().concurrency(connection_id)
    }

    fn min_interval(&self, connection_id: &str) -> u64 {
        self.0.client("local").unwrap().min_refresh_seconds(connection_id)
    }
}

#[derive(Default)]
struct Collect(Mutex<Vec<Update>>);

impl Sink for Collect {
    fn send(&self, update: &Update) {
        self.0.lock().unwrap().push(update.clone());
    }
}

impl Collect {
    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }

    async fn until(&self, from: usize, what: &str, pred: impl Fn(&Update) -> bool) -> Update {
        for _ in 0..300 {
            if let Some(u) = self.0.lock().unwrap()[from..].iter().find(|u| pred(u)) {
                return u.clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("no update with {what}; got {:#?}", self.0.lock().unwrap()[from..].to_vec());
    }
}

pub(crate) fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-live-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn board() -> BoardRef {
    BoardRef { id: "b_test".into(), title: "Sala de control".into() }
}

fn sql(conn: &str, statement: &str) -> Query {
    Query { connection_id: conn.into(), kind: "SQL".into(), statement: Some(statement.into()), path: None, rows: None, paging: None, parameters: vec![], title: Some("Lecturas".into()), scope: None }
}

fn watch_query(key: &str, query: &Query, visible: bool, paused: bool) -> WatchRequest {
    // Two nodes on the same query: one run.
    let node = |visible| Watched { key: key.into(), query: query.clone(), every_seconds: 1, timeout_seconds: None, visible, paused };
    WatchRequest { board: board(), page_visible: true, queries: vec![node(visible), node(false)] }
}

fn rows(u: &Update) -> usize {
    u.reading.as_ref().map_or(0, |r| r.rows.len())
}

pub(crate) fn store(dir: &Path) -> Arc<Dashboard> {
    std::fs::create_dir_all(dir.join("store")).unwrap();
    Arc::new(Dashboard { local: Local::for_test(dir.join("store"), "k".repeat(44)), ..Default::default() })
}

pub(crate) fn connection(state: &Dashboard, kind: &str, settings: Value, credential: CredentialChange) -> String {
    let client = state.client("local").unwrap();
    let input = SaveInput {
        id: None,
        name: "Sensores".into(),
        kind: kind.into(),
        description: None,
        is_active: true,
        target: None,
        settings: settings.as_object().cloned(),
        credential,
    };
    connections::save(&client, &state.local.guard(), input, &Actor::person()).unwrap().datasource.id
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_interval_is_sent_with_the_next_run_moved() {
    let dir = temp("interval");
    let file = dir.join("data").join("sensores.db");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch("create table t (v text); insert into t values ('1');").unwrap();
    let state = store(&dir);
    let conn = connection(&state, "SQLITE", json!({ "path": file.to_str().unwrap() }), CredentialChange::None);
    let query = sql(&conn, "select v from t");
    let sink = Arc::new(Collect::default());
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    let every = |s: u64| {
        let mut r = watch_query("k1", &query, true, false);
        r.queries.iter_mut().for_each(|q| q.every_seconds = s);
        r
    };

    poller.watch(every(10)).unwrap();
    let live = sink.until(0, "a reading", |u| u.status == Status::Vivo).await;
    assert_eq!(live.every_seconds, 10);
    let ran = chrono::DateTime::parse_from_rfc3339(live.last_run_at.as_deref().unwrap()).unwrap();

    let mark = sink.len();
    poller.watch(every(300)).unwrap();
    let moved = sink.until(mark, "the new interval", |u| u.every_seconds == 300).await;
    let next = chrono::DateTime::parse_from_rfc3339(moved.next_run_at.as_deref().unwrap()).unwrap();
    assert_eq!((next - ran).num_seconds(), 300);
    assert_eq!((moved.status, moved.reading.is_none()), (Status::Vivo, true));

    let mark = sink.len();
    poller.watch(every(300)).unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(sink.len(), mark, "an unchanged request sends nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn bigquery_queries_refresh_at_most_every_five_minutes() {
    let dir = temp("bigquery-floor");
    let state = store(&dir);
    let client = state.client("local").unwrap();
    let input = SaveInput {
        id: None,
        name: "Ventas".into(),
        kind: "BIGQUERY".into(),
        description: None,
        is_active: true,
        target: Some("acme-project.sales".into()),
        settings: None,
        credential: CredentialChange::Pending,
    };
    let conn = connections::save(&client, &state.local.guard(), input, &Actor::person()).unwrap().datasource.id;
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), Arc::new(Collect::default()), Cache::new(dir.join("cache"), 1 << 20, 10), 10);
    let every = |key: &str, s: u64| {
        let mut r = watch_query(key, &sql(&conn, "select 1"), true, true);
        r.queries.iter_mut().for_each(|q| q.every_seconds = s);
        r
    };
    assert_eq!(poller.watch(every("k30", 30)).unwrap()[0].every_seconds, 300);
    assert_eq!(poller.watch(every("k900", 900)).unwrap()[0].every_seconds, 900);
}

#[tokio::test(flavor = "multi_thread")]
async fn sqlite_query_streams_caches_and_keeps_data_when_it_fails() {
    let dir = temp("sqlite");
    let file = dir.join("data").join("sensores.db");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch("create table t (ts text, v text); insert into t values ('2026-11-29T10:00:00Z', '1.50'), ('2026-11-29T10:00:10Z', '2.25');").unwrap();
    let state = store(&dir);
    let conn = connection(&state, "SQLITE", json!({ "path": file.to_str().unwrap() }), CredentialChange::None);
    let query = sql(&conn, "select ts, v from t order by ts");

    let sink = Arc::new(Collect::default());
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    let first = poller.watch(watch_query("k1", &query, true, false)).unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!((first[0].status, first[0].origin, first[0].reading.is_none()), (Status::Cargando, Origin::None, true));

    let live = sink.until(0, "two rows", |u| u.status == Status::Vivo && rows(u) == 2).await;
    assert_eq!(live.reading.as_ref().unwrap().columns, ["ts", "v"]);
    assert_eq!(live.reading.as_ref().unwrap().rows[0]["v"], "1.50");

    let mark = sink.len();
    db.execute("insert into t values ('2026-11-29T10:00:20Z', '3.00')", []).unwrap();
    sink.until(mark, "the new row", |u| rows(u) == 3).await;
    let mark = sink.len();
    let same = sink.until(mark, "an unchanged run", |u| u.status == Status::Vivo).await;
    assert!(same.reading.is_none(), "unchanged rows are not sent again");
    assert!(Cache::new(dir.join("cache"), 1 << 20, 10).read("k1").is_some_and(|r| r.rows.len() == 3));

    poller.watch(watch_query("k1", &query, true, true)).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let paused_at = sink.len();
    tokio::time::sleep(Duration::from_millis(2200)).await;
    assert_eq!(sink.len(), paused_at, "a paused query does not run");
    poller.refresh("k1");
    sink.until(paused_at, "a forced run while paused", |u| u.paused && u.status == Status::Vivo).await;
    poller.watch(watch_query("k1", &query, true, false)).unwrap();

    drop(db);
    std::fs::remove_file(&file).unwrap();
    let mark = sink.len();
    let failed = sink.until(mark, "a failure", |u| u.error.is_some()).await;
    let error = failed.error.as_ref().unwrap();
    assert!(!error.message.is_empty() && error.stage.is_some(), "{error:?}");
    let kept = poller.read("k1").unwrap();
    assert_eq!((kept.status, rows(&kept)), (Status::Atrasado, 3), "rows from before stay, marked late");

    let reopened = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), Arc::new(Collect::default()), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    let cached = reopened.watch(watch_query("k1", &query, false, false)).unwrap();
    assert_eq!((cached[0].status, cached[0].origin, rows(&cached[0])), (Status::Atrasado, Origin::Cache, 3));

    let activity = state.client("local").unwrap().activity(dashboard_core::Subject::Connection, &conn).unwrap();
    let runs: Vec<_> = activity.iter().filter(|e| e.by == "Nodo vivo").collect();
    assert!(runs.len() >= 3 && runs.iter().all(|e| e.board.as_deref() == Some("Sala de control")), "{activity:?}");

    drop(poller);
    drop(reopened);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cache_stays_within_its_limits() {
    let dir = temp("cache");
    let cache = Cache::new(dir.clone(), 1 << 20, 3);
    let reading = |n: usize| trama_board::live::Reading { columns: vec!["v".into()], rows: (0..n).map(|i| json!({ "v": i }).as_object().unwrap().clone()).collect(), at: trama_board::live::now(), row_count: n, truncated: false, quality: None };
    for i in 0..5 {
        cache.write(&format!("key-{i}"), &reading(i + 1)).unwrap();
        std::thread::sleep(Duration::from_millis(20));
    }
    let files = std::fs::read_dir(&dir).unwrap().count();
    assert_eq!(files, 3);
    assert!(cache.read("key-0").is_none());
    assert_eq!(cache.read("key-4").unwrap().rows.len(), 5);
    let _ = std::fs::remove_dir_all(&dir);
}

pub(crate) fn tool(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|f| f.is_file()))
}

pub(crate) struct Cluster {
    dir: PathBuf,
    pub port: u16,
}

impl Cluster {
    pub fn start(dir: &Path) -> Self {
        let data = dir.join("pg");
        let ok = std::process::Command::new(tool("initdb").unwrap())
            .args(["-D", data.to_str().unwrap(), "-U", "trama_test", "--auth=trust", "-E", "UTF8", "--no-instructions"])
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(ok.success());
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let c = Self { dir: data, port };
        c.pg_ctl(&["start", "-w", "-o", &format!("-p {port} -k {} -c listen_addresses=127.0.0.1", dir.display())]);
        c
    }

    fn pg_ctl(&self, args: &[&str]) {
        let log = self.dir.with_extension("log");
        let mut all = vec!["-D", self.dir.to_str().unwrap(), "-l", log.to_str().unwrap()];
        all.extend_from_slice(args);
        assert!(std::process::Command::new(tool("pg_ctl").unwrap()).args(all).stdout(std::process::Stdio::null()).status().unwrap().success());
    }

    pub fn sql(&self, statement: &str) {
        self.sql_on("postgres", statement);
    }

    fn sql_on(&self, database: &str, statement: &str) {
        let out = std::process::Command::new(tool("psql").unwrap())
            .args(["-h", "127.0.0.1", "-p", &self.port.to_string(), "-U", "trama_test", "-d", database, "-v", "ON_ERROR_STOP=1", "-q", "-c", statement])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    pub fn value(&self, statement: &str) -> String {
        let out = std::process::Command::new(tool("psql").unwrap())
            .args(["-h", "127.0.0.1", "-p", &self.port.to_string(), "-U", "trama_test", "-d", "postgres", "-tAq", "-c", statement])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn stop(&self) {
        self.pg_ctl(&["stop", "-m", "fast", "-w"]);
    }
}

impl Drop for Cluster {
    fn drop(&mut self) {
        let _ = std::process::Command::new(tool("pg_ctl").unwrap())
            .args(["-D", self.dir.to_str().unwrap(), "stop", "-m", "immediate", "-w"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(self.dir.parent().unwrap());
    }
}

fn number(v: &Value) -> f64 {
    v.as_str().and_then(|s| s.parse().ok()).unwrap_or(f64::NAN)
}

pub(crate) fn live_pg() -> bool {
    let on = std::env::var("TRAMA_TEST_LIVE_PG").as_deref() == Ok("1") && ["initdb", "pg_ctl", "psql"].iter().all(|t| tool(t).is_some());
    if !on {
        eprintln!("skipped: set TRAMA_TEST_LIVE_PG=1 with initdb, pg_ctl and psql on PATH");
    }
    on
}

#[tokio::test(flavor = "multi_thread")]
async fn postgres_query_receives_rows_then_goes_offline_with_cached_data() {
    if !live_pg() {
        return;
    }
    let dir = temp("pg");
    let pg = Cluster::start(&dir);
    pg.sql("create table lecturas (ts timestamptz not null default now(), valor numeric(6,2) not null); insert into lecturas (valor) values (20.10), (20.35);");
    let credential = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "throwaway-not-checked" }), name: None };
    let settings = json!({ "host": "127.0.0.1", "port": pg.port, "database": "postgres", "tls": "disable" });
    let state = store(&dir);
    let conn = connection(&state, "POSTGRESQL", settings, credential);
    let query = sql(&conn, "select ts, valor from lecturas order by ts");

    let sink = Arc::new(Collect::default());
    let cache_dir = dir.join("cache");
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), sink.clone(), Cache::new(cache_dir.clone(), 1 << 20, 10), 1);
    poller.watch(watch_query("k1", &query, true, false)).unwrap();
    let live = sink.until(0, "two rows", |u| u.status == Status::Vivo && rows(u) == 2).await;
    assert_eq!(number(&live.reading.as_ref().unwrap().rows[0]["valor"]), 20.10, "numeric arrives as text");

    for (i, n) in [(3, "20.60"), (4, "20.85")] {
        let mark = sink.len();
        pg.sql(&format!("insert into lecturas (valor) values ({n})"));
        let u = sink.until(mark, "the new row", |u| rows(u) == i).await;
        assert_eq!(number(&u.reading.as_ref().unwrap().rows[i - 1]["valor"]), n.parse::<f64>().unwrap());
    }
    assert_eq!(Cache::new(cache_dir.clone(), 1 << 20, 10).read("k1").unwrap().rows.len(), 4);

    pg.sql("create database prod");
    pg.sql_on("prod", "create table lecturas (ts timestamptz not null default now(), valor numeric(6,2) not null); insert into lecturas (valor) values (99.00);");
    let prod_settings = json!({ "host": "127.0.0.1", "port": pg.port, "database": "prod", "tls": "disable" });
    let prod_credential = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "throwaway-not-checked" }), name: None };
    let prod = connection(&state, "POSTGRESQL", prod_settings, prod_credential);
    let moved = Query { connection_id: prod.clone(), ..query.clone() };
    let mark = sink.len();
    poller.watch(watch_query("k2", &moved, true, false)).unwrap();
    let u = sink.until(mark, "rows of the other database", |u| u.key == "k2" && rows(u) == 1).await;
    assert_eq!(number(&u.reading.as_ref().unwrap().rows[0]["valor"]), 99.0, "same text, other connection, other rows");

    let bound = Query {
        statement: Some("select valor from lecturas where valor > $1::numeric order by ts".into()),
        parameters: vec![trama_board::live::Parameter { name: "min".into(), kind: "number".into(), required: true, value: Some(json!(20.5)) }],
        ..query.clone()
    };
    let mark = sink.len();
    poller.watch(watch_query("k3", &bound, true, false)).unwrap();
    let u = sink.until(mark, "rows above the bound value", |u| u.key == "k3" && u.status == Status::Vivo).await;
    assert_eq!(rows(&u), 2);

    let write = Query { statement: Some("delete from lecturas".into()), ..query.clone() };
    let mark = sink.len();
    poller.watch(watch_query("k4", &write, true, false)).unwrap();
    let u = sink.until(mark, "a refused write", |u| u.key == "k4" && u.status == Status::Error).await;
    assert_eq!(u.error.as_ref().and_then(|e| e.stage), Some(dashboard_core::Stage::Query));
    poller.watch(watch_query("k1", &query, true, false)).unwrap();
    let mark = sink.len();
    poller.refresh("k1");
    sink.until(mark, "the rows after the refused write", |u| u.key == "k1" && u.status == Status::Vivo).await;
    assert_eq!(rows(&poller.read("k1").unwrap()), 4, "the refused delete changed nothing");

    pg.stop();
    let mark = sink.len();
    let offline = sink.until(mark, "sin_conexion", |u| u.status == Status::SinConexion).await;
    assert!(offline.reading.is_none());
    assert!(offline.error.as_ref().is_some_and(|e| !e.message.contains("throwaway")));
    let kept = poller.read("k1").unwrap();
    assert_eq!((kept.status, rows(&kept)), (Status::SinConexion, 4));
    assert_eq!(Cache::new(cache_dir, 1 << 20, 10).read("k1").unwrap().rows.len(), 4);

    drop(poller);
}

/// Runs statements of the form "ok <ms>", "timeout <ms>" or "busy-once <ms>" and counts runs in progress.
#[derive(Default)]
struct Scripted {
    now: Mutex<HashMap<String, usize>>,
    most: Mutex<HashMap<String, usize>>,
    limits: Mutex<Vec<Duration>>,
    busy_done: Mutex<bool>,
    /// Pool size of every connection; 0 is the default.
    size: Mutex<usize>,
}

impl Scripted {
    fn most(&self, name: &str) -> usize {
        self.most.lock().unwrap().get(name).copied().unwrap_or(0)
    }

    fn enter(&self, names: &[&str], by: isize) {
        let (mut now, mut most) = (self.now.lock().unwrap(), self.most.lock().unwrap());
        for n in names {
            let c = now.entry(n.to_string()).or_default();
            *c = c.saturating_add_signed(by);
            let m = most.entry(n.to_string()).or_default();
            *m = (*m).max(*c);
        }
    }
}

struct ScriptedSource(Arc<Scripted>);

impl Source for ScriptedSource {
    fn run(&self, query: &Query, _: &BoardRef, limits: dashboard_core::RunLimits) -> RunFuture {
        let s = self.0.clone();
        let text = query.statement.clone().unwrap_or_default();
        let conn = format!("conn:{}", query.connection_id);
        s.limits.lock().unwrap().push(limits.timeout);
        Box::pin(async move {
            let (what, ms) = text.split_once(' ').unwrap_or((&text, "0"));
            if what == "busy-once" && !std::mem::replace(&mut *s.busy_done.lock().unwrap(), true) {
                return Err(dashboard_core::Error::new(dashboard_core::ErrorKind::Busy, "Too many operations are running"));
            }
            s.enter(&[&conn, &text], 1);
            tokio::time::sleep(Duration::from_millis(ms.parse().unwrap_or(0))).await;
            s.enter(&[&conn, &text], -1);
            if what == "timeout" {
                let mut e = dashboard_core::Error::new(dashboard_core::ErrorKind::Limit, "The statement did not finish within 20 seconds");
                e.stage = Some(dashboard_core::Stage::Timeout);
                return Err(e);
            }
            Ok(trama_board::live::Reading { columns: vec!["v".into()], rows: vec![json!({ "v": text }).as_object().unwrap().clone()], at: trama_board::live::now(), row_count: 1, truncated: false, quality: None })
        })
    }

    fn concurrency(&self, _: &str) -> usize {
        match *self.0.size.lock().unwrap() {
            0 => dashboard_core::DEFAULT_CONCURRENCY,
            n => n,
        }
    }
}

/// Answers `window_visible` like the app: through the main thread, which may be reading the same query's state.
#[derive(Default)]
struct MainThread {
    poller: std::sync::OnceLock<std::sync::Weak<Poller>>,
    checks: std::sync::atomic::AtomicUsize,
    stuck: std::sync::atomic::AtomicBool,
}

struct MainThreadSource(Arc<MainThread>);

impl Source for MainThreadSource {
    fn run(&self, query: &Query, _: &BoardRef, _: dashboard_core::RunLimits) -> RunFuture {
        let v = query.statement.clone().unwrap_or_default();
        Box::pin(async move { Ok(trama_board::live::Reading { columns: vec!["v".into()], rows: vec![json!({ "v": v }).as_object().unwrap().clone()], at: trama_board::live::now(), row_count: 1, truncated: false, quality: None }) })
    }

    fn window_visible(&self) -> bool {
        let Some(poller) = self.0.poller.get().and_then(std::sync::Weak::upgrade) else { return true };
        self.0.checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = poller.read("k1");
            let _ = tx.send(());
        });
        if rx.recv_timeout(Duration::from_secs(2)).is_err() {
            self.0.stuck.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        true
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_window_check_runs_while_the_main_thread_can_read_the_query() {
    let dir = temp("main-thread");
    let main = Arc::new(MainThread::default());
    let sink = Arc::new(Collect::default());
    let poller = Arc::new(Poller::new(tokio::runtime::Handle::current(), Arc::new(MainThreadSource(main.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1));
    main.poller.set(Arc::downgrade(&poller)).unwrap();
    poller.watch(watch_query("k1", &sql("c", "uno"), true, false)).unwrap();
    sink.until(0, "a reading", |u| u.status == Status::Vivo).await;
    let mark = sink.len();
    sink.until(mark, "a scheduled run", |u| u.status == Status::Vivo).await;
    assert!(main.checks.load(std::sync::atomic::Ordering::SeqCst) > 0);
    assert!(!main.stuck.load(std::sync::atomic::Ordering::SeqCst), "the window check waited on the main thread while the query's state was locked");
}

fn scripted(dir: &Path) -> (Arc<Scripted>, Arc<Collect>, Poller) {
    let script = Arc::new(Scripted::default());
    let sink = Arc::new(Collect::default());
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(ScriptedSource(script.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    (script, sink, poller)
}

fn many(queries: &[(&str, &Query)], timeout: Option<u64>) -> WatchRequest {
    let queries = queries.iter().map(|(key, q)| Watched { key: (*key).into(), query: (*q).clone(), every_seconds: 1, timeout_seconds: timeout, visible: true, paused: false }).collect();
    WatchRequest { board: board(), page_visible: true, queries }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_timed_out_query_keeps_its_error_while_it_retries() {
    let dir = temp("timeout");
    let (_, sink, poller) = scripted(&dir);
    poller.watch(watch_query("k1", &sql("c", "timeout 100"), true, false)).unwrap();
    let start = sink.until(0, "the first run", |u| u.running_since.is_some()).await;
    assert_eq!(start.status, Status::Cargando);
    let failed = sink.until(0, "the timeout", |u| u.status == Status::Error).await;
    assert_eq!(failed.error.as_ref().and_then(|e| e.stage), Some(dashboard_core::Stage::Timeout));
    assert!(failed.running_since.is_none());
    let mark = sink.len();
    let retry = sink.until(mark, "the retry", |u| u.running_since.is_some()).await;
    assert_eq!(retry.status, Status::Error, "a retry does not hide the last error");
    assert!(retry.error.is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_busy_store_queues_the_run_without_counting_a_failure() {
    let dir = temp("busy");
    let (_, sink, poller) = scripted(&dir);
    poller.watch(watch_query("k1", &sql("c", "busy-once 0"), true, false)).unwrap();
    let queued = sink.until(0, "a queued run", |u| u.queued).await;
    assert_eq!((queued.status, queued.error.is_none()), (Status::Cargando, true));
    let next = chrono::DateTime::parse_from_rfc3339(queued.next_run_at.as_deref().unwrap()).unwrap();
    assert!((next.with_timezone(&chrono::Utc) - chrono::Utc::now()).num_milliseconds() > 3000, "retries after a short wait");
    let live = sink.until(0, "the run after the wait", |u| u.status == Status::Vivo && rows(u) == 1).await;
    assert!(!live.queued && live.error.is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_or_failed_run_keeps_the_cached_rows() {
    let dir = temp("slowcache");
    let reading = trama_board::live::Reading { columns: vec!["v".into()], rows: vec![json!({ "v": "antes" }).as_object().unwrap().clone()], at: "2026-11-29T08:00:00.000Z".into(), row_count: 1, truncated: false, quality: None };
    Cache::new(dir.join("cache"), 1 << 20, 10).write("k1", &reading).unwrap();
    let (_, sink, poller) = scripted(&dir);
    let first = poller.watch(watch_query("k1", &sql("c", "timeout 600"), true, false)).unwrap();
    assert_eq!((first[0].status, first[0].origin, rows(&first[0])), (Status::Atrasado, Origin::Cache, 1));
    let running = sink.until(0, "the slow run", |u| u.running_since.is_some()).await;
    assert_eq!(running.status, Status::Atrasado);
    let failed = sink.until(0, "the timeout", |u| u.error.is_some()).await;
    assert_eq!(failed.status, Status::Atrasado, "rows from before stay, marked late");
    let kept = poller.read("k1").unwrap();
    assert_eq!((rows(&kept), kept.error.is_some()), (1, true));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_wait_in_line_per_connection_and_never_overlap_on_one_key() {
    let dir = temp("slots");
    let (script, sink, poller) = scripted(&dir);
    let (a, b, c) = (sql("c", "ok 700"), sql("c", "ok 701"), sql("c", "ok 702"));
    poller.watch(many(&[("ka", &a), ("kb", &b), ("kc", &c)], None)).unwrap();
    let queued = sink.until(0, "a queued run", |u| u.queued).await;
    assert!(queued.running_since.is_none());
    for key in ["ka", "kb", "kc"] {
        sink.until(0, "every query live", |u| u.key == key && u.status == Status::Vivo).await;
    }
    assert_eq!(script.most("conn:c"), 2);

    let slow = sql("d", "ok 1500");
    poller.watch(many(&[("ks", &slow)], None)).unwrap();
    sink.until(0, "the slow run", |u| u.key == "ks" && u.running_since.is_some()).await;
    poller.refresh("ks");
    poller.watch(many(&[], None)).unwrap();
    poller.watch(many(&[("ks", &slow)], None)).unwrap();
    let mark = sink.len();
    sink.until(mark, "the slow run's end", |u| u.key == "ks" && u.status == Status::Vivo).await;
    assert_eq!(script.most("ok 1500"), 1, "one run at a time per query");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_smaller_pool_admits_no_new_run_until_the_runs_fit() {
    let dir = temp("resize");
    let (script, sink, poller) = scripted(&dir);
    *script.size.lock().unwrap() = 2;
    let (a, b, c, d) = (sql("e", "ok 800"), sql("e", "ok 801"), sql("e", "ok 802"), sql("e", "ok 803"));
    poller.watch(many(&[("ka", &a), ("kb", &b), ("kc", &c)], None)).unwrap();
    let queued = sink.until(0, "a queued run", |u| u.queued).await.key;
    *script.size.lock().unwrap() = 1;
    poller.watch(many(&[("ka", &a), ("kb", &b), ("kc", &c), ("kd", &d)], None)).unwrap();
    for key in ["ka", "kb", "kc"].into_iter().filter(|k| *k != queued) {
        sink.until(0, "the first runs", |u| u.key == key && u.status == Status::Vivo).await;
    }
    {
        let now = script.now.lock().unwrap().get("conn:e").copied().unwrap_or(0);
        script.most.lock().unwrap().insert("conn:e".into(), now);
    }
    for key in [queued.as_str(), "kd"] {
        sink.until(0, "the queued runs", |u| u.key == key && u.status == Status::Vivo).await;
    }
    assert_eq!(script.most("conn:e"), 1, "one run at a time once the pool shrank");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_queued_run_follows_edits_made_while_it_waited() {
    let dir = temp("requeue");
    let (script, sink, poller) = scripted(&dir);
    *script.size.lock().unwrap() = 1;
    let (a, b) = (sql("f", "ok 600"), sql("f", "ok 601"));
    poller.watch(many(&[("ka", &a), ("kb", &b)], None)).unwrap();
    let first = sink.until(0, "a queued run", |u| u.queued).await;
    let (running, waiting) = if first.key == "ka" { ("kb", "ka") } else { ("ka", "kb") };
    let watched = |paused_key: &str, every: u64| {
        let node = |key: &str, q: &Query| Watched { key: key.into(), query: q.clone(), every_seconds: every, timeout_seconds: None, visible: true, paused: key == paused_key };
        WatchRequest { board: board(), page_visible: true, queries: vec![node("ka", &a), node("kb", &b)] }
    };
    poller.watch(watched(waiting, 300)).unwrap();
    let done = sink.until(0, "the running query's end", |u| u.key == running && u.status == Status::Vivo).await;
    assert_eq!(done.every_seconds, 300, "the end of a run reports the interval set while it ran");
    tokio::time::sleep(Duration::from_millis(800)).await;
    let paused_text = if waiting == "ka" { "ok 600" } else { "ok 601" };
    assert_eq!(script.most(paused_text), 0, "a query paused while it waited does not start");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_manual_refresh_of_a_paused_query_retries_after_a_busy_store() {
    let dir = temp("busymanual");
    let (_, sink, poller) = scripted(&dir);
    poller.watch(watch_query("k1", &sql("c", "busy-once 0"), true, true)).unwrap();
    poller.refresh("k1");
    sink.until(0, "a queued run", |u| u.queued).await;
    let live = sink.until(0, "the retried refresh", |u| u.status == Status::Vivo && rows(u) == 1).await;
    assert!(live.paused && !live.queued);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_query_runs_with_its_own_time_limit_and_takes_a_reading_from_the_editor() {
    let dir = temp("limits");
    let (script, sink, poller) = scripted(&dir);
    let q = sql("c", "ok 0");
    poller.watch(many(&[("k1", &q)], Some(90))).unwrap();
    let live = sink.until(0, "a reading", |u| u.status == Status::Vivo).await;
    assert_eq!(live.timeout_seconds, 90);
    poller.watch(many(&[("k1", &q)], Some(500))).unwrap();
    poller.refresh("k1");
    sink.until(0, "the clamped limit", |u| u.timeout_seconds == 120).await;
    for _ in 0..60 {
        if script.limits.lock().unwrap().contains(&Duration::from_secs(120)) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let limits = script.limits.lock().unwrap().clone();
    assert_eq!(limits[0], Duration::from_secs(90));
    assert!(limits.contains(&Duration::from_secs(120)), "a run after the edit uses the clamped limit: {limits:?}");
    assert!(limits.iter().all(|l| *l <= Duration::from_secs(120)));

    let reading = trama_board::live::Reading { columns: vec!["v".into()], rows: vec![json!({ "v": "editor" }).as_object().unwrap().clone()], at: trama_board::live::now(), row_count: 1, truncated: false, quality: None };
    let mark = sink.len();
    poller.seed("k1", reading.clone());
    let seeded = sink.until(mark, "the editor's rows", |u| u.reading.as_ref().is_some_and(|r| r.rows[0]["v"] == "editor")).await;
    assert_eq!(seeded.status, Status::Vivo);
    poller.seed("k2", reading);
    let (_, sink2, other) = scripted(&dir);
    let fresh = other.watch(many(&[("k2", &q)], Some(20))).unwrap();
    assert_eq!((fresh[0].status, fresh[0].origin, rows(&fresh[0])), (Status::Vivo, Origin::Cache, 1));
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(sink2.0.lock().unwrap().iter().all(|u| u.running_since.is_none()), "a reading younger than the interval does not run again at once");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn postgres_statement_stops_at_its_own_limit_and_leaves_no_backend() {
    if !live_pg() {
        return;
    }
    let dir = temp("pgslow");
    let pg = Cluster::start(&dir);
    let credential = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "throwaway-not-checked" }), name: None };
    let settings = json!({ "host": "127.0.0.1", "port": pg.port, "database": "postgres", "tls": "disable" });
    let state = store(&dir);
    let conn = connection(&state, "POSTGRESQL", settings, credential);
    let sink = Arc::new(Collect::default());
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    let fast = sql(&conn, "select 1 as v");
    let two = sql(&conn, "select 2 as v, pg_sleep(2)::text as z");
    let slow = sql(&conn, "select 3 as v, pg_sleep(30)::text as z");

    let started = std::time::Instant::now();
    poller.watch(many(&[("fast", &fast), ("two", &two), ("slow", &slow)], Some(5))).unwrap();
    sink.until(0, "the fast query", |u| u.key == "fast" && u.status == Status::Vivo).await;
    sink.until(0, "the 2 s query", |u| u.key == "two" && u.status == Status::Vivo).await;
    let failed = sink.until(0, "the timeout", |u| u.key == "slow" && u.status == Status::Error).await;
    let elapsed = started.elapsed();
    let error = failed.error.unwrap();
    assert_eq!((error.kind, error.stage, error.engine_code.as_deref()), ("limit", Some(dashboard_core::Stage::Timeout), Some("57014")), "{error:?}");
    assert!(error.message.contains("5 seconds"), "{}", error.message);
    assert!(elapsed < Duration::from_secs(12), "{elapsed:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(pg.value("select count(*) from pg_stat_activity where application_name = 'Trama' and query like '%pg_sleep(30)%'"), "0", "the server ended the statement");
    drop(poller);
}

/// Backends Trama has open on the cluster, by state.
fn backends(pg: &Cluster) -> Vec<(String, String)> {
    let out = pg.value("select string_agg(pid || ':' || state, ',' order by pid) from pg_stat_activity where application_name = 'Trama'");
    out.split(',').filter(|s| !s.is_empty()).filter_map(|s| s.split_once(':')).map(|(p, st)| (p.to_string(), st.to_string())).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn postgres_runs_reuse_a_pool_of_the_connection_size() {
    if !live_pg() {
        return;
    }
    let dir = temp("pgpool");
    let pg = Cluster::start(&dir);
    let credential = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "throwaway-not-checked" }), name: None };
    let settings = json!({ "host": "127.0.0.1", "port": pg.port, "database": "postgres", "tls": "disable", "poolMaxConnections": 2, "poolIdleSeconds": 10 });
    let state = store(&dir);
    let conn = connection(&state, "POSTGRESQL", settings, credential);
    let client = state.client("local").unwrap();
    let sink = Arc::new(Collect::default());
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
    let q = |n: u32| sql(&conn, &format!("select {n} as v, pg_sleep(0.4)::text as z"));
    let (a, b, c, d) = (q(1), q(2), q(3), q(4));
    poller.watch(many(&[("a", &a), ("b", &b), ("c", &c), ("d", &d)], None)).unwrap();
    sink.until(0, "a queued run", |u| u.queued).await;
    let mut seen = std::collections::BTreeSet::new();
    let mut most = 0;
    for _ in 0..30 {
        let now = backends(&pg);
        most = most.max(now.len());
        seen.extend(now.into_iter().map(|(pid, _)| pid));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for key in ["a", "b", "c", "d"] {
        sink.until(0, "every query live", |u| u.key == key && u.status == Status::Vivo).await;
    }
    eprintln!("pool: at most {most} backends at once, {} distinct over 3 s of polls", seen.len());
    assert!(most <= 2, "never more than the pool size: {most}");
    assert_eq!(seen.len(), 2, "the same two connections serve every poll: {seen:?}");
    let pool = client.pool_state(&conn).unwrap();
    assert_eq!(pool.max, 2);

    let slow = sql(&conn, "select pg_sleep(30)::text as z");
    poller.watch(many(&[("slow", &slow)], Some(5))).unwrap();
    let failed = sink.until(0, "the timeout", |u| u.key == "slow" && u.status == Status::Error).await;
    assert_eq!(failed.error.unwrap().engine_code.as_deref(), Some("57014"));
    poller.watch(many(&[], None)).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = backends(&pg);
    eprintln!("after the timeout: {after:?}");
    assert!(after.iter().all(|(_, st)| st == "idle"), "no backend left in a transaction: {after:?}");

    let ds = client.datasource(&conn).unwrap().unwrap();
    let before: Vec<String> = after.into_iter().map(|(p, _)| p).collect();
    client.put_credential(ds.credential_ref.as_deref().unwrap(), &json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "another-throwaway" }), &Actor::person()).unwrap();
    assert!(client.pool_state(&conn).is_none(), "an edited credential drops the pool");
    let mark = sink.len();
    poller.watch(many(&[("a", &a)], None)).unwrap();
    sink.until(mark, "a run on the new pool", |u| u.key == "a" && u.status == Status::Vivo && u.running_since.is_none()).await;
    poller.watch(many(&[], None)).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let rebuilt: Vec<String> = backends(&pg).into_iter().map(|(p, _)| p).collect();
    eprintln!("before the edit {before:?}, after {rebuilt:?}");
    assert!(!rebuilt.is_empty() && rebuilt.iter().all(|p| !before.contains(p)), "the old connections closed and new ones opened");

    let started = std::time::Instant::now();
    while !backends(&pg).is_empty() {
        assert!(started.elapsed() < Duration::from_secs(30), "idle connections close: {:?}", backends(&pg));
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    eprintln!("idle connections closed {:?} after the last run", started.elapsed());
    drop(poller);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lookup_binds_the_key_once_and_reuses_a_recent_answer() {
    let dir = temp("lookup");
    let file = dir.join("data").join("flota.db");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch("create table fichas (unidad text, modelo text, anio int); insert into fichas values ('C-201', 'Furgón', 2019), ('C-202', 'Camión', 2021);").unwrap();
    let state = store(&dir);
    let conn = connection(&state, "SQLITE", json!({ "path": file.to_str().unwrap() }), CredentialChange::None);
    let mut query = sql(&conn, "select modelo, anio from fichas where unidad = :unidad");
    query.parameters = vec![trama_board::live::Parameter { name: "unidad".into(), kind: "string".into(), required: true, value: Some(json!("C-201")) }];
    let poller = Poller::new(tokio::runtime::Handle::current(), Arc::new(Direct(state.clone())), Arc::new(Collect::default()), Cache::disabled(), 1);
    let lookups = super::Lookups::default();
    let ask = |value: &str| super::LookupRequest { id: format!("l-{value}"), board: board(), query: query.clone(), timeout_seconds: Some(5), parameter: "unidad".into(), value: value.into() };

    let r = super::lookup(&poller, &lookups, ask("C-202")).await.unwrap();
    assert_eq!((r.rows.len(), r.rows[0]["modelo"].as_str()), (1, Some("Camión")));
    db.execute("update fichas set modelo = 'Otro' where unidad = 'C-202'", []).unwrap();
    let again = super::lookup(&poller, &lookups, ask("C-202")).await.unwrap();
    assert_eq!(again.rows[0]["modelo"], "Camión", "a recent answer is reused");
    assert!(super::lookup(&poller, &lookups, ask("C-999")).await.unwrap().rows.is_empty());
    let bad = super::lookup(&poller, &lookups, super::LookupRequest { parameter: "otro".into(), ..ask("C-201") }).await.unwrap_err();
    assert_eq!(bad.kind, "invalid");

    let activity = state.client("local").unwrap().activity(dashboard_core::Subject::Connection, &conn).unwrap();
    assert_eq!(activity.iter().filter(|e| e.by == "Nodo vivo").count(), 2, "{activity:?}");
    assert!(lookups.0.lock().unwrap().is_empty());
    drop(poller);
    let _ = std::fs::remove_dir_all(&dir);
}

#[derive(Default)]
struct OrgSource(Mutex<Option<String>>);

impl Source for OrgSource {
    fn run(&self, query: &Query, _: &BoardRef, _: dashboard_core::RunLimits) -> RunFuture {
        let scope = query.scope.clone();
        Box::pin(async move {
            Ok(trama_board::live::Reading { columns: vec!["org".into()], rows: vec![json!({ "org": scope }).as_object().unwrap().clone()], at: trama_board::live::now(), row_count: 1, truncated: false, quality: None })
        })
    }

    fn scope(&self, connection_id: &str) -> trama_board::live::Scope {
        if connection_id == "modulariot" {
            trama_board::live::Scope::Organization(self.0.lock().unwrap().clone())
        } else {
            trama_board::live::Scope::Shared
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn organisation_queries_run_read_and_cache_only_under_the_active_organisation() {
    let dir = temp("org");
    let source = Arc::new(OrgSource::default());
    *source.0.lock().unwrap() = Some("norte".into());
    let sink = Arc::new(Collect::default());
    let cache = || Cache::new(dir.join("cache"), 1 << 20, 10);
    let poller = Poller::new(tokio::runtime::Handle::current(), source.clone(), sink.clone(), cache(), 1);
    let q = Query { connection_id: "modulariot".into(), kind: "HTTP_GET".into(), statement: None, path: Some("control-tower/map/positions".into()), rows: None, paging: None, parameters: vec![], title: None, scope: Some("forged".into()) };
    let key = |org: &str| format!(r#"["modulariot","HTTP_GET","control-tower/map/positions",[],{{"org":"{org}"}}]"#);

    poller.watch(many(&[(&key("norte"), &q), (&key("sur"), &q), (r#"["modulariot","HTTP_GET","x",[]]"#, &q)], None)).unwrap();
    let u = sink.until(0, "the norte rows", |u| u.status == Status::Vivo && rows(u) == 1).await;
    assert_eq!(u.key, key("norte"));
    assert_eq!(u.reading.unwrap().rows[0]["org"], json!("norte"), "the runtime's organisation, not the board's");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(sink.0.lock().unwrap().iter().all(|u| u.key == key("norte")), "keys naming another organisation or none are not watched");

    *source.0.lock().unwrap() = Some("sur".into());
    assert!(poller.read(&key("norte")).is_none(), "norte's rows are not read while sur is active");
    poller.seed(&key("norte"), trama_board::live::Reading { columns: vec![], rows: vec![], at: trama_board::live::now(), row_count: 0, truncated: false, quality: None });
    let other = Poller::new(tokio::runtime::Handle::current(), source.clone(), sink.clone(), cache(), 1);
    assert!(other.read(&key("norte")).is_none());
    *source.0.lock().unwrap() = Some("norte".into());
    let cached = other.read(&key("norte")).expect("the cache keeps norte's rows under norte's key");
    assert_eq!(cached.reading.unwrap().rows[0]["org"], json!("norte"), "the refused seed did not overwrite the cache");

    *source.0.lock().unwrap() = Some("sur".into());
    let looked = other.lookup(q.clone(), board(), None).await.unwrap();
    assert_eq!(looked.rows[0]["org"], json!("sur"));
    *source.0.lock().unwrap() = None;
    let signed_out = other.lookup(q.clone(), board(), None).await.unwrap();
    assert_eq!(signed_out.rows[0]["org"], Value::Null, "the cached lookup of sur is not reused");
    let _ = std::fs::remove_dir_all(&dir);
}
