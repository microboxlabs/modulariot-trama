//! One dashboard server as Trama uses it: a `dashboard_core::Store` and the
//! tenant to act in. Bodies are the server's JSON; only summaries come back.

pub use dashboard_core::{CredentialSummary, DataSource, Error, ErrorKind};
use dashboard_core::{ConnectionTest, Operation, QueryResult, RunLimits, Store};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
pub struct DashboardClient {
    store: Arc<Store>,
    tenant: String,
}

impl DashboardClient {
    pub fn new(store: Arc<Store>, tenant: &str) -> Self {
        Self { store, tenant: tenant.into() }
    }

    pub fn datasources(&self) -> Result<Vec<DataSource>, Error> {
        self.store.list_datasources(&self.tenant)
    }

    pub fn datasource(&self, id: &str) -> Result<Option<DataSource>, Error> {
        self.store.get_datasource(&self.tenant, id)
    }

    pub fn create_datasource(&self, input: &Value) -> Result<DataSource, Error> {
        self.store.create_datasource(&self.tenant, input)
    }

    pub fn put_datasource(&self, id: &str, input: &Value) -> Result<DataSource, Error> {
        self.store.put_datasource(&self.tenant, id, input)
    }

    pub fn delete_datasource(&self, id: &str) -> Result<(), Error> {
        self.store.remove_datasource(&self.tenant, id)
    }

    pub async fn test_datasource(&self, id: &str) -> Result<ConnectionTest, Error> {
        self.store.test_datasource(&self.tenant, id).await
    }

    pub fn credentials(&self) -> Result<Vec<CredentialSummary>, Error> {
        self.store.list_credentials(&self.tenant)
    }

    /// `input` is a credential body, secret included. Only the summary comes back.
    pub fn put_credential(&self, reference: &str, input: &Value) -> Result<CredentialSummary, Error> {
        self.store.put_credential(&self.tenant, reference, input)
    }

    pub fn delete_credential(&self, reference: &str) -> Result<(), Error> {
        self.store.remove_credential(&self.tenant, reference)
    }

    pub fn operations(&self, connection: &str) -> Result<Vec<Operation>, Error> {
        self.store.list_operations(&self.tenant, connection)
    }

    /// Creates under a new id when `id` is `None`.
    pub fn save_operation(&self, connection: &str, id: Option<&str>, input: &Value) -> Result<Operation, Error> {
        match id {
            Some(id) => self.store.put_operation(&self.tenant, connection, id, input),
            None => self.store.create_operation(&self.tenant, connection, input),
        }
    }

    pub fn delete_operation(&self, connection: &str, id: &str) -> Result<(), Error> {
        self.store.remove_operation(&self.tenant, connection, id)
    }

    pub async fn run_operation(&self, connection: &str, id: &str, parameters: &Value) -> Result<QueryResult, Error> {
        self.store.run_operation(&self.tenant, connection, id, parameters, RunLimits::default()).await
    }
}
