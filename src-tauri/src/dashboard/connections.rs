//! Connections as Trama shows them: a server datasource, the summary of its
//! credential, and a status. One credential per connection, under its own ref.

use super::client::{CredentialSummary, DashboardClient, DataSource, Error};
use super::random_ref;
use dashboard_core::ConnectionTest;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    #[serde(flatten)]
    pub datasource: DataSource,
    pub credential: Option<CredentialSummary>,
    /// `ok`, `missing_credential` or `test_failed`.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_test: Option<ConnectionTest>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum CredentialChange {
    /// Leave the credential as it is (a new connection then waits for one).
    Keep,
    /// The target needs no credential.
    None,
    /// Store or replace the credential. `value` is the server's credential body.
    Set { value: Value },
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default = "yes")]
    pub is_active: bool,
    pub target: String,
    pub credential: CredentialChange,
}

fn yes() -> bool {
    true
}

/// Last test result per connection id, for this run of the app.
#[derive(Default)]
pub struct Tests(Mutex<HashMap<String, ConnectionTest>>);

impl Tests {
    fn get(&self, id: &str) -> Option<ConnectionTest> {
        self.0.lock().unwrap().get(id).cloned()
    }
    fn set(&self, id: &str, v: ConnectionTest) {
        self.0.lock().unwrap().insert(id.into(), v);
    }
    fn clear(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }
}

pub fn compose(ds: DataSource, creds: &[CredentialSummary], tests: &Tests) -> Connection {
    let credential = ds.credential_ref.as_ref().and_then(|r| creds.iter().find(|c| &c.reference == r).cloned());
    let last_test = tests.get(&ds.id);
    let failed = last_test.as_ref().is_some_and(|t| !t.success);
    let status = if ds.credential_ref.is_some() && credential.is_none() {
        "missing_credential"
    } else if failed {
        "test_failed"
    } else {
        "ok"
    };
    Connection { datasource: ds, credential, status, last_test }
}

pub fn list(client: &DashboardClient, tests: &Tests) -> Result<Vec<Connection>, Error> {
    let (sources, creds) = (client.datasources()?, client.credentials()?);
    let mut out: Vec<_> = sources.into_iter().map(|ds| compose(ds, &creds, tests)).collect();
    out.sort_by_key(|c| c.datasource.name.to_lowercase());
    Ok(out)
}

pub fn save(client: &DashboardClient, tests: &Tests, input: SaveInput) -> Result<Connection, Error> {
    let existing = match &input.id {
        Some(id) => Some(client.datasource(id)?.ok_or_else(|| Error::not_found("La conexión ya no existe"))?),
        None => None,
    };
    let old_ref = existing.as_ref().and_then(|d| d.credential_ref.clone());
    let credential_ref = match &input.credential {
        CredentialChange::None => None,
        CredentialChange::Keep if existing.is_some() => old_ref.clone(),
        CredentialChange::Keep | CredentialChange::Set { .. } => Some(old_ref.clone().unwrap_or_else(random_ref)),
    };
    let fresh_secret = matches!(input.credential, CredentialChange::Set { .. }) && old_ref.is_none();
    if let (CredentialChange::Set { value }, Some(r)) = (&input.credential, &credential_ref) {
        client.put_credential(r, value)?;
    }
    let mut body = json!({
        "name": input.name,
        "type": input.kind,
        "isActive": input.is_active,
        "target": input.target,
    });
    if let Some(d) = input.description.filter(|d| !d.trim().is_empty()) {
        body["description"] = d.into();
    }
    if let Some(r) = &credential_ref {
        body["credentialRef"] = r.clone().into();
    }
    let saved = match &input.id {
        Some(id) => client.put_datasource(id, &body),
        None => client.create_datasource(&body),
    };
    let saved = match saved {
        Ok(ds) => ds,
        Err(e) => {
            if let (true, Some(r)) = (fresh_secret, &credential_ref) {
                let _ = client.delete_credential(r);
            }
            return Err(e);
        }
    };
    if let (Some(old), None) = (&old_ref, &credential_ref) {
        remove_unused_credential(client, old)?;
    }
    tests.clear(&saved.id);
    Ok(compose(saved, &client.credentials()?, tests))
}

fn remove_unused_credential(client: &DashboardClient, reference: &str) -> Result<(), Error> {
    let in_use = client.datasources()?.iter().any(|d| d.credential_ref.as_deref() == Some(reference));
    if !in_use {
        client.delete_credential(reference)?;
    }
    Ok(())
}

pub fn delete(client: &DashboardClient, tests: &Tests, id: &str) -> Result<(), Error> {
    let Some(ds) = client.datasource(id)? else { return Ok(()) };
    client.delete_datasource(id)?;
    if let Some(r) = ds.credential_ref {
        remove_unused_credential(client, &r)?;
    }
    tests.clear(id);
    Ok(())
}

pub async fn test(client: &DashboardClient, tests: &Tests, id: &str) -> Result<ConnectionTest, Error> {
    let result = client.test_datasource(id).await?;
    tests.set(id, result.clone());
    Ok(result)
}
