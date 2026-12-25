//! POST of findings to ModularIoT: `/api/v1/orgs/{org}/integrations/events`.

use crate::config::Modulariot;
use crate::findings::Event;
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(30);

pub struct Sender {
    client: reqwest::Client,
    endpoint: String,
    token: String,
    attempts: u32,
    backoff: Duration,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// 2xx: 202 with the jobs it created, 204 when no binding matched.
    Sent,
    /// 400 with ModularIoT's `error` text, or another 4xx but 401 and 403.
    Refused(String),
    /// 401 or 403: the rest of the run's events would fail too.
    Unauthorized(String),
    /// 5xx or the network on every attempt.
    Failed(String),
}

/// `error` of a JSON answer, or the answer's text.
fn error_text(body: &str) -> String {
    let text = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").map(|e| e.as_str().map_or_else(|| e.to_string(), str::to_string)))
        .unwrap_or_else(|| body.trim().to_string());
    text.chars().take(500).collect()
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
    pub fn new(m: &Modulariot, token: String) -> Sender {
        let endpoint = format!("{}/api/v1/orgs/{}/integrations/events", m.url.trim_end_matches('/'), m.org);
        let client = reqwest::Client::builder().timeout(TIMEOUT).build().unwrap_or_default();
        Sender { client, endpoint, token, attempts: m.attempts, backoff: Duration::from_secs(1) }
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
            let answer = self.client.post(&self.endpoint).bearer_auth(&self.token).header(reqwest::header::CONTENT_TYPE, "application/json").body(body.clone()).send().await;
            let response = match answer {
                Ok(r) => r,
                Err(e) => {
                    last = format!("ModularIoT no responde ({}) tras {} intentos", network(&e), attempt + 1);
                    continue;
                }
            };
            let status = response.status().as_u16();
            let text = response.text().await.unwrap_or_default();
            match status {
                200..=299 => return Outcome::Sent,
                401 | 403 => return Outcome::Unauthorized(format!("ModularIoT rechazó el token ({status}): revisa la variable de modulariot.token_env y modulariot.org")),
                400..=499 => return Outcome::Refused(format!("ModularIoT rechazó el evento {} ({status}): {}", event.event_key, error_text(&text))),
                _ => last = format!("ModularIoT respondió {status} tras {} intentos: {}", attempt + 1, error_text(&text)),
            }
        }
        Outcome::Failed(last)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_error_text_is_the_json_error_or_the_body() {
        assert_eq!(error_text(r#"{"error": "eventType is required"}"#), "eventType is required");
        assert_eq!(error_text(r#"{"error": {"code": 1}}"#), r#"{"code":1}"#);
        assert_eq!(error_text(" Bad Request \n"), "Bad Request");
    }
}
