//! SQLite storage. `datasources` and `datasource_credentials` keep the
//! server's columns, so rows copy across; later columns and tables are added
//! by `migrate` on open.

use crate::audit::{self, Actor, Event, EventKind, Health, Outcome, Subject};
use crate::bigquery::{self, BigQuery};
use crate::cipher::{Cipher, VERSION};
use crate::credentials::{self, CredentialInput, CredentialKind, CredentialSummary, Resolved};
use crate::datasources::{self, normalize_settings, DataSource, DataSourceKind};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::export::{ExportLimits, Exported, Ndjson};
use crate::oauth::{self, TokenCache};
use crate::operations::{self, Operation, OperationInput, OperationKind};
use crate::parse::is_operation_id;
use crate::net::{check_host, url_host, AddressPolicy, PolicyResolver};
use crate::platform;
use crate::pool::{PoolState, Pools};
use crate::registry::{self, TestKind};
use crate::run::{self, QueryResult, RunLimits, MAX_CONCURRENT};
use crate::schema::{self, Caps, Schema};
use crate::sql::{self, Engine, Login, Statement};
use crate::test_connection::{self, ConnectionTest};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::AtomicU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

mod apps;

pub const MIN_KEY_LENGTH: usize = 32;
pub const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS datasources (
  tenant_id      TEXT NOT NULL,
  id             TEXT NOT NULL,
  name           TEXT NOT NULL,
  type           TEXT NOT NULL,
  description    TEXT,
  is_active      INTEGER NOT NULL,
  target         TEXT NOT NULL,
  credential_ref TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS datasource_credentials (
  tenant_id   TEXT NOT NULL,
  ref         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  ciphertext  TEXT,
  preview     TEXT,
  key_version INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (tenant_id, ref)
);
CREATE TABLE IF NOT EXISTS datasource_operations (
  tenant_id     TEXT NOT NULL,
  datasource_id TEXT NOT NULL,
  id            TEXT NOT NULL,
  body          TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (tenant_id, datasource_id, id)
);
";

/// Version 1: datasource settings, credential names and public fields, status and activity.
const V1: &str = "
ALTER TABLE datasources ADD COLUMN settings TEXT;
ALTER TABLE datasource_credentials ADD COLUMN name TEXT;
ALTER TABLE datasource_credentials ADD COLUMN public_fields TEXT;
";

const DS_COLUMNS: &str = "id, name, type, description, is_active, target, credential_ref, updated_at, settings";
const CRED_COLUMNS: &str = "ref, kind, preview, updated_at, name, public_fields";

pub struct Store {
    db: Mutex<Connection>,
    cipher: Cipher,
    http: reqwest::Client,
    running: Semaphore,
    test_timeout: Duration,
    tokens: TokenCache,
    schemas: Mutex<HashMap<(String, String), (Instant, Arc<Schema>)>>,
    schema_caps: Caps,
    pools: Pools,
    policy: Option<AddressPolicy>,
    bigquery: BigQuery,
    apps: apps::Caches,
}

pub const SCHEMA_TTL: Duration = Duration::from_secs(600);

fn context(tenant: &str, reference: &str) -> String {
    serde_json::to_string(&[tenant, reference]).expect("strings serialize")
}

fn datasource(row: &Row) -> rusqlite::Result<DataSource> {
    let kind = DataSourceKind::parse(&row.get::<_, String>(2)?).unwrap_or(DataSourceKind::Postgrest);
    let settings: Option<String> = row.get(8)?;
    let mut settings: Option<Map<String, Value>> = settings.and_then(|s| serde_json::from_str(&s).ok());
    if let Some(s) = settings.as_mut() {
        normalize_settings(kind, s);
    }
    Ok(DataSource {
        id: row.get(0)?,
        name: row.get(1)?,
        kind,
        description: row.get(3)?,
        is_active: row.get::<_, i64>(4)? != 0,
        target: row.get(5)?,
        credential_ref: row.get(6)?,
        updated_at: row.get(7)?,
        settings,
    })
}

fn summary(row: &Row) -> rusqlite::Result<CredentialSummary> {
    let kind: String = row.get(1)?;
    let reference: String = row.get(0)?;
    let name: Option<String> = row.get(4)?;
    let fields: Option<String> = row.get(5)?;
    Ok(CredentialSummary {
        name: name.unwrap_or_else(|| reference.clone()),
        reference,
        kind: CredentialKind::parse(&kind).unwrap_or(CredentialKind::None),
        preview: row.get(2)?,
        updated_at: row.get(3)?,
        fields: fields.and_then(|f| serde_json::from_str(&f).ok()).unwrap_or_default(),
        health: None,
    })
}

/// Whether an error says the subject itself could not be reached or entered.
fn reachable_after(e: &Error) -> Option<bool> {
    match e.stage? {
        Stage::Dns | Stage::Tcp | Stage::Tls | Stage::Auth | Stage::Config | Stage::Credential => Some(false),
        Stage::Http | Stage::Query | Stage::Limit | Stage::Timeout => Some(true),
    }
}

/// Runs per connection when it has no pool setting.
pub const DEFAULT_CONCURRENCY: usize = registry::POOL_MAX.1 as usize;
/// Runs at once on one SAP, Salesforce or Odoo connection.
const APP_CONCURRENCY: usize = 4;

fn migrate(db: &mut Connection, cipher: &Cipher) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }
    let tx = db.transaction()?;
    tx.execute_batch(V1)?;
    tx.execute_batch(audit::SCHEMA)?;
    let creds: Vec<(String, String, Option<String>)> = {
        let mut stmt = tx.prepare("SELECT tenant_id, ref, ciphertext FROM datasource_credentials")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (tenant, reference, sealed) in creds {
        let owner: Option<String> = tx
            .query_row(
                "SELECT name FROM datasources WHERE tenant_id = ?1 AND credential_ref = ?2 ORDER BY name LIMIT 1",
                [&tenant, &reference],
                |r| r.get(0),
            )
            .optional()?;
        let name = owner.map_or_else(|| reference.clone(), |n| format!("Credencial de {n}"));
        let fields = sealed
            .and_then(|s| cipher.decrypt(&s, &context(&tenant, &reference)).ok())
            .and_then(|plain| serde_json::from_str::<CredentialInput>(&plain).ok())
            .map(|input| serde_json::to_string(&input.public_fields()).unwrap_or_default());
        tx.execute(
            "UPDATE datasource_credentials SET name = ?3, public_fields = ?4 WHERE tenant_id = ?1 AND ref = ?2",
            params![tenant, reference, name, fields],
        )?;
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()?;
    Ok(())
}

impl Store {
    /// Opens or creates the database and brings it to the current schema.
    /// `key` encrypts every credential in it.
    pub fn open(path: &Path, key: &str) -> Result<Self> {
        Self::with(Connection::open(path)?, key)
    }

    pub fn open_in_memory(key: &str) -> Result<Self> {
        Self::with(Connection::open_in_memory()?, key)
    }

    fn with(mut db: Connection, key: &str) -> Result<Self> {
        if key.chars().count() < MIN_KEY_LENGTH {
            return Err(Error::new(ErrorKind::Storage, format!("The credentials key must have at least {MIN_KEY_LENGTH} characters")));
        }
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "secure_delete", "ON")?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(SCHEMA)?;
        let cipher = Cipher::new(key);
        migrate(&mut db, &cipher)?;
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| Error::new(ErrorKind::Storage, format!("HTTP client: {e}")))?;
        Ok(Self {
            db: Mutex::new(db),
            cipher,
            http,
            running: Semaphore::new(MAX_CONCURRENT),
            test_timeout: test_connection::TIMEOUT,
            tokens: TokenCache::default(),
            schemas: Mutex::default(),
            schema_caps: Caps::default(),
            pools: Pools::default(),
            policy: None,
            bigquery: BigQuery::default(),
            apps: apps::Caches::default(),
        })
    }

    /// Connects only to addresses `policy` allows, and refuses SQLite files and
    /// CA certificate paths, which name files of this computer. For a store
    /// that runs connections other people uploaded.
    pub fn restrict(&mut self, policy: AddressPolicy) -> Result<()> {
        self.http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PolicyResolver(policy.clone())))
            .build()
            .map_err(|e| Error::new(ErrorKind::Storage, format!("HTTP client: {e}")))?;
        self.policy = Some(policy);
        Ok(())
    }

    /// Sends HTTP requests through the proxy named by `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY`,
    /// except for the hosts in `NO_PROXY`. Refused after `restrict`: the address policy would not
    /// see the addresses the proxy connects to.
    pub fn use_proxy_from_env(&mut self) -> Result<()> {
        if self.policy.is_some() {
            return Err(Error::new(ErrorKind::Storage, "A restricted store does not use a proxy"));
        }
        self.http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| Error::new(ErrorKind::Storage, format!("HTTP client: {e}")))?;
        Ok(())
    }

    /// Runs the store starts at once across all connections; `MAX_CONCURRENT` by default.
    pub fn set_max_running(&mut self, runs: usize) {
        self.running = Semaphore::new(runs.max(1));
    }

    async fn check_reach(&self, ds: &DataSource, cred: Option<&(String, CredentialInput)>, timeout: Duration) -> Result<()> {
        let Some(policy) = &self.policy else { return Ok(()) };
        let mut hosts = Vec::new();
        match ds.kind {
            DataSourceKind::Sqlite => return Err(Error::new(ErrorKind::Unsupported, "SQLite files cannot be opened here").at(Stage::Config)),
            kind if kind == DataSourceKind::Postgrest || kind.is_app() => hosts.extend(url_host(&ds.target)),
            _ => {
                if let Some(ep) = ds.endpoint() {
                    if ep.ca_cert.is_some() {
                        return Err(Error::invalid("A CA certificate path cannot be read here").at(Stage::Config));
                    }
                    hosts.push((ep.host, ep.port));
                }
            }
        }
        if let Some((_, CredentialInput::OAuth2ClientCredentials { token_url, .. })) = cred {
            hosts.extend(url_host(token_url));
        }
        for (host, port) in hosts {
            check_host(policy, &host, port, timeout).await?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn set_bigquery_endpoints(&mut self, api: &str, token: &str) {
        self.bigquery.endpoints = bigquery::Endpoints { api: api.into(), token: token.into() };
    }

    pub fn set_test_timeout(&mut self, timeout: Duration) {
        self.test_timeout = timeout;
    }

    pub fn set_schema_caps(&mut self, caps: Caps) {
        self.schema_caps = caps;
    }

    fn forget_schema(&self, tenant: &str, id: &str) {
        self.schemas.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&(tenant.to_string(), id.to_string()));
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|p| p.into_inner())
    }

    // ---- datasources, keyed by tenant

    pub fn list_datasources(&self, tenant: &str) -> Result<Vec<DataSource>> {
        let db = self.db();
        let mut stmt = db.prepare(&format!("SELECT {DS_COLUMNS} FROM datasources WHERE tenant_id = ?1 ORDER BY name, id"))?;
        let rows = stmt.query_map([tenant], datasource)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_datasource(&self, tenant: &str, id: &str) -> Result<Option<DataSource>> {
        let db = self.db();
        let sql = format!("SELECT {DS_COLUMNS} FROM datasources WHERE tenant_id = ?1 AND id = ?2");
        Ok(db.query_row(&sql, [tenant, id], datasource).optional()?)
    }

    fn datasource_or_404(&self, tenant: &str, id: &str) -> Result<DataSource> {
        self.get_datasource(tenant, id)?.ok_or_else(|| Error::not_found("Datasource not found"))
    }

    /// POST: a new random id.
    pub fn create_datasource(&self, tenant: &str, body: &Value, actor: &Actor) -> Result<DataSource> {
        self.put_datasource(tenant, &uuid::Uuid::new_v4().to_string(), body, actor)
    }

    fn accepts(kind: DataSourceKind, credential: CredentialKind) -> Result<()> {
        let spec = kind.spec();
        if spec.credentials.contains(&credential) {
            return Ok(());
        }
        Err(Error::invalid(format!("A {} connection does not take a {} credential", spec.label, credential.as_str())))
    }

    /// PUT: create or replace under `id`.
    pub fn put_datasource(&self, tenant: &str, id: &str, body: &Value, actor: &Actor) -> Result<DataSource> {
        if id == platform::CONNECTION_ID || id == crate::project::CONNECTION_ID {
            return Err(Error::invalid("That connection id is reserved"));
        }
        let input = datasources::parse_input(body)?;
        if let Some(r) = &input.credential_ref {
            if let Some(c) = self.describe_credential(tenant, r)? {
                Self::accepts(input.kind, c.kind)?;
            }
        }
        if input.kind == DataSourceKind::Mapbox {
            self.check_mapbox(tenant, id, input.credential_ref.as_deref())?;
        }
        let existing = self.get_datasource(tenant, id)?;
        if existing.as_ref().is_some_and(|d| d.kind != input.kind) {
            let wanted = input.kind.spec().operation;
            if self.list_operations(tenant, id)?.iter().any(|o| Some(o.input.kind.as_str()) != wanted) {
                return Err(Error::invalid("The connection has operations of another kind; remove them before changing its type"));
            }
        }
        let settings = input.settings.as_ref().map(|s| serde_json::to_string(s).unwrap_or_default());
        let db = self.db();
        let sql = format!(
            "INSERT INTO datasources (tenant_id, id, name, type, description, is_active, target, credential_ref, updated_at, settings)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT (tenant_id, id) DO UPDATE SET
               name = excluded.name, type = excluded.type, description = excluded.description,
               is_active = excluded.is_active, target = excluded.target,
               credential_ref = excluded.credential_ref, updated_at = excluded.updated_at, settings = excluded.settings
             RETURNING {DS_COLUMNS}"
        );
        let row = db.query_row(
            &sql,
            params![
                tenant,
                id,
                input.name,
                input.kind.as_str(),
                input.description,
                input.is_active as i64,
                input.target,
                input.credential_ref,
                crate::now(),
                settings
            ],
            datasource,
        )?;
        let kind = if existing.is_some() { EventKind::Updated } else { EventKind::Created };
        audit::note(&db, tenant, Subject::Connection, id, kind, actor)?;
        self.forget_schema(tenant, id);
        self.pools.forget(tenant, id);
        Ok(row)
    }

    /// One Mapbox connection per tenant, so the app has one token to use; its credential must be a public token.
    fn check_mapbox(&self, tenant: &str, id: &str, credential: Option<&str>) -> Result<()> {
        if self.list_datasources(tenant)?.iter().any(|d| d.kind == DataSourceKind::Mapbox && d.id != id) {
            return Err(Error::invalid("There is already a Mapbox connection; edit that one"));
        }
        match credential.map(|r| self.resolve(tenant, r)).transpose()?.flatten() {
            Some(input) => crate::mapbox::check(&input),
            None => Ok(()),
        }
    }

    /// The public token of the tenant's active Mapbox connection, for the app's map view only.
    pub fn mapbox_token(&self, tenant: &str) -> Result<Option<String>> {
        let Some(ds) = self.list_datasources(tenant)?.into_iter().find(|d| d.kind == DataSourceKind::Mapbox && d.is_active) else {
            return Ok(None);
        };
        let Some(r) = &ds.credential_ref else { return Ok(None) };
        Ok(self.resolve(tenant, r)?.as_ref().and_then(crate::mapbox::public_token))
    }

    /// Also removes the datasource's operations, status and activity. Its credential stays.
    pub fn remove_datasource(&self, tenant: &str, id: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2", [tenant, id])?;
        tx.execute("DELETE FROM datasources WHERE tenant_id = ?1 AND id = ?2", [tenant, id])?;
        audit::forget(&tx, tenant, Subject::Connection, id)?;
        tx.commit()?;
        self.forget_schema(tenant, id);
        self.pools.forget(tenant, id);
        Ok(())
    }

    // ---- credentials

    pub fn list_credentials(&self, tenant: &str) -> Result<Vec<CredentialSummary>> {
        let db = self.db();
        let mut stmt = db.prepare(&format!("SELECT {CRED_COLUMNS} FROM datasource_credentials WHERE tenant_id = ?1 ORDER BY ref"))?;
        let mut rows = stmt.query_map([tenant], summary)?.collect::<rusqlite::Result<Vec<_>>>()?;
        let health = audit::health_all(&db, tenant, Subject::Credential)?;
        for r in &mut rows {
            r.health = Some(health.get(&r.reference).cloned().unwrap_or_default());
        }
        rows.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then(a.reference.cmp(&b.reference)));
        Ok(rows)
    }

    pub fn describe_credential(&self, tenant: &str, reference: &str) -> Result<Option<CredentialSummary>> {
        let db = self.db();
        let sql = format!("SELECT {CRED_COLUMNS} FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2");
        let Some(mut s) = db.query_row(&sql, [tenant, reference], summary).optional()? else { return Ok(None) };
        s.health = Some(audit::health(&db, tenant, Subject::Credential, reference)?);
        Ok(Some(s))
    }

    /// The datasources that name `reference`.
    pub fn credential_users(&self, tenant: &str, reference: &str) -> Result<Vec<DataSource>> {
        Ok(self.list_datasources(tenant)?.into_iter().filter(|d| d.credential_ref.as_deref() == Some(reference)).collect())
    }

    /// Create or replace. The body is the server's credential body plus an
    /// optional `name`; omitted secret fields of the same kind keep their
    /// stored value. Returns the summary only.
    pub fn put_credential(&self, tenant: &str, reference: &str, body: &Value, actor: &Actor) -> Result<CredentialSummary> {
        if reference.trim().is_empty() {
            return Err(Error::invalid("A credential ref must be a non-empty string"));
        }
        let mut body = body.as_object().cloned().ok_or_else(|| Error::invalid("Body must be a JSON object"))?;
        let name = match body.remove("name") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if !s.trim().is_empty() && s.chars().count() <= 200 => Some(s.trim().to_string()),
            Some(_) => return Err(Error::invalid("\"name\" must be a non-empty string of at most 200 characters")),
        };
        let previous = self.describe_credential(tenant, reference)?;
        let existing = match &previous {
            Some(_) => self.resolve(tenant, reference)?,
            None => None,
        };
        let input = credentials::parse_input_keeping(&Value::Object(body), existing.as_ref())?;
        let users = self.credential_users(tenant, reference)?;
        for user in &users {
            Self::accepts(user.kind, input.kind()).map_err(|_| {
                Error::invalid(format!("\"{}\" uses this credential and does not take a {} credential", user.name, input.kind().as_str()))
            })?;
            if user.kind == DataSourceKind::Mapbox {
                crate::mapbox::check(&input)?;
            }
        }
        let name = name.or_else(|| previous.as_ref().map(|p| p.name.clone())).unwrap_or_else(|| reference.to_string());
        let preview = input.preview();
        let fields = input.public_fields();
        let ciphertext = match input {
            CredentialInput::None => None,
            ref secret => {
                let plain = serde_json::to_string(secret).map_err(Error::storage)?;
                Some(self.cipher.encrypt(&plain, &context(tenant, reference)))
            }
        };
        let updated_at = crate::now();
        let db = self.db();
        db.execute(
            "INSERT INTO datasource_credentials (tenant_id, ref, kind, ciphertext, preview, key_version, updated_at, name, public_fields)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (tenant_id, ref) DO UPDATE SET
               kind = excluded.kind, ciphertext = excluded.ciphertext, preview = excluded.preview,
               key_version = excluded.key_version, updated_at = excluded.updated_at,
               name = excluded.name, public_fields = excluded.public_fields",
            params![
                tenant,
                reference,
                input.kind().as_str(),
                ciphertext,
                preview,
                VERSION,
                updated_at,
                name,
                serde_json::to_string(&fields).unwrap_or_default()
            ],
        )?;
        self.tokens.forget(&context(tenant, reference));
        for user in &users {
            self.pools.forget(tenant, &user.id);
        }
        let event = if previous.is_some() { EventKind::Updated } else { EventKind::Created };
        audit::note(&db, tenant, Subject::Credential, reference, event, actor)?;
        let health = Some(audit::health(&db, tenant, Subject::Credential, reference)?);
        Ok(CredentialSummary { reference: reference.into(), kind: input.kind(), preview, updated_at, name, fields, health })
    }

    /// Refused while a datasource names the ref; the message lists them.
    pub fn remove_credential(&self, tenant: &str, reference: &str) -> Result<()> {
        let users = self.credential_users(tenant, reference)?;
        if !users.is_empty() {
            let names: Vec<&str> = users.iter().map(|d| d.name.as_str()).collect();
            return Err(Error::new(ErrorKind::Conflict, format!("The credential is used by {}", names.join(", "))));
        }
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2", [tenant, reference])?;
        audit::forget(&tx, tenant, Subject::Credential, reference)?;
        tx.commit()?;
        self.tokens.forget(&context(tenant, reference));
        Ok(())
    }

    /// The credential body with every secret field, for an upload the person confirmed. Never log it.
    pub fn export_credential(&self, tenant: &str, reference: &str) -> Result<Option<Value>> {
        let Some(input) = self.resolve(tenant, reference)? else { return Ok(None) };
        serde_json::to_value(&input).map(Some).map_err(Error::storage)
    }

    fn resolve(&self, tenant: &str, reference: &str) -> Result<Option<CredentialInput>> {
        let row: Option<Option<String>> = self
            .db()
            .query_row(
                "SELECT ciphertext FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2",
                [tenant, reference],
                |r| r.get(0),
            )
            .optional()?;
        let Some(sealed) = row else { return Ok(None) };
        let Some(sealed) = sealed else { return Ok(Some(CredentialInput::None)) };
        let plain = self.cipher.decrypt(&sealed, &context(tenant, reference)).map_err(|e| Error::new(ErrorKind::Storage, e.0))?;
        let input: CredentialInput = serde_json::from_str(&plain).map_err(|_| Error::new(ErrorKind::Storage, "Stored credential is not readable"))?;
        Ok(Some(input))
    }

    /// `Ok(None)`: the datasource names no credential. A named ref that does
    /// not resolve is an error, never an anonymous request.
    fn credential_for(&self, tenant: &str, ds: &DataSource) -> Result<Option<(String, CredentialInput)>> {
        match &ds.credential_ref {
            None if ds.kind.spec().credential_required => {
                Err(Error::new(ErrorKind::Credential, "The connection has no credential yet").at(Stage::Credential))
            }
            None => Ok(None),
            Some(r) => match self.resolve(tenant, r)? {
                Some(input) => Ok(Some((r.clone(), input))),
                None => Err(Error::new(ErrorKind::Credential, format!("The credential \"{r}\" could not be resolved")).at(Stage::Credential)),
            },
        }
    }

    /// HTTP auth, with an OAuth2 credential exchanged for a bearer token.
    async fn http_auth(&self, tenant: &str, reference: &str, input: &CredentialInput, cached: bool) -> Result<Resolved> {
        match input.apply() {
            Resolved::OAuth2 { token_url, client_id, client_secret, scope, body_auth } => {
                let req = oauth::Request { token_url: &token_url, client_id: &client_id, client_secret: &client_secret, scope: scope.as_deref(), body_auth };
                let token = if cached {
                    let version = self.describe_credential(tenant, reference)?.map(|c| c.updated_at).unwrap_or_default();
                    self.tokens.token(&self.http, &context(tenant, reference), &version, &req, self.test_timeout).await?
                } else {
                    oauth::fetch(&self.http, &req, self.test_timeout).await?.0
                };
                Ok(Resolved::HttpAuth { headers: vec![("Authorization".into(), format!("Bearer {token}"))], query: vec![], custom: false })
            }
            other => Ok(other),
        }
    }

    fn login(input: Option<&CredentialInput>) -> Result<(String, String)> {
        match input.map(CredentialInput::apply) {
            Some(Resolved::Login { username, password }) => Ok((username, password)),
            _ => Err(Error::new(ErrorKind::Credential, "Database connections need a username and password credential").at(Stage::Credential)),
        }
    }

    fn engine(kind: DataSourceKind) -> Option<Engine> {
        match kind {
            DataSourceKind::Postgresql => Some(Engine::Postgres),
            DataSourceKind::Mysql => Some(Engine::Mysql),
            DataSourceKind::Mariadb => Some(Engine::Mariadb),
            _ => None,
        }
    }

    /// Connects and runs `st`, or only checks the connection when `None`.
    async fn execute(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: Option<(&OperationInput, &Value)>, limits: RunLimits) -> Result<QueryResult> {
        self.check_reach(ds, cred, limits.timeout).await?;
        match ds.kind {
            DataSourceKind::Postgrest => {
                let auth = match cred {
                    Some((r, input)) => self.http_auth(tenant, r, input, true).await?,
                    None => Resolved::None,
                };
                let Some((op, parameters)) = op else {
                    return Err(Error::invalid("An HTTP check goes through test_http"));
                };
                let url = operations::request_url(&ds.target, op, tenant, parameters)?;
                let mut declared: Vec<&str> = op.parameters.iter().map(|p| p.name.as_str()).collect();
                declared.extend(op.isolation.tenant_parameter.as_deref());
                if op.paging.is_some() {
                    return Err(Error::new(ErrorKind::Unsupported, "Paging runs only on the ModularIoT connection"));
                }
                let answer = op.rows.as_deref().map_or(run::Answer::Rows, |r| run::Answer::Shaped(Some(r)));
                run::execute(&self.http, url, &declared, &auth, limits, answer).await
            }
            DataSourceKind::Bigquery => {
                let Some((op, parameters)) = op else {
                    return Err(Error::invalid("A BigQuery check goes through test_bigquery"));
                };
                self.run_bigquery(tenant, ds, cred, op, parameters, limits).await
            }
            kind if kind.is_app() => {
                let Some((op, _)) = op else {
                    return Err(Error::invalid("A check of this connection goes through test_app"));
                };
                self.run_app(tenant, ds, cred, op, limits).await
            }
            DataSourceKind::Sqlite => {
                let path = ds.sqlite_path().ok_or_else(|| Error::invalid("The connection has no file path").at(Stage::Config))?;
                let st = match op {
                    Some((op, parameters)) => Some(Statement { text: op.statement.clone().unwrap_or_default(), values: values(op, parameters)? }),
                    None => None,
                };
                sql::run_sqlite(path, st, &limits).await
            }
            kind => {
                let engine = Self::engine(kind).ok_or_else(|| Error::new(ErrorKind::Unsupported, format!("{} cannot run here yet", kind.spec().label)))?;
                let ep = ds.endpoint().ok_or_else(|| Error::invalid("The connection has no host").at(Stage::Config))?;
                let (username, password) = Self::login(cred.map(|(_, c)| c))?;
                let login = Login { username: &username, password: &password };
                let Some((op, parameters)) = op else {
                    return sql::run(engine, &ep, &login, None, &limits).await;
                };
                let st = Statement { text: op.statement.clone().unwrap_or_default(), values: values(op, parameters)? };
                let (pool, waiting) = self.pools.checkout(tenant, &ds.id, engine, &ep, &login, &ds.pool_settings())?;
                let result = sql::run_pooled(&pool, &waiting, &ep, &password, &st, &limits).await;
                self.forget_pool_after(tenant, &ds.id, &waiting, result.as_ref().err());
                result
            }
        }
    }

    /// BigQuery's project, dataset and token for `ds`. A service-account token is cached unless `draft`.
    async fn bigquery_target(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> Result<bigquery::Target> {
        let config = |m: &str| Error::invalid(m).at(Stage::Config);
        let (named, dataset) = datasources::parse_bigquery_target(&ds.target).ok_or_else(|| config("The connection's dataset is not project.dataset or dataset"))?;
        let (project, token) = match cred {
            Some((r, CredentialInput::ServiceAccount { project_id, client_email, private_key })) => {
                let grant = bigquery::grant(&self.http, &self.bigquery.endpoints.token, bigquery::ServiceAccount { client_email, private_key }, self.test_timeout);
                let token = if draft {
                    grant.await?.0
                } else {
                    let version = bigquery::key_version(client_email, private_key);
                    self.tokens.cached(&context(tenant, r), &version, grant).await?
                };
                (named.unwrap_or(project_id).to_string(), token)
            }
            Some((_, CredentialInput::Bearer { token })) => {
                let project = named.ok_or_else(|| config("With a bearer token the connection names its project: write project.dataset"))?;
                (project.to_string(), token.clone())
            }
            _ => return Err(Error::new(ErrorKind::Credential, "A BigQuery connection needs a service account or bearer token credential").at(Stage::Credential)),
        };
        if datasources::parse_bigquery_target(&format!("{project}.{dataset}")).is_none() {
            return Err(config("The service account's project id is not a BigQuery project id"));
        }
        let key = format!("{tenant}\n{}\n{}", ds.id, ds.updated_at);
        Ok(bigquery::Target { project, dataset: dataset.into(), token, cap_bytes: ds.bytes_billed_cap(), key })
    }

    async fn run_bigquery(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, op: &OperationInput, parameters: &Value, limits: RunLimits) -> Result<QueryResult> {
        let params = operations::resolve_values(op, parameters)?.into_iter().map(|(p, v)| (p.name.clone(), p.kind, v)).collect();
        let st = bigquery::Named { text: op.statement.clone().unwrap_or_default(), params };
        let target = self.bigquery_target(tenant, ds, cred, false).await?;
        self.bigquery.run(&self.http, &target, &st, &limits).await
    }

    async fn test_bigquery(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> ConnectionTest {
        let tested = async {
            let target = self.bigquery_target(tenant, ds, cred, draft).await?;
            self.bigquery.test(&self.http, &target, self.test_timeout).await
        };
        match tested.await {
            Ok(()) => ConnectionTest::passed("BigQuery answered"),
            Err(e) => ConnectionTest::failed(&e),
        }
    }

    /// A pool whose server refused it or could not be reached opens fresh connections next time.
    fn forget_pool_after(&self, tenant: &str, id: &str, waiting: &Arc<AtomicU32>, error: Option<&Error>) {
        if error.is_some_and(|e| matches!(e.stage, Some(Stage::Dns | Stage::Tcp | Stage::Tls | Stage::Auth | Stage::Config))) {
            self.pools.forget_checked_out(tenant, id, waiting);
        }
    }

    /// In use, idle and waiting connections of a connection's pool; `None` until it first runs.
    pub fn pool_state(&self, tenant: &str, id: &str) -> Option<PoolState> {
        self.pools.state(tenant, id)
    }

    /// Runs the connection takes at once: its pool size, BigQuery's fixed number, or `DEFAULT_CONCURRENCY`.
    pub fn concurrency(&self, tenant: &str, id: &str) -> usize {
        match self.get_datasource(tenant, id) {
            Ok(Some(ds)) if ds.pooled() => ds.pool_settings().max as usize,
            Ok(Some(ds)) if ds.kind == DataSourceKind::Bigquery => bigquery::CONCURRENCY,
            Ok(Some(ds)) if ds.kind.is_app() => APP_CONCURRENCY,
            _ => DEFAULT_CONCURRENCY,
        }
    }

    /// The shortest refresh interval of a board query on the connection, by its type; 0 when the type sets none.
    /// When the connection cannot be read, the longest minimum of any type.
    pub fn min_refresh_seconds(&self, tenant: &str, id: &str) -> u64 {
        match self.get_datasource(tenant, id) {
            Ok(Some(ds)) => ds.kind.spec().min_refresh_seconds.map_or(0, u64::from),
            Ok(None) => 0,
            Err(_) => registry::longest_min_refresh_seconds(),
        }
    }

    /// Closes every pool, waiting for connections in use to come back.
    pub async fn close_pools(&self) {
        self.pools.close_all().await;
    }

    fn record_both(&self, tenant: &str, ds: &DataSource, cred: Option<&str>, event: EventKind, actor: &Actor, operation: Option<&str>, result: Option<&Error>, uses: bool) -> Result<()> {
        let db = self.db();
        let reach = match result {
            None => Some(true),
            Some(e) => reachable_after(e),
        };
        let outcome = Outcome { event, actor, operation, reachable: reach, error: result, counts_as_use: uses };
        audit::record(&db, tenant, Subject::Connection, &ds.id, &outcome)?;
        if let Some(r) = cred {
            let cred_reach = match result {
                None => Some(true),
                Some(e) if e.stage == Some(Stage::Auth) => Some(false),
                Some(_) => None,
            };
            let cred_error = result.filter(|e| e.stage == Some(Stage::Auth));
            let outcome = Outcome { event, actor, operation, reachable: cred_reach, error: cred_error, counts_as_use: uses };
            audit::record(&db, tenant, Subject::Credential, r, &outcome)?;
        }
        Ok(())
    }

    // ---- connection test

    pub async fn test_datasource(&self, tenant: &str, id: &str, actor: &Actor) -> Result<ConnectionTest> {
        let ds = self.datasource_or_404(tenant, id)?;
        let spec = ds.kind.spec();
        if spec.test == TestKind::None {
            return Ok(ConnectionTest::not_testable(&format!("{} connections cannot be tested here yet", spec.label)));
        }
        let cred = match self.credential_for(tenant, &ds) {
            Ok(c) => c,
            Err(e) if e.kind == ErrorKind::Credential => {
                self.record_both(tenant, &ds, None, EventKind::Test, actor, None, Some(&e), false)?;
                return Ok(ConnectionTest::failed(&e));
            }
            Err(e) => return Err(e),
        };
        let test = self.check(tenant, &ds, cred.as_ref(), false).await;
        if test.testable {
            let reference = cred.as_ref().map(|(r, _)| r.as_str());
            self.record_both(tenant, &ds, reference, EventKind::Test, actor, None, test.error().as_ref(), false)?;
        }
        Ok(test)
    }

    async fn check(&self, tenant: &str, ds: &DataSource, cred: Option<&(String, CredentialInput)>, draft: bool) -> ConnectionTest {
        if ds.kind == DataSourceKind::Bigquery {
            return self.test_bigquery(tenant, ds, cred, draft).await;
        }
        if let Some((_, CredentialInput::ServiceAccount { .. } | CredentialInput::SshKey { .. })) = cred {
            return ConnectionTest::not_testable("This kind of credential needs a client this connection type does not use");
        }
        let limits = RunLimits { timeout: self.test_timeout, ..RunLimits::default() };
        if let Err(e) = self.check_reach(ds, cred, limits.timeout).await {
            return ConnectionTest::failed(&e);
        }
        if ds.kind.is_app() {
            return self.test_app(tenant, ds, cred, draft).await;
        }
        if ds.kind == DataSourceKind::Mapbox {
            if let Some(Err(e)) = cred.map(|(_, input)| crate::mapbox::check(input)) {
                return ConnectionTest::failed(&e);
            }
        }
        if matches!(ds.kind, DataSourceKind::Postgrest | DataSourceKind::Mapbox) {
            let auth = match cred {
                Some((r, input)) => self.http_auth(tenant, r, input, !draft).await,
                None => Ok(Resolved::None),
            };
            return match auth {
                Ok(auth) => test_connection::test_http(&self.http, &ds.target, &auth, limits.timeout).await,
                Err(e) => ConnectionTest::failed(&e),
            };
        }
        match self.execute(tenant, ds, cred, None, limits).await {
            Ok(_) => ConnectionTest::passed("The database answered"),
            Err(e) => ConnectionTest::failed(&e),
        }
    }

    /// Tests a datasource body that is not saved, with a stored credential
    /// (`{"ref": …}`), a credential body, or none. Nothing is recorded.
    pub async fn test_draft(&self, tenant: &str, body: &Value, credential: &Value) -> Result<ConnectionTest> {
        let input = datasources::parse_input(body)?;
        let cred = match credential {
            Value::Null => None,
            Value::Object(m) if m.len() == 1 && m.contains_key("ref") => {
                let r = m["ref"].as_str().ok_or_else(|| Error::invalid("\"ref\" must be a string"))?;
                let found = self.resolve(tenant, r)?.ok_or_else(|| Error::not_found("Credential not found"))?;
                Some((r.to_string(), found))
            }
            other => {
                let mut body = other.as_object().cloned().ok_or_else(|| Error::invalid("The credential must be an object"))?;
                body.remove("name");
                Some(("draft".to_string(), credentials::parse_input(&Value::Object(body))?))
            }
        };
        if let Some((_, c)) = &cred {
            Self::accepts(input.kind, c.kind())?;
        }
        let spec = input.kind.spec();
        if spec.test == TestKind::None {
            return Ok(ConnectionTest::not_testable(&format!("{} connections cannot be tested here yet", spec.label)));
        }
        if cred.is_none() && spec.credential_required {
            return Ok(ConnectionTest::failed(&Error::new(ErrorKind::Credential, "The connection has no credential yet").at(Stage::Credential)));
        }
        let ds = DataSource {
            id: "draft".into(),
            name: input.name,
            kind: input.kind,
            description: None,
            is_active: true,
            target: input.target,
            credential_ref: cred.as_ref().map(|(r, _)| r.clone()),
            settings: input.settings,
            updated_at: crate::now(),
        };
        Ok(self.check(tenant, &ds, cred.as_ref(), true).await)
    }

    /// OAuth2: asks the token URL for a fresh token. Other kinds: tests the
    /// connections that use it, at most three.
    pub async fn test_credential(&self, tenant: &str, reference: &str, actor: &Actor) -> Result<ConnectionTest> {
        let input = self.resolve(tenant, reference)?.ok_or_else(|| Error::not_found("Credential not found"))?;
        if let Resolved::OAuth2 { token_url, client_id, client_secret, scope, body_auth } = input.apply() {
            let req = oauth::Request { token_url: &token_url, client_id: &client_id, client_secret: &client_secret, scope: scope.as_deref(), body_auth };
            let result = oauth::fetch(&self.http, &req, self.test_timeout).await;
            let err = result.as_ref().err();
            let db = self.db();
            let outcome = Outcome { event: EventKind::Token, actor, operation: None, reachable: Some(err.is_none()), error: err, counts_as_use: false };
            audit::record(&db, tenant, Subject::Credential, reference, &outcome)?;
            return Ok(match result {
                Ok(_) => ConnectionTest::passed("The token URL issued a token"),
                Err(e) => ConnectionTest::failed(&e),
            });
        }
        let users = self.credential_users(tenant, reference)?;
        if users.is_empty() {
            return Ok(ConnectionTest::not_testable("No connection uses this credential; it is tested through a connection"));
        }
        let mut last = None;
        for ds in users.iter().take(3) {
            let t = self.test_datasource(tenant, &ds.id, actor).await?;
            if t.testable && !t.success {
                return Ok(t);
            }
            last = Some(t);
        }
        Ok(last.expect("at least one user"))
    }

    pub fn health(&self, tenant: &str, subject: Subject, id: &str) -> Result<Health> {
        audit::health(&self.db(), tenant, subject, id)
    }

    pub fn health_all(&self, tenant: &str, subject: Subject) -> Result<std::collections::HashMap<String, Health>> {
        audit::health_all(&self.db(), tenant, subject)
    }

    /// The last 50 events, newest first.
    pub fn activity(&self, tenant: &str, subject: Subject, id: &str) -> Result<Vec<Event>> {
        audit::activity(&self.db(), tenant, subject, id)
    }

    // ---- operations, keyed by tenant and datasource

    pub fn list_operations(&self, tenant: &str, datasource_id: &str) -> Result<Vec<Operation>> {
        self.datasource_or_404(tenant, datasource_id)?;
        let db = self.db();
        let mut stmt = db.prepare(
            "SELECT id, body, updated_at FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2 ORDER BY id",
        )?;
        let rows = stmt
            .query_map([tenant, datasource_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut ops = Vec::with_capacity(rows.len());
        for (id, body, updated_at) in rows {
            let input: OperationInput = serde_json::from_str(&body).map_err(|_| Error::new(ErrorKind::Storage, "A stored operation is not readable"))?;
            ops.push(Operation { id, connection_id: datasource_id.into(), input, updated_at });
        }
        ops.sort_by(|a, b| a.input.name.to_lowercase().cmp(&b.input.name.to_lowercase()).then(a.id.cmp(&b.id)));
        Ok(ops)
    }

    pub fn get_operation(&self, tenant: &str, datasource_id: &str, id: &str) -> Result<Option<Operation>> {
        let row: Option<(String, String)> = self
            .db()
            .query_row(
                "SELECT body, updated_at FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2 AND id = ?3",
                [tenant, datasource_id, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((body, updated_at)) = row else { return Ok(None) };
        let input = serde_json::from_str(&body).map_err(|_| Error::new(ErrorKind::Storage, "A stored operation is not readable"))?;
        Ok(Some(Operation { id: id.into(), connection_id: datasource_id.into(), input, updated_at }))
    }

    pub fn create_operation(&self, tenant: &str, datasource_id: &str, body: &Value) -> Result<Operation> {
        self.put_operation(tenant, datasource_id, &uuid::Uuid::new_v4().to_string(), body)
    }

    fn operation_fits(ds: &DataSource, kind: OperationKind) -> Result<()> {
        let spec = ds.kind.spec();
        match spec.operation {
            Some(k) if k == kind.as_str() => Ok(()),
            Some(k) => Err(Error::new(ErrorKind::Unsupported, format!("A {} connection runs {k} operations, not {}", spec.label, kind.as_str()))),
            None => Err(Error::new(ErrorKind::Unsupported, format!("{} connections cannot run operations here yet", spec.label))),
        }
    }

    /// Create or replace under `id`.
    pub fn put_operation(&self, tenant: &str, datasource_id: &str, id: &str, body: &Value) -> Result<Operation> {
        if !is_operation_id(id) {
            return Err(Error::invalid("An operation id is 1 to 128 letters, digits, _ . or -, starting with a letter or digit"));
        }
        let input = operations::parse_input(body)?;
        let ds = self.datasource_or_404(tenant, datasource_id)?;
        if ds.kind.spec().preparation_only {
            return Err(crate::sap::preparation_only());
        }
        Self::operation_fits(&ds, input.kind)?;
        let mut db = self.db();
        let tx = db.transaction()?;
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2 AND id <> ?3",
            [tenant, datasource_id, id],
            |r| r.get(0),
        )?;
        if count >= operations::MAX_OPERATIONS as i64 {
            return Err(Error::new(ErrorKind::Limit, "A datasource holds at most 100 operations"));
        }
        let updated_at = crate::now();
        let json = serde_json::to_string(&input).map_err(Error::storage)?;
        tx.execute(
            "INSERT INTO datasource_operations (tenant_id, datasource_id, id, body, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (tenant_id, datasource_id, id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
            params![tenant, datasource_id, id, json, updated_at],
        )?;
        tx.commit()?;
        Ok(Operation { id: id.into(), connection_id: datasource_id.into(), input, updated_at })
    }

    pub fn remove_operation(&self, tenant: &str, datasource_id: &str, id: &str) -> Result<()> {
        self.db().execute(
            "DELETE FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2 AND id = ?3",
            [tenant, datasource_id, id],
        )?;
        Ok(())
    }

    /// Runs an active operation of an active datasource. `parameters` is an
    /// object of declared parameter values, or null. The use is recorded
    /// under `actor` on the connection and its credential.
    pub async fn run_operation(&self, tenant: &str, datasource_id: &str, id: &str, parameters: &Value, limits: RunLimits, actor: &Actor) -> Result<QueryResult> {
        let load = || Ok(self.get_operation(tenant, datasource_id, id)?.ok_or_else(|| Error::not_found("Operation not found"))?.input);
        self.run_with(tenant, datasource_id, parameters, limits, actor, load).await
    }

    /// Runs a query body (`operations::parse_query`) that is not stored, with
    /// the same checks, limits and records as a stored operation.
    pub async fn run_query(&self, tenant: &str, datasource_id: &str, query: &Value, parameters: &Value, limits: RunLimits, actor: &Actor) -> Result<QueryResult> {
        self.run_with(tenant, datasource_id, parameters, limits, actor, || operations::parse_query(query)).await
    }

    async fn run_with(
        &self,
        tenant: &str,
        datasource_id: &str,
        parameters: &Value,
        limits: RunLimits,
        actor: &Actor,
        load: impl FnOnce() -> Result<OperationInput>,
    ) -> Result<QueryResult> {
        let _permit = self.running.try_acquire().map_err(|_| Error::new(ErrorKind::Busy, "Too many operations are running; retry in a moment"))?;
        let ds = self.datasource_or_404(tenant, datasource_id)?;
        if ds.kind.spec().operation.is_none() {
            return Err(Error::new(ErrorKind::Unsupported, format!("Running {} operations is not supported here yet", ds.kind.spec().label)));
        }
        if ds.kind.spec().preparation_only {
            return Err(crate::sap::preparation_only());
        }
        let op = load()?;
        let cred_ref = ds.credential_ref.clone();
        let result = async {
            Self::operation_fits(&ds, op.kind)?;
            if !ds.is_active {
                return Err(Error::new(ErrorKind::Inactive, "The connection is not active"));
            }
            if !op.is_active {
                return Err(Error::new(ErrorKind::Inactive, "The operation is not active"));
            }
            let cred = self.credential_for(tenant, &ds)?;
            self.execute(tenant, &ds, cred.as_ref(), Some((&op, parameters)), limits).await
        }
        .await;
        if !result.as_ref().is_err_and(|e| e.kind == ErrorKind::Busy) {
            self.record_both(tenant, &ds, cred_ref.as_deref(), EventKind::Run, actor, Some(&op.name), result.as_ref().err(), true)?;
        }
        result
    }
}

impl Store {
    /// Runs a query body on the ModularIoT connection with `session`, or fails
    /// with a credential error without one. Same limits and records as other
    /// runs; the answer is shaped (`run::shape`). A restricted store refuses it.
    #[allow(clippy::too_many_arguments)]
    pub async fn run_platform_query(&self, tenant: &str, session: Option<&platform::Session>, target: &str, query: &Value, parameters: &Value, limits: RunLimits, actor: &Actor) -> Result<QueryResult> {
        if self.policy.is_some() {
            return Err(Error::new(ErrorKind::Unsupported, "ModularIoT queries run only in the desktop app"));
        }
        let _permit = self.running.try_acquire().map_err(|_| Error::new(ErrorKind::Busy, "Too many operations are running; retry in a moment"))?;
        let op = operations::parse_query(query)?;
        let ds = platform::datasource(target);
        let result = async {
            if op.kind != OperationKind::HttpGet {
                return Err(Error::new(ErrorKind::Unsupported, "A ModularIoT connection runs HTTP_GET queries"));
            }
            let session = session.ok_or_else(platform::no_session)?;
            let url = platform::request_url(session, &op, parameters)?;
            let auth = Resolved::HttpAuth { headers: vec![("Authorization".into(), session.bearer())], query: vec![], custom: false };
            let declared: Vec<&str> = op.parameters.iter().map(|p| p.name.as_str()).collect();
            let explain = |e| platform::explain_for(op.path.as_deref().unwrap_or_default(), e);
            match &op.paging {
                Some(paging) => run::execute_paged(&self.http, url, &declared, &auth, limits, op.rows.as_deref(), paging).await.map_err(explain),
                None => run::execute(&self.http, url, &declared, &auth, limits, run::Answer::Shaped(op.rows.as_deref())).await.map_err(explain),
            }
        }
        .await;
        if !result.as_ref().is_err_and(|e| e.kind == ErrorKind::Busy) {
            self.record_both(tenant, &ds, None, EventKind::Run, actor, Some(&op.name), result.as_ref().err(), true)?;
        }
        result
    }

    /// Tables, views and columns of a SQL connection, cached for `SCHEMA_TTL`
    /// unless `refresh`. Each read from the database is recorded as a schema read.
    pub async fn connection_schema(&self, tenant: &str, id: &str, refresh: bool, actor: &Actor) -> Result<Arc<Schema>> {
        let key = (tenant.to_string(), id.to_string());
        if !refresh {
            let cache = self.schemas.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((_, s)) = cache.get(&key).filter(|(at, _)| at.elapsed() < SCHEMA_TTL) {
                return Ok(s.clone());
            }
        }
        let ds = self.datasource_or_404(tenant, id)?;
        if ds.kind.spec().operation != Some("SQL") && !ds.kind.is_app() {
            return Err(Error::new(ErrorKind::Unsupported, format!("{} connections have no SQL schema", ds.kind.spec().label)));
        }
        let _permit = self.running.try_acquire().map_err(|_| Error::new(ErrorKind::Busy, "Too many operations are running; retry in a moment"))?;
        let cred_ref = ds.credential_ref.clone();
        let caps = self.schema_caps;
        let result = async {
            if !ds.is_active {
                return Err(Error::new(ErrorKind::Inactive, "The connection is not active"));
            }
            if ds.kind.is_app() {
                return Ok(Arc::new(self.app_schema(tenant, &ds, caps).await?));
            }
            self.check_reach(&ds, None, schema::SCHEMA_TIMEOUT).await?;
            let catalog = self.read_catalog(tenant, &ds, schema::rows_wanted(caps)).await?;
            Ok(Arc::new(schema::build(catalog, caps)))
        }
        .await;
        self.record_both(tenant, &ds, cred_ref.as_deref(), EventKind::Schema, actor, None, result.as_ref().err(), false)?;
        let s = result?;
        self.schemas.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(key, (Instant::now(), s.clone()));
        Ok(s)
    }
}

impl Store {
    /// Exports a query body on a SQL connection to `target` as NDJSON within `limits`, with
    /// the same checks, credentials, read-only transaction and records as `run_query`.
    #[allow(clippy::too_many_arguments)]
    pub async fn export_query(&self, tenant: &str, datasource_id: &str, query: &Value, parameters: &Value, target: &Path, limits: ExportLimits, actor: &Actor) -> Result<Exported> {
        let _permit = self.running.try_acquire().map_err(|_| Error::new(ErrorKind::Busy, "Too many operations are running; retry in a moment"))?;
        let ds = self.datasource_or_404(tenant, datasource_id)?;
        if ds.kind.spec().operation != Some("SQL") && !ds.kind.is_app() {
            return Err(Error::new(ErrorKind::Unsupported, format!("{} connections cannot export rows; only SQL, SAP, Salesforce and Odoo connections can", ds.kind.spec().label)));
        }
        let op = operations::parse_query(query)?;
        let cred_ref = ds.credential_ref.clone();
        let result = async {
            Self::operation_fits(&ds, op.kind)?;
            if !ds.is_active {
                return Err(Error::new(ErrorKind::Inactive, "The connection is not active"));
            }
            let cred = self.credential_for(tenant, &ds)?;
            self.check_reach(&ds, cred.as_ref(), limits.timeout).await?;
            let mut out = Ndjson::create(target, limits.max_rows)?;
            let (columns, cut) = match ds.kind {
                DataSourceKind::Bigquery => {
                    let params = operations::resolve_values(&op, parameters)?.into_iter().map(|(p, v)| (p.name.clone(), p.kind, v)).collect();
                    let st = bigquery::Named { text: op.statement.clone().unwrap_or_default(), params };
                    let bq = self.bigquery_target(tenant, &ds, cred.as_ref(), false).await?;
                    self.bigquery.export(&self.http, &bq, &st, &mut out, limits.timeout).await?
                }
                DataSourceKind::Sqlite => {
                    let path = ds.sqlite_path().ok_or_else(|| Error::invalid("The connection has no file path").at(Stage::Config))?;
                    let st = Statement { text: op.statement.clone().unwrap_or_default(), values: values(&op, parameters)? };
                    let (written, columns, cut) = sql::export_sqlite(path, st, out, limits.timeout).await?;
                    out = written;
                    (columns, cut)
                }
                kind if kind.is_app() => self.export_app(tenant, &ds, cred.as_ref(), &op, &mut out, limits.timeout).await?,
                kind => {
                    let engine = Self::engine(kind).ok_or_else(|| Error::new(ErrorKind::Unsupported, format!("{} cannot run here yet", kind.spec().label)))?;
                    let ep = ds.endpoint().ok_or_else(|| Error::invalid("The connection has no host").at(Stage::Config))?;
                    let (username, password) = Self::login(cred.as_ref().map(|(_, c)| c))?;
                    let st = Statement { text: op.statement.clone().unwrap_or_default(), values: values(&op, parameters)? };
                    let (pool, waiting) = self.pools.checkout(tenant, &ds.id, engine, &ep, &Login { username: &username, password: &password }, &ds.pool_settings())?;
                    let result = sql::export_pooled(&pool, &waiting, &ep, &password, &st, &mut out, limits.timeout).await;
                    self.forget_pool_after(tenant, &ds.id, &waiting, result.as_ref().err());
                    result?
                }
            };
            out.finish(columns, cut)
        }
        .await;
        if !result.as_ref().is_err_and(|e| e.kind == ErrorKind::Busy) {
            self.record_both(tenant, &ds, cred_ref.as_deref(), EventKind::Run, actor, Some(&op.name), result.as_ref().err(), true)?;
        }
        result
    }

    /// Up to `rows` catalog rows of a SQL connection.
    async fn read_catalog(&self, tenant: &str, ds: &DataSource, rows: usize) -> Result<sql::Catalog> {
        if ds.kind == DataSourceKind::Sqlite {
            let path = ds.sqlite_path().ok_or_else(|| Error::invalid("The connection has no file path").at(Stage::Config))?;
            return sql::sqlite_catalog(path, rows, schema::SCHEMA_TIMEOUT).await;
        }
        let cred = self.credential_for(tenant, ds)?;
        if ds.kind == DataSourceKind::Bigquery {
            let target = self.bigquery_target(tenant, ds, cred.as_ref(), false).await?;
            return self.bigquery.catalog(&self.http, &target, rows, schema::SCHEMA_TIMEOUT).await;
        }
        let engine = Self::engine(ds.kind).ok_or_else(|| Error::new(ErrorKind::Unsupported, format!("{} cannot run here yet", ds.kind.spec().label)))?;
        let ep = ds.endpoint().ok_or_else(|| Error::invalid("The connection has no host").at(Stage::Config))?;
        let (username, password) = Self::login(cred.as_ref().map(|(_, c)| c))?;
        let (pool, waiting) = self.pools.checkout(tenant, &ds.id, engine, &ep, &Login { username: &username, password: &password }, &ds.pool_settings())?;
        let catalog = sql::catalog(&pool, &waiting, &ep, &password, rows, schema::SCHEMA_TIMEOUT).await;
        self.forget_pool_after(tenant, &ds.id, &waiting, catalog.as_ref().err());
        catalog
    }
}

fn values(op: &OperationInput, parameters: &Value) -> Result<Vec<Option<Value>>> {
    Ok(operations::resolve_values(op, parameters)?.into_iter().map(|(_, v)| v).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> Store {
        Store::open_in_memory(&"k".repeat(44)).unwrap()
    }

    fn me() -> Actor {
        Actor::person()
    }

    #[test]
    fn refuses_a_short_key() {
        assert!(Store::open_in_memory("short").is_err());
    }

    #[test]
    fn datasources_are_keyed_by_tenant() {
        let s = store();
        let ds = s.create_datasource("a", &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": "https://data.example.com" }), &me()).unwrap();
        assert_eq!(s.list_datasources("a").unwrap(), std::slice::from_ref(&ds));
        assert!(s.list_datasources("b").unwrap().is_empty());
        assert!(s.get_datasource("b", &ds.id).unwrap().is_none());
        let json = serde_json::to_value(&ds).unwrap();
        assert_eq!(json["type"], "POSTGREST");
        assert_eq!(json["isActive"], true);
        assert!(json.get("credentialRef").is_none());
        assert_eq!(s.activity("a", Subject::Connection, &ds.id).unwrap()[0].event, EventKind::Created);
        s.remove_datasource("a", &ds.id).unwrap();
        assert!(s.list_datasources("a").unwrap().is_empty());
        assert!(s.activity("a", Subject::Connection, &ds.id).unwrap().is_empty());
    }

    #[test]
    fn credentials_return_summaries_and_resolve_only_in_their_tenant() {
        let s = store();
        let sum = s.put_credential("a", "r1", &json!({ "name": "Token flota", "kind": "BEARER", "token": "0123456789-secret" }), &me()).unwrap();
        assert_eq!((sum.preview.as_deref(), sum.name.as_str()), (Some("…cret"), "Token flota"));
        assert_eq!(serde_json::to_value(&sum).unwrap()["ref"], "r1");
        assert!(matches!(s.resolve("a", "r1").unwrap(), Some(CredentialInput::Bearer { .. })));
        assert!(s.resolve("b", "r1").unwrap().is_none());
        let none = s.put_credential("a", "r2", &json!({ "kind": "NONE" }), &me()).unwrap();
        assert_eq!((none.preview, none.name.as_str()), (None, "r2"));
        assert!(matches!(s.resolve("a", "r2").unwrap(), Some(CredentialInput::None)));
        assert_eq!(s.list_credentials("a").unwrap().len(), 2);
        s.remove_credential("a", "r1").unwrap();
        assert!(s.describe_credential("a", "r1").unwrap().is_none());
    }

    #[test]
    fn credentials_are_shared_and_cannot_be_removed_in_use() {
        let s = store();
        s.put_credential("a", "login", &json!({ "name": "Lector", "kind": "USERNAME_PASSWORD", "username": "reader", "password": "pw-0123456789" }), &me()).unwrap();
        let pg = |name: &str| json!({ "name": name, "type": "POSTGRESQL", "isActive": true, "credentialRef": "login", "settings": { "host": "db.example.com", "database": "v" } });
        let a = s.create_datasource("a", &pg("Ventas"), &me()).unwrap();
        s.create_datasource("a", &pg("Bodega"), &me()).unwrap();
        assert_eq!(s.credential_users("a", "login").unwrap().len(), 2);
        let e = s.remove_credential("a", "login").unwrap_err();
        assert_eq!(e.kind, ErrorKind::Conflict);
        assert!(e.message.contains("Bodega") && e.message.contains("Ventas"), "{}", e.message);
        let refused = s.put_credential("a", "login", &json!({ "kind": "BEARER", "token": "x" }), &me()).unwrap_err();
        assert!(refused.message.contains("does not take"), "{}", refused.message);
        let renamed = s.put_credential("a", "login", &json!({ "name": "Solo lectura", "kind": "USERNAME_PASSWORD", "username": "reader2" }), &me()).unwrap();
        assert_eq!(renamed.fields, json!({ "username": "reader2" }).as_object().unwrap().clone());
        assert!(matches!(s.resolve("a", "login").unwrap(), Some(CredentialInput::UsernamePassword { password, .. }) if password == "pw-0123456789"));
        s.put_credential("a", "tok", &json!({ "kind": "BEARER", "token": "0123456789-secret" }), &me()).unwrap();
        let mut wrong = pg("Otra");
        wrong["credentialRef"] = "tok".into();
        assert!(s.create_datasource("a", &wrong, &me()).is_err());
        s.remove_datasource("a", &a.id).unwrap();
        assert_eq!(s.credential_users("a", "login").unwrap().len(), 1);
    }

    #[tokio::test]
    async fn mapbox_takes_one_connection_and_a_public_token_only() {
        let s = store();
        let key = |value: &str| json!({ "kind": "API_KEY_QUERY", "param": "access_token", "value": value });
        s.put_credential("a", "secret", &key("sk.secret-0123456789"), &me()).unwrap();
        s.put_credential("a", "public", &key("pk.public-0123456789"), &me()).unwrap();
        let mapbox = |r: &str| json!({ "name": "Mapas", "type": "MAPBOX", "isActive": true, "credentialRef": r });
        let refused = s.create_datasource("a", &mapbox("secret"), &me()).unwrap_err();
        assert!(refused.message.contains("sk."), "{}", refused.message);
        assert_eq!(s.mapbox_token("a").unwrap(), None);
        let ds = s.create_datasource("a", &mapbox("public"), &me()).unwrap();
        assert_eq!(ds.target, crate::mapbox::TEST_URL);
        assert_eq!(s.mapbox_token("a").unwrap().as_deref(), Some("pk.public-0123456789"));
        assert_eq!(s.mapbox_token("b").unwrap(), None);
        assert!(s.create_datasource("a", &mapbox("public"), &me()).unwrap_err().message.contains("already"));
        assert!(s.put_datasource("a", &ds.id, &mapbox("public"), &me()).is_ok());
        let swap = s.put_credential("a", "public", &key("sk.other-0123456789"), &me()).unwrap_err();
        assert!(swap.message.contains("sk."), "{}", swap.message);
        assert_eq!(s.mapbox_token("a").unwrap().as_deref(), Some("pk.public-0123456789"));
        let draft = s.test_draft("a", &json!({ "name": "Mapas", "type": "MAPBOX", "isActive": true }), &key("sk.secret-0123456789")).await.unwrap();
        assert!(!draft.success && draft.message.contains("sk."), "{draft:?}");
        assert!(!draft.message.contains("secret-0123456789"));
    }

    #[tokio::test]
    async fn a_restricted_store_refuses_local_files_and_refused_addresses() {
        let mut s = store();
        s.restrict(Arc::new(crate::net::is_public)).unwrap();
        assert!(s.use_proxy_from_env().is_err(), "a proxy would connect to addresses the policy never sees");
        async fn run(s: &Store, id: String) -> Result<QueryResult> {
            s.run_query("a", &id, &json!({ "kind": "SQL", "statement": "select 1" }), &json!({}), RunLimits::default(), &Actor::person()).await
        }
        s.put_credential("a", "login", &json!({ "kind": "USERNAME_PASSWORD", "username": "u", "password": "pw-0123456789" }), &me()).unwrap();
        let pg = |host: &str, extra: Value| {
            let mut settings = json!({ "host": host, "database": "v", "tls": "disable" });
            settings.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            json!({ "name": "Ventas", "type": "POSTGRESQL", "isActive": true, "credentialRef": "login", "settings": settings })
        };
        let local = s.create_datasource("a", &pg("127.0.0.1", json!({})), &me()).unwrap();
        let e = run(&s, local.id).await.unwrap_err();
        assert_eq!((e.kind, e.stage), (ErrorKind::Invalid, Some(Stage::Dns)), "{e:?}");
        let named = s.create_datasource("a", &pg("localhost", json!({})), &me()).unwrap();
        assert_eq!(run(&s, named.id).await.unwrap_err().stage, Some(Stage::Dns));
        let file = std::env::temp_dir().join(format!("restricted-{}.db", std::process::id()));
        rusqlite::Connection::open(&file).unwrap();
        let lite = s.create_datasource("a", &json!({ "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": file.to_str().unwrap() } }), &me()).unwrap();
        assert_eq!(run(&s, lite.id).await.unwrap_err().kind, ErrorKind::Unsupported);
        let _ = std::fs::remove_file(&file);
        let rest = s.create_datasource("a", &json!({ "name": "Api", "type": "POSTGREST", "isActive": true, "target": "http://127.0.0.1:9/" }), &me()).unwrap();
        let q = json!({ "kind": "HTTP_GET", "path": "x" });
        let e = s.run_query("a", &rest.id, &q, &json!({}), RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(e.stage, Some(Stage::Dns), "{e:?}");
    }

    #[test]
    fn a_connection_runs_as_many_queries_at_once_as_its_pool_holds() {
        let s = store();
        let pg = |max: Value| json!({ "name": "Ventas", "type": "POSTGRESQL", "isActive": true, "settings": { "host": "db.example.com", "database": "v", "poolMaxConnections": max } });
        let ds = s.create_datasource("a", &pg(json!(5)), &me()).unwrap();
        assert_eq!(s.concurrency("a", &ds.id), 5);
        assert!(s.pool_state("a", &ds.id).is_none(), "no pool before the first run");
        s.put_datasource("a", &ds.id, &pg(Value::Null), &me()).unwrap();
        assert_eq!(s.concurrency("a", &ds.id), DEFAULT_CONCURRENCY);
        assert!(s.put_datasource("a", &ds.id, &pg(json!(40)), &me()).is_err());
        let lite = s.create_datasource("a", &json!({ "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": "/tmp/x.db" } }), &me()).unwrap();
        assert_eq!((s.concurrency("a", &lite.id), s.concurrency("a", "missing")), (DEFAULT_CONCURRENCY, DEFAULT_CONCURRENCY));
    }

    #[test]
    fn a_ciphertext_moved_to_another_row_does_not_decrypt() {
        let s = store();
        s.put_credential("a", "r1", &json!({ "kind": "BEARER", "token": "0123456789-secret" }), &me()).unwrap();
        s.put_credential("a", "r2", &json!({ "kind": "BEARER", "token": "another-0123456789" }), &me()).unwrap();
        s.db()
            .execute_batch("UPDATE datasource_credentials SET ciphertext = (SELECT ciphertext FROM datasource_credentials WHERE ref = 'r1') WHERE ref = 'r2'")
            .unwrap();
        assert_eq!(s.resolve("a", "r2").unwrap_err().kind, ErrorKind::Storage);
    }

    #[test]
    fn operations_live_under_a_datasource() {
        let s = store();
        let ds = s.create_datasource("a", &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": "https://data.example.com" }), &me()).unwrap();
        let body = json!({ "name": "Viajes", "kind": "HTTP_GET", "path": "rpc/trips" });
        assert_eq!(s.put_operation("a", "missing", "trips", &body).unwrap_err().kind, ErrorKind::NotFound);
        assert!(s.put_operation("a", &ds.id, "../x", &body).is_err());
        let op = s.put_operation("a", &ds.id, "trips", &body).unwrap();
        let json = serde_json::to_value(&op).unwrap();
        assert_eq!(json["connectionId"], ds.id);
        assert_eq!(json["isolation"], json!({ "credentialScoped": true }));
        assert_eq!(s.list_operations("a", &ds.id).unwrap(), [op]);
        let sql = json!({ "name": "x", "kind": "SQL", "statement": "select 1" });
        assert_eq!(s.put_operation("a", &ds.id, "x", &sql).unwrap_err().kind, ErrorKind::Unsupported);
        let bq = s.create_datasource("a", &json!({ "name": "BQ", "type": "BIGQUERY", "isActive": true, "target": "p1.sales" }), &me()).unwrap();
        assert_eq!(s.put_operation("a", &bq.id, "x", &body).unwrap_err().kind, ErrorKind::Unsupported);
        let to_pg = json!({ "name": "Flota", "type": "POSTGRESQL", "isActive": true, "settings": { "host": "h", "database": "d" } });
        assert!(s.put_datasource("a", &ds.id, &to_pg, &me()).unwrap_err().message.contains("operations of another kind"));
        s.remove_datasource("a", &ds.id).unwrap();
        assert!(s.get_operation("a", &ds.id, "trips").unwrap().is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn drafts_are_tested_without_saving() {
        let s = store();
        let dir = std::env::temp_dir().join(format!("trama-draft-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("d.db");
        rusqlite::Connection::open(&file).unwrap().execute_batch("CREATE TABLE t (a)").unwrap();
        let body = |p: &str| json!({ "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": p } });
        assert!(s.test_draft("a", &body(file.to_str().unwrap()), &Value::Null).await.unwrap().success);
        let missing = s.test_draft("a", &body("/nonexistent/d.db"), &Value::Null).await.unwrap();
        assert_eq!((missing.success, missing.stage), (false, Some(Stage::Config)));
        let pg = json!({ "name": "x", "type": "POSTGRESQL", "isActive": true, "settings": { "host": "localhost", "database": "d" } });
        assert_eq!(s.test_draft("a", &pg, &Value::Null).await.unwrap().stage, Some(Stage::Credential));
        assert!(s.test_draft("a", &pg, &json!({ "kind": "BEARER", "token": "t" })).await.is_err());
        assert!(s.list_datasources("a").unwrap().is_empty() && s.list_credentials("a").unwrap().is_empty());
        assert!(s.health_all("a", Subject::Connection).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn queries_run_like_stored_operations() {
        let s = store();
        let dir = std::env::temp_dir().join(format!("trama-adhoc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("d.db");
        rusqlite::Connection::open(&file).unwrap().execute_batch("CREATE TABLE t (id INTEGER, name TEXT); INSERT INTO t VALUES (1, 'uno'), (2, 'dos');").unwrap();
        let ds = s
            .create_datasource("a", &json!({ "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": file.to_str().unwrap() } }), &me())
            .unwrap();
        let read = json!({ "kind": "SQL", "title": "Por id", "statement": "select id, name from t where id >= ?1 order by id", "parameters": [{ "name": "min", "type": "number", "required": true }] });
        let rows = s.run_query("a", &ds.id, &read, &json!({ "min": 2 }), RunLimits::default(), &me()).await.unwrap();
        assert_eq!(serde_json::to_value(&rows.rows).unwrap(), json!([{ "id": 2, "name": "dos" }]));
        let injected = s.run_query("a", &ds.id, &read, &json!({ "min": "0 or 1=1" }), RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(injected.kind, ErrorKind::Invalid);
        assert!(s.run_query("a", &ds.id, &read, &json!({}), RunLimits::default(), &me()).await.is_err());
        assert!(s.run_query("a", &ds.id, &read, &json!({ "min": 1, "other": 1 }), RunLimits::default(), &me()).await.is_err());
        let write = json!({ "kind": "SQL", "statement": "delete from t" });
        assert_eq!(s.run_query("a", &ds.id, &write, &Value::Null, RunLimits::default(), &me()).await.unwrap_err().stage, Some(Stage::Query));
        let http = json!({ "kind": "HTTP_GET", "path": "rpc/f" });
        assert_eq!(s.run_query("a", &ds.id, &http, &Value::Null, RunLimits::default(), &me()).await.unwrap_err().kind, ErrorKind::Unsupported);
        let two = json!({ "kind": "SQL", "statement": "select 1; select 2" });
        assert!(s.run_query("a", &ds.id, &two, &Value::Null, RunLimits::default(), &me()).await.is_err());
        let few = RunLimits { max_rows: 1, ..Default::default() };
        let all = json!({ "kind": "SQL", "statement": "select * from t" });
        assert_eq!(s.run_query("a", &ds.id, &all, &Value::Null, few, &me()).await.unwrap_err().kind, ErrorKind::Limit);
        let log = s.activity("a", Subject::Connection, &ds.id).unwrap();
        assert!(log.iter().any(|e| e.operation.as_deref() == Some("Por id") && e.ok));
        assert!(log.iter().any(|e| e.operation.as_deref() == Some(operations::QUERY_NAME) && !e.ok));
        let n: i64 = rusqlite::Connection::open(&file).unwrap().query_row("select count(*) from t", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn schema_reads_are_cached_refreshed_and_recorded() {
        let s = store();
        let dir = std::env::temp_dir().join(format!("trama-schema-store-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("d.db");
        rusqlite::Connection::open(&file).unwrap().execute_batch("CREATE TABLE t (id INTEGER, name TEXT);").unwrap();
        let body = json!({ "name": "Local", "type": "SQLITE", "isActive": true, "settings": { "path": file.to_str().unwrap() } });
        let ds = s.create_datasource("a", &body, &me()).unwrap();
        let first = s.connection_schema("a", &ds.id, false, &me()).await.unwrap();
        assert_eq!(first.schemas[0].tables[0].columns.len(), 2);
        rusqlite::Connection::open(&file).unwrap().execute_batch("CREATE TABLE u (a INTEGER);").unwrap();
        let cached = s.connection_schema("a", &ds.id, false, &me()).await.unwrap();
        assert!(Arc::ptr_eq(&first, &cached));
        assert_eq!(s.connection_schema("a", &ds.id, true, &me()).await.unwrap().table_count(), 2);
        let reads = s.activity("a", Subject::Connection, &ds.id).unwrap().into_iter().filter(|e| e.event == EventKind::Schema).count();
        assert_eq!(reads, 2);
        rusqlite::Connection::open(&file).unwrap().execute_batch("CREATE TABLE v (a INTEGER);").unwrap();
        s.put_datasource("a", &ds.id, &body, &me()).unwrap();
        assert_eq!(s.connection_schema("a", &ds.id, false, &me()).await.unwrap().table_count(), 3);
        assert_eq!(s.health("a", Subject::Connection, &ds.id).unwrap().use_count, 0);
        let http = s.create_datasource("a", &json!({ "name": "Api", "type": "POSTGREST", "isActive": true, "target": "https://api.example/rest" }), &me()).unwrap();
        assert_eq!(s.connection_schema("a", &http.id, false, &me()).await.unwrap_err().kind, ErrorKind::Unsupported);
        let _ = std::fs::remove_dir_all(&dir);
    }

    const OLD_SCHEMA_ROWS: &str = "
        INSERT INTO datasources VALUES ('local', 'd1', 'Flota', 'POSTGREST', NULL, 1, 'http://127.0.0.1:9/rest', 'trama-aa', '2026-01-01T00:00:00.000Z');
        INSERT INTO datasources VALUES ('local', 'd2', 'Sin clave', 'POSTGREST', NULL, 1, 'http://127.0.0.1:9/', NULL, '2026-01-01T00:00:00.000Z');
        INSERT INTO datasource_operations VALUES ('local', 'd1', 'trips', '{\"name\":\"Viajes\",\"kind\":\"HTTP_GET\",\"isActive\":true,\"path\":\"rpc/trips\",\"parameters\":[],\"isolation\":{\"credentialScoped\":true}}', '2026-01-01T00:00:00.000Z');
    ";

    #[test]
    fn migrates_a_store_with_embedded_credentials_in_place() {
        let dir = std::env::temp_dir().join(format!("trama-migrate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("connections.db");
        let key = "k".repeat(44);
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(SCHEMA).unwrap();
            db.execute_batch(OLD_SCHEMA_ROWS).unwrap();
            let cipher = Cipher::new(&key);
            let sealed = cipher.encrypt(r#"{"kind":"BASIC","username":"lector","password":"0123456789-pw"}"#, &context("local", "trama-aa"));
            db.execute(
                "INSERT INTO datasource_credentials VALUES ('local', 'trama-aa', 'BASIC', ?1, 'lector', 1, '2026-01-01T00:00:00.000Z')",
                [sealed],
            )
            .unwrap();
        }
        let s = Store::open(&path, &key).unwrap();
        let creds = s.list_credentials("local").unwrap();
        assert_eq!(creds.len(), 1);
        assert_eq!((creds[0].name.as_str(), creds[0].kind), ("Credencial de Flota", CredentialKind::Basic));
        assert_eq!(creds[0].fields, json!({ "username": "lector" }).as_object().unwrap().clone());
        assert!(matches!(s.resolve("local", "trama-aa").unwrap(), Some(CredentialInput::Basic { .. })));
        let ds = s.get_datasource("local", "d1").unwrap().unwrap();
        assert_eq!((ds.credential_ref.as_deref(), ds.settings.as_ref()), (Some("trama-aa"), None));
        assert_eq!(s.list_operations("local", "d1").unwrap()[0].input.path.as_deref(), Some("rpc/trips"));
        assert_eq!(s.health("local", Subject::Connection, "d1").unwrap().state, audit::State::Untested);
        drop(s);
        let again = Store::open(&path, &key).unwrap();
        assert_eq!(again.list_datasources("local").unwrap().len(), 2);
        let version: i64 = again.db().pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        drop(again);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_stored_tls_values_as_the_engine_mode_names() {
        let s = Store::open_in_memory(&"k".repeat(44)).unwrap();
        for (id, kind, tls) in [("p", "POSTGRESQL", "verify"), ("m", "MYSQL", "require"), ("a", "MARIADB", "disable")] {
            s.db()
                .execute(
                    "INSERT INTO datasources (tenant_id, id, name, type, is_active, target, updated_at, settings) VALUES ('local', ?1, ?1, ?2, 1, 'h', '2026-01-01T00:00:00.000Z', ?3)",
                    params![id, kind, format!(r#"{{"host":"h","port":5432,"tls":"{tls}"}}"#)],
                )
                .unwrap();
        }
        let tls = |id: &str| s.get_datasource("local", id).unwrap().unwrap().settings.unwrap()["tls"].clone();
        assert_eq!((tls("p"), tls("m"), tls("a")), (json!("verify-full"), json!("required"), json!("disabled")));
    }
}
