//! Beta request mail through Resend's HTTP API: a notice to the team and a confirmation to the requester.

use crate::config::Config;
use crate::db::BetaRequest;
use crate::App;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

const RETRY_EVERY: Duration = Duration::from_secs(300);
const MAX_ATTEMPTS: i64 = 5;
const TIMEOUT: Duration = Duration::from_secs(10);

pub struct Mailer {
    http: reqwest::Client,
    base: String,
    key: String,
    from: String,
    notify_to: Vec<String>,
    site: String,
}

#[derive(Serialize)]
pub(crate) struct Email<'a> {
    pub from: &'a str,
    pub to: Vec<&'a str>,
    pub subject: &'a str,
    pub text: String,
    pub html: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<&'a str>,
}

pub(crate) fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

pub(crate) fn domain(email: &str) -> &str {
    email.rsplit_once('@').map_or("", |(_, d)| d)
}

pub(crate) fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

impl Mailer {
    /// None when `TRAMA_RESEND_API_KEY` or `TRAMA_MAIL_FROM` is missing.
    pub fn from_config(config: &Config) -> Result<Option<Self>, String> {
        let key = config.resend_api_key.as_ref().map(|k| k.expose().trim().to_string()).filter(|k| !k.is_empty());
        let from = config.mail_from.as_deref().map(str::trim).filter(|f| !f.is_empty());
        let (key, from) = match (key, from) {
            (Some(k), Some(f)) => (k, f.to_string()),
            (None, None) => return Ok(None),
            _ => {
                tracing::warn!("mail is off (beta requests and newsletter): set both TRAMA_RESEND_API_KEY and TRAMA_MAIL_FROM");
                return Ok(None);
            }
        };
        let url = config.resend_url.trim().trim_end_matches('/');
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err("TRAMA_RESEND_URL must be an http(s) URL".into());
        }
        let http = reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().map_err(|e| e.to_string())?;
        Ok(Some(Self { http, base: url.to_string(), key, from, notify_to: config.beta_notify_to(), site: config.public_base_url.trim_end_matches('/').to_string() }))
    }

    /// `kind` and the address make the idempotency key, so a retry after a lost answer does not send the mail twice.
    async fn send(&self, kind: &str, address: &str, email: &Email<'_>) -> Result<(), String> {
        let digest: String = Sha256::digest(address.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        self.send_keyed(&format!("beta-{kind}-{digest}"), email).await
    }

    pub(crate) async fn send_keyed(&self, idempotency_key: &str, email: &Email<'_>) -> Result<(), String> {
        let res =
            self.http.post(format!("{}/emails", self.base)).bearer_auth(&self.key).header("Idempotency-Key", idempotency_key).json(email).send().await.map_err(|e| e.without_url().to_string())?;
        if res.status().is_success() {
            Ok(())
        } else {
            Err(format!("Resend answered {}", res.status().as_u16()))
        }
    }

    /// A Resend API call with the key; the address only travels in the path or body, never in errors.
    pub(crate) async fn api(&self, method: reqwest::Method, segments: &[&str], body: Option<serde_json::Value>) -> Result<(reqwest::StatusCode, serde_json::Value), String> {
        let mut url = reqwest::Url::parse(&self.base).map_err(|e| e.to_string())?;
        url.path_segments_mut().map_err(|()| "TRAMA_RESEND_URL cannot take a path".to_string())?.pop_if_empty().extend(segments);
        let mut req = self.http.request(method, url).bearer_auth(&self.key);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.map_err(|e| e.without_url().to_string())?;
        let status = res.status();
        let body = res.json().await.unwrap_or(serde_json::Value::Null);
        Ok((status, body))
    }

    pub(crate) fn sender(&self) -> &str {
        &self.from
    }

    pub(crate) fn site(&self) -> &str {
        &self.site
    }

    fn notice<'a>(&'a self, r: &'a BetaRequest) -> Email<'a> {
        let company = r.company.as_deref().unwrap_or("-");
        let use_case = r.use_case.as_deref().unwrap_or("-");
        let text = format!("Nueva solicitud de acceso a la beta de Trama.\n\nNombre: {}\nCorreo: {}\nEmpresa: {company}\nUso: {use_case}\n", r.name, r.email);
        let html = format!(
            "<p>Nueva solicitud de acceso a la beta de Trama.</p><p>Nombre: {}<br>Correo: {}<br>Empresa: {}</p><p>Uso:</p><p style=\"white-space:pre-wrap\">{}</p>",
            escape(&r.name),
            escape(&r.email),
            escape(company),
            escape(use_case)
        );
        Email { from: &self.from, to: self.notify_to.iter().map(String::as_str).collect(), subject: "Solicitud de beta de Trama", text, html, reply_to: Some(&r.email) }
    }

    fn confirmation<'a>(&'a self, r: &'a BetaRequest) -> Email<'a> {
        let text = format!(
            "Hola {}:\n\nRecibimos tu solicitud de acceso a la beta de Trama. Te escribiremos con tu acceso cuando la beta se abra para ti.\n\n{}\n\nEl equipo de Trama\n",
            r.name, self.site
        );
        let html = format!(
            "<p>Hola {}:</p><p>Recibimos tu solicitud de acceso a la beta de Trama. Te escribiremos con tu acceso cuando la beta se abra para ti.</p><p><a href=\"{site}\">{site}</a></p><p>El equipo de Trama</p>",
            escape(&r.name),
            site = escape(&self.site)
        );
        Email { from: &self.from, to: vec![&r.email], subject: "Recibimos tu solicitud de acceso a Trama", text, html, reply_to: None }
    }
}

/// Sends the mails `r` still lacks and records which ones Resend accepted.
pub async fn deliver(app: &App, r: &BetaRequest) {
    let Some(mailer) = &app.mailer else { return };
    let mut notice = None;
    if r.notified_at.is_none() && !mailer.notify_to.is_empty() {
        notice = Some(mailer.send("notice", &r.email, &mailer.notice(r)).await.inspect_err(|e| tracing::warn!(domain = domain(&r.email), error = %e, "beta request notice not sent")).is_ok());
    }
    let mut confirmation = None;
    if r.confirmed_at.is_none() {
        confirmation = Some(mailer.send("confirmation", &r.email, &mailer.confirmation(r)).await.inspect_err(|e| tracing::warn!(domain = domain(&r.email), error = %e, "beta request confirmation not sent")).is_ok());
    }
    if notice.is_none() && confirmation.is_none() {
        return;
    }
    let failed = notice == Some(false) || confirmation == Some(false);
    if let Err(e) = app.db.beta_mailed(&r.email, notice == Some(true), confirmation == Some(true), failed, &now()) {
        tracing::error!(error = %e, "could not record beta request mail");
    }
}

/// Sends again the mails of requests that failed, or that a restart cut before they were tried.
pub async fn retry(app: &App) {
    let Some(mailer) = &app.mailer else { return };
    let before = (chrono::Utc::now() - chrono::Duration::from_std(RETRY_EVERY).unwrap_or_default()).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let rows = match app.db.beta_requests_to_mail(MAX_ATTEMPTS, &before, !mailer.notify_to.is_empty()) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!(error = %e, "could not read beta requests");
            return;
        }
    };
    for r in rows {
        deliver(app, &r).await;
    }
}

/// Runs `retry` every few minutes until shutdown, and forgets old rate limit entries.
pub fn spawn_retries(app: Arc<App>, mut shutdown: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(RETRY_EVERY);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = shutdown.wait_for(|stop| *stop) => return,
            }
            app.beta.retain_recent();
            app.telemetry.retain_recent();
            app.newsletter.retain_recent();
            crate::newsletter::forget(&app);
            if app.config.site_dir.is_some() || app.config.blog_dir.is_some() {
                retry(&app).await;
            }
        }
    });
}
