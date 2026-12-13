//! Files the person attaches to a prompt. Only files they picked in the dialog or dropped on
//! the window are ever read: those paths are recorded here and the webview refers to them by
//! token. Pasted images arrive as bytes. On send they are copied into the project under
//! `adjuntos/<date>/` with readable, collision-free names.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const DIR: &str = "adjuntos";
pub const MAX_FILES: usize = 10;
pub const MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
const IMAGE_EXT: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];
/// Files a source of a board can load.
const DATA_EXT: [&str; 10] = ["csv", "tsv", "txt", "json", "ndjson", "parquet", "xlsx", "xls", "xlsb", "ods"];
pub const DROPPED_EVENT: &str = "attachments-dropped";
pub const DRAG_EVENT: &str = "file-drag";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Picked {
    pub token: String,
    pub name: String,
    pub size: u64,
    pub image: bool,
}

/// Files dropped on the window, at a point in CSS pixels of the webview.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Dropped {
    pub x: f64,
    pub y: f64,
    pub files: Vec<Picked>,
}

/// Files dragged over the window; `data` when any of them is a data file.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Drag {
    pub phase: &'static str,
    pub x: f64,
    pub y: f64,
    pub data: bool,
}

#[derive(Default)]
pub struct Attachments {
    picked: Mutex<HashMap<String, PathBuf>>,
    /// The drag in progress: whether it carries a data file, and its last point.
    drag: Mutex<(bool, f64, f64)>,
}

fn token() -> String {
    let mut b = [0u8; 12];
    getrandom::fill(&mut b).expect("system randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn is_image(name: &str) -> bool {
    Path::new(name).extension().and_then(|e| e.to_str()).is_some_and(|e| IMAGE_EXT.contains(&e.to_ascii_lowercase().as_str()))
}

pub fn is_data(path: &Path) -> bool {
    path.extension().and_then(std::ffi::OsStr::to_str).is_some_and(|e| DATA_EXT.contains(&e.to_ascii_lowercase().as_str()))
}

/// A file name safe to create inside the attachments folder: no separators or control characters,
/// no leading dots, at most 120 characters, keeping the extension.
pub fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().map(|c| if c.is_control() || matches!(c, ':' | '\0') { '-' } else { c }).collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    let cleaned = if cleaned.is_empty() { "adjunto".to_string() } else { cleaned };
    if cleaned.chars().count() <= 120 {
        return cleaned;
    }
    let p = Path::new(&cleaned);
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let stem: String = cleaned.chars().take(120 - ext.chars().count()).collect();
    format!("{stem}{ext}")
}

/// `name`, or `stem (2).ext`, `stem (3).ext`… whichever does not exist yet in `dir`.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.into());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (2..).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|c| !c.exists()).unwrap()
}

/// Checks the batch before anything is copied; the message names the file and the limit.
pub fn check_limits(items: &[(String, u64)]) -> Result<(), String> {
    if items.len() > MAX_FILES {
        return Err(format!("Puedes adjuntar hasta {MAX_FILES} archivos por mensaje; elegiste {}.", items.len()));
    }
    for (name, size) in items {
        if *size > MAX_FILE_BYTES {
            return Err(format!("«{name}» pesa {} MB; el máximo por archivo es {} MB.", size / 1_048_576, MAX_FILE_BYTES / 1_048_576));
        }
    }
    let total: u64 = items.iter().map(|(_, s)| s).sum();
    if total > MAX_TOTAL_BYTES {
        return Err(format!("Los adjuntos suman {} MB; el máximo por mensaje es {} MB.", total / 1_048_576, MAX_TOTAL_BYTES / 1_048_576));
    }
    Ok(())
}

fn today() -> String {
    // Civil date from days since the epoch (Howard Hinnant's algorithm), UTC.
    let days = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) / 86_400) as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

impl Attachments {
    pub fn register(&self, path: PathBuf) -> Option<Picked> {
        let meta = std::fs::metadata(&path).ok().filter(|m| m.is_file())?;
        let name = path.file_name()?.to_string_lossy().into_owned();
        let t = token();
        self.picked.lock().unwrap().insert(t.clone(), path);
        Some(Picked { token: t, image: is_image(&name), name, size: meta.len() })
    }

    fn take(&self, token: &str) -> Option<PathBuf> {
        self.picked.lock().unwrap().get(token).cloned()
    }

    pub fn path(&self, token: &str) -> Option<PathBuf> {
        self.take(token)
    }
}

/// Emits files dragged over and dropped on the window; dropped files are registered so
/// they can be attached or loaded. `scale` turns the window's physical pixels into CSS pixels.
pub fn on_drag_drop<R: Runtime>(app: &AppHandle<R>, event: &tauri::DragDropEvent, scale: f64) {
    let reg = app.state::<Attachments>();
    let point = |p: &tauri::PhysicalPosition<f64>| (p.x / scale, p.y / scale);
    let mut drag = reg.drag.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let (phase, data, (x, y)) = match event {
        tauri::DragDropEvent::Enter { paths, position } => ("enter", paths.iter().any(|p| is_data(p)), point(position)),
        tauri::DragDropEvent::Over { position } => ("over", drag.0, point(position)),
        tauri::DragDropEvent::Leave => ("leave", drag.0, (drag.1, drag.2)),
        tauri::DragDropEvent::Drop { paths, position } => {
            *drag = (false, 0.0, 0.0);
            drop(drag);
            let (x, y) = point(position);
            let files: Vec<Picked> = paths.iter().filter_map(|p| reg.register(p.clone())).collect();
            if !files.is_empty() {
                let _ = app.emit_to("main", DROPPED_EVENT, Dropped { x, y, files });
            }
            return;
        }
        _ => return,
    };
    *drag = (data, x, y);
    let _ = app.emit_to("main", DRAG_EVENT, Drag { phase, x, y, data });
}

#[tauri::command]
pub async fn attachments_pick<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Picked>, String> {
    use tauri_plugin_dialog::DialogExt;
    let files = app.dialog().file().set_title("Adjuntar archivos").blocking_pick_files().unwrap_or_default();
    let reg = app.state::<Attachments>();
    Ok(files.into_iter().filter_map(|f| f.into_path().ok()).filter_map(|p| reg.register(p)).collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Item {
    Picked { token: String },
    Pasted { name: String, base64: String },
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    /// Path relative to the project root, with forward slashes.
    pub path: String,
    pub image: bool,
}

/// Copies the attachments of one message into `<project>/adjuntos/<date>/`.
#[tauri::command]
pub fn attachments_commit<R: Runtime>(app: AppHandle<R>, project: String, items: Vec<Item>) -> Result<Vec<Saved>, String> {
    let root = app.state::<crate::projects::Projects>().root(&project)?;
    let reg = app.state::<Attachments>();
    let mut sources: Vec<(String, Vec<u8>)> = vec![];
    let mut sizes = vec![];
    for item in &items {
        match item {
            Item::Picked { token } => {
                let path = reg.take(token).ok_or("Ese archivo ya no está disponible; vuelve a adjuntarlo.")?;
                let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                let size = std::fs::metadata(&path).map_err(|e| format!("«{name}»: {e}"))?.len();
                sizes.push((name.clone(), size));
                sources.push((name, vec![]));
            }
            Item::Pasted { name, base64 } => {
                let bytes = base64::engine::general_purpose::STANDARD.decode(base64).map_err(|_| "Imagen pegada no válida.")?;
                sizes.push((name.clone(), bytes.len() as u64));
                sources.push((name.clone(), bytes));
            }
        }
    }
    check_limits(&sizes)?;
    let dir = root.join(DIR).join(today());
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut out = vec![];
    for (item, (name, bytes)) in items.iter().zip(sources) {
        let dest = unique_path(&dir, &safe_name(&name));
        match item {
            Item::Picked { token } => {
                std::fs::copy(reg.take(token).unwrap(), &dest).map_err(|e| format!("«{name}»: {e}"))?;
            }
            Item::Pasted { .. } => std::fs::write(&dest, bytes).map_err(|e| format!("«{name}»: {e}"))?,
        }
        let rel = dest.strip_prefix(&root).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
        out.push(Saved { image: is_image(&rel), path: rel });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe_and_readable() {
        assert_eq!(safe_name("ventas Q4.csv"), "ventas Q4.csv");
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name(".env"), "env");
        assert_eq!(safe_name(""), "adjunto");
        let long = format!("{}.png", "a".repeat(200));
        let s = safe_name(&long);
        assert_eq!(s.chars().count(), 120);
        assert!(s.ends_with(".png"));
    }

    #[test]
    fn collisions_get_a_number() {
        let dir = std::env::temp_dir().join(format!("trama-attach-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(unique_path(&dir, "a.png").file_name().unwrap(), "a.png");
        std::fs::write(dir.join("a.png"), "x").unwrap();
        std::fs::write(dir.join("a (2).png"), "x").unwrap();
        assert_eq!(unique_path(&dir, "a.png").file_name().unwrap(), "a (3).png");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn limits_name_the_file_and_never_truncate() {
        assert!(check_limits(&[("a".into(), 10)]).is_ok());
        let err = check_limits(&[("grande.mov".into(), MAX_FILE_BYTES + 1)]).unwrap_err();
        assert!(err.contains("grande.mov") && err.contains("25 MB"));
        let many: Vec<_> = (0..11).map(|i| (format!("f{i}"), 1)).collect();
        assert!(check_limits(&many).unwrap_err().contains("hasta 10"));
        let heavy: Vec<_> = (0..5).map(|i| (format!("f{i}"), 24 * 1024 * 1024)).collect();
        assert!(check_limits(&heavy).unwrap_err().contains("100 MB"));
        assert!(is_image("x.JPG") && !is_image("x.csv"));
        assert!(is_data(Path::new("viajes.CSV")) && is_data(Path::new("a/b.xlsb")) && !is_data(Path::new("x.png")) && !is_data(Path::new("csv")));
        assert_eq!(today().len(), 10);
    }
}
