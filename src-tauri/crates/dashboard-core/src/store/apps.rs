//! Runs, exports, tests and schema reads of the SAP, Salesforce and Odoo connections.

use super::{context, Store};
use crate::credentials::CredentialInput;
use crate::datasources::{DataSource, DataSourceKind};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{ColumnKind, Ndjson};
use crate::operations::OperationInput;
use crate::rest::{Auth, Cache, OAuth, Session, Sink};
use crate::run::{QueryResult, RunLimits};
use crate::salesforce;
use crate::sap;
use crate::schema::{self, Caps, Schema};
use crate::test_connection::ConnectionTest;
use reqwest::Url;
use std::time::Duration;

/// Bytes of one answer page of a run, before its rows are trimmed to the run's byte limit.
const RUN_PAGE_FACTOR: usize = 4;

#[derive(Default)]
pub(super) struct Caches {
    sap: Cache<sap::Metadata>,
    salesforce: Cache<salesforce::Describe>,
}

fn who(kind: DataSourceKind) -> &'static str {
    match kind {
        DataSourceKind::Salesforce => "Salesforce",
        DataSourceKind::Odoo => "Odoo",
        _ => "SAP",
    }
}

fn unsupported_credential(kind: DataSourceKind) -> Error {
    Error::new(ErrorKind::Credential, format!("This kind of credential cannot be used with {}", kind.spec().label)).at(Stage::Credential)
}

impl Store {
    /// How requests to `ds` authenticate, and the secrets to keep out of messages.
    fn app_auth(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> Result<(Auth<'_>, Vec<String>)> {
        let Some((reference, input)) = cred else {
            return Err(Error::new(ErrorKind::Credential, "The connection has no credential yet").at(Stage::Credential));
        };
        let headers = |raw: &str| match input.apply() {
            crate::credentials::Resolved::HttpAuth { headers, .. } => {
                let mut secrets: Vec<String> = headers.iter().map(|(_, v)| v.clone()).collect();
                secrets.push(raw.to_string());
                (Auth::Fixed(headers), secrets)
            }
            _ => (Auth::Fixed(Vec::new()), vec![raw.to_string()]),
        };
        match input {
            CredentialInput::Basic { password, .. } if ds.kind == DataSourceKind::SapOdata => Ok(headers(password)),
            CredentialInput::Bearer { token } => Ok(headers(token)),
            CredentialInput::OAuth2ClientCredentials { token_url, client_id, client_secret, scope, client_auth } => {
                let version = self.describe_credential(tenant, reference)?.map(|c| c.updated_at).unwrap_or_default();
                let oauth = OAuth {
                    cache: (!draft).then_some(&self.tokens),
                    key: context(tenant, reference),
                    version,
                    token_url: token_url.clone(),
                    client_id: client_id.clone(),
                    client_secret: client_secret.clone(),
                    scope: scope.clone(),
                    body_auth: client_auth.as_deref() == Some("body"),
                };
                Ok((Auth::OAuth(oauth), vec![client_secret.clone()]))
            }
            _ => Err(unsupported_credential(ds.kind)),
        }
    }

    fn app_session(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, timeout: Duration, draft: bool) -> Result<Session<'_>> {
        let target = Url::parse(&ds.target).map_err(|_| Error::invalid("The connection URL is not a URL").at(Stage::Config))?;
        let (auth, secrets) = self.app_auth(tenant, ds, cred, draft)?;
        Ok(Session::new(&self.http, auth, who(ds.kind), &target, timeout, secrets))
    }

    fn sap_conn(&self, tenant: &str, ds: &DataSource) -> Result<sap::Conn<'_>> {
        Ok(sap::Conn {
            target: Url::parse(&ds.target).map_err(|_| Error::invalid("The connection URL is not a URL").at(Stage::Config))?,
            client: ds.setting("sapClient").map(str::to_string),
            page_size: ds.page_size(),
            services: ds.list("services"),
            cache: &self.apps.sap,
            key: format!("{tenant}\n{}\n{}", ds.id, ds.updated_at),
        })
    }

    fn salesforce_conn(&self, tenant: &str, ds: &DataSource) -> Result<salesforce::Conn<'_>> {
        Ok(salesforce::Conn {
            target: Url::parse(&ds.target).map_err(|_| Error::invalid("The connection URL is not a URL").at(Stage::Config))?,
            version: ds.setting("apiVersion").unwrap_or(crate::registry::SALESFORCE_API_VERSION).to_string(),
            cache: &self.apps.salesforce,
            key: format!("{tenant}\n{}\n{}", ds.id, ds.updated_at),
        })
    }

    async fn app_read(&self, tenant: &str, ds: &DataSource, cx: &Session<'_>, op: &OperationInput, sink: &mut Sink<'_>, page_bytes: usize) -> Result<(Vec<(String, ColumnKind)>, bool)> {
        let statement = op.statement.as_deref().unwrap_or_default();
        match ds.kind {
            DataSourceKind::SapOdata => sap::read(cx, &self.sap_conn(tenant, ds)?, statement, sink, page_bytes).await,
            DataSourceKind::Salesforce => salesforce::read(cx, &self.salesforce_conn(tenant, ds)?, statement, sink, page_bytes).await,
            kind => Err(Error::new(ErrorKind::Unsupported, format!("{} cannot run here yet", kind.spec().label))),
        }
    }

    pub(super) async fn run_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: &OperationInput, limits: RunLimits) -> Result<QueryResult> {
        let cx = self.app_session(tenant, ds, cred, limits.timeout, false)?;
        let mut sink = Sink::run(limits);
        self.app_read(tenant, ds, &cx, op, &mut sink, limits.max_bytes.saturating_mul(RUN_PAGE_FACTOR)).await?;
        sink.result()
    }

    pub(super) async fn export_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: &OperationInput, out: &mut Ndjson, timeout: Duration) -> Result<(Vec<(String, ColumnKind)>, bool)> {
        let cx = self.app_session(tenant, ds, cred, timeout, false)?;
        let mut sink = Sink::Export(out);
        self.app_read(tenant, ds, &cx, op, &mut sink, crate::rest::EXPORT_PAGE_BYTES).await
    }

    pub(super) async fn test_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> ConnectionTest {
        let tested = async {
            let cx = self.app_session(tenant, ds, cred, self.test_timeout, draft)?;
            match ds.kind {
                DataSourceKind::SapOdata => sap::test(&cx, &self.sap_conn(tenant, ds)?).await,
                DataSourceKind::Salesforce => salesforce::test(&cx, &self.salesforce_conn(tenant, ds)?).await,
                kind => Err(Error::new(ErrorKind::Unsupported, format!("{} cannot be tested here yet", kind.spec().label))),
            }
        };
        match tested.await {
            Ok(message) => ConnectionTest::passed(&message),
            Err(e) => ConnectionTest::failed(&e),
        }
    }

    pub(super) async fn app_schema(&self, tenant: &str, ds: &DataSource, caps: Caps) -> Result<Schema> {
        let cred = self.credential_for(tenant, ds)?;
        self.check_reach(ds, cred.as_ref(), schema::SCHEMA_TIMEOUT).await?;
        let cx = self.app_session(tenant, ds, cred.as_ref(), schema::SCHEMA_TIMEOUT, false)?;
        match ds.kind {
            DataSourceKind::SapOdata => sap::schema(&cx, &self.sap_conn(tenant, ds)?, caps).await,
            DataSourceKind::Salesforce => salesforce::schema(&cx, &self.salesforce_conn(tenant, ds)?, caps).await,
            kind => Err(Error::new(ErrorKind::Unsupported, format!("{} connections have no schema here yet", kind.spec().label))),
        }
    }
}
