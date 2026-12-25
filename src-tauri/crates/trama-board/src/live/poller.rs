//! Runs each watched query on its own task: at its interval while a node
//! showing it is visible and the window is shown, sooner on demand, later
//! after failures. A connection runs as many queries at once as its pool
//! holds connections, and the poller `MAX_RUNNING`; the others wait in line.

use super::cache::Cache;
use super::{classify, key_allowed, iso, limits, now, BoardRef, Failure, Origin, Query, Reading, Sink, Source, Status, Transport, Update, WatchRequest, DEFAULT_TIMEOUT_S, MAX_INTERVAL_S, MAX_TIMEOUT_S, MIN_TIMEOUT_S};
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

/// Runs one connection admits at once. After a decrease, returned permits are kept until the count fits.
struct Slot {
    sem: Arc<Semaphore>,
    /// The size, and the permits still to take back.
    size: Mutex<(usize, usize)>,
}

impl Slot {
    fn resize(&self, size: usize) {
        let mut g = lock(&self.size);
        let (now, owed) = *g;
        if size > now {
            let paid = (size - now).min(owed);
            self.sem.add_permits(size - now - paid);
            *g = (size, owed - paid);
        } else if size < now {
            let taken = self.sem.forget_permits(now - size);
            *g = (size, owed + now - size - taken);
        }
    }
}

struct SlotPermit {
    slot: Arc<Slot>,
    permit: Option<OwnedSemaphorePermit>,
}

impl Drop for SlotPermit {
    fn drop(&mut self) {
        let Some(p) = self.permit.take() else { return };
        let mut g = lock(&self.slot.size);
        if g.1 > 0 {
            g.1 -= 1;
            p.forget();
        }
    }
}

enum Ran {
    Done,
    Busy,
    /// Not started: the board stopped watching, paused or hid it, or moved it to another connection while it waited.
    Skipped,
}

struct Inner {
    source: Arc<dyn Source>,
    sink: Arc<dyn Sink>,
    cache: Cache,
    min_s: u64,
    entries: Mutex<HashMap<String, Entry>>,
    slots: Mutex<HashMap<String, Arc<Slot>>>,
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
    Sha256::digest(serde_json::to_vec(&(&r.columns, &r.rows, &r.quality)).unwrap_or_default()).to_vec()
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

    /// The connection's slot, resized to its current pool size.
    fn slot(&self, connection: &str) -> Arc<Slot> {
        let size = self.source.concurrency(connection).clamp(1, MAX_RUNNING);
        let slot = lock(&self.slots).entry(connection.to_string()).or_insert_with(|| Arc::new(Slot { sem: Arc::new(Semaphore::new(size)), size: Mutex::new((size, 0)) })).clone();
        slot.resize(size);
        slot
    }

    async fn permits(&self, key: &str, cfg: &Config, shared: &Mutex<Shared>) -> (SlotPermit, OwnedSemaphorePermit) {
        let slot = self.slot(&cfg.query.connection_id);
        if let Ok(a) = slot.sem.clone().try_acquire_owned() {
            let a = SlotPermit { slot: slot.clone(), permit: Some(a) };
            if let Ok(b) = self.all.clone().try_acquire_owned() {
                return (a, b);
            }
        }
        {
            let mut s = lock(shared);
            s.queued = true;
            self.sink.send(&view(key, &s, Some(cfg), false));
        }
        let a = slot.sem.clone().acquire_owned().await.expect("never closed");
        let a = SlotPermit { slot, permit: Some(a) };
        let b = self.all.clone().acquire_owned().await.expect("never closed");
        (a, b)
    }

    /// Runs once with the configuration current when it gets its turn; `manual` runs it even while paused or hidden.
    async fn run_once(&self, key: &str, start: &Config, manual: bool, shared: &Mutex<Shared>, rx: &watch::Receiver<Config>) -> Ran {
        let _permits = self.permits(key, start, shared).await;
        // Asked before locking `shared`: the app answers from the main thread, which may be waiting for that lock in `refresh` or `read`.
        let visible = manual || self.source.window_visible();
        let cfg = {
            let mut s = lock(shared);
            s.queued = false;
            let cfg = rx.borrow().clone();
            if unwanted(rx) {
                return Ran::Skipped;
            }
            if cfg.query.connection_id != start.query.connection_id || !(manual || (cfg.active() && visible)) {
                self.sink.send(&view(key, &s, Some(&cfg), false));
                return Ran::Skipped;
            }
            s.status.get_or_insert(Status::Cargando);
            s.running_since = Some(now());
            self.sink.send(&view(key, &s, Some(&cfg), false));
            cfg
        };
        let result = self.source.run(&cfg.query, &cfg.board, limits(Some(cfg.timeout))).await;
        let mut s = lock(shared);
        s.running_since = None;
        let cfg = rx.borrow().clone();
        if let Err(e) = &result {
            if e.kind == ErrorKind::Busy {
                s.queued = true;
                s.next_run_at = Some(iso(SystemTime::now() + BUSY_RETRY));
                self.sink.send(&view(key, &s, Some(&cfg), false));
                return Ran::Busy;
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
        self.sink.send(&view(key, &s, Some(&cfg), changed));
        Ran::Done
    }

    async fn lookup(&self, mut query: Query, board: BoardRef, timeout: Option<u64>) -> Result<Reading, dashboard_core::Error> {
        if let Some(scope) = self.source.scope(&query.connection_id).value() {
            query.scope = scope;
        }
        let id = Sha256::digest(serde_json::to_vec(&(&query, &query.scope)).unwrap_or_default()).to_vec();
        if let Some((at, r)) = lock(&self.lookups).get(&id) {
            if at.elapsed() < LOOKUP_TTL {
                return Ok(r.clone());
            }
        }
        let slot = self.slot(&query.connection_id);
        let permit = slot.sem.clone().acquire_owned().await.expect("never closed");
        let _conn = SlotPermit { slot, permit: Some(permit) };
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
        // A manual refresh that met a busy store, retried after BUSY_RETRY even while paused.
        let mut manual_retry = false;
        let mut retry: Option<Duration> = None;
        loop {
            if rx.has_changed().is_err() {
                return;
            }
            let cfg = rx.borrow_and_update().clone();
            if !cfg.wanted {
                (force, manual_retry) = (false, false);
                if self.forget(&key) {
                    return;
                }
            }
            let wait = retry.unwrap_or_else(|| backoff(cfg.every, lock(&shared).failures));
            let due = last.map_or_else(Instant::now, |t| t + wait);
            let shown = cfg.active() && self.source.window_visible();
            if cfg.wanted && (force || ((shown || manual_retry) && Instant::now() >= due)) {
                let manual = force || manual_retry;
                force = false;
                match self.run_once(&key, &cfg, manual, &shared, &rx).await {
                    Ran::Done => {
                        (retry, manual_retry) = (None, false);
                        last = Some(Instant::now());
                    }
                    Ran::Busy => {
                        (retry, manual_retry) = (Some(BUSY_RETRY), manual);
                        last = Some(Instant::now());
                    }
                    Ran::Skipped => force = manual,
                }
                continue;
            }
            let sleep = if shown || manual_retry {
                due.saturating_duration_since(Instant::now())
            } else if cfg.active() {
                HIDDEN_RECHECK
            } else {
                IDLE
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
        for mut q in request.queries {
            if !key_allowed(self.inner.source.as_ref(), &q.key, Some(&q.query.connection_id)) {
                continue;
            }
            if let Some(scope) = self.inner.source.scope(&q.query.connection_id).value() {
                q.query.scope = scope;
            }
            let floor = self.inner.min_s.max(self.inner.source.min_interval(&q.query.connection_id)).min(MAX_INTERVAL_S);
            let every = q.every_seconds.clamp(floor, MAX_INTERVAL_S);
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
            // Under the lock run_once admits with, so no run starts after this.
            let s = lock(&e.shared);
            e.tx.send_if_modified(|c| std::mem::replace(&mut c.wanted, false));
            s.running_since.is_some()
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
        if !key_allowed(self.inner.source.as_ref(), key, None) {
            return None;
        }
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

    /// Writes the cache under the same lock as a run of `key`, so the cache keeps the last reading sent.
    fn seed(&self, key: &str, reading: Reading) {
        if !key_allowed(self.inner.source.as_ref(), key, None) {
            return;
        }
        let write = |r: &Reading| {
            if let Err(e) = self.inner.cache.write(key, r) {
                eprintln!("live cache: {e}");
            }
        };
        let entries = lock(&self.inner.entries);
        let Some(e) = entries.get(key) else {
            write(&reading);
            return;
        };
        let mut s = lock(&e.shared);
        write(&reading);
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
