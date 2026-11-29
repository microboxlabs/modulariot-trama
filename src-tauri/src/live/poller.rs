//! Runs each watched query on its own task: at its interval while a node
//! showing it is visible and the window is shown, sooner on demand, later
//! after failures.

use super::cache::Cache;
use super::{classify, iso, BoardRef, Failure, Origin, Query, Reading, Sink, Source, Status, Transport, Update, WatchRequest, MAX_INTERVAL_S};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{watch, Notify};

const MAX_BACKOFF_S: u64 = 300;
const REWRITE_AFTER: Duration = Duration::from_secs(60);
const HIDDEN_RECHECK: Duration = Duration::from_secs(2);
const IDLE: Duration = Duration::from_secs(3600);

#[derive(Clone, Debug, PartialEq)]
struct Config {
    query: Query,
    every: u64,
    visible: bool,
    page: bool,
    paused: bool,
    board: BoardRef,
}

impl Config {
    fn active(&self) -> bool {
        self.visible && self.page && !self.paused
    }
}

#[derive(Default)]
struct Shared {
    status: Option<Status>,
    origin: Option<Origin>,
    reading: Option<Reading>,
    hash: Option<Vec<u8>>,
    reading_at: Option<String>,
    last_run_at: Option<String>,
    next_run_at: Option<String>,
    ran: Option<SystemTime>,
    error: Option<Failure>,
    failures: u32,
    written: Option<Instant>,
}

struct Entry {
    tx: watch::Sender<Config>,
    refresh: Arc<Notify>,
    shared: Arc<Mutex<Shared>>,
}

struct Inner {
    source: Arc<dyn Source>,
    sink: Arc<dyn Sink>,
    cache: Cache,
    min_s: u64,
    entries: Mutex<HashMap<String, Entry>>,
}

pub struct Poller {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn digest(r: &Reading) -> Vec<u8> {
    Sha256::digest(serde_json::to_vec(&(&r.columns, &r.rows)).unwrap_or_default()).to_vec()
}

fn backoff(every: u64, failures: u32) -> Duration {
    let cap = every.max(MAX_BACKOFF_S);
    Duration::from_secs(every.saturating_mul(1u64 << failures.min(10)).min(cap))
}

fn view(key: &str, s: &Shared, c: Option<&Config>, with_reading: bool) -> Update {
    Update {
        key: key.into(),
        status: s.status.unwrap_or(Status::Cargando),
        paused: c.is_some_and(|c| c.paused),
        every_seconds: c.map_or(0, |c| c.every),
        origin: s.origin.unwrap_or(Origin::None),
        reading: if with_reading { s.reading.clone() } else { None },
        reading_at: s.reading_at.clone(),
        last_run_at: s.last_run_at.clone(),
        next_run_at: s.next_run_at.clone(),
        error: s.error.clone(),
    }
}

impl Poller {
    /// `min_s` is the shortest interval a query may ask for.
    pub fn new(source: Arc<dyn Source>, sink: Arc<dyn Sink>, cache: Cache, min_s: u64) -> Self {
        Self { inner: Arc::new(Inner { source, sink, cache, min_s, entries: Mutex::default() }) }
    }
}

impl Inner {
    fn from_cache(&self, key: &str) -> Shared {
        match self.cache.read(key) {
            Some(r) => Shared {
                status: Some(Status::Atrasado),
                origin: Some(Origin::Cache),
                hash: Some(digest(&r)),
                reading_at: Some(r.at.clone()),
                reading: Some(r),
                ..Shared::default()
            },
            None => Shared::default(),
        }
    }

    async fn run_once(&self, key: &str, cfg: &Config, shared: &Mutex<Shared>) {
        {
            let mut s = lock(shared);
            if s.reading.is_none() && s.status != Some(Status::Cargando) {
                s.status = Some(Status::Cargando);
                self.sink.send(&view(key, &s, Some(cfg), false));
            }
        }
        let result = self.source.run(&cfg.query, &cfg.board).await;
        let mut s = lock(shared);
        let ran = SystemTime::now();
        s.ran = Some(ran);
        s.last_run_at = Some(iso(ran));
        let changed = match result {
            Ok(reading) => {
                let hash = digest(&reading);
                let changed = s.hash.as_ref() != Some(&hash);
                s.failures = 0;
                s.error = None;
                s.status = Some(Status::Vivo);
                s.origin = Some(Origin::Live);
                s.reading_at = Some(reading.at.clone());
                if changed {
                    s.hash = Some(hash);
                    s.reading = Some(reading);
                } else if let Some(r) = s.reading.as_mut() {
                    r.at = reading.at;
                }
                if changed || s.written.is_none_or(|w| w.elapsed() > REWRITE_AFTER) {
                    if let Some(r) = &s.reading {
                        if let Err(e) = self.cache.write(key, r) {
                            eprintln!("Trama live cache: {e}");
                        }
                    }
                    s.written = Some(Instant::now());
                }
                changed
            }
            Err(e) => {
                s.failures += 1;
                if let Some(status) = classify(&e) {
                    s.status = Some(status);
                    s.error = Some(Failure::from_error(&e));
                }
                false
            }
        };
        s.next_run_at = Some(iso(SystemTime::now() + backoff(cfg.every, s.failures)));
        self.sink.send(&view(key, &s, Some(cfg), changed));
    }

    async fn run(self: Arc<Self>, key: String, mut rx: watch::Receiver<Config>, refresh: Arc<Notify>, shared: Arc<Mutex<Shared>>) {
        let mut last: Option<Instant> = None;
        let mut force = false;
        loop {
            let cfg = rx.borrow_and_update().clone();
            let wait = backoff(cfg.every, lock(&shared).failures);
            let due = last.map_or_else(Instant::now, |t| t + wait);
            let shown = cfg.active() && self.source.window_visible();
            if force || (shown && Instant::now() >= due) {
                force = false;
                self.run_once(&key, &cfg, &shared).await;
                last = Some(Instant::now());
                continue;
            }
            let sleep = match (cfg.active(), shown) {
                (true, true) => due.saturating_duration_since(Instant::now()),
                (true, false) => HIDDEN_RECHECK,
                _ => IDLE,
            };
            tokio::select! {
                changed = rx.changed() => if changed.is_err() { return },
                _ = refresh.notified() => force = true,
                _ = tokio::time::sleep(sleep) => {}
            }
        }
    }
}

impl Transport for Poller {
    fn watch(&self, request: WatchRequest) -> Result<Vec<Update>, String> {
        super::check(&request)?;
        let mut wanted: HashMap<String, Config> = HashMap::new();
        for q in request.queries {
            let every = q.every_seconds.clamp(self.inner.min_s, MAX_INTERVAL_S);
            let cfg = wanted.entry(q.key).or_insert_with(|| Config {
                query: q.query.clone(),
                every,
                visible: false,
                page: request.page_visible,
                paused: true,
                board: request.board.clone(),
            });
            cfg.every = cfg.every.min(every);
            cfg.visible |= q.visible;
            cfg.paused &= q.paused;
        }
        let mut entries = lock(&self.inner.entries);
        entries.retain(|k, _| wanted.contains_key(k));
        let mut fresh = Vec::new();
        for (key, cfg) in wanted {
            if let Some(e) = entries.get(&key) {
                let (was_paused, was_every) = (e.tx.borrow().paused, e.tx.borrow().every);
                let (paused, every) = (cfg.paused, cfg.every);
                e.tx.send_if_modified(|c| {
                    let differs = *c != cfg;
                    if differs {
                        *c = cfg.clone();
                    }
                    differs
                });
                if was_paused != paused || was_every != every {
                    let mut s = lock(&e.shared);
                    if let Some(ran) = s.ran {
                        s.next_run_at = Some(iso(ran + backoff(every, s.failures)));
                    }
                    self.inner.sink.send(&view(&key, &s, Some(&cfg), false));
                }
                continue;
            }
            let shared = Arc::new(Mutex::new(self.inner.from_cache(&key)));
            fresh.push(view(&key, &lock(&shared), Some(&cfg), true));
            let (tx, rx) = watch::channel(cfg);
            let refresh = Arc::new(Notify::new());
            tauri::async_runtime::spawn(self.inner.clone().run(key.clone(), rx, refresh.clone(), shared.clone()));
            entries.insert(key, Entry { tx, refresh, shared });
        }
        Ok(fresh)
    }

    fn refresh(&self, key: &str) {
        if let Some(e) = lock(&self.inner.entries).get(key) {
            e.refresh.notify_one();
        }
    }

    fn read(&self, key: &str) -> Option<Update> {
        if let Some(e) = lock(&self.inner.entries).get(key) {
            return Some(view(key, &lock(&e.shared), Some(&e.tx.borrow()), true));
        }
        let s = self.inner.from_cache(key);
        s.reading.as_ref()?;
        Some(view(key, &s, None, true))
    }
}
