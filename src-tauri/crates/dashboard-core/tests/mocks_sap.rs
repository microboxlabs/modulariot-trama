//! Against the SAP simulator of `mocks/run.sh`. Runs only with TRAMA_TEST_MOCKS=1.

use dashboard_core::export::{ColumnKind, ExportLimits, Exported};
use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, Store};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

const T: &str = "local";
const ROOT: &str = "http://127.0.0.1:18082/sap/opu/odata/sap/";
const USER: &str = "TRAMA_DEMO";
const PASSWORD: &str = "demo-secret";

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

fn connection(s: &Store, settings: Value) -> String {
    s.put_credential(T, "sap", &json!({ "kind": "BASIC", "username": USER, "password": PASSWORD }), &me()).unwrap();
    let body = json!({ "name": "S/4HANA", "type": "SAP_ODATA", "isActive": true, "target": ROOT, "settings": settings, "credentialRef": "sap" });
    s.create_datasource(T, &body, &me()).unwrap().id
}

async fn export(s: &Store, id: &str, statement: &str, max_rows: u64) -> Result<(Exported, Vec<Value>), dashboard_core::Error> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir: PathBuf = std::env::temp_dir().join(format!("trama-mocks-sap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let query = json!({ "kind": "ODATA", "statement": statement, "parameters": [] });
    let done = s.export_query(T, id, &query, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    done.map(|d| (d, rows))
}

async fn count(path: &str) -> u64 {
    let url = format!("{ROOT}{path}/$count?sap-client=100");
    let text = reqwest::Client::new().get(url).basic_auth(USER, Some(PASSWORD)).send().await.unwrap().text().await.unwrap();
    text.trim().parse().unwrap_or_else(|_| panic!("$count answered {text}"))
}

fn kind(e: &Exported, column: &str) -> Option<ColumnKind> {
    e.columns.iter().find(|(n, _)| n == column).map(|(_, k)| *k)
}

#[tokio::test(flavor = "multi_thread")]
async fn tests_lists_and_exports_sales_orders() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, json!({ "sapClient": "100", "services": "API_SALES_ORDER_SRV, API_BUSINESS_PARTNER" }));
    let test = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(test.success, "{test:?}");

    let schema = s.connection_schema(T, &id, true, &me()).await.unwrap();
    let names: Vec<&str> = schema.schemas.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(names, ["API_SALES_ORDER_SRV", "API_BUSINESS_PARTNER"]);
    assert!(schema.schemas[0].tables.iter().any(|t| t.name == "A_SalesOrder" && t.columns.iter().any(|c| c.name == "TotalNetAmount")));

    let total = count("API_SALES_ORDER_SRV/A_SalesOrder").await;
    assert!(total > 5000, "the simulator has {total} sales orders");
    let (all, rows) = export(&s, &id, "API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder,SoldToParty,CreationDate,TotalNetAmount", u64::MAX).await.unwrap();
    assert_eq!((all.rows, all.cut, rows.len() as u64), (total, false, total));
    assert_eq!((kind(&all, "SalesOrder"), kind(&all, "TotalNetAmount")), (Some(ColumnKind::Text), Some(ColumnKind::Number)));
    assert!(matches!(kind(&all, "CreationDate"), Some(ColumnKind::Date | ColumnKind::Datetime)));
    assert!(rows[0]["TotalNetAmount"].is_number() && rows[0]["SalesOrder"].is_string(), "{}", rows[0]);
    let mut keys: Vec<&str> = rows.iter().map(|r| r["SalesOrder"].as_str().unwrap()).collect();
    keys.dedup();
    assert_eq!(keys.len() as u64, total, "pages neither repeat nor skip rows");

    let (cut, _) = export(&s, &id, "API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder", 1234).await.unwrap();
    assert_eq!((cut.rows, cut.cut), (1234, true));
}

#[tokio::test(flavor = "multi_thread")]
async fn client_and_server_paging_read_the_same_rows() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let small = connection(&s, json!({ "sapClient": "100", "pageSize": 700 }));
    let statement = "API_BUSINESS_PARTNER/A_Customer?$select=Customer,CustomerName";
    let (a, rows_a) = export(&s, &small, statement, u64::MAX).await.unwrap();
    let (b, rows_b) = export(&s, &small, &format!("{statement}&$top=40"), u64::MAX).await.unwrap();
    assert_eq!(a.rows, count("API_BUSINESS_PARTNER/A_Customer").await);
    assert_eq!((b.rows, &rows_b[..], a.columns.len()), (a.rows.min(40), &rows_a[..rows_b.len()], 2));

    let (versioned, rows) = export(&s, &small, "API_OUTBOUND_DELIVERY_SRV;v=0002/A_OutbDeliveryHeader?$top=25", u64::MAX).await.unwrap();
    assert_eq!(versioned.rows, 25);
    assert!(rows.iter().all(|r| r.get("__metadata").is_none()));
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_and_board_queries_are_refused() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, json!({ "sapClient": "100" }));
    let bad = export(&s, &id, "API_SALES_ORDER_SRV/A_SalesOrder?$filter=Nope eq 1", 10).await.unwrap_err();
    assert_eq!((bad.kind, bad.stage, bad.status), (ErrorKind::Upstream, Some(Stage::Query), Some(400)));
    assert!(bad.detail.as_deref().is_some_and(|d| !d.contains(PASSWORD)), "{bad:?}");
    let inactive = export(&s, &id, "API_NOTHING_SRV/A_Nothing", 10).await.unwrap_err();
    assert_eq!((inactive.stage, inactive.status, inactive.code.as_deref()), (Some(Stage::Query), Some(403), Some("/IWFND/MED/170")));
    assert!(inactive.message.starts_with("El servicio API_NOTHING_SRV no está activo en SAP"), "{inactive:?}");

    let query = json!({ "kind": "ODATA", "statement": "API_SALES_ORDER_SRV/A_SalesOrder?$top=1", "parameters": [] });
    let refused = s.run_query(T, &id, &query, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!((refused.kind, refused.code.as_deref()), (ErrorKind::Unsupported, Some("sap_preparation_only")));

    s.put_credential(T, "sap", &json!({ "kind": "BASIC", "username": USER, "password": "wrong-password" }), &me()).unwrap();
    let denied = export(&s, &id, "API_SALES_ORDER_SRV/A_SalesOrder?$top=1", 10).await.unwrap_err();
    assert_eq!((denied.stage, denied.status), (Some(Stage::Auth), Some(401)));
}
