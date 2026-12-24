//! The island on the `isla-demo` fixture: a SQLite connection, a CSV file, the DuckDB CLI
//! (skipped when absent; `TRAMA_DUCKDB` names another binary) and a local events server.

mod support;

use chrono::{TimeZone, Utc};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;
use support::{duckdb, Events};
use trama_island::{log_path, state_path, Config, Island};

const TOKEN: &str = "token-de-prueba";

struct Setup {
    _dir: tempfile::TempDir,
    root: PathBuf,
    base: PathBuf,
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let base = root.join("inventario.sqlite");
    let db = rusqlite::Connection::open(&base).unwrap();
    db.execute_batch(&std::fs::read_to_string(fixtures().join("inventario.sql")).unwrap()).unwrap();
    std::fs::copy(fixtures().join("minimos.csv"), root.join("minimos.csv")).unwrap();
    Setup { _dir: dir, root, base }
}

fn set_stock(s: &Setup, producto: &str, stock: i64) {
    let db = rusqlite::Connection::open(&s.base).unwrap();
    db.execute("update stock set stock = ?1 where producto = ?2", rusqlite::params![stock, producto]).unwrap();
}

fn config(s: &Setup, engine: &Path, events: Option<&str>) -> Config {
    let modulariot = events.map_or(String::new(), |url| format!("[modulariot]\nurl = \"{url}\"\norg = \"demo\"\ntoken_env = \"ISLA_TOKEN\"\nattempts = 3\n"));
    let text = format!(
        r#"
project = "proyecto"
name = "Bodega de prueba"
duckdb = "{engine}"

[connections.inventario]
type = "SQLITE"
settings = {{ path = "inventario.sqlite" }}

[[recipes]]
id = "isla-demo"
path = "{fixture}"
connections = {{ inventario = "inventario" }}
files = {{ minimos = "minimos.csv" }}

{modulariot}"#,
        engine = engine.display(),
        fixture = fixtures().join("isla-demo").display(),
    );
    Config::parse(&text, &s.root).unwrap()
}

fn env(name: &str) -> Option<String> {
    (name == "ISLA_TOKEN").then(|| TOKEN.to_string())
}

fn at(minute: u32) -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 23, 10, minute, 0).unwrap()
}

fn keys(events: &[Value]) -> Vec<String> {
    events.iter().map(|e| e["body"]["eventKey"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_publishes_the_tables_and_sends_each_finding_once() {
    let Some(engine) = duckdb() else { return };
    let s = setup();
    let events = Events::start(vec![]).await;
    let island = Island::new(config(&s, &engine, Some(&events.url)), &env).unwrap().with_backoff(Duration::from_millis(10));

    let first = island.run_at(at(0)).await;
    assert_eq!(first.status, "ok", "{first:#?}");
    let recipe = &first.recipes[0];
    assert_eq!(recipe.board, "receta-isla-demo");
    assert_eq!(recipe.tables.len(), 1);
    assert_eq!((recipe.tables[0].table.as_str(), recipe.tables[0].rows), ("isla_stock", 3));
    let stock = recipe.sources.iter().find(|x| x.source == "stock_bodega").unwrap();
    assert_eq!((stock.connection.as_deref(), stock.rows), (Some("inventario"), 3));
    assert!(stock.bytes > 0);
    assert_eq!(recipe.sources.iter().find(|x| x.source == "minimos").unwrap().rows, 4);
    assert_eq!((first.controls, first.findings_open, first.events.sent, first.events.pending), (1, 2, 2, 0));
    assert!(s.root.join("proyecto/datos/tablas/isla_stock/datos.parquet").is_file());
    let checks = island.checks().await;
    assert_eq!(checks.len(), 3);
    assert!(checks.iter().all(|c| c.ok), "{checks:#?}");

    let got = events.received();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0]["path"], "/api/v1/orgs/demo/integrations/events");
    assert_eq!(got[0]["authorization"], format!("Bearer {TOKEN}"));
    let opened = got.iter().find(|e| e["body"]["context"]["hallazgo"]["producto"] == "P-1").unwrap();
    assert_eq!(
        opened["body"],
        json!({
            "eventType": "trama.hallazgo.abierto",
            "scopeKind": "trama_control",
            "scopeKey": "isla-demo/stock-bajo",
            "eventKey": "isla-demo/stock-bajo/P-1/2026-12-23T10:00:00Z/abierto",
            "context": {
                "receta": "isla-demo",
                "control": "stock-bajo",
                "hallazgo": { "producto": "P-1", "nombre": "Tornillo", "stock": 2, "minimo": 5 },
                "mensaje": "Tornillo tiene 2 unidades; el mínimo es 5.",
                "severidad": "aviso",
                "proyecto": "Bodega de prueba",
                "abierto_en": "2026-12-23T10:00:00Z"
            }
        })
    );

    let again = island.run_at(at(15)).await;
    assert_eq!((again.status, again.events.sent, again.findings_open), ("ok", 0, 2), "{again:#?}");

    set_stock(&s, "P-1", 9);
    let closed = island.run_at(at(30)).await;
    assert_eq!((closed.status, closed.events.sent, closed.findings_open), ("ok", 1, 1), "{closed:#?}");
    let close = events.received()[2].clone();
    assert_eq!(close["body"]["eventType"], "trama.hallazgo.cerrado");
    assert_eq!(close["body"]["eventKey"], "isla-demo/stock-bajo/P-1/2026-12-23T10:00:00Z/cerrado");
    assert_eq!(close["body"]["context"]["cerrado_en"], "2026-12-23T10:30:00Z");

    set_stock(&s, "P-1", 1);
    let reopened = island.run_at(at(45)).await;
    assert_eq!((reopened.status, reopened.events.sent), ("ok", 1), "{reopened:#?}");
    let p1: Vec<String> = keys(&events.received()).into_iter().filter(|k| k.contains("/P-1/")).collect();
    assert_eq!(
        p1,
        [
            "isla-demo/stock-bajo/P-1/2026-12-23T10:00:00Z/abierto",
            "isla-demo/stock-bajo/P-1/2026-12-23T10:00:00Z/cerrado",
            "isla-demo/stock-bajo/P-1/2026-12-23T10:45:00Z/abierto"
        ]
    );

    let log = std::fs::read_to_string(log_path(&island.config.project)).unwrap();
    let lines: Vec<Value> = log.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.len(), 4);
    assert_eq!(lines[0]["startedAt"], "2026-12-23T10:00:00Z");
    assert_eq!(lines[0]["rowsRead"], 3 + 4);
    assert_eq!(lines[0]["recipes"][0]["tables"][0], json!({ "table": "isla_stock", "rows": 3, "bytes": lines[0]["recipes"][0]["tables"][0]["bytes"] }));
    assert_eq!(lines[0]["events"], json!({ "sent": 2, "failed": 0, "pending": 0 }));
    assert!(lines[0]["seconds"].as_f64().unwrap() > 0.0);
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_posts_are_retried_with_the_same_keys() {
    let Some(engine) = duckdb() else { return };
    let s = setup();
    let events = Events::start(vec![503, 503, 503, 202, 401]).await;
    let island = Island::new(config(&s, &engine, Some(&events.url)), &env).unwrap().with_backoff(Duration::from_millis(10));

    let down = island.run_at(at(0)).await;
    assert_eq!((down.status, down.events.sent, down.events.failed, down.events.pending), ("error", 0, 1, 2), "{down:#?}");
    assert!(down.errors[0].contains("503") && down.errors[0].contains("3 intentos"), "{:?}", down.errors);
    let state: Value = serde_json::from_str(&std::fs::read_to_string(state_path(&island.config.project)).unwrap()).unwrap();
    assert_eq!(state["open"].as_object().unwrap().len(), 2, "the findings and their opening time are kept");

    let refused = island.run_at(at(15)).await;
    assert_eq!((refused.events.sent, refused.events.failed, refused.events.pending), (1, 1, 1), "{refused:#?}");
    assert!(refused.errors.iter().any(|e| e.contains("token")), "{:?}", refused.errors);

    let up = island.run_at(at(30)).await;
    assert_eq!((up.status, up.events.sent, up.events.pending), ("ok", 1, 0), "{up:#?}");
    let sent = keys(&events.received());
    assert!(sent.iter().all(|k| k.contains("/2026-12-23T10:00:00Z/abierto")), "{sent:?}");
    let mut distinct = sent.clone();
    distinct.sort();
    distinct.dedup();
    assert_eq!(distinct.len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_recipe_keeps_its_findings_and_verify_reports_it() {
    let Some(engine) = duckdb() else { return };
    let s = setup();
    let island = Island::new(config(&s, &engine, None), &env).unwrap();
    let first = island.run_at(at(0)).await;
    assert_eq!((first.status, first.findings_open, first.events.pending), ("ok", 2, 2), "{first:#?}");
    std::fs::remove_file(&s.base).unwrap();
    std::fs::write(&s.base, b"").unwrap();
    let broken = island.run_at(at(15)).await;
    assert_eq!(broken.status, "error");
    assert_eq!(broken.recipes[0].controls, 0);
    assert!(broken.recipes[0].errors[0].contains("stock_bodega"), "{:?}", broken.recipes[0].errors);
    assert_eq!(broken.findings_open, 2, "no control ran, so nothing closed");
    let checks = island.checks().await;
    assert!(checks.iter().all(|c| c.ok), "the tables of the last good run stay published: {checks:#?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_in_the_same_second_take_later_seconds() {
    let Some(engine) = duckdb() else { return };
    let s = setup();
    let island = Island::new(config(&s, &engine, None), &env).unwrap();
    let times: Vec<String> = [island.run_at(at(0)).await, island.run_at(at(0)).await].into_iter().map(|r| r.started_at).collect();
    assert_eq!(times, ["2026-12-23T10:00:00Z", "2026-12-23T10:00:01Z"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_file_the_source_uses_its_example_rows() {
    let Some(engine) = duckdb() else { return };
    let s = setup();
    let mut c = config(&s, &engine, None);
    c.recipes[0].files.clear();
    let island = Island::new(c, &env).unwrap();
    let r = island.run_at(at(0)).await;
    assert_eq!((r.status, r.findings_open), ("ok", 2), "{r:#?}");
    assert_eq!(r.recipes[0].sources.iter().find(|x| x.source == "minimos").map(|x| (x.rows, x.bytes)), Some((3, 0)));
}

#[test]
fn config_errors_name_what_to_fix() {
    let s = setup();
    let engine = PathBuf::from("/no/existe/duckdb");
    let missing = Island::new(config(&s, &engine, None), &env).err().unwrap();
    assert!(missing.contains("/no/existe/duckdb"), "{missing}");
    let mut no_engine = config(&s, &engine, None);
    no_engine.duckdb = None;
    let refused = Island::new(no_engine, &env).err().unwrap();
    assert!(refused.contains("Falta duckdb"), "{refused}");
    let no_token = Island::new(config(&s, &engine, Some("http://127.0.0.1:9")), &|_| None).err().unwrap();
    assert!(no_token.contains("ISLA_TOKEN"), "{no_token}");
    let mut wrong = config(&s, &engine, None);
    wrong.recipes[0].files.insert("inventario".into(), s.root.join("x.csv"));
    assert!(Island::new(wrong, &env).err().unwrap().contains("files.inventario"));
    let mut unbound = config(&s, &engine, None);
    unbound.recipes[0].connections.clear();
    assert!(Island::new(unbound, &env).err().unwrap().contains("inventario"));
}
