//! Connection types a system may name, `{{parameter}}` placeholders, and the values
//! bound to them, quoted for the text they go into.

use crate::manifest::{Parameter, ParameterType};
use serde_json::Value;
use std::collections::BTreeMap;

pub const FILE: &str = "FILE";

/// Connection types a recipe system may name, with the query kind of their statements (Contract 1).
pub const TYPES: &[(&str, Option<&str>)] = &[
    ("SAP_ODATA", Some("ODATA")),
    ("SALESFORCE", Some("SOQL")),
    ("ODOO", Some("ODOO")),
    ("POSTGRESQL", Some("SQL")),
    ("MYSQL", Some("SQL")),
    ("MARIADB", Some("SQL")),
    ("SQLITE", Some("SQL")),
    ("BIGQUERY", Some("SQL")),
    (FILE, None),
];

pub fn known_type(kind: &str) -> bool {
    TYPES.iter().any(|(t, _)| *t == kind)
}

/// The query kind a connection type runs; `None` for `FILE` and unknown types.
pub fn query_kind(kind: &str) -> Option<&'static str> {
    TYPES.iter().find(|(t, _)| *t == kind).and_then(|(_, q)| *q)
}

/// How a text value is written into the text around its placeholder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quote {
    /// SQL and OData: a quote is doubled.
    Sql,
    /// SOQL: backslash escapes.
    Soql,
    /// JSON string content (Odoo statements).
    Json,
    /// Board text: as given.
    Plain,
}

impl Quote {
    pub fn of_kind(query_kind: &str) -> Quote {
        match query_kind {
            "SOQL" => Quote::Soql,
            "ODOO" => Quote::Json,
            "SQL" | "ODATA" => Quote::Sql,
            _ => Quote::Plain,
        }
    }

    fn escape(self, s: &str) -> String {
        match self {
            Quote::Sql => s.replace('\'', "''"),
            Quote::Soql => s.replace('\\', "\\\\").replace('\'', "\\'"),
            Quote::Json => {
                let quoted = serde_json::to_string(s).unwrap_or_default();
                quoted[1..quoted.len().saturating_sub(1).max(1)].to_string()
            }
            Quote::Plain => s.to_string(),
        }
    }
}

/// The names of the `{{name}}` placeholders of `text`, in order, or the problem of a malformed one.
pub fn placeholders(text: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find("{{") {
        let after = &rest[at + 2..];
        let Some(end) = after.find("}}") else {
            return Err(format!("A placeholder opened with {{{{ is not closed: \"{}\"", excerpt(&rest[at..])));
        };
        let name = &after[..end];
        if !crate::validate::is_name(name) {
            return Err(format!("Placeholder {{{{{name}}}}} must name a parameter: lower-case letters, digits and _"));
        }
        out.push(name.to_string());
        rest = &after[end + 2..];
    }
    Ok(out)
}

fn excerpt(s: &str) -> String {
    s.chars().take(40).collect()
}

/// `text` with every `{{name}}` replaced by its value, text values quoted as `quote` says.
/// Placeholders without a value stay as written.
pub fn substitute(text: &str, values: &Values, quote: Quote) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("{{") {
        out.push_str(&rest[..at]);
        let after = &rest[at + 2..];
        match after.find("}}").map(|end| (&after[..end], end)) {
            Some((name, end)) if values.0.contains_key(name) => {
                let (kind, raw) = &values.0[name];
                out.push_str(&match kind {
                    ParameterType::Text => quote.escape(raw),
                    _ => raw.clone(),
                });
                rest = &after[end + 2..];
            }
            _ => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Parameter values as text, by name: numbers as JSON numbers, dates `YYYY-MM-DD`, booleans `true`/`false`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Values(pub BTreeMap<String, (ParameterType, String)>);

/// The value as text when it has the parameter's type, else what it must be.
pub fn render(p: &Parameter, v: &Value) -> Result<String, String> {
    match (p.kind, v) {
        (ParameterType::Text, Value::String(s)) => Ok(s.clone()),
        (ParameterType::Number, Value::Number(n)) => Ok(n.to_string()),
        (ParameterType::Date, Value::String(s)) if is_date(s) => Ok(s.clone()),
        (ParameterType::Boolean, Value::Bool(b)) => Ok(b.to_string()),
        (ParameterType::Date, _) => Err("must be a date written YYYY-MM-DD".into()),
        (kind, _) => Err(format!("must be a {}", kind.as_str())),
    }
}

pub fn is_date(s: &str) -> bool {
    s.len() == 10 && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").is_ok()
}

/// The defaults of every parameter whose default has its type.
pub fn defaults(parameters: &[Parameter]) -> Values {
    Values(parameters.iter().filter_map(|p| render(p, &p.default).ok().map(|v| (p.name.clone(), (p.kind, v)))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn values() -> Values {
        let mut v = BTreeMap::new();
        v.insert("cliente".to_string(), (ParameterType::Text, "O'Brien \"x\" \\".to_string()));
        v.insert("minimo".to_string(), (ParameterType::Number, "12.5".to_string()));
        Values(v)
    }

    #[test]
    fn text_values_are_quoted_for_each_query_kind() {
        let v = values();
        assert_eq!(substitute("x = '{{cliente}}' and y > {{minimo}}", &v, Quote::Sql), "x = 'O''Brien \"x\" \\' and y > 12.5");
        assert_eq!(substitute("Name = '{{cliente}}'", &v, Quote::Soql), "Name = 'O\\'Brien \"x\" \\\\'");
        assert_eq!(substitute("[\"name\", \"=\", \"{{cliente}}\"]", &v, Quote::Json), "[\"name\", \"=\", \"O'Brien \\\"x\\\" \\\\\"]");
        assert_eq!(substitute("{{cliente}} {{otro}} {{", &v, Quote::Plain), "O'Brien \"x\" \\ {{otro}} {{");
        let parsed: Value = serde_json::from_str(&substitute("{\"v\": \"{{cliente}}\"}", &v, Quote::Json)).unwrap();
        assert_eq!(parsed["v"], "O'Brien \"x\" \\");
    }

    #[test]
    fn placeholders_are_names_and_must_close() {
        assert_eq!(placeholders("a {{desde}} b {{hasta}}").unwrap(), ["desde", "hasta"]);
        assert!(placeholders("a {{Desde}}").unwrap_err().contains("must name a parameter"));
        assert!(placeholders("a {{desde").unwrap_err().contains("not closed"));
    }

    #[test]
    fn values_must_have_the_parameter_type() {
        let p = |kind| Parameter { name: "p".into(), kind, title: "P".into(), default: Value::Null, help: None };
        assert_eq!(render(&p(ParameterType::Number), &json!(3)).unwrap(), "3");
        assert_eq!(render(&p(ParameterType::Date), &json!("2026-02-01")).unwrap(), "2026-02-01");
        assert!(render(&p(ParameterType::Date), &json!("01-02-2026")).is_err());
        assert!(render(&p(ParameterType::Boolean), &json!("true")).is_err());
        assert_eq!(render(&p(ParameterType::Boolean), &json!(false)).unwrap(), "false");
    }
}
