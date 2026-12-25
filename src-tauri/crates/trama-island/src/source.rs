//! The island's connections: an in-memory `dashboard-core` store. The preparation exports
//! through it as the desktop app does, and the board-server runner runs board queries on it.

use dashboard_core::export::{ColumnKind, ExportLimits};
use dashboard_core::{Actor, ErrorKind, QueryResult, RunLimits, Stage, Store};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use trama_board::document::is_id;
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

    /// The server the connection reads, without port; `None` for a file.
    pub fn host(&self) -> Option<String> {
        if let Some(h) = self.settings.as_ref().and_then(|s| s.get("host")).and_then(Value::as_str).filter(|h| !h.is_empty()) {
            return Some(h.to_string());
        }
        if self.kind == "SQLITE" {
            return None;
        }
        let target = self.target.as_deref().map(str::trim).filter(|t| !t.is_empty())?;
        if let Ok(url) = reqwest::Url::parse(target) {
            if let Some(h) = url.host_str() {
                return Some(h.to_string());
            }
        }
        target.split([':', '/']).next().filter(|h| !h.is_empty()).map(str::to_string)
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
}

fn random_key() -> String {
    (0..4).map(|_| format!("{:016x}", std::collections::hash_map::RandomState::new().build_hasher().finish())).collect()
}

impl Connections {
    /// An empty store that runs up to `runs` queries at once.
    pub fn new(runs: usize) -> Result<Connections, String> {
        let mut store = Store::open_in_memory(&random_key()).map_err(|e| e.message)?;
        store.use_proxy_from_env().map_err(|e| e.message)?;
        store.set_max_running(runs);
        Ok(Connections { store })
    }

    pub fn add(&self, spec: &Spec) -> Result<(), String> {
        let actor = Actor::agent(ACTOR, None);
        if let Some(body) = &spec.credential {
            self.store.put_credential(TENANT, &spec.name, body, &actor).map_err(|e| format!("credencial: {}", e.message))?;
        }
        self.store.put_datasource(TENANT, &spec.name, &spec.datasource(), &actor).map(|_| ()).map_err(|e| e.message)
    }

    pub fn has(&self, name: &str) -> bool {
        self.store.get_datasource(TENANT, name).ok().flatten().is_some()
    }

    /// The type of a connection, as `POSTGRESQL`.
    pub fn type_name(&self, name: &str) -> Option<String> {
        Some(self.store.get_datasource(TENANT, name).ok()??.kind.as_str().to_string())
    }

    /// The connections a runner can serve: those that read rows, with a valid Trama id.
    pub fn served(&self) -> Vec<Served> {
        let all = self.store.list_datasources(TENANT).unwrap_or_default();
        all.into_iter().filter(|d| d.kind.spec().operation.is_some() && is_id(&d.id)).map(|d| Served { id: d.id, kind: d.kind.as_str().into() }).collect()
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

    async fn export(&self, query: &RecipeQuery, target: &Path, max_rows: u64) -> Result<(Export, Read), Error> {
        let id = query.connection_id.as_str();
        let kind = self.kind(id).ok_or_else(|| Error::new("not_found", format!("La conexión {id} no está en la isla o no lee filas")))?;
        let board: Query = serde_json::from_value(json!({ "connectionId": id, "kind": kind, "statement": query.text, "parameters": query.parameters }))
            .map_err(|e| Error::new("bad_recipe", format!("La consulta de la fuente no es válida: {e}")))?;
        let (body, values) = board.body();
        let limits = ExportLimits { max_rows, timeout: trama_prep::source::QUERY_TIMEOUT };
        let done = self.store.export_query(TENANT, id, &body, &values, target, limits, &Actor::agent(ACTOR, None)).await.map_err(|e| coded(e, id))?;
        let read = Read { rows: done.rows, bytes: tokio::fs::metadata(target).await.map(|m| m.len()).unwrap_or(0) };
        Ok((Export { columns: done.columns.into_iter().map(|(n, k)| (n, column_type(k))).collect(), rows: done.rows, cut: done.cut }, read))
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

/// The connections in use; the agent puts new ones when a plan arrives.
pub type Catalog = Arc<RwLock<Arc<Connections>>>;

pub fn current(catalog: &Catalog) -> Arc<Connections> {
    catalog.read().unwrap_or_else(PoisonError::into_inner).clone()
}

/// The query source of `Prep`: it exports through the current connections and keeps what each
/// query read, by connection and statement.
pub struct Source {
    catalog: Catalog,
    reads: Mutex<BTreeMap<(String, String), Read>>,
}

impl Source {
    pub fn new(connections: Arc<Connections>) -> Source {
        Source { catalog: Arc::new(RwLock::new(connections)), reads: Mutex::new(BTreeMap::new()) }
    }

    pub fn catalog(&self) -> Catalog {
        self.catalog.clone()
    }

    pub fn set(&self, connections: Arc<Connections>) {
        *self.catalog.write().unwrap_or_else(PoisonError::into_inner) = connections;
    }

    /// Takes what these queries read.
    pub fn take(&self, queries: &[(String, String)]) -> BTreeMap<(String, String), Read> {
        let mut reads = self.reads.lock().unwrap_or_else(PoisonError::into_inner);
        queries.iter().filter_map(|k| reads.remove(k).map(|r| (k.clone(), r))).collect()
    }
}

impl QuerySource for Source {
    fn export<'a>(&'a self, query: &'a RecipeQuery, target: &'a Path, max_rows: u64, _: &'a Cancel) -> ExportFuture<'a> {
        Box::pin(async move {
            let (export, read) = current(&self.catalog).export(query, target, max_rows).await?;
            self.reads.lock().unwrap_or_else(PoisonError::into_inner).insert((query.connection_id.clone(), query.text.clone()), read);
            Ok(export)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(kind: &str, target: Option<&str>, settings: Value) -> Spec {
        Spec { name: "c".into(), kind: kind.into(), target: target.map(str::to_string), settings: Some(settings), credential: None }
    }

    #[test]
    fn the_host_comes_from_the_settings_or_the_target() {
        assert_eq!(spec("POSTGRESQL", Some("db.local:5432/ventas"), json!({ "host": "db.local", "port": 5432 })).host().as_deref(), Some("db.local"));
        assert_eq!(spec("POSTGRESQL", Some("db.local:5432/ventas"), json!({})).host().as_deref(), Some("db.local"));
        assert_eq!(spec("SAP_ODATA", Some("https://sap.example.com:44300/sap/opu/odata/sap/"), json!({ "sapClient": "100" })).host().as_deref(), Some("sap.example.com"));
        assert_eq!(spec("SQLITE", Some("/datos/bodega.db"), json!({ "path": "/datos/bodega.db" })).host(), None);
        assert_eq!(spec("BIGQUERY", None, json!({})).host(), None);
        assert_eq!(spec("POSTGREST", Some("https://api.example.com"), json!({})).datasource(), json!({ "name": "c", "type": "POSTGREST", "isActive": true, "target": "https://api.example.com" }));
    }

    #[test]
    fn a_store_takes_specs_and_serves_the_ones_that_read_rows() {
        let c = Connections::new(4).unwrap();
        c.add(&spec("SQLITE", None, json!({ "path": "/datos/bodega.db" }))).unwrap();
        assert!(c.has("c"));
        assert_eq!(c.type_name("c").as_deref(), Some("SQLITE"));
        assert_eq!(c.kind("c"), Some("SQL"));
        assert_eq!(c.served(), [Served { id: "c".into(), kind: "SQLITE".into() }]);
        let bad = Spec { name: "mala".into(), ..spec("SQLITE", None, json!({})) };
        assert!(c.add(&bad).is_err());
        assert!(!c.has("mala"));
        let spaced = Spec { name: "mi conexión".into(), ..spec("SQLITE", None, json!({ "path": "/datos/otra.db" })) };
        c.add(&spaced).unwrap();
        assert_eq!(c.served().len(), 1, "an id Trama cannot route is not served");
    }
}
