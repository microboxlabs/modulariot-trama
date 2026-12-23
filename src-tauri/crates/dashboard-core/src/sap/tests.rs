//! Against a fake SAP Gateway on loopback.

use crate::audit::Actor;
use crate::error::{ErrorKind, Stage};
use crate::export::{ColumnKind as K, ExportLimits, Exported};
use crate::fake_http::{self, json, text, Answer, Log, Req};
use crate::run::RunLimits;
use crate::store::Store;
use base64::Engine;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const T: &str = "local";
const ROOT: &str = "/sap/opu/odata/sap/";
const PASSWORD: &str = "secret-0123456789";

const V2_METADATA: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:sap="http://www.sap.com/Protocols/SAPData">
 <edmx:DataServices m:DataServiceVersion="2.0">
  <Schema Namespace="NS" xml:lang="en" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
   <EntityType Name="Order">
    <Key><PropertyRef Name="OrderId"/></Key>
    <Property Name="OrderId" Type="Edm.String" Nullable="false" MaxLength="10" sap:label="Pedido"/>
    <Property Name="OrderDate" Type="Edm.DateTime" Precision="0" sap:display-format="Date" sap:label="Fecha"/>
    <Property Name="Changed" Type="Edm.DateTimeOffset" Precision="7"/>
    <Property Name="Amount" Type="Edm.Decimal" Precision="15" Scale="2"/>
    <Property Name="Qty" Type="Edm.Int64"/>
    <Property Name="Weight" Type="Edm.Double"/>
    <Property Name="Blocked" Type="Edm.Boolean"/>
    <Property Name="Time" Type="Edm.Time" Precision="0"/>
    <Property Name="Customer" Type="Edm.String" MaxLength="10"/>
    <NavigationProperty Name="to_Items" Relationship="NS.OrderItems" FromRole="FromRole_Order" ToRole="ToRole_Item"/>
   </EntityType>
   <EntityType Name="Item"><Key><PropertyRef Name="ItemNo"/></Key><Property Name="ItemNo" Type="Edm.String"/></EntityType>
   <Association Name="OrderItems"><End Type="NS.Order" Multiplicity="1" Role="FromRole_Order"/><End Type="NS.Item" Multiplicity="*" Role="ToRole_Item"/></Association>
   <EntityContainer Name="Entities" m:IsDefaultEntityContainer="true">
    <EntitySet Name="Orders" EntityType="NS.Order" sap:label="Pedidos"/>
    <EntitySet Name="Items" EntityType="NS.Item"/>
   </EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>"#;

const V4_METADATA: &str = r#"<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
 <edmx:DataServices>
  <Schema Namespace="com.example.v0001" Alias="SAP__self" xmlns="http://docs.oasis-open.org/odata/ns/edm">
   <EntityType Name="Order"><Key><PropertyRef Name="Id"/></Key>
    <Property Name="Id" Type="Edm.String" Nullable="false"/>
    <Property Name="Day" Type="Edm.Date"/>
    <Property Name="Changed" Type="Edm.DateTimeOffset"/>
    <Property Name="Amount" Type="Edm.Decimal" Scale="2"/>
   </EntityType>
   <EntityContainer Name="Container"><EntitySet Name="Orders" EntityType="SAP__self.Order"/></EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>"#;

const ORDERS: usize = 25;

fn order(i: usize) -> Value {
    let day = 1_735_689_600_000_i64 + (i as i64) * 86_400_000;
    json!({
        "__metadata": { "uri": format!("https://sap.example.com/Orders('{i:010}')"), "type": "NS.Order" },
        "OrderId": format!("{i:010}"),
        "OrderDate": format!("/Date({day})/"),
        "Changed": format!("/Date({}+0000)/", day + 3_723_000),
        "Amount": "123.40",
        "Qty": if i == 1 { "9007199254740993".to_string() } else { i.to_string() },
        "Weight": "1.5E+01",
        "Blocked": i % 2 == 0,
        "Time": "PT12H30M00S",
        "Customer": "0000100042",
        "to_Items": { "__deferred": { "uri": "https://sap.example.com/Orders/to_Items" } }
    })
}

fn v2_error(status: u16, code: &str, message: &str) -> Answer {
    json(status, &json!({ "error": { "code": code, "message": { "lang": "en", "value": message }, "innererror": { "transactionid": "X" } } }))
}

fn xml_error(status: u16, code: &str, message: &str) -> Answer {
    let body = format!(r#"<?xml version="1.0" encoding="utf-8"?><error xmlns="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"><code>{code}</code><message xml:lang="en">{message}</message></error>"#);
    text(status, "application/xml", &body)
}

fn select(row: &Value, req: &Req) -> Value {
    let Some(fields) = req.param("$select") else { return row.clone() };
    let mut out = serde_json::Map::new();
    out.insert("__metadata".into(), row["__metadata"].clone());
    for f in fields.split(',') {
        out.insert(f.to_string(), row[f].clone());
    }
    Value::Object(out)
}

fn number(req: &Req, name: &str) -> Option<usize> {
    req.param(name).map(|v| v.parse().unwrap())
}

fn orders(req: &Req, paged_by_server: bool) -> Answer {
    if req.param("$format").as_deref() != Some("json") {
        return xml_error(400, "/IWBEP/CM_MGW_RT/003", "JSON was not asked for");
    }
    if req.param("$filter").is_some_and(|f| f.contains("bad")) {
        return v2_error(400, "/IWBEP/CM_MGW_RT/022", &format!("Invalid filter expression '{}' near {PASSWORD}", req.param("$filter").unwrap()));
    }
    let skip = number(req, "$skip").unwrap_or(0);
    let top = number(req, "$top").unwrap_or(ORDERS);
    let token = number(req, "$skiptoken").unwrap_or(0);
    let start = skip + token;
    let end = (skip + top).min(ORDERS);
    let size = if paged_by_server { 4 } else { usize::MAX };
    let page_end = end.min(start.saturating_add(size));
    let rows: Vec<Value> = (start..page_end).map(|i| select(&order(i + 1), req)).collect();
    let mut d = json!({ "results": rows });
    if paged_by_server && page_end < end {
        let next = format!("http://sap-internal.example.com:8000{ROOT}ZPAGED_SRV/Orders?$top={top}&$skip={skip}&$skiptoken={}&$format=json", token + (page_end - start));
        d["__next"] = json!(next);
    }
    json(200, &json!({ "d": d }))
}

fn v4_orders(req: &Req) -> Answer {
    let token = number(req, "$skiptoken").unwrap_or(0);
    let total = 7;
    let rows: Vec<Value> = (token..(token + 3).min(total)).map(|i| json!({ "Id": format!("{i}"), "Day": "2025-01-02", "Changed": "2025-01-02T03:04:05Z", "Amount": 12.5, "Amount@odata.type": "#Decimal" })).collect();
    let mut body = json!({ "@odata.context": "$metadata#Orders", "value": rows });
    if token + 3 < total {
        body["@odata.nextLink"] = json!(format!("Orders?$skiptoken={}", token + 3));
    }
    json(200, &body)
}

fn logged_on(req: &Req, tokens: &AtomicUsize) -> bool {
    let basic = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("TRAMA:{PASSWORD}")));
    let auth = req.header("authorization").unwrap_or_default();
    let client = req.param("sap-client").as_deref() == Some("100");
    client && (auth == basic || (auth == "Bearer tok-2" && tokens.load(Ordering::SeqCst) >= 2))
}

fn handler(tokens: Arc<AtomicUsize>) -> fake_http::Handler {
    Arc::new(move |req: &Req| {
        if req.path == "/oauth/token" {
            let n = tokens.fetch_add(1, Ordering::SeqCst) + 1;
            return json(200, &json!({ "access_token": format!("tok-{n}"), "token_type": "Bearer" }));
        }
        let Some(rest) = req.path.strip_prefix(ROOT) else { return text(404, "text/html", "<html>Not found</html>") };
        if !logged_on(req, &tokens) {
            return text(401, "text/html", "<html><body>Logon failed</body></html>");
        }
        match rest {
            "" => text(403, "text/html", "<html><body>Forbidden</body></html>"),
            "ZSALES_SRV/$metadata" | "ZPAGED_SRV/$metadata" => text(200, "application/xml", V2_METADATA),
            "ZV4_SRV/$metadata" => text(200, "application/xml", V4_METADATA),
            "ZBROKEN_SRV/$metadata" => xml_error(500, "/IWBEP/CM_MGW_RT/004", "Internal &amp; unexpected"),
            "ZSALES_SRV/" => json(200, &json!({ "d": { "EntitySets": ["Orders", "Items"] } })),
            "ZSALES_SRV/Orders" => orders(req, false),
            "ZSALES_SRV/Orders('0000000003')" => json(200, &json!({ "d": order(3) })),
            "ZPAGED_SRV/Orders" => orders(req, true),
            "ZV4_SRV/Orders" => v4_orders(req),
            "ZBROKEN_SRV/Orders" => v2_error(500, "/IWBEP/CM_MGW_RT/004", "Dump in the backend"),
            other if other.starts_with("ZGONE_SRV") => text(404, "text/html", "<html>Not found</html>"),
            other => xml_error(403, "/IWFND/MED/170", &format!("No service found for '{other}'")),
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

fn connection(s: &Store, base: &str, settings: Value) -> String {
    s.put_credential(T, "sap", &json!({ "kind": "BASIC", "username": "TRAMA", "password": PASSWORD }), &me()).unwrap();
    let body = json!({ "name": "S/4", "type": "SAP_ODATA", "isActive": true, "target": format!("{base}{ROOT}"), "settings": settings, "credentialRef": "sap" });
    s.create_datasource(T, &body, &me()).unwrap().id
}

/// Exports `statement` to a file of its own: the export and its rows.
async fn read(s: &Store, id: &str, statement: &str, max_rows: u64) -> crate::error::Result<(Exported, Vec<Value>)> {
    static FILES: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("trama-sap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join(format!("{}.ndjson", FILES.fetch_add(1, Ordering::SeqCst)));
    let q = json!({ "kind": "ODATA", "statement": statement, "parameters": [] });
    let exported = s.export_query(T, id, &q, &json!({}), &target, ExportLimits { max_rows, ..Default::default() }, &me()).await;
    let rows = std::fs::read_to_string(&target).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let _ = std::fs::remove_file(&target);
    exported.map(|e| (e, rows))
}

async fn rows(s: &Store, id: &str, statement: &str) -> crate::error::Result<Vec<Value>> {
    Ok(read(s, id, statement, 1000).await?.1)
}

fn requests(log: &Log, path: &str) -> Vec<Req> {
    log.lock().unwrap().iter().filter(|r| r.path.ends_with(path)).cloned().collect()
}

type Window = (Option<String>, Option<String>, Option<String>);

fn windows(log: &Log, path: &str) -> Vec<Window> {
    requests(log, path).iter().map(|r| (r.param("$top"), r.param("$skip"), r.param("$orderby"))).collect()
}

fn window(top: &str, skip: Option<&str>, order: Option<&str>) -> Window {
    (Some(top.to_string()), skip.map(str::to_string), order.map(str::to_string))
}

#[tokio::test(flavor = "multi_thread")]
async fn reads_rows_typed_from_the_metadata() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "services": "ZSALES_SRV" }));
    let r = rows(&s, &id, "ZSALES_SRV/Orders?$top=2").await.unwrap();
    assert_eq!(r.len(), 2);
    assert_eq!(
        r[0],
        json!({ "OrderId": "0000000001", "OrderDate": "2025-01-02", "Changed": "2025-01-02 01:02:03", "Amount": 123.4, "Qty": 9_007_199_254_740_993_i64, "Weight": 15.0, "Blocked": false, "Time": "12:30:00", "Customer": "0000100042" })
    );
    assert_eq!(r[1]["Qty"], json!(2));
    let data = requests(&log, "/Orders");
    assert_eq!(data.len(), 1, "a $top within the page size is one request");
    assert_eq!((data[0].param("$format").as_deref(), data[0].param("sap-client").as_deref(), data[0].param("$top").as_deref()), (Some("json"), Some("100"), Some("2")));
    assert_eq!(data[0].param("$orderby"), None);
    assert_eq!(data[0].header("accept").as_deref(), Some("application/json"));
    rows(&s, &id, "ZSALES_SRV/Orders?$top=1").await.unwrap();
    assert_eq!(requests(&log, "/$metadata").len(), 1, "the metadata is read once per connection version");

    let picked = rows(&s, &id, "/ZSALES_SRV/Orders?$select=Customer,OrderId&$filter=Customer eq '0000100042'&$top=1").await.unwrap();
    assert_eq!(picked[0], json!({ "Customer": "0000100042", "OrderId": "0000000001" }));
    let sent = requests(&log, "/Orders").pop().unwrap();
    assert_eq!(sent.param("$filter").as_deref(), Some("Customer eq '0000100042'"));
    assert!(sent.query.contains("%20eq%20"), "{}", sent.query);

    let one = rows(&s, &id, "ZSALES_SRV/Orders('0000000003')").await.unwrap();
    assert_eq!((one.len(), one[0]["OrderId"].clone()), (1, json!("0000000003")));
    assert_eq!(requests(&log, "/Orders('0000000003')")[0].param("$top"), None, "one entity is not paged");
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_with_top_and_skip_in_key_order() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "pageSize": 10 }));
    let all = rows(&s, &id, "ZSALES_SRV/Orders?$select=OrderId").await.unwrap();
    assert_eq!(all.len(), ORDERS);
    assert_eq!(all[24]["OrderId"], json!("0000000025"));
    let key = Some("OrderId");
    assert_eq!(windows(&log, "/Orders"), [window("10", None, key), window("10", Some("10"), key), window("10", Some("20"), key)]);

    log.lock().unwrap().clear();
    let some = rows(&s, &id, "ZSALES_SRV/Orders?$top=15&$skip=2&$orderby=Customer desc").await.unwrap();
    assert_eq!((some.len(), some[0]["OrderId"].clone()), (15, json!("0000000003")));
    let desc = Some("Customer desc");
    assert_eq!(windows(&log, "/Orders"), [window("10", Some("2"), desc), window("5", Some("12"), desc)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn follows_next_links_of_v2_and_v4() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "pageSize": 10 }));
    let paged = rows(&s, &id, "ZPAGED_SRV/Orders?$select=OrderId").await.unwrap();
    let ids: Vec<Value> = paged.iter().map(|r| r["OrderId"].clone()).collect();
    assert_eq!(ids, (1..=ORDERS).map(|i| json!(format!("{i:010}"))).collect::<Vec<_>>());
    let sent = requests(&log, "ZPAGED_SRV/Orders");
    assert!(sent.iter().any(|r| r.param("$skiptoken").is_some() && r.param("sap-client").as_deref() == Some("100")), "next links are read from the connection's host with the client");

    let v4 = rows(&s, &id, "ZV4_SRV/Orders").await.unwrap();
    assert_eq!(v4.len(), 7);
    assert_eq!(v4[0], json!({ "Id": "0", "Day": "2025-01-02", "Changed": "2025-01-02 03:04:05", "Amount": 12.5 }));
    assert_eq!(requests(&log, "ZV4_SRV/Orders").len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn exports_have_column_types_and_stop_at_the_row_limit() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "pageSize": 10 }));
    let (all, _) = read(&s, &id, "ZSALES_SRV/Orders", 100).await.unwrap();
    let kinds: Vec<(&str, K)> = all.columns.iter().map(|(n, k)| (n.as_str(), *k)).collect();
    assert_eq!(kinds, [("OrderId", K::Text), ("OrderDate", K::Date), ("Changed", K::Datetime), ("Amount", K::Number), ("Qty", K::Integer), ("Weight", K::Number), ("Blocked", K::Boolean), ("Time", K::Text), ("Customer", K::Text)]);
    assert_eq!((all.rows, all.cut), (25, false));
    let (cut, written) = read(&s, &id, "ZSALES_SRV/Orders?$select=OrderId", 7).await.unwrap();
    assert_eq!((cut.rows, cut.cut, written.len()), (7, true, 7));
    let (exact, _) = read(&s, &id, "ZSALES_SRV/Orders?$select=OrderId", 25).await.unwrap();
    assert_eq!((exact.rows, exact.cut), (25, false));
    let (none, _) = read(&s, &id, "ZSALES_SRV/Orders?$top=0", 100).await.unwrap();
    assert_eq!((none.rows, none.columns.len()), (0, 9), "an empty answer still has its columns");
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_keep_the_sap_message_in_detail() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100" }));
    let bad = rows(&s, &id, "ZSALES_SRV/Orders?$filter=bad eq 1").await.unwrap_err();
    assert_eq!((bad.kind, bad.stage, bad.status, bad.code.as_deref()), (ErrorKind::Upstream, Some(Stage::Query), Some(400), Some("/IWBEP/CM_MGW_RT/022")));
    let detail = bad.detail.unwrap();
    assert!(detail.starts_with("Invalid filter expression") && !detail.contains(PASSWORD), "{detail}");
    let broken = rows(&s, &id, "ZBROKEN_SRV/Orders").await.unwrap_err();
    assert_eq!((broken.stage, broken.status, broken.detail.as_deref()), (Some(Stage::Http), Some(500), Some("Internal & unexpected")));
    let missing = rows(&s, &id, "ZNONE_SRV/Orders").await.unwrap_err();
    assert_eq!((missing.kind, missing.stage, missing.status, missing.code.as_deref()), (ErrorKind::Upstream, Some(Stage::Query), Some(403), Some("/IWFND/MED/170")));
    assert_eq!(missing.message, "El servicio ZNONE_SRV no está activo en SAP. Pide a TI que lo active (transacción /IWFND/MAINT_SERVICE).");
    let no_set = rows(&s, &id, "ZSALES_SRV/Invoices").await.unwrap_err();
    assert_eq!(no_set.stage, Some(Stage::Query));
    assert_eq!(no_set.detail.as_deref(), Some("Entity sets: Orders, Items"));

    s.put_credential(T, "sap", &json!({ "kind": "BASIC", "username": "TRAMA", "password": "wrong-0123456789" }), &me()).unwrap();
    let denied = rows(&s, &id, "ZSALES_SRV/Orders").await.unwrap_err();
    assert_eq!((denied.stage, denied.status), (Some(Stage::Auth), Some(401)));
}

#[tokio::test(flavor = "multi_thread")]
async fn statements_are_checked_before_any_request() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100" }));
    for (statement, says) in [
        ("ZSALES_SRV/Orders?$format=xml", "$format"),
        ("ZSALES_SRV/Orders?sap-client=200", "client"),
        ("ZSALES_SRV/Orders?$top=ten", "$top"),
        ("ZSALES_SRV/Orders?$top=1&$top=2", "twice"),
        ("Orders", "no service"),
        ("ZSALES_SRV/$metadata", "OData resource"),
        ("ZSALES_SRV/../Orders", "OData resource"),
    ] {
        let e = rows(&s, &id, statement).await.unwrap_err();
        assert_eq!((e.kind, e.stage), (ErrorKind::Invalid, Some(Stage::Query)), "{statement}: {e:?}");
        assert!(e.message.contains(says), "{statement}: {}", e.message);
    }
    let declared = json!({ "kind": "ODATA", "statement": "ZSALES_SRV/Orders", "parameters": [{ "name": "x", "type": "string" }] });
    let target = std::env::temp_dir().join(format!("trama-sap-declared-{}.ndjson", std::process::id()));
    let e = s.export_query(T, &id, &declared, &json!({ "x": "1" }), &target, ExportLimits::default(), &me()).await.unwrap_err();
    assert_eq!(e.kind, ErrorKind::Invalid);
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn board_queries_and_saved_operations_are_refused() {
    let (s, log, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "services": "ZSALES_SRV" }));
    let query = json!({ "kind": "ODATA", "statement": "ZSALES_SRV/Orders?$top=1", "parameters": [] });
    let e = s.run_query(T, &id, &query, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!((e.kind, e.code.as_deref()), (ErrorKind::Unsupported, Some(super::PREPARATION_ONLY)));
    assert!(e.message.starts_with("SAP se lee solo con las consultas fijas"), "{}", e.message);
    let saved = s.put_operation(T, &id, "pedidos", &json!({ "name": "Pedidos", "kind": "ODATA", "statement": "ZSALES_SRV/Orders" })).unwrap_err();
    assert_eq!(saved.code.as_deref(), Some(super::PREPARATION_ONLY));
    let stored = s.run_operation(T, &id, "pedidos", &json!({}), RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(stored.code.as_deref(), Some(super::PREPARATION_ONLY));
    assert!(log.lock().unwrap().is_empty());
    assert!(s.test_datasource(T, &id, &me()).await.unwrap().success, "tests stay allowed");
    assert!(s.connection_schema(T, &id, false, &me()).await.is_ok(), "the metadata schema stays allowed");
    assert_eq!(rows(&s, &id, "ZSALES_SRV/Orders?$top=1").await.unwrap().len(), 1, "a preparation export stays allowed");
}
#[tokio::test(flavor = "multi_thread")]
async fn tests_the_first_listed_service_or_the_root() {
    let (s, log, base, _) = store().await;
    let listed = connection(&s, &base, json!({ "sapClient": "100", "services": "ZSALES_SRV, ZV4_SRV" }));
    let t = s.test_datasource(T, &listed, &me()).await.unwrap();
    assert!(t.success, "{t:?}");
    let doc = requests(&log, "ZSALES_SRV/").pop().unwrap();
    assert_eq!(doc.param("$format").as_deref(), Some("json"));
    let bare = connection(&s, &base, json!({ "sapClient": "100" }));
    assert!(s.test_datasource(T, &bare, &me()).await.unwrap().success, "the root answering 403 still took the logon");
    let inactive = connection(&s, &base, json!({ "sapClient": "100", "services": "ZNONE_SRV" }));
    let t = s.test_datasource(T, &inactive, &me()).await.unwrap();
    assert_eq!((t.success, t.stage, t.status), (false, Some(Stage::Config), Some(403)));
    assert!(t.message.starts_with("El servicio ZNONE_SRV no está activo en SAP"), "{t:?}");
    let gone = connection(&s, &base, json!({ "sapClient": "100", "services": "ZGONE_SRV" }));
    let t = s.test_datasource(T, &gone, &me()).await.unwrap();
    assert_eq!((t.success, t.stage, t.status), (false, Some(Stage::Config), Some(404)));
    let other_client = connection(&s, &base, json!({ "sapClient": "200", "services": "ZSALES_SRV" }));
    let t = s.test_datasource(T, &other_client, &me()).await.unwrap();
    assert_eq!((t.success, t.stage), (false, Some(Stage::Auth)));
    let draft = json!({ "name": "S/4", "type": "SAP_ODATA", "isActive": true, "target": format!("{base}{ROOT}"), "settings": { "sapClient": "100", "services": "ZSALES_SRV" } });
    let cred = json!({ "kind": "BASIC", "username": "TRAMA", "password": "nope-0123456789" });
    let t = s.test_draft(T, &draft, &cred).await.unwrap();
    assert_eq!((t.success, t.stage), (false, Some(Stage::Auth)));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_schema_lists_the_entity_sets_of_listed_services() {
    let (s, _, base, _) = store().await;
    let id = connection(&s, &base, json!({ "sapClient": "100", "services": "ZSALES_SRV,ZV4_SRV" }));
    let schema = s.connection_schema(T, &id, false, &me()).await.unwrap();
    assert_eq!(schema.default_schema.as_deref(), Some("ZSALES_SRV"));
    let names: Vec<(&str, Vec<&str>)> = schema.schemas.iter().map(|n| (n.name.as_str(), n.tables.iter().map(|t| t.name.as_str()).collect())).collect();
    assert_eq!(names, [("ZSALES_SRV", vec!["Orders", "Items"]), ("ZV4_SRV", vec!["Orders"])]);
    let orders = &schema.schemas[0].tables[0];
    assert_eq!((orders.kind.as_str(), orders.description.as_deref()), ("table", Some("Pedidos")));
    assert_eq!((orders.columns[1].name.as_str(), orders.columns[1].ty.as_str(), orders.columns[1].description.as_deref()), ("OrderDate", "Edm.DateTime", Some("Fecha")));
    let bare = connection(&s, &base, json!({ "sapClient": "100" }));
    assert_eq!(s.connection_schema(T, &bare, false, &me()).await.unwrap_err().kind, ErrorKind::Unsupported);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_oauth_token_refused_with_401_is_renewed_once() {
    let (s, log, base, tokens) = store().await;
    let cred = json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": format!("{base}/oauth/token"), "clientId": "trama", "clientSecret": "client-secret-0123456789" });
    s.put_credential(T, "oauth", &cred, &me()).unwrap();
    let body = json!({ "name": "S/4", "type": "SAP_ODATA", "isActive": true, "target": format!("{base}{ROOT}"), "settings": { "sapClient": "100" }, "credentialRef": "oauth" });
    let id = s.create_datasource(T, &body, &me()).unwrap().id;
    let r = rows(&s, &id, "ZSALES_SRV/Orders?$top=3").await.unwrap();
    assert_eq!(r.len(), 3);
    assert_eq!(tokens.load(Ordering::SeqCst), 2, "the refused token was replaced once");
    assert_eq!(requests(&log, "/$metadata").len(), 2);
    rows(&s, &id, "ZSALES_SRV/Orders?$top=1").await.unwrap();
    assert_eq!(tokens.load(Ordering::SeqCst), 2, "the new token is cached");
    let grant = requests(&log, "/oauth/token").pop().unwrap();
    assert_eq!(grant.method, "POST");
    assert!(grant.body.contains("grant_type=client_credentials"), "{}", grant.body);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restricted_store_refuses_a_loopback_sap() {
    let (mut s, log, base, _) = store().await;
    s.restrict(Arc::new(crate::net::is_public)).unwrap();
    let id = connection(&s, &base, json!({ "sapClient": "100" }));
    let e = rows(&s, &id, "ZSALES_SRV/Orders").await.unwrap_err();
    assert_eq!(e.stage, Some(Stage::Dns), "{e:?}");
    assert!(log.lock().unwrap().is_empty());
}
