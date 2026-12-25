//! Against the Odoo simulator of `mocks/run.sh`, over JSON-2 and JSON-RPC. Runs only with TRAMA_TEST_MOCKS=1.

use dashboard_core::export::{ColumnKind, ExportLimits, Exported};
use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, Store};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

const T: &str = "local";
const BASE: &str = "http://127.0.0.1:18083";

fn mocks_on() -> bool {
    let on = std::env::var("TRAMA_TEST_MOCKS").as_deref() == Ok("1");
    if !on {
        eprintln!("skipped: start mocks/run.sh and set TRAMA_TEST_MOCKS=1");
    }
    on
}

fn me() -> Actor {
    Actor::person()
}

fn connection(s: &Store, api: &str, database: &str, key: &str) -> String {
    static REFS: AtomicUsize = AtomicUsize::new(0);
    let reference = format!("odoo-{}", REFS.fetch_add(1, Ordering::SeqCst));
    s.put_credential(T, &reference, &json!({ "kind": "USERNAME_PASSWORD", "username": "demo@example.com", "password": key }), &me()).unwrap();
    let body = json!({ "name": "ERP", "type": "ODOO", "isActive": true, "target": BASE, "settings": { "database": database, "api": api }, "credentialRef": reference });
    s.create_datasource(T, &body, &me()).unwrap().id
}

async fn export(s: &Store, id: &str, statement: &Value, max_rows: u64) -> Result<(Exported, Vec<Value>), dashboard_core::Error> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir: PathBuf = std::env::temp_dir().join(format!("trama-mocks-odoo-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let query = json!({ "kind": "ODOO", "statement": statement.to_string(), "parameters": [] });
    let done = s.export_query(T, id, &query, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    done.map(|d| (d, rows))
}

/// Records of `model` in the simulator's data folder.
fn records(model: &str) -> u64 {
    let dir = std::env::var("MOCKS_DATA").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../mocks/datos"));
    let text = std::fs::read_to_string(dir.join("odoo").join(format!("{model}.jsonl"))).unwrap();
    text.lines().filter(|l| !l.trim().is_empty()).count() as u64
}

fn kind(e: &Exported, column: &str) -> Option<ColumnKind> {
    e.columns.iter().find(|(n, _)| n == column).map(|(_, k)| *k)
}

fn ids(rows: &[Value]) -> HashSet<i64> {
    rows.iter().map(|r| r["id"].as_i64().unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn both_apis_test_list_and_export_order_lines() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let total = records("sale.order.line");
    assert!(total > 4000, "the simulator has {total} order lines, more than two pages");
    for api in ["json2", "jsonrpc"] {
        let id = connection(&s, api, "demo", "demo-secret");
        let test = s.test_datasource(T, &id, &me()).await.unwrap();
        assert!(test.success && test.message.starts_with("Odoo answered for database demo"), "{api}: {test:?}");

        let schema = s.connection_schema(T, &id, true, &me()).await.unwrap();
        let tables: Vec<&str> = schema.schemas[0].tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(&tables[..3], ["sale.order", "sale.order.line", "account.move"], "{api}: {tables:?}");
        let order = &schema.schemas[0].tables[0];
        assert!(order.columns.iter().any(|c| c.name == "partner_id" && c.ty == "many2one"), "{api}");

        let lines = json!({ "model": "sale.order.line", "fields": ["order_id", "product_id", "product_uom_qty", "price_subtotal", "state", "create_date", "display_type"] });
        let (all, rows) = export(&s, &id, &lines, u64::MAX).await.unwrap();
        assert_eq!((all.rows, all.cut, rows.len() as u64), (total, false, total), "{api}");
        let kinds: Vec<Option<ColumnKind>> = ["id", "order_id", "order_id.name", "product_uom_qty", "price_subtotal", "state", "create_date", "display_type"].iter().map(|c| kind(&all, c)).collect();
        let expected = [ColumnKind::Integer, ColumnKind::Integer, ColumnKind::Text, ColumnKind::Number, ColumnKind::Number, ColumnKind::Text, ColumnKind::Datetime, ColumnKind::Text];
        assert_eq!(kinds, expected.map(Some), "{api}");
        assert_eq!(ids(&rows).len() as u64, total, "{api}: pages neither repeat nor skip rows");
        assert!(rows[0]["order_id"].is_i64() && rows[0]["order_id.name"].as_str().is_some_and(|n| n.starts_with('S')), "{api}: {}", rows[0]);
        assert!(rows.iter().any(|r| r["display_type"].is_null()), "{api}: false is null");

        let by_date = json!({ "model": "sale.order.line", "fields": ["create_date"], "order": "create_date desc" });
        let (dated, dated_rows) = export(&s, &id, &by_date, u64::MAX).await.unwrap();
        assert_eq!((dated.rows, ids(&dated_rows) == ids(&rows)), (total, true), "{api}: offset pages read the same rows");

        let (cut, _) = export(&s, &id, &json!({ "model": "sale.order.line", "fields": ["id"] }), 1234).await.unwrap();
        assert_eq!((cut.rows, cut.cut), (1234, true), "{api}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn board_runs_and_errors() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, "json2", "demo", "demo-secret");
    let ten = json!({ "model": "sale.order", "fields": ["name", "partner_id", "amount_total", "date_order"], "domain": [["state", "=", "sale"]], "order": "date_order desc", "limit": 10 });
    let query = json!({ "kind": "ODOO", "statement": ten.to_string(), "parameters": [] });
    let rows = s.run_query(T, &id, &query, &json!({}), RunLimits::default(), &me()).await.unwrap().rows;
    assert_eq!(rows.len(), 10);
    assert!(rows[0]["date_order"].as_str().is_some_and(|d| d.ends_with('Z')), "{:?}", rows[0]);
    let many = json!({ "kind": "ODOO", "statement": json!({ "model": "sale.order.line", "fields": ["id"] }).to_string(), "parameters": [] });
    let over = s.run_query(T, &id, &many, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(over.kind, ErrorKind::Limit, "{over:?}");

    let bad = export(&s, &id, &json!({ "model": "sale.order", "fields": ["nmae"] }), 10).await.unwrap_err();
    assert_eq!((bad.kind, bad.stage), (ErrorKind::Upstream, Some(Stage::Query)), "{bad:?}");
    let bad = export(&s, &id, &json!({ "model": "sale.order", "fields": ["name"], "domain": [["nmae", "=", "x"]] }), 10).await.unwrap_err();
    assert_eq!((bad.stage, bad.code.as_deref()), (Some(Stage::Query), Some("builtins.ValueError")), "{bad:?}");

    for api in ["json2", "jsonrpc"] {
        let denied = connection(&s, api, "demo", "wrong-secret");
        let test = s.test_datasource(T, &denied, &me()).await.unwrap();
        assert_eq!((test.success, test.stage), (false, Some(Stage::Auth)), "{api}: {test:?}");
        let elsewhere = connection(&s, api, "otra", "demo-secret");
        let test = s.test_datasource(T, &elsewhere, &me()).await.unwrap();
        assert_eq!((test.success, test.stage), (false, Some(Stage::Config)), "{api}: {test:?}");
    }
}
