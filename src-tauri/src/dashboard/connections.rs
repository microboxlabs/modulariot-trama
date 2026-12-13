//! Connections and credentials as Trama shows them: a server datasource or
//! credential summary, its status, where it lives and who uses it.

use super::client::{Actor, CredentialSummary, DashboardClient, DataSource, Error, ErrorKind};
use super::platform::{SessionState, SessionView};
use super::random_ref;
use dashboard_core::{ConnectionTest, DataSourceKind, Health, PoolState, State, Subject};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    #[serde(flatten)]
    pub datasource: DataSource,
    pub credential: Option<CredentialSummary>,
    /// `active`, `untested`, `failing` or `missing_credential`.
    pub status: &'static str,
    pub health: Health,
    pub origin: &'static str,
    /// Connections of its pool in this app; absent until the connection first runs a query.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<PoolState>,
    /// The ModularIoT connection only: the session and its organisation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionView>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsedBy {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    #[serde(flatten)]
    pub summary: CredentialSummary,
    /// `active`, `untested` or `failing`.
    pub status: &'static str,
    pub used_by: Vec<UsedBy>,
    pub origin: &'static str,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum CredentialChange {
    /// Leave the link as it is (a new connection then has none).
    Keep,
    /// The connection uses no credential.
    None,
    /// The connection waits for the person to pick or create one.
    Pending,
    /// Use an existing credential.
    Use {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// Create a new credential from a credential body and use it.
    Set {
        value: Value,
        #[serde(default)]
        name: Option<String>,
    },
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
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub settings: Option<Map<String, Value>>,
    pub credential: CredentialChange,
}

fn yes() -> bool {
    true
}

fn state_name(s: State) -> &'static str {
    match s {
        State::Active => "active",
        State::Untested => "untested",
        State::Failing => "failing",
    }
}

pub fn compose(ds: DataSource, creds: &[CredentialSummary], health: &HashMap<String, Health>, origin: &'static str, pool: Option<PoolState>) -> Connection {
    let credential = ds.credential_ref.as_ref().and_then(|r| creds.iter().find(|c| &c.reference == r).cloned());
    let health = health.get(&ds.id).cloned().unwrap_or_default();
    let required = ds.kind.spec().credential_required;
    let status = if (ds.credential_ref.is_some() || required) && credential.is_none() { "missing_credential" } else { state_name(health.state) };
    Connection { datasource: ds, credential, status, health, origin, pool, session: None }
}

/// The ModularIoT connection, present when the app has a platform.
fn platform_connection(client: &DashboardClient, health: &HashMap<String, Health>) -> Option<Connection> {
    let session = client.platform_view()?;
    let ds = dashboard_core::platform::datasource(&client.platform_target());
    let health = health.get(&ds.id).cloned().unwrap_or_default();
    let status = if session.state == SessionState::SignedIn { state_name(health.state) } else { "missing_credential" };
    Some(Connection { datasource: ds, credential: None, status, health, origin: client.origin, pool: None, session: Some(session) })
}

/// The project connection: active while the data engine is installed.
fn project_connection(client: &DashboardClient, health: &HashMap<String, Health>) -> Option<Connection> {
    let project = client.project()?;
    let ds = dashboard_core::project::datasource();
    let health = health.get(&ds.id).cloned().unwrap_or_default();
    let status = if project.engine_ready() { "active" } else { "untested" };
    Some(Connection { datasource: ds, credential: None, status, health, origin: client.origin, pool: None, session: None })
}

/// Every connection, the project connection first and the others by name.
pub fn list(client: &DashboardClient) -> Result<Vec<Connection>, Error> {
    let (sources, creds) = (client.datasources()?, client.credentials()?);
    let health = client.health_all(Subject::Connection)?;
    let mut out: Vec<_> = sources
        .into_iter()
        .map(|ds| {
            let pool = client.pool_state(&ds.id);
            compose(ds, &creds, &health, client.origin, pool)
        })
        .collect();
    out.extend(platform_connection(client, &health));
    out.sort_by_key(|c| c.datasource.name.to_lowercase());
    if let Some(project) = project_connection(client, &health) {
        out.insert(0, project);
    }
    Ok(out)
}

pub fn one(client: &DashboardClient, id: &str) -> Result<Connection, Error> {
    list(client)?.into_iter().find(|c| c.datasource.id == id).ok_or_else(|| Error::not_found("La conexión ya no existe"))
}

pub fn credentials(client: &DashboardClient) -> Result<Vec<Credential>, Error> {
    let sources = client.datasources()?;
    Ok(client
        .credentials()?
        .into_iter()
        .map(|summary| {
            let used_by = sources
                .iter()
                .filter(|d| d.credential_ref.as_deref() == Some(summary.reference.as_str()))
                .map(|d| UsedBy { id: d.id.clone(), name: d.name.clone() })
                .collect();
            let status = state_name(summary.health.as_ref().map_or(State::Untested, |h| h.state));
            Credential { summary, status, used_by, origin: client.origin }
        })
        .collect())
}

/// Create (no `reference`) or replace a credential. Only the summary comes back.
pub fn save_credential(client: &DashboardClient, reference: Option<&str>, value: &Value, actor: &Actor) -> Result<Credential, Error> {
    let reference = reference.map_or_else(random_ref, str::to_string);
    client.put_credential(&reference, value, actor)?;
    credentials(client)?.into_iter().find(|c| c.summary.reference == reference).ok_or_else(|| Error::not_found("La credencial ya no existe"))
}

/// Paths Trama keeps its own data in, which a SQLite connection may not open.
#[derive(Clone, Default)]
pub struct Guard {
    pub private: Vec<PathBuf>,
}

impl Guard {
    pub fn check_body(&self, body: &Value) -> Result<(), Error> {
        let kind = body.get("type").and_then(Value::as_str).and_then(DataSourceKind::parse);
        match kind {
            Some(k) => self.check(k, body.get("settings").and_then(Value::as_object)),
            None => Ok(()),
        }
    }

    fn check(&self, kind: DataSourceKind, settings: Option<&Map<String, Value>>) -> Result<(), Error> {
        if kind != DataSourceKind::Sqlite {
            return Ok(());
        }
        let Some(path) = settings.and_then(|s| s.get("path")).and_then(Value::as_str) else { return Ok(()) };
        let path = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        if self.private.iter().any(|p| path.starts_with(std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))) {
            return Err(Error::invalid("Ese archivo es parte de los datos de Trama y no se puede abrir como conexión"));
        }
        Ok(())
    }
}

pub fn save(client: &DashboardClient, guard: &Guard, input: SaveInput, actor: &Actor) -> Result<Connection, Error> {
    let existing = match &input.id {
        Some(id) => Some(client.datasource(id)?.ok_or_else(|| Error::not_found("La conexión ya no existe"))?),
        None => None,
    };
    if let Some(kind) = DataSourceKind::parse(&input.kind) {
        guard.check(kind, input.settings.as_ref())?;
    }
    let mut created = None;
    let credential_ref = match input.credential {
        CredentialChange::None => None,
        CredentialChange::Keep => existing.as_ref().and_then(|d| d.credential_ref.clone()),
        CredentialChange::Pending => Some(existing.as_ref().and_then(|d| d.credential_ref.clone()).unwrap_or_else(random_ref)),
        CredentialChange::Use { reference } => {
            if client.credential(&reference)?.is_none() {
                return Err(Error::not_found("La credencial ya no existe"));
            }
            Some(reference)
        }
        CredentialChange::Set { mut value, name } => {
            let r = random_ref();
            if let (Some(obj), Some(n)) = (value.as_object_mut(), name.or_else(|| Some(format!("Credencial de {}", input.name.trim())))) {
                obj.insert("name".into(), n.into());
            }
            client.put_credential(&r, &value, actor)?;
            created = Some(r.clone());
            Some(r)
        }
    };
    let mut body = json!({ "name": input.name, "type": input.kind, "isActive": input.is_active });
    if let Some(t) = input.target.filter(|t| !t.trim().is_empty()) {
        body["target"] = t.into();
    }
    if let Some(s) = input.settings {
        body["settings"] = Value::Object(s);
    }
    if let Some(d) = input.description.filter(|d| !d.trim().is_empty()) {
        body["description"] = d.into();
    }
    if let Some(r) = &credential_ref {
        body["credentialRef"] = r.clone().into();
    }
    let saved = match &input.id {
        Some(id) => client.put_datasource(id, &body, actor),
        None => client.create_datasource(&body, actor),
    };
    let saved = match saved {
        Ok(ds) => ds,
        Err(e) => {
            if let Some(r) = created {
                let _ = client.delete_credential(&r);
            }
            return Err(e);
        }
    };
    one(client, &saved.id)
}

pub fn delete(client: &DashboardClient, id: &str) -> Result<(), Error> {
    client.delete_datasource(id)
}

pub fn delete_credential(client: &DashboardClient, reference: &str) -> Result<(), Error> {
    client.delete_credential(reference).map_err(|e| match e.kind {
        ErrorKind::Conflict => Error::new(ErrorKind::Conflict, e.message.replace("The credential is used by", "La usan")),
        _ => e,
    })
}

pub async fn test(client: &DashboardClient, id: &str, actor: &Actor) -> Result<ConnectionTest, Error> {
    client.test_datasource(id, actor).await
}
