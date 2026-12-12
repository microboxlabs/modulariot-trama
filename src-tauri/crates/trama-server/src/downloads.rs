//! Desktop installers and updater files under `/downloads/`, uploaded by CI with a release token.
//! See SHARING.md, Downloads.

use crate::client_ip::Proxies;
use crate::config::Config;
use crate::App;
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io;
use std::net::SocketAddr;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use subtle::ConstantTimeEq;
use tokio::io::AsyncWriteExt;
use tower::ServiceExt;
use tower_http::services::ServeFile;

pub const ALIAS: &str = "Trama-latest.dmg";
/// `/downloads/<alias>` redirects to the current version's file with this ending.
const ALIASES: [(&str, &str); 6] = [
    (ALIAS, ".dmg"),
    ("Trama-latest-setup.exe", "-setup.exe"),
    ("Trama-latest.msi", ".msi"),
    ("Trama-latest.AppImage", ".AppImage"),
    ("Trama-latest.deb", ".deb"),
    ("Trama-latest.rpm", ".rpm"),
];
/// Files the updater installs, and so may carry a `.sig`.
const SIGNED: [&str; 7] = [".tar.gz", ".zip", ".exe", ".msi", ".AppImage", ".deb", ".rpm"];
pub const MIN_TOKEN_LENGTH: usize = 32;
const MAX_PUBLISH_BODY: usize = 64 * 1024;
const MAX_FILES: usize = 32;
const STALE_STAGING: Duration = Duration::from_secs(24 * 3600);
const IMMUTABLE: &str = "public, max-age=31536000, immutable";

pub struct Downloads {
    root: PathBuf,
    token: Option<[u8; 32]>,
    max_file: u64,
    max_version: u64,
    keep: usize,
    lock: tokio::sync::Mutex<()>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Published {
    version: String,
    published_at: String,
    files: BTreeMap<String, Entry>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Entry {
    sha256: String,
    size: u64,
}

#[derive(Serialize, Deserialize)]
struct Current {
    version: String,
    installer: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublishRequest {
    files: BTreeMap<String, String>,
}

fn fail(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "error": { "code": code, "message": message } }))).into_response()
}

fn fail_with(status: StatusCode, code: &str, message: &str, details: Value) -> Response {
    (status, Json(json!({ "error": { "code": code, "message": message, "details": details } }))).into_response()
}

fn not_found() -> Response {
    fail(StatusCode::NOT_FOUND, "not_found", "No existe.")
}

fn internal(cause: impl std::fmt::Display) -> Response {
    tracing::error!(error = %cause, "downloads");
    fail(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Error interno del servidor.")
}

fn too_large() -> Response {
    fail(StatusCode::PAYLOAD_TOO_LARGE, "body_too_large", "El archivo o la versión superan el tamaño permitido.")
}

fn published_already() -> Response {
    fail(StatusCode::CONFLICT, "version_published", "Esa versión ya está publicada.")
}

/// `X.Y.Z` or `X.Y.Z-pre.release`.
pub fn valid_version(v: &str) -> bool {
    if v.is_empty() || v.len() > 64 {
        return false;
    }
    let (core, pre) = match v.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (v, None),
    };
    let numbers: Vec<&str> = core.split('.').collect();
    let core_ok = numbers.len() == 3 && numbers.iter().all(|n| !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit()));
    let pre_ok = pre.is_none_or(|p| !p.is_empty() && p.split('.').all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')));
    core_ok && pre_ok
}

/// Content type and whether browsers save it, for the file kinds this area serves.
pub fn kind(name: &str) -> Option<(&'static str, bool)> {
    let chars_ok = !name.is_empty()
        && name.len() <= 128
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+'));
    if !chars_ok {
        return None;
    }
    let found = match name {
        "latest.json" => ("application/json", false),
        "SHA256SUMS.txt" => ("text/plain; charset=utf-8", false),
        n if n.strip_suffix(".sig").is_some_and(|b| SIGNED.iter().any(|e| b.ends_with(e))) => ("text/plain; charset=utf-8", false),
        n if n.ends_with(".dmg") => ("application/x-apple-diskimage", true),
        n if n.ends_with(".tar.gz") => ("application/gzip", true),
        n if n.ends_with(".zip") => ("application/zip", true),
        n if n.ends_with(".exe") => ("application/vnd.microsoft.portable-executable", true),
        n if n.ends_with(".msi") => ("application/x-msi", true),
        n if n.ends_with(".AppImage") => ("application/vnd.appimage", true),
        n if n.ends_with(".deb") => ("application/vnd.debian.binary-package", true),
        n if n.ends_with(".rpm") => ("application/x-rpm", true),
        n if n.ends_with(".md") => ("text/markdown; charset=utf-8", false),
        _ => return None,
    };
    Some(found)
}

fn aliased(alias: &str, file: &str) -> bool {
    ALIASES.iter().any(|(a, ending)| *a == alias && file.ends_with(ending))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn sync_dir(dir: &FsPath) -> io::Result<()> {
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

fn write_atomic(dir: &FsPath, name: &str, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let tmp = dir.join(format!(".{name}.{}", crate::ids::random_id()));
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    std::fs::rename(&tmp, dir.join(name))?;
    sync_dir(dir)
}

fn names_in(dir: &FsPath) -> Vec<String> {
    std::fs::read_dir(dir).map(|r| r.flatten().filter_map(|e| e.file_name().into_string().ok()).collect()).unwrap_or_default()
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> io::Result<T> + Send + 'static) -> io::Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(io::Error::other)?
}

fn dir_size(dir: &FsPath, except: &str) -> io::Result<u64> {
    let mut total = 0;
    match std::fs::read_dir(dir) {
        Ok(entries) => {
            for e in entries.flatten() {
                if e.file_name() != except {
                    total += e.metadata()?.len();
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    Ok(total)
}

/// Removes the partial upload unless it was renamed into place.
struct Partial(Option<PathBuf>);

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

impl Downloads {
    /// `None` unless `TRAMA_DOWNLOADS_ENABLED`.
    pub fn open(config: &Config) -> Result<Option<Arc<Self>>, String> {
        if !config.downloads_enabled {
            if config.release_token_file.is_some() {
                return Err("TRAMA_RELEASE_TOKEN_FILE needs TRAMA_DOWNLOADS_ENABLED=true".into());
            }
            return Ok(None);
        }
        let token = match &config.release_token_file {
            Some(path) => {
                let t = std::fs::read_to_string(path).map_err(|e| format!("TRAMA_RELEASE_TOKEN_FILE: {e}"))?;
                let t = t.trim();
                if t.chars().count() < MIN_TOKEN_LENGTH {
                    return Err(format!("The release token must have at least {MIN_TOKEN_LENGTH} characters"));
                }
                Some(Sha256::digest(t.as_bytes()).into())
            }
            None => None,
        };
        let root = config.downloads_dir.clone().unwrap_or_else(|| config.data_dir.join("downloads"));
        for sub in ["versions", "staging", "incoming"] {
            std::fs::create_dir_all(root.join(sub)).map_err(|e| format!("{}: {e}", root.display()))?;
        }
        if let Ok(entries) = std::fs::read_dir(root.join("incoming")) {
            for e in entries.flatten() {
                let _ = std::fs::remove_file(e.path());
            }
        }
        Ok(Some(Arc::new(Self {
            root,
            token,
            max_file: config.downloads_max_file_mb.max(1) * 1024 * 1024,
            max_version: config.downloads_max_version_mb.max(1) * 1024 * 1024,
            keep: config.downloads_keep_versions.max(1),
            lock: tokio::sync::Mutex::new(()),
        })))
    }

    pub fn uploads_enabled(&self) -> bool {
        self.token.is_some()
    }

    fn authorized(&self, headers: &HeaderMap) -> bool {
        let Some(expected) = &self.token else { return false };
        let Some(given) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")) else {
            return false;
        };
        Sha256::digest(given.trim().as_bytes()).as_slice().ct_eq(expected).into()
    }

    fn published(&self, version: &str) -> Option<Published> {
        let text = std::fs::read(self.root.join("versions").join(version).join("manifest.json")).ok()?;
        serde_json::from_slice(&text).ok()
    }

    fn current(&self) -> Option<Current> {
        serde_json::from_slice(&std::fs::read(self.root.join("current.json")).ok()?).ok()
    }

    fn audit(&self, client: Option<std::net::IpAddr>, action: &str, version: &str, detail: Value) {
        use std::io::Write;
        let line = json!({ "at": now(), "action": action, "version": version, "client": client.map(|c| c.to_string()), "detail": detail });
        let written = std::fs::OpenOptions::new().create(true).append(true).open(self.root.join("audit.jsonl")).and_then(|mut f| writeln!(f, "{line}"));
        if let Err(e) = written {
            tracing::error!(error = %e, "downloads audit write failed");
        }
        tracing::info!(action, version, client = client.map(|c| c.to_string()), "downloads audit");
    }

    /// Deletes published versions past the newest `keep`, never the current one, and stale staging folders.
    fn retain(&self, current: &str) -> io::Result<Vec<String>> {
        let mut all: Vec<Published> = std::fs::read_dir(self.root.join("versions"))?
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter_map(|v| self.published(&v))
            .collect();
        all.sort_by(|a, b| b.published_at.cmp(&a.published_at).then_with(|| b.version.cmp(&a.version)));
        let mut removed = Vec::new();
        for p in all.into_iter().skip(self.keep) {
            if p.version != current {
                std::fs::remove_dir_all(self.root.join("versions").join(&p.version))?;
                removed.push(p.version);
            }
        }
        let cutoff = SystemTime::now() - STALE_STAGING;
        for e in std::fs::read_dir(self.root.join("staging"))?.flatten() {
            if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t < cutoff) {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
        Ok(removed)
    }

    fn switch(&self, version: &str, installer: Option<String>) -> io::Result<()> {
        let body = serde_json::to_vec(&Current { version: version.into(), installer })?;
        write_atomic(&self.root, "current.json", &body)
    }
}

fn client_of(app: &App, req_headers: &HeaderMap, extensions: &axum::http::Extensions) -> Option<std::net::IpAddr> {
    let peer = extensions.get::<ConnectInfo<SocketAddr>>()?.0.ip();
    Some(Proxies::new(app.config.trusted_proxies.clone(), app.config.trusted_proxy_hops).client(peer, req_headers))
}

fn set(res: &mut Response, name: header::HeaderName, value: &str) {
    if let Ok(v) = HeaderValue::from_str(value) {
        res.headers_mut().insert(name, v);
    }
}

fn matches_etag(headers: &HeaderMap, etag: &str) -> bool {
    headers.get_all(header::IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).map(|t| t.trim().trim_start_matches("W/")).any(|t| t == etag || t == "*")
}

async fn serve(path: PathBuf, name: &str, sha256: &str, cache: &str, mut req: Request) -> Response {
    let etag = format!("\"{sha256}\"");
    let headers = [(header::ETAG, etag.as_str()), (header::CACHE_CONTROL, cache)];
    if matches_etag(req.headers(), &etag) {
        let mut res = StatusCode::NOT_MODIFIED.into_response();
        for (k, v) in headers {
            set(&mut res, k, v);
        }
        return res;
    }
    let mutable = name == "latest.json";
    if mutable {
        // A rollback serves an older file: its date must not answer 304 to a newer If-Modified-Since.
        req.headers_mut().remove(header::IF_MODIFIED_SINCE);
    }
    let Some((mime, attachment)) = kind(name) else { return not_found() };
    let mut res = ServeFile::new(path).oneshot(req).await.map(IntoResponse::into_response).unwrap_or_else(|e| match e {});
    if res.status() == StatusCode::NOT_FOUND {
        return not_found();
    }
    for (k, v) in headers {
        set(&mut res, k, v);
    }
    if mutable {
        res.headers_mut().remove(header::LAST_MODIFIED);
    }
    if res.status().is_success() {
        set(&mut res, header::CONTENT_TYPE, mime);
        if attachment {
            set(&mut res, header::CONTENT_DISPOSITION, &format!("attachment; filename=\"{name}\""));
        }
    }
    res
}

/// `GET|HEAD /downloads/{path}`.
pub async fn download(State(app): State<Arc<App>>, Path(path): Path<String>, req: Request) -> Response {
    let Some(d) = app.downloads.clone() else { return not_found() };
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        ["latest.json"] => {
            let Some(cur) = d.current() else { return not_found() };
            let Some(entry) = d.published(&cur.version).and_then(|p| p.files.get("latest.json").cloned()) else { return not_found() };
            serve(d.root.join("versions").join(&cur.version).join("latest.json"), "latest.json", &entry.sha256, "no-cache", req).await
        }
        [name] if ALIASES.iter().any(|(a, _)| a == name) => {
            let Some((version, file)) = d.current().and_then(|c| {
                let file = d.published(&c.version)?.files.into_keys().find(|n| aliased(name, n))?;
                Some((c.version, file))
            }) else {
                return not_found();
            };
            let mut res = StatusCode::FOUND.into_response();
            set(&mut res, header::LOCATION, &format!("/downloads/{version}/{file}"));
            set(&mut res, header::CACHE_CONTROL, "no-cache");
            res
        }
        [version, name] if valid_version(version) && kind(name).is_some() => {
            let Some(entry) = d.published(version).and_then(|p| p.files.get(*name).cloned()) else { return not_found() };
            let (method, headers) = (req.method().clone(), req.headers().clone());
            let res = serve(d.root.join("versions").join(version).join(name), name, &entry.sha256, IMMUTABLE, req).await;
            crate::web_stats::download_start(&app, &method, &headers, name, res.status());
            res
        }
        _ => not_found(),
    }
}

pub async fn reserved() -> Response {
    not_found()
}

#[allow(clippy::result_large_err)]
fn admin(app: &App, headers: &HeaderMap, extensions: &axum::http::Extensions, action: &str, version: &str) -> Result<(Arc<Downloads>, Option<std::net::IpAddr>), Response> {
    let Some(d) = app.downloads.clone() else { return Err(not_found()) };
    let client = client_of(app, headers, extensions);
    if !d.authorized(headers) {
        d.audit(client, "denied", version, json!({ "attempted": action }));
        return Err(fail(StatusCode::UNAUTHORIZED, "unauthenticated", "Token de publicación inválido."));
    }
    if !valid_version(version) {
        return Err(fail(StatusCode::BAD_REQUEST, "invalid_request", "Versión inválida."));
    }
    Ok((d, client))
}

/// `PUT /api/admin/downloads/{version}/{file}`: the raw file, streamed to disk.
pub async fn upload(State(app): State<Arc<App>>, Path((version, name)): Path<(String, String)>, req: Request) -> Response {
    let (d, client) = match admin(&app, req.headers(), req.extensions(), "upload", &version) {
        Ok(ok) => ok,
        Err(res) => return res,
    };
    if kind(&name).is_none() {
        return fail(StatusCode::BAD_REQUEST, "invalid_request", "Nombre o tipo de archivo no permitido.");
    }
    let versions = d.root.join("versions").join(&version);
    if versions.exists() {
        return published_already();
    }
    let staging = d.root.join("staging").join(&version);
    let others = match dir_size(&staging, &name) {
        Ok(n) => n,
        Err(e) => return internal(e),
    };
    let limit = d.max_file.min(d.max_version.saturating_sub(others));
    let declared = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|n| n > limit) {
        return too_large();
    }

    let part = d.root.join("incoming").join(format!("{version}-{name}-{}", crate::ids::random_id()));
    let mut guard = Partial(Some(part.clone()));
    let mut out = match tokio::fs::File::create(&part).await {
        Ok(f) => f,
        Err(e) => return internal(e),
    };
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    let mut stream = req.into_body().into_data_stream();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else { return fail(StatusCode::BAD_REQUEST, "invalid_request", "La subida se interrumpió.") };
        size += chunk.len() as u64;
        if size > limit {
            return too_large();
        }
        hasher.update(&chunk);
        if let Err(e) = out.write_all(&chunk).await {
            return internal(e);
        }
    }
    if let Err(e) = out.sync_all().await {
        return internal(e);
    }
    drop(out);
    let sha256 = hex(&hasher.finalize());

    let _held = d.lock.lock().await;
    if versions.exists() {
        return published_already();
    }
    let placed = match tokio::fs::create_dir_all(&staging).await {
        Ok(()) => tokio::fs::rename(&part, staging.join(&name)).await,
        Err(e) => Err(e),
    };
    if let Err(e) = placed {
        return internal(e);
    }
    guard.0 = None;
    d.audit(client, "upload", &version, json!({ "file": name, "size": size, "sha256": sha256 }));
    (StatusCode::CREATED, Json(json!({ "name": name, "size": size, "sha256": sha256 }))).into_response()
}

fn sha256_file(path: &FsPath) -> io::Result<(String, u64)> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    Ok((hex(&hasher.finalize()), size))
}

fn installer_of(files: &BTreeMap<String, Entry>) -> Option<String> {
    files.keys().find(|n| n.ends_with(".dmg")).cloned()
}

/// Writes the manifest, moves the staged version into place and makes it current.
fn place_version(d: &Downloads, staging: &FsPath, target: &FsPath, manifest: &[u8], version: &str, installer: Option<String>) -> io::Result<()> {
    write_atomic(staging, "manifest.json", manifest)?;
    std::fs::rename(staging, target)?;
    sync_dir(&d.root.join("versions"))?;
    d.switch(version, installer)
}

/// The archive each platform of latest.json points at must be a file of this version.
fn check_latest(path: &FsPath, version: &str, files: &BTreeMap<String, String>) -> Result<(), String> {
    let text = std::fs::read(path).map_err(|e| e.to_string())?;
    let doc: Value = serde_json::from_slice(&text).map_err(|_| "latest.json no es JSON válido.".to_string())?;
    if doc.get("version").and_then(Value::as_str) != Some(version) {
        return Err("latest.json declara otra versión.".into());
    }
    // A release without updater signatures has no platforms; installed apps then find nothing to install.
    let platforms = doc.get("platforms").and_then(Value::as_object).ok_or("latest.json no tiene plataformas.")?;
    for (platform, entry) in platforms {
        let url = entry.get("url").and_then(Value::as_str).unwrap_or_default();
        let file = url.rsplit('/').next().unwrap_or_default();
        let signed = entry.get("signature").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
        if !files.contains_key(file) || !signed {
            return Err(format!("latest.json: {platform} apunta a un archivo que no está en la versión o no tiene firma."));
        }
    }
    Ok(())
}

/// `POST /api/admin/downloads/{version}/publish` with `{"files": {name: sha256}}`.
pub async fn publish(State(app): State<Arc<App>>, Path(version): Path<String>, req: Request) -> Response {
    let (d, client) = match admin(&app, req.headers(), req.extensions(), "publish", &version) {
        Ok(ok) => ok,
        Err(res) => return res,
    };
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_PUBLISH_BODY).await else { return too_large() };
    let Ok(request) = serde_json::from_slice::<PublishRequest>(&body) else {
        return fail(StatusCode::BAD_REQUEST, "invalid_request", "Se espera {\"files\": {nombre: sha256}}.");
    };
    let mut wanted = BTreeMap::new();
    for (name, sum) in request.files {
        let sum = sum.trim().to_ascii_lowercase();
        if kind(&name).is_none() || sum.len() != 64 || !sum.bytes().all(|b| b.is_ascii_hexdigit()) {
            return fail_with(StatusCode::BAD_REQUEST, "invalid_request", "Nombre o sha256 inválido.", json!({ "file": name }));
        }
        wanted.insert(name, sum);
    }
    if !wanted.contains_key("latest.json") || wanted.len() > MAX_FILES {
        return fail(StatusCode::BAD_REQUEST, "invalid_request", "La lista debe incluir latest.json.");
    }

    let _held = d.lock.lock().await;
    let target = d.root.join("versions").join(&version);
    if target.exists() {
        return published_already();
    }
    let staging = d.root.join("staging").join(&version);
    let staged = {
        let staging = staging.clone();
        blocking(move || Ok(names_in(&staging))).await.unwrap_or_default()
    };
    let missing: Vec<&String> = wanted.keys().filter(|n| !staged.contains(n)).collect();
    let extra: Vec<&String> = staged.iter().filter(|n| !wanted.contains_key(*n)).collect();
    if !missing.is_empty() || !extra.is_empty() {
        return fail_with(StatusCode::UNPROCESSABLE_ENTITY, "release_incomplete", "Los archivos subidos no coinciden con la lista.", json!({ "missing": missing, "extra": extra }));
    }
    let mut files = BTreeMap::new();
    for (name, sum) in &wanted {
        let path = staging.join(name);
        let (actual, size) = match blocking(move || sha256_file(&path)).await {
            Ok(v) => v,
            Err(e) => return internal(e),
        };
        if &actual != sum {
            return fail_with(StatusCode::UNPROCESSABLE_ENTITY, "checksum_mismatch", "Un archivo no coincide con su sha256.", json!({ "file": name }));
        }
        files.insert(name.clone(), Entry { sha256: actual, size });
    }
    if let Err(message) = check_latest(&staging.join("latest.json"), &version, &wanted) {
        return fail(StatusCode::UNPROCESSABLE_ENTITY, "release_incomplete", &message);
    }
    let manifest = Published { version: version.clone(), published_at: now(), files };
    let installer = installer_of(&manifest.files);
    let done = match serde_json::to_vec_pretty(&manifest) {
        Ok(bytes) => {
            let (d, version) = (d.clone(), version.clone());
            blocking(move || place_version(&d, &staging, &target, &bytes, &version, installer)).await
        }
        Err(e) => Err(io::Error::other(e)),
    };
    if let Err(e) = done {
        return internal(e);
    }
    let removed = d.retain(&version).unwrap_or_else(|e| {
        tracing::error!(error = %e, "downloads retention");
        Vec::new()
    });
    d.audit(client, "publish", &version, json!({ "files": manifest.files.keys().collect::<Vec<_>>(), "removed": removed }));
    Json(json!({ "version": version, "publishedAt": manifest.published_at, "files": manifest.files.into_iter().map(|(n, e)| json!({ "name": n, "size": e.size, "sha256": e.sha256 })).collect::<Vec<_>>(), "removed": removed })).into_response()
}

/// `POST /api/admin/downloads/{version}/promote`: makes a published version the current one again.
pub async fn promote(State(app): State<Arc<App>>, Path(version): Path<String>, req: Request) -> Response {
    let (d, client) = match admin(&app, req.headers(), req.extensions(), "promote", &version) {
        Ok(ok) => ok,
        Err(res) => return res,
    };
    let _held = d.lock.lock().await;
    let Some(p) = d.published(&version) else { return not_found() };
    let previous = d.current().map(|c| c.version);
    if let Err(e) = d.switch(&version, installer_of(&p.files)) {
        return internal(e);
    }
    d.audit(client, "promote", &version, json!({ "previous": previous }));
    Json(json!({ "current": version, "previous": previous })).into_response()
}

/// `GET /api/admin/downloads`: published versions, newest first, and the current one.
pub async fn list(State(app): State<Arc<App>>, req: Request<Body>) -> Response {
    let Some(d) = app.downloads.clone() else { return not_found() };
    if !d.authorized(req.headers()) {
        d.audit(client_of(&app, req.headers(), req.extensions()), "denied", "", json!({ "attempted": "list" }));
        return fail(StatusCode::UNAUTHORIZED, "unauthenticated", "Token de publicación inválido.");
    }
    let read = blocking(move || {
        let mut all: Vec<Published> = names_in(&d.root.join("versions")).iter().filter_map(|v| d.published(v)).collect();
        all.sort_by(|a, b| b.published_at.cmp(&a.published_at));
        Ok(json!({ "current": d.current().map(|c| c.version), "versions": all, "staged": names_in(&d.root.join("staging")) }))
    })
    .await;
    match read {
        Ok(body) => Json(body).into_response(),
        Err(e) => internal(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_and_names() {
        for ok in ["0.1.0", "10.20.30", "1.2.3-beta.1", "1.2.3-rc-1"] {
            assert!(valid_version(ok), "{ok}");
        }
        for bad in ["", "1.2", "1.2.3.4", "../1.2.3", "1.2.3-", "1.2.3-a..b", "v1.2.3", "1.2.3/x", "1.2.3+b", ".1.2.3"] {
            assert!(!valid_version(bad), "{bad}");
        }
        for ok in ["latest.json", "SHA256SUMS.txt", "Trama_0.2.0_universal.dmg", "Trama_0.2.0_universal.app.tar.gz", "Trama_0.2.0_universal.app.tar.gz.sig", "notes.md", "Trama_0.2.0_x64-setup.exe", "Trama_0.2.0_x64-setup.exe.sig", "Trama_0.2.0_x64_en-US.msi", "Trama_0.2.0_amd64.AppImage", "Trama_0.2.0_amd64.AppImage.sig", "Trama_0.2.0_amd64.deb", "Trama_0.2.0_x86_64.rpm.sig"] {
            assert!(kind(ok).is_some(), "{ok}");
        }
        for bad in [".env", ".latest.json", "manifest.json", "a/../b.dmg", "x..dmg", "a b.dmg", "evil.bat", "evil.sh", "index.html", "x.sig", "x.dmg.sig", "x.appimage", "audit.jsonl", "current.json", "%2e%2e.dmg"] {
            assert!(kind(bad).is_none(), "{bad}");
        }
        assert_eq!(kind("a.dmg"), Some(("application/x-apple-diskimage", true)));
        assert_eq!(kind("a_x64-setup.exe"), Some(("application/vnd.microsoft.portable-executable", true)));
        assert_eq!(kind("a.AppImage"), Some(("application/vnd.appimage", true)));
        assert_eq!(kind("a.deb"), Some(("application/vnd.debian.binary-package", true)));
        assert_eq!(kind("a.rpm"), Some(("application/x-rpm", true)));
        assert_eq!(kind("a.msi"), Some(("application/x-msi", true)));
        assert_eq!(kind("a.deb.sig"), Some(("text/plain; charset=utf-8", false)));
        assert!(aliased("Trama-latest-setup.exe", "Trama_0.2.0_x64-setup.exe"));
        assert!(!aliased("Trama-latest-setup.exe", "Trama_0.2.0_x64-setup.exe.sig"));
        assert!(!aliased("Trama-latest.deb", "Trama_0.2.0_amd64.AppImage"));
    }
}
