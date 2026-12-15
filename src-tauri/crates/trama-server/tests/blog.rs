//! `/blog/` from a temporary `TRAMA_BLOG_DIR` with two releases, switched and rolled back through `current.txt`.

use reqwest::{Method, StatusCode};
use std::path::{Path, PathBuf};
use trama_server::config::Config;
use trama_server::Running;

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
/// The site's real robots.txt.
const ROBOTS: &str = include_str!("../../../../site/public/robots.txt");

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-blog-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(path: PathBuf, body: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
}

/// A Hugo-like release whose pages name the release.
fn release(blog: &Path, id: &str, label: &str) {
    let dir = blog.join("releases").join(id);
    write(dir.join("index.html"), &format!("<!doctype html><title>Blog {label}</title>"));
    write(dir.join("first-post/index.html"), &format!("<!doctype html><title>First post {label}</title>"));
    write(dir.join("archive/index.html"), "<!doctype html><title>Archive</title>");
    write(dir.join("newsletter/index.html"), "<!doctype html><title>Newsletter</title>");
    write(dir.join("404.html"), &format!("<!doctype html><title>Not found {label}</title>"));
    write(dir.join("sitemap.xml"), "<?xml version=\"1.0\"?><urlset/>");
    write(dir.join("css/main.css"), "body{}");
    write(dir.join("pagefind/pagefind.js"), "export {}");
    write(dir.join("pagefind/pagefind-worker.js"), "self.onmessage = () => {}");
    write(dir.join("pagefind/pagefind-entry.json"), "{}");
    write(dir.join("pagefind/wasm.en.pagefind"), "wasm");
    write(dir.join("pagefind/fragment/en_1a2b.pf_fragment"), "fragment");
    write(dir.join("pagefind/index/en_3c4d.pf_index"), "index");
    write(dir.join(".hidden"), "secret");
    std::fs::create_dir_all(dir.join("empty")).unwrap();
}

fn point(blog: &Path, text: &str) {
    std::fs::write(blog.join("current.txt"), text).unwrap();
}

fn config(dir: &Path, blog: Option<PathBuf>) -> Config {
    let (viewer, site) = (dir.join("viewer"), dir.join("site"));
    write(viewer.join("index.html"), "<!doctype html><div id=\"root\">viewer</div>");
    write(site.join("index.html"), "<!doctype html><nav><a href=\"/blog/\" data-blog hidden>Blog</a></nav>");
    write(site.join("robots.txt"), ROBOTS);
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c.static_dir = Some(viewer);
    c.site_dir = Some(site);
    c.blog_dir = blog;
    c.blog_refresh_seconds = 3600;
    c
}

struct Server {
    running: Running,
    base: String,
    http: reqwest::Client,
}

impl Server {
    async fn start(dir: &Path, blog: Option<PathBuf>) -> Self {
        let running = trama_server::start(config(dir, blog), None).await.unwrap();
        let base = format!("http://{}", running.addr);
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        Self { running, base, http }
    }

    async fn send(&self, method: Method, path: &str, headers: &[(&str, &str)]) -> reqwest::Response {
        let mut req = self.http.request(method, format!("{}{path}", self.base));
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        req.send().await.unwrap()
    }

    async fn get(&self, path: &str) -> reqwest::Response {
        self.send(Method::GET, path, &[]).await
    }

    async fn text(&self, path: &str) -> (StatusCode, String) {
        let res = self.get(path).await;
        (res.status(), res.text().await.unwrap())
    }

    async fn refresh(&self) {
        self.running.app.blog.as_ref().unwrap().refresh().await;
    }
}

fn header(res: &reqwest::Response, name: &str) -> String {
    res.headers().get(name).map(|v| v.to_str().unwrap().to_string()).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn serves_the_active_release_and_switches_and_rolls_back_through_current_txt() {
    let dir = temp("switch");
    let blog = dir.join("blog");
    release(&blog, A, "A");
    release(&blog, B, "B");
    point(&blog, &format!("{A}\n"));
    let s = Server::start(&dir, Some(blog.clone())).await;

    let res = s.get("/blog/").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(header(&res, "content-type"), "text/html; charset=utf-8");
    assert_eq!(header(&res, "cache-control"), "no-cache");
    assert!(header(&res, "content-security-policy").contains("script-src 'self' 'wasm-unsafe-eval'"));
    assert_eq!(header(&res, "last-modified"), "");
    let etag_a = header(&res, "etag");
    assert!(etag_a.starts_with("\"aaaaaaaaaaaaaaaa-"), "{etag_a}");
    assert!(res.text().await.unwrap().contains("Blog A"));
    assert!(s.text("/blog/first-post/").await.1.contains("First post A"));

    point(&blog, B);
    assert!(s.text("/blog/").await.1.contains("Blog A"), "the cached release answers until the refresh");
    s.refresh().await;
    let res = s.get("/blog/").await;
    let etag_b = header(&res, "etag");
    assert!(res.text().await.unwrap().contains("Blog B"));
    assert_ne!(etag_a, etag_b);
    let cached = s.send(Method::GET, "/blog/", &[("if-none-match", etag_b.as_str())]).await;
    assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);

    point(&blog, &format!("{A}\r\n"));
    s.refresh().await;
    let res = s.send(Method::GET, "/blog/", &[("if-none-match", etag_b.as_str()), ("if-modified-since", "Fri, 01 Jan 2100 00:00:00 GMT")]).await;
    assert_eq!(res.status(), StatusCode::OK, "a rollback is not answered from the newer release's cache");
    assert!(res.text().await.unwrap().contains("Blog A"));
    s.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broken_release_or_current_txt_keeps_the_last_good_release() {
    let dir = temp("broken");
    let blog = dir.join("blog");
    release(&blog, A, "A");
    write(blog.join("releases").join(C).join("css/main.css"), "body{}");
    point(&blog, A);
    let s = Server::start(&dir, Some(blog.clone())).await;
    assert!(s.text("/blog/").await.1.contains("Blog A"));

    for (what, text) in
        [("no index.html", C.to_string()), ("a missing folder", B.to_string()), ("an invalid id", "../../etc".to_string()), ("upper case", A.to_uppercase()), ("two line breaks", format!("{A}\n\n"))]
    {
        point(&blog, &text);
        s.refresh().await;
        let (status, body) = s.text("/blog/").await;
        assert_eq!(status, StatusCode::OK, "{what}");
        assert!(body.contains("Blog A"), "{what}");
        assert!(s.text("/").await.1.contains("data-blog>"), "{what}: the homepage keeps its link");
    }

    std::fs::remove_file(blog.join("current.txt")).unwrap();
    s.refresh().await;
    assert_eq!(s.get("/blog/").await.status(), StatusCode::NOT_FOUND, "without current.txt the blog is off");
    assert!(s.text("/").await.1.contains("data-blog hidden"));
    s.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn paths_redirect_to_folders_and_never_leave_the_release() {
    let dir = temp("paths");
    let blog = dir.join("blog");
    release(&blog, A, "A");
    release(&blog, B, "B");
    write(blog.join("outside.txt"), "outside");
    #[cfg(unix)]
    std::os::unix::fs::symlink(blog.join("outside.txt"), blog.join("releases").join(A).join("link.txt")).unwrap();
    let active = blog.join("releases").join(A);
    write(active.join("releases/index.html"), "reserved");
    write(active.join(B).join("index.html"), "reserved");
    point(&blog, A);
    let s = Server::start(&dir, Some(blog.clone())).await;

    for (from, to) in [("/blog", "/blog/"), ("/blog?utm_source=x", "/blog/?utm_source=x"), ("/blog/first-post", "/blog/first-post/"), ("/blog/first-post?ref=home", "/blog/first-post/?ref=home")] {
        let res = s.get(from).await;
        assert_eq!(res.status(), StatusCode::PERMANENT_REDIRECT, "{from}");
        assert_eq!(header(&res, "location"), to, "{from}");
    }

    for (path, kind) in [
        ("/blog/sitemap.xml", "application/xml; charset=utf-8"),
        ("/blog/css/main.css", "text/css"),
        ("/blog/pagefind/pagefind.js", "text/javascript"),
        ("/blog/pagefind/pagefind-entry.json", "application/json"),
        ("/blog/pagefind/wasm.en.pagefind", "application/octet-stream"),
        ("/blog/pagefind/fragment/en_1a2b.pf_fragment", "application/octet-stream"),
        ("/blog/pagefind/index/en_3c4d.pf_index", "application/octet-stream"),
    ] {
        let res = s.get(path).await;
        assert_eq!(res.status(), StatusCode::OK, "{path}");
        assert_eq!(header(&res, "content-type"), kind, "{path}");
        assert_eq!(header(&res, "content-security-policy"), "default-src 'none'; frame-ancestors 'none'; sandbox", "{path}");
        assert_eq!(header(&res, "x-content-type-options"), "nosniff", "{path}");
    }
    let worker = s.get("/blog/pagefind/pagefind-worker.js").await;
    assert_eq!(worker.status(), StatusCode::OK);
    assert_eq!(header(&worker, "content-type"), "text/javascript");
    assert_eq!(header(&worker, "content-security-policy"), "default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'");
    assert_eq!(header(&s.get("/blog/css/main.css").await, "cache-control"), "public, max-age=300");
    assert_eq!(header(&s.get("/blog/pagefind/pagefind.js").await, "cache-control"), "no-cache");

    for path in [
        "/blog/missing/",
        "/blog/missing.html",
        "/blog/.hidden",
        "/blog/empty/",
        "/blog/empty",
        "/blog/css/",
        "/blog/..%2f..%2fcurrent.txt",
        "/blog/releases/",
        &format!("/blog/{B}/"),
        &format!("/blog/releases/{B}/index.html"),
        &format!("/blog/{B}/index.html"),
        "/blog/link.txt",
        "/blog/a//b",
        "/blog/a%00b",
    ] {
        let res = s.get(path).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
        assert_eq!(header(&res, "cache-control"), "no-store", "{path}");
        let body = res.text().await.unwrap();
        assert!(body.contains("Not found A"), "{path}: {body}");
        assert!(!body.contains("outside") && !body.contains("secret"), "{path}");
    }

    let res = s.send(Method::HEAD, "/blog/first-post/", &[]).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(res.text().await.unwrap().is_empty());
    for method in [Method::POST, Method::PUT, Method::DELETE] {
        assert_eq!(s.send(method.clone(), "/blog/", &[]).await.status(), StatusCode::METHOD_NOT_ALLOWED, "{method}");
    }
    let res = s.get("/newsletter/?ref=footer").await;
    assert_eq!((res.status(), header(&res, "location")), (StatusCode::TEMPORARY_REDIRECT, "/blog/newsletter/?ref=footer".to_string()));
    assert_eq!(s.get("/newsletter").await.status(), StatusCode::TEMPORARY_REDIRECT);
    s.running.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn an_indirect_release_root_or_index_keeps_the_last_good_release() {
    let dir = temp("indirect");
    let blog = dir.join("blog");
    release(&blog, A, "A");
    let alternate = dir.join("other");
    write(alternate.join("index.html"), "Other");
    std::os::unix::fs::symlink(&alternate, blog.join("releases").join(B)).unwrap();
    std::fs::create_dir(blog.join("releases").join(C)).unwrap();
    std::os::unix::fs::symlink(alternate.join("index.html"), blog.join("releases").join(C).join("index.html")).unwrap();
    point(&blog, A);
    let s = Server::start(&dir, Some(blog.clone())).await;
    assert!(s.text("/blog/").await.1.contains("Blog A"));
    for release in [B, C] {
        point(&blog, release);
        s.refresh().await;
        assert!(s.text("/blog/").await.1.contains("Blog A"));
    }
    s.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_homepage_links_the_blog_only_while_it_has_a_release() {
    let dir = temp("home");
    let blog = dir.join("blog");
    std::fs::create_dir_all(&blog).unwrap();
    let s = Server::start(&dir, Some(blog.clone())).await;
    s.refresh().await;
    assert!(s.text("/").await.1.contains("data-blog hidden"));
    assert_eq!(s.get("/blog/").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(s.get("/blog").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(s.get("/newsletter/").await.status(), StatusCode::NOT_FOUND);

    release(&blog, A, "A");
    point(&blog, A);
    s.refresh().await;
    let home = s.text("/").await.1;
    assert!(home.contains("<a href=\"/blog/\" data-blog>Blog</a>"), "{home}");
    s.running.stop().await;
}

const BLOG_LINES: [&str; 2] = ["Allow: /blog/", "Sitemap: https://trama.modulariot.com/blog/sitemap.xml"];

async fn robots(s: &Server) -> Vec<String> {
    let res = s.get("/robots.txt").await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(header(&res, "content-type"), "text/plain; charset=utf-8");
    assert_eq!(header(&res, "last-modified"), "");
    res.text().await.unwrap().lines().map(str::to_string).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn robots_txt_names_the_blog_only_while_it_has_a_release() {
    let site_lines: Vec<String> = ROBOTS.lines().filter(|l| !l.contains("/blog/")).map(str::to_string).collect();
    assert!(BLOG_LINES.iter().all(|l| ROBOTS.lines().any(|r| r == *l)), "the site's robots.txt names the blog");

    let s = Server::start(&temp("robots-none"), None).await;
    assert_eq!(robots(&s).await, site_lines, "without TRAMA_BLOG_DIR");
    assert_eq!(s.get("/blog/sitemap.xml").await.status(), StatusCode::NOT_FOUND);
    s.running.stop().await;

    let dir = temp("robots-blog");
    let blog = dir.join("blog");
    std::fs::create_dir_all(&blog).unwrap();
    let s = Server::start(&dir, Some(blog.clone())).await;
    assert_eq!(robots(&s).await, site_lines, "without a release");

    release(&blog, A, "A");
    point(&blog, A);
    s.refresh().await;
    assert_eq!(robots(&s).await, ROBOTS.lines().map(str::to_string).collect::<Vec<_>>(), "with a release");
    assert_eq!(s.get("/blog/sitemap.xml").await.status(), StatusCode::OK);

    std::fs::remove_file(blog.join("current.txt")).unwrap();
    s.refresh().await;
    assert_eq!(robots(&s).await, site_lines, "after the blog is turned off");
    s.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_blog_folder_the_server_answers_as_before() {
    let dir = temp("none");
    let s = Server::start(&dir, None).await;
    assert!(s.running.app.blog.is_none());
    assert!(s.text("/").await.1.contains("data-blog hidden"));
    for path in ["/blog", "/blog/", "/blog/first-post/", "/newsletter/"] {
        assert_eq!(s.get(path).await.status(), StatusCode::NOT_FOUND, "{path}");
    }
    let (status, body) = s.text("/auth/callback").await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("viewer"));
    assert!(s.text("/AAAAAAAAAAAAAAAAAAAAAA").await.1.contains("viewer"), "share pages still open the viewer");
    s.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_viewer_and_the_site_keep_their_pages_with_a_blog() {
    let dir = temp("viewer");
    let blog = dir.join("blog");
    release(&blog, A, "A");
    point(&blog, A);
    let s = Server::start(&dir, Some(blog)).await;
    assert!(s.text("/auth/callback").await.1.contains("viewer"));
    assert!(s.text("/AAAAAAAAAAAAAAAAAAAAAA").await.1.contains("viewer"));
    assert_eq!(s.get("/api/info").await.status(), StatusCode::OK);
    s.running.stop().await;
}
