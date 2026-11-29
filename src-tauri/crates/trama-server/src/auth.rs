//! Verifies OIDC tokens (RS256 only; the apps send ID tokens) against the issuer's JWKS, or
//! against the key of the development issuer, and maps claims to an identity.

use crate::config::Config;
use crate::error::ApiError;
use axum::http::HeaderMap;
use jsonwebtoken::jwk::{AlgorithmParameters, Jwk, JwkSet, KeyAlgorithm, PublicKeyUse};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

const JWKS_TTL: Duration = Duration::from_secs(3600);
const JWKS_MIN_REFRESH: Duration = Duration::from_secs(30);
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEV_ISSUER: &str = "trama-dev";
pub const DEV_AUDIENCE: &str = "trama-dev";
const DEV_KID: &str = "trama-dev-1";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub sub: String,
    pub tenant: Option<String>,
    pub tenant_name: Option<String>,
    /// Team ids from `TRAMA_OIDC_TEAMS_CLAIM`.
    pub teams: Vec<String>,
    /// Lower case; only when the token says it is verified (see `TRAMA_OIDC_EMAIL_VERIFIED_CLAIM`).
    pub email: Option<String>,
    pub name: String,
    #[serde(skip)]
    pub expires_at: i64,
    #[serde(skip)]
    pub token: Token,
}

/// The token a request came with, kept in memory to call the platform as the caller. Never printed.
#[derive(Clone, Default, PartialEq)]
pub struct Token(Option<Arc<str>>);

impl Token {
    pub fn new(raw: &str) -> Self {
        Self(Some(Arc::from(raw)))
    }

    pub fn expose(&self) -> Option<&str> {
        self.0.as_deref()
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.0.is_some() { "Token(..)" } else { "Token(none)" })
    }
}

impl Identity {
    /// The key of this user's uploaded connections in the dashboard store and of their files.
    pub fn scope(&self) -> String {
        match &self.tenant {
            Some(t) => format!("t:{t}:u:{}", self.sub),
            None => format!("u:{}", self.sub),
        }
    }

    pub fn seconds_left(&self) -> u64 {
        u64::try_from(self.expires_at - chrono::Utc::now().timestamp()).unwrap_or(0)
    }
}

#[derive(Clone, Debug)]
struct ClaimNames {
    tenant: String,
    tenant_name: String,
    teams: String,
    email: String,
    email_verified: String,
    name: String,
}

enum Keys {
    Jwks(Jwks),
    Static(HashMap<String, DecodingKey>),
}

pub struct Verifier {
    keys: Keys,
    validation: Validation,
    names: ClaimNames,
    parties: Vec<String>,
}

struct Jwks {
    issuer: String,
    url: Option<String>,
    http: reqwest::Client,
    cached: RwLock<Option<(Instant, HashMap<String, DecodingKey>)>>,
    fetching: tokio::sync::Mutex<Option<Instant>>,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
    jwks_uri: String,
}

fn https(url: &str, what: &str) -> Result<(), String> {
    match dashboard_core::net::secure_url_problem(url, what) {
        Some(p) => Err(p),
        None => Ok(()),
    }
}

pub const MAX_TEAMS: usize = 200;

/// A team id as invitations store it: trimmed, 1 to 128 characters, no control characters.
pub fn team_id(raw: &str) -> Option<String> {
    let t = raw.trim();
    (!t.is_empty() && t.chars().count() <= 128 && !t.chars().any(char::is_control)).then(|| t.to_string())
}

/// The teams claim: a list of ids or a single id. Other values are ignored.
fn team_ids(value: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = match value {
        Some(Value::String(s)) => team_id(s).into_iter().collect(),
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).filter_map(team_id).take(MAX_TEAMS).collect(),
        _ => Vec::new(),
    };
    out.sort();
    out.dedup();
    out
}

/// RSA signing keys of a JWKS by key id.
fn signing_keys(set: &JwkSet) -> HashMap<String, DecodingKey> {
    set.keys
        .iter()
        .filter(|k| matches!(k.algorithm, AlgorithmParameters::RSA(_)))
        .filter(|k| k.common.key_algorithm.is_none_or(|a| a == KeyAlgorithm::RS256))
        .filter(|k| k.common.public_key_use.as_ref().is_none_or(|u| *u == PublicKeyUse::Signature))
        .filter_map(|k| Some((k.common.key_id.clone()?, DecodingKey::from_jwk(k).ok()?)))
        .collect()
}

impl Jwks {
    async fn fetch(&self) -> Result<HashMap<String, DecodingKey>, String> {
        let url = match &self.url {
            Some(u) => u.clone(),
            None => {
                let at = format!("{}/.well-known/openid-configuration", self.issuer.trim_end_matches('/'));
                let d: Discovery = self.http.get(&at).send().await.map_err(|e| format!("discovery: {e}"))?.error_for_status().map_err(|e| format!("discovery: {e}"))?.json().await.map_err(|e| format!("discovery: {e}"))?;
                if d.issuer != self.issuer {
                    return Err("discovery: issuer differs from TRAMA_OIDC_ISSUER".into());
                }
                https(&d.jwks_uri, "jwks_uri")?;
                d.jwks_uri
            }
        };
        let set: JwkSet = self.http.get(&url).send().await.map_err(|e| format!("jwks: {e}"))?.error_for_status().map_err(|e| format!("jwks: {e}"))?.json().await.map_err(|e| format!("jwks: {e}"))?;
        Ok(signing_keys(&set))
    }

    fn cached(&self, kid: &str) -> (Option<DecodingKey>, bool) {
        let guard = self.cached.read().unwrap_or_else(std::sync::PoisonError::into_inner);
        match guard.as_ref() {
            Some((at, keys)) => (keys.get(kid).cloned(), at.elapsed() < JWKS_TTL),
            None => (None, false),
        }
    }

    /// The key `kid`, fetching the set again when it is stale or lacks `kid`, at most every 30 s.
    async fn key(&self, kid: &str) -> Option<DecodingKey> {
        let (found, fresh) = self.cached(kid);
        if found.is_some() && fresh {
            return found;
        }
        let mut last = self.fetching.lock().await;
        let (found, fresh) = self.cached(kid);
        if found.is_some() && fresh {
            return found;
        }
        if last.is_some_and(|t| t.elapsed() < JWKS_MIN_REFRESH) {
            return found;
        }
        *last = Some(Instant::now());
        match self.fetch().await {
            Ok(keys) => {
                let key = keys.get(kid).cloned();
                *self.cached.write().unwrap_or_else(std::sync::PoisonError::into_inner) = Some((Instant::now(), keys));
                key
            }
            Err(e) => {
                tracing::warn!(error = %e, "could not read the issuer's keys");
                found
            }
        }
    }
}

fn validation(issuer: &str, audiences: &[String], leeway: u64) -> Validation {
    let mut v = Validation::new(Algorithm::RS256);
    v.algorithms = vec![Algorithm::RS256];
    v.set_issuer(&[issuer]);
    v.set_audience(audiences);
    v.leeway = leeway;
    v.validate_nbf = true;
    v.required_spec_claims = HashSet::from(["exp", "iss", "aud", "sub"].map(String::from));
    v
}

fn names(config: &Config) -> ClaimNames {
    ClaimNames { tenant: config.tenant_claim.clone(), tenant_name: config.tenant_name_claim.clone(), teams: config.teams_claim.clone(), email: config.email_claim.clone(), email_verified: config.email_verified_claim.clone(), name: config.name_claim.clone() }
}

/// With parties configured: `azp` is one of them, or without `azp` the only audience is.
fn authorized(claims: &Map<String, Value>, parties: &[String]) -> bool {
    if parties.is_empty() {
        return true;
    }
    let listed = |v: &Value| v.as_str().is_some_and(|s| parties.iter().any(|p| p == s));
    match (claims.get("azp"), claims.get("aud")) {
        (Some(azp), _) => listed(azp),
        (None, Some(Value::Array(aud))) => aud.len() == 1 && listed(&aud[0]),
        (None, Some(aud)) => listed(aud),
        (None, None) => false,
    }
}

impl Verifier {
    pub fn oidc(config: &Config) -> Result<Self, String> {
        let issuer = config.oidc_issuer.clone().ok_or("Set TRAMA_OIDC_ISSUER, or run with --dev-auth")?;
        let audiences = config.audiences();
        if audiences.is_empty() {
            return Err("Set TRAMA_OIDC_AUDIENCE to the client ids whose ID tokens are accepted".into());
        }
        let parties = config.authorized_parties();
        if let Some(viewer) = config.viewer_client_id.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            if !audiences.iter().any(|a| a == viewer) {
                return Err("TRAMA_OIDC_AUDIENCE must list TRAMA_OIDC_VIEWER_CLIENT_ID: the web viewer signs in with an ID token for that client".into());
            }
            if !parties.is_empty() && !parties.iter().any(|p| p == viewer) {
                return Err("TRAMA_OIDC_AUTHORIZED_PARTIES must list TRAMA_OIDC_VIEWER_CLIENT_ID".into());
            }
        }
        https(&issuer, "TRAMA_OIDC_ISSUER")?;
        if let Some(u) = &config.oidc_jwks_url {
            https(u, "TRAMA_OIDC_JWKS_URL")?;
        }
        let http = reqwest::Client::builder().timeout(FETCH_TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        let jwks = Jwks { issuer: issuer.clone(), url: config.oidc_jwks_url.clone(), http, cached: RwLock::new(None), fetching: tokio::sync::Mutex::new(None) };
        Ok(Self { keys: Keys::Jwks(jwks), validation: validation(&issuer, &audiences, config.leeway_seconds), names: names(config), parties })
    }

    pub fn dev(config: &Config, issuer: &DevIssuer) -> Self {
        let keys = signing_keys(&issuer.jwks());
        Self { keys: Keys::Static(keys), validation: validation(DEV_ISSUER, &[DEV_AUDIENCE.to_string()], config.leeway_seconds), names: names(config), parties: Vec::new() }
    }

    pub async fn verify(&self, token: &str) -> Result<Identity, ApiError> {
        let header = jsonwebtoken::decode_header(token).map_err(|_| ApiError::unauthenticated())?;
        if header.alg != Algorithm::RS256 {
            return Err(ApiError::unauthenticated());
        }
        let kid = header.kid.ok_or_else(ApiError::unauthenticated)?;
        let key = match &self.keys {
            Keys::Jwks(j) => j.key(&kid).await,
            Keys::Static(k) => k.get(&kid).cloned(),
        }
        .ok_or_else(ApiError::unauthenticated)?;
        let data = jsonwebtoken::decode::<Map<String, Value>>(token, &key, &self.validation).map_err(|_| ApiError::unauthenticated())?;
        if !authorized(&data.claims, &self.parties) {
            return Err(ApiError::unauthenticated());
        }
        let mut who = self.identity(&data.claims).ok_or_else(ApiError::unauthenticated)?;
        who.token = Token::new(token);
        Ok(who)
    }

    fn identity(&self, claims: &Map<String, Value>) -> Option<Identity> {
        let text = |k: &str| claims.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let sub = text("sub")?;
        let verified = self.names.email_verified.is_empty() || claims.get(&self.names.email_verified) == Some(&Value::Bool(true));
        let email = text(&self.names.email).filter(|e| verified && e.contains('@')).map(|e| e.to_lowercase());
        let name = text(&self.names.name).or_else(|| email.clone()).unwrap_or_else(|| "Usuario".into());
        let tenant_name = if self.names.tenant_name.is_empty() { None } else { text(&self.names.tenant_name) };
        let teams = if self.names.teams.is_empty() { Vec::new() } else { team_ids(claims.get(&self.names.teams)) };
        Some(Identity { sub, tenant: text(&self.names.tenant), tenant_name, teams, email, name, expires_at: claims.get("exp")?.as_i64()?, token: Token::default() })
    }

    /// The identity of a `Bearer` token, `None` without one.
    pub async fn from_headers(&self, headers: &HeaderMap) -> Result<Option<Identity>, ApiError> {
        let Some(value) = headers.get(axum::http::header::AUTHORIZATION) else { return Ok(None) };
        let value = value.to_str().map_err(|_| ApiError::unauthenticated())?;
        let token = value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")).ok_or_else(ApiError::unauthenticated)?;
        self.verify(token.trim()).await.map(Some)
    }
}

/// An issuer with a key generated at start, for `--dev-auth` and tests. Its tokens are signed RS256.
pub struct DevIssuer {
    key: EncodingKey,
    jwk: Jwk,
    pub issuer: String,
    pub audience: String,
}

impl DevIssuer {
    pub fn generate(issuer: &str, audience: &str) -> Self {
        use rsa::pkcs1::EncodeRsaPrivateKey;
        let private = rsa::PrivateKey::new(&mut getrandom04::SysRng, 2048).expect("RSA key generation");
        let der = private.to_pkcs1_der().expect("PKCS#1 encoding");
        let key = EncodingKey::from_rsa_der(der.as_bytes());
        let mut jwk = Jwk::from_encoding_key(&key, Algorithm::RS256).expect("JWK of an RSA key");
        jwk.common.key_id = Some(DEV_KID.into());
        jwk.common.public_key_use = Some(PublicKeyUse::Signature);
        Self { key, jwk, issuer: issuer.into(), audience: audience.into() }
    }

    pub fn jwks(&self) -> JwkSet {
        JwkSet { keys: vec![self.jwk.clone()] }
    }

    /// A token with `claims` plus `iss`, `aud`, `iat` and `exp` (in `ttl`) unless given.
    pub fn mint(&self, claims: &Value, ttl: Duration) -> String {
        let now = chrono::Utc::now().timestamp();
        let mut all = Map::new();
        all.insert("iss".into(), self.issuer.clone().into());
        all.insert("aud".into(), self.audience.clone().into());
        all.insert("iat".into(), now.into());
        all.insert("exp".into(), (now + i64::try_from(ttl.as_secs()).unwrap_or(3600)).into());
        if let Some(c) = claims.as_object() {
            all.extend(c.clone());
        }
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(DEV_KID.into());
        jsonwebtoken::encode(&header, &all, &self.key).expect("RS256 signing")
    }
}

/// One-use tickets that let an `EventSource` open a share's events without a header.
#[derive(Default)]
pub struct Tickets(Mutex<HashMap<String, Ticket>>);

/// Share id, who asked for it, and when.
type Ticket = (String, Option<Identity>, Instant);

pub const TICKET_TTL: Duration = Duration::from_secs(60);

impl Tickets {
    pub fn issue(&self, share: &str, who: Option<Identity>) -> String {
        let ticket = crate::ids::random_id();
        let mut map = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        map.retain(|_, (_, _, at)| at.elapsed() < TICKET_TTL);
        map.insert(ticket.clone(), (share.into(), who, Instant::now()));
        ticket
    }

    /// The identity behind `ticket` when it was issued for `share` and is unused and fresh.
    pub fn redeem(&self, share: &str, ticket: &str) -> Option<Option<Identity>> {
        let (s, who, at) = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(ticket)?;
        (s == share && at.elapsed() < TICKET_TTL).then_some(who)
    }
}

pub type SharedVerifier = Arc<Verifier>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn claims(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn authorized_parties() {
        let parties = vec!["app".to_string(), "visor".to_string()];
        assert!(authorized(&claims(json!({ "aud": "x" })), &[]), "no parties configured");
        assert!(authorized(&claims(json!({ "aud": "api", "azp": "visor" })), &parties));
        assert!(!authorized(&claims(json!({ "aud": "visor", "azp": "other" })), &parties), "azp wins over aud");
        assert!(authorized(&claims(json!({ "aud": "app" })), &parties));
        assert!(authorized(&claims(json!({ "aud": ["app"] })), &parties));
        assert!(!authorized(&claims(json!({ "aud": ["app", "visor"] })), &parties), "several audiences need azp");
        assert!(!authorized(&claims(json!({ "aud": "other" })), &parties));
    }
}
