//! JSON over HTTP for the SAP, Salesforce and Odoo connectors: one deadline per run, capped
//! answers, redirects refused, an OAuth2 token renewed once on a 401, next-page links kept on the
//! connection's origin, and the rows of a run or an export typed by column.

use crate::audit::redact;
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{self, ColumnKind, Ndjson};
use crate::oauth::{self, TokenCache};
use crate::run::{limit, timed_out, transport_stage, validate_rows_from, QueryResult, RunLimits, MAX_COLUMNS};
use crate::sql::push_row;
use reqwest::header::{HeaderName, HeaderValue};
use reqwest::{Client, RequestBuilder, Url};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Bytes of one answer page of an export.
pub(crate) const EXPORT_PAGE_BYTES: usize = 64 * 1024 * 1024;
/// Bytes of an error answer read for its message.
const MAX_ERROR_BODY: usize = 65_536;
/// Longest wait for an OAuth2 token.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(8);
/// Integers beyond ±(2^53 − 1) lose digits as JSON numbers; a run gives them as text.
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// How long metadata read from a connection is reused.
const CACHE_TTL: Duration = Duration::from_secs(600);
const CACHE_ENTRIES: usize = 256;

/// Metadata of connections in memory, keyed by connection and version, for `CACHE_TTL`.
pub(crate) struct Cache<T>(Mutex<HashMap<String, (Instant, Arc<T>)>>);

impl<T> Default for Cache<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T> Cache<T> {
    pub fn get(&self, key: &str) -> Option<Arc<T>> {
        let map = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        map.get(key).filter(|(at, _)| at.elapsed() < CACHE_TTL).map(|(_, v)| v.clone())
    }

    pub fn put(&self, key: String, value: Arc<T>) {
        let mut map = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        map.retain(|_, (at, _)| at.elapsed() < CACHE_TTL);
        if map.len() >= CACHE_ENTRIES {
            if let Some(oldest) = map.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                map.remove(&oldest);
            }
        }
        map.insert(key, (Instant::now(), value));
    }
}

/// An OAuth2 client-credentials grant and where its token is cached.
pub(crate) struct OAuth<'a> {
    /// `None` for a draft: a new token for each request.
    pub cache: Option<&'a TokenCache>,
    pub key: String,
    pub version: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: String,
    pub scope: Option<String>,
    pub body_auth: bool,
}

/// How a request authenticates.
pub(crate) enum Auth<'a> {
    /// Headers that do not change, such as `Authorization: Basic`.
    Fixed(Vec<(String, String)>),
    OAuth(OAuth<'a>),
}

impl Auth<'_> {
    fn renews(&self) -> bool {
        matches!(self, Auth::OAuth(_))
    }

    async fn headers(&self, http: &Client, timeout: Duration, fresh: bool) -> Result<(Vec<(String, String)>, Option<String>)> {
        let o = match self {
            Auth::Fixed(h) => return Ok((h.clone(), None)),
            Auth::OAuth(o) => o,
        };
        let req = oauth::Request { token_url: &o.token_url, client_id: &o.client_id, client_secret: &o.client_secret, scope: o.scope.as_deref(), body_auth: o.body_auth };
        let token = match o.cache {
            Some(cache) => {
                if fresh {
                    cache.forget(&o.key);
                }
                cache.token(http, &o.key, &o.version, &req, timeout).await?
            }
            None => oauth::fetch(http, &req, timeout).await?.0,
        };
        Ok((vec![("Authorization".into(), format!("Bearer {token}"))], Some(token)))
    }
}

/// What a target answered: its status and body, capped.
pub(crate) struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn json(&self) -> Option<Value> {
        serde_json::from_slice(&self.body).ok()
    }
}

/// One run, test or schema read against one connection.
pub(crate) struct Session<'a> {
    pub http: &'a Client,
    auth: Auth<'a>,
    /// "SAP", "Salesforce" or "Odoo", for messages.
    pub who: &'static str,
    origin: url::Origin,
    deadline: Instant,
    timeout: Duration,
    secrets: Mutex<Vec<String>>,
}

impl<'a> Session<'a> {
    pub fn new(http: &'a Client, auth: Auth<'a>, who: &'static str, target: &Url, timeout: Duration, secrets: Vec<String>) -> Self {
        Self { http, auth, who, origin: target.origin(), deadline: Instant::now() + timeout, timeout, secrets: Mutex::new(secrets) }
    }

    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    pub fn timed_out(&self) -> Error {
        timed_out("The query", self.timeout)
    }

    /// `text` with the credential's secrets and any token this session used removed.
    pub fn redact(&self, text: &str) -> String {
        let secrets = self.secrets.lock().unwrap_or_else(PoisonError::into_inner);
        let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
        redact(text, &refs)
    }

    pub fn upstream(&self, message: impl Into<String>) -> Error {
        Error::new(ErrorKind::Upstream, message).at(Stage::Http)
    }

    /// Sends what `build` makes with the credential's headers within the deadline. A 401 with an
    /// OAuth2 credential gets a new token and one more try. A success body over `max` bytes is a
    /// `limit` error; an error body is read up to 64 KiB.
    pub async fn send(&self, build: &(dyn Fn(&Client) -> RequestBuilder + Sync), max: usize) -> Result<Reply> {
        let mut fresh = false;
        loop {
            let remaining = self.remaining();
            if remaining.is_zero() {
                return Err(self.timed_out());
            }
            let (headers, token) = self.auth.headers(self.http, remaining.min(TOKEN_TIMEOUT), fresh).await?;
            if let Some(t) = token {
                let mut secrets = self.secrets.lock().unwrap_or_else(PoisonError::into_inner);
                if !secrets.contains(&t) {
                    secrets.push(t);
                }
            }
            let mut req = build(self.http).timeout(remaining);
            for (name, value) in &headers {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| bad_header())?;
                let mut value = HeaderValue::from_str(value).map_err(|_| bad_header())?;
                value.set_sensitive(true);
                req = req.header(name, value);
            }
            let res = req.send().await.map_err(|e| {
                if e.is_timeout() {
                    self.timed_out()
                } else {
                    Error::new(ErrorKind::Upstream, format!("Could not reach {}", self.who)).at(transport_stage(&e))
                }
            })?;
            let status = res.status().as_u16();
            if status == 401 && self.auth.renews() && !fresh {
                fresh = true;
                continue;
            }
            if (300..400).contains(&status) {
                return Err(self.upstream(format!("{} answered with a redirect, which is not followed", self.who)).with_status(status));
            }
            let ok = (200..300).contains(&status);
            let body = self.read(res, if ok { max } else { MAX_ERROR_BODY }, ok).await?;
            return Ok(Reply { status, body });
        }
    }

    async fn read(&self, mut res: reqwest::Response, max: usize, strict: bool) -> Result<Vec<u8>> {
        let mut body = Vec::new();
        loop {
            let chunk = match res.chunk().await {
                Ok(c) => c,
                Err(e) if e.is_timeout() => return Err(self.timed_out()),
                Err(_) if !strict => return Ok(body),
                Err(_) => return Err(self.upstream(format!("{} cut the answer short", self.who))),
            };
            let Some(chunk) = chunk else { return Ok(body) };
            if body.len() + chunk.len() > max {
                if !strict {
                    return Ok(body);
                }
                return Err(limit(format!("An answer of {} is larger than {max} bytes", self.who)));
            }
            body.extend_from_slice(&chunk);
        }
    }

    /// The next-page link `link` of an answer to `base`. A link to another origin is read from the
    /// connection's origin, with the same path and query: servers behind a proxy write their own host.
    pub fn follow(&self, base: &Url, link: &str) -> Result<Url> {
        let mut url = base.join(link).map_err(|_| self.upstream(format!("{}'s next-page link is not a URL", self.who)))?;
        if url.origin() != self.origin {
            let url::Origin::Tuple(scheme, host, port) = &self.origin else {
                return Err(self.upstream(format!("{}'s next-page link cannot be followed", self.who)));
            };
            let rebased = url.set_scheme(scheme).is_ok() && url.set_host(Some(&host.to_string())).is_ok() && url.set_port(Some(*port)).is_ok();
            if !rebased || url.origin() != self.origin {
                return Err(self.upstream(format!("{}'s next-page link cannot be followed", self.who)));
            }
        }
        Ok(url)
    }
}

fn bad_header() -> Error {
    Error::new(ErrorKind::Credential, "The credential cannot be sent as a request header").at(Stage::Credential)
}

/// Where the rows of a run or an export go.
pub(crate) enum Sink<'a> {
    Run { rows: Vec<Value>, bytes: usize, limits: RunLimits },
    Export(&'a mut Ndjson),
}

impl Sink<'_> {
    pub fn run(limits: RunLimits) -> Self {
        Sink::Run { rows: Vec::new(), bytes: 0, limits }
    }

    /// Rows still wanted, one past the limit: a run then knows it went over, an export that it was cut.
    pub fn wanted(&self) -> u64 {
        match self {
            Sink::Run { rows, limits, .. } => limits.max_rows.saturating_add(1).saturating_sub(rows.len()) as u64,
            Sink::Export(out) => out.max_rows.saturating_add(1).saturating_sub(out.rows),
        }
        .max(1)
    }

    /// Refuses more columns than a run takes.
    pub fn check_columns(&self, columns: &[(String, ColumnKind)]) -> Result<()> {
        if matches!(self, Sink::Run { .. }) && columns.len() > MAX_COLUMNS {
            return Err(limit(format!("A row has more than {MAX_COLUMNS} columns")));
        }
        export::unique(columns)
    }

    /// Adds a row whose values are in run form (see `rest` value helpers). False when an export
    /// is full: the row is not written and the export is cut.
    pub fn push(&mut self, columns: &[(String, ColumnKind)], mut row: Map<String, Value>) -> Result<bool> {
        match self {
            Sink::Run { rows, bytes, limits } => {
                push_row(rows, bytes, row, limits)?;
                Ok(true)
            }
            Sink::Export(out) => {
                if out.full() {
                    return Ok(false);
                }
                let typed = columns.iter().map(|(n, k)| (n.clone(), export::cell(*k, row.remove(n).unwrap_or(Value::Null)))).collect();
                out.write(&typed)?;
                Ok(true)
            }
        }
    }

    /// The rows of a run, checked as any run's rows are.
    pub fn result(self) -> Result<QueryResult> {
        match self {
            Sink::Run { rows, limits, .. } => validate_rows_from(Value::Array(rows), &limits, "The query"),
            Sink::Export(_) => Ok(QueryResult { rows: Vec::new() }),
        }
    }
}

/// A number, from a JSON number or a numeric text; `null` otherwise.
pub(crate) fn number(v: &Value) -> Value {
    let f = match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    f.filter(|f| f.is_finite()).and_then(serde_json::Number::from_f64).map_or(Value::Null, Value::Number)
}

/// A whole number: within ±(2^53 − 1) a JSON number, beyond it its text; `null` when not whole.
pub(crate) fn integer(v: &Value) -> Value {
    let n = match v {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().filter(|f| f.fract() == 0.0 && f.abs() < 9.2e18).map(|f| f as i64)),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    };
    match n {
        Some(i) if (-SAFE_INTEGER..=SAFE_INTEGER).contains(&i) => Value::from(i),
        Some(i) => Value::String(i.to_string()),
        None => Value::Null,
    }
}

pub(crate) fn boolean(v: &Value) -> Value {
    match v {
        Value::Bool(b) => Value::Bool(*b),
        Value::String(s) if s == "true" || s == "false" => Value::Bool(s == "true"),
        _ => Value::Null,
    }
}

/// An instant as ISO-8601 UTC text, with fractional seconds only when present.
pub(crate) fn utc(t: chrono::DateTime<chrono::Utc>) -> Value {
    Value::String(t.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true))
}

/// A datetime text with an offset (`Z`, `+00:00` or `+0000`) or without one (read as UTC), to ISO-8601 UTC.
pub(crate) fn datetime_text(s: &str) -> Option<Value> {
    let s = s.trim();
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(utc(t.with_timezone(&chrono::Utc)));
    }
    if let Ok(t) = chrono::DateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f%z") {
        return Some(utc(t.with_timezone(&chrono::Utc)));
    }
    ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M"]
        .iter()
        .find_map(|f| chrono::NaiveDateTime::parse_from_str(s, f).ok())
        .map(|t| utc(t.and_utc()))
}

/// `YYYY-MM-DD`, also the date part of a datetime text.
pub(crate) fn date_text(s: &str) -> Option<Value> {
    let s = s.trim();
    let head = s.get(..10)?;
    chrono::NaiveDate::parse_from_str(head, "%Y-%m-%d").ok()?;
    (s.len() == 10 || s.as_bytes()[10] == b'T' || s.as_bytes()[10] == b' ').then(|| Value::String(head.to_string()))
}

/// A value nested below a column, as JSON text.
pub(crate) fn json_text(v: &Value) -> Value {
    match v {
        Value::Null => Value::Null,
        Value::String(s) => Value::String(s.clone()),
        other => Value::String(other.to_string()),
    }
}

/// A connection URL joined with `segments`, each one encoded path segment.
pub(crate) fn join(base: &Url, segments: &[&str]) -> Result<Url> {
    let mut url = base.clone();
    url.set_query(None);
    url.path_segments_mut().map_err(|_| Error::invalid("The connection URL cannot take a path").at(Stage::Config))?.pop_if_empty().extend(segments);
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn values_take_their_column_form() {
        assert_eq!(number(&json!("12.300")), json!(12.3));
        assert_eq!(number(&json!("1.5E+01")), json!(15.0));
        assert_eq!(number(&json!("x")), Value::Null);
        assert_eq!(integer(&json!("0042")), json!(42));
        assert_eq!(integer(&json!("9007199254740993")), json!("9007199254740993"));
        assert_eq!(integer(&json!(3.0)), json!(3));
        assert_eq!(integer(&json!(3.5)), Value::Null);
        assert_eq!(boolean(&json!("true")), json!(true));
        assert_eq!(datetime_text("2026-01-02T03:04:05.000+0000"), Some(json!("2026-01-02T03:04:05Z")));
        assert_eq!(datetime_text("2026-01-02T03:04:05-03:00"), Some(json!("2026-01-02T06:04:05Z")));
        assert_eq!(datetime_text("2026-01-02 03:04:05"), Some(json!("2026-01-02T03:04:05Z")));
        assert_eq!(datetime_text("2026-01-02T03:04:05.25"), Some(json!("2026-01-02T03:04:05.250Z")));
        assert_eq!(datetime_text("ayer"), None);
        assert_eq!(date_text("2026-01-02"), Some(json!("2026-01-02")));
        assert_eq!(date_text("2026-01-02T00:00:00"), Some(json!("2026-01-02")));
        assert_eq!(date_text("2026-13-02"), None);
        assert_eq!(json_text(&json!([1, 2])), json!("[1,2]"));
    }
}
