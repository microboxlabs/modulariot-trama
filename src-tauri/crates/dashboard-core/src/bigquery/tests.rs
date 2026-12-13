//! Against a fake BigQuery API and token service on loopback.

use super::TOKEN_URL;
use crate::audit::Actor;
use crate::error::{ErrorKind, Stage};
use crate::run::RunLimits;
use crate::store::Store;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const T: &str = "local";
const BEARER: &str = "bearer-0123456789-BEARERSECRET";
const ISSUED: &str = "issued-0123456789-ISSUEDSECRET";
const EMAIL: &str = "reader@acme-project.example.com";

struct Key {
    pem: String,
    public: DecodingKey,
}

fn key() -> &'static Key {
    static KEY: OnceLock<Key> = OnceLock::new();
    KEY.get_or_init(|| {
        use rsa::pkcs1::EncodeRsaPublicKey;
        use rsa::pkcs8::{EncodePrivateKey, LineEnding};
        let private = rsa::PrivateKey::new(&mut getrandom04::SysRng, 2048).expect("RSA key generation");
        let pem = private.to_pkcs8_pem(LineEnding::LF).expect("PKCS#8").to_string();
        let der = private.to_public_key().to_pkcs1_der().expect("PKCS#1");
        Key { pem, public: DecodingKey::from_rsa_der(der.as_bytes()) }
    })
}

#[derive(Clone, Debug)]
struct Req {
    method: String,
    path: String,
    query: String,
    headers: String,
    body: String,
}

impl Req {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }

    fn sql(&self) -> String {
        let j = self.json();
        j.pointer("/query").or_else(|| j.pointer("/configuration/query/query")).and_then(Value::as_str).unwrap_or_default().to_string()
    }
}

type Log = Arc<Mutex<Vec<Req>>>;

fn reply(status: u16, body: &Value) -> String {
    let text = body.to_string();
    format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len())
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> Option<Req> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = stream.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let length: usize = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0))).unwrap_or(0);
    while buf.len() < head_end + length {
        let n = stream.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
        buf.extend_from_slice(&chunk[..n]);
    }
    let mut first = head.split_whitespace();
    let method = first.next()?.to_string();
    let target = first.next()?.to_string();
    let (path, query) = target.split_once('?').map_or((target.clone(), String::new()), |(p, q)| (p.to_string(), q.to_string()));
    let body = String::from_utf8_lossy(&buf[head_end..head_end + length]).to_string();
    Some(Req { method, path, query, headers: head.to_ascii_lowercase(), body })
}

fn schema(fields: Value) -> Value {
    json!({ "fields": fields })
}

fn done(fields: Value, rows: Vec<Value>) -> Value {
    json!({ "jobComplete": true, "jobReference": { "projectId": "acme-project", "jobId": "job_1", "location": "US" }, "schema": schema(fields), "totalRows": rows.len().to_string(), "rows": rows })
}

fn row(values: Vec<Value>) -> Value {
    json!({ "f": values.into_iter().map(|v| json!({ "v": v })).collect::<Vec<_>>() })
}

fn error(status: u16, reason: &str, message: &str) -> (u16, Value) {
    (status, json!({ "error": { "code": status, "message": message, "errors": [{ "reason": reason, "message": message }] } }))
}

fn token_answer(req: &Req) -> (u16, Value) {
    let form: Vec<(String, String)> = url::form_urlencoded::parse(req.body.as_bytes()).into_owned().collect();
    let get = |k: &str| form.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()).unwrap_or_default();
    if get("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
        return (400, json!({ "error": "unsupported_grant_type" }));
    }
    let mut v = Validation::new(Algorithm::RS256);
    v.set_audience(&[TOKEN_URL]);
    v.set_issuer(&[EMAIL]);
    match jsonwebtoken::decode::<Value>(&get("assertion"), &key().public, &v) {
        Ok(t) if t.claims["scope"] == "https://www.googleapis.com/auth/bigquery" => (200, json!({ "access_token": ISSUED, "token_type": "Bearer", "expires_in": 3600 })),
        _ => (400, json!({ "error": "invalid_grant", "error_description": format!("Invalid JWT Signature: {}", get("assertion")) })),
    }
}

fn statement_type(sql: &str) -> Option<&'static str> {
    let upper = sql.trim().to_ascii_uppercase();
    if upper.contains(';') {
        Some("SCRIPT")
    } else if upper.starts_with("DELETE") {
        Some("DELETE")
    } else if upper.starts_with("CREATE") {
        Some("CREATE_TABLE")
    } else if upper.contains("BAD") {
        None
    } else {
        Some("SELECT")
    }
}

fn dry_run(req: &Req) -> (u16, Value) {
    match statement_type(&req.sql()) {
        Some(kind) => (200, json!({ "statistics": { "totalBytesProcessed": "10", "query": { "statementType": kind } } })),
        None => error(400, "invalidQuery", "Syntax error: Unexpected identifier \"bad\" at [2:8]"),
    }
}

fn value_fields() -> Value {
    json!([
        { "name": "n", "type": "INTEGER" },
        { "name": "big", "type": "INTEGER" },
        { "name": "f", "type": "FLOAT" },
        { "name": "b", "type": "BOOLEAN" },
        { "name": "d", "type": "NUMERIC" },
        { "name": "day", "type": "DATE" },
        { "name": "at", "type": "TIMESTAMP" },
        { "name": "s", "type": "STRING" },
        { "name": "missing", "type": "STRING" },
        { "name": "tags", "type": "STRING", "mode": "REPEATED" },
        { "name": "unit", "type": "RECORD", "fields": [{ "name": "id", "type": "STRING" }, { "name": "speed", "type": "FLOAT" }, { "name": "pos", "type": "RECORD", "fields": [{ "name": "lat", "type": "FLOAT" }] }] },
        { "name": "stops", "type": "RECORD", "mode": "REPEATED", "fields": [{ "name": "n", "type": "INTEGER" }] }
    ])
}

fn values_row() -> Value {
    row(vec![
        json!("42"),
        json!("9007199254740993"),
        json!("1.5"),
        json!("true"),
        json!("12.300000000"),
        json!("2026-01-02"),
        json!("1767323045123456"),
        json!("hola"),
        Value::Null,
        json!([{ "v": "a" }, { "v": "b" }]),
        json!({ "f": [{ "v": "U-1" }, { "v": "61.5" }, { "v": { "f": [{ "v": "-33.4" }] } }] }),
        json!([{ "v": { "f": [{ "v": "1" }] } }]),
    ])
}

fn query_answer(req: &Req) -> (u16, Value) {
    let sql = req.sql();
    let one = json!([{ "name": "v", "type": "INTEGER" }]);
    let job = |id: &str| json!({ "jobComplete": false, "jobReference": { "projectId": "acme-project", "jobId": id, "location": "US" } });
    match sql.as_str() {
        s if s.contains("INFORMATION_SCHEMA") => (200, catalog(s)),
        "SELECT values" => (200, done(value_fields(), vec![values_row()])),
        "SELECT polled" | "SELECT slow" => (200, job(&sql[7..])),
        "SELECT paged" => (200, json!({ "jobComplete": true, "jobReference": { "jobId": "paged", "location": "US" }, "schema": schema(one), "totalRows": "3", "pageToken": "p2", "rows": [row(vec![json!("1")]), row(vec![json!("2")])] })),
        "SELECT many" => (200, json!({ "jobComplete": true, "schema": schema(one), "totalRows": "5001", "rows": [] })),
        "SELECT huge" => error(400, "bytesBilledLimitExceeded", "Query exceeded limit for bytes billed: 1000000000. 4000000000 or higher required."),
        "SELECT quota" => error(403, "quotaExceeded", "Quota exceeded"),
        "SELECT bytes" => (200, done(json!([{ "name": "raw", "type": "BYTES" }]), vec![row(vec![json!("AAE=")])])),
        _ => (200, done(one, vec![row(vec![json!("1")])])),
    }
}

fn catalog(sql: &str) -> Value {
    let fields = json!([{ "name": "table_name", "type": "STRING" }, { "name": "f0_", "type": "STRING" }, { "name": "column_name", "type": "STRING" }, { "name": "data_type", "type": "STRING" }]);
    let rows = if sql.contains("`acme-project.sales`") {
        vec![row(vec![json!("orders"), json!("table"), json!("id"), json!("INT64")]), row(vec![json!("orders"), json!("table"), json!("total"), json!("NUMERIC")]), row(vec![json!("recent"), json!("view"), json!("id"), json!("INT64")])]
    } else if sql.contains("`acme-project.ops`") {
        vec![row(vec![json!("trips"), json!("table"), json!("unit"), json!("STRING")])]
    } else {
        vec![]
    };
    done(fields, rows)
}

fn results(req: &Req) -> (u16, Value) {
    let one = json!([{ "name": "v", "type": "INTEGER" }]);
    if req.path.ends_with("/queries/polled") {
        (200, done(one, vec![row(vec![json!("7")])]))
    } else if req.path.ends_with("/queries/paged") {
        (200, json!({ "jobComplete": true, "schema": schema(one), "totalRows": "3", "rows": [row(vec![json!("3")])] }))
    } else {
        (200, json!({ "jobComplete": false, "jobReference": { "jobId": "slow", "location": "US" } }))
    }
}

fn authorized(req: &Req) -> bool {
    [BEARER, ISSUED].iter().any(|t| req.headers.contains(&format!("authorization: bearer {}\r\n", t.to_ascii_lowercase())))
}

fn answer(req: &Req) -> (u16, Value) {
    const P: &str = "/bigquery/v2/projects/acme-project";
    if req.path == "/token" {
        return token_answer(req);
    }
    if !authorized(req) {
        return error(401, "unauthorized", &format!("Request had invalid authentication credentials: {BEARER}x"));
    }
    match (req.method.as_str(), req.path.strip_prefix(P).unwrap_or("?")) {
        ("POST", "/jobs") => dry_run(req),
        ("POST", "/queries") => query_answer(req),
        ("GET", p) if p.starts_with("/queries/") => results(req),
        ("POST", p) if p.ends_with("/cancel") => (200, json!({ "kind": "bigquery#jobCancelResponse" })),
        ("GET", "/datasets") => (200, json!({ "datasets": [{ "datasetReference": { "datasetId": "ops" } }, { "datasetReference": { "datasetId": "sales" } }, { "datasetReference": { "datasetId": "bad`name" } }] })),
        ("GET", "/datasets/sales") => (200, json!({ "id": "acme-project:sales" })),
        _ => error(404, "notFound", "Not found: Dataset acme-project:missing"),
    }
}

async fn fake() -> (String, Log) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let log: Log = Arc::default();
    let seen = log.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let seen = seen.clone();
            tokio::spawn(async move {
                let Some(req) = read_request(&mut stream).await else { return };
                seen.lock().unwrap().push(req.clone());
                if req.path.ends_with("/queries/slow") {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                let (status, body) = answer(&req);
                let _ = stream.write_all(reply(status, &body).as_bytes()).await;
            });
        }
    });
    (base, log)
}

fn me() -> Actor {
    Actor::person()
}

async fn store() -> (Store, Log, String) {
    let (base, log) = fake().await;
    let mut s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    s.set_bigquery_endpoints(&base, &format!("{base}/token"));
    (s, log, base)
}

fn connection(s: &Store, credential: Value, target: &str) -> String {
    s.put_credential(T, "bq", &credential, &me()).unwrap();
    s.create_datasource(T, &json!({ "name": "Ventas", "type": "BIGQUERY", "isActive": true, "target": target, "credentialRef": "bq" }), &me()).unwrap().id
}

fn service_account() -> Value {
    json!({ "kind": "SERVICE_ACCOUNT", "projectId": "acme-project", "clientEmail": EMAIL, "privateKey": key().pem })
}

fn bearer() -> Value {
    json!({ "kind": "BEARER", "token": BEARER })
}

async fn run(s: &Store, id: &str, statement: &str, parameters: Value, values: Value) -> crate::error::Result<crate::run::QueryResult> {
    let q = json!({ "kind": "SQL", "statement": statement, "parameters": parameters });
    s.run_query(T, id, &q, &values, RunLimits::default(), &me()).await
}

fn count(log: &Log, f: impl Fn(&Req) -> bool) -> usize {
    log.lock().unwrap().iter().filter(|r| f(r)).count()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_service_account_token_is_granted_once_and_cached() {
    let (s, log, _) = store().await;
    let id = connection(&s, service_account(), "sales");
    assert_eq!(run(&s, &id, "SELECT 1 AS v", json!([]), json!({})).await.unwrap().rows[0]["v"], 1);
    run(&s, &id, "SELECT 2 AS v", json!([]), json!({})).await.unwrap();
    assert_eq!(count(&log, |r| r.path == "/token"), 1);
    let queries: Vec<Req> = log.lock().unwrap().iter().filter(|r| r.path.ends_with("/queries")).cloned().collect();
    let body = queries[0].json();
    assert_eq!(body["defaultDataset"], json!({ "projectId": "acme-project", "datasetId": "sales" }));
    assert_eq!((body["useLegacySql"].clone(), body["useQueryCache"].clone(), body["maximumBytesBilled"].clone()), (json!(false), json!(true), json!("1000000000")));
    assert_eq!((body["maxResults"].clone(), body["formatOptions"].clone()), (json!(5001), json!({ "useInt64Timestamp": true })));
    s.put_credential(T, "bq", &json!({ "kind": "SERVICE_ACCOUNT", "projectId": "acme-project", "clientEmail": EMAIL }), &me()).unwrap();
    run(&s, &id, "SELECT 1 AS v", json!([]), json!({})).await.unwrap();
    assert_eq!(count(&log, |r| r.path == "/token"), 2, "a changed credential gets a new token");
}

#[tokio::test(flavor = "multi_thread")]
async fn polls_an_incomplete_job_and_reads_every_page() {
    let (s, log, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    assert_eq!(run(&s, &id, "SELECT polled", json!([]), json!({})).await.unwrap().rows[0]["v"], 7);
    let polled = log.lock().unwrap().iter().find(|r| r.path.ends_with("/queries/polled")).cloned().unwrap();
    assert!(polled.query.contains("location=US") && polled.query.contains("formatOptions.useInt64Timestamp=true"), "{}", polled.query);
    let paged = run(&s, &id, "SELECT paged", json!([]), json!({})).await.unwrap();
    assert_eq!(paged.rows.iter().map(|r| r["v"].clone()).collect::<Vec<_>>(), [json!(1), json!(2), json!(3)]);
    assert!(log.lock().unwrap().iter().any(|r| r.query.contains("pageToken=p2")));
    let many = run(&s, &id, "SELECT many", json!([]), json!({})).await.unwrap_err();
    assert_eq!((many.kind, many.stage), (ErrorKind::Limit, Some(Stage::Limit)));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancels_the_job_at_the_time_limit() {
    let (s, log, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    let q = json!({ "kind": "SQL", "statement": "SELECT slow" });
    let limits = RunLimits { timeout: Duration::from_secs(1), ..Default::default() };
    let e = s.run_query(T, &id, &q, &json!({}), limits, &me()).await.unwrap_err();
    assert_eq!((e.kind, e.stage), (ErrorKind::Limit, Some(Stage::Timeout)), "{e:?}");
    let cancel = log.lock().unwrap().iter().find(|r| r.path.ends_with("/jobs/slow/cancel")).cloned().expect("cancelled");
    assert_eq!((cancel.method.as_str(), cancel.query.as_str()), ("POST", "location=US"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dry_run_admits_only_one_select_and_its_verdict_is_kept() {
    let (s, log, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    for (statement, kind) in [("DELETE FROM orders WHERE true", "DELETE"), ("CREATE TABLE t (a INT64)", "CREATE_TABLE"), ("SELECT 1; SELECT 2", "SCRIPT")] {
        let e = run(&s, &id, statement, json!([]), json!({})).await.unwrap_err();
        assert_eq!((e.kind, e.stage, e.code.as_deref()), (ErrorKind::Upstream, Some(Stage::Query), Some(kind)), "{statement}");
    }
    assert_eq!(count(&log, |r| r.path.ends_with("/queries")), 0, "nothing refused ran");
    for _ in 0..3 {
        run(&s, &id, "SELECT 1 AS v", json!([]), json!({})).await.unwrap();
    }
    assert_eq!(count(&log, |r| r.path.ends_with("/jobs") && r.sql() == "SELECT 1 AS v"), 1);
    let dry = log.lock().unwrap().iter().find(|r| r.path.ends_with("/jobs")).cloned().unwrap().json();
    assert_eq!(dry["configuration"]["dryRun"], true);
    let syntax = run(&s, &id, "SELECT 1,\n  bad bad", json!([]), json!({})).await.unwrap_err();
    assert_eq!((syntax.stage, syntax.status, syntax.code.as_deref()), (Some(Stage::Query), Some(400), Some("invalidQuery")));
    assert!(syntax.detail.as_deref().unwrap().contains("[2:8]"));
    assert_eq!(syntax.position, Some(18));
}

#[tokio::test(flavor = "multi_thread")]
async fn maps_the_bytes_cap_quota_and_auth_errors() {
    let (s, _, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    let cap = run(&s, &id, "SELECT huge", json!([]), json!({})).await.unwrap_err();
    assert_eq!((cap.kind, cap.stage, cap.code.as_deref()), (ErrorKind::Limit, Some(Stage::Limit), Some("bytesBilledLimitExceeded")));
    assert!(cap.message.contains("cap of 1 GB"), "{}", cap.message);
    assert_eq!(run(&s, &id, "SELECT quota", json!([]), json!({})).await.unwrap_err().kind, ErrorKind::Busy);
    let bytes = run(&s, &id, "SELECT bytes", json!([]), json!({})).await.unwrap_err();
    assert!(bytes.message.contains("TO_BASE64(raw)"), "{}", bytes.message);
    s.put_credential(T, "bq", &json!({ "kind": "BEARER", "token": format!("{BEARER}x") }), &me()).unwrap();
    let auth = run(&s, &id, "SELECT 1 AS v", json!([]), json!({})).await.unwrap_err();
    assert_eq!((auth.stage, auth.status), (Some(Stage::Auth), Some(401)));
    assert!(!auth.detail.unwrap().contains(BEARER), "the token is redacted");
}

#[tokio::test(flavor = "multi_thread")]
async fn binds_named_parameters_by_type_and_null() {
    let (s, log, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    let declared = json!([
        { "name": "mandante", "type": "string" },
        { "name": "activo", "type": "boolean" },
        { "name": "n", "type": "number" },
        { "name": "x", "type": "number" },
        { "name": "whole", "type": "number" },
        { "name": "falta", "type": "string" },
        { "name": "nada", "type": "number" }
    ]);
    run(&s, &id, "SELECT @mandante AS v", declared, json!({ "mandante": "acme", "activo": true, "n": 7, "x": 2.5, "whole": 3.0 })).await.unwrap();
    let body = log.lock().unwrap().iter().find(|r| r.path.ends_with("/queries")).cloned().unwrap().json();
    assert_eq!(body["parameterMode"], "NAMED");
    let p = |t: &str, v: Value| json!({ "parameterType": { "type": t }, "parameterValue": { "value": v } });
    let got: Vec<Value> = body["queryParameters"].as_array().unwrap().iter().map(|q| json!({ "parameterType": q["parameterType"], "parameterValue": q["parameterValue"] })).collect();
    assert_eq!(got, [p("STRING", json!("acme")), p("BOOL", json!("true")), p("INT64", json!("7")), p("FLOAT64", json!("2.5")), p("INT64", json!("3")), p("STRING", Value::Null), p("INT64", Value::Null)]);
    assert_eq!(body["queryParameters"][0]["name"], "mandante");
}

#[tokio::test(flavor = "multi_thread")]
async fn converts_values_by_their_schema_type() {
    let (s, _, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    let r = run(&s, &id, "SELECT values", json!([]), json!({})).await.unwrap();
    assert_eq!(
        Value::Object(r.rows[0].clone()),
        json!({
            "n": 42, "big": "9007199254740993", "f": 1.5, "b": true, "d": "12.300000000", "day": "2026-01-02",
            "at": "2026-01-02T03:04:05.123456Z", "s": "hola", "missing": null, "tags": ["a", "b"],
            "unit.id": "U-1", "unit.speed": 61.5, "unit.pos": "{\"lat\":-33.4}", "stops": "[{\"n\":1}]"
        })
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_schema_spans_the_project_datasets() {
    let (s, log, _) = store().await;
    let id = connection(&s, service_account(), "sales");
    let schema = s.connection_schema(T, &id, false, &me()).await.unwrap();
    assert_eq!(schema.default_schema.as_deref(), Some("sales"));
    let names: Vec<(&str, Vec<&str>)> = schema.schemas.iter().map(|n| (n.name.as_str(), n.tables.iter().map(|t| t.name.as_str()).collect())).collect();
    assert_eq!(names, [("sales", vec!["orders", "recent"]), ("ops", vec!["trips"])]);
    assert_eq!(schema.schemas[0].tables[1].kind, "view");
    assert_eq!(schema.schemas[0].tables[0].columns[1].ty, "NUMERIC");
    assert!(!schema.truncated);
    assert!(log.lock().unwrap().iter().all(|r| !r.body.contains("bad`name")), "a dataset id that is not one is never put in SQL");
    let mut few = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let (base, _) = fake().await;
    few.set_bigquery_endpoints(&base, &format!("{base}/token"));
    few.set_schema_caps(crate::schema::Caps { tables: 1, columns: 2 });
    let id = connection(&few, bearer(), "acme-project.sales");
    assert!(few.connection_schema(T, &id, false, &me()).await.unwrap().truncated);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_test_reports_each_stage() {
    let (s, log, _) = store().await;
    let id = connection(&s, service_account(), "sales");
    let ok = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(ok.testable && ok.success, "{ok:?}");
    assert!(log.lock().unwrap().iter().any(|r| r.path.ends_with("/jobs") && r.sql() == "SELECT 1"));
    let missing = s.create_datasource(T, &json!({ "name": "Otra", "type": "BIGQUERY", "isActive": true, "target": "missing", "credentialRef": "bq" }), &me()).unwrap();
    assert_eq!(s.test_datasource(T, &missing.id, &me()).await.unwrap().stage, Some(Stage::Config));
    let s = &s;
    let draft = |cred: Value| async move {
        let body = json!({ "name": "Ventas", "type": "BIGQUERY", "isActive": true, "target": "acme-project.sales" });
        s.test_draft(T, &body, &cred).await.unwrap()
    };
    let bad_key = draft(json!({ "kind": "SERVICE_ACCOUNT", "projectId": "acme-project", "clientEmail": EMAIL, "privateKey": "not a key" })).await;
    assert_eq!(bad_key.stage, Some(Stage::Credential));
    let other = draft(json!({ "kind": "SERVICE_ACCOUNT", "projectId": "acme-project", "clientEmail": "other@acme-project.example.com", "privateKey": key().pem })).await;
    assert_eq!((other.stage, other.code.as_deref()), (Some(Stage::Auth), Some("invalid_grant")));
    let detail = other.detail.unwrap();
    assert!(detail.contains("•••") && !detail.contains("eyJ"), "the assertion is redacted: {detail}");
    assert!(!format!("{bad_key:?}{detail}").contains("PRIVATE KEY"));
    let refused = draft(json!({ "kind": "BEARER", "token": "wrong-0123456789" })).await;
    assert_eq!((refused.stage, refused.status), (Some(Stage::Auth), Some(401)));
    let no_project = s.test_draft(T, &json!({ "name": "V", "type": "BIGQUERY", "isActive": true, "target": "sales" }), &bearer()).await.unwrap();
    assert_eq!(no_project.stage, Some(Stage::Config));
    let mut closed = Store::open_in_memory(&"k".repeat(44)).unwrap();
    closed.set_bigquery_endpoints("http://127.0.0.1:9", "http://127.0.0.1:9/token");
    let id = connection(&closed, bearer(), "acme-project.sales");
    assert_eq!(closed.test_datasource(T, &id, &me()).await.unwrap().stage, Some(Stage::Tcp));
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_as_four_at_once_and_refreshes_at_most_every_five_minutes() {
    let (s, _, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    assert_eq!((s.concurrency(T, &id), s.min_refresh_seconds(T, &id)), (4, 300));
    let lite = s.create_datasource(T, &json!({ "name": "L", "type": "SQLITE", "isActive": true, "settings": { "path": "/tmp/x.db" } }), &me()).unwrap();
    assert_eq!(s.min_refresh_seconds(T, &lite.id), 0);
}

/// Against the real API. Runs only with `TRAMA_TEST_LIVE_BQ_KEY_FILE` (a service-account JSON key) and `TRAMA_TEST_LIVE_BQ_TARGET` (`project.dataset`).
#[tokio::test(flavor = "multi_thread")]
async fn live_bigquery_answers_what_the_fake_answers() {
    let (Ok(path), Ok(target)) = (std::env::var("TRAMA_TEST_LIVE_BQ_KEY_FILE"), std::env::var("TRAMA_TEST_LIVE_BQ_TARGET")) else { return };
    let file: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("the key file")).expect("a JSON key");
    let credential = json!({ "kind": "SERVICE_ACCOUNT", "projectId": file["project_id"], "clientEmail": file["client_email"], "privateKey": file["private_key"] });
    let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
    let id = connection(&s, credential, &target);

    let test = s.test_datasource(T, &id, &me()).await.unwrap();
    assert!(test.success, "{:?} {:?} {:?}", test.stage, test.code, test.detail);

    let schema = s.connection_schema(T, &id, false, &me()).await.unwrap();
    assert!(schema.schemas.first().is_some_and(|n| !n.tables.is_empty()), "the connection's dataset lists tables");
    eprintln!("datasets: {:?}, truncated: {}", schema.schemas.iter().map(|n| format!("{} ({})", n.name, n.tables.len())).collect::<Vec<_>>(), schema.truncated);

    let declared = json!([{ "name": "n", "type": "number" }, { "name": "s", "type": "string" }, { "name": "b", "type": "boolean" }, { "name": "falta", "type": "string" }]);
    let statement = "SELECT @n AS n, @s AS s, @b AS b, @falta AS falta, 9223372036854775807 AS big, 1.5 AS f, NUMERIC '2.50' AS num, DATE '2026-01-02' AS day, TIMESTAMP '2026-01-02 03:04:05.123456+00' AS moment, [1, 2] AS tags, STRUCT(1 AS id, 'x' AS name) AS unit";
    let rows = run(&s, &id, statement, declared, json!({ "n": 7, "s": "hola", "b": true })).await.unwrap().rows;
    eprintln!("row: {}", Value::Object(rows[0].clone()));
    assert_eq!(
        Value::Object(rows[0].clone()),
        json!({ "n": 7, "s": "hola", "b": true, "falta": null, "big": "9223372036854775807", "f": 1.5, "num": "2.5", "day": "2026-01-02", "moment": "2026-01-02T03:04:05.123456Z", "tags": [1, 2], "unit.id": 1, "unit.name": "x" })
    );

    let table = schema.schemas[0].tables.iter().find(|t| t.kind == "table").map(|t| t.name.clone()).expect("a table to name");
    for statement in [format!("DELETE FROM `{table}` WHERE FALSE"), "CREATE TEMP TABLE t AS SELECT 1 AS x".to_string(), "SELECT 1; SELECT 2".to_string()] {
        let e = run(&s, &id, &statement, json!([]), json!({})).await.unwrap_err();
        eprintln!("refused {:?}: {:?} {:?} {:?}", statement.split(' ').next(), e.stage, e.code, e.detail);
        assert!(matches!(e.stage, Some(Stage::Query | Stage::Auth)), "{e:?}");
    }

    let e = run(&s, &id, "SELECT *\n  FROM no_such_table_here", json!([]), json!({})).await.unwrap_err();
    eprintln!("unknown table: {:?} {:?} {:?} at {:?}", e.stage, e.code, e.detail, e.position);
    assert_eq!(e.stage, Some(Stage::Query));
}

fn ndjson(path: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(path).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn exports_every_page_typed_and_stops_at_the_row_limit() {
    use crate::export::{ColumnKind as K, ExportLimits};
    let (s, log, _) = store().await;
    let id = connection(&s, bearer(), "acme-project.sales");
    let dir = std::env::temp_dir().join(format!("trama-bq-export-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("out.ndjson");
    let export = |statement: &str, max_rows: u64| {
        let q = json!({ "kind": "SQL", "statement": statement });
        let (target, s, id) = (target.clone(), &s, &id);
        async move { s.export_query(T, id, &q, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await }
    };

    let typed = export("SELECT values", 100).await.unwrap();
    let kinds: Vec<(&str, K)> = typed.columns.iter().map(|(n, k)| (n.as_str(), *k)).collect();
    assert_eq!(
        kinds,
        [("n", K::Integer), ("big", K::Integer), ("f", K::Number), ("b", K::Boolean), ("d", K::Number), ("day", K::Date), ("at", K::Datetime), ("s", K::Text), ("missing", K::Text), ("tags", K::Text), ("unit.id", K::Text), ("unit.speed", K::Number), ("unit.pos", K::Text), ("stops", K::Text)]
    );
    assert_eq!((typed.rows, typed.cut), (1, false));
    assert_eq!(
        ndjson(&target)[0],
        json!({ "n": 42, "big": 9_007_199_254_740_993_i64, "f": 1.5, "b": true, "d": 12.3, "day": "2026-01-02", "at": "2026-01-02 03:04:05.123456", "s": "hola", "missing": null, "tags": "[\"a\",\"b\"]", "unit.id": "U-1", "unit.speed": 61.5, "unit.pos": "{\"lat\":-33.4}", "stops": "[{\"n\":1}]" })
    );

    let all = export("SELECT paged", 100).await.unwrap();
    assert_eq!((all.rows, all.cut), (3, false));
    assert_eq!(ndjson(&target), [json!({ "v": 1 }), json!({ "v": 2 }), json!({ "v": 3 })]);
    let first = log.lock().unwrap().iter().find(|r| r.sql() == "SELECT paged" && r.path.ends_with("/queries")).unwrap().json();
    assert_eq!(first["maxResults"], json!(10_000));
    let cut = export("SELECT paged", 2).await.unwrap();
    assert_eq!((cut.rows, cut.cut), (2, true));
    assert_eq!(ndjson(&target).len(), 2);
    assert_eq!(count(&log, |r| r.path.ends_with("/cancel")), 0);

    let dropped = tokio::time::timeout(Duration::from_millis(300), export("SELECT slow", 100)).await;
    assert!(dropped.is_err());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(count(&log, |r| r.path.ends_with("/jobs/slow/cancel")), 1, "a dropped export cancels its job");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_token_is_cached_for_the_key_that_got_it() {
    let version = super::key_version(EMAIL, "key-a");
    assert_eq!(version, super::key_version(EMAIL, "key-a"));
    assert_ne!(version, super::key_version(EMAIL, "key-b"));
    assert_ne!(version, super::key_version("other@acme-project.example.com", "key-a"));
    assert_eq!(crate::registry::longest_min_refresh_seconds(), 300);
}
