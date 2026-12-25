//! Files a source reads: CSV, TSV, JSON and Parquet are read by the engine; a `.txt`
//! file is read as a CSV with the delimiter the engine detects (tab, `;`, `,` or `|`).
//! Excel workbooks (`.xlsx`, `.xls`, `.xlsb`, `.ods`) are read with calamine into
//! typed NDJSON that the engine then reads.

use crate::error::{Error, Result};
use crate::sqltext;
use crate::types::{ColumnType, FileOptions};
use calamine::{Data, Reader};
use serde_json::{Map, Value};
use std::io::{BufWriter, Read, Write};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Csv,
    Tsv,
    Json,
    Parquet,
    Excel,
}

/// Encodings the engine's CSV reader knows without extensions.
const ENCODINGS: [&str; 3] = ["utf-8", "utf-16", "latin-1"];

pub fn extension(path: &Path) -> String {
    path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default()
}

pub fn format_of(path: &Path) -> Result<Format> {
    match extension(path).as_str() {
        "csv" | "txt" => Ok(Format::Csv),
        "tsv" | "tab" => Ok(Format::Tsv),
        "json" | "ndjson" | "jsonl" => Ok(Format::Json),
        "parquet" => Ok(Format::Parquet),
        "xlsx" | "xlsm" | "xls" | "xlsb" | "ods" => Ok(Format::Excel),
        other => Err(Error::new("unsupported_format", format!("File {} has extension \"{other}\"; load CSV, TSV, TXT, JSON, Parquet or Excel files", file_name(path)))),
    }
}

pub fn file_name(path: &Path) -> String {
    path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_else(|| path.display().to_string())
}

/// Refuses a text file that starts like a zip, an OLE document or a Parquet file.
pub fn check_text_file(path: &Path, format: Format) -> Result<()> {
    if !matches!(format, Format::Csv | Format::Tsv | Format::Json) {
        return Ok(());
    }
    let mut head = [0u8; 8];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut head)).map_err(|e| Error::io(&format!("File {} cannot be read", file_name(path)), e))?;
    let head = &head[..n];
    let utf16 = head.starts_with(&[0xFF, 0xFE]) || head.starts_with(&[0xFE, 0xFF]);
    let binary = head.starts_with(b"PK\x03\x04") || head.starts_with(&[0xD0, 0xCF, 0x11, 0xE0]) || head.starts_with(b"PAR1") || (!utf16 && head.contains(&0));
    if binary {
        return Err(Error::new("wrong_format", format!("File {} is not a text file, so it is not the {} its extension says", file_name(path), extension(path).to_uppercase())));
    }
    Ok(())
}

/// Column names made unique and non-empty: names are trimmed; an empty name becomes
/// `column_<position>` (1-based); a name equal, ignoring case, to an earlier one gets
/// `_2`, `_3`… (the first free number).
pub fn unique_names(raw: &[Option<String>]) -> Vec<String> {
    let mut taken = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for (i, name) in raw.iter().enumerate() {
        let base = name.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| format!("column_{}", i + 1));
        let mut name = base.clone();
        let mut n = 2;
        while !taken.insert(name.to_lowercase()) {
            name = format!("{base}_{n}");
            n += 1;
        }
        out.push(name);
    }
    out
}

fn delimiter(format: Format, options: &FileOptions) -> Option<String> {
    options.delimiter.clone().or_else(|| (format == Format::Tsv).then(|| "\t".to_string()))
}

/// The encoding of a text file when none is given: a byte-order mark decides; otherwise
/// valid UTF-8 is `utf-8` and anything else `latin-1`.
pub fn detect_encoding(path: &Path) -> Result<&'static str> {
    let mut file = std::fs::File::open(path).map_err(|e| Error::io(&format!("File {} cannot be read", file_name(path)), e))?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut carry = 0usize;
    let mut first = true;
    loop {
        let n = file.read(&mut buf[carry..]).map_err(|e| Error::io(&format!("File {} cannot be read", file_name(path)), e))?;
        let chunk = &buf[..carry + n];
        if first {
            first = false;
            if chunk.starts_with(&[0xFF, 0xFE]) || chunk.starts_with(&[0xFE, 0xFF]) {
                return Ok("utf-16");
            }
            if chunk.starts_with(&[0xEF, 0xBB, 0xBF]) {
                return Ok("utf-8");
            }
        }
        if n == 0 {
            return Ok(if carry == 0 { "utf-8" } else { "latin-1" });
        }
        carry = match std::str::from_utf8(chunk) {
            Ok(_) => 0,
            Err(e) if e.error_len().is_none() => chunk.len() - e.valid_up_to(),
            Err(_) => return Ok("latin-1"),
        };
        let end = chunk.len();
        buf.copy_within(end - carry..end, 0);
    }
}

/// Writes `path`, read as Windows-1252 (a superset of Latin-1), to `target` as UTF-8.
/// The engine's `latin-1` reader rejects the bytes 0x80–0x9F that Windows-1252 uses
/// for characters such as ’, Š and €.
pub fn latin1_to_utf8(path: &Path, target: &Path) -> Result<()> {
    let read_err = |e| Error::io(&format!("File {} cannot be read", file_name(path)), e);
    let write_err = |e| Error::io("The converted copy of the file cannot be written", e);
    let mut input = std::fs::File::open(path).map_err(read_err)?;
    let mut out = BufWriter::new(std::fs::File::create(target).map_err(write_err)?);
    let mut decoder = encoding_rs::WINDOWS_1252.new_decoder_without_bom_handling();
    let mut buf = vec![0u8; 256 * 1024];
    let mut text = String::with_capacity(buf.len() * 2);
    loop {
        let n = input.read(&mut buf).map_err(read_err)?;
        text.clear();
        let (_, _, _) = decoder.decode_to_string(&buf[..n], &mut text, n == 0);
        out.write_all(text.as_bytes()).map_err(write_err)?;
        if n == 0 {
            break;
        }
    }
    out.flush().map_err(write_err)
}

/// Rows above the header: `headerRow` counts from 1, as a spreadsheet shows it.
pub fn skip_rows(options: &FileOptions) -> Result<u32> {
    match options.header_row {
        None => Ok(0),
        Some(0) => Err(Error::new("bad_header_row", "Header row 0 does not exist; rows count from 1")),
        Some(n) => Ok(n - 1),
    }
}

pub(crate) fn encoding(options: &FileOptions) -> Result<Option<String>> {
    let Some(enc) = &options.encoding else { return Ok(None) };
    let e = enc.trim().to_ascii_lowercase().replace('_', "-");
    let e = match e.as_str() {
        "utf8" => "utf-8".to_string(),
        "utf16" => "utf-16".to_string(),
        "latin1" | "iso-8859-1" => "latin-1".to_string(),
        _ => e,
    };
    if !ENCODINGS.contains(&e.as_str()) {
        return Err(Error::new("bad_option", format!("Encoding \"{enc}\" is not supported; use {}", ENCODINGS.join(", "))));
    }
    Ok(Some(e))
}

/// The engine call that reads a CSV or TSV header row as text, one value per column.
pub fn csv_header_sql(path: &Path, format: Format, options: &FileOptions) -> Result<String> {
    let mut args = vec![sqltext::path(path), "header = false".into(), "all_varchar = true".into(), format!("skip = {}", skip_rows(options)?)];
    csv_args(&mut args, format, options)?;
    Ok(format!("SELECT * FROM read_csv({}) LIMIT 1", args.join(", ")))
}

fn csv_args(args: &mut Vec<String>, format: Format, options: &FileOptions) -> Result<()> {
    if let Some(d) = delimiter(format, options) {
        args.push(format!("delim = {}", sqltext::string(&d)));
    }
    if let Some(e) = encoding(options)? {
        args.push(format!("encoding = {}", sqltext::string(&e)));
    }
    Ok(())
}

/// The relation that reads the file with the engine. `names` are the unique header
/// names of a CSV or TSV file (from `csv_header_sql`).
pub fn relation(path: &Path, format: Format, options: &FileOptions, names: &[String]) -> Result<String> {
    let p = sqltext::path(path);
    Ok(match format {
        Format::Csv | Format::Tsv => {
            let quoted: Vec<String> = names.iter().map(|n| sqltext::string(n)).collect();
            let mut args = vec![p, "header = true".into(), format!("skip = {}", skip_rows(options)?), format!("names = [{}]", quoted.join(", "))];
            csv_args(&mut args, format, options)?;
            format!("read_csv({})", args.join(", "))
        }
        Format::Json => format!("read_json({p}, format = 'auto')"),
        Format::Parquet => format!("read_parquet({p})"),
        Format::Excel => return Err(Error::new("unsupported_format", "Excel files are read through NDJSON")),
    })
}

/// The engine call that reports the delimiter it detects in a CSV file.
pub fn sniff_sql(path: &Path, options: &FileOptions) -> Result<String> {
    let mut args = vec![sqltext::path(path), format!("skip = {}", skip_rows(options)?)];
    if let Some(e) = encoding(options)? {
        args.push(format!("encoding = {}", sqltext::string(&e)));
    }
    Ok(format!("SELECT Delimiter AS delimiter FROM sniff_csv({})", args.join(", ")))
}

/// The relation that reads a typed NDJSON file written by this crate.
pub fn ndjson_relation(path: &Path, columns: &[(String, ColumnType)]) -> String {
    let cols: Vec<String> = columns.iter().map(|(n, t)| format!("{}: '{}'", sqltext::string(n), t.engine_type())).collect();
    format!("read_json({}, format = 'newline_delimited', columns = {{{}}})", sqltext::path(path), cols.join(", "))
}

/// A sheet converted to typed NDJSON.
pub struct Sheet {
    pub sheets: Vec<String>,
    pub sheet: String,
    /// 1-based row number in the sheet.
    pub header_row: u32,
    pub columns: Vec<(String, ColumnType)>,
    pub rows: u64,
}

/// Reads `options.sheet` (or the first sheet) of a workbook and writes its rows below
/// the header row to `target` as NDJSON with one type per column.
pub fn excel_to_ndjson(path: &Path, options: &FileOptions, target: &Path) -> Result<Sheet> {
    let wrong = |e: calamine::Error| Error::new("wrong_format", format!("File {} is not a readable {} workbook: {e}", file_name(path), extension(path).to_uppercase()));
    let mut book = calamine::open_workbook_auto(path).map_err(wrong)?;
    let sheets = book.sheet_names();
    let sheet = match &options.sheet {
        Some(s) if sheets.contains(s) => s.clone(),
        Some(s) => return Err(Error::new("unknown_sheet", format!("File {} has no sheet \"{s}\"; its sheets are {}", file_name(path), sheets.join(", ")))),
        None => sheets.first().cloned().ok_or_else(|| Error::new("empty_file", format!("File {} has no sheets", file_name(path))))?,
    };
    let range = book.worksheet_range(&sheet).map_err(wrong)?;
    let (start_row, _) = range.start().unwrap_or((0, 0));
    let header_row = match options.header_row {
        Some(_) => skip_rows(options)?,
        None => start_row,
    };
    let grid: Vec<&[Data]> = range.rows().collect();
    let skip = header_row.checked_sub(start_row).map(|s| s as usize);
    let Some(header) = skip.and_then(|s| grid.get(s)) else {
        return Err(Error::new("bad_header_row", format!("Sheet \"{sheet}\" of {} has no row {} to read names from", file_name(path), header_row + 1)));
    };
    let body = &grid[skip.unwrap_or(0) + 1..];
    let names = unique_names(&header.iter().map(|c| (!matches!(c, Data::Empty)).then(|| text(c))).collect::<Vec<_>>());
    let types: Vec<ColumnType> = (0..names.len()).map(|i| column_type(body.iter().map(|r| r.get(i).unwrap_or(&Data::Empty)))).collect();
    let file = std::fs::File::create(target).map_err(|e| Error::io("The converted sheet cannot be written", e))?;
    let mut out = BufWriter::new(file);
    for row in body {
        let mut obj = Map::with_capacity(names.len());
        for (i, name) in names.iter().enumerate() {
            obj.insert(name.clone(), value(row.get(i).unwrap_or(&Data::Empty), types[i]));
        }
        serde_json::to_writer(&mut out, &obj).map_err(|e| Error::io("The converted sheet cannot be written", e))?;
        out.write_all(b"\n").map_err(|e| Error::io("The converted sheet cannot be written", e))?;
    }
    out.flush().map_err(|e| Error::io("The converted sheet cannot be written", e))?;
    Ok(Sheet { sheets, sheet, header_row: header_row + 1, columns: names.into_iter().zip(types).collect(), rows: body.len() as u64 })
}

#[derive(Clone, Copy, PartialEq)]
enum Cell {
    Int,
    Float,
    Bool,
    Date,
    DateTime,
    Text,
}

fn cell(c: &Data) -> Option<Cell> {
    match c {
        Data::Empty | Data::Error(_) => None,
        Data::String(s) if s.trim().is_empty() => None,
        Data::String(_) | Data::DurationIso(_) => Some(Cell::Text),
        Data::Int(_) => Some(Cell::Int),
        Data::Float(f) => Some(if f.fract() == 0.0 && f.abs() < 9.0e15 { Cell::Int } else { Cell::Float }),
        Data::Bool(_) => Some(Cell::Bool),
        Data::DateTime(d) if d.is_duration() => Some(Cell::Text),
        Data::DateTime(_) | Data::DateTimeIso(_) => match datetime(c) {
            Some(dt) if dt.time() == chrono::NaiveTime::MIN => Some(Cell::Date),
            Some(_) => Some(Cell::DateTime),
            None => Some(Cell::Text),
        },
    }
}

fn column_type<'a>(cells: impl Iterator<Item = &'a Data>) -> ColumnType {
    let mut kind: Option<ColumnType> = None;
    for c in cells {
        let Some(c) = cell(c) else { continue };
        let t = match c {
            Cell::Int => ColumnType::Integer,
            Cell::Float => ColumnType::Number,
            Cell::Bool => ColumnType::Boolean,
            Cell::Date => ColumnType::Date,
            Cell::DateTime => ColumnType::Datetime,
            Cell::Text => return ColumnType::Text,
        };
        kind = Some(match (kind, t) {
            (None, t) => t,
            (Some(a), b) if a == b => a,
            (Some(ColumnType::Integer | ColumnType::Number), ColumnType::Integer | ColumnType::Number) => ColumnType::Number,
            (Some(ColumnType::Date | ColumnType::Datetime), ColumnType::Date | ColumnType::Datetime) => ColumnType::Datetime,
            _ => return ColumnType::Text,
        });
    }
    kind.unwrap_or(ColumnType::Text)
}

fn datetime(c: &Data) -> Option<chrono::NaiveDateTime> {
    match c {
        Data::DateTime(d) => d.as_datetime(),
        Data::DateTimeIso(s) => s
            .parse::<chrono::NaiveDateTime>()
            .ok()
            .or_else(|| s.parse::<chrono::NaiveDate>().ok().map(|d| d.and_time(chrono::NaiveTime::MIN))),
        _ => None,
    }
}

fn iso(dt: chrono::NaiveDateTime, kind: ColumnType) -> String {
    match kind {
        ColumnType::Date => dt.format("%Y-%m-%d").to_string(),
        _ => dt.format("%Y-%m-%dT%H:%M:%S%.f").to_string(),
    }
}

/// A cell as text: numbers without a trailing `.0`, dates in ISO-8601.
fn text(c: &Data) -> String {
    match c {
        Data::Empty | Data::Error(_) => String::new(),
        Data::String(s) | Data::DurationIso(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => f.to_string(),
        Data::Bool(b) => b.to_string(),
        Data::DateTime(_) | Data::DateTimeIso(_) => match (datetime(c), cell(c)) {
            (Some(dt), Some(Cell::Date)) => iso(dt, ColumnType::Date),
            (Some(dt), _) => iso(dt, ColumnType::Datetime),
            (None, _) => c.to_string(),
        },
    }
}

fn value(c: &Data, kind: ColumnType) -> Value {
    if cell(c).is_none() {
        return Value::Null;
    }
    match kind {
        ColumnType::Integer => match c {
            Data::Int(i) => Value::from(*i),
            Data::Float(f) => Value::from(*f as i64),
            _ => Value::Null,
        },
        ColumnType::Number => match c {
            Data::Int(i) => Value::from(*i as f64),
            Data::Float(f) => serde_json::Number::from_f64(*f).map_or(Value::Null, Value::Number),
            _ => Value::Null,
        },
        ColumnType::Boolean => match c {
            Data::Bool(b) => Value::Bool(*b),
            _ => Value::Null,
        },
        ColumnType::Date | ColumnType::Datetime => datetime(c).map_or(Value::Null, |dt| Value::String(iso(dt, kind))),
        ColumnType::Text => Value::String(text(c)),
    }
}

/// Writes rows given as arrays in column order to `target` as NDJSON objects.
pub fn rows_to_ndjson(rows: &[Vec<Value>], columns: &[(String, ColumnType)], target: &Path) -> Result<()> {
    let file = std::fs::File::create(target).map_err(|e| Error::io("The example rows cannot be written", e))?;
    let mut out = BufWriter::new(file);
    for row in rows {
        let obj: Map<String, Value> = columns.iter().zip(row).map(|((n, _), v)| (n.clone(), v.clone())).collect();
        serde_json::to_writer(&mut out, &obj).map_err(|e| Error::io("The example rows cannot be written", e))?;
        out.write_all(b"\n").map_err(|e| Error::io("The example rows cannot be written", e))?;
    }
    out.flush().map_err(|e| Error::io("The example rows cannot be written", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_files_read_as_csv_and_other_extensions_are_refused() {
        assert_eq!(format_of(Path::new("FBL5N.txt")).unwrap(), Format::Csv);
        assert_eq!(format_of(Path::new("MB51.TXT")).unwrap(), Format::Csv);
        let e = format_of(Path::new("lista.dat")).unwrap_err();
        assert_eq!(e.code, "unsupported_format");
        assert!(e.message.contains("TXT"), "{}", e.message);
    }

    #[test]
    fn names_are_unique_and_never_empty() {
        let raw = [Some("code".into()), None, Some(" Code ".into()), Some("".into()), Some("code_2".into()), Some("amount".into())];
        assert_eq!(unique_names(&raw), ["code", "column_2", "Code_2", "column_4", "code_2_2", "amount"]);
    }

    #[test]
    fn column_types_widen_and_fall_back_to_text() {
        let ints = [Data::Float(1.0), Data::Int(2), Data::Empty];
        assert_eq!(column_type(ints.iter()), ColumnType::Integer);
        let nums = [Data::Float(1.5), Data::Int(2)];
        assert_eq!(column_type(nums.iter()), ColumnType::Number);
        let mixed = [Data::Int(1), Data::String("00123".into())];
        assert_eq!(column_type(mixed.iter()), ColumnType::Text);
        assert_eq!(text(&Data::String("00123".into())), "00123");
    }
}
