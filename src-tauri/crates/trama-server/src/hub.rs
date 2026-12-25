//! One poller per shared board version, run while it has viewers and for a
//! grace period after the last one leaves. Viewers receive its updates
//! through a broadcast channel.

use crate::db::Db;
use crate::runners::Runners;
use dashboard_core::{Actor, RunLimits, Store, DEFAULT_CONCURRENCY};
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::sync::broadcast;
use trama_board::document::BoardQuery;
use trama_board::live::cache::Cache;
use trama_board::live::poller::Poller;
use trama_board::live::{reading_of, BoardRef, Query, Reading, RunFuture, Sink, Source, Transport, Update, WatchRequest, Watched, MIN_INTERVAL_S};

pub const ACTOR: &str = "Compartir";
const CHANNEL: usize = 256;

#[derive(Clone, Debug)]
pub enum Event {
    Update(Box<Update>),
    Version(i64),
    /// The version's queries run elsewhere now: each viewer receives every state again.
    Resync,
    /// Access changed: each viewer checks it still has access.
    Recheck,
    Revoked(&'static str),
}

/// What a version runs: the owner's scope, the connections the server runs, and the queries of the poller by id.
/// The poller sends queries on other connections to a runner of the owner.
#[derive(Clone)]
pub struct LivePlan {
    pub version: i64,
    pub scope: String,
    pub title: String,
    pub connections: BTreeSet<String>,
    pub queries: Vec<(String, BoardQuery)>,
}

struct ShareSource {
    store: Arc<Store>,
    runners: Arc<Runners>,
    scope: String,
    connections: BTreeSet<String>,
}

impl Source for ShareSource {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture {
        if !self.connections.contains(&query.connection_id) {
            return self.runners.run(&self.scope, board, query, limits);
        }
        let (store, scope, query, title) = (self.store.clone(), self.scope.clone(), query.clone(), board.title.clone());
        Box::pin(async move {
            let actor = Actor::agent(ACTOR, Some(title).filter(|t| !t.is_empty()));
            let (body, values) = query.body();
            Ok(reading_of(store.run_query(&scope, &query.connection_id, &body, &values, limits, &actor).await?))
        })
    }

    fn concurrency(&self, connection_id: &str) -> usize {
        if self.connections.contains(connection_id) {
            self.store.concurrency(&self.scope, connection_id)
        } else {
            DEFAULT_CONCURRENCY
        }
    }

    fn min_interval(&self, connection_id: &str) -> u64 {
        if self.connections.contains(connection_id) {
            self.store.min_refresh_seconds(&self.scope, connection_id)
        } else {
            self.runners.min_interval(&self.scope, connection_id)
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

struct RoomSink {
    tx: broadcast::Sender<Event>,
    open: Arc<Mutex<bool>>,
    db: Arc<Db>,
    share: String,
    /// Keys of the queries a runner runs. Their readings are also stored, as the desktop's rows are.
    runner: BTreeSet<String>,
    /// The reading time last stored per key.
    stored: Mutex<HashMap<String, String>>,
}

impl RoomSink {
    /// Stores the rows of a runner query, or only their new time when the rows did not change.
    fn keep(&self, u: &Update) {
        let Some(at) = u.reading.as_ref().map(|r| &r.at).or(u.reading_at.as_ref()) else { return };
        let mut stored = lock(&self.stored);
        if stored.get(&u.key) == Some(at) {
            return;
        }
        let written = match &u.reading {
            Some(r) => serde_json::to_string(r).map_err(|e| e.to_string()).and_then(|text| self.db.put_readings(&self.share, &[(&u.key, &text)]).map_err(|e| e.to_string())),
            None => self.db.touch_reading(&self.share, &u.key, at).map_err(|e| e.to_string()),
        };
        match written {
            Ok(()) => {
                stored.insert(u.key.clone(), at.clone());
            }
            Err(e) => tracing::warn!(share = %self.share, key = %u.key, error = %e, "could not store the rows of a runner query"),
        }
    }
}

impl Sink for RoomSink {
    fn send(&self, update: &Update) {
        let open = lock(&self.open);
        if !*open {
            return;
        }
        if self.runner.contains(&update.key) {
            self.keep(update);
        }
        let _ = self.tx.send(Event::Update(Box::new(update.clone())));
    }
}

/// A room's poller and its sink's switch, turned off when the poller stops: a run that ends later sends nothing.
struct Running {
    poller: Poller,
    open: Arc<Mutex<bool>>,
}

struct Room {
    plan: LivePlan,
    poller: Option<Running>,
    tx: broadcast::Sender<Event>,
    viewers: usize,
    /// Changes on every join, so a grace timer knows whether someone came back.
    epoch: u64,
}

pub struct Hub {
    rooms: Mutex<HashMap<String, Room>>,
    store: Arc<Store>,
    db: Arc<Db>,
    runners: Arc<Runners>,
    grace: Duration,
    runtime: tokio::runtime::Handle,
}

/// A subscribed viewer. Dropping it leaves the room.
pub struct Viewer {
    pub rx: broadcast::Receiver<Event>,
    pub snapshot: Vec<Update>,
    pub version: i64,
    pub keys: Vec<String>,
    hub: Arc<Hub>,
    share: String,
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.hub.leave(&self.share);
    }
}

fn board_ref(share: &str, plan: &LivePlan) -> BoardRef {
    BoardRef { id: share.into(), title: plan.title.clone() }
}

fn stop(share: &str, room: &mut Room) {
    if let Some(r) = room.poller.take() {
        *lock(&r.open) = false;
        let _ = r.poller.watch(WatchRequest { board: board_ref(share, &room.plan), page_visible: false, queries: vec![] });
    }
}

impl Hub {
    pub fn new(store: Arc<Store>, db: Arc<Db>, runners: Arc<Runners>, grace: Duration, runtime: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self { rooms: Mutex::default(), store, db, runners, grace, runtime })
    }

    fn rooms(&self) -> MutexGuard<'_, HashMap<String, Room>> {
        lock(&self.rooms)
    }

    fn start(&self, share: &str, plan: &LivePlan, tx: &broadcast::Sender<Event>) -> Running {
        let source = Arc::new(ShareSource { store: self.store.clone(), runners: self.runners.clone(), scope: plan.scope.clone(), connections: plan.connections.clone() });
        let open = Arc::new(Mutex::new(true));
        let runner = plan.queries.iter().filter(|(_, q)| !plan.connections.contains(&q.query.connection_id)).map(|(k, _)| k.clone()).collect();
        let sink = RoomSink { tx: tx.clone(), open: open.clone(), db: self.db.clone(), share: share.into(), runner, stored: Mutex::default() };
        let poller = Poller::new(self.runtime.clone(), source, Arc::new(sink), Cache::disabled(), MIN_INTERVAL_S);
        let queries = plan
            .queries
            .iter()
            .map(|(id, q)| Watched { key: id.clone(), query: q.query.clone(), every_seconds: q.every_seconds, timeout_seconds: Some(q.timeout_seconds), visible: true, paused: q.paused })
            .collect();
        if let Err(e) = poller.watch(WatchRequest { board: board_ref(share, plan), page_visible: true, queries }) {
            tracing::error!(share, error = %e, "could not start the queries of a share");
        }
        Running { poller, open }
    }

    fn snapshot(room: &Room) -> Vec<Update> {
        let Some(r) = &room.poller else { return vec![] };
        room.plan.queries.iter().filter_map(|(id, _)| r.poller.read(id)).collect()
    }

    /// Joins the room of `share`, starting its poller for `plan` when it is not running that version.
    pub fn join(self: &Arc<Self>, share: &str, plan: LivePlan) -> Viewer {
        let mut rooms = self.rooms();
        let room = rooms.entry(share.to_string()).or_insert_with(|| Room { plan: plan.clone(), poller: None, tx: broadcast::channel(CHANNEL).0, viewers: 0, epoch: 0 });
        if room.plan.version != plan.version {
            stop(share, room);
            room.plan = plan;
        }
        if room.poller.is_none() {
            room.poller = Some(self.start(share, &room.plan, &room.tx));
        }
        room.viewers += 1;
        room.epoch += 1;
        Viewer {
            rx: room.tx.subscribe(),
            snapshot: Self::snapshot(room),
            version: room.plan.version,
            keys: room.plan.queries.iter().map(|(k, _)| k.clone()).collect(),
            hub: self.clone(),
            share: share.into(),
        }
    }

    /// The current state of every query of the room, for a viewer that fell behind.
    pub fn resync(&self, share: &str) -> Vec<Update> {
        self.rooms().get(share).map(Self::snapshot).unwrap_or_default()
    }

    fn leave(self: &Arc<Self>, share: &str) {
        let mut rooms = self.rooms();
        let Some(room) = rooms.get_mut(share) else { return };
        room.viewers = room.viewers.saturating_sub(1);
        if room.viewers > 0 {
            return;
        }
        let (hub, share, epoch) = (self.clone(), share.to_string(), room.epoch);
        self.runtime.spawn(async move {
            tokio::time::sleep(hub.grace).await;
            let mut rooms = hub.rooms();
            if rooms.get(&share).is_some_and(|r| r.viewers == 0 && r.epoch == epoch) {
                if let Some(mut room) = rooms.remove(&share) {
                    stop(&share, &mut room);
                }
            }
        });
    }

    fn restart(&self, share: &str, room: &mut Room, plan: LivePlan, event: Event) {
        stop(share, room);
        room.plan = plan;
        if room.viewers > 0 {
            room.poller = Some(self.start(share, &room.plan, &room.tx));
        }
        let _ = room.tx.send(event);
    }

    /// A new version: viewers switch to it at once.
    pub fn publish(&self, share: &str, plan: LivePlan) {
        let mut rooms = self.rooms();
        let Some(room) = rooms.get_mut(share) else { return };
        let event = Event::Version(plan.version);
        self.restart(share, room, plan, event);
    }

    /// The plan of the current version after runners changed: the poller restarts and viewers receive every state again.
    pub fn replan(&self, share: &str, plan: LivePlan) {
        let mut rooms = self.rooms();
        let Some(room) = rooms.get_mut(share) else { return };
        let event = if room.plan.version == plan.version { Event::Resync } else { Event::Version(plan.version) };
        self.restart(share, room, plan, event);
    }

    /// Shares of `scope` with a room.
    pub fn rooms_of(&self, scope: &str) -> Vec<String> {
        self.rooms().iter().filter(|(_, r)| r.plan.scope == scope).map(|(id, _)| id.clone()).collect()
    }

    /// States from outside the poller: rows the owner's desktop sent.
    pub fn send(&self, share: &str, updates: Vec<Update>) {
        if let Some(room) = self.rooms().get(share) {
            for u in updates {
                let _ = room.tx.send(Event::Update(Box::new(u)));
            }
        }
    }

    pub fn recheck(&self, share: &str) {
        if let Some(room) = self.rooms().get(share) {
            let _ = room.tx.send(Event::Recheck);
        }
    }

    pub fn revoke(&self, share: &str, reason: &'static str) {
        if let Some(mut room) = self.rooms().remove(share) {
            stop(share, &mut room);
            let _ = room.tx.send(Event::Revoked(reason));
        }
    }

    /// The latest reading of query `key` while viewers watch `version` of `share`.
    pub fn latest(&self, share: &str, version: i64, key: &str) -> Option<Reading> {
        let rooms = self.rooms();
        let room = rooms.get(share).filter(|r| r.plan.version == version)?;
        room.poller.as_ref()?.poller.read(key)?.reading
    }

    /// A one-off run on the room's poller, so it shares its pools and limits; None without viewers of `version`.
    pub fn lookup(&self, share: &str, version: i64, query: Query, timeout_seconds: u64) -> Option<RunFuture> {
        let rooms = self.rooms();
        let room = rooms.get(share).filter(|r| r.plan.version == version)?;
        Some(room.poller.as_ref()?.poller.lookup(query, board_ref(share, &room.plan), Some(timeout_seconds)))
    }

    /// Shares whose queries are running now.
    pub fn pollers(&self) -> usize {
        self.rooms().values().filter(|r| r.poller.is_some()).count()
    }

    pub fn viewers(&self) -> usize {
        self.rooms().values().map(|r| r.viewers).sum()
    }

    pub fn stop_all(&self) {
        let mut rooms = self.rooms();
        for (share, room) in rooms.iter_mut() {
            stop(share, room);
            let _ = room.tx.send(Event::Revoked("shutdown"));
        }
        rooms.clear();
    }
}
