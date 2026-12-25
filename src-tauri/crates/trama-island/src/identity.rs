//! The island's identity: its two key pairs, its enrollment in the platform, and the token it
//! signs for every request.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ed25519_dalek::SigningKey;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const ENROLL_PATH: &str = "/api/v1/trama/islands/enroll";
/// `exp - iat` of each token.
pub const TOKEN_SECONDS: u64 = 60;
/// PKCS#8 v1 header of an Ed25519 private key (RFC 8410); the 32-byte seed follows it.
const PKCS8_ED25519: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
const SIGNING_FILE: &str = "firma.key";
const SEALING_FILE: &str = "sobre.key";
const TIMEOUT: Duration = Duration::from_secs(30);

/// `datos/isla` of the data folder.
pub fn folder(data: &Path) -> PathBuf {
    data.join("datos").join("isla")
}

pub fn identity_path(data: &Path) -> PathBuf {
    folder(data).join("identidad.json")
}

pub fn keys_folder(data: &Path) -> PathBuf {
    folder(data).join("claves")
}

/// https, or http to this computer.
pub fn secure(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.scheme() == "https" || (u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))))
}

/// The platform base URL without a trailing slash.
pub fn platform_url(raw: &str) -> Result<String, String> {
    let url = raw.trim().trim_end_matches('/').to_string();
    if !secure(&url) {
        return Err(format!("TRAMA_PLATFORM_URL usa https; http solo en este computador (127.0.0.1 o localhost), no «{url}»"));
    }
    Ok(url)
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Organization {
    pub slug: String,
    pub name: String,
}

/// `identidad.json`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub island_id: String,
    /// The island's name, the `proyecto` of its findings.
    pub name: String,
    pub organization: Organization,
    pub service_account_id: String,
    pub key_id: String,
    pub platform: String,
    pub instance_uid: String,
}

impl Identity {
    pub fn load(data: &Path) -> Result<Option<Identity>, String> {
        let path = identity_path(data);
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn save(&self, data: &Path) -> Result<(), String> {
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        write_private(&identity_path(data), text.as_bytes(), 0o644)
    }

    pub fn instance_uid_bytes(&self) -> Vec<u8> {
        uuid::Uuid::parse_str(&self.instance_uid).map(|u| u.as_bytes().to_vec()).unwrap_or_default()
    }
}

/// Writes a temporary file with `mode` next to `path`, then renames it over `path`.
fn write_private(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let io = |e: std::io::Error| format!("{}: {e}", path.display());
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(io)?;
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    #[cfg(not(unix))]
    let _ = mode;
    options.open(&tmp).and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all())).map_err(io)?;
    std::fs::rename(&tmp, path).map_err(io)
}

fn random() -> Result<[u8; 32], String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("No se pudo generar una clave: {e}"))?;
    Ok(bytes)
}

/// The signing key (Ed25519) and the key that opens sealed values (X25519).
pub struct Keys {
    signing: SigningKey,
    sealing: crypto_box::SecretKey,
}

impl Keys {
    pub fn generate() -> Result<Keys, String> {
        Ok(Keys::from_bytes(random()?, random()?))
    }

    pub fn from_bytes(signing_seed: [u8; 32], sealing_secret: [u8; 32]) -> Keys {
        Keys { signing: SigningKey::from_bytes(&signing_seed), sealing: crypto_box::SecretKey::from(sealing_secret) }
    }

    pub fn signing_public(&self) -> [u8; 32] {
        self.signing.verifying_key().to_bytes()
    }

    pub fn sealing_public(&self) -> [u8; 32] {
        *self.sealing.public_key().as_bytes()
    }

    pub fn sealing(&self) -> &crypto_box::SecretKey {
        &self.sealing
    }

    /// `None` when the folder has no keys yet.
    pub fn load(folder: &Path) -> Result<Option<Keys>, String> {
        let read = |name: &str| -> Result<Option<[u8; 32]>, String> {
            let path = folder.join(name);
            match std::fs::read(&path) {
                Ok(bytes) => <[u8; 32]>::try_from(bytes.as_slice()).map(Some).map_err(|_| format!("{}: no tiene 32 bytes", path.display())),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(format!("{}: {e}", path.display())),
            }
        };
        match (read(SIGNING_FILE)?, read(SEALING_FILE)?) {
            (Some(signing), Some(sealing)) => Ok(Some(Keys::from_bytes(signing, sealing))),
            (None, None) => Ok(None),
            _ => Err(format!("{}: falta una de las dos claves; borra la carpeta para inscribir la isla otra vez", folder.display())),
        }
    }

    /// The folder gets mode 0700 and each key 0600.
    pub fn save(&self, folder: &Path) -> Result<(), String> {
        let io = |e: std::io::Error| format!("{}: {e}", folder.display());
        std::fs::create_dir_all(folder).map_err(io)?;
        #[cfg(unix)]
        std::fs::set_permissions(folder, std::os::unix::fs::PermissionsExt::from_mode(0o700)).map_err(io)?;
        write_private(&folder.join(SIGNING_FILE), &self.signing.to_bytes(), 0o600)?;
        write_private(&folder.join(SEALING_FILE), &self.sealing.to_bytes(), 0o600)
    }

    fn encoding_key(&self) -> EncodingKey {
        let mut der = PKCS8_ED25519.to_vec();
        der.extend_from_slice(&self.signing.to_bytes());
        EncodingKey::from_ed_der(&der)
    }
}

#[derive(Serialize)]
struct Claims<'a> {
    iss: &'a str,
    sub: &'a str,
    aud: &'a str,
    iat: u64,
    exp: u64,
    jti: String,
}

/// An enrolled island: it signs a token for each request.
pub struct Enrolled {
    pub identity: Identity,
    keys: Keys,
    encoding: EncodingKey,
}

pub fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

impl Enrolled {
    pub fn new(identity: Identity, keys: Keys) -> Enrolled {
        let encoding = keys.encoding_key();
        Enrolled { identity, keys, encoding }
    }

    pub fn keys(&self) -> &Keys {
        &self.keys
    }

    /// A token valid for `TOKEN_SECONDS` from `iat`.
    pub fn token_at(&self, iat: u64) -> String {
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = Some(self.identity.key_id.clone());
        let mut jti = [0u8; 16];
        let _ = getrandom::fill(&mut jti);
        let account = self.identity.service_account_id.as_str();
        let claims = Claims { iss: account, sub: account, aud: &self.identity.platform, iat, exp: iat + TOKEN_SECONDS, jti: uuid::Builder::from_random_bytes(jti).into_uuid().to_string() };
        jsonwebtoken::encode(&header, &claims, &self.encoding).unwrap_or_default()
    }

    pub fn token(&self) -> String {
        self.token_at(unix_now())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollBody<'a> {
    token: &'a str,
    signing_key: String,
    encryption_key: String,
    agent: AgentInfo<'a>,
}

#[derive(Serialize)]
struct AgentInfo<'a> {
    version: &'a str,
    os: &'a str,
    arch: &'a str,
}

#[derive(Deserialize)]
struct IslandRef {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Enrollment {
    island: IslandRef,
    organization: Organization,
    service_account_id: String,
    key_id: String,
}

#[derive(Debug, PartialEq)]
pub enum EnrollError {
    /// The platform refused the token or the keys: trying again does not help.
    Refused(String),
    /// A network error or a 5xx answer.
    Retry(String),
}

/// `error` of a JSON answer, or the answer's text.
pub fn error_text(body: &str) -> String {
    let text = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").map(|e| e.as_str().map_or_else(|| e.to_string(), str::to_string)))
        .unwrap_or_else(|| body.trim().to_string());
    text.chars().take(500).collect()
}

/// Enrolls the island with a one-use token; the identity is not saved here.
pub async fn enroll(client: &reqwest::Client, platform: &str, token: &str, keys: &Keys) -> Result<Identity, EnrollError> {
    let body = EnrollBody {
        token,
        signing_key: URL_SAFE_NO_PAD.encode(keys.signing_public()),
        encryption_key: URL_SAFE_NO_PAD.encode(keys.sealing_public()),
        agent: AgentInfo { version: env!("CARGO_PKG_VERSION"), os: crate::opamp::os(), arch: crate::opamp::arch() },
    };
    let request = client.post(format!("{platform}{ENROLL_PATH}")).timeout(TIMEOUT).header(reqwest::header::CONTENT_TYPE, "application/json").body(serde_json::to_vec(&body).unwrap_or_default());
    let response = request.send().await.map_err(|e| EnrollError::Retry(format!("La plataforma no responde ({})", crate::events::network(&e))))?;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    match status {
        200..=299 => {
            let e: Enrollment = serde_json::from_str(&text).map_err(|e| EnrollError::Retry(format!("La respuesta del alta no se entiende: {e}")))?;
            Ok(Identity {
                island_id: e.island.id,
                name: e.island.name,
                organization: e.organization,
                service_account_id: e.service_account_id,
                key_id: e.key_id,
                platform: platform.to_string(),
                instance_uid: uuid::Uuid::now_v7().to_string(),
            })
        }
        401 => Err(EnrollError::Refused("La plataforma rechazó el token de alta (401): no existe, ya se usó o venció. Crea uno nuevo en Trama › Islas".into())),
        400..=499 => Err(EnrollError::Refused(format!("La plataforma rechazó el alta ({status}): {}", error_text(&text)))),
        _ => Err(EnrollError::Retry(format!("La plataforma respondió {status} al alta"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::pkcs8::DecodePrivateKey;
    use jsonwebtoken::{DecodingKey, Validation};

    fn identity() -> Identity {
        Identity {
            island_id: "6f1c0d2e-0000-4000-8000-00000000000a".into(),
            name: "Bodega".into(),
            organization: Organization { slug: "demo".into(), name: "Organización de prueba".into() },
            service_account_id: "0c9d4c3e-1111-4111-8111-000000000001".into(),
            key_id: "4a8f6a3e-2222-4222-8222-000000000002".into(),
            platform: "http://localhost:8080".into(),
            instance_uid: "0190c0de-0000-7000-8000-000000000001".into(),
        }
    }

    #[test]
    fn the_token_is_signed_with_the_island_key_and_lives_60_seconds() {
        let keys = Keys::from_bytes([3; 32], [5; 32]);
        let public = keys.signing_public();
        let island = Enrolled::new(identity(), keys);
        let token = island.token_at(1_800_000_000);

        let header = jsonwebtoken::decode_header(&token).unwrap();
        assert_eq!((header.alg, header.typ.as_deref(), header.kid.as_deref()), (Algorithm::EdDSA, Some("JWT"), Some("4a8f6a3e-2222-4222-8222-000000000002")));
        let mut v = Validation::new(Algorithm::EdDSA);
        v.set_audience(&["http://localhost:8080"]);
        v.set_issuer(&["0c9d4c3e-1111-4111-8111-000000000001"]);
        v.validate_exp = false;
        let claims = jsonwebtoken::decode::<serde_json::Value>(&token, &DecodingKey::from_ed_der(&public), &v).unwrap().claims;
        assert_eq!(claims["sub"], claims["iss"]);
        assert_eq!((claims["iat"].as_u64(), claims["exp"].as_u64()), (Some(1_800_000_000), Some(1_800_000_060)));
        let jti = uuid::Uuid::parse_str(claims["jti"].as_str().unwrap()).unwrap();
        assert_eq!(jti.get_version_num(), 4);
        assert_ne!(island.token_at(1_800_000_000), token, "each token has its own jti");

        let other = Keys::from_bytes([4; 32], [5; 32]);
        assert!(jsonwebtoken::decode::<serde_json::Value>(&token, &DecodingKey::from_ed_der(&other.signing_public()), &v).is_err());
        let fresh = Enrolled::new(identity(), Keys::from_bytes([3; 32], [5; 32])).token();
        assert!(jsonwebtoken::decode::<serde_json::Value>(&fresh, &DecodingKey::from_ed_der(&public), &Validation::new(Algorithm::EdDSA)).is_err(), "aud must match");
    }

    #[test]
    fn the_pkcs8_header_holds_the_same_seed() {
        let keys = Keys::from_bytes([9; 32], [1; 32]);
        let mut der = PKCS8_ED25519.to_vec();
        der.extend_from_slice(&[9; 32]);
        assert_eq!(SigningKey::from_pkcs8_der(&der).unwrap().verifying_key().to_bytes(), keys.signing_public());
    }

    #[test]
    fn keys_are_saved_private_and_load_back() {
        let dir = tempfile::tempdir().unwrap();
        let folder = keys_folder(dir.path());
        assert!(Keys::load(&folder).unwrap().is_none());
        let keys = Keys::generate().unwrap();
        keys.save(&folder).unwrap();
        let loaded = Keys::load(&folder).unwrap().unwrap();
        assert_eq!((loaded.signing_public(), loaded.sealing_public()), (keys.signing_public(), keys.sealing_public()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&folder), 0o700);
            assert_eq!(mode(&folder.join(SIGNING_FILE)), 0o600);
            assert_eq!(mode(&folder.join(SEALING_FILE)), 0o600);
        }
        std::fs::remove_file(folder.join(SEALING_FILE)).unwrap();
        assert!(Keys::load(&folder).err().unwrap().contains("falta una"));

        let id = identity();
        assert_eq!(Identity::load(dir.path()).unwrap(), None);
        id.save(dir.path()).unwrap();
        assert_eq!(Identity::load(dir.path()).unwrap(), Some(id.clone()));
        let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(identity_path(dir.path())).unwrap()).unwrap();
        let keys: Vec<&str> = saved.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, ["islandId", "name", "organization", "serviceAccountId", "keyId", "platform", "instanceUid"]);
        assert_eq!(id.instance_uid_bytes().len(), 16);
    }

    #[test]
    fn the_platform_url_is_https_or_this_computer() {
        assert_eq!(platform_url("https://api.example.com/").unwrap(), "https://api.example.com");
        assert_eq!(platform_url(" http://localhost:8080 ").unwrap(), "http://localhost:8080");
        assert!(platform_url("http://api.example.com").is_err());
        assert!(platform_url("http://127.0.0.1.example.com").is_err());
        assert!(platform_url("api.example.com").is_err());
        assert_eq!(error_text(r#"{"error": "Token inválido", "code": "enrollment_invalid"}"#), "Token inválido");
    }
}
