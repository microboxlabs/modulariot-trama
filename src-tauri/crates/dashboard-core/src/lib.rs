//! Datasources, credentials and stored operations of the MIOT dashboard
//! server, in process. Same JSON bodies, validation and SQLite tables as
//! `@microboxlabs/miot-dashboard-server`; operations are described in CONTRACT.md.

mod cipher;
pub mod credentials;
pub mod datasources;
mod error;
mod net;
pub mod operations;
mod parse;
mod run;
mod store;
mod test_connection;

pub use credentials::{CredentialKind, CredentialSummary};
pub use datasources::{DataSource, DataSourceKind};
pub use error::{Error, ErrorKind};
pub use operations::{Operation, ParameterType};
pub use run::{QueryResult, RunLimits, MAX_BYTES, MAX_COLUMNS, MAX_CONCURRENT, MAX_ROWS, MAX_TIMEOUT};
pub use store::{Store, MIN_KEY_LENGTH};
pub use test_connection::ConnectionTest;

pub(crate) fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
