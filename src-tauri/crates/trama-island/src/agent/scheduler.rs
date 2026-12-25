//! The runs of the plan: run requests and due recipes, at most `concurrentRuns` at once and never
//! two of the same recipe. Each run ends in a report for the platform and a line in
//! `ejecuciones.jsonl`.

use super::applied::Applied;
use super::{say, Agent};
use crate::findings;
use crate::outbox::{RunError, RunReport, RunSource, RunTable};
use crate::runner::stopped;
use crate::run::{check_bindings, evaluate, find_package, log_path, prepare, send_events, state_path, EventCount, Failure, RecipeReport, Work, MAX_FINDINGS};
use crate::schedule::{agenda_path, Pick};
use crate::source::Source;
use chrono::{SecondsFormat, Utc};
use jiff::Timestamp;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio::task::JoinSet;
use trama_prep::Cancel;
use trama_recipes::Bindings;

/// The longest wait between two looks at the schedules.
const LOOK: Duration = Duration::from_secs(60);
/// How long a run stopped at its time limit has to end.
const GRACE: Duration = Duration::from_secs(30);

fn iso(t: chrono::DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) async fn run(agent: Arc<Agent>, mut stop: watch::Receiver<bool>) {
    let mut plans = agent.applied.subscribe();
    let mut tasks: JoinSet<String> = JoinSet::new();
    let mut running: HashMap<String, Cancel> = HashMap::new();
    loop {
        let applied = plans.borrow_and_update().clone();
        let now = Timestamp::now();
        let (picks, next) = {
            let mut agenda = agent.agenda.lock().unwrap_or_else(PoisonError::into_inner);
            let mut changed = agenda.start_schedules(&applied.plan, now);
            let before = agenda.requests.len();
            agenda.prune(&applied.plan, now);
            changed |= agenda.requests.len() != before;
            let busy: HashSet<String> = running.keys().cloned().collect();
            let free = applied.plan.limits.concurrent_runs.saturating_sub(running.len());
            let picks = agenda.pick(&applied.plan, &busy, free, now);
            for p in &picks {
                agenda.started(p, now);
            }
            if changed || !picks.is_empty() {
                if let Err(e) = agenda.save(&agenda_path(&agent.data)) {
                    say(format!("No se pudo guardar la agenda: {e}"));
                }
            }
            (picks, agenda.next(&applied.plan, &busy, now))
        };
        for pick in picks {
            let cancel = Cancel::default();
            running.insert(pick.recipe.clone(), cancel.clone());
            tasks.spawn(one(agent.clone(), applied.clone(), pick, cancel));
        }
        let wait = next.map_or(LOOK, |t| Duration::try_from(t.duration_since(now)).unwrap_or(Duration::ZERO).min(LOOK));
        tokio::select! {
            _ = stopped(&mut stop) => break,
            changed = plans.changed() => if changed.is_err() { break },
            Some(done) = tasks.join_next(), if !tasks.is_empty() => {
                if let Ok(recipe) = done {
                    running.remove(&recipe);
                }
            }
            _ = tokio::time::sleep(wait + Duration::from_millis(5)) => {}
        }
    }
    if tasks.is_empty() {
        return;
    }
    if tokio::time::timeout(agent.timing.drain, drain(&mut tasks)).await.is_err() {
        say(format!("Se detienen {} ejecuciones en curso", tasks.len()));
        for cancel in running.values() {
            cancel.cancel();
        }
        let _ = tokio::time::timeout(GRACE, drain(&mut tasks)).await;
    }
}

async fn drain(tasks: &mut JoinSet<String>) {
    while tasks.join_next().await.is_some() {}
}

/// One line of `ejecuciones.jsonl`: the report with every error message.
#[derive(Serialize)]
struct Line<'a> {
    #[serde(flatten)]
    report: &'a RunReport,
    errors: &'a [String],
}

/// One run; returns its recipe once the run is recorded.
async fn one(agent: Arc<Agent>, applied: Arc<Applied>, pick: Pick, cancel: Cancel) -> String {
    let id = uuid::Uuid::now_v7().to_string();
    let started_at = Utc::now();
    let started = Instant::now();
    let mut r = RecipeReport { recipe: pick.recipe.clone(), ..Default::default() };
    let limit = Duration::from_secs(applied.plan.limits.run_seconds);
    let (result, timed_out) = {
        let work = execute(&agent, &applied, &pick, &cancel, &mut r);
        tokio::pin!(work);
        tokio::select! {
            result = &mut work => (result, false),
            _ = tokio::time::sleep(limit) => {
                cancel.cancel();
                (tokio::time::timeout(GRACE, &mut work).await.unwrap_or_else(|_| Err(Failure::new("timeout", "step", "La ejecución no se detuvo a tiempo"))), true)
            }
        }
    };
    let result = match result {
        Ok(()) if timed_out => Err(Failure::new("timeout", "findings", format!("La ejecución pasó de {} s y terminó después del límite", limit.as_secs()))),
        Err(f) if timed_out => Err(Failure { code: "timeout", message: format!("La ejecución pasó de {} s y se detuvo. {}", limit.as_secs(), f.message), ..f }),
        Err(f) if cancel.is_cancelled() => Err(Failure::new("internal", f.stage, format!("La isla se detuvo durante la ejecución. {}", f.message))),
        other => other,
    };
    if let Err(f) = &result {
        if !r.errors.contains(&f.message) {
            r.errors.insert(0, f.message.clone());
        }
    }
    let finished_at = Utc::now();
    let report = RunReport {
        id: id.clone(),
        recipe: pick.recipe.clone(),
        request_id: pick.request.clone(),
        scheduled_at: pick.slot.map(|s| s.to_string()),
        started_at: iso(started_at),
        finished_at: iso(finished_at),
        status: if result.is_ok() { "ok" } else { "error" }.into(),
        seconds: started.elapsed().as_secs_f64(),
        rows_read: r.sources.iter().map(|s| s.rows).sum(),
        bytes_read: r.sources.iter().map(|s| s.bytes).sum(),
        sources: r.sources.iter().map(|s| RunSource { source: s.source.clone(), connection: s.connection.clone(), rows: s.rows, bytes: s.bytes }).collect(),
        tables: r.tables.iter().map(|t| RunTable { table: t.table.clone(), rows: t.rows, bytes: t.bytes }).collect(),
        findings_open: r.findings_open,
        error: result.as_ref().err().map(|f| RunError { code: f.code.into(), stage: f.stage.into(), message: Some(f.message.clone()) }),
    };
    if let Err(e) = crate::run::append_line(&log_path(&agent.data), &Line { report: &report, errors: &r.errors }) {
        say(format!("No se pudo escribir el registro de ejecuciones: {e}"));
    }
    let mut sent = report.clone();
    if !agent.install.send_error_text {
        if let Some(e) = &mut sent.error {
            e.message = None;
        }
    }
    if let Err(e) = agent.outbox.push(&sent) {
        say(format!("No se pudo guardar el informe de ejecución: {e}"));
    }
    agent.flush.notify_one();
    match &result {
        Ok(()) => say(format!("{} ok · {:.1} s · {} filas leídas · {} tablas · {} hallazgos abiertos", pick.recipe, report.seconds, report.rows_read, report.tables.len(), report.findings_open)),
        Err(f) => say(format!("{} falló ({}, {}): {}", pick.recipe, f.code, f.stage, f.message)),
    }
    {
        let mut agenda = agent.agenda.lock().unwrap_or_else(PoisonError::into_inner);
        agenda.recipes.entry(pick.recipe.clone()).or_default().last_result = Some(result.as_ref().map_or_else(|f| f.code.to_string(), |()| "ok".into()));
        if let Err(e) = agenda.save(&agenda_path(&agent.data)) {
            say(format!("No se pudo guardar la agenda: {e}"));
        }
    }
    agent.notify();
    pick.recipe
}

async fn execute(agent: &Agent, applied: &Applied, pick: &Pick, cancel: &Cancel, r: &mut RecipeReport) -> Result<(), Failure> {
    let entry = applied.plan.entry(&pick.recipe).ok_or_else(|| Failure::new("recipe_not_found", "plan", format!("La receta {} no está en el plan", pick.recipe)))?;
    applied.check(&entry.connections)?;
    let package = find_package(&entry.recipe, agent.install.recipes_dir.as_deref())?;
    let bindings = Bindings { connections: entry.connections.clone(), parameters: entry.parameters.clone() };
    check_bindings(&package, &bindings, &entry.files, &|name| applied.connections.type_name(name))?;
    let source = Arc::new(Source::new(applied.connections.clone()));
    let prep = agent.engine.prep(source.clone());
    let work = Work { prep: &prep, source: &source, project: &agent.data, package: &package, bindings: &bindings, files: &entry.files, cancel };
    prepare(&work, r).await?;
    let mut evaluated = Vec::new();
    let mut first: Option<Failure> = None;
    for c in &package.manifest().controls {
        match evaluate(&prep, &agent.data, c, cancel).await {
            Ok((rows, cut)) => {
                if cut {
                    let f = Failure::new("control_failed", "control", format!("El control {} dio más de {MAX_FINDINGS} hallazgos: se usan los primeros y no se cierra ninguno", c.id));
                    r.errors.push(f.message.clone());
                    first.get_or_insert(f);
                }
                r.controls += 1;
                evaluated.push((c, rows, cut));
            }
            Err(e) => {
                let f = Failure::new(if cancel.is_cancelled() { "timeout" } else { "control_failed" }, "control", format!("Control {}: {e}", c.id));
                r.errors.push(f.message.clone());
                first.get_or_insert(f);
            }
        }
    }
    let mut state = agent.findings.lock().await;
    let at = state.next_run(Utc::now()).to_rfc3339_opts(SecondsFormat::Secs, true);
    for (c, rows, cut) in &evaluated {
        findings::apply(&mut state, &entry.recipe, c, rows, *cut, &at);
    }
    r.findings_open = state.open_count(&entry.recipe);
    let path = state_path(&agent.data);
    state.save(&path).map_err(|e| Failure::new("internal", "findings", format!("No se pudo guardar el estado de la isla: {e}")))?;
    let errors = send_events(&agent.events, &mut state, &agent.identity().name, &mut EventCount::default()).await;
    state.save(&path).map_err(|e| Failure::new("internal", "findings", format!("No se pudo guardar el estado de la isla: {e}")))?;
    drop(state);
    r.errors.extend(errors.iter().cloned());
    match first {
        Some(f) => Err(f),
        None if !errors.is_empty() => Err(Failure::new("internal", "findings", errors.join("; "))),
        None => Ok(()),
    }
}
