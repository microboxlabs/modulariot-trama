//! Datasources, credentials and stored operations of the MIOT dashboard
//! server, in process. Same JSON bodies, validation and SQLite tables as
//! `@microboxlabs/miot-dashboard-server`, plus database types, standalone
//! credentials and status; see CONTRACT.md.

pub mod audit;
mod bigquery;
mod cipher;
#[cfg(test)]
mod fake_http;
pub mod credentials;
pub mod datasources;
mod error;
pub mod export;
pub mod mapbox;
pub mod net;
mod oauth;
mod odoo;
pub mod operations;
mod parse;
pub mod platform;
mod pool;
pub mod project;
pub mod registry;
mod rest;
mod run;
mod salesforce;
mod sap;
pub mod schema;
mod sql;
mod store;
mod test_connection;

pub use audit::{Actor, Event, EventKind, Health, Problem, State, Subject};
pub use credentials::{CredentialKind, CredentialSummary};
pub use datasources::{DataSource, DataSourceKind, PoolSettings};
pub use pool::PoolState;
pub use error::{Error, ErrorKind, Stage};
pub use operations::{Operation, OperationKind, ParameterType};
pub use schema::Schema;
pub use run::{rows_within, shape, QueryResult, RunLimits, MAX_BYTES, MAX_COLUMNS, DEFAULT_TIMEOUT, MAX_CONCURRENT, MAX_GEOMETRY, MAX_PAGES, MAX_ROWS, MAX_TIMEOUT};
pub use store::{Store, DEFAULT_CONCURRENCY, MIN_KEY_LENGTH};
pub use test_connection::ConnectionTest;

pub(crate) fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
