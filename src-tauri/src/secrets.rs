//! Release builds keep secrets in the OS credential store (macOS Keychain,
//! Windows Credential Manager, Secret Service on Linux). Debug builds use a
//! 0600 file in the app data directory instead: each rebuild changes the
//! binary's ad-hoc signature, so the Keychain would prompt on every restart.

use std::sync::Mutex;

const SERVICE: &str = "com.microboxlabs.trama";
const SESSION: &str = "modulariot-session";

#[cfg_attr(debug_assertions, allow(dead_code))]
const NO_KEYRING: &str = "Trama guarda tu sesión y tus credenciales en el llavero del sistema, y no encontró uno activo. \
Abre o instala un llavero, como gnome-keyring o KeePassXC con la integración Secret Service activada, y vuelve a abrir Trama.";

/// The credential store's error as the person reads it. On Linux a missing Secret Service gets its own message.
#[cfg_attr(debug_assertions, allow(dead_code))]
fn describe(e: &keyring::Error, linux: bool) -> String {
    match e {
        keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_) if linux => format!("{NO_KEYRING} ({e})"),
        _ => e.to_string(),
    }
}

#[cfg(not(debug_assertions))]
mod store {
    use keyring::{Entry, Error};

    pub const KIND: &str = "keychain";

    fn fail(e: Error) -> String {
        super::describe(&e, cfg!(target_os = "linux"))
    }

    fn entry(account: &str) -> Result<Entry, String> {
        Entry::new(super::SERVICE, account).map_err(fail)
    }

    pub fn read(account: &str) -> Result<Option<String>, String> {
        match entry(account)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(e) => Err(fail(e)),
        }
    }

    pub fn write(account: &str, value: &str) -> Result<(), String> {
        entry(account)?.set_password(value).map_err(fail)
    }

    pub fn delete(account: &str) -> Result<(), String> {
        match entry(account)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(e) => Err(fail(e)),
        }
    }
}

#[cfg(debug_assertions)]
mod store {
    use std::path::{Path, PathBuf};

    pub const KIND: &str = "file";

    fn dir() -> Result<PathBuf, String> {
        dirs::data_dir().map(|d| d.join(super::SERVICE).join("dev-secrets")).ok_or_else(|| "no data directory".into())
    }

    pub fn read(account: &str) -> Result<Option<String>, String> {
        read_in(&dir()?, account)
    }

    pub fn write(account: &str, value: &str) -> Result<(), String> {
        write_in(&dir()?, account, value)
    }

    pub fn delete(account: &str) -> Result<(), String> {
        delete_in(&dir()?, account)
    }

    pub fn read_in(dir: &Path, account: &str) -> Result<Option<String>, String> {
        match std::fs::read_to_string(dir.join(account)) {
            Ok(v) => Ok(Some(v)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn write_in(dir: &Path, account: &str, value: &str) -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
            opts.mode(0o600);
        }
        let tmp = dir.join(format!("{account}.tmp"));
        std::io::Write::write_all(&mut opts.open(&tmp).map_err(|e| e.to_string())?, value.as_bytes()).map_err(|e| e.to_string())?;
        std::fs::rename(tmp, dir.join(account)).map_err(|e| e.to_string())
    }

    pub fn delete_in(dir: &Path, account: &str) -> Result<(), String> {
        match std::fs::remove_file(dir.join(account)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

const REFRESH: &str = "modulariot-refresh";

type Cache = Mutex<Option<Option<String>>>;

/// Values as last read or written in this process; each store entry is read at most once.
static SESSION_CACHE: Cache = Mutex::new(None);
static REFRESH_CACHE: Cache = Mutex::new(None);

fn cached_read(cache: &Cache, account: &str) -> Result<Option<String>, String> {
    let mut cache = cache.lock().unwrap();
    if let Some(v) = cache.as_ref() {
        return Ok(v.clone());
    }
    let v = store::read(account)?;
    *cache = Some(v.clone());
    Ok(v)
}

fn cached_write(cache: &Cache, account: &str, value: String) -> Result<(), String> {
    store::write(account, &value)?;
    *cache.lock().unwrap() = Some(Some(value));
    Ok(())
}

fn cached_delete(cache: &Cache, account: &str) -> Result<(), String> {
    store::delete(account)?;
    *cache.lock().unwrap() = Some(None);
    Ok(())
}

#[tauri::command]
pub fn session_read() -> Result<Option<String>, String> {
    cached_read(&SESSION_CACHE, SESSION)
}

#[tauri::command]
pub fn session_write(value: String) -> Result<(), String> {
    cached_write(&SESSION_CACHE, SESSION, value)
}

#[tauri::command]
pub fn session_delete() -> Result<(), String> {
    cached_delete(&SESSION_CACHE, SESSION)
}

/// The identity provider's refresh token of the session.
#[tauri::command]
pub fn refresh_token_read() -> Result<Option<String>, String> {
    cached_read(&REFRESH_CACHE, REFRESH)
}

#[tauri::command]
pub fn refresh_token_write(value: String) -> Result<(), String> {
    cached_write(&REFRESH_CACHE, REFRESH, value)
}

#[tauri::command]
pub fn refresh_token_delete() -> Result<(), String> {
    cached_delete(&REFRESH_CACHE, REFRESH)
}

/// The stored value, or a new one from `make` saved for next time.
pub fn get_or_create(account: &str, make: impl FnOnce() -> String) -> Result<String, String> {
    if let Some(v) = store::read(account)?.filter(|v| !v.is_empty()) {
        return Ok(v);
    }
    let v = make();
    store::write(account, &v)?;
    Ok(v)
}

/// "keychain" or "file", for Configuración › Acerca de.
#[tauri::command]
pub fn secret_store_kind() -> &'static str {
    store::KIND
}

#[cfg(test)]
mod describe_tests {
    use super::describe;

    #[test]
    fn a_missing_keyring_on_linux_names_one_to_install() {
        let missing = keyring::Error::PlatformFailure("org.freedesktop.secrets was not provided".into());
        let text = describe(&missing, true);
        assert!(text.contains("gnome-keyring") && text.contains("KeePassXC") && text.contains("org.freedesktop.secrets"), "{text}");
        assert_eq!(describe(&missing, false), missing.to_string());
        assert_eq!(describe(&keyring::Error::NoEntry, true), keyring::Error::NoEntry.to_string());
    }
}

#[cfg(all(test, debug_assertions))]
mod tests {
    use super::store::{delete_in, read_in, write_in};

    #[test]
    fn file_store_writes_reads_and_deletes_privately() {
        let dir = std::env::temp_dir().join(format!("trama-secrets-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(read_in(&dir, "s").unwrap(), None);
        write_in(&dir, "s", "uno").unwrap();
        write_in(&dir, "s", "dos").unwrap();
        assert_eq!(read_in(&dir, "s").unwrap().as_deref(), Some("dos"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir.join("s")), 0o600);
            assert_eq!(mode(&dir), 0o700);
        }
        delete_in(&dir, "s").unwrap();
        delete_in(&dir, "s").unwrap();
        assert_eq!(read_in(&dir, "s").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
