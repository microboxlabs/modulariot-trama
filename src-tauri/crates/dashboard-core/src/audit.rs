//! Status, last use, last error and a bounded activity log per connection and
//! per credential. Nothing here holds a secret: texts pass through `redact`.

use crate::error::{Error, Result, Stage};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const ACTIVITY_KEPT: i64 = 50;
const MAX_TEXT: usize = 1_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Subject {
    Connection,
    Credential,
}

impl Subject {
    fn as_str(self) -> &'static str {
        match self {
            Subject::Connection => "connection",
            Subject::Credential => "credential",
        }
    }
}

/// Who acted: `usuario` for the person in Trama, or an AI app's name.
#[derive(Clone, Debug, PartialEq)]
pub struct Actor {
    pub by: String,
    pub board: Option<String>,
}

impl Actor {
    pub fn person() -> Self {
        Self { by: "usuario".into(), board: None }
    }
    pub fn agent(app: &str, board: Option<String>) -> Self {
        let name: String = app.trim().chars().take(80).collect();
        Self { by: if name.is_empty() { "agente".into() } else { name }, board }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub at: String,
    pub stage: Stage,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
}

impl Problem {
    pub fn from_error(e: &Error, operation: Option<&str>) -> Self {
        Problem {
            at: crate::now(),
            stage: e.stage.unwrap_or(Stage::Config),
            message: e.message.clone(),
            code: e.code.clone(),
            status: e.status,
            detail: e.detail.clone(),
            operation: operation.map(str::to_string),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Active,
    Untested,
    Failing,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_test_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_test_ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_board: Option<String>,
    pub use_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<Problem>,
}

impl Default for Health {
    fn default() -> Self {
        Self {
            state: State::Untested,
            last_test_at: None,
            last_test_ok: None,
            last_used_at: None,
            last_used_by: None,
            last_used_board: None,
            use_count: 0,
            last_error: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EventKind {
    Created,
    Updated,
    Test,
    Run,
    Token,
    Schema,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub at: String,
    pub event: EventKind,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<Stage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// What one test or use concluded about a subject.
pub struct Outcome<'a> {
    pub event: EventKind,
    pub actor: &'a Actor,
    pub operation: Option<&'a str>,
    /// `Some(true)`: the subject was reached and accepted; `Some(false)`: it
    /// failed to connect or authenticate; `None`: says nothing about it.
    pub reachable: Option<bool>,
    pub error: Option<&'a Error>,
    pub counts_as_use: bool,
}

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS datasource_state (
  tenant_id       TEXT NOT NULL,
  subject         TEXT NOT NULL,
  id              TEXT NOT NULL,
  reachable       INTEGER,
  last_test_at    TEXT,
  last_test_ok    INTEGER,
  last_used_at    TEXT,
  last_used_by    TEXT,
  last_used_board TEXT,
  use_count       INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  PRIMARY KEY (tenant_id, subject, id)
);
CREATE TABLE IF NOT EXISTS datasource_activity (
  n          INTEGER PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  subject    TEXT NOT NULL,
  id         TEXT NOT NULL,
  body       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS datasource_activity_subject ON datasource_activity (tenant_id, subject, id, n);
";

fn clip(s: &str) -> String {
    if s.chars().count() <= MAX_TEXT {
        return s.to_string();
    }
    let mut out: String = s.chars().take(MAX_TEXT).collect();
    out.push('…');
    out
}

/// Removes each known secret, URL userinfo and URL query strings, then clips.
pub fn redact(text: &str, secrets: &[&str]) -> String {
    let mut out = text.to_string();
    for s in secrets.iter().filter(|s| s.chars().count() >= 4) {
        out = out.replace(s, "•••");
    }
    let words: Vec<String> = out
        .split(' ')
        .map(|w| {
            let Some(start) = w.find("://").and_then(|i| w[..i].rfind(|c: char| !c.is_ascii_alphanumeric() && c != '+').map(|j| j + 1).or(Some(0)))
            else {
                return w.to_string();
            };
            let end = w[start..].find(['"', '\'', ')', '>', ',']).map_or(w.len(), |e| start + e);
            match url::Url::parse(&w[start..end]) {
                Ok(mut u) => {
                    let _ = u.set_username("");
                    let _ = u.set_password(None);
                    u.set_query(None);
                    u.set_fragment(None);
                    format!("{}{}{}", &w[..start], u, &w[end..])
                }
                Err(_) => w.to_string(),
            }
        })
        .collect();
    clip(&words.join(" "))
}

pub fn record(db: &Connection, tenant: &str, subject: Subject, id: &str, outcome: &Outcome) -> Result<()> {
    let now = crate::now();
    let problem = outcome.error.map(|e| Problem::from_error(e, outcome.operation));
    let tested = outcome.event == EventKind::Test || outcome.event == EventKind::Token;
    db.execute(
        "INSERT INTO datasource_state (tenant_id, subject, id) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING",
        params![tenant, subject.as_str(), id],
    )?;
    db.execute(
        "UPDATE datasource_state SET
           reachable       = COALESCE(?4, reachable),
           last_test_at    = CASE WHEN ?5 THEN ?6 ELSE last_test_at END,
           last_test_ok    = CASE WHEN ?5 THEN ?7 ELSE last_test_ok END,
           last_used_at    = CASE WHEN ?8 THEN ?6 ELSE last_used_at END,
           last_used_by    = CASE WHEN ?8 THEN ?9 ELSE last_used_by END,
           last_used_board = CASE WHEN ?8 THEN ?10 ELSE last_used_board END,
           use_count       = use_count + CASE WHEN ?8 THEN 1 ELSE 0 END,
           last_error      = COALESCE(?11, last_error)
         WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3",
        params![
            tenant,
            subject.as_str(),
            id,
            outcome.reachable,
            tested,
            now,
            outcome.error.is_none(),
            outcome.counts_as_use,
            outcome.actor.by,
            outcome.actor.board,
            problem.as_ref().map(|p| serde_json::to_string(p).unwrap_or_default()),
        ],
    )?;
    let event = Event {
        at: now,
        event: outcome.event,
        by: outcome.actor.by.clone(),
        board: outcome.actor.board.clone(),
        ok: outcome.error.is_none(),
        operation: outcome.operation.map(str::to_string),
        stage: outcome.error.and_then(|e| e.stage),
        message: outcome.error.map(|e| e.message.clone()),
    };
    log(db, tenant, subject, id, &event)
}

/// An entry that changes no status, such as a save.
pub fn note(db: &Connection, tenant: &str, subject: Subject, id: &str, kind: EventKind, actor: &Actor) -> Result<()> {
    let event = Event { at: crate::now(), event: kind, by: actor.by.clone(), board: actor.board.clone(), ok: true, operation: None, stage: None, message: None };
    log(db, tenant, subject, id, &event)
}

fn log(db: &Connection, tenant: &str, subject: Subject, id: &str, event: &Event) -> Result<()> {
    let body = serde_json::to_string(event).map_err(Error::storage)?;
    db.execute("INSERT INTO datasource_activity (tenant_id, subject, id, body) VALUES (?1, ?2, ?3, ?4)", params![tenant, subject.as_str(), id, body])?;
    db.execute(
        "DELETE FROM datasource_activity WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3 AND n NOT IN
           (SELECT n FROM datasource_activity WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3 ORDER BY n DESC LIMIT ?4)",
        params![tenant, subject.as_str(), id, ACTIVITY_KEPT],
    )?;
    Ok(())
}

pub fn forget(db: &Connection, tenant: &str, subject: Subject, id: &str) -> Result<()> {
    db.execute("DELETE FROM datasource_state WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3", params![tenant, subject.as_str(), id])?;
    db.execute("DELETE FROM datasource_activity WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3", params![tenant, subject.as_str(), id])?;
    Ok(())
}

fn health_row(row: &rusqlite::Row) -> rusqlite::Result<(String, Health)> {
    let reachable: Option<bool> = row.get(1)?;
    let last_error: Option<String> = row.get(8)?;
    let state = match reachable {
        None => State::Untested,
        Some(true) => State::Active,
        Some(false) => State::Failing,
    };
    Ok((
        row.get(0)?,
        Health {
            state,
            last_test_at: row.get(2)?,
            last_test_ok: row.get(3)?,
            last_used_at: row.get(4)?,
            last_used_by: row.get(5)?,
            last_used_board: row.get(6)?,
            use_count: row.get::<_, i64>(7)?.max(0) as u64,
            last_error: last_error.and_then(|t| serde_json::from_str(&t).ok()),
        },
    ))
}

const HEALTH_COLUMNS: &str = "id, reachable, last_test_at, last_test_ok, last_used_at, last_used_by, last_used_board, use_count, last_error";

pub fn health(db: &Connection, tenant: &str, subject: Subject, id: &str) -> Result<Health> {
    let sql = format!("SELECT {HEALTH_COLUMNS} FROM datasource_state WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3");
    Ok(db.query_row(&sql, params![tenant, subject.as_str(), id], health_row).optional()?.map(|(_, h)| h).unwrap_or_default())
}

pub fn health_all(db: &Connection, tenant: &str, subject: Subject) -> Result<HashMap<String, Health>> {
    let sql = format!("SELECT {HEALTH_COLUMNS} FROM datasource_state WHERE tenant_id = ?1 AND subject = ?2");
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map(params![tenant, subject.as_str()], health_row)?.collect::<rusqlite::Result<HashMap<_, _>>>()?;
    Ok(rows)
}

/// Newest first.
pub fn activity(db: &Connection, tenant: &str, subject: Subject, id: &str) -> Result<Vec<Event>> {
    let mut stmt = db.prepare("SELECT body FROM datasource_activity WHERE tenant_id = ?1 AND subject = ?2 AND id = ?3 ORDER BY n DESC LIMIT ?4")?;
    let rows = stmt
        .query_map(params![tenant, subject.as_str(), id, ACTIVITY_KEPT], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.iter().filter_map(|b| serde_json::from_str(b).ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_userinfo_and_queries() {
        let t = redact("failed for https://u:hunter22@db.example.com/x?apikey=abc, token hunter22 here", &["hunter22"]);
        assert!(!t.contains("hunter22") && !t.contains("apikey"), "{t}");
        assert!(t.contains("https://db.example.com/x,"), "{t}");
        let mut target = url::Url::parse("postgres://127.0.0.1:5432/db").unwrap();
        target.set_username("fixture").unwrap();
        target.set_password(Some("test-only")).unwrap();
        let t = redact(&format!("({target})"), &[]);
        assert_eq!(t, "(postgres://127.0.0.1:5432/db)");
        assert_eq!(redact(&"x".repeat(2000), &[]).chars().count(), MAX_TEXT + 1);
    }

    #[test]
    fn keeps_fifty_events_and_tracks_state() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let me = Actor::person();
        for i in 0..60 {
            let ok = i % 2 == 0;
            let err = Error::new(crate::ErrorKind::Upstream, "refused").at(Stage::Auth);
            record(
                &db,
                "t",
                Subject::Connection,
                "c",
                &Outcome { event: EventKind::Run, actor: &me, operation: Some("op"), reachable: Some(ok), error: (!ok).then_some(&err), counts_as_use: true },
            )
            .unwrap();
        }
        let events = activity(&db, "t", Subject::Connection, "c").unwrap();
        assert_eq!(events.len(), 50);
        assert!(!events[0].ok);
        let h = health(&db, "t", Subject::Connection, "c").unwrap();
        assert_eq!((h.state, h.use_count, h.last_used_by.as_deref()), (State::Failing, 60, Some("usuario")));
        assert_eq!(h.last_error.unwrap().stage, Stage::Auth);
        assert_eq!(health(&db, "t", Subject::Connection, "other").unwrap().state, State::Untested);
        forget(&db, "t", Subject::Connection, "c").unwrap();
        assert!(activity(&db, "t", Subject::Connection, "c").unwrap().is_empty());
    }
}
