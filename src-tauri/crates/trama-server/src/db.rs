//! Shares, versions, invitations, uploaded images, runners and the audit trail,
//! in one SQLite file. Columns use TEXT, INTEGER and ISO-8601 text only, so the
//! tables move to PostgreSQL as they are (AUTOINCREMENT becomes IDENTITY).

use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use trama_board::live::runner::Served;

pub enum CreateShare {
    Created,
    ShareLimit,
    InviteLimit,
}

pub struct InviteBatch<'a> {
    pub emails: &'a [String],
    pub teams: &'a [(String, Option<String>)],
    pub role: &'a str,
    pub at: &'a str,
    pub limit: Option<u64>,
}

impl InviteBatch<'_> {
    fn fits(&self, db: &Connection, tenant: Option<&str>) -> rusqlite::Result<bool> {
        let (Some(tenant), Some(limit)) = (tenant, self.limit) else { return Ok(true) };
        let mut stmt = db.prepare(
            "SELECT 'e:' || i.email FROM share_invites i JOIN shares s ON s.id = i.share_id WHERE s.owner_tenant = ?1
             UNION SELECT 't:' || t.team FROM share_team_invites t JOIN shares s ON s.id = t.share_id WHERE s.owner_tenant = ?1",
        )?;
        let mut all = stmt.query_map([tenant], |r| r.get(0))?.collect::<rusqlite::Result<BTreeSet<String>>>()?;
        let before = all.len();
        all.extend(self.emails.iter().map(|e| format!("e:{e}")));
        all.extend(self.teams.iter().map(|(t, _)| format!("t:{t}")));
        Ok(all.len() == before || all.len() as u64 <= limit)
    }

    fn insert(&self, db: &Connection, share: &str) -> rusqlite::Result<()> {
        for email in self.emails {
            db.execute(
                "INSERT INTO share_invites (share_id, email, role, invited_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (share_id, email) DO UPDATE SET role = excluded.role",
                params![share, email, self.role, self.at],
            )?;
        }
        for (team, name) in self.teams {
            db.execute(
                "INSERT INTO share_team_invites (share_id, team, name, role, invited_at) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (share_id, team) DO UPDATE SET role = excluded.role, name = COALESCE(excluded.name, share_team_invites.name)",
                params![share, team, name, self.role, self.at],
            )?;
        }
        Ok(())
    }
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS shares (
  id              TEXT PRIMARY KEY,
  owner_scope     TEXT NOT NULL,
  owner_sub       TEXT NOT NULL,
  owner_tenant    TEXT,
  owner_name      TEXT NOT NULL,
  owner_email     TEXT,
  board_id        TEXT NOT NULL,
  title           TEXT NOT NULL,
  general_access  TEXT NOT NULL,
  current_version INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (owner_scope, board_id)
);
CREATE INDEX IF NOT EXISTS shares_by_owner ON shares (owner_scope, updated_at);
CREATE INDEX IF NOT EXISTS shares_by_tenant ON shares (owner_tenant, general_access, updated_at);
CREATE INDEX IF NOT EXISTS shares_by_sub_board ON shares (owner_sub, board_id);
CREATE TABLE IF NOT EXISTS share_versions (
  share_id      TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  document      TEXT NOT NULL,
  thumbnail_key TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (share_id, version)
);
CREATE TABLE IF NOT EXISTS share_version_connections (
  share_id      TEXT NOT NULL,
  version       INTEGER NOT NULL,
  connection_id TEXT NOT NULL,
  PRIMARY KEY (share_id, version, connection_id),
  FOREIGN KEY (share_id, version) REFERENCES share_versions (share_id, version) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS share_version_assets (
  share_id   TEXT NOT NULL,
  version    INTEGER NOT NULL,
  asset_name TEXT NOT NULL,
  PRIMARY KEY (share_id, version, asset_name),
  FOREIGN KEY (share_id, version) REFERENCES share_versions (share_id, version) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS share_readings (
  share_id TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  query_id TEXT NOT NULL,
  reading  TEXT NOT NULL,
  PRIMARY KEY (share_id, query_id)
);
CREATE TABLE IF NOT EXISTS share_invites (
  share_id   TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  email      TEXT NOT NULL,
  role       TEXT NOT NULL,
  invited_at TEXT NOT NULL,
  PRIMARY KEY (share_id, email)
);
CREATE INDEX IF NOT EXISTS invites_by_email ON share_invites (email);
CREATE TABLE IF NOT EXISTS share_team_invites (
  share_id   TEXT NOT NULL REFERENCES shares (id) ON DELETE CASCADE,
  team       TEXT NOT NULL,
  name       TEXT,
  role       TEXT NOT NULL,
  invited_at TEXT NOT NULL,
  PRIMARY KEY (share_id, team)
);
CREATE INDEX IF NOT EXISTS team_invites_by_team ON share_team_invites (team);
CREATE TABLE IF NOT EXISTS directory_people (
  tenant  TEXT NOT NULL,
  email   TEXT NOT NULL,
  name    TEXT NOT NULL,
  teams   TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (tenant, email)
);
CREATE TABLE IF NOT EXISTS owner_assets (
  owner_scope TEXT NOT NULL,
  name        TEXT NOT NULL,
  byte_size   INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (owner_scope, name)
);
CREATE TABLE IF NOT EXISTS share_audit (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id     TEXT NOT NULL,
  at           TEXT NOT NULL,
  actor_sub    TEXT,
  actor_tenant TEXT,
  action       TEXT NOT NULL,
  detail       TEXT
);
CREATE INDEX IF NOT EXISTS audit_by_share ON share_audit (share_id, id);
CREATE TABLE IF NOT EXISTS beta_requests (
  email        TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  company      TEXT,
  use          TEXT,
  created_at   TEXT NOT NULL,
  notified_at  TEXT,
  confirmed_at TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS newsletter_subscriptions (
  email              TEXT PRIMARY KEY,
  token_hash         TEXT UNIQUE,
  expires_at         TEXT NOT NULL,
  pending_hash       TEXT UNIQUE,
  pending_until      TEXT,
  last_sent_at       TEXT,
  previous_sent_at   TEXT,
  third_sent_at      TEXT,
  confirming_until   TEXT,
  origin             TEXT,
  article            TEXT,
  confirmed_at       TEXT
);
CREATE TABLE IF NOT EXISTS telemetry_events (
  id           INTEGER PRIMARY KEY,
  received_at  TEXT NOT NULL,
  at           TEXT NOT NULL,
  installation TEXT NOT NULL,
  subject      TEXT,
  organization TEXT,
  app_version  TEXT NOT NULL,
  platform     TEXT NOT NULL,
  name         TEXT NOT NULL,
  props        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS telemetry_by_name ON telemetry_events (name, at);
CREATE INDEX IF NOT EXISTS telemetry_by_installation ON telemetry_events (installation, at);
CREATE TABLE IF NOT EXISTS runners (
  id           TEXT PRIMARY KEY,
  owner_scope  TEXT NOT NULL,
  name         TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,
  connections  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS runners_by_owner ON runners (owner_scope, created_at);
";

#[derive(Clone, Debug, PartialEq)]
pub struct BetaRequest {
    pub email: String,
    pub name: String,
    pub company: Option<String>,
    pub use_case: Option<String>,
    pub created_at: String,
    pub notified_at: Option<String>,
    pub confirmed_at: Option<String>,
    pub attempts: i64,
}

pub struct NewsletterRequest<'a> {
    pub email: &'a str,
    pub token_hash: &'a str,
    pub expires_at: &'a str,
    pub now: &'a str,
    pub pending_until: &'a str,
    pub origin: Option<&'a str>,
    pub article: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum NewsletterOutcome {
    /// First request of the address: mail the token.
    New,
    /// A pending address asked again: mail the new token.
    Again,
    /// Confirmed, or mailed too recently or too often: nothing to send.
    Skip,
}

#[derive(Debug, Clone)]
pub struct NewsletterRow {
    pub email: String,
    pub expires_at: String,
    pub confirmed_at: Option<String>,
    pub pending: bool,
    pub origin: Option<String>,
    pub article: Option<String>,
}

const BETA_COLUMNS: &str = "email, name, company, use, created_at, notified_at, confirmed_at, attempts";

fn beta_request(row: &Row) -> rusqlite::Result<BetaRequest> {
    Ok(BetaRequest {
        email: row.get(0)?,
        name: row.get(1)?,
        company: row.get(2)?,
        use_case: row.get(3)?,
        created_at: row.get(4)?,
        notified_at: row.get(5)?,
        confirmed_at: row.get(6)?,
        attempts: row.get(7)?,
    })
}

/// One validated event of `POST /api/telemetry`; `props` is its JSON object.
#[derive(Clone, Debug, PartialEq)]
pub struct TelemetryRow {
    pub at: String,
    pub name: String,
    pub props: String,
}

/// Who sent a batch of events: the installation, and the person only when the token was valid.
#[derive(Clone, Debug, PartialEq)]
pub struct TelemetrySource<'a> {
    pub received_at: &'a str,
    pub installation: &'a str,
    pub subject: Option<&'a str>,
    pub organization: Option<&'a str>,
    pub app_version: &'a str,
    pub platform: &'a str,
}

/// A stored event, for tests and reports.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredTelemetry {
    pub installation: String,
    pub subject: Option<String>,
    pub organization: Option<String>,
    pub app_version: String,
    pub platform: String,
    pub row: TelemetryRow,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    SoloYo,
    Organizacion,
    Enlace,
}

pub const ACCESS: [Access; 3] = [Access::SoloYo, Access::Organizacion, Access::Enlace];

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::SoloYo => "solo_yo",
            Access::Organizacion => "organizacion",
            Access::Enlace => "enlace",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        ACCESS.into_iter().find(|a| a.as_str() == s)
    }
}

#[derive(Clone, Debug)]
pub struct Share {
    pub id: String,
    pub owner_scope: String,
    pub owner_sub: String,
    pub owner_tenant: Option<String>,
    pub owner_name: String,
    pub owner_email: Option<String>,
    pub board_id: String,
    pub title: String,
    pub access: Access,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug)]
pub struct Version {
    pub version: i64,
    pub document: String,
    pub thumbnail_key: Option<String>,
    pub created_at: String,
    pub connections: Vec<String>,
    pub assets: Vec<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    pub email: String,
    pub role: String,
    pub invited_at: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamInvite {
    pub team: String,
    pub name: Option<String>,
    pub role: String,
    pub invited_at: String,
}

/// A runner of an owner scope. `secret_hash` is the hex SHA-256 of its token's secret.
#[derive(Clone, Debug, PartialEq)]
pub struct Runner {
    pub id: String,
    pub owner_scope: String,
    pub name: String,
    pub secret_hash: String,
    /// The connections it declared when its last stream opened.
    pub connections: Vec<Served>,
    pub created_at: String,
    pub last_seen_at: Option<String>,
}

/// Emails, and teams with their names.
pub type Invitees = (Vec<String>, Vec<(String, Option<String>)>);

const RUNNER_COLUMNS: &str = "id, owner_scope, name, secret_hash, connections, created_at, last_seen_at";

fn runner(row: &Row) -> rusqlite::Result<Runner> {
    let connections: String = row.get(4)?;
    Ok(Runner {
        id: row.get(0)?,
        owner_scope: row.get(1)?,
        name: row.get(2)?,
        secret_hash: row.get(3)?,
        connections: serde_json::from_str(&connections).unwrap_or_default(),
        created_at: row.get(5)?,
        last_seen_at: row.get(6)?,
    })
}

/// A person this server saw sign in, for invite suggestions within their tenant.
#[derive(Clone, Debug, PartialEq)]
pub struct SeenPerson {
    pub email: String,
    pub name: String,
    pub teams: Vec<String>,
}

pub struct Db(Mutex<Connection>);

const SHARE_COLUMNS: &str = "id, owner_scope, owner_sub, owner_tenant, owner_name, owner_email, board_id, title, general_access, current_version, created_at, updated_at";

fn share(row: &Row) -> rusqlite::Result<Share> {
    let access: String = row.get(8)?;
    Ok(Share {
        id: row.get(0)?,
        owner_scope: row.get(1)?,
        owner_sub: row.get(2)?,
        owner_tenant: row.get(3)?,
        owner_name: row.get(4)?,
        owner_email: row.get(5)?,
        board_id: row.get(6)?,
        title: row.get(7)?,
        access: Access::parse(&access).unwrap_or(Access::SoloYo),
        version: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

/// A position in a listing: shares updated before `updated_at`, or at it with a smaller id.
#[derive(Clone, Debug, PartialEq)]
pub struct Cursor {
    pub updated_at: String,
    pub id: String,
}

/// What a share's deletion or a version prune leaves to remove outside the database.
#[derive(Default, Debug)]
pub struct Removed {
    pub thumbnails: Vec<String>,
}

fn first_column(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        Self::with(Connection::open(path)?)
    }

    pub fn open_in_memory() -> rusqlite::Result<Self> {
        Self::with(Connection::open_in_memory()?)
    }

    fn with(db: Connection) -> rusqlite::Result<Self> {
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        db.pragma_update(None, "secure_delete", "ON")?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(SCHEMA)?;
        Ok(Self(Mutex::new(db)))
    }

    fn db(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn share(&self, id: &str) -> rusqlite::Result<Option<Share>> {
        self.db().query_row(&format!("SELECT {SHARE_COLUMNS} FROM shares WHERE id = ?1"), [id], share).optional()
    }

    pub fn share_of_board(&self, scope: &str, board_id: &str) -> rusqlite::Result<Option<Share>> {
        self.db().query_row(&format!("SELECT {SHARE_COLUMNS} FROM shares WHERE owner_scope = ?1 AND board_id = ?2"), [scope, board_id], share).optional()
    }

    /// The share of `board_id` that `sub` published in another organisation than `scope`'s, newest first.
    pub fn share_of_board_elsewhere(&self, sub: &str, board_id: &str, scope: &str) -> rusqlite::Result<Option<Share>> {
        self.db()
            .query_row(&format!("SELECT {SHARE_COLUMNS} FROM shares WHERE owner_sub = ?1 AND board_id = ?2 AND owner_scope <> ?3 AND owner_tenant IS NOT NULL ORDER BY updated_at DESC LIMIT 1"), [sub, board_id, scope], share)
            .optional()
    }

    fn insert_version(tx: &Connection, share_id: &str, v: &Version) -> rusqlite::Result<()> {
        tx.execute(
            "INSERT INTO share_versions (share_id, version, document, thumbnail_key, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![share_id, v.version, v.document, v.thumbnail_key, v.created_at],
        )?;
        for c in &v.connections {
            tx.execute("INSERT INTO share_version_connections (share_id, version, connection_id) VALUES (?1, ?2, ?3)", params![share_id, v.version, c])?;
        }
        for a in &v.assets {
            tx.execute("INSERT INTO share_version_assets (share_id, version, asset_name) VALUES (?1, ?2, ?3)", params![share_id, v.version, a])?;
        }
        Ok(())
    }

    pub fn create(&self, s: &Share, v: &Version, max_tenant_shares: Option<u64>, invites: Option<&InviteBatch<'_>>) -> rusqlite::Result<CreateShare> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let (Some(max), Some(tenant)) = (max_tenant_shares, &s.owner_tenant) {
            let n: i64 = tx.query_row("SELECT COUNT(*) FROM shares WHERE owner_tenant = ?1", [tenant], |r| r.get(0))?;
            if u64::try_from(n).unwrap_or_default() >= max {
                return Ok(CreateShare::ShareLimit);
            }
        }
        if let Some(invites) = invites {
            if !invites.fits(&tx, s.owner_tenant.as_deref())? {
                return Ok(CreateShare::InviteLimit);
            }
        }
        tx.execute(
            &format!("INSERT INTO shares ({SHARE_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"),
            params![s.id, s.owner_scope, s.owner_sub, s.owner_tenant, s.owner_name, s.owner_email, s.board_id, s.title, s.access.as_str(), s.version, s.created_at, s.updated_at],
        )?;
        Self::insert_version(&tx, &s.id, v)?;
        if let Some(invites) = invites {
            invites.insert(&tx, &s.id)?;
        }
        tx.commit()?;
        Ok(CreateShare::Created)
    }

    /// Adds `v` as the current version and keeps the newest `keep`.
    pub fn add_version(&self, share_id: &str, title: &str, owner_name: &str, v: &Version, keep: u32) -> rusqlite::Result<Removed> {
        let mut db = self.db();
        let tx = db.transaction()?;
        Self::insert_version(&tx, share_id, v)?;
        tx.execute(
            "UPDATE shares SET current_version = ?2, title = ?3, owner_name = ?4, updated_at = ?5 WHERE id = ?1",
            params![share_id, v.version, title, owner_name, v.created_at],
        )?;
        let cutoff = v.version - i64::from(keep.max(1));
        let thumbnails = first_column(&tx, "SELECT thumbnail_key FROM share_versions WHERE share_id = ?1 AND version <= ?2 AND thumbnail_key IS NOT NULL", params![share_id, cutoff])?;
        tx.execute("DELETE FROM share_versions WHERE share_id = ?1 AND version <= ?2", params![share_id, cutoff])?;
        tx.commit()?;
        Ok(Removed { thumbnails })
    }

    pub fn version(&self, share_id: &str, version: i64) -> rusqlite::Result<Option<Version>> {
        let db = self.db();
        let Some((document, thumbnail_key, created_at)) = db
            .query_row(
                "SELECT document, thumbnail_key, created_at FROM share_versions WHERE share_id = ?1 AND version = ?2",
                params![share_id, version],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let list = |sql: &str| -> rusqlite::Result<Vec<String>> { db.prepare(sql)?.query_map(params![share_id, version], |r| r.get(0))?.collect() };
        let connections = list("SELECT connection_id FROM share_version_connections WHERE share_id = ?1 AND version = ?2 ORDER BY connection_id")?;
        let assets = list("SELECT asset_name FROM share_version_assets WHERE share_id = ?1 AND version = ?2 ORDER BY asset_name")?;
        Ok(Some(Version { version, document, thumbnail_key, created_at, connections, assets }))
    }

    pub fn versions(&self, share_id: &str) -> rusqlite::Result<Vec<(i64, String)>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT version, created_at FROM share_versions WHERE share_id = ?1 ORDER BY version DESC")?;
        let rows = stmt.query_map([share_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn delete(&self, share_id: &str) -> rusqlite::Result<Removed> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let thumbnails = first_column(&tx, "SELECT thumbnail_key FROM share_versions WHERE share_id = ?1 AND thumbnail_key IS NOT NULL", [share_id])?;
        tx.execute("DELETE FROM shares WHERE id = ?1", [share_id])?;
        tx.commit()?;
        Ok(Removed { thumbnails })
    }

    pub fn set_access(&self, share_id: &str, access: Access, at: &str) -> rusqlite::Result<()> {
        self.db().execute("UPDATE shares SET general_access = ?2, updated_at = ?3 WHERE id = ?1", params![share_id, access.as_str(), at])?;
        Ok(())
    }

    pub fn invites(&self, share_id: &str) -> rusqlite::Result<Vec<Invite>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT email, role, invited_at FROM share_invites WHERE share_id = ?1 ORDER BY email")?;
        let rows = stmt.query_map([share_id], |r| Ok(Invite { email: r.get(0)?, role: r.get(1)?, invited_at: r.get(2)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn is_invited(&self, share_id: &str, email: &str) -> rusqlite::Result<bool> {
        self.db().query_row("SELECT 1 FROM share_invites WHERE share_id = ?1 AND email = ?2", [share_id, email], |_| Ok(())).optional().map(|r| r.is_some())
    }

    pub fn can_invite(&self, tenant: Option<&str>, invites: &InviteBatch<'_>) -> rusqlite::Result<bool> {
        invites.fits(&self.db(), tenant)
    }

    pub fn add_invites(&self, share: &Share, invites: &InviteBatch<'_>) -> rusqlite::Result<bool> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !invites.fits(&tx, share.owner_tenant.as_deref())? {
            return Ok(false);
        }
        invites.insert(&tx, &share.id)?;
        tx.commit()?;
        Ok(true)
    }

    pub fn remove_invite(&self, share_id: &str, email: &str) -> rusqlite::Result<bool> {
        Ok(self.db().execute("DELETE FROM share_invites WHERE share_id = ?1 AND email = ?2", [share_id, email])? > 0)
    }

    pub fn team_invites(&self, share_id: &str) -> rusqlite::Result<Vec<TeamInvite>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT team, name, role, invited_at FROM share_team_invites WHERE share_id = ?1 ORDER BY team")?;
        let invites = stmt.query_map([share_id], |r| Ok(TeamInvite { team: r.get(0)?, name: r.get(1)?, role: r.get(2)?, invited_at: r.get(3)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(invites)
    }

    pub fn is_team_invited(&self, share_id: &str, teams: &[String]) -> rusqlite::Result<bool> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT 1 FROM share_team_invites WHERE share_id = ?1 AND team = ?2")?;
        for t in teams {
            if stmt.exists(params![share_id, t])? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn remove_team_invite(&self, share_id: &str, team: &str) -> rusqlite::Result<bool> {
        Ok(self.db().execute("DELETE FROM share_team_invites WHERE share_id = ?1 AND team = ?2", [share_id, team])? > 0)
    }

    /// People and teams `scope` invited to any of its shares, most recent first: `(email, None)` or `(team, name)`.
    pub fn recent_invitees(&self, scope: &str, limit: usize) -> rusqlite::Result<Invitees> {
        let db = self.db();
        let lim = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut people = db.prepare(
            "SELECT i.email, MAX(i.invited_at) AS at FROM share_invites i JOIN shares s ON s.id = i.share_id WHERE s.owner_scope = ?1 GROUP BY i.email ORDER BY at DESC, i.email LIMIT ?2",
        )?;
        let emails = people.query_map(params![scope, lim], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        let mut teams = db.prepare(
            "SELECT t.team, MAX(t.name), MAX(t.invited_at) AS at FROM share_team_invites t JOIN shares s ON s.id = t.share_id WHERE s.owner_scope = ?1 GROUP BY t.team ORDER BY at DESC, t.team LIMIT ?2",
        )?;
        let teams = teams.query_map(params![scope, lim], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((emails, teams))
    }

    pub fn see_person(&self, tenant: &str, person: &SeenPerson, at: &str) -> rusqlite::Result<()> {
        let teams = serde_json::to_string(&person.teams).unwrap_or_else(|_| "[]".into());
        self.db().execute(
            "INSERT INTO directory_people (tenant, email, name, teams, seen_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (tenant, email) DO UPDATE SET name = excluded.name, teams = excluded.teams, seen_at = excluded.seen_at",
            params![tenant, person.email, person.name, teams, at],
        )?;
        Ok(())
    }

    /// People seen in `tenant`, most recent first, at most `limit`.
    pub fn people(&self, tenant: &str, limit: usize) -> rusqlite::Result<Vec<SeenPerson>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT email, name, teams FROM directory_people WHERE tenant = ?1 ORDER BY seen_at DESC, email LIMIT ?2")?;
        let rows = stmt
            .query_map(params![tenant, i64::try_from(limit).unwrap_or(i64::MAX)], |r| {
                let teams: String = r.get(2)?;
                Ok(SeenPerson { email: r.get(0)?, name: r.get(1)?, teams: serde_json::from_str(&teams).unwrap_or_default() })
            })?
            .collect();
        rows
    }

    fn page(&self, sql_where: &str, args: Vec<Box<dyn rusqlite::ToSql>>, cursor: Option<&Cursor>, limit: usize) -> rusqlite::Result<Vec<Share>> {
        let mut args = args;
        let mut sql = format!("SELECT {SHARE_COLUMNS} FROM shares WHERE ({sql_where})");
        if let Some(c) = cursor {
            sql.push_str(&format!(" AND (updated_at < ?{} OR (updated_at = ?{} AND id < ?{}))", args.len() + 1, args.len() + 1, args.len() + 2));
            args.push(Box::new(c.updated_at.clone()));
            args.push(Box::new(c.id.clone()));
        }
        sql.push_str(&format!(" ORDER BY updated_at DESC, id DESC LIMIT {}", limit + 1));
        let db = self.db();
        let mut stmt = db.prepare(&sql)?;
        let refs: Vec<&dyn rusqlite::ToSql> = args.iter().map(AsRef::as_ref).collect();
        let rows = stmt.query_map(refs.as_slice(), share)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Up to `limit + 1` shares of `scope`, newest first; one more than `limit` means another page.
    pub fn mine(&self, scope: &str, cursor: Option<&Cursor>, limit: usize) -> rusqlite::Result<Vec<Share>> {
        self.page("owner_scope = ?1", vec![Box::new(scope.to_string())], cursor, limit)
    }

    /// Shares of others that invite `email` or one of `teams` of the same tenant, or are open to `tenant`.
    /// With `email_in_tenant`, an email invitation counts only on shares of `tenant`.
    #[allow(clippy::too_many_arguments)]
    pub fn with_me(&self, scope: &str, email: Option<&str>, tenant: Option<&str>, teams: &[String], email_in_tenant: bool, cursor: Option<&Cursor>, limit: usize) -> rusqlite::Result<Vec<Share>> {
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(scope.to_string()), Box::new(email.map(str::to_string)), Box::new(tenant.map(str::to_string)), Box::new(i64::from(email_in_tenant))];
        let mut team_clause = String::new();
        if !teams.is_empty() {
            let marks: Vec<String> = (0..teams.len()).map(|i| format!("?{}", i + 5)).collect();
            team_clause = format!(" OR (owner_tenant IS ?3 AND id IN (SELECT share_id FROM share_team_invites WHERE team IN ({})))", marks.join(", "));
            args.extend(teams.iter().map(|t| Box::new(t.clone()) as Box<dyn rusqlite::ToSql>));
        }
        let clause = format!(
            "owner_scope <> ?1 AND ((?2 IS NOT NULL AND id IN (SELECT share_id FROM share_invites WHERE email = ?2) AND (?4 = 0 OR owner_tenant IS ?3)) OR (?3 IS NOT NULL AND owner_tenant = ?3 AND general_access IN ('organizacion', 'enlace')){team_clause})"
        );
        self.page(&clause, args, cursor, limit)
    }

    /// Shares of the organisation, of every member.
    pub fn tenant_share_count(&self, tenant: &str) -> rusqlite::Result<u64> {
        let n: i64 = self.db().query_row("SELECT COUNT(*) FROM shares WHERE owner_tenant = ?1", [tenant], |r| r.get(0))?;
        Ok(u64::try_from(n).unwrap_or_default())
    }

    /// Makes `rows` (query id, reading JSON) the share's only readings.
    pub fn replace_readings(&self, share_id: &str, rows: &[(&str, &str)]) -> rusqlite::Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        tx.execute("DELETE FROM share_readings WHERE share_id = ?1", [share_id])?;
        Self::upsert_readings(&tx, share_id, rows)?;
        tx.commit()
    }

    pub fn put_readings(&self, share_id: &str, rows: &[(&str, &str)]) -> rusqlite::Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        Self::upsert_readings(&tx, share_id, rows)?;
        tx.commit()
    }

    /// Sets `at` of the stored reading of a query whose rows did not change.
    pub fn touch_reading(&self, share_id: &str, query_id: &str, at: &str) -> rusqlite::Result<()> {
        self.db().execute("UPDATE share_readings SET reading = json_set(reading, '$.at', ?3) WHERE share_id = ?1 AND query_id = ?2", [share_id, query_id, at])?;
        Ok(())
    }

    fn upsert_readings(tx: &Connection, share_id: &str, rows: &[(&str, &str)]) -> rusqlite::Result<()> {
        for (query, reading) in rows {
            tx.execute(
                "INSERT INTO share_readings (share_id, query_id, reading) VALUES (?1, ?2, ?3) ON CONFLICT (share_id, query_id) DO UPDATE SET reading = excluded.reading",
                params![share_id, query, reading],
            )?;
        }
        Ok(())
    }

    /// (query id, reading JSON) of the share.
    pub fn readings(&self, share_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT query_id, reading FROM share_readings WHERE share_id = ?1 ORDER BY query_id")?;
        let rows = stmt.query_map([share_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Invited people and teams.
    pub fn invite_count(&self, share_id: &str) -> rusqlite::Result<i64> {
        self.db().query_row(
            "SELECT (SELECT COUNT(*) FROM share_invites WHERE share_id = ?1) + (SELECT COUNT(*) FROM share_team_invites WHERE share_id = ?1)",
            [share_id],
            |r| r.get(0),
        )
    }

    /// Connection ids any kept version of the owner's shares uses, with the share ids.
    pub fn connections_in_use(&self, scope: &str) -> rusqlite::Result<Vec<(String, String)>> {
        let db = self.db();
        let mut stmt = db.prepare(
            "SELECT DISTINCT c.connection_id, c.share_id FROM share_version_connections c JOIN shares s ON s.id = c.share_id WHERE s.owner_scope = ?1 ORDER BY c.connection_id, c.share_id",
        )?;
        let rows = stmt.query_map([scope], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn put_asset(&self, scope: &str, name: &str, size: usize, at: &str) -> rusqlite::Result<bool> {
        let n = self.db().execute(
            "INSERT INTO owner_assets (owner_scope, name, byte_size, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (owner_scope, name) DO NOTHING",
            params![scope, name, i64::try_from(size).unwrap_or(i64::MAX), at],
        )?;
        Ok(n > 0)
    }

    pub fn has_asset(&self, scope: &str, name: &str) -> rusqlite::Result<bool> {
        self.db().query_row("SELECT 1 FROM owner_assets WHERE owner_scope = ?1 AND name = ?2", [scope, name], |_| Ok(())).optional().map(|r| r.is_some())
    }

    /// Images of `scope` no kept version uses, uploaded before `before`; removed from the table.
    pub fn take_unused_assets(&self, scope: &str, before: &str) -> rusqlite::Result<Vec<String>> {
        let mut db = self.db();
        let tx = db.transaction()?;
        let names = first_column(&tx, "SELECT a.name FROM owner_assets a WHERE a.owner_scope = ?1 AND a.created_at < ?2 AND NOT EXISTS (
                   SELECT 1 FROM share_version_assets v JOIN shares s ON s.id = v.share_id WHERE s.owner_scope = a.owner_scope AND v.asset_name = a.name)", [scope, before])?;
        for n in &names {
            tx.execute("DELETE FROM owner_assets WHERE owner_scope = ?1 AND name = ?2", [scope, n])?;
        }
        tx.commit()?;
        Ok(names)
    }

    /// Stores `r` unless its owner scope already has `max` runners; true when stored.
    pub fn create_runner(&self, r: &Runner, max: usize) -> rusqlite::Result<bool> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n: i64 = tx.query_row("SELECT COUNT(*) FROM runners WHERE owner_scope = ?1", [&r.owner_scope], |row| row.get(0))?;
        if usize::try_from(n).unwrap_or(usize::MAX) >= max {
            return Ok(false);
        }
        let connections = serde_json::to_string(&r.connections).unwrap_or_else(|_| "[]".into());
        tx.execute(
            &format!("INSERT INTO runners ({RUNNER_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"),
            params![r.id, r.owner_scope, r.name, r.secret_hash, connections, r.created_at, r.last_seen_at],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn runner(&self, id: &str) -> rusqlite::Result<Option<Runner>> {
        self.db().query_row(&format!("SELECT {RUNNER_COLUMNS} FROM runners WHERE id = ?1"), [id], runner).optional()
    }

    /// The runners of `scope`, newest first.
    pub fn runners(&self, scope: &str) -> rusqlite::Result<Vec<Runner>> {
        let db = self.db();
        let mut stmt = db.prepare(&format!("SELECT {RUNNER_COLUMNS} FROM runners WHERE owner_scope = ?1 ORDER BY created_at DESC, id DESC"))?;
        let rows = stmt.query_map([scope], runner)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn delete_runner(&self, id: &str, scope: &str) -> rusqlite::Result<bool> {
        Ok(self.db().execute("DELETE FROM runners WHERE id = ?1 AND owner_scope = ?2", [id, scope])? > 0)
    }

    /// Sets when the runner was last heard from and, when given, the connections it declared; false when it is gone.
    pub fn runner_seen(&self, id: &str, at: &str, connections: Option<&[Served]>) -> rusqlite::Result<bool> {
        let connections = connections.map(|c| serde_json::to_string(c).unwrap_or_else(|_| "[]".into()));
        Ok(self.db().execute("UPDATE runners SET last_seen_at = ?2, connections = COALESCE(?3, connections) WHERE id = ?1", params![id, at, connections])? > 0)
    }

    pub fn audit(&self, share_id: &str, at: &str, actor: Option<(&str, Option<&str>)>, action: &str, detail: Option<&str>) -> rusqlite::Result<()> {
        self.db().execute(
            "INSERT INTO share_audit (share_id, at, actor_sub, actor_tenant, action, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![share_id, at, actor.map(|a| a.0), actor.and_then(|a| a.1), action, detail],
        )?;
        Ok(())
    }

    pub fn audit_actions(&self, share_id: &str) -> rusqlite::Result<Vec<String>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT action FROM share_audit WHERE share_id = ?1 ORDER BY id")?;
        let rows = stmt.query_map([share_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Stores `r` unless its email already asked; true when stored.
    pub fn add_beta_request(&self, r: &BetaRequest) -> rusqlite::Result<bool> {
        let n = self.db().execute(
            "INSERT INTO beta_requests (email, name, company, use, created_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (email) DO NOTHING",
            params![r.email, r.name, r.company, r.use_case, r.created_at],
        )?;
        Ok(n == 1)
    }

    pub fn beta_request(&self, email: &str) -> rusqlite::Result<Option<BetaRequest>> {
        self.db().query_row(&format!("SELECT {BETA_COLUMNS} FROM beta_requests WHERE email = ?1"), [email], beta_request).optional()
    }

    pub fn beta_request_count(&self) -> rusqlite::Result<i64> {
        self.db().query_row("SELECT COUNT(*) FROM beta_requests", [], |r| r.get(0))
    }

    /// Requests with a mail still to send and fewer than `max_attempts` failures: failed ones, and
    /// untried ones created before `before` (newer ones are still being sent by their request).
    pub fn beta_requests_to_mail(&self, max_attempts: i64, before: &str, with_notice: bool) -> rusqlite::Result<Vec<BetaRequest>> {
        let db = self.db();
        let mut stmt = db.prepare(&format!(
            "SELECT {BETA_COLUMNS} FROM beta_requests WHERE (confirmed_at IS NULL OR (?3 AND notified_at IS NULL)) AND attempts < ?1 AND (attempts > 0 OR created_at < ?2) ORDER BY created_at"
        ))?;
        let rows = stmt.query_map(params![max_attempts, before, with_notice], beta_request)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn beta_mailed(&self, email: &str, notified: bool, confirmed: bool, failed: bool, at: &str) -> rusqlite::Result<()> {
        self.db().execute(
            "UPDATE beta_requests SET notified_at = CASE WHEN ?2 THEN ?5 ELSE notified_at END, confirmed_at = CASE WHEN ?3 THEN ?5 ELSE confirmed_at END, attempts = attempts + CASE WHEN ?4 THEN 1 ELSE 0 END WHERE email = ?1",
            params![email, notified, confirmed, failed, at],
        )?;
        Ok(())
    }

    pub fn newsletter_request(&self, r: &NewsletterRequest<'_>, cooldown_since: &str, window_since: &str) -> rusqlite::Result<NewsletterOutcome> {
        let mut db = self.db();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let new = tx.execute(
            "INSERT INTO newsletter_subscriptions (email, expires_at, pending_hash, pending_until, origin, article) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(email) DO NOTHING",
            params![r.email, r.expires_at, r.token_hash, r.pending_until, r.origin, r.article],
        )?;
        let outcome = if new == 1 {
            NewsletterOutcome::New
        } else {
            let updated = tx.execute(
                "UPDATE newsletter_subscriptions SET pending_hash = ?2, pending_until = ?3
                 WHERE email = ?1 AND confirmed_at IS NULL
                   AND (pending_until IS NULL OR pending_until <= ?4)
                   AND (confirming_until IS NULL OR confirming_until <= ?4)
                   AND (last_sent_at IS NULL OR last_sent_at <= ?5)
                   AND (third_sent_at IS NULL OR third_sent_at <= ?6)",
                params![r.email, r.token_hash, r.pending_until, r.now, cooldown_since, window_since],
            )?;
            if updated == 1 { NewsletterOutcome::Again } else { NewsletterOutcome::Skip }
        };
        tx.commit()?;
        Ok(outcome)
    }

    pub fn newsletter_by_token(&self, hash: &str, at: &str) -> rusqlite::Result<Option<NewsletterRow>> {
        self.db().query_row(
            "SELECT email, expires_at, confirmed_at, IFNULL(pending_hash = ?1, 0), origin, article FROM newsletter_subscriptions
             WHERE token_hash = ?1 OR (pending_hash = ?1 AND pending_until > ?2)",
            params![hash, at],
            |row| Ok(NewsletterRow { email: row.get(0)?, expires_at: row.get(1)?, confirmed_at: row.get(2)?, pending: row.get(3)?, origin: row.get(4)?, article: row.get(5)? }),
        ).optional()
    }

    pub fn newsletter_send_finished(&self, hash: &str, expires_at: &str, sent_at: Option<&str>) -> rusqlite::Result<()> {
        let db = self.db();
        if let Some(sent_at) = sent_at {
            db.execute(
                "UPDATE newsletter_subscriptions SET token_hash = pending_hash, expires_at = ?2, pending_hash = NULL, pending_until = NULL,
                 third_sent_at = previous_sent_at, previous_sent_at = last_sent_at, last_sent_at = ?3 WHERE pending_hash = ?1",
                params![hash, expires_at, sent_at],
            )?;
        } else {
            db.execute("UPDATE newsletter_subscriptions SET pending_hash = NULL, pending_until = NULL WHERE pending_hash = ?1", [hash])?;
        }
        Ok(())
    }

    pub fn newsletter_reserve_confirmation(&self, hash: &str, at: &str, until: &str) -> rusqlite::Result<bool> {
        Ok(self.db().execute(
            "UPDATE newsletter_subscriptions SET confirming_until = ?3, pending_hash = NULL, pending_until = NULL
             WHERE token_hash = ?1 AND confirmed_at IS NULL AND expires_at > ?2
               AND (pending_until IS NULL OR pending_until <= ?2)
               AND (confirming_until IS NULL OR confirming_until <= ?2)",
            params![hash, at, until],
        )? == 1)
    }

    pub fn newsletter_finish_confirmation(&self, hash: &str, until: &str, confirmed_at: Option<&str>) -> rusqlite::Result<bool> {
        Ok(self.db().execute(
            "UPDATE newsletter_subscriptions SET confirming_until = NULL, confirmed_at = ?3
             WHERE token_hash = ?1 AND confirming_until = ?2",
            params![hash, until, confirmed_at],
        )? == 1)
    }

    pub fn newsletter_row(&self, email: &str) -> rusqlite::Result<Option<(Option<String>, i64)>> {
        self.db().query_row(
            "SELECT confirmed_at, (last_sent_at IS NOT NULL) + (previous_sent_at IS NOT NULL) + (third_sent_at IS NOT NULL)
             FROM newsletter_subscriptions WHERE email = ?1",
            [email],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()
    }

    pub fn newsletter_forget(&self, before: &str, at: &str) -> rusqlite::Result<usize> {
        self.db().execute(
            "DELETE FROM newsletter_subscriptions WHERE confirmed_at IS NULL AND expires_at < ?1
             AND (pending_until IS NULL OR pending_until <= ?2)",
            params![before, at],
        )
    }

    pub fn add_telemetry(&self, from: &TelemetrySource, rows: &[TelemetryRow]) -> rusqlite::Result<()> {
        let mut db = self.db();
        let tx = db.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO telemetry_events (received_at, at, installation, subject, organization, app_version, platform, name, props) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )?;
            for r in rows {
                stmt.execute(params![from.received_at, r.at, from.installation, from.subject, from.organization, from.app_version, from.platform, r.name, r.props])?;
            }
        }
        tx.commit()
    }

    pub fn telemetry(&self) -> rusqlite::Result<Vec<StoredTelemetry>> {
        let db = self.db();
        let mut stmt = db.prepare("SELECT installation, subject, organization, app_version, platform, at, name, props FROM telemetry_events ORDER BY id")?;
        let rows = stmt
            .query_map([], |r| {
                Ok(StoredTelemetry {
                    installation: r.get(0)?,
                    subject: r.get(1)?,
                    organization: r.get(2)?,
                    app_version: r.get(3)?,
                    platform: r.get(4)?,
                    row: TelemetryRow { at: r.get(5)?, name: r.get(6)?, props: r.get(7)? },
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn share(id: &str, tenant: &str) -> Share {
        Share {
            id: id.into(),
            owner_scope: format!("t:{tenant}:u:{id}"),
            owner_sub: id.into(),
            owner_tenant: Some(tenant.into()),
            owner_name: "Ana".into(),
            owner_email: None,
            board_id: format!("b_{id}"),
            title: "Planta".into(),
            access: Access::SoloYo,
            version: 1,
            created_at: "2026-12-01T00:00:00Z".into(),
            updated_at: "2026-12-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn create_keeps_the_tenant_share_limit() {
        let db = Db::open_in_memory().unwrap();
        let v = Version { version: 1, document: "{}".into(), thumbnail_key: None, created_at: "2026-12-01T00:00:00Z".into(), connections: vec![], assets: vec![] };
        assert!(matches!(db.create(&share("a", "norte"), &v, Some(2), None).unwrap(), CreateShare::Created));
        assert!(matches!(db.create(&share("b", "norte"), &v, Some(2), None).unwrap(), CreateShare::Created));
        assert!(matches!(db.create(&share("c", "norte"), &v, Some(2), None).unwrap(), CreateShare::ShareLimit));
        assert!(db.share("c").unwrap().is_none());
        assert!(matches!(db.create(&share("d", "sur"), &v, Some(2), None).unwrap(), CreateShare::Created), "another tenant");
        assert!(matches!(db.create(&share("e", "norte"), &v, None, None).unwrap(), CreateShare::Created), "no limit");
        assert_eq!(db.tenant_share_count("norte").unwrap(), 3);
    }

    #[test]
    fn publishing_and_inviting_share_one_tenant_limit() {
        let db = Db::open_in_memory().unwrap();
        let s = share("a", "norte");
        let at = &s.created_at;
        let v = Version { version: 1, document: "{}".into(), thumbnail_key: None, created_at: at.clone(), connections: vec![], assets: vec![] };
        db.create(&s, &v, None, None).unwrap();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let publishing = scope.spawn(|| {
                let emails = ["first@example.com".into()];
                let invites = InviteBatch { emails: &emails, teams: &[], role: "reader", at, limit: Some(1) };
                barrier.wait();
                db.create(&share("b", "norte"), &v, None, Some(&invites)).unwrap()
            });
            let emails = ["second@example.com".into()];
            let invites = InviteBatch { emails: &emails, teams: &[], role: "reader", at, limit: Some(1) };
            barrier.wait();
            let invited = db.add_invites(&s, &invites).unwrap();
            let published = matches!(publishing.join().unwrap(), CreateShare::Created);
            assert_ne!(invited, published);
            assert_eq!(db.share("b").unwrap().is_some(), published);
        });
    }
}
