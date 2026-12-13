use super::connection::SCHEMA;
use super::inside;
use crate::dashboard::client::Actor;
use crate::dashboard::{connections, mcp, Dashboard, Local};
use dashboard_core::project::CONNECTION_ID;
use dashboard_core::ErrorKind;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use trama_board::live::{limits, BoardRef, Quality, Query};
use trama_prep::{Capabilities, NoQueries, Prep, Recipe, RunOptions};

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
    let prep = Prep::new(Arc::new(Capabilities::new(dir.path().join("capacidades"))), Arc::new(NoQueries));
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
    let prep = Prep::new(caps, Arc::new(NoQueries));
    let dir = tempfile::tempdir().unwrap();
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
