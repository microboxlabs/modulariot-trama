//! Against a fake Salesforce REST API on loopback.

use crate::audit::Actor;
use crate::error::{ErrorKind, Stage};
use crate::export::{ColumnKind as K, ExportLimits, Exported};
use crate::fake_http::{self, json, Answer, Log, Req};
use crate::run::RunLimits;
use crate::store::Store;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const T: &str = "local";
const API: &str = "/services/data/v62.0";
const TOKEN: &str = "00Dfake!session-token-0123456789";
const SECRET: &str = "client-secret-0123456789";

fn attributes(ty: &str, id: &str) -> Value {
    json!({ "type": ty, "url": format!("{API}/sobjects/{ty}/{id}") })
}

fn opportunity(i: usize) -> Value {
    let account = if i == 1 {
        Value::Null
    } else {
        json!({ "attributes": attributes("Account", "001"), "Name": format!("Cuenta {i}"), "Owner": { "attributes": attributes("User", "005"), "Name": "Ana Pérez" } })
    };
    json!({
        "attributes": attributes("Opportunity", &format!("006{i}")),
        "Id": format!("006{i}"),
        "Name": format!("Negocio {i}"),
        "Amount": 1500.5 * i as f64,
        "CloseDate": "2025-03-01",
        "IsWon": i % 2 == 0,
        "CreatedDate": "2025-01-02T03:04:05.000+0000",
        "PushCount": i,
        "Account": account,
    })
}

fn describe(name: &str, fields: Value, children: Value) -> Value {
    json!({ "name": name, "label": format!("{name} label"), "queryable": true, "fields": fields, "childRelationships": children })
}

fn f(name: &str, ty: &str) -> Value {
    json!({ "name": name, "type": ty, "label": name, "custom": name.ends_with("__c"), "relationshipName": null, "referenceTo": [] })
}

fn reference(name: &str, rel: &str, to: &[&str]) -> Value {
    json!({ "name": name, "type": "reference", "label": name, "custom": false, "relationshipName": rel, "referenceTo": to })
}

fn describe_of(object: &str) -> Option<Value> {
    Some(match object {
        "Opportunity" => describe(
            "Opportunity",
            json!([f("Id", "id"), f("Name", "string"), f("Amount", "currency"), f("CloseDate", "date"), f("IsWon", "boolean"), f("CreatedDate", "datetime"), f("PushCount", "int"), f("StageName", "picklist"), reference("AccountId", "Account", &["Account"]), f("Score__c", "double")]),
            json!([{ "childSObject": "OpportunityLineItem", "relationshipName": "OpportunityLineItems" }]),
        ),
        "Account" => describe("Account", json!([f("Id", "id"), f("Name", "string"), reference("OwnerId", "Owner", &["Group", "User"])]), json!([])),
        "User" => describe("User", json!([f("Id", "id"), f("Name", "string")]), json!([])),
        "Group" => describe("Group", json!([f("Id", "id"), f("Type", "picklist")]), json!([])),
        _ => return None,
    })
}

fn sf_error(status: u16, code: &str, message: &str) -> Answer {
    json(status, &json!([{ "message": message, "errorCode": code }]))
}

fn page(records: &[Value], next: Option<String>) -> Answer {
    let mut body = json!({ "totalSize": 5, "done": next.is_none(), "records": records });
    if let Some(n) = next {
        body["nextRecordsUrl"] = json!(n);
    }
    json(200, &body)
}

fn query(q: &str) -> Answer {
    let all: Vec<Value> = (1..=5).map(opportunity).collect();
    if q.contains("Nmae") {
        return sf_error(400, "INVALID_FIELD", &format!("\n{q}\n       ^\nERROR at Row:1:Column:8\nNo such column 'Nmae' on entity 'Opportunity'."));
    }
    if q.contains("Busy") {
        return sf_error(403, "REQUEST_LIMIT_EXCEEDED", "TotalRequests Limit exceeded.");
    }
    if q.contains("Boom") {
        return sf_error(500, "UNKNOWN_EXCEPTION", "An unexpected error occurred.");
    }
    if q.starts_with("SELECT COUNT()") {
        return json(200, &json!({ "totalSize": 3, "done": true, "records": [] }));
    }
    if q.contains("GROUP BY StageName") {
        let group = |stage: &str, sum: f64, n: u64| json!({ "attributes": { "type": "AggregateResult" }, "StageName": stage, "expr0": sum, "n": n });
        return json(200, &json!({ "totalSize": 2, "done": true, "records": [group("Ganada", 4501.5, 2), group("Perdida", 3001.0, 1)] }));
    }
    if q.contains("GROUP BY Account.Name") {
        return json(200, &json!({ "totalSize": 1, "done": true, "records": [{ "attributes": { "type": "AggregateResult" }, "Name": "Cuenta 2", "expr0": "2025-03-01" }] }));
    }
    if q.contains("OpportunityLineItems") {
        let lines = json!({ "totalSize": 1, "done": true, "records": [{ "attributes": attributes("OpportunityLineItem", "00k1"), "Quantity": 2.0 }] });
        return json(200, &json!({ "totalSize": 1, "done": true, "records": [{ "attributes": attributes("Opportunity", "0061"), "Name": "Negocio 1", "OpportunityLineItems": lines }] }));
    }
    if q.contains("TYPEOF") {
        let task = |what: Value| json!({ "attributes": attributes("Task", "00T"), "What": what });
        let records = [task(Value::Null), task(json!({ "attributes": attributes("Opportunity", "0061"), "Amount": 10.5 })), task(json!({ "attributes": attributes("Account", "001"), "Name": "Acme" }))];
        return json(200, &json!({ "totalSize": 3, "done": true, "records": records }));
    }
    page(&all[0..2], Some(format!("{API}/query/01gD0000000001-2")))
}

fn handler(tokens: Arc<AtomicUsize>) -> fake_http::Handler {
    Arc::new(move |req: &Req| {
        if req.path == "/services/oauth2/token" {
            let n = tokens.fetch_add(1, Ordering::SeqCst) + 1;
            return json(200, &json!({ "access_token": format!("tok-{n}"), "instance_url": "https://example.my.salesforce.com", "token_type": "Bearer", "issued_at": "1" }));
        }
        let auth = req.header("authorization").unwrap_or_default();
        if auth != format!("Bearer {TOKEN}") && !(auth == "Bearer tok-2" && tokens.load(Ordering::SeqCst) >= 2) {
            return sf_error(401, "INVALID_SESSION_ID", "Session expired or invalid");
        }
        let Some(rest) = req.path.strip_prefix(API) else { return sf_error(404, "NOT_FOUND", "The requested resource does not exist") };
        let all: Vec<Value> = (1..=5).map(opportunity).collect();
        match rest {
            "/limits" => json(200, &json!({ "DailyApiRequests": { "Max": 15000, "Remaining": 14990 } })),
            "/query" => query(&req.param("q").unwrap_or_default()),
            "/query/01gD0000000001-2" => page(&all[2..4], Some(format!("{API}/query/01gD0000000001-4"))),
            "/query/01gD0000000001-4" => page(&all[4..5], None),
            "/sobjects" => json(200, &json!({ "sobjects": [
                { "name": "AcceptedEventRelation", "queryable": true },
                { "name": "Account", "queryable": true },
                { "name": "Hidden", "queryable": true, "deprecatedAndHidden": true },
                { "name": "Opportunity", "queryable": true },
                { "name": "Score__c", "queryable": true },
                { "name": "Unqueryable", "queryable": false },
            ] })),
            other => match other.strip_prefix("/sobjects/").and_then(|o| o.strip_suffix("/describe")).and_then(describe_of) {
                Some(d) => json(200, &d),
                None => sf_error(404, "NOT_FOUND", "The requested resource does not exist"),
            },
        }
    })
}

fn me() -> Actor {
    Actor::person()
}

async fn store() -> (Store, Log, String, Arc<AtomicUsize>) {
    let tokens = Arc::new(AtomicUsize::new(0));
    let (base, log) = fake_http::serve(handler(tokens.clone())).await;
    (Store::open_in_memory(&"k".repeat(44)).unwrap(), log, base, tokens)
}

fn connection(s: &Store, base: &str, token: &str) -> String {
    static REFS: AtomicUsize = AtomicUsize::new(0);
    let reference = format!("sf-{}", REFS.fetch_add(1, Ordering::SeqCst));
    s.put_credential(T, &reference, &json!({ "kind": "BEARER", "token": token }), &me()).unwrap();
    let body = json!({ "name": "CRM", "type": "SALESFORCE", "isActive": true, "target": base, "credentialRef": reference });
    s.create_datasource(T, &body, &me()).unwrap().id
}

async fn read(s: &Store, id: &str, statement: &str, max_rows: u64) -> crate::error::Result<(Exported, Vec<Value>)> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("trama-sf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let q = json!({ "kind": "SOQL", "statement": statement, "parameters": [] });
    let exported = s.export_query(T, id, &q, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    exported.map(|e| (e, rows))
}

fn requests(log: &Log, path: &str) -> Vec<Req> {
    log.lock().unwrap().iter().filter(|r| r.path.ends_with(path)).cloned().collect()
}

const DEALS: &str = "SELECT Id, Name, Amount, CloseDate, IsWon, CreatedDate, PushCount, Account.Name, account.owner.name FROM Opportunity";

#[tokio::test(flavor = "multi_thread")]
async fn exports_every_page_flattened_and_typed_from_describe() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, TOKEN);
    let (e, rows) = read(&s, &id, DEALS, 1000).await.unwrap();
    let columns: Vec<(&str, K)> = e.columns.iter().map(|(n, k)| (n.as_str(), *k)).collect();
    assert_eq!(
        columns,
        [("Id", K::Text), ("Name", K::Text), ("Amount", K::Number), ("CloseDate", K::Date), ("IsWon", K::Boolean), ("CreatedDate", K::Datetime), ("PushCount", K::Integer), ("Account.Name", K::Text), ("Account.Owner.Name", K::Text)]
    );
    assert_eq!((e.rows, e.cut, rows.len()), (5, false, 5));
    assert_eq!(rows[0]["Account.Name"], Value::Null, "a missing relationship gives nulls");
    assert_eq!(
        rows[1],
        json!({ "Id": "0062", "Name": "Negocio 2", "Amount": 3001.0, "CloseDate": "2025-03-01", "IsWon": true, "CreatedDate": "2025-01-02 03:04:05", "PushCount": 2, "Account.Name": "Cuenta 2", "Account.Owner.Name": "Ana Pérez" })
    );
    assert_eq!(rows[4]["Id"], json!("0065"));
    let sent = requests(&log, "/query").pop().unwrap();
    assert_eq!(sent.param("q").as_deref(), Some(DEALS));
    assert_eq!(sent.header("authorization"), Some(format!("Bearer {TOKEN}")));
    assert_eq!(requests(&log, "01gD0000000001-2").len() + requests(&log, "01gD0000000001-4").len(), 2, "nextRecordsUrl is followed to the end");
    let described: Vec<String> = requests(&log, "/describe").iter().map(|r| r.path.clone()).collect();
    assert_eq!(described.len(), 4, "Opportunity, Account, then Group and User for the polymorphic Owner: {described:?}");
    read(&s, &id, DEALS, 1000).await.unwrap();
    assert_eq!(requests(&log, "/describe").len(), 4, "descriptions are cached per connection version");

    log.lock().unwrap().clear();
    let (e, rows) = read(&s, &id, DEALS, 3).await.unwrap();
    assert_eq!((e.rows, e.cut, rows.len()), (3, true, 3));
    assert!(requests(&log, "01gD0000000001-4").is_empty(), "no page is read past the row limit");
}

#[tokio::test(flavor = "multi_thread")]
async fn aggregates_counts_subqueries_and_unplanned_statements() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, TOKEN);
    let (e, rows) = read(&s, &id, "SELECT StageName, SUM(Amount), COUNT(Id) n FROM Opportunity GROUP BY StageName", 100).await.unwrap();
    assert_eq!(e.columns, [("StageName".into(), K::Text), ("expr0".into(), K::Number), ("n".into(), K::Integer)]);
    assert_eq!(rows[0], json!({ "StageName": "Ganada", "expr0": 4501.5, "n": 2 }));

    let (e, rows) = read(&s, &id, "SELECT Account.Name, MAX(CloseDate) FROM Opportunity GROUP BY Account.Name", 100).await.unwrap();
    assert_eq!(e.columns, [("Name".into(), K::Text), ("expr0".into(), K::Date)]);
    assert_eq!(rows, [json!({ "Name": "Cuenta 2", "expr0": "2025-03-01" })]);

    let (e, rows) = read(&s, &id, "SELECT COUNT() FROM Opportunity WHERE IsWon = true", 100).await.unwrap();
    assert_eq!((e.columns, rows), (vec![("count".into(), K::Integer)], vec![json!({ "count": 3 })]));

    let (e, rows) = read(&s, &id, "SELECT Name, (SELECT Quantity FROM OpportunityLineItems) FROM Opportunity", 100).await.unwrap();
    assert_eq!(e.columns, [("Name".into(), K::Text), ("OpportunityLineItems".into(), K::Text)]);
    assert_eq!(rows[0]["OpportunityLineItems"], json!(r#"[{"Quantity":2.0}]"#));

    let (e, rows) = read(&s, &id, "SELECT TYPEOF What WHEN Opportunity THEN Amount ELSE Name END FROM Task", 100).await.unwrap();
    assert_eq!(e.columns, [("What.Amount".into(), K::Number), ("What.Name".into(), K::Text)]);
    assert_eq!(rows[1], json!({ "What.Amount": 10.5, "What.Name": null }));
}

#[tokio::test(flavor = "multi_thread")]
async fn board_runs_keep_the_run_limits() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, TOKEN);
    let q = json!({ "kind": "SOQL", "statement": DEALS, "parameters": [] });
    let r = s.run_query(T, &id, &q, &json!({}), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(r.rows.len(), 5);
    assert_eq!(r.rows[1]["CreatedDate"], json!("2025-01-02T03:04:05Z"));
    let e = s.run_query(T, &id, &q, &json!({}), RunLimits { max_rows: 3, ..RunLimits::default() }, &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit);
    let with_parameters = json!({ "kind": "SOQL", "statement": DEALS, "parameters": [{ "name": "x", "type": "string" }] });
    assert_eq!(s.run_query(T, &id, &with_parameters, &json!({ "x": "1" }), RunLimits::default(), &me()).await.unwrap_err().kind, ErrorKind::Invalid);
    s.put_operation(T, &id, "negocios", &json!({ "name": "Negocios", "kind": "SOQL", "statement": DEALS })).unwrap();
    assert_eq!(s.run_operation(T, &id, "negocios", &json!({}), RunLimits::default(), &me()).await.unwrap().rows.len(), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_keep_salesforce_code_message_and_position() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, TOKEN);
    let e = read(&s, &id, "SELECT Nmae FROM Opportunity", 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.status, e.code.as_deref(), e.position), (ErrorKind::Upstream, Some(Stage::Query), Some(400), Some("INVALID_FIELD"), Some(8)));
    assert!(e.detail.as_deref().unwrap().contains("No such column 'Nmae'"), "{e:?}");
    let e = read(&s, &id, "SELECT Busy FROM Opportunity", 10).await.unwrap_err();
    assert_eq!((e.kind, e.code.as_deref()), (ErrorKind::Busy, Some("REQUEST_LIMIT_EXCEEDED")));
    let e = read(&s, &id, "SELECT Boom FROM Opportunity", 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.status), (ErrorKind::Upstream, Some(Stage::Http), Some(500)));
    let wrong = connection(&s, &base, "00Dfake!expired-0123456789");
    let e = read(&s, &wrong, DEALS, 10).await.unwrap_err();
    assert_eq!((e.stage, e.status, e.code.as_deref()), (Some(Stage::Auth), Some(401), Some("INVALID_SESSION_ID")));
    assert!(!format!("{e:?}").contains("expired-0123456789"));
    let reference = s.get_datasource(T, &id).unwrap().unwrap().credential_ref.unwrap();
    let old = s.create_datasource(T, &json!({ "name": "Vieja", "type": "SALESFORCE", "isActive": true, "target": base, "settings": { "apiVersion": "20.0" }, "credentialRef": reference }), &me()).unwrap().id;
    let e = read(&s, &old, DEALS, 10).await.unwrap_err();
    assert_eq!((e.stage, e.status), (Some(Stage::Config), Some(404)));
}

#[tokio::test(flavor = "multi_thread")]
async fn tests_with_limits_and_lists_queryable_objects() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, TOKEN);
    let t = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(t.success, "{t:?}");
    assert_eq!(t.message, "Salesforce answered: 14990 of 15000 API requests left today");
    assert_eq!(requests(&log, "/limits").len(), 1);
    let draft = json!({ "name": "CRM", "type": "SALESFORCE", "isActive": true, "target": base, "settings": { "apiVersion": "62.0" } });
    let t = s.test_draft(T, &draft, &json!({ "kind": "BEARER", "token": "00Dfake!wrong-0123456789" })).await.unwrap();
    assert_eq!((t.success, t.stage, t.code.as_deref()), (false, Some(Stage::Auth), Some("INVALID_SESSION_ID")));

    let schema = s.connection_schema(T, &id, false, &me()).await.unwrap();
    assert_eq!(schema.default_schema.as_deref(), Some("sobjects"));
    let tables: Vec<&str> = schema.schemas[0].tables.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(tables, ["Account", "Opportunity"], "common objects first; hidden, unqueryable and undescribed ones left out");
    let account = &schema.schemas[0].tables[0];
    assert_eq!(account.description.as_deref(), Some("Account label"));
    assert_eq!(account.columns[2].description.as_deref(), Some("OwnerId · Owner → Group, User"));
    assert_eq!((account.columns[1].name.as_str(), account.columns[1].ty.as_str()), ("Name", "string"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_oauth_token_refused_with_401_is_renewed_once() {
    let (s, log, base, tokens) = store().await;
    let cred = json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": format!("{base}/services/oauth2/token"), "clientId": "trama", "clientSecret": SECRET });
    s.put_credential(T, "oauth", &cred, &me()).unwrap();
    let body = json!({ "name": "CRM", "type": "SALESFORCE", "isActive": true, "target": base, "credentialRef": "oauth" });
    let id = s.create_datasource(T, &body, &me()).unwrap().id;
    let (e, _) = read(&s, &id, DEALS, 1000).await.unwrap();
    assert_eq!(e.rows, 5);
    assert_eq!(tokens.load(Ordering::SeqCst), 2, "the refused token was replaced once");
    let grant = requests(&log, "/services/oauth2/token").pop().unwrap();
    assert_eq!(grant.method, "POST");
    assert!(grant.body.contains("grant_type=client_credentials"), "{}", grant.body);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_store_refuses_a_loopback_salesforce() {
    let (mut s, log, base, _) = store().await;
    s.restrict(Arc::new(crate::net::is_public)).unwrap();
    let id = connection(&s, &base, TOKEN);
    let e = read(&s, &id, DEALS, 10).await.unwrap_err();
    assert_eq!(e.stage, Some(Stage::Dns), "{e:?}");
    assert!(log.lock().unwrap().is_empty());
}
