//! BigQuery rows to flat JSON by the answer's schema, and parameters to `queryParameters`.

use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{self, ColumnKind};
use crate::operations::ParameterType;
use crate::parse::text_fits;
use crate::sql::{add_column, number, CatalogRow};
use serde_json::{json, Map, Value};

/// Integers beyond ±(2^53 − 1) lose digits as JSON numbers.
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn name(field: &Value) -> &str {
    field.get("name").and_then(Value::as_str).unwrap_or_default()
}

fn kind(field: &Value) -> &str {
    field.get("type").and_then(Value::as_str).unwrap_or_default()
}

fn repeated(field: &Value) -> bool {
    field.get("mode").and_then(Value::as_str) == Some("REPEATED")
}

fn record(field: &Value) -> bool {
    matches!(kind(field), "RECORD" | "STRUCT")
}

fn subfields(field: &Value) -> &[Value] {
    field.get("fields").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// The `v` of each cell of a row or struct: `{"f": [{"v": …}, …]}`.
fn cells(raw: &Value) -> Vec<&Value> {
    raw.get("f").and_then(Value::as_array).map(|f| f.iter().map(|c| c.get("v").unwrap_or(&Value::Null)).collect()).unwrap_or_default()
}

fn integer(s: &str) -> Value {
    match s.parse::<i64>() {
        Ok(n) if (-SAFE_INTEGER..=SAFE_INTEGER).contains(&n) => Value::from(n),
        _ => Value::String(s.into()),
    }
}

/// Microseconds since the epoch, as `formatOptions.useInt64Timestamp` sends them, to ISO-8601 UTC.
fn timestamp(s: &str) -> Value {
    let iso = s.parse::<i64>().ok().and_then(chrono::DateTime::from_timestamp_micros).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true));
    Value::String(iso.unwrap_or_else(|| s.into()))
}

fn scalar(field: &Value, v: &Value) -> Result<Value> {
    let Some(s) = v.as_str() else { return Ok(v.clone()) };
    Ok(match kind(field) {
        "INTEGER" | "INT64" => integer(s),
        "FLOAT" | "FLOAT64" => s.parse::<f64>().map_or_else(|_| Value::String(s.into()), number),
        "BOOLEAN" | "BOOL" => Value::Bool(s == "true"),
        "TIMESTAMP" => timestamp(s),
        "BYTES" => {
            let column = name(field);
            return Err(Error::new(
                ErrorKind::Upstream,
                format!("Column \"{column}\" has type BYTES, which is not returned as is; cast it in the statement, for example TO_BASE64({column})"),
            )
            .at(Stage::Query));
        }
        _ => Value::String(s.into()),
    })
}

/// A value with its structure kept: structs as objects, arrays as lists.
fn nested(field: &Value, v: &Value) -> Result<Value> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    if repeated(field) {
        let item = Value::Object(field.as_object().into_iter().flatten().filter(|(k, _)| *k != "mode").map(|(k, x)| (k.clone(), x.clone())).collect());
        let items = v.as_array().map_or(&[][..], Vec::as_slice);
        return items.iter().map(|i| nested(&item, i.get("v").unwrap_or(&Value::Null))).collect::<Result<Vec<_>>>().map(Value::Array);
    }
    if record(field) {
        let mut out = Map::new();
        for (sub, x) in subfields(field).iter().zip(cells(v)) {
            out.insert(name(sub).into(), nested(sub, x)?);
        }
        return Ok(Value::Object(out));
    }
    scalar(field, v)
}

/// A value nested below a column: its JSON text, or null when the text is over 2,048 characters.
fn as_text(field: &Value, v: &Value) -> Result<Value> {
    let inner = nested(field, v)?;
    if inner.is_null() {
        return Ok(inner);
    }
    let text = inner.to_string();
    Ok(if text_fits(&text) { Value::String(text) } else { Value::Null })
}

/// One column: a scalar, a list of scalars, or the JSON text of anything deeper.
fn column(field: &Value, v: &Value) -> Result<Value> {
    match (repeated(field), record(field)) {
        (true, false) => nested(field, v),
        (false, false) => scalar(field, v),
        _ => as_text(field, v),
    }
}

/// A row by `fields`: a struct column becomes `column.field` columns, one level deep.
pub(super) fn row(fields: &[Value], raw: &Value) -> Result<Map<String, Value>> {
    let mut out = Map::new();
    for (field, v) in fields.iter().zip(cells(raw)) {
        if !record(field) || repeated(field) {
            add_column(&mut out, name(field), column(field, v)?)?;
            continue;
        }
        let inner = if v.is_null() { vec![&Value::Null; subfields(field).len()] } else { cells(v) };
        for (sub, x) in subfields(field).iter().zip(inner) {
            let value = if record(sub) || repeated(sub) { as_text(sub, x)? } else { scalar(sub, x)? };
            add_column(&mut out, &format!("{}.{}", name(field), name(sub)), value)?;
        }
    }
    Ok(out)
}

/// The columns `row` makes of `fields`, with the type of each in an export.
pub(super) fn columns(fields: &[Value]) -> Vec<(String, ColumnKind)> {
    let mut out = Vec::new();
    for field in fields {
        if !record(field) || repeated(field) {
            out.push((name(field).to_string(), export::bigquery_kind(kind(field), repeated(field) || record(field))));
            continue;
        }
        for sub in subfields(field) {
            out.push((format!("{}.{}", name(field), name(sub)), export::bigquery_kind(kind(sub), repeated(sub) || record(sub))));
        }
    }
    out
}

/// A row of the catalog query: table, kind, column, type.
pub(super) fn catalog_row(dataset: &str, row: &Value) -> CatalogRow {
    let cell = |i: usize| row.as_object().and_then(|m| m.values().nth(i)).and_then(Value::as_str).map(str::to_string);
    CatalogRow { schema: dataset.into(), table: cell(0).unwrap_or_default(), kind: cell(1).unwrap_or_else(|| "table".into()), column: cell(2), ty: cell(3) }
}

fn number_parameter(n: &serde_json::Number) -> (&'static str, String) {
    if let Some(i) = n.as_i64() {
        return ("INT64", i.to_string());
    }
    match n.as_f64() {
        Some(f) if f.fract() == 0.0 && f.abs() < 9.2e18 => ("INT64", format!("{f:.0}")),
        _ => ("FLOAT64", n.to_string()),
    }
}

/// `string` → STRING, `boolean` → BOOL, `number` → INT64 when whole, else FLOAT64. A missing value binds a NULL of its type.
fn parameter(name: &str, kind: ParameterType, value: Option<&Value>) -> Value {
    let (ty, text) = match (kind, value) {
        (ParameterType::String, v) => ("STRING", v.and_then(Value::as_str).map(str::to_string)),
        (ParameterType::Boolean, v) => ("BOOL", v.and_then(Value::as_bool).map(|b| b.to_string())),
        (ParameterType::Number, Some(Value::Number(n))) => {
            let (ty, text) = number_parameter(n);
            (ty, Some(text))
        }
        (ParameterType::Number, _) => ("INT64", None),
    };
    json!({ "name": name, "parameterType": { "type": ty }, "parameterValue": { "value": text } })
}

pub(super) fn parameters(params: &[(String, ParameterType, Option<Value>)]) -> Vec<Value> {
    params.iter().map(|(name, kind, value)| parameter(name, *kind, value.as_ref())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integers_outside_the_safe_range_stay_text() {
        assert_eq!(integer("-9007199254740991"), Value::from(-9_007_199_254_740_991_i64));
        assert_eq!(integer("-9223372036854775808"), Value::String("-9223372036854775808".into()));
        assert_eq!(integer("9007199254740992"), Value::String("9007199254740992".into()));
    }
}
