//! The person's AI choices (which app receives prompts, "seguir sin IA"),
//! kept in the app data directory so they survive restarts and reloads.

use crate::mcp::channel::IDENTIFIER;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub fn path() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join(IDENTIFIER).join("ai-prefs.json"))
}

pub fn read_at(path: &Path) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub fn write_at(path: &Path, prefs: &Value) -> Result<(), String> {
    if !prefs.is_object() {
        return Err("prefs must be an object".into());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, prefs.to_string()).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ai_prefs_read() -> Value {
    path().map(|p| read_at(&p)).unwrap_or_else(|| json!({}))
}

#[tauri::command]
pub fn ai_prefs_write(prefs: Value) -> Result<(), String> {
    write_at(&path().ok_or("no data directory")?, &prefs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_ignores_garbage() {
        let p = std::env::temp_dir().join(format!("trama-prefs-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&p);
        assert_eq!(read_at(&p), json!({}));
        write_at(&p, &json!({ "active": "codex" })).unwrap();
        assert_eq!(read_at(&p)["active"], "codex");
        std::fs::write(&p, "[1,2]").unwrap();
        assert_eq!(read_at(&p), json!({}));
        assert!(write_at(&p, &json!("x")).is_err());
        let _ = std::fs::remove_file(&p);
    }
}
