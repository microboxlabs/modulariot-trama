//! `POST /api/telemetry`: product events from the desktop app. Only names and values from
//! the closed list below are stored; anything else is dropped. The client address is not stored.

use crate::api::{body, S};
use crate::client_ip::Proxies;
use crate::db::{TelemetryRow, TelemetrySource};
use crate::error::{ApiError, ApiResult};
use crate::App;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::net::SocketAddr;

pub const PER_HOUR: u32 = 60;
pub const MAX_BODY_BYTES: usize = 16 * 1024;
pub const MAX_EVENTS: usize = 50;
const MAX_AGE_DAYS: i64 = 7;
const MAX_AHEAD_DAYS: i64 = 1;

pub enum Allowed {
    Boolean,
    OneOf(&'static [&'static str]),
    /// An available connection type of `dashboard_core::registry::TYPES`, or `other`.
    ConnectionKind,
}

const PROVIDERS: &[&str] = &["google", "microsoft", "github", "passwordless", "other"];
const EXPORT_FORMATS: &[&str] = &["png", "svg", "slides", "page", "report"];
const ERROR_SOURCES: &[&str] = &["exception", "rejection"];

/// Version 1 of the events. `src/telemetry/events.snapshot.json` mirrors it for the app.
pub const EVENTS: &[(&str, &[(&str, Allowed)])] = &[
    ("first_open", &[]),
    ("app_opened", &[]),
    ("signed_in", &[("provider", Allowed::OneOf(PROVIDERS))]),
    ("sign_in_failed", &[]),
    ("connection_tested", &[("kind", Allowed::ConnectionKind), ("ok", Allowed::Boolean)]),
    ("first_rows", &[("kind", Allowed::ConnectionKind)]),
    ("board_published", &[]),
    ("board_exported", &[("format", Allowed::OneOf(EXPORT_FORMATS))]),
    ("app_error", &[("source", Allowed::OneOf(ERROR_SOURCES))]),
];

fn connection_kinds() -> impl Iterator<Item = &'static str> {
    dashboard_core::registry::TYPES.iter().filter(|t| t.available).map(|t| t.id).chain(["other"])
}

impl Allowed {
    fn admits(&self, v: &Value) -> bool {
        match (self, v) {
            (Allowed::Boolean, Value::Bool(_)) => true,
            (Allowed::OneOf(set), Value::String(s)) => set.contains(&s.as_str()),
            (Allowed::ConnectionKind, Value::String(s)) => connection_kinds().any(|k| k == s),
            _ => false,
        }
    }

    fn spec(&self) -> Value {
        match self {
            Allowed::Boolean => json!("boolean"),
            Allowed::OneOf(set) => json!(set),
            Allowed::ConnectionKind => json!(connection_kinds().collect::<Vec<_>>()),
        }
    }
}

/// The event list as the snapshot writes it: `{ name: { prop: [values] | "boolean" } }`.
pub fn spec() -> Value {
    let events: Map<String, Value> = EVENTS
        .iter()
        .map(|(name, props)| ((*name).to_string(), Value::Object(props.iter().map(|(k, a)| ((*k).to_string(), a.spec())).collect())))
        .collect();
    Value::Object(events)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    installation: String,
    app_version: String,
    platform: String,
    events: Vec<Value>,
}

fn installation_ok(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn app_version_ok(s: &str) -> bool {
    (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
}

/// The event as stored, or None when anything in it is outside the list.
pub fn event(raw: &Value, now: DateTime<Utc>) -> Option<TelemetryRow> {
    let obj = raw.as_object()?;
    if obj.keys().any(|k| !matches!(k.as_str(), "name" | "at" | "props")) {
        return None;
    }
    let name = obj.get("name")?.as_str()?;
    let (_, allowed) = EVENTS.iter().find(|(n, _)| *n == name)?;
    let at = DateTime::parse_from_rfc3339(obj.get("at")?.as_str()?).ok()?.with_timezone(&Utc);
    if at < now - Duration::days(MAX_AGE_DAYS) || at > now + Duration::days(MAX_AHEAD_DAYS) {
        return None;
    }
    let props = match obj.get("props") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(_) => return None,
    };
    let known = props.iter().all(|(k, v)| allowed.iter().any(|(key, a)| key == k && a.admits(v)));
    if !known || props.len() != allowed.len() {
        return None;
    }
    Some(TelemetryRow { at: at.to_rfc3339_opts(SecondsFormat::Millis, true), name: name.to_string(), props: Value::Object(props).to_string() })
}

/// The signed-in subject and organisation; an absent or invalid token is anonymous.
async fn caller(app: &App, headers: &HeaderMap) -> (Option<String>, Option<String>) {
    let Ok(Some(who)) = app.verifier.from_headers(headers).await else { return (None, None) };
    let sub = who.sub.clone();
    let org = crate::api::organization(headers).ok().flatten();
    match app.tenancy.place(who, org.as_deref()).await {
        Ok(placed) => (Some(sub), placed.tenant),
        Err(_) => (Some(sub), None),
    }
}

pub async fn receive(State(app): S, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<(StatusCode, Json<Value>)> {
    let client = Proxies::new(app.config.trusted_proxies.clone(), app.config.trusted_proxy_hops).client(peer.ip(), &headers);
    app.telemetry.check_key(&client.to_string()).map_err(|_| ApiError::new("rate_limited", "Demasiadas solicitudes; espera un momento."))?;
    let batch: Batch = body(raw)?;
    if !installation_ok(&batch.installation) || !app_version_ok(&batch.app_version) || !matches!(batch.platform.as_str(), "macos" | "windows" | "linux") {
        return Err(ApiError::invalid("El lote de eventos no es válido."));
    }
    if batch.events.len() > MAX_EVENTS {
        return Err(ApiError::invalid(format!("Un lote admite hasta {MAX_EVENTS} eventos.")));
    }
    let now = Utc::now();
    let rows: Vec<TelemetryRow> = batch.events.iter().filter_map(|e| event(e, now)).collect();
    if !rows.is_empty() {
        let (subject, organization) = caller(&app, &headers).await;
        let received_at = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        let from = TelemetrySource {
            received_at: &received_at,
            installation: &batch.installation,
            subject: subject.as_deref(),
            organization: organization.as_deref(),
            app_version: &batch.app_version,
            platform: &batch.platform,
        };
        app.db.add_telemetry(&from, &rows)?;
    }
    Ok((StatusCode::ACCEPTED, Json(json!({ "status": "received" }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(offset: Duration) -> String {
        (Utc::now() + offset).to_rfc3339()
    }

    #[test]
    fn matches_the_app_snapshot() {
        let snapshot: Value = serde_json::from_str(include_str!("../../../../src/telemetry/events.snapshot.json")).unwrap();
        let ours = spec();
        assert_eq!(ours, snapshot, "update src/telemetry/events.snapshot.json:\n{}", serde_json::to_string_pretty(&ours).unwrap());
    }

    #[test]
    fn keeps_only_listed_names_props_and_values() {
        let now = Utc::now();
        let ok = |v: Value| event(&v, now).is_some();
        let t = at(Duration::zero());
        assert!(ok(json!({ "name": "app_opened", "at": t })));
        assert!(ok(json!({ "name": "app_opened", "at": t, "props": {} })));
        assert!(ok(json!({ "name": "connection_tested", "at": t, "props": { "kind": "POSTGRESQL", "ok": false } })));
        assert!(ok(json!({ "name": "connection_tested", "at": t, "props": { "kind": "other", "ok": true } })));
        assert!(ok(json!({ "name": "board_exported", "at": t, "props": { "format": "report" } })));

        assert!(!ok(json!({ "name": "query_run", "at": t })), "unknown name");
        assert!(!ok(json!({ "name": "app_opened", "at": t, "props": { "board": "Planta" } })), "unknown prop");
        assert!(!ok(json!({ "name": "signed_in", "at": t, "props": { "provider": "okta" } })), "value outside the set");
        assert!(!ok(json!({ "name": "signed_in", "at": t })), "missing prop");
        assert!(!ok(json!({ "name": "connection_tested", "at": t, "props": { "kind": "SQLSERVER", "ok": true } })), "type not shipped");
        assert!(!ok(json!({ "name": "connection_tested", "at": t, "props": { "kind": "POSTGRESQL", "ok": "yes" } })), "not a boolean");
        assert!(!ok(json!({ "name": "app_error", "at": t, "props": { "source": "exception", "message": "x" } })), "extra prop");
        assert!(!ok(json!({ "name": "app_opened", "at": t, "query": "select 1" })), "extra field");
        assert!(!ok(json!({ "name": "app_opened", "at": "ayer" })), "not RFC 3339");
        assert!(!ok(json!({ "name": "app_opened", "at": at(Duration::days(-8)) })), "too old");
        assert!(!ok(json!({ "name": "app_opened", "at": at(Duration::hours(25)) })), "too far ahead");
        assert!(!ok(json!("app_opened")));
    }

    #[test]
    fn stores_the_props_and_the_time_in_utc() {
        let now = Utc::now();
        let row = event(&json!({ "name": "signed_in", "at": "2026-12-10T09:00:00-03:00", "props": { "provider": "github" } }), DateTime::parse_from_rfc3339("2026-12-11T00:00:00Z").unwrap().with_timezone(&Utc)).unwrap();
        assert_eq!((row.name.as_str(), row.at.as_str(), row.props.as_str()), ("signed_in", "2026-12-10T12:00:00.000Z", r#"{"provider":"github"}"#));
        assert!(event(&json!({ "name": "first_open", "at": now.to_rfc3339() }), now).is_some_and(|r| r.props == "{}"));
    }

    #[test]
    fn checks_installation_and_version_formats() {
        assert!(installation_ok("6f1c2a9e-0b7d-4e2a-9c1f-1234567890ab"));
        assert!(!installation_ok("short"));
        assert!(!installation_ok("has space in it"));
        assert!(app_version_ok("0.1.1+dev"));
        assert!(!app_version_ok(""));
        assert!(!app_version_ok("1/2"));
    }
}
