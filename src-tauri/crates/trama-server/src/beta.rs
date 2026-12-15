//! `POST /api/beta-requests`: the public site's form for beta access.

use crate::api::{body, S};
use crate::client_ip::Proxies;
use crate::db::BetaRequest;
use crate::error::{ApiError, ApiResult};
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;

pub const PER_HOUR: u32 = 5;
const MAX_EMAIL: usize = 254;
const MAX_NAME: usize = 120;
const MAX_COMPANY: usize = 160;
const MAX_USE: usize = 1000;

#[derive(Deserialize, Default)]
#[serde(default)]
struct Form {
    email: String,
    name: String,
    company: Option<String>,
    #[serde(rename = "use")]
    use_case: Option<String>,
    website: Option<String>,
}

pub(crate) fn email(raw: &str) -> Option<String> {
    let e = raw.trim().to_lowercase();
    if e.is_empty() || e.chars().count() > MAX_EMAIL || e.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let (local, domain) = e.split_once('@')?;
    let domain_ok = domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.') && !domain.contains('@');
    (!local.is_empty() && domain_ok).then_some(e)
}

fn optional(raw: Option<String>, max: usize, single_line: bool, what: &str) -> ApiResult<Option<String>> {
    let Some(text) = raw.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) else { return Ok(None) };
    if text.chars().count() > max {
        return Err(ApiError::invalid(format!("{what} admite hasta {max} caracteres.")));
    }
    if text.chars().any(|c| if single_line { c.is_control() } else { c.is_control() && c != '\n' && c != '\r' && c != '\t' }) {
        return Err(ApiError::invalid(format!("{what} tiene caracteres no válidos.")));
    }
    Ok(Some(text))
}

fn received() -> (StatusCode, Json<Value>) {
    (StatusCode::ACCEPTED, Json(json!({ "status": "received" })))
}

pub async fn request(State(app): S, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<(StatusCode, Json<Value>)> {
    let form: Form = body(raw)?;
    if form.website.as_deref().is_some_and(|w| !w.trim().is_empty()) {
        return Ok(received());
    }
    let email = email(&form.email).ok_or_else(|| ApiError::invalid("Escribe un correo válido."))?;
    let name = optional(Some(form.name), MAX_NAME, true, "El nombre")?.ok_or_else(|| ApiError::invalid("Escribe tu nombre."))?;
    let row = BetaRequest {
        email,
        name,
        company: optional(form.company, MAX_COMPANY, true, "La empresa")?,
        use_case: optional(form.use_case, MAX_USE, false, "El uso")?,
        created_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        notified_at: None,
        confirmed_at: None,
        attempts: 0,
    };
    let client = Proxies::new(app.config.trusted_proxies.clone(), app.config.trusted_proxy_hops).client(peer.ip(), &headers);
    app.beta.check_key(&client.to_string()).map_err(|_| ApiError::new("rate_limited", "Demasiadas solicitudes; espera un momento."))?;
    if app.db.add_beta_request(&row)? {
        crate::web_stats::beta_request(&app, &headers);
        if app.mailer.is_some() {
            let app = app.clone();
            tokio::spawn(async move { crate::mail::deliver(&app, &row).await });
        }
    }
    Ok(received())
}
