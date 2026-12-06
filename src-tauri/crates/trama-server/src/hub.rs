//! One poller per shared board version, run while it has viewers and for a
//! grace period after the last one leaves. Viewers receive its updates
//! through a broadcast channel.

use dashboard_core::{Actor, RunLimits, Store};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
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
    /// Access changed: each viewer checks it still has access.
    Recheck,
    Revoked(&'static str),
}

/// What a version runs: the owner's scope in the store and the queries by id.
#[derive(Clone)]
pub struct LivePlan {
    pub version: i64,
    pub scope: String,
    pub title: String,
    pub queries: Vec<(String, BoardQuery)>,
}

struct ShareSource {
    store: Arc<Store>,
    scope: String,
}

impl Source for ShareSource {
    fn run(&self, query: &Query, board: &BoardRef, limits: RunLimits) -> RunFuture {
        let (store, scope, query, title) = (self.store.clone(), self.scope.clone(), query.clone(), board.title.clone());
        Box::pin(async move {
            let actor = Actor::agent(ACTOR, Some(title).filter(|t| !t.is_empty()));
            let (body, values) = query.body();
            Ok(reading_of(store.run_query(&scope, &query.connection_id, &body, &values, limits, &actor).await?))
        })
    }

    fn concurrency(&self, connection_id: &str) -> usize {
        self.store.concurrency(&self.scope, connection_id)
    }

    fn min_interval(&self, connection_id: &str) -> u64 {
        self.store.min_refresh_seconds(&self.scope, connection_id)
    }
}

struct RoomSink(broadcast::Sender<Event>);

impl Sink for RoomSink {
    fn send(&self, update: &Update) {
        let _ = self.0.send(Event::Update(Box::new(update.clone())));
    }
}

struct Room {
    plan: LivePlan,
    poller: Option<Poller>,
    tx: broadcast::Sender<Event>,
    viewers: usize,
    /// Changes on every join, so a grace timer knows whether someone came back.
    epoch: u64,
}

pub struct Hub {
    rooms: Mutex<HashMap<String, Room>>,
    store: Arc<Store>,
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
    if let Some(p) = room.poller.take() {
        let _ = p.watch(WatchRequest { board: board_ref(share, &room.plan), page_visible: false, queries: vec![] });
    }
}

impl Hub {
    pub fn new(store: Arc<Store>, grace: Duration, runtime: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self { rooms: Mutex::default(), store, grace, runtime })
    }

    fn rooms(&self) -> std::sync::MutexGuard<'_, HashMap<String, Room>> {
        self.rooms.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn start(&self, share: &str, plan: &LivePlan, tx: &broadcast::Sender<Event>) -> Poller {
        let source = Arc::new(ShareSource { store: self.store.clone(), scope: plan.scope.clone() });
        let poller = Poller::new(self.runtime.clone(), source, Arc::new(RoomSink(tx.clone())), Cache::disabled(), MIN_INTERVAL_S);
        let queries = plan
            .queries
            .iter()
            .map(|(id, q)| Watched { key: id.clone(), query: q.query.clone(), every_seconds: q.every_seconds, timeout_seconds: Some(q.timeout_seconds), visible: true, paused: q.paused })
            .collect();
        if let Err(e) = poller.watch(WatchRequest { board: board_ref(share, plan), page_visible: true, queries }) {
            tracing::error!(share, error = %e, "could not start the queries of a share");
        }
        poller
    }

    fn snapshot(room: &Room) -> Vec<Update> {
        let Some(p) = &room.poller else { return vec![] };
        room.plan.queries.iter().filter_map(|(id, _)| p.read(id)).collect()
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

    /// A new version: viewers switch to it at once.
    pub fn publish(&self, share: &str, plan: LivePlan) {
        let mut rooms = self.rooms();
        let Some(room) = rooms.get_mut(share) else { return };
        stop(share, room);
        let version = plan.version;
        room.plan = plan;
        if room.viewers > 0 {
            room.poller = Some(self.start(share, &room.plan, &room.tx));
        }
        let _ = room.tx.send(Event::Version(version));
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
        room.poller.as_ref()?.read(key)?.reading
    }

    /// A one-off run on the room's poller, so it shares its pools and limits; None without viewers of `version`.
    pub fn lookup(&self, share: &str, version: i64, query: Query, timeout_seconds: u64) -> Option<RunFuture> {
        let rooms = self.rooms();
        let room = rooms.get(share).filter(|r| r.plan.version == version)?;
        Some(room.poller.as_ref()?.lookup(query, board_ref(share, &room.plan), Some(timeout_seconds)))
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
