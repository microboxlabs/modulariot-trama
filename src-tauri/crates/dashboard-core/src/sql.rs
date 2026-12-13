//! SQL operations. PostgreSQL, MySQL and MariaDB through sqlx, on a pooled
//! connection (a one-off one for tests) inside a read-only transaction;
//! SQLite through rusqlite opened read-only. Parameters are driver binds, never text.
//!
//! Values: integers and floats are JSON numbers; NUMERIC/DECIMAL are strings
//! (exact); dates and times are ISO-8601 strings (`TIMESTAMPTZ` in UTC with
//! `Z`); JSON columns are their text; UUIDs are strings; byte columns and
//! other types are refused with a hint to cast them in the statement.

use crate::datasources::{Endpoint, Tls};
use crate::export::{self, ColumnKind, Ndjson};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::run::{limit, timed_out, validate_rows_from, QueryResult, RunLimits, MAX_COLUMNS};
use futures_util::TryStreamExt;
use serde_json::{Map, Value};
use crate::pool::{Pool, Waiting};
use sqlx::mysql::{MySql, MySqlConnectOptions, MySqlConnection, MySqlRow, MySqlSslMode};
use sqlx::pool::PoolConnection;
use sqlx::postgres::{PgConnectOptions, PgConnection, PgRow, PgSslMode, PgTypeKind, Postgres};
use sqlx::{Column, ConnectOptions, Connection, Executor, Row, Statement as _, Transaction, TypeInfo, ValueRef};
use std::sync::atomic::AtomicU32;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Engine {
    Postgres,
    Mysql,
    Mariadb,
}

pub struct Login<'a> {
    pub username: &'a str,
    pub password: &'a str,
}

/// What to run: a statement and its values in declaration order.
pub struct Statement {
    pub text: String,
    pub values: Vec<Option<Value>>,
}

fn query_error(m: impl Into<String>) -> Error {
    Error::new(ErrorKind::Upstream, m).at(Stage::Query)
}

fn unsupported_column(name: &str, type_name: &str) -> Error {
    query_error(format!("Column \"{name}\" has type {type_name}, which is not returned as is; cast it in the statement, for example {name}::text or CAST({name} AS CHAR)"))
}

const AUTH_CODES: &[&str] = &["28000", "28P01", "1044", "1045", "1698", "1251"];
/// PostgreSQL query_canceled (statement_timeout), MySQL max_execution_time, MariaDB max_statement_time.
const TIMEOUT_CODES: &[&str] = &["57014", "3024", "1969"];
/// Time to connect and open the transaction on top of the statement's limit, so the server's own timeout ends the statement first.
const CONNECT_GRACE: Duration = Duration::from_secs(5);

fn server_timeout(e: Error, after: Duration) -> Error {
    if e.stage == Some(Stage::Query) && e.code.as_deref().is_some_and(|c| TIMEOUT_CODES.contains(&c)) {
        let code = e.code.clone();
        return timed_out("The statement", after).with_code(code);
    }
    e
}

/// sqlx errors by stage, with the engine's own code and text.
fn classify(e: sqlx::Error, secrets: &[&str], connecting: bool) -> Error {
    let redact = |s: &str| crate::audit::redact(s, secrets);
    match e {
        sqlx::Error::Database(db) => {
            let code = match db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
                Some(my) => Some(my.number().to_string()),
                None => db.code().map(|c| c.to_string()),
            };
            let auth = code.as_deref().is_some_and(|c| AUTH_CODES.contains(&c));
            let stage = if auth {
                Stage::Auth
            } else if connecting {
                Stage::Config
            } else {
                Stage::Query
            };
            let message = match stage {
                Stage::Auth => "The database refused the user or password",
                Stage::Config => "The database refused the connection",
                _ => "The database refused the statement",
            };
            let position = db.try_downcast_ref::<sqlx::postgres::PgDatabaseError>().and_then(|pg| match pg.position() {
                Some(sqlx::postgres::PgErrorPosition::Original(n)) => u32::try_from(n).ok(),
                _ => None,
            });
            Error::new(ErrorKind::Upstream, message).at(stage).with_code(code).with_detail(Some(redact(db.message()))).with_position(position)
        }
        sqlx::Error::Tls(t) => Error::new(ErrorKind::Upstream, "The TLS handshake failed").at(Stage::Tls).with_detail(Some(redact(&t.to_string()))),
        sqlx::Error::Io(io) if io.to_string().contains("peer certificate") => {
            Error::new(ErrorKind::Upstream, "The server certificate was not accepted").at(Stage::Tls).with_detail(Some(redact(&io.to_string())))
        }
        sqlx::Error::Io(io) => Error::new(ErrorKind::Upstream, "Could not reach the database").at(Stage::Tcp).with_detail(Some(redact(&io.to_string()))),
        sqlx::Error::Configuration(c) if c.to_string().contains("RSA auth backend disabled") => Error::new(
            ErrorKind::Upstream,
            "Without TLS, MySQL 8 sends the password with RSA, which Trama does not support. Use a TLS mode (required or a verify mode), or a user with mysql_native_password.",
        )
        .at(Stage::Config),
        sqlx::Error::Configuration(c) => Error::new(ErrorKind::Upstream, "The connection settings were refused").at(Stage::Config).with_detail(Some(redact(&c.to_string()))),
        sqlx::Error::ColumnDecode { index, source } => query_error(format!("Column {index} could not be read")).with_detail(Some(redact(&source.to_string()))),
        other => {
            let stage = if connecting { Stage::Tcp } else { Stage::Query };
            Error::new(ErrorKind::Upstream, "The database connection failed").at(stage).with_detail(Some(redact(&other.to_string())))
        }
    }
}

pub(crate) fn pg_options(ep: &Endpoint, login: &Login) -> Result<PgConnectOptions> {
    if std::env::var_os("PGHOSTADDR").is_some() {
        return Err(Error::invalid("PGHOSTADDR is set in Trama's environment and would change the host; unset it").at(Stage::Config));
    }
    let mode = match ep.tls {
        Tls::Disable => PgSslMode::Disable,
        Tls::Allow => PgSslMode::Allow,
        Tls::Prefer => PgSslMode::Prefer,
        Tls::Require => PgSslMode::Require,
        Tls::VerifyCa => PgSslMode::VerifyCa,
        Tls::VerifyFull => PgSslMode::VerifyFull,
    };
    let mut o = PgConnectOptions::new_without_pgpass()
        .host(ep.host.trim_start_matches('[').trim_end_matches(']'))
        .port(ep.port)
        .username(login.username)
        .password(login.password)
        .ssl_mode(mode)
        .application_name("Trama");
    if let Some(db) = &ep.database {
        o = o.database(db);
    }
    if let Some(ca) = &ep.ca_cert {
        o = o.ssl_root_cert(ca);
    }
    Ok(o.disable_statement_logging())
}

pub(crate) fn mysql_options(ep: &Endpoint, login: &Login) -> MySqlConnectOptions {
    let mode = match ep.tls {
        Tls::Disable => MySqlSslMode::Disabled,
        Tls::Allow | Tls::Prefer => MySqlSslMode::Preferred,
        Tls::Require => MySqlSslMode::Required,
        Tls::VerifyCa => MySqlSslMode::VerifyCa,
        Tls::VerifyFull => MySqlSslMode::VerifyIdentity,
    };
    let mut o = MySqlConnectOptions::new()
        .host(ep.host.trim_start_matches('[').trim_end_matches(']'))
        .port(ep.port)
        .username(login.username)
        .password(login.password)
        .ssl_mode(mode);
    if let Some(db) = &ep.database {
        o = o.database(db);
    }
    if let Some(ca) = &ep.ca_cert {
        o = o.ssl_ca(ca);
    }
    o.disable_statement_logging()
}

pub(crate) fn add_column(row: &mut Map<String, Value>, name: &str, value: Value) -> Result<()> {
    if row.insert(name.to_string(), value).is_some() {
        return Err(query_error(format!("Two columns are named \"{name}\"; give them different aliases")));
    }
    Ok(())
}

pub(crate) fn number(f: f64) -> Value {
    serde_json::Number::from_f64(f).map_or_else(|| Value::String(f.to_string()), Value::Number)
}

fn pg_value(row: &PgRow, i: usize, name: &str) -> Result<Value> {
    let raw = row.try_get_raw(i).map_err(|e| classify(e, &[], false))?;
    if raw.is_null() {
        return Ok(Value::Null);
    }
    let mut info = raw.type_info().into_owned();
    while let PgTypeKind::Domain(base) = info.kind() {
        info = base.clone();
    }
    let bad = |_| unsupported_column(name, info.name());
    macro_rules! get {
        ($t:ty) => {
            row.try_get_unchecked::<$t, _>(i).map_err(bad)?
        };
    }
    macro_rules! list {
        ($t:ty, $f:expr) => {{
            let items = get!(Vec<Option<$t>>);
            Value::Array(items.into_iter().map(|v| v.map_or(Value::Null, $f)).collect())
        }};
    }
    if matches!(info.kind(), PgTypeKind::Enum(_)) {
        return Ok(Value::String(get!(String)));
    }
    Ok(match info.name() {
        "BOOL" => Value::Bool(get!(bool)),
        "INT2" => Value::from(get!(i16)),
        "INT4" => Value::from(get!(i32)),
        "INT8" => Value::from(get!(i64)),
        "OID" => Value::from(get!(sqlx::postgres::types::Oid).0),
        "FLOAT4" => number(get!(f32) as f64),
        "FLOAT8" => number(get!(f64)),
        "NUMERIC" => Value::String(get!(sqlx::types::BigDecimal).to_string()),
        "TEXT" | "VARCHAR" | "CHAR" | "NAME" | "\"CHAR\"" | "UNKNOWN" | "citext" => Value::String(get!(String)),
        "UUID" => Value::String(get!(sqlx::types::Uuid).to_string()),
        "DATE" => Value::String(get!(chrono::NaiveDate).to_string()),
        "TIME" => Value::String(get!(chrono::NaiveTime).format("%H:%M:%S%.f").to_string()),
        "TIMESTAMP" => Value::String(get!(chrono::NaiveDateTime).format("%Y-%m-%dT%H:%M:%S%.f").to_string()),
        "TIMESTAMPTZ" => Value::String(get!(chrono::DateTime<chrono::Utc>).to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)),
        "JSON" | "JSONB" => Value::String(get!(sqlx::types::JsonValue).to_string()),
        "BOOL[]" => list!(bool, Value::Bool),
        "INT2[]" => list!(i16, Value::from),
        "INT4[]" => list!(i32, Value::from),
        "INT8[]" => list!(i64, Value::from),
        "FLOAT4[]" => list!(f32, |f| number(f as f64)),
        "FLOAT8[]" => list!(f64, number),
        "NUMERIC[]" => list!(sqlx::types::BigDecimal, |d| Value::String(d.to_string())),
        "TEXT[]" | "VARCHAR[]" | "CHAR[]" | "NAME[]" => list!(String, Value::String),
        "UUID[]" => list!(sqlx::types::Uuid, |u| Value::String(u.to_string())),
        other => return Err(unsupported_column(name, other)),
    })
}

fn mysql_value(row: &MySqlRow, i: usize, name: &str) -> Result<Value> {
    let raw = row.try_get_raw(i).map_err(|e| classify(e, &[], false))?;
    if raw.is_null() {
        return Ok(Value::Null);
    }
    let info = raw.type_info().into_owned();
    let bad = |_| unsupported_column(name, info.name());
    macro_rules! get {
        ($t:ty) => {
            row.try_get_unchecked::<$t, _>(i).map_err(bad)?
        };
    }
    Ok(match info.name() {
        "BOOLEAN" => Value::Bool(get!(bool)),
        "TINYINT" | "SMALLINT" | "INT" | "MEDIUMINT" | "BIGINT" => Value::from(get!(i64)),
        "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "INT UNSIGNED" | "MEDIUMINT UNSIGNED" | "BIGINT UNSIGNED" | "YEAR" => Value::from(get!(u64)),
        "FLOAT" => number(get!(f32) as f64),
        "DOUBLE" => number(get!(f64)),
        "DECIMAL" => Value::String(get!(sqlx::types::BigDecimal).to_string()),
        "CHAR" | "VARCHAR" | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "ENUM" | "SET" => Value::String(get!(String)),
        "JSON" => Value::String(get!(sqlx::types::JsonValue).to_string()),
        "DATE" => Value::String(get!(chrono::NaiveDate).to_string()),
        "TIME" => Value::String(get!(chrono::NaiveTime).format("%H:%M:%S%.f").to_string()),
        "DATETIME" => Value::String(get!(chrono::NaiveDateTime).format("%Y-%m-%dT%H:%M:%S%.f").to_string()),
        "TIMESTAMP" => Value::String(get!(chrono::DateTime<chrono::Utc>).to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)),
        other => return Err(unsupported_column(name, other)),
    })
}

/// Rows within the limits, counting bytes as they arrive.
pub(crate) fn push_row(rows: &mut Vec<Value>, bytes: &mut usize, row: Map<String, Value>, limits: &RunLimits) -> Result<()> {
    if rows.len() >= limits.max_rows {
        return Err(limit(format!("The statement returned more than {} rows", limits.max_rows)));
    }
    *bytes += serde_json::to_vec(&row).map_or(usize::MAX, |b| b.len() + 1);
    if *bytes > limits.max_bytes {
        return Err(limit(format!("The answer is larger than {} bytes", limits.max_bytes)));
    }
    rows.push(Value::Object(row));
    Ok(())
}

macro_rules! bind_all {
    ($q:expr, $values:expr) => {{
        let mut q = $q;
        for v in $values {
            q = match v {
                None | Some(Value::Null) => q.bind(None::<String>),
                Some(Value::Bool(b)) => q.bind(*b),
                Some(Value::Number(n)) => match n.as_i64() {
                    Some(i) => q.bind(i),
                    None => q.bind(n.as_f64().unwrap_or_default()),
                },
                Some(Value::String(s)) => q.bind(s.clone()),
                Some(_) => return Err(Error::invalid("Parameters are text, numbers or true/false")),
            };
        }
        q
    }};
}

async fn pg_begin<'c>(conn: &'c mut PgConnection, timeout: Duration, secrets: &[&str]) -> Result<Transaction<'c, Postgres>> {
    let mut tx = conn.begin_with("START TRANSACTION READ ONLY").await.map_err(|e| classify(e, secrets, false))?;
    let ms = timeout.as_millis();
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SET LOCAL statement_timeout = {ms}"))).execute(&mut *tx).await.map_err(|e| classify(e, secrets, false))?;
    Ok(tx)
}

/// Session settings are set on every use, so a pooled connection carries none from a previous run.
async fn mysql_begin<'c>(engine: Engine, conn: &'c mut MySqlConnection, timeout: Duration, secrets: &[&str]) -> Result<Transaction<'c, MySql>> {
    sqlx::raw_sql("SET SESSION TRANSACTION READ ONLY").execute(&mut *conn).await.map_err(|e| classify(e, secrets, false))?;
    let limit = match engine {
        Engine::Mariadb => format!("SET SESSION max_statement_time = {}", timeout.as_secs_f64()),
        _ => format!("SET SESSION max_execution_time = {}", timeout.as_millis()),
    };
    let _ = sqlx::raw_sql(sqlx::AssertSqlSafe(limit)).execute(&mut *conn).await;
    conn.begin_with("START TRANSACTION READ ONLY").await.map_err(|e| classify(e, secrets, false))
}

macro_rules! read_rows {
    ($conn:expr, $st:expr, $limits:expr, $secrets:expr, $value:path) => {{
        let Some(st) = $st else {
            sqlx::raw_sql("SELECT 1").execute(&mut **$conn).await.map_err(|e| classify(e, $secrets, false))?;
            return Ok(QueryResult { rows: vec![] });
        };
        let q = bind_all!(sqlx::query(sqlx::AssertSqlSafe(st.text.clone())), &st.values);
        let mut stream = q.fetch(&mut **$conn);
        let (mut rows, mut bytes) = (Vec::new(), 0usize);
        while let Some(row) = stream.try_next().await.map_err(|e| classify(e, $secrets, false))? {
            let columns = row.columns();
            if columns.len() > MAX_COLUMNS {
                return Err(limit(format!("A row has more than {MAX_COLUMNS} columns")));
            }
            let mut out = Map::new();
            for c in columns {
                add_column(&mut out, c.name(), $value(&row, c.ordinal(), c.name())?)?;
            }
            push_row(&mut rows, &mut bytes, out, $limits)?;
        }
        drop(stream);
        validate_rows_from(Value::Array(rows), $limits, "The statement")
    }};
}

async fn pg_rows(tx: &mut Transaction<'_, Postgres>, st: Option<&Statement>, limits: &RunLimits, secrets: &[&str]) -> Result<QueryResult> {
    read_rows!(tx, st, limits, secrets, pg_value)
}

async fn mysql_rows(tx: &mut Transaction<'_, MySql>, st: Option<&Statement>, limits: &RunLimits, secrets: &[&str]) -> Result<QueryResult> {
    read_rows!(tx, st, limits, secrets, mysql_value)
}

/// Reads in a read-only transaction that is always rolled back; a dropped future rolls back on the connection's next use.
async fn pg_work(conn: &mut PgConnection, st: Option<&Statement>, limits: &RunLimits, secrets: &[&str]) -> Result<QueryResult> {
    let mut tx = pg_begin(conn, limits.timeout, secrets).await?;
    let result = pg_rows(&mut tx, st, limits, secrets).await;
    let _ = tx.rollback().await;
    result
}

async fn mysql_work(engine: Engine, conn: &mut MySqlConnection, st: Option<&Statement>, limits: &RunLimits, secrets: &[&str]) -> Result<QueryResult> {
    let mut tx = mysql_begin(engine, conn, limits.timeout, secrets).await?;
    let result = mysql_rows(&mut tx, st, limits, secrets).await;
    let _ = tx.rollback().await;
    result
}

/// Connects on a connection of its own, runs `st` (or only checks when `None`) and closes, within `limits.timeout`.
pub async fn run(engine: Engine, ep: &Endpoint, login: &Login<'_>, st: Option<&Statement>, limits: &RunLimits) -> Result<QueryResult> {
    crate::test_connection::lookup(&ep.host, ep.port, limits.timeout).await?;
    let secrets = [login.password];
    let work = async {
        match engine {
            Engine::Postgres => {
                let mut conn = PgConnection::connect_with(&pg_options(ep, login)?).await.map_err(|e| classify(e, &secrets, true))?;
                let result = pg_work(&mut conn, st, limits, &secrets).await;
                let _ = conn.close().await;
                result
            }
            Engine::Mysql | Engine::Mariadb => {
                let mut conn = MySqlConnection::connect_with(&mysql_options(ep, login)).await.map_err(|e| classify(e, &secrets, true))?;
                let result = mysql_work(engine, &mut conn, st, limits, &secrets).await;
                let _ = conn.close().await;
                result
            }
        }
    };
    match tokio::time::timeout(limits.timeout + CONNECT_GRACE, work).await {
        Ok(r) => r.map_err(|e| server_timeout(e, limits.timeout)),
        Err(_) => Err(timed_out("The database", limits.timeout)),
    }
}

/// A connection of `pool`, waiting at most the pool's acquire timeout. A full pool is `Busy`.
async fn acquire<DB: sqlx::Database>(pool: &sqlx::Pool<DB>, waiting: &Arc<AtomicU32>, secrets: &[&str]) -> Result<PoolConnection<DB>> {
    let got = {
        let _waiting = Waiting::new(waiting);
        pool.acquire().await
    };
    match got {
        Ok(c) => Ok(c),
        Err(sqlx::Error::PoolTimedOut) => {
            let (max, secs) = (pool.options().get_max_connections(), pool.options().get_acquire_timeout().as_secs());
            if pool.size() >= max && pool.num_idle() == 0 {
                Err(Error::new(ErrorKind::Busy, format!("All {max} connections of the pool stayed in use for {secs} seconds; raise the pool size or try again")))
            } else {
                Err(Error::new(ErrorKind::Upstream, format!("Could not open a connection to the database within {secs} seconds")).at(Stage::Tcp))
            }
        }
        Err(e) => Err(classify(e, secrets, true)),
    }
}

/// The run's result; the connection goes back to the pool only after a clean end or an error the engine reported other than a timeout.
fn settle<DB: sqlx::Database, T>(mut conn: PoolConnection<DB>, outcome: std::result::Result<Result<T>, tokio::time::error::Elapsed>, timeout: Duration) -> Result<T> {
    let result = match outcome {
        Ok(r) => r.map_err(|e| server_timeout(e, timeout)),
        Err(_) => Err(timed_out("The database", timeout)),
    };
    if result.as_ref().is_err_and(|e| e.code.is_none() || e.stage == Some(Stage::Timeout)) {
        conn.close_on_drop();
    }
    result
}

/// Runs `st` on a connection of `pool` within `limits.timeout`, after the wait for a free one.
pub(crate) async fn run_pooled(pool: &Pool, waiting: &Arc<AtomicU32>, ep: &Endpoint, password: &str, st: &Statement, limits: &RunLimits) -> Result<QueryResult> {
    crate::test_connection::lookup(&ep.host, ep.port, limits.timeout).await?;
    let secrets = [password];
    let budget = limits.timeout + CONNECT_GRACE;
    match pool {
        Pool::Pg(p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            let outcome = tokio::time::timeout(budget, pg_work(&mut conn, Some(st), limits, &secrets)).await;
            settle(conn, outcome, limits.timeout)
        }
        Pool::My(engine, p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            let outcome = tokio::time::timeout(budget, mysql_work(*engine, &mut conn, Some(st), limits, &secrets)).await;
            settle(conn, outcome, limits.timeout)
        }
    }
}

// ---- export

/// The columns of `st` from its prepared form, so a result with no rows still has types; then every row to `out` until it is full.
macro_rules! export_rows {
    ($tx:expr, $st:expr, $out:expr, $secrets:expr, $kind:expr, $value:path) => {{
        let prepared = (&mut **$tx).prepare(sqlx::SqlSafeStr::into_sql_str(sqlx::AssertSqlSafe($st.text.clone()))).await.map_err(|e| classify(e, $secrets, false))?;
        let columns = prepared.columns().iter().map(|c| Ok((c.name().to_string(), $kind(c.name(), c.type_info())?))).collect::<Result<Vec<(String, ColumnKind)>>>()?;
        export::unique(&columns)?;
        let q = bind_all!(sqlx::query(sqlx::AssertSqlSafe($st.text.clone())), &$st.values);
        let mut stream = q.fetch(&mut **$tx);
        let mut cut = false;
        while let Some(row) = stream.try_next().await.map_err(|e| classify(e, $secrets, false))? {
            if $out.full() {
                cut = true;
                break;
            }
            let mut out = Map::new();
            for (i, (name, kind)) in columns.iter().enumerate() {
                out.insert(name.clone(), export::cell(*kind, $value(&row, i, name)?));
            }
            $out.write(&out)?;
        }
        Ok::<_, Error>((columns, cut))
    }};
}

fn pg_export_kind(name: &str, info: &sqlx::postgres::PgTypeInfo) -> Result<ColumnKind> {
    let mut info = info.clone();
    while let PgTypeKind::Domain(base) = info.kind() {
        info = base.clone();
    }
    if matches!(info.kind(), PgTypeKind::Enum(_)) {
        return Ok(ColumnKind::Text);
    }
    export::pg_kind(info.name()).ok_or_else(|| unsupported_column(name, info.name()))
}

fn mysql_export_kind(name: &str, info: &sqlx::mysql::MySqlTypeInfo) -> Result<ColumnKind> {
    export::mysql_kind(info.name()).ok_or_else(|| unsupported_column(name, info.name()))
}

/// Exports `st` on a connection of `pool` within `limits.timeout`. The connection is closed
/// afterwards, so a cancelled export also ends the statement on the server.
pub(crate) async fn export_pooled(pool: &Pool, waiting: &Arc<AtomicU32>, ep: &Endpoint, password: &str, st: &Statement, out: &mut Ndjson, timeout: Duration) -> Result<(Vec<(String, ColumnKind)>, bool)> {
    crate::test_connection::lookup(&ep.host, ep.port, timeout).await?;
    let secrets = [password];
    let budget = timeout + CONNECT_GRACE;
    let outcome = match pool {
        Pool::Pg(p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            conn.close_on_drop();
            let work = async {
                let mut tx = pg_begin(&mut conn, timeout, &secrets).await?;
                if tx.server_version_num().is_some_and(|v| v >= 140_000) {
                    sqlx::raw_sql("SET LOCAL client_connection_check_interval = 1000").execute(&mut *tx).await.map_err(|e| classify(e, &secrets, false))?;
                }
                let result = export_rows!(&mut tx, st, out, &secrets, pg_export_kind, pg_value);
                let _ = tx.rollback().await;
                result
            };
            tokio::time::timeout(budget, work).await
        }
        Pool::My(engine, p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            conn.close_on_drop();
            let work = async {
                let mut tx = mysql_begin(*engine, &mut conn, timeout, &secrets).await?;
                let result = export_rows!(&mut tx, st, out, &secrets, mysql_export_kind, mysql_value);
                let _ = tx.rollback().await;
                result
            };
            tokio::time::timeout(budget, work).await
        }
    };
    match outcome {
        Ok(r) => r.map_err(|e| server_timeout(e, timeout)),
        Err(_) => Err(timed_out("The database", timeout)),
    }
}

fn sqlite_export_rows(conn: &rusqlite::Connection, st: &Statement, out: &mut Ndjson) -> Result<(Vec<(String, ColumnKind)>, bool)> {
    use rusqlite::types::ValueRef as V;
    let mut stmt = conn.prepare(&st.text).map_err(|e| sqlite_error(e, false))?;
    if !stmt.readonly() {
        return Err(query_error("SQLite reports that this statement writes; only reads run here").with_code(Some("SQLITE_READONLY".into())));
    }
    let declared: Vec<(String, Option<String>)> = stmt.columns().map(|c| (c.name().to_string(), c.decl_type().map(str::to_string))).collect();
    let names: Vec<(String, ColumnKind)> = declared.iter().map(|(n, _)| (n.clone(), ColumnKind::Text)).collect();
    export::unique(&names)?;
    for (i, v) in st.values.iter().enumerate() {
        let r = match v {
            None | Some(Value::Null) => stmt.raw_bind_parameter(i + 1, rusqlite::types::Null),
            Some(Value::Bool(b)) => stmt.raw_bind_parameter(i + 1, b),
            Some(Value::Number(n)) => match n.as_i64() {
                Some(x) => stmt.raw_bind_parameter(i + 1, x),
                None => stmt.raw_bind_parameter(i + 1, n.as_f64().unwrap_or_default()),
            },
            Some(Value::String(s)) => stmt.raw_bind_parameter(i + 1, s),
            Some(_) => return Err(Error::invalid("Parameters are text, numbers or true/false")),
        };
        r.map_err(|e| sqlite_error(e, false))?;
    }
    let mut seen = vec![export::Seen::default(); declared.len()];
    let mut cursor = stmt.raw_query();
    let mut cut = false;
    while let Some(row) = cursor.next().map_err(|e| sqlite_error(e, false))? {
        if out.full() {
            cut = true;
            break;
        }
        let mut map = Map::new();
        for (i, (name, _)) in declared.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| sqlite_error(e, false))? {
                V::Null => Value::Null,
                V::Integer(x) => {
                    seen[i].integers = true;
                    Value::from(x)
                }
                V::Real(f) => {
                    seen[i].reals = true;
                    serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number)
                }
                V::Text(t) => {
                    let s = String::from_utf8_lossy(t).into_owned();
                    seen[i].text(&s);
                    Value::String(s)
                }
                V::Blob(_) => return Err(unsupported_column(name, "BLOB")),
            };
            map.insert(name.clone(), value);
        }
        out.write(&map)?;
    }
    let columns = declared.iter().zip(&seen).map(|((n, d), s)| (n.clone(), export::sqlite_kind(d.as_deref(), s))).collect();
    Ok((columns, cut))
}

/// Exports `st` from the file opened read-only, within `timeout`. A dropped export interrupts the statement.
pub(crate) async fn export_sqlite(path: &str, st: Statement, mut out: Ndjson, timeout: Duration) -> Result<(Ndjson, Vec<(String, ColumnKind)>, bool)> {
    let conn = sqlite_open(path)?;
    let interrupt = Interrupt(conn.get_interrupt_handle());
    let job = tokio::task::spawn_blocking(move || sqlite_export_rows(&conn, &st, &mut out).map(|(c, cut)| (out, c, cut)));
    tokio::pin!(job);
    match tokio::time::timeout(timeout, &mut job).await {
        Ok(joined) => joined.map_err(|_| Error::new(ErrorKind::Upstream, "SQLite stopped unexpectedly").at(Stage::Query))?,
        Err(_) => {
            interrupt.0.interrupt();
            let _ = job.await;
            Err(timed_out("The statement", timeout))
        }
    }
}

struct Interrupt(rusqlite::InterruptHandle);

impl Drop for Interrupt {
    fn drop(&mut self) {
        self.0.interrupt();
    }
}

// ---- catalog

/// One column of a table or view; `column` is None for a table without columns.
pub(crate) struct CatalogRow {
    pub schema: String,
    pub table: String,
    pub kind: String,
    pub column: Option<String>,
    pub ty: Option<String>,
}

pub(crate) struct Catalog {
    pub default_schema: Option<String>,
    pub rows: Vec<CatalogRow>,
    /// Set when the reader left something out before the row cap.
    pub truncated: bool,
}

type RawRow = (String, String, String, Option<String>, Option<String>);

fn catalog_rows(raw: Vec<RawRow>) -> Vec<CatalogRow> {
    raw.into_iter().map(|(schema, table, kind, column, ty)| CatalogRow { schema, table, kind, column, ty }).collect()
}

const PG_CATALOG: &str = "SELECT n.nspname::text, c.relname::text,
       CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END,
       a.attname::text, format_type(a.atttypid, a.atttypmod)
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
   AND n.nspname NOT IN ('pg_catalog', 'information_schema')
   AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
   AND has_schema_privilege(n.oid, 'USAGE')
 ORDER BY n.nspname, c.relname, a.attnum
 LIMIT $1";

const MYSQL_CATALOG: &str = "SELECT CAST(t.TABLE_SCHEMA AS CHAR), CAST(t.TABLE_NAME AS CHAR),
       CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END,
       CAST(c.COLUMN_NAME AS CHAR), CAST(c.COLUMN_TYPE AS CHAR)
  FROM information_schema.TABLES t
  LEFT JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
 WHERE (DATABASE() IS NULL AND t.TABLE_SCHEMA NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys'))
    OR t.TABLE_SCHEMA = DATABASE()
 ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME, c.ORDINAL_POSITION
 LIMIT ?";

const SQLITE_CATALOG: &str = "SELECT 'main', s.name, CASE s.type WHEN 'view' THEN 'view' ELSE 'table' END, p.name, p.type
  FROM sqlite_schema s
  LEFT JOIN pragma_table_info(s.name) p
 WHERE s.type IN ('table', 'view') AND s.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
 ORDER BY s.name, p.cid
 LIMIT ?1";

/// Reads up to `max_rows` catalog rows on a connection of `pool`, in a read-only transaction, within `timeout`.
pub(crate) async fn catalog(pool: &Pool, waiting: &Arc<AtomicU32>, ep: &Endpoint, password: &str, max_rows: usize, timeout: Duration) -> Result<Catalog> {
    crate::test_connection::lookup(&ep.host, ep.port, timeout).await?;
    let secrets = [password];
    let n = i64::try_from(max_rows).unwrap_or(i64::MAX);
    let budget = timeout + CONNECT_GRACE;
    match pool {
        Pool::Pg(p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            let work = async {
                let mut tx = pg_begin(&mut conn, timeout, &secrets).await?;
                let result = async {
                    let default_schema: Option<String> = sqlx::query_scalar("SELECT current_schema()::text").fetch_one(&mut *tx).await.map_err(|e| classify(e, &secrets, false))?;
                    let raw: Vec<RawRow> = sqlx::query_as(PG_CATALOG).bind(n).fetch_all(&mut *tx).await.map_err(|e| classify(e, &secrets, false))?;
                    Ok(Catalog { default_schema, rows: catalog_rows(raw), truncated: false })
                }
                .await;
                let _ = tx.rollback().await;
                result
            };
            let outcome = tokio::time::timeout(budget, work).await;
            settle(conn, outcome, timeout)
        }
        Pool::My(engine, p) => {
            let mut conn = acquire(p, waiting, &secrets).await?;
            let work = async {
                let mut tx = mysql_begin(*engine, &mut conn, timeout, &secrets).await?;
                let result = async {
                    let default_schema: Option<String> =
                        sqlx::query_scalar("SELECT CAST(DATABASE() AS CHAR)").fetch_one(&mut *tx).await.map_err(|e| classify(e, &secrets, false))?;
                    let raw: Vec<RawRow> = sqlx::query_as(MYSQL_CATALOG).bind(n).fetch_all(&mut *tx).await.map_err(|e| classify(e, &secrets, false))?;
                    Ok(Catalog { default_schema, rows: catalog_rows(raw), truncated: false })
                }
                .await;
                let _ = tx.rollback().await;
                result
            };
            let outcome = tokio::time::timeout(budget, work).await;
            settle(conn, outcome, timeout)
        }
    }
}

fn sqlite_catalog_rows(conn: &rusqlite::Connection, max_rows: usize) -> Result<Vec<CatalogRow>> {
    let mut stmt = conn.prepare(SQLITE_CATALOG).map_err(|e| sqlite_error(e, false))?;
    let n = i64::try_from(max_rows).unwrap_or(i64::MAX);
    let rows = stmt
        .query_map([n], |r| Ok(CatalogRow { schema: r.get(0)?, table: r.get(1)?, kind: r.get(2)?, column: r.get(3)?, ty: r.get(4)? }))
        .map_err(|e| sqlite_error(e, false))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| sqlite_error(e, false))?;
    Ok(rows)
}

/// The tables and columns of a SQLite file, opened read-only.
pub(crate) async fn sqlite_catalog(path: &str, max_rows: usize, timeout: Duration) -> Result<Catalog> {
    let conn = sqlite_open(path)?;
    let interrupt = conn.get_interrupt_handle();
    let job = tokio::task::spawn_blocking(move || sqlite_catalog_rows(&conn, max_rows));
    tokio::pin!(job);
    match tokio::time::timeout(timeout, &mut job).await {
        Ok(joined) => {
            let rows = joined.map_err(|_| Error::new(ErrorKind::Upstream, "SQLite stopped unexpectedly").at(Stage::Query))??;
            Ok(Catalog { default_schema: Some("main".into()), rows, truncated: false })
        }
        Err(_) => {
            interrupt.interrupt();
            let _ = job.await;
            Err(timed_out("SQLite", timeout))
        }
    }
}

// ---- SQLite

fn sqlite_error(e: rusqlite::Error, opening: bool) -> Error {
    match e {
        rusqlite::Error::MultipleStatement => query_error("Only one statement can run at a time"),
        rusqlite::Error::SqliteFailure(f, m) => {
            let stage = if opening { Stage::Config } else { Stage::Query };
            let message = if opening { "The SQLite file could not be opened" } else { "SQLite refused the statement" };
            Error::new(ErrorKind::Upstream, message)
                .at(stage)
                .with_code(Some(f.extended_code.to_string()))
                .with_detail(Some(crate::audit::redact(&m.unwrap_or_else(|| f.to_string()), &[])))
        }
        other => Error::new(ErrorKind::Upstream, "SQLite failed").at(if opening { Stage::Config } else { Stage::Query }).with_detail(Some(other.to_string())),
    }
}

pub(crate) fn sqlite_open(path: &str) -> Result<rusqlite::Connection> {
    use rusqlite::OpenFlags;
    let file = std::path::Path::new(path);
    if !file.is_file() {
        return Err(Error::new(ErrorKind::Upstream, "The SQLite file does not exist").at(Stage::Config));
    }
    let conn = rusqlite::Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| sqlite_error(e, true))?;
    conn.set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_ATTACHED, 0).map_err(|e| sqlite_error(e, true))?;
    conn.pragma_update(None, "query_only", true).map_err(|e| sqlite_error(e, true))?;
    conn.busy_timeout(Duration::from_secs(2)).map_err(|e| sqlite_error(e, true))?;
    Ok(conn)
}

fn sqlite_rows(conn: &rusqlite::Connection, st: &Statement, limits: &RunLimits) -> Result<QueryResult> {
    use rusqlite::types::ValueRef as V;
    let mut stmt = conn.prepare(&st.text).map_err(|e| sqlite_error(e, false))?;
    if !stmt.readonly() {
        return Err(query_error("SQLite reports that this statement writes; only reads run here").with_code(Some("SQLITE_READONLY".into())));
    }
    let names: Vec<String> = stmt.column_names().into_iter().map(str::to_string).collect();
    if names.len() > MAX_COLUMNS {
        return Err(limit(format!("A row has more than {MAX_COLUMNS} columns")));
    }
    for (i, v) in st.values.iter().enumerate() {
        let r = match v {
            None | Some(Value::Null) => stmt.raw_bind_parameter(i + 1, rusqlite::types::Null),
            Some(Value::Bool(b)) => stmt.raw_bind_parameter(i + 1, b),
            Some(Value::Number(n)) => match n.as_i64() {
                Some(x) => stmt.raw_bind_parameter(i + 1, x),
                None => stmt.raw_bind_parameter(i + 1, n.as_f64().unwrap_or_default()),
            },
            Some(Value::String(s)) => stmt.raw_bind_parameter(i + 1, s),
            Some(_) => return Err(Error::invalid("Parameters are text, numbers or true/false")),
        };
        r.map_err(|e| sqlite_error(e, false))?;
    }
    let mut cursor = stmt.raw_query();
    let (mut rows, mut bytes) = (Vec::new(), 0usize);
    while let Some(row) = cursor.next().map_err(|e| sqlite_error(e, false))? {
        let mut out = Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i).map_err(|e| sqlite_error(e, false))? {
                V::Null => Value::Null,
                V::Integer(x) => Value::from(x),
                V::Real(f) => number(f),
                V::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
                V::Blob(_) => return Err(unsupported_column(name, "BLOB")),
            };
            add_column(&mut out, name, value)?;
        }
        push_row(&mut rows, &mut bytes, out, limits)?;
    }
    validate_rows_from(Value::Array(rows), limits, "The statement")
}

/// Opens the file read-only and runs `st`, or only reads the schema when `None`.
pub async fn run_sqlite(path: &str, st: Option<Statement>, limits: &RunLimits) -> Result<QueryResult> {
    let conn = sqlite_open(path)?;
    let interrupt = conn.get_interrupt_handle();
    let limits_copy = *limits;
    let job = tokio::task::spawn_blocking(move || match st {
        None => conn
            .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get::<_, i64>(0))
            .map(|_| QueryResult { rows: vec![] })
            .map_err(|e| sqlite_error(e, true)),
        Some(st) => sqlite_rows(&conn, &st, &limits_copy),
    });
    tokio::pin!(job);
    match tokio::time::timeout(limits.timeout, &mut job).await {
        Ok(joined) => joined.map_err(|_| Error::new(ErrorKind::Upstream, "SQLite stopped unexpectedly").at(Stage::Query))?,
        Err(_) => {
            interrupt.interrupt();
            let _ = job.await;
            Err(timed_out("The statement", limits.timeout))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("trama-sql-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("data.db");
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE t (id INTEGER, name TEXT, score REAL, raw BLOB);
             INSERT INTO t VALUES (1, 'uno', 1.5, NULL), (2, 'dos', NULL, x'00ff');",
        )
        .unwrap();
        path
    }

    fn st(text: &str, values: Vec<Option<Value>>) -> Option<Statement> {
        Some(Statement { text: text.into(), values })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_reads_binds_and_refuses_writes() {
        let path = temp_db("rw");
        let p = path.to_str().unwrap();
        let l = RunLimits::default();
        let r = run_sqlite(p, st("SELECT id, name, score FROM t WHERE id >= ?1 ORDER BY id", vec![Some(Value::from(1))]), &l).await.unwrap();
        assert_eq!(serde_json::to_value(&r).unwrap(), serde_json::json!({ "rows": [{ "id": 1, "name": "uno", "score": 1.5 }, { "id": 2, "name": "dos", "score": null }] }));
        let injected = run_sqlite(p, st("SELECT count(*) AS n FROM t WHERE name = ?1", vec![Some(Value::from("x' OR '1'='1"))]), &l).await.unwrap();
        assert_eq!(injected.rows[0]["n"], 0);
        for write in ["INSERT INTO t (id) VALUES (3)", "UPDATE t SET name = 'x'", "DELETE FROM t", "CREATE TABLE u (a)", "DROP TABLE t", "VACUUM INTO '/tmp/trama-copy.db'", "PRAGMA user_version = 3"] {
            let e = run_sqlite(p, st(write, vec![]), &l).await.unwrap_err();
            assert_eq!(e.stage, Some(Stage::Query), "{write}: {e:?}");
        }
        assert!(run_sqlite(p, st(&format!("ATTACH DATABASE '{p}' AS other"), vec![]), &l).await.is_err());
        let two = run_sqlite(p, st("SELECT 1; DELETE FROM t", vec![]), &l).await.unwrap_err();
        assert_eq!(two.message, "Only one statement can run at a time");
        let blob = run_sqlite(p, st("SELECT raw FROM t WHERE id = 2", vec![]), &l).await.unwrap_err();
        assert!(blob.message.contains("BLOB"), "{}", blob.message);
        let dup = run_sqlite(p, st("SELECT id, id FROM t", vec![]), &l).await.unwrap_err();
        assert!(dup.message.contains("aliases"));
        let few = RunLimits { max_rows: 1, ..Default::default() };
        assert_eq!(run_sqlite(p, st("SELECT id FROM t", vec![]), &few).await.unwrap_err().kind, ErrorKind::Limit);
        let c = rusqlite::Connection::open(&path).unwrap();
        assert_eq!(c.query_row("SELECT count(*) FROM t", [], |r| r.get::<_, i64>(0)).unwrap(), 2);
        assert!(!std::path::Path::new("/tmp/trama-copy.db").exists());
        assert!(run_sqlite(p, None, &l).await.is_ok());
        assert_eq!(run_sqlite("/nonexistent/x.db", None, &l).await.unwrap_err().stage, Some(Stage::Config));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_statements_stop_at_the_time_limit() {
        let path = temp_db("slow");
        let l = RunLimits { timeout: Duration::from_millis(200), ..Default::default() };
        let slow = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c";
        let e = run_sqlite(path.to_str().unwrap(), st(slow, vec![]), &l).await.unwrap_err();
        assert_eq!((e.kind, e.stage), (ErrorKind::Limit, Some(Stage::Timeout)));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sqlite_exports_stream_typed_rows_and_stop_at_the_row_limit() {
        use crate::export::ColumnKind as K;
        let path = temp_db("export");
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE v (code TEXT, day DATE, at TIMESTAMP, n INTEGER, amount NUMERIC(10,2), note);
             INSERT INTO v VALUES ('00123', '2026-03-01', '2026-03-01 10:00:00', 1, 10, 'a'), (NULL, '2026-03-02', '2026-03-02T11:30:00.5', 2, 12.5, 3), ('7', NULL, NULL, NULL, NULL, NULL);",
        )
        .unwrap();
        let target = path.with_file_name("v.ndjson");
        let st = |text: &str| Statement { text: text.into(), values: vec![] };
        let (out, columns, cut) = export_sqlite(path.to_str().unwrap(), st("SELECT * FROM v ORDER BY rowid"), Ndjson::create(&target, 10).unwrap(), Duration::from_secs(5)).await.unwrap();
        let done = out.finish(columns, cut).unwrap();
        let kinds: Vec<K> = done.columns.iter().map(|(_, k)| *k).collect();
        assert_eq!(kinds, [K::Text, K::Date, K::Datetime, K::Integer, K::Number, K::Text]);
        assert_eq!((done.rows, done.cut), (3, false));
        let first: Value = serde_json::from_str(std::fs::read_to_string(&target).unwrap().lines().next().unwrap()).unwrap();
        assert_eq!(first, serde_json::json!({ "code": "00123", "day": "2026-03-01", "at": "2026-03-01 10:00:00", "n": 1, "amount": 10, "note": "a" }));
        let (out, columns, cut) = export_sqlite(path.to_str().unwrap(), st("SELECT id FROM t"), Ndjson::create(&target, 1).unwrap(), Duration::from_secs(5)).await.unwrap();
        let cut = out.finish(columns, cut).unwrap();
        assert_eq!((cut.rows, cut.cut), (1, true));
        let e = export_sqlite(path.to_str().unwrap(), st("DELETE FROM v"), Ndjson::create(&target, 10).unwrap(), Duration::from_secs(5)).await.err().unwrap();
        assert_eq!(e.stage, Some(Stage::Query));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn auth_codes_read_as_auth() {
        assert!(AUTH_CODES.contains(&"28P01") && AUTH_CODES.contains(&"1045"));
    }
}
