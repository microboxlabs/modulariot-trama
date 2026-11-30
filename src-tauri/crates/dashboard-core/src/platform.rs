//! The ModularIoT connection: queries on the platform's organisation API,
//! sent with the signed-in person's token for the active organisation.
//! Nothing here is stored; the session comes with each run.

use crate::datasources::{DataSource, DataSourceKind};
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::net::secure_url_problem;
use crate::operations::{resolve_values, resolved_path, OperationInput, MAX_URL};
use reqwest::Url;
use serde_json::Value;
use std::fmt;

/// The id board queries use for the ModularIoT connection.
pub const CONNECTION_ID: &str = "modulariot";
const MAX_TOKEN: usize = 16 * 1024;

/// What one run needs: where the API is, the token and the organisation slug.
#[derive(Clone, PartialEq)]
pub struct Session {
    api_base: Url,
    token: String,
    organization: String,
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Session").field("api_base", &self.api_base.as_str()).field("organization", &self.organization).finish_non_exhaustive()
    }
}

/// The API base URL: https (http only on loopback), no userinfo, query or fragment.
pub fn api_base(raw: &str) -> Result<Url> {
    let raw = raw.trim();
    if let Some(problem) = secure_url_problem(raw, "The ModularIoT API URL") {
        return Err(Error::invalid(problem).at(Stage::Config));
    }
    let mut url = Url::parse(raw).map_err(|_| Error::invalid("The ModularIoT API URL is not a URL").at(Stage::Config))?;
    if url.query().is_some() {
        return Err(Error::invalid("The ModularIoT API URL has a query string").at(Stage::Config));
    }
    url.path_segments_mut().map_err(|_| Error::invalid("The ModularIoT API URL cannot take a path").at(Stage::Config))?.pop_if_empty();
    Ok(url)
}

/// An organisation slug: 1 to 128 of letters, digits, `_ . -`, not `.` or `..`.
pub fn is_organization(slug: &str) -> bool {
    !slug.is_empty() && slug.len() <= 128 && slug != "." && slug != ".." && slug.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

impl Session {
    pub fn new(api_base: &str, token: &str, organization: &str) -> Result<Self> {
        let api_base = self::api_base(api_base)?;
        if token.trim().is_empty() || token.len() > MAX_TOKEN || token.chars().any(|c| c.is_control() || c == ' ') {
            return Err(Error::new(ErrorKind::Credential, "The session token cannot be sent").at(Stage::Credential));
        }
        if !is_organization(organization) {
            return Err(Error::invalid("The active organisation is not a valid slug").at(Stage::Config));
        }
        Ok(Self { api_base, token: token.to_string(), organization: organization.to_string() })
    }

    pub fn organization(&self) -> &str {
        &self.organization
    }

    pub(crate) fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// `{api}/api/v1/orgs/{organization}`, the root every query path is under.
pub fn organization_root(api_base: &Url, organization: &str) -> Url {
    let mut url = api_base.clone();
    if let Ok(mut s) = url.path_segments_mut() {
        s.pop_if_empty().extend(["api", "v1", "orgs", organization]);
    }
    url
}

/// The request URL: the organisation root, the query path with its `{name}`
/// segments filled, then the other parameters as query pairs.
pub fn request_url(session: &Session, op: &OperationInput, supplied: &Value) -> Result<Url> {
    let values = resolve_values(op, supplied)?;
    let (segments, in_path) = resolved_path(op, &values)?;
    let mut url = organization_root(&session.api_base, &session.organization);
    url.path_segments_mut().map_err(|_| Error::invalid("The ModularIoT API URL cannot take a path"))?.extend(&segments);
    {
        let mut query = url.query_pairs_mut();
        for (p, value) in &values {
            let Some(value) = value.as_ref().filter(|_| !in_path.contains(&p.name.as_str())) else { continue };
            let text = match value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            query.append_pair(&p.name, &text);
        }
    }
    if url.query() == Some("") {
        url.set_query(None);
    }
    if url.as_str().len() > MAX_URL {
        return Err(Error::invalid("The request URL is too long"));
    }
    Ok(url)
}

/// The connection as lists and activity records show it; `target` is the organisation root or empty.
pub fn datasource(target: &str) -> DataSource {
    DataSource {
        id: CONNECTION_ID.into(),
        name: "ModularIoT".into(),
        kind: DataSourceKind::Modulariot,
        description: None,
        is_active: true,
        target: target.into(),
        credential_ref: None,
        settings: None,
        updated_at: crate::now(),
    }
}

pub fn no_session() -> Error {
    Error::new(ErrorKind::Credential, "No hay una sesión de ModularIoT. Inicia sesión para leer estos datos.").at(Stage::Credential)
}

/// `explain`, naming the places catalogue when a query on it is refused.
pub fn explain_for(path: &str, e: Error) -> Error {
    if e.status == Some(403) && (path == "places" || path.starts_with("places/")) {
        return Error::new(ErrorKind::Upstream, "Tu usuario no tiene permiso para ver los lugares de esta organización.").at(Stage::Auth).with_status(403);
    }
    explain(e)
}

/// The platform's 401, 403 and 404 in words for the person.
pub fn explain(e: Error) -> Error {
    match e.status {
        Some(401) => Error::new(ErrorKind::Credential, "Tu sesión de ModularIoT venció o ya no es válida. Inicia sesión de nuevo.").at(Stage::Auth).with_status(401),
        Some(403) => Error::new(ErrorKind::Upstream, "Tu usuario no tiene permiso para ver estos datos en la organización activa.").at(Stage::Auth).with_status(403),
        Some(404) => Error::new(ErrorKind::Upstream, "La plataforma no encontró este recurso en la organización activa.").at(Stage::Http).with_status(404),
        _ => e,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::operations::parse_query;
    use serde_json::json;

    fn session() -> Session {
        Session::new("https://api.example.com/", "tok", "flota-norte").unwrap()
    }

    #[test]
    fn paths_stay_under_the_organisation() {
        let q = parse_query(&json!({ "kind": "HTTP_GET", "path": "control-tower/map/positions" })).unwrap();
        assert_eq!(request_url(&session(), &q, &Value::Null).unwrap().as_str(), "https://api.example.com/api/v1/orgs/flota-norte/control-tower/map/positions");
        let prefixed = Session::new("https://api.example.com/miot", "tok", "o").unwrap();
        assert_eq!(request_url(&prefixed, &q, &Value::Null).unwrap().path(), "/miot/api/v1/orgs/o/control-tower/map/positions");
        for path in ["../x", "a/../../iam", "https://evil.example/x", "a?org=otra", "a#b", "%2e%2e/x", "a//b"] {
            assert!(parse_query(&json!({ "kind": "HTTP_GET", "path": path })).is_err(), "{path}");
        }
        let asset = parse_query(&json!({ "kind": "HTTP_GET", "path": "control-tower/map/assets/{unidad}/signal", "parameters": [{ "name": "unidad", "type": "string", "required": true }] })).unwrap();
        let url = request_url(&session(), &asset, &json!({ "unidad": "AB 12/../x" }));
        assert!(url.is_err(), "a value with / is refused");
        let url = request_url(&session(), &asset, &json!({ "unidad": "AB 12" })).unwrap();
        assert_eq!(url.path(), "/api/v1/orgs/flota-norte/control-tower/map/assets/AB%2012/signal");
    }

    #[test]
    fn checks_the_session() {
        assert!(Session::new("http://api.example.com", "t", "o").is_err());
        assert!(Session::new("https://api.example.com?x=1", "t", "o").is_err());
        assert!(Session::new("https://u:p@api.example.com", "t", "o").is_err());
        assert!(Session::new("https://api.example.com", "", "o").is_err());
        assert!(Session::new("https://api.example.com", "a b", "o").is_err());
        assert!(Session::new("https://api.example.com", "t", "../o").is_err());
        assert!(Session::new("https://api.example.com", "t", "a/b").is_err());
        assert!(Session::new("http://127.0.0.1:9", "t", "o").is_ok());
        assert!(!format!("{:?}", Session::new("https://api.example.com", "secret-token", "o").unwrap()).contains("secret"));
    }

    #[test]
    fn explains_platform_refusals() {
        let up = |s: u16| Error::new(ErrorKind::Upstream, "x").at(Stage::Auth).with_status(s);
        assert_eq!(explain(up(401)).kind, ErrorKind::Credential);
        assert_eq!(explain(up(403)).status, Some(403));
        assert!(explain(up(403)).message.contains("permiso"));
        assert!(explain(up(404)).message.contains("no encontró"));
        assert_eq!(explain(up(500)).message, "x");
        assert!(explain_for("places/items", up(403)).message.contains("lugares"));
        assert!(explain_for("control-tower/map/positions", up(403)).message.contains("estos datos"));
    }
}
