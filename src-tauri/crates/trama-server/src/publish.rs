//! The publish request and every check it passes before anything is stored.

use crate::db::Access;
use crate::error::{ApiError, ApiResult};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dashboard_core::credentials::{self, CredentialInput};
use dashboard_core::datasources::{self, DataSourceKind};
use dashboard_core::net::AddressPolicy;
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::time::Duration;
use trama_board::document::{self, Board};
use trama_board::live::Reading;

pub const MAX_BOARD_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_THUMBNAIL_BYTES: usize = 1024 * 1024;
pub const MAX_CONNECTIONS: usize = 50;
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
const PUBLISHABLE: [DataSourceKind; 5] = [DataSourceKind::Postgrest, DataSourceKind::Postgresql, DataSourceKind::Mysql, DataSourceKind::Mariadb, DataSourceKind::Bigquery];

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadConnection {
    pub id: String,
    pub connection: Value,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadCredential {
    #[serde(rename = "ref")]
    pub reference: String,
    pub credential: Value,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Confirm {
    pub connection_ids: Vec<String>,
    pub credential_refs: Vec<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Thumbnail {
    pub content_type: String,
    pub data: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishRequest {
    pub board: Value,
    pub connections: Vec<UploadConnection>,
    pub credentials: Vec<UploadCredential>,
    pub confirm: Confirm,
    #[serde(default)]
    pub thumbnail: Option<Thumbnail>,
    /// First publish only; later changes go through the access endpoint.
    #[serde(default)]
    pub access: Option<Access>,
    /// First publish only: people and teams invited with it.
    #[serde(default)]
    pub invites: Option<Invites>,
    /// The rows the desktop last read, by query id.
    #[serde(default)]
    pub data: BTreeMap<String, Reading>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Invites {
    #[serde(default)]
    pub emails: Vec<String>,
    #[serde(default)]
    pub teams: Vec<String>,
}

/// A checked request. `connections` and `credentials` are the ones the server can run; the board's other
/// queries show the rows in `data`.
pub struct Plan {
    pub board: Board,
    pub document: String,
    pub connections: Vec<(String, Value)>,
    pub credentials: Vec<(String, Value)>,
    pub data: Vec<(String, Reading, String)>,
    pub thumbnail: Option<(Vec<u8>, &'static str)>,
    pub access: Option<Access>,
    pub invites: Option<Invites>,
}

fn rule(code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError::new(code, message)
}

fn same_set(listed: &[String], sent: &[&String]) -> bool {
    let a: BTreeSet<&String> = listed.iter().collect();
    let b: BTreeSet<&String> = sent.iter().copied().collect();
    a.len() == listed.len() && b.len() == sent.len() && a == b
}

/// Credential body without `name`, which only the store reads.
fn credential_fields(body: &Value) -> Value {
    let mut b = body.clone();
    if let Some(o) = b.as_object_mut() {
        o.remove("name");
    }
    b
}

/// Hosts a connection and its credential reach, with the port to resolve.
fn hosts(kind: DataSourceKind, target: &str, settings: Option<&Map<String, Value>>, cred: Option<&CredentialInput>) -> Vec<(String, u16)> {
    let mut out = Vec::new();
    match kind {
        DataSourceKind::Postgrest => out.extend(dashboard_core::net::url_host(target)),
        _ => {
            if let Some(s) = settings {
                if let (Some(h), Some(p)) = (s.get("host").and_then(Value::as_str), s.get("port").and_then(Value::as_u64)) {
                    out.push((h.to_string(), u16::try_from(p).unwrap_or(0)));
                }
            }
        }
    }
    if let Some(CredentialInput::OAuth2ClientCredentials { token_url, .. }) = cred {
        out.extend(dashboard_core::net::url_host(token_url));
    }
    out
}

/// Whether every address `host` resolves to within 5 s is one the server may reach.
async fn reachable(policy: &AddressPolicy, host: &str, port: u16) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let found = tokio::time::timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host((bare, port))).await;
    let addrs: Vec<SocketAddr> = match found {
        Ok(Ok(a)) => a.collect(),
        _ => Vec::new(),
    };
    !addrs.is_empty() && addrs.iter().all(|a| policy(a.ip()))
}

fn thumbnail(t: &Thumbnail) -> ApiResult<(Vec<u8>, &'static str)> {
    let bad = |m: &str| ApiError::new("invalid_thumbnail", m.to_string());
    let bytes = STANDARD.decode(t.data.as_bytes()).map_err(|_| bad("La miniatura no está en base64."))?;
    if bytes.len() > MAX_THUMBNAIL_BYTES {
        return Err(bad("La miniatura pesa más de 1 MB."));
    }
    let ext = match trama_board::assets::kind_of(&bytes) {
        Some(e @ ("png" | "jpg" | "webp")) => e,
        _ => return Err(bad("La miniatura debe ser PNG, JPEG o WebP.")),
    };
    let declared = match t.content_type.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        _ => "",
    };
    if declared != ext {
        return Err(bad("El tipo de la miniatura no coincide con su contenido."));
    }
    Ok((bytes, ext))
}

/// The confirmed lists match the uploaded ones; returns the credential references.
fn check_lists(req: &PublishRequest) -> ApiResult<Vec<&String>> {
    let ids: Vec<&String> = req.connections.iter().map(|c| &c.id).collect();
    let refs: Vec<&String> = req.credentials.iter().map(|c| &c.reference).collect();
    if !same_set(&req.confirm.connection_ids, &ids) || !same_set(&req.confirm.credential_refs, &refs) {
        return Err(rule("upload_list_mismatch", "Las conexiones y credenciales enviadas no son las confirmadas."));
    }
    Ok(refs)
}

/// Credentials by reference; `None` for one the dashboard rules refuse.
fn parse_credentials(uploads: &[UploadCredential]) -> BTreeMap<String, Option<CredentialInput>> {
    uploads.iter().map(|c| (c.reference.clone(), document::is_id(&c.reference).then(|| credentials::parse_input(&credential_fields(&c.credential)).ok()).flatten())).collect()
}

/// The connection as the server would store it, or why the server cannot run it.
fn connection_input(c: &UploadConnection) -> Result<datasources::DataSourceInput, &'static str> {
    if !document::is_id(&c.id) {
        return Err("invalid id");
    }
    let kind = c.connection.get("type").and_then(Value::as_str).and_then(DataSourceKind::parse);
    if kind.is_some_and(|k| !PUBLISHABLE.contains(&k)) {
        return Err("type");
    }
    let input = datasources::parse_input(&c.connection).map_err(|_| "invalid body")?;
    if input.settings.as_ref().is_some_and(|s| s.get("caCert").is_some_and(|v| !v.is_null())) {
        return Err("local certificate");
    }
    Ok(input)
}

/// Whether the server can run `c`: a publishable type, a valid credential, and public addresses.
async fn runnable(c: &UploadConnection, creds: &BTreeMap<String, Option<CredentialInput>>, policy: &AddressPolicy) -> Result<(), &'static str> {
    let input = connection_input(c)?;
    let cred = match &input.credential_ref {
        Some(r) => Some(creds.get(r).and_then(Option::as_ref).ok_or("invalid credential")?),
        None => None,
    };
    for (host, port) in hosts(input.kind, &input.target, input.settings.as_ref(), cred) {
        if !reachable(policy, &host, port).await {
            return Err("address");
        }
    }
    Ok(())
}

/// Checks the whole request; nothing is stored until it passes. A connection the server cannot run
/// does not fail it: its queries show the rows the desktop sends.
pub async fn check(req: PublishRequest, policy: &AddressPolicy) -> ApiResult<Plan> {
    let document = serde_json::to_string(&req.board).map_err(ApiError::internal)?;
    if document.len() > MAX_BOARD_BYTES {
        return Err(ApiError::new("body_too_large", "La pizarra pesa más de 4 MB."));
    }
    let board = document::check(&req.board).map_err(|e| ApiError::new("invalid_board", e.message).with("field", e.field))?;
    if req.connections.len() > MAX_CONNECTIONS {
        return Err(ApiError::invalid(format!("A lo más {MAX_CONNECTIONS} conexiones por pizarra.")));
    }

    let refs = check_lists(&req)?;
    let creds = parse_credentials(&req.credentials);
    let mut named = BTreeSet::new();
    let mut kept = BTreeSet::new();
    for c in &req.connections {
        if !board.connection_ids.contains(&c.id) {
            return Err(rule("connection_unused", "La conexión no la usa ninguna consulta de la pizarra.").with("connectionId", &c.id));
        }
        let reference = c.connection.get("credentialRef").and_then(Value::as_str).map(str::to_string);
        if let Some(r) = &reference {
            if !creds.contains_key(r) {
                return Err(rule("credential_not_listed", "La credencial de la conexión no está en la lista confirmada.").with("connectionId", &c.id));
            }
            named.insert(r.clone());
        }
        match runnable(c, &creds, policy).await {
            Ok(()) => {
                kept.insert(c.id.clone());
            }
            Err(reason) => tracing::info!(connection = %c.id, reason, "the desktop sends this connection's rows"),
        }
    }
    if let Some(r) = refs.iter().find(|r| !named.contains(**r)) {
        return Err(rule("upload_list_mismatch", "Una credencial enviada no la usa ninguna conexión.").with("credentialRef", r));
    }

    let thumbnail = req.thumbnail.as_ref().map(thumbnail).transpose()?;
    let data = crate::readings::check(req.data, |id| board.queries.contains_key(id))?;
    let connections: Vec<(String, Value)> = req.connections.into_iter().filter(|c| kept.contains(&c.id)).map(|c| (c.id, c.connection)).collect();
    let used: BTreeSet<&str> = connections.iter().filter_map(|(_, c)| c.get("credentialRef").and_then(Value::as_str)).collect();
    let credentials = req.credentials.into_iter().filter(|c| used.contains(c.reference.as_str())).map(|c| (c.reference, c.credential)).collect();
    Ok(Plan { board, document, connections, credentials, data, thumbnail, access: req.access, invites: req.invites })
}
