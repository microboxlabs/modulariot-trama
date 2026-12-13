//! Runs a stored HTTP_GET operation within the documented limits and returns
//! flat rows. Nothing the target sent reaches an error message.

use crate::credentials::{header_problem, Resolved};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::operations::Paging;
use crate::parse::text_fits;
use crate::test_connection::apply;
use reqwest::{Client, Url};
use serde::Serialize;
use serde_json::{Map, Value};
use std::time::Duration;

pub const MAX_ROWS: usize = 5_000;
pub const MAX_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_COLUMNS: usize = 100;
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
pub const MAX_TIMEOUT: Duration = Duration::from_secs(120);
pub const MAX_CONCURRENT: usize = 8;
const MAX_LIST: usize = 100;
/// Pages one paged run reads at most.
pub const MAX_PAGES: u32 = 10;
/// The rows of all pages of a paged run take at most this many times the byte limit; each page, the limit.
pub const PAGED_BYTES: usize = 4;
/// Characters a GeoJSON geometry cell may hold, coordinates rounded to 6 decimals (about 0.1 m).
pub const MAX_GEOMETRY: usize = 65_536;
const GEOMETRY_TYPES: [&str; 6] = ["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon"];
/// Header names an operation may send; they come from the credential only.
pub const ALLOWED_HEADERS: [&str; 3] = ["authorization", "x-api-key", "apikey"];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RunLimits {
    pub max_rows: usize,
    pub max_bytes: usize,
    pub timeout: Duration,
}

impl Default for RunLimits {
    fn default() -> Self {
        Self { max_rows: MAX_ROWS, max_bytes: MAX_BYTES, timeout: DEFAULT_TIMEOUT }
    }
}

impl RunLimits {
    fn check(&self) -> Result<()> {
        let ok = (1..=MAX_ROWS).contains(&self.max_rows)
            && (1..=MAX_BYTES).contains(&self.max_bytes)
            && !self.timeout.is_zero()
            && self.timeout <= MAX_TIMEOUT;
        ok.then_some(()).ok_or_else(|| Error::invalid("Limits must be within 5,000 rows, 2 MiB and 120 seconds"))
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct QueryResult {
    pub rows: Vec<Map<String, Value>>,
}

/// Rows another engine read, held to the row, byte and column limits of a SQL run.
pub fn rows_within(rows: Vec<Map<String, Value>>, limits: &RunLimits) -> Result<QueryResult> {
    let (mut out, mut bytes) = (Vec::new(), 0usize);
    for row in rows {
        crate::sql::push_row(&mut out, &mut bytes, row, limits)?;
    }
    validate_rows_from(Value::Array(out), limits, "The statement")
}

fn upstream(message: &str, status: Option<u16>) -> Error {
    let e = Error::new(ErrorKind::Upstream, message).at(Stage::Http);
    match status {
        Some(s) => e.with_status(s),
        None => e,
    }
}

pub(crate) fn limit(message: impl Into<String>) -> Error {
    Error::new(ErrorKind::Limit, message).at(Stage::Limit)
}

/// `who` is the subject of the message, such as "The target" or "The statement".
pub(crate) fn timed_out(who: &str, after: Duration) -> Error {
    Error::new(ErrorKind::Limit, format!("{who} did not finish within {} seconds", after.as_secs())).at(Stage::Timeout)
}

/// The stage a request error belongs to, from its source chain.
pub(crate) fn transport_stage(e: &(dyn std::error::Error + 'static)) -> Stage {
    let mut text = String::new();
    let mut cur = Some(e);
    while let Some(err) = cur {
        text.push_str(&err.to_string().to_ascii_lowercase());
        text.push(' ');
        cur = err.source();
    }
    if text.contains("dns error") || text.contains("failed to lookup") || text.contains("nodename nor servname") {
        Stage::Dns
    } else if text.contains("certificate") || text.contains("tls") || text.contains("handshake") || text.contains("ssl") {
        Stage::Tls
    } else {
        Stage::Tcp
    }
}

fn is_geometry_map(m: &Map<String, Value>) -> bool {
    m.get("type").and_then(Value::as_str).is_some_and(|t| GEOMETRY_TYPES.contains(&t)) && m.get("coordinates").is_some_and(Value::is_array)
}

fn is_geometry(v: &Value) -> bool {
    v.as_object().is_some_and(is_geometry_map)
}

/// A GeoJSON geometry as `leaf` writes it: up to MAX_GEOMETRY characters.
fn geometry_text(s: &str) -> bool {
    s.len() <= MAX_GEOMETRY * 4
        && s.chars().count() <= MAX_GEOMETRY
        && s.starts_with("{\"type\":\"")
        && serde_json::from_str::<Value>(s).is_ok_and(|v| is_geometry(&v))
}

fn round6(v: Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().and_then(|f| serde_json::Number::from_f64((f * 1e6).round() / 1e6)).map_or(Value::Number(n), Value::Number),
        Value::Array(items) => Value::Array(items.into_iter().map(round6).collect()),
        other => other,
    }
}

fn flat(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::String(s) => text_fits(s) || geometry_text(s),
        Value::Array(items) => items.len() <= MAX_LIST && items.iter().all(|i| !matches!(i, Value::Array(_) | Value::Object(_)) && flat(i)),
        Value::Object(_) => false,
    }
}

/// How an answer becomes rows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Answer<'a> {
    /// A JSON array of flat objects, as PostgREST sends.
    Rows,
    /// See `shape`; the dot path to the rows, if any.
    Shaped(Option<&'a str>),
}

/// The value at the dot path `rows` (the whole answer without one); an object
/// there is one row. Each row's object values other than GeoJSON geometries
/// become `column.field` columns;
/// a value below that, or a list holding objects or lists, becomes its JSON
/// text, or null when the text is over 2,048 characters; a GeoJSON geometry
/// keeps `type` and `coordinates` (rounded to 6 decimals) up to MAX_GEOMETRY
/// characters. A text that is a hex WKB or EWKB 2D point also gives
/// `column.lon` and `column.lat`.
pub fn shape(body: Value, rows: Option<&str>) -> Result<Value> {
    let mut v = body;
    if let Some(path) = rows {
        for key in path.split('.') {
            v = match v {
                Value::Object(mut m) => m.remove(key).ok_or_else(|| upstream(&format!("The answer has no \"{path}\""), None))?,
                _ => return Err(upstream(&format!("The answer has no \"{path}\""), None)),
            };
        }
    }
    let items = match v {
        Value::Array(items) => items,
        Value::Object(o) => vec![Value::Object(o)],
        Value::Null => vec![],
        _ => return Err(upstream("The answer is not a list of rows or one object", None)),
    };
    Ok(Value::Array(items.into_iter().map(|item| match item {
        Value::Object(row) => Value::Object(flatten(row)),
        other => other,
    }).collect()))
}

fn flatten(row: Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let mut put = |key: String, v: Value| {
        if let Some((lon, lat)) = v.as_str().and_then(wkb_point) {
            out.insert(format!("{key}.lon"), lon.into());
            out.insert(format!("{key}.lat"), lat.into());
        }
        out.insert(key, leaf(v));
    };
    for (key, value) in row {
        match value {
            Value::Object(inner) if !is_geometry_map(&inner) => {
                for (field, v) in inner {
                    put(format!("{key}.{field}"), v);
                }
            }
            other => put(key, other),
        }
    }
    out
}

/// Longitude and latitude of a hex WKB point, with or without an SRID (EWKB).
pub fn wkb_point(hex: &str) -> Option<(f64, f64)> {
    if !(hex.len() == 42 || hex.len() == 50) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bytes: Vec<u8> = (0..hex.len()).step_by(2).filter_map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok()).collect();
    let le = match bytes[0] {
        1 => true,
        0 => false,
        _ => return None,
    };
    let word = |i: usize| -> [u8; 4] { bytes[i..i + 4].try_into().unwrap_or_default() };
    let kind = if le { u32::from_le_bytes(word(1)) } else { u32::from_be_bytes(word(1)) };
    let start = if kind & 0x2000_0000 != 0 { 9 } else { 5 };
    if kind & !0x2000_0000 != 1 || bytes.len() != start + 16 {
        return None;
    }
    let num = |i: usize| -> f64 {
        let b: [u8; 8] = bytes[i..i + 8].try_into().unwrap_or_default();
        if le { f64::from_le_bytes(b) } else { f64::from_be_bytes(b) }
    };
    let (lon, lat) = (num(start), num(start + 8));
    (lon.is_finite() && lat.is_finite() && lon.abs() <= 180.0 && lat.abs() <= 90.0).then_some((lon, lat))
}

fn leaf(v: Value) -> Value {
    let nested = match &v {
        Value::Object(_) => true,
        Value::Array(items) => items.len() > MAX_LIST || items.iter().any(|i| matches!(i, Value::Array(_) | Value::Object(_))),
        _ => false,
    };
    if !nested {
        return v;
    }
    if is_geometry(&v) {
        let Value::Object(mut g) = v else { return Value::Null };
        let kind = g.remove("type").unwrap_or(Value::Null);
        let coordinates = round6(g.remove("coordinates").unwrap_or(Value::Null));
        let text = serde_json::json!({ "type": kind, "coordinates": coordinates }).to_string();
        return if text.chars().count() <= MAX_GEOMETRY { Value::String(text) } else { Value::Null };
    }
    let text = v.to_string();
    if text_fits(&text) { Value::String(text) } else { Value::Null }
}

pub fn validate_rows(body: Value, limits: &RunLimits) -> Result<QueryResult> {
    validate_rows_from(body, limits, "The target")
}

/// `source` names who produced the rows in messages, such as "The target" or "The statement".
pub fn validate_rows_from(body: Value, limits: &RunLimits, source: &str) -> Result<QueryResult> {
    let Value::Array(items) = body else {
        return Err(upstream(&format!("{source} did not answer with a list of rows"), None));
    };
    if items.len() > limits.max_rows {
        return Err(limit(format!("The answer has more than {} rows", limits.max_rows)));
    }
    let mut rows = Vec::with_capacity(items.len());
    for item in items {
        let Value::Object(row) = item else {
            return Err(upstream("A row is not an object", None));
        };
        if row.len() > MAX_COLUMNS {
            return Err(limit(format!("A row has more than {MAX_COLUMNS} columns")));
        }
        if let Some((column, _)) = row.iter().find(|(_, v)| !flat(v)) {
            return Err(Error::new(
                ErrorKind::Upstream,
                format!("Column \"{column}\" holds an object, a nested list or text over 2,048 characters; return flat values only"),
            )
            .at(Stage::Query));
        }
        rows.push(row);
    }
    let result = QueryResult { rows };
    if serde_json::to_vec(&result).map_or(true, |b| b.len() > limits.max_bytes) {
        return Err(limit(format!("The answer is larger than {} bytes", limits.max_bytes)));
    }
    Ok(result)
}

fn check_credential(credential: &Resolved, declared: &[&str]) -> Result<()> {
    if !matches!(credential, Resolved::None | Resolved::HttpAuth { .. }) {
        return Err(Error::new(ErrorKind::Credential, "This kind of credential cannot be sent with an HTTP operation").at(Stage::Credential));
    }
    if let Resolved::HttpAuth { headers, query, custom } = credential {
        for (name, _) in headers {
            let problem = if *custom {
                header_problem(name)
            } else {
                (!ALLOWED_HEADERS.contains(&name.to_ascii_lowercase().as_str()))
                    .then(|| format!("An API-key credential sends only the authorization, x-api-key and apikey headers; this one uses \"{name}\". Use a custom-header credential."))
            };
            if let Some(p) = problem {
                return Err(Error::new(ErrorKind::Credential, p).at(Stage::Credential));
            }
        }
        if let Some((name, _)) = query.iter().find(|(n, _)| declared.contains(&n.as_str())) {
            return Err(Error::invalid(format!("The credential and the operation both use the query parameter \"{name}\"")));
        }
    }
    Ok(())
}

/// One GET within `limits`: the answer as JSON.
async fn get_json(http: &Client, mut url: Url, credential: &Resolved, limits: &RunLimits) -> Result<Value> {
    let headers =
        apply(&mut url, credential).ok_or_else(|| Error::new(ErrorKind::Credential, "The credential cannot be sent as a request header").at(Stage::Credential))?;
    let mut req = http
        .get(url)
        .header("accept", "application/json")
        .header("cache-control", "no-store")
        .header("prefer", "count=exact")
        .timeout(limits.timeout);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let mut res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            timed_out("The target", limits.timeout)
        } else {
            let stage = transport_stage(&e);
            Error::new(ErrorKind::Upstream, "Could not reach the target").at(stage)
        }
    })?;
    let status = res.status();
    if status.is_redirection() {
        return Err(upstream("The target answered with a redirect, which is not followed", Some(status.as_u16())));
    }
    if status == 401 || status == 403 {
        return Err(upstream("The target refused the credential", Some(status.as_u16())).at(Stage::Auth));
    }
    if !status.is_success() || status == 206 {
        return Err(upstream(&format!("The target answered {}", status.as_u16()), Some(status.as_u16())));
    }
    let range = res.headers().get("content-range").map(|v| v.to_str().unwrap_or("?").to_string());
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| {
        if e.is_timeout() {
            timed_out("The target", limits.timeout)
        } else {
            upstream("The target cut the answer short", None)
        }
    })? {
        if body.len() + chunk.len() > limits.max_bytes {
            return Err(limit(format!("The answer is larger than {} bytes", limits.max_bytes)));
        }
        body.extend_from_slice(&chunk);
    }
    let json: Value = serde_json::from_slice(&body).map_err(|_| upstream("The target did not answer with JSON", None))?;
    if let Some(range) = range {
        let count = json.as_array().map(Vec::len);
        let expected = match count {
            Some(0) => "*/0".to_string(),
            Some(n) => format!("0-{}/{n}", n - 1),
            None => String::new(),
        };
        if range != expected {
            return Err(limit("The target returned only part of the rows (Content-Range); narrow the operation"));
        }
    }
    Ok(json)
}

pub async fn execute(http: &Client, url: Url, declared: &[&str], credential: &Resolved, limits: RunLimits, answer: Answer<'_>) -> Result<QueryResult> {
    limits.check()?;
    check_credential(credential, declared)?;
    let work = async {
        let json = get_json(http, url, credential, &limits).await?;
        match answer {
            Answer::Rows => validate_rows(json, &limits),
            Answer::Shaped(rows) => validate_rows(shape(json, rows)?, &limits),
        }
    };
    match tokio::time::timeout(limits.timeout, work).await {
        Ok(r) => r,
        Err(_) => Err(timed_out("The target", limits.timeout)),
    }
}

/// Reads pages `first`, `first + 1`, … of a shaped answer, adding `paging.page` and `paging.size` to the
/// query, until a page has fewer than `page_size` rows. At most MAX_PAGES pages and `limits.max_rows`
/// rows; each page within `limits.max_bytes` and all of them within PAGED_BYTES times it; one time limit for all.
pub async fn execute_paged(http: &Client, url: Url, declared: &[&str], credential: &Resolved, limits: RunLimits, rows: Option<&str>, paging: &Paging) -> Result<QueryResult> {
    limits.check()?;
    check_credential(credential, declared)?;
    if declared.contains(&paging.page.as_str()) || declared.contains(&paging.size.as_str()) {
        return Err(Error::invalid("\"paging\" uses a parameter name the operation declares"));
    }
    let work = async {
        let first = paging.first.unwrap_or(0);
        let mut all = Vec::new();
        let mut bytes = 0usize;
        for page in first..first + MAX_PAGES {
            let mut u = url.clone();
            u.query_pairs_mut().append_pair(&paging.page, &page.to_string()).append_pair(&paging.size, &paging.page_size.to_string());
            let json = get_json(http, u, credential, &limits).await?;
            let got = validate_rows(shape(json, rows)?, &limits)?.rows;
            let n = got.len();
            bytes += serde_json::to_vec(&got).map_or(usize::MAX, |b| b.len());
            all.extend(got);
            if all.len() > limits.max_rows {
                return Err(limit(format!("The answer has more than {} rows", limits.max_rows)));
            }
            if bytes > limits.max_bytes.saturating_mul(PAGED_BYTES) {
                return Err(limit(format!("The pages are larger than {} bytes", limits.max_bytes.saturating_mul(PAGED_BYTES))));
            }
            if n < paging.page_size as usize {
                return Ok(QueryResult { rows: all });
            }
        }
        Err(limit(format!("The answer has more than {MAX_PAGES} pages of {} rows", paging.page_size)))
    };
    match tokio::time::timeout(limits.timeout, work).await {
        Ok(r) => r,
        Err(_) => Err(timed_out("The target", limits.timeout)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_flat_rows_only() {
        let l = RunLimits::default();
        assert_eq!(validate_rows(json!([{ "a": 1, "b": "x", "c": null, "d": [1, "y", true] }]), &l).unwrap().rows.len(), 1);
        assert!(validate_rows(json!([{ "a": { "b": 1 } }]), &l).is_err());
        assert!(validate_rows(json!([{ "a": [[1]] }]), &l).is_err());
        assert!(validate_rows(json!([{ "a": "x".repeat(2049) }]), &l).is_err());
        assert!(validate_rows(json!([1]), &l).is_err());
        assert!(validate_rows(json!({ "rows": [] }), &l).is_err());
    }

    #[test]
    fn shapes_nested_answers_into_flat_rows() {
        let l = RunLimits::default();
        let body = json!([{ "id": "A", "signal": { "state": "offline", "silence_s": 90 }, "sensors": { "acceleration": { "x": 1 } }, "symptoms": [{ "n": 1 }], "tags": ["a"] }]);
        let rows = validate_rows(shape(body, None).unwrap(), &l).unwrap().rows;
        assert_eq!(serde_json::Value::Object(rows[0].clone()), json!({ "id": "A", "signal.state": "offline", "signal.silence_s": 90, "sensors.acceleration": "{\"x\":1}", "symptoms": "[{\"n\":1}]", "tags": ["a"] }));
        let point = shape(json!([{ "location": "0101000020E610000000000000008051C000000000008040C0" }]), None).unwrap();
        assert_eq!(point, json!([{ "location.lon": -70.0, "location.lat": -33.0, "location": "0101000020E610000000000000008051C000000000008040C0" }]));
        assert_eq!(wkb_point("010100000000000000008051C000000000008040C0"), Some((-70.0, -33.0)));
        let hex = |f: f64| f.to_le_bytes().iter().map(|b| format!("{b:02X}")).collect::<String>();
        assert_eq!(wkb_point(&format!("0101000000{}{}", hex(10.0), hex(-100.0))), None, "latitude out of range");
        assert_eq!(wkb_point("0102000020E610000000000000008051C000000000008040C0"), None, "not a point");
        assert_eq!(wkb_point("not hex"), None);
        let one = shape(json!({ "state": "online" }), None).unwrap();
        assert_eq!(one, json!([{ "state": "online" }]));
        assert_eq!(shape(json!({ "data": { "items": [{ "a": 1 }] } }), Some("data.items")).unwrap(), json!([{ "a": 1 }]));
        assert!(shape(json!({ "data": [] }), Some("rows")).is_err());
        assert!(shape(json!(5), None).is_err());
        let big = json!([{ "a": [{ "t": "x".repeat(3000) }] }]);
        assert_eq!(shape(big, None).unwrap(), json!([{ "a": null }]));
    }

    #[test]
    fn keeps_long_geometries_rounded_and_refuses_other_long_text() {
        let l = RunLimits::default();
        let ring: Vec<Value> = (0..200).map(|i| json!([-70.123456789 + f64::from(i) * 1e-4, -33.987654321])).collect();
        let body = json!([{ "id": "g", "geojson": { "type": "Feature", "properties": { "shape": "circle" }, "geometry": { "type": "Polygon", "coordinates": [ring] } } }]);
        let rows = validate_rows(shape(body, None).unwrap(), &l).unwrap().rows;
        let text = rows[0]["geojson.geometry"].as_str().unwrap();
        assert!(text.len() > 2048, "a geometry may pass the text limit");
        assert!(text.starts_with("{\"type\":\"Polygon\",\"coordinates\":[[[-70.123457,-33.987654]"));
        assert_eq!(rows[0]["geojson.properties"], json!("{\"shape\":\"circle\"}"));
        let huge: Vec<Value> = (0..8000).map(|i| json!([-70.123456 + f64::from(i) * 1e-6, -33.654321])).collect();
        assert_eq!(shape(json!([{ "g": { "type": "LineString", "coordinates": huge } }]), None).unwrap(), json!([{ "g": null }]));
        assert_eq!(shape(json!([{ "g": { "type": "Point", "coordinates": [1.0, 2.0] } }]), None).unwrap(), json!([{ "g": "{\"type\":\"Point\",\"coordinates\":[1.0,2.0]}" }]));
        let fake = format!("{{\"type\":\"Polygon\",\"x\":\"{}\"}}", "y".repeat(3000));
        assert!(validate_rows(json!([{ "a": fake }]), &l).is_err(), "only real geometries pass");
    }

    #[test]
    fn enforces_row_column_and_byte_limits() {
        let few = RunLimits { max_rows: 2, ..Default::default() };
        assert_eq!(validate_rows(json!([{}, {}, {}]), &few).unwrap_err().kind, ErrorKind::Limit);
        let wide: Map<String, Value> = (0..101).map(|i| (format!("c{i}"), json!(i))).collect();
        assert_eq!(validate_rows(json!([wide]), &RunLimits::default()).unwrap_err().kind, ErrorKind::Limit);
        let small = RunLimits { max_bytes: 20, ..Default::default() };
        assert_eq!(validate_rows(json!([{ "a": "0123456789" }]), &small).unwrap_err().kind, ErrorKind::Limit);
        assert!(RunLimits { max_rows: 5_001, ..Default::default() }.check().is_err());
        assert!(RunLimits { timeout: Duration::from_secs(121), ..Default::default() }.check().is_err());
        assert!(RunLimits { timeout: Duration::from_secs(120), ..Default::default() }.check().is_ok());
    }
}
