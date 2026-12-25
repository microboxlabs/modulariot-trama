//! Site statistics: the JSON log lines with target `trama_web`, read from a JSON subscriber as in production.

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use trama_server::config::Config;
use trama_server::Running;

const TOKEN: &str = "release-token-for-tests-0123456789abcdef";
const RELEASE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BROWSER: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

#[derive(Clone)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The process-wide JSON log. Tests hold the returned guard so their lines do not mix.
async fn log() -> (Log, tokio::sync::MutexGuard<'static, ()>) {
    static LOG: OnceLock<Log> = OnceLock::new();
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let turn = TURN.lock().await;
    let log = LOG
        .get_or_init(|| {
            let log = Log(Arc::default());
            let writer = log.clone();
            let subscriber = tracing_subscriber::fmt().json().with_max_level(tracing::Level::INFO).with_writer(move || writer.clone()).finish();
            tracing::subscriber::set_global_default(subscriber).unwrap();
            log
        })
        .clone();
    log.0.lock().unwrap().clear();
    (log, turn)
}

impl Log {
    /// The raw `trama_web` lines.
    fn lines(&self) -> Vec<String> {
        let text = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        text.lines().filter(|l| serde_json::from_str::<Value>(l).is_ok_and(|v| v["target"] == "trama_web")).map(str::to_string).collect()
    }

    /// The `fields` of each `trama_web` line, without the message.
    fn events(&self) -> Vec<Value> {
        self.lines()
            .iter()
            .map(|l| {
                let mut v: Value = serde_json::from_str(l).unwrap();
                assert_eq!(v["fields"]["message"], "web event", "{l}");
                v["fields"].as_object_mut().unwrap().remove("message");
                v["fields"].take()
            })
            .collect()
    }
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-web-stats-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn config(dir: &Path) -> Config {
    let (viewer, site) = (dir.join("viewer"), dir.join("site"));
    std::fs::create_dir_all(&viewer).unwrap();
    std::fs::create_dir_all(&site).unwrap();
    std::fs::write(viewer.join("index.html"), "<!doctype html><div id=\"root\"></div>").unwrap();
    for page in ["index.html", "download.html", "telemetry.html", "payment.html"] {
        std::fs::write(site.join(page), format!("<!doctype html><title>{page}</title>")).unwrap();
    }
    let token = dir.join("release-token");
    std::fs::write(&token, TOKEN).unwrap();
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c.static_dir = Some(viewer);
    c.site_dir = Some(site);
    c.public_base_url = "https://trama.example.com".into();
    c.downloads_enabled = true;
    c.release_token_file = Some(token);
    let blog = dir.join("blog");
    let release = blog.join("releases").join(RELEASE);
    for page in ["", "first-post/", "archive/", "tags/", "newsletter/"] {
        std::fs::create_dir_all(release.join(page)).unwrap();
        std::fs::write(release.join(page).join("index.html"), format!("<!doctype html><title>{page}</title>")).unwrap();
    }
    std::fs::write(blog.join("current.txt"), RELEASE).unwrap();
    c.blog_dir = Some(blog);
    c
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

struct Site {
    running: Running,
    base: String,
    http: reqwest::Client,
}

impl Site {
    async fn start(name: &str) -> Self {
        Self::start_with(name, |_| {}).await
    }

    async fn start_with(name: &str, change: impl FnOnce(&mut Config)) -> Self {
        let mut c = config(&temp(name));
        change(&mut c);
        let running = trama_server::start(c, None).await.unwrap();
        running.app.blog.as_ref().unwrap().refresh().await;
        let base = format!("http://{}", running.addr);
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        Self { running, base, http }
    }

    async fn publish(&self) {
        let archive = "Trama_0.3.0_universal.app.tar.gz";
        let latest = json!({
            "version": "0.3.0",
            "pub_date": "2026-12-06T10:00:00Z",
            "platforms": { "darwin-universal": { "signature": "c2ln", "url": format!("https://trama.example.com/downloads/0.3.0/{archive}") } }
        });
        let files: Vec<(String, Vec<u8>)> = vec![
            ("Trama_0.3.0_universal.dmg".into(), b"dmg-bytes-0123456789".to_vec()),
            ("Trama_0.3.0_x64-setup.exe".into(), b"exe".to_vec()),
            ("Trama_0.3.0_x64-setup.exe.sig".into(), b"c2ln".to_vec()),
            ("Trama_0.3.0_amd64.AppImage".into(), b"appimage".to_vec()),
            (archive.into(), b"archive".to_vec()),
            (format!("{archive}.sig"), b"c2ln".to_vec()),
            ("latest.json".into(), serde_json::to_vec(&latest).unwrap()),
        ];
        for (name, bytes) in &files {
            let res = self.http.put(format!("{}/api/admin/downloads/0.3.0/{name}", self.base)).bearer_auth(TOKEN).body(bytes.clone()).send().await.unwrap();
            assert_eq!(res.status(), StatusCode::CREATED, "{name}");
        }
        let manifest = json!({ "files": files.iter().map(|(n, b)| (n.clone(), json!(sha(b)))).collect::<serde_json::Map<_, _>>() });
        let res = self.http.post(format!("{}/api/admin/downloads/0.3.0/publish", self.base)).bearer_auth(TOKEN).json(&manifest).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    /// A request with a browser's user agent and `headers` on top.
    async fn send(&self, method: Method, path: &str, headers: &[(&str, &str)]) -> reqwest::Response {
        let mut h = HeaderMap::new();
        h.insert("user-agent", HeaderValue::from_static(BROWSER));
        for (k, v) in headers {
            h.insert(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        self.http.request(method, format!("{}{path}", self.base)).headers(h).send().await.unwrap()
    }

    async fn get(&self, path: &str, headers: &[(&str, &str)]) -> reqwest::Response {
        self.send(Method::GET, path, headers).await
    }

    async fn beta(&self, body: Value, headers: &[(&str, &str)]) -> StatusCode {
        let mut h = HeaderMap::new();
        h.insert("user-agent", HeaderValue::from_static(BROWSER));
        for (k, v) in headers {
            h.insert(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        self.http.post(format!("{}/api/beta-requests", self.base)).headers(h).json(&body).send().await.unwrap().status()
    }
}

fn cookie(res: &reqwest::Response) -> Option<String> {
    res.headers().get("set-cookie").map(|v| v.to_str().unwrap().to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn page_views_name_the_page_and_the_origin() {
    let (log, _turn) = log().await;
    let site = Site::start("pages").await;
    let own = format!("{}/", site.base);

    let res = site.get("/?utm_source=private-campaign", &[("referer", "https://www.google.com/search?q=private+words")]).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(cookie(&res).as_deref(), Some("trama_origin=google; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax; Secure"));
    assert_eq!(res.headers()["cache-control"], "private, no-cache");
    for (referer, origin) in [
        ("https://www.google.cl/", "google"),
        ("https://google.com/", "google"),
        ("https://www.bing.com/search?q=x", "bing"),
        ("https://google.example.org/", "referral"),
        ("https://foo.bing.example.com/", "referral"),
        ("https://news.example.org/post", "referral"),
        ("android-app://com.google.android.googlequicksearchbox/", "google"),
        ("android-app://com.google.android.gm/", "referral"),
    ] {
        let res = site.get("/", &[("referer", referer)]).await;
        assert_eq!(cookie(&res), Some(format!("trama_origin={origin}; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax; Secure")), "{referer}");
    }

    let res = site.get("/download.html", &[("cookie", "trama_origin=google")]).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(cookie(&res), None, "a visit within the site keeps the cookie as it is");
    assert_eq!(res.headers()["cache-control"], "no-cache");
    site.get("/telemetry.html", &[("referer", own.as_str()), ("cookie", "trama_origin=bing")]).await;
    site.get("/telemetry.html", &[]).await;
    site.get("/download.html", &[("cookie", "trama_origin=1f2e3d")]).await;

    for (path, headers) in [
        ("/", vec![("dnt", "1"), ("referer", "https://www.google.com/")]),
        ("/", vec![("sec-gpc", "1"), ("referer", "https://www.google.com/")]),
        ("/", vec![("user-agent", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")]),
        ("/", vec![("user-agent", "curl/8.5.0")]),
        ("/download.html", vec![("sec-purpose", "prefetch")]),
        ("/payment.html", vec![]),
        ("/missing.html", vec![]),
        ("/descargar.html", vec![]),
        ("/telemetria.html", vec![]),
        ("/AAAAAAAAAAAAAAAAAAAAAA", vec![]),
    ] {
        let res = site.get(path, &headers).await;
        assert_eq!(cookie(&res), None, "{path} {headers:?}");
    }
    let res = site.send(Method::HEAD, "/", &[("referer", "https://www.google.com/")]).await;
    assert_eq!(cookie(&res), None, "HEAD");

    let view = |origin: &str, page: &str| json!({ "web_event": "page_view", "origin": origin, "page": page });
    assert_eq!(
        log.events(),
        vec![
            view("google", "home"),
            view("google", "home"),
            view("google", "home"),
            view("bing", "home"),
            view("referral", "home"),
            view("referral", "home"),
            view("referral", "home"),
            view("google", "home"),
            view("referral", "home"),
            view("google", "download"),
            view("bing", "telemetry"),
            view("direct", "telemetry"),
            view("direct", "download"),
        ]
    );
    for line in log.lines() {
        for private in ["private", "utm_source", "127.0.0.1", "Safari", "trama.example.com", "example.org", "search?q"] {
            assert!(!line.contains(private), "{private} in {line}");
        }
    }
    site.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_counts_once_per_full_installer_answer() {
    let (log, _turn) = log().await;
    let site = Site::start("downloads").await;
    site.publish().await;
    log.0.lock().unwrap().clear();

    let dmg = "/downloads/0.3.0/Trama_0.3.0_universal.dmg";
    let res = site.get(dmg, &[("cookie", "trama_origin=google")]).await;
    assert_eq!(res.status(), StatusCode::OK);
    let etag = res.headers()["etag"].to_str().unwrap().to_string();
    assert_eq!(site.get("/downloads/0.3.0/Trama_0.3.0_x64-setup.exe", &[("referer", "https://www.bing.com/")]).await.status(), StatusCode::OK);
    assert_eq!(site.get("/downloads/0.3.0/Trama_0.3.0_amd64.AppImage", &[]).await.status(), StatusCode::OK);

    type Request<'a> = (Method, &'a str, Vec<(&'a str, &'a str)>, StatusCode);
    let skipped: Vec<Request> = vec![
        (Method::HEAD, dmg, vec![], StatusCode::OK),
        (Method::GET, dmg, vec![("range", "bytes=4-")], StatusCode::PARTIAL_CONTENT),
        (Method::GET, dmg, vec![("if-none-match", etag.as_str())], StatusCode::NOT_MODIFIED),
        (Method::GET, dmg, vec![("dnt", "1")], StatusCode::OK),
        (Method::GET, dmg, vec![("sec-gpc", "1")], StatusCode::OK),
        (Method::GET, "/downloads/Trama-latest.dmg", vec![], StatusCode::FOUND),
        (Method::GET, "/downloads/0.3.0/Trama_0.3.0_x64-setup.exe", vec![("user-agent", "tauri-updater/2.14.1")], StatusCode::OK),
        (Method::GET, "/downloads/0.3.0/Trama_0.3.0_x64-setup.exe.sig", vec![], StatusCode::OK),
        (Method::GET, "/downloads/0.3.0/Trama_0.3.0_universal.app.tar.gz", vec![], StatusCode::OK),
        (Method::GET, "/downloads/latest.json", vec![], StatusCode::OK),
        (Method::GET, "/downloads/0.3.0/Trama_0.3.0_amd64.deb", vec![], StatusCode::NOT_FOUND),
        (Method::GET, "/downloads/9.9.9/Trama_9.9.9_universal.dmg", vec![], StatusCode::NOT_FOUND),
    ];
    for (method, path, headers, status) in skipped {
        assert_eq!(site.send(method.clone(), path, &headers).await.status(), status, "{method} {path} {headers:?}");
    }

    let start = |origin: &str, platform: &str, package: &str| json!({ "web_event": "download_start", "origin": origin, "platform": platform, "package": package });
    assert_eq!(log.events(), vec![start("google", "macos", "dmg"), start("bing", "windows", "exe"), start("direct", "linux", "appimage")]);
    site.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_beta_request_counts_only_when_it_is_new() {
    let (log, _turn) = log().await;
    let site = Site::start("beta").await;
    let form = |email: &str| json!({ "email": email, "name": "Ana", "company": "Acme", "use": "Tableros" });

    assert_eq!(site.beta(form("ana@example.com"), &[("cookie", "trama_origin=bing")]).await, StatusCode::ACCEPTED);
    assert_eq!(site.beta(form("ana@example.com"), &[("cookie", "trama_origin=bing")]).await, StatusCode::ACCEPTED);
    let mut spam = form("bot@example.com");
    spam["website"] = "https://spam.example.com".into();
    assert_eq!(site.beta(spam, &[]).await, StatusCode::ACCEPTED);
    assert_eq!(site.beta(json!({ "email": "sin-arroba", "name": "Ana" }), &[]).await, StatusCode::BAD_REQUEST);
    assert_eq!(site.beta(form("gpc@example.com"), &[("sec-gpc", "1")]).await, StatusCode::ACCEPTED);
    assert_eq!(site.running.app.db.beta_request_count().unwrap(), 2);

    assert_eq!(log.events(), vec![json!({ "web_event": "beta_request", "origin": "bing" })]);
    for line in log.lines() {
        for private in ["ana@example.com", "Ana", "Acme", "Tableros", "127.0.0.1"] {
            assert!(!line.contains(private), "{private} in {line}");
        }
    }
    site.running.stop().await;
}

fn cookies(res: &reqwest::Response) -> Vec<String> {
    res.headers().get_all("set-cookie").iter().map(|v| v.to_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn blog_views_name_the_article_and_set_its_cookie() {
    let (log, _turn) = log().await;
    let site = Site::start("blog").await;

    let res = site.get("/blog/first-post/?utm_source=private-campaign", &[("referer", "https://www.google.com/search?q=private")]).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(
        cookies(&res),
        vec!["trama_origin=google; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax; Secure".to_string(), "trama_article=first-post; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax; Secure".to_string()]
    );
    assert_eq!(res.headers()["cache-control"], "private, no-cache");
    let res = site.get("/blog/", &[("cookie", "trama_origin=google")]).await;
    assert!(cookies(&res).is_empty());
    for path in ["/blog/archive/", "/blog/tags/", "/blog/newsletter/"] {
        assert!(cookies(&site.get(path, &[]).await).is_empty(), "{path}");
    }
    for headers in [vec![("dnt", "1")], vec![("sec-gpc", "1")], vec![("user-agent", "curl/8.5.0")]] {
        assert!(cookies(&site.get("/blog/first-post/", &headers).await).is_empty(), "{headers:?}");
    }
    assert_eq!(site.get("/blog/missing/", &[]).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(site.send(Method::HEAD, "/blog/first-post/", &[]).await.status(), StatusCode::OK);

    let view = |origin: &str, page: &str| json!({ "web_event": "page_view", "origin": origin, "page": page });
    let mut article = view("google", "article");
    article["article"] = "first-post".into();
    assert_eq!(log.events(), vec![article, view("google", "blog"), view("direct", "blog"), view("direct", "blog"), view("direct", "newsletter")]);
    for line in log.lines() {
        for private in ["private", "utm_source", "127.0.0.1", "Safari"] {
            assert!(!line.contains(private), "{private} in {line}");
        }
    }
    site.running.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn downloads_and_beta_requests_name_the_article_read_before() {
    let (log, _turn) = log().await;
    let site = Site::start("article-conversions").await;
    site.publish().await;
    log.0.lock().unwrap().clear();

    let dmg = "/downloads/0.3.0/Trama_0.3.0_universal.dmg";
    for cookie in ["trama_origin=bing; trama_article=first-post", "trama_article=archive", "trama_article=missing-post", "trama_article=../first-post", "trama_article=First-Post"] {
        assert_eq!(site.get(dmg, &[("cookie", cookie)]).await.status(), StatusCode::OK, "{cookie}");
    }
    let form = |email: &str| json!({ "email": email, "name": "Ana" });
    assert_eq!(site.beta(form("ana@example.com"), &[("cookie", "trama_article=first-post")]).await, StatusCode::ACCEPTED);
    assert_eq!(site.beta(form("gpc@example.com"), &[("cookie", "trama_article=first-post"), ("sec-gpc", "1")]).await, StatusCode::ACCEPTED);

    let start = |origin: &str| json!({ "web_event": "download_start", "origin": origin, "platform": "macos", "package": "dmg" });
    let mut from_article = start("bing");
    from_article["article"] = "first-post".into();
    assert_eq!(
        log.events(),
        vec![from_article, start("direct"), start("direct"), start("direct"), start("direct"), json!({ "web_event": "beta_request", "origin": "direct", "article": "first-post" })]
    );
    site.running.stop().await;
}

/// A Resend that accepts every mail and knows no contact.
async fn fake_resend() -> (String, Arc<Mutex<Vec<Value>>>) {
    use axum::routing::{get, post};
    let mails: Arc<Mutex<Vec<Value>>> = Arc::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let sent = mails.clone();
    let app = axum::Router::new()
        .route(
            "/emails",
            post(move |axum::Json(body): axum::Json<Value>| {
                let sent = sent.clone();
                async move {
                    sent.lock().unwrap().push(body);
                    axum::Json(json!({ "id": "e" }))
                }
            }),
        )
        .route("/contacts/{email}", get(|| async { (axum::http::StatusCode::NOT_FOUND, axum::Json(json!({}))) }))
        .route("/contacts", post(|| async { axum::Json(json!({ "object": "contact", "id": "c" })) }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, mails)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_subscription_is_counted_with_its_article_and_no_address_or_token_is_logged() {
    let (log, _turn) = log().await;
    let (url, mails) = fake_resend().await;
    let site = Site::start_with("newsletter", |c| {
        c.resend_api_key = Some("re_test_key_0123456789".to_string().into());
        c.mail_from = Some("Trama <no-reply@example.com>".into());
        c.resend_url = url;
        c.newsletter_segment_id = Some("segment-1".into());
    })
    .await;
    let subscribe = |email: &str, headers: Vec<(&'static str, &'static str)>| {
        let mut h = HeaderMap::new();
        h.insert("user-agent", HeaderValue::from_static(BROWSER));
        for (k, v) in headers {
            h.insert(HeaderName::from_static(k), HeaderValue::from_static(v));
        }
        site.http.post(format!("{}/api/newsletter/subscribe", site.base)).headers(h).json(&json!({ "email": email })).send()
    };
    let reader = vec![("cookie", "trama_origin=google; trama_article=first-post")];
    assert_eq!(subscribe("lector@example.com", reader.clone()).await.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(subscribe("lector@example.com", reader).await.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(subscribe("privado@example.com", vec![("dnt", "1"), ("cookie", "trama_article=first-post")]).await.unwrap().status(), StatusCode::ACCEPTED);

    let mailed_token = |email: &'static str| {
        let mails = &mails;
        async move {
            for _ in 0..200 {
                if let Some(m) = mails.lock().unwrap().iter().find(|m| m["to"][0] == email) {
                    let text = m["text"].as_str().unwrap();
                    let at = text.find("token=").unwrap() + "token=".len();
                    return text[at..at + 44].to_string();
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            panic!("no link from the simulated mailer");
        }
    };
    let token = mailed_token("lector@example.com").await;
    assert_eq!(reqwest::get(format!("{}/newsletter/confirm?token={token}", site.base)).await.unwrap().status(), StatusCode::OK);
    let res = site.http.post(format!("{}/newsletter/confirm", site.base)).form(&[("token", token.as_str())]).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    for (email, header) in [("dnt@example.com", "dnt"), ("gpc@example.com", "sec-gpc")] {
        assert_eq!(subscribe(email, vec![("cookie", "trama_origin=google; trama_article=first-post")]).await.unwrap().status(), StatusCode::ACCEPTED);
        let opted_out = mailed_token(email).await;
        let res = site.http.post(format!("{}/newsletter/confirm", site.base)).header(header, "1").form(&[("token", opted_out.as_str())]).send().await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    let event = |name: &str| json!({ "web_event": name, "origin": "google", "article": "first-post" });
    assert_eq!(log.events(), vec![event("newsletter_request"), event("newsletter_confirm"), event("newsletter_request"), event("newsletter_request")]);
    let all = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    for private in ["lector@example.com", "privado@example.com", "dnt@example.com", "gpc@example.com", "lector", token.as_str(), "re_test_key"] {
        assert!(!all.contains(private), "{private} in the log");
    }
    assert!(all.contains("/newsletter/confirm"), "the request span names the path without the query");
    site.running.stop().await;
}
