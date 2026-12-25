//! POST of findings to `/api/v1/orgs/{org}/integrations/events`.

use crate::config::Modulariot;
use crate::findings::Event;
use std::sync::Arc;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);

/// The bearer of each request.
pub type Token = Arc<dyn Fn() -> String + Send + Sync>;

pub struct Sender {
    client: reqwest::Client,
    endpoint: String,
    token: Token,
    attempts: u32,
    backoff: Duration,
    /// What to check after a 401 or 403.
    hint: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// 2xx: 202 with the jobs it created, 204 when no binding matched.
    Sent,
    /// 400 with the platform's `error` text, or another 4xx but 401 and 403.
    Refused(String),
    /// 401 or 403: the rest of the run's events would fail too.
    Unauthorized(String),
    /// 5xx or the network on every attempt.
    Failed(String),
}

/// A reqwest error without its URL.
pub(crate) fn network(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() {
        "tiempo agotado"
    } else if e.is_connect() {
        "no se pudo conectar"
    } else {
        "error de red"
    }
}

impl Sender {
    pub fn new(client: reqwest::Client, platform: &str, org: &str, token: Token, attempts: u32, hint: &str) -> Sender {
        let endpoint = format!("{}/api/v1/orgs/{org}/integrations/events", platform.trim_end_matches('/'));
        Sender { client, endpoint, token, attempts: attempts.max(1), backoff: Duration::from_secs(1), hint: hint.into() }
    }

    /// The `[modulariot]` of a `run` config, with its M2M token.
    pub fn modulariot(m: &Modulariot, token: String) -> Result<Sender, String> {
        Ok(Sender::new(crate::http_client()?, &m.url, &m.org, Arc::new(move || token.clone()), m.attempts, "revisa la variable de modulariot.token_env y modulariot.org"))
    }

    /// The wait before the second attempt; it doubles after each attempt.
    pub fn with_backoff(mut self, backoff: Duration) -> Sender {
        self.backoff = backoff;
        self
    }

    pub async fn send(&self, event: &Event) -> Outcome {
        let body = serde_json::to_vec(event).unwrap_or_default();
        let mut last = String::new();
        for attempt in 0..self.attempts {
            if attempt > 0 {
                tokio::time::sleep(self.backoff * 2u32.saturating_pow(attempt - 1)).await;
            }
            let request = self.client.post(&self.endpoint).bearer_auth((self.token)()).timeout(TIMEOUT).header(reqwest::header::CONTENT_TYPE, "application/json");
            let response = match request.body(body.clone()).send().await {
                Ok(r) => r,
                Err(e) => {
                    last = format!("La plataforma no responde ({}) tras {} intentos", network(&e), attempt + 1);
                    continue;
                }
            };
            let status = response.status().as_u16();
            let text = response.text().await.unwrap_or_default();
            match status {
                200..=299 => return Outcome::Sent,
                401 | 403 => return Outcome::Unauthorized(format!("La plataforma rechazó la credencial de los hallazgos ({status}): {}", self.hint)),
                400..=499 => return Outcome::Refused(format!("La plataforma rechazó el evento {} ({status}): {}", event.event_key, crate::identity::error_text(&text))),
                _ => last = format!("La plataforma respondió {status} tras {} intentos: {}", attempt + 1, crate::identity::error_text(&text)),
            }
        }
        Outcome::Failed(last)
    }
}

#[cfg(test)]
mod tests {
    use crate::identity::error_text;

    #[test]
    fn the_error_text_is_the_json_error_or_the_body() {
        assert_eq!(error_text(r#"{"error": "eventType is required"}"#), "eventType is required");
        assert_eq!(error_text(r#"{"error": {"code": 1}}"#), r#"{"code":1}"#);
        assert_eq!(error_text(" Bad Request \n"), "Bad Request");
    }
}
