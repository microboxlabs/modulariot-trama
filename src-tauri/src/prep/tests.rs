use super::connection::SCHEMA;
use super::inside;
use super::queries::Queries;
use crate::dashboard::connections::CredentialChange;
use dashboard_core::Subject;
use crate::dashboard::client::Actor;
use crate::dashboard::{connections, mcp, Dashboard, Local};
use dashboard_core::project::CONNECTION_ID;
use dashboard_core::ErrorKind;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use trama_board::live::{limits, BoardRef, Quality, Query};
use trama_prep::{Cancel, Capabilities, ColumnType, NodeState, NodeStatus, NoQueries, Prep, PrepState, QuerySource, Recipe, RecipeQuery, RunOptions, Tab};

fn dashboard(dir: &Path, prep: Prep) -> Dashboard {
    std::fs::create_dir_all(dir.join("store")).unwrap();
    let d = Dashboard { local: Local::for_test(dir.join("store"), "k".repeat(44)), ..Default::default() };
    let _ = d.prep.set(prep);
    d
}

fn query(statement: &str) -> Query {
    Query { connection_id: CONNECTION_ID.into(), kind: "SQL".into(), statement: Some(statement.into()), path: None, rows: None, paging: None, parameters: vec![], title: None, scope: Some("p_test".into()) }
}

#[test]
fn project_paths_stay_inside_the_project_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("proyecto");
    std::fs::create_dir_all(root.join("trabajo")).unwrap();
    std::fs::write(root.join("trabajo/viajes.csv"), "a\n1\n").unwrap();
    std::fs::write(dir.path().join("fuera.csv"), "a\n1\n").unwrap();
    assert!(inside(&root, "trabajo/viajes.csv").unwrap().ends_with("trabajo/viajes.csv"));
    assert!(inside(&root, root.join("trabajo/viajes.csv").to_str().unwrap()).is_ok());
    assert_eq!(inside(&root, "../fuera.csv").unwrap_err().code, "not_allowed");
    assert_eq!(inside(&root, dir.path().join("fuera.csv").to_str().unwrap()).unwrap_err().code, "not_allowed");
    assert_eq!(inside(&root, "trabajo/nada.csv").unwrap_err().code, "not_found");
    assert_eq!(inside(&root, "trabajo").unwrap_err().code, "not_found");
}

#[tokio::test]
async fn the_project_connection_is_listed_first_and_needs_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    let prep = Prep::new(Arc::new(Capabilities::new(dir.path().join("capacidades"))), Arc::new(NoQueries), approvals(dir.path()));
    let d = dashboard(dir.path(), prep);
    let client = d.client("local").unwrap().in_project(Some(dir.path().to_path_buf()));
    let list = connections::list(&client).unwrap();
    assert_eq!((list[0].datasource.id.as_str(), list[0].datasource.name.as_str(), list[0].status), (CONNECTION_ID, "Datos del proyecto", "untested"));
    let test = client.test_datasource(CONNECTION_ID, &Actor::person()).await.unwrap();
    assert_eq!((test.success, test.code.as_deref()), (false, Some("engine_missing")));
    let e = crate::live::run_on(&d, &query("select 1"), &BoardRef::default(), limits(None), Some(dir.path().to_path_buf())).await.unwrap_err();
    assert_eq!((e.kind, e.code.as_deref()), (ErrorKind::Unsupported, Some("engine_missing")));
    let refused = mcp::call(&d, "operation_list", &json!({ "connectionId": CONNECTION_ID }), "Claude Code").await;
    assert_eq!(refused["error"]["code"], "not_supported");
    assert!(client.put_datasource(CONNECTION_ID, &json!({ "name": "x", "type": "POSTGREST", "isActive": true, "target": "https://a.example.com" }), &Actor::person()).is_err());
}

fn approvals(dir: &Path) -> Arc<trama_prep::Approvals> {
    Arc::new(trama_prep::Approvals::new(dir.join("app").join(super::APPROVALS_FILE)))
}

fn cache() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("target/prep-test-cache")
}

/// Publishes a table of example rows with the engine crate, then reads it through the
/// live path, the MCP `query_run` and `connection_schema` of the project connection.
#[tokio::test]
async fn a_published_table_reads_back_through_the_project_connection() {
    if std::env::var("TRAMA_TEST_PREP_ENGINE").as_deref() != Ok("1") {
        eprintln!("skipped: set TRAMA_TEST_PREP_ENGINE=1 to run the engine tests");
        return;
    }
    let caps = Arc::new(Capabilities::new(cache().join("capacidades")));
    caps.install("engine", |_| {}).await.expect("the engine installs");
    let dir = tempfile::tempdir().unwrap();
    let prep = Prep::new(caps, Arc::new(NoQueries), approvals(dir.path()));
    let root = dir.path().join("proyecto");
    std::fs::create_dir_all(&root).unwrap();
    let recipe: Recipe = serde_json::from_value(json!({
        "version": 1, "board": "b_prep", "queries": {},
        "nodes": [
            { "id": "n1", "kind": "source", "name": "viajes_tms", "inputs": [], "spec": {
                "name": "viajes_tms", "title": "Viajes", "origin": { "type": "file" },
                "expects": { "columns": [{ "name": "viaje_id", "type": "text" }, { "name": "km", "type": "number" }] },
                "example": { "rows": [["V-001", 12.5], ["V-002", 30]] } } },
            { "id": "n2", "kind": "table", "name": "viajes", "inputs": ["n1"], "spec": {
                "name": "viajes", "description": "Viajes del mes", "columns": { "viaje_id": "Identificador del viaje" } } }
        ]
    }))
    .unwrap();
    prep.run(&root, recipe, RunOptions::default(), Arc::new(|_| {})).unwrap().wait().await.unwrap();
    let d = dashboard(dir.path(), prep);

    let reading = crate::live::run_on(&d, &query("select * from viajes order by viaje_id"), &BoardRef::default(), limits(None), Some(root.clone())).await.unwrap();
    assert_eq!((reading.columns.clone(), reading.row_count), (vec!["viaje_id".to_string(), "km".to_string()], 2));
    assert_eq!((reading.rows[0]["viaje_id"].clone(), reading.quality), (json!("V-001"), Some(Quality::Example)));

    let few = dashboard_core::RunLimits { max_rows: 1, ..limits(None) };
    let e = crate::live::run_on(&d, &query("select * from viajes"), &BoardRef::default(), few, Some(root.clone())).await.unwrap_err();
    assert_eq!((e.kind, e.message.as_str()), (ErrorKind::Limit, "The statement returned more than 1 rows"));
    let e = crate::live::run_on(&d, &query("select * from nada"), &BoardRef::default(), limits(None), Some(root.clone())).await.unwrap_err();
    assert_eq!(e.code.as_deref(), Some("unknown_table"));
    let e = crate::live::run_on(&d, &query("select 1"), &BoardRef::default(), limits(None), None).await.unwrap_err();
    assert_eq!(e.code.as_deref(), Some("no_project"));

    let ran = mcp::call_in(&d, "query_run", &json!({ "connectionId": CONNECTION_ID, "statement": "select count(*) as n from viajes" }), "Claude Code", Some(root.clone())).await;
    assert_eq!((ran["ok"]["rows"][0]["n"].clone(), ran["ok"]["quality"].clone()), (json!(2), json!("example")));

    let schema = mcp::call_in(&d, "connection_schema", &json!({ "connectionId": CONNECTION_ID }), "Claude Code", Some(root.clone())).await;
    let table = &schema["ok"]["schemas"][0];
    assert_eq!((table["name"].clone(), schema["ok"]["defaultSchema"].clone()), (json!(SCHEMA), json!(SCHEMA)));
    assert_eq!(table["tables"][0]["name"], "viajes");
    assert_eq!(table["tables"][0]["columns"][0], json!({ "name": "viaje_id", "type": "text", "description": "Identificador del viaje" }));
    let test = d.client("local").unwrap().test_datasource(CONNECTION_ID, &Actor::person()).await.unwrap();
    assert!(test.success);
}

fn source_recipe(board: &str, connection: &str, text: &str) -> Recipe {
    serde_json::from_value(json!({
        "version": 1, "board": board,
        "queries": { "q1": { "connectionId": connection, "text": text, "parameters": [] } },
        "nodes": [
            { "id": "n1", "kind": "source", "name": "envios", "inputs": [], "spec": { "name": "envios", "title": "Envíos", "origin": { "type": "query", "queryId": "q1" } } },
            { "id": "n2", "kind": "table", "name": format!("envios_{board}"), "inputs": ["n1"], "spec": { "name": format!("envios_{board}"), "description": "Envíos" } }
        ]
    }))
    .unwrap()
}

fn queries(d: &Arc<Dashboard>) -> Queries {
    let d = d.clone();
    Queries::new(move || d.client("local"))
}

async fn export_error(q: &Queries, connection: &str, dir: &Path) -> String {
    let query = RecipeQuery { connection_id: connection.into(), text: "select 1".into(), parameters: vec![] };
    q.export(&query, &dir.join("x.ndjson"), 10, &Cancel::default()).await.unwrap_err().code
}

#[tokio::test]
async fn http_and_project_queries_cannot_feed_a_source() {
    let dir = tempfile::tempdir().unwrap();
    let d = crate::live::tests::store(dir.path());
    let input = connections::SaveInput { id: None, name: "Pedidos".into(), kind: "POSTGREST".into(), description: None, is_active: true, target: Some("https://api.example.com".into()), settings: None, credential: CredentialChange::None };
    let http = connections::save(&d.client("local").unwrap(), &d.local.guard(), input, &Actor::person()).unwrap().datasource.id;
    let q = queries(&d);
    assert_eq!(export_error(&q, CONNECTION_ID, dir.path()).await, "project_source");
    assert_eq!(export_error(&q, dashboard_core::platform::CONNECTION_ID, dir.path()).await, "http_source");
    assert_eq!(export_error(&q, &http, dir.path()).await, "http_source");
    assert_eq!(export_error(&q, "c_nada", dir.path()).await, "not_found");
}

fn state_of(s: &PrepState, node: &str) -> NodeState {
    s.nodes[node].clone()
}

fn types(n: &NodeState) -> Vec<(String, ColumnType)> {
    n.columns.as_ref().unwrap().iter().map(|c| (c.name.clone(), c.kind)).collect()
}

async fn engine_prep(queries: Queries, dir: &Path) -> Prep {
    let caps = Arc::new(Capabilities::new(cache().join("capacidades")));
    caps.install("engine", |_| {}).await.expect("the engine installs");
    Prep::new(caps, Arc::new(queries), approvals(dir))
}

fn prep_engine_on() -> bool {
    let on = std::env::var("TRAMA_TEST_PREP_ENGINE").as_deref() == Ok("1");
    if !on {
        eprintln!("skipped: set TRAMA_TEST_PREP_ENGINE=1 to run the engine tests");
    }
    on
}

/// A SQLite connection feeds a source; declared dates and datetimes arrive typed in the Parquet copy.
#[tokio::test(flavor = "multi_thread")]
async fn a_sqlite_query_feeds_a_source_with_its_types() {
    if !prep_engine_on() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("datos").join("envios.db");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    rusqlite::Connection::open(&file)
        .unwrap()
        .execute_batch(
            "create table envios (codigo text, dia date, registrado timestamp, cantidad integer, monto real, nota);
             insert into envios values ('00123', '2026-03-01', '2026-03-01 10:00:00', 1, 1.5, 'a'), (null, '2026-03-02', '2026-03-02T11:30:00.5', 2, 2, 3);",
        )
        .unwrap();
    let d = crate::live::tests::store(dir.path());
    let conn = crate::live::tests::connection(&d, "SQLITE", json!({ "path": file.to_str().unwrap() }), CredentialChange::None);
    let prep = engine_prep(queries(&d), dir.path()).await;
    let root = dir.path().join("proyecto");
    std::fs::create_dir_all(&root).unwrap();
    let state = prep.run(&root, source_recipe("b_sqlite", &conn, "select * from envios order by cantidad"), RunOptions::default(), Arc::new(|_| {})).unwrap().wait().await.unwrap();
    let n1 = state_of(&state, "n1");
    assert_eq!((n1.status, n1.rows_out, n1.quality), (NodeStatus::Done, Some(2), Some(trama_prep::Quality::Complete)), "{n1:?}");
    let t = |n: &str, k| (n.to_string(), k);
    assert_eq!(types(&n1), [t("codigo", ColumnType::Text), t("dia", ColumnType::Date), t("registrado", ColumnType::Datetime), t("cantidad", ColumnType::Integer), t("monto", ColumnType::Number), t("nota", ColumnType::Text)]);
    let rows = prep.rows(&root, "b_sqlite", "n1", &Tab::Result, 0, 10).await.unwrap().rows;
    assert_eq!((rows[0]["codigo"].clone(), rows[1]["registrado"].clone(), rows[1]["nota"].clone()), (json!("00123"), json!("2026-03-02T11:30:00.5"), json!("3")));
}

/// A PostgreSQL connection on a throwaway cluster feeds a source: 20,000 rows arrive typed;
/// a second run does not read the database again, `reload` does; a row limit cuts the
/// export to quality `sample`; cancelling a run ends the statement on the server.
#[tokio::test(flavor = "multi_thread")]
async fn a_postgres_query_feeds_a_source_typed_cut_and_cancelled() {
    if !prep_engine_on() || !crate::live::tests::live_pg() {
        return;
    }
    let dir = crate::live::tests::temp("prep-pg");
    let pg = crate::live::tests::Cluster::start(&dir);
    pg.sql("alter database postgres set timezone = 'America/Santiago'");
    pg.sql(
        "create table envios (codigo text, monto numeric(12,2), registrado timestamptz, dia date, cantidad int, activo boolean, extra jsonb, etiquetas text[]);
         insert into envios select lpad(g::text, 6, '0'), g * 1.25, timestamptz '2026-03-01 10:00:00+00' + g * interval '1 minute', date '2026-03-01' + (g % 30), g, g % 2 = 0, jsonb_build_object('n', g), array['a', 'b']
           from generate_series(1, 20000) g;
         update envios set monto = null, registrado = null, dia = null, codigo = null where cantidad % 1000 = 0;",
    );
    let d = crate::live::tests::store(&dir);
    let credential = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "trama_test", "password": "throwaway-not-checked" }), name: None };
    let conn = crate::live::tests::connection(&d, "POSTGRESQL", json!({ "host": "127.0.0.1", "port": pg.port, "database": "postgres", "tls": "disable" }), credential);
    let root = dir.join("proyecto");
    std::fs::create_dir_all(&root).unwrap();
    let text = "select codigo, monto, registrado, dia, cantidad, activo, extra, etiquetas from envios order by cantidad";
    let recipe = source_recipe("b_pg", &conn, text);
    let prep = engine_prep(queries(&d), &dir).await;
    let runs = || d.client("local").unwrap().activity(Subject::Connection, &conn).unwrap().iter().filter(|e| e.event == dashboard_core::EventKind::Run).count();

    let state = prep.run(&root, recipe.clone(), RunOptions::default(), Arc::new(|_| {})).unwrap().wait().await.unwrap();
    let n1 = state_of(&state, "n1");
    assert_eq!((n1.status, n1.rows_out, n1.quality), (NodeStatus::Done, Some(20_000), Some(trama_prep::Quality::Complete)), "{n1:?}");
    let t = |n: &str, k| (n.to_string(), k);
    assert_eq!(
        types(&n1),
        [t("codigo", ColumnType::Text), t("monto", ColumnType::Number), t("registrado", ColumnType::Datetime), t("dia", ColumnType::Date), t("cantidad", ColumnType::Integer), t("activo", ColumnType::Boolean), t("extra", ColumnType::Text), t("etiquetas", ColumnType::Text)]
    );
    assert_eq!(n1.columns.as_ref().unwrap()[1].complete, 0.999);
    assert_eq!(state_of(&state, "n2").quality, Some(trama_prep::Quality::Complete));
    let page = prep.rows(&root, "b_pg", "n1", &Tab::Result, 0, 1).await.unwrap();
    assert_eq!(page.columns.iter().map(|c| c.engine_type.as_str()).collect::<Vec<_>>(), ["VARCHAR", "DOUBLE", "TIMESTAMP", "DATE", "BIGINT", "BOOLEAN", "VARCHAR", "VARCHAR"]);
    assert_eq!(
        json!(page.rows[0]),
        json!({ "codigo": "000001", "monto": 1.25, "registrado": "2026-03-01T10:01:00", "dia": "2026-03-02", "cantidad": 1, "activo": false, "extra": "{\"n\":1}", "etiquetas": "[\"a\",\"b\"]" }),
        "timestamptz in UTC whatever the server's time zone"
    );
    let empty = prep.rows(&root, "b_pg", "n1", &Tab::Result, 999, 1).await.unwrap();
    assert_eq!(json!([empty.rows[0]["codigo"].clone(), empty.rows[0]["monto"].clone(), empty.rows[0]["registrado"].clone(), empty.rows[0]["dia"].clone()]), json!([null, null, null, null]));
    let load = n1.load.clone().unwrap().id;
    assert_eq!(runs(), 1, "one audit record of the export");

    pg.sql("insert into envios (codigo, cantidad) values ('X', 20001)");
    let again = prep.run(&root, recipe.clone(), RunOptions { nodes: Some(vec!["n2".into()]), ..Default::default() }, Arc::new(|_| {})).unwrap().wait().await.unwrap();
    assert_eq!((state_of(&again, "n1").rows_out, state_of(&again, "n1").load.unwrap().id, runs()), (Some(20_000), load.clone(), 1), "a run does not read the source again");
    let reloaded = prep.run(&root, recipe.clone(), RunOptions { reload: Some(vec!["n1".into()]), ..Default::default() }, Arc::new(|_| {})).unwrap().wait().await.unwrap();
    let n1 = state_of(&reloaded, "n1");
    assert_eq!((n1.rows_out, runs()), (Some(20_001), 2));
    assert_ne!(n1.load.unwrap().id, load);

    let limited = engine_prep(queries(&d).with_max_rows(500), &dir).await;
    let cut = limited.run(&root, source_recipe("b_cut", &conn, text), RunOptions::default(), Arc::new(|_| {})).unwrap().wait().await.unwrap();
    assert_eq!((state_of(&cut, "n1").rows_out, state_of(&cut, "n1").quality, state_of(&cut, "n2").quality), (Some(500), Some(trama_prep::Quality::Sample), Some(trama_prep::Quality::Sample)));

    let slow = source_recipe("b_slow", &conn, "select 1 as n from pg_sleep(120)");
    let handle = prep.run(&root, slow, RunOptions::default(), Arc::new(|_| {})).unwrap();
    let sleeping = "select count(*) from pg_stat_activity where query like '%pg_sleep(120)%' and pid <> pg_backend_pid()";
    for _ in 0..50 {
        if pg.value(sleeping) == "1" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(pg.value(sleeping), "1");
    let started = std::time::Instant::now();
    assert!(prep.cancel(&root, "b_slow"));
    let ended = handle.wait().await.unwrap();
    assert!(started.elapsed().as_secs() < 5);
    assert_eq!(ended.run.unwrap().status, trama_prep::RunStatus::Cancelled);
    let mut gone = false;
    for _ in 0..50 {
        if pg.value(sleeping) == "0" {
            gone = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(gone, "the cancelled export's statement still runs on the server");
}

#[test]
fn no_mcp_tool_approves_a_program_or_reads_usage() {
    let names: Vec<String> = crate::mcp::tools::all().iter().map(|t| t.name.to_string()).collect();
    assert!(names.len() > 10);
    assert!(names.iter().all(|n| !n.contains("approv") && !n.contains("aprob")), "{names:?}");
    for command in ["prep_approve", "prep_usage"] {
        assert!(!crate::mcp::tools::known(command) && !crate::dashboard::mcp::handles(command), "{command}");
    }
}
