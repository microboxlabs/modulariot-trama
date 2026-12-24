//! One island run: each recipe's preparation and controls, the events of new and closed
//! findings, the state file and one line of the run log.

use crate::config::{Config, RecipeConfig};
use crate::events::{Outcome, Sender};
use crate::findings::{self, State};
use crate::installed;
use crate::source::{Connections, Source};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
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

/// The engine capability folder `Prep` expects, pointing at the configured DuckDB.
struct EngineDir(PathBuf);

impl EngineDir {
    fn new(duckdb: &Path) -> Result<EngineDir, String> {
        static N: AtomicU32 = AtomicU32::new(0);
        if !duckdb.is_file() {
            return Err(format!("No está el motor DuckDB en {} (duckdb en la configuración)", duckdb.display()));
        }
        let spec = trama_prep::capability::spec("engine").map_err(|e| e.message)?;
        let dir = std::env::temp_dir().join(format!("trama-island-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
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
}

impl Drop for EngineDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Island {
    pub config: Config,
    pub(crate) recipes: Vec<(RecipeConfig, Package)>,
    pub(crate) prep: Prep,
    connections: Arc<Connections>,
    sender: Option<Sender>,
    _engine: EngineDir,
}

fn problems_text(ps: &[Problem]) -> String {
    ps.iter().map(|p| p.to_string()).collect::<Vec<_>>().join("; ")
}

fn bindings(rc: &RecipeConfig) -> Bindings {
    Bindings { connections: rc.connections.clone(), parameters: rc.parameters_json() }
}

/// The recipe's package, its bindings checked against the connections of the config.
fn package(rc: &RecipeConfig, config: &Config) -> Result<Package, String> {
    let p = match &rc.path {
        Some(dir) => {
            let p = Package::load(dir).map_err(|ps| problems_text(&ps))?;
            p.validate().map_err(|ps| problems_text(&ps))?;
            if p.id() != rc.id {
                return Err(format!("{}: esa carpeta tiene la receta {}, no {}", dir.display(), p.id(), rc.id));
            }
            p
        }
        None => trama_recipes::package(&rc.id).cloned().ok_or_else(|| format!("La receta {} no está en el catálogo de esta versión", rc.id))?,
    };
    p.prep_recipe(&bindings(rc)).map_err(|e| e.to_string())?;
    let systems = &p.manifest().systems;
    for (role, connection) in &rc.connections {
        let system = systems.iter().find(|s| &s.role == role).map(|s| s.kind.as_str()).unwrap_or_default();
        let kind = config.connections.get(connection).map(|c| c.kind.as_str()).unwrap_or_default();
        if query_kind(system) != query_kind(kind) {
            return Err(format!("recipes {}: el rol {role} es {system} y la conexión {connection} es {kind}", rc.id));
        }
    }
    for role in rc.files.keys() {
        if !systems.iter().any(|s| &s.role == role && s.kind == FILE) {
            return Err(format!("recipes {}: files.{role} no es un sistema FILE de la receta", rc.id));
        }
    }
    Ok(p)
}

impl Island {
    /// Secrets and the ModularIoT token come from `env`.
    pub fn new(config: Config, env: &dyn Fn(&str) -> Option<String>) -> Result<Island, String> {
        let duckdb = config.duckdb.clone().ok_or("Falta duckdb en la configuración: run y verify necesitan la ruta del CLI de DuckDB 2.0.1")?;
        let recipes = config.recipes.iter().map(|rc| package(rc, &config).map(|p| (rc.clone(), p))).collect::<Result<Vec<_>, _>>()?;
        let connections = Arc::new(Connections::open(&config, env)?);
        let sender = match &config.modulariot {
            Some(m) => {
                let token = env(&m.token_env).filter(|t| !t.is_empty()).ok_or_else(|| format!("Falta la variable de entorno {} con el token de ModularIoT", m.token_env))?;
                Some(Sender::new(m, token))
            }
            None => None,
        };
        std::fs::create_dir_all(&config.project).map_err(|e| format!("{}: {e}", config.project.display()))?;
        let engine = EngineDir::new(&duckdb)?;
        let caps = Arc::new(Capabilities::new(engine.0.clone()));
        let approvals = Arc::new(Approvals::new(engine.0.join("aprobaciones.json")));
        let prep = Prep::new(caps, Arc::new(Source(connections.clone())), approvals);
        Ok(Island { config, recipes, prep, connections, sender, _engine: engine })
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
        for (rc, pkg) in &self.recipes {
            let t = Instant::now();
            let mut r = RecipeReport { recipe: rc.id.clone(), ..Default::default() };
            match self.prepare(rc, pkg, &mut r).await {
                Ok(()) => {
                    for c in &pkg.manifest().controls {
                        match self.evaluate(c).await {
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
                Err(e) => r.errors.push(e),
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
        self.send(&mut state, &mut report).await;
        if let Err(e) = state.save(&state_file) {
            report.errors.push(format!("No se pudo guardar el estado de la isla: {e}"));
        }
        report.findings_open = state.open.len();
        self.finish(report, started)
    }

    async fn prepare(&self, rc: &RecipeConfig, pkg: &Package, r: &mut RecipeReport) -> Result<(), String> {
        let project = &self.config.project;
        let mut recipe = pkg.prep_recipe(&bindings(rc)).map_err(|e| e.to_string())?;
        if let Some((board, names)) = installed::ids(project, &rc.id) {
            installed::apply(&mut recipe, board, &names);
        }
        r.board = recipe.board.clone();
        let on_state: OnState = Arc::new(|_| {});
        let m = pkg.manifest();
        for s in &m.sources {
            let (Some(file), Some(node)) = (rc.files.get(&s.system), recipe.nodes.iter().find(|n| n.name == s.name)) else { continue };
            self.prep.load_file(project, &recipe, &node.id, file, on_state.clone()).await.map_err(|e| format!("Fuente {}: {}", s.name, e.message))?;
        }
        let reload = recipe.nodes.iter().filter(|n| matches!(&n.spec, Spec::Source(s) if matches!(s.origin, Origin::Query { .. }))).map(|n| n.id.clone()).collect();
        let options = RunOptions { nodes: None, reload: Some(reload), sample: Some(false) };
        let handle = self.prep.run(project, recipe.clone(), options, on_state).map_err(|e| e.message)?;
        let state = handle.wait().await.map_err(|e| e.message)?;
        let reads = self.connections.take_reads();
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
        let mut problems = vec![];
        for n in &recipe.nodes {
            let status = state.nodes.get(&n.id).map(|s| (s.status, s.error.as_ref().map(|e| e.message.clone())));
            match status {
                Some((NodeStatus::Done, _)) => {}
                Some((NodeStatus::Error, message)) => problems.push(format!("{}: {}", n.name, message.unwrap_or_default())),
                Some((NodeStatus::WaitingFile, _)) => {
                    let role = m.sources.iter().find(|s| s.name == n.name).map(|s| s.system.as_str()).unwrap_or_default();
                    problems.push(format!("La fuente {} espera su archivo: agrega files.{role} a la receta en la configuración", n.name));
                }
                _ => problems.push(format!("{} no se ejecutó", n.name)),
            }
        }
        for t in self.prep.tables(project).into_iter().filter(|t| t.board == recipe.board) {
            r.tables.push(TableReport { table: t.name, rows: t.rows, bytes: t.bytes });
        }
        let done = state.run.as_ref().is_some_and(|i| i.status == RunStatus::Done);
        if done && problems.is_empty() {
            Ok(())
        } else if problems.is_empty() {
            Err("La preparación no terminó".into())
        } else {
            Err(format!("La preparación falló: {}", problems.join("; ")))
        }
    }

    async fn evaluate(&self, c: &Control) -> Result<(Vec<Map<String, Value>>, bool), String> {
        let reading = self.prep.project_query(&self.config.project, &c.sql, MAX_FINDINGS, CONTROL_TIMEOUT, &Cancel::default()).await.map_err(|e| e.message)?;
        if let Some(k) = c.key.iter().find(|k| !reading.rows.columns.iter().any(|col| &col.name == *k)) {
            return Err(format!("la columna clave {k} no está en su resultado"));
        }
        let mut rows = reading.rows.rows;
        let cut = rows.len() as u64 > MAX_FINDINGS;
        rows.truncate(MAX_FINDINGS as usize);
        Ok((rows, cut))
    }

    async fn send(&self, state: &mut State, report: &mut Report) {
        let project = self.config.project_name();
        let mut sent = HashSet::new();
        if let Some(sender) = &self.sender {
            for e in findings::pending(state, &project) {
                match sender.send(&e).await {
                    Outcome::Sent => {
                        sent.insert(e.event_key);
                        report.events.sent += 1;
                    }
                    Outcome::Refused(m) => {
                        report.events.failed += 1;
                        report.errors.push(m);
                    }
                    Outcome::Unauthorized(m) | Outcome::Failed(m) => {
                        report.events.failed += 1;
                        report.errors.push(m);
                        break;
                    }
                }
            }
        }
        findings::settle(state, &sent);
        report.events.pending = findings::pending(state, &project).len();
    }

    fn finish(&self, mut report: Report, started: Instant) -> Report {
        report.seconds = started.elapsed().as_secs_f64();
        report.rows_read = report.recipes.iter().flat_map(|r| &r.sources).map(|s| s.rows).sum();
        report.bytes_read = report.recipes.iter().flat_map(|r| &r.sources).map(|s| s.bytes).sum();
        let failed = !report.errors.is_empty() || report.recipes.iter().any(|r| !r.errors.is_empty());
        report.status = if failed { "error" } else { "ok" };
        if let Err(e) = append_log(&log_path(&self.config.project), &report) {
            report.status = "error";
            report.errors.push(format!("No se pudo escribir el registro de ejecuciones: {e}"));
        }
        report
    }
}

fn append_log(path: &Path, report: &Report) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut line = serde_json::to_string(report).map_err(std::io::Error::other)?;
    line.push('\n');
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}
