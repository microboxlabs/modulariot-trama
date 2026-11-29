//! The poller end to end against the local dashboard store: a SQLite file
//! always, and a throwaway PostgreSQL cluster when TRAMA_TEST_LIVE_PG=1 and
//! `initdb`, `pg_ctl` and `psql` are on PATH.

use super::cache::Cache;
use super::poller::Poller;
use super::{run_on, BoardRef, Origin, Query, RunFuture, Sink, Source, Status, Transport, Update, WatchRequest, Watched};
use crate::dashboard::client::Actor;
use crate::dashboard::connections::{self, CredentialChange, SaveInput};
use crate::dashboard::{Dashboard, Local};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Direct(Arc<Dashboard>);

impl Source for Direct {
    fn run(&self, query: &Query, board: &BoardRef) -> RunFuture {
        let (d, q, b) = (self.0.clone(), query.clone(), board.clone());
        Box::pin(async move { run_on(&d, &q, &b).await })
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

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-live-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn board() -> BoardRef {
    BoardRef { id: "b_test".into(), title: "Sala de control".into() }
}

fn sql(conn: &str, statement: &str) -> Query {
    Query { connection_id: conn.into(), kind: "SQL".into(), statement: Some(statement.into()), path: None, parameters: vec![], title: Some("Lecturas".into()) }
}

fn watch_query(key: &str, query: &Query, visible: bool, paused: bool) -> WatchRequest {
    // Two nodes on the same query: one run.
    let node = |visible| Watched { key: key.into(), query: query.clone(), every_seconds: 1, visible, paused };
    WatchRequest { board: board(), page_visible: true, queries: vec![node(visible), node(false)] }
}

fn rows(u: &Update) -> usize {
    u.reading.as_ref().map_or(0, |r| r.rows.len())
}

fn store(dir: &Path) -> Arc<Dashboard> {
    std::fs::create_dir_all(dir.join("store")).unwrap();
    Arc::new(Dashboard { local: Local::for_test(dir.join("store"), "k".repeat(44)) })
}

fn connection(state: &Dashboard, kind: &str, settings: Value, credential: CredentialChange) -> String {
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
    let poller = Poller::new(Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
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
    let poller = Poller::new(Arc::new(Direct(state.clone())), sink.clone(), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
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
    let failed = sink.until(mark, "a failure", |u| u.status == Status::Error).await;
    let error = failed.error.as_ref().unwrap();
    assert!(!error.message.is_empty() && error.stage.is_some(), "{error:?}");
    let kept = poller.read("k1").unwrap();
    assert_eq!((kept.status, rows(&kept)), (Status::Error, 3));

    let reopened = Poller::new(Arc::new(Direct(state.clone())), Arc::new(Collect::default()), Cache::new(dir.join("cache"), 1 << 20, 10), 1);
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
    let reading = |n: usize| super::Reading { columns: vec!["v".into()], rows: (0..n).map(|i| json!({ "v": i }).as_object().unwrap().clone()).collect(), at: super::now(), row_count: n, truncated: false };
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

fn tool(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|f| f.is_file()))
}

struct Cluster {
    dir: PathBuf,
    port: u16,
}

impl Cluster {
    fn start(dir: &Path) -> Self {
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

    fn sql(&self, statement: &str) {
        self.sql_on("postgres", statement);
    }

    fn sql_on(&self, database: &str, statement: &str) {
        let out = std::process::Command::new(tool("psql").unwrap())
            .args(["-h", "127.0.0.1", "-p", &self.port.to_string(), "-U", "trama_test", "-d", database, "-v", "ON_ERROR_STOP=1", "-q", "-c", statement])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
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

#[tokio::test(flavor = "multi_thread")]
async fn postgres_query_receives_rows_then_goes_offline_with_cached_data() {
    if std::env::var("TRAMA_TEST_LIVE_PG").as_deref() != Ok("1") || ["initdb", "pg_ctl", "psql"].iter().any(|t| tool(t).is_none()) {
        eprintln!("skipped: set TRAMA_TEST_LIVE_PG=1 with initdb, pg_ctl and psql on PATH");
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
    let poller = Poller::new(Arc::new(Direct(state.clone())), sink.clone(), Cache::new(cache_dir.clone(), 1 << 20, 10), 1);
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
        parameters: vec![super::Parameter { name: "min".into(), kind: "number".into(), required: true, value: Some(json!(20.5)) }],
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
