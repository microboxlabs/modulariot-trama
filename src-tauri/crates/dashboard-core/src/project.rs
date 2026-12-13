//! The project connection: SQL on the tables the open project published. The app
//! runs it with its data engine; nothing here is stored.

use crate::datasources::{DataSource, DataSourceKind};

/// The id board queries use for the project connection.
pub const CONNECTION_ID: &str = "proyecto";

/// The connection as lists and activity records show it.
pub fn datasource() -> DataSource {
    DataSource {
        id: CONNECTION_ID.into(),
        name: "Datos del proyecto".into(),
        kind: DataSourceKind::Project,
        description: None,
        is_active: true,
        target: String::new(),
        credential_ref: None,
        settings: None,
        updated_at: crate::now(),
    }
}
