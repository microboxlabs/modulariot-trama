//! Query sources: the board query that feeds a source, exported through the local
//! dashboard store with the connection's credentials, pool, read-only transaction and
//! audit record. ModularIoT (HTTP) and project queries cannot feed a source.

use crate::dashboard::client::{Actor, DashboardClient};
use dashboard_core::export::{ColumnKind, ExportLimits};
use dashboard_core::platform::CONNECTION_ID as PLATFORM_ID;
use dashboard_core::project::CONNECTION_ID as PROJECT_ID;
use dashboard_core::{ErrorKind, Stage};
use serde_json::Value;
use std::path::Path;
use trama_board::live::{Parameter, Query};
use trama_prep::{Cancel, ColumnType, Error, Export, ExportFuture, QuerySource, RecipeQuery};

const ACTOR: &str = "Preparación de datos";

type Client = Box<dyn Fn() -> Result<DashboardClient, String> + Send + Sync>;

pub struct Queries {
    client: Client,
    max_rows: u64,
}

impl Queries {
    pub fn new(client: impl Fn() -> Result<DashboardClient, String> + Send + Sync + 'static) -> Self {
        Self { client: Box::new(client), max_rows: u64::MAX }
    }

    /// Stops every export at `max_rows`, below the engine's own limit.
    #[cfg(test)]
    pub fn with_max_rows(mut self, max_rows: u64) -> Self {
        self.max_rows = max_rows;
        self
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

/// A store error as a coded error; the message carries the engine's own text, secrets already removed.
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
        (Some(d), Some(c)) => format!("{} ({c}): {d}", e.message),
        (Some(d), None) => format!("{}: {d}", e.message),
        _ => e.message.clone(),
    };
    Error::new(code, if code == "not_found" { format!("Connection {connection} does not exist on this computer") } else { message })
}

impl Queries {
    async fn run(&self, query: &RecipeQuery, target: &Path, max_rows: u64) -> Result<Export, Error> {
        let id = query.connection_id.as_str();
        if id == PLATFORM_ID {
            return Err(Error::new("http_source", "A ModularIoT query cannot feed a source: its rows come over HTTP, and only SQL connections export rows"));
        }
        if id == PROJECT_ID {
            return Err(Error::new("project_source", "A query on Datos del proyecto cannot feed a source: the project's tables are already prepared data"));
        }
        let client = (self.client)().map_err(|e| Error::new("io", e))?;
        let ds = client.datasource(id).map_err(|e| coded(e, id))?.ok_or_else(|| Error::new("not_found", format!("Connection {id} does not exist on this computer")))?;
        if ds.kind.spec().operation != Some("SQL") {
            return Err(Error::new("http_source", format!("A query on {} cannot feed a source: its rows come over HTTP, and only SQL connections export rows", ds.name)));
        }
        let parameters: Vec<Parameter> = serde_json::from_value(Value::Array(query.parameters.clone())).map_err(|e| Error::new("bad_recipe", format!("The parameters of the query are not valid: {e}")))?;
        let board = Query { connection_id: id.into(), kind: "SQL".into(), statement: Some(query.text.clone()), path: None, rows: None, paging: None, parameters, title: None, scope: None };
        let (body, values) = board.body();
        let limits = ExportLimits { max_rows: max_rows.min(self.max_rows), timeout: trama_prep::source::QUERY_TIMEOUT };
        let done = client.export_query(id, &body, &values, target, limits, &Actor::agent(ACTOR, None)).await.map_err(|e| coded(e, id))?;
        Ok(Export { columns: done.columns.into_iter().map(|(n, k)| (n, column_type(k))).collect(), rows: done.rows, cut: done.cut })
    }
}

/// Cancelling drops the export: its database connection is closed, its SQLite statement
/// interrupted and its BigQuery job cancelled.
impl QuerySource for Queries {
    fn export<'a>(&'a self, query: &'a RecipeQuery, target: &'a Path, max_rows: u64, _: &'a Cancel) -> ExportFuture<'a> {
        Box::pin(self.run(query, target, max_rows))
    }
}
