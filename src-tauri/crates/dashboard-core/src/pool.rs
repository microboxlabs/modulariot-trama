//! One sqlx pool per PostgreSQL, MySQL or MariaDB connection, opened on first
//! use. A pool is replaced when its endpoint, login or settings change.

use crate::datasources::{Endpoint, PoolSettings};
use crate::error::Result;
use crate::sql::{self, Engine, Login};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Connection;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub(crate) enum Pool {
    Pg(sqlx::PgPool),
    My(Engine, sqlx::MySqlPool),
}

impl Pool {
    fn state(&self, waiting: u32) -> PoolState {
        let (size, idle, max) = match self {
            Pool::Pg(p) => (p.size(), p.num_idle(), p.options().get_max_connections()),
            Pool::My(_, p) => (p.size(), p.num_idle(), p.options().get_max_connections()),
        };
        let idle = u32::try_from(idle).unwrap_or(u32::MAX).min(size);
        PoolState { in_use: size - idle, idle, max, waiting }
    }

    pub async fn close(&self) {
        match self {
            Pool::Pg(p) => p.close().await,
            Pool::My(_, p) => p.close().await,
        }
    }

    fn is_closed(&self) -> bool {
        match self {
            Pool::Pg(p) => p.is_closed(),
            Pool::My(_, p) => p.is_closed(),
        }
    }
}

/// Connections of a pool right now.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoolState {
    pub in_use: u32,
    pub idle: u32,
    pub max: u32,
    /// Runs waiting for a free connection.
    pub waiting: u32,
}

/// Counts a run as waiting until it gets a connection or gives up.
pub(crate) struct Waiting(Arc<AtomicU32>);

impl Waiting {
    pub fn new(counter: &Arc<AtomicU32>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter.clone())
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

struct Entry {
    fingerprint: Vec<u8>,
    pool: Pool,
    waiting: Arc<AtomicU32>,
}

fn fingerprint(engine: Engine, ep: &Endpoint, login: &Login, settings: &PoolSettings) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(format!("{engine:?}\0{ep:?}\0{}\0{settings:?}\0", login.username));
    h.update(login.password.as_bytes());
    h.finalize().to_vec()
}

fn build(engine: Engine, ep: &Endpoint, login: &Login, s: &PoolSettings) -> Result<Pool> {
    macro_rules! options {
        ($t:ty, $unlock:literal) => {
            <$t>::new()
                .max_connections(s.max)
                .min_connections(0)
                .acquire_timeout(s.acquire)
                .idle_timeout(s.idle)
                .max_lifetime(s.lifetime)
                .test_before_acquire(true)
                .after_release(|conn, _| {
                    Box::pin(async move {
                        if conn.is_in_transaction() {
                            return Ok(false);
                        }
                        // Session locks outlive ROLLBACK.
                        Ok(sqlx::raw_sql($unlock).execute(&mut *conn).await.is_ok())
                    })
                })
        };
    }
    Ok(match engine {
        Engine::Postgres => Pool::Pg(options!(sqlx::postgres::PgPoolOptions, "SELECT pg_advisory_unlock_all()").connect_lazy_with(sql::pg_options(ep, login)?)),
        Engine::Mysql | Engine::Mariadb => Pool::My(engine, options!(sqlx::mysql::MySqlPoolOptions, "DO RELEASE_ALL_LOCKS()").connect_lazy_with(sql::mysql_options(ep, login))),
    })
}

/// Closes in the background; a pool waits for its connections in use to come back.
fn close_later(pool: Pool) {
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move { pool.close().await });
    }
}

type Key = (String, String);

#[derive(Default)]
pub(crate) struct Pools(Mutex<HashMap<Key, Entry>>);

impl Pools {
    fn map(&self) -> std::sync::MutexGuard<'_, HashMap<Key, Entry>> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The pool of connection `id`, opened or rebuilt as needed. Must run inside a Tokio runtime.
    pub fn checkout(&self, tenant: &str, id: &str, engine: Engine, ep: &Endpoint, login: &Login, settings: &PoolSettings) -> Result<(Pool, Arc<AtomicU32>)> {
        let fp = fingerprint(engine, ep, login, settings);
        let key = (tenant.to_string(), id.to_string());
        let mut map = self.map();
        if let Some(e) = map.get(&key).filter(|e| e.fingerprint == fp && !e.pool.is_closed()) {
            return Ok((e.pool.clone(), e.waiting.clone()));
        }
        let entry = Entry { fingerprint: fp, pool: build(engine, ep, login, settings)?, waiting: Arc::default() };
        let out = (entry.pool.clone(), entry.waiting.clone());
        if let Some(old) = map.insert(key, entry) {
            close_later(old.pool);
        }
        Ok(out)
    }

    pub fn forget(&self, tenant: &str, id: &str) {
        if let Some(old) = self.map().remove(&(tenant.to_string(), id.to_string())) {
            close_later(old.pool);
        }
    }

    /// Like `forget`, but only while the entry is still the pool that `waiting` came from.
    pub fn forget_checked_out(&self, tenant: &str, id: &str, waiting: &Arc<AtomicU32>) {
        let key = (tenant.to_string(), id.to_string());
        let mut map = self.map();
        if map.get(&key).is_some_and(|e| Arc::ptr_eq(&e.waiting, waiting)) {
            if let Some(old) = map.remove(&key) {
                close_later(old.pool);
            }
        }
    }

    pub fn state(&self, tenant: &str, id: &str) -> Option<PoolState> {
        self.map().get(&(tenant.to_string(), id.to_string())).map(|e| e.pool.state(e.waiting.load(Ordering::Relaxed)))
    }

    pub async fn close_all(&self) {
        let all: Vec<Pool> = self.map().drain().map(|(_, e)| e.pool).collect();
        for p in all {
            p.close().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::datasources::Tls;
    use std::time::Duration;

    #[tokio::test]
    async fn a_failed_run_forgets_only_the_pool_it_used() {
        let ep = Endpoint { host: "db.invalid".into(), port: 5432, database: None, tls: Tls::Disable, ca_cert: None };
        let login = Login { username: "u", password: "p" };
        let settings = PoolSettings { max: 2, acquire: Duration::from_secs(1), idle: Duration::from_secs(10), lifetime: Duration::from_secs(60) };
        let pools = Pools::default();
        let (_, old) = pools.checkout("t", "ds", Engine::Postgres, &ep, &login, &settings).unwrap();
        pools.forget("t", "ds");
        let (_, new) = pools.checkout("t", "ds", Engine::Postgres, &ep, &login, &settings).unwrap();
        pools.forget_checked_out("t", "ds", &old);
        assert!(pools.state("t", "ds").is_some(), "the replacement pool stays");
        pools.forget_checked_out("t", "ds", &new);
        assert!(pools.state("t", "ds").is_none());
    }
}
