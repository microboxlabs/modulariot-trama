//! Runs each watched query on its own task: at its interval while a node
//! showing it is visible and the window is shown, sooner on demand, later
//! after failures. A connection runs as many queries at once as its pool
//! holds connections, and the poller `MAX_RUNNING`; the others wait in line.

use super::cache::Cache;
use super::{classify, iso, limits, now, BoardRef, Failure, Origin, Query, Reading, Sink, Source, Status, Transport, Update, WatchRequest, DEFAULT_TIMEOUT_S, MAX_INTERVAL_S, MAX_TIMEOUT_S, MIN_TIMEOUT_S};
use dashboard_core::ErrorKind;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{watch, Notify, OwnedSemaphorePermit, Semaphore};

const MAX_BACKOFF_S: u64 = 300;
const REWRITE_AFTER: Duration = Duration::from_secs(60);
const HIDDEN_RECHECK: Duration = Duration::from_secs(2);
const IDLE: Duration = Duration::from_secs(3600);
const BUSY_RETRY: Duration = Duration::from_secs(5);
pub const MAX_RUNNING: usize = 6;
/// How long a lookup's answer is reused for the same query and value.
pub const LOOKUP_TTL: Duration = Duration::from_secs(30);
const LOOKUP_CACHE: usize = 64;

#[derive(Clone, Debug, PartialEq)]
struct Config {
    query: Query,
    every: u64,
    timeout: u64,
    visible: bool,
    page: bool,
    paused: bool,
    board: BoardRef,
    /// False once the board stopped watching it; the entry stays until its run ends.
    wanted: bool,
}

impl Config {
    fn active(&self) -> bool {
        self.wanted && self.visible && self.page && !self.paused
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
    running_since: Option<String>,
    queued: bool,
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
    slots: Mutex<HashMap<String, (usize, Arc<Semaphore>)>>,
    all: Arc<Semaphore>,
    runtime: tokio::runtime::Handle,
    lookups: Mutex<HashMap<Vec<u8>, (Instant, Reading)>>,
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

fn age(at: &str) -> Option<Duration> {
    let t = chrono::DateTime::parse_from_rfc3339(at).ok()?;
    (chrono::Utc::now() - t.with_timezone(&chrono::Utc)).to_std().ok()
}

fn view(key: &str, s: &Shared, c: Option<&Config>, with_reading: bool) -> Update {
    Update {
        key: key.into(),
        status: s.status.unwrap_or(Status::Cargando),
        paused: c.is_some_and(|c| c.paused),
        every_seconds: c.map_or(0, |c| c.every),
        timeout_seconds: c.map_or(DEFAULT_TIMEOUT_S, |c| c.timeout),
        origin: s.origin.unwrap_or(Origin::None),
        reading: if with_reading { s.reading.clone() } else { None },
        reading_at: s.reading_at.clone(),
        last_run_at: s.last_run_at.clone(),
        next_run_at: s.next_run_at.clone(),
        error: s.error.clone(),
        running_since: s.running_since.clone(),
        queued: s.queued,
    }
}

/// The sender is gone or the board stopped watching.
fn unwanted(rx: &watch::Receiver<Config>) -> bool {
    rx.has_changed().is_err() || !rx.borrow().wanted
}

impl Poller {
    /// `min_s` is the shortest interval a query may ask for. Query tasks run on `runtime`.
    pub fn new(runtime: tokio::runtime::Handle, source: Arc<dyn Source>, sink: Arc<dyn Sink>, cache: Cache, min_s: u64) -> Self {
        let inner = Inner { source, sink, cache, min_s, entries: Mutex::default(), slots: Mutex::default(), all: Arc::new(Semaphore::new(MAX_RUNNING)), runtime, lookups: Mutex::default() };
        Self { inner: Arc::new(inner) }
    }

    /// Queries with a task, including ones finishing a run after they stopped being watched.
    pub fn tasks(&self) -> usize {
        lock(&self.inner.entries).len()
    }
}

impl Inner {
    /// The cached reading, and its age when it is younger than `every` seconds.
    fn from_cache(&self, key: &str, every: u64) -> (Shared, Option<Duration>) {
        let Some(r) = self.cache.read(key) else { return (Shared::default(), None) };
        let fresh = age(&r.at).filter(|a| *a < Duration::from_secs(every));
        let shared = Shared {
            status: Some(if fresh.is_some() { Status::Vivo } else { Status::Atrasado }),
            origin: Some(Origin::Cache),
            hash: Some(digest(&r)),
            reading_at: Some(r.at.clone()),
            reading: Some(r),
            ..Shared::default()
        };
        (shared, fresh)
    }

    /// A new size takes effect for the runs that start after it; runs in progress finish on the old one.
    fn slot(&self, connection: &str) -> Arc<Semaphore> {
        let size = self.source.concurrency(connection).clamp(1, MAX_RUNNING);
        let mut slots = lock(&self.slots);
        match slots.get(connection) {
            Some((n, s)) if *n == size => s.clone(),
            _ => {
                let s = Arc::new(Semaphore::new(size));
                slots.insert(connection.to_string(), (size, s.clone()));
                s
            }
        }
    }

    async fn permits(&self, key: &str, cfg: &Config, shared: &Mutex<Shared>) -> (OwnedSemaphorePermit, OwnedSemaphorePermit) {
        let conn = self.slot(&cfg.query.connection_id);
        if let Ok(a) = conn.clone().try_acquire_owned() {
            if let Ok(b) = self.all.clone().try_acquire_owned() {
                return (a, b);
            }
        }
        {
            let mut s = lock(shared);
            s.queued = true;
            self.sink.send(&view(key, &s, Some(cfg), false));
        }
        let a = conn.acquire_owned().await.expect("never closed");
        let b = self.all.clone().acquire_owned().await.expect("never closed");
        (a, b)
    }

    /// Runs once; returns a shorter wait before the next run when the store was busy.
    async fn run_once(&self, key: &str, cfg: &Config, shared: &Mutex<Shared>, rx: &watch::Receiver<Config>) -> Option<Duration> {
        let _permits = self.permits(key, cfg, shared).await;
        {
            let mut s = lock(shared);
            s.queued = false;
            if unwanted(rx) {
                return None;
            }
            s.status.get_or_insert(Status::Cargando);
            s.running_since = Some(now());
            self.sink.send(&view(key, &s, Some(cfg), false));
        }
        let result = self.source.run(&cfg.query, &cfg.board, limits(Some(cfg.timeout))).await;
        let mut s = lock(shared);
        s.running_since = None;
        if let Err(e) = &result {
            if e.kind == ErrorKind::Busy {
                s.queued = true;
                s.next_run_at = Some(iso(SystemTime::now() + BUSY_RETRY));
                self.sink.send(&view(key, &s, Some(cfg), false));
                return Some(BUSY_RETRY);
            }
        }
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
                            eprintln!("live cache: {e}");
                        }
                    }
                    s.written = Some(Instant::now());
                }
                changed
            }
            Err(e) => {
                s.failures += 1;
                if let Some(status) = classify(&e) {
                    // Rows from before stay on screen, marked late.
                    s.status = Some(if status == Status::Error && s.reading.is_some() { Status::Atrasado } else { status });
                    s.error = Some(Failure::from_error(&e));
                }
                false
            }
        };
        s.next_run_at = Some(iso(SystemTime::now() + backoff(cfg.every, s.failures)));
        self.sink.send(&view(key, &s, Some(cfg), changed));
        None
    }

    async fn lookup(&self, query: Query, board: BoardRef, timeout: Option<u64>) -> Result<Reading, dashboard_core::Error> {
        let id = Sha256::digest(serde_json::to_vec(&query).unwrap_or_default()).to_vec();
        if let Some((at, r)) = lock(&self.lookups).get(&id) {
            if at.elapsed() < LOOKUP_TTL {
                return Ok(r.clone());
            }
        }
        let _conn = self.slot(&query.connection_id).acquire_owned().await.expect("never closed");
        let _all = self.all.clone().acquire_owned().await.expect("never closed");
        let reading = self.source.run(&query, &board, limits(timeout)).await?;
        let mut cache = lock(&self.lookups);
        cache.retain(|_, (at, _)| at.elapsed() < LOOKUP_TTL);
        if cache.len() >= LOOKUP_CACHE {
            if let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                cache.remove(&oldest);
            }
        }
        cache.insert(id, (Instant::now(), reading.clone()));
        Ok(reading)
    }

    /// Removes `key` when the board still does not watch it.
    fn forget(&self, key: &str) -> bool {
        let mut entries = lock(&self.entries);
        if entries.get(key).is_some_and(|e| !e.tx.borrow().wanted) {
            entries.remove(key);
            return true;
        }
        false
    }

    async fn run(self: Arc<Self>, key: String, mut rx: watch::Receiver<Config>, refresh: Arc<Notify>, shared: Arc<Mutex<Shared>>, mut last: Option<Instant>) {
        let mut force = false;
        let mut retry: Option<Duration> = None;
        loop {
            if rx.has_changed().is_err() {
                return;
            }
            let cfg = rx.borrow_and_update().clone();
            if !cfg.wanted && self.forget(&key) {
                return;
            }
            let wait = retry.unwrap_or_else(|| backoff(cfg.every, lock(&shared).failures));
            let due = last.map_or_else(Instant::now, |t| t + wait);
            let shown = cfg.active() && self.source.window_visible();
            if cfg.wanted && (force || (shown && Instant::now() >= due)) {
                force = false;
                retry = self.run_once(&key, &cfg, &shared, &rx).await;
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
            let timeout = q.timeout_seconds.unwrap_or(DEFAULT_TIMEOUT_S).clamp(MIN_TIMEOUT_S, MAX_TIMEOUT_S);
            let cfg = wanted.entry(q.key).or_insert_with(|| Config {
                query: q.query.clone(),
                every,
                timeout,
                visible: false,
                page: request.page_visible,
                paused: true,
                board: request.board.clone(),
                wanted: true,
            });
            cfg.every = cfg.every.min(every);
            cfg.timeout = cfg.timeout.max(timeout);
            cfg.visible |= q.visible;
            cfg.paused &= q.paused;
        }
        let mut entries = lock(&self.inner.entries);
        entries.retain(|k, e| {
            if wanted.contains_key(k) {
                return true;
            }
            if lock(&e.shared).running_since.is_none() {
                return false;
            }
            e.tx.send_if_modified(|c| std::mem::replace(&mut c.wanted, false));
            true
        });
        let mut fresh = Vec::new();
        for (key, cfg) in wanted {
            if let Some(e) = entries.get(&key) {
                let old = e.tx.borrow().clone();
                e.tx.send_if_modified(|c| {
                    let differs = *c != cfg;
                    if differs {
                        *c = cfg.clone();
                    }
                    differs
                });
                let mut s = lock(&e.shared);
                if !old.wanted {
                    fresh.push(view(&key, &s, Some(&cfg), true));
                    continue;
                }
                if old.paused != cfg.paused || old.every != cfg.every || old.timeout != cfg.timeout {
                    if let Some(ran) = s.ran {
                        s.next_run_at = Some(iso(ran + backoff(cfg.every, s.failures)));
                    }
                    self.inner.sink.send(&view(&key, &s, Some(&cfg), false));
                }
                if cfg.timeout > old.timeout && s.error.is_some() && s.running_since.is_none() {
                    e.refresh.notify_one();
                }
                continue;
            }
            let (shared, fresh_for) = self.inner.from_cache(&key, cfg.every);
            let last = fresh_for.and_then(|a| Instant::now().checked_sub(a));
            let shared = Arc::new(Mutex::new(shared));
            fresh.push(view(&key, &lock(&shared), Some(&cfg), true));
            let (tx, rx) = watch::channel(cfg);
            let refresh = Arc::new(Notify::new());
            self.inner.runtime.spawn(self.inner.clone().run(key.clone(), rx, refresh.clone(), shared.clone(), last));
            entries.insert(key, Entry { tx, refresh, shared });
        }
        Ok(fresh)
    }

    fn refresh(&self, key: &str) {
        if let Some(e) = lock(&self.inner.entries).get(key) {
            if e.tx.borrow().wanted && lock(&e.shared).running_since.is_none() {
                e.refresh.notify_one();
            }
        }
    }

    fn read(&self, key: &str) -> Option<Update> {
        if let Some(e) = lock(&self.inner.entries).get(key) {
            return Some(view(key, &lock(&e.shared), Some(&e.tx.borrow()), true));
        }
        let (s, _) = self.inner.from_cache(key, 0);
        s.reading.as_ref()?;
        Some(view(key, &s, None, true))
    }

    fn lookup(&self, query: Query, board: BoardRef, timeout_seconds: Option<u64>) -> super::RunFuture {
        let inner = self.inner.clone();
        Box::pin(async move { inner.lookup(query, board, timeout_seconds).await })
    }

    fn seed(&self, key: &str, reading: Reading) {
        if let Err(e) = self.inner.cache.write(key, &reading) {
            eprintln!("live cache: {e}");
        }
        let entries = lock(&self.inner.entries);
        let Some(e) = entries.get(key) else { return };
        let mut s = lock(&e.shared);
        s.status = Some(Status::Vivo);
        s.origin = Some(Origin::Live);
        s.error = None;
        s.failures = 0;
        s.reading_at = Some(reading.at.clone());
        s.hash = Some(digest(&reading));
        s.reading = Some(reading);
        s.written = Some(Instant::now());
        self.inner.sink.send(&view(key, &s, Some(&e.tx.borrow()), true));
    }
}
