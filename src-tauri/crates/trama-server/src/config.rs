use clap::Parser;
use ipnet::IpNet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Parser, Debug, Clone)]
#[command(name = "trama-server", about = "Servidor de pizarras compartidas de Trama")]
pub struct Config {
    /// Address to listen on.
    #[arg(long, env = "TRAMA_BIND", default_value = "127.0.0.1:8787")]
    pub bind: SocketAddr,

    /// Folder for the databases and files of the server.
    #[arg(long, env = "TRAMA_DATA_DIR")]
    pub data_dir: PathBuf,

    /// File holding the key that encrypts uploaded credentials (at least 32 characters).
    #[arg(long, env = "TRAMA_SECRET_KEY_FILE")]
    pub secret_key_file: Option<PathBuf>,

    /// The same key in the environment, when no file is given.
    #[arg(long, env = "TRAMA_SECRET_KEY", hide_env_values = true)]
    pub secret_key: Option<String>,

    /// Base of share links: `<base>/<shareId>`.
    #[arg(long, env = "TRAMA_PUBLIC_BASE_URL", default_value = "http://127.0.0.1:8787")]
    pub public_base_url: String,

    #[arg(long, env = "TRAMA_OIDC_ISSUER")]
    pub oidc_issuer: Option<String>,

    /// Accepted `aud` values, comma separated: the client ids whose ID tokens sign in (desktop app and web viewer).
    #[arg(long, env = "TRAMA_OIDC_AUDIENCE", value_delimiter = ',')]
    pub oidc_audience: Vec<String>,

    /// Accepted `azp` values, comma separated. Empty: `azp` is not checked.
    #[arg(long, env = "TRAMA_OIDC_AUTHORIZED_PARTIES", value_delimiter = ',')]
    pub oidc_authorized_parties: Vec<String>,

    /// JWKS URL; read from the issuer's discovery document when absent.
    #[arg(long, env = "TRAMA_OIDC_JWKS_URL")]
    pub oidc_jwks_url: Option<String>,

    #[arg(long, env = "TRAMA_OIDC_TENANT_CLAIM", default_value = "org_id")]
    pub tenant_claim: String,

    #[arg(long, env = "TRAMA_OIDC_EMAIL_CLAIM", default_value = "email")]
    pub email_claim: String,

    /// Claim that must be `true` for the email to match invitations; empty to trust the email claim as is.
    #[arg(long, env = "TRAMA_OIDC_EMAIL_VERIFIED_CLAIM", default_value = "email_verified")]
    pub email_verified_claim: String,

    #[arg(long, env = "TRAMA_OIDC_NAME_CLAIM", default_value = "name")]
    pub name_claim: String,

    /// Claim with the display name of the tenant; empty to leave it out.
    #[arg(long, env = "TRAMA_OIDC_TENANT_NAME_CLAIM", default_value = "org_name")]
    pub tenant_name_claim: String,

    /// Claim with the user's teams: a list of team ids, or one id. Empty turns team invitations off.
    #[arg(long, env = "TRAMA_OIDC_TEAMS_CLAIM", default_value = "teams")]
    pub teams_claim: String,

    /// Where organisations and teams come from: `claims` (the token) or `platform` (the ModularIoT platform API).
    #[arg(long, env = "TRAMA_IDENTITY", default_value = "claims")]
    pub identity: String,

    /// Where invite suggestions come from: `local` (people and teams this server has seen) or `platform`.
    /// Default `local` with `claims` identity and `platform` with `platform` identity.
    #[arg(long, env = "TRAMA_DIRECTORY")]
    pub directory: Option<String>,

    /// Base URL of the ModularIoT platform API, for `TRAMA_IDENTITY=platform`.
    #[arg(long, env = "TRAMA_PLATFORM_URL")]
    pub platform_url: Option<String>,

    /// Cluster-internal hosts (`name`, `name.namespace.svc`, `.svc.cluster.local` suffixes) that
    /// `TRAMA_PLATFORM_URL` may reach over plain http. Empty: https only.
    #[arg(long, env = "TRAMA_PLATFORM_ALLOW_HTTP_HOSTS", value_delimiter = ',')]
    pub platform_allow_http_hosts: Vec<String>,

    /// Seconds a membership, team or member list read from the platform is kept.
    #[arg(long, env = "TRAMA_PLATFORM_CACHE_SECONDS", default_value_t = 300)]
    pub platform_cache_seconds: u64,

    /// Memberships kept at most.
    #[arg(long, env = "TRAMA_PLATFORM_CACHE_ENTRIES", default_value_t = 10_000)]
    pub platform_cache_entries: usize,

    #[arg(long, env = "TRAMA_PLATFORM_TIMEOUT_SECONDS", default_value_t = 5)]
    pub platform_timeout_seconds: u64,

    /// Seconds an open event stream stays open while the platform cannot be reached, counted from the
    /// viewer's last successful membership check.
    #[arg(long, env = "TRAMA_PLATFORM_OFFLINE_GRACE_SECONDS", default_value_t = 900)]
    pub platform_offline_grace_seconds: u64,

    /// Page of the platform app where members are invited; the dialog links to it.
    #[arg(long, env = "TRAMA_PLATFORM_TEAM_URL")]
    pub platform_team_url: Option<String>,

    /// The platform API as browsers reach it, for the islands console (`/islands`).
    #[arg(long, env = "TRAMA_PUBLIC_PLATFORM_URL")]
    pub public_platform_url: Option<String>,

    /// Public Mapbox token (`pk.`) given to viewers of boards with a map. Without it maps are drawn without tiles.
    #[arg(long, env = "TRAMA_MAPBOX_PUBLIC_TOKEN", hide_env_values = true)]
    pub mapbox_public_token: Option<String>,

    /// Public client id the web viewer signs in with (Authorization Code with PKCE at the issuer).
    #[arg(long, env = "TRAMA_OIDC_VIEWER_CLIENT_ID")]
    pub viewer_client_id: Option<String>,

    #[arg(long, env = "TRAMA_OIDC_VIEWER_SCOPE", default_value = "openid profile email")]
    pub viewer_scope: String,

    /// Sign-in providers the web viewer offers, one button each: `Label:connection` pairs, comma separated.
    /// Without them the viewer sends the person to the issuer's own sign-in page.
    #[arg(long, env = "TRAMA_OIDC_VIEWER_CONNECTIONS", value_delimiter = ',')]
    pub viewer_connections: Vec<String>,

    /// The web viewer also offers sign-in with a code sent by e-mail (connection `email`, Authentication API).
    #[arg(long, env = "TRAMA_OIDC_VIEWER_PASSWORDLESS", default_value_t = false)]
    pub viewer_passwordless: bool,

    #[arg(long, env = "TRAMA_OIDC_LEEWAY_SECONDS", default_value_t = 60)]
    pub leeway_seconds: u64,

    /// Local development only: tokens from an issuer inside the server. Binds to loopback only.
    #[arg(long, env = "TRAMA_DEV_AUTH", default_value_t = false)]
    pub dev_auth: bool,

    /// Origins allowed by CORS, comma separated (viewer and desktop).
    #[arg(long, env = "TRAMA_CORS_ORIGINS", value_delimiter = ',')]
    pub cors_origins: Vec<String>,

    /// Networks (CIDR) that uploaded connections may reach although private or loopback.
    #[arg(long, env = "TRAMA_ALLOW_NETWORKS", value_delimiter = ',')]
    pub allow_networks: Vec<IpNet>,

    /// Folder of the web viewer bundle, served with `index.html` for `/<shareId>`.
    #[arg(long, env = "TRAMA_STATIC_DIR")]
    pub static_dir: Option<PathBuf>,

    /// Folder of the public site: its `index.html` answers `/` in place of the viewer's page. Needs `static_dir`.
    #[arg(long, env = "TRAMA_SITE_DIR")]
    pub site_dir: Option<PathBuf>,

    /// Content-Security-Policy of every web viewer page instead of the computed one.
    #[arg(long, env = "TRAMA_VIEWER_CSP")]
    pub viewer_csp: Option<String>,

    #[arg(long, env = "TRAMA_KEEP_VERSIONS", default_value_t = 5)]
    pub keep_versions: u32,

    /// Seconds a board's queries keep running after its last viewer leaves.
    #[arg(long, env = "TRAMA_VIEWER_GRACE_SECONDS", default_value_t = 30)]
    pub viewer_grace_seconds: u64,

    /// Query runs at once across all shares.
    #[arg(long, env = "TRAMA_MAX_RUNNING", default_value_t = 32)]
    pub max_running: usize,

    /// Replaced by `TRAMA_TRUSTED_PROXIES`; any value other than `false` stops the server at start.
    #[arg(long, env = "TRAMA_TRUST_PROXY", hide = true)]
    pub trust_proxy: Option<String>,

    /// Proxies (CIDR, comma separated) whose `X-Forwarded-For` is read. Empty: the header is ignored.
    #[arg(long, env = "TRAMA_TRUSTED_PROXIES", value_delimiter = ',')]
    pub trusted_proxies: Vec<IpNet>,

    /// Proxies in front of the server, counting the one that connects. Each one past the first skips
    /// one more right-most `X-Forwarded-For` entry, whatever its address.
    #[arg(long, env = "TRAMA_TRUSTED_PROXY_HOPS", default_value_t = 1)]
    pub trusted_proxy_hops: u8,

    /// Seconds between comment lines on an open event stream, below the proxies' idle timeout.
    #[arg(long, env = "TRAMA_SSE_HEARTBEAT_SECONDS", default_value_t = 20)]
    pub sse_heartbeat_seconds: u64,

    /// Requests per second per client address, and the burst above it.
    #[arg(long, env = "TRAMA_RATE_PER_IP", default_value_t = 20)]
    pub rate_per_ip: u64,

    /// Writes per minute per user (publish, assets, access, invites, unpublish).
    #[arg(long, env = "TRAMA_WRITES_PER_MINUTE", default_value_t = 60)]
    pub writes_per_minute: u32,

    /// Map detail lookups per minute per viewer of a share (anonymous viewers of a link share count as one).
    #[arg(long, env = "TRAMA_LOOKUPS_PER_MINUTE", default_value_t = 30)]
    pub lookups_per_minute: u32,

    /// `text` or `json`.
    #[arg(long, env = "TRAMA_LOG_FORMAT", default_value = "text")]
    pub log_format: String,

    /// Serve desktop installers and updates at `/downloads/`.
    #[arg(long, env = "TRAMA_DOWNLOADS_ENABLED", default_value_t = false)]
    pub downloads_enabled: bool,

    /// Folder of the downloads. Default `<TRAMA_DATA_DIR>/downloads`.
    #[arg(long, env = "TRAMA_DOWNLOADS_DIR")]
    pub downloads_dir: Option<PathBuf>,

    /// File holding the bearer token CI publishes releases with (at least 32 characters). Without it uploads are off.
    #[arg(long, env = "TRAMA_RELEASE_TOKEN_FILE")]
    pub release_token_file: Option<PathBuf>,

    #[arg(long, env = "TRAMA_DOWNLOADS_MAX_FILE_MB", default_value_t = 200)]
    pub downloads_max_file_mb: u64,

    #[arg(long, env = "TRAMA_DOWNLOADS_MAX_VERSION_MB", default_value_t = 600)]
    pub downloads_max_version_mb: u64,

    /// Published versions kept; older ones are deleted at the next publish. The current one is always kept.
    #[arg(long, env = "TRAMA_DOWNLOADS_KEEP_VERSIONS", default_value_t = 5)]
    pub downloads_keep_versions: usize,

    /// Download requests per minute per client address, and the burst.
    #[arg(long, env = "TRAMA_DOWNLOADS_PER_MINUTE", default_value_t = 60)]
    pub downloads_per_minute: u32,

    /// Release API requests per minute per client address, and the burst.
    #[arg(long, env = "TRAMA_RELEASE_REQUESTS_PER_MINUTE", default_value_t = 20)]
    pub release_requests_per_minute: u32,

    /// Resend API key for beta request mail. Mail is off unless this and `TRAMA_MAIL_FROM` are set.
    #[arg(long, env = "TRAMA_RESEND_API_KEY", hide_env_values = true)]
    pub resend_api_key: Option<Secret>,

    /// Sender of beta request mail, such as `Trama <no-reply@example.com>`.
    #[arg(long, env = "TRAMA_MAIL_FROM")]
    pub mail_from: Option<String>,

    /// Team addresses told about each beta request, comma separated.
    #[arg(long, env = "TRAMA_BETA_NOTIFY_TO", value_delimiter = ',')]
    pub beta_notify_to: Vec<String>,

    #[arg(long, env = "TRAMA_RESEND_URL", default_value = "https://api.resend.com")]
    pub resend_url: String,

    /// Resend segment that confirmed newsletter subscribers join. Subscriptions are off without it or without mail.
    #[arg(long, env = "TRAMA_NEWSLETTER_SEGMENT_ID")]
    pub newsletter_segment_id: Option<String>,

    /// Folder of the blog: `current.txt` names the active folder in `releases/`. Without it `/blog/` answers 404.
    #[arg(long, env = "TRAMA_BLOG_DIR")]
    pub blog_dir: Option<PathBuf>,

    /// Seconds the active blog release read from `current.txt` is kept.
    #[arg(long, env = "TRAMA_BLOG_REFRESH_SECONDS", default_value_t = 5)]
    pub blog_refresh_seconds: u64,
}

/// A value kept out of `Debug` output.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl From<String> for Secret {
    fn from(s: String) -> Self {
        Self(s)
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

const MAPBOX_CONNECT: [&str; 3] = ["https://api.mapbox.com", "https://*.tiles.mapbox.com", "https://events.mapbox.com"];

fn listed(items: &[String]) -> Vec<String> {
    items.iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let host = rest.split('/').next().filter(|h| !h.is_empty())?;
    Some(format!("{scheme}://{host}"))
}

impl Config {
    pub fn heartbeat(&self) -> Duration {
        Duration::from_secs(self.sse_heartbeat_seconds.max(1))
    }

    pub fn audiences(&self) -> Vec<String> {
        listed(&self.oidc_audience)
    }

    pub fn authorized_parties(&self) -> Vec<String> {
        listed(&self.oidc_authorized_parties)
    }

    /// Settings that were renamed and would otherwise be ignored silently.
    pub fn retired(&self) -> Result<(), String> {
        match self.trust_proxy.as_deref().map(str::trim) {
            None | Some("" | "false") => Ok(()),
            Some(_) => Err("TRAMA_TRUST_PROXY was replaced: set TRAMA_TRUSTED_PROXIES to the proxies' CIDR ranges (and TRAMA_TRUSTED_PROXY_HOPS when more than one proxy is in front)".into()),
        }
    }

    pub fn grace(&self) -> Duration {
        Duration::from_secs(self.viewer_grace_seconds)
    }

    pub fn secret(&self) -> Result<String, String> {
        let key = match (&self.secret_key_file, &self.secret_key) {
            (Some(path), _) => std::fs::read_to_string(path).map_err(|e| format!("TRAMA_SECRET_KEY_FILE: {e}"))?.trim().to_string(),
            (None, Some(k)) => k.clone(),
            (None, None) => return Err("Set TRAMA_SECRET_KEY_FILE or TRAMA_SECRET_KEY".into()),
        };
        if key.chars().count() < dashboard_core::MIN_KEY_LENGTH {
            return Err(format!("The secret key must have at least {} characters", dashboard_core::MIN_KEY_LENGTH));
        }
        Ok(key)
    }

    /// A configuration for tests and embedding, with every default.
    pub fn defaults(data_dir: PathBuf) -> Self {
        Self::parse_from(["trama-server", "--data-dir", data_dir.to_str().unwrap_or(".")])
    }

    /// `TRAMA_PUBLIC_PLATFORM_URL` without a trailing slash; None when unset or blank.
    pub fn public_platform(&self) -> Option<&str> {
        self.public_platform_url.as_deref().map(|u| u.trim().trim_end_matches('/')).filter(|u| !u.is_empty())
    }

    /// The viewer page's Content-Security-Policy: the issuer for sign-in and the platform for the islands console when configured, Mapbox only for boards that show its tiles.
    pub fn viewer_policy(&self, mapbox: bool) -> String {
        if let Some(csp) = &self.viewer_csp {
            return csp.clone();
        }
        let mut connect = vec!["'self'".to_string()];
        if self.viewer_client_id.is_some() {
            if let Some(origin) = self.oidc_issuer.as_deref().and_then(origin_of) {
                connect.push(origin);
            }
        }
        if let Some(origin) = self.public_platform().and_then(origin_of) {
            connect.push(origin);
        }
        let mut img = vec!["'self'", "blob:", "data:"];
        let mut worker = "'none'";
        if mapbox {
            connect.extend(MAPBOX_CONNECT.iter().map(ToString::to_string));
            img.push("https://api.mapbox.com");
            worker = "blob:";
        }
        format!(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src {}; connect-src {}; font-src 'self'; worker-src {worker}; child-src {worker}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            img.join(" "),
            connect.join(" ")
        )
    }

    /// The site's account page: sign-in at the issuer (token calls and the silent renewal frame) and the platform API.
    pub fn account_policy(&self) -> String {
        let issuer = self.oidc_issuer.as_deref().and_then(origin_of);
        let connect = issuer.as_deref().map(|o| format!(" {o}")).unwrap_or_default();
        let frame = issuer.as_deref().unwrap_or("'none'");
        format!(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://*.modulariot.com{connect}; frame-src {frame}; font-src 'self'; worker-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        )
    }

    /// The configured Mapbox token, refused when it is a secret one.
    pub fn mapbox_token(&self) -> Result<Option<&str>, String> {
        match self.mapbox_public_token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
            Some(t) if t.starts_with("sk.") => Err("TRAMA_MAPBOX_PUBLIC_TOKEN must be a public token (pk.); secret tokens (sk.) are refused".into()),
            other => Ok(other),
        }
    }

    pub fn beta_notify_to(&self) -> Vec<String> {
        listed(&self.beta_notify_to)
    }

    pub fn share_url(&self, id: &str) -> String {
        format!("{}/{id}", self.public_base_url.trim_end_matches('/'))
    }
}

#[cfg(test)]
mod tests {
    use super::Config;

    #[test]
    fn the_account_page_allows_the_issuer_and_the_platform() {
        let mut config = Config::defaults(std::env::temp_dir());
        config.oidc_issuer = Some("https://auth.example.com/".into());
        let policy = config.account_policy();
        assert!(policy.contains("connect-src 'self' https://*.modulariot.com https://auth.example.com;"), "{policy}");
        assert!(policy.contains("frame-src https://auth.example.com;"), "{policy}");
        config.oidc_issuer = None;
        assert!(config.account_policy().contains("frame-src 'none';"));
    }

    #[test]
    fn the_viewer_may_call_the_public_platform() {
        let mut config = Config::defaults(std::env::temp_dir());
        assert!(config.viewer_policy(false).contains("connect-src 'self';"), "{}", config.viewer_policy(false));
        config.public_platform_url = Some(" https://api.example.com/ ".into());
        assert_eq!(config.public_platform(), Some("https://api.example.com"));
        assert!(config.viewer_policy(false).contains("connect-src 'self' https://api.example.com;"), "{}", config.viewer_policy(false));
        config.public_platform_url = Some("  ".into());
        assert_eq!(config.public_platform(), None);
    }
}
