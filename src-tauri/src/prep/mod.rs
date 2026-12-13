//! Data preparation in the app: the engine crate's executor and the downloaded
//! capabilities as managed state, the commands and events of the webview contract,
//! and the built-in connection `proyecto`.

pub mod connection;
pub mod queries;
#[cfg(test)]
mod tests;

use crate::attachments::Attachments;
use crate::projects::Projects;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Runtime};
use trama_prep::{Approvals, Capabilities, Capability, ColumnProfile, Error, FileOptions, FileProfile, Manifest, OnState, QuerySource, Prep, PrepState, Recipe, RowsPage, RunOptions, Tab};

pub const UPDATE_EVENT: &str = "prep-update";
pub const PROGRESS_EVENT: &str = "capability-progress";
/// Folder of the downloaded capabilities inside the app data folder.
pub const CAPABILITIES_DIR: &str = "capacidades";
/// The approved Python programs, in the app data folder so work in a project folder cannot add one.
pub const APPROVALS_FILE: &str = "aprobaciones.json";
pub const MAX_PAGE: u64 = trama_prep::read::MAX_PAGE;

pub struct PrepApp {
    pub prep: Prep,
    /// Runs in progress by project folder and board, so they can be stopped on exit.
    runs: Arc<Mutex<HashSet<(PathBuf, String)>>>,
}

impl PrepApp {
    pub fn new(capabilities: PathBuf, approvals: PathBuf, queries: Arc<dyn QuerySource>) -> Self {
        Self { prep: Prep::new(Arc::new(Capabilities::new(capabilities)), queries, Arc::new(Approvals::new(approvals))), runs: Arc::default() }
    }

    /// Cancels every run, which kills its engine, and waits up to `wait` for them to end.
    pub async fn stop_all(&self, wait: Duration) {
        let runs: Vec<_> = self.runs.lock().unwrap_or_else(PoisonError::into_inner).iter().cloned().collect();
        for (root, board) in &runs {
            self.prep.cancel(root, board);
        }
        let deadline = tokio::time::Instant::now() + wait;
        while !self.runs.lock().unwrap_or_else(PoisonError::into_inner).is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Update<'a> {
    project: &'a str,
    board: &'a str,
    state: &'a PrepState,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    run_id: String,
}

/// A dropped or picked file by its token, or a file inside the project folder by its path.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileRef {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

/// The `{code, message}` string the webview's `prepError` reads.
pub fn coded(e: Error) -> String {
    serde_json::to_string(&e).unwrap_or_else(|_| e.message.clone())
}

fn root(reg: &Projects, project: &str) -> Result<PathBuf, String> {
    reg.root(project).map_err(|_| coded(Error::new("unknown_project", format!("Project {project} is not registered in Trama"))))
}

/// `path` (relative to the project folder, or absolute) as an existing file inside the project folder.
pub fn inside(root: &Path, path: &str) -> Result<PathBuf, Error> {
    let given = Path::new(path);
    let full = if given.is_absolute() { given.to_path_buf() } else { root.join(given) };
    let real = std::fs::canonicalize(&full).map_err(|_| Error::new("not_found", format!("File {path} does not exist in the project folder")))?;
    let base = std::fs::canonicalize(root).map_err(|e| Error::new("io", format!("The project folder cannot be read: {e}")))?;
    if !real.starts_with(&base) {
        return Err(Error::new("not_allowed", format!("File {path} is not inside the project folder")));
    }
    if !real.is_file() {
        return Err(Error::new("not_found", format!("{path} is not a file")));
    }
    Ok(real)
}

fn file_path(attachments: &Attachments, root: &Path, file: &FileRef) -> Result<PathBuf, Error> {
    match (&file.token, &file.path) {
        (Some(token), None) => attachments.path(token).ok_or_else(|| Error::new("not_found", "The dropped or picked file is no longer available; drop or pick it again")),
        (None, Some(path)) => inside(root, path),
        _ => Err(Error::new("bad_option", "Give the file as { token } or { path }")),
    }
}

/// Sends every state of a board of `project` to the main window as `prep-update`.
fn emitter<R: Runtime>(app: AppHandle<R>, project: String) -> OnState {
    Arc::new(move |s: &PrepState| {
        let _ = app.emit_to("main", UPDATE_EVENT, Update { project: &project, board: &s.board, state: s });
    })
}

type St<'a> = tauri::State<'a, PrepApp>;
type Reg<'a> = tauri::State<'a, Projects>;

#[tauri::command]
pub async fn prep_state(state: St<'_>, reg: Reg<'_>, project: String, recipe: Recipe) -> Result<PrepState, String> {
    state.prep.state(&root(&reg, &project)?, &recipe).map_err(coded)
}

#[tauri::command]
pub async fn prep_run<R: Runtime>(app: AppHandle<R>, state: St<'_>, reg: Reg<'_>, project: String, recipe: Recipe, options: RunOptions) -> Result<Started, String> {
    let root = root(&reg, &project)?;
    let board = recipe.board.clone();
    let handle = state.prep.run(&root, recipe, options, emitter(app, project)).map_err(coded)?;
    let run_id = handle.id.clone();
    let key = (root, board);
    state.runs.lock().unwrap_or_else(PoisonError::into_inner).insert(key.clone());
    let runs = state.runs.clone();
    tauri::async_runtime::spawn(async move {
        let _ = handle.wait().await;
        runs.lock().unwrap_or_else(PoisonError::into_inner).remove(&key);
    });
    Ok(Started { run_id })
}

#[tauri::command]
pub async fn prep_cancel(state: St<'_>, reg: Reg<'_>, project: String, board: String) -> Result<(), String> {
    state.prep.cancel(&root(&reg, &project)?, &board);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn prep_load_file<R: Runtime>(app: AppHandle<R>, state: St<'_>, reg: Reg<'_>, attachments: tauri::State<'_, Attachments>, project: String, recipe: Recipe, node: String, file: FileRef) -> Result<PrepState, String> {
    let root = root(&reg, &project)?;
    let path = file_path(&attachments, &root, &file).map_err(coded)?;
    state.prep.load_file(&root, &recipe, &node, &path, emitter(app, project)).await.map_err(coded)
}

#[tauri::command]
pub async fn prep_file_profile(state: St<'_>, reg: Reg<'_>, attachments: tauri::State<'_, Attachments>, project: String, file: FileRef, options: Option<FileOptions>) -> Result<FileProfile, String> {
    let root = root(&reg, &project)?;
    let path = file_path(&attachments, &root, &file).map_err(coded)?;
    state.prep.file_profile(&root, &path, &options.unwrap_or_default()).await.map_err(coded)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn prep_rows(state: St<'_>, reg: Reg<'_>, project: String, board: String, node: String, tab: String, offset: u64, limit: u64) -> Result<RowsPage, String> {
    let tab: Tab = tab.parse().map_err(coded)?;
    state.prep.rows(&root(&reg, &project)?, &board, &node, &tab, offset, limit.min(MAX_PAGE)).await.map_err(coded)
}

#[tauri::command]
pub async fn prep_profile(state: St<'_>, reg: Reg<'_>, project: String, board: String, node: String) -> Result<Vec<ColumnProfile>, String> {
    state.prep.profile(&root(&reg, &project)?, &board, &node).await.map_err(coded)
}

#[tauri::command]
pub async fn prep_tables(state: St<'_>, reg: Reg<'_>, project: String) -> Result<Vec<Manifest>, String> {
    Ok(state.prep.tables(&root(&reg, &project)?))
}

/// Records that the person approved the Python program of a step, by the SHA-256 of its code.
/// Only the app's own window may call it; no MCP tool reaches it.
#[tauri::command]
pub async fn prep_approve(state: St<'_>, reg: Reg<'_>, webview: tauri::Webview, project: String, board: String, node: String, code_hash: String) -> Result<(), String> {
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !crate::dashboard::app_page(&page) {
        return Err(coded(Error::new("not_allowed", "Only the Trama window can approve a program")));
    }
    state.prep.approve(&root(&reg, &project)?, &board, &node, &code_hash).map_err(coded)
}

/// Today's (UTC) runs, rows and bytes read, and bytes stored, over every registered project.
#[tauri::command]
pub async fn prep_usage(reg: Reg<'_>) -> Result<trama_prep::Usage, String> {
    let roots: Vec<PathBuf> = reg.snapshot().projects.into_iter().map(|p| p.path).collect();
    let day = chrono::Utc::now().date_naive();
    tauri::async_runtime::spawn_blocking(move || trama_prep::usage(roots.iter().map(PathBuf::as_path), day)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn capability_status(state: St<'_>) -> Result<Vec<Capability>, String> {
    Ok(state.prep.capabilities().status())
}

#[tauri::command]
pub async fn capability_install<R: Runtime>(app: AppHandle<R>, state: St<'_>, name: String) -> Result<(), String> {
    let progress = move |p: trama_prep::Progress| {
        let _ = app.emit_to("main", PROGRESS_EVENT, &p);
    };
    state.prep.capabilities().install(&name, progress).await.map(drop).map_err(coded)
}
