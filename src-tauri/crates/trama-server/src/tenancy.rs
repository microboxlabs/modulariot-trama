//! Where a caller's organisation and teams come from. `claims`: the token's claims. `platform`: the
//! organisation the request names, checked against the ModularIoT platform with the caller's token.

use crate::auth::Identity;
use crate::directory::BoxFuture;
use crate::error::{ApiError, ApiResult};
use crate::platform::{self, Organization, Plan, Platform};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The request header that names the active organisation in `platform` mode.
pub const ORGANIZATION_HEADER: &str = "x-trama-organization";

pub trait Tenancy: Send + Sync {
    fn kind(&self) -> &'static str;

    /// `who` placed in `organization`. Claims: unchanged. Platform: tenant and teams when `who` is a
    /// member of `organization`, otherwise no tenant and no teams.
    fn place<'a>(&'a self, who: Identity, organization: Option<&'a str>) -> BoxFuture<'a, ApiResult<Identity>>;

    /// The display name of `who`'s tenant.
    fn tenant_name<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, Option<String>>;

    /// Refuses emails and teams `who` may not invite; the platform's names of the teams.
    fn check_invitees<'a>(&'a self, who: &'a Identity, emails: &'a [String], teams: &'a [String]) -> BoxFuture<'a, ApiResult<BTreeMap<String, String>>>;

    /// Invitations and organisation access need a current membership of the share's organisation.
    fn members_only(&self) -> bool;

    /// How often open event streams check the viewer again.
    fn recheck_every(&self) -> Option<Duration>;

    /// The organisations `who` may name. Claims: the token's tenant.
    fn organizations<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, ApiResult<Vec<Organization>>>;

    /// When `who`'s membership of their tenant was last confirmed by the source of truth.
    fn checked_at(&self, who: &Identity) -> Option<Instant>;

    /// How long an open stream stays open while memberships cannot be checked.
    fn offline_grace(&self) -> Option<Duration>;

    /// The plan of `who`'s tenant. Claims, or no plan to read: `None`, which limits nothing.
    fn plan<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, ApiResult<Option<Plan>>>;
}

pub struct ClaimsTenancy;

impl Tenancy for ClaimsTenancy {
    fn kind(&self) -> &'static str {
        "claims"
    }

    fn place<'a>(&'a self, who: Identity, _organization: Option<&'a str>) -> BoxFuture<'a, ApiResult<Identity>> {
        Box::pin(async move { Ok(who) })
    }

    fn tenant_name<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move { who.tenant_name.clone() })
    }

    fn check_invitees<'a>(&'a self, _who: &'a Identity, _emails: &'a [String], _teams: &'a [String]) -> BoxFuture<'a, ApiResult<BTreeMap<String, String>>> {
        Box::pin(async { Ok(BTreeMap::new()) })
    }

    fn members_only(&self) -> bool {
        false
    }

    fn recheck_every(&self) -> Option<Duration> {
        None
    }

    fn organizations<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, ApiResult<Vec<Organization>>> {
        Box::pin(async move {
            Ok(who.tenant.iter().map(|t| Organization { slug: t.clone(), name: who.tenant_name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| t.clone()) }).collect())
        })
    }

    fn checked_at(&self, _who: &Identity) -> Option<Instant> {
        None
    }

    fn offline_grace(&self) -> Option<Duration> {
        None
    }

    fn plan<'a>(&'a self, _who: &'a Identity) -> BoxFuture<'a, ApiResult<Option<Plan>>> {
        Box::pin(async { Ok(None) })
    }
}

pub struct PlatformTenancy {
    pub platform: Arc<Platform>,
    pub team_url: Option<String>,
    pub offline_grace: Duration,
}

impl PlatformTenancy {
    async fn name_of(&self, who: &Identity, org: &str) -> String {
        match self.platform.organization_name(who, org).await {
            Ok(Some(n)) => n,
            _ => org.to_string(),
        }
    }
}

impl Tenancy for PlatformTenancy {
    fn kind(&self) -> &'static str {
        "platform"
    }

    fn place<'a>(&'a self, mut who: Identity, organization: Option<&'a str>) -> BoxFuture<'a, ApiResult<Identity>> {
        Box::pin(async move {
            who.tenant = None;
            who.tenant_name = None;
            who.teams = Vec::new();
            let Some(raw) = organization else { return Ok(who) };
            let org = platform::slug(raw).ok_or_else(|| ApiError::invalid("La organización no es válida.").with("organization", raw))?;
            if let Some(m) = self.platform.membership(&who, org).await? {
                who.tenant = Some(org.to_string());
                who.teams = m.teams.into_iter().map(|t| t.id).collect();
                who.teams.sort();
                who.teams.dedup();
            }
            Ok(who)
        })
    }

    fn tenant_name<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let org = who.tenant.as_deref()?;
            Some(self.name_of(who, org).await)
        })
    }

    fn check_invitees<'a>(&'a self, who: &'a Identity, emails: &'a [String], teams: &'a [String]) -> BoxFuture<'a, ApiResult<BTreeMap<String, String>>> {
        Box::pin(async move {
            let org = who.tenant.as_deref().ok_or_else(not_member)?;
            if !emails.is_empty() {
                let members = self.platform.members(who, org).await?;
                if let Some(e) = emails.iter().find(|e| !members.iter().any(|m| m.active_email().as_deref() == Some(e.as_str()))) {
                    let name = self.name_of(who, org).await;
                    let mut err = ApiError::new("invitee_not_member", format!("No es miembro de {name}. Invítale a la organización desde ModularIoT.")).with("email", e).with("organization", &name);
                    if let Some(url) = &self.team_url {
                        err = err.with("teamUrl", url);
                    }
                    return Err(err);
                }
            }
            let mut names = BTreeMap::new();
            if !teams.is_empty() {
                let known = self.platform.teams(who, org).await?;
                for t in teams {
                    let found = known.iter().find(|k| k.id == *t).ok_or_else(|| ApiError::invalid("Ese equipo no existe en la organización.").with("team", t))?;
                    names.insert(t.clone(), found.name.clone());
                }
            }
            Ok(names)
        })
    }

    fn members_only(&self) -> bool {
        true
    }

    fn recheck_every(&self) -> Option<Duration> {
        Some((self.platform.ttl / 4).clamp(Duration::from_secs(1), Duration::from_secs(60)))
    }

    fn organizations<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, ApiResult<Vec<Organization>>> {
        Box::pin(async move { Ok(self.platform.organizations(who).await?.to_vec()) })
    }

    fn checked_at(&self, who: &Identity) -> Option<Instant> {
        self.platform.membership_checked_at(who, who.tenant.as_deref()?)
    }

    fn offline_grace(&self) -> Option<Duration> {
        Some(self.offline_grace)
    }

    fn plan<'a>(&'a self, who: &'a Identity) -> BoxFuture<'a, ApiResult<Option<Plan>>> {
        Box::pin(async move {
            match who.tenant.as_deref() {
                Some(org) => self.platform.plan(who, org).await,
                None => Ok(None),
            }
        })
    }
}

pub fn not_member() -> ApiError {
    ApiError::new("not_member", "No eres miembro de esta organización en ModularIoT.")
}
