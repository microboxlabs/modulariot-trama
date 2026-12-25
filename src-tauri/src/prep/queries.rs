//! Query sources: the board query that feeds a source, exported through the local
//! dashboard store with the connection's credentials, pool, read-only transaction and
//! audit record. SQL, SAP, Salesforce and Odoo connections feed sources; ModularIoT, PostgREST
//! (HTTP) and project queries cannot.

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

/// Query kinds whose rows `export_query` streams to a file.
const EXPORT_KINDS: &[&str] = &["SQL", "ODATA", "SOQL", "ODOO"];
const EXPORTING: &str = "SQL, SAP, Salesforce and Odoo";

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
            return Err(Error::new("http_source", format!("A ModularIoT query cannot feed a source: its rows come over HTTP, and only {EXPORTING} connections export rows")));
        }
        if id == PROJECT_ID {
            return Err(Error::new("project_source", "A query on Datos del proyecto cannot feed a source: the project's tables are already prepared data"));
        }
        let client = (self.client)().map_err(|e| Error::new("io", e))?;
        let ds = client.datasource(id).map_err(|e| coded(e, id))?.ok_or_else(|| Error::new("not_found", format!("Connection {id} does not exist on this computer")))?;
        let kind = match ds.kind.spec().operation {
            Some(k) if EXPORT_KINDS.contains(&k) => k,
            _ => return Err(Error::new("http_source", format!("A query on {} cannot feed a source: its rows come over HTTP, and only {EXPORTING} connections export rows", ds.name))),
        };
        let parameters: Vec<Parameter> = serde_json::from_value(Value::Array(query.parameters.clone())).map_err(|e| Error::new("bad_recipe", format!("The parameters of the query are not valid: {e}")))?;
        let board = Query { connection_id: id.into(), kind: kind.into(), statement: Some(query.text.clone()), path: None, rows: None, paging: None, parameters, title: None, scope: None };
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

#[cfg(test)]
mod tests {
    use super::Queries;
    use crate::dashboard::client::Actor;
    use crate::dashboard::connections::{self, CredentialChange, SaveInput};
    use serde_json::{json, Value};
    use trama_prep::{Cancel, ColumnType, QuerySource, RecipeQuery};

    const DEMO: &str = "demo-secret";

    fn mocks_on() -> bool {
        let on = std::env::var("TRAMA_TEST_MOCKS").as_deref() == Ok("1");
        if !on {
            eprintln!("skipped: start mocks/run.sh and set TRAMA_TEST_MOCKS=1");
        }
        on
    }

    /// Saves a connection to a simulator of `mocks/run.sh` and exports `text` from it.
    async fn export(kind: &str, target: &str, settings: Value, credential: Value, text: &str) -> trama_prep::Export {
        let dir = tempfile::tempdir().unwrap();
        let d = crate::live::tests::store(dir.path());
        let input = SaveInput {
            id: None,
            name: kind.into(),
            kind: kind.into(),
            description: None,
            is_active: true,
            target: Some(target.into()),
            settings: settings.as_object().cloned(),
            credential: CredentialChange::Set { value: credential, name: None },
        };
        let id = connections::save(&d.client("local").unwrap(), &d.local.guard(), input, &Actor::person()).unwrap().datasource.id;
        let q = Queries::new(move || d.client("local"));
        let query = RecipeQuery { connection_id: id, text: text.into(), parameters: vec![] };
        q.export(&query, &dir.path().join("rows.ndjson"), 10_000, &Cancel::default()).await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_sap_query_feeds_a_source() {
        if !mocks_on() {
            return;
        }
        let credential = json!({ "kind": "BASIC", "username": "TRAMA_DEMO", "password": DEMO });
        let text = "API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder,TotalNetAmount&$top=1500";
        let done = export("SAP_ODATA", "http://127.0.0.1:18082/sap/opu/odata/sap/", json!({ "sapClient": "100" }), credential, text).await;
        assert_eq!((done.rows, done.cut), (1500, false));
        assert_eq!(done.columns, [("SalesOrder".to_string(), ColumnType::Text), ("TotalNetAmount".to_string(), ColumnType::Number)]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_salesforce_query_feeds_a_source() {
        if !mocks_on() {
            return;
        }
        let credential = json!({ "kind": "OAUTH2_CLIENT_CREDENTIALS", "tokenUrl": "http://127.0.0.1:18081/services/oauth2/token", "clientId": "trama-demo", "clientSecret": DEMO });
        let done = export("SALESFORCE", "http://127.0.0.1:18081", json!({ "apiVersion": "62.0" }), credential, "SELECT Id, Amount, Account.Name FROM Opportunity LIMIT 2500").await;
        assert_eq!((done.rows, done.cut), (2500, false));
        let columns = [("Id", ColumnType::Text), ("Amount", ColumnType::Number), ("Account.Name", ColumnType::Text)].map(|(n, t)| (n.to_string(), t));
        assert_eq!(done.columns, columns);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_odoo_query_feeds_a_source() {
        if !mocks_on() {
            return;
        }
        let credential = json!({ "kind": "USERNAME_PASSWORD", "username": "demo@example.com", "password": DEMO });
        let text = r#"{"model": "sale.order.line", "fields": ["order_id", "price_subtotal"], "limit": 2500}"#;
        let done = export("ODOO", "http://127.0.0.1:18083", json!({ "database": "demo", "api": "json2" }), credential, text).await;
        assert_eq!((done.rows, done.cut), (2500, false));
        let columns = [("id", ColumnType::Integer), ("order_id", ColumnType::Integer), ("order_id.name", ColumnType::Text), ("price_subtotal", ColumnType::Number)].map(|(n, t)| (n.to_string(), t));
        assert_eq!(done.columns, columns);
    }
}
