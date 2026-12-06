//! `/downloads` and the release API, in process with dev auth.

use axum::body::Body;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tower::ServiceExt;
use trama_server::config::Config;
use trama_server::Running;

const TOKEN: &str = "release-token-for-tests-0123456789abcdef";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("trama-downloads-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn config(dir: &Path) -> Config {
    let mut c = Config::defaults(dir.join("data"));
    c.bind = "127.0.0.1:0".parse().unwrap();
    c.secret_key = Some("k".repeat(40));
    c.dev_auth = true;
    c
}

fn enabled(dir: &Path) -> Config {
    let token = dir.join("release-token");
    std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
    let mut c = config(dir);
    c.downloads_enabled = true;
    c.release_token_file = Some(token);
    c
}

async fn start(c: Config) -> (Running, String) {
    let running = trama_server::start(c, None).await.unwrap();
    let base = format!("http://{}", running.addr);
    (running, base)
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// A release: name → bytes, with a latest.json whose archive is in the release.
fn release(version: &str) -> Vec<(String, Vec<u8>)> {
    let dmg: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let archive = format!("Trama_{version}_universal.app.tar.gz");
    let latest = json!({
        "version": version,
        "notes": "notas",
        "pub_date": "2026-12-01T10:00:00Z",
        "platforms": { "darwin-aarch64": { "signature": "c2ln", "url": format!("https://trama.example.com/downloads/{version}/{archive}") } }
    });
    vec![
        (format!("Trama_{version}_universal.dmg"), dmg),
        (archive.clone(), b"archive".to_vec()),
        (format!("{archive}.sig"), b"c2ln".to_vec()),
        ("latest.json".into(), serde_json::to_vec(&latest).unwrap()),
    ]
}

fn manifest(files: &[(String, Vec<u8>)]) -> Value {
    json!({ "files": files.iter().map(|(n, b)| (n.clone(), json!(sha(b)))).collect::<serde_json::Map<_, _>>() })
}

struct Ci {
    http: reqwest::Client,
    base: String,
}

impl Ci {
    fn new(base: &str) -> Self {
        Self { http: reqwest::Client::new(), base: base.into() }
    }

    async fn put(&self, version: &str, name: &str, bytes: Vec<u8>, token: Option<&str>) -> StatusCode {
        let mut req = self.http.put(format!("{}/api/admin/downloads/{version}/{name}", self.base)).body(bytes);
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        req.send().await.unwrap().status()
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let res = self.http.post(format!("{}/api/admin/downloads/{path}", self.base)).bearer_auth(TOKEN).json(&body).send().await.unwrap();
        (res.status(), res.json().await.unwrap_or(Value::Null))
    }

    async fn upload_all(&self, version: &str, files: &[(String, Vec<u8>)]) {
        for (name, bytes) in files {
            assert_eq!(self.put(version, name, bytes.clone(), Some(TOKEN)).await, StatusCode::CREATED, "{name}");
        }
    }

    async fn publish(&self, version: &str) -> (StatusCode, Value) {
        let files = release(version);
        self.upload_all(version, &files).await;
        self.post(&format!("{version}/publish"), manifest(&files)).await
    }

    async fn get(&self, path: &str) -> reqwest::Response {
        reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap().get(format!("{}{path}", self.base)).send().await.unwrap()
    }
}

async fn raw(running: &Running, method: &str, uri: &str) -> (u16, String) {
    let res = trama_server::router(running.app.clone()).oneshot(axum::http::Request::builder().method(method).uri(uri).extension(axum::extract::ConnectInfo("127.0.0.1:1".parse::<std::net::SocketAddr>().unwrap())).body(Body::empty()).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let body = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&body).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn disabled_by_default_and_never_the_viewer() {
    let dir = temp("off");
    let viewer = dir.join("viewer");
    std::fs::create_dir_all(&viewer).unwrap();
    std::fs::write(viewer.join("index.html"), "<html>viewer</html>").unwrap();
    let mut c = config(&dir);
    c.static_dir = Some(viewer);
    let (running, base) = start(c).await;
    let ci = Ci::new(&base);
    for path in ["/downloads", "/downloads/", "/downloads/latest.json", "/downloads/0.1.0/Trama.dmg", "/downloads/x/y/z"] {
        let res = ci.get(path).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path}");
        assert!(!res.text().await.unwrap().contains("viewer"), "{path} is not the viewer page");
    }
    assert!(ci.get("/").await.text().await.unwrap().contains("viewer"), "the viewer still answers its own paths");
    assert_eq!(ci.get("/some/page").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(ci.put("0.1.0", "latest.json", b"{}".to_vec(), Some(TOKEN)).await, StatusCode::NOT_FOUND);
    assert!(!trama_server::ids::is_share_id("downloads"), "a share id can never be `downloads`");
    running.stop().await;

    let mut no_token = config(&dir);
    no_token.downloads_enabled = true;
    let (running, base) = start(no_token).await;
    assert_eq!(Ci::new(&base).put("0.1.0", "latest.json", b"{}".to_vec(), Some(TOKEN)).await, StatusCode::NOT_FOUND, "no token: no release API");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_bad_token_settings_at_start() {
    let dir = temp("settings");
    let mut c = enabled(&dir);
    c.downloads_enabled = false;
    assert!(trama_server::start(c, None).await.err().unwrap().contains("TRAMA_DOWNLOADS_ENABLED"));
    let c = enabled(&dir);
    std::fs::write(c.release_token_file.as_ref().unwrap(), "short").unwrap();
    assert!(trama_server::start(c, None).await.err().unwrap().contains("at least 32"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_or_missing_token_is_refused_and_audited() {
    let dir = temp("token");
    let (running, base) = start(enabled(&dir)).await;
    let ci = Ci::new(&base);
    assert_eq!(ci.put("0.1.0", "latest.json", b"{}".to_vec(), None).await, StatusCode::UNAUTHORIZED);
    assert_eq!(ci.put("0.1.0", "latest.json", b"{}".to_vec(), Some("release-token-for-tests-0123456789abcdeX")).await, StatusCode::UNAUTHORIZED);
    let res = ci.http.post(format!("{base}/api/admin/downloads/0.1.0/publish")).bearer_auth("nope").json(&json!({"files": {}})).send().await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(ci.http.get(format!("{base}/api/admin/downloads")).send().await.unwrap().status(), StatusCode::UNAUTHORIZED);
    let audit = std::fs::read_to_string(dir.join("data/downloads/audit.jsonl")).unwrap();
    assert_eq!(audit.lines().filter(|l| l.contains("\"denied\"")).count(), 4, "{audit}");
    assert!(!audit.contains(TOKEN));
    assert!(!dir.join("data/downloads/staging/0.1.0").exists());
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn publish_is_checked_and_atomic() {
    let dir = temp("publish");
    let (running, base) = start(enabled(&dir)).await;
    let ci = Ci::new(&base);
    let files = release("0.2.0");
    ci.upload_all("0.2.0", &files).await;
    assert_eq!(ci.get("/downloads/0.2.0/latest.json").await.status(), StatusCode::NOT_FOUND, "staged files are not public");

    let mut wrong = manifest(&files);
    wrong["files"]["Trama_0.2.0_universal.dmg"] = json!("0".repeat(64));
    let (status, body) = ci.post("0.2.0/publish", wrong).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("checksum_mismatch")));
    assert_eq!(body["error"]["details"]["file"], "Trama_0.2.0_universal.dmg");

    let mut short = manifest(&files);
    short["files"].as_object_mut().unwrap().remove("Trama_0.2.0_universal.app.tar.gz.sig");
    let (status, body) = ci.post("0.2.0/publish", short).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("release_incomplete")));
    assert_eq!(body["error"]["details"]["extra"], json!(["Trama_0.2.0_universal.app.tar.gz.sig"]));

    let mut missing = manifest(&files);
    missing["files"]["SHA256SUMS.txt"] = json!(sha(b"x"));
    let (status, body) = ci.post("0.2.0/publish", missing).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"]["details"]["missing"], json!(["SHA256SUMS.txt"]));
    assert_eq!(ci.get("/downloads/latest.json").await.status(), StatusCode::NOT_FOUND, "a refused publish switches nothing");

    let other = json!({ "version": "9.9.9", "platforms": { "darwin-aarch64": { "signature": "c2ln", "url": "https://x/Trama_0.2.0_universal.app.tar.gz" } } });
    let other = serde_json::to_vec(&other).unwrap();
    assert_eq!(ci.put("0.2.0", "latest.json", other.clone(), Some(TOKEN)).await, StatusCode::CREATED);
    let mut swapped = manifest(&files);
    swapped["files"]["latest.json"] = json!(sha(&other));
    let (status, body) = ci.post("0.2.0/publish", swapped).await;
    assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("release_incomplete")), "latest.json of another version");
    ci.upload_all("0.2.0", &files[3..]).await;

    let (status, body) = ci.post("0.2.0/publish", manifest(&files)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 4);

    assert_eq!(ci.put("0.2.0", "notes.md", b"x".to_vec(), Some(TOKEN)).await, StatusCode::CONFLICT, "a published version is closed");
    let (status, _) = ci.post("0.2.0/publish", manifest(&files)).await;
    assert_eq!(status, StatusCode::CONFLICT);

    let latest = ci.get("/downloads/latest.json").await;
    assert_eq!(latest.status(), StatusCode::OK);
    assert_eq!(latest.headers()["cache-control"], "no-cache");
    assert_eq!(latest.headers()["content-type"], "application/json");
    assert!(latest.headers().get("last-modified").is_none());
    let etag = latest.headers()["etag"].to_str().unwrap().to_string();
    assert_eq!(etag, format!("\"{}\"", sha(&files[3].1)));
    assert_eq!(latest.bytes().await.unwrap().as_ref(), files[3].1.as_slice());
    let cached = ci.http.get(format!("{base}/downloads/latest.json")).header("if-none-match", &etag).send().await.unwrap();
    assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);

    let (dmg_name, dmg) = &files[0];
    let full = ci.get(&format!("/downloads/0.2.0/{dmg_name}")).await;
    assert_eq!(full.status(), StatusCode::OK);
    let h = full.headers();
    assert_eq!(h["content-type"], "application/x-apple-diskimage");
    assert_eq!(h["content-length"], dmg.len().to_string().as_str());
    assert_eq!(h["cache-control"], "public, max-age=31536000, immutable");
    assert_eq!(h["content-disposition"], format!("attachment; filename=\"{dmg_name}\"").as_str());
    assert_eq!(h["accept-ranges"], "bytes");
    assert!(h.get("last-modified").is_some());
    assert!(h.get("access-control-allow-origin").is_none());

    let part = ci.http.get(format!("{base}/downloads/0.2.0/{dmg_name}")).header("range", "bytes=1000-1999").send().await.unwrap();
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers()["content-range"], format!("bytes 1000-1999/{}", dmg.len()).as_str());
    assert_eq!(part.bytes().await.unwrap().as_ref(), &dmg[1000..2000]);
    let past = ci.http.get(format!("{base}/downloads/0.2.0/{dmg_name}")).header("range", "bytes=999999999-").send().await.unwrap();
    assert_eq!(past.status(), StatusCode::RANGE_NOT_SATISFIABLE);

    let head = ci.http.request(Method::HEAD, format!("{base}/downloads/0.2.0/{dmg_name}")).send().await.unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(head.headers()["content-length"], dmg.len().to_string().as_str());
    assert!(head.bytes().await.unwrap().is_empty());

    let alias = ci.get("/downloads/Trama-latest.dmg").await;
    assert_eq!(alias.status(), StatusCode::FOUND);
    assert_eq!(alias.headers()["location"], format!("/downloads/0.2.0/{dmg_name}").as_str());
    assert_eq!(alias.headers()["cache-control"], "no-cache");

    let sig = ci.get("/downloads/0.2.0/Trama_0.2.0_universal.app.tar.gz.sig").await;
    assert_eq!(sig.headers()["content-type"], "text/plain; charset=utf-8");
    assert!(sig.headers().get("content-disposition").is_none());
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn publishes_an_unsigned_release_of_the_three_systems() {
    let dir = temp("unsigned");
    let (running, base) = start(enabled(&dir)).await;
    let ci = Ci::new(&base);
    let latest = json!({ "version": "0.3.0", "notes": "", "pub_date": "2026-12-06T10:00:00Z", "platforms": {} });
    let files: Vec<(String, Vec<u8>)> = vec![
        ("Trama_0.3.0_universal.dmg".into(), b"dmg".to_vec()),
        ("Trama_0.3.0_x64-setup.exe".into(), b"exe".to_vec()),
        ("Trama_0.3.0_x64_en-US.msi".into(), b"msi".to_vec()),
        ("Trama_0.3.0_amd64.AppImage".into(), b"appimage".to_vec()),
        ("Trama_0.3.0_amd64.deb".into(), b"deb".to_vec()),
        ("Trama_0.3.0_x86_64.rpm".into(), b"rpm".to_vec()),
        ("latest.json".into(), serde_json::to_vec(&latest).unwrap()),
    ];
    ci.upload_all("0.3.0", &files).await;
    let (status, body) = ci.post("0.3.0/publish", manifest(&files)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for (name, mime) in [
        ("Trama_0.3.0_x64-setup.exe", "application/vnd.microsoft.portable-executable"),
        ("Trama_0.3.0_x64_en-US.msi", "application/x-msi"),
        ("Trama_0.3.0_amd64.AppImage", "application/vnd.appimage"),
        ("Trama_0.3.0_amd64.deb", "application/vnd.debian.binary-package"),
        ("Trama_0.3.0_x86_64.rpm", "application/x-rpm"),
    ] {
        let res = ci.get(&format!("/downloads/0.3.0/{name}")).await;
        assert_eq!(res.status(), StatusCode::OK, "{name}");
        assert_eq!(res.headers()["content-type"], mime, "{name}");
        assert_eq!(res.headers()["content-disposition"], format!("attachment; filename=\"{name}\"").as_str());
    }
    for (alias, file) in [
        ("Trama-latest.dmg", "Trama_0.3.0_universal.dmg"),
        ("Trama-latest-setup.exe", "Trama_0.3.0_x64-setup.exe"),
        ("Trama-latest.msi", "Trama_0.3.0_x64_en-US.msi"),
        ("Trama-latest.AppImage", "Trama_0.3.0_amd64.AppImage"),
        ("Trama-latest.deb", "Trama_0.3.0_amd64.deb"),
        ("Trama-latest.rpm", "Trama_0.3.0_x86_64.rpm"),
    ] {
        let res = ci.get(&format!("/downloads/{alias}")).await;
        assert_eq!(res.status(), StatusCode::FOUND, "{alias}");
        assert_eq!(res.headers()["location"], format!("/downloads/0.3.0/{file}").as_str());
    }
    assert_eq!(ci.get("/downloads/Trama-latest.zip").await.status(), StatusCode::NOT_FOUND);
    let manifest: Value = ci.get("/downloads/latest.json").await.json().await.unwrap();
    assert_eq!(manifest["platforms"], json!({}));
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_release_without_an_alias_file_answers_404() {
    let dir = temp("noalias");
    let (running, base) = start(enabled(&dir)).await;
    let ci = Ci::new(&base);
    assert_eq!(ci.publish("0.2.0").await.0, StatusCode::OK);
    assert_eq!(ci.get("/downloads/Trama-latest.AppImage").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(ci.get("/downloads/Trama-latest.dmg").await.status(), StatusCode::FOUND);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn paths_outside_the_published_files_are_not_served() {
    let dir = temp("paths");
    let (running, base) = start(enabled(&dir)).await;
    let ci = Ci::new(&base);
    let (status, _) = ci.publish("0.1.0").await;
    assert_eq!(status, StatusCode::OK);
    std::fs::write(dir.join("data/downloads/versions/0.1.0/.hidden.dmg"), "x").unwrap();
    std::fs::write(dir.join("data/downloads/versions/0.1.0/extra.dmg"), "x").unwrap();
    ci.upload_all("0.1.1", &release("0.1.1")).await;
    for uri in [
        "/downloads/..%2Fsharing.db",
        "/downloads/../sharing.db",
        "/downloads/%2e%2e/%2e%2e/sharing.db",
        "/downloads/0.1.0/..%2F..%2F..%2Fsharing.db",
        "/downloads/0.1.0/manifest.json",
        "/downloads/0.1.0/.hidden.dmg",
        "/downloads/0.1.0/extra.dmg",
        "/downloads/current.json",
        "/downloads/audit.jsonl",
        "/downloads/versions/0.1.0/latest.json",
        "/downloads/staging/0.1.1/latest.json",
        "/downloads/0.1.1/latest.json",
        "/downloads/0.1.0/Trama_0.1.0_universal.dmg/x",
        "/downloads/0.1.0//Trama_0.1.0_universal.dmg",
        "/downloads/0.1.0/Trama_0.1.0_universal.dmg%00",
    ] {
        let (status, body) = raw(&running, "GET", uri).await;
        assert_eq!(status, 404, "{uri}: {body}");
    }
    assert_eq!(raw(&running, "GET", "/downloads/0.1.0/Trama_0.1.0_universal.dmg").await.0, 200);
    for name in ["..%2Fx.dmg", ".env", "x.bat", "x.dmg.sig", "manifest.json", "index.html"] {
        assert_eq!(ci.put("0.1.2", name, b"x".to_vec(), Some(TOKEN)).await, StatusCode::BAD_REQUEST, "{name}");
    }
    assert_eq!(ci.put("..", "x.dmg", b"x".to_vec(), Some(TOKEN)).await.as_u16() / 100, 4);
    assert_eq!(ci.put("latest", "x.dmg", b"x".to_vec(), Some(TOKEN)).await, StatusCode::BAD_REQUEST);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn size_caps_stop_uploads_and_leave_no_partial_file() {
    let dir = temp("caps");
    let mut c = enabled(&dir);
    c.downloads_max_file_mb = 1;
    c.downloads_max_version_mb = 2;
    let (running, base) = start(c).await;
    let ci = Ci::new(&base);
    let mb = 1024 * 1024;
    let res = ci.http.put(format!("{base}/api/admin/downloads/0.1.0/a.dmg")).bearer_auth(TOKEN).body(vec![0u8; mb + 1]).send().await;
    assert!(res.map(|r| r.status() == StatusCode::PAYLOAD_TOO_LARGE).unwrap_or(true), "the server may reset the connection before the client sends the whole body");
    let stream = futures_util::stream::iter((0..20).map(|_| Ok::<_, std::io::Error>(vec![0u8; 100_000])));
    let res = ci.http.put(format!("{base}/api/admin/downloads/0.1.0/b.dmg")).bearer_auth(TOKEN).body(reqwest::Body::wrap_stream(stream)).send().await;
    assert!(res.map(|r| r.status() == StatusCode::PAYLOAD_TOO_LARGE).unwrap_or(true), "a streamed body without length is cut at the cap");
    assert_eq!(ci.put("0.1.0", "a.dmg", vec![0; mb], Some(TOKEN)).await, StatusCode::CREATED);
    assert_eq!(ci.put("0.1.0", "b.dmg", vec![0; mb], Some(TOKEN)).await, StatusCode::CREATED);
    assert_eq!(ci.put("0.1.0", "c.dmg", vec![0; 10], Some(TOKEN)).await, StatusCode::PAYLOAD_TOO_LARGE, "the version is full");
    assert_eq!(ci.put("0.1.0", "b.dmg", vec![1; mb], Some(TOKEN)).await, StatusCode::CREATED, "a file can be uploaded again");
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(std::fs::read_dir(dir.join("data/downloads/incoming")).unwrap().count(), 0);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn keeps_the_newest_versions_and_promotes_an_older_one() {
    let dir = temp("retention");
    let mut c = enabled(&dir);
    c.downloads_keep_versions = 2;
    c.release_requests_per_minute = 1000;
    let (running, base) = start(c).await;
    let ci = Ci::new(&base);
    for v in ["0.1.0", "0.1.1"] {
        assert_eq!(ci.publish(v).await.0, StatusCode::OK);
    }
    let (status, body) = ci.publish("0.1.2").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["removed"], json!(["0.1.0"]));
    assert_eq!(ci.get("/downloads/0.1.0/latest.json").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(ci.get("/downloads/0.1.1/Trama_0.1.1_universal.dmg").await.status(), StatusCode::OK);

    let (status, body) = ci.post("0.1.1/promote", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({ "current": "0.1.1", "previous": "0.1.2" }));
    let latest: Value = ci.get("/downloads/latest.json").await.json().await.unwrap();
    assert_eq!(latest["version"], "0.1.1");
    assert_eq!(ci.get("/downloads/Trama-latest.dmg").await.headers()["location"], "/downloads/0.1.1/Trama_0.1.1_universal.dmg");
    assert_eq!(ci.post("0.1.0/promote", json!({})).await.0, StatusCode::NOT_FOUND);

    let listed: Value = ci.http.get(format!("{base}/api/admin/downloads")).bearer_auth(TOKEN).send().await.unwrap().json().await.unwrap();
    assert_eq!(listed["current"], "0.1.1");
    assert_eq!(listed["versions"].as_array().unwrap().iter().map(|v| v["version"].clone()).collect::<Vec<_>>(), vec![json!("0.1.2"), json!("0.1.1")]);

    let (_, body) = ci.publish("0.1.3").await;
    assert_eq!(body["removed"], json!(["0.1.1"]), "the current version moved to 0.1.3");
    let audit = std::fs::read_to_string(dir.join("data/downloads/audit.jsonl")).unwrap();
    assert!(audit.contains("\"promote\"") && audit.matches("\"publish\"").count() == 4);
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_release_api_has_its_own_rate_limit() {
    let dir = temp("rate");
    let mut c = enabled(&dir);
    c.release_requests_per_minute = 2;
    let (running, base) = start(c).await;
    let ci = Ci::new(&base);
    assert_eq!(ci.put("0.1.0", "a.dmg", b"x".to_vec(), None).await, StatusCode::UNAUTHORIZED);
    assert_eq!(ci.put("0.1.0", "a.dmg", b"x".to_vec(), None).await, StatusCode::UNAUTHORIZED);
    assert_eq!(ci.put("0.1.0", "a.dmg", b"x".to_vec(), Some(TOKEN)).await, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(ci.get("/healthz").await.status(), StatusCode::OK, "the rest of the server is not affected");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}
