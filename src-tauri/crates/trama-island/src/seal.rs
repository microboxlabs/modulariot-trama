//! Sealed values of the plan: a connection with its credential, or the board-server key. The
//! desktop app seals them with the island's X25519 public key (libsodium sealed box); only the
//! island opens them.

use crate::source::Spec;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Deserialize;
use serde_json::Value;

/// A sealed value after base64.
pub const MAX_SEALED: usize = 64 * 1024;

fn open(key: &crypto_box::SecretKey, sealed: &str) -> Result<Vec<u8>, String> {
    if sealed.len() > MAX_SEALED {
        return Err("el sobre pasa de 64 KiB".into());
    }
    let bytes = STANDARD.decode(sealed.trim()).map_err(|_| "el sobre no está en base64".to_string())?;
    key.unseal(&bytes).map_err(|_| "el sobre no abre con la clave de esta isla".into())
}

#[derive(Deserialize)]
struct ConnectionText {
    format: u32,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    settings: Option<Value>,
    #[serde(default)]
    credential: Option<Value>,
}

/// The connection inside a sealed value. Its `name` and `type` must be the ones of the entry
/// outside it.
pub fn connection(key: &crypto_box::SecretKey, name: &str, kind: &str, sealed: &str) -> Result<Spec, String> {
    let text: ConnectionText = serde_json::from_slice(&open(key, sealed)?).map_err(|_| "el contenido del sobre no es una conexión".to_string())?;
    if text.format != 1 {
        return Err(format!("el sobre tiene el formato {}; esta versión lee el 1", text.format));
    }
    if text.name != name || text.kind != kind {
        return Err("el sobre es de otra conexión".into());
    }
    Ok(Spec { name: text.name, kind: text.kind, target: text.target, settings: text.settings, credential: text.credential.filter(|c| !c.is_null()) })
}

/// Where the island serves board queries: the sharing server and the runner's key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoardServer {
    pub url: String,
    /// `<runner id>.<secret>`.
    pub token: String,
}

#[derive(Deserialize)]
struct BoardServerText {
    format: u32,
    kind: String,
    url: String,
    token: String,
}

/// The board server inside a sealed value; its token must belong to `runner_id`.
pub fn board_server(key: &crypto_box::SecretKey, runner_id: &str, sealed: &str) -> Result<BoardServer, String> {
    let text: BoardServerText = serde_json::from_slice(&open(key, sealed)?).map_err(|_| "el contenido del sobre no es un servidor de pizarras".to_string())?;
    if text.format != 1 || text.kind != "board-server" {
        return Err("el contenido del sobre no es un servidor de pizarras".into());
    }
    if !crate::identity::secure(&text.url) {
        return Err("el servidor de pizarras usa https; http solo en este computador".into());
    }
    if text.token.split_once('.').is_none_or(|(id, secret)| id != runner_id || secret.is_empty()) {
        return Err("la clave del sobre es de otro servidor de pizarras".into());
    }
    Ok(BoardServer { url: text.url.trim_end_matches('/').to_string(), token: text.token })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crypto_box::aead::OsRng;
    use serde_json::json;

    pub(crate) fn seal(key: &crypto_box::SecretKey, plaintext: &Value) -> String {
        STANDARD.encode(key.public_key().seal(&mut OsRng, &serde_json::to_vec(plaintext).unwrap()).unwrap())
    }

    fn key() -> crypto_box::SecretKey {
        crypto_box::SecretKey::from([11; 32])
    }

    #[test]
    fn a_connection_opens_with_the_island_key_and_must_match_its_entry() {
        let k = key();
        let secret = uuid::Uuid::now_v7().to_string();
        let plaintext = json!({
            "format": 1, "name": "c-erp", "type": "POSTGRESQL", "target": "db.local:5432/ventas",
            "settings": { "host": "db.local", "port": 5432, "database": "ventas", "tls": "verify-full" },
            "credential": { "kind": "USERNAME_PASSWORD", "username": "lector", "password": secret }
        });
        let sealed = seal(&k, &plaintext);
        let spec = connection(&k, "c-erp", "POSTGRESQL", &sealed).unwrap();
        assert_eq!((spec.name.as_str(), spec.kind.as_str(), spec.target.as_deref()), ("c-erp", "POSTGRESQL", Some("db.local:5432/ventas")));
        assert_eq!(spec.credential.as_ref().unwrap()["password"], secret);
        assert_eq!(spec.settings.as_ref().unwrap()["host"], "db.local");

        assert!(connection(&k, "c-otra", "POSTGRESQL", &sealed).unwrap_err().contains("otra conexión"));
        assert!(connection(&k, "c-erp", "MYSQL", &sealed).unwrap_err().contains("otra conexión"));
        let other = crypto_box::SecretKey::from([12; 32]);
        assert!(connection(&other, "c-erp", "POSTGRESQL", &sealed).unwrap_err().contains("no abre"));
        assert!(connection(&k, "c-erp", "POSTGRESQL", "no es base64!").unwrap_err().contains("base64"));
        assert!(connection(&k, "c-erp", "POSTGRESQL", &"A".repeat(MAX_SEALED + 4)).unwrap_err().contains("64 KiB"));
        let future = seal(&k, &json!({ "format": 2, "name": "c-erp", "type": "POSTGRESQL" }));
        assert!(connection(&k, "c-erp", "POSTGRESQL", &future).unwrap_err().contains("formato 2"));
        assert!(connection(&k, "c-erp", "POSTGRESQL", &seal(&k, &json!(["x"]))).is_err());

        let sqlite = seal(&k, &json!({ "format": 1, "name": "c-bodega", "type": "SQLITE", "target": "/datos/bodega.db", "settings": { "path": "/datos/bodega.db" }, "credential": null }));
        assert_eq!(connection(&k, "c-bodega", "SQLITE", &sqlite).unwrap().credential, None);
    }

    #[test]
    fn a_board_server_is_https_or_local_and_its_token_names_the_runner() {
        let k = key();
        let runner = "AbCdEfGhIjKlMnOpQrStUv";
        let open = |url: &str, token: &str| board_server(&k, runner, &seal(&k, &json!({ "format": 1, "kind": "board-server", "url": url, "token": token })));
        assert_eq!(open("https://trama.example.com/", &format!("{runner}.s3cret")).unwrap(), BoardServer { url: "https://trama.example.com".into(), token: format!("{runner}.s3cret") });
        assert!(open("http://127.0.0.1:8787", &format!("{runner}.s3cret")).is_ok());
        assert!(open("http://localhost:8787", &format!("{runner}.s3cret")).is_ok());
        assert!(open("http://trama.example.com", &format!("{runner}.s3cret")).unwrap_err().contains("https"));
        assert!(open("https://trama.example.com", "OtroRunnerOtroRunnerXY.s3cret").unwrap_err().contains("otro servidor"));
        assert!(open("https://trama.example.com", &format!("{runner}.")).is_err());
        assert!(open("https://trama.example.com", runner).is_err());
        let wrong = seal(&k, &json!({ "format": 1, "kind": "connection", "url": "https://trama.example.com", "token": format!("{runner}.s") }));
        assert!(board_server(&k, runner, &wrong).is_err());
    }
}
