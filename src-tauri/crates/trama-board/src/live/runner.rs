//! Messages between the sharing server and a runner: a process on the owner's network that runs the
//! queries of shared boards on connections the server cannot reach. SHARING.md, "Runners", has the flow.

use super::{Query, Reading};
use dashboard_core::{Error, ErrorKind, RunLimits, Stage};
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const STREAM_PATH: &str = "/api/runner/stream";
/// Followed by `/{job}`.
pub const JOBS_PATH: &str = "/api/runner/jobs";

/// Events of the stream, in the order a runner sees them.
pub const EVENTS: [&str; 3] = ["ready", "run", "revoked"];
/// `deleted`: the owner removed the runner. `replaced`: another process opened a stream with the same token.
pub const REVOKED_REASONS: [&str; 3] = ["deleted", "replaced", "shutdown"];

/// A connection the runner serves: the id the board queries name, and its type.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Served {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
}

/// Body of `POST /api/runner/stream`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hello {
    pub connections: Vec<Served>,
    pub version: String,
}

/// Data of the `ready` event: the connection ids the server routes to this runner.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ready {
    pub runner: String,
    pub name: String,
    pub connections: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub max_rows: usize,
    pub max_bytes: usize,
    pub timeout_ms: u64,
}

impl From<RunLimits> for Limits {
    fn from(l: RunLimits) -> Self {
        Self { max_rows: l.max_rows, max_bytes: l.max_bytes, timeout_ms: u64::try_from(l.timeout.as_millis()).unwrap_or(u64::MAX) }
    }
}

impl From<Limits> for RunLimits {
    fn from(l: Limits) -> Self {
        Self { max_rows: l.max_rows, max_bytes: l.max_bytes, timeout: Duration::from_millis(l.timeout_ms) }
    }
}

/// Data of the `run` event.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub job: String,
    pub share: String,
    /// The board's title, for the runner's log.
    pub board: String,
    pub request: Query,
    pub limits: Limits,
}

/// Data of the `revoked` event.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Revoked {
    pub reason: String,
}

/// Body of `POST /api/runner/jobs/{job}`: `{"reading": …}` or `{"error": …}`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Reading(Reading),
    Error(Failure),
}

/// A `dashboard_core::Error` on the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Failure {
    pub kind: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<Stage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u32>,
}

const KINDS: [(ErrorKind, &str); 10] = [
    (ErrorKind::Invalid, "invalid"),
    (ErrorKind::NotFound, "not_found"),
    (ErrorKind::Inactive, "inactive"),
    (ErrorKind::Unsupported, "unsupported"),
    (ErrorKind::Credential, "credential"),
    (ErrorKind::Upstream, "upstream"),
    (ErrorKind::Limit, "limit"),
    (ErrorKind::Busy, "busy"),
    (ErrorKind::Conflict, "conflict"),
    (ErrorKind::Storage, "storage"),
];

impl From<&Error> for Failure {
    fn from(e: &Error) -> Self {
        let kind = KINDS.iter().find(|(k, _)| *k == e.kind).map_or("upstream", |(_, name)| name);
        Self { kind: kind.into(), message: e.message.clone(), status: e.status, stage: e.stage, code: e.code.clone(), detail: e.detail.clone(), position: e.position }
    }
}

/// A kind this build does not know arrives as `Upstream`.
impl From<Failure> for Error {
    fn from(f: Failure) -> Self {
        let kind = KINDS.iter().find(|(_, name)| *name == f.kind).map_or(ErrorKind::Upstream, |(k, _)| *k);
        let mut e = Error::new(kind, f.message);
        e.status = f.status;
        e.stage = f.stage;
        e.code = f.code;
        e.detail = f.detail;
        e.position = f.position;
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_outcome_is_tagged_by_reading_or_error() {
        let reading: Outcome = serde_json::from_value(json!({ "reading": { "columns": ["a"], "rows": [{ "a": 1 }], "at": "2026-12-24T12:00:00Z", "rowCount": 1, "truncated": false } })).unwrap();
        assert!(matches!(reading, Outcome::Reading(r) if r.row_count == 1));
        let error: Outcome = serde_json::from_value(json!({ "error": { "kind": "credential", "message": "Clave rechazada", "stage": "auth" } })).unwrap();
        let Outcome::Error(f) = error else { panic!("an error") };
        let e = Error::from(f);
        assert_eq!((e.kind, e.stage), (ErrorKind::Credential, Some(Stage::Auth)));
    }

    #[test]
    fn every_error_kind_survives_the_wire() {
        for (kind, _) in KINDS {
            let mut e = Error::new(kind, "m");
            e.code = Some("42P01".into());
            e.position = Some(7);
            assert_eq!(Error::from(Failure::from(&e)), e);
        }
        let unknown = Failure { kind: "nueva".into(), message: "m".into(), status: None, stage: None, code: None, detail: None, position: None };
        assert_eq!(Error::from(unknown).kind, ErrorKind::Upstream);
    }

    #[test]
    fn limits_keep_the_timeout_in_milliseconds() {
        let run = RunLimits { max_rows: 10, max_bytes: 1024, timeout: Duration::from_millis(2500) };
        let wire = Limits::from(run);
        assert_eq!(wire.timeout_ms, 2500);
        assert_eq!(RunLimits::from(wire), run);
    }

    #[test]
    fn a_job_carries_the_board_query_as_the_board_writes_it() {
        let job: Job = serde_json::from_value(json!({
            "job": "j1", "share": "s1", "board": "Ventas",
            "request": { "connectionId": "crm", "kind": "sql", "statement": "select 1", "parameters": [] },
            "limits": { "maxRows": 5000, "maxBytes": 2097152, "timeoutMs": 20000 }
        }))
        .unwrap();
        assert_eq!(job.request.connection_id, "crm");
        assert!(serde_json::from_value::<Job>(json!({ "job": "j1", "share": "s1", "board": "", "request": {}, "limits": {}, "extra": 1 })).is_err());
    }
}
