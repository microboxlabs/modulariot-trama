//! SQLite storage. `datasources` and `datasource_credentials` have the
//! server's columns, so rows copy across; `datasource_operations` is new.

use crate::cipher::{Cipher, VERSION};
use crate::credentials::{self, CredentialInput, CredentialKind, CredentialSummary, Resolved};
use crate::datasources::{self, DataSource, DataSourceKind};
use crate::error::{Error, ErrorKind, Result};
use crate::operations::{self, Operation, OperationInput};
use crate::parse::is_operation_id;
use crate::run::{self, QueryResult, RunLimits, MAX_CONCURRENT};
use crate::test_connection::{self, ConnectionTest};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::Semaphore;

pub const MIN_KEY_LENGTH: usize = 32;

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

const DS_COLUMNS: &str = "id, name, type, description, is_active, target, credential_ref, updated_at";

pub struct Store {
    db: Mutex<Connection>,
    cipher: Cipher,
    http: reqwest::Client,
    running: Semaphore,
    test_timeout: Duration,
}

fn context(tenant: &str, reference: &str) -> String {
    serde_json::to_string(&[tenant, reference]).expect("strings serialize")
}

fn datasource(row: &Row) -> rusqlite::Result<DataSource> {
    let kind: String = row.get(2)?;
    Ok(DataSource {
        id: row.get(0)?,
        name: row.get(1)?,
        kind: DataSourceKind::parse(&kind).unwrap_or(DataSourceKind::Postgrest),
        description: row.get(3)?,
        is_active: row.get::<_, i64>(4)? != 0,
        target: row.get(5)?,
        credential_ref: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn summary(row: &Row) -> rusqlite::Result<CredentialSummary> {
    let kind: String = row.get(1)?;
    Ok(CredentialSummary {
        reference: row.get(0)?,
        kind: CredentialKind::parse(&kind).unwrap_or(CredentialKind::None),
        preview: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

impl Store {
    /// Opens or creates the database. `key` encrypts every credential in it.
    pub fn open(path: &Path, key: &str) -> Result<Self> {
        Self::with(Connection::open(path)?, key)
    }

    pub fn open_in_memory(key: &str) -> Result<Self> {
        Self::with(Connection::open_in_memory()?, key)
    }

    fn with(db: Connection, key: &str) -> Result<Self> {
        if key.chars().count() < MIN_KEY_LENGTH {
            return Err(Error::new(ErrorKind::Storage, format!("The credentials key must have at least {MIN_KEY_LENGTH} characters")));
        }
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "secure_delete", "ON")?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(SCHEMA)?;
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| Error::new(ErrorKind::Storage, format!("HTTP client: {e}")))?;
        Ok(Self {
            db: Mutex::new(db),
            cipher: Cipher::new(key),
            http,
            running: Semaphore::new(MAX_CONCURRENT),
            test_timeout: test_connection::TIMEOUT,
        })
    }

    pub fn set_test_timeout(&mut self, timeout: Duration) {
        self.test_timeout = timeout;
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
    pub fn create_datasource(&self, tenant: &str, body: &Value) -> Result<DataSource> {
        self.put_datasource(tenant, &uuid::Uuid::new_v4().to_string(), body)
    }

    /// PUT: create or replace under `id`.
    pub fn put_datasource(&self, tenant: &str, id: &str, body: &Value) -> Result<DataSource> {
        let input = datasources::parse_input(body)?;
        let db = self.db();
        let sql = format!(
            "INSERT INTO datasources (tenant_id, id, name, type, description, is_active, target, credential_ref, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (tenant_id, id) DO UPDATE SET
               name = excluded.name, type = excluded.type, description = excluded.description,
               is_active = excluded.is_active, target = excluded.target,
               credential_ref = excluded.credential_ref, updated_at = excluded.updated_at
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
                crate::now()
            ],
            datasource,
        )?;
        Ok(row)
    }

    /// Also removes the datasource's operations. Its credential stays.
    pub fn remove_datasource(&self, tenant: &str, id: &str) -> Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM datasource_operations WHERE tenant_id = ?1 AND datasource_id = ?2", [tenant, id])?;
        tx.execute("DELETE FROM datasources WHERE tenant_id = ?1 AND id = ?2", [tenant, id])?;
        tx.commit()?;
        Ok(())
    }

    // ---- credentials

    pub fn list_credentials(&self, tenant: &str) -> Result<Vec<CredentialSummary>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT ref, kind, preview, updated_at FROM datasource_credentials WHERE tenant_id = ?1 ORDER BY ref")?;
        let rows = stmt.query_map([tenant], summary)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn describe_credential(&self, tenant: &str, reference: &str) -> Result<Option<CredentialSummary>> {
        let db = self.db();
        Ok(db
            .query_row(
                "SELECT ref, kind, preview, updated_at FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2",
                [tenant, reference],
                summary,
            )
            .optional()?)
    }

    /// Create or replace. Returns the summary only.
    pub fn put_credential(&self, tenant: &str, reference: &str, body: &Value) -> Result<CredentialSummary> {
        if reference.trim().is_empty() {
            return Err(Error::invalid("A credential ref must be a non-empty string"));
        }
        let input = credentials::parse_input(body)?;
        let preview = input.preview();
        let ciphertext = match input {
            CredentialInput::None => None,
            ref secret => {
                let plain = serde_json::to_string(secret).map_err(Error::storage)?;
                Some(self.cipher.encrypt(&plain, &context(tenant, reference)))
            }
        };
        let updated_at = crate::now();
        self.db().execute(
            "INSERT INTO datasource_credentials (tenant_id, ref, kind, ciphertext, preview, key_version, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (tenant_id, ref) DO UPDATE SET
               kind = excluded.kind, ciphertext = excluded.ciphertext, preview = excluded.preview,
               key_version = excluded.key_version, updated_at = excluded.updated_at",
            params![tenant, reference, input.kind().as_str(), ciphertext, preview, VERSION, updated_at],
        )?;
        Ok(CredentialSummary { reference: reference.into(), kind: input.kind(), preview, updated_at })
    }

    /// Does not check whether a datasource still names the ref.
    pub fn remove_credential(&self, tenant: &str, reference: &str) -> Result<()> {
        self.db().execute("DELETE FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2", [tenant, reference])?;
        Ok(())
    }

    fn resolve(&self, tenant: &str, reference: &str) -> Result<Option<Resolved>> {
        let row: Option<Option<String>> = self
            .db()
            .query_row(
                "SELECT ciphertext FROM datasource_credentials WHERE tenant_id = ?1 AND ref = ?2",
                [tenant, reference],
                |r| r.get(0),
            )
            .optional()?;
        let Some(sealed) = row else { return Ok(None) };
        let Some(sealed) = sealed else { return Ok(Some(Resolved::None)) };
        let plain = self.cipher.decrypt(&sealed, &context(tenant, reference)).map_err(|e| Error::new(ErrorKind::Storage, e.0))?;
        let input: CredentialInput = serde_json::from_str(&plain).map_err(|_| Error::new(ErrorKind::Storage, "Stored credential is not readable"))?;
        Ok(Some(input.apply()))
    }

    /// `Ok(None)`: the datasource needs no credential. A named ref that does
    /// not resolve is an error, never an anonymous request.
    fn credential_for(&self, tenant: &str, ds: &DataSource) -> Result<Option<Resolved>> {
        match &ds.credential_ref {
            None => Ok(None),
            Some(r) => self
                .resolve(tenant, r)?
                .map(Some)
                .ok_or_else(|| Error::new(ErrorKind::Credential, format!("The credential \"{r}\" could not be resolved"))),
        }
    }

    // ---- connection test

    pub async fn test_datasource(&self, tenant: &str, id: &str) -> Result<ConnectionTest> {
        let ds = self.datasource_or_404(tenant, id)?;
        let credential = match self.credential_for(tenant, &ds) {
            Ok(c) => c,
            Err(e) if e.kind == ErrorKind::Credential => return Ok(test_connection::untested(&e.message)),
            Err(e) => return Err(e),
        };
        Ok(test_connection::test(&self.http, &ds, credential, self.test_timeout).await)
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

    /// Create or replace under `id`.
    pub fn put_operation(&self, tenant: &str, datasource_id: &str, id: &str, body: &Value) -> Result<Operation> {
        if !is_operation_id(id) {
            return Err(Error::invalid("An operation id is 1 to 128 letters, digits, _ . or -, starting with a letter or digit"));
        }
        let input = operations::parse_input(body)?;
        let ds = self.datasource_or_404(tenant, datasource_id)?;
        if ds.kind != DataSourceKind::Postgrest {
            return Err(Error::new(ErrorKind::Unsupported, "HTTP_GET operations need a POSTGREST datasource"));
        }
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
    /// object of declared parameter values, or null.
    pub async fn run_operation(&self, tenant: &str, datasource_id: &str, id: &str, parameters: &Value, limits: RunLimits) -> Result<QueryResult> {
        let _permit = self.running.try_acquire().map_err(|_| Error::new(ErrorKind::Busy, "Too many operations are running; retry in a moment"))?;
        let ds = self.datasource_or_404(tenant, datasource_id)?;
        if ds.kind != DataSourceKind::Postgrest {
            return Err(Error::new(ErrorKind::Unsupported, "Running BigQuery operations is not supported here yet"));
        }
        if !ds.is_active {
            return Err(Error::new(ErrorKind::Inactive, "The connection is not active"));
        }
        let op = self.get_operation(tenant, datasource_id, id)?.ok_or_else(|| Error::not_found("Operation not found"))?;
        if !op.input.is_active {
            return Err(Error::new(ErrorKind::Inactive, "The operation is not active"));
        }
        let credential = self.credential_for(tenant, &ds)?.unwrap_or(Resolved::None);
        let url = operations::request_url(&ds.target, &op.input, tenant, parameters)?;
        let mut declared: Vec<&str> = op.input.parameters.iter().map(|p| p.name.as_str()).collect();
        declared.extend(op.input.isolation.tenant_parameter.as_deref());
        run::execute(&self.http, url, &declared, &credential, limits).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store() -> Store {
        Store::open_in_memory(&"k".repeat(44)).unwrap()
    }

    #[test]
    fn refuses_a_short_key() {
        assert!(Store::open_in_memory("short").is_err());
    }

    #[test]
    fn datasources_are_keyed_by_tenant() {
        let s = store();
        let ds = s.create_datasource("a", &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": "https://data.example.com" })).unwrap();
        assert_eq!(s.list_datasources("a").unwrap(), std::slice::from_ref(&ds));
        assert!(s.list_datasources("b").unwrap().is_empty());
        assert!(s.get_datasource("b", &ds.id).unwrap().is_none());
        let json = serde_json::to_value(&ds).unwrap();
        assert_eq!(json["type"], "POSTGREST");
        assert_eq!(json["isActive"], true);
        assert!(json.get("credentialRef").is_none());
        s.remove_datasource("a", &ds.id).unwrap();
        assert!(s.list_datasources("a").unwrap().is_empty());
    }

    #[test]
    fn credentials_return_summaries_and_resolve_only_in_their_tenant() {
        let s = store();
        let sum = s.put_credential("a", "r1", &json!({ "kind": "BEARER", "token": "0123456789-secret" })).unwrap();
        assert_eq!(sum.preview.as_deref(), Some("…cret"));
        assert_eq!(serde_json::to_value(&sum).unwrap()["ref"], "r1");
        assert!(matches!(s.resolve("a", "r1").unwrap(), Some(Resolved::HttpAuth { .. })));
        assert!(s.resolve("b", "r1").unwrap().is_none());
        let none = s.put_credential("a", "r2", &json!({ "kind": "NONE" })).unwrap();
        assert_eq!(none.preview, None);
        assert!(matches!(s.resolve("a", "r2").unwrap(), Some(Resolved::None)));
        assert_eq!(s.list_credentials("a").unwrap().len(), 2);
        s.remove_credential("a", "r1").unwrap();
        assert!(s.describe_credential("a", "r1").unwrap().is_none());
    }

    #[test]
    fn a_ciphertext_moved_to_another_row_does_not_decrypt() {
        let s = store();
        s.put_credential("a", "r1", &json!({ "kind": "BEARER", "token": "0123456789-secret" })).unwrap();
        s.put_credential("a", "r2", &json!({ "kind": "BEARER", "token": "another-0123456789" })).unwrap();
        s.db()
            .execute_batch("UPDATE datasource_credentials SET ciphertext = (SELECT ciphertext FROM datasource_credentials WHERE ref = 'r1') WHERE ref = 'r2'")
            .unwrap();
        assert_eq!(s.resolve("a", "r2").unwrap_err().kind, ErrorKind::Storage);
    }

    #[test]
    fn operations_live_under_a_datasource() {
        let s = store();
        let ds = s.create_datasource("a", &json!({ "name": "Flota", "type": "POSTGREST", "isActive": true, "target": "https://data.example.com" })).unwrap();
        let body = json!({ "name": "Viajes", "kind": "HTTP_GET", "path": "rpc/trips" });
        assert_eq!(s.put_operation("a", "missing", "trips", &body).unwrap_err().kind, ErrorKind::NotFound);
        assert!(s.put_operation("a", &ds.id, "../x", &body).is_err());
        let op = s.put_operation("a", &ds.id, "trips", &body).unwrap();
        let json = serde_json::to_value(&op).unwrap();
        assert_eq!(json["connectionId"], ds.id);
        assert_eq!(json["isolation"], json!({ "credentialScoped": true }));
        assert_eq!(s.list_operations("a", &ds.id).unwrap(), [op]);
        let bq = s.create_datasource("a", &json!({ "name": "BQ", "type": "BIGQUERY", "isActive": true, "target": "p1.sales" })).unwrap();
        assert_eq!(s.put_operation("a", &bq.id, "x", &body).unwrap_err().kind, ErrorKind::Unsupported);
        s.remove_datasource("a", &ds.id).unwrap();
        assert!(s.get_operation("a", &ds.id, "trips").unwrap().is_none());
    }
}
