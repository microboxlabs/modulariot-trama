//! The three check types as SQL over a result: `unique` (rows whose columns repeat),
//! `complete` (rows with an empty column) and `condition` (rows where it does not hold).

use crate::engine::Script;
use crate::error::Result;
use crate::recipe::Check;
use crate::source::first_u64;
use crate::sqltext;
use crate::types::CheckResult;
use serde_json::{Map, Value};

/// The rows of `rel` that fail the check, with the columns of `rel`.
pub fn failing(check: &Check, rel: &str, node: &str) -> Result<String> {
    Ok(match check {
        Check::Unique { columns } => {
            let cols: Vec<String> = columns.iter().map(|c| sqltext::ident(c)).collect();
            format!(
                "SELECT * EXCLUDE (_prep_n) FROM (SELECT *, count(*) OVER (PARTITION BY {0}) AS _prep_n FROM {rel}) WHERE _prep_n > 1 ORDER BY {0}",
                cols.join(", ")
            )
        }
        Check::Complete { columns } => {
            let empty: Vec<String> = columns.iter().map(|c| format!("{} IS NULL", sqltext::ident(c))).collect();
            format!("SELECT * FROM {rel} WHERE {}", empty.join(" OR "))
        }
        Check::Condition { sql, .. } => {
            let sql = sqltext::one_statement(sql, &format!("A condition check of \"{node}\""))?;
            format!("SELECT * FROM {rel} WHERE NOT coalesce((\n{sql}\n), false)")
        }
    })
}

/// Adds one count per check; returns the output index of the first.
pub(crate) fn add_counts(script: &mut Script, checks: &[Check], rel: &str, node: &str) -> Result<usize> {
    let mut first = None;
    for c in checks {
        let at = script.rows(format!("SELECT count(*) AS failing FROM ({})", failing(c, rel, node)?));
        first.get_or_insert(at);
    }
    Ok(first.unwrap_or(0))
}

pub(crate) fn read_counts(out: &[Vec<Map<String, Value>>], first: usize, n: usize) -> Vec<CheckResult> {
    (0..n)
        .map(|i| {
            let failing = first_u64(&out[first + i]);
            CheckResult { ok: failing == 0, failing }
        })
        .collect()
}
