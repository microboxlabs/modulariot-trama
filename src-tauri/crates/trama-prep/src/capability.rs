//! Programs downloaded on demand: the engine (DuckDB command-line program) and
//! `uv`. Each is pinned per target to an upstream release asset and its SHA-256,
//! and lives in `<dir>/<name>/<version>/` once verified.

use crate::error::{Error, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// Written after the archive was verified and the binary extracted; holds the archive's SHA-256.
pub const MARKER: &str = ".verified";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    TarGz,
    Zip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asset {
    /// Rust target triple the asset runs on.
    pub target: &'static str,
    pub url: &'static str,
    pub format: Format,
    /// Path of the binary inside the archive.
    pub binary: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spec {
    pub name: &'static str,
    pub version: &'static str,
    /// File name of the installed binary, without `.exe`.
    pub program: &'static str,
    pub assets: &'static [Asset],
}

macro_rules! duckdb {
    ($target:literal, $file:literal, $binary:literal, $bytes:literal, $sha:literal) => {
        Asset {
            target: $target,
            url: concat!("https://github.com/duckdb/duckdb/releases/download/v2.0.1/", $file),
            format: Format::TarGz,
            binary: $binary,
            bytes: $bytes,
            sha256: $sha,
        }
    };
}

macro_rules! uv {
    ($target:literal, $file:literal, $format:ident, $binary:literal, $bytes:literal, $sha:literal) => {
        Asset {
            target: $target,
            url: concat!("https://github.com/astral-sh/uv/releases/download/0.13.15/", $file),
            format: Format::$format,
            binary: $binary,
            bytes: $bytes,
            sha256: $sha,
        }
    };
}

/// Sizes and digests from the GitHub releases API (`size`, `digest`), read 2026-12-13.
pub const MANIFEST: &[Spec] = &[
    Spec {
        name: "engine",
        version: "2.0.1",
        program: "duckdb",
        assets: &[
            duckdb!("aarch64-apple-darwin", "duckdb-cli-osx-arm64.tar.gz", "duckdb", 19349951, "7809dc1ea9215db53f76bdd539e38186c2310b6a3b5800581bf65876048556aa"),
            duckdb!("x86_64-apple-darwin", "duckdb-cli-osx-amd64.tar.gz", "duckdb", 21684907, "f63131b6e1e69ded1a55e0b96f2f1d77658e4cf5b666346487c927820a4d53c5"),
            duckdb!("x86_64-pc-windows-msvc", "duckdb-cli-windows-amd64.tar.gz", "duckdb.exe", 19951699, "8e40d1e9c53dfd70dd671c1f886506211bd054272e7eed35e8aa979ad7bcc9b7"),
            duckdb!("aarch64-pc-windows-msvc", "duckdb-cli-windows-arm64.tar.gz", "duckdb.exe", 18557617, "7187649c2f9c17a3a555c177a65b98bfda5298bb75bd5302501899146346ea67"),
            duckdb!("x86_64-unknown-linux-gnu", "duckdb-cli-linux-amd64.tar.gz", "duckdb", 24797496, "b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca"),
            duckdb!("aarch64-unknown-linux-gnu", "duckdb-cli-linux-arm64.tar.gz", "duckdb", 22648356, "84e37891fcc45c887e30220f51a4914995cd8174139e87f8efd311ac83c956a7"),
        ],
    },
    Spec {
        name: "python",
        version: "0.13.15",
        program: "uv",
        assets: &[
            uv!("aarch64-apple-darwin", "uv-aarch64-apple-darwin.tar.gz", TarGz, "uv-aarch64-apple-darwin/uv", 14977747, "fd5de59c5e2bb987ee79ecfc4176973a0ad0befa8a8833e2dbf09a17678a6c21"),
            uv!("x86_64-apple-darwin", "uv-x86_64-apple-darwin.tar.gz", TarGz, "uv-x86_64-apple-darwin/uv", 18025455, "75e3ab5a3697d6dcc63c1a164d22e1737b7f3d14f81ee0a139eae6727f95def5"),
            uv!("x86_64-pc-windows-msvc", "uv-x86_64-pc-windows-msvc.zip", Zip, "uv.exe", 16060919, "acd56d3aa1f34368c52f7f5d3230abdf3e17f43247c396c0096821f5219b5c6c"),
            uv!("aarch64-pc-windows-msvc", "uv-aarch64-pc-windows-msvc.zip", Zip, "uv.exe", 16191729, "3992b7145b046670430ef0b7797c6df30072f934c944cc3cd0ef67630eef2055"),
            uv!("x86_64-unknown-linux-gnu", "uv-x86_64-unknown-linux-gnu.tar.gz", TarGz, "uv-x86_64-unknown-linux-gnu/uv", 17665243, "0bfe1e1319fcf977189b2cae1e39de6525f9412714a580b5c6d209d03e7dceab"),
            uv!("aarch64-unknown-linux-gnu", "uv-aarch64-unknown-linux-gnu.tar.gz", TarGz, "uv-aarch64-unknown-linux-gnu/uv", 16705348, "9c7ffc5ef480251577f6388ef1c09b5d717a61df5b23bdbd03ebf63ee9102767"),
        ],
    },
];

/// The target triple this build runs on, as the manifest names it.
pub const fn current_target() -> &'static str {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "aarch64-apple-darwin"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "x86_64-apple-darwin"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "x86_64-pc-windows-msvc"
    } else if cfg!(all(target_os = "windows", target_arch = "aarch64")) {
        "aarch64-pc-windows-msvc"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "x86_64-unknown-linux-gnu"
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        "aarch64-unknown-linux-gnu"
    } else {
        "unsupported"
    }
}

pub fn spec(name: &str) -> Result<&'static Spec> {
    MANIFEST.iter().find(|s| s.name == name).ok_or_else(|| Error::new("not_found", format!("There is no capability named \"{name}\"")))
}

impl Spec {
    pub fn asset(&self) -> Result<&'static Asset> {
        let target = current_target();
        self.assets
            .iter().find(|a| a.target == target).ok_or_else(|| Error::new("unsupported_target", format!("{} {} has no build for {target}", self.name, self.version)))
    }

    fn file_name(&self) -> String {
        if cfg!(windows) {
            format!("{}.exe", self.program)
        } else {
            self.program.to_string()
        }
    }

    /// `<dir>/<name>/<version>`.
    pub fn home(&self, dir: &Path) -> PathBuf {
        dir.join(self.name).join(self.version)
    }

    /// The binary, when it and its verification marker are present.
    pub fn ready_binary(&self, dir: &Path) -> Option<PathBuf> {
        let home = self.home(dir);
        let bin = home.join(self.file_name());
        (bin.is_file() && home.join(MARKER).is_file()).then_some(bin)
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Missing,
    Installing,
    Ready,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Capability {
    pub name: String,
    pub version: String,
    pub bytes: u64,
    pub status: Status,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Download,
    Verify,
    Extract,
    Done,
    Error,
}

/// Payload of the `capability-progress` event.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub name: String,
    pub received: u64,
    pub total: u64,
    pub phase: Phase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// The capabilities folder (`<app data>/capacidades`) and the installs in progress.
pub struct Capabilities {
    dir: PathBuf,
    installing: Mutex<HashSet<&'static str>>,
}

impl Capabilities {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into(), installing: Mutex::default() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn status(&self) -> Vec<Capability> {
        let installing = self.installing.lock().unwrap_or_else(PoisonError::into_inner);
        MANIFEST
            .iter()
            .map(|s| {
                let status = if s.ready_binary(&self.dir).is_some() {
                    Status::Ready
                } else if installing.contains(s.name) {
                    Status::Installing
                } else {
                    Status::Missing
                };
                Capability { name: s.name.to_string(), version: s.version.to_string(), bytes: s.asset().map_or(0, |a| a.bytes), status }
            })
            .collect()
    }

    /// The binary of a ready capability.
    pub fn binary(&self, name: &str) -> Option<PathBuf> {
        spec(name).ok()?.ready_binary(&self.dir)
    }

    /// Downloads, verifies and extracts the capability for this target. `progress`
    /// receives every phase; a capability already installing is refused with `busy`.
    pub async fn install(&self, name: &str, progress: impl Fn(Progress) + Send + Sync) -> Result<PathBuf> {
        let spec = spec(name)?;
        if let Some(bin) = spec.ready_binary(&self.dir) {
            progress(Progress { name: spec.name.into(), received: 0, total: 0, phase: Phase::Done, message: None });
            return Ok(bin);
        }
        let asset = spec.asset()?;
        if !self.installing.lock().unwrap_or_else(PoisonError::into_inner).insert(spec.name) {
            return Err(Error::new("busy", format!("{name} is already being installed")));
        }
        let result = install_asset(&self.dir, spec, asset, &progress).await;
        self.installing.lock().unwrap_or_else(PoisonError::into_inner).remove(spec.name);
        result
    }
}

static STAGING: AtomicU64 = AtomicU64::new(0);

/// Installs one asset of `spec` into `<dir>/<name>/<version>/`. Public so a test can
/// point it at a local server.
pub async fn install_asset(dir: &Path, spec: &Spec, asset: &Asset, progress: &(dyn Fn(Progress) + Send + Sync)) -> Result<PathBuf> {
    let parent = dir.join(spec.name);
    let staging = parent.join(format!(".install-{}-{}", std::process::id(), STAGING.fetch_add(1, Ordering::Relaxed)));
    let report = |phase, received, message: Option<String>| progress(Progress { name: spec.name.into(), received, total: asset.bytes, phase, message });
    let result = async {
        tokio::fs::create_dir_all(&staging).await.map_err(|e| Error::io("The capabilities folder cannot be created", e))?;
        let archive = staging.join("archive");
        let digest = download(asset, &archive, &|received| report(Phase::Download, received, None)).await?;
        report(Phase::Verify, asset.bytes, None);
        if digest != asset.sha256 {
            return Err(Error::new("checksum", format!("The download of {} has SHA-256 {digest}, not the pinned {}", asset.url, asset.sha256)));
        }
        report(Phase::Extract, asset.bytes, None);
        let home = staging.join(spec.version);
        let target = home.join(spec.file_name());
        let (a, t, fmt, member) = (archive.clone(), target.clone(), asset.format, asset.binary);
        tokio::task::spawn_blocking(move || extract(&a, fmt, member, &t)).await.map_err(|e| Error::new("io", format!("Extraction stopped: {e}")))??;
        tokio::fs::write(home.join(MARKER), &digest).await.map_err(|e| Error::io("The verification marker cannot be written", e))?;
        let dest = spec.home(dir);
        if spec.ready_binary(dir).is_none() {
            let _ = tokio::fs::remove_dir_all(&dest).await;
            if let Err(e) = tokio::fs::rename(&home, &dest).await {
                if spec.ready_binary(dir).is_none() {
                    return Err(Error::io(&format!("{} cannot be moved into place", spec.name), e));
                }
            }
        }
        spec.ready_binary(dir).ok_or_else(|| Error::new("io", format!("{} is not in place after installing", spec.name)))
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&staging).await;
    match &result {
        Ok(_) => report(Phase::Done, asset.bytes, None),
        Err(e) => report(Phase::Error, 0, Some(e.message.clone())),
    }
    result
}

/// Streams the asset to `to` and returns its SHA-256 in lower-case hex.
async fn download(asset: &Asset, to: &Path, progress: &(dyn Fn(u64) + Send + Sync)) -> Result<String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| Error::new("download", format!("The HTTP client cannot start: {e}")))?;
    let fail = |e: reqwest::Error| Error::new("download", format!("The download of {} failed: {e}", asset.url));
    let response = client.get(asset.url).send().await.map_err(fail)?.error_for_status().map_err(fail)?;
    let mut file = tokio::fs::File::create(to).await.map_err(|e| Error::io("The download cannot be written", e))?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut reported = 0u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(fail)?;
        received += chunk.len() as u64;
        if received > asset.bytes {
            return Err(Error::new("checksum", format!("The download of {} is larger than the pinned {} bytes", asset.url, asset.bytes)));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| Error::io("The download cannot be written", e))?;
        if received - reported >= 1 << 20 || received == asset.bytes {
            reported = received;
            progress(received);
        }
    }
    file.flush().await.map_err(|e| Error::io("The download cannot be written", e))?;
    file.sync_all().await.map_err(|e| Error::io("The download cannot be written", e))?;
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn extract(archive: &Path, format: Format, member: &str, target: &Path) -> Result<()> {
    let open = || std::fs::File::open(archive).map_err(|e| Error::io("The download cannot be read", e));
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| Error::io("The capability folder cannot be created", e))?;
    }
    let mut out = std::fs::File::create(target).map_err(|e| Error::io("The binary cannot be written", e))?;
    let missing = || Error::new("download", format!("The archive does not hold {member}"));
    match format {
        Format::TarGz => {
            let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(open()?));
            let entries = tar.entries().map_err(|e| Error::io("The archive cannot be read", e))?;
            let mut found = false;
            for entry in entries {
                let mut entry = entry.map_err(|e| Error::io("The archive cannot be read", e))?;
                let path = entry.path().map_err(|e| Error::io("The archive cannot be read", e))?;
                if path.to_string_lossy().trim_start_matches("./") == member {
                    std::io::copy(&mut entry, &mut out).map_err(|e| Error::io("The binary cannot be extracted", e))?;
                    found = true;
                    break;
                }
            }
            if !found {
                return Err(missing());
            }
        }
        Format::Zip => {
            let mut zip = zip::ZipArchive::new(open()?).map_err(|e| Error::io("The archive cannot be read", e))?;
            let mut entry = zip.by_name(member).map_err(|_| missing())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| Error::io("The binary cannot be extracted", e))?;
        }
    }
    out.sync_all().map_err(|e| Error::io("The binary cannot be written", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o700)).map_err(|e| Error::io("The binary cannot be made executable", e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_covers_every_target_with_a_digest() {
        let targets = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"];
        for spec in MANIFEST {
            for t in targets {
                let a = spec.assets.iter().find(|a| a.target == t).unwrap_or_else(|| panic!("{} has no {t}", spec.name));
                assert!(a.url.starts_with("https://github.com/") && a.url.contains(spec.version));
                assert_eq!(a.sha256.len(), 64);
                assert!(a.sha256.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
                assert!(a.bytes > 1_000_000);
            }
        }
    }

    #[test]
    fn status_is_missing_without_the_marker() {
        let dir = std::env::temp_dir().join(format!("trama-prep-cap-{}", std::process::id()));
        let spec = spec("engine").unwrap();
        let home = spec.home(&dir);
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(spec.file_name()), b"x").unwrap();
        let caps = Capabilities::new(&dir);
        assert_eq!(caps.status()[0].status, Status::Missing);
        std::fs::write(home.join(MARKER), b"x").unwrap();
        assert_eq!(caps.status()[0].status, Status::Ready);
        assert_eq!(caps.status()[1].status, Status::Missing);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
