//! Exports of one read-only query to NDJSON for data preparation: rows stream to a
//! file, one object per row, with a column type per column. Own limits: rows and time,
//! no byte or column cap. Datetimes are written without zone; zoned values in UTC.

use crate::error::{Error, ErrorKind, Result, Stage};
use serde::Serialize;
use serde_json::{Map, Value};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Duration;

pub const MAX_ROWS: u64 = 5_000_000;
pub const TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExportLimits {
    pub max_rows: u64,
    pub timeout: Duration,
}

impl Default for ExportLimits {
    fn default() -> Self {
        Self { max_rows: MAX_ROWS, timeout: TIMEOUT }
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ColumnKind {
    Text,
    Number,
    Integer,
    Date,
    Datetime,
    Boolean,
}

/// What an export wrote: the column types, the rows, and whether it stopped at the row limit.
#[derive(Clone, Debug, PartialEq)]
pub struct Exported {
    pub columns: Vec<(String, ColumnKind)>,
    pub rows: u64,
    pub cut: bool,
}

const DATETIME: &str = "%Y-%m-%d %H:%M:%S%.f";

/// A PostgreSQL type name, as sqlx reports it, to the column type of its export; `None` when
/// the export path does not read it.
pub(crate) fn pg_kind(name: &str) -> Option<ColumnKind> {
    Some(match name {
        "BOOL" => ColumnKind::Boolean,
        "INT2" | "INT4" | "INT8" | "OID" => ColumnKind::Integer,
        "FLOAT4" | "FLOAT8" | "NUMERIC" => ColumnKind::Number,
        "DATE" => ColumnKind::Date,
        "TIMESTAMP" | "TIMESTAMPTZ" => ColumnKind::Datetime,
        "TEXT" | "VARCHAR" | "CHAR" | "NAME" | "\"CHAR\"" | "UNKNOWN" | "citext" | "UUID" | "TIME" | "JSON" | "JSONB" => ColumnKind::Text,
        "BOOL[]" | "INT2[]" | "INT4[]" | "INT8[]" | "FLOAT4[]" | "FLOAT8[]" | "NUMERIC[]" | "TEXT[]" | "VARCHAR[]" | "CHAR[]" | "NAME[]" | "UUID[]" => ColumnKind::Text,
        _ => return None,
    })
}

pub(crate) fn mysql_kind(name: &str) -> Option<ColumnKind> {
    Some(match name {
        "BOOLEAN" => ColumnKind::Boolean,
        "TINYINT" | "SMALLINT" | "INT" | "MEDIUMINT" | "BIGINT" | "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "INT UNSIGNED" | "MEDIUMINT UNSIGNED" | "BIGINT UNSIGNED" | "YEAR" => ColumnKind::Integer,
        "FLOAT" | "DOUBLE" | "DECIMAL" => ColumnKind::Number,
        "DATE" => ColumnKind::Date,
        "DATETIME" | "TIMESTAMP" => ColumnKind::Datetime,
        "CHAR" | "VARCHAR" | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "ENUM" | "SET" | "JSON" | "TIME" => ColumnKind::Text,
        _ => return None,
    })
}

/// A BigQuery field to the column type of its export; repeated and record fields are JSON text.
pub(crate) fn bigquery_kind(kind: &str, repeated: bool) -> ColumnKind {
    if repeated {
        return ColumnKind::Text;
    }
    match kind {
        "INTEGER" | "INT64" => ColumnKind::Integer,
        "FLOAT" | "FLOAT64" | "NUMERIC" | "BIGNUMERIC" | "DECIMAL" | "BIGDECIMAL" => ColumnKind::Number,
        "BOOLEAN" | "BOOL" => ColumnKind::Boolean,
        "DATE" => ColumnKind::Date,
        "DATETIME" | "TIMESTAMP" => ColumnKind::Datetime,
        _ => ColumnKind::Text,
    }
}

/// A datetime text with or without zone, as the query paths write it, to UTC without zone.
fn datetime(s: &str) -> Option<String> {
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(t.naive_utc().format(DATETIME).to_string());
    }
    ["%Y-%m-%dT%H:%M:%S%.f", DATETIME].iter().find_map(|f| chrono::NaiveDateTime::parse_from_str(s, f).ok()).map(|t| t.format(DATETIME).to_string())
}

fn float(f: f64) -> Value {
    serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number)
}

/// A value as the query paths read it, written as its column type: decimals as numbers,
/// integers past the JavaScript range as integers, zoned datetimes in UTC, lists and JSON as text.
pub(crate) fn cell(kind: ColumnKind, v: Value) -> Value {
    match (kind, v) {
        (_, Value::Null) => Value::Null,
        (ColumnKind::Number, Value::String(s)) => s.trim().parse::<f64>().map_or(Value::Null, float),
        (ColumnKind::Number, Value::Number(n)) => n.as_f64().map_or(Value::Null, float),
        (ColumnKind::Integer, Value::String(s)) => s.parse::<i64>().map(Value::from).or_else(|_| s.parse::<u64>().map(Value::from)).unwrap_or(Value::String(s)),
        (ColumnKind::Datetime, Value::String(s)) => Value::String(datetime(&s).unwrap_or(s)),
        (ColumnKind::Text, v @ (Value::Array(_) | Value::Object(_) | Value::Number(_) | Value::Bool(_))) => Value::String(v.to_string()),
        (_, v) => v,
    }
}

/// Values SQLite stored in a column, seen while streaming, to decide its type at the end.
#[derive(Default, Clone, Debug)]
pub(crate) struct Seen {
    pub integers: bool,
    pub reals: bool,
    pub texts: bool,
    pub not_dates: bool,
    pub not_datetimes: bool,
}

impl Seen {
    pub fn text(&mut self, s: &str) {
        self.texts = true;
        self.not_dates |= chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_err();
        self.not_datetimes |= ["%Y-%m-%dT%H:%M:%S%.f", DATETIME].iter().all(|f| chrono::NaiveDateTime::parse_from_str(s, f).is_err());
    }
}

/// The type of a SQLite column from its declared type and the values it held: a declared
/// date or datetime holds when every text parses as one; anything mixed with text is text.
pub(crate) fn sqlite_kind(declared: Option<&str>, seen: &Seen) -> ColumnKind {
    let declared = declared.unwrap_or_default().to_ascii_uppercase();
    let real = !declared.contains("INT") && ["REAL", "FLOA", "DOUB", "NUM", "DEC"].iter().any(|t| declared.contains(t));
    match (seen.texts, seen.integers || seen.reals) {
        (true, true) => ColumnKind::Text,
        (false, true) if seen.reals || real => ColumnKind::Number,
        (false, true) => ColumnKind::Integer,
        (true, false) if declared == "DATE" && !seen.not_dates => ColumnKind::Date,
        (true, false) if (declared.contains("DATETIME") || declared.contains("TIMESTAMP")) && !seen.not_datetimes => ColumnKind::Datetime,
        (true, false) => ColumnKind::Text,
        (false, false) => match declared.as_str() {
            d if d.contains("INT") => ColumnKind::Integer,
            _ if real => ColumnKind::Number,
            "DATE" => ColumnKind::Date,
            d if d.contains("DATETIME") || d.contains("TIMESTAMP") => ColumnKind::Datetime,
            _ => ColumnKind::Text,
        },
    }
}

/// The NDJSON file of an export, counting rows.
pub(crate) struct Ndjson {
    out: BufWriter<std::fs::File>,
    pub rows: u64,
    pub max_rows: u64,
}

fn write_error(e: impl std::fmt::Display) -> Error {
    Error::new(ErrorKind::Storage, format!("The export file cannot be written: {e}"))
}

impl Ndjson {
    pub fn create(path: &Path, max_rows: u64) -> Result<Self> {
        let file = std::fs::File::create(path).map_err(write_error)?;
        Ok(Self { out: BufWriter::with_capacity(1 << 16, file), rows: 0, max_rows })
    }

    pub fn full(&self) -> bool {
        self.rows >= self.max_rows
    }

    pub fn write(&mut self, row: &Map<String, Value>) -> Result<()> {
        serde_json::to_writer(&mut self.out, row).map_err(write_error)?;
        self.out.write_all(b"\n").map_err(write_error)?;
        self.rows += 1;
        Ok(())
    }

    pub fn finish(mut self, columns: Vec<(String, ColumnKind)>, cut: bool) -> Result<Exported> {
        self.out.flush().map_err(write_error)?;
        Ok(Exported { columns, rows: self.rows, cut })
    }
}

/// A column name that appears twice cannot key an NDJSON row.
pub(crate) fn unique(columns: &[(String, ColumnKind)]) -> Result<()> {
    let mut seen = std::collections::HashSet::new();
    match columns.iter().find(|(n, _)| !seen.insert(n.as_str())) {
        Some((n, _)) => Err(Error::new(ErrorKind::Upstream, format!("Two columns are named \"{n}\"; give them different aliases")).at(Stage::Query)),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn database_types_map_to_column_types() {
        assert_eq!(pg_kind("NUMERIC"), Some(ColumnKind::Number));
        assert_eq!(pg_kind("INT8"), Some(ColumnKind::Integer));
        assert_eq!(pg_kind("TIMESTAMPTZ"), Some(ColumnKind::Datetime));
        assert_eq!(pg_kind("TIMESTAMP"), Some(ColumnKind::Datetime));
        assert_eq!(pg_kind("DATE"), Some(ColumnKind::Date));
        assert_eq!(pg_kind("BOOL"), Some(ColumnKind::Boolean));
        assert_eq!(pg_kind("VARCHAR"), Some(ColumnKind::Text));
        assert_eq!(pg_kind("JSONB"), Some(ColumnKind::Text));
        assert_eq!(pg_kind("INT4[]"), Some(ColumnKind::Text));
        assert_eq!(pg_kind("BYTEA"), None);
        assert_eq!(mysql_kind("DECIMAL"), Some(ColumnKind::Number));
        assert_eq!(mysql_kind("BIGINT UNSIGNED"), Some(ColumnKind::Integer));
        assert_eq!(mysql_kind("TIMESTAMP"), Some(ColumnKind::Datetime));
        assert_eq!(mysql_kind("BOOLEAN"), Some(ColumnKind::Boolean));
        assert_eq!(mysql_kind("BLOB"), None);
        assert_eq!(bigquery_kind("NUMERIC", false), ColumnKind::Number);
        assert_eq!(bigquery_kind("INT64", false), ColumnKind::Integer);
        assert_eq!(bigquery_kind("TIMESTAMP", false), ColumnKind::Datetime);
        assert_eq!(bigquery_kind("INT64", true), ColumnKind::Text);
        assert_eq!(bigquery_kind("GEOGRAPHY", false), ColumnKind::Text);
    }

    #[test]
    fn values_are_written_as_their_column_type() {
        assert_eq!(cell(ColumnKind::Number, json!("12.300000000")), json!(12.3));
        assert_eq!(cell(ColumnKind::Number, json!("NaN")), Value::Null);
        assert_eq!(cell(ColumnKind::Integer, json!("9007199254740993")), json!(9_007_199_254_740_993_i64));
        assert_eq!(cell(ColumnKind::Datetime, json!("2026-03-01T02:30:00Z")), json!("2026-03-01 02:30:00"));
        assert_eq!(cell(ColumnKind::Datetime, json!("2026-03-01T02:30:00.25-03:00")), json!("2026-03-01 05:30:00.250"));
        assert_eq!(cell(ColumnKind::Datetime, json!("2026-03-01T02:30:00.123456")), json!("2026-03-01 02:30:00.123456"));
        assert_eq!(cell(ColumnKind::Date, json!("2026-03-01")), json!("2026-03-01"));
        assert_eq!(cell(ColumnKind::Text, json!("00123")), json!("00123"));
        assert_eq!(cell(ColumnKind::Text, json!([1, 2])), json!("[1,2]"));
        assert_eq!(cell(ColumnKind::Text, json!({ "a": 1 })), json!("{\"a\":1}"));
        assert_eq!(cell(ColumnKind::Boolean, json!(true)), json!(true));
        assert_eq!(cell(ColumnKind::Number, Value::Null), Value::Null);
    }

    #[test]
    fn sqlite_columns_take_the_type_their_values_allow() {
        let seen = |f: &dyn Fn(&mut Seen)| {
            let mut s = Seen::default();
            f(&mut s);
            s
        };
        let ints = seen(&|s| s.integers = true);
        let reals = seen(&|s| {
            s.integers = true;
            s.reals = true;
        });
        let dates = seen(&|s| s.text("2026-03-01"));
        let stamps = seen(&|s| s.text("2026-03-01 10:00:00"));
        let mixed = seen(&|s| {
            s.integers = true;
            s.text("x");
        });
        assert_eq!(sqlite_kind(Some("INTEGER"), &ints), ColumnKind::Integer);
        assert_eq!(sqlite_kind(None, &ints), ColumnKind::Integer);
        assert_eq!(sqlite_kind(Some("REAL"), &ints), ColumnKind::Number);
        assert_eq!(sqlite_kind(None, &reals), ColumnKind::Number);
        assert_eq!(sqlite_kind(Some("DATE"), &dates), ColumnKind::Date);
        assert_eq!(sqlite_kind(None, &dates), ColumnKind::Text);
        assert_eq!(sqlite_kind(Some("DATE"), &stamps), ColumnKind::Text);
        assert_eq!(sqlite_kind(Some("TIMESTAMP"), &stamps), ColumnKind::Datetime);
        assert_eq!(sqlite_kind(Some("INTEGER"), &mixed), ColumnKind::Text);
        assert_eq!(sqlite_kind(Some("NUMERIC(10,2)"), &Seen::default()), ColumnKind::Number);
        assert_eq!(sqlite_kind(None, &Seen::default()), ColumnKind::Text);
    }
}
