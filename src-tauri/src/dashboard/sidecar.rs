//! The local dashboard server: a sidecar started on demand on a random
//! loopback port. Each launch gets a new HS256 secret; Trama signs short-lived
//! tokens whose groups make the local user Coordinator of tenant and scope
//! `local`. Its SQLite file and log live in the app data directory.

use super::client::{Bearer, DashboardClient};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::json;
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri_plugin_http::reqwest::{self, Url};

pub const TENANT: &str = "local";
pub const SCOPE: &str = "local";
const ISSUER: &str = "trama-local";
const BINARY: &str = "miot-dashboard-server";
const KEY_ACCOUNT: &str = "dashboard-credentials-key";
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const CRASH_WINDOW: Duration = Duration::from_secs(60);
const MAX_CRASHES: usize = 3;

pub struct LocalBearer {
    secret: String,
}

impl LocalBearer {
    pub fn token_at(&self, now: u64) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let claims = json!({
            "iss": ISSUER,
            "aud": ISSUER,
            "sub": "local",
            "name": "Trama",
            "groups": [format!("TRAMA_{TENANT}_COORDINATOR")],
            "iat": now,
            "exp": now + 300,
        });
        let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signing = format!("{header}.{payload}");
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).expect("HMAC takes any key length");
        mac.update(signing.as_bytes());
        format!("{signing}.{}", URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
    }
}

impl Bearer for LocalBearer {
    fn token(&self) -> Result<String, String> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?.as_secs();
        Ok(self.token_at(now))
    }
}

fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).expect("system randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn random_ref() -> String {
    format!("trama-{}", random_hex(8))
}

fn data_dir() -> Result<PathBuf, String> {
    let dir = dirs::data_dir()
        .map(|d| d.join(crate::mcp::channel::IDENTIFIER).join("dashboard-server"))
        .ok_or("Sin carpeta de datos")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

fn binary() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("TRAMA_DASHBOARD_SERVER_BIN") {
        return Ok(PathBuf::from(path));
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let name = if cfg!(windows) { format!("{BINARY}.exe") } else { BINARY.to_string() };
    let path = exe.parent().ok_or("Sin carpeta del ejecutable")?.join(name);
    if path.is_file() {
        Ok(path)
    } else {
        Err("Falta el servidor de conexiones en esta compilación (node sidecar/build.mjs)".into())
    }
}

fn free_port() -> Result<u16, String> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    Ok(listener.local_addr().map_err(|e| e.to_string())?.port())
}

/// A server left behind by a Trama that did not exit cleanly holds the database.
#[cfg(unix)]
fn stop_leftover(pidfile: &Path) {
    let Some(pid) = std::fs::read_to_string(pidfile).ok().and_then(|s| s.trim().parse::<u32>().ok()) else { return };
    let comm = Command::new("ps").args(["-p", &pid.to_string(), "-o", "comm="]).output();
    if matches!(comm, Ok(o) if String::from_utf8_lossy(&o.stdout).trim().ends_with(BINARY)) {
        let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
    }
}

#[cfg(not(unix))]
fn stop_leftover(_pidfile: &Path) {}

struct Running {
    child: Child,
    base: Url,
    bearer: Arc<LocalBearer>,
}

#[derive(Default)]
struct State {
    running: Option<Running>,
    crashes: Vec<Instant>,
}

/// Test override for the data directory and the credentials key.
#[derive(Default, Clone)]
struct Place {
    dir: Option<PathBuf>,
    key: Option<String>,
}

#[derive(Default)]
pub struct Sidecar {
    state: tokio::sync::Mutex<State>,
    place: Place,
}

impl Sidecar {
    #[cfg(test)]
    pub fn for_test(dir: PathBuf, key: String) -> Self {
        Self { state: Default::default(), place: Place { dir: Some(dir), key: Some(key) } }
    }

    /// A client for the running server, starting or restarting it when needed.
    pub async fn client(&self) -> Result<DashboardClient, String> {
        let mut state = self.state.lock().await;
        if let Some(run) = state.running.as_mut() {
            match run.child.try_wait() {
                Ok(None) => {
                    let (base, bearer) = (run.base.clone(), run.bearer.clone());
                    return DashboardClient::new(base, TENANT, SCOPE, bearer).map_err(String::from);
                }
                Ok(Some(status)) => eprintln!("Trama connections server exited ({status}); restarting"),
                Err(e) => eprintln!("Trama connections server state unknown ({e}); restarting"),
            }
            state.running = None;
            state.crashes.push(Instant::now());
        }
        state.crashes.retain(|t| t.elapsed() < CRASH_WINDOW);
        if state.crashes.len() >= MAX_CRASHES {
            return Err("El servidor de conexiones se detuvo varias veces seguidas. Revisa server.log en la carpeta de datos de Trama.".into());
        }
        let run = start(&self.place).await?;
        let client = DashboardClient::new(run.base.clone(), TENANT, SCOPE, run.bearer.clone()).map_err(String::from);
        state.running = Some(run);
        client
    }

    /// Blocking; called once on app exit.
    pub fn stop(&self) {
        let Ok(mut state) = self.state.try_lock() else { return };
        if let Some(mut run) = state.running.take() {
            terminate(&mut run.child);
            if let Ok(dir) = self.place.dir() {
                let _ = std::fs::remove_file(dir.join("server.pid"));
            }
        }
    }
}

fn terminate(child: &mut Child) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill").args(["-TERM", &child.id().to_string()]).status();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl Place {
    fn dir(&self) -> Result<PathBuf, String> {
        match &self.dir {
            Some(d) => Ok(d.clone()),
            None => data_dir(),
        }
    }

    fn key(&self) -> Result<String, String> {
        match &self.key {
            Some(k) => Ok(k.clone()),
            None => crate::secrets::get_or_create(KEY_ACCOUNT, || {
                let mut b = [0u8; 32];
                getrandom::fill(&mut b).expect("system randomness");
                STANDARD.encode(b)
            }),
        }
    }
}

async fn start(place: &Place) -> Result<Running, String> {
    let bin = binary()?;
    let dir = place.dir()?;
    let pidfile = dir.join("server.pid");
    stop_leftover(&pidfile);
    let key = place.key()?;
    let secret = random_hex(32);
    let port = free_port()?;
    let log = std::fs::File::create(dir.join("server.log")).map_err(|e| e.to_string())?;
    let child = Command::new(&bin)
        .env_clear()
        .current_dir(&dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("NODE_ENV", "production")
        .env("MIOT_DASHBOARD_STORE", "sqlite")
        .env("MIOT_DASHBOARD_SQLITE_PATH", dir.join("dashboards.db"))
        .env("MIOT_DASHBOARD_CREDENTIALS_KEY", key)
        .env("MIOT_DASHBOARD_DOCS", "false")
        .env("MIOT_DASHBOARD_ORPHAN_SWEEP_INTERVAL", "0")
        .env("MIOT_DASHBOARD_JWT_SECRET", &secret)
        .env("MIOT_DASHBOARD_JWT_ISSUER", ISSUER)
        .env("MIOT_DASHBOARD_JWT_AUDIENCE", ISSUER)
        .env("MIOT_DASHBOARD_JWT_GROUPS_CLAIM", "groups")
        .env("MIOT_DASHBOARD_GROUP_ROLES_PATTERN", "TRAMA_{tenant}_{role}")
        .env("MIOT_DASHBOARD_GROUP_ROLES_MAP", "COORDINATOR=Coordinator")
        .stdin(Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log)
        .spawn()
        .map_err(|e| format!("No se pudo iniciar el servidor de conexiones: {e}"))?;
    let _ = std::fs::write(&pidfile, child.id().to_string());
    let base = Url::parse(&format!("http://127.0.0.1:{port}/")).map_err(|e| e.to_string())?;
    let mut run = Running { child, base, bearer: Arc::new(LocalBearer { secret }) };
    if let Err(e) = wait_ready(&mut run).await {
        terminate(&mut run.child);
        return Err(e);
    }
    Ok(run)
}

async fn wait_ready(run: &mut Running) -> Result<(), String> {
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let probe = run.base.join("readyz").map_err(|e| e.to_string())?;
    let started = Instant::now();
    while started.elapsed() < READY_TIMEOUT {
        if let Ok(Some(status)) = run.child.try_wait() {
            return Err(format!("El servidor de conexiones terminó al iniciar ({status}). Revisa server.log en la carpeta de datos de Trama."));
        }
        if matches!(http.get(probe.clone()).send().await, Ok(r) if r.status().is_success()) {
            eprintln!("Trama connections server ready on {} in {} ms", run.base, started.elapsed().as_millis());
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("El servidor de conexiones no respondió a tiempo".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_hs256_tokens_with_the_local_groups() {
        let bearer = LocalBearer { secret: "s".repeat(64) };
        let token = bearer.token_at(1_000);
        let parts: Vec<_> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let claims: serde_json::Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["groups"], json!(["TRAMA_local_COORDINATOR"]));
        assert_eq!(claims["exp"], 1_300);
        let mut mac = Hmac::<Sha256>::new_from_slice(bearer.secret.as_bytes()).unwrap();
        mac.update(format!("{}.{}", parts[0], parts[1]).as_bytes());
        mac.verify_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
    }
}
