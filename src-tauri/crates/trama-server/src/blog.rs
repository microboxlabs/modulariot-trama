//! The static blog under `/blog/`, read from `TRAMA_BLOG_DIR`: `current.txt` holds the id of the
//! active folder in `releases/`, and only that folder is served. See SHARING.md, Blog.
//!
//! The folder may be a network mount. File access is async and bounded by `IO_TIMEOUT`; the active
//! release is cached and refreshed in the background, and a failed refresh keeps the last good one.

use crate::api::S;
use crate::viewer::{bundle_path, unknown_path};
use crate::web_stats::{self, Page};
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use tower_http::services::ServeFile;
use tower_http::timeout::TimeoutBody;

pub const PREFIX: &str = "/blog/";

/// Hugo pages and Pagefind's search, which runs WebAssembly and reads its index from the blog.
const PAGE_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const FILE_POLICY: &str = "default-src 'none'; frame-ancestors 'none'; sandbox";
/// A worker runs under its own response's policy: Pagefind's fetches the index and compiles WebAssembly.
const WORKER: &str = "pagefind/pagefind-worker.js";
const WORKER_POLICY: &str = "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'";

fn policy(rel: &str) -> &'static str {
    if rel.ends_with(".html") {
        PAGE_POLICY
    } else if rel == WORKER {
        WORKER_POLICY
    } else {
        FILE_POLICY
    }
}

/// First path segments under `/blog/` that are lists or tools, never articles.
const NOT_ARTICLES: [&str; 9] = ["archive", "tags", "categories", "authors", "series", "page", "search", "pagefind", "newsletter"];
const MAX_SLUG: usize = 80;
const MAX_ARTICLES: usize = 10_000;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

/// The release id in `current.txt`: 64 lowercase hex characters, with at most one final line break.
pub fn release_id(text: &str) -> Option<&str> {
    let id = text.strip_suffix('\n').map_or(text, |t| t.strip_suffix('\r').unwrap_or(t));
    (id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).then_some(id)
}

/// An article slug: lowercase ASCII letters, digits and hyphens, up to 80, not a list or tool folder.
pub fn article_slug(s: &str) -> bool {
    let plain = !s.is_empty() && s.len() <= MAX_SLUG && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    plain && !s.starts_with('-') && !NOT_ARTICLES.contains(&s)
}

#[derive(Clone, Debug)]
pub struct Release {
    pub id: String,
    dir: PathBuf,
    /// Top-level folders named as article slugs.
    articles: Arc<HashSet<String>>,
}

/// What a refresh learned from `current.txt`.
enum Read {
    /// The file is gone: the blog is off.
    Off,
    /// The same release as before.
    Same,
    New(Release),
    /// An invalid file or release folder: keep the last good release.
    Keep,
    /// A read error or a timeout: keep the last good release; without one the blog is unavailable.
    Unreachable,
}

pub enum Lookup {
    Found {
        path: PathBuf,
        release: String,
    },
    Missing,
    /// The mount did not answer in time.
    Unavailable,
}

pub struct Blog {
    root: PathBuf,
    refresh: Duration,
    state: Mutex<(Option<Instant>, Option<Release>)>,
    load: tokio::sync::Mutex<()>,
    refreshing: AtomicBool,
    unreachable: AtomicBool,
}

impl Blog {
    pub fn new(root: PathBuf, refresh: Duration) -> Arc<Self> {
        Arc::new(Self { root, refresh, state: Mutex::new((None, None)), load: tokio::sync::Mutex::new(()), refreshing: AtomicBool::new(false), unreachable: AtomicBool::new(false) })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, (Option<Instant>, Option<Release>)> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The cached release, without touching the mount.
    pub fn cached(&self) -> Option<Release> {
        self.state().1.clone()
    }

    fn stale(&self) -> bool {
        self.state().0.is_none_or(|at| at.elapsed() >= self.refresh)
    }

    /// Whether the cached release has an index page. Never waits for the mount; starts a refresh when the cache is old.
    pub fn available_now(self: &Arc<Self>) -> bool {
        self.refresh_in_background();
        self.cached().is_some()
    }

    pub fn refresh_in_background(self: &Arc<Self>) {
        if self.stale() && !self.refreshing.swap(true, Ordering::AcqRel) {
            let blog = self.clone();
            tokio::spawn(async move {
                let _load = blog.load.lock().await;
                if blog.stale() {
                    blog.read_and_apply().await;
                }
                blog.refreshing.store(false, Ordering::Release);
            });
        }
    }

    /// The active release. A stale cache answers at once and refreshes in the background; only the first call waits.
    pub async fn release(self: &Arc<Self>) -> Option<Release> {
        let (checked, release) = self.state().clone();
        if checked.is_some() {
            self.refresh_in_background();
            return release;
        }
        let _load = self.load.lock().await;
        if self.state().0.is_none() {
            self.read_and_apply().await;
        }
        self.cached()
    }

    pub async fn refresh(&self) {
        let _load = self.load.lock().await;
        self.read_and_apply().await;
    }

    async fn read_and_apply(&self) {
        let known = self.cached().map(|r| r.id);
        let read = tokio::time::timeout(IO_TIMEOUT, self.read(known.as_deref())).await.unwrap_or_else(|_| {
            tracing::warn!("blog: the mount did not answer in time; keeping the last release");
            Read::Unreachable
        });
        self.unreachable.store(matches!(read, Read::Unreachable), Ordering::Release);
        let mut state = self.state();
        state.0 = Some(Instant::now());
        match read {
            Read::Off => state.1 = None,
            Read::New(r) => {
                tracing::info!(release = %r.id, articles = r.articles.len(), "blog: serving a new release");
                state.1 = Some(r);
            }
            Read::Same | Read::Keep | Read::Unreachable => {}
        }
    }

    async fn read(&self, known: Option<&str>) -> Read {
        let text = match tokio::fs::read_to_string(self.root.join("current.txt")).await {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if known.is_some() {
                    tracing::warn!("blog: current.txt was removed; /blog/ is off");
                }
                return Read::Off;
            }
            Err(e) => {
                tracing::warn!(error = %e, "blog: current.txt not readable; keeping the last release");
                return Read::Unreachable;
            }
        };
        let Some(id) = release_id(&text) else {
            tracing::warn!("blog: current.txt does not hold a release id; keeping the last release");
            return Read::Keep;
        };
        if known == Some(id) {
            return Read::Same;
        }
        let root = match tokio::fs::canonicalize(&self.root).await {
            Ok(root) => root,
            Err(error) => return failed_read(error),
        };
        let expected = root.join("releases").join(id);
        let dir = match tokio::fs::canonicalize(&expected).await {
            Ok(dir) if dir == expected => dir,
            Ok(_) => return Read::Keep,
            Err(error) => return failed_read(error),
        };
        match in_release(&dir, "index.html").await {
            Ok(Some(_)) => {}
            Ok(None) => return Read::Keep,
            Err(error) => return failed_read(error),
        }
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(error) => return failed_read(error),
        };
        let mut articles = HashSet::new();
        while articles.len() < MAX_ARTICLES {
            let entry = match entries.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(error) => return failed_read(error),
            };
            let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
            if article_slug(&name) {
                match entry.file_type().await {
                    Ok(kind) if kind.is_dir() => {
                        articles.insert(name);
                    }
                    Ok(_) => {}
                    Err(error) => return failed_read(error),
                }
            }
        }
        Read::New(Release { id: id.to_string(), dir, articles: Arc::new(articles) })
    }

    /// `Unavailable` when there is no release because the mount did not answer.
    async fn active(self: &Arc<Self>) -> Result<Option<Release>, ()> {
        match self.release().await {
            None if self.unreachable.load(Ordering::Acquire) => Err(()),
            r => Ok(r),
        }
    }

    /// A regular file at `rel` inside the active release, never outside it through a link.
    pub async fn file(self: &Arc<Self>, rel: &str) -> Lookup {
        let release = match self.active().await {
            Ok(Some(r)) => r,
            Ok(None) => return Lookup::Missing,
            Err(()) => return Lookup::Unavailable,
        };
        match tokio::time::timeout(IO_TIMEOUT, in_release(&release.dir, rel)).await {
            Ok(Ok(Some(path))) => Lookup::Found { path, release: release.id },
            Ok(Ok(None)) => Lookup::Missing,
            Ok(Err(error)) if missing(&error) => Lookup::Missing,
            Ok(Err(error)) => {
                tracing::warn!(%error, "blog: file could not be read");
                Lookup::Unavailable
            }
            Err(_) => {
                tracing::warn!("blog: the mount did not answer in time");
                Lookup::Unavailable
            }
        }
    }

    /// Whether `slug` is an article folder of the cached release. No I/O.
    pub fn article_exists(&self, slug: &str) -> bool {
        article_slug(slug) && self.cached().is_some_and(|r| r.articles.contains(slug))
    }
}

fn missing(error: &std::io::Error) -> bool {
    matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)
}

fn failed_read(error: std::io::Error) -> Read {
    if missing(&error) {
        Read::Keep
    } else {
        tracing::warn!(%error, "blog: release could not be read");
        Read::Unreachable
    }
}

async fn in_release(dir: &std::path::Path, rel: &str) -> std::io::Result<Option<PathBuf>> {
    let path = tokio::fs::canonicalize(dir.join(rel)).await?;
    if !path.starts_with(dir) || !tokio::fs::metadata(&path).await?.is_file() {
        return Ok(None);
    }
    Ok(Some(path))
}

fn redirect(to: &str, query: Option<&str>, permanent: bool) -> Response {
    let to = match query {
        Some(q) => format!("{to}?{q}"),
        None => to.to_string(),
    };
    if permanent {
        Redirect::permanent(&to).into_response()
    } else {
        Redirect::temporary(&to).into_response()
    }
}

fn unavailable() -> Response {
    let mut res = (StatusCode::SERVICE_UNAVAILABLE, "El blog no está disponible en este momento.\n").into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::RETRY_AFTER, HeaderValue::from_static("30"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(FILE_POLICY));
    res
}

/// `/blog`: the blog's index with its trailing slash.
pub async fn root(State(app): S, req: Request) -> Response {
    let Some(blog) = app.blog.as_ref() else { return unknown_path() };
    match blog.active().await {
        Ok(Some(_)) => redirect(PREFIX, req.uri().query(), true),
        Ok(None) => unknown_path(),
        Err(()) => unavailable(),
    }
}

/// `/newsletter` and `/newsletter/`: the blog's newsletter page when the active release has one.
pub async fn newsletter(State(app): S, req: Request) -> Response {
    let Some(blog) = app.blog.as_ref() else { return unknown_path() };
    match blog.file("newsletter/index.html").await {
        Lookup::Found { .. } => redirect("/blog/newsletter/", req.uri().query(), false),
        Lookup::Missing => unknown_path(),
        Lookup::Unavailable => unavailable(),
    }
}

fn content_type(rel: &str) -> Option<&'static str> {
    let ext = rel.rsplit_once('.').map(|(_, e)| e)?;
    Some(match ext {
        "html" => "text/html; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "pf_fragment" | "pf_index" | "pf_meta" | "pagefind" => "application/octet-stream",
        "wasm" => "application/wasm",
        _ => return None,
    })
}

/// Pages, feeds and Pagefind's entry files change with each release; other files may be kept five minutes.
fn cache_control(rel: &str) -> &'static str {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let fresh = [".html", ".xml", ".json", ".txt"].iter().any(|e| name.ends_with(e)) || name.starts_with("pagefind");
    if fresh {
        "no-cache"
    } else {
        "public, max-age=300"
    }
}

/// The page a blog path counts as, with the article's slug.
fn page_of(rel: &str) -> (Page, Option<&str>) {
    match rel.strip_suffix("/index.html").filter(|s| !s.contains('/')) {
        Some("newsletter") => (Page::Newsletter, None),
        Some(slug) if article_slug(slug) => (Page::Article, Some(slug)),
        _ => (Page::Blog, None),
    }
}

/// The validator of a file: its release, size and modification time. A rollback to an older
/// release changes it, where `Last-Modified` would go back in time and keep the newer copy cached.
async fn etag(path: &PathBuf, release: &str) -> Option<String> {
    let meta = tokio::time::timeout(IO_TIMEOUT, tokio::fs::metadata(path)).await.ok()?.ok()?;
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("\"{}-{modified:x}-{:x}\"", &release[..16], meta.len()))
}

fn matches(req: &Request, etag: &str) -> bool {
    req.headers().get_all(header::IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|t| {
        let t = t.trim();
        t == "*" || t.strip_prefix("W/").unwrap_or(t) == etag
    })
}

async fn send(path: PathBuf, release: &str, mut req: Request) -> Response {
    let Some(etag) = etag(&path, release).await else { return unavailable() };
    let tag = HeaderValue::from_str(&etag).unwrap_or(HeaderValue::from_static("\"\""));
    if matches(&req, &etag) {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, tag)]).into_response();
    }
    let stale_range = req.headers().get(header::IF_RANGE).is_some_and(|v| v.as_bytes() != etag.as_bytes());
    if stale_range {
        req.headers_mut().remove(header::RANGE);
    }
    for h in [header::IF_MODIFIED_SINCE, header::IF_UNMODIFIED_SINCE, header::IF_NONE_MATCH, header::IF_RANGE] {
        req.headers_mut().remove(h);
    }
    let Ok(res) = tokio::time::timeout(IO_TIMEOUT, ServeFile::new(path).oneshot(req)).await else {
        tracing::warn!("blog: the mount did not answer in time");
        return unavailable();
    };
    let mut res = res.map(|res| res.map(|body| axum::body::Body::new(TimeoutBody::new(IO_TIMEOUT, body)))).unwrap_or_else(|e| match e {});
    res.headers_mut().remove(header::LAST_MODIFIED);
    res.headers_mut().insert(header::ETAG, tag);
    res
}

async fn not_found(blog: &Arc<Blog>, method: &Method) -> Response {
    let (path, release) = match blog.file("404.html").await {
        Lookup::Found { path, release } => (path, release),
        Lookup::Missing => return unknown_path(),
        Lookup::Unavailable => return unavailable(),
    };
    let mut req = Request::new(axum::body::Body::empty());
    *req.method_mut() = method.clone();
    let mut res = send(path, &release, req).await;
    if res.status().is_server_error() {
        return unavailable();
    }
    if res.status() != StatusCode::OK {
        return unknown_path();
    }
    *res.status_mut() = StatusCode::NOT_FOUND;
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_POLICY));
    h.remove(header::ETAG);
    h.remove(header::ACCEPT_RANGES);
    res
}

/// `/blog/` and everything under it. A folder answers its `index.html`; a folder without the slash redirects to it.
pub async fn serve(State(app): S, req: Request) -> Response {
    let Some(blog) = app.blog.as_ref() else { return unknown_path() };
    let Some(rest) = req.uri().path().strip_prefix(PREFIX) else { return unknown_path() };
    let rel = match rest {
        "" => "index.html".to_string(),
        r if r.ends_with('/') => format!("{r}index.html"),
        r => r.to_string(),
    };
    let method = req.method().clone();
    let first = rest.split('/').next().unwrap_or("");
    if first == "releases" || release_id(first).is_some() || bundle_path(&format!("/{rel}")).is_none() {
        return not_found(blog, &method).await;
    }
    let (path, release) = match blog.file(&rel).await {
        Lookup::Found { path, release } => (path, release),
        Lookup::Unavailable => return unavailable(),
        Lookup::Missing => {
            if !rest.is_empty() && !rest.ends_with('/') {
                match blog.file(&format!("{rest}/index.html")).await {
                    Lookup::Found { .. } => return redirect(&format!("{PREFIX}{rest}/"), req.uri().query(), true),
                    Lookup::Unavailable => return unavailable(),
                    Lookup::Missing => {}
                }
            }
            return not_found(blog, &method).await;
        }
    };
    let headers = req.headers().clone();
    let mut res = send(path, &release, req).await;
    if res.status() == StatusCode::NOT_FOUND {
        return not_found(blog, &method).await;
    }
    if res.status().is_server_error() {
        return unavailable();
    }
    let html = rel.ends_with(".html");
    let h = res.headers_mut();
    if let Some(t) = content_type(&rel) {
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static(t));
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control(&rel)));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(policy(&rel)));
    if html {
        let (page, article) = page_of(&rel);
        web_stats::page_view(&app, &method, &headers, page, article, &mut res);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_ids_are_64_lowercase_hex_characters() {
        let id = "a".repeat(63) + "0";
        assert_eq!(release_id(&id), Some(id.as_str()));
        assert_eq!(release_id(&format!("{id}\n")), Some(id.as_str()));
        assert_eq!(release_id(&format!("{id}\r\n")), Some(id.as_str()));
        for bad in [String::new(), "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), format!("{id}\n\n"), format!(" {id}"), format!("../{}", &id[3..]), format!("{}/x", &id[2..])] {
            assert_eq!(release_id(&bad), None, "{bad:?}");
        }
    }

    #[test]
    fn article_slugs_are_short_lowercase_ascii() {
        for ok in ["hola", "tableros-de-flota-2026", "a1"] {
            assert!(article_slug(ok), "{ok}");
        }
        let long = "a".repeat(81);
        for bad in ["", "Hola", "con espacio", "ñandu", "-x", "a_b", "a.b", "archive", "tags", "categories", "authors", "page", "search", "newsletter", "pagefind", long.as_str()] {
            assert!(!article_slug(bad), "{bad}");
        }
    }

    #[test]
    fn pages_are_classified_by_their_first_folder() {
        assert_eq!(page_of("index.html"), (Page::Blog, None));
        assert_eq!(page_of("mi-articulo/index.html"), (Page::Article, Some("mi-articulo")));
        assert_eq!(page_of("newsletter/index.html"), (Page::Newsletter, None));
        assert_eq!(page_of("tags/index.html"), (Page::Blog, None));
        assert_eq!(page_of("archive/index.html"), (Page::Blog, None));
        assert_eq!(page_of("tags/mapas/index.html"), (Page::Blog, None));
        assert_eq!(page_of("Mayus/index.html"), (Page::Blog, None));
    }

    #[test]
    fn only_pagefinds_worker_may_fetch_and_compile_webassembly() {
        assert_eq!(policy("pagefind/pagefind-worker.js"), "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
        for other in ["pagefind/pagefind.js", "pagefind-worker.js", "x/pagefind/pagefind-worker.js", "pagefind/pagefind-worker.js.map", "pagefind/pagefind-entry.json", "img/a.svg"] {
            assert_eq!(policy(other), FILE_POLICY, "{other}");
        }
        assert_eq!(policy("first-post/index.html"), PAGE_POLICY);
    }

    #[test]
    fn entry_files_are_revalidated_and_assets_kept_briefly() {
        for fresh in ["index.html", "sitemap.xml", "index.xml", "pagefind/pagefind.js", "pagefind/pagefind-entry.json", "pagefind/pagefind-ui.css"] {
            assert_eq!(cache_control(fresh), "no-cache", "{fresh}");
        }
        for kept in ["css/main.css", "pagefind/fragment/es_1a2b.pf_fragment", "img/a.webp", "fonts/x.woff2"] {
            assert_eq!(cache_control(kept), "public, max-age=300", "{kept}");
        }
    }
}
