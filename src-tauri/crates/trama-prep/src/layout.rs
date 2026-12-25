//! Paths of the project's `datos/` folder (section 3) and the state files kept in
//! it. Every write goes to a temporary name in the same folder and is renamed.

use crate::error::{Error, Result};
use crate::recipe::Check;
use crate::types::{FileOptions, NodeState};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

pub const DATOS: &str = "datos";
/// The published tables, in `datos/`.
pub const TABLES: &str = "tablas";
/// The app's board files: `<project>/pizarras/<board>.trama`.
pub const BOARDS: &str = "pizarras";
/// Loads kept per source; older ones are removed after a new load.
pub const KEPT_LOADS: usize = 2;

#[derive(Clone, Debug)]
pub struct Layout {
    pub datos: PathBuf,
}

/// A board or node id used as a folder name: no separators, no dots at the start.
pub fn segment(id: &str) -> Result<&str> {
    let ok = !id.is_empty() && id.len() <= 128 && !id.starts_with('.') && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(id).ok_or_else(|| Error::new("bad_recipe", format!("Id \"{id}\" cannot name a folder; use letters, digits, _ and -")))
}

impl Layout {
    pub fn new(project: &Path) -> Self {
        Self { datos: project.join(DATOS) }
    }
    pub fn tmp(&self) -> PathBuf {
        self.datos.join(".tmp")
    }
    pub fn project(&self) -> &Path {
        self.datos.parent().unwrap_or(&self.datos)
    }
    pub fn boards(&self) -> PathBuf {
        self.project().join(BOARDS)
    }
    pub fn sources(&self, board: &str) -> PathBuf {
        self.datos.join("fuentes").join(board)
    }
    pub fn source(&self, board: &str, node: &str) -> PathBuf {
        self.sources(board).join(node)
    }
    pub fn loads(&self, board: &str, node: &str) -> PathBuf {
        self.source(board, node).join("cargas")
    }
    pub fn load(&self, board: &str, node: &str, load: &str) -> PathBuf {
        self.loads(board, node).join(load)
    }
    pub fn steps(&self, board: &str) -> PathBuf {
        self.datos.join("pasos").join(board)
    }
    pub fn step(&self, board: &str, node: &str) -> PathBuf {
        self.steps(board).join(node)
    }
    pub fn tables(&self) -> PathBuf {
        self.datos.join(TABLES)
    }
    pub fn table(&self, name: &str) -> PathBuf {
        self.tables().join(name)
    }
    pub fn recipe(&self, board: &str) -> PathBuf {
        self.datos.join("recetas").join(format!("{board}.json"))
    }
    pub fn run_log(&self, run: &str) -> PathBuf {
        self.datos.join("ejecuciones").join(format!("{run}.json"))
    }
    pub fn relative(&self, path: &Path) -> String {
        path.strip_prefix(&self.datos).unwrap_or(path).to_string_lossy().replace('\\', "/")
    }
    pub fn absolute(&self, relative: &str) -> PathBuf {
        self.datos.join(relative)
    }
}

/// The current load of a source.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoadRecord {
    pub id: String,
    /// Name of the file as it arrived, for file sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sheet: Option<String>,
    pub bytes: u64,
    pub rows: u64,
    #[serde(default)]
    pub options: FileOptions,
    /// A query source stopped at its row limit.
    #[serde(default)]
    pub cut: bool,
}

/// `estado.json` of a node: the fingerprint its stored result belongs to and its last state.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub state: NodeState,
    /// Result file, relative to `datos/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    /// Result file of the input whose rows the node counts, relative to `datos/`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load: Option<LoadRecord>,
    /// Checks of the node when it ran, for listing their failing rows.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Check>,
}

static TEMP: AtomicU64 = AtomicU64::new(0);

/// A name next to `path` for a temporary write.
pub fn temp_name(path: &Path) -> PathBuf {
    let n = TEMP.fetch_add(1, Ordering::Relaxed);
    let name = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
    path.with_file_name(format!(".{name}.{}-{n}.tmp", std::process::id()))
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let text = serde_json::to_vec_pretty(value).map_err(|e| Error::new("io", format!("{} cannot be encoded: {e}", path.display())))?;
    write_atomic(path, &text)
}

pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| Error::io(&format!("Folder {} cannot be created", parent.display()), e))?;
    }
    let tmp = temp_name(path);
    std::fs::write(&tmp, bytes).map_err(|e| Error::io(&format!("{} cannot be written", path.display()), e))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        Error::io(&format!("{} cannot be written", path.display()), e)
    })
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Moves `from` onto `to`, replacing a file that is there.
pub fn replace(from: &Path, to: &Path) -> Result<()> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|e| Error::io(&format!("Folder {} cannot be created", parent.display()), e))?;
    }
    std::fs::rename(from, to).map_err(|e| Error::io(&format!("{} cannot be replaced", to.display()), e))
}

/// Removes temporary files and folders left by an interrupted write under `dir`.
pub fn remove_temporaries(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name.ends_with(".tmp") {
            let p = entry.path();
            let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
        }
    }
}

pub fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// UTC time as `YYYYMMDDTHHMMSSZ`.
pub fn stamp(t: chrono::DateTime<chrono::Utc>) -> String {
    t.format("%Y%m%dT%H%M%SZ").to_string()
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

static SCRATCH_IN_USE: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// A folder under `datos/.tmp/` for one call; removed when dropped. `empty_tmp` keeps
/// the folders still in use.
pub struct Scratch(PathBuf);

impl Scratch {
    pub fn new(tmp: &Path, prefix: &str) -> Result<Self> {
        let n = TEMP.fetch_add(1, Ordering::Relaxed);
        let name = format!("{prefix}{}-{n}", std::process::id());
        let dir = tmp.join(&name);
        std::fs::create_dir_all(&dir).map_err(|e| Error::io("The engine scratch folder cannot be created", e))?;
        SCRATCH_IN_USE.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashSet::new).insert(name);
        Ok(Self(dir))
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
        if let Some(name) = self.0.file_name() {
            if let Some(set) = SCRATCH_IN_USE.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
                set.remove(&*name.to_string_lossy());
            }
        }
    }
}

/// Empties `datos/.tmp/` except the scratch folders of calls still running.
pub fn empty_tmp(tmp: &Path) -> Result<()> {
    let in_use = SCRATCH_IN_USE.lock().unwrap_or_else(PoisonError::into_inner).clone().unwrap_or_default();
    if let Ok(entries) = std::fs::read_dir(tmp) {
        for e in entries.flatten() {
            if in_use.contains(&*e.file_name().to_string_lossy()) {
                continue;
            }
            let p = e.path();
            let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
        }
    }
    std::fs::create_dir_all(tmp).map_err(|e| Error::io("The engine scratch folder cannot be created", e))
}
