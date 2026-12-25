//! One recipe run: its preparation and controls, the findings they open and close, and the
//! code and stage of a failure. `Island` runs the recipes of a `run` config once.

use crate::config::{Config, RecipeConfig};
use crate::events::{Outcome, Sender};
use crate::findings::{self, State};
use crate::installed;
use crate::source::{Connections, Source};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use trama_prep::recipe::{Origin, Spec};
use trama_prep::{Approvals, Cancel, Capabilities, NodeStatus, OnState, Prep, RunOptions, RunStatus};
use trama_recipes::params::{query_kind, FILE};
use trama_recipes::{Bindings, Control, Package, Problem};

/// Rows of one control read per run; with more, nothing closes.
pub const MAX_FINDINGS: u64 = 10_000;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(120);

pub fn state_path(project: &Path) -> PathBuf {
    project.join("datos").join("isla").join("estado.json")
}

pub fn log_path(project: &Path) -> PathBuf {
    project.join("datos").join("isla").join("ejecuciones.jsonl")
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub started_at: String,
    pub seconds: f64,
    pub status: &'static str,
    pub rows_read: u64,
    pub bytes_read: u64,
    pub recipes: Vec<RecipeReport>,
    pub controls: usize,
    pub findings_open: usize,
    pub events: EventCount,
    pub errors: Vec<String>,
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecipeReport {
    pub recipe: String,
    pub board: String,
    pub status: &'static str,
    pub seconds: f64,
    pub sources: Vec<SourceReport>,
    pub tables: Vec<TableReport>,
    pub controls: usize,
    pub findings_open: usize,
    pub errors: Vec<String>,
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct SourceReport {
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<String>,
    pub rows: u64,
    pub bytes: u64,
}

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct TableReport {
    pub table: String,
    pub rows: u64,
    pub bytes: u64,
}

#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct EventCount {
    pub sent: usize,
    pub failed: usize,
    pub pending: usize,
}

/// Why a run failed: the code and stage of its run report, and the message of the local log.
#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub stage: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(code: &'static str, stage: &'static str, message: impl Into<String>) -> Failure {
        Failure { code, stage, message: message.into() }
    }
}

/// The engine capability folder `Prep` expects, pointing at the DuckDB CLI.
pub struct EngineDir(PathBuf);

impl EngineDir {
    /// Without `duckdb` the folder has no engine, and runs fail with `engine_missing`.
    pub fn new(duckdb: Option<&Path>) -> Result<EngineDir, String> {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("trama-island-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let io = |e: std::io::Error| format!("{}: {e}", dir.display());
        std::fs::create_dir_all(&dir).map_err(io)?;
        let Some(duckdb) = duckdb else { return Ok(EngineDir(dir)) };
        if !duckdb.is_file() {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("No está el motor DuckDB en {}", duckdb.display()));
        }
        let spec = trama_prep::capability::spec("engine").map_err(|e| e.message)?;
        let home = spec.home(&dir);
        let io = |e: std::io::Error| format!("{}: {e}", home.display());
        std::fs::create_dir_all(&home).map_err(io)?;
        let bin = home.join(if cfg!(windows) { format!("{}.exe", spec.program) } else { spec.program.to_string() });
        #[cfg(unix)]
        std::os::unix::fs::symlink(duckdb, &bin).map_err(io)?;
        #[cfg(not(unix))]
        std::fs::copy(duckdb, &bin).map_err(io)?;
        std::fs::write(home.join(trama_prep::capability::MARKER), b"isla").map_err(io)?;
        Ok(EngineDir(dir))
    }

    pub fn prep(&self, source: Arc<Source>) -> Prep {
        let caps = Arc::new(Capabilities::new(self.0.clone()));
        Prep::new(caps, source, Arc::new(Approvals::new(self.0.join("aprobaciones.json"))))
    }
}

impl Drop for EngineDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn problems_text(ps: &[Problem]) -> String {
    ps.iter().map(|p| p.to_string()).collect::<Vec<_>>().join("; ")
}

/// A recipe folder on disk, which must hold the recipe `id`.
pub fn load_package(dir: &Path, id: &str) -> Result<Package, String> {
    let p = Package::load(dir).map_err(|ps| problems_text(&ps))?;
    p.validate().map_err(|ps| problems_text(&ps))?;
    if p.id() != id {
        return Err(format!("{}: esa carpeta tiene la receta {}, no {id}", dir.display(), p.id()));
    }
    Ok(p)
}

/// The recipe from the catalog of this build, then from `recipes_dir/<id>`.
pub fn find_package(id: &str, recipes_dir: Option<&Path>) -> Result<Package, Failure> {
    if let Some(p) = trama_recipes::package(id) {
        return Ok(p.clone());
    }
    let dir = recipes_dir.map(|d| d.join(id)).filter(|d| d.is_dir()).ok_or_else(|| Failure::new("recipe_not_found", "plan", format!("La receta {id} no está en el catálogo de esta versión ni en recipes_dir")))?;
    load_package(&dir, id).map_err(|e| Failure::new("recipe_not_found", "plan", e))
}

/// The bindings against the package: the roles, the type of each bound connection (`kind_of`)
/// and the FILE roles.
pub fn check_bindings(pkg: &Package, bindings: &Bindings, files: &BTreeMap<String, PathBuf>, kind_of: &dyn Fn(&str) -> Option<String>) -> Result<(), Failure> {
    let invalid = |m: String| Failure::new("binding_invalid", "plan", m);
    pkg.prep_recipe(bindings).map_err(|e| invalid(e.to_string()))?;
    let systems = &pkg.manifest().systems;
    for (role, connection) in &bindings.connections {
        let system = systems.iter().find(|s| &s.role == role).map(|s| s.kind.as_str()).unwrap_or_default();
        let kind = kind_of(connection).unwrap_or_default();
        if query_kind(system) != query_kind(&kind) {
            return Err(invalid(format!("el rol {role} es {system} y la conexión {connection} es {kind}")));
        }
    }
    for role in files.keys() {
        if !systems.iter().any(|s| &s.role == role && s.kind == FILE) {
            return Err(invalid(format!("files.{role} no es un sistema FILE de la receta")));
        }
    }
    Ok(())
}

/// What one recipe run uses.
pub(crate) struct Work<'a> {
    pub prep: &'a Prep,
    pub source: &'a Source,
    pub project: &'a Path,
    pub package: &'a Package,
    pub bindings: &'a Bindings,
    pub files: &'a BTreeMap<String, PathBuf>,
    pub cancel: &'a Cancel,
}

fn stage_of(spec: &Spec) -> &'static str {
    match spec {
        Spec::Source(_) => "source",
        Spec::Step(_) => "step",
        Spec::Table(_) => "publish",
    }
}

fn failed_code(spec: &Spec) -> &'static str {
    match spec {
        Spec::Source(_) => "source_failed",
        Spec::Step(_) | Spec::Table(_) => "step_failed",
    }
}

/// The preparation of the recipe; `r` gets its board, sources and tables. A cancelled run
/// fails with `timeout` at the stage it reached.
pub(crate) async fn prepare(w: &Work<'_>, r: &mut RecipeReport) -> Result<(), Failure> {
    let id = w.package.id();
    let mut recipe = w.package.prep_recipe(w.bindings).map_err(|e| Failure::new("binding_invalid", "plan", e.to_string()))?;
    if let Some((board, names)) = installed::ids(w.project, id) {
        installed::apply(&mut recipe, board, &names);
    }
    r.board = recipe.board.clone();
    let on_state: OnState = Arc::new(|_| {});
    let m = w.package.manifest();
    for s in &m.sources {
        let (Some(file), Some(node)) = (w.files.get(&s.system), recipe.nodes.iter().find(|n| n.name == s.name)) else { continue };
        if !file.is_file() {
            return Err(Failure::new("file_missing", "source", format!("Fuente {}: no está el archivo {}", s.name, file.display())));
        }
        if w.cancel.is_cancelled() {
            return Err(Failure::new("timeout", "source", "La ejecución se detuvo"));
        }
        w.prep.load_file_with_cancel(w.project, &recipe, &node.id, file, on_state.clone(), w.cancel).await.map_err(|e| Failure::new("source_failed", "source", format!("Fuente {}: {}", s.name, e.message)))?;
    }
    let reload: Vec<String> = recipe.nodes.iter().filter(|n| matches!(&n.spec, Spec::Source(s) if matches!(s.origin, Origin::Query { .. }))).map(|n| n.id.clone()).collect();
    let options = RunOptions { nodes: None, reload: Some(reload), sample: Some(false) };
    let handle = w.prep.run(w.project, recipe.clone(), options, on_state).map_err(|e| match e.code.as_str() {
        "engine_missing" | "busy" => Failure::new("internal", "plan", e.message),
        _ => Failure::new("binding_invalid", "plan", e.message),
    })?;
    let wait = handle.wait();
    tokio::pin!(wait);
    let finished = tokio::select! {
        s = &mut wait => s,
        _ = w.cancel.cancelled() => {
            w.prep.cancel(w.project, &recipe.board);
            wait.await
        }
    };
    let state = finished.map_err(|e| Failure::new("internal", "step", e.message))?;
    let queries: Vec<(String, String)> = recipe.queries.values().map(|q| (q.connection_id.clone(), q.text.clone())).collect();
    let reads = w.source.take(&queries);
    for n in &recipe.nodes {
        let Spec::Source(s) = &n.spec else { continue };
        let node = state.nodes.get(&n.id);
        let query = match &s.origin {
            Origin::Query { query_id: Some(q) } => recipe.queries.get(q),
            _ => None,
        };
        let source = match query {
            Some(q) => {
                let read = reads.get(&(q.connection_id.clone(), q.text.clone())).cloned().unwrap_or_default();
                SourceReport { source: n.name.clone(), connection: Some(q.connection_id.clone()), rows: read.rows, bytes: read.bytes }
            }
            None => SourceReport {
                source: n.name.clone(),
                connection: None,
                rows: node.and_then(|n| n.rows_out).unwrap_or(0),
                bytes: node.and_then(|n| n.load.as_ref()).and_then(|l| l.bytes).unwrap_or(0),
            },
        };
        r.sources.push(source);
    }
    for t in w.prep.tables(w.project).into_iter().filter(|t| t.board == recipe.board) {
        r.tables.push(TableReport { table: t.name, rows: t.rows, bytes: t.bytes });
    }
    let mut first: Option<Failure> = None;
    let mut problems = vec![];
    for n in &recipe.nodes {
        let status = state.nodes.get(&n.id).map(|s| (s.status, s.error.as_ref().map(|e| e.message.clone())));
        let failure = match status {
            Some((NodeStatus::Done, _)) => continue,
            _ if w.cancel.is_cancelled() => Failure::new("timeout", stage_of(&n.spec), format!("{} no terminó a tiempo", n.name)),
            Some((NodeStatus::Error, message)) => Failure::new(failed_code(&n.spec), stage_of(&n.spec), format!("{}: {}", n.name, message.unwrap_or_default())),
            Some((NodeStatus::WaitingFile, _)) => {
                let role = m.sources.iter().find(|s| s.name == n.name).map(|s| s.system.as_str()).unwrap_or_default();
                Failure::new("file_missing", "source", format!("La fuente {} espera su archivo: agrega files.{role} a la receta", n.name))
            }
            Some((NodeStatus::NeedsReview, _)) => Failure::new("step_failed", "step", format!("{} necesita que una persona apruebe su programa", n.name)),
            _ => Failure::new(failed_code(&n.spec), stage_of(&n.spec), format!("{} no se ejecutó", n.name)),
        };
        problems.push(failure.message.clone());
        first.get_or_insert(failure);
    }
    let done = state.run.as_ref().is_some_and(|i| i.status == RunStatus::Done);
    match first {
        None if done => Ok(()),
        None if w.cancel.is_cancelled() => Err(Failure::new("timeout", "step", "La ejecución se detuvo")),
        None => Err(Failure::new("internal", "step", "La preparación no terminó")),
        Some(mut f) => {
            f.message = format!("La preparación falló: {}", problems.join("; "));
            Err(f)
        }
    }
}

/// The rows of a control, at most `MAX_FINDINGS`, and whether it had more.
pub(crate) async fn evaluate(prep: &Prep, project: &Path, c: &Control, cancel: &Cancel) -> Result<(Vec<Map<String, Value>>, bool), String> {
    let reading = prep.project_query(project, &c.sql, MAX_FINDINGS, CONTROL_TIMEOUT, cancel).await.map_err(|e| e.message)?;
    if let Some(k) = c.key.iter().find(|k| !reading.rows.columns.iter().any(|col| &col.name == *k)) {
        return Err(format!("la columna clave {k} no está en su resultado"));
    }
    let mut rows = reading.rows.rows;
    let cut = rows.len() as u64 > MAX_FINDINGS;
    rows.truncate(MAX_FINDINGS as usize);
    Ok((rows, cut))
}

/// Sends the pending events of `state`; returns how many went and the errors.
pub(crate) async fn send_events(sender: &Sender, state: &mut State, project: &str, count: &mut EventCount) -> Vec<String> {
    let mut sent = HashSet::new();
    let mut errors = vec![];
    for e in findings::pending(state, project) {
        match sender.send(&e).await {
            Outcome::Sent => {
                sent.insert(e.event_key);
                count.sent += 1;
            }
            Outcome::Refused(m) => {
                count.failed += 1;
                errors.push(m);
            }
            Outcome::Unauthorized(m) | Outcome::Failed(m) => {
                count.failed += 1;
                errors.push(m);
                break;
            }
        }
    }
    findings::settle(state, &sent);
    count.pending = findings::pending(state, project).len();
    errors
}

pub struct Island {
    pub config: Config,
    pub(crate) recipes: Vec<(RecipeConfig, Package)>,
    pub(crate) prep: Prep,
    source: Arc<Source>,
    sender: Option<Sender>,
    _engine: EngineDir,
}

fn bindings(rc: &RecipeConfig) -> Bindings {
    Bindings { connections: rc.connections.clone(), parameters: rc.parameters_json() }
}

fn package(rc: &RecipeConfig, config: &Config) -> Result<Package, String> {
    let p = match &rc.path {
        Some(dir) => load_package(dir, &rc.id)?,
        None => trama_recipes::package(&rc.id).cloned().ok_or_else(|| format!("La receta {} no está en el catálogo de esta versión", rc.id))?,
    };
    let kind_of = |name: &str| config.connections.get(name).map(|c| c.kind.clone());
    check_bindings(&p, &bindings(rc), &rc.files, &kind_of).map_err(|f| format!("recipes {}: {}", rc.id, f.message))?;
    Ok(p)
}

impl Island {
    /// Secrets and the ModularIoT token come from `env`.
    pub fn new(config: Config, env: &dyn Fn(&str) -> Option<String>) -> Result<Island, String> {
        let duckdb = config.duckdb.clone().ok_or("Falta duckdb en la configuración: run y verify necesitan la ruta del CLI de DuckDB 2.0.1")?;
        let recipes = config.recipes.iter().map(|rc| package(rc, &config).map(|p| (rc.clone(), p))).collect::<Result<Vec<_>, _>>()?;
        let used: HashSet<&String> = config.recipes.iter().flat_map(|r| r.connections.values()).collect();
        let connections = Connections::new(1)?;
        for (name, c) in config.connections.iter().filter(|(name, _)| used.contains(name)) {
            connections.add(&c.spec(name, env)?).map_err(|e| format!("connections.{name}: {e}"))?;
        }
        let sender = match &config.modulariot {
            Some(m) => {
                let token = env(&m.token_env).filter(|t| !t.is_empty()).ok_or_else(|| format!("Falta la variable de entorno {} con el token de ModularIoT", m.token_env))?;
                Some(Sender::modulariot(m, token)?)
            }
            None => None,
        };
        std::fs::create_dir_all(&config.project).map_err(|e| format!("{}: {e}", config.project.display()))?;
        let engine = EngineDir::new(Some(&duckdb)).map_err(|e| format!("{e} (duckdb en la configuración)"))?;
        let source = Arc::new(Source::new(Arc::new(connections)));
        let prep = engine.prep(source.clone());
        Ok(Island { config, recipes, prep, source, sender, _engine: engine })
    }

    pub fn with_backoff(mut self, backoff: Duration) -> Island {
        self.sender = self.sender.map(|s| s.with_backoff(backoff));
        self
    }

    pub async fn run(&self) -> Report {
        self.run_at(Utc::now()).await
    }

    /// A run whose new findings open at `now`.
    pub async fn run_at(&self, now: DateTime<Utc>) -> Report {
        let started = Instant::now();
        let mut report = Report { started_at: now.to_rfc3339_opts(SecondsFormat::Secs, true), ..Default::default() };
        let state_file = state_path(&self.config.project);
        let mut state = match State::load(&state_file) {
            Ok(s) => s,
            Err(e) => {
                report.errors.push(format!("No se pudo leer el estado de la isla: {e}"));
                return self.finish(report, started);
            }
        };
        let at = state.next_run(now).to_rfc3339_opts(SecondsFormat::Secs, true);
        report.started_at = at.clone();
        let cancel = Cancel::default();
        for (rc, pkg) in &self.recipes {
            let t = Instant::now();
            let mut r = RecipeReport { recipe: rc.id.clone(), ..Default::default() };
            let b = bindings(rc);
            let work = Work { prep: &self.prep, source: &self.source, project: &self.config.project, package: pkg, bindings: &b, files: &rc.files, cancel: &cancel };
            match prepare(&work, &mut r).await {
                Ok(()) => {
                    for c in &pkg.manifest().controls {
                        match evaluate(&self.prep, &self.config.project, c, &cancel).await {
                            Ok((rows, cut)) => {
                                findings::apply(&mut state, &rc.id, c, &rows, cut, &at);
                                r.controls += 1;
                                if cut {
                                    r.errors.push(format!("El control {} dio más de {MAX_FINDINGS} hallazgos: se usan los primeros y no se cierra ninguno", c.id));
                                }
                            }
                            Err(e) => r.errors.push(format!("Control {}: {e}", c.id)),
                        }
                    }
                }
                Err(f) => r.errors.push(f.message),
            }
            r.findings_open = state.open_count(&rc.id);
            r.seconds = t.elapsed().as_secs_f64();
            r.status = if r.errors.is_empty() { "ok" } else { "error" };
            report.recipes.push(r);
        }
        report.controls = report.recipes.iter().map(|r| r.controls).sum();
        if let Err(e) = state.save(&state_file) {
            report.errors.push(format!("No se pudo guardar el estado de la isla: {e}"));
            return self.finish(report, started);
        }
        if let Some(sender) = &self.sender {
            let errors = send_events(sender, &mut state, &self.config.project_name(), &mut report.events).await;
            report.errors.extend(errors);
        } else {
            report.events.pending = findings::pending(&state, &self.config.project_name()).len();
        }
        if let Err(e) = state.save(&state_file) {
            report.errors.push(format!("No se pudo guardar el estado de la isla: {e}"));
        }
        report.findings_open = state.open.len();
        self.finish(report, started)
    }

    fn finish(&self, mut report: Report, started: Instant) -> Report {
        report.seconds = started.elapsed().as_secs_f64();
        report.rows_read = report.recipes.iter().flat_map(|r| &r.sources).map(|s| s.rows).sum();
        report.bytes_read = report.recipes.iter().flat_map(|r| &r.sources).map(|s| s.bytes).sum();
        let failed = !report.errors.is_empty() || report.recipes.iter().any(|r| !r.errors.is_empty());
        report.status = if failed { "error" } else { "ok" };
        if let Err(e) = append_line(&log_path(&self.config.project), &report) {
            report.status = "error";
            report.errors.push(format!("No se pudo escribir el registro de ejecuciones: {e}"));
        }
        report
    }
}

/// One JSON line at the end of `path`.
pub(crate) fn append_line<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut line = serde_json::to_string(value).map_err(std::io::Error::other)?;
    line.push('\n');
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}
