//! Odoo external API: `search_read` pages over JSON-2 (Odoo 19 and later) or JSON-RPC (Odoo 14 to
//! 18), typed from `fields_get`. A many2one field gives an id column and a `.name` column.

#[cfg(test)]
mod tests;

use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::ColumnKind;
use crate::rest::{self, Cache, Reply, Session, Sink};
use crate::schema::{self, Caps, Schema};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// Rows asked for in one `search_read`.
const PAGE_ROWS: u64 = 2000;
const MAX_SMALL: usize = 4 * 1024 * 1024;
const MAX_FIELDS: usize = 16 * 1024 * 1024;
/// Listed first in the schema, in this order; also the models tried when `ir.model` cannot be read.
const COMMON: &[&str] = &[
    "sale.order", "sale.order.line", "account.move", "account.move.line", "account.payment", "account.payment.term", "res.partner", "res.partner.industry", "product.product", "product.template",
    "product.category", "stock.quant", "stock.move", "stock.picking", "stock.location", "stock.warehouse", "purchase.order", "purchase.order.line", "crm.lead", "res.users", "res.company", "res.currency",
    "res.country", "res.country.state", "uom.uom", "hr.employee", "project.project", "project.task",
];
const EXAMPLE: &str = r#"{"model": "sale.order", "fields": ["name", "partner_id", "amount_total"], "domain": [["state", "=", "sale"]]}"#;
/// Exceptions Odoo raises for a wrong model, field, domain, order or argument.
const QUERY_FAULTS: &[&str] = &[
    "odoo.exceptions.UserError",
    "odoo.exceptions.ValidationError",
    "odoo.exceptions.MissingError",
    "builtins.ValueError",
    "builtins.TypeError",
    "builtins.KeyError",
    "builtins.AttributeError",
    "werkzeug.exceptions.NotFound",
    "werkzeug.exceptions.BadRequest",
    "werkzeug.exceptions.UnprocessableEntity",
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Api {
    /// `POST /json/2/<model>/<method>` with a bearer API key: Odoo 19 and later.
    Json2,
    /// `POST /jsonrpc` with `execute_kw`: Odoo 14 to 18.
    JsonRpc,
}

impl Api {
    pub fn parse(setting: Option<&str>) -> Self {
        if setting == Some("jsonrpc") {
            Api::JsonRpc
        } else {
            Api::Json2
        }
    }
}

/// One Odoo connection: its URL, database, API, login and cached metadata.
pub(crate) struct Conn<'a> {
    pub target: Url,
    pub database: String,
    pub api: Api,
    pub login: String,
    pub api_key: String,
    pub fields: &'a Cache<Fields>,
    pub uids: &'a Cache<i64>,
    /// Tenant, connection and its version, to key cached field lists.
    pub key: String,
    /// `key` plus the credential and its version, to key the user id of JSON-RPC; none for a draft.
    pub uid_key: Option<String>,
}

/// What `fields_get` says of a model's fields, in Odoo's order.
pub(crate) struct Fields(Vec<(String, FieldInfo)>);

struct FieldInfo {
    ty: String,
    label: Option<String>,
    relation: Option<String>,
}

impl Fields {
    fn parse(v: Value) -> Option<Self> {
        let Value::Object(map) = v else { return None };
        let fields = map
            .into_iter()
            .map(|(name, info)| {
                let text = |k: &str| info.get(k).and_then(Value::as_str).map(str::to_string);
                (name, FieldInfo { ty: text("type").unwrap_or_default(), label: text("string"), relation: text("relation") })
            })
            .collect();
        Some(Self(fields))
    }

    fn get(&self, name: &str) -> Option<&FieldInfo> {
        self.0.iter().find(|(n, _)| n == name).map(|(_, f)| f)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Statement {
    model: String,
    fields: Vec<String>,
    #[serde(default)]
    domain: Vec<Value>,
    #[serde(default)]
    order: Option<String>,
    #[serde(default)]
    limit: Option<u64>,
    #[serde(default)]
    context: Option<Map<String, Value>>,
}

fn bad(message: impl Into<String>) -> Error {
    Error::invalid(message).at(Stage::Query)
}

fn name_ok(s: &str, dots: bool) -> bool {
    !s.is_empty() && s.len() <= 128 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || (dots && c == '.'))
}

impl Statement {
    fn parse(text: &str) -> Result<Self> {
        let st: Statement = serde_json::from_str(text).map_err(|e| bad(format!("An Odoo query is a JSON object such as {EXAMPLE}: {e}")))?;
        if !name_ok(&st.model, true) {
            return Err(bad("\"model\" is an Odoo model name such as sale.order"));
        }
        if st.fields.is_empty() {
            return Err(bad("\"fields\" lists the fields to read, such as [\"name\", \"partner_id\"]"));
        }
        if let Some(f) = st.fields.iter().find(|f| !name_ok(f, false)) {
            return Err(bad(format!("\"{f}\" is not a field name; a many2one field such as partner_id also gives the column partner_id.name")));
        }
        if st.limit == Some(0) {
            return Err(bad("\"limit\" is a number of rows above 0"));
        }
        Ok(st)
    }

    /// The statement's order with `id` added when it lacks it, so that pages neither repeat nor skip rows.
    fn order(&self) -> String {
        match self.order.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
            None => "id".into(),
            Some(o) if o.split(',').any(|term| term.split_whitespace().next().map(|f| f.trim_matches('"')) == Some("id")) => o.into(),
            Some(o) => format!("{o}, id"),
        }
    }
}

/// Refuses a statement that is not an Odoo query, before anything is sent.
pub(crate) fn check(text: &str) -> Result<()> {
    Statement::parse(text).map(|_| ())
}

/// How a field's value becomes a cell.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Cell {
    Integer,
    Number,
    Boolean,
    Date,
    Datetime,
    Text,
    /// one2many and many2many: the ids as JSON text.
    Ids,
    /// many2one `[id, display name]`: the id.
    RefId,
    /// many2one `[id, display name]`: the display name.
    RefName,
}

impl Cell {
    fn of(ty: &str) -> Self {
        match ty {
            "integer" | "many2one_reference" => Cell::Integer,
            "float" | "monetary" => Cell::Number,
            "boolean" => Cell::Boolean,
            "date" => Cell::Date,
            "datetime" => Cell::Datetime,
            "one2many" | "many2many" => Cell::Ids,
            _ => Cell::Text,
        }
    }

    fn kind(self) -> ColumnKind {
        match self {
            Cell::Integer | Cell::RefId => ColumnKind::Integer,
            Cell::Number => ColumnKind::Number,
            Cell::Boolean => ColumnKind::Boolean,
            Cell::Date => ColumnKind::Date,
            Cell::Datetime => ColumnKind::Datetime,
            Cell::Text | Cell::Ids | Cell::RefName => ColumnKind::Text,
        }
    }

    /// Odoo's `false` stands for an empty value except in a boolean field.
    fn value(self, v: &Value) -> Value {
        match (self, v) {
            (Cell::Boolean, v) => rest::boolean(v),
            (_, Value::Null | Value::Bool(false)) => Value::Null,
            (Cell::Integer, v) => rest::integer(v),
            (Cell::Number, v) => rest::number(v),
            (Cell::Date, Value::String(s)) => rest::date_text(s).unwrap_or(Value::Null),
            (Cell::Datetime, Value::String(s)) => rest::datetime_text(s).unwrap_or(Value::Null),
            (Cell::RefId, Value::Array(pair)) => pair.first().map_or(Value::Null, rest::integer),
            (Cell::RefId, v) => rest::integer(v),
            (Cell::RefName, Value::Array(pair)) => pair.get(1).and_then(Value::as_str).map_or(Value::Null, |s| Value::String(s.into())),
            (Cell::Text | Cell::Ids, v) => rest::json_text(v),
            _ => Value::Null,
        }
    }
}

struct Col {
    name: String,
    field: String,
    cell: Cell,
}

/// `id`, then the statement's fields; a many2one field gives `<field>` and `<field>.name`.
fn columns(st: &Statement, fields: &Fields) -> Result<Vec<Col>> {
    let mut out = vec![Col { name: "id".into(), field: "id".into(), cell: Cell::Integer }];
    for f in &st.fields {
        if out.iter().any(|c| c.field == *f) {
            continue;
        }
        let info = fields.get(f).ok_or_else(|| Error::new(ErrorKind::Upstream, format!("{} has no field {f} in Odoo, or the user cannot read it", st.model)).at(Stage::Query))?;
        if info.ty == "many2one" {
            out.push(Col { name: f.clone(), field: f.clone(), cell: Cell::RefId });
            out.push(Col { name: format!("{f}.name"), field: f.clone(), cell: Cell::RefName });
        } else {
            out.push(Col { name: f.clone(), field: f.clone(), cell: Cell::of(&info.ty) });
        }
    }
    Ok(out)
}

fn row(cols: &[Col], record: &Value) -> Map<String, Value> {
    cols.iter().map(|c| (c.name.clone(), record.get(&c.field).map_or(Value::Null, |v| c.cell.value(v)))).collect()
}

/// The exception an Odoo error names, and its message.
#[derive(Default)]
struct Fault {
    name: Option<String>,
    message: Option<String>,
}

impl Fault {
    fn of(v: &Value) -> Self {
        let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Self { name: text("name"), message: text("message") }
    }
}

/// `status` is the HTTP status of a JSON-2 answer; JSON-RPC answers errors with 200.
fn failure(cx: &Session<'_>, conn: &Conn<'_>, status: Option<u16>, fault: Fault) -> Error {
    let name = fault.name.as_deref().unwrap_or_default();
    let refused = |message: &str| Error::new(ErrorKind::Upstream, message);
    let e = match (name, status) {
        ("odoo.exceptions.AccessDenied" | "werkzeug.exceptions.Unauthorized", _) | (_, Some(401)) => refused("Odoo refused the login or API key").at(Stage::Auth),
        ("odoo.exceptions.AccessError", _) | (_, Some(403)) => refused("The Odoo user has no permission for this").at(Stage::Auth),
        (n, _) if n.starts_with("psycopg2.OperationalError") && fault.message.as_deref().is_some_and(|m| m.contains("does not exist")) => {
            Error::new(ErrorKind::Upstream, format!("Odoo has no database {}", conn.database)).at(Stage::Config)
        }
        (_, Some(429)) => Error::new(ErrorKind::Busy, "Odoo refused the run: too many requests; try again later"),
        (n, _) if QUERY_FAULTS.contains(&n) => refused("Odoo refused the query").at(Stage::Query),
        (_, Some(400 | 404 | 422)) => refused("Odoo refused the query").at(Stage::Query),
        (_, Some(s)) => cx.upstream(format!("Odoo answered {s}")),
        (_, None) => cx.upstream("Odoo answered with an error"),
    };
    let e = match status {
        Some(s) => e.with_status(s),
        None => e,
    };
    e.with_code(fault.name).with_detail(fault.message.map(|m| cx.redact(&m)))
}

fn json2_failure(cx: &Session<'_>, conn: &Conn<'_>, reply: &Reply) -> Error {
    match reply.json() {
        Some(v) if v.get("name").is_some() => failure(cx, conn, Some(reply.status), Fault::of(&v)),
        _ if reply.status == 404 => {
            let message = if String::from_utf8_lossy(&reply.body).contains("No database is selected") {
                format!("Odoo has no database {} at this URL", conn.database)
            } else {
                "Odoo has no JSON-2 API at this URL; Odoo 18 and earlier need the jsonrpc API".into()
            };
            Error::new(ErrorKind::Upstream, message).at(Stage::Config).with_status(404)
        }
        _ => failure(cx, conn, Some(reply.status), Fault::default()),
    }
}

fn post(h: &reqwest::Client, url: &Url) -> reqwest::RequestBuilder {
    h.post(url.clone()).header("content-type", "application/json; charset=utf-8").header("accept", "application/json")
}

/// One JSON-RPC call; the result, or the error Odoo answered.
async fn rpc(cx: &Session<'_>, conn: &Conn<'_>, params: Value, max: usize) -> Result<Value> {
    let url = rest::join(&conn.target, &["jsonrpc"])?;
    let body = json!({ "jsonrpc": "2.0", "method": "call", "params": params, "id": 1 }).to_string();
    let reply = cx.send(&|h| post(h, &url).body(body.clone()), max).await?;
    if reply.status == 404 {
        return Err(Error::new(ErrorKind::Upstream, "Odoo has no JSON-RPC API at this URL; Odoo 19 and later use the json2 API").at(Stage::Config).with_status(404));
    }
    if !reply.ok() {
        return Err(failure(cx, conn, Some(reply.status), Fault::default()));
    }
    let mut answer: Value = serde_json::from_slice(&reply.body).map_err(|_| cx.upstream("Odoo did not answer with JSON-RPC"))?;
    if let Some(error) = answer.get("error") {
        return Err(failure(cx, conn, None, Fault::of(error.get("data").unwrap_or(error))));
    }
    Ok(answer.get_mut("result").map(Value::take).unwrap_or(Value::Null))
}

/// A connection ready for calls; over JSON-RPC, with the user id `authenticate` gave.
struct Client<'r, 'a> {
    cx: &'r Session<'a>,
    conn: &'r Conn<'a>,
    uid: Option<i64>,
}

impl<'r, 'a> Client<'r, 'a> {
    async fn open(cx: &'r Session<'a>, conn: &'r Conn<'a>) -> Result<Self> {
        if conn.api == Api::Json2 {
            return Ok(Self { cx, conn, uid: None });
        }
        if let Some(uid) = conn.uid_key.as_ref().and_then(|k| conn.uids.get(k)) {
            return Ok(Self { cx, conn, uid: Some(*uid) });
        }
        let params = json!({ "service": "common", "method": "authenticate", "args": [conn.database, conn.login, conn.api_key, {}] });
        let uid = rpc(cx, conn, params, MAX_SMALL).await?.as_i64().ok_or_else(|| Error::new(ErrorKind::Upstream, "Odoo refused the login or API key").at(Stage::Auth))?;
        if let Some(k) = &conn.uid_key {
            conn.uids.put(k.clone(), Arc::new(uid));
        }
        Ok(Self { cx, conn, uid: Some(uid) })
    }

    /// Calls `method` of `model` with `domain` and named arguments. JSON-RPC takes the domain as
    /// the first positional argument, which Odoo 14 and 15 name `args` in `search_count`.
    async fn call(&self, model: &str, method: &str, domain: Option<Value>, mut named: Map<String, Value>, max: usize) -> Result<Value> {
        let (cx, conn) = (self.cx, self.conn);
        if let Some(uid) = self.uid {
            let positional: Vec<Value> = domain.into_iter().collect();
            let params = json!({ "service": "object", "method": "execute_kw", "args": [conn.database, uid, conn.api_key, model, method, positional, named] });
            return rpc(cx, conn, params, max).await;
        }
        if let Some(d) = domain {
            named.insert("domain".into(), d);
        }
        let url = rest::join(&conn.target, &["json", "2", model, method])?;
        let body = Value::Object(named).to_string();
        let reply = cx.send(&|h| post(h, &url).header("X-Odoo-Database", conn.database.as_str()).body(body.clone()), max).await?;
        if !reply.ok() {
            return Err(json2_failure(cx, conn, &reply));
        }
        serde_json::from_slice(&reply.body).map_err(|_| cx.upstream(format!("Odoo did not answer {method} with JSON")))
    }

    /// `fields_get` of `model`, cached per connection version.
    async fn fields(&self, model: &str) -> Result<Arc<Fields>> {
        let key = format!("{}\n{model}", self.conn.key);
        if let Some(f) = self.conn.fields.get(&key) {
            return Ok(f);
        }
        let named = Map::from_iter([("attributes".to_string(), json!(["type", "string", "relation"]))]);
        let answer = self.call(model, "fields_get", None, named, MAX_FIELDS).await?;
        let fields = Arc::new(Fields::parse(answer).ok_or_else(|| self.cx.upstream(format!("Odoo did not answer fields_get of {model}")))?);
        self.conn.fields.put(key, fields.clone());
        Ok(fields)
    }

    /// The models `ir.model` lists, but transient ones: common models first, then by name.
    async fn models(&self) -> Result<Vec<(String, Option<String>)>> {
        let named = Map::from_iter([("fields".to_string(), json!(["model", "name"])), ("order".to_string(), json!("model"))]);
        let answer = self.call("ir.model", "search_read", Some(json!([["transient", "=", false]])), named, MAX_FIELDS).await?;
        let mut models: Vec<(String, Option<String>)> = answer
            .as_array()
            .map(|rows| rows.iter().filter_map(|r| Some((r.get("model")?.as_str()?.to_string(), r.get("name").and_then(Value::as_str).map(str::to_string)))).collect())
            .unwrap_or_default();
        models.sort_by_cached_key(|(m, _)| (COMMON.iter().position(|c| *c == m.as_str()).unwrap_or(COMMON.len()), m.clone()));
        Ok(models)
    }
}

/// Reads the statement into `sink` with `search_read`, page after page: by `id` after the last
/// row when the order is `id`, by offset otherwise. The columns, and whether an export stopped at
/// its row limit.
pub(crate) async fn read(cx: &Session<'_>, conn: &Conn<'_>, text: &str, sink: &mut Sink<'_>, page_bytes: usize) -> Result<(Vec<(String, ColumnKind)>, bool)> {
    let st = Statement::parse(text)?;
    let odoo = Client::open(cx, conn).await?;
    let cols = columns(&st, &*odoo.fields(&st.model).await?)?;
    let kinds: Vec<(String, ColumnKind)> = cols.iter().map(|c| (c.name.clone(), c.cell.kind())).collect();
    sink.check_columns(&kinds)?;
    let mut names: Vec<&str> = Vec::new();
    for c in &cols {
        if !names.contains(&c.field.as_str()) {
            names.push(&c.field);
        }
    }
    let order = st.order();
    let by_id = matches!(order.to_ascii_lowercase().split_whitespace().collect::<Vec<_>>().as_slice(), ["id"] | ["id", "asc"]);
    let (mut taken, mut last) = (0u64, None::<i64>);
    loop {
        let ask = PAGE_ROWS.min(sink.wanted()).min(st.limit.map_or(u64::MAX, |l| l.saturating_sub(taken)));
        if ask == 0 {
            return Ok((kinds, false));
        }
        let domain: Vec<Value> = match last {
            Some(id) => std::iter::once(json!(["id", ">", id])).chain(st.domain.iter().cloned()).collect(),
            None => st.domain.clone(),
        };
        let mut named = Map::from_iter([("fields".to_string(), json!(names)), ("limit".to_string(), json!(ask)), ("order".to_string(), json!(order))]);
        if !by_id {
            named.insert("offset".into(), json!(taken));
        }
        if let Some(c) = &st.context {
            named.insert("context".into(), Value::Object(c.clone()));
        }
        let Value::Array(records) = odoo.call(&st.model, "search_read", Some(Value::Array(domain)), named, page_bytes).await? else {
            return Err(cx.upstream("Odoo did not answer search_read with a list of records"));
        };
        for r in &records {
            if !sink.push(&kinds, row(&cols, r))? {
                return Ok((kinds, true));
            }
        }
        taken += records.len() as u64;
        if (records.len() as u64) < ask {
            return Ok((kinds, false));
        }
        if by_id {
            let next = records.last().and_then(|r| r.get("id")).and_then(Value::as_i64);
            if next.is_none() || next <= last {
                return Err(cx.upstream("Odoo answered a page whose ids do not increase"));
            }
            last = next;
        }
    }
}

/// Over JSON-RPC, `authenticate`; then `search_count` of the users, which also checks the API key.
pub(crate) async fn test(cx: &Session<'_>, conn: &Conn<'_>) -> Result<String> {
    let odoo = Client::open(cx, conn).await?;
    let users = odoo.call("res.users", "search_count", Some(json!([])), Map::new(), MAX_SMALL).await?;
    Ok(match users.as_u64() {
        Some(n) => format!("Odoo answered for database {}: {n} active users", conn.database),
        None => format!("Odoo answered for database {}", conn.database),
    })
}

fn describe(f: &FieldInfo) -> Option<String> {
    match (&f.label, &f.relation) {
        (Some(label), Some(rel)) => Some(format!("{label} → {rel}")),
        (None, Some(rel)) => Some(format!("→ {rel}")),
        (label, None) => label.clone(),
    }
}

/// The models and their fields: common models first. Without read access to `ir.model`, the
/// common models that exist.
pub(crate) async fn schema(cx: &Session<'_>, conn: &Conn<'_>, caps: Caps) -> Result<Schema> {
    let odoo = Client::open(cx, conn).await?;
    let models = match odoo.models().await {
        Ok(m) => m,
        Err(e) if e.stage == Some(Stage::Query) || e.code.as_deref() == Some("odoo.exceptions.AccessError") => COMMON.iter().map(|m| (m.to_string(), None)).collect(),
        Err(e) => return Err(e),
    };
    let mut out = schema::Builder::new(caps, Some(conn.database.clone()));
    let mut added = 0;
    for (model, label) in &models {
        if cx.remaining().is_zero() {
            out.truncate();
            break;
        }
        let fields = match odoo.fields(model).await {
            Ok(f) => f,
            Err(e) if e.stage == Some(Stage::Query) || e.code.as_deref() == Some("odoo.exceptions.AccessError") => continue,
            Err(e) if added == 0 => return Err(e),
            Err(_) => {
                out.truncate();
                break;
            }
        };
        let columns = fields.0.iter().map(|(name, f)| schema::Column { name: name.clone(), ty: f.ty.clone(), description: describe(f) }).collect();
        if !out.add(&conn.database, schema::Table { name: model.clone(), kind: "table".into(), columns, description: label.clone() }) {
            break;
        }
        added += 1;
    }
    Ok(out.finish())
}
