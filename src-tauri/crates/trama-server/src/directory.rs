//! Invite suggestions: the people and teams an owner can invite. `LocalDirectory` uses what this
//! server has seen; `PlatformDirectory` reads the ModularIoT platform's members and teams.

use crate::auth::Identity;
use crate::db::{Db, SeenPerson};
use crate::error::ApiResult;
use crate::platform::Platform;
use serde::Serialize;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Entry {
    Person { email: String, name: String },
    Team { id: String, name: String, members: Option<u32> },
}

pub trait Directory: Send + Sync {
    /// Up to `limit` people and teams matching `query` for `who`; with an empty query, the ones `who` invited last.
    fn search<'a>(&'a self, who: &'a Identity, query: &'a str, limit: usize) -> BoxFuture<'a, ApiResult<Vec<Entry>>>;
    /// The team `id` as `who` sees it, to keep its name with an invitation.
    fn team<'a>(&'a self, who: &'a Identity, id: &'a str) -> BoxFuture<'a, ApiResult<Option<Entry>>>;
}

/// Teams `--dev-auth` offers besides the ones seen in tokens.
pub const DEV_TEAMS: [(&str, &str); 2] = [("operaciones", "Operaciones"), ("finanzas", "Finanzas")];

const SEEN_LIMIT: usize = 1000;
const RECENT_LIMIT: usize = 200;

/// People seen signing in to this server in the caller's tenant, teams from their tokens, and the
/// people and teams the caller already invited.
pub struct LocalDirectory {
    db: Arc<Db>,
    fixed_teams: Vec<(String, String)>,
}

impl LocalDirectory {
    pub fn new(db: Arc<Db>, fixed_teams: Vec<(String, String)>) -> Self {
        Self { db, fixed_teams }
    }

    fn seen(&self, who: &Identity) -> ApiResult<Vec<SeenPerson>> {
        Ok(match &who.tenant {
            Some(t) => self.db.people(t, SEEN_LIMIT)?,
            None => Vec::new(),
        })
    }

    fn teams(&self, who: &Identity, seen: &[SeenPerson]) -> ApiResult<Vec<Entry>> {
        let mut names: BTreeMap<String, Option<String>> = BTreeMap::new();
        for (id, name) in &self.fixed_teams {
            names.insert(id.clone(), Some(name.clone()));
        }
        for t in seen.iter().flat_map(|p| p.teams.iter()).chain(who.teams.iter()) {
            names.entry(t.clone()).or_insert(None);
        }
        let (_, invited) = self.db.recent_invitees(&who.scope(), RECENT_LIMIT)?;
        for (id, name) in invited {
            let slot = names.entry(id).or_insert(None);
            if slot.is_none() {
                *slot = name;
            }
        }
        Ok(names
            .into_iter()
            .map(|(id, name)| {
                let count = seen.iter().filter(|p| p.teams.contains(&id)).count();
                let members = (count > 0).then(|| u32::try_from(count).unwrap_or(u32::MAX));
                Entry::Team { name: name.unwrap_or_else(|| id.clone()), id, members }
            })
            .collect())
    }

    fn find(&self, who: &Identity, query: &str, limit: usize) -> ApiResult<Vec<Entry>> {
        let seen = self.seen(who)?;
        let name_of = |email: &str| seen.iter().find(|p| p.email == email).map_or_else(|| email.to_string(), |p| p.name.clone());
        let (emails, invited_teams) = self.db.recent_invitees(&who.scope(), if query.is_empty() { limit } else { RECENT_LIMIT })?;
        let teams = self.teams(who, &seen)?;
        if query.is_empty() {
            let mut out: Vec<Entry> = emails.iter().map(|e| Entry::Person { email: e.clone(), name: name_of(e) }).collect();
            for (id, _) in invited_teams {
                out.extend(teams.iter().find(|t| matches!(t, Entry::Team { id: i, .. } if *i == id)).cloned());
            }
            out.truncate(limit);
            return Ok(out);
        }
        let q = query.to_lowercase();
        let hit = |a: &str, b: &str| a.to_lowercase().contains(&q) || b.to_lowercase().contains(&q);
        let mut people: Vec<Entry> = Vec::new();
        let mine = who.email.as_deref();
        let candidates = seen.iter().map(|p| (p.email.clone(), p.name.clone())).chain(emails.iter().map(|e| (e.clone(), name_of(e))));
        for (email, name) in candidates {
            if Some(email.as_str()) == mine || !hit(&email, &name) || people.iter().any(|p| matches!(p, Entry::Person { email: e, .. } if *e == email)) {
                continue;
            }
            people.push(Entry::Person { email, name });
        }
        let teams = teams.into_iter().filter(|t| matches!(t, Entry::Team { id, name, .. } if hit(id, name)));
        let mut out: Vec<Entry> = people.into_iter().chain(teams).collect();
        out.truncate(limit);
        Ok(out)
    }
}

impl Directory for LocalDirectory {
    fn search<'a>(&'a self, who: &'a Identity, query: &'a str, limit: usize) -> BoxFuture<'a, ApiResult<Vec<Entry>>> {
        Box::pin(async move { self.find(who, query.trim(), limit) })
    }

    fn team<'a>(&'a self, who: &'a Identity, id: &'a str) -> BoxFuture<'a, ApiResult<Option<Entry>>> {
        Box::pin(async move {
            let seen = self.seen(who)?;
            Ok(self.teams(who, &seen)?.into_iter().find(|t| matches!(t, Entry::Team { id: i, .. } if i == id)))
        })
    }
}

/// Members and teams of the caller's organisation in the ModularIoT platform, read with the caller's token.
pub struct PlatformDirectory {
    platform: Arc<Platform>,
    db: Arc<Db>,
}

impl PlatformDirectory {
    pub fn new(platform: Arc<Platform>, db: Arc<Db>) -> Self {
        Self { platform, db }
    }

    async fn find(&self, who: &Identity, query: &str, limit: usize) -> ApiResult<Vec<Entry>> {
        let Some(org) = who.tenant.as_deref() else { return Ok(Vec::new()) };
        let members = self.platform.members(who, org).await?;
        let teams = self.platform.teams(who, org).await?;
        let person = |email: &str| {
            members.iter().find(|m| m.active_email().as_deref() == Some(email)).map(|m| Entry::Person { email: email.to_string(), name: m.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| email.to_string()) })
        };
        let team = |t: &crate::platform::Team| Entry::Team { id: t.id.clone(), name: t.name.clone(), members: Some(u32::try_from(t.members.len()).unwrap_or(u32::MAX)) };
        let mut out = Vec::new();
        if query.is_empty() {
            let (emails, invited) = self.db.recent_invitees(&who.scope(), limit)?;
            out.extend(emails.iter().filter_map(|e| person(e)));
            out.extend(invited.iter().filter_map(|(id, _)| teams.iter().find(|t| t.id == *id)).map(team));
        } else {
            let q = query.to_lowercase();
            let hit = |s: &str| s.to_lowercase().contains(&q);
            let mine = who.email.as_deref();
            for m in members.iter() {
                let Some(email) = m.active_email() else { continue };
                if Some(email.as_str()) != mine && (hit(&email) || m.name.as_deref().is_some_and(hit)) {
                    out.extend(person(&email));
                }
            }
            out.extend(teams.iter().filter(|t| hit(&t.name) || hit(&t.id)).map(team));
        }
        out.truncate(limit);
        Ok(out)
    }
}

impl Directory for PlatformDirectory {
    fn search<'a>(&'a self, who: &'a Identity, query: &'a str, limit: usize) -> BoxFuture<'a, ApiResult<Vec<Entry>>> {
        Box::pin(async move { self.find(who, query.trim(), limit).await })
    }

    fn team<'a>(&'a self, who: &'a Identity, id: &'a str) -> BoxFuture<'a, ApiResult<Option<Entry>>> {
        Box::pin(async move {
            let Some(org) = who.tenant.as_deref() else { return Ok(None) };
            let teams = self.platform.teams(who, org).await?;
            Ok(teams.iter().find(|t| t.id == id).map(|t| Entry::Team { id: t.id.clone(), name: t.name.clone(), members: Some(u32::try_from(t.members.len()).unwrap_or(u32::MAX)) }))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn who(email: &str, teams: &[&str]) -> Identity {
        Identity {
            sub: email.into(),
            tenant: Some("org-a".into()),
            tenant_name: None,
            teams: teams.iter().map(|t| t.to_string()).collect(),
            email: Some(email.into()),
            name: email.into(),
            expires_at: 0,
            token: Default::default(),
        }
    }

    #[tokio::test]
    async fn suggests_people_and_teams_of_the_tenant() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let at = "2026-11-29T10:00:00.000Z";
        db.see_person("org-a", &SeenPerson { email: "ana@example.com".into(), name: "Ana Pérez".into(), teams: vec!["operaciones".into()] }, at).unwrap();
        db.see_person("org-a", &SeenPerson { email: "luis@example.com".into(), name: "Luis".into(), teams: vec!["operaciones".into(), "ventas".into()] }, at).unwrap();
        db.see_person("org-b", &SeenPerson { email: "otra@example.com".into(), name: "Otra".into(), teams: vec![] }, at).unwrap();
        let dir = LocalDirectory::new(db, DEV_TEAMS.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect());
        let me = who("ana@example.com", &[]);

        let found = dir.search(&me, "luis", 8).await.unwrap();
        assert_eq!(found, vec![Entry::Person { email: "luis@example.com".into(), name: "Luis".into() }]);
        assert!(dir.search(&me, "otra", 8).await.unwrap().is_empty(), "another tenant stays out");
        assert!(dir.search(&me, "ana@", 8).await.unwrap().is_empty(), "not the caller");
        let ops = dir.search(&me, "opera", 8).await.unwrap();
        assert_eq!(ops, vec![Entry::Team { id: "operaciones".into(), name: "Operaciones".into(), members: Some(2) }]);
        assert_eq!(dir.team(&me, "ventas").await.unwrap(), Some(Entry::Team { id: "ventas".into(), name: "ventas".into(), members: Some(1) }));
        assert!(dir.search(&me, "", 8).await.unwrap().is_empty(), "nobody invited yet");
    }
}
