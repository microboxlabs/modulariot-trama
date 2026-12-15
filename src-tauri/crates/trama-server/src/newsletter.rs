//! Newsletter subscriptions with double opt-in. `POST /api/newsletter/subscribe` mails a link that
//! expires; `POST /newsletter/confirm` adds the address to a Resend segment. See SHARING.md, Newsletter.

use crate::api::{body, S};
use crate::client_ip::Proxies;
use crate::db::{NewsletterOutcome, NewsletterRequest};
use crate::error::{ApiError, ApiResult};
use crate::mail::{domain, escape, now, Email, Mailer};
use crate::App;
use axum::body::Bytes;
use axum::extract::rejection::BytesRejection;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Form, Json};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;

pub const PER_HOUR: u32 = 5;
pub const TOKEN_HOURS: i64 = 24;
/// A pending address gets a new link at most this often.
pub const COOLDOWN_MINUTES: i64 = 10;
const RESERVATION_SECONDS: i64 = 60;
/// Requests never confirmed are deleted this long after their link expired.
const FORGET_DAYS: i64 = 7;
const TOKEN_LEN: usize = 44;

const PAGE_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

#[derive(Deserialize, Default)]
#[serde(default)]
struct Subscribe {
    email: String,
    website: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Token {
    token: String,
}

fn stamp(t: chrono::DateTime<chrono::Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn new_token() -> String {
    format!("{}{}", crate::ids::random_id(), crate::ids::random_id())
}

fn valid_token(t: &str) -> bool {
    t.len() == TOKEN_LEN && t.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Only the digest is stored, so a copy of the database cannot confirm addresses.
fn digest(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// The mailer and segment, when both are configured.
fn enabled(app: &App) -> Option<(&Mailer, &str)> {
    let segment = app.config.newsletter_segment_id.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
    Some((app.mailer.as_ref()?, segment))
}

fn received() -> (StatusCode, Json<Value>) {
    (StatusCode::ACCEPTED, Json(json!({ "status": "received" })))
}

/// Answers the same for new, pending, confirmed and unsubscribed addresses.
pub async fn subscribe(State(app): S, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, raw: Result<Bytes, BytesRejection>) -> ApiResult<(StatusCode, Json<Value>)> {
    let form: Subscribe = body(raw).map_err(|e| match e.code {
        "body_too_large" => ApiError::new("body_too_large", "The request is too large."),
        _ => ApiError::invalid("Send a JSON object with an email field."),
    })?;
    if form.website.as_deref().is_some_and(|w| !w.trim().is_empty()) {
        return Ok(received());
    }
    let email = crate::beta::email(&form.email).ok_or_else(|| ApiError::invalid("Enter a valid email address."))?;
    if enabled(&app).is_none() {
        return Err(ApiError::new("newsletter_unavailable", "Subscriptions are not available right now."));
    }
    let client = Proxies::new(app.config.trusted_proxies.clone(), app.config.trusted_proxy_hops).client(peer.ip(), &headers);
    app.newsletter.check_key(&client.to_string()).map_err(|_| ApiError::new("rate_limited", "Too many requests. Please wait a moment."))?;

    let attribution = crate::web_stats::attribution(&app, &headers);
    let token = new_token();
    let token_hash = digest(&token);
    let at = chrono::Utc::now();
    let expires_at = stamp(at + chrono::Duration::hours(TOKEN_HOURS));
    let request = NewsletterRequest {
        email: &email,
        token_hash: &token_hash,
        expires_at: &expires_at,
        now: &stamp(at),
        pending_until: &stamp(at + chrono::Duration::seconds(RESERVATION_SECONDS)),
        origin: attribution.as_ref().map(|(o, _)| o.as_str()),
        article: attribution.as_ref().and_then(|(_, a)| a.as_deref()),
    };
    let outcome = app.db.newsletter_request(&request, &stamp(at - chrono::Duration::minutes(COOLDOWN_MINUTES)), &stamp(at - chrono::Duration::hours(24)))?;
    if outcome == NewsletterOutcome::New {
        if let Some((origin, article)) = &attribution {
            crate::web_stats::newsletter("newsletter_request", origin.as_str(), article.as_deref());
        }
    }
    if outcome != NewsletterOutcome::Skip {
        let app = app.clone();
        tokio::spawn(async move {
            let sent_at = send_link(&app, &email, &token).await.then(now);
            if let Err(e) = app.db.newsletter_send_finished(&token_hash, &expires_at, sent_at.as_deref()) {
                tracing::error!(error = %e, "newsletter: could not record the send");
            }
        });
    }
    Ok(received())
}

enum Contact {
    Missing,
    Subscribed,
    Unsubscribed,
}

async fn contact(mailer: &Mailer, email: &str) -> Result<Contact, String> {
    let (status, body) = mailer.api(Method::GET, &["contacts", email], None).await?;
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(Contact::Missing);
    }
    if !status.is_success() {
        return Err(format!("contact lookup answered {}", status.as_u16()));
    }
    match body["unsubscribed"].as_bool() {
        Some(false) => Ok(Contact::Subscribed),
        Some(true) => Ok(Contact::Unsubscribed),
        None => Err("contact lookup did not include a subscription status".into()),
    }
}

async fn send_link(app: &App, email: &str, token: &str) -> bool {
    let Some((mailer, _)) = enabled(app) else { return false };
    match contact(mailer, email).await {
        Ok(Contact::Unsubscribed) => return false,
        Ok(Contact::Missing | Contact::Subscribed) => {}
        Err(e) => {
            tracing::warn!(domain = domain(email), error = %e, "newsletter: contact lookup failed; no link sent");
            return false;
        }
    }
    let link = format!("{}/newsletter/confirm?token={token}", mailer.site());
    let text = format!(
        "Hi,\n\nYou asked to receive the Trama blog newsletter. Confirm your address with this link, valid for {TOKEN_HOURS} hours:\n\n{link}\n\nIf you did not ask for it, ignore this message and we will not write to you.\n\nThe Trama team\n"
    );
    let html = format!(
        "<p>Hi,</p><p>You asked to receive the Trama blog newsletter. Confirm your address with this link, valid for {TOKEN_HOURS} hours:</p><p><a href=\"{link}\">Confirm subscription</a></p><p>If you did not ask for it, ignore this message and we will not write to you.</p><p>The Trama team</p>",
        link = escape(&link)
    );
    let mail = Email { from: mailer.sender(), to: vec![email], subject: "Confirm your subscription to the Trama blog", text, html, reply_to: None };
    match mailer.send_keyed(&format!("newsletter-confirm-{}", &digest(token)[..32]), &mail).await {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!(domain = domain(email), error = %e, "newsletter: confirmation link not sent");
            false
        }
    }
}

enum Joined {
    Added,
    Unsubscribed,
}

/// Adds the address to the segment, creating the contact when Resend has none. An unsubscribed contact is left as it is.
async fn join(mailer: &Mailer, segment: &str, email: &str) -> Result<Joined, String> {
    match contact(mailer, email).await? {
        Contact::Unsubscribed => return Ok(Joined::Unsubscribed),
        Contact::Subscribed => {}
        Contact::Missing => {
            let (created, _) = mailer.api(Method::POST, &["contacts"], Some(json!({ "email": email, "unsubscribed": false, "segments": [{ "id": segment }] }))).await?;
            return if created.is_success() {
                Ok(Joined::Added)
            } else {
                Err(format!("contact creation answered {}", created.as_u16()))
            };
        }
    }
    let (added, _) = mailer.api(Method::POST, &["contacts", email, "segments", segment], None).await?;
    if added.is_success() {
        Ok(Joined::Added)
    } else {
        Err(format!("segment add answered {}", added.as_u16()))
    }
}

fn page(status: StatusCode, title: &str, body: &str) -> Response {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>{title} · Trama</title>\
<style>body{{font:17px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 16px;color:#1d1b16;background:#faf8f3}}h1{{font-size:1.6rem}}button{{font:inherit;padding:.6em 1.2em;border:0;border-radius:8px;background:#1d1b16;color:#fff;cursor:pointer}}a{{color:inherit}}</style></head>\
<body><h1>{title}</h1>{body}<p><a href=\"/blog/\">Go to the blog</a></p></body></html>"
    );
    let mut res = (status, html).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_POLICY));
    h.insert(header::HeaderName::from_static("x-robots-tag"), HeaderValue::from_static("noindex"));
    res
}

fn invalid_link() -> Response {
    page(StatusCode::NOT_FOUND, "Invalid link", "<p>This link is not valid or has expired. Enter your email on the blog again to get a new one.</p>")
}

fn unavailable() -> Response {
    page(StatusCode::SERVICE_UNAVAILABLE, "Subscription unavailable", "<p>We could not complete your subscription. Open the link again in a few minutes.</p>")
}

/// `GET /newsletter/confirm?token=`: a button, so that mail scanners that open links do not confirm.
pub async fn confirm_page(Query(q): Query<Token>) -> Response {
    if !valid_token(&q.token) {
        return invalid_link();
    }
    page(
        StatusCode::OK,
        "Confirm your subscription",
        &format!("<p>Press the button to receive the Trama blog newsletter.</p><form method=\"post\" action=\"/newsletter/confirm\"><input type=\"hidden\" name=\"token\" value=\"{}\"><button type=\"submit\">Confirm</button></form>", q.token),
    )
}

/// `POST /newsletter/confirm`: adds the address to the segment once. A link used again answers the same page.
pub async fn confirm(State(app): S, headers: HeaderMap, form: Result<Form<Token>, axum::extract::rejection::FormRejection>) -> Response {
    let token = form.map(|Form(t)| t.token).unwrap_or_default();
    if !valid_token(&token) {
        return invalid_link();
    }
    let Some((mailer, segment)) = enabled(&app) else { return unavailable() };
    let hash = digest(&token);
    let at = chrono::Utc::now();
    let checked_at = stamp(at);
    let row = match app.db.newsletter_by_token(&hash, &checked_at) {
        Ok(Some(row)) => row,
        Ok(None) => return invalid_link(),
        Err(e) => {
            tracing::error!(error = %e, "newsletter: could not read the request");
            return unavailable();
        }
    };
    let done = || page(StatusCode::OK, "Subscription confirmed", "<p>You will receive the Trama blog newsletter. Every message includes a link to unsubscribe.</p>");
    if row.confirmed_at.is_some() {
        return done();
    }
    if row.pending {
        return unavailable();
    }
    if row.expires_at <= checked_at {
        return page(StatusCode::GONE, "Link expired", "<p>This link has expired. Enter your email on the blog again to get a new one.</p>");
    }
    let until = stamp(at + chrono::Duration::seconds(RESERVATION_SECONDS));
    match app.db.newsletter_reserve_confirmation(&hash, &checked_at, &until) {
        Ok(true) => {}
        Ok(false) => return unavailable(),
        Err(e) => {
            tracing::error!(error = %e, "newsletter: could not reserve the confirmation");
            return unavailable();
        }
    }
    let joined = join(mailer, segment, &row.email).await;
    let confirmed_at = matches!(joined, Ok(Joined::Added)).then(now);
    match app.db.newsletter_finish_confirmation(&hash, &until, confirmed_at.as_deref()) {
        Ok(true) => {}
        Ok(false) => return unavailable(),
        Err(e) => {
            tracing::error!(error = %e, "newsletter: could not record the confirmation");
            return unavailable();
        }
    }
    match joined {
        Ok(Joined::Added) => {}
        Ok(Joined::Unsubscribed) => {
            tracing::info!(domain = domain(&row.email), "newsletter: the address unsubscribed before; left unsubscribed");
            return page(
                StatusCode::CONFLICT,
                "Address unsubscribed",
                "<p>This address unsubscribed before, and we do not subscribe it again automatically. To receive the newsletter again, write to <a href=\"mailto:contacto@microboxlabs.com\">contacto@microboxlabs.com</a>.</p>",
            );
        }
        Err(e) => {
            tracing::warn!(domain = domain(&row.email), error = %e, "newsletter: could not add the contact");
            return unavailable();
        }
    }
    if let Some(origin) = row.origin.as_deref().filter(|_| crate::web_stats::allows_tracking(&headers)) {
        crate::web_stats::newsletter("newsletter_confirm", origin, row.article.as_deref());
    }
    done()
}

/// Deletes requests whose link expired more than a week ago.
pub fn forget(app: &App) {
    let at = chrono::Utc::now();
    let before = stamp(at - chrono::Duration::days(FORGET_DAYS));
    if let Err(e) = app.db.newsletter_forget(&before, &stamp(at)) {
        tracing::error!(error = %e, "newsletter: could not delete old requests");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_44_alphanumeric_characters_stored_as_a_digest() {
        let t = new_token();
        assert!(valid_token(&t), "{t}");
        assert_ne!(t, new_token());
        assert_eq!(digest(&t).len(), 64);
        for bad in ["", "abc", &"a".repeat(43), &"a".repeat(45), &format!("{}-", "a".repeat(43)), &format!("{}\"", "a".repeat(43))] {
            assert!(!valid_token(bad), "{bad}");
        }
    }
}
