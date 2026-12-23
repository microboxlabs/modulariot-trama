//! Recipes in the app: `recetas.json`, the recipes installed in the open project.

use crate::projects::Projects;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const INSTALLED_FILE: &str = "recetas.json";

static WRITES: AtomicU64 = AtomicU64::new(0);

/// The `{code, message}` string the webview reads, as the prep commands return it.
fn coded(code: &str, message: impl Into<String>) -> String {
    serde_json::json!({ "code": code, "message": message.into() }).to_string()
}

fn open_root(reg: &Projects) -> Result<PathBuf, String> {
    reg.current_root().ok_or_else(|| coded("no_project", "No project is open in Trama; open a project first"))
}

pub fn read_installed(path: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| coded("bad_json", format!("{INSTALLED_FILE} of the project is not valid JSON: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(coded("io", format!("{INSTALLED_FILE} of the project cannot be read: {e}"))),
    }
}

/// Writes to a temporary file in the same folder, then renames it over `path`.
pub fn write_installed(path: &Path, value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Err(coded("bad_value", format!("{INSTALLED_FILE} cannot be null")));
    }
    let mut text = serde_json::to_string_pretty(value).map_err(|e| coded("bad_value", e.to_string()))?;
    text.push('\n');
    let tmp = path.with_extension(format!("json.tmp-{}-{}", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&tmp, text).map_err(|e| coded("io", format!("{INSTALLED_FILE} cannot be written: {e}")))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        coded("io", format!("{INSTALLED_FILE} cannot be written: {e}"))
    })
}

/// The parsed `recetas.json` of the open project, or null when the file does not exist.
#[tauri::command]
pub async fn recipes_installed_read(reg: tauri::State<'_, Projects>) -> Result<Option<Value>, String> {
    read_installed(&open_root(&reg)?.join(INSTALLED_FILE))
}

#[tauri::command]
pub async fn recipes_installed_write(reg: tauri::State<'_, Projects>, value: Value) -> Result<(), String> {
    write_installed(&open_root(&reg)?.join(INSTALLED_FILE), &value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_missing_file_reads_as_none_and_a_written_one_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(INSTALLED_FILE);
        assert_eq!(read_installed(&path).unwrap(), None);
        let value = json!({ "recetas": [{ "id": "ventas", "version": "1.0.0" }] });
        write_installed(&path, &value).unwrap();
        assert_eq!(read_installed(&path).unwrap(), Some(value));
        let names: Vec<String> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, [INSTALLED_FILE], "no temporary file stays behind");
    }

    #[test]
    fn invalid_json_and_null_are_coded_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(INSTALLED_FILE);
        std::fs::write(&path, "{ not json").unwrap();
        let read: Value = serde_json::from_str(&read_installed(&path).unwrap_err()).unwrap();
        assert_eq!(read["code"], "bad_json");
        let write: Value = serde_json::from_str(&write_installed(&path, &Value::Null).unwrap_err()).unwrap();
        assert_eq!(write["code"], "bad_value");
    }
}
