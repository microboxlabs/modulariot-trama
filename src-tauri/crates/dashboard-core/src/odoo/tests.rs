//! Against a fake Odoo on loopback that answers both JSON-2 and JSON-RPC.

use crate::audit::Actor;
use crate::error::{ErrorKind, Stage};
use crate::export::{ColumnKind as K, ExportLimits, Exported};
use crate::fake_http::{self, json, text, Answer, Log, Req};
use crate::run::RunLimits;
use crate::store::Store;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const T: &str = "local";
const DB: &str = "demo";
const LOGIN: &str = "ana@example.com";
const KEY: &str = "odoo-api-key-0123456789abcdef";
const UID: i64 = 7;
const ORDERS: i64 = 4500;

fn sale_order(i: i64) -> Value {
    json!({
        "id": i,
        "name": format!("S{i:05}"),
        "partner_id": if i % 3 == 0 { json!(false) } else { json!([100 + i % 7, format!("Cliente {}", i % 7)]) },
        "amount_total": i as f64 * 10.5,
        "date_order": format!("2025-01-{:02} 10:00:00", 1 + i % 28),
        "validity_date": if i % 2 == 0 { json!(false) } else { json!(format!("2025-02-{:02}", 1 + i % 28)) },
        "locked": i % 2 == 0,
        "order_line": [i * 10, i * 10 + 1],
        "note": if i % 5 == 0 { json!("<p>urgente</p>") } else { json!(false) },
        "state": "sale",
        "invoice_count": 0,
    })
}

fn fields_of(model: &str) -> Option<Value> {
    let f = |ty: &str, label: &str| json!({ "type": ty, "string": label });
    let rel = |ty: &str, label: &str, relation: &str| json!({ "type": ty, "string": label, "relation": relation });
    Some(match model {
        "sale.order" => json!({
            "id": f("integer", "ID"),
            "name": f("char", "Order Reference"),
            "partner_id": rel("many2one", "Customer", "res.partner"),
            "amount_total": f("monetary", "Total"),
            "date_order": f("datetime", "Order Date"),
            "validity_date": f("date", "Expiration"),
            "locked": f("boolean", "Locked"),
            "order_line": rel("one2many", "Order Lines", "sale.order.line"),
            "note": f("html", "Terms and conditions"),
            "state": f("selection", "Status"),
            "invoice_count": f("integer", "Invoice Count"),
        }),
        "res.users" => json!({ "id": f("integer", "ID"), "login": f("char", "Login") }),
        "wide.model" => Value::Object((0..120).map(|i| (format!("f{i}"), f("char", "F"))).collect()),
        _ => return None,
    })
}

enum Fail {
    Fault(u16, &'static str, String),
    Page(u16, &'static str),
}

fn matches(record: &Value, domain: &[Value]) -> bool {
    domain.iter().all(|term| match term.as_array().map(Vec::as_slice) {
        Some([Value::String(field), Value::String(op), value]) => match op.as_str() {
            ">" => record[field.as_str()].as_i64() > value.as_i64(),
            "<=" => record[field.as_str()].as_i64() <= value.as_i64(),
            _ => true,
        },
        _ => true,
    })
}

/// A model method, as both APIs call it.
fn call(rpc: bool, model: &str, method: &str, kwargs: &Value, domain: Option<&Value>) -> Result<Value, Fail> {
    let domain = domain.and_then(Value::as_array).cloned().unwrap_or_default();
    if model == "ir.model" {
        if rpc {
            return Err(Fail::Fault(403, "odoo.exceptions.AccessError", "You are not allowed to access 'Models' (ir.model) records.".into()));
        }
        return Ok(json!([{ "model": "res.users", "name": "User" }, { "model": "sale.order", "name": "Sales Order" }, { "model": "zz.gone", "name": "Gone" }]));
    }
    let Some(fields) = fields_of(model) else {
        return Err(Fail::Fault(404, "werkzeug.exceptions.NotFound", format!("the model '{model}' does not exist")));
    };
    if domain.iter().any(|t| t[0] == "boom") {
        return Err(Fail::Page(503, "<h1>Service Unavailable</h1>"));
    }
    let order = kwargs["order"].as_str().unwrap_or_default();
    if order.contains("nope") {
        return Err(Fail::Fault(422, "odoo.exceptions.UserError", format!("Invalid \"order\" specified ({order}).")));
    }
    let records: Vec<Value> = match model {
        "sale.order" => (1..=ORDERS).map(sale_order).filter(|r| matches(r, &domain)).collect(),
        "res.users" => (1..=9).map(|i| json!({ "id": i, "login": format!("u{i}@example.com") })).collect(),
        _ => vec![json!({ "id": 1 })],
    };
    match method {
        "fields_get" => Ok(fields),
        "search_count" => Ok(json!(records.len())),
        "search_read" => {
            let offset = kwargs["offset"].as_u64().unwrap_or(0) as usize;
            let limit = kwargs["limit"].as_u64().map_or(usize::MAX, |l| l as usize);
            let wanted: Vec<&str> = kwargs["fields"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
            let page = records.iter().skip(offset).take(limit).map(|r| Value::Object(r.as_object().unwrap().iter().filter(|(k, _)| *k == "id" || wanted.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()));
            Ok(Value::Array(page.collect()))
        }
        _ => Err(Fail::Fault(404, "werkzeug.exceptions.NotFound", format!("The method '{model}.{method}' does not exist"))),
    }
}

fn fault(name: &str, message: &str) -> Value {
    json!({ "name": name, "message": message, "arguments": [message], "context": {}, "debug": format!("Traceback (most recent call last):\n{name}: {message}\n") })
}

fn json2(req: &Req, rest: &str) -> Answer {
    if req.header("x-odoo-database").as_deref() != Some(DB) {
        return text(404, "text/html", "<h1>Not Found</h1><p>No database is selected and the requested URL was not found in the server-wide controllers.</p>");
    }
    if req.header("authorization") != Some(format!("bearer {KEY}")) {
        return json(401, &fault("werkzeug.exceptions.Unauthorized", "Invalid apikey"));
    }
    let (model, method) = rest.split_once('/').unwrap_or((rest, ""));
    let body: Value = serde_json::from_str(&req.body).unwrap();
    match call(false, model, method, &body, body.get("domain")) {
        Ok(v) => json(200, &v),
        Err(Fail::Fault(status, name, message)) => json(status, &fault(name, &message)),
        Err(Fail::Page(status, html)) => text(status, "text/html", html),
    }
}

fn jsonrpc(req: &Req) -> Answer {
    let body: Value = serde_json::from_str(&req.body).unwrap();
    let params = &body["params"];
    let args = params["args"].as_array().cloned().unwrap_or_default();
    let result = match (params["service"].as_str(), params["method"].as_str()) {
        (Some("common"), Some("authenticate")) if args[0] != DB => Err(Fail::Fault(200, "psycopg2.OperationalError", format!("connection to server failed: FATAL:  database {} does not exist", args[0]))),
        (Some("common"), Some("authenticate")) => Ok(if args[1] == LOGIN && args[2] == KEY { json!(UID) } else { json!(false) }),
        (Some("object"), Some("execute_kw")) if args[1] != UID || args[2] != KEY => Err(Fail::Fault(200, "odoo.exceptions.AccessDenied", "Access Denied".into())),
        (Some("object"), Some("execute_kw")) => call(true, args[3].as_str().unwrap(), args[4].as_str().unwrap(), &args[6], args[5].get(0)),
        _ => Err(Fail::Fault(200, "builtins.KeyError", "'exp_x'".into())),
    };
    match result {
        Ok(v) => json(200, &json!({ "jsonrpc": "2.0", "id": body["id"], "result": v })),
        Err(Fail::Fault(_, name, message)) => json(200, &json!({ "jsonrpc": "2.0", "id": body["id"], "error": { "code": 200, "message": "Odoo Server Error", "data": fault(name, &message) } })),
        Err(Fail::Page(status, html)) => text(status, "text/html", html),
    }
}

fn handler() -> fake_http::Handler {
    Arc::new(|req: &Req| {
        if req.path == "/jsonrpc" {
            return jsonrpc(req);
        }
        match req.path.strip_prefix("/json/2/") {
            Some(rest) => json2(req, rest),
            None => text(404, "text/html", "<h1>Not Found</h1>"),
        }
    })
}

fn me() -> Actor {
    Actor::person()
}

async fn store() -> (Store, Log, String) {
    let (base, log) = fake_http::serve(handler()).await;
    (Store::open_in_memory(&"k".repeat(44)).unwrap(), log, base)
}

fn connection(s: &Store, base: &str, api: &str, database: &str, key: &str) -> String {
    static REFS: AtomicUsize = AtomicUsize::new(0);
    let reference = format!("odoo-{}", REFS.fetch_add(1, Ordering::SeqCst));
    s.put_credential(T, &reference, &json!({ "kind": "USERNAME_PASSWORD", "username": LOGIN, "password": key }), &me()).unwrap();
    let body = json!({ "name": "ERP", "type": "ODOO", "isActive": true, "target": base, "settings": { "database": database, "api": api }, "credentialRef": reference });
    s.create_datasource(T, &body, &me()).unwrap().id
}

async fn read(s: &Store, id: &str, statement: &Value, max_rows: u64) -> crate::error::Result<(Exported, Vec<Value>)> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("trama-odoo-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let q = json!({ "kind": "ODOO", "statement": statement.to_string(), "parameters": [] });
    let exported = s.export_query(T, id, &q, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    exported.map(|e| (e, rows))
}

fn bodies(log: &Log, path: &str) -> Vec<Value> {
    log.lock().unwrap().iter().filter(|r| r.path == path).map(|r| serde_json::from_str(&r.body).unwrap()).collect()
}

fn orders() -> Value {
    json!({ "model": "sale.order", "fields": ["name", "partner_id", "amount_total", "date_order", "validity_date", "locked", "order_line", "note", "invoice_count"] })
}

#[tokio::test(flavor = "multi_thread")]
async fn exports_every_page_over_json2_typed_from_fields_get() {
    let (s, log, base) = store().await;
    let id = connection(&s, &base, "json2", DB, KEY);
    let (e, rows) = read(&s, &id, &orders(), 10_000).await.unwrap();
    let columns: Vec<(&str, K)> = e.columns.iter().map(|(n, k)| (n.as_str(), *k)).collect();
    assert_eq!(
        columns,
        [
            ("id", K::Integer),
            ("name", K::Text),
            ("partner_id", K::Integer),
            ("partner_id.name", K::Text),
            ("amount_total", K::Number),
            ("date_order", K::Datetime),
            ("validity_date", K::Date),
            ("locked", K::Boolean),
            ("order_line", K::Text),
            ("note", K::Text),
            ("invoice_count", K::Integer)
        ]
    );
    assert_eq!((e.rows, e.cut, rows.len()), (4500, false, 4500));
    assert_eq!(
        rows[0],
        json!({ "id": 1, "name": "S00001", "partner_id": 101, "partner_id.name": "Cliente 1", "amount_total": 10.5, "date_order": "2025-01-02 10:00:00", "validity_date": "2025-02-02", "locked": false, "order_line": "[10,11]", "note": null, "invoice_count": 0 })
    );
    assert_eq!((&rows[1]["validity_date"], &rows[1]["locked"]), (&Value::Null, &json!(true)), "false is null except in a boolean field");
    assert_eq!((&rows[2]["partner_id"], &rows[2]["partner_id.name"]), (&Value::Null, &Value::Null));
    assert_eq!(rows[4]["note"], json!("<p>urgente</p>"));
    assert_eq!(rows[4499]["id"], json!(4500));

    let pages = bodies(&log, "/json/2/sale.order/search_read");
    assert_eq!(pages.len(), 3, "pages of 2000 rows");
    assert_eq!(pages[0]["fields"][0], json!("id"));
    assert_eq!((&pages[0]["order"], &pages[0]["limit"], pages[0].get("offset")), (&json!("id"), &json!(2000), None));
    assert_eq!(pages[1]["domain"], json!([["id", ">", 2000]]), "the next page starts after the last id");
    assert_eq!(pages[2]["domain"], json!([["id", ">", 4000]]));
    let sent = log.lock().unwrap().iter().find(|r| r.path == "/json/2/sale.order/search_read").cloned().unwrap();
    assert_eq!((sent.method.as_str(), sent.header("authorization"), sent.header("x-odoo-database").as_deref()), ("POST", Some(format!("bearer {KEY}")), Some(DB)));

    read(&s, &id, &orders(), 10).await.unwrap();
    assert_eq!(bodies(&log, "/json/2/sale.order/fields_get").len(), 1, "fields_get is cached per connection version");

    log.lock().unwrap().clear();
    let (e, rows) = read(&s, &id, &orders(), 3).await.unwrap();
    assert_eq!((e.rows, e.cut, rows.len()), (3, true, 3));
    assert_eq!(bodies(&log, "/json/2/sale.order/search_read")[0]["limit"], json!(4), "an export asks one row past its limit");
}

#[tokio::test(flavor = "multi_thread")]
async fn other_orders_page_by_offset_within_the_statement_limit() {
    let (s, log, base) = store().await;
    let id = connection(&s, &base, "json2", DB, KEY);
    let statement = json!({ "model": "sale.order", "fields": ["name"], "order": "date_order desc", "limit": 2500, "context": { "lang": "es_CL" } });
    let (e, _) = read(&s, &id, &statement, 10_000).await.unwrap();
    assert_eq!((e.rows, e.cut), (2500, false));
    let pages = bodies(&log, "/json/2/sale.order/search_read");
    let paging: Vec<(Value, Value, Value)> = pages.iter().map(|p| (p["order"].clone(), p["offset"].clone(), p["limit"].clone())).collect();
    assert_eq!(paging, [(json!("date_order desc, id"), json!(0), json!(2000)), (json!("date_order desc, id"), json!(2000), json!(500))]);
    assert_eq!(pages[0]["context"], json!({ "lang": "es_CL" }));
    assert_eq!(pages[0]["domain"], json!([]));

    let few = json!({ "model": "sale.order", "fields": ["id"], "domain": [["id", "<=", 3]], "order": "id desc" });
    let (e, rows) = read(&s, &id, &few, 10_000).await.unwrap();
    assert_eq!((e.columns.len(), e.rows), (1, 3));
    assert_eq!(rows[0], json!({ "id": 1 }));
    assert_eq!(bodies(&log, "/json/2/sale.order/search_read").last().unwrap()["order"], json!("id desc"), "an order on id is kept");
}

#[tokio::test(flavor = "multi_thread")]
async fn jsonrpc_authenticates_once_and_reads_the_same_rows() {
    let (s, log, base) = store().await;
    let id = connection(&s, &base, "jsonrpc", DB, KEY);
    let (e, rows) = read(&s, &id, &orders(), 10_000).await.unwrap();
    assert_eq!((e.rows, e.cut, e.columns.len()), (4500, false, 11));
    assert_eq!(rows[0]["partner_id.name"], json!("Cliente 1"));
    read(&s, &id, &orders(), 10).await.unwrap();
    let calls = bodies(&log, "/jsonrpc");
    let authenticate: Vec<&Value> = calls.iter().filter(|b| b["params"]["method"] == "authenticate").collect();
    assert_eq!(authenticate.len(), 1, "the user id is cached");
    assert_eq!(authenticate[0]["params"]["args"], json!([DB, LOGIN, KEY, {}]));
    let first = calls.iter().find(|b| b["params"]["args"][4] == "search_read").unwrap();
    assert_eq!(first["params"]["args"].as_array().unwrap()[..6], [json!(DB), json!(UID), json!(KEY), json!("sale.order"), json!("search_read"), json!([[]])]);
    assert_eq!((&first["params"]["args"][6]["order"], &first["params"]["args"][6]["limit"]), (&json!("id"), &json!(2000)));
    assert!(log.lock().unwrap().iter().all(|r| r.header("authorization").is_none()));

    let t = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(t.success, "{t:?}");
    assert_eq!(t.message, "Odoo answered for database demo: 9 active users");
}

#[tokio::test(flavor = "multi_thread")]
async fn board_runs_keep_the_run_limits() {
    let (s, _, base) = store().await;
    let id = connection(&s, &base, "json2", DB, KEY);
    let few = json!({ "model": "sale.order", "fields": ["date_order", "partner_id"], "domain": [["id", "<=", 5]] });
    let q = json!({ "kind": "ODOO", "statement": few.to_string(), "parameters": [] });
    let r = s.run_query(T, &id, &q, &json!({}), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(r.rows.len(), 5);
    assert_eq!(Value::Object(r.rows[0].clone()), json!({ "id": 1, "date_order": "2025-01-02T10:00:00Z", "partner_id": 101, "partner_id.name": "Cliente 1" }));
    let all = json!({ "kind": "ODOO", "statement": orders().to_string(), "parameters": [] });
    let e = s.run_query(T, &id, &all, &json!({}), RunLimits { max_rows: 100, ..RunLimits::default() }, &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit, "{e:?}");
    let fields: Vec<String> = (0..120).map(|i| format!("f{i}")).collect();
    let wide = json!({ "kind": "ODOO", "statement": json!({ "model": "wide.model", "fields": fields }).to_string(), "parameters": [] });
    let e = s.run_query(T, &id, &wide, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Limit, "{e:?}");
    s.put_operation(T, &id, "pedidos", &json!({ "name": "Pedidos", "kind": "ODOO", "statement": few.to_string() })).unwrap();
    assert_eq!(s.run_operation(T, &id, "pedidos", &json!({}), RunLimits::default(), &me()).await.unwrap().rows.len(), 5);
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_keep_odoo_exception_and_message() {
    let (s, _, base) = store().await;
    let id = connection(&s, &base, "json2", DB, KEY);
    let e = read(&s, &id, &json!("sale.order"), 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage), (ErrorKind::Invalid, Some(Stage::Query)));
    assert!(e.message.starts_with("An Odoo query is a JSON object such as"), "{}", e.message);
    let e = read(&s, &id, &json!({ "model": "sale.order", "feilds": ["name"] }), 10).await.unwrap_err();
    assert!(e.message.contains("unknown field `feilds`"), "{}", e.message);
    let e = read(&s, &id, &json!({ "model": "sale.order", "fields": ["partner_id.name"] }), 10).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Invalid);
    let e = read(&s, &id, &json!({ "model": "sale.order", "fields": ["margin"] }), 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.message.as_str()), (ErrorKind::Upstream, Some(Stage::Query), "sale.order has no field margin in Odoo, or the user cannot read it"));

    let e = read(&s, &id, &json!({ "model": "sale.order", "fields": ["name"], "order": "nope" }), 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.status, e.code.as_deref()), (ErrorKind::Upstream, Some(Stage::Query), Some(422), Some("odoo.exceptions.UserError")));
    assert_eq!(e.detail.as_deref(), Some("Invalid \"order\" specified (nope, id)."));
    let e = read(&s, &id, &json!({ "model": "res.parnter", "fields": ["name"] }), 10).await.unwrap_err();
    assert_eq!((e.stage, e.status, e.code.as_deref()), (Some(Stage::Query), Some(404), Some("werkzeug.exceptions.NotFound")));
    let e = read(&s, &id, &json!({ "model": "sale.order", "fields": ["name"], "domain": [["boom", "=", 1]] }), 10).await.unwrap_err();
    assert_eq!((e.kind, e.stage, e.status, e.message.as_str()), (ErrorKind::Upstream, Some(Stage::Http), Some(503), "Odoo answered 503"));

    let wrong = connection(&s, &base, "json2", DB, "odoo-wrong-key-0123456789");
    let e = read(&s, &wrong, &orders(), 10).await.unwrap_err();
    assert_eq!((e.stage, e.status, e.code.as_deref(), e.detail.as_deref()), (Some(Stage::Auth), Some(401), Some("werkzeug.exceptions.Unauthorized"), Some("Invalid apikey")));
    assert!(!format!("{e:?}").contains("wrong-key"));
    let other = connection(&s, &base, "json2", "otra", KEY);
    let e = read(&s, &other, &orders(), 10).await.unwrap_err();
    assert_eq!((e.stage, e.status, e.message.as_str()), (Some(Stage::Config), Some(404), "Odoo has no database otra at this URL"));

    let wrong = connection(&s, &base, "jsonrpc", DB, "odoo-wrong-key-0123456789");
    let e = read(&s, &wrong, &orders(), 10).await.unwrap_err();
    assert_eq!((e.stage, e.message.as_str()), (Some(Stage::Auth), "Odoo refused the login or API key"));
    let other = connection(&s, &base, "jsonrpc", "otra", KEY);
    let e = read(&s, &other, &orders(), 10).await.unwrap_err();
    assert_eq!((e.stage, e.code.as_deref(), e.message.as_str()), (Some(Stage::Config), Some("psycopg2.OperationalError"), "Odoo has no database otra"));
    let bad = s.create_datasource(T, &json!({ "name": "ERP", "type": "ODOO", "isActive": true, "target": base, "settings": { "database": "de mo" } }), &me()).unwrap_err();
    assert!(bad.message.contains("\"database\" for Odoo"), "{bad:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn tests_and_lists_models_with_their_fields() {
    let (s, _, base) = store().await;
    let id = connection(&s, &base, "json2", DB, KEY);
    let t = s.test_datasource(T, &id, &me()).await.unwrap();
    assert_eq!((t.success, t.message.as_str()), (true, "Odoo answered for database demo: 9 active users"));
    let draft = json!({ "name": "ERP", "type": "ODOO", "isActive": true, "target": base, "settings": { "database": DB } });
    let t = s.test_draft(T, &draft, &json!({ "kind": "USERNAME_PASSWORD", "username": LOGIN, "password": "odoo-wrong-key-0123456789" })).await.unwrap();
    assert_eq!((t.success, t.stage, t.status), (false, Some(Stage::Auth), Some(401)));

    let schema = s.connection_schema(T, &id, false, &me()).await.unwrap();
    assert_eq!(schema.default_schema.as_deref(), Some(DB));
    let tables: Vec<(&str, Option<&str>)> = schema.schemas[0].tables.iter().map(|t| (t.name.as_str(), t.description.as_deref())).collect();
    assert_eq!(tables, [("sale.order", Some("Sales Order")), ("res.users", Some("User"))], "common models first; a model without fields_get is left out");
    let partner = schema.schemas[0].tables[0].columns.iter().find(|c| c.name == "partner_id").unwrap();
    assert_eq!((partner.ty.as_str(), partner.description.as_deref()), ("many2one", Some("Customer → res.partner")));

    let rpc = connection(&s, &base, "jsonrpc", DB, KEY);
    let schema = s.connection_schema(T, &rpc, false, &me()).await.unwrap();
    let tables: Vec<&str> = schema.schemas[0].tables.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(tables, ["sale.order", "res.users"], "without access to ir.model, the common models that exist");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_store_refuses_a_loopback_odoo() {
    let (mut s, log, base) = store().await;
    s.restrict(Arc::new(crate::net::is_public)).unwrap();
    let id = connection(&s, &base, "json2", DB, KEY);
    let e = read(&s, &id, &orders(), 10).await.unwrap_err();
    assert_eq!(e.stage, Some(Stage::Dns), "{e:?}");
    assert!(log.lock().unwrap().is_empty());
}
