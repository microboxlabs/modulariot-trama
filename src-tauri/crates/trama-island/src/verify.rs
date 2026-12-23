//! `verify`: after one run, each recipe's `pruebas/esperado.json` against the published tables.

use crate::run::Island;
use serde_json::Value;
use std::time::Duration;
use trama_prep::Cancel;

const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq)]
pub struct Check {
    pub recipe: String,
    pub title: String,
    pub expected: String,
    pub got: String,
    pub ok: bool,
}

fn number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn shown(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "vacío".into(),
        other => other.to_string(),
    }
}

/// Numbers within `tolerance` (0 when unset), other values equal.
pub fn matches(expected: &Value, got: &Value, tolerance: Option<f64>) -> bool {
    match (expected, number(got)) {
        (Value::Number(e), Some(g)) => e.as_f64().is_some_and(|e| (e - g).abs() <= tolerance.unwrap_or(0.0) + 1e-9),
        _ => expected == got,
    }
}

impl Island {
    pub async fn checks(&self) -> Vec<Check> {
        let project = &self.config.project;
        let tables = self.prep.tables(project);
        let mut out = vec![];
        for (rc, pkg) in &self.recipes {
            let check = |title: String, expected: String, got: String, ok: bool| Check { recipe: rc.id.clone(), title, expected, got, ok };
            let expected = match pkg.expected() {
                Ok(e) => e,
                Err(p) => {
                    out.push(check("pruebas/esperado.json".into(), "-".into(), p.message, false));
                    continue;
                }
            };
            for (name, t) in &expected.tables {
                let rows = tables.iter().find(|m| &m.name == name).map(|m| m.rows);
                out.push(check(format!("Filas de {name}"), t.rows.to_string(), rows.map_or("no publicada".into(), |r| r.to_string()), rows == Some(t.rows)));
            }
            for v in &expected.values {
                let got = match self.prep.project_query(project, &v.sql, 1, TIMEOUT, &Cancel::default()).await {
                    Ok(r) => r.rows.columns.first().and_then(|c| r.rows.rows.first().and_then(|row| row.get(&c.name).cloned())).unwrap_or(Value::Null),
                    Err(e) => {
                        out.push(check(v.title.clone(), shown(&v.expected), format!("error: {}", e.message), false));
                        continue;
                    }
                };
                let wanted = match v.tolerance {
                    Some(t) => format!("{} ± {t}", shown(&v.expected)),
                    None => shown(&v.expected),
                };
                out.push(check(v.title.clone(), wanted, shown(&got), matches(&v.expected, &got, v.tolerance)));
            }
        }
        out
    }
}

/// The checks as a table with a header, columns padded to their widest cell.
pub fn table(checks: &[Check]) -> String {
    let header = ["Receta", "Comprobación", "Esperado", "Obtenido", "Resultado"];
    let rows: Vec<[String; 5]> = checks.iter().map(|c| [c.recipe.clone(), c.title.clone(), c.expected.clone(), c.got.clone(), if c.ok { "bien".into() } else { "FALLA".into() }]).collect();
    let mut widths = header.map(|h| h.chars().count());
    for r in &rows {
        for (w, cell) in widths.iter_mut().zip(r) {
            *w = (*w).max(cell.chars().count());
        }
    }
    let line = |cells: [&str; 5]| {
        let padded: Vec<String> = cells.iter().zip(widths).map(|(c, w)| format!("{c}{}", " ".repeat(w - c.chars().count()))).collect();
        padded.join("  ").trim_end().to_string()
    };
    let mut out = vec![line(header)];
    out.extend(rows.iter().map(|r| line([&r[0], &r[1], &r[2], &r[3], &r[4]])));
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_match_within_the_tolerance_and_text_exactly() {
        assert!(matches(&json!(1000), &json!(1000.004), Some(0.01)));
        assert!(!matches(&json!(1000), &json!(1000.02), Some(0.01)));
        assert!(matches(&json!(17), &json!(17), None));
        assert!(matches(&json!(17), &json!("17"), None));
        assert!(!matches(&json!(17), &json!(null), None));
        assert!(matches(&json!("Norte"), &json!("Norte"), None));
        assert!(!matches(&json!("Norte"), &json!("Sur"), None));
    }

    #[test]
    fn the_table_pads_columns() {
        let c = |title: &str, ok| Check { recipe: "isla-demo".into(), title: title.into(), expected: "3".into(), got: "3".into(), ok };
        let text = table(&[c("Filas de isla_stock", true), c("Total", false)]);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], "Receta     Comprobación         Esperado  Obtenido  Resultado");
        assert_eq!(lines[1], "isla-demo  Filas de isla_stock  3         3         bien");
        assert_eq!(lines[2], "isla-demo  Total                3         3         FALLA");
    }
}
