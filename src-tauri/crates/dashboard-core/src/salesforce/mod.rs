//! Salesforce REST: SOQL read through `query` and its `nextRecordsUrl` pages, relationships
//! flattened to `Rel.Field` columns typed from the objects' `describe`.

mod soql;

#[cfg(test)]
mod tests;

use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::ColumnKind;
use crate::rest::{self, Cache, Reply, Session, Sink};
use crate::schema::{self, Caps, Schema};
use reqwest::Url;
use serde::Deserialize;
use serde_json::{Map, Value};
use soql::{Item, Select};
use std::sync::Arc;

const MAX_DESCRIBE: usize = 16 * 1024 * 1024;
const MAX_SMALL: usize = 4 * 1024 * 1024;
/// Objects described for the columns of one read; more are typed from their values.
const MAX_DESCRIBES: usize = 20;
/// Objects of a polymorphic relationship, such as `What`, tried for a field.
const MAX_TARGETS: usize = 3;
const NAMESPACE: &str = "sobjects";
/// Listed first in the schema, in this order; then custom objects, then the rest.
const COMMON: &[&str] = &[
    "Account", "Contact", "Lead", "Opportunity", "OpportunityLineItem", "OpportunityHistory", "OpportunityContactRole", "Campaign", "CampaignMember", "Case", "Task", "Event", "User", "Product2", "Pricebook2",
    "PricebookEntry", "Quote", "QuoteLineItem", "Order", "OrderItem", "Contract", "Asset",
];
/// Calls whose column keeps the field's name when they have no alias.
const KEEP_NAME: &[&str] = &["TOLABEL", "FORMAT", "CONVERTCURRENCY"];

/// One Salesforce connection: its URL, API version and cached object descriptions.
pub(crate) struct Conn<'a> {
    pub target: Url,
    pub version: String,
    pub cache: &'a Cache<Describe>,
    /// Tenant, connection and its version, to key cached descriptions.
    pub key: String,
}

impl Conn<'_> {
    fn api(&self, segments: &[&str]) -> Result<Url> {
        let version = format!("v{}", self.version);
        let mut all = vec!["services", "data", version.as_str()];
        all.extend_from_slice(segments);
        rest::join(&self.target, &all)
    }
}

/// What `sobjects/<name>/describe` says that typing and the schema use.
#[derive(Deserialize)]
pub(crate) struct Describe {
    name: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    fields: Vec<FieldInfo>,
    #[serde(default, rename = "childRelationships")]
    children: Vec<Child>,
}

#[derive(Deserialize)]
struct FieldInfo {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    custom: bool,
    #[serde(default, rename = "relationshipName")]
    relationship: Option<String>,
    #[serde(default, rename = "referenceTo")]
    reference_to: Vec<String>,
}

#[derive(Deserialize)]
struct Child {
    #[serde(default, rename = "relationshipName")]
    relationship: Option<String>,
}

impl Describe {
    fn field(&self, name: &str) -> Option<&FieldInfo> {
        self.fields.iter().find(|f| f.name.eq_ignore_ascii_case(name))
    }

    fn relationship(&self, name: &str) -> Option<&FieldInfo> {
        self.fields.iter().find(|f| f.relationship.as_deref().is_some_and(|r| r.eq_ignore_ascii_case(name)))
    }

    fn child(&self, name: &str) -> Option<String> {
        self.children.iter().filter_map(|c| c.relationship.as_deref()).find(|r| r.eq_ignore_ascii_case(name)).map(str::to_string)
    }
}

/// The value type of a column.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Ty {
    Bool,
    Int,
    Num,
    Date,
    DateTime,
    Time,
    /// Compound fields such as addresses, as JSON text.
    Json,
    /// The records of a subquery, as JSON text.
    Children,
    Text,
    /// Not known from the statement: decided from the first page's values.
    Infer,
}

fn field_ty(sf_type: Option<&str>) -> Ty {
    match sf_type {
        None => Ty::Infer,
        Some("boolean") => Ty::Bool,
        Some("int" | "long") => Ty::Int,
        Some("double" | "currency" | "percent") => Ty::Num,
        Some("date") => Ty::Date,
        Some("datetime") => Ty::DateTime,
        Some("time") => Ty::Time,
        Some("address" | "location" | "complexvalue" | "json") => Ty::Json,
        Some(_) => Ty::Text,
    }
}

fn call_ty(function: &str, field: Option<&str>) -> Ty {
    match function {
        "COUNT" | "COUNT_DISTINCT" | "GROUPING" | "CALENDAR_MONTH" | "CALENDAR_QUARTER" | "CALENDAR_YEAR" | "DAY_IN_MONTH" | "DAY_IN_WEEK" | "DAY_IN_YEAR" | "FISCAL_MONTH" | "FISCAL_QUARTER" | "FISCAL_YEAR"
        | "HOUR_IN_DAY" | "WEEK_IN_MONTH" | "WEEK_IN_YEAR" => Ty::Int,
        "SUM" | "AVG" | "CONVERTCURRENCY" | "DISTANCE" => Ty::Num,
        "DAY_ONLY" => Ty::Date,
        "TOLABEL" | "FORMAT" => Ty::Text,
        "MIN" | "MAX" => field_ty(field),
        _ => Ty::Infer,
    }
}

fn column_kind(ty: Ty) -> ColumnKind {
    match ty {
        Ty::Bool => ColumnKind::Boolean,
        Ty::Int => ColumnKind::Integer,
        Ty::Num => ColumnKind::Number,
        Ty::Date => ColumnKind::Date,
        Ty::DateTime => ColumnKind::Datetime,
        _ => ColumnKind::Text,
    }
}

/// A column: its name and where its value is in a record.
struct Col {
    name: String,
    path: Vec<String>,
    ty: Ty,
}

fn col(name: String, path: Vec<String>, ty: Ty) -> Col {
    Col { name, path, ty }
}

fn kinds(cols: &[Col]) -> Vec<(String, ColumnKind)> {
    cols.iter().map(|c| (c.name.clone(), column_kind(c.ty))).collect()
}

static NULL: Value = Value::Null;

/// The value at `path`, keys matched as written and then ignoring case.
fn lookup<'v>(record: &'v Map<String, Value>, path: &[String]) -> &'v Value {
    let mut current = record;
    for (i, segment) in path.iter().enumerate() {
        let found = current.get(segment).or_else(|| current.iter().find(|(k, _)| k.eq_ignore_ascii_case(segment)).map(|(_, v)| v));
        match found {
            Some(v) if i + 1 == path.len() => return v,
            Some(Value::Object(m)) => current = m,
            _ => return &NULL,
        }
    }
    &NULL
}

/// A nested value without `attributes`; a subquery's answer as its records.
fn clean(v: &Value) -> Value {
    match v {
        Value::Object(m) if m.contains_key("records") && m.contains_key("totalSize") => clean(m.get("records").unwrap_or(&NULL)),
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| *k != "attributes").map(|(k, v)| (k.clone(), clean(v))).collect()),
        Value::Array(a) => Value::Array(a.iter().map(clean).collect()),
        v => v.clone(),
    }
}

/// `10:30:00.000Z` to `10:30:00`.
fn time_of_day(s: &str) -> String {
    let s = s.strip_suffix('Z').unwrap_or(s);
    s.strip_suffix(".000").unwrap_or(s).to_string()
}

fn cell(ty: Ty, v: &Value) -> Value {
    match (ty, v) {
        (_, Value::Null) => Value::Null,
        (Ty::Bool, v) => rest::boolean(v),
        (Ty::Int, v) => rest::integer(v),
        (Ty::Num, v) => rest::number(v),
        (Ty::Date, Value::String(s)) => rest::date_text(s).unwrap_or(Value::Null),
        (Ty::DateTime, Value::String(s)) => rest::datetime_text(s).unwrap_or(Value::Null),
        (Ty::Time, Value::String(s)) => Value::String(time_of_day(s)),
        (Ty::Date | Ty::DateTime | Ty::Time, _) => Value::Null,
        (_, Value::String(s)) => Value::String(s.clone()),
        (_, v) => rest::json_text(&clean(v)),
    }
}

fn row(cols: &[Col], record: &Map<String, Value>) -> Map<String, Value> {
    cols.iter().map(|c| (c.name.clone(), cell(c.ty, lookup(record, &c.path)))).collect()
}

/// Object descriptions for one read or schema, cached per connection version.
struct Types<'a, 'b> {
    cx: &'a Session<'b>,
    conn: &'a Conn<'b>,
    /// Descriptions still to fetch; cached ones are free.
    budget: usize,
}

impl Types<'_, '_> {
    async fn describe(&mut self, object: &str) -> Result<Option<Arc<Describe>>> {
        let key = format!("{}\n{}", self.conn.key, object.to_ascii_lowercase());
        if let Some(d) = self.conn.cache.get(&key) {
            return Ok(Some(d));
        }
        if self.budget == 0 {
            return Ok(None);
        }
        self.budget -= 1;
        let url = self.conn.api(&["sobjects", object, "describe"])?;
        let reply = self.cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_DESCRIBE).await?;
        match reply.status {
            200..=299 => {
                let d: Describe = serde_json::from_slice(&reply.body).map_err(|_| self.cx.upstream(format!("Salesforce did not describe {object}")))?;
                let d = Arc::new(d);
                self.conn.cache.put(key, d.clone());
                Ok(Some(d))
            }
            404 => Ok(None),
            _ => Err(failure(self.cx, &reply, None)),
        }
    }

    /// The path with Salesforce's own spelling, and the field's type when it is found.
    async fn resolve(&mut self, root: Option<&Arc<Describe>>, path: &[String]) -> Result<(Vec<String>, Option<String>)> {
        let Some(root) = root else { return Ok((path.to_vec(), None)) };
        let mut objects = vec![root.clone()];
        let mut out = Vec::new();
        for (i, segment) in path.iter().enumerate() {
            if i + 1 == path.len() {
                return Ok(match objects.iter().find_map(|o| o.field(segment)) {
                    Some(f) => (out.into_iter().chain([f.name.clone()]).collect(), Some(f.ty.clone())),
                    None => (out.into_iter().chain([segment.clone()]).collect(), None),
                });
            }
            let Some((name, targets)) = objects.iter().find_map(|o| o.relationship(segment)).map(|f| (f.relationship.clone().unwrap_or_default(), f.reference_to.clone())) else {
                return Ok((out.into_iter().chain(path[i..].iter().cloned()).collect(), None));
            };
            out.push(name);
            let mut next = Vec::new();
            for t in targets.iter().take(MAX_TARGETS) {
                if let Some(d) = self.describe(t).await? {
                    next.push(d);
                }
            }
            if next.is_empty() {
                return Ok((out.into_iter().chain(path[i + 1..].iter().cloned()).collect(), None));
            }
            objects = next;
        }
        Ok((out, None))
    }
}

#[derive(Deserialize)]
struct Page {
    #[serde(default, rename = "totalSize")]
    total: u64,
    #[serde(default)]
    done: Option<bool>,
    #[serde(default, rename = "nextRecordsUrl")]
    next: Option<String>,
    #[serde(default)]
    records: Vec<Map<String, Value>>,
}

fn record_type(record: Option<&Map<String, Value>>) -> Option<&str> {
    record?.get("attributes")?.get("type")?.as_str()
}

/// Columns named and typed from the statement, for rows that are not aggregates.
async fn planned(types: &mut Types<'_, '_>, select: &Select, root: Option<&Arc<Describe>>) -> Result<Vec<Col>> {
    let mut out = Vec::new();
    let mut expr = 0;
    for item in &select.items {
        match item {
            Item::Field { path, .. } => {
                let (path, ty) = types.resolve(root, path).await?;
                out.push(col(path.join("."), path, field_ty(ty.as_deref())));
            }
            Item::Call { function, field, alias, .. } => {
                let (path, ty) = match field {
                    Some(p) => types.resolve(root, p).await?,
                    None => (Vec::new(), None),
                };
                let ty = call_ty(function, ty.as_deref());
                match alias {
                    Some(a) => out.push(col(a.clone(), vec![a.clone()], ty)),
                    None if KEEP_NAME.contains(&function.as_str()) && !path.is_empty() => out.push(col(path.join("."), path, ty)),
                    None => {
                        let name = format!("expr{expr}");
                        expr += 1;
                        out.push(col(name.clone(), vec![name], ty));
                    }
                }
            }
            Item::Children(rel) => {
                let name = root.and_then(|r| r.child(rel)).unwrap_or_else(|| rel.clone());
                out.push(col(name.clone(), vec![name], Ty::Children));
            }
            Item::Fields(which) => {
                for f in root.map(|r| r.fields.as_slice()).unwrap_or_default() {
                    if which == "ALL" || f.custom == (which == "CUSTOM") {
                        out.push(col(f.name.clone(), vec![f.name.clone()], field_ty(Some(&f.ty))));
                    }
                }
            }
            Item::Other => {}
        }
    }
    Ok(out)
}

/// Aggregate rows are flat: the keys of the first row, typed by the statement's alias, `exprN` or field name.
async fn aggregated(types: &mut Types<'_, '_>, select: Option<&Select>, root: Option<&Arc<Describe>>, first: Option<&Map<String, Value>>) -> Result<Vec<Col>> {
    let mut named: Vec<(String, Ty)> = Vec::new();
    let mut expr = 0;
    for item in select.map(|s| s.items.as_slice()).unwrap_or_default() {
        match item {
            Item::Field { path, alias } => {
                let (path, ty) = types.resolve(root, path).await?;
                named.push((alias.clone().or_else(|| path.last().cloned()).unwrap_or_default(), field_ty(ty.as_deref())));
            }
            Item::Call { function, field, alias, .. } => {
                let ty = match field {
                    Some(p) => types.resolve(root, p).await?.1,
                    None => None,
                };
                let name = alias.clone().unwrap_or_else(|| {
                    expr += 1;
                    format!("expr{}", expr - 1)
                });
                named.push((name, call_ty(function, ty.as_deref())));
            }
            _ => {}
        }
    }
    let Some(first) = first else { return Ok(named.into_iter().map(|(n, ty)| col(n.clone(), vec![n], ty)).collect()) };
    Ok(first
        .keys()
        .filter(|k| *k != "attributes")
        .map(|k| {
            let ty = named.iter().find(|(n, _)| n.eq_ignore_ascii_case(k)).map_or(Ty::Infer, |(_, t)| *t);
            col(k.clone(), vec![k.clone()], ty)
        })
        .collect())
}

fn walk(record: &Map<String, Value>, prefix: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
    for (k, v) in record {
        if k == "attributes" {
            continue;
        }
        prefix.push(k.clone());
        match v {
            Value::Object(m) if m.contains_key("attributes") && !m.contains_key("records") => walk(m, prefix, out),
            _ if !out.contains(prefix) => out.push(prefix.clone()),
            _ => {}
        }
        prefix.pop();
    }
}

/// Columns from the keys of the first page's records, for statements `soql::parse` does not follow.
async fn discovered(types: &mut Types<'_, '_>, root: Option<&Arc<Describe>>, records: &[Map<String, Value>]) -> Result<Vec<Col>> {
    let mut paths = Vec::new();
    for r in records {
        walk(r, &mut Vec::new(), &mut paths);
    }
    let leaves: Vec<Vec<String>> = paths.iter().filter(|p| !paths.iter().any(|q| q.len() > p.len() && q.starts_with(p))).cloned().collect();
    let mut out = Vec::new();
    for p in leaves {
        let ty = types.resolve(root, &p).await?.1;
        out.push(col(p.join("."), p, field_ty(ty.as_deref())));
    }
    Ok(out)
}

/// Types columns not known from the statement by their first value in `records`.
fn infer(cols: &mut [Col], records: &[Map<String, Value>]) {
    for c in cols.iter_mut().filter(|c| c.ty == Ty::Infer) {
        let first = records.iter().map(|r| lookup(r, &c.path)).find(|v| !v.is_null());
        c.ty = match first {
            Some(Value::Bool(_)) => Ty::Bool,
            Some(Value::Number(_)) => Ty::Num,
            Some(Value::Object(m)) if m.contains_key("records") => Ty::Children,
            Some(Value::Object(_) | Value::Array(_)) => Ty::Json,
            _ => Ty::Text,
        };
    }
}

async fn columns(types: &mut Types<'_, '_>, select: Option<&Select>, page: &Page) -> Result<Vec<Col>> {
    let first = page.records.first();
    let aggregate = record_type(first) == Some("AggregateResult") || select.is_some_and(Select::aggregate);
    let object = record_type(first).filter(|t| *t != "AggregateResult").map(str::to_string).or_else(|| select.map(|s| s.object.clone()));
    let root = match object {
        Some(o) => types.describe(&o).await?,
        None => None,
    };
    let mut cols = match select {
        _ if aggregate => aggregated(types, select, root.as_ref(), first).await?,
        Some(s) if !s.items.iter().any(|i| *i == Item::Other || (root.is_none() && matches!(i, Item::Fields(_)))) => planned(types, s, root.as_ref()).await?,
        _ => discovered(types, root.as_ref(), &page.records).await?,
    };
    infer(&mut cols, &page.records);
    Ok(cols)
}

/// Reads the statement into `sink`, page after page through `nextRecordsUrl`. The columns, and
/// whether an export stopped at its row limit.
pub(crate) async fn read(cx: &Session<'_>, conn: &Conn<'_>, text: &str, sink: &mut Sink<'_>, page_bytes: usize) -> Result<(Vec<(String, ColumnKind)>, bool)> {
    let select = soql::parse(text);
    let mut url = conn.api(&["query"])?;
    url.query_pairs_mut().append_pair("q", text);
    let mut types = Types { cx, conn, budget: MAX_DESCRIBES };
    let mut planned: Option<(Vec<Col>, Vec<(String, ColumnKind)>)> = None;
    loop {
        let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), page_bytes).await?;
        if !reply.ok() {
            return Err(if reply.status == 404 { no_version(conn) } else { failure(cx, &reply, Some(text)) });
        }
        let page: Page = serde_json::from_slice(&reply.body).map_err(|_| cx.upstream("Salesforce did not answer the query with records"))?;
        if planned.is_none() {
            if select.as_ref().map_or(page.records.is_empty() && page.total > 0, Select::count_only) {
                let columns = vec![("count".to_string(), ColumnKind::Integer)];
                sink.check_columns(&columns)?;
                let cut = !sink.push(&columns, Map::from_iter([("count".to_string(), Value::from(page.total))]))?;
                return Ok((columns, cut));
            }
            let cols = columns(&mut types, select.as_ref(), &page).await?;
            let k = kinds(&cols);
            sink.check_columns(&k)?;
            planned = Some((cols, k));
        }
        let (cols, k) = planned.as_ref().map(|(c, k)| (c.as_slice(), k.as_slice())).unwrap_or_default();
        for record in &page.records {
            if !sink.push(k, row(cols, record))? {
                return Ok((k.to_vec(), true));
            }
        }
        match page.next {
            Some(link) if page.done != Some(true) => {
                let next = cx.follow(&url, &link)?;
                if next == url {
                    return Err(cx.upstream("Salesforce answered a next-page link to the same page"));
                }
                url = next;
            }
            _ => return Ok((k.to_vec(), false)),
        }
    }
}

fn no_version(conn: &Conn<'_>) -> Error {
    Error::new(ErrorKind::Upstream, format!("Salesforce has no REST API version {} at this URL; use the org's My Domain URL, such as https://example.my.salesforce.com", conn.version))
        .at(Stage::Config)
        .with_status(404)
}

/// `limits`, which also says how many API requests are left today; without the permission to
/// read it, the API version's resource list.
pub(crate) async fn test(cx: &Session<'_>, conn: &Conn<'_>) -> Result<String> {
    let url = conn.api(&["limits"])?;
    let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_SMALL).await?;
    if reply.ok() {
        let daily = reply.json().and_then(|v| v.get("DailyApiRequests").cloned());
        let count = |k: &str| daily.as_ref().and_then(|d| d.get(k)).and_then(Value::as_u64);
        return Ok(match (count("Remaining"), count("Max")) {
            (Some(left), Some(max)) => format!("Salesforce answered: {left} of {max} API requests left today"),
            _ => "Salesforce answered".into(),
        });
    }
    match (reply.status, vendor_error(&reply.body).0.as_deref()) {
        (404, _) => Err(no_version(conn)),
        (403, code) if code != Some("REQUEST_LIMIT_EXCEEDED") => {
            let url = conn.api(&[])?;
            let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_SMALL).await?;
            match reply.status {
                200..=299 => Ok(format!("Salesforce answered for API version {}", conn.version)),
                404 => Err(no_version(conn)),
                _ => Err(failure(cx, &reply, None)),
            }
        }
        _ => Err(failure(cx, &reply, None)),
    }
}

#[derive(Deserialize)]
struct Global {
    #[serde(default)]
    sobjects: Vec<Listed>,
}

#[derive(Deserialize)]
struct Listed {
    name: String,
    #[serde(default)]
    queryable: bool,
    #[serde(default, rename = "deprecatedAndHidden")]
    hidden: bool,
}

fn rank(name: &str) -> (u8, usize) {
    match COMMON.iter().position(|c| c.eq_ignore_ascii_case(name)) {
        Some(i) => (0, i),
        None if name.ends_with("__c") => (1, 0),
        None => (2, 0),
    }
}

fn describe_field(f: &FieldInfo) -> Option<String> {
    match (&f.label, &f.relationship) {
        (label, Some(rel)) if !f.reference_to.is_empty() => Some(format!("{} · {rel} → {}", label.as_deref().unwrap_or(&f.name), f.reference_to.join(", "))),
        (label, _) => label.clone(),
    }
}

/// The queryable objects and their fields: common sales objects first, then custom objects, then
/// the rest, while the caps and the time limit allow.
pub(crate) async fn schema(cx: &Session<'_>, conn: &Conn<'_>, caps: Caps) -> Result<Schema> {
    let url = conn.api(&["sobjects"])?;
    let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_DESCRIBE).await?;
    if !reply.ok() {
        return Err(if reply.status == 404 { no_version(conn) } else { failure(cx, &reply, None) });
    }
    let global: Global = serde_json::from_slice(&reply.body).map_err(|_| cx.upstream("Salesforce did not answer the list of objects"))?;
    let mut objects: Vec<Listed> = global.sobjects.into_iter().filter(|o| o.queryable && !o.hidden).collect();
    objects.sort_by_cached_key(|o| (rank(&o.name), o.name.to_ascii_lowercase()));
    let mut out = schema::Builder::new(caps, Some(NAMESPACE.into()));
    let mut types = Types { cx, conn, budget: usize::MAX };
    for (i, o) in objects.iter().enumerate() {
        let d = match types.describe(&o.name).await {
            Ok(Some(d)) => d,
            Ok(None) => continue,
            Err(e) if i == 0 => return Err(e),
            Err(_) => {
                out.truncate();
                break;
            }
        };
        let columns = d.fields.iter().map(|f| schema::Column { name: f.name.clone(), ty: f.ty.clone(), description: describe_field(f) }).collect();
        if !out.add(NAMESPACE, schema::Table { name: d.name.clone(), kind: "table".into(), columns, description: d.label.clone() }) {
            break;
        }
    }
    Ok(out.finish())
}

/// The `errorCode` and `message` of an error answer: `[{"message", "errorCode"}]`, or OAuth's
/// `{"error", "error_description"}`.
fn vendor_error(body: &[u8]) -> (Option<String>, Option<String>) {
    let Ok(v) = serde_json::from_slice::<Value>(body) else { return (None, None) };
    let e = v.as_array().and_then(|a| a.first()).unwrap_or(&v);
    let text = |k: &str| e.get(k).and_then(Value::as_str).map(str::to_string);
    (text("errorCode").or_else(|| text("error")), text("message").or_else(|| text("error_description")))
}

/// The 1-based character of Salesforce's `ERROR at Row:R:Column:C` in `statement`.
fn position(statement: &str, message: &str) -> Option<u32> {
    let (_, rest) = message.split_once("Row:")?;
    let (row, rest) = rest.split_once(":Column:")?;
    let column: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let (row, column): (usize, usize) = (row.trim().parse().ok()?, column.parse().ok()?);
    let before: usize = statement.split('\n').take(row.checked_sub(1)?).map(|l| l.chars().count() + 1).sum();
    u32::try_from(before + column).ok()
}

fn failure(cx: &Session<'_>, reply: &Reply, statement: Option<&str>) -> Error {
    let (code, message) = vendor_error(&reply.body);
    let e = match (reply.status, code.as_deref()) {
        (403, Some("REQUEST_LIMIT_EXCEEDED")) | (429, _) => Error::new(ErrorKind::Busy, "Salesforce refused the run: the org used up its API requests for now; try again later"),
        (400, _) => Error::new(ErrorKind::Upstream, "Salesforce refused the query").at(Stage::Query),
        (401, _) => Error::new(ErrorKind::Upstream, "Salesforce refused the credential").at(Stage::Auth),
        (403, _) => Error::new(ErrorKind::Upstream, "The credential has no permission for this in Salesforce").at(Stage::Auth),
        (404, _) => Error::new(ErrorKind::Upstream, "Salesforce has no such object or resource").at(Stage::Query),
        (414 | 431, _) => Error::new(ErrorKind::Upstream, "The query is too long for Salesforce").at(Stage::Query),
        (s, _) => cx.upstream(format!("Salesforce answered {s}")),
    };
    let at = match (e.stage, statement, message.as_deref()) {
        (Some(Stage::Query), Some(st), Some(m)) => position(st, m),
        _ => None,
    };
    e.with_status(reply.status).with_code(code).with_detail(message.map(|m| cx.redact(&m))).with_position(at)
}
