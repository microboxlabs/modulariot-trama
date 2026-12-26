//! Pages and files of the web viewer. `index.html` answers `/`, `/<shareId>` and the
//! viewer's own routes; other paths are files of the bundle or a plain 404. With a public
//! site (`TRAMA_SITE_DIR`), `/` is the site's page and its files answer after the bundle's.

use crate::api::{page_shows_mapbox, S};
use crate::error::ApiError;
use crate::ids::is_share_id;
use crate::web_stats::{self, Page};
use crate::App;
use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use tower::ServiceExt;
use tower_http::services::ServeFile;

/// Client routes of the viewer (`src/viewer/auth.ts`) and the islands console.
pub const ROUTES: [&str; 3] = ["/auth/callback", "/auth/signed-out", "/islands"];

/// The site's card payment page. It loads Mercado Pago's SDK and card iframes and calls the platform API.
const CHECKOUT_PAGE: &str = "payment.html";
const CHECKOUT_POLICY: &str = "default-src 'self'; script-src 'self' https://sdk.mercadopago.com https://*.mercadopago.com https://*.mlstatic.com https://*.mercadolibre.com; style-src 'self' 'unsafe-inline' https://*.mlstatic.com; img-src 'self' data: blob: https://*.mlstatic.com https://*.mercadopago.com https://*.mercadolibre.com; font-src 'self' data: https://*.mlstatic.com; connect-src 'self' https://*.modulariot.com https://*.mercadopago.com https://*.mercadolibre.com https://*.mlstatic.com; frame-src https://*.mercadopago.com https://*.mercadopago.cl https://*.mercadolibre.com https://*.mercadolibre.cl; worker-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/// The site's account page: sign-in, plan and checkout session.
const ACCOUNT_PAGE: &str = "account.html";

/// Former site addresses still linked from outside the site, and their current pages.
pub const MOVED_PAGES: [(&str, &str); 2] = [("/descargar.html", "/download.html"), ("/telemetria.html", "/telemetry.html")];

/// A permanent redirect that keeps the query and the referring origin for site statistics.
pub fn moved(req: &Request, to: &str) -> impl IntoResponse {
    let redirect = match req.uri().query() {
        Some(q) => Redirect::permanent(&format!("{to}?{q}")),
        None => Redirect::permanent(to),
    };
    ([(header::REFERRER_POLICY, "strict-origin")], redirect)
}

/// Marks a 404 for a path the server does not serve; it is logged at debug level.
#[derive(Clone, Copy, Debug)]
pub struct UnknownPath;

pub fn unknown_path() -> Response {
    let mut res = (StatusCode::NOT_FOUND, "No encontrado.\n").into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; sandbox"));
    res.extensions_mut().insert(UnknownPath);
    res
}

fn set_policy(app: &App, res: &mut Response, mapbox: bool) {
    if let Ok(v) = HeaderValue::from_str(&app.config.viewer_policy(mapbox)) {
        res.headers_mut().insert(header::CONTENT_SECURITY_POLICY, v);
    }
}

fn page(app: &App, html: Vec<u8>, mapbox: bool) -> Response {
    let mut res = html.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    set_policy(app, &mut res, mapbox);
    res
}

async fn index(app: &App, mapbox: bool) -> Response {
    let Some(dir) = &app.config.static_dir else { return ApiError::not_found().into_response() };
    let Ok(html) = tokio::fs::read(dir.join("index.html")).await else { return unknown_path() };
    page(app, html, mapbox)
}

/// `/`: the public site's page when there is one, the viewer's otherwise.
pub async fn home(State(app): S, method: Method, headers: HeaderMap) -> Response {
    if let Some(dir) = &app.config.site_dir {
        if let Ok(html) = tokio::fs::read(dir.join("index.html")).await {
            let html = if app.blog.as_ref().is_some_and(|b| b.available_now()) { show_blog_links(html) } else { html };
            let mut res = page(&app, html, false);
            web_stats::page_view(&app, &method, &headers, Page::Home, None, &mut res);
            return res;
        }
    }
    index(&app, false).await
}

/// The viewer's client routes.
pub async fn app_page(State(app): S) -> Response {
    index(&app, false).await
}

/// `/<shareId>`, with Mapbox in the policy only when the board shows Mapbox tiles. Other single segments are files.
pub async fn share_page(State(app): S, Path(id): Path<String>, req: Request) -> Response {
    if !is_share_id(&id) {
        return file(State(app), req).await;
    }
    let mapbox = page_shows_mapbox(&app, &id);
    index(&app, mapbox).await
}

/// A file of the bundle or of the public site, or a 404 that never reaches the filesystem for dotfiles, `..` or unusual characters.
pub async fn file(State(app): S, req: Request) -> Response {
    let Some(dir) = &app.config.static_dir else { return ApiError::not_found().into_response() };
    let Some(rel) = bundle_path(req.uri().path()) else { return unknown_path() };
    let checkout = rel == CHECKOUT_PAGE;
    let account = rel == ACCOUNT_PAGE;
    let mut found = None;
    for path in [Some(dir), app.config.site_dir.as_ref()].into_iter().flatten().map(|d| d.join(rel)) {
        if tokio::fs::metadata(&path).await.is_ok_and(|m| m.is_file()) {
            found = Some(path);
            break;
        }
    }
    let Some(path) = found else { return unknown_path() };
    let site_page = app.config.site_dir.as_ref().filter(|d| path.starts_with(d)).and_then(|_| Page::of(rel)).map(|p| (p, req.method().clone(), req.headers().clone()));
    let mut res = ServeFile::new(path).oneshot(req).await.map(IntoResponse::into_response).unwrap_or_else(|e| match e {});
    if res.status() == StatusCode::NOT_FOUND {
        return unknown_path();
    }
    set_policy(&app, &mut res, false);
    if checkout {
        let h = res.headers_mut();
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CHECKOUT_POLICY));
        h.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin"));
    }
    if account {
        if let Ok(v) = HeaderValue::from_str(&app.config.account_policy()) {
            res.headers_mut().insert(header::CONTENT_SECURITY_POLICY, v);
        }
        res.headers_mut().insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin"));
    }
    if let Some((p, method, headers)) = site_page {
        // Without it a browser may reuse the page from its cache, and the view is not counted.
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        web_stats::page_view(&app, &method, &headers, p, None, &mut res);
    }
    res
}

/// `/robots.txt` of the site, without its `/blog/` lines while the blog has no release.
pub async fn robots(State(app): S) -> Response {
    let Some(dir) = &app.config.site_dir else { return unknown_path() };
    let Ok(text) = tokio::fs::read_to_string(dir.join("robots.txt")).await else { return unknown_path() };
    let blog = match &app.blog {
        Some(b) => b.release().await.is_some(),
        None => false,
    };
    let text: String = text.lines().filter(|l| blog || !l.contains("/blog/")).map(|l| format!("{l}\n")).collect();
    let mut res = text.into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

/// The site marks its blog links `data-blog hidden`; the homepage shows them while the blog has a release.
const HIDDEN_BLOG_LINK: &str = "data-blog hidden";

fn show_blog_links(html: Vec<u8>) -> Vec<u8> {
    match String::from_utf8(html) {
        Ok(text) => text.replace(HIDDEN_BLOG_LINK, "data-blog").into_bytes(),
        Err(e) => e.into_bytes(),
    }
}

/// The relative path of `path` when every segment is a plain, visible file name.
pub fn bundle_path(path: &str) -> Option<&str> {
    let rel = path.strip_prefix('/')?;
    let plain = |s: &str| !s.is_empty() && !s.starts_with('.') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    (!rel.is_empty() && rel.split('/').all(plain)).then_some(rel)
}

#[cfg(test)]
mod tests {
    use super::bundle_path;

    #[test]
    fn bundle_paths_are_plain_visible_names() {
        assert_eq!(bundle_path("/assets/index-D6nky0ew.js"), Some("assets/index-D6nky0ew.js"));
        assert_eq!(bundle_path("/favicon.svg"), Some("favicon.svg"));
        for bad in ["/", "", "/.env", "/.git/config", "/assets/../index.html", "/a/./b", "/assets/", "//x", "/%2e%2e/x", "/a b", "/a\\b", "/wp-login.php?x", "/assets/.hidden.js"] {
            assert_eq!(bundle_path(bad), None, "{bad}");
        }
    }
}
