//! Server for shared Trama boards: owners publish a board with its
//! connections, viewers open it read-only and receive its query updates.
//! See SHARING.md.

pub mod api;
pub mod auth;
pub mod beta;
pub mod blobs;
pub mod blog;
pub mod client_ip;
pub mod config;
pub mod contract;
pub mod db;
pub mod desktop;
pub mod directory;
pub mod downloads;
pub mod error;
pub mod hub;
pub mod ids;
pub mod mail;
pub mod newsletter;
pub mod platform;
pub mod publish;
pub mod readings;
pub mod runners;
pub mod telemetry;
pub mod tenancy;
pub mod viewer;
pub mod web_stats;

use crate::auth::{DevIssuer, Tickets, Verifier};
use crate::blobs::{Blobs, DiskBlobs};
use crate::config::Config;
use crate::db::Db;
use crate::directory::{Directory, LocalDirectory, PlatformDirectory};
use crate::downloads::Downloads;
use crate::hub::Hub;
use crate::mail::Mailer;
use crate::platform::Platform;
use crate::tenancy::{ClaimsTenancy, PlatformTenancy, Tenancy};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderName, HeaderValue, Method, Request};
use axum::routing::{any, delete, get, patch, post, put};
use axum::Router;
use dashboard_core::net::AddressPolicy;
use dashboard_core::Store;
use governor::{DefaultKeyedRateLimiter, Quota, RateLimiter};
use std::net::{IpAddr, SocketAddr};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tower_governor::governor::GovernorConfigBuilder;
use tower_governor::{GovernorError, GovernorLayer};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

pub struct App {
    pub config: Config,
    pub db: Arc<Db>,
    pub directory: Box<dyn Directory>,
    pub tenancy: Box<dyn Tenancy>,
    pub platform: Option<Arc<Platform>>,
    pub store: Arc<Store>,
    pub blobs: Box<dyn Blobs>,
    pub verifier: Verifier,
    pub dev: Option<DevIssuer>,
    pub hub: Arc<Hub>,
    pub runners: Arc<runners::Runners>,
    pub tickets: Tickets,
    pub policy: AddressPolicy,
    pub writes: DefaultKeyedRateLimiter<String>,
    pub downloads: Option<Arc<Downloads>>,
    pub lookups: DefaultKeyedRateLimiter<String>,
    /// Data requests per share.
    pub pushes: DefaultKeyedRateLimiter<String>,
    pub beta: DefaultKeyedRateLimiter<String>,
    pub telemetry: DefaultKeyedRateLimiter<String>,
    pub newsletter: DefaultKeyedRateLimiter<String>,
    pub mailer: Option<Mailer>,
    pub blog: Option<Arc<blog::Blog>>,
    pub shutdown: watch::Receiver<bool>,
}

const PUSH_PERIOD: Duration = Duration::from_secs(5);

fn policy(config: &Config) -> AddressPolicy {
    let allowed = config.allow_networks.clone();
    Arc::new(move |ip: IpAddr| dashboard_core::net::is_public(ip) || allowed.iter().any(|n| n.contains(&ip)))
}

fn private_dir(dir: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A mounted volume's root belongs to another user, so its mode cannot be changed.
        match std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)) {
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => tracing::warn!(dir = %dir.display(), "kept the directory's mode: {e}"),
            other => other.map_err(|e| format!("{}: {e}", dir.display()))?,
        }
    }
    Ok(())
}

impl App {
    /// Opens the stores in `config.data_dir`. `verifier` replaces the one the configuration names.
    pub fn open(config: Config, verifier: Option<Verifier>, shutdown: watch::Receiver<bool>) -> Result<Arc<Self>, String> {
        if config.dev_auth && !config.bind.ip().is_loopback() {
            return Err("--dev-auth listens on loopback addresses only".into());
        }
        config.mapbox_token()?;
        config.retired()?;
        private_dir(&config.data_dir)?;
        let policy = policy(&config);
        let mut store = Store::open(&config.data_dir.join("connections.db"), &config.secret()?).map_err(|e| e.message)?;
        store.restrict(policy.clone()).map_err(|e| e.message)?;
        store.set_max_running(config.max_running);
        let store = Arc::new(store);
        let db = Arc::new(Db::open(&config.data_dir.join("sharing.db")).map_err(|e| e.to_string())?);
        let platform = match config.identity.as_str() {
            "claims" => None,
            "platform" => {
                let url = config.platform_url.as_deref().filter(|u| !u.trim().is_empty()).ok_or("TRAMA_IDENTITY=platform needs TRAMA_PLATFORM_URL")?;
                let ttl = Duration::from_secs(config.platform_cache_seconds.max(1));
                Some(Arc::new(Platform::new(url.trim(), &config.platform_allow_http_hosts, ttl, config.platform_cache_entries, Duration::from_secs(config.platform_timeout_seconds.max(1)))?))
            }
            other => return Err(format!("TRAMA_IDENTITY is claims or platform, not {other}")),
        };
        let tenancy: Box<dyn Tenancy> = match &platform {
            Some(p) => Box::new(PlatformTenancy {
                platform: p.clone(),
                team_url: config.platform_team_url.clone().filter(|u| !u.trim().is_empty()),
                offline_grace: Duration::from_secs(config.platform_offline_grace_seconds),
            }),
            None => Box::new(ClaimsTenancy),
        };
        let directory: Box<dyn Directory> = match (config.directory.as_deref(), &platform) {
            (Some("platform") | None, Some(p)) => Box::new(PlatformDirectory::new(p.clone(), db.clone())),
            (Some("platform"), None) => return Err("TRAMA_DIRECTORY=platform needs TRAMA_IDENTITY=platform".into()),
            (Some("local") | None, _) => {
                let teams = if config.dev_auth { directory::DEV_TEAMS.iter().map(|(id, name)| ((*id).to_string(), (*name).to_string())).collect() } else { Vec::new() };
                Box::new(LocalDirectory::new(db.clone(), teams))
            }
            (Some(other), _) => return Err(format!("TRAMA_DIRECTORY is local or platform, not {other}")),
        };
        let downloads = Downloads::open(&config)?;
        let blobs = DiskBlobs::new(config.data_dir.join("files")).map_err(|e| e.to_string())?;
        let (verifier, dev) = match verifier {
            Some(v) => (v, None),
            None if config.dev_auth => {
                let issuer = DevIssuer::generate(auth::DEV_ISSUER, auth::DEV_AUDIENCE);
                (Verifier::dev(&config, &issuer), Some(issuer))
            }
            None => (Verifier::oidc(&config)?, None),
        };
        let per_minute = NonZeroU32::new(config.writes_per_minute.max(1)).unwrap_or(NonZeroU32::MIN);
        let runners = Arc::new(runners::Runners::default());
        let hub = Hub::new(store.clone(), db.clone(), runners.clone(), config.grace(), tokio::runtime::Handle::current());
        let lookups = NonZeroU32::new(config.lookups_per_minute.max(1)).unwrap_or(NonZeroU32::MIN);
        let mailer = Mailer::from_config(&config)?;
        Ok(Arc::new(Self {
            beta: RateLimiter::keyed(Quota::per_hour(NonZeroU32::new(beta::PER_HOUR).unwrap_or(NonZeroU32::MIN))),
            telemetry: RateLimiter::keyed(Quota::per_hour(NonZeroU32::new(telemetry::PER_HOUR).unwrap_or(NonZeroU32::MIN))),
            newsletter: RateLimiter::keyed(Quota::per_hour(NonZeroU32::new(newsletter::PER_HOUR).unwrap_or(NonZeroU32::MIN))),
            mailer,
            blog: config.blog_dir.clone().map(|dir| blog::Blog::new(dir, Duration::from_secs(config.blog_refresh_seconds))),
            writes: RateLimiter::keyed(Quota::per_minute(per_minute)),
            lookups: RateLimiter::keyed(Quota::per_minute(lookups)),
            pushes: RateLimiter::keyed(Quota::with_period(PUSH_PERIOD).expect("non-zero period").allow_burst(NonZeroU32::new(2).unwrap_or(NonZeroU32::MIN))),
            hub,
            runners,
            downloads,
            store,
            db,
            directory,
            tenancy,
            platform,
            blobs: Box::new(blobs),
            verifier,
            dev,
            tickets: Tickets::default(),
            policy,
            shutdown,
            config,
        }))
    }
}

fn rate_limited(_: GovernorError) -> axum::response::Response {
    axum::response::IntoResponse::into_response(error::ApiError::new("rate_limited", "Demasiadas solicitudes; espera un momento."))
}

type PerIp = GovernorLayer<client_ip::Proxies, governor::middleware::NoOpMiddleware<governor::clock::QuantaInstant>, axum::body::Body>;

/// A limit per client address: one request every `period_ms`, bursts of `burst`.
fn per_ip_layer(period_ms: u64, burst: u32, config: &Config) -> PerIp {
    let per_ip = GovernorConfigBuilder::default()
        .per_millisecond(period_ms.max(1))
        .burst_size(burst.max(1))
        .key_extractor(client_ip::Proxies::new(config.trusted_proxies.clone(), config.trusted_proxy_hops))
        .finish()
        .expect("non-zero rate");
    let per_ip = Arc::new(per_ip);
    let limiter = per_ip.limiter().clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            limiter.retain_recent();
        }
    });
    GovernorLayer::new(per_ip).error_handler(rate_limited)
}

/// `/downloads` is always routed, so neither the viewer's fallback nor `/{id}` answers it.
fn downloads_router(app: &Arc<App>) -> Router<Arc<App>> {
    let config = &app.config;
    let per_minute = |n: u32| (60_000 / u64::from(n.max(1))).max(1);
    let public = Router::new()
        .route("/downloads", get(downloads::reserved))
        .route("/downloads/", get(downloads::reserved))
        .route("/downloads/{*path}", get(downloads::download))
        .layer(SetResponseHeaderLayer::if_not_present(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox")))
        .layer(per_ip_layer(per_minute(config.downloads_per_minute), config.downloads_per_minute, config));
    if !app.downloads.as_ref().is_some_and(|d| d.uploads_enabled()) {
        return public;
    }
    let release = Router::new()
        .route("/api/admin/downloads", get(downloads::list))
        .route("/api/admin/downloads/{version}/publish", post(downloads::publish))
        .route("/api/admin/downloads/{version}/promote", post(downloads::promote))
        .route("/api/admin/downloads/{version}/{file}", put(downloads::upload))
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-store")))
        .layer(per_ip_layer(per_minute(config.release_requests_per_minute), config.release_requests_per_minute, config));
    public.merge(release)
}

pub fn router(app: Arc<App>) -> Router {
    let config = &app.config;
    let publish_limit = DefaultBodyLimit::max(contract::MAX_PUBLISH_BYTES);
    let asset_limit = DefaultBodyLimit::max(trama_board::assets::MAX_BYTES + 1024);
    let data_limit = DefaultBodyLimit::max(readings::MAX_DATA_BYTES + contract::MAX_REQUEST_BYTES);
    let mut api = Router::new()
        .route("/healthz", get(api::health))
        .route("/api/info", get(api::info))
        .route(desktop::PATH, get(desktop::callback))
        .route("/api/me", get(api::me))
        .route("/api/organizations", get(api::organizations))
        .route("/api/assets/{name}", put(api::put_asset).layer(asset_limit))
        .route("/api/shares", post(api::create_share).layer(publish_limit).get(api::list_shares))
        .route("/api/shares/{id}", get(api::share_detail).delete(api::unpublish))
        .route("/api/shares/{id}/board", get(api::share_board))
        .route("/api/shares/{id}/versions", post(api::publish_version).layer(publish_limit))
        .route("/api/shares/{id}/data", put(api::put_data).layer(data_limit))
        .route("/api/shares/{id}/access", patch(api::set_access))
        .route("/api/shares/{id}/invites", post(api::add_invites))
        .route("/api/shares/{id}/invites/{email}", delete(api::remove_invite))
        .route("/api/shares/{id}/teams/{team}", delete(api::remove_team_invite))
        .route("/api/directory", get(api::directory))
        .route("/api/runners", post(runners::create).get(runners::list))
        .route("/api/runners/{id}", delete(runners::delete))
        .route(trama_board::live::runner::STREAM_PATH, post(runners::stream))
        .route(&format!("{}/{{job}}", trama_board::live::runner::JOBS_PATH), post(runners::result).layer(data_limit))
        .route("/api/connections", get(api::my_connections))
        .route("/api/view/{id}", get(api::view))
        .route("/api/view/{id}/thumbnail", get(api::view_thumbnail))
        .route("/api/view/{id}/assets/{name}", get(api::view_asset))
        .route("/api/view/{id}/ticket", post(api::ticket))
        .route("/api/view/{id}/events", get(api::events))
        .route("/api/view/{id}/lookup", post(api::lookup))
        .route("/api/telemetry", post(telemetry::receive).layer(DefaultBodyLimit::max(telemetry::MAX_BODY_BYTES)));
    if app.dev.is_some() {
        api = api.route("/dev/token", post(api::dev_token));
    }
    if config.site_dir.is_some() {
        api = api.route("/api/beta-requests", post(beta::request));
    }
    if config.site_dir.is_some() || config.blog_dir.is_some() {
        api = api.route("/api/newsletter/subscribe", post(newsletter::subscribe)).route("/newsletter/confirm", get(newsletter::confirm_page).post(newsletter::confirm));
    }
    let api = api
        .route("/api/{*rest}", any(|| async { error::ApiError::not_found() }))
        .layer(DefaultBodyLimit::max(contract::MAX_REQUEST_BYTES))
        .layer(SetResponseHeaderLayer::if_not_present(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox")))
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-store")));
    let api = match &config.static_dir {
        Some(_) => {
            let pages = viewer::ROUTES
                .iter()
                .fold(api.route("/", get(viewer::home)), |r, path| r.route(path, get(viewer::app_page)))
                .route("/{id}", get(viewer::share_page));
            let pages = match config.site_dir {
                Some(_) => viewer::MOVED_PAGES.iter().fold(pages.route("/robots.txt", get(viewer::robots)), |r, &(from, to)| r.route(from, get(move |req: axum::extract::Request| async move { viewer::moved(&req, to) }))),
                None => pages,
            };
            pages.fallback(viewer::file)
        }
        None => api.fallback(|| async { error::ApiError::not_found() }),
    };
    let api = if config.blog_dir.is_some() {
        api.route("/blog", get(blog::root))
            .route("/blog/", get(blog::serve))
            .route("/blog/{*path}", get(blog::serve))
            .route("/newsletter", get(blog::newsletter))
            .route("/newsletter/", get(blog::newsletter))
    } else {
        api
    };

    let mut cors = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE, HeaderName::from_static(tenancy::ORGANIZATION_HEADER)])
        .max_age(Duration::from_secs(600));
    let mut origins: Vec<HeaderValue> = config.cors_origins.iter().filter(|o| !o.is_empty()).filter_map(|o| HeaderValue::from_str(o.trim()).ok()).collect();
    if origins.is_empty() && config.dev_auth {
        origins = ["http://localhost:1420", "tauri://localhost"].into_iter().map(HeaderValue::from_static).collect();
    }
    if !origins.is_empty() {
        cors = cors.allow_origin(AllowOrigin::list(origins));
    }

    let per_ip = per_ip_layer((1000 / config.rate_per_ip.max(1)).max(1), u32::try_from(config.rate_per_ip.saturating_mul(3)).unwrap_or(u32::MAX), config);
    let mut router = api
        .layer(per_ip)
        .merge(downloads_router(&app))
        .layer(cors)
        .layer(SetResponseHeaderLayer::if_not_present(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(SetResponseHeaderLayer::if_not_present(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer")))
        .layer(SetResponseHeaderLayer::if_not_present(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY")))
        .layer(SetResponseHeaderLayer::if_not_present(HeaderName::from_static("cross-origin-opener-policy"), HeaderValue::from_static("same-origin")));
    if config.public_base_url.starts_with("https://") {
        router = router.layer(SetResponseHeaderLayer::if_not_present(header::STRICT_TRANSPORT_SECURITY, HeaderValue::from_static("max-age=31536000")));
    }
    router
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|req: &Request<_>| tracing::info_span!("request", method = %req.method(), path = %req.uri().path()))
                .on_response(|res: &axum::response::Response, latency: Duration, _: &tracing::Span| {
                    let (status, latency_ms) = (res.status().as_u16(), latency.as_millis());
                    if res.extensions().get::<viewer::UnknownPath>().is_some() {
                        tracing::debug!(status, latency_ms, "finished processing request");
                    } else {
                        tracing::info!(status, latency_ms, "finished processing request");
                    }
                }),
        )
        .with_state(app)
}

/// A server running in this process.
pub struct Running {
    pub addr: SocketAddr,
    pub app: Arc<App>,
    stop: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl Running {
    /// Ends event streams, stops queries, waits for requests in progress and closes the pools.
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        let _ = self.task.await;
    }

    /// Waits until a shutdown signal ends the server.
    pub async fn wait(self) {
        let _ = self.task.await;
    }
}

/// Binds `config.bind` (port 0 picks one) and serves until `stop` or a shutdown signal.
pub async fn start(config: Config, verifier: Option<Verifier>) -> Result<Running, String> {
    let (stop, shutdown) = watch::channel(false);
    let listener = tokio::net::TcpListener::bind(config.bind).await.map_err(|e| format!("{}: {e}", config.bind))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let app = App::open(config, verifier, shutdown.clone())?;
    if app.dev.is_some() {
        tracing::warn!("--dev-auth: tokens come from POST /dev/token on this server; never use this mode outside one computer");
    }
    mail::spawn_retries(app.clone(), shutdown.clone());
    if let Some(blog) = &app.blog {
        blog.refresh_in_background();
    }
    let service = router(app.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let (hub, store, mut quit) = (app.hub.clone(), app.store.clone(), shutdown.clone());
    let signal = stop.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = signal.send(true);
        }
    });
    #[cfg(unix)]
    {
        let signal = stop.clone();
        tokio::spawn(async move {
            if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                term.recv().await;
                let _ = signal.send(true);
            }
        });
    }
    let task = tokio::spawn(async move {
        let graceful = async move {
            let _ = quit.wait_for(|stop| *stop).await;
            hub.stop_all();
        };
        if let Err(e) = axum::serve(listener, service).with_graceful_shutdown(graceful).await {
            tracing::error!(error = %e, "server stopped");
        }
        store.close_pools().await;
    });
    Ok(Running { addr, app, stop, task })
}
