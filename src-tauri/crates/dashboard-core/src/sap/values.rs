//! OData values to the column types of Contract 1.

use super::metadata::Property;
use crate::export::ColumnKind;
use crate::rest;
use serde_json::{Map, Value};

pub(super) fn kind(p: &Property) -> ColumnKind {
    match p.ty.as_str() {
        "Edm.Decimal" | "Edm.Double" | "Edm.Single" => ColumnKind::Number,
        "Edm.Byte" | "Edm.SByte" | "Edm.Int16" | "Edm.Int32" | "Edm.Int64" => ColumnKind::Integer,
        "Edm.Boolean" => ColumnKind::Boolean,
        "Edm.Date" => ColumnKind::Date,
        "Edm.DateTime" if p.date_only => ColumnKind::Date,
        "Edm.DateTime" | "Edm.DateTimeOffset" => ColumnKind::Datetime,
        _ => ColumnKind::Text,
    }
}

/// `/Date(1735689600000)/` or `/Date(1735689600000+0060)/`: milliseconds since 1970 in UTC.
/// The offset only says where the value was written; the instant is the milliseconds.
fn ms_date(s: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    let inner = s.strip_prefix("/Date(")?.strip_suffix(")/")?;
    let cut = inner.char_indices().skip(1).find(|(_, c)| *c == '+' || *c == '-').map_or(inner.len(), |(i, _)| i);
    let (ms, offset) = inner.split_at(cut);
    if !offset.is_empty() && !(offset.len() >= 2 && offset.len() <= 5 && offset[1..].bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    chrono::DateTime::from_timestamp_millis(ms.parse().ok()?)
}

/// `PT12H30M05S` to `12:30:05`.
fn time_of_day(s: &str) -> Option<String> {
    let rest = s.strip_prefix("PT")?;
    let (mut h, mut m, mut sec) = (0u64, 0u64, "00".to_string());
    let mut num = String::new();
    for c in rest.chars() {
        match c {
            '0'..='9' | '.' => num.push(c),
            'H' => h = std::mem::take(&mut num).parse().ok()?,
            'M' => m = std::mem::take(&mut num).parse().ok()?,
            'S' => {
                let n = std::mem::take(&mut num);
                let (int, frac) = n.split_once('.').map_or((n.as_str(), None), |(i, f)| (i, Some(f)));
                sec = format!("{:02}{}", int.parse::<u64>().ok()?, frac.map(|f| format!(".{f}")).unwrap_or_default());
            }
            _ => return None,
        }
    }
    num.is_empty().then(|| format!("{h:02}:{m:02}:{sec}"))
}

fn deferred(v: &Value) -> bool {
    v.as_object().is_some_and(|m| m.contains_key("__deferred"))
}

/// A nested value without `__metadata`, deferred links and annotations; `{"results": […]}` as the list.
pub(super) fn clean(v: &Value) -> Value {
    match v {
        Value::Object(m) => {
            if let Some(Value::Array(items)) = m.get("results").filter(|_| m.keys().all(|k| k == "results" || k.starts_with("__"))) {
                return Value::Array(items.iter().map(clean).collect());
            }
            if deferred(v) {
                return Value::Null;
            }
            let kept: Map<String, Value> = m.iter().filter(|(k, v)| !k.starts_with("__") && !k.contains('@') && !deferred(v)).map(|(k, v)| (k.clone(), clean(v))).collect();
            Value::Object(kept)
        }
        Value::Array(items) => Value::Array(items.iter().map(clean).collect()),
        other => other.clone(),
    }
}

/// True for keys of a row that are not columns: `__metadata`, annotations, deferred navigation.
pub(super) fn skipped(key: &str, v: &Value) -> bool {
    key.starts_with("__") || key.contains('@') || deferred(v)
}

/// A value of a column of type `kind` (Edm type `edm`) in run form.
pub(super) fn cell(kind: ColumnKind, edm: &str, v: &Value) -> Value {
    if v.is_null() || deferred(v) {
        return Value::Null;
    }
    match kind {
        ColumnKind::Number => rest::number(v),
        ColumnKind::Integer => rest::integer(v),
        ColumnKind::Boolean => rest::boolean(v),
        ColumnKind::Datetime => v.as_str().and_then(|s| ms_date(s).map(rest::utc).or_else(|| rest::datetime_text(s))).unwrap_or(Value::Null),
        ColumnKind::Date => v.as_str().and_then(|s| ms_date(s).map(|t| Value::String(t.date_naive().to_string())).or_else(|| rest::date_text(s))).unwrap_or(Value::Null),
        ColumnKind::Text => match v {
            Value::String(s) if edm == "Edm.Time" => Value::String(time_of_day(s).unwrap_or_else(|| s.clone())),
            Value::String(s) => Value::String(s.clone()),
            Value::Object(_) | Value::Array(_) => rest::json_text(&clean(v)),
            other => Value::String(other.to_string()),
        },
    }
}

/// The column type of a value whose property the metadata does not name.
pub(super) fn guess(v: &Value) -> ColumnKind {
    match v {
        Value::Bool(_) => ColumnKind::Boolean,
        Value::Number(n) if n.is_i64() || n.is_u64() => ColumnKind::Integer,
        Value::Number(_) => ColumnKind::Number,
        Value::String(s) if ms_date(s).is_some() => ColumnKind::Datetime,
        _ => ColumnKind::Text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn prop(ty: &str, date_only: bool) -> Property {
        Property { name: "x".into(), ty: ty.into(), date_only, label: None }
    }

    #[test]
    fn edm_types_take_their_column_types() {
        assert_eq!(kind(&prop("Edm.Decimal", false)), ColumnKind::Number);
        assert_eq!(kind(&prop("Edm.Single", false)), ColumnKind::Number);
        assert_eq!(kind(&prop("Edm.Int64", false)), ColumnKind::Integer);
        assert_eq!(kind(&prop("Edm.Byte", false)), ColumnKind::Integer);
        assert_eq!(kind(&prop("Edm.DateTime", true)), ColumnKind::Date);
        assert_eq!(kind(&prop("Edm.DateTime", false)), ColumnKind::Datetime);
        assert_eq!(kind(&prop("Edm.DateTimeOffset", false)), ColumnKind::Datetime);
        assert_eq!(kind(&prop("Edm.Date", false)), ColumnKind::Date);
        assert_eq!(kind(&prop("Edm.Time", false)), ColumnKind::Text);
        assert_eq!(kind(&prop("Edm.Guid", false)), ColumnKind::Text);
    }

    #[test]
    fn v2_values_are_converted() {
        assert_eq!(cell(ColumnKind::Datetime, "Edm.DateTime", &json!("/Date(1735689600000)/")), json!("2025-01-01T00:00:00Z"));
        assert_eq!(cell(ColumnKind::Datetime, "Edm.DateTimeOffset", &json!("/Date(1735689600500+0000)/")), json!("2025-01-01T00:00:00.500Z"));
        assert_eq!(cell(ColumnKind::Datetime, "Edm.DateTime", &json!("/Date(-86400000)/")), json!("1969-12-31T00:00:00Z"));
        assert_eq!(cell(ColumnKind::Date, "Edm.DateTime", &json!("/Date(1735689600000)/")), json!("2025-01-01"));
        assert_eq!(cell(ColumnKind::Datetime, "Edm.DateTimeOffset", &json!("2025-01-01T03:00:00-03:00")), json!("2025-01-01T06:00:00Z"));
        assert_eq!(cell(ColumnKind::Date, "Edm.Date", &json!("2025-01-01")), json!("2025-01-01"));
        assert_eq!(cell(ColumnKind::Text, "Edm.Time", &json!("PT12H30M00S")), json!("12:30:00"));
        assert_eq!(cell(ColumnKind::Text, "Edm.Time", &json!("PT8H5M3.25S")), json!("08:05:03.25"));
        assert_eq!(cell(ColumnKind::Number, "Edm.Decimal", &json!("1234.50")), json!(1234.5));
        assert_eq!(cell(ColumnKind::Number, "Edm.Double", &json!("1.5E+01")), json!(15.0));
        assert_eq!(cell(ColumnKind::Integer, "Edm.Int64", &json!("00042")), json!(42));
        assert_eq!(cell(ColumnKind::Text, "Edm.String", &json!("0000100042")), json!("0000100042"));
        assert_eq!(cell(ColumnKind::Datetime, "Edm.DateTime", &json!("/Date(x)/")), Value::Null);
        assert_eq!(cell(ColumnKind::Text, "Edm.String", &json!({ "__deferred": { "uri": "https://sap.example.com/x" } })), Value::Null);
    }

    #[test]
    fn expanded_navigation_is_json_text_without_metadata() {
        let v = json!({ "results": [{ "__metadata": { "uri": "u" }, "ItemNo": "10", "to_Order": { "__deferred": { "uri": "u" } } }] });
        assert_eq!(cell(ColumnKind::Text, "", &v), json!("[{\"ItemNo\":\"10\"}]"));
    }
}
