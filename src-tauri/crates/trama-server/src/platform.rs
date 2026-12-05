//! Client of the ModularIoT platform API. Every call carries the caller's own token, so the
//! platform applies its own permissions. Results are cached per (user, organisation).

use crate::auth::Identity;
use crate::error::{ApiError, ApiResult};
use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_BODY: usize = 4 * 1024 * 1024;

/// `GET /api/v1/orgs/{slug}/me/access` (`OrgAccessResource.AccessDto`).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct AccessDto {
    base_role: Option<String>,
    #[serde(default)]
    teams: Vec<TeamRef>,
}

/// `TeamsService.TeamRef`.
#[derive(Deserialize, Clone, Debug, PartialEq)]
pub struct TeamRef {
    pub id: String,
    pub name: String,
}

/// The caller's membership of one organisation.
#[derive(Clone, Debug, PartialEq)]
pub struct Membership {
    pub base_role: String,
    pub teams: Vec<TeamRef>,
}

/// `GET /api/v1/orgs/{slug}/team/members` (`TeamService.TeamView`).
#[derive(Deserialize)]
struct MembersDto {
    #[serde(default)]
    members: Vec<Member>,
}

/// `TeamService.MemberView`, the fields used here.
#[derive(Deserialize, Clone, Debug)]
pub struct Member {
    pub email: Option<String>,
    pub name: Option<String>,
    pub status: Option<String>,
}

impl Member {
    pub fn active_email(&self) -> Option<String> {
        let active = self.status.as_deref().is_none_or(|s| s.eq_ignore_ascii_case("ACTIVE"));
        self.email.as_deref().map(str::trim).filter(|e| active && e.contains('@')).map(str::to_lowercase)
    }
}

/// An element of `GET /api/v1/orgs/{slug}/team/teams` (`TeamsService.TeamView`).
#[derive(Deserialize, Clone, Debug)]
pub struct Team {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub members: Vec<String>,
}

/// An element of `GET /api/v1/me/scopes` (`OrganizationScopeDto`).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ScopeDto {
    slug: String,
    display_name: Option<String>,
}

/// `GET /api/v1/orgs/{slug}/products/trama/plan`, the fields used here.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct PlanDto {
    status: Option<String>,
    valid_until: Option<String>,
    offer: Option<OfferRef>,
    limits: Option<HashMap<String, Option<u64>>>,
}

#[derive(Deserialize, Clone, Debug)]
struct OfferRef {
    code: String,
    name: Option<String>,
}

/// The organisation's plan in force, as far as sharing needs it. `None` limits are unlimited.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    active: bool,
    expires: Option<DateTime<Utc>>,
    pub name: Option<String>,
    pub shared_boards: Option<u64>,
    pub invited_readers: Option<u64>,
}

impl Plan {
    pub fn active(&self, now: DateTime<Utc>) -> bool {
        self.active && self.expires.is_none_or(|expires| expires > now)
    }
}

impl PlanDto {
    fn plan(self) -> Option<Plan> {
        let status = self.status?;
        let limit = |k: &str| self.limits.as_ref().and_then(|l| l.get(k).copied().flatten());
        let expires = self.valid_until.as_deref().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|date| date.to_utc());
        let ends = matches!(status.as_str(), "CANCELED" | "PAST_DUE");
        Some(Plan {
            active: status != "NONE" && (!ends || expires.is_some()),
            expires: if ends { expires } else { None },
            name: self.offer.as_ref().map(|o| o.name.clone().unwrap_or_else(|| o.code.clone())),
            shared_boards: limit("sharedBoards"),
            invited_readers: limit("invitedReaders"),
        })
    }
}

/// Plans are read again at least this often, so a payment counts soon.
const PLAN_TTL: Duration = Duration::from_secs(60);

/// A platform slug: `[a-z0-9][a-z0-9-]{1,98}[a-z0-9]`, as `PlatformOrganizationsResource.SLUG`.
pub fn slug(raw: &str) -> Option<&str> {
    let s = raw.trim();
    let b = s.as_bytes();
    let inner = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-';
    let edge = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    ((3..=100).contains(&b.len()) && b.iter().all(inner) && edge(&b[0]) && edge(&b[b.len() - 1])).then_some(s)
}

/// A map with a lifetime per entry and at most `cap` entries.
pub struct Cache<K, V> {
    ttl: Duration,
    cap: usize,
    map: Mutex<HashMap<K, (Instant, V)>>,
}

impl<K: Eq + Hash + Clone, V: Clone> Cache<K, V> {
    pub fn new(ttl: Duration, cap: usize) -> Self {
        Self { ttl, cap: cap.max(1), map: Mutex::new(HashMap::new()) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<K, (Instant, V)>> {
        self.map.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn get(&self, key: &K) -> Option<V> {
        let map = self.lock();
        map.get(key).filter(|(at, _)| at.elapsed() < self.ttl).map(|(_, v)| v.clone())
    }

    /// When the entry for `key` was stored, expired or not, while it is kept.
    pub fn stored_at(&self, key: &K) -> Option<Instant> {
        self.lock().get(key).map(|(at, _)| *at)
    }

    pub fn put(&self, key: K, value: V) {
        let mut map = self.lock();
        if map.len() >= self.cap && !map.contains_key(&key) {
            let ttl = self.ttl;
            map.retain(|_, (at, _)| at.elapsed() < ttl);
            if map.len() >= self.cap {
                if let Some(oldest) = map.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                    map.remove(&oldest);
                }
            }
        }
        map.insert(key, (Instant::now(), value));
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

type Key = (String, String);

pub struct Platform {
    base: String,
    http: reqwest::Client,
    pub ttl: Duration,
    access: Cache<Key, Option<Membership>>,
    members: Cache<Key, Arc<Vec<Member>>>,
    teams: Cache<Key, Arc<Vec<Team>>>,
    organizations: Cache<String, Arc<Vec<Organization>>>,
    plans: Cache<Key, Option<Plan>>,
}

/// One of the caller's organisations: platform slug and display name.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Organization {
    pub slug: String,
    pub name: String,
}

enum Reply<T> {
    Ok(T),
    Forbidden,
    /// `403` with a code that says the caller's e-mail is not confirmed.
    Unverified,
}

/// Codes the platform answers when the signed-in e-mail is not confirmed.
const UNVERIFIED_CODES: [&str; 2] = ["email_unverified", "email_not_verified"];

pub fn unavailable() -> ApiError {
    ApiError::new("directory_unavailable", "No se pudo consultar la organización en ModularIoT. Intenta de nuevo en un momento.")
}

/// The body, or `None` when it is over `MAX_BODY` or the connection drops.
async fn read_body(res: &mut reqwest::Response) -> Option<Vec<u8>> {
    if res.content_length().is_some_and(|n| n > MAX_BODY as u64) {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_BODY {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(body)
}

fn key(who: &Identity, org: &str) -> Key {
    (who.sub.clone(), org.to_string())
}

const INTERNAL_SUFFIXES: [&str; 2] = [".svc", ".svc.cluster.local"];

/// A Kubernetes service name: one label (same namespace) or a name under `.svc` / `.svc.cluster.local`.
fn cluster_internal(host: &str) -> bool {
    let label = |l: &str| !l.is_empty() && l.len() <= 63 && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    let named = host.split('.').all(label);
    named && (!host.contains('.') || INTERNAL_SUFFIXES.iter().any(|s| host.ends_with(s) && host.len() > s.len()))
}

/// An entry of `TRAMA_PLATFORM_ALLOW_HTTP_HOSTS`: an exact internal host, or a suffix starting with `.`.
fn allow_entry(raw: &str) -> Result<String, String> {
    let e = raw.trim().to_ascii_lowercase();
    let ok = match e.strip_prefix('.') {
        Some(rest) => INTERNAL_SUFFIXES.iter().any(|s| e.ends_with(s)) && rest.split('.').all(|l| !l.is_empty()),
        None => cluster_internal(&e),
    };
    if ok {
        Ok(e)
    } else {
        Err(format!("TRAMA_PLATFORM_ALLOW_HTTP_HOSTS: \"{raw}\" is not a cluster-internal name (one label, or ending in .svc or .svc.cluster.local)"))
    }
}

/// `TRAMA_PLATFORM_URL`: https, http on loopback, or http to a cluster-internal host listed in `allow_http`.
pub fn check_url(base: &str, allow_http: &[String]) -> Result<(), String> {
    const WHAT: &str = "TRAMA_PLATFORM_URL";
    let allow = allow_http.iter().filter(|e| !e.trim().is_empty()).map(|e| allow_entry(e)).collect::<Result<Vec<_>, _>>()?;
    let url = reqwest::Url::parse(base).map_err(|_| format!("\"{base}\" is not a URL"))?;
    let internal_http = url.scheme() == "http"
        && url.domain().is_some_and(|host| cluster_internal(host) && allow.iter().any(|e| if e.starts_with('.') { host.ends_with(e.as_str()) } else { host == e }));
    if internal_http {
        if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
            return Err(format!("{WHAT} must not carry credentials or a fragment"));
        }
        return Ok(());
    }
    match dashboard_core::net::secure_url_problem(base, WHAT) {
        Some(p) if url.scheme() == "http" => Err(format!("{p} Plain http is allowed only to a cluster-internal host listed in TRAMA_PLATFORM_ALLOW_HTTP_HOSTS.")),
        Some(p) => Err(p),
        None => Ok(()),
    }
}

impl Platform {
    pub fn new(base: &str, allow_http: &[String], ttl: Duration, entries: usize, timeout: Duration) -> Result<Self, String> {
        check_url(base, allow_http)?;
        if base.starts_with("http://") {
            tracing::warn!("platform calls use plain http inside the cluster; callers' tokens cross that hop unencrypted");
        }
        let http = reqwest::Client::builder().timeout(timeout).connect_timeout(timeout).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        let small = (entries / 16).max(16);
        Ok(Self {
            base: base.trim_end_matches('/').to_string(),
            http,
            ttl,
            access: Cache::new(ttl, entries),
            members: Cache::new(ttl, small),
            teams: Cache::new(ttl, small),
            organizations: Cache::new(ttl, entries),
            plans: Cache::new(ttl.min(PLAN_TTL), entries),
        })
    }

    async fn get<T: DeserializeOwned>(&self, who: &Identity, path: &str) -> ApiResult<Reply<T>> {
        let token = who.token.expose().ok_or_else(ApiError::unauthenticated)?;
        let mut res = self.http.get(format!("{}{path}", self.base)).bearer_auth(token).header(reqwest::header::ACCEPT, "application/json").send().await.map_err(|e| {
            tracing::warn!(path, timeout = e.is_timeout(), connect = e.is_connect(), "platform request failed");
            unavailable()
        })?;
        let status = res.status().as_u16();
        match status {
            200 | 403 => {}
            401 => return Err(ApiError::unauthenticated()),
            404 => return Ok(Reply::Forbidden),
            _ => {
                tracing::warn!(path, status, "platform answered an error");
                return Err(unavailable());
            }
        }
        let Some(body) = read_body(&mut res).await else {
            if status == 403 {
                return Ok(Reply::Forbidden);
            }
            tracing::warn!(path, "platform answer too large or cut");
            return Err(unavailable());
        };
        if status == 403 {
            let unverified = serde_json::from_slice::<serde_json::Value>(&body).is_ok_and(|v| v["code"].as_str().is_some_and(|c| UNVERIFIED_CODES.contains(&c)));
            return Ok(if unverified { Reply::Unverified } else { Reply::Forbidden });
        }
        serde_json::from_slice(&body).map(Reply::Ok).map_err(|e| {
            tracing::warn!(path, error = %e, "platform answer not understood");
            unavailable()
        })
    }

    /// `who`'s membership of `org`, or `None` when the platform says `who` is not a member.
    pub async fn membership(&self, who: &Identity, org: &str) -> ApiResult<Option<Membership>> {
        let k = key(who, org);
        if let Some(hit) = self.access.get(&k) {
            return Ok(hit);
        }
        let found = match self.get::<AccessDto>(who, &format!("/api/v1/orgs/{org}/me/access")).await? {
            Reply::Ok(AccessDto { base_role: Some(base_role), teams }) => {
                let teams = teams.into_iter().filter(|t| crate::auth::team_id(&t.id).as_deref() == Some(t.id.as_str())).take(crate::auth::MAX_TEAMS).collect();
                Some(Membership { base_role, teams })
            }
            Reply::Ok(_) | Reply::Forbidden | Reply::Unverified => None,
        };
        self.access.put(k, found.clone());
        Ok(found)
    }

    pub async fn members(&self, who: &Identity, org: &str) -> ApiResult<Arc<Vec<Member>>> {
        let k = key(who, org);
        if let Some(hit) = self.members.get(&k) {
            return Ok(hit);
        }
        let list = match self.get::<MembersDto>(who, &format!("/api/v1/orgs/{org}/team/members")).await? {
            Reply::Ok(m) => Arc::new(m.members),
            Reply::Forbidden | Reply::Unverified => return Err(unavailable()),
        };
        self.members.put(k, list.clone());
        Ok(list)
    }

    pub async fn teams(&self, who: &Identity, org: &str) -> ApiResult<Arc<Vec<Team>>> {
        let k = key(who, org);
        if let Some(hit) = self.teams.get(&k) {
            return Ok(hit);
        }
        let list = match self.get::<Vec<Team>>(who, &format!("/api/v1/orgs/{org}/team/teams")).await? {
            Reply::Ok(t) => Arc::new(t),
            Reply::Forbidden | Reply::Unverified => return Err(unavailable()),
        };
        self.teams.put(k, list.clone());
        Ok(list)
    }

    /// `who`'s organisations from `GET /api/v1/me/scopes`, without reserved slugs, by name.
    pub async fn organizations(&self, who: &Identity) -> ApiResult<Arc<Vec<Organization>>> {
        if let Some(hit) = self.organizations.get(&who.sub) {
            return Ok(hit);
        }
        let mut list: Vec<Organization> = match self.get::<Vec<ScopeDto>>(who, "/api/v1/me/scopes").await? {
            Reply::Ok(s) => s
                .into_iter()
                .filter_map(|s| {
                    let slug = slug(&s.slug)?.to_string();
                    let name = s.display_name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or_else(|| slug.clone());
                    Some(Organization { slug, name })
                })
                .collect(),
            Reply::Forbidden => Vec::new(),
            Reply::Unverified => return Err(ApiError::email_unverified()),
        };
        list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.slug.cmp(&b.slug)));
        let list = Arc::new(list);
        self.organizations.put(who.sub.clone(), Arc::clone(&list));
        Ok(list)
    }

    /// `org`'s Trama plan read with `who`'s token, or `None` when the platform has no plan to give.
    pub async fn plan(&self, who: &Identity, org: &str) -> ApiResult<Option<Plan>> {
        let k = key(who, org);
        if let Some(hit) = self.plans.get(&k) {
            return Ok(hit);
        }
        let plan = match self.get::<PlanDto>(who, &format!("/api/v1/orgs/{org}/products/trama/plan")).await? {
            Reply::Ok(p) => p.plan(),
            Reply::Forbidden | Reply::Unverified => None,
        };
        self.plans.put(k, plan.clone());
        Ok(plan)
    }

    /// The display name of `org` among `who`'s organisations.
    pub async fn organization_name(&self, who: &Identity, org: &str) -> ApiResult<Option<String>> {
        Ok(self.organizations(who).await?.iter().find(|o| o.slug == org).map(|o| o.name.clone()))
    }

    /// When the platform last answered `who`'s membership of `org`.
    pub fn membership_checked_at(&self, who: &Identity, org: &str) -> Option<Instant> {
        self.access.stored_at(&key(who, org))
    }

    pub fn cached_memberships(&self) -> usize {
        self.access.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slug("planta-norte"), Some("planta-norte"));
        for bad in ["_platform", "ab", "-abc", "abc-", "Planta", "a/b/c", "a b c", &"a".repeat(101)] {
            assert_eq!(slug(bad), None, "{bad}");
        }
    }

    #[test]
    fn platform_urls() {
        let allow = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let svc = allow(&[".svc.cluster.local", "platform-api"]);
        for ok in [
            ("https://platform.example.com", allow(&[])),
            ("http://127.0.0.1:8080", allow(&[])),
            ("http://api.platform.svc.cluster.local:8080", svc.clone()),
            ("http://platform-api", svc.clone()),
            ("http://api.platform.svc", allow(&["api.platform.svc"])),
        ] {
            assert_eq!(check_url(ok.0, &ok.1), Ok(()), "{}", ok.0);
        }
        for bad in [
            ("http://api.platform.svc.cluster.local", allow(&[])),
            ("http://platform.example.com", svc.clone()),
            ("http://10.0.0.12:8080", svc.clone()),
            ("http://other.platform.svc", allow(&["api.platform.svc"])),
            ("http://svc.cluster.local", svc.clone()),
            ("http://u:p@platform-api", svc.clone()),
            ("ftp://platform-api", svc.clone()),
        ] {
            assert!(check_url(bad.0, &bad.1).is_err(), "{}", bad.0);
        }
        for entry in ["*", ".example.com", "platform.example.com", ".com", "10.0.0.1", "."] {
            assert!(check_url("https://platform.example.com", &allow(&[entry])).is_err(), "{entry}");
        }
    }

    #[test]
    fn plans() {
        let read = |v: serde_json::Value| serde_json::from_value::<PlanDto>(v).unwrap().plan();
        let pro = read(serde_json::json!({ "status": "ACTIVE", "offer": { "code": "PRO", "name": "Pro" }, "limits": { "members": 1, "sharedBoards": 20, "invitedReaders": 50, "minRefreshSeconds": 10 } }));
        assert_eq!(pro, Some(Plan { active: true, expires: None, name: Some("Pro".into()), shared_boards: Some(20), invited_readers: Some(50) }));
        let team = read(serde_json::json!({ "status": "TRIAL", "offer": { "code": "TEAM" }, "limits": { "sharedBoards": null, "invitedReaders": null } }));
        assert_eq!(team, Some(Plan { active: true, expires: None, name: Some("TEAM".into()), shared_boards: None, invited_readers: None }));
        let none = read(serde_json::json!({ "status": "NONE", "offer": null, "limits": null }));
        assert_eq!(none.map(|p| p.active), Some(false));
        assert_eq!(read(serde_json::json!({ "tier": "FREE" })), None, "an answer without a status limits nothing");
        let expires = DateTime::parse_from_rfc3339("2027-01-01T00:00:00Z").unwrap().to_utc();
        for status in ["CANCELED", "PAST_DUE"] {
            let plan = read(serde_json::json!({ "status": status, "validUntil": expires.to_rfc3339() })).unwrap();
            assert!(plan.active(expires - chrono::Duration::seconds(1)));
            assert!(!plan.active(expires));
            assert!(!read(serde_json::json!({ "status": status })).unwrap().active(expires));
        }
    }

    #[test]
    fn the_cache_expires_and_stays_bounded() {
        let c: Cache<u32, u32> = Cache::new(Duration::from_millis(50), 2);
        c.put(1, 10);
        c.put(2, 20);
        c.put(3, 30);
        assert_eq!(c.len(), 2);
        assert_eq!(c.get(&1), None, "the oldest entry made room");
        assert_eq!(c.get(&3), Some(30));
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(c.get(&3), None);
    }
}
