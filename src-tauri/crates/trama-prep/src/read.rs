//! Reading results: rows of a node by tab, the column profile (cached in the node
//! folder until the result changes) and the published tables.

use crate::checks;
use crate::engine::{iso_datetime, typed, Cancel, Script, DEFAULT_TIMEOUT};
use crate::error::{Error, Result};
use crate::layout::{self, segment, Layout, Record};
use crate::prep::{self, Prep};
use crate::source::{first_u64, positional, share};
use crate::sqltext;
use crate::types::{Bin, ColumnProfile, ColumnType, Manifest, RowsPage, TopValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const MAX_PAGE: u64 = 500;
const TOP: usize = 10;
const BINS: usize = 7;

/// Which rows of a node to read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Tab {
    Result,
    In,
    Out,
    Check(usize),
}

impl std::str::FromStr for Tab {
    type Err = Error;
    fn from_str(s: &str) -> Result<Tab> {
        match s {
            "result" => Ok(Tab::Result),
            "in" => Ok(Tab::In),
            "out" => Ok(Tab::Out),
            _ => s
                .strip_prefix("check:")
                .and_then(|i| i.parse().ok())
                .map(Tab::Check)
                .ok_or_else(|| Error::new("bad_option", format!("Tab \"{s}\" is not result, in, out or check:<i>"))),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Cached {
    key: String,
    columns: Vec<ColumnProfile>,
}

/// The node's record and folder: a source's or a step's or table's.
fn record(layout: &Layout, board: &str, node: &str) -> Result<(Record, PathBuf)> {
    segment(board)?;
    segment(node)?;
    for source in [true, false] {
        if let Some(r) = prep::read_record(layout, board, node, source) {
            let dir = prep::record_path(layout, board, node, source).parent().map(Path::to_path_buf).unwrap_or_default();
            return Ok((r, dir));
        }
    }
    Err(Error::new("not_found", format!("Node {node} of board {board} has no result yet")))
}

fn result_file(layout: &Layout, r: &Record, node: &str) -> Result<PathBuf> {
    r.result.as_deref().map(|p| layout.absolute(p)).filter(|p| p.is_file()).ok_or_else(|| Error::new("not_found", format!("Node {node} has no result yet")))
}

/// A key that changes when the file changes.
fn file_key(path: &Path) -> String {
    let meta = std::fs::metadata(path).ok();
    let modified = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    format!("{}:{modified}", meta.map_or(0, |m| m.len()))
}

impl Prep {
    /// Rows of a node: its result, its main input, the rows its key left out, or the rows failing a check.
    pub async fn rows(&self, project: &Path, board: &str, node: &str, tab: &Tab, offset: u64, limit: u64) -> Result<RowsPage> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        let (rec, dir) = record(&layout, board, node)?;
        let rel = match tab {
            Tab::Result => format!("read_parquet({})", sqltext::path(&result_file(&layout, &rec, node)?)),
            Tab::In => {
                let main = rec.main.as_deref().map(|p| layout.absolute(p)).filter(|p| p.is_file());
                format!("read_parquet({})", sqltext::path(&main.ok_or_else(|| Error::new("not_found", format!("Node {node} has no input whose rows it counts")))?))
            }
            Tab::Out => {
                let out = dir.join("fuera.parquet");
                if !out.is_file() {
                    return Err(Error::new("not_found", format!("Node {node} has no key, so no rows are left out")));
                }
                format!("read_parquet({})", sqltext::path(&out))
            }
            Tab::Check(i) => {
                let check = rec.checks.get(*i).ok_or_else(|| Error::new("not_found", format!("Node {node} has no check {i}")))?;
                let result = format!("read_parquet({})", sqltext::path(&result_file(&layout, &rec, node)?));
                format!("({})", checks::failing(check, &result, node)?)
            }
        };
        let limit = limit.min(MAX_PAGE);
        let mut script = Script::default();
        let total = script.rows(format!("SELECT count(*) AS n FROM {rel}"));
        let at = script.typed(&format!("SELECT * FROM {rel} LIMIT {limit} OFFSET {offset}"));
        let out = engine.run(&layout.datos, script, &Cancel::default(), DEFAULT_TIMEOUT).await?;
        let rows = typed(&out, at)?;
        Ok(RowsPage { columns: rows.columns, rows: rows.rows, total: first_u64(&out[total]) })
    }

    /// Profile of every column of a node's result.
    pub async fn profile(&self, project: &Path, board: &str, node: &str) -> Result<Vec<ColumnProfile>> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        let (rec, dir) = record(&layout, board, node)?;
        let file = result_file(&layout, &rec, node)?;
        let cache = dir.join("perfil.json");
        let key = format!("{}:{}", layout.relative(&file), file_key(&file));
        if let Some(c) = layout::read_json::<Cached>(&cache).filter(|c| c.key == key) {
            return Ok(c.columns);
        }
        let rel = format!("read_parquet({})", sqltext::path(&file));
        let mut script = Script::default();
        let describe = script.rows(format!("DESCRIBE SELECT * FROM {rel}"));
        let out = engine.run(&layout.datos, script, &Cancel::default(), DEFAULT_TIMEOUT).await?;
        let cols: Vec<(String, String)> = out[describe]
            .iter()
            .map(|r| (r.get("column_name").and_then(Value::as_str).unwrap_or_default().to_string(), r.get("column_type").and_then(Value::as_str).unwrap_or_default().to_string()))
            .collect();

        let mut script = Script::default();
        let count = script.rows(format!("SELECT count(*) AS n FROM {rel}"));
        let filled = script.rows(format!("SELECT count(COLUMNS(*)) FROM {rel}"));
        let distinct = script.rows(format!("SELECT approx_count_distinct(COLUMNS(*)) FROM {rel}"));
        let min = script.rows(format!("SELECT min(COLUMNS(*)) FROM {rel}"));
        let max = script.rows(format!("SELECT max(COLUMNS(*)) FROM {rel}"));
        let mut tops = vec![];
        let mut bins = vec![];
        for (name, t) in &cols {
            let c = sqltext::ident(name);
            tops.push(script.rows(format!("SELECT {c}::VARCHAR AS value, count(*) AS count FROM {rel} WHERE {c} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT {TOP}")));
            let x = match ColumnType::of_engine(t) {
                ColumnType::Number | ColumnType::Integer => Some(format!("{c}::DOUBLE")),
                ColumnType::Date | ColumnType::Datetime => Some(format!("epoch({c})")),
                _ => None,
            };
            bins.push(x.map(|x| {
                script.rows(format!(
                    "WITH v AS (SELECT {x} AS x FROM {rel} WHERE {c} IS NOT NULL AND isfinite({x})), s AS (SELECT min(x) AS lo, max(x) AS hi FROM v) \
                     SELECT s.lo, s.hi, coalesce(least(floor((v.x - s.lo) / nullif(s.hi - s.lo, 0) * {BINS}), {last}), 0)::INTEGER AS bin, count(*) AS n FROM v, s GROUP BY ALL ORDER BY bin",
                    last = BINS - 1
                ))
            }));
        }
        let out = engine.run(&layout.datos, script, &Cancel::default(), DEFAULT_TIMEOUT).await?;
        let rows = first_u64(&out[count]);
        let (filled, distinct, min, max) = (positional(&out[filled]), positional(&out[distinct]), positional(&out[min]), positional(&out[max]));
        let profile: Vec<ColumnProfile> = cols
            .iter()
            .enumerate()
            .map(|(i, (name, t))| {
                let kind = ColumnType::of_engine(t);
                let fix = |v: Option<&Value>| v.cloned().filter(|v| !v.is_null()).map(|v| if kind == ColumnType::Datetime { v.as_str().map_or(v.clone(), |s| Value::String(iso_datetime(s))) } else { v });
                ColumnProfile {
                    name: name.clone(),
                    kind,
                    rows,
                    complete: share(filled.get(i).and_then(Value::as_u64).unwrap_or(0), rows),
                    distinct: distinct.get(i).and_then(Value::as_u64).unwrap_or(0),
                    min: fix(min.get(i)),
                    max: fix(max.get(i)),
                    top: out[tops[i]].iter().map(|r| TopValue { value: r.get("value").and_then(Value::as_str).unwrap_or_default().to_string(), count: r.get("count").and_then(Value::as_u64).unwrap_or(0) }).collect(),
                    bins: bins[i].map(|b| histogram(&out[b], kind)).filter(|b| !b.is_empty()),
                }
            })
            .collect();
        layout::write_json(&cache, &Cached { key, columns: profile.clone() })?;
        Ok(profile)
    }

    /// Published tables of the project with their manifests.
    pub fn tables(&self, project: &Path) -> Vec<Manifest> {
        prep::published(&Layout::new(project))
    }
}

fn histogram(rows: &[serde_json::Map<String, Value>], kind: ColumnType) -> Vec<Bin> {
    let Some(first) = rows.first() else { return vec![] };
    let lo = first.get("lo").and_then(Value::as_f64).unwrap_or(0.0);
    let hi = first.get("hi").and_then(Value::as_f64).unwrap_or(lo);
    let width = (hi - lo) / BINS as f64;
    let edge = |x: f64| -> Value {
        match kind {
            ColumnType::Date => chrono::DateTime::from_timestamp(x as i64, 0).map_or(Value::Null, |d| Value::String(d.format("%Y-%m-%d").to_string())),
            ColumnType::Datetime => chrono::DateTime::from_timestamp(x.floor() as i64, 0).map_or(Value::Null, |d| Value::String(d.format("%Y-%m-%dT%H:%M:%S").to_string())),
            _ => serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number),
        }
    };
    (0..BINS)
        .map(|i| {
            let count = rows.iter().filter(|r| r.get("bin").and_then(Value::as_u64) == Some(i as u64)).filter_map(|r| r.get("n").and_then(Value::as_u64)).sum();
            let to = if i == BINS - 1 { hi } else { lo + width * (i + 1) as f64 };
            Bin { from: edge(lo + width * i as f64), to: edge(to), count }
        })
        .collect()
}
