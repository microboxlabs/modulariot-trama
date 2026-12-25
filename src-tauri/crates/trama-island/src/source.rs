//! The island's connections: an in-memory `dashboard-core` store. The preparation exports
//! through it as the desktop app does; `serve` runs board queries on it.

use crate::config::Config;
use dashboard_core::export::{ColumnKind, ExportLimits};
use dashboard_core::{Actor, ErrorKind, QueryResult, RunLimits, Stage, Store};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use trama_board::live::runner::Served;
use trama_board::live::Query;
use trama_prep::{Cancel, ColumnType, Error, Export, ExportFuture, QuerySource, RecipeQuery};

pub const TENANT: &str = "isla";
const ACTOR: &str = "Isla Trama";

/// A connection with its credential, as the store takes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Spec {
    pub name: String,
    pub kind: String,
    pub target: Option<String>,
    pub settings: Option<Value>,
    pub credential: Option<Value>,
}

impl Spec {
    /// The datasource body of `dashboard-core`. An empty target or settings object is left out:
    /// PostgREST refuses settings, and database types derive the target from them.
    pub fn datasource(&self) -> Value {
        let mut body = Map::new();
        body.insert("name".into(), Value::String(self.name.clone()));
        body.insert("type".into(), Value::String(self.kind.clone()));
        body.insert("isActive".into(), Value::Bool(true));
        if let Some(t) = self.target.as_ref().filter(|t| !t.trim().is_empty()) {
            body.insert("target".into(), Value::String(t.clone()));
        }
        if let Some(s) = self.settings.as_ref().filter(|s| !s.is_null() && s.as_object().is_none_or(|o| !o.is_empty())) {
            body.insert("settings".into(), s.clone());
        }
        if self.credential.is_some() {
            body.insert("credentialRef".into(), Value::String(self.name.clone()));
        }
        Value::Object(body)
    }
}

/// What one query read from its connection.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Read {
    pub rows: u64,
    pub bytes: u64,
}

pub struct Connections {
    store: Store,
    /// By connection and statement, since the last `take_reads`.
    reads: Mutex<BTreeMap<(String, String), Read>>,
}

fn random_key() -> String {
    (0..4).map(|_| format!("{:016x}", std::collections::hash_map::RandomState::new().build_hasher().finish())).collect()
}

impl Connections {
    /// The store with the connections the recipes of `config` bind; secrets come from `env`.
    pub fn open(config: &Config, env: &dyn Fn(&str) -> Option<String>) -> Result<Connections, String> {
        let used: BTreeSet<&String> = config.recipes.iter().flat_map(|r| r.connections.values()).collect();
        let store = Store::open_in_memory(&random_key()).map_err(|e| e.message)?;
        Self::with(store, config, &|name| used.contains(name), env)
    }

    /// The store with every connection of `config`, running up to `runs` queries at once.
    pub fn open_all(config: &Config, runs: usize, env: &dyn Fn(&str) -> Option<String>) -> Result<Connections, String> {
        let mut store = Store::open_in_memory(&random_key()).map_err(|e| e.message)?;
        store.set_max_running(runs);
        Self::with(store, config, &|_| true, env)
    }

    fn with(store: Store, config: &Config, wanted: &dyn Fn(&String) -> bool, env: &dyn Fn(&str) -> Option<String>) -> Result<Connections, String> {
        let actor = Actor::agent(ACTOR, None);
        for (name, c) in config.connections.iter().filter(|(name, _)| wanted(name)) {
            if let Some(body) = c.credential_body(name, env)? {
                store.put_credential(TENANT, name, &body, &actor).map_err(|e| format!("connections.{name}.credential: {}", e.message))?;
            }
            store.put_datasource(TENANT, name, &c.datasource(name), &actor).map_err(|e| format!("connections.{name}: {}", e.message))?;
        }
        Ok(Connections { store, reads: Mutex::new(BTreeMap::new()) })
    }

    /// The id and type of each connection in the store.
    pub fn served(&self) -> Result<Vec<Served>, String> {
        let all = self.store.list_datasources(TENANT).map_err(|e| e.message)?;
        Ok(all.into_iter().map(|d| Served { id: d.id, kind: d.kind.as_str().into() }).collect())
    }

    /// Runs a board query, recorded under `actor`.
    pub async fn run_query(&self, query: &Query, limits: RunLimits, actor: &Actor) -> Result<QueryResult, dashboard_core::Error> {
        let (body, values) = query.body();
        self.store.run_query(TENANT, &query.connection_id, &body, &values, limits, actor).await
    }

    /// The query kind of a connection: SQL, ODATA, SOQL or ODOO.
    pub fn kind(&self, name: &str) -> Option<&'static str> {
        self.store.get_datasource(TENANT, name).ok()??.kind.spec().operation
    }

    pub fn take_reads(&self) -> BTreeMap<(String, String), Read> {
        std::mem::take(&mut *self.reads.lock().unwrap_or_else(PoisonError::into_inner))
    }

    async fn export(&self, query: &RecipeQuery, target: &Path, max_rows: u64) -> Result<Export, Error> {
        let id = query.connection_id.as_str();
        let kind = self.kind(id).ok_or_else(|| Error::new("not_found", format!("La conexión {id} no está en la configuración o no lee filas")))?;
        let board: Query = serde_json::from_value(json!({ "connectionId": id, "kind": kind, "statement": query.text, "parameters": query.parameters }))
            .map_err(|e| Error::new("bad_recipe", format!("La consulta de la fuente no es válida: {e}")))?;
        let (body, values) = board.body();
        let limits = ExportLimits { max_rows, timeout: trama_prep::source::QUERY_TIMEOUT };
        let done = self.store.export_query(TENANT, id, &body, &values, target, limits, &Actor::agent(ACTOR, None)).await.map_err(|e| coded(e, id))?;
        let read = Read { rows: done.rows, bytes: tokio::fs::metadata(target).await.map(|m| m.len()).unwrap_or(0) };
        self.reads.lock().unwrap_or_else(PoisonError::into_inner).insert((id.to_string(), query.text.clone()), read);
        Ok(Export { columns: done.columns.into_iter().map(|(n, k)| (n, column_type(k))).collect(), rows: done.rows, cut: done.cut })
    }
}

fn column_type(k: ColumnKind) -> ColumnType {
    match k {
        ColumnKind::Text => ColumnType::Text,
        ColumnKind::Number => ColumnType::Number,
        ColumnKind::Integer => ColumnType::Integer,
        ColumnKind::Date => ColumnType::Date,
        ColumnKind::Datetime => ColumnType::Datetime,
        ColumnKind::Boolean => ColumnType::Boolean,
    }
}

/// Same codes as the desktop app's query sources.
fn coded(e: dashboard_core::Error, connection: &str) -> Error {
    let code = match (e.kind, e.stage) {
        (ErrorKind::Limit, Some(Stage::Timeout)) => "timeout",
        (ErrorKind::Busy, _) => "busy",
        (ErrorKind::NotFound, _) => "not_found",
        (ErrorKind::Inactive, _) => "inactive",
        (ErrorKind::Credential, _) | (_, Some(Stage::Auth | Stage::Credential)) => "credential",
        (_, Some(Stage::Dns | Stage::Tcp | Stage::Tls | Stage::Config)) => "connection",
        (ErrorKind::Upstream | ErrorKind::Limit, _) => "query",
        (ErrorKind::Storage, _) => "io",
        (ErrorKind::Unsupported, _) => "unsupported",
        _ => "bad_option",
    };
    let message = match (&e.detail, &e.code) {
        (Some(d), Some(c)) => format!("{connection}: {} ({c}): {d}", e.message),
        (Some(d), None) => format!("{connection}: {}: {d}", e.message),
        _ => format!("{connection}: {}", e.message),
    };
    Error::new(code, message)
}

/// The query source of `Prep`.
pub struct Source(pub Arc<Connections>);

impl QuerySource for Source {
    fn export<'a>(&'a self, query: &'a RecipeQuery, target: &'a Path, max_rows: u64, _: &'a Cancel) -> ExportFuture<'a> {
        Box::pin(self.0.export(query, target, max_rows))
    }
}
