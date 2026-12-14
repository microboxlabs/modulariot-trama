//! Loads of a source into `cargas/<load>/datos.parquet` (file and query origins),
//! example rows, and file profiles. Query sources call `QuerySource`, which the app implements.

use crate::engine::{typed, Cancel, Engine, Script, DEFAULT_TIMEOUT};
use crate::error::{Error, Result};
use crate::files::{self, Format};
use crate::layout::{self, Layout, LoadRecord};
use crate::recipe::RecipeQuery;
use crate::sqltext;
use crate::types::{ColumnState, ColumnType, FileOptions, FileProfile, ProfiledColumn, Rows};
use serde_json::{Map, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::time::Duration;

pub const MAX_QUERY_ROWS: u64 = 5_000_000;
pub const QUERY_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PREVIEW_ROWS: usize = 20;
const SAMPLES: usize = 5;

/// What a query export wrote: the column types of the result, its rows, and whether
/// it stopped at `max_rows`.
#[derive(Debug, Clone, PartialEq)]
pub struct Export {
    pub columns: Vec<(String, ColumnType)>,
    pub rows: u64,
    pub cut: bool,
}

pub type ExportFuture<'a> = Pin<Box<dyn Future<Output = Result<Export>> + Send + 'a>>;

/// Runs a recipe query on its connection and writes its rows to `target` as NDJSON,
/// one object per row keyed by column name, values typed as `columns` says.
pub trait QuerySource: Send + Sync {
    fn export<'a>(&'a self, query: &'a RecipeQuery, target: &'a Path, max_rows: u64, cancel: &'a Cancel) -> ExportFuture<'a>;
}

/// A `QuerySource` for builds with no connections: every query source fails.
pub struct NoQueries;

impl QuerySource for NoQueries {
    fn export<'a>(&'a self, query: &'a RecipeQuery, _: &'a Path, _: u64, _: &'a Cancel) -> ExportFuture<'a> {
        Box::pin(async move { Err(Error::new("unsupported", format!("Connection {} cannot export rows here", query.connection_id))) })
    }
}

/// A source's data after a load: the record to store and the column states.
pub struct Loaded {
    pub load: LoadRecord,
    pub result: PathBuf,
    pub columns: Vec<ColumnState>,
}

/// Where a file is read from by the engine: a relation and the files outside `datos/` it needs.
struct Reading {
    relation: String,
    read_files: Vec<PathBuf>,
    sheets: Option<Vec<String>>,
    /// 1-based.
    header_row: u32,
    sheet: Option<String>,
    /// Of a CSV or TSV file: the encoding and delimiter it was read with.
    encoding: Option<String>,
    delimiter: Option<String>,
}

/// The UTF-8 copy of a Latin-1 text file, written next to the load.
const TEXT_COPY: &str = "texto.csv";

/// Prepares the engine relation of a file; Excel sheets are converted into `scratch`.
async fn reading(engine: &Engine, datos: &Path, file: &Path, options: &FileOptions, scratch: &Path, cancel: &Cancel) -> Result<Reading> {
    let format = files::format_of(file)?;
    files::check_text_file(file, format)?;
    let (canonical_file, canonical_datos) = (tokio::fs::canonicalize(file).await.ok(), tokio::fs::canonicalize(datos).await.ok());
    let inside = canonical_file.as_ref().zip(canonical_datos).is_some_and(|(f, d)| f.starts_with(d));
    let read_files = if inside { vec![] } else { vec![canonical_file.unwrap_or_else(|| file.to_path_buf())] };
    let name = files::file_name(file);
    match format {
        Format::Excel => {
            let target = scratch.join("hoja.ndjson");
            let (f, o, t) = (file.to_path_buf(), options.clone(), target.clone());
            let sheet = tokio::task::spawn_blocking(move || files::excel_to_ndjson(&f, &o, &t)).await.map_err(|e| Error::new("io", format!("Reading the workbook stopped: {e}")))??;
            if sheet.columns.is_empty() {
                return Err(Error::new("empty_file", format!("Sheet \"{}\" of {name} has no columns", sheet.sheet)));
            }
            Ok(Reading { relation: files::ndjson_relation(&target, &sheet.columns), read_files: vec![], sheets: Some(sheet.sheets), header_row: sheet.header_row, sheet: Some(sheet.sheet), encoding: None, delimiter: None })
        }
        Format::Csv | Format::Tsv => {
            let skip = files::skip_rows(options)?;
            let mut options = options.clone();
            if options.encoding.is_none() {
                options.encoding = Some(files::detect_encoding(file)?.to_string());
            }
            let encoding = options.encoding.clone();
            let (file, read_files) = if files::encoding(&options)?.as_deref() == Some("latin-1") {
                let target = scratch.join(TEXT_COPY);
                let (f, t) = (file.to_path_buf(), target.clone());
                tokio::task::spawn_blocking(move || files::latin1_to_utf8(&f, &t)).await.map_err(|e| Error::new("io", format!("Converting the file stopped: {e}")))??;
                options.encoding = Some("utf-8".into());
                (target, vec![])
            } else {
                (file.to_path_buf(), read_files)
            };
            let file = file.as_path();
            if options.delimiter.is_none() && format == Format::Tsv {
                options.delimiter = Some("\t".into());
            }
            if options.delimiter.is_none() {
                let mut script = Script::reading(read_files.clone());
                script.rows(files::sniff_sql(file, &options)?);
                let out = engine.run(datos, script, cancel, DEFAULT_TIMEOUT).await.map_err(|e| file_error(e, &name))?;
                options.delimiter = out.first().and_then(|r| r.first()).and_then(|r| r.get("delimiter")).and_then(Value::as_str).filter(|d| !d.is_empty()).map(str::to_string);
            }
            let mut script = Script::reading(read_files.clone());
            script.rows(files::csv_header_sql(file, format, &options)?);
            let out = engine.run(datos, script, cancel, DEFAULT_TIMEOUT).await.map_err(|e| file_error(e, &name))?;
            let header = out.first().and_then(|r| r.first()).ok_or_else(|| Error::new("empty_file", format!("File {name} has no row {} to read names from", skip + 1)))?;
            let names = files::unique_names(&header.values().map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>());
            Ok(Reading { relation: files::relation(file, format, &options, &names)?, read_files, sheets: None, header_row: skip + 1, sheet: None, encoding, delimiter: options.delimiter })
        }
        Format::Json | Format::Parquet => {
            let rel = files::relation(file, format, options, &[])?;
            let mut script = Script::reading(read_files.clone());
            script.rows(format!("DESCRIBE SELECT * FROM {rel}"));
            let out = engine.run(datos, script, cancel, DEFAULT_TIMEOUT).await.map_err(|e| file_error(e, &name))?;
            let raw: Vec<String> = out[0].iter().map(|r| r.get("column_name").and_then(Value::as_str).unwrap_or_default().to_string()).collect();
            let names = files::unique_names(&raw.iter().map(|n| Some(n.clone())).collect::<Vec<_>>());
            let relation = if names == raw {
                rel
            } else {
                let cols: Vec<String> = raw.iter().zip(&names).map(|(r, n)| format!("{} AS {}", sqltext::ident(r), sqltext::ident(n))).collect();
                format!("(SELECT {} FROM {rel})", cols.join(", "))
            };
            Ok(Reading { relation, read_files, sheets: None, header_row: 1, sheet: None, encoding: None, delimiter: None })
        }
    }
}

fn file_error(e: Error, name: &str) -> Error {
    let e = crate::engine::translate(e, &[], &format!("File {name}"));
    if e.code == "engine" {
        return Error::new("wrong_format", format!("File {name} cannot be read as its extension says: {}", e.message));
    }
    e
}

/// Format, sheets, header row, columns with types, completeness and samples, row count and preview.
pub async fn profile_file(engine: &Engine, layout: &Layout, file: &Path, options: &FileOptions, cancel: &Cancel) -> Result<FileProfile> {
    let scratch = scratch_dir(layout)?;
    profile_in(engine, layout, file, options, scratch.path(), cancel).await
}

async fn profile_in(engine: &Engine, layout: &Layout, file: &Path, options: &FileOptions, scratch: &Path, cancel: &Cancel) -> Result<FileProfile> {
    let name = files::file_name(file);
    let read = reading(engine, &layout.datos, file, options, scratch, cancel).await?;
    let rel = &read.relation;
    let mut script = Script::reading(read.read_files.clone());
    let preview = script.typed(&format!("SELECT * FROM {rel} LIMIT {PREVIEW_ROWS}"));
    let count = script.rows(format!("SELECT count(*) AS n FROM {rel}"));
    let filled = script.rows(format!("SELECT count(COLUMNS(*)) FROM {rel}"));
    let samples = script.rows(samples_sql(rel));
    let out = engine.run(&layout.datos, script, cancel, DEFAULT_TIMEOUT).await.map_err(|e| file_error(e, &name))?;
    let rows = typed(&out, preview)?;
    let total = first_u64(&out[count]);
    let filled = positional(&out[filled]);
    let samples = &out[samples];
    let columns = rows
        .columns
        .iter()
        .enumerate()
        .map(|(i, c)| ProfiledColumn {
            name: c.name.clone(),
            kind: c.kind,
            complete: share(filled.get(i).and_then(Value::as_u64).unwrap_or(0), total),
            samples: samples
                .iter()
                .filter(|r| r.get("col").and_then(Value::as_str) == Some(c.name.as_str()))
                .filter_map(|r| r.get("v").and_then(Value::as_str))
                .map(|v| if c.kind == ColumnType::Datetime { crate::engine::iso_datetime(v) } else { v.to_string() })
                .collect(),
        })
        .collect();
    let preview = as_arrays(&rows);
    let format = match files::format_of(file)? {
        Format::Excel => files::extension(file),
        Format::Csv => "csv".into(),
        Format::Tsv => "tsv".into(),
        Format::Json => "json".into(),
        Format::Parquet => "parquet".into(),
    };
    Ok(FileProfile { format, sheets: read.sheets, header_row: read.header_row, encoding: read.encoding, delimiter: read.delimiter, columns, rows: total, preview })
}

/// Per column, its first `SAMPLES` distinct non-empty values in file order, as text: rows `{col, v}`.
fn samples_sql(rel: &str) -> String {
    format!(
        "SELECT col, v FROM (SELECT col, v, min(_trama_fila) AS f FROM (UNPIVOT (SELECT row_number() OVER () AS _trama_fila, COLUMNS(*)::VARCHAR FROM {rel}) \
         ON COLUMNS(* EXCLUDE _trama_fila) INTO NAME col VALUE v) WHERE trim(v) <> '' GROUP BY ALL) \
         QUALIFY row_number() OVER (PARTITION BY col ORDER BY f) <= {SAMPLES} ORDER BY col, f"
    )
}

pub(crate) fn as_arrays(rows: &Rows) -> Vec<Vec<Value>> {
    rows.rows.iter().map(|r| rows.columns.iter().map(|c| r.get(&c.name).cloned().unwrap_or(Value::Null)).collect()).collect()
}

pub(crate) fn positional(rows: &[Map<String, Value>]) -> Vec<Value> {
    rows.first().map(|r| r.values().cloned().collect()).unwrap_or_default()
}

pub(crate) fn first_u64(rows: &[Map<String, Value>]) -> u64 {
    positional(rows).first().and_then(Value::as_u64).unwrap_or(0)
}

pub(crate) fn share(part: u64, total: u64) -> f64 {
    if total == 0 {
        1.0
    } else {
        part as f64 / total as f64
    }
}

pub(crate) fn scratch_dir(layout: &Layout) -> Result<layout::Scratch> {
    layout::Scratch::new(&layout.tmp(), "s")
}

/// A new load id: the current UTC second, or one second after the newest load when
/// that is later, so ids sort in load order.
fn new_load_id(loads: &Path) -> String {
    let now = chrono::Utc::now();
    let newest = std::fs::read_dir(loads)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| chrono::NaiveDateTime::parse_from_str(&e.file_name().to_string_lossy(), "%Y%m%dT%H%M%SZ").ok())
        .max()
        .map(|t| t.and_utc());
    match newest {
        Some(t) if t >= now - chrono::Duration::milliseconds(999) => layout::stamp(t + chrono::Duration::seconds(1)),
        _ => layout::stamp(now),
    }
}

/// Writes `relation` to `<folder>/datos.parquet` and measures it.
async fn write_parquet(engine: &Engine, datos: &Path, relation: &str, read_files: Vec<PathBuf>, target: &Path, cancel: &Cancel, timeout: Duration) -> Result<(u64, Vec<ColumnState>)> {
    let mut script = Script::reading(read_files);
    script.exec(format!("COPY (SELECT * FROM {relation}) TO {} (FORMAT parquet)", sqltext::path(target)));
    let (count, columns) = measure(&mut script, &format!("read_parquet({})", sqltext::path(target)));
    let out = engine.run(datos, script, cancel, timeout).await?;
    Ok(read_measure(&out, count, columns))
}

/// Adds the statements that count rows, describe columns and count values per column of `rel`.
pub(crate) fn measure(script: &mut Script, rel: &str) -> (usize, usize) {
    let count = script.rows(format!("SELECT count(*) AS n FROM {rel}"));
    let columns = script.rows(format!("DESCRIBE SELECT * FROM {rel}"));
    script.rows(format!("SELECT count(COLUMNS(*)) FROM {rel}"));
    (count, columns)
}

pub(crate) fn read_measure(out: &[Vec<Map<String, Value>>], count: usize, columns: usize) -> (u64, Vec<ColumnState>) {
    let rows = first_u64(&out[count]);
    let filled = positional(&out[columns + 1]);
    let cols = out[columns]
        .iter()
        .enumerate()
        .map(|(i, r)| ColumnState {
            name: r.get("column_name").and_then(Value::as_str).unwrap_or_default().to_string(),
            kind: ColumnType::of_engine(r.get("column_type").and_then(Value::as_str).unwrap_or("VARCHAR")),
            complete: share(filled.get(i).and_then(Value::as_u64).unwrap_or(0), rows),
        })
        .collect();
    (rows, cols)
}

/// Copies `file` into a new load of the source and writes its typed Parquet copy.
pub async fn load_file(engine: &Engine, layout: &Layout, board: &str, node: &str, file: &Path, options: &FileOptions, cancel: &Cancel) -> Result<Loaded> {
    let name = files::file_name(file);
    files::format_of(file)?;
    if !file.is_file() {
        return Err(Error::new("not_found", format!("File {} does not exist", file.display())));
    }
    let loads = layout.loads(board, node);
    let id = new_load_id(&loads);
    let staging = layout::temp_name(&loads.join(&id));
    tokio::fs::create_dir_all(&staging).await.map_err(|e| Error::io("The load folder cannot be created", e))?;
    let result = async {
        let original = staging.join(format!("original.{}", files::extension(file)));
        tokio::fs::copy(file, &original).await.map_err(|e| Error::io(&format!("File {name} cannot be copied into the project data"), e))?;
        let read = reading(engine, &layout.datos, &original, options, &staging, cancel).await?;
        let target = staging.join("datos.parquet");
        let (rows, columns) = write_parquet(engine, &layout.datos, &read.relation, vec![], &target, cancel, DEFAULT_TIMEOUT).await.map_err(|e| file_error(e, &name))?;
        let _ = tokio::fs::remove_file(staging.join("hoja.ndjson")).await;
        let _ = tokio::fs::remove_file(staging.join(TEXT_COPY)).await;
        Ok::<_, Error>((rows, columns, read))
    }
    .await;
    let (rows, columns, read) = match result {
        Ok(r) => r,
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(e.at(node));
        }
    };
    let dest = loads.join(&id);
    layout::replace(&staging, &dest)?;
    prune_loads(&loads);
    let opts = FileOptions { header_row: Some(read.header_row), encoding: read.encoding.or(options.encoding.clone()), delimiter: read.delimiter.or(options.delimiter.clone()), ..options.clone() };
    let load = LoadRecord { id, file: Some(name), sheet: read.sheet, bytes: layout::file_size(file), rows, options: opts, cut: false };
    Ok(Loaded { load, result: dest.join("datos.parquet"), columns })
}

/// Runs the source's query through `queries` into a new load.
pub async fn load_query(engine: &Engine, layout: &Layout, board: &str, node: &str, query: &RecipeQuery, queries: &dyn QuerySource, cancel: &Cancel) -> Result<Loaded> {
    let loads = layout.loads(board, node);
    let id = new_load_id(&loads);
    let staging = layout::temp_name(&loads.join(&id));
    tokio::fs::create_dir_all(&staging).await.map_err(|e| Error::io("The load folder cannot be created", e))?;
    let result = async {
        let ndjson = staging.join("datos.ndjson");
        let export = tokio::select! {
            r = tokio::time::timeout(QUERY_TIMEOUT, queries.export(query, &ndjson, MAX_QUERY_ROWS, cancel)) => {
                r.map_err(|_| Error::new("timeout", format!("The query did not finish within {} minutes", QUERY_TIMEOUT.as_secs() / 60)))??
            }
            _ = cancel.cancelled() => return Err(Error::cancelled()),
        };
        if export.columns.is_empty() {
            return Err(Error::new("empty_file", "The query returned no columns"));
        }
        let target = staging.join("datos.parquet");
        let rel = files::ndjson_relation(&ndjson, &export.columns);
        let (rows, columns) = write_parquet(engine, &layout.datos, &rel, vec![], &target, cancel, QUERY_TIMEOUT).await.map_err(|e| crate::engine::translate(e, &[], "The query result"))?;
        let _ = tokio::fs::remove_file(&ndjson).await;
        Ok::<_, Error>((rows, columns, export.cut))
    }
    .await;
    let (rows, columns, cut) = match result {
        Ok(r) => r,
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(e.at(node));
        }
    };
    let dest = loads.join(&id);
    layout::replace(&staging, &dest)?;
    prune_loads(&loads);
    let load = LoadRecord { id, file: None, sheet: None, bytes: layout::file_size(&dest.join("datos.parquet")), rows, options: FileOptions::default(), cut };
    Ok(Loaded { load, result: dest.join("datos.parquet"), columns })
}

/// Writes example rows typed as the expected columns to `target`.
pub async fn write_example(engine: &Engine, layout: &Layout, rows: &[Vec<Value>], columns: &[(String, ColumnType)], target: &Path, name: &str, cancel: &Cancel) -> Result<(u64, Vec<ColumnState>)> {
    let scratch = scratch_dir(layout)?;
    let result = async {
        let ndjson = scratch.path().join("ejemplo.ndjson");
        files::rows_to_ndjson(rows, columns, &ndjson)?;
        let tmp = layout::temp_name(target);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| Error::io("The source folder cannot be created", e))?;
        }
        let out = write_parquet(engine, &layout.datos, &files::ndjson_relation(&ndjson, columns), vec![], &tmp, cancel, DEFAULT_TIMEOUT).await;
        match out {
            Ok(m) => {
                layout::replace(&tmp, target)?;
                Ok(m)
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                Err(example_error(e, name))
            }
        }
    }
    .await;
    drop(scratch);
    result
}

fn example_error(e: Error, name: &str) -> Error {
    if e.code == "engine" && e.message.contains("JSON transform error") {
        let detail = e.message.lines().next().and_then(|l| l.split_once(": ").map(|(_, d)| d.to_string())).unwrap_or_default();
        let detail = detail.split_once(", in line ").map(|(_, d)| format!("row {d}")).unwrap_or(detail);
        return Error::new("type_mismatch", format!("An example row of source \"{name}\" has a value that does not match its expected column type: {detail}"));
    }
    crate::engine::translate(e, &[], &format!("The example rows of source \"{name}\""))
}

/// Keeps the newest `KEPT_LOADS` loads.
fn prune_loads(loads: &Path) {
    let Ok(entries) = std::fs::read_dir(loads) else { return };
    let mut ids: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().to_string()).filter(|n| !n.starts_with('.')).collect();
    ids.sort();
    let drop = ids.len().saturating_sub(layout::KEPT_LOADS);
    for id in &ids[..drop] {
        let _ = std::fs::remove_dir_all(loads.join(id));
    }
}
