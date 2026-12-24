//! The tables of SHARING.md that `src/sharing/contract.snapshot.json` mirrors for the UI.

use crate::config::Config;
use serde_json::{json, Map, Value};

/// `(method, path, auth)`. Auth: `session` (a valid token), `owner` (the share's owner),
/// `viewer` (owner, invited, organisation, or anyone on a link share), `runner` (a runner token), `none`, `dev`.
pub const ENDPOINTS: &[(&str, &str, &str)] = &[
    ("GET", "/healthz", "none"),
    ("GET", "/api/info", "none"),
    ("GET", "/api/me", "session"),
    ("GET", "/api/organizations", "session"),
    ("PUT", "/api/assets/{name}", "session"),
    ("POST", "/api/shares", "session"),
    ("GET", "/api/shares", "session"),
    ("GET", "/api/shares/{id}", "owner"),
    ("GET", "/api/shares/{id}/board", "owner"),
    ("POST", "/api/shares/{id}/versions", "owner"),
    ("PUT", "/api/shares/{id}/data", "owner"),
    ("PATCH", "/api/shares/{id}/access", "owner"),
    ("POST", "/api/shares/{id}/invites", "owner"),
    ("DELETE", "/api/shares/{id}/invites/{email}", "owner"),
    ("DELETE", "/api/shares/{id}/teams/{team}", "owner"),
    ("DELETE", "/api/shares/{id}", "owner"),
    ("GET", "/api/connections", "session"),
    ("GET", "/api/directory", "session"),
    ("POST", "/api/runners", "session"),
    ("GET", "/api/runners", "session"),
    ("DELETE", "/api/runners/{id}", "session"),
    ("POST", "/api/runner/stream", "runner"),
    ("POST", "/api/runner/jobs/{job}", "runner"),
    ("GET", "/api/view/{id}", "viewer"),
    ("GET", "/api/view/{id}/thumbnail", "viewer"),
    ("GET", "/api/view/{id}/assets/{name}", "viewer"),
    ("POST", "/api/view/{id}/ticket", "viewer"),
    ("GET", "/api/view/{id}/events", "viewer"),
    ("POST", "/api/view/{id}/lookup", "viewer"),
    ("POST", "/dev/token", "dev"),
];

pub const EVENTS: [&str; 5] = ["ready", "update", "version", "revoked", "expired"];
pub const REVOKED_REASONS: [&str; 3] = ["unpublished", "access", "shutdown"];
pub const ROLES: [&str; 3] = ["propietario", "lector", "publico"];

pub const MAX_REQUEST_BYTES: usize = 64 * 1024;
pub const MAX_PUBLISH_BYTES: usize = 16 * 1024 * 1024;

fn fixed_limits() -> Map<String, Value> {
    let v = json!({
        "maxRequestBytes": MAX_REQUEST_BYTES,
        "maxPublishBytes": MAX_PUBLISH_BYTES,
        "maxBoardBytes": crate::publish::MAX_BOARD_BYTES,
        "maxDataBytes": crate::readings::MAX_DATA_BYTES,
        "maxAssetBytes": trama_board::assets::MAX_BYTES,
        "maxThumbnailBytes": crate::publish::MAX_THUMBNAIL_BYTES,
        "maxConnections": crate::publish::MAX_CONNECTIONS,
        "maxRunners": crate::runners::MAX_RUNNERS,
        "maxRunnerConnections": crate::runners::MAX_RUNNER_CONNECTIONS,
        "maxQueries": trama_board::live::MAX_QUERIES,
        "maxInvites": crate::api::MAX_INVITES,
        "maxEmailsPerRequest": crate::api::MAX_EMAILS,
        "directoryMax": crate::api::DIRECTORY_MAX,
        "pageDefault": crate::api::PAGE_DEFAULT,
        "pageMax": crate::api::PAGE_MAX,
        "ticketSeconds": crate::auth::TICKET_TTL.as_secs(),
    });
    v.as_object().cloned().unwrap_or_default()
}

/// The fixed limits plus the configured ones, as `GET /api/info` answers them.
pub fn limits(config: &Config) -> Value {
    let mut all = fixed_limits();
    all.insert("keepVersions".into(), config.keep_versions.into());
    all.insert("viewerGraceSeconds".into(), config.viewer_grace_seconds.into());
    all.insert("writesPerMinute".into(), config.writes_per_minute.into());
    all.insert("lookupsPerMinute".into(), config.lookups_per_minute.into());
    all.insert("requestsPerSecondPerIp".into(), config.rate_per_ip.into());
    Value::Object(all)
}

/// Fixed parts of the contract, without configuration.
pub fn snapshot() -> Value {
    let errors: serde_json::Map<String, Value> = crate::error::CODES.iter().map(|(c, s)| ((*c).to_string(), json!(s))).collect();
    json!({
        "generalAccess": crate::db::ACCESS,
        "inviteRoles": [crate::api::ROLE],
        "viewerRoles": ROLES,
        "events": EVENTS,
        "revokedReasons": REVOKED_REASONS,
        "errors": errors,
        "endpoints": ENDPOINTS.iter().map(|(m, p, a)| json!({ "method": m, "path": p, "auth": a })).collect::<Vec<_>>(),
        "limits": fixed_limits(),
        "shareIdLength": crate::ids::ID_LEN,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn matches_the_ui_snapshot() {
        let snapshot: serde_json::Value = serde_json::from_str(include_str!("../../../../src/sharing/contract.snapshot.json")).unwrap();
        let ours = super::snapshot();
        assert_eq!(ours, snapshot, "update src/sharing/contract.snapshot.json:\n{}", serde_json::to_string_pretty(&ours).unwrap());
    }
}
