//! A run of a board: sources, SQL and Python steps with their row accounting and
//! checks, tables with their manifest, quality, the sample pass, cleanup of removed
//! nodes and the run log. Every change is reported through `OnState`.

use crate::approvals::Approvals;
use crate::capability::Capabilities;
use crate::checks;
use crate::engine::{translate, Cancel, Engine, Script, DEFAULT_TIMEOUT};
use crate::error::{Error, Result};
use crate::layout::{self, segment, Layout, Record, Scratch};
use crate::prep::{self, key, Active, LastRuns, OnState, Prep, Registry, RunHandle, RunOptions};
use crate::recipe::{Check, Kind, Language, Node, Origin, Recipe, Spec, StepSpec, TableSpec};
use crate::python;
use crate::source::{self, measure, positional, read_measure, QuerySource};
use crate::sqltext;
use crate::types::{CheckResult, ColumnType, EngineStatus, Manifest, ManifestCheck, ManifestColumn, NodeState, NodeStatus, Pass, PrepState, Quality, RunInfo, RunStatus};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, PoisonError};
use std::time::Instant;

/// Source rows above which a run first executes a sample pass.
pub const SAMPLE_THRESHOLD: u64 = 200_000;
/// Rows of each source in the sample pass.
pub const SAMPLE_ROWS: u64 = 20_000;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogNode {
    pub node: String,
    pub name: String,
    pub pass: Pass,
    pub seconds: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows_in: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows_out: Option<u64>,
    pub bytes_read: u64,
    pub bytes_written: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Error>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogTotals {
    pub seconds: f64,
    pub nodes: u64,
    pub errors: u64,
    pub bytes_read: u64,
    pub bytes_written: u64,
}

/// `ejecuciones/<run>.json`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunLog {
    pub id: String,
    pub board: String,
    pub status: RunStatus,
    pub started_at: String,
    pub finished_at: String,
    pub engine: String,
    pub passes: Vec<Pass>,
    pub nodes: Vec<LogNode>,
    pub totals: LogTotals,
}

static RUNS: AtomicU64 = AtomicU64::new(0);

fn node_checks(node: &Node) -> Vec<Check> {
    match &node.spec {
        Spec::Step(s) => s.checks.clone(),
        Spec::Table(t) => t.checks.clone(),
        Spec::Source(_) => vec![],
    }
}

/// A node's data as an input of another: its file, quality and rows.
#[derive(Clone)]
struct Output {
    path: PathBuf,
    quality: Quality,
    rows: u64,
    source: bool,
}

struct Runner {
    layout: Layout,
    recipe: Recipe,
    options: RunOptions,
    engine: Engine,
    engine_version: String,
    queries: Arc<dyn QuerySource>,
    caps: Arc<Capabilities>,
    approvals: Arc<Approvals>,
    cancel: Cancel,
    on_state: OnState,
    registry: Registry,
    last: LastRuns,
    key: (PathBuf, String),
    state: PrepState,
    fps: HashMap<String, String>,
    outputs: HashMap<String, Output>,
    log: Vec<LogNode>,
    started: Instant,
}

impl Prep {
    /// Starts a run of the board and returns at once; one run per board at a time (`busy`).
    pub fn run(&self, project: &Path, recipe: Recipe, options: RunOptions, on_state: OnState) -> Result<RunHandle> {
        let engine = self.engine()?;
        let layout = Layout::new(project);
        segment(&recipe.board)?;
        for n in &recipe.nodes {
            segment(&n.id)?;
        }
        recipe.validate(&prep::published(&layout))?;
        for id in options.nodes.iter().flatten().chain(options.reload.iter().flatten()) {
            if recipe.node(id).is_none() {
                return Err(Error::new("not_found", format!("Node {id} is not in the recipe")));
            }
        }
        for id in options.reload.iter().flatten() {
            if recipe.node(id).is_some_and(|n| n.kind() != Kind::Source) {
                return Err(Error::new("not_a_source", format!("Node {id} is not a source, so it cannot be reloaded")));
            }
        }
        let k = key(project, &recipe.board);
        let n = RUNS.fetch_add(1, Ordering::Relaxed);
        let id = format!("{}-{}{n}", layout::stamp(chrono::Utc::now()), std::process::id() % 10_000);
        let cancel = Cancel::default();
        let mut state = prep::stored_state(&layout, &recipe, EngineStatus::Ready, &self.approvals);
        state.run = Some(RunInfo { id: id.clone(), status: RunStatus::Running, pass: Pass::Complete, order: vec![], current: None, started_at: layout::now_iso(), finished_at: None });
        {
            let mut active = self.active.lock().unwrap_or_else(PoisonError::into_inner);
            if active.contains_key(&k) {
                return Err(Error::new("busy", format!("Board {} is already running", recipe.board)));
            }
            active.insert(k.clone(), Active { id: id.clone(), cancel: cancel.clone(), state: state.clone() });
        }
        let runner = Runner {
            layout,
            recipe,
            options,
            engine,
            engine_version: String::new(),
            queries: self.queries.clone(),
            caps: self.caps.clone(),
            approvals: self.approvals.clone(),
            cancel,
            on_state,
            registry: self.active.clone(),
            last: self.last.clone(),
            key: k,
            state,
            fps: HashMap::new(),
            outputs: HashMap::new(),
            log: vec![],
            started: Instant::now(),
        };
        let task = tokio::spawn(runner.go());
        Ok(RunHandle { id, task })
    }
}

impl Runner {
    fn emit(&mut self) {
        if let Some(a) = self.registry.lock().unwrap_or_else(PoisonError::into_inner).get_mut(&self.key) {
            a.state = self.state.clone();
        }
        (self.on_state)(&self.state);
    }

    fn run_info(&mut self) -> &mut RunInfo {
        self.state.run.get_or_insert_with(|| RunInfo { id: String::new(), status: RunStatus::Running, pass: Pass::Complete, order: vec![], current: None, started_at: String::new(), finished_at: None })
    }

    fn set(&mut self, id: &str, state: NodeState) {
        self.state.nodes.insert(id.to_string(), state);
    }

    fn status(&mut self, id: &str, status: NodeStatus) {
        let mut s = self.state.nodes.get(id).cloned().unwrap_or_else(|| NodeState::new(status));
        s.status = status;
        if status != NodeStatus::Error {
            s.error = None;
        }
        self.set(id, s);
    }

    async fn go(mut self) -> PrepState {
        let result = self.work().await;
        let status = match &result {
            Err(e) if e.is("cancelled") => RunStatus::Cancelled,
            Err(_) => RunStatus::Error,
            Ok(()) if self.state.nodes.values().any(|n| n.status == NodeStatus::Error) => RunStatus::Error,
            Ok(()) => RunStatus::Done,
        };
        if status == RunStatus::Cancelled {
            let ids: Vec<String> = self.state.nodes.iter().filter(|(_, n)| matches!(n.status, NodeStatus::Queued | NodeStatus::Running)).map(|(k, _)| k.clone()).collect();
            for id in ids {
                self.status(&id, NodeStatus::Stale);
            }
        }
        if let Err(e) = &result {
            if !e.is("cancelled") {
                if let Some(node) = e.node.clone() {
                    let mut s = NodeState::new(NodeStatus::Error);
                    s.error = Some(e.clone());
                    self.set(&node, s);
                }
            }
        }
        let finished = layout::now_iso();
        let info = self.run_info();
        info.status = status;
        info.current = None;
        info.finished_at = Some(finished.clone());
        self.write_log(status, &finished);
        layout::remove_temporaries(&self.layout.tmp());
        {
            let mut active = self.registry.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(run) = self.state.run.clone() {
                self.last.lock().unwrap_or_else(PoisonError::into_inner).insert(self.key.clone(), run);
            }
            active.remove(&self.key);
        }
        (self.on_state)(&self.state);
        self.state
    }

    fn write_log(&self, status: RunStatus, finished: &str) {
        let info = self.state.run.clone();
        let mut passes = vec![];
        for e in &self.log {
            if !passes.contains(&e.pass) {
                passes.push(e.pass);
            }
        }
        let totals = LogTotals {
            seconds: self.started.elapsed().as_secs_f64(),
            nodes: self.log.len() as u64,
            errors: self.log.iter().filter(|e| e.error.is_some()).count() as u64,
            bytes_read: self.log.iter().map(|e| e.bytes_read).sum(),
            bytes_written: self.log.iter().map(|e| e.bytes_written).sum(),
        };
        let log = RunLog {
            id: info.as_ref().map(|i| i.id.clone()).unwrap_or_default(),
            board: self.recipe.board.clone(),
            status,
            started_at: info.map(|i| i.started_at).unwrap_or_default(),
            finished_at: finished.to_string(),
            engine: self.engine_version.clone(),
            passes,
            nodes: self.log.clone(),
            totals,
        };
        let _ = layout::write_json(&self.layout.run_log(&log.id), &log);
    }

    async fn work(&mut self) -> Result<()> {
        self.engine_version = self.engine.version().await?;
        self.cleanup()?;
        layout::write_json(&self.layout.recipe(&self.recipe.board), &self.recipe)?;
        let order = self.recipe.order()?;
        let reload: HashSet<String> = self.options.reload.iter().flatten().cloned().collect();
        let (sources, work) = self.plan(&order, &reload);
        let mut all = sources.clone();
        all.extend(work.iter().cloned());
        self.run_info().order = all.clone();
        for id in &all {
            self.status(id, NodeStatus::Queued);
        }
        self.emit();

        for id in &sources {
            self.cancel.check()?;
            self.source(id, reload.contains(id)).await?;
        }
        self.fps = self.recipe.fingerprints(&prep::current_loads(&self.layout, &self.recipe));
        self.collect_outputs(&work);

        let needed: HashSet<String> = work.iter().flat_map(|id| self.recipe.ancestors(id)).collect();
        let source_rows: u64 = self.outputs.iter().filter(|(id, o)| o.source && needed.contains(*id)).map(|(_, o)| o.rows).sum();
        let sample = match self.options.sample {
            Some(s) => s,
            None => source_rows > SAMPLE_THRESHOLD,
        };
        let passes = if sample && !work.is_empty() { vec![Pass::Sample, Pass::Complete] } else { vec![Pass::Complete] };
        for pass in passes {
            self.run_info().pass = pass;
            if pass == Pass::Complete && sample {
                for id in &work {
                    if self.state.nodes.get(id).is_some_and(|s| s.status == NodeStatus::Done) {
                        self.status(id, NodeStatus::Queued);
                    }
                }
                self.collect_outputs(&work);
            }
            self.emit();
            for id in &work {
                self.cancel.check()?;
                self.node(id, pass).await?;
            }
        }
        Ok(())
    }

    /// The sources to load and the other nodes to execute, in `order`.
    fn plan(&self, order: &[usize], reload: &HashSet<String>) -> (Vec<String>, Vec<String>) {
        let stored = prep::stored_state(&self.layout, &self.recipe, EngineStatus::Ready, &self.approvals);
        let candidates = self.candidates();
        let forced: HashSet<String> = self.options.nodes.iter().flatten().cloned().collect();
        let is_stale = |id: &str| stored.nodes.get(id).is_some_and(|s| matches!(s.status, NodeStatus::Stale | NodeStatus::Error));
        let mut sources = vec![];
        let mut work = vec![];
        for &i in order {
            let n = &self.recipe.nodes[i];
            if !candidates.contains(&n.id) {
                continue;
            }
            match &n.spec {
                Spec::Source(s) => {
                    let rec = prep::read_record(&self.layout, &self.recipe.board, &n.id, true);
                    let has_load = rec.as_ref().is_some_and(|r| r.load.is_some());
                    let query = matches!(s.origin, Origin::Query { .. });
                    if reload.contains(&n.id) || (query && !has_load) || (!has_load && s.example.is_some() && is_stale(&n.id)) {
                        sources.push(n.id.clone());
                    }
                }
                Spec::Step(s) if s.language == Language::Python && !self.approvals.approved(self.layout.project(), &self.recipe.board, &n.id, &s.code) => {}
                _ => {
                    let fed = sources.iter().any(|s| self.recipe.ancestors(&n.id).contains(s));
                    if is_stale(&n.id) || forced.contains(&n.id) || fed {
                        work.push(n.id.clone());
                    }
                }
            }
        }
        (sources, work)
    }

    /// Nodes the run may execute: all, or the requested ones with their ancestors and descendants.
    fn candidates(&self) -> HashSet<String> {
        match &self.options.nodes {
            None => self.recipe.nodes.iter().map(|n| n.id.clone()).collect(),
            Some(ids) => {
                let mut out: HashSet<String> = ids.iter().cloned().collect();
                for id in ids {
                    out.extend(self.recipe.ancestors(id));
                    out.extend(self.recipe.descendants(id));
                }
                out.extend(self.options.reload.iter().flatten().cloned());
                out
            }
        }
    }

    /// Outputs of nodes that are not executed now and hold a current result.
    fn collect_outputs(&mut self, work: &[String]) {
        let stored = prep::stored_state(&self.layout, &self.recipe, EngineStatus::Ready, &self.approvals);
        let board = self.recipe.board.clone();
        for n in &self.recipe.nodes {
            if work.contains(&n.id) {
                self.outputs.remove(&n.id);
                continue;
            }
            let done = stored.nodes.get(&n.id).is_some_and(|s| s.status == NodeStatus::Done);
            let source = n.kind() == Kind::Source;
            let rec = prep::read_record(&self.layout, &board, &n.id, source);
            match rec {
                Some(r) if done && prep::result_exists(&self.layout, &r) => {
                    let quality = r.state.quality.unwrap_or(Quality::Complete);
                    let rows = r.state.rows_out.unwrap_or(0);
                    let path = self.layout.absolute(r.result.as_deref().unwrap_or_default());
                    self.outputs.insert(n.id.clone(), Output { path, quality, rows, source });
                }
                _ => {
                    self.outputs.remove(&n.id);
                }
            }
        }
    }

    fn removed(&self, dir: &Path) {
        let ids: HashSet<&str> = self.recipe.nodes.iter().map(|n| n.id.as_str()).collect();
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !ids.contains(name.as_str()) && e.path().is_dir() {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }

    /// Deletes folders of nodes no longer in the recipe, unpublishes their tables and
    /// empties `.tmp/` but for the scratch folders of calls still running.
    fn cleanup(&self) -> Result<()> {
        self.removed(&self.layout.sources(&self.recipe.board));
        self.removed(&self.layout.steps(&self.recipe.board));
        for m in prep::published(&self.layout) {
            if m.board != self.recipe.board {
                continue;
            }
            let keep = self.recipe.node(&m.node).is_some_and(|n| n.kind() == Kind::Table && n.name == m.name);
            if !keep {
                let _ = std::fs::remove_dir_all(self.layout.table(&m.name));
            }
        }
        layout::empty_tmp(&self.layout.tmp())
    }

    fn node_ref(&self, id: &str) -> Node {
        self.recipe.node(id).cloned().expect("planned nodes are in the recipe")
    }

    async fn source(&mut self, id: &str, reload: bool) -> Result<()> {
        let node = self.node_ref(id);
        let Spec::Source(spec) = &node.spec else { return Ok(()) };
        let board = self.recipe.board.clone();
        self.status(id, NodeStatus::Running);
        self.run_info().current = Some(id.to_string());
        self.emit();
        let start = Instant::now();
        let rec = prep::read_record(&self.layout, &board, id, true);
        let result = match (&spec.origin, rec.as_ref().and_then(|r| r.load.clone())) {
            (Origin::Query { query_id }, _) => {
                let query = query_id.as_ref().and_then(|q| self.recipe.queries.get(q)).cloned().ok_or_else(|| Error::new("source_needs_query", format!("Source \"{}\" has no query", node.name)))?;
                source::load_query(&self.engine, &self.layout, &board, id, &query, self.queries.as_ref(), &self.cancel).await.and_then(|l| prep::save_load(&self.layout, &board, id, l))
            }
            (Origin::File { sheet, header_row, delimiter, encoding }, Some(load)) if reload => {
                let original = self.layout.load(&board, id, &load.id).join(format!("original.{}", load.file.as_deref().map(Path::new).map(crate::files::extension).unwrap_or_default()));
                let options = crate::types::FileOptions { sheet: sheet.clone(), header_row: *header_row, delimiter: delimiter.clone(), encoding: encoding.clone() };
                let work = Scratch::new(&self.layout.tmp(), "r")?;
                let tmp = work.path().join(original.file_name().unwrap_or_default());
                let copied = tokio::fs::copy(&original, &tmp).await.map_err(|e| Error::io("The current file of the source cannot be read", e));
                let loaded = match copied {
                    Ok(_) => source::load_file(&self.engine, &self.layout, &board, id, &tmp, &options, &self.cancel).await,
                    Err(e) => Err(e),
                };
                loaded.map(|mut l| {
                    l.load.file = load.file.clone();
                    l.load.bytes = load.bytes;
                    l
                })
                .and_then(|l| prep::save_load(&self.layout, &board, id, l))
            }
            _ if spec.example.is_some() => self.example(&node).await,
            _ => {
                self.status(id, NodeStatus::WaitingFile);
                self.emit();
                return Ok(());
            }
        };
        self.cancel.check()?;
        let seconds = start.elapsed().as_secs_f64();
        match result {
            Ok(mut record) => {
                record.state.seconds = Some(seconds);
                let written = record.result.as_deref().map(|r| layout::file_size(&self.layout.absolute(r))).unwrap_or(0);
                self.log.push(LogNode { node: id.into(), name: node.name.clone(), pass: Pass::Complete, seconds, rows_in: None, rows_out: record.state.rows_out, bytes_read: record.load.as_ref().map_or(0, |l| l.bytes), bytes_written: written, error: None });
                self.set(id, record.state);
            }
            Err(e) => {
                let e = e.at(id);
                self.log.push(LogNode { node: id.into(), name: node.name.clone(), pass: Pass::Complete, seconds, rows_in: None, rows_out: None, bytes_read: 0, bytes_written: 0, error: Some(e.clone()) });
                let mut s = NodeState::new(NodeStatus::Error);
                s.error = Some(e);
                s.seconds = Some(seconds);
                self.set(id, s);
            }
        }
        self.emit();
        Ok(())
    }

    async fn example(&self, node: &Node) -> Result<Record> {
        let Spec::Source(spec) = &node.spec else { unreachable!("example of a source") };
        let columns: Vec<(String, ColumnType)> = spec.expects.as_ref().map(|e| e.columns.iter().map(|c| (c.name.clone(), c.kind)).collect()).unwrap_or_default();
        let rows = spec.example.as_ref().map(|e| e.rows.clone()).unwrap_or_default();
        let target = self.layout.source(&self.recipe.board, &node.id).join("ejemplo.parquet");
        let (count, cols) = source::write_example(&self.engine, &self.layout, &rows, &columns, &target, &node.name, &self.cancel).await?;
        let fps = self.recipe.fingerprints(&prep::current_loads(&self.layout, &self.recipe));
        let mut state = NodeState::new(NodeStatus::Done);
        state.quality = Some(Quality::Example);
        state.rows_out = Some(count);
        state.columns = Some(cols);
        state.at = Some(layout::now_iso());
        let record = Record { fingerprint: fps.get(&node.id).cloned(), state, result: Some(self.layout.relative(&target)), main: None, load: None, checks: vec![] };
        layout::write_json(&prep::record_path(&self.layout, &self.recipe.board, &node.id, true), &record)?;
        Ok(record)
    }

    /// Executes a step or table if all its inputs have data; otherwise leaves it stale.
    async fn node(&mut self, id: &str, pass: Pass) -> Result<()> {
        let node = self.node_ref(id);
        let inputs: Option<Vec<(String, Output)>> = node.inputs.iter().map(|i| self.outputs.get(i).cloned().map(|o| (self.recipe.node(i).map(|n| n.name.clone()).unwrap_or_default(), o))).collect();
        let Some(inputs) = inputs else {
            self.status(id, NodeStatus::Stale);
            self.emit();
            return Ok(());
        };
        self.status(id, NodeStatus::Running);
        self.run_info().current = Some(id.to_string());
        self.emit();
        let start = Instant::now();
        let quality = inputs.iter().map(|(_, o)| o.quality).min().unwrap_or(Quality::Complete);
        let quality = if pass == Pass::Sample { quality.min(Quality::Sample) } else { quality };
        let fp = self.fps.get(id).cloned().unwrap_or_default();
        let stored_fp = if pass == Pass::Sample { format!("sample:{fp}") } else { fp.clone() };
        let bytes_read: u64 = inputs.iter().map(|(_, o)| layout::file_size(&o.path)).sum();
        let result = match &node.spec {
            Spec::Step(spec) => self.step(&node, spec, &inputs, pass).await,
            Spec::Table(spec) => self.table(&node, spec, &inputs[0].1, pass, quality, &fp).await,
            Spec::Source(_) => return Ok(()),
        };
        if self.cancel.is_cancelled() {
            layout::remove_temporaries(&self.layout.step(&self.recipe.board, id));
            if let Spec::Table(_) = node.spec {
                layout::remove_temporaries(&self.layout.table(&node.name));
            }
            return Err(Error::cancelled());
        }
        let seconds = start.elapsed().as_secs_f64();
        let record_path = prep::record_path(&self.layout, &self.recipe.board, id, false);
        match result {
            Ok((mut state, result_path, main)) => {
                state.seconds = Some(seconds);
                state.at = Some(layout::now_iso());
                state.quality = Some(quality);
                let rows = state.rows_out.unwrap_or(0);
                let written = layout::file_size(&result_path);
                self.log.push(LogNode { node: id.into(), name: node.name.clone(), pass, seconds, rows_in: state.rows_in, rows_out: state.rows_out, bytes_read, bytes_written: written, error: None });
                let record = Record { fingerprint: Some(stored_fp), state: state.clone(), result: Some(self.layout.relative(&result_path)), main, load: None, checks: node_checks(&node) };
                layout::write_json(&record_path, &record)?;
                self.outputs.insert(id.to_string(), Output { path: result_path, quality, rows, source: false });
                self.set(id, state);
            }
            Err(e) => {
                let e = e.at(id);
                self.log.push(LogNode { node: id.into(), name: node.name.clone(), pass, seconds, rows_in: None, rows_out: None, bytes_read, bytes_written: 0, error: Some(e.clone()) });
                let mut state = NodeState::new(NodeStatus::Error);
                state.error = Some(e);
                state.seconds = Some(seconds);
                state.at = Some(layout::now_iso());
                layout::write_json(&record_path, &Record { fingerprint: Some(stored_fp), state: state.clone(), result: None, main: None, load: None, checks: vec![] })?;
                self.outputs.remove(id);
                self.set(id, state);
            }
        }
        self.emit();
        Ok(())
    }

    fn views(script: &mut Script, inputs: &[(String, Output)], pass: Pass) {
        let mut seen = HashSet::new();
        for (name, o) in inputs {
            if !seen.insert(name.clone()) {
                continue;
            }
            let limit = if pass == Pass::Sample && o.source { format!(" LIMIT {SAMPLE_ROWS}") } else { String::new() };
            script.exec(format!("CREATE VIEW {} AS SELECT * FROM read_parquet({}){limit}", sqltext::ident(name), sqltext::path(&o.path)));
        }
    }

    /// Runs the step's Python program on its inputs. The returned scratch folder holds `salida.parquet` until it is dropped.
    async fn python(&self, node: &Node, spec: &StepSpec, inputs: &[(String, Output)], pass: Pass) -> Result<(Scratch, PathBuf)> {
        let bin = self.caps.binary("python").ok_or_else(|| Error::new("python_missing", format!("Python is not installed, so step \"{}\" cannot run; install the python capability", node.name)))?;
        let header = python::header(&spec.code, &node.name)?;
        let deadline = tokio::time::Instant::now() + python::TIMEOUT;
        let work = Scratch::new(&self.layout.tmp(), "py")?;
        let entrada = work.path().join(python::INPUTS);
        tokio::fs::create_dir_all(&entrada).await.map_err(|e| Error::io("The working folder of the step cannot be created", e))?;
        tokio::fs::write(work.path().join(python::PROGRAM), &spec.code).await.map_err(|e| Error::io("The program cannot be written", e))?;
        let mut script = Script::default();
        let mut names: Vec<String> = vec![];
        for (name, o) in inputs {
            if names.contains(name) {
                continue;
            }
            let limit = if pass == Pass::Sample && o.source { format!(" LIMIT {SAMPLE_ROWS}") } else { String::new() };
            script.exec(format!("COPY (SELECT * FROM read_parquet({}){limit}) TO {} (FORMAT parquet)", sqltext::path(&o.path), sqltext::path(&entrada.join(format!("{name}.parquet")))));
            names.push(name.clone());
        }
        self.engine.run(&self.layout.datos, script, &self.cancel, DEFAULT_TIMEOUT).await.map_err(|e| translate(e, &names, &format!("Step \"{}\"", node.name)))?;
        let uv = python::Uv::new(bin);
        let interpreter = uv.environment(&header, &node.name, &self.cancel, deadline).await?;
        let output = python::run(&uv, &interpreter, work.path(), &node.name, &names, &self.cancel, deadline).await?;
        Ok((work, output))
    }

    async fn step(&self, node: &Node, spec: &StepSpec, inputs: &[(String, Output)], pass: Pass) -> Result<(NodeState, PathBuf, Option<String>)> {
        let subject = format!("Step \"{}\"", node.name);
        let names: Vec<String> = inputs.iter().map(|(n, _)| n.clone()).collect();
        let main = spec.main.clone().or_else(|| (inputs.len() == 1).then(|| names[0].clone()));
        let dir = self.layout.step(&self.recipe.board, &node.id);
        tokio::fs::create_dir_all(&dir).await.map_err(|e| Error::io("The step folder cannot be created", e))?;
        let result = dir.join("resultado.parquet");
        let out = dir.join("fuera.parquet");
        let (result_tmp, out_tmp) = (layout::temp_name(&result), layout::temp_name(&out));
        let program = match spec.language {
            Language::Sql => None,
            Language::Python => Some(self.python(node, spec, inputs, pass).await?),
        };
        let produce = match &program {
            None => {
                let code = sqltext::one_statement(&spec.code, &format!("The code of step \"{}\"", node.name))?;
                format!("COPY (SELECT * FROM (\n{code}\n)) TO {} (FORMAT parquet)", sqltext::path(&result_tmp))
            }
            Some((_, output)) => format!("COPY (SELECT * FROM read_parquet({})) TO {} (FORMAT parquet)", sqltext::path(output), sqltext::path(&result_tmp)),
        };
        let mut script = Script::default();
        Self::views(&mut script, inputs, pass);
        script.exec(produce);
        script.exec(format!("CREATE VIEW _prep_result AS SELECT * FROM read_parquet({})", sqltext::path(&result_tmp)));
        let rows_in = main.as_ref().map(|m| script.rows(format!("SELECT count(*) AS n FROM {}", sqltext::ident(m))));
        let keyed = match (&spec.key, &main) {
            (Some(key), Some(m)) => {
                let on: Vec<String> = key.iter().map(|k| format!("r.{0} IS NOT DISTINCT FROM m.{0}", sqltext::ident(k))).collect();
                let cols: Vec<String> = key.iter().map(|k| sqltext::ident(k)).collect();
                script.exec(format!("COPY (SELECT m.* FROM {} m ANTI JOIN _prep_result r ON {}) TO {} (FORMAT parquet)", sqltext::ident(m), on.join(" AND "), sqltext::path(&out_tmp)));
                Some(script.rows(format!(
                    "SELECT (SELECT count(*) FROM read_parquet({})) AS left_out, (SELECT count(*) FROM _prep_result) - (SELECT count(*) FROM (SELECT DISTINCT {} FROM _prep_result)) AS duplicates",
                    sqltext::path(&out_tmp),
                    cols.join(", ")
                )))
            }
            _ => None,
        };
        let check_at = checks::add_counts(&mut script, &spec.checks, "_prep_result", &node.name)?;
        let (count, columns) = measure(&mut script, "_prep_result");
        let ran = self.engine.run(&self.layout.datos, script, &self.cancel, DEFAULT_TIMEOUT).await;
        let outputs = match ran {
            Ok(o) => o,
            Err(e) => {
                let _ = tokio::fs::remove_file(&result_tmp).await;
                let _ = tokio::fs::remove_file(&out_tmp).await;
                return Err(translate(e, &names, &subject));
            }
        };
        let (rows_out, cols) = read_measure(&outputs, count, columns);
        drop(program);
        if spec.language == Language::Python && rows_out > python::MAX_ROWS {
            let _ = tokio::fs::remove_file(&result_tmp).await;
            let _ = tokio::fs::remove_file(&out_tmp).await;
            return Err(Error::new("too_many_rows", format!("Step \"{}\" wrote {rows_out} rows; a Python step may write at most {}", node.name, python::MAX_ROWS)));
        }
        let mut state = NodeState::new(NodeStatus::Done);
        state.rows_out = Some(rows_out);
        state.rows_in = rows_in.map(|i| source::first_u64(&outputs[i]));
        if let Some(i) = keyed {
            let v = positional(&outputs[i]);
            state.rows_left_out = v.first().and_then(Value::as_u64);
            state.duplicates = v.get(1).and_then(Value::as_u64);
        }
        state.checks = (!spec.checks.is_empty()).then(|| checks::read_counts(&outputs, check_at, spec.checks.len()));
        state.columns = Some(cols);
        layout::replace(&result_tmp, &result)?;
        if keyed.is_some() {
            layout::replace(&out_tmp, &out)?;
        } else {
            let _ = tokio::fs::remove_file(&out).await;
        }
        let main_path = main.and_then(|m| inputs.iter().find(|(n, _)| *n == m)).map(|(_, o)| self.layout.relative(&o.path));
        Ok((state, result, main_path))
    }

    async fn table(&self, node: &Node, spec: &TableSpec, input: &Output, pass: Pass, quality: Quality, fp: &str) -> Result<(NodeState, PathBuf, Option<String>)> {
        let dir = self.layout.table(&node.name);
        tokio::fs::create_dir_all(&dir).await.map_err(|e| Error::io("The table folder cannot be created", e))?;
        let data = dir.join("datos.parquet");
        let tmp = layout::temp_name(&data);
        let limit = if pass == Pass::Sample && input.source { format!(" LIMIT {SAMPLE_ROWS}") } else { String::new() };
        let mut script = Script::default();
        script.exec(format!("COPY (SELECT * FROM read_parquet({}){limit}) TO {} (FORMAT parquet)", sqltext::path(&input.path), sqltext::path(&tmp)));
        script.exec(format!("CREATE VIEW _prep_result AS SELECT * FROM read_parquet({})", sqltext::path(&tmp)));
        let check_at = checks::add_counts(&mut script, &spec.checks, "_prep_result", &node.name)?;
        let (count, columns) = measure(&mut script, "_prep_result");
        let distinct = script.rows("SELECT count(DISTINCT COLUMNS(*)) FROM _prep_result");
        let out = match self.engine.run(&self.layout.datos, script, &self.cancel, DEFAULT_TIMEOUT).await {
            Ok(o) => o,
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(translate(e, &[], &format!("Table \"{}\"", node.name)));
            }
        };
        let (rows, cols) = read_measure(&out, count, columns);
        let distinct = positional(&out[distinct]);
        let results = checks::read_counts(&out, check_at, spec.checks.len());
        layout::replace(&tmp, &data)?;
        let manifest = Manifest {
            name: node.name.clone(),
            title: spec.title.clone(),
            description: spec.description.clone(),
            board: self.recipe.board.clone(),
            node: node.id.clone(),
            columns: cols
                .iter()
                .enumerate()
                .map(|(i, c)| ManifestColumn { name: c.name.clone(), kind: c.kind, description: spec.columns.get(&c.name).cloned(), complete: c.complete, distinct: distinct.get(i).and_then(Value::as_u64).unwrap_or(0) })
                .collect(),
            rows,
            bytes: layout::file_size(&data),
            quality,
            recipe: if pass == Pass::Sample { format!("sample:{fp}") } else { fp.to_string() },
            published_at: layout::now_iso(),
            checks: spec.checks.iter().cloned().zip(&results).map(|(check, r): (Check, &CheckResult)| ManifestCheck { check, ok: r.ok, failing: r.failing }).collect(),
        };
        layout::write_json(&dir.join("manifiesto.json"), &manifest)?;
        let mut state = NodeState::new(NodeStatus::Done);
        state.rows_in = Some(input.rows.min(if limit.is_empty() { u64::MAX } else { SAMPLE_ROWS }));
        state.rows_out = Some(rows);
        state.columns = Some(cols);
        state.checks = (!results.is_empty()).then_some(results);
        Ok((state, data, None))
    }
}
