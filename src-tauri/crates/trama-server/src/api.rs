//! HTTP handlers. Bodies are JSON except image uploads; see SHARING.md.

use crate::auth::{Identity, TICKET_TTL};
use crate::blobs::{asset_key, thumbnail_key};
use crate::db::{Access, CreateShare, Cursor, InviteBatch, Share, Version};
use crate::error::{ApiError, ApiResult};
use crate::hub::{Event, LivePlan, ACTOR};
use crate::ids::{is_share_id, random_id};
use crate::platform::Plan as OrgPlan;
use crate::publish::{self, Plan, PublishRequest};
use crate::readings;
use crate::runners::Split;
use crate::App;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use dashboard_core::Actor;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, VecDeque};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use trama_board::document;
use trama_board::live::{has_key, with_value, Failure, Reading, Update};

pub type S = State<Arc<App>>;

pub const ROLE: &str = "lector";
pub const MAX_INVITES: usize = 100;
pub const MAX_EMAILS: usize = 50;
pub const DIRECTORY_MAX: usize = 20;
pub const PAGE_DEFAULT: usize = 20;
pub const PAGE_MAX: usize = 100;
const ASSET_GRACE: Duration = Duration::from_secs(3600);

pub(crate) fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn body<T: DeserializeOwned>(bytes: Result<Bytes, BytesRejection>) -> ApiResult<T> {
    let bytes = bytes.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::new("body_too_large", "La solicitud es demasiado grande.")
        } else {
            ApiError::invalid("No se pudo leer el cuerpo de la solicitud.")
        }
    })?;
    serde_json::from_slice(&bytes).map_err(|e| ApiError::invalid(format!("JSON no válido: {e}")))
}

async fn verified(app: &App, headers: &HeaderMap) -> ApiResult<Identity> {
    app.verifier.from_headers(headers).await?.ok_or_else(ApiError::unauthenticated)
}

/// The organisation the request names in `X-Trama-Organization`.
pub(crate) fn organization(headers: &HeaderMap) -> ApiResult<Option<String>> {
    let Some(v) = headers.get(crate::tenancy::ORGANIZATION_HEADER) else { return Ok(None) };
    let text = v.to_str().map_err(|_| ApiError::invalid("La organización no es válida."))?.trim();
    Ok((!text.is_empty()).then(|| text.to_string()))
}

/// The caller in the organisation the request names. In platform mode the organisation is required
/// and the caller must be a member of it.
pub(crate) async fn signed_in(app: &App, headers: &HeaderMap) -> ApiResult<Identity> {
    let org = organization(headers)?;
    let who = app.tenancy.place(verified(app, headers).await?, org.as_deref()).await?;
    if app.tenancy.members_only() {
        if org.is_none() {
            return Err(ApiError::new("organization_required", "Tu sesión no indica la organización. Inicia sesión de nuevo en ModularIoT."));
        }
        if who.tenant.is_none() {
            return Err(crate::tenancy::not_member());
        }
    }
    Ok(who)
}

pub(crate) fn writes(app: &App, who: &Identity) -> ApiResult<()> {
    app.writes.check_key(&who.scope()).map_err(|_| ApiError::new("rate_limited", "Demasiadas solicitudes; espera un momento."))
}

fn share_or_404(app: &App, id: &str) -> ApiResult<Share> {
    if !is_share_id(id) {
        return Err(ApiError::not_found());
    }
    app.db.share(id)?.ok_or_else(ApiError::not_found)
}

/// The caller placed in the share's organisation, when they own it.
async fn owned(app: &App, headers: &HeaderMap, id: &str) -> ApiResult<(Identity, Share)> {
    let who = verified(app, headers).await?;
    let share = share_or_404(app, id)?;
    let who = app.tenancy.place(who, share.owner_tenant.as_deref()).await?;
    if share.owner_scope != who.scope() {
        return Err(ApiError::forbidden());
    }
    Ok((who, share))
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Propietario,
    Lector,
    Publico,
}

/// What `who` may do with `share`, or why not.
pub fn role(app: &App, share: &Share, who: Option<&Identity>) -> ApiResult<Role> {
    if let Some(w) = who {
        if w.scope() == share.owner_scope {
            return Ok(Role::Propietario);
        }
        let same_tenant = w.tenant == share.owner_tenant;
        let member = same_tenant && w.tenant.is_some();
        if let Some(e) = &w.email {
            if (member || !app.tenancy.members_only()) && app.db.is_invited(&share.id, e)? {
                return Ok(Role::Lector);
            }
        }
        if !w.teams.is_empty() && same_tenant && app.db.is_team_invited(&share.id, &w.teams)? {
            return Ok(Role::Lector);
        }
        if share.access != Access::SoloYo && w.tenant.is_some() && same_tenant {
            return Ok(Role::Lector);
        }
    }
    match (share.access, who) {
        (Access::Enlace, _) => Ok(Role::Publico),
        (_, None) => Err(ApiError::unauthenticated()),
        _ => Err(ApiError::forbidden()),
    }
}

/// The caller of a viewer endpoint. On a link share a missing or failed token reads as no session.
async fn viewer(app: &App, headers: &HeaderMap, share: &Share) -> ApiResult<(Option<Identity>, Role)> {
    let who = match app.verifier.from_headers(headers).await {
        Ok(w) => w,
        Err(_) if share.access == Access::Enlace => None,
        Err(e) => return Err(e),
    };
    let who = match who {
        Some(w) => match app.tenancy.place(w, share.owner_tenant.as_deref()).await {
            Ok(placed) => Some(placed),
            Err(_) if share.access == Access::Enlace => None,
            Err(e) => return Err(e),
        },
        None => None,
    };
    let role = role(app, share, who.as_ref())?;
    Ok((who, role))
}

fn audit(app: &App, share: &str, who: Option<&Identity>, action: &str, detail: Option<Value>) {
    let actor = who.map(|w| (w.sub.as_str(), w.tenant.as_deref()));
    let detail = detail.map(|d| d.to_string());
    if let Err(e) = app.db.audit(share, &now(), actor, action, detail.as_deref()) {
        tracing::error!(error = %e, "audit write failed");
    }
    tracing::info!(share, action, actor = who.map(|w| w.sub.as_str()), "audit");
}

// ---- shapes

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Person {
    name: String,
    email: Option<String>,
}

fn owner(s: &Share) -> Person {
    Person { name: s.owner_name.clone(), email: s.owner_email.clone() }
}

fn thumbnail_url(s: &Share, v: &Version) -> Option<String> {
    v.thumbnail_key.as_ref().map(|_| format!("/api/view/{}/thumbnail?v={}", s.id, v.version))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialRef {
    #[serde(rename = "ref")]
    reference: String,
    name: String,
    kind: dashboard_core::CredentialKind,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionSummary {
    id: String,
    name: String,
    #[serde(rename = "type")]
    kind: dashboard_core::DataSourceKind,
    target: String,
    updated_at: String,
    credential: Option<CredentialRef>,
    shares: Vec<String>,
}

/// `None` for a missing connection and for a Mapbox one, which earlier versions uploaded.
fn connection_summary(app: &App, scope: &str, id: &str, shares: Vec<String>) -> ApiResult<Option<ConnectionSummary>> {
    let Some(ds) = app.store.get_datasource(scope, id).map_err(|e| ApiError::internal(e.message))? else { return Ok(None) };
    if ds.kind == dashboard_core::DataSourceKind::Mapbox {
        return Ok(None);
    }
    let credential = match &ds.credential_ref {
        Some(r) => app.store.describe_credential(scope, r).map_err(|e| ApiError::internal(e.message))?.map(|c| CredentialRef { reference: c.reference, name: c.name, kind: c.kind }),
        None => None,
    };
    Ok(Some(ConnectionSummary { id: ds.id, name: ds.name, kind: ds.kind, target: ds.target, updated_at: ds.updated_at, credential, shares }))
}

/// Invited people, then teams, each with its `type`.
fn invites(app: &App, share: &str) -> ApiResult<Vec<Value>> {
    let mut out: Vec<Value> = app.db.invites(share)?.into_iter().map(|i| json!({ "type": "email", "email": i.email, "role": i.role, "invitedAt": i.invited_at })).collect();
    out.extend(app.db.team_invites(share)?.into_iter().map(|t| json!({ "type": "team", "team": t.team, "name": t.name, "role": t.role, "invitedAt": t.invited_at })));
    Ok(out)
}

fn detail(app: &App, s: &Share) -> ApiResult<Value> {
    let v = app.db.version(&s.id, s.version)?.ok_or_else(|| ApiError::internal("current version missing"))?;
    let mut connections = Vec::new();
    for id in &v.connections {
        connections.extend(connection_summary(app, &s.owner_scope, id, vec![s.id.clone()])?);
    }
    let versions: Vec<Value> = app.db.versions(&s.id)?.into_iter().map(|(n, at)| json!({ "version": n, "createdAt": at })).collect();
    let board = document::check(&serde_json::from_str::<Value>(&v.document).map_err(ApiError::internal)?).map_err(|e| ApiError::internal(e.message))?;
    let split = app.runners.split(&s.owner_scope, &board, &v.connections);
    let runner_queries: Vec<Value> = split.runner.iter().map(|(q, (id, name))| json!({ "query": q, "runner": id, "runnerName": name })).collect();
    Ok(json!({
        "id": s.id,
        "url": app.config.share_url(&s.id),
        "title": s.title,
        "boardId": s.board_id,
        "version": s.version,
        "createdAt": s.created_at,
        "updatedAt": s.updated_at,
        "owner": owner(s),
        "access": s.access,
        "invites": invites(app, &s.id)?,
        "thumbnailUrl": thumbnail_url(s, &v),
        "connections": connections,
        "desktopQueries": split.desktop,
        "runnerQueries": runner_queries,
        "versions": versions,
    }))
}

// ---- general

pub async fn health() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

/// `Label:connection` pairs as the viewer reads them; a pair without a label or with an odd connection name is left out.
fn connections(pairs: &[String]) -> Vec<Value> {
    pairs
        .iter()
        .filter_map(|pair| pair.rsplit_once(':'))
        .map(|(label, connection)| (label.trim(), connection.trim()))
        .filter(|(label, connection)| {
            !label.is_empty() && !connection.is_empty() && connection.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
        .map(|(label, connection)| json!({ "label": label, "connection": connection }))
        .collect()
}

pub async fn info(State(app): S) -> Json<Value> {
    let c = &app.config;
    let login = match (&c.oidc_issuer, &c.viewer_client_id) {
        (Some(issuer), Some(client_id)) if app.dev.is_none() => {
            json!({
                "issuer": issuer, "clientId": client_id, "scope": c.viewer_scope,
                "connections": connections(&c.viewer_connections), "passwordless": c.viewer_passwordless,
            })
        }
        _ => Value::Null,
    };
    Json(json!({
        "publicBaseUrl": app.config.public_base_url,
        "devAuth": app.dev.is_some(),
        "identity": app.tenancy.kind(),
        "teamUrl": c.platform_team_url.as_deref().filter(|u| !u.trim().is_empty()),
        "platformApiUrl": c.public_platform(),
        "login": login,
        "allowNetworks": c.allow_networks.iter().map(ToString::to_string).collect::<Vec<_>>(),
        "generalAccess": crate::db::ACCESS,
        "roles": [ROLE],
        "limits": crate::contract::limits(&app.config),
    }))
}

/// Keeps `who` for invite suggestions within their tenant.
fn seen(app: &App, who: &Identity) {
    let (Some(tenant), Some(email)) = (&who.tenant, &who.email) else { return };
    let person = crate::db::SeenPerson { email: email.clone(), name: who.name.clone(), teams: who.teams.clone() };
    if let Err(e) = app.db.see_person(tenant, &person, &now()) {
        tracing::warn!(error = %e, "directory write failed");
    }
}

pub async fn me(State(app): S, headers: HeaderMap) -> ApiResult<Json<Identity>> {
    let org = organization(&headers)?;
    let mut who = app.tenancy.place(verified(&app, &headers).await?, org.as_deref()).await?;
    if org.is_some() && app.tenancy.members_only() && who.tenant.is_none() {
        return Err(crate::tenancy::not_member());
    }
    who.tenant_name = app.tenancy.tenant_name(&who).await;
    seen(&app, &who);
    Ok(Json(who))
}

/// The organisations the caller may name in `X-Trama-Organization`.
pub async fn organizations(State(app): S, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let who = verified(&app, &headers).await?;
    let items = app.tenancy.organizations(&who).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DevTokenRequest {
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    tenant: Option<String>,
    #[serde(default)]
    teams: Option<Vec<String>>,
}

pub async fn dev_token(State(app): S, raw: Result<Bytes, BytesRejection>) -> ApiResult<Json<Value>> {
    let Some(issuer) = &app.dev else { return Err(ApiError::not_found()) };
    let req: DevTokenRequest = body(raw)?;
    let mut claims = json!({ "sub": req.sub, "email_verified": true });
    if let Some(e) = req.email {
        claims[&app.config.email_claim] = e.into();
    }
    if let Some(n) = req.name {
        claims[&app.config.name_claim] = n.into();
    }
    if let Some(t) = req.tenant {
        claims[&app.config.tenant_claim] = t.into();
    }
    if let (Some(t), false) = (req.teams, app.config.teams_claim.is_empty()) {
        claims[&app.config.teams_claim] = t.into();
    }
    let ttl = Duration::from_secs(3600);
    Ok(Json(json!({ "accessToken": issuer.mint(&claims, ttl), "expiresIn": ttl.as_secs() })))
}

// ---- images

pub async fn put_asset(State(app): S, Path(name): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Response> {
    let who = signed_in(&app, &headers).await?;
    writes(&app, &who)?;
    let bytes = raw.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiError::new("body_too_large", "La imagen pesa más de 10 MB.")
        } else {
            ApiError::invalid("No se pudo leer la imagen.")
        }
    })?;
    if bytes.len() > trama_board::assets::MAX_BYTES {
        return Err(ApiError::new("body_too_large", "La imagen pesa más de 10 MB."));
    }
    if trama_board::assets::name_of(&bytes).as_deref() != Some(name.as_str()) {
        return Err(ApiError::new("invalid_asset", "El nombre no corresponde al contenido o no es una imagen PNG, JPEG, WebP, GIF o SVG."));
    }
    let scope = who.scope();
    app.blobs.put(&asset_key(&scope, &name), &bytes)?;
    let created = app.db.put_asset(&scope, &name, bytes.len(), &now())?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(json!({ "name": name, "size": bytes.len() }))).into_response())
}

// ---- publish

/// Stores the connections and credentials the server runs. A connection this owner already published with
/// another type stays out, and its queries show the desktop's rows; returns the ids stored.
fn apply(app: &App, scope: &str, title: &str, plan: &Plan) -> ApiResult<BTreeSet<String>> {
    static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let actor = Actor::agent(ACTOR, Some(title.to_string()));
    // Shared boards already polling a connection keep the interval of its type. The lock keeps another publish from storing between the check and the writes.
    let _held = ONE_AT_A_TIME.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut kept = BTreeSet::new();
    for (id, body) in &plan.connections {
        let stored = app.store.get_datasource(scope, id).map_err(ApiError::internal)?;
        let kind = body.get("type").and_then(Value::as_str);
        if stored.is_none_or(|d| Some(d.kind.as_str()) == kind) {
            kept.insert(id.clone());
        }
    }
    let refs: BTreeSet<&str> = plan.connections.iter().filter(|(id, _)| kept.contains(id)).filter_map(|(_, b)| b.get("credentialRef").and_then(Value::as_str)).collect();
    for (reference, body) in plan.credentials.iter().filter(|(r, _)| refs.contains(r.as_str())) {
        app.store.put_credential(scope, reference, body, &actor).map_err(|e| ApiError::internal(e.message))?;
    }
    for (id, body) in plan.connections.iter().filter(|(id, _)| kept.contains(id)) {
        app.store.put_datasource(scope, id, body, &actor).map_err(|e| ApiError::internal(e.message))?;
    }
    Ok(kept)
}

fn missing_assets(app: &App, scope: &str, plan: &Plan) -> ApiResult<()> {
    let mut missing = Vec::new();
    for a in &plan.board.assets {
        if !app.db.has_asset(scope, a)? {
            missing.push(a.clone());
        }
    }
    if !missing.is_empty() {
        return Err(ApiError::new("asset_missing", "Faltan imágenes de la pizarra; súbelas antes de publicar.").with("assets", missing));
    }
    Ok(())
}

fn version_of(app: &App, share: &str, number: i64, plan: &Plan, connections: BTreeSet<String>) -> ApiResult<Version> {
    let thumbnail_key = match &plan.thumbnail {
        Some((bytes, ext)) => {
            let key = thumbnail_key(share, number, ext);
            app.blobs.put(&key, bytes)?;
            Some(key)
        }
        None => None,
    };
    Ok(Version {
        version: number,
        document: plan.document.clone(),
        thumbnail_key,
        created_at: now(),
        connections: connections.into_iter().collect(),
        assets: plan.board.assets.iter().cloned().collect(),
    })
}

/// Callers hold `app.runners.planning()` until the hub has the plan.
fn live_plan(app: &App, scope: &str, title: &str, version: &Version, board: &document::Board) -> LivePlan {
    let split = app.runners.split(scope, board, &version.connections);
    LivePlan {
        version: version.version,
        scope: scope.into(),
        title: title.into(),
        connections: version.connections.iter().cloned().collect(),
        queries: board.queries.iter().filter(|(k, _)| split.polled(k)).map(|(k, q)| (k.clone(), q.clone())).collect(),
    }
}

/// Gives every room of `scope` the plan of its share's current version. Callers hold `app.runners.planning()`.
pub(crate) fn replan(app: &App, scope: &str) {
    for id in app.hub.rooms_of(scope) {
        let Ok(share) = share_or_404(app, &id) else { continue };
        let Ok((v, board, _)) = current(app, &share) else { continue };
        app.hub.replan(&id, live_plan(app, &share.owner_scope, &share.title, &v, &board));
    }
}

fn store_readings(app: &App, share: &str, plan: &Plan) -> ApiResult<()> {
    let rows: Vec<(&str, &str)> = plan.data.iter().map(|(id, _, text)| (id.as_str(), text.as_str())).collect();
    app.db.replace_readings(share, &rows)?;
    Ok(())
}

/// Removes connections, credentials and images of `scope` that no kept version uses.
fn collect_garbage(app: &App, scope: &str) -> ApiResult<()> {
    let in_use: BTreeSet<String> = app.db.connections_in_use(scope)?.into_iter().map(|(c, _)| c).collect();
    let internal = |e: dashboard_core::Error| ApiError::internal(e.message);
    for ds in app.store.list_datasources(scope).map_err(internal)? {
        if !in_use.contains(&ds.id) || ds.kind == dashboard_core::DataSourceKind::Mapbox {
            app.store.remove_datasource(scope, &ds.id).map_err(internal)?;
        }
    }
    for c in app.store.list_credentials(scope).map_err(internal)? {
        if app.store.credential_users(scope, &c.reference).map_err(internal)?.is_empty() {
            app.store.remove_credential(scope, &c.reference).map_err(internal)?;
        }
    }
    let before = (chrono::Utc::now() - chrono::Duration::from_std(ASSET_GRACE).unwrap_or_default()).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for name in app.db.take_unused_assets(scope, &before)? {
        app.blobs.delete(&asset_key(scope, &name))?;
    }
    Ok(())
}

fn plan_required() -> ApiError {
    ApiError::new("plan_required", "Tu organización no tiene un plan. Elige uno en Trama para compartir.")
}

fn plan_limit(plan: &OrgPlan, limit: &str, allowed: u64, what: &str, fix: &str) -> ApiError {
    let name = plan.name.as_deref().unwrap_or("actual");
    ApiError::new("plan_limit", format!("Tu plan {name} permite {allowed} {what} en la organización. {fix}"))
        .with("limit", limit)
        .with("allowed", allowed)
        .with("plan", name)
}

/// The organisation's plan, when it limits `who`; `plan_required` when it has none.
async fn limiting_plan(app: &App, who: &Identity) -> ApiResult<Option<OrgPlan>> {
    if who.tenant.is_none() {
        return Ok(None);
    }
    match app.tenancy.plan(who).await? {
        Some(plan) if !plan.active(chrono::Utc::now()) => Err(plan_required()),
        plan => Ok(plan),
    }
}

fn shared_boards_limit(plan: &OrgPlan, allowed: u64) -> ApiError {
    let what = if allowed == 1 { "pizarra compartida" } else { "pizarras compartidas" };
    plan_limit(plan, "sharedBoards", allowed, what, "Deja de compartir otra o cambia de plan en Tu plan.")
}

fn invited_readers_limit(plan: &OrgPlan, allowed: u64) -> ApiError {
    let what = if allowed == 1 { "lector invitado" } else { "lectores invitados" };
    plan_limit(plan, "invitedReaders", allowed, what, "Quita una invitación o cambia de plan en Tu plan.")
}

pub async fn create_share(State(app): S, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Response> {
    let who = signed_in(&app, &headers).await?;
    writes(&app, &who)?;
    let req: PublishRequest = body(raw)?;
    let plan = publish::check(req, &app.policy).await?;
    let scope = who.scope();
    if let Some(existing) = app.db.share_of_board(&scope, &plan.board.id)? {
        return Err(ApiError::new("already_shared", "Esta pizarra ya está compartida; publica una versión nueva.").with("shareId", existing.id));
    }
    if app.tenancy.members_only() {
        if let Some(other) = app.db.share_of_board_elsewhere(&who.sub, &plan.board.id, &scope)? {
            return Err(ApiError::new("already_shared", "Esta pizarra ya está publicada en otra organización.").with("shareId", other.id).with("organization", other.owner_tenant));
        }
    }
    let org_plan = limiting_plan(&app, &who).await?;
    let share_limit = org_plan.as_ref().and_then(|p| p.shared_boards);
    if let (Some(tenant), Some(allowed)) = (&who.tenant, share_limit) {
        if app.db.tenant_share_count(tenant)? >= allowed {
            return Err(shared_boards_limit(org_plan.as_ref().unwrap(), allowed));
        }
    }
    let invited = match &plan.invites {
        Some(i) => principals(&app, &who, "", &i.emails, &i.teams).await?,
        None => Principals::default(),
    };
    let at = now();
    let invites = invited.batch(&at, org_plan.as_ref());
    if !invited.is_empty() && !app.db.can_invite(who.tenant.as_deref(), &invites)? {
        return Err(invited_readers_limit(org_plan.as_ref().unwrap(), invites.limit.unwrap()));
    }
    missing_assets(&app, &scope, &plan)?;
    let kept = apply(&app, &scope, &plan.board.title, &plan)?;
    let id = random_id();
    let share = Share {
        id: id.clone(),
        owner_scope: scope,
        owner_sub: who.sub.clone(),
        owner_tenant: who.tenant.clone(),
        owner_name: who.name.clone(),
        owner_email: who.email.clone(),
        board_id: plan.board.id.clone(),
        title: plan.board.title.clone(),
        access: plan.access.unwrap_or(Access::SoloYo),
        version: 1,
        created_at: at.clone(),
        updated_at: at.clone(),
    };
    let version = version_of(&app, &id, 1, &plan, kept)?;
    let refused = match app.db.create(&share, &version, share_limit, (!invited.is_empty()).then_some(&invites))? {
        CreateShare::Created => None,
        CreateShare::ShareLimit => Some(shared_boards_limit(org_plan.as_ref().unwrap(), share_limit.unwrap())),
        CreateShare::InviteLimit => Some(invited_readers_limit(org_plan.as_ref().unwrap(), invites.limit.unwrap())),
    };
    if let Some(error) = refused {
        if let Some(key) = &version.thumbnail_key {
            app.blobs.delete(key)?;
        }
        collect_garbage(&app, &share.owner_scope)?;
        return Err(error);
    }
    store_readings(&app, &id, &plan)?;
    audit(&app, &id, Some(&who), "publish", Some(json!({ "version": 1, "connections": version.connections, "access": share.access })));
    if !invited.is_empty() {
        audit(&app, &id, Some(&who), "invite", Some(invited.audit()));
    }
    Ok((StatusCode::CREATED, Json(detail(&app, &share)?)).into_response())
}

pub async fn publish_version(State(app): S, Path(id): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Response> {
    let (who, share) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    let req: PublishRequest = body(raw)?;
    if req.access.is_some() {
        return Err(ApiError::invalid("El acceso de una pizarra ya compartida se cambia en /access."));
    }
    let plan = publish::check(req, &app.policy).await?;
    if plan.board.id != share.board_id {
        return Err(ApiError::invalid("La pizarra no corresponde a este enlace."));
    }
    missing_assets(&app, &share.owner_scope, &plan)?;
    let kept = apply(&app, &share.owner_scope, &plan.board.title, &plan)?;
    let number = share.version + 1;
    let version = version_of(&app, &id, number, &plan, kept)?;
    let removed = app.db.add_version(&id, &plan.board.title, &who.name, &version, app.config.keep_versions)?;
    for key in removed.thumbnails {
        app.blobs.delete(&key)?;
    }
    store_readings(&app, &id, &plan)?;
    collect_garbage(&app, &share.owner_scope)?;
    {
        let _planning = app.runners.planning();
        app.hub.publish(&id, live_plan(&app, &share.owner_scope, &plan.board.title, &version, &plan.board));
    }
    audit(&app, &id, Some(&who), "republish", Some(json!({ "version": number, "connections": version.connections })));
    Ok((StatusCode::CREATED, Json(detail(&app, &share_or_404(&app, &id)?)?)).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRequest {
    data: std::collections::BTreeMap<String, Reading>,
}

/// New rows of the queries whose data the desktop sends. Rows of queries the server or a runner runs are ignored; viewers get the rest at once.
pub async fn put_data(State(app): S, Path(id): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Json<Value>> {
    let (_, share) = owned(&app, &headers, &id).await?;
    app.pushes.check_key(&id).map_err(|_| ApiError::new("rate_limited", "Los datos se envían a lo más cada 5 segundos."))?;
    let req: DataRequest = body(raw)?;
    let (v, board, _) = current(&app, &share)?;
    let desktop = app.runners.split(&share.owner_scope, &board, &v.connections).desktop;
    let data = readings::check(req.data, |q| desktop.contains(q))?;
    let rows: Vec<(&str, &str)> = data.iter().map(|(q, _, text)| (q.as_str(), text.as_str())).collect();
    app.db.put_readings(&id, &rows)?;
    let stored: Vec<&String> = data.iter().map(|(q, _, _)| q).collect();
    let answer = json!({ "stored": stored });
    app.hub.send(&id, data.into_iter().filter_map(|(q, r, _)| readings::update(&board, &q, Some(r))).collect());
    Ok(Json(answer))
}

pub async fn unpublish(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<StatusCode> {
    let (who, share) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    app.hub.revoke(&id, "unpublished");
    let removed = app.db.delete(&id)?;
    for key in removed.thumbnails {
        app.blobs.delete(&key)?;
    }
    collect_garbage(&app, &share.owner_scope)?;
    audit(&app, &id, Some(&who), "unpublish", None);
    Ok(StatusCode::NO_CONTENT)
}

// ---- owner

/// The current version's document as published, for the owner to compare with the local board.
pub async fn share_board(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let (_, share) = owned(&app, &headers, &id).await?;
    let (_, _, doc) = current(&app, &share)?;
    Ok(Json(doc))
}

pub async fn share_detail(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let (_, share) = owned(&app, &headers, &id).await?;
    Ok(Json(detail(&app, &share)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccessRequest {
    access: Access,
}

pub async fn set_access(State(app): S, Path(id): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Json<Value>> {
    let (who, share) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    let req: AccessRequest = body(raw)?;
    app.db.set_access(&id, req.access, &now())?;
    audit(&app, &id, Some(&who), "access", Some(json!({ "from": share.access, "to": req.access })));
    app.hub.recheck(&id);
    Ok(Json(detail(&app, &share_or_404(&app, &id)?)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InviteRequest {
    #[serde(default)]
    emails: Vec<String>,
    #[serde(default)]
    teams: Vec<String>,
    role: String,
}

fn email(raw: &str) -> Option<String> {
    let e = raw.trim().to_lowercase();
    let (user, domain) = e.split_once('@')?;
    let ok = !user.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.') && e.len() <= 254 && !e.chars().any(|c| c.is_whitespace() || c == ',' || c == ';');
    ok.then_some(e)
}

/// Checked people and teams of one invitation request.
#[derive(Default)]
struct Principals {
    emails: Vec<String>,
    teams: Vec<(String, Option<String>)>,
}

impl Principals {
    fn batch<'a>(&'a self, at: &'a str, plan: Option<&OrgPlan>) -> InviteBatch<'a> {
        InviteBatch { emails: &self.emails, teams: &self.teams, role: ROLE, at, limit: plan.and_then(|p| p.invited_readers) }
    }

    fn is_empty(&self) -> bool {
        self.emails.is_empty() && self.teams.is_empty()
    }

    fn audit(&self) -> Value {
        json!({ "emails": self.emails, "teams": self.teams.iter().map(|(t, _)| t).collect::<Vec<_>>(), "role": ROLE })
    }
}

/// Validates emails and team ids for `share` and resolves team names from the directory.
async fn principals(app: &App, who: &Identity, share: &str, emails: &[String], teams: &[String]) -> ApiResult<Principals> {
    let count = emails.len() + teams.len();
    if count == 0 || count > MAX_EMAILS {
        return Err(ApiError::invalid(format!("Invita de 1 a {MAX_EMAILS} personas o equipos a la vez.")));
    }
    if !teams.is_empty() && app.config.teams_claim.is_empty() && !app.tenancy.members_only() {
        return Err(ApiError::invalid("Este servidor no tiene equipos configurados."));
    }
    let mut out = Principals::default();
    for raw in emails {
        let e = email(raw).ok_or_else(|| ApiError::invalid(format!("«{raw}» no es un correo válido.")).with("email", raw))?;
        if !out.emails.contains(&e) {
            out.emails.push(e);
        }
    }
    let mut ids: Vec<String> = Vec::new();
    for raw in teams {
        let id = crate::auth::team_id(raw).ok_or_else(|| ApiError::invalid("Identificador de equipo no válido.").with("team", raw))?;
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let known = app.tenancy.check_invitees(who, &out.emails, &ids).await?;
    for id in ids {
        let name = match known.get(&id) {
            Some(n) => Some(n.clone()),
            None => match app.directory.team(who, &id).await {
                Ok(Some(crate::directory::Entry::Team { name, .. })) => Some(name),
                _ => None,
            },
        };
        let name = name.filter(|n| *n != id);
        out.teams.push((id, name));
    }
    let people: BTreeSet<String> = app.db.invites(share)?.into_iter().map(|i| i.email).chain(out.emails.iter().cloned()).collect();
    let groups: BTreeSet<String> = app.db.team_invites(share)?.into_iter().map(|t| t.team).chain(out.teams.iter().map(|(t, _)| t.clone())).collect();
    if people.len() + groups.len() > MAX_INVITES {
        return Err(ApiError::new("too_many_invites", format!("Una pizarra admite a lo más {MAX_INVITES} personas y equipos invitados.")));
    }
    Ok(out)
}

pub async fn add_invites(State(app): S, Path(id): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Json<Value>> {
    let (who, share) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    let req: InviteRequest = body(raw)?;
    if req.role != ROLE {
        return Err(ApiError::invalid("El único rol es «lector»."));
    }
    let p = principals(&app, &who, &id, &req.emails, &req.teams).await?;
    let plan = limiting_plan(&app, &who).await?;
    let at = now();
    let invites = p.batch(&at, plan.as_ref());
    if !app.db.add_invites(&share, &invites)? {
        return Err(invited_readers_limit(plan.as_ref().unwrap(), invites.limit.unwrap()));
    }
    audit(&app, &id, Some(&who), "invite", Some(p.audit()));
    Ok(Json(detail(&app, &share_or_404(&app, &id)?)?))
}

pub async fn remove_team_invite(State(app): S, Path((id, raw_team)): Path<(String, String)>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let (who, _) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    let team = crate::auth::team_id(&raw_team).ok_or_else(ApiError::not_found)?;
    if !app.db.remove_team_invite(&id, &team)? {
        return Err(ApiError::not_found());
    }
    audit(&app, &id, Some(&who), "uninvite", Some(json!({ "team": team })));
    app.hub.recheck(&id);
    Ok(Json(detail(&app, &share_or_404(&app, &id)?)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DirectoryQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    limit: Option<usize>,
}

pub async fn directory(State(app): S, headers: HeaderMap, Query(q): Query<DirectoryQuery>) -> ApiResult<Json<Value>> {
    let who = signed_in(&app, &headers).await?;
    let limit = q.limit.unwrap_or(8).clamp(1, DIRECTORY_MAX);
    let query: String = q.q.trim().chars().take(100).collect();
    let items = app.directory.search(&who, &query, limit).await?;
    Ok(Json(json!({ "items": items })))
}

pub async fn remove_invite(State(app): S, Path((id, raw_email)): Path<(String, String)>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let (who, _) = owned(&app, &headers, &id).await?;
    writes(&app, &who)?;
    let e = email(&raw_email).ok_or_else(ApiError::not_found)?;
    if !app.db.remove_invite(&id, &e)? {
        return Err(ApiError::not_found());
    }
    audit(&app, &id, Some(&who), "uninvite", Some(json!({ "email": e })));
    app.hub.recheck(&id);
    Ok(Json(detail(&app, &share_or_404(&app, &id)?)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListQuery {
    scope: String,
    #[serde(default)]
    board_id: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

fn encode_cursor(s: &Share) -> String {
    URL_SAFE_NO_PAD.encode(json!([s.updated_at, s.id]).to_string())
}

fn decode_cursor(raw: &str) -> ApiResult<Cursor> {
    let bad = || ApiError::invalid("Cursor no válido.");
    let bytes = URL_SAFE_NO_PAD.decode(raw).map_err(|_| bad())?;
    let (updated_at, id): (String, String) = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    Ok(Cursor { updated_at, id })
}

pub async fn list_shares(State(app): S, headers: HeaderMap, Query(q): Query<ListQuery>) -> ApiResult<Json<Value>> {
    let who = signed_in(&app, &headers).await?;
    let limit = q.limit.unwrap_or(PAGE_DEFAULT).clamp(1, PAGE_MAX);
    let cursor = q.cursor.as_deref().map(decode_cursor).transpose()?;
    let scope = who.scope();
    let mut rows = match q.scope.as_str() {
        "mine" if q.board_id.is_some() => {
            let board = q.board_id.as_deref().unwrap_or_default();
            match app.db.share_of_board(&scope, board)? {
                Some(s) => vec![s],
                None if app.tenancy.members_only() => app.db.share_of_board_elsewhere(&who.sub, board, &scope)?.into_iter().collect(),
                None => Vec::new(),
            }
        }
        "mine" => app.db.mine(&scope, cursor.as_ref(), limit)?,
        "withMe" => app.db.with_me(&scope, who.email.as_deref(), who.tenant.as_deref(), &who.teams, app.tenancy.members_only(), cursor.as_ref(), limit)?,
        _ => return Err(ApiError::invalid("scope es «mine» o «withMe».")),
    };
    let next = (rows.len() > limit).then(|| {
        rows.truncate(limit);
        rows.last().map(encode_cursor)
    });
    let mut items = Vec::new();
    for s in &rows {
        let v = app.db.version(&s.id, s.version)?.ok_or_else(|| ApiError::internal("current version missing"))?;
        let role = if s.owner_scope == scope || (q.board_id.is_some() && s.owner_sub == who.sub) { Role::Propietario } else { Role::Lector };
        let mut item = json!({
            "id": s.id,
            "url": app.config.share_url(&s.id),
            "title": s.title,
            "owner": owner(s),
            "updatedAt": s.updated_at,
            "version": s.version,
            "thumbnailUrl": thumbnail_url(s, &v),
            "access": { "general": s.access, "invites": app.db.invite_count(&s.id)? },
            "role": role,
            "organization": s.owner_tenant,
        });
        if role == Role::Propietario {
            item["boardId"] = s.board_id.clone().into();
        }
        items.push(item);
    }
    Ok(Json(json!({ "items": items, "nextCursor": next.flatten() })))
}

pub async fn my_connections(State(app): S, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let who = signed_in(&app, &headers).await?;
    let scope = who.scope();
    let uses = app.db.connections_in_use(&scope)?;
    let mut items = Vec::new();
    for ds in app.store.list_datasources(&scope).map_err(|e| ApiError::internal(e.message))? {
        let shares = uses.iter().filter(|(c, _)| *c == ds.id).map(|(_, s)| s.clone()).collect();
        items.extend(connection_summary(&app, &scope, &ds.id, shares)?);
    }
    Ok(Json(json!({ "items": items })))
}

// ---- viewers

fn current(app: &App, share: &Share) -> ApiResult<(Version, document::Board, Value)> {
    let v = app.db.version(&share.id, share.version)?.ok_or_else(|| ApiError::internal("current version missing"))?;
    let doc: Value = serde_json::from_str(&v.document).map_err(ApiError::internal)?;
    let board = document::check(&doc).map_err(|e| ApiError::internal(e.message))?;
    Ok((v, board, doc))
}

const VIEWER_QUERY_FIELDS: [&str; 4] = ["kind", "title", "refresh", "paused"];

/// The document without what only the server needs to run it: statements, paths,
/// parameter values and connection ids. `connectionId` is empty and `parameters` an empty list.
/// A map keeps its detail lookup only when the share's poller runs both its rows and the lookup.
pub fn viewer_board(doc: &Value, board: &document::Board, split: &Split) -> Value {
    let mut out = doc.clone();
    if let Some(queries) = out.get_mut("queries").and_then(Value::as_object_mut) {
        for q in queries.values_mut() {
            let Some(fields) = q.as_object() else { continue };
            let mut kept: serde_json::Map<String, Value> = fields.iter().filter(|(k, _)| VIEWER_QUERY_FIELDS.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect();
            kept.insert("connectionId".into(), "".into());
            kept.insert("parameters".into(), json!([]));
            *q = Value::Object(kept);
        }
    }
    if let Some(nodes) = out.get_mut("nodes").and_then(Value::as_object_mut) {
        for (id, n) in nodes.iter_mut() {
            let runs = board.lookups.get(id).is_some_and(|l| split.polled(&l.source) && split.polled(&l.query));
            if !runs {
                if let Some(detail) = n.pointer_mut("/view/spec/detail").and_then(Value::as_object_mut) {
                    detail.remove("lookup");
                }
            }
        }
    }
    out
}

/// What a viewer receives on joining, after a new version and after runners changed: for queries the poller
/// runs, the stored rows while it has not read them yet and then its state; for the others, the rows the desktop sent.
fn states(app: &App, share: &Share, board: &document::Board, split: &Split, live: &[Update]) -> ApiResult<Vec<Update>> {
    let mut stored: std::collections::BTreeMap<String, Reading> = app.db.readings(&share.id)?.into_iter().filter_map(|(id, text)| serde_json::from_str(&text).ok().map(|r| (id, r))).collect();
    let mut out = Vec::new();
    for id in board.queries.keys() {
        if !split.polled(id) {
            out.extend(readings::update(board, id, stored.remove(id)));
            continue;
        }
        let state = live.iter().find(|u| u.key == *id);
        if state.is_none_or(|u| u.reading_at.is_none()) {
            if let Some(r) = stored.remove(id) {
                out.extend(readings::update(board, id, Some(r)));
            }
        }
        out.extend(state.cloned());
    }
    Ok(out)
}

pub async fn view(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let share = share_or_404(&app, &id)?;
    let (who, role) = viewer(&app, &headers, &share).await?;
    let (v, board, doc) = current(&app, &share)?;
    let split = app.runners.split(&share.owner_scope, &board, &v.connections);
    if let Some(w) = &who {
        seen(&app, w);
    }
    let mapbox = if board.has_map { app.config.mapbox_token().ok().flatten() } else { None };
    audit(&app, &id, who.as_ref(), "view", Some(json!({ "version": v.version, "role": role })));
    Ok(Json(json!({
        "id": share.id,
        "version": v.version,
        "title": share.title,
        "owner": owner(&share),
        "updatedAt": share.updated_at,
        "access": share.access,
        "role": role,
        "board": viewer_board(&doc, &board, &split),
        "mapboxToken": mapbox,
        "thumbnailUrl": thumbnail_url(&share, &v),
    })))
}

/// Whether the share's current board shows Mapbox tiles, so its viewer page allows Mapbox.
pub fn page_shows_mapbox(app: &App, id: &str) -> bool {
    app.config.mapbox_token().ok().flatten().is_some() && share_or_404(app, id).ok().and_then(|s| current(app, &s).ok()).is_some_and(|(_, board, _)| board.has_map)
}

fn image(bytes: Vec<u8>, ext: &str, cache: &'static str) -> Response {
    let mime = match ext {
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    };
    let mut res = bytes.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"));
    res
}

pub async fn view_asset(State(app): S, Path((id, name)): Path<(String, String)>, headers: HeaderMap) -> ApiResult<Response> {
    let share = share_or_404(&app, &id)?;
    viewer(&app, &headers, &share).await?;
    let v = app.db.version(&share.id, share.version)?.ok_or_else(ApiError::not_found)?;
    if !v.assets.contains(&name) {
        return Err(ApiError::not_found());
    }
    let bytes = app.blobs.get(&asset_key(&share.owner_scope, &name))?.ok_or_else(ApiError::not_found)?;
    let ext = name.rsplit('.').next().unwrap_or_default();
    Ok(image(bytes, ext, "private, max-age=3600"))
}

pub async fn view_thumbnail(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Response> {
    let share = share_or_404(&app, &id)?;
    viewer(&app, &headers, &share).await?;
    let v = app.db.version(&share.id, share.version)?.ok_or_else(ApiError::not_found)?;
    let key = v.thumbnail_key.ok_or_else(ApiError::not_found)?;
    let bytes = app.blobs.get(&key)?.ok_or_else(ApiError::not_found)?;
    let ext = key.rsplit('.').next().unwrap_or_default().to_string();
    Ok(image(bytes, &ext, "private, no-cache"))
}

pub async fn ticket(State(app): S, Path(id): Path<String>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let share = share_or_404(&app, &id)?;
    let (who, _) = viewer(&app, &headers, &share).await?;
    Ok(Json(json!({ "ticket": app.tickets.issue(&id, who), "expiresInSeconds": TICKET_TTL.as_secs() })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventsQuery {
    #[serde(default)]
    ticket: Option<String>,
}

type SseEvent = axum::response::sse::Event;

pub(crate) fn sse(name: &str, data: &impl Serialize) -> SseEvent {
    SseEvent::default().event(name).json_data(data).unwrap_or_else(|_| SseEvent::default().comment("unserializable"))
}

struct Feed {
    app: Arc<App>,
    share: String,
    who: Option<Identity>,
    viewer: crate::hub::Viewer,
    /// Keys of the queries a runner runs, as of the last full state sent.
    runner: BTreeSet<String>,
    pending: VecDeque<SseEvent>,
    deadline: Option<tokio::time::Instant>,
    recheck: Option<tokio::time::Interval>,
    /// The viewer's last membership answer from the platform.
    checked: std::time::Instant,
    shutdown: tokio::sync::watch::Receiver<bool>,
    done: bool,
}

enum Check {
    Allowed,
    Denied,
    Unverified,
}

async fn tick(every: &mut Option<tokio::time::Interval>) {
    match every {
        Some(i) => {
            i.tick().await;
        }
        None => std::future::pending().await,
    }
}

/// The fixed text viewers read for a failed run, on the server or on a runner.
fn viewer_message(f: &Failure, on_runner: bool) -> &'static str {
    let stage = serde_json::to_value(f.stage).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
    match (f.kind, stage.as_str()) {
        (_, "timeout") => "La consulta no terminó a tiempo.",
        (_, "dns" | "tcp" | "tls") if on_runner => "La isla no alcanza la base de datos.",
        (_, "dns" | "tcp" | "tls") => "El servidor no alcanza la base de datos.",
        ("credential", _) | (_, "auth" | "credential") => "La base de datos rechazó la credencial.",
        _ if on_runner => "La consulta falló en la isla.",
        _ => "La consulta falló en el servidor.",
    }
}

/// A failed run as viewers see it: when, the stage and a fixed text. The engine's message and detail
/// can name tables, hosts or parts of the statement, so they stay on the server.
pub fn viewer_update(u: &Update, on_runner: bool) -> Update {
    let mut u = u.clone();
    if let Some(f) = u.error.as_mut() {
        f.message = viewer_message(f, on_runner).into();
        f.detail = None;
        f.position = None;
        f.engine_code = None;
    }
    u
}

fn updates<'a>(list: Vec<Update>, runner: &'a BTreeSet<String>) -> impl Iterator<Item = SseEvent> + 'a {
    list.into_iter().map(|u| sse("update", &viewer_update(&u, runner.contains(&u.key))))
}

impl Feed {
    /// Queues the state of every query of the share's current version.
    fn resync(&mut self) {
        let Some(share) = self.app.db.share(&self.share).ok().flatten() else { return };
        let Ok((v, board, _)) = current(&self.app, &share) else { return };
        let split = self.app.runners.split(&share.owner_scope, &board, &v.connections);
        let all = states(&self.app, &share, &board, &split, &self.app.hub.resync(&self.share)).unwrap_or_default();
        self.runner = split.runner.into_keys().collect();
        self.pending.extend(updates(all, &self.runner));
    }

    fn finish(&mut self, name: &str, data: Value) {
        self.pending.push_back(sse(name, &data));
        self.done = true;
    }

    /// Places the viewer again (platform mode) and checks the share still lets them in. While the
    /// platform cannot be reached the stream keeps its last answer for the offline grace.
    async fn still_allowed(&mut self) -> Check {
        let Ok(Some(s)) = self.app.db.share(&self.share) else { return Check::Denied };
        if let (Some(w), true) = (self.who.clone(), self.app.tenancy.members_only()) {
            match self.app.tenancy.place(w, s.owner_tenant.as_deref()).await {
                Ok(fresh) => {
                    self.checked = self.app.tenancy.checked_at(&fresh).unwrap_or_else(std::time::Instant::now);
                    self.who = Some(fresh);
                }
                Err(e) if e.code == "directory_unavailable" => {
                    if self.app.tenancy.offline_grace().is_some_and(|g| self.checked.elapsed() >= g) {
                        return Check::Unverified;
                    }
                }
                Err(_) => return Check::Denied,
            }
        }
        if role(&self.app, &s, self.who.as_ref()).is_ok() {
            Check::Allowed
        } else {
            Check::Denied
        }
    }

    async fn recheck_now(&mut self) {
        match self.still_allowed().await {
            Check::Allowed => {}
            Check::Denied => self.finish("revoked", json!({ "reason": "access" })),
            Check::Unverified => self.finish("expired", json!({ "reason": "unverified" })),
        }
    }

    async fn next(&mut self) -> Option<SseEvent> {
        loop {
            if let Some(e) = self.pending.pop_front() {
                return Some(e);
            }
            if self.done {
                return None;
            }
            let deadline = self.deadline;
            let expiry = async move {
                match deadline {
                    Some(d) => tokio::time::sleep_until(d).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                _ = self.shutdown.changed() => self.finish("revoked", json!({ "reason": "shutdown" })),
                () = expiry => self.finish("expired", json!({})),
                () = tick(&mut self.recheck) => self.recheck_now().await,
                got = self.viewer.rx.recv() => match got {
                    Ok(Event::Update(u)) => return Some(sse("update", &viewer_update(&u, self.runner.contains(&u.key)))),
                    Ok(Event::Version(v)) => {
                        self.viewer.version = v;
                        self.pending.push_back(sse("version", &json!({ "version": v })));
                        self.resync();
                    }
                    Ok(Event::Recheck) => self.recheck_now().await,
                    Ok(Event::Revoked(reason)) => self.finish("revoked", json!({ "reason": reason })),
                    Ok(Event::Resync) | Err(RecvError::Lagged(_)) => self.resync(),
                    Err(RecvError::Closed) => self.done = true,
                },
            }
        }
    }
}

pub async fn events(State(app): S, Path(id): Path<String>, headers: HeaderMap, Query(q): Query<EventsQuery>) -> ApiResult<Response> {
    let share = share_or_404(&app, &id)?;
    let (who, role) = match &q.ticket {
        Some(t) => {
            let who = app.tickets.redeem(&id, t).ok_or_else(|| ApiError::new("ticket_invalid", "El ticket venció o ya se usó."))?;
            let role = role(&app, &share, who.as_ref())?;
            (who, role)
        }
        None => viewer(&app, &headers, &share).await?,
    };
    let (v, board, _) = current(&app, &share)?;
    let viewer = {
        let _planning = app.runners.planning();
        app.hub.join(&id, live_plan(&app, &share.owner_scope, &share.title, &v, &board))
    };
    let deadline = who.as_ref().map(|w| tokio::time::Instant::now() + Duration::from_secs(w.seconds_left()));
    let mut pending = VecDeque::new();
    pending.push_back(sse("ready", &json!({ "id": id, "version": viewer.version, "role": role, "queries": viewer.keys })));
    let split = app.runners.split(&share.owner_scope, &board, &v.connections);
    let all = states(&app, &share, &board, &split, &viewer.snapshot)?;
    let runner: BTreeSet<String> = split.runner.into_keys().collect();
    pending.extend(updates(all, &runner));
    let recheck = match (app.tenancy.recheck_every(), &who) {
        (Some(every), Some(_)) => {
            let mut i = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
            i.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            Some(i)
        }
        _ => None,
    };
    let checked = who.as_ref().and_then(|w| app.tenancy.checked_at(w)).unwrap_or_else(std::time::Instant::now);
    let heartbeat = app.config.heartbeat();
    let state = Feed { shutdown: app.shutdown.clone(), app, share: id, who, viewer, runner, pending, deadline, recheck, checked, done: false };
    let stream = futures_util::stream::unfold(state, |mut st| async move { st.next().await.map(|e| (Ok::<_, Infallible>(e), st)) });
    Ok(unbuffered(Sse::new(stream).keep_alive(KeepAlive::new().interval(heartbeat))))
}

pub const MAX_LOOKUP_KEY: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookupRequest {
    node: String,
    key: String,
}

/// Runs the lookup of a map node for one of its units: only the query and parameter the map names,
/// only for a key in the map's latest reading, at most `lookupsPerMinute` per viewer.
pub async fn lookup(State(app): S, Path(id): Path<String>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<Json<Value>> {
    let share = share_or_404(&app, &id)?;
    let (who, _) = viewer(&app, &headers, &share).await?;
    let req: LookupRequest = body(raw)?;
    if req.key.len() > MAX_LOOKUP_KEY || req.node.len() > document::MAX_ID {
        return Err(ApiError::invalid("La unidad no es válida."));
    }
    let viewer_key = format!("{id}:{}", who.as_ref().map_or_else(|| "publico".to_string(), Identity::scope));
    app.lookups.check_key(&viewer_key).map_err(|_| ApiError::new("rate_limited", "Demasiadas consultas de detalle; espera un momento."))?;
    let (v, board, _) = current(&app, &share)?;
    let split = app.runners.split(&share.owner_scope, &board, &v.connections);
    let plan = board.lookups.get(&req.node).filter(|l| split.polled(&l.source) && split.polled(&l.query)).ok_or_else(ApiError::not_found)?;
    let not_live = || ApiError::new("not_live", "El mapa todavía no tiene lecturas; vuelve a intentarlo en un momento.");
    let reading = app.hub.latest(&id, share.version, &plan.source).ok_or_else(not_live)?;
    if !has_key(&reading, &plan.key, &req.key) {
        return Err(ApiError::new("key_not_shown", "Esa unidad no está en la lectura actual del mapa."));
    }
    let stored = board.queries.get(&plan.query).ok_or_else(ApiError::not_found)?;
    let query = with_value(&stored.query, &plan.parameter, &req.key).map_err(|_| ApiError::new("key_not_shown", "Esa unidad no sirve como valor de la consulta de detalle."))?;
    let run = app.hub.lookup(&id, share.version, query, stored.timeout_seconds).ok_or_else(not_live)?;
    audit(&app, &id, who.as_ref(), "lookup", Some(json!({ "node": req.node, "query": plan.query })));
    match run.await {
        Ok(r) => Ok(Json(json!({ "columns": r.columns, "row": r.rows.into_iter().next(), "at": r.at }))),
        Err(e) => Err(ApiError::new("lookup_failed", viewer_message(&Failure::from_error(&e), split.runner.contains_key(&plan.query)))),
    }
}

/// An event stream that proxies pass through as it is written: no buffering, caching or compression.
pub(crate) fn unbuffered(sse: impl IntoResponse) -> Response {
    let mut res = sse.into_response();
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache, no-transform"));
    h.insert(header::HeaderName::from_static("x-accel-buffering"), HeaderValue::from_static("no"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use dashboard_core::{Error, ErrorKind, Stage};

    fn failure(kind: ErrorKind, stage: Option<Stage>) -> Failure {
        let mut e = Error::new(kind, "texto del motor");
        e.stage = stage;
        Failure::from_error(&e)
    }

    #[test]
    fn viewers_read_whether_the_server_or_a_runner_failed() {
        let query = failure(ErrorKind::Upstream, Some(Stage::Query));
        assert_eq!(viewer_message(&query, false), "La consulta falló en el servidor.");
        assert_eq!(viewer_message(&query, true), "La consulta falló en la isla.");
        let unreachable = failure(ErrorKind::Upstream, Some(Stage::Tcp));
        assert_eq!(viewer_message(&unreachable, false), "El servidor no alcanza la base de datos.");
        assert_eq!(viewer_message(&unreachable, true), "La isla no alcanza la base de datos.");
        for on_runner in [false, true] {
            assert_eq!(viewer_message(&failure(ErrorKind::Upstream, Some(Stage::Timeout)), on_runner), "La consulta no terminó a tiempo.");
            assert_eq!(viewer_message(&failure(ErrorKind::Credential, None), on_runner), "La base de datos rechazó la credencial.");
        }
    }
}
