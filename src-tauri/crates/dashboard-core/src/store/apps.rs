//! Runs, exports, tests and schema reads of the SAP, Salesforce and Odoo connections.

use super::{context, Store};
use crate::credentials::CredentialInput;
use crate::datasources::{DataSource, DataSourceKind};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{ColumnKind, Ndjson};
use crate::operations::OperationInput;
use crate::rest::{Auth, Cache, OAuth, Session, Sink};
use crate::odoo;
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
    odoo_fields: Cache<odoo::Fields>,
    odoo_uids: Cache<i64>,
}

struct AppConnection<'a> {
    tenant: &'a str,
    ds: &'a DataSource,
    cred: Option<&'a (String, CredentialInput)>,
}

fn who(kind: DataSourceKind) -> &'static str {
    match kind {
        DataSourceKind::Salesforce => "Salesforce",
        DataSourceKind::Odoo => "Odoo",
        _ => "SAP",
    }
}

fn target(ds: &DataSource) -> Result<Url> {
    Url::parse(&ds.target).map_err(|_| Error::invalid("The connection URL is not a URL").at(Stage::Config))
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
            CredentialInput::UsernamePassword { password, .. } if ds.kind == DataSourceKind::Odoo => {
                let headers = match odoo::Api::parse(ds.setting("api")) {
                    odoo::Api::Json2 => vec![("Authorization".to_string(), format!("bearer {password}"))],
                    odoo::Api::JsonRpc => Vec::new(),
                };
                Ok((Auth::Fixed(headers), vec![password.clone()]))
            }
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
        let target = target(ds)?;
        let (auth, secrets) = self.app_auth(tenant, ds, cred, draft)?;
        Ok(Session::new(&self.http, auth, who(ds.kind), &target, timeout, secrets))
    }

    fn sap_conn(&self, tenant: &str, ds: &DataSource) -> Result<sap::Conn<'_>> {
        Ok(sap::Conn {
            target: target(ds)?,
            client: ds.setting("sapClient").map(str::to_string),
            page_size: ds.page_size(),
            services: ds.list("services"),
            cache: &self.apps.sap,
            key: format!("{tenant}\n{}\n{}", ds.id, ds.updated_at),
        })
    }

    fn salesforce_conn(&self, tenant: &str, ds: &DataSource) -> Result<salesforce::Conn<'_>> {
        Ok(salesforce::Conn {
            target: target(ds)?,
            version: ds.setting("apiVersion").unwrap_or(crate::registry::SALESFORCE_API_VERSION).to_string(),
            cache: &self.apps.salesforce,
            key: format!("{tenant}\n{}\n{}", ds.id, ds.updated_at),
        })
    }

    /// `draft`: a connection being tested before it is saved, whose user id is not cached.
    fn odoo_conn(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> Result<odoo::Conn<'_>> {
        let Some((reference, CredentialInput::UsernamePassword { username, password })) = cred else {
            return Err(unsupported_credential(ds.kind));
        };
        let key = format!("{tenant}\n{}\n{}", ds.id, ds.updated_at);
        let uid_key = match draft {
            true => None,
            false => {
                let version = self.describe_credential(tenant, reference)?.map(|c| c.updated_at).unwrap_or_default();
                Some(format!("{key}\n{reference}\n{version}"))
            }
        };
        Ok(odoo::Conn {
            target: target(ds)?,
            database: ds.setting("database").unwrap_or_default().to_string(),
            api: odoo::Api::parse(ds.setting("api")),
            login: username.clone(),
            api_key: password.clone(),
            fields: &self.apps.odoo_fields,
            uids: &self.apps.odoo_uids,
            key,
            uid_key,
        })
    }

    async fn app_read(&self, app: AppConnection<'_>, cx: &Session<'_>, op: &OperationInput, sink: &mut Sink<'_>, page_bytes: usize) -> Result<(Vec<(String, ColumnKind)>, bool)> {
        let AppConnection { tenant, ds, cred } = app;
        let statement = op.statement.as_deref().unwrap_or_default();
        match ds.kind {
            DataSourceKind::SapOdata => sap::read(cx, &self.sap_conn(tenant, ds)?, statement, sink, page_bytes).await,
            DataSourceKind::Salesforce => salesforce::read(cx, &self.salesforce_conn(tenant, ds)?, statement, sink, page_bytes).await,
            DataSourceKind::Odoo => odoo::read(cx, &self.odoo_conn(tenant, ds, cred, false)?, statement, sink, page_bytes).await,
            kind => Err(Error::new(ErrorKind::Unsupported, format!("{} cannot run here yet", kind.spec().label))),
        }
    }

    pub(super) async fn run_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: &OperationInput, limits: RunLimits) -> Result<QueryResult> {
        let cx = self.app_session(tenant, ds, cred, limits.timeout, false)?;
        let mut sink = Sink::run(limits);
        self.app_read(AppConnection { tenant, ds, cred }, &cx, op, &mut sink, limits.max_bytes.saturating_mul(RUN_PAGE_FACTOR)).await?;
        sink.result()
    }

    pub(super) async fn export_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: &OperationInput, out: &mut Ndjson, timeout: Duration) -> Result<(Vec<(String, ColumnKind)>, bool)> {
        let cx = self.app_session(tenant, ds, cred, timeout, false)?;
        let mut sink = Sink::Export(out);
        self.app_read(AppConnection { tenant, ds, cred }, &cx, op, &mut sink, crate::rest::EXPORT_PAGE_BYTES).await
    }

    pub(super) async fn test_app(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> ConnectionTest {
        let tested = async {
            let cx = self.app_session(tenant, ds, cred, self.test_timeout, draft)?;
            match ds.kind {
                DataSourceKind::SapOdata => sap::test(&cx, &self.sap_conn(tenant, ds)?).await,
                DataSourceKind::Salesforce => salesforce::test(&cx, &self.salesforce_conn(tenant, ds)?).await,
                DataSourceKind::Odoo => odoo::test(&cx, &self.odoo_conn(tenant, ds, cred, draft)?).await,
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
            DataSourceKind::Odoo => odoo::schema(&cx, &self.odoo_conn(tenant, ds, cred.as_ref(), false)?, caps).await,
            kind => Err(Error::new(ErrorKind::Unsupported, format!("{} connections have no schema here yet", kind.spec().label))),
        }
    }
}
