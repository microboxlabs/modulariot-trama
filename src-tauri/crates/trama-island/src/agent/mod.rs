//! `agent`: the island managed by the platform. It enrolls once, keeps an OpAMP connection,
//! applies the plan the platform sends, runs its recipes on their schedules, sends findings
//! and run reports, and serves board queries when the plan has a board server.

mod applied;
mod board;
mod opamp_client;
mod scheduler;
mod status;

use crate::events::Sender;
use crate::findings::State;
use crate::identity::{self, EnrollError, Enrolled, Identity, Keys};
use crate::install::{Install, Local};
use crate::opamp::proto::{AgentConfigMap, ComponentHealth, RemoteConfigStatuses};
use crate::outbox::{self, Outbox};
use crate::plan::{self, Plan, Saved, Sealed};
use crate::run::{state_path, EngineDir};
use crate::runner::{stopped, shown, Backoff};
use crate::schedule::{agenda_path, Agenda};
use crate::source::Source;
use applied::Applied;
use jiff::Timestamp;
use status::{Board, Remote};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{watch, Notify};
use trama_prep::Prep;

/// How long a stop waits for run reports in flight.
const LAST_SEND: Duration = Duration::from_secs(10);

/// Reads an environment variable.
pub type Env = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

pub struct Options {
    pub data: PathBuf,
    pub install: Install,
    /// `TRAMA_PLATFORM_URL`.
    pub platform: Option<String>,
    /// `TRAMA_ISLAND_ENROLLMENT`.
    pub enrollment: Option<String>,
    /// Secrets of the install connections.
    pub env: Env,
    pub timing: Timing,
}

#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub heartbeat: Duration,
    /// The first wait before reconnecting; it doubles up to 60 s.
    pub first_wait: Duration,
    /// The wait after the platform refuses the island.
    pub refused_wait: Duration,
    /// How long a stop waits for the runs in progress.
    pub drain: Duration,
    /// How often unsent run reports are sent again.
    pub reports_every: Duration,
    /// How often an island polling over HTTP tries WebSocket again.
    pub websocket_again: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing { heartbeat: Duration::from_secs(30), first_wait: Duration::from_secs(1), refused_wait: Duration::from_secs(300), drain: Duration::from_secs(30), reports_every: Duration::from_secs(60), websocket_again: Duration::from_secs(600) }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ending {
    /// Ctrl-C or SIGTERM.
    Stopped,
    /// The platform's restart command.
    Restart,
}

/// An error that ends the agent: the exit code and the message.
#[derive(Debug, PartialEq)]
pub struct Fatal {
    pub code: u8,
    pub message: String,
}

fn fatal(code: u8) -> impl Fn(String) -> Fatal {
    move |message| Fatal { code, message }
}

/// A line of the agent's log, on stderr.
pub(crate) fn say(message: impl std::fmt::Display) {
    eprintln!("{} {message}", Timestamp::now().round(jiff::Unit::Second).unwrap_or_else(|_| Timestamp::now()));
}

pub(crate) struct Agent {
    data: PathBuf,
    island: Arc<Enrolled>,
    client: reqwest::Client,
    install: Install,
    local: Vec<Local>,
    prep: Prep,
    source: Arc<Source>,
    applied: watch::Sender<Arc<Applied>>,
    remote: Mutex<Remote>,
    agenda: Mutex<Agenda>,
    board: watch::Sender<Board>,
    /// Bumped on every change the platform should hear about.
    changed: watch::Sender<u64>,
    outbox: Outbox,
    flush: Notify,
    findings: tokio::sync::Mutex<State>,
    events: Sender,
    sequence: AtomicU64,
    started: u64,
    timing: Timing,
    engine: EngineDir,
}

fn unix_nanos() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
}

impl Agent {
    fn identity(&self) -> &Identity {
        &self.island.identity
    }

    fn notify(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    fn applied(&self) -> Arc<Applied> {
        self.applied.borrow().clone()
    }

    fn remote(&self) -> Remote {
        self.remote.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn set_remote(&self, remote: Remote) {
        *self.remote.lock().unwrap_or_else(PoisonError::into_inner) = remote;
        self.notify();
    }

    fn set_board(&self, board: Board) {
        if self.board.send_replace(board.clone()) != board {
            self.notify();
        }
    }

    fn next_sequence(&self) -> u64 {
        self.sequence.fetch_add(1, Ordering::Relaxed)
    }

    fn tables(&self) -> Vec<String> {
        let mut names: Vec<String> = self.prep.tables(&self.data).into_iter().map(|t| t.name).collect();
        names.sort();
        names.dedup();
        names
    }

    fn effective(&self) -> Vec<u8> {
        status::effective(&self.applied(), &self.tables(), &self.board.borrow())
    }

    fn health(&self) -> ComponentHealth {
        let agenda = self.agenda.lock().unwrap_or_else(PoisonError::into_inner).clone();
        status::health(&self.remote(), &self.applied(), &agenda, &self.board.borrow(), self.started)
    }

    /// Applies a remote config: parses both bodies, opens the envelopes, saves `plan.json` and
    /// puts the plan in force. An error leaves the plan in force as it was.
    fn apply(&self, config: Option<&AgentConfigMap>, hash: &[u8]) -> Result<Arc<Applied>, String> {
        let body = |name: &str| config.and_then(|c| c.config_map.get(name)).map(|o| o.body.as_slice()).ok_or_else(|| format!("La configuración no trae {name}"));
        let (plan_body, sealed_body) = (body(plan::PLAN)?, body(plan::CONNECTIONS)?);
        if plan::hash(plan_body, sealed_body) != hash {
            return Err("La huella de la configuración no coincide con su contenido".into());
        }
        let plan = Plan::parse(plan_body)?;
        let sealed = Sealed::parse(sealed_body)?;
        let applied = Arc::new(Applied::new(plan, hash.to_vec(), &sealed, self.island.keys().sealing(), &self.local)?);
        Saved::new(hash, plan_body, sealed_body)?.save(&plan::saved_path(&self.data)).map_err(|e| format!("No se pudo guardar el plan: {e}"))?;
        self.put(applied.clone());
        Ok(applied)
    }

    fn put(&self, applied: Arc<Applied>) {
        self.source.set(applied.connections.clone());
        self.applied.send_replace(applied);
        self.notify();
    }

    fn token(&self) -> String {
        self.island.token()
    }
}

/// The plan saved by the last applied remote config.
fn saved_plan(data: &std::path::Path, key: &crypto_box::SecretKey, local: &[Local]) -> Result<Option<Applied>, String> {
    let Some(saved) = Saved::load(&plan::saved_path(data))? else { return Ok(None) };
    let plan = Plan::parse(&serde_json::to_vec(&saved.plan).map_err(|e| e.to_string())?)?;
    let sealed: Sealed = serde_json::from_value(saved.connections.clone()).map_err(|e| e.to_string())?;
    Applied::new(plan, saved.hash_bytes(), &sealed, key, local).map(Some)
}

/// Moves the plan, agenda, findings and unsent reports of a previous enrollment to
/// `datos/isla/anterior-<time>/`, so a new identity does not take them over.
async fn set_aside(data: &std::path::Path) -> Result<(), String> {
    let mut aside: Option<PathBuf> = None;
    for file in [plan::saved_path(data), agenda_path(data), state_path(data), outbox::path(data)] {
        if !tokio::fs::try_exists(&file).await.unwrap_or(false) {
            continue;
        }
        let folder = aside.get_or_insert_with(|| identity::folder(data).join(format!("anterior-{}", Timestamp::now().strftime("%Y%m%dT%H%M%SZ"))));
        tokio::fs::create_dir_all(&folder).await.map_err(|e| format!("{}: {e}", folder.display()))?;
        let to = folder.join(file.file_name().unwrap_or_default());
        tokio::fs::rename(&file, &to).await.map_err(|e| format!("{}: {e}", file.display()))?;
    }
    if let Some(folder) = aside {
        say(format!("El plan y el estado de la inscripción anterior quedan en {}", folder.display()));
    }
    Ok(())
}

/// The identity and keys of an enrolled island, or a first enrollment. `None`: stopped while
/// waiting for the platform.
async fn enrolled(options: &Options, client: &reqwest::Client, stop: &mut watch::Receiver<bool>) -> Result<Option<Enrolled>, Fatal> {
    let data = &options.data;
    let folder = identity::keys_folder(data);
    if let Some(identity) = Identity::load(data).map_err(fatal(1))? {
        let keys = Keys::load(&folder).map_err(fatal(1))?.ok_or_else(|| Fatal { code: 1, message: format!("{}: faltan las claves de la isla; borra {} para inscribirla otra vez", folder.display(), identity::identity_path(data).display()) })?;
        return Ok(Some(Enrolled::new(identity, keys)));
    }
    let platform = options.platform.as_deref().ok_or_else(|| Fatal { code: 2, message: "Falta TRAMA_PLATFORM_URL: la dirección de la plataforma".into() })?;
    let platform = identity::platform_url(platform).map_err(fatal(2))?;
    let token = options.enrollment.as_deref().ok_or_else(|| Fatal { code: 2, message: "Falta TRAMA_ISLAND_ENROLLMENT: el token de alta que muestra Trama al crear la isla".into() })?;
    let keys = match Keys::load(&folder).map_err(fatal(1))? {
        Some(k) => k,
        None => {
            let k = Keys::generate().map_err(fatal(1))?;
            k.save(&folder).map_err(fatal(1))?;
            k
        }
    };
    let mut backoff = Backoff::new(options.timing.first_wait);
    loop {
        match identity::enroll(client, &platform, token, &keys).await {
            Ok(identity) => {
                set_aside(data).await.map_err(fatal(1))?;
                identity.save(data).map_err(fatal(1))?;
                say(format!("Isla «{}» inscrita en {}", identity.name, identity.organization.name));
                return Ok(Some(Enrolled::new(identity, keys)));
            }
            Err(EnrollError::Refused(why)) => return Err(Fatal { code: 2, message: why }),
            Err(EnrollError::Retry(why)) => {
                let wait = backoff.wait(Duration::ZERO);
                say(format!("{why}; reintento el alta en {}", shown(wait)));
                tokio::select! {
                    _ = stopped(stop) => return Ok(None),
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        }
    }
}

/// Sends the run reports after each run and every `reports_every` while some wait. After a stop
/// the reports being sent have `LAST_SEND`; those not sent stay in the outbox.
async fn reports(agent: Arc<Agent>, mut stop: watch::Receiver<bool>) {
    let mut failing: Option<String> = None;
    loop {
        let send = send_reports(&agent, &mut failing);
        tokio::pin!(send);
        tokio::select! {
            _ = &mut send => {}
            _ = stopped(&mut stop) => {
                let _ = tokio::time::timeout(LAST_SEND, send).await;
                return;
            }
        }
        tokio::select! {
            _ = stopped(&mut stop) => return,
            _ = agent.flush.notified() => {}
            _ = tokio::time::sleep(agent.timing.reports_every) => {}
        }
    }
}

async fn send_reports(agent: &Agent, failing: &mut Option<String>) {
    let token = || agent.token();
    match outbox::flush(&agent.outbox, &agent.client, &agent.identity().platform, &token, Timestamp::now()).await {
        Ok(n) if n > 0 && failing.take().is_some() => say("Los informes de ejecución llegan otra vez a la plataforma"),
        Ok(_) => {}
        Err(why) => {
            if failing.as_ref() != Some(&why) {
                say(format!("No se enviaron los informes de ejecución: {why}; quedan en {} y se reintenta", outbox::path(&agent.data).display()));
            }
            *failing = Some(why);
        }
    }
}

/// Runs until `stop` turns true or the platform sends the restart command.
pub async fn run(options: Options, stop: watch::Receiver<bool>) -> Result<Ending, Fatal> {
    let client = crate::http_client().map_err(fatal(1))?;
    let data = options.data.clone();
    let folder = identity::folder(&data);
    tokio::fs::create_dir_all(&folder).await.map_err(|e| Fatal { code: 1, message: format!("{}: {e}", folder.display()) })?;
    let mut waiting = stop.clone();
    let Some(island) = enrolled(&options, &client, &mut waiting).await? else { return Ok(Ending::Stopped) };
    let island = Arc::new(island);
    say(format!("Isla «{}» de {} · plataforma {}", island.identity.name, island.identity.organization.name, island.identity.platform));

    let duckdb = options.install.duckdb_path();
    let engine = match EngineDir::new(duckdb.as_deref()) {
        Ok(e) if duckdb.is_some() => e,
        Ok(e) => {
            say("No está el motor DuckDB (duckdb en PATH o en el archivo de instalación): las recetas fallarán hasta que esté");
            e
        }
        Err(why) => {
            say(format!("{why}: las recetas fallarán hasta que esté"));
            EngineDir::new(None).map_err(fatal(1))?
        }
    };
    let local = options.install.local(options.env.as_ref());
    for l in &local {
        if let Err(why) = &l.spec {
            say(format!("La conexión {} del archivo de instalación no se puede usar: {why}", l.name));
        }
    }
    let key = island.keys().sealing().clone();
    let (applied, remote) = match saved_plan(&data, &key, &local) {
        Ok(Some(a)) => {
            let remote = Remote { hash: a.hash.clone(), status: RemoteConfigStatuses::Applied, error: String::new() };
            say(format!("Plan {} guardado: {} recetas", a.plan.number, a.plan.recipes.len()));
            (a, remote)
        }
        Ok(None) => (Applied::new(Plan::default(), vec![], &Sealed::default(), &key, &local).map_err(fatal(1))?, Remote { hash: vec![], status: RemoteConfigStatuses::Unset, error: String::new() }),
        Err(why) => {
            say(format!("El plan guardado no se pudo leer ({why}); la isla espera el plan de la plataforma"));
            (Applied::new(Plan::default(), vec![], &Sealed::default(), &key, &local).map_err(fatal(1))?, Remote { hash: vec![], status: RemoteConfigStatuses::Unset, error: String::new() })
        }
    };
    let applied = Arc::new(applied);
    let source = Arc::new(Source::new(applied.connections.clone()));
    let prep = engine.prep(source.clone());
    let agenda = Agenda::load(&agenda_path(&data)).map_err(fatal(1))?;
    let findings = State::load(&state_path(&data)).map_err(fatal(1))?;
    let token_island = island.clone();
    let events = Sender::new(client.clone(), &island.identity.platform, &island.identity.organization.slug, Arc::new(move || token_island.token()), 5, "la plataforma no acepta la credencial de la isla");
    let agent = Arc::new(Agent {
        data: data.clone(),
        island,
        client,
        install: options.install,
        local,
        prep,
        source,
        applied: watch::channel(applied).0,
        remote: Mutex::new(remote),
        agenda: Mutex::new(agenda),
        board: watch::channel(Board::None).0,
        changed: watch::channel(0).0,
        outbox: Outbox::new(&data),
        flush: Notify::new(),
        findings: tokio::sync::Mutex::new(findings),
        events,
        sequence: AtomicU64::new(0),
        started: unix_nanos(),
        timing: options.timing,
        engine,
    });

    let (quit, quitting) = watch::channel(false);
    let mut outside = stop;
    let forward = quit.clone();
    tokio::spawn(async move {
        let _ = stopped(&mut outside).await;
        forward.send_replace(true);
    });
    let ending = Arc::new(Mutex::new(Ending::Stopped));
    let (disconnect, disconnecting) = watch::channel(false);
    let opamp = tokio::spawn(opamp_client::run(agent.clone(), disconnecting, quit.clone(), ending.clone()));
    let scheduler = tokio::spawn(scheduler::run(agent.clone(), quitting.clone()));
    let boards = tokio::spawn(board::run(agent.clone(), quitting.clone()));
    let sender = tokio::spawn(reports(agent.clone(), quitting.clone()));

    let mut quitting = quitting;
    let _ = stopped(&mut quitting).await;
    say(format!("La isla se detiene: espera las ejecuciones en curso hasta {}", shown(agent.timing.drain)));
    let _ = scheduler.await;
    let _ = boards.await;
    let _ = sender.await;
    let _ = tokio::time::timeout(LAST_SEND, send_reports(&agent, &mut None)).await;
    disconnect.send_replace(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), opamp).await;
    let ending = *ending.lock().unwrap_or_else(PoisonError::into_inner);
    say(match ending {
        Ending::Restart => "La isla terminó para reiniciarse",
        Ending::Stopped => "La isla terminó",
    });
    Ok(ending)
}
