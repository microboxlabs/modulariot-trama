//! One dashboard server as Trama uses it: a `dashboard_core::Store` and the
//! tenant to act in. Bodies are the server's JSON; only summaries come back.

pub use dashboard_core::{Actor, CredentialSummary, DataSource, Error, ErrorKind};
use super::platform::{Platform, SessionView};
use dashboard_core::platform::{self as miot, CONNECTION_ID};
use dashboard_core::{ConnectionTest, Event, Health, Operation, PoolState, QueryResult, RunLimits, Schema, Store, Subject};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone)]
pub struct DashboardClient {
    store: Arc<Store>,
    tenant: String,
    /// `local` or `remote`, shown next to every object of this server.
    pub origin: &'static str,
    platform: Option<Arc<Platform>>,
}

impl DashboardClient {
    pub fn new(store: Arc<Store>, tenant: &str, origin: &'static str) -> Self {
        Self { store, tenant: tenant.into(), origin, platform: None }
    }

    pub fn with_platform(mut self, platform: Arc<Platform>) -> Self {
        self.platform = Some(platform);
        self
    }

    /// The ModularIoT platform, when the app has one.
    fn platform(&self) -> Option<&Platform> {
        self.platform.as_deref().filter(|p| p.configured())
    }

    /// The ModularIoT connection's session state; `None` when the app has no platform.
    pub fn platform_view(&self) -> Option<SessionView> {
        self.platform()?.view()
    }

    pub fn platform_target(&self) -> String {
        self.platform().map(Platform::target).unwrap_or_default()
    }

    /// Runs a query on the ModularIoT connection. With `expected`, only while that organisation is still the active one.
    pub async fn run_platform_query(&self, query: &Value, parameters: &Value, limits: RunLimits, actor: &Actor, expected: Option<Option<&str>>) -> Result<QueryResult, Error> {
        let Some(platform) = self.platform() else { return Err(Error::not_found("Datasource not found")) };
        let session = platform.session();
        if let Some(want) = expected {
            if session.as_ref().map(|s| s.organization()) != want {
                return Err(miot::no_session());
            }
        }
        let result = self.store.run_platform_query(&self.tenant, session.as_ref(), &platform.target(), query, parameters, limits, actor).await;
        if let (Err(e), Some(s)) = (&result, &session) {
            if e.kind == ErrorKind::Credential && e.status == Some(401) {
                platform.expire(s);
            }
        }
        result
    }

    pub fn datasources(&self) -> Result<Vec<DataSource>, Error> {
        self.store.list_datasources(&self.tenant)
    }

    /// The public Mapbox token; only the map view of the app's own webview asks for it.
    pub fn mapbox_token(&self) -> Result<Option<String>, Error> {
        self.store.mapbox_token(&self.tenant)
    }

    pub fn datasource(&self, id: &str) -> Result<Option<DataSource>, Error> {
        if id == CONNECTION_ID {
            return Ok(self.platform().map(|p| miot::datasource(&p.target())));
        }
        self.store.get_datasource(&self.tenant, id)
    }

    pub fn create_datasource(&self, input: &Value, actor: &Actor) -> Result<DataSource, Error> {
        self.store.create_datasource(&self.tenant, input, actor)
    }

    pub fn put_datasource(&self, id: &str, input: &Value, actor: &Actor) -> Result<DataSource, Error> {
        self.store.put_datasource(&self.tenant, id, input, actor)
    }

    pub fn delete_datasource(&self, id: &str) -> Result<(), Error> {
        self.store.remove_datasource(&self.tenant, id)
    }

    pub async fn test_datasource(&self, id: &str, actor: &Actor) -> Result<ConnectionTest, Error> {
        self.store.test_datasource(&self.tenant, id, actor).await
    }

    pub async fn test_draft(&self, body: &Value, credential: &Value) -> Result<ConnectionTest, Error> {
        self.store.test_draft(&self.tenant, body, credential).await
    }

    pub fn credentials(&self) -> Result<Vec<CredentialSummary>, Error> {
        self.store.list_credentials(&self.tenant)
    }

    pub fn credential(&self, reference: &str) -> Result<Option<CredentialSummary>, Error> {
        self.store.describe_credential(&self.tenant, reference)
    }

    /// `input` is a credential body, secret included. Only the summary comes back.
    /// The credential with its secret fields, only for a publish the person confirmed.
    pub fn export_credential(&self, reference: &str) -> Result<Option<Value>, Error> {
        self.store.export_credential(&self.tenant, reference)
    }

    pub fn put_credential(&self, reference: &str, input: &Value, actor: &Actor) -> Result<CredentialSummary, Error> {
        self.store.put_credential(&self.tenant, reference, input, actor)
    }

    pub fn delete_credential(&self, reference: &str) -> Result<(), Error> {
        self.store.remove_credential(&self.tenant, reference)
    }

    pub async fn test_credential(&self, reference: &str, actor: &Actor) -> Result<ConnectionTest, Error> {
        self.store.test_credential(&self.tenant, reference, actor).await
    }

    pub fn pool_state(&self, id: &str) -> Option<PoolState> {
        self.store.pool_state(&self.tenant, id)
    }

    pub fn concurrency(&self, id: &str) -> usize {
        self.store.concurrency(&self.tenant, id)
    }

    pub fn min_refresh_seconds(&self, id: &str) -> u64 {
        self.store.min_refresh_seconds(&self.tenant, id)
    }

    pub async fn close_pools(&self) {
        self.store.close_pools().await;
    }

    pub fn health_all(&self, subject: Subject) -> Result<std::collections::HashMap<String, Health>, Error> {
        self.store.health_all(&self.tenant, subject)
    }

    pub fn activity(&self, subject: Subject, id: &str) -> Result<Vec<Event>, Error> {
        self.store.activity(&self.tenant, subject, id)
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

    pub async fn run_operation(&self, connection: &str, id: &str, parameters: &Value, actor: &Actor) -> Result<QueryResult, Error> {
        self.store.run_operation(&self.tenant, connection, id, parameters, RunLimits::default(), actor).await
    }

    /// `query` is a query body: kind, statement or path, declared parameters and an optional title.
    pub async fn run_query(&self, connection: &str, query: &Value, parameters: &Value, limits: RunLimits, actor: &Actor) -> Result<QueryResult, Error> {
        if connection == CONNECTION_ID {
            return self.run_platform_query(query, parameters, limits, actor, None).await;
        }
        self.store.run_query(&self.tenant, connection, query, parameters, limits, actor).await
    }

    /// Tables, views and columns of a SQL connection; cached unless `refresh`.
    pub async fn schema(&self, connection: &str, refresh: bool, actor: &Actor) -> Result<Arc<Schema>, Error> {
        self.store.connection_schema(&self.tenant, connection, refresh, actor).await
    }
}
