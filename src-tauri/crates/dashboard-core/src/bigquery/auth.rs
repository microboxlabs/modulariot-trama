//! A service-account access token: the OAuth 2.0 JWT bearer grant (RFC 7523)
//! with an RS256 assertion signed by `jsonwebtoken`.

use crate::audit::redact;
use crate::error::{Error, ErrorKind, Result, Stage};
use crate::run::transport_stage;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde_json::{json, Value};
use std::time::Duration;

/// `jobs.cancel` needs this scope; the read-only one does not allow it.
pub const SCOPE: &str = "https://www.googleapis.com/auth/bigquery";
/// The assertion's audience is Google's token URL, whatever address the request goes to.
const AUDIENCE: &str = super::TOKEN_URL;
const LIFETIME_S: i64 = 3600;
const MAX_ANSWER: usize = 65_536;

pub(crate) struct ServiceAccount<'a> {
    pub client_email: &'a str,
    pub private_key: &'a str,
}

/// Names the key a token was granted to, so a cached token is only reused with that same key.
pub(crate) fn key_version(client_email: &str, private_key: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(client_email.as_bytes());
    h.update([0]);
    h.update(private_key.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn credential(stage: Stage, message: &str) -> Error {
    Error::new(ErrorKind::Credential, message).at(stage)
}

/// The PEM as stored; a key pasted from the JSON file may keep its `\n` escapes.
fn pem(private_key: &str) -> String {
    if private_key.contains('\n') { private_key.to_string() } else { private_key.replace("\\n", "\n") }
}

fn assertion(sa: &ServiceAccount) -> Result<String> {
    let bad_key = || credential(Stage::Credential, "The service account's private key is not an RSA key in PEM format");
    let key = EncodingKey::from_rsa_pem(pem(sa.private_key).as_bytes()).map_err(|_| bad_key())?;
    let now = chrono::Utc::now().timestamp();
    let claims = json!({ "iss": sa.client_email, "scope": SCOPE, "aud": AUDIENCE, "iat": now, "exp": now + LIFETIME_S });
    jsonwebtoken::encode(&Header::new(Algorithm::RS256), &claims, &key).map_err(|_| bad_key())
}

fn refused(answer: &Value, status: u16, secrets: &[&str]) -> Error {
    let code = answer.get("error").and_then(Value::as_str).map(str::to_string);
    let detail = answer.get("error_description").and_then(Value::as_str).map(|d| redact(d, secrets));
    credential(Stage::Auth, "Google refused the service account key").with_status(status).with_code(code).with_detail(detail)
}

async fn body(mut res: reqwest::Response) -> Value {
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = res.chunk().await {
        if bytes.len() + chunk.len() > MAX_ANSWER {
            return Value::Null;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

/// An access token and its lifetime from `token_url`.
pub(crate) async fn grant(http: &reqwest::Client, token_url: &str, sa: ServiceAccount<'_>, timeout: Duration) -> Result<(String, Option<Duration>)> {
    let signed = assertion(&sa)?;
    let form = url::form_urlencoded::Serializer::new(String::new()).append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer").append_pair("assertion", &signed).finish();
    let sent = http.post(token_url).header("content-type", "application/x-www-form-urlencoded").header("accept", "application/json").body(form).timeout(timeout).send().await;
    let res = sent.map_err(|e| {
        if e.is_timeout() {
            credential(Stage::Tcp, "Google's token service did not answer in time")
        } else {
            credential(transport_stage(&e), "Could not reach Google's token service")
        }
    })?;
    let status = res.status().as_u16();
    let answer = body(res).await;
    if !(200..300).contains(&status) {
        return Err(refused(&answer, status, &[&signed, sa.private_key]));
    }
    let token = answer.get("access_token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let token = token.ok_or_else(|| credential(Stage::Http, "Google's token service did not answer with a token"))?;
    let lifetime = answer.get("expires_in").and_then(Value::as_u64).map(Duration::from_secs);
    Ok((token.to_string(), lifetime))
}
