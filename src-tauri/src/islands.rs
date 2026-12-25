//! Seals a connection with its credential, or the board-server key, for an island with the island's
//! X25519 public key (libsodium sealed box). Only the sealed bytes leave this module.

use crate::dashboard::client::DashboardClient;
use crate::dashboard::Dashboard;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::{alphabet, Engine};
use crypto_box::aead::OsRng;
use crypto_box::PublicKey;
use dashboard_core::DataSourceKind;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::Url;

/// A sealed value, after base64, is at most 64 KiB.
const MAX_SEALED: usize = 64 * 1024;
const RUNNER_ID_LEN: usize = 22;
const PUBLIC_KEY: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

#[derive(Serialize, Debug, PartialEq)]
pub struct SealFailure {
    pub code: String,
    pub message: String,
}

fn fail(code: &str, message: impl Into<String>) -> SealFailure {
    SealFailure { code: code.into(), message: message.into() }
}

#[derive(Serialize, Debug)]
pub struct SealedConnection {
    #[serde(rename = "type")]
    pub kind: DataSourceKind,
    pub sealed: String,
}

#[derive(Serialize, Debug)]
pub struct Sealed {
    pub sealed: String,
}

/// The island's public key: 32 bytes in base64url.
pub fn public_key(raw: &str) -> Result<PublicKey, SealFailure> {
    let bad = || fail("invalid_key", "La clave de cifrado de la isla no es válida.");
    let bytes: [u8; 32] = PUBLIC_KEY.decode(raw.trim()).map_err(|_| bad())?.try_into().map_err(|_| bad())?;
    Ok(PublicKey::from(bytes))
}

/// A sealed box in standard base64 with padding.
pub fn seal(key: &PublicKey, plaintext: &[u8]) -> Result<String, SealFailure> {
    let sealed = key.seal(&mut OsRng, plaintext).map_err(|_| fail("internal", "No se pudo cifrar."))?;
    let text = STANDARD.encode(sealed);
    if text.len() > MAX_SEALED {
        return Err(fail("too_large", "Cifrada pasa de 64 KiB, el máximo que guarda la plataforma."));
    }
    Ok(text)
}

/// The connection as the island reads it once opened: `name` is the connection's id on this computer.
pub fn connection_plaintext(client: &DashboardClient, id: &str) -> Result<(DataSourceKind, Value), SealFailure> {
    let ds = client.datasource(id).map_err(|e| fail("internal", e.message))?.ok_or_else(|| fail("connection_missing", "La conexión ya no existe en este equipo."))?;
    if matches!(ds.kind, DataSourceKind::Mapbox | DataSourceKind::Modulariot | DataSourceKind::Project) {
        return Err(fail("connection_type_not_sealable", format!("La conexión «{}» no se envía a una isla.", ds.name)));
    }
    let credential = match &ds.credential_ref {
        Some(r) => client
            .export_credential(r)
            .map_err(|e| fail("internal", e.message))?
            .ok_or_else(|| fail("credential_missing", format!("La credencial de «{}» ya no existe en este equipo.", ds.name)))?,
        None => Value::Null,
    };
    let plaintext = json!({
        "format": 1,
        "name": ds.id,
        "type": ds.kind,
        "target": ds.target,
        "settings": ds.settings.clone().unwrap_or_default(),
        "credential": credential,
    });
    Ok((ds.kind, plaintext))
}

pub fn seal_connection(client: &DashboardClient, connection_id: &str, public_key_text: &str) -> Result<SealedConnection, SealFailure> {
    let key = public_key(public_key_text)?;
    let (kind, plaintext) = connection_plaintext(client, connection_id)?;
    let bytes = serde_json::to_vec(&plaintext).map_err(|e| fail("internal", e.to_string()))?;
    Ok(SealedConnection { kind, sealed: seal(&key, &bytes)? })
}

/// https anywhere; http only to localhost or 127.0.0.1, as the island accepts it. No trailing slash.
pub fn board_server_url(raw: &str) -> Result<String, SealFailure> {
    let bad = || fail("invalid_server", "La dirección del servidor de pizarras no es válida.");
    let text = raw.trim().trim_end_matches('/');
    let url = Url::parse(text).map_err(|_| bad())?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(bad());
    }
    match url.scheme() {
        "https" => Ok(text.into()),
        "http" if matches!(url.host_str(), Some("localhost" | "127.0.0.1")) => Ok(text.into()),
        _ => Err(fail("invalid_server", "El servidor de pizarras debe usar https.")),
    }
}

/// `<runner id>.<secret>`, as the sharing server returns it when it creates a runner.
fn runner_token(raw: &str) -> Result<&str, SealFailure> {
    let token = raw.trim();
    let valid = token.split_once('.').is_some_and(|(id, secret)| {
        id.len() == RUNNER_ID_LEN && id.bytes().all(|b| b.is_ascii_alphanumeric()) && !secret.is_empty() && secret.bytes().all(|b| b.is_ascii_graphic())
    });
    if valid {
        Ok(token)
    } else {
        Err(fail("invalid_token", "La clave del servidor de pizarras no es válida."))
    }
}

pub fn seal_board_server(url: &str, token: &str, public_key_text: &str) -> Result<Sealed, SealFailure> {
    let key = public_key(public_key_text)?;
    let plaintext = json!({ "format": 1, "kind": "board-server", "url": board_server_url(url)?, "token": runner_token(token)? });
    let bytes = serde_json::to_vec(&plaintext).map_err(|e| fail("internal", e.to_string()))?;
    Ok(Sealed { sealed: seal(&key, &bytes)? })
}

/// Sealing reads the connection's secret, so only the app's own window may ask, as for `share_publish`.
pub fn from_app(label: &str, page: &Url) -> Result<(), SealFailure> {
    if label != "main" || !crate::dashboard::app_page(page) {
        return Err(fail("forbidden", "Solo la ventana de Trama puede cifrar para una isla."));
    }
    Ok(())
}

#[tauri::command]
pub async fn island_seal_connection(state: tauri::State<'_, Dashboard>, webview: tauri::Webview, connection_id: String, public_key: String) -> Result<SealedConnection, SealFailure> {
    from_app(webview.label(), &webview.url().map_err(|e| fail("internal", e.to_string()))?)?;
    let client = state.local.client().map_err(|e| fail("internal", e))?;
    seal_connection(&client, &connection_id, &public_key)
}

#[tauri::command]
pub async fn island_seal_board_server(webview: tauri::Webview, url: String, token: String, public_key: String) -> Result<Sealed, SealFailure> {
    from_app(webview.label(), &webview.url().map_err(|e| fail("internal", e.to_string()))?)?;
    seal_board_server(&url, &token, &public_key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dashboard::client::Actor;
    use crate::dashboard::connections::{self, CredentialChange, SaveInput};
    use crate::dashboard::Local;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use crypto_box::SecretKey;
    use serde_json::Map;

    const SECRET: &str = "pw-isla-SECRET-0123456789";

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("trama-islands-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn island_keys() -> (SecretKey, String) {
        let secret = SecretKey::generate(&mut OsRng);
        let public = URL_SAFE_NO_PAD.encode(secret.public_key().as_bytes());
        (secret, public)
    }

    fn open(secret: &SecretKey, sealed: &str) -> Value {
        let bytes = STANDARD.decode(sealed).expect("standard base64 with padding");
        serde_json::from_slice(&secret.unseal(&bytes).expect("opens with the island's key")).unwrap()
    }

    fn save(local: &Local, name: &str, kind: &str, settings: Option<Value>, target: Option<&str>, credential: CredentialChange) -> String {
        let client = local.client().unwrap();
        let input = SaveInput {
            id: None,
            name: name.into(),
            kind: kind.into(),
            description: None,
            is_active: true,
            target: target.map(Into::into),
            settings: settings.map(|s| s.as_object().unwrap().clone()),
            credential,
        };
        connections::save(&client, &local.guard(), input, &Actor::person()).unwrap().datasource.id
    }

    #[test]
    fn a_sealed_connection_opens_with_the_island_key_only() {
        let dir = temp("connection");
        let local = Local::for_test(dir.clone(), "k".repeat(44));
        let settings = json!({ "host": "db.ejemplo.com", "port": 5432, "database": "ventas", "tls": "verify-full" });
        let login = CredentialChange::Set { value: json!({ "kind": "USERNAME_PASSWORD", "username": "lector", "password": SECRET }), name: Some("Lector".into()) };
        let id = save(&local, "Ventas", "POSTGRESQL", Some(settings), None, login);
        let client = local.client().unwrap();
        let stored = client.datasource(&id).unwrap().unwrap();
        let (secret, public) = island_keys();

        let out = seal_connection(&client, &id, &public).unwrap();
        assert_eq!(out.kind, DataSourceKind::Postgresql);
        let answer = serde_json::to_value(&out).unwrap();
        assert_eq!(answer["type"], "POSTGRESQL");
        assert!(!answer.to_string().contains(SECRET));
        assert_eq!(
            open(&secret, &out.sealed),
            json!({
                "format": 1, "name": id, "type": "POSTGRESQL", "target": "db.ejemplo.com:5432/ventas", "settings": stored.settings.clone().unwrap(),
                "credential": { "kind": "USERNAME_PASSWORD", "username": "lector", "password": SECRET },
            })
        );
        assert_eq!(open(&secret, &out.sealed)["settings"]["host"], "db.ejemplo.com");
        let (other, _) = island_keys();
        assert!(other.unseal(&STANDARD.decode(&out.sealed).unwrap()).is_err());
        assert_ne!(seal_connection(&client, &id, &public).unwrap().sealed, out.sealed, "each seal uses a new ephemeral key");

        let file = save(&local, "Bodega", "SQLITE", Some(json!({ "path": "/datos/bodega.db" })), None, CredentialChange::None);
        let sqlite = open(&secret, &seal_connection(&client, &file, &public).unwrap().sealed);
        assert_eq!((&sqlite["credential"], &sqlite["settings"]["path"], &sqlite["target"]), (&Value::Null, &json!("/datos/bodega.db"), &json!("/datos/bodega.db")));
        let rest = save(&local, "Flota", "POSTGREST", None, Some("https://datos.ejemplo.com/rest/v1"), CredentialChange::Set { value: json!({ "kind": "BEARER", "token": SECRET }), name: None });
        let postgrest = open(&secret, &seal_connection(&client, &rest, &public).unwrap().sealed);
        assert_eq!((&postgrest["settings"], &postgrest["credential"]["token"]), (&Value::Object(Map::new()), &json!(SECRET)));

        let mapbox = CredentialChange::Set { value: json!({ "kind": "API_KEY_QUERY", "param": "access_token", "value": "pk.public-0123456789" }), name: None };
        let map = save(&local, "Mapas", "MAPBOX", None, None, mapbox);
        assert_eq!(seal_connection(&client, &map, &public).unwrap_err().code, "connection_type_not_sealable");
        assert_eq!(seal_connection(&client, "c-nada", &public).unwrap_err().code, "connection_missing");
        for key in ["", "no-es-base64!", &URL_SAFE_NO_PAD.encode([7u8; 31])] {
            assert_eq!(seal_connection(&client, &id, key).unwrap_err().code, "invalid_key", "{key}");
        }
        let padded = STANDARD.encode(other.public_key().as_bytes()).replace('+', "-").replace('/', "_");
        assert!(seal_connection(&client, &id, &padded).is_ok(), "padding is accepted");
        drop(client);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_board_server_key_is_sealed_with_its_url_and_runner_token() {
        let (secret, public) = island_keys();
        let token = format!("{}.{}", "R".repeat(22), "s3cret_value-0123");
        let out = seal_board_server("https://trama.example.com/", &token, &public).unwrap();
        assert_eq!(open(&secret, &out.sealed), json!({ "format": 1, "kind": "board-server", "url": "https://trama.example.com", "token": token }));
        assert!(!serde_json::to_string(&out).unwrap().contains("s3cret"));
        assert!(seal_board_server("http://127.0.0.1:8787", &token, &public).is_ok());
        assert!(seal_board_server("http://localhost:8787/", &token, &public).is_ok());
        for url in ["http://trama.example.com", "ftp://127.0.0.1", "https://user:pw@trama.example.com", "https://trama.example.com/?x=1", "nada"] {
            assert_eq!(seal_board_server(url, &token, &public).unwrap_err().code, "invalid_server", "{url}");
        }
        for bad in ["", "sin-punto", "corto.secreto", &format!("{}.", "R".repeat(22)), &format!("{}.con espacio", "R".repeat(22))] {
            assert_eq!(seal_board_server("https://trama.example.com", bad, &public).unwrap_err().code, "invalid_token", "{bad}");
        }
        assert_eq!(seal_board_server("https://trama.example.com", &token, "corta").unwrap_err().code, "invalid_key");
    }

    #[test]
    fn only_the_main_window_on_an_app_page_may_seal() {
        let page = |u: &str| Url::parse(u).unwrap();
        assert!(from_app("main", &page("tauri://localhost/")).is_ok());
        assert!(from_app("main", &page("http://localhost:1420/")).is_ok());
        assert!(from_app("main", &page("http://tauri.localhost/")).is_ok());
        assert_eq!(from_app("viewer", &page("tauri://localhost/")).unwrap_err().code, "forbidden");
        assert_eq!(from_app("main", &page("https://example.com/")).unwrap_err().code, "forbidden");
        assert_eq!(from_app("main", &page("http://localhost.example.com/")).unwrap_err().code, "forbidden");
    }
}
