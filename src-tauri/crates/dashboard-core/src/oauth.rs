//! OAuth 2.0 client credentials (RFC 6749 §4.4) with the `oauth2` crate.
//! Tokens, these and BigQuery's, are cached in memory only, keyed by credential and its version.

use crate::error::{Error, ErrorKind, Result, Stage};
use oauth2::basic::BasicClient;
use oauth2::{AuthType, ClientId, ClientSecret, RequestTokenError, Scope, TokenResponse, TokenUrl};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const DEFAULT_LIFETIME: Duration = Duration::from_secs(300);
const MARGIN: Duration = Duration::from_secs(30);

struct Cached {
    token: String,
    version: String,
    expires: Instant,
}

#[derive(Default)]
pub struct TokenCache(Mutex<HashMap<String, Cached>>);

pub struct Request<'a> {
    pub token_url: &'a str,
    pub client_id: &'a str,
    pub client_secret: &'a str,
    pub scope: Option<&'a str>,
    pub body_auth: bool,
}

impl TokenCache {
    pub fn forget(&self, key: &str) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).remove(key);
    }

    /// A cached token for `key` at `version`, or a new one from the token URL.
    pub async fn token(&self, http: &reqwest::Client, key: &str, version: &str, req: &Request<'_>, timeout: Duration) -> Result<String> {
        self.cached(key, version, fetch(http, req, timeout)).await
    }

    /// A cached token for `key` at `version`, or the one `fetch` gets: the token and its lifetime.
    pub async fn cached(&self, key: &str, version: &str, fetch: impl std::future::Future<Output = Result<(String, Option<Duration>)>>) -> Result<String> {
        {
            let cache = self.0.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(c) = cache.get(key) {
                if c.version == version && c.expires > Instant::now() + MARGIN {
                    return Ok(c.token.clone());
                }
            }
        }
        let (token, lifetime) = fetch.await?;
        let expires = Instant::now() + lifetime.unwrap_or(DEFAULT_LIFETIME);
        self.0.lock().unwrap_or_else(|p| p.into_inner()).insert(key.into(), Cached { token: token.clone(), version: version.into(), expires });
        Ok(token)
    }
}

pub async fn fetch(http: &reqwest::Client, req: &Request<'_>, timeout: Duration) -> Result<(String, Option<Duration>)> {
    let token_url = TokenUrl::new(req.token_url.to_string()).map_err(|_| Error::invalid("The token URL is not a URL").at(Stage::Config))?;
    let client = BasicClient::new(ClientId::new(req.client_id.to_string()))
        .set_client_secret(ClientSecret::new(req.client_secret.to_string()))
        .set_auth_type(if req.body_auth { AuthType::RequestBody } else { AuthType::BasicAuth })
        .set_token_uri(token_url);
    let mut exchange = client.exchange_client_credentials();
    for s in req.scope.unwrap_or_default().split_whitespace() {
        exchange = exchange.add_scope(Scope::new(s.to_string()));
    }
    let failed = |stage: Stage, m: &str| Error::new(ErrorKind::Credential, m).at(stage);
    let answer = tokio::time::timeout(timeout, exchange.request_async(http))
        .await
        .map_err(|_| failed(Stage::Tcp, "The token URL did not answer in time"))?;
    match answer {
        Ok(t) => Ok((t.access_token().secret().clone(), t.expires_in())),
        Err(RequestTokenError::ServerResponse(r)) => {
            let code = r.error().to_string();
            let detail = r.error_description().map(|d| crate::audit::redact(d, &[req.client_secret]));
            Err(failed(Stage::Auth, "The token URL refused the client credentials").with_code(Some(code)).with_detail(detail))
        }
        Err(RequestTokenError::Request(e)) => {
            let stage = match &e {
                oauth2::HttpClientError::Reqwest(inner) => crate::run::transport_stage(inner.as_ref()),
                _ => Stage::Tcp,
            };
            Err(failed(stage, "Could not reach the token URL"))
        }
        Err(RequestTokenError::Parse(..)) => Err(failed(Stage::Http, "The token URL did not answer with a token")),
        Err(RequestTokenError::Other(_)) => Err(failed(Stage::Http, "The token URL answered something unexpected")),
    }
}
