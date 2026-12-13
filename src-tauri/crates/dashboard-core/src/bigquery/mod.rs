//! BigQuery through its REST API (v2). A dry run admits only one SELECT; the
//! run is jobs.query, then jobs.getQueryResults until the run's deadline, when
//! the job is cancelled. Parameters are named (`@name`), never text.

mod auth;
mod values;
#[cfg(test)]
mod tests;

pub(crate) use auth::{grant, key_version, ServiceAccount};

use crate::audit::redact;
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{self, ColumnKind, Ndjson};
use crate::operations::ParameterType;
use crate::run::{limit, timed_out, transport_stage, validate_rows_from, QueryResult, RunLimits};
use crate::sql::{push_row, Catalog, CatalogRow};
use reqwest::{Client, Method, Response, Url};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const API: &str = "https://bigquery.googleapis.com";
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// Board queries one BigQuery connection runs at once.
pub const CONCURRENCY: usize = 4;
const MAX_VERDICTS: usize = 512;
const MAX_ERROR_BODY: usize = 65_536;
/// A page of BigQuery's answer may hold this many times the run's byte limit: its JSON is wordier than the rows.
const ANSWER_FACTOR: usize = 4;
const MAX_POLL: Duration = Duration::from_secs(10);
const CANCEL_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_DATASETS: usize = 50;
const CATALOG_BYTES: usize = 32 * 1024 * 1024;
/// Rows of one page of an export, and the bytes its rows may take (its answer may take `ANSWER_FACTOR` times that).
const EXPORT_PAGE: usize = 10_000;
const EXPORT_PAGE_BYTES: usize = 16 * 1024 * 1024;

/// Where the API and the token service are. Fixed in production; tests point them at a fake server.
#[derive(Clone, Debug)]
pub(crate) struct Endpoints {
    pub api: String,
    pub token: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self { api: API.into(), token: TOKEN_URL.into() }
    }
}

#[derive(Default)]
pub(crate) struct BigQuery {
    pub endpoints: Endpoints,
    /// Connection and statement texts a dry run found to be one SELECT.
    verdicts: Mutex<HashSet<String>>,
}

/// One connection, ready to call: its project, default dataset and token.
pub(crate) struct Target {
    pub project: String,
    pub dataset: String,
    pub token: String,
    pub cap_bytes: u64,
    /// The connection and its version, for the dry-run cache.
    pub key: String,
}

/// A statement with named parameters: each declared name, its type and value (`None` binds a typed NULL).
pub(crate) struct Named {
    pub text: String,
    pub params: Vec<(String, ParameterType, Option<Value>)>,
}

/// What one run may use: time, rows and bytes.
struct Ctx<'a> {
    http: &'a Client,
    token: &'a str,
    cap_gb: u64,
    timeout: Duration,
    deadline: Instant,
    max_rows: usize,
    max_bytes: usize,
    statement: Option<&'a str>,
}

impl<'a> Ctx<'a> {
    fn new(http: &'a Client, t: &'a Target, timeout: Duration) -> Self {
        let deadline = Instant::now() + timeout;
        Self { http, token: &t.token, cap_gb: t.cap_bytes / 1_000_000_000, timeout, deadline, max_rows: crate::run::MAX_ROWS, max_bytes: crate::run::MAX_BYTES, statement: None }
    }

    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    fn timed_out(&self) -> Error {
        timed_out("The statement", self.timeout)
    }
}

fn upstream(message: &str) -> Error {
    Error::new(ErrorKind::Upstream, message).at(Stage::Http)
}

fn over_cap(gb: u64) -> Error {
    Error::new(ErrorKind::Limit, format!("The query would bill more than this connection's cap of {gb} GB; read fewer columns or rows, or raise the cap in the connection")).at(Stage::Limit)
}

/// The 1-based character of BigQuery's `[line:column]` in `statement`.
fn position(statement: &str, message: &str) -> Option<u32> {
    let start = message.rfind('[')?;
    let (line, column) = message[start + 1..].split_once(']')?.0.split_once(':')?;
    let (line, column): (usize, usize) = (line.parse().ok()?, column.parse().ok()?);
    let before: usize = statement.split('\n').take(line.checked_sub(1)?).map(|l| l.chars().count() + 1).sum();
    u32::try_from(before + column).ok()
}

fn by_status(status: u16) -> Error {
    match status {
        401 => Error::new(ErrorKind::Upstream, "BigQuery refused the credential").at(Stage::Auth),
        403 => Error::new(ErrorKind::Upstream, "The credential has no permission for this in BigQuery").at(Stage::Auth),
        400 | 404 => Error::new(ErrorKind::Upstream, "BigQuery refused the statement").at(Stage::Query),
        s => upstream(&format!("BigQuery answered {s}")),
    }
}

/// An error answer of the API, by its reason and then its status. The message goes to `detail`, secrets removed.
fn api_error(status: u16, body: &Value, cx: &Ctx) -> Error {
    let reason = body.pointer("/error/errors/0/reason").and_then(Value::as_str).unwrap_or_default();
    let detail = body.pointer("/error/message").and_then(Value::as_str).map(|m| redact(m, &[cx.token]));
    let e = match reason {
        "bytesBilledLimitExceeded" => over_cap(cx.cap_gb),
        "quotaExceeded" | "rateLimitExceeded" | "jobRateLimitExceeded" => Error::new(ErrorKind::Busy, "BigQuery refused the run for a quota or rate limit; try again later"),
        "timeout" | "stopped" => cx.timed_out(),
        _ => by_status(status),
    };
    let at = match (e.stage, cx.statement, detail.as_deref()) {
        (Some(Stage::Query), Some(st), Some(d)) => position(st, d),
        _ => None,
    };
    let code = (!reason.is_empty()).then(|| reason.to_string());
    e.with_status(status).with_code(code).with_detail(detail).with_position(at)
}

async fn read_capped(mut res: Response, max: usize, cx: &Ctx<'_>) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let chunk = res.chunk().await.map_err(|e| if e.is_timeout() { cx.timed_out() } else { upstream("BigQuery cut the answer short") })?;
        let Some(chunk) = chunk else { return Ok(body) };
        if body.len() + chunk.len() > max {
            return Err(limit(format!("The answer is larger than {} bytes", cx.max_bytes)));
        }
        body.extend_from_slice(&chunk);
    }
}

/// One API request within the run's deadline: the JSON answer, or the error it means.
async fn call(cx: &Ctx<'_>, method: Method, url: Url, body: Option<&Value>) -> Result<Value> {
    let remaining = cx.remaining();
    if remaining.is_zero() {
        return Err(cx.timed_out());
    }
    let mut req = cx.http.request(method, url).bearer_auth(cx.token).header("accept", "application/json").timeout(remaining);
    if let Some(b) = body {
        req = req.header("content-type", "application/json").body(b.to_string());
    }
    let res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            cx.timed_out()
        } else {
            Error::new(ErrorKind::Upstream, "Could not reach BigQuery").at(transport_stage(&e))
        }
    })?;
    let status = res.status();
    if status.is_success() {
        let bytes = read_capped(res, cx.max_bytes.saturating_mul(ANSWER_FACTOR), cx).await?;
        return serde_json::from_slice(&bytes).map_err(|_| upstream("BigQuery did not answer with JSON"));
    }
    let answer = read_capped(res, MAX_ERROR_BODY, cx).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    Err(api_error(status.as_u16(), &answer, cx))
}

/// The settings jobs.query and a query job's configuration share.
fn query_config(t: &Target, text: &str, params: &[(String, ParameterType, Option<Value>)]) -> serde_json::Map<String, Value> {
    let body = json!({
        "query": text,
        "useLegacySql": false,
        "useQueryCache": true,
        "defaultDataset": { "projectId": t.project, "datasetId": t.dataset },
        "maximumBytesBilled": t.cap_bytes.to_string(),
        "parameterMode": "NAMED",
        "queryParameters": values::parameters(params),
    });
    match body {
        Value::Object(m) => m,
        _ => serde_json::Map::new(),
    }
}

/// The job of a jobs.query answer: id and location, to poll and cancel it.
struct Job {
    id: String,
    location: Option<String>,
}

impl Job {
    fn of(answer: &Value) -> Option<Self> {
        let r = answer.get("jobReference")?;
        Some(Self { id: r.get("jobId")?.as_str()?.to_string(), location: r.get("location").and_then(Value::as_str).map(str::to_string) })
    }
}

/// Rows read so far, converted by the answer's schema.
struct Collected {
    fields: Vec<Value>,
    rows: Vec<Value>,
    bytes: usize,
}

impl Collected {
    fn start(page: &Value, cx: &Ctx) -> Result<Self> {
        let total = page.get("totalRows").and_then(Value::as_str).and_then(|n| n.parse::<u64>().ok()).unwrap_or(0);
        if total > cx.max_rows as u64 {
            return Err(limit(format!("The statement returned more than {} rows", cx.max_rows)));
        }
        let fields = page.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
        if fields.len() > crate::run::MAX_COLUMNS {
            return Err(limit(format!("A row has more than {} columns", crate::run::MAX_COLUMNS)));
        }
        Ok(Self { fields, rows: Vec::new(), bytes: 0 })
    }

    fn add(&mut self, page: &Value, cx: &Ctx) -> Result<()> {
        let limits = RunLimits { max_rows: cx.max_rows, max_bytes: cx.max_bytes, timeout: cx.timeout };
        for raw in page.get("rows").and_then(Value::as_array).into_iter().flatten() {
            push_row(&mut self.rows, &mut self.bytes, values::row(&self.fields, raw)?, &limits)?;
        }
        Ok(())
    }
}

/// A job an export started; dropped while armed, it asks BigQuery to cancel the job.
struct Pending {
    http: Client,
    url: Url,
    location: Option<String>,
    token: String,
    armed: bool,
}

impl Drop for Pending {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let mut url = self.url.clone();
        if let Some(l) = &self.location {
            url.query_pairs_mut().append_pair("location", l);
        }
        let request = self.http.post(url).bearer_auth(&self.token).timeout(CANCEL_TIMEOUT);
        runtime.spawn(async move {
            let _ = request.send().await;
        });
    }
}

fn complete(page: &Value) -> bool {
    page.get("jobComplete").and_then(Value::as_bool) == Some(true)
}

impl BigQuery {
    /// `<api>/bigquery/v2/projects/<parts…>`, each part one encoded segment.
    fn url(&self, parts: &[&str]) -> Result<Url> {
        let mut url = Url::parse(&self.endpoints.api).map_err(|_| Error::invalid("The BigQuery address is not a URL").at(Stage::Config))?;
        url.path_segments_mut().map_err(|_| Error::invalid("The BigQuery address is not a URL").at(Stage::Config))?.pop_if_empty().extend(["bigquery", "v2", "projects"]).extend(parts);
        Ok(url)
    }

    /// Refuses a statement BigQuery does not report as one SELECT. Accepted texts are remembered per connection.
    async fn admit(&self, cx: &Ctx<'_>, t: &Target, st: &Named) -> Result<()> {
        let key = format!("{}\n{}", t.key, st.text);
        if self.verdicts.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains(&key) {
            return Ok(());
        }
        let body = json!({ "configuration": { "dryRun": true, "query": query_config(t, &st.text, &st.params) } });
        let job = call(cx, Method::POST, self.url(&[&t.project, "jobs"])?, Some(&body)).await?;
        let kind = job.pointer("/statistics/query/statementType").and_then(Value::as_str).unwrap_or("UNKNOWN");
        if kind != "SELECT" {
            return Err(Error::new(ErrorKind::Upstream, format!("BigQuery reports this statement as {kind}; only one SELECT statement runs here"))
                .at(Stage::Query)
                .with_code(Some(kind.to_string())));
        }
        let mut verdicts = self.verdicts.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if verdicts.len() >= MAX_VERDICTS {
            verdicts.clear();
        }
        verdicts.insert(key);
        Ok(())
    }

    /// One page of a job's results, waiting for it at most until the deadline.
    async fn results(&self, cx: &Ctx<'_>, t: &Target, job: &Job, page_token: Option<&str>) -> Result<Value> {
        let mut url = self.url(&[&t.project, "queries", &job.id])?;
        {
            let wait = cx.remaining().min(MAX_POLL).as_millis().to_string();
            let mut q = url.query_pairs_mut();
            q.append_pair("maxResults", &(cx.max_rows + 1).to_string()).append_pair("timeoutMs", &wait).append_pair("formatOptions.useInt64Timestamp", "true");
            if let Some(l) = &job.location {
                q.append_pair("location", l);
            }
            if let Some(p) = page_token {
                q.append_pair("pageToken", p);
            }
        }
        call(cx, Method::GET, url, None).await
    }

    async fn cancel(&self, cx: &Ctx<'_>, t: &Target, job: &Job) {
        let Ok(mut url) = self.url(&[&t.project, "jobs", &job.id, "cancel"]) else { return };
        if let Some(l) = &job.location {
            url.query_pairs_mut().append_pair("location", l);
        }
        let grace = Ctx { deadline: Instant::now() + CANCEL_TIMEOUT, ..*cx };
        let _ = call(&grace, Method::POST, url, None).await;
    }

    /// Waits for the job and reads every page of its rows.
    async fn finish(&self, cx: &Ctx<'_>, t: &Target, job: Option<&Job>, mut page: Value) -> Result<Vec<Value>> {
        while !complete(&page) {
            let job = job.ok_or_else(|| upstream("BigQuery answered without a job to wait for"))?;
            page = self.results(cx, t, job, None).await?;
        }
        let mut out = Collected::start(&page, cx)?;
        out.add(&page, cx)?;
        while let Some(token) = page.get("pageToken").and_then(Value::as_str).map(str::to_string) {
            let job = job.ok_or_else(|| upstream("BigQuery answered without a job to read"))?;
            page = self.results(cx, t, job, Some(&token)).await?;
            out.add(&page, cx)?;
        }
        Ok(out.rows)
    }

    /// jobs.query with `config`: its first answer and its job.
    async fn start(&self, cx: &Ctx<'_>, t: &Target, mut config: serde_json::Map<String, Value>) -> Result<(Value, Option<Job>)> {
        let wait = u64::try_from(cx.remaining().min(MAX_POLL).as_millis()).unwrap_or(0);
        config.insert("timeoutMs".into(), wait.into());
        config.insert("maxResults".into(), (cx.max_rows + 1).into());
        config.insert("jobTimeoutMs".into(), cx.timeout.as_millis().to_string().into());
        config.insert("formatOptions".into(), json!({ "useInt64Timestamp": true }));
        let first = call(cx, Method::POST, self.url(&[&t.project, "queries"])?, Some(&Value::Object(config))).await?;
        let job = Job::of(&first);
        Ok((first, job))
    }

    /// jobs.query with `config`, then its rows; the job is cancelled when the deadline passes.
    async fn query(&self, cx: &Ctx<'_>, t: &Target, config: serde_json::Map<String, Value>) -> Result<Vec<Value>> {
        let (first, job) = self.start(cx, t, config).await?;
        let result = self.finish(cx, t, job.as_ref(), first).await;
        if let (Some(job), Err(e)) = (&job, &result) {
            if e.stage == Some(Stage::Timeout) {
                self.cancel(cx, t, job).await;
            }
        }
        result
    }

    /// Runs `st` within `limits` after the dry run admitted it.
    pub(crate) async fn run(&self, http: &Client, t: &Target, st: &Named, limits: &RunLimits) -> Result<QueryResult> {
        let cx = Ctx { max_rows: limits.max_rows, max_bytes: limits.max_bytes, statement: Some(&st.text), ..Ctx::new(http, t, limits.timeout) };
        self.admit(&cx, t, st).await?;
        let rows = self.query(&cx, t, query_config(t, &st.text, &st.params)).await?;
        validate_rows_from(Value::Array(rows), limits, "The statement")
    }

    /// Exports `st` page by page to `out` until it is full, after the dry run admitted it. The job
    /// is cancelled when the deadline passes or the export is dropped before it ends.
    pub(crate) async fn export(&self, http: &Client, t: &Target, st: &Named, out: &mut Ndjson, timeout: Duration) -> Result<(Vec<(String, ColumnKind)>, bool)> {
        let cx = Ctx { max_rows: EXPORT_PAGE - 1, max_bytes: EXPORT_PAGE_BYTES, statement: Some(&st.text), ..Ctx::new(http, t, timeout) };
        self.admit(&cx, t, st).await?;
        let (mut page, job) = self.start(&cx, t, query_config(t, &st.text, &st.params)).await?;
        let mut pending = job.as_ref().and_then(|j| self.url(&[&t.project, "jobs", &j.id, "cancel"]).ok()).map(|url| Pending { http: http.clone(), url, location: job.as_ref().and_then(|j| j.location.clone()), token: t.token.clone(), armed: true });
        let result: Result<(Vec<(String, ColumnKind)>, bool)> = async {
            while !complete(&page) {
                let job = job.as_ref().ok_or_else(|| upstream("BigQuery answered without a job to wait for"))?;
                page = self.results(&cx, t, job, None).await?;
            }
            let fields = page.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
            let columns = values::columns(&fields);
            export::unique(&columns)?;
            loop {
                for raw in page.get("rows").and_then(Value::as_array).into_iter().flatten() {
                    if out.full() {
                        return Ok((columns, true));
                    }
                    let mut row = values::row(&fields, raw)?;
                    let typed = columns.iter().map(|(n, k)| (n.clone(), export::cell(*k, row.remove(n).unwrap_or(Value::Null)))).collect();
                    out.write(&typed)?;
                }
                let Some(token) = page.get("pageToken").and_then(Value::as_str).map(str::to_string) else { return Ok((columns, false)) };
                let job = job.as_ref().ok_or_else(|| upstream("BigQuery answered without a job to read"))?;
                page = self.results(&cx, t, job, Some(&token)).await?;
            }
        }
        .await;
        let timed_out = matches!(&result, Err(e) if e.stage == Some(Stage::Timeout));
        if let Some(p) = pending.as_mut().filter(|_| !timed_out) {
            p.armed = false;
        }
        result
    }

    /// The dataset exists and is readable, and a dry run of `SELECT 1` passes.
    pub(crate) async fn test(&self, http: &Client, t: &Target, timeout: Duration) -> Result<()> {
        let cx = Ctx::new(http, t, timeout);
        if let Err(e) = call(&cx, Method::GET, self.url(&[&t.project, "datasets", &t.dataset])?, None).await {
            if e.status == Some(404) {
                return Err(Error::new(ErrorKind::Upstream, format!("BigQuery has no dataset {}.{}, or the credential cannot see it", t.project, t.dataset)).at(Stage::Config).with_status(404).with_detail(e.detail));
            }
            return Err(e);
        }
        let probe = Named { text: "SELECT 1".into(), params: vec![] };
        let cx = Ctx { statement: Some(&probe.text), ..cx };
        self.admit(&cx, t, &probe).await
    }

    /// The connection's dataset first, then the project's other datasets the credential can list; true when the list is not whole.
    async fn datasets(&self, cx: &Ctx<'_>, t: &Target) -> (Vec<String>, bool) {
        let mut out = vec![t.dataset.clone()];
        let Ok(mut url) = self.url(&[&t.project, "datasets"]) else { return (out, true) };
        url.query_pairs_mut().append_pair("maxResults", "1000");
        let Ok(answer) = call(cx, Method::GET, url, None).await else { return (out, true) };
        let more = answer.get("nextPageToken").and_then(Value::as_str).is_some_and(|p| !p.is_empty());
        let mut others: Vec<String> = answer
            .get("datasets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|d| d.pointer("/datasetReference/datasetId").and_then(Value::as_str))
            .filter(|d| *d != t.dataset && crate::datasources::parse_bigquery_target(d).is_some_and(|(p, _)| p.is_none()))
            .map(str::to_string)
            .collect();
        others.sort();
        out.extend(others);
        (out, more)
    }

    async fn dataset_catalog(&self, cx: &Ctx<'_>, t: &Target, dataset: &str, rows: usize) -> Result<Vec<CatalogRow>> {
        let from = format!("`{}.{dataset}`.INFORMATION_SCHEMA", t.project);
        let text = format!(
            "SELECT t.table_name, IF(t.table_type IN ('VIEW', 'MATERIALIZED VIEW'), 'view', 'table'), c.column_name, c.data_type
  FROM {from}.TABLES AS t
  LEFT JOIN {from}.COLUMNS AS c ON c.table_name = t.table_name
 ORDER BY t.table_name, c.ordinal_position
 LIMIT {rows}"
        );
        let cx = Ctx { max_rows: rows, ..*cx };
        let raw = self.query(&cx, t, query_config(t, &text, &[])).await?;
        Ok(raw.iter().map(|r| values::catalog_row(dataset, r)).collect())
    }

    /// Tables, views and columns of the connection's dataset and the project's other datasets, at most `max_rows` rows within `timeout`.
    pub(crate) async fn catalog(&self, http: &Client, t: &Target, max_rows: usize, timeout: Duration) -> Result<Catalog> {
        let cx = Ctx { max_bytes: CATALOG_BYTES, ..Ctx::new(http, t, timeout) };
        let (datasets, more) = self.datasets(&cx, t).await;
        let mut catalog = Catalog { default_schema: Some(t.dataset.clone()), rows: Vec::new(), truncated: more || datasets.len() > MAX_DATASETS };
        for (i, dataset) in datasets.iter().take(MAX_DATASETS).enumerate() {
            let left = max_rows.saturating_sub(catalog.rows.len());
            if left == 0 || cx.remaining().is_zero() {
                catalog.truncated = true;
                break;
            }
            match self.dataset_catalog(&cx, t, dataset, left).await {
                Ok(rows) => catalog.rows.extend(rows),
                Err(e) if i == 0 => return Err(e),
                Err(_) => catalog.truncated = true,
            }
        }
        Ok(catalog)
    }
}
