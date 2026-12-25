//! The DuckDB command-line program as a child process: one process per call, an
//! empty environment, the lockdown of section 5 before any other statement, a
//! timeout and a cancel handle that kills the child.

use crate::error::{Error, Result};
use crate::sqltext;
use crate::types::{Column, ColumnType, Rows};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::watch;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Cancels every engine call that holds a clone of it.
#[derive(Clone)]
pub struct Cancel(Arc<watch::Sender<bool>>);

impl Default for Cancel {
    fn default() -> Self {
        Self(Arc::new(watch::channel(false).0))
    }
}

impl Cancel {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }
    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }
    pub async fn cancelled(&self) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|v| *v).await;
    }
    pub(crate) fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            return Err(Error::cancelled());
        }
        Ok(())
    }
}

/// Statements run in order after the lockdown; those marked `output` print one JSON array each.
#[derive(Default)]
pub(crate) struct Script {
    statements: Vec<(String, bool)>,
    /// Files outside `datos/` this call may read, such as a file being profiled.
    pub(crate) read_files: Vec<PathBuf>,
    /// The only folder of `datos/` this call may use; all of `datos/` when `None`.
    within: Option<&'static str>,
}

impl Script {
    pub(crate) fn reading(read_files: Vec<PathBuf>) -> Self {
        Self { read_files, ..Self::default() }
    }
    pub(crate) fn within(folder: &'static str) -> Self {
        Self { within: Some(folder), ..Self::default() }
    }
    pub(crate) fn exec(&mut self, sql: impl Into<String>) -> &mut Self {
        self.statements.push((sql.into(), false));
        self
    }
    /// Adds a statement whose rows are returned; the returned index is its place in the outputs.
    pub(crate) fn rows(&mut self, sql: impl Into<String>) -> usize {
        let index = self.statements.iter().filter(|(_, o)| *o).count();
        self.statements.push((sql.into(), true));
        index
    }
    /// Adds `DESCRIBE` and the rows of `select`; read them back with `typed`.
    pub(crate) fn typed(&mut self, select: &str) -> usize {
        let at = self.rows(format!("DESCRIBE {select}"));
        self.rows(select.to_string());
        at
    }
}

#[derive(Clone, Debug)]
pub struct Engine {
    bin: PathBuf,
}

impl Engine {
    pub fn new(bin: impl Into<PathBuf>) -> Self {
        Self { bin: bin.into() }
    }

    pub fn bin(&self) -> &Path {
        &self.bin
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.bin);
        cmd.env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        #[cfg(windows)]
        {
            for key in ["SystemRoot", "WINDIR"] {
                if let Some(v) = std::env::var_os(key) {
                    cmd.env(key, v);
                }
            }
            // CREATE_NO_WINDOW: the app has no console, so Windows would open one per child.
            cmd.creation_flags(0x0800_0000);
        }
        cmd
    }

    /// The version line, such as `v2.0.1 (Cyanoptera) 8d78114e90`.
    pub async fn version(&self) -> Result<String> {
        let mut cmd = self.command();
        cmd.arg("-version").stdin(Stdio::null());
        let out = tokio::time::timeout(Duration::from_secs(30), cmd.output())
            .await
            .map_err(|_| Error::new("timeout", "The engine did not report its version within 30 seconds"))?
            .map_err(|e| Error::new("engine_missing", format!("The engine at {} cannot start: {e}", self.bin.display())))?;
        let text = String::from_utf8_lossy(&out.stdout);
        text.lines().find(|l| l.starts_with('v')).map(|l| l.trim().to_string()).ok_or_else(|| Error::new("engine", "The engine did not report its version"))
    }

    /// Runs one SELECT under the lockdown and returns its typed rows.
    pub async fn query(&self, datos: &Path, select: &str, cancel: &Cancel, timeout: Duration) -> Result<Rows> {
        let select = sqltext::one_statement(select, "The query")?;
        let mut script = Script::default();
        let at = script.typed(select);
        let out = self.run(datos, script, cancel, timeout).await?;
        typed(&out, at)
    }

    /// Runs statements that print nothing under the lockdown, stopping at the first error.
    pub async fn execute(&self, datos: &Path, statements: &[&str], cancel: &Cancel, timeout: Duration) -> Result<()> {
        let mut script = Script::default();
        for s in statements {
            script.exec(*s);
        }
        self.run(datos, script, cancel, timeout).await.map(|_| ())
    }

    /// Runs the script under the lockdown of `datos` and returns the output of each
    /// statement marked as having rows, in order. Errors carry the engine's message.
    pub(crate) async fn run(&self, datos: &Path, script: Script, cancel: &Cancel, timeout: Duration) -> Result<Vec<Vec<Map<String, Value>>>> {
        cancel.check()?;
        tokio::fs::create_dir_all(datos).await.map_err(|e| Error::io(&format!("Folder {} cannot be created", datos.display()), e))?;
        let datos = tokio::fs::canonicalize(datos).await.map_err(|e| Error::io(&format!("Folder {} cannot be opened", datos.display()), e))?;
        let scratch = crate::layout::Scratch::new(&datos.join(".tmp"), "e")?;
        self.run_in(&datos, scratch.path(), script, cancel, timeout).await
    }

    async fn run_in(&self, datos: &Path, scratch: &Path, script: Script, cancel: &Cancel, timeout: Duration) -> Result<Vec<Vec<Map<String, Value>>>> {
        let mut text = lockdown(datos, script.within, scratch, &script.read_files);
        let expected = script.statements.iter().filter(|(_, o)| *o).count();
        for (sql, _) in &script.statements {
            text.push_str(sql);
            text.push_str(";\n");
        }
        let mut cmd = self.command();
        cmd.env("HOME", scratch).current_dir(scratch).args(["-no-init", "-batch", "-bail", "-json"]);
        let mut child = cmd.spawn().map_err(|e| Error::new("engine_missing", format!("The engine at {} cannot start: {e}", self.bin.display())))?;
        let mut stdin = child.stdin.take().ok_or_else(|| Error::new("engine", "The engine input is not open"))?;
        let feed = async move {
            let _ = stdin.write_all(text.as_bytes()).await;
            let _ = stdin.shutdown().await;
        };
        let wait = async {
            let (_, out) = tokio::join!(feed, child.wait_with_output());
            out
        };
        let out = tokio::select! {
            out = wait => out.map_err(|e| Error::new("engine", format!("The engine failed: {e}")))?,
            _ = tokio::time::sleep(timeout) => {
                return Err(Error::new("timeout", format!("The engine did not finish within {} seconds", timeout.as_secs())));
            }
            _ = cancel.cancelled() => return Err(Error::cancelled()),
        };
        if !out.status.success() {
            return Err(Error::new("engine", engine_message(&String::from_utf8_lossy(&out.stderr))));
        }
        let stdout = sanitize(&String::from_utf8_lossy(&out.stdout));
        let mut outputs = Vec::with_capacity(expected);
        for value in serde_json::Deserializer::from_str(&stdout).into_iter::<Vec<Map<String, Value>>>() {
            outputs.push(value.map_err(|e| Error::new("engine", format!("The engine output cannot be read: {e}")))?);
        }
        if outputs.len() != expected {
            return Err(Error::new("engine", format!("The engine printed {} results where {expected} were expected", outputs.len())));
        }
        Ok(outputs)
    }
}

/// Settings before `.safe_mode`, which turns external access off and locks the
/// configuration; the temporary directory can no longer change once external access is off.
/// `INSTALL` downloads into an allowed extension directory even with external access
/// off, so the extension directory is the project folder, which is not allowed.
fn lockdown(datos: &Path, within: Option<&str>, scratch: &Path, read_files: &[PathBuf]) -> String {
    let allowed = within.map_or_else(|| datos.to_path_buf(), |w| datos.join(w));
    let dir = format!("{}{}", allowed.to_string_lossy(), std::path::MAIN_SEPARATOR);
    let project = datos.parent().unwrap_or(datos);
    let files: Vec<String> = read_files.iter().map(|f| sqltext::path(f)).collect();
    format!(
        "SET TimeZone = 'UTC';\n\
         SET temp_directory = {tmp};\n\
         SET home_directory = {tmp};\n\
         SET extension_directories = [{ext}];\n\
         SET autoinstall_known_extensions = false;\n\
         SET autoload_known_extensions = false;\n\
         SET allow_community_extensions = false;\n\
         SET allow_persistent_secrets = false;\n\
         SET allowed_directories = [{dir}];\n\
         SET allowed_paths = [{files}];\n\
         SET enable_external_access = false;\n\
         .safe_mode\n",
        tmp = sqltext::path(scratch),
        ext = sqltext::path(project),
        dir = sqltext::string(&dir),
        files = files.join(", "),
    )
}

/// The engine's error without the hint and source-position lines it adds.
fn engine_message(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty() && !l.starts_with("hint:") && !l.starts_with("LINE ") && !l.trim_start().starts_with('^'))
        .collect();
    let text = lines.join("\n");
    if text.is_empty() {
        "The engine stopped without a message".to_string()
    } else {
        text
    }
}

/// NaN and infinities are printed as bare words, which JSON does not allow; they become null.
fn sanitize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut escaped = false;
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        if in_string {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_string = false;
            }
            rest = &rest[c.len_utf8()..];
            continue;
        }
        if c == '"' {
            in_string = true;
        } else {
            let word = ["-Infinity", "Infinity", "NaN", "-nan", "nan", "-inf", "inf"].into_iter().find(|w| rest.starts_with(w));
            if let Some(w) = word {
                out.push_str("null");
                rest = &rest[w.len()..];
                continue;
            }
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    out
}

/// Columns and rows of a `Script::typed` pair starting at output `at`.
pub(crate) fn typed(outputs: &[Vec<Map<String, Value>>], at: usize) -> Result<Rows> {
    let describe = outputs.get(at).ok_or_else(|| Error::new("engine", "The engine did not describe the result"))?;
    let columns: Vec<Column> = describe
        .iter()
        .map(|r| {
            let name = r.get("column_name").and_then(Value::as_str).unwrap_or_default().to_string();
            let engine_type = r.get("column_type").and_then(Value::as_str).unwrap_or("VARCHAR").to_string();
            Column { name, kind: ColumnType::of_engine(&engine_type), engine_type }
        })
        .collect();
    let rows = outputs.get(at + 1).cloned().unwrap_or_default().into_iter().map(|row| normalise(row, &columns)).collect();
    Ok(Rows { columns, rows })
}

fn normalise(mut row: Map<String, Value>, columns: &[Column]) -> Map<String, Value> {
    for c in columns.iter().filter(|c| c.kind == ColumnType::Datetime) {
        if let Some(Value::String(s)) = row.get_mut(&c.name) {
            *s = iso_datetime(s);
        }
    }
    row
}

/// `2026-01-02 03:04:05.5` → `2026-01-02T03:04:05.5`; a `+00` zone becomes `Z`.
pub(crate) fn iso_datetime(s: &str) -> String {
    let mut out = s.replacen(' ', "T", 1);
    if let Some(stripped) = out.strip_suffix("+00") {
        out = format!("{stripped}Z");
    }
    out
}

/// Translates the common engine failures a person causes into stable codes.
/// `inputs` are the view names the statement could read.
pub(crate) fn translate(e: Error, inputs: &[String], subject: &str) -> Error {
    if e.code != "engine" {
        return e;
    }
    let message = e.message.clone();
    let first = message.lines().next().unwrap_or_default();
    let quoted = first_quoted(first);
    let node = e.node.clone();
    let out = if let Some(name) = first.strip_prefix("Catalog Error: Table with name ").and_then(|r| r.split_whitespace().next()) {
        let list = if inputs.is_empty() { "none".to_string() } else { inputs.join(", ") };
        Error::new("unknown_input", format!("{subject} reads \"{name}\", which is not one of its inputs ({list})"))
    } else if first.starts_with("Binder Error") && first.contains("column") && (first.contains("not found") || first.contains("does not have a column")) {
        let name = quoted.unwrap_or_else(|| "?".to_string());
        let hint = message.lines().find(|l| l.starts_with("Candidate bindings")).map(|l| format!(" ({l})")).unwrap_or_default();
        Error::new("unknown_column", format!("{subject} names column \"{name}\", which does not exist{hint}"))
    } else if first.starts_with("Conversion Error") || first.contains("Cannot compare values of type") || first.contains("No function matches") || first.contains("Cannot mix values of type") {
        let detail = first.split_once(": ").map_or(first, |(_, d)| d);
        Error::new("type_mismatch", format!("{subject} mixes types that do not match: {detail}"))
    } else if first.starts_with("Parser Error") {
        let detail = first.split_once(": ").map_or(first, |(_, d)| d);
        Error::new("syntax", format!("{subject} has a syntax error: {detail}"))
    } else if first.starts_with("Permission Error") {
        let detail = first.split_once(": ").map_or(first, |(_, d)| d);
        Error::new("not_allowed", format!("{subject} tried something the engine does not allow here: {detail}"))
    } else if first.contains("No magic bytes found") || first.contains("Malformed JSON") || first.contains("Error when sniffing file") || first.contains("not a valid Parquet file") {
        let file = quoted.unwrap_or_else(|| "the file".to_string());
        let file = Path::new(&file).file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or(file);
        Error::new("wrong_format", format!("File {file} is not in the format its extension says"))
    } else {
        Error::new("engine", message)
    };
    Error { node, ..out }
}

fn first_quoted(line: &str) -> Option<String> {
    for q in ['"', '\''] {
        if let Some(start) = line.find(q) {
            if let Some(len) = line[start + 1..].find(q) {
                return Some(line[start + 1..start + 1 + len].to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_replaces_bare_nan_and_infinity_outside_strings() {
        assert_eq!(sanitize(r#"[{"a":NaN,"b":"NaN","c":-Infinity,"d":"x\"Infinity"}]"#), r#"[{"a":null,"b":"NaN","c":null,"d":"x\"Infinity"}]"#);
    }

    #[test]
    fn datetimes_become_iso() {
        assert_eq!(iso_datetime("2026-01-02 03:04:05.123"), "2026-01-02T03:04:05.123");
        assert_eq!(iso_datetime("2026-01-02 03:04:05+00"), "2026-01-02T03:04:05Z");
    }

    #[test]
    fn translate_names_the_input_and_column() {
        let e = translate(Error::new("engine", "Catalog Error: Table with name trips does not exist!\nDid you mean \"x\"?"), &["orders".into()], "Step clean");
        assert_eq!(e.code, "unknown_input");
        assert!(e.message.contains("\"trips\"") && e.message.contains("orders"));
        let e = translate(Error::new("engine", "Binder Error: Referenced column \"amount\" not found in FROM clause!\nCandidate bindings: \"id\""), &[], "Step clean");
        assert_eq!(e.code, "unknown_column");
        assert!(e.message.contains("\"amount\""));
    }
}
