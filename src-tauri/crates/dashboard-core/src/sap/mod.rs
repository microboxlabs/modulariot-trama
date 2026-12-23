//! SAP OData v2 and v4: `<service>/<EntitySet>?<options>` read from the connection's OData root,
//! typed from the service's `$metadata`.

mod metadata;
mod values;

#[cfg(test)]
mod tests;

pub(crate) use metadata::Metadata;

use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::ColumnKind;
use crate::rest::{self, Cache, Reply, Session, Sink};
use crate::schema::{self, Caps, Schema};
use quick_xml::events::Event;
use reqwest::Url;
use serde_json::{Map, Value};
use std::sync::Arc;

const MAX_METADATA: usize = 16 * 1024 * 1024;
const MAX_SERVICE_DOCUMENT: usize = 4 * 1024 * 1024;

const OPTIONS: &[&str] = &["$select", "$filter", "$orderby", "$top", "$skip", "$expand", "$search", "$apply", "$count", "$inlinecount"];
const EXAMPLE: &str = "write the service and the entity set, such as API_BUSINESS_PARTNER/A_BusinessPartner?$select=BusinessPartner&$top=10";

/// The engine code of a board query, `query_run` or stored operation refused on SAP.
pub(crate) const PREPARATION_ONLY: &str = "sap_preparation_only";

/// SAP API Policy §2.2.2: SAP rows are read only by the fixed sources of a preparation (`export_query`).
pub(crate) fn preparation_only() -> Error {
    Error::new(ErrorKind::Unsupported, "SAP se lee solo con las consultas fijas de una preparación o de una receta. Consulta las tablas publicadas en el proyecto.")
        .with_code(Some(PREPARATION_ONLY.into()))
}

/// One SAP connection: its OData root, client, page size and listed services.
pub(crate) struct Conn<'a> {
    pub target: Url,
    pub client: Option<String>,
    pub page_size: u32,
    pub services: Vec<String>,
    pub cache: &'a Cache<Metadata>,
    /// Tenant, connection and its version, to key cached metadata.
    pub key: String,
}

struct Statement {
    service: Vec<String>,
    resource: Vec<String>,
    options: Vec<(String, String)>,
}

impl Statement {
    fn option(&self, name: &str) -> Option<&str> {
        self.options.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
}

fn bad(message: impl Into<String>) -> Error {
    Error::invalid(message).at(Stage::Query)
}

fn hex(c: u8) -> Option<u8> {
    (c as char).to_digit(16).map(|d| d as u8)
}

/// Percent-decoded text; `+` stays a plus.
fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

/// A query option value percent-encoded, spaces as `%20`.
fn encode(v: &str) -> String {
    url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>().replace('+', "%20")
}

fn options(query: &str) -> Result<Vec<(String, String)>> {
    let mut out: Vec<(String, String)> = Vec::new();
    for part in query.split('&').filter(|p| !p.trim().is_empty()) {
        let (raw, value) = part.split_once('=').unwrap_or((part, ""));
        let mut name = decode(raw).trim().to_string();
        if name.starts_with('$') {
            name = name.to_ascii_lowercase();
            if !OPTIONS.contains(&name.as_str()) {
                return Err(bad(format!("The statement cannot send {name}; it takes {}", OPTIONS.join(", "))));
            }
        } else if name.eq_ignore_ascii_case("sap-client") {
            return Err(bad("Set the SAP client in the connection, not in the statement"));
        } else if name.eq_ignore_ascii_case("sap-ds-debug") || !name.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(bad(format!("\"{name}\" is not a query option the statement can send")));
        }
        let value = decode(value);
        if (name == "$top" || name == "$skip") && value.trim().parse::<u64>().is_err() {
            return Err(bad(format!("{name} is a whole number")));
        }
        if out.iter().any(|(n, _)| *n == name) {
            return Err(bad(format!("{name} appears twice in the statement")));
        }
        out.push((name, value));
    }
    Ok(out)
}

/// `<service>/<EntitySet>[(<key>)][/<navigation>]?<options>`. The service is the longest listed
/// service the path starts with; otherwise every segment before the entity set.
fn parse(text: &str, services: &[String]) -> Result<Statement> {
    let text = text.trim();
    let (path, query) = text.split_once('?').unwrap_or((text, ""));
    let segs: Vec<String> = path.trim_matches('/').split('/').map(decode).collect();
    let bad_segment = |s: &String| s.trim().is_empty() || s == "." || s == ".." || s.starts_with('$') || s.chars().any(|c| c.is_control() || c == '\\' || c == '#');
    if segs.iter().any(bad_segment) {
        return Err(bad(format!("The statement's path is not an OData resource; {EXAMPLE}")));
    }
    let listed = services
        .iter()
        .map(|s| s.split('/').collect::<Vec<_>>())
        .filter(|s| s.len() < segs.len() && s.iter().zip(&segs).all(|(a, b)| a.eq_ignore_ascii_case(b)))
        .map(|s| s.len())
        .max();
    let n = listed.unwrap_or_else(|| match segs.iter().position(|s| s.contains('(')) {
        Some(i) if i > 0 => i,
        _ => segs.len().saturating_sub(1),
    });
    if n == 0 {
        return Err(bad(format!("The statement names no service; {EXAMPLE}")));
    }
    let (service, resource) = segs.split_at(n);
    Ok(Statement { service: service.to_vec(), resource: resource.to_vec(), options: options(query)? })
}

/// Items of a `$select` or `$expand` at the top level: commas inside parentheses or quotes do not split.
fn items(v: &str) -> Vec<String> {
    let (mut out, mut cur, mut depth, mut quoted) = (Vec::new(), String::new(), 0i32, false);
    for c in v.chars() {
        match c {
            '\'' => quoted = !quoted,
            '(' if !quoted => depth += 1,
            ')' if !quoted => depth -= 1,
            ',' if !quoted && depth == 0 => {
                out.push(std::mem::take(&mut cur));
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    out.push(cur);
    out.into_iter().map(|i| i.trim().to_string()).filter(|i| !i.is_empty()).collect()
}

/// The property or navigation an item names: `to_Item/Name` and `_Item($select=A)` name `to_Item` and `_Item`.
fn head(item: &str) -> String {
    item.split(['/', '(']).next().unwrap_or_default().trim().to_string()
}

fn split_key(seg: &str) -> (&str, bool) {
    match seg.find('(') {
        Some(i) => (&seg[..i], true),
        None => (seg, false),
    }
}

/// The entity type a resource path reads, and whether it reads one entity.
fn entity_type(meta: &Metadata, resource: &[String]) -> Option<(String, bool)> {
    let (first, rest) = resource.split_first()?;
    let (name, key) = split_key(first);
    let mut ty = meta.set(name)?.ty.clone();
    let mut single = key;
    for seg in rest {
        let (name, key) = split_key(seg);
        let (next, many) = meta.navigate(&ty, name)?;
        ty = next;
        single = key || !many;
    }
    Some((ty, single))
}

struct Col {
    name: String,
    kind: ColumnKind,
    edm: String,
}

fn col(meta: &Metadata, ty: &str, name: &str, sample: Option<&Value>) -> Col {
    match meta.properties(ty).into_iter().find(|p| p.name == name) {
        Some(p) => Col { name: p.name.clone(), kind: values::kind(p), edm: p.ty.clone() },
        None => Col { name: name.into(), kind: sample.map_or(ColumnKind::Text, values::guess), edm: String::new() },
    }
}

/// Columns from `$select`, else every property and the expanded navigation properties. `None`
/// with `$apply`, whose answer has other columns: they are read from the first row.
fn planned(meta: &Metadata, ty: &str, st: &Statement) -> Option<Vec<Col>> {
    if st.option("$apply").is_some() {
        return None;
    }
    let properties: Vec<String> = meta.properties(ty).iter().map(|p| p.name.clone()).collect();
    let navigation = meta.navigation(ty);
    let expanded: Vec<String> = st.option("$expand").map(items).unwrap_or_default().iter().map(|i| head(i)).filter(|n| navigation.contains(n)).collect();
    let mut names: Vec<String> = Vec::new();
    match st.option("$select").map(items) {
        Some(selected) => {
            for item in selected {
                if item == "*" {
                    names.extend(properties.iter().cloned());
                } else {
                    names.push(head(&item));
                }
            }
        }
        None => names.extend(properties.iter().cloned().chain(expanded)),
    }
    let mut seen = std::collections::HashSet::new();
    names.retain(|n| !n.is_empty() && seen.insert(n.clone()));
    Some(names.iter().map(|n| col(meta, ty, n, None)).collect())
}

fn discovered(meta: &Metadata, ty: &str, first: Option<&Value>) -> Vec<Col> {
    let Some(row) = first.and_then(Value::as_object) else { return Vec::new() };
    row.iter().filter(|(k, v)| !values::skipped(k, v)).map(|(k, v)| col(meta, ty, k, Some(v))).collect()
}

fn kinds(cols: &[Col]) -> Vec<(String, ColumnKind)> {
    cols.iter().map(|c| (c.name.clone(), c.kind)).collect()
}

fn typed(cols: &[Col], raw: &Value) -> Map<String, Value> {
    let row = raw.as_object();
    cols.iter().map(|c| (c.name.clone(), row.and_then(|r| r.get(&c.name)).map_or(Value::Null, |v| values::cell(c.kind, &c.edm, v)))).collect()
}

struct Page {
    rows: Vec<Value>,
    next: Option<String>,
}

/// v2 `d.results` (or `d` as a list, or one entity) with `d.__next`; v4 `value` with `@odata.nextLink`, or one entity.
fn page(mut body: Value) -> Option<Page> {
    let link = |v: Option<Value>| v.and_then(|v| v.as_str().map(str::to_string));
    if let Some(d) = body.get_mut("d").map(Value::take) {
        return match d {
            Value::Array(rows) => Some(Page { rows, next: None }),
            Value::Object(mut m) => match m.remove("results") {
                Some(Value::Array(rows)) => Some(Page { rows, next: link(m.remove("__next")) }),
                Some(other) => {
                    m.insert("results".into(), other);
                    Some(Page { rows: vec![Value::Object(m)], next: None })
                }
                None => Some(Page { rows: vec![Value::Object(m)], next: None }),
            },
            _ => None,
        };
    }
    let obj = body.as_object_mut()?;
    match obj.remove("value") {
        Some(Value::Array(rows)) => Some(Page { rows, next: link(obj.remove("@odata.nextLink")) }),
        Some(other) => {
            obj.insert("value".into(), other);
            obj.contains_key("@odata.context").then(|| Page { rows: vec![body], next: None })
        }
        None => obj.contains_key("@odata.context").then(|| Page { rows: vec![body], next: None }),
    }
}

/// `code` and `message` of an OData error body: v2 `{"error": {"code", "message": {"value"}}}`,
/// v4 `{"error": {"code", "message"}}`, or the XML `<error>` of either.
fn vendor_error(body: &[u8]) -> (Option<String>, Option<String>) {
    if let Ok(v) = serde_json::from_slice::<Value>(body) {
        let e = v.get("error");
        let code = e.and_then(|e| e.get("code")).and_then(|c| c.as_str().map(str::to_string).or_else(|| c.as_i64().map(|n| n.to_string())));
        let message = e.and_then(|e| e.get("message")).and_then(|m| m.as_str().or_else(|| m.get("value").and_then(Value::as_str))).map(str::to_string);
        return (code, message);
    }
    let Ok(text) = std::str::from_utf8(body) else { return (None, None) };
    let mut reader = quick_xml::Reader::from_str(text);
    let (mut stack, mut code, mut message) = (Vec::<String>::new(), String::new(), String::new());
    loop {
        let piece = match reader.read_event() {
            Ok(Event::Start(e)) => {
                stack.push(e.local_name().as_ref().to_string());
                continue;
            }
            Ok(Event::End(_)) => {
                stack.pop();
                continue;
            }
            Ok(Event::Text(t)) => t.xml_content(quick_xml::XmlVersion::Implicit1_0).into_owned(),
            Ok(Event::GeneralRef(r)) => match r.resolve_char_ref() {
                Ok(Some(c)) => c.to_string(),
                _ => match r.xml_content(quick_xml::XmlVersion::Implicit1_0).as_ref() {
                    "amp" => "&",
                    "lt" => "<",
                    "gt" => ">",
                    "quot" => "\"",
                    "apos" => "'",
                    _ => "",
                }
                .to_string(),
            },
            Ok(Event::Eof) | Err(_) => break,
            Ok(_) => continue,
        };
        match stack.as_slice() {
            [root, field] if root == "error" && field == "code" => code.push_str(&piece),
            [root, field] if root == "error" && field == "message" => message.push_str(&piece),
            _ => {}
        }
    }
    let some = |s: String| (!s.trim().is_empty()).then(|| s.trim().to_string());
    (some(code), some(message))
}

/// SAP Gateway's code for a service that is not registered or not active, answered with 403 (or 404).
const SERVICE_INACTIVE: &str = "/IWFND/MED/170";

/// The error a failed answer means, with SAP's message in `detail`. `service`: the service asked
/// for, named when Gateway says it is not active.
fn failure(cx: &Session<'_>, reply: &Reply, service: &str) -> Error {
    let (code, message) = vendor_error(&reply.body);
    let e = match reply.status {
        403 | 404 if code.as_deref() == Some(SERVICE_INACTIVE) => {
            Error::new(ErrorKind::Upstream, format!("El servicio {service} no está activo en SAP. Pide a TI que lo active (transacción /IWFND/MAINT_SERVICE).")).at(Stage::Query)
        }
        400 => Error::new(ErrorKind::Upstream, "SAP refused the statement").at(Stage::Query),
        401 => Error::new(ErrorKind::Upstream, "SAP refused the credential").at(Stage::Auth),
        403 => Error::new(ErrorKind::Upstream, "The credential has no permission for this in SAP").at(Stage::Auth),
        404 => Error::new(ErrorKind::Upstream, "SAP has no such service, entity set or entity").at(Stage::Query),
        429 => Error::new(ErrorKind::Busy, "SAP refused the run for a rate limit; try again later"),
        s => cx.upstream(format!("SAP answered {s}")),
    };
    e.with_status(reply.status).with_code(code).with_detail(message.map(|m| cx.redact(&m)))
}

fn with_client(mut url: Url, conn: &Conn<'_>) -> Url {
    if let Some(c) = &conn.client {
        if !url.query_pairs().any(|(n, _)| n == "sap-client") {
            url.query_pairs_mut().append_pair("sap-client", c);
        }
    }
    url
}

async fn metadata(cx: &Session<'_>, conn: &Conn<'_>, service: &[String]) -> Result<Arc<Metadata>> {
    let name = service.join("/");
    let key = format!("{}\n{}", conn.key, name.to_ascii_lowercase());
    if let Some(m) = conn.cache.get(&key) {
        return Ok(m);
    }
    let mut segments: Vec<&str> = service.iter().map(String::as_str).collect();
    segments.push("$metadata");
    let url = with_client(rest::join(&conn.target, &segments)?, conn);
    let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/xml"), MAX_METADATA).await?;
    if !reply.ok() {
        return Err(failure(cx, &reply, &name));
    }
    let meta = std::str::from_utf8(&reply.body).ok().and_then(Metadata::parse).ok_or_else(|| cx.upstream(format!("SAP did not answer the $metadata of {name} with an EDMX document")))?;
    let meta = Arc::new(meta);
    conn.cache.put(key, meta.clone());
    Ok(meta)
}

fn no_entity_set(meta: &Metadata, service: &str, resource: &[String]) -> Error {
    let names: Vec<&str> = meta.sets.iter().take(40).map(|s| s.name.as_str()).collect();
    let more = if meta.sets.len() > names.len() { ", …" } else { "" };
    Error::new(ErrorKind::Upstream, format!("SAP's service {service} has no entity set or navigation {}", resource.join("/")))
        .at(Stage::Query)
        .with_detail(Some(format!("Entity sets: {}{more}", names.join(", "))))
}

fn request_url(base: &Url, st: &Statement, conn: &Conn<'_>, window: Option<(u64, u64)>, order: Option<&str>) -> Url {
    let mut pairs: Vec<(&str, String)> = st.options.iter().filter(|(n, _)| window.is_none() || (n != "$top" && n != "$skip")).map(|(n, v)| (n.as_str(), v.clone())).collect();
    if let Some((top, skip)) = window {
        pairs.push(("$top", top.to_string()));
        if skip > 0 {
            pairs.push(("$skip", skip.to_string()));
        }
    }
    if let Some(o) = order {
        pairs.push(("$orderby", o.to_string()));
    }
    pairs.push(("$format", "json".into()));
    if let Some(c) = &conn.client {
        pairs.push(("sap-client", c.clone()));
    }
    let query: Vec<String> = pairs.iter().map(|(n, v)| format!("{n}={}", encode(v))).collect();
    let mut url = base.clone();
    url.set_query(Some(&query.join("&")));
    url
}

/// Reads the statement into `sink`: windows of `$top`/`$skip` of the page size (within the
/// statement's own `$top`), each followed through SAP's next-page links. The columns, and whether
/// an export stopped at its row limit.
pub(crate) async fn read(cx: &Session<'_>, conn: &Conn<'_>, text: &str, sink: &mut Sink<'_>, page_bytes: usize) -> Result<(Vec<(String, ColumnKind)>, bool)> {
    let st = parse(text, &conn.services)?;
    let meta = metadata(cx, conn, &st.service).await?;
    let service = st.service.join("/");
    let (ty, single) = entity_type(&meta, &st.resource).ok_or_else(|| no_entity_set(&meta, &service, &st.resource))?;
    let mut cols = planned(&meta, &ty, &st);
    if let Some(c) = &cols {
        sink.check_columns(&kinds(c))?;
    }
    let segments: Vec<&str> = st.service.iter().chain(&st.resource).map(String::as_str).collect();
    let base = rest::join(&conn.target, &segments)?;
    let number = |name: &str| st.option(name).and_then(|v| v.trim().parse::<u64>().ok());
    let (user_top, user_skip) = (number("$top"), number("$skip").unwrap_or(0));
    let page_size = u64::from(conn.page_size);
    let keys = meta.keys(&ty).join(",");
    let order = (!single && !keys.is_empty() && st.option("$orderby").is_none() && st.option("$apply").is_none() && user_top.is_none_or(|t| t > page_size)).then_some(keys);
    let (mut read, mut cut) = (0u64, false);
    'windows: loop {
        let mut top = page_size.min(sink.wanted());
        if let Some(t) = user_top {
            top = top.min(t.saturating_sub(read));
            if top == 0 {
                break;
            }
        }
        let window = (!single).then_some((top, user_skip + read));
        let mut next = Some(request_url(&base, &st, conn, window, order.as_deref()));
        let mut count = 0u64;
        while let Some(url) = next.take() {
            let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), page_bytes).await?;
            if !reply.ok() {
                return Err(failure(cx, &reply, &service));
            }
            let body = reply.json().ok_or_else(|| cx.upstream("SAP did not answer with JSON"))?;
            let p = page(body).ok_or_else(|| cx.upstream("SAP's answer has no rows: neither d.results nor value"))?;
            let c = cols.get_or_insert_with(|| discovered(&meta, &ty, p.rows.first()));
            let columns = kinds(c);
            if count == 0 && read == 0 {
                sink.check_columns(&columns)?;
            }
            for raw in &p.rows {
                count += 1;
                if !sink.push(&columns, typed(c, raw))? {
                    cut = true;
                    break 'windows;
                }
            }
            next = match p.next {
                Some(link) => {
                    let follow = with_client(cx.follow(&url, &link)?, conn);
                    if follow == url {
                        return Err(cx.upstream("SAP answered a next-page link to the same page"));
                    }
                    let mut follow = follow;
                    if !follow.query_pairs().any(|(n, _)| n == "$format") {
                        follow.query_pairs_mut().append_pair("$format", "json");
                    }
                    Some(follow)
                }
                None => None,
            };
        }
        read += count;
        if single || count != top {
            break;
        }
    }
    Ok((cols.as_deref().map(kinds).unwrap_or_default(), cut))
}

/// The service document of the first listed service. Without services, the OData root, which
/// SAP Gateway answers 403 or 404 after the logon: only 401 and server errors fail.
pub(crate) async fn test(cx: &Session<'_>, conn: &Conn<'_>) -> Result<String> {
    let Some(service) = conn.services.first() else {
        let url = with_client(conn.target.clone(), conn);
        let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_SERVICE_DOCUMENT).await?;
        return match reply.status {
            401 | 500.. => Err(failure(cx, &reply, "")),
            _ => Ok("SAP took the logon; list a service in the connection to test one".into()),
        };
    };
    let segments: Vec<&str> = service.split('/').chain([""]).collect();
    let mut url = with_client(rest::join(&conn.target, &segments)?, conn);
    url.query_pairs_mut().append_pair("$format", "json");
    let reply = cx.send(&|h| h.get(url.clone()).header("accept", "application/json"), MAX_SERVICE_DOCUMENT).await?;
    match reply.status {
        200..=299 => Ok(format!("SAP answered for {service}")),
        404 if vendor_error(&reply.body).0.as_deref() != Some(SERVICE_INACTIVE) => {
            Err(Error::new(ErrorKind::Upstream, format!("SAP has no service {service} at this URL")).at(Stage::Config).with_status(404).with_detail(vendor_error(&reply.body).1.map(|m| cx.redact(&m))))
        }
        _ => {
            let e = failure(cx, &reply, service);
            Err(if e.code.as_deref() == Some(SERVICE_INACTIVE) { e.at(Stage::Config) } else { e })
        }
    }
}

/// The entity sets and properties of the listed services, one namespace per service.
pub(crate) async fn schema(cx: &Session<'_>, conn: &Conn<'_>, caps: Caps) -> Result<Schema> {
    if conn.services.is_empty() {
        return Err(Error::new(ErrorKind::Unsupported, "List the services to read in the connection's services setting; their entity sets make its schema"));
    }
    let mut out = schema::Builder::new(caps, conn.services.first().cloned());
    'services: for (i, service) in conn.services.iter().enumerate() {
        if cx.remaining().is_zero() {
            out.truncate();
            break;
        }
        let segments: Vec<String> = service.split('/').map(str::to_string).collect();
        let meta = match metadata(cx, conn, &segments).await {
            Ok(m) => m,
            Err(e) if i == 0 => return Err(e),
            Err(_) => {
                out.truncate();
                continue;
            }
        };
        for set in &meta.sets {
            let columns = meta.properties(&set.ty).into_iter().map(|p| schema::Column { name: p.name.clone(), ty: p.ty.clone(), description: p.label.clone() }).collect();
            if !out.add(service, schema::Table { name: set.name.clone(), kind: "table".into(), columns, description: set.label.clone() }) {
                break 'services;
            }
        }
    }
    Ok(out.finish())
}
