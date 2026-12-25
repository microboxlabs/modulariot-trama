//! The executor's entry points for one app: state of a board, file loads and
//! profiles, runs (one per board at a time) and their cancel handles.

use crate::approvals::Approvals;
use crate::capability::Capabilities;
use crate::engine::{Cancel, Engine};
use crate::error::{Error, Result};
use crate::layout::{self, segment, Layout, Record};
use crate::recipe::{Language, Origin, Recipe, Spec};
use crate::source::{self, QuerySource};
use crate::types::{EngineStatus, FileOptions, FileProfile, Manifest, NodeState, NodeStatus, PrepState, Quality, RunInfo};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

/// Receives every change of a node or of the run, as the `prep-update` event carries it.
pub type OnState = Arc<dyn Fn(&PrepState) + Send + Sync>;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunOptions {
    /// Run these nodes (even when not stale) and whatever stale nodes they need or feed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nodes: Option<Vec<String>>,
    /// Sources to load again: a file source from its current file, a query source from its query.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reload: Option<Vec<String>>,
    /// `true` forces a sample pass first, `false` skips it; unset decides by the source rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<bool>,
}

pub(crate) struct Active {
    pub id: String,
    pub cancel: Cancel,
    pub state: PrepState,
}

pub(crate) type Registry = Arc<Mutex<HashMap<(PathBuf, String), Active>>>;

/// Frees the board when the file load ends, also when its future is dropped.
struct Loading<'a>(&'a Registry, (PathBuf, String));

impl Drop for Loading<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.1);
    }
}

/// The last finished run of each board since the app started.
pub(crate) type LastRuns = Arc<Mutex<HashMap<(PathBuf, String), RunInfo>>>;

/// A started run: its id, and the final state once it ends.
pub struct RunHandle {
    pub id: String,
    pub(crate) task: tokio::task::JoinHandle<PrepState>,
}

impl RunHandle {
    pub async fn wait(self) -> Result<PrepState> {
        self.task.await.map_err(|e| Error::new("engine", format!("The run stopped: {e}")))
    }
}

#[derive(Clone)]
pub struct Prep {
    pub(crate) caps: Arc<Capabilities>,
    pub(crate) queries: Arc<dyn QuerySource>,
    pub(crate) approvals: Arc<Approvals>,
    pub(crate) active: Registry,
    pub(crate) last: LastRuns,
}

pub(crate) fn key(project: &Path, board: &str) -> (PathBuf, String) {
    (std::fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf()), board.to_string())
}

impl Prep {
    pub fn new(caps: Arc<Capabilities>, queries: Arc<dyn QuerySource>, approvals: Arc<Approvals>) -> Self {
        Self { caps, queries, approvals, active: Registry::default(), last: LastRuns::default() }
    }

    /// Records that the person approved the Python program of `node` whose SHA-256 is `code_hash`.
    pub fn approve(&self, project: &Path, board: &str, node: &str, code_hash: &str) -> Result<()> {
        self.approvals.approve(project, board, node, code_hash)
    }

    pub fn capabilities(&self) -> &Capabilities {
        &self.caps
    }

    pub(crate) fn engine(&self) -> Result<Engine> {
        self.caps.binary("engine").map(Engine::new).ok_or_else(|| Error::new("engine_missing", "The data engine is not installed; install the engine capability first"))
    }

    fn engine_status(&self) -> EngineStatus {
        if self.caps.binary("engine").is_some() {
            EngineStatus::Ready
        } else {
            EngineStatus::Missing
        }
    }

    /// The state of every node; while a run of the board is active, its live state. Otherwise
    /// `run` is the board's last finished run since the app started.
    pub fn state(&self, project: &Path, recipe: &Recipe) -> Result<PrepState> {
        let k = key(project, &recipe.board);
        if let Some(a) = self.active.lock().unwrap_or_else(PoisonError::into_inner).get(&k) {
            return Ok(a.state.clone());
        }
        segment(&recipe.board)?;
        let mut state = stored_state(&Layout::new(project), recipe, self.engine_status(), &self.approvals);
        state.run = self.last.lock().unwrap_or_else(PoisonError::into_inner).get(&k).cloned();
        Ok(state)
    }

    /// Profiles a file without loading it.
    pub async fn file_profile(&self, project: &Path, file: &Path, options: &FileOptions) -> Result<FileProfile> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        source::profile_file(&engine, &layout, file, options, &Cancel::default()).await
    }

    /// Loads a file into a source node; the node's `origin` options apply. While it loads, the
    /// node is `running` with `load` naming the file (its `id` empty), and `on_state` gets that state.
    pub async fn load_file(&self, project: &Path, recipe: &Recipe, node: &str, file: &Path, on_state: OnState) -> Result<PrepState> {
        self.load_file_with_cancel(project, recipe, node, file, on_state, &Cancel::default()).await
    }

    /// `load_file` that stops with `cancelled` when `cancel` fires.
    pub async fn load_file_with_cancel(&self, project: &Path, recipe: &Recipe, node: &str, file: &Path, on_state: OnState, cancel: &Cancel) -> Result<PrepState> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        segment(&recipe.board)?;
        segment(node)?;
        let n = recipe.node(node).ok_or_else(|| Error::new("not_found", format!("Node {node} is not in the recipe")))?;
        let Spec::Source(spec) = &n.spec else {
            return Err(Error::new("not_a_source", format!("Node \"{}\" is not a source", n.name)).at(node));
        };
        let Origin::File { sheet, header_row, delimiter, encoding } = &spec.origin else {
            return Err(Error::new("not_a_file_source", format!("Source \"{}\" reads a query, not a file", n.name)).at(node));
        };
        let options = FileOptions { sheet: sheet.clone(), header_row: *header_row, delimiter: delimiter.clone(), encoding: encoding.clone() };
        let k = key(project, &recipe.board);
        {
            let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            if active.contains_key(&k) {
                return Err(Error::new("busy", format!("Board {} is running; load the file when the run ends", recipe.board)));
            }
            let mut state = stored_state(&layout, recipe, EngineStatus::Ready, &self.approvals);
            state.run = self.last.lock().unwrap_or_else(PoisonError::into_inner).get(&k).cloned();
            let mut reading = NodeState::new(NodeStatus::Running);
            reading.load = Some(crate::types::LoadInfo { id: String::new(), file: Some(crate::files::file_name(file)), sheet: sheet.clone(), bytes: Some(layout::file_size(file)) });
            state.nodes.insert(node.to_string(), reading);
            on_state(&state);
            active.insert(k.clone(), Active { id: String::new(), cancel: cancel.clone(), state });
        }
        let loading = Loading(&self.active, k);
        let result = source::load_file(&engine, &layout, &recipe.board, node, file, &options, cancel).await;
        drop(loading);
        let saved = result.and_then(|loaded| save_load(&layout, &recipe.board, node, loaded));
        let state = self.state(project, recipe)?;
        on_state(&state);
        saved.map(|_| state)
    }

    /// Cancels the board's run; false when none is active.
    pub fn cancel(&self, project: &Path, board: &str) -> bool {
        match self.active.lock().unwrap_or_else(PoisonError::into_inner).get(&key(project, board)) {
            Some(a) if !a.id.is_empty() => {
                a.cancel.cancel();
                true
            }
            _ => false,
        }
    }
}

/// Stores a new load as the source's current one.
pub(crate) fn save_load(layout: &Layout, board: &str, node: &str, loaded: source::Loaded) -> Result<Record> {
    let path = layout.source(board, node).join("estado.json");
    let mut state = NodeState::new(NodeStatus::Done);
    state.quality = Some(if loaded.load.cut { Quality::Sample } else { Quality::Complete });
    state.rows_out = Some(loaded.load.rows);
    state.columns = Some(loaded.columns);
    state.at = Some(layout::now_iso());
    state.load = Some(load_info(&loaded.load));
    let record = Record { fingerprint: None, state, result: Some(layout.relative(&loaded.result)), main: None, load: Some(loaded.load), checks: vec![] };
    layout::write_json(&path, &record)?;
    Ok(record)
}

pub(crate) fn load_info(l: &layout::LoadRecord) -> crate::types::LoadInfo {
    crate::types::LoadInfo { id: l.id.clone(), file: l.file.clone(), sheet: l.sheet.clone(), bytes: Some(l.bytes) }
}

pub(crate) fn record_path(layout: &Layout, board: &str, node: &str, is_source: bool) -> PathBuf {
    if is_source {
        layout.source(board, node).join("estado.json")
    } else {
        layout.step(board, node).join("estado.json")
    }
}

pub(crate) fn read_record(layout: &Layout, board: &str, node: &str, is_source: bool) -> Option<Record> {
    layout::read_json(&record_path(layout, board, node, is_source))
}

/// Current load ids of the recipe's sources, for fingerprints.
pub(crate) fn current_loads(layout: &Layout, recipe: &Recipe) -> HashMap<String, String> {
    recipe
        .nodes
        .iter()
        .filter(|n| matches!(n.spec, Spec::Source(_)))
        .filter_map(|n| read_record(layout, &recipe.board, &n.id, true).and_then(|r| r.load).map(|l| (n.id.clone(), l.id)))
        .collect()
}

pub(crate) fn published(layout: &Layout) -> Vec<Manifest> {
    let Ok(entries) = std::fs::read_dir(layout.tables()) else { return vec![] };
    let mut out: Vec<Manifest> = entries.flatten().filter_map(|e| layout::read_json(&e.path().join("manifiesto.json"))).collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Published tables whose board still has its file in `pizarras/`. A deleted board's
/// names are free to publish again; a project without `pizarras/` keeps them all.
pub(crate) fn claimed(layout: &Layout) -> Vec<Manifest> {
    let boards = layout.boards();
    let mut tables = published(layout);
    if boards.is_dir() {
        tables.retain(|m| boards.join(format!("{}.trama", m.board)).is_file());
    }
    tables
}

/// The state from the files on disk: stored results whose fingerprint still matches are
/// `done` (or `error`), everything else `stale`, sources with nothing `waiting_file`, Python
/// steps whose program the person has not approved `needs_review`.
pub(crate) fn stored_state(layout: &Layout, recipe: &Recipe, engine: EngineStatus, approvals: &Approvals) -> PrepState {
    let fps = recipe.fingerprints(&current_loads(layout, recipe));
    let tables = published(layout);
    let mut nodes = BTreeMap::new();
    for n in &recipe.nodes {
        let fp = fps.get(&n.id);
        let state = match &n.spec {
            Spec::Source(s) => {
                let rec = read_record(layout, &recipe.board, &n.id, true);
                match rec {
                    Some(r) if r.load.is_some() => r.state,
                    Some(r) if s.example.is_some() && r.fingerprint.as_ref() == fp && result_exists(layout, &r) => r.state,
                    _ if s.example.is_some() || matches!(s.origin, Origin::Query { .. }) => NodeState::new(NodeStatus::Stale),
                    _ => NodeState::new(NodeStatus::WaitingFile),
                }
            }
            Spec::Step(s) if s.language == Language::Python && !approvals.approved(layout.project(), &recipe.board, &n.id, &s.code) => NodeState::new(NodeStatus::NeedsReview),
            Spec::Step(_) | Spec::Table(_) => {
                let rec = read_record(layout, &recipe.board, &n.id, false);
                let published_ok = match &n.spec {
                    Spec::Table(_) => tables.iter().any(|m| m.name == n.name && m.board == recipe.board && Some(&m.recipe) == fp),
                    _ => true,
                };
                match rec {
                    Some(r) if r.fingerprint.as_ref() == fp && r.state.status == NodeStatus::Error => r.state,
                    Some(r) if r.fingerprint.as_ref() == fp && result_exists(layout, &r) && published_ok => r.state,
                    _ => NodeState::new(NodeStatus::Stale),
                }
            }
        };
        nodes.insert(n.id.clone(), state);
    }
    PrepState { board: recipe.board.clone(), nodes, run: None, engine }
}

pub(crate) fn result_exists(layout: &Layout, r: &Record) -> bool {
    r.result.as_ref().is_some_and(|p| layout.absolute(p).is_file())
}
