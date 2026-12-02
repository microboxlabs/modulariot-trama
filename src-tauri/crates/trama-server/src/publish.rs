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
use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::time::Duration;
use trama_board::document::{self, Board};

pub const MAX_BOARD_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_THUMBNAIL_BYTES: usize = 1024 * 1024;
pub const MAX_CONNECTIONS: usize = 50;
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
const PLATFORM_SESSION: &str = "Usa datos de tu sesión de ModularIoT; aún no se puede publicar.";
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
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Invites {
    #[serde(default)]
    pub emails: Vec<String>,
    #[serde(default)]
    pub teams: Vec<String>,
}

/// A checked request.
pub struct Plan {
    pub board: Board,
    pub document: String,
    pub connections: Vec<(String, Value)>,
    pub credentials: Vec<(String, Value)>,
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

async fn check_host(policy: &AddressPolicy, connection: &str, host: &str, port: u16) -> ApiResult<()> {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let found = tokio::time::timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host((bare, port))).await;
    let addrs: Vec<SocketAddr> = match found {
        Ok(Ok(a)) => a.collect(),
        _ => Vec::new(),
    };
    if addrs.is_empty() {
        return Err(rule("host_unresolvable", format!("No se pudo resolver el servidor «{host}».")).with("connectionId", connection).with("host", host));
    }
    if addrs.iter().any(|a| !policy(a.ip())) {
        return Err(rule("private_address", format!("«{host}» es una dirección local o privada; el servidor no se conecta a ella.")).with("connectionId", connection).with("host", host));
    }
    Ok(())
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

/// The confirmed lists match the uploaded ones and cover every connection of the board; returns the credential references.
fn check_lists<'a>(req: &'a PublishRequest, board: &Board) -> ApiResult<Vec<&'a String>> {
    let ids: Vec<&String> = req.connections.iter().map(|c| &c.id).collect();
    let refs: Vec<&String> = req.credentials.iter().map(|c| &c.reference).collect();
    if !same_set(&req.confirm.connection_ids, &ids) || !same_set(&req.confirm.credential_refs, &refs) {
        return Err(rule("upload_list_mismatch", "Las conexiones y credenciales enviadas no son las confirmadas."));
    }
    if board.connection_ids.iter().any(|c| c == dashboard_core::platform::CONNECTION_ID) {
        return Err(rule("platform_session_not_publishable", PLATFORM_SESSION).with("connectionId", dashboard_core::platform::CONNECTION_ID));
    }
    if let Some(missing) = board.connection_ids.iter().find(|c| !ids.contains(c)) {
        return Err(rule("connection_not_listed", "La pizarra usa una conexión que no está en la lista confirmada.").with("connectionId", missing));
    }
    Ok(refs)
}

fn parse_credentials(uploads: &[UploadCredential]) -> ApiResult<Vec<(String, CredentialInput)>> {
    let mut parsed = Vec::new();
    for c in uploads {
        if !document::is_id(&c.reference) {
            return Err(rule("invalid_credential", "Identificador de credencial no válido.").with("credentialRef", &c.reference));
        }
        let input = credentials::parse_input(&credential_fields(&c.credential))
            .map_err(|e| rule("invalid_credential", e.message).with("credentialRef", &c.reference))?;
        parsed.push((c.reference.clone(), input));
    }
    Ok(parsed)
}

fn connection_input(c: &UploadConnection) -> ApiResult<datasources::DataSourceInput> {
    let deny = |code: &'static str, m: &str| rule(code, m.to_string()).with("connectionId", &c.id);
    if !document::is_id(&c.id) {
        return Err(deny("invalid_connection", "Identificador de conexión no válido."));
    }
    let kind = c.connection.get("type").and_then(Value::as_str).and_then(DataSourceKind::parse);
    if kind == Some(DataSourceKind::Sqlite) {
        return Err(deny("sqlite_not_publishable", "Las conexiones SQLite leen un archivo de este computador y no se pueden compartir."));
    }
    if kind == Some(DataSourceKind::Modulariot) {
        return Err(deny("platform_session_not_publishable", PLATFORM_SESSION));
    }
    if kind == Some(DataSourceKind::Mapbox) {
        return Err(deny("connection_type_not_publishable", "Las conexiones de Mapbox no se publican con la pizarra."));
    }
    if kind.is_some_and(|k| !PUBLISHABLE.contains(&k)) {
        return Err(deny("connection_type_not_publishable", "Este tipo de conexión no se puede compartir."));
    }
    let input = datasources::parse_input(&c.connection).map_err(|e| rule("invalid_connection", e.message).with("connectionId", &c.id))?;
    if input.settings.as_ref().is_some_and(|s| s.get("caCert").is_some_and(|v| !v.is_null())) {
        return Err(deny("ca_cert_not_publishable", "La conexión usa un certificado de CA de un archivo local; quítalo para compartirla."));
    }
    Ok(input)
}

/// Checks the whole request; nothing is stored until it passes.
pub async fn check(req: PublishRequest, policy: &AddressPolicy) -> ApiResult<Plan> {
    let document = serde_json::to_string(&req.board).map_err(ApiError::internal)?;
    if document.len() > MAX_BOARD_BYTES {
        return Err(ApiError::new("body_too_large", "La pizarra pesa más de 4 MB."));
    }
    let board = document::check(&req.board).map_err(|e| ApiError::new("invalid_board", e.message).with("field", e.field))?;
    if req.connections.len() > MAX_CONNECTIONS {
        return Err(ApiError::invalid(format!("A lo más {MAX_CONNECTIONS} conexiones por pizarra.")));
    }

    let refs = check_lists(&req, &board)?;
    let parsed_creds = parse_credentials(&req.credentials)?;

    let mut used_creds = BTreeSet::new();
    for c in &req.connections {
        let deny = |code: &'static str, m: &str| rule(code, m.to_string()).with("connectionId", &c.id);
        let input = connection_input(c)?;
        if !board.connection_ids.contains(&c.id) {
            return Err(deny("connection_unused", "La conexión no la usa ninguna consulta de la pizarra."));
        }
        let cred = match &input.credential_ref {
            Some(r) => {
                let found = parsed_creds.iter().find(|(name, _)| name == r).ok_or_else(|| deny("credential_not_listed", "La credencial de la conexión no está en la lista confirmada."))?;
                used_creds.insert(r.clone());
                Some(&found.1)
            }
            None => None,
        };
        for (host, port) in hosts(input.kind, &input.target, input.settings.as_ref(), cred) {
            check_host(policy, &c.id, &host, port).await?;
        }
    }
    if let Some(r) = refs.iter().find(|r| !used_creds.contains(**r)) {
        return Err(rule("upload_list_mismatch", "Una credencial enviada no la usa ninguna conexión.").with("credentialRef", r));
    }

    let thumbnail = req.thumbnail.as_ref().map(thumbnail).transpose()?;
    Ok(Plan {
        board,
        document,
        connections: req.connections.into_iter().map(|c| (c.id, c.connection)).collect(),
        credentials: req.credentials.into_iter().map(|c| (c.reference, c.credential)).collect(),
        thumbnail,
        access: req.access,
        invites: req.invites,
    })
}
