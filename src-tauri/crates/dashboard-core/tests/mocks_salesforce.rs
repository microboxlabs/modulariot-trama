//! Against the Salesforce simulator of `mocks/run.sh`. Runs only with TRAMA_TEST_MOCKS=1.

use dashboard_core::export::{ColumnKind, ExportLimits, Exported};
use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, Store};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

const T: &str = "local";
const BASE: &str = "http://127.0.0.1:18081";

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

fn connection(s: &Store, secret: &str) -> String {
    let cred = json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": format!("{BASE}/services/oauth2/token"), "clientId": "trama-demo", "clientSecret": secret });
    s.put_credential(T, "salesforce", &cred, &me()).unwrap();
    let body = json!({ "name": "CRM", "type": "SALESFORCE", "isActive": true, "target": BASE, "settings": { "apiVersion": "62.0" }, "credentialRef": "salesforce" });
    s.create_datasource(T, &body, &me()).unwrap().id
}

async fn export(s: &Store, id: &str, statement: &str, max_rows: u64) -> Result<(Exported, Vec<Value>), dashboard_core::Error> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir: PathBuf = std::env::temp_dir().join(format!("trama-mocks-sf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let query = json!({ "kind": "SOQL", "statement": statement, "parameters": [] });
    let done = s.export_query(T, id, &query, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    done.map(|d| (d, rows))
}

async fn count(s: &Store, id: &str, object: &str) -> u64 {
    let (_, rows) = export(s, id, &format!("SELECT COUNT() FROM {object}"), 10).await.unwrap();
    rows[0]["count"].as_u64().unwrap()
}

fn kind(e: &Exported, column: &str) -> Option<ColumnKind> {
    e.columns.iter().find(|(n, _)| n == column).map(|(_, k)| *k)
}

#[tokio::test(flavor = "multi_thread")]
async fn tests_lists_and_exports_opportunities() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, "demo-secret");
    let test = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(test.success && test.message.contains("API requests left today"), "{test:?}");

    let schema = s.connection_schema(T, &id, true, &me()).await.unwrap();
    let tables: Vec<&str> = schema.schemas[0].tables.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(&tables[..4], ["Account", "Lead", "Opportunity", "OpportunityLineItem"], "{tables:?}");
    let opportunity = schema.schemas[0].tables.iter().find(|t| t.name == "Opportunity").unwrap();
    assert!(opportunity.columns.iter().any(|c| c.name == "Amount" && c.ty == "currency"));

    let total = count(&s, &id, "Opportunity").await;
    assert!(total > 2000, "the simulator has {total} opportunities, more than one page");
    let statement = "SELECT Id, Name, Amount, StageName, CloseDate, IsWon, CreatedDate, Account.Name, Owner.Name FROM Opportunity";
    let (all, rows) = export(&s, &id, statement, u64::MAX).await.unwrap();
    assert_eq!((all.rows, all.cut, rows.len() as u64), (total, false, total));
    let kinds: Vec<Option<ColumnKind>> = ["Amount", "CloseDate", "IsWon", "CreatedDate", "Account.Name", "Owner.Name"].iter().map(|c| kind(&all, c)).collect();
    let expected = [ColumnKind::Number, ColumnKind::Date, ColumnKind::Boolean, ColumnKind::Datetime, ColumnKind::Text, ColumnKind::Text];
    assert_eq!(kinds, expected.map(Some));
    let ids: HashSet<&str> = rows.iter().map(|r| r["Id"].as_str().unwrap()).collect();
    assert_eq!(ids.len() as u64, total, "pages neither repeat nor skip rows");
    assert!(rows.iter().filter(|r| r["Account.Name"].is_string()).count() > rows.len() / 2, "{}", rows[0]);
    assert!(rows.iter().all(|r| r.get("attributes").is_none() && r.get("Account").is_none()));

    let (cut, _) = export(&s, &id, "SELECT Id FROM Opportunity", 1234).await.unwrap();
    assert_eq!((cut.rows, cut.cut), (1234, true));
}

#[tokio::test(flavor = "multi_thread")]
async fn aggregates_board_runs_and_errors() {
    if !mocks_on() {
        return;
    }
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, "demo-secret");
    let (groups, rows) = export(&s, &id, "SELECT StageName, COUNT(Id) n, SUM(Amount) FROM Opportunity GROUP BY StageName", 100).await.unwrap();
    assert_eq!(groups.columns, [("StageName".into(), ColumnKind::Text), ("n".into(), ColumnKind::Integer), ("expr0".into(), ColumnKind::Number)]);
    let counted: u64 = rows.iter().map(|r| r["n"].as_u64().unwrap()).sum();
    assert_eq!(counted, count(&s, &id, "Opportunity").await);

    let query = json!({ "kind": "SOQL", "statement": "SELECT Id, Name FROM Account ORDER BY Name LIMIT 10", "parameters": [] });
    assert_eq!(s.run_query(T, &id, &query, &json!({}), RunLimits::default(), &me()).await.unwrap().rows.len(), 10);
    let many = json!({ "kind": "SOQL", "statement": "SELECT Id FROM Lead", "parameters": [] });
    let over = s.run_query(T, &id, &many, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(over.kind, ErrorKind::Limit, "{over:?}");

    let bad = export(&s, &id, "SELECT Nmae FROM Opportunity", 10).await.unwrap_err();
    assert_eq!((bad.kind, bad.stage, bad.status, bad.code.as_deref(), bad.position), (ErrorKind::Upstream, Some(Stage::Query), Some(400), Some("INVALID_FIELD"), Some(8)));

    let denied = connection(&s, "wrong-secret");
    let test = s.test_datasource(T, &denied, &me()).await.unwrap();
    assert_eq!((test.success, test.stage), (false, Some(Stage::Auth)), "{test:?}");
}
