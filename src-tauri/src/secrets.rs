//! Secrets live in the OS credential store (macOS Keychain, Windows Credential
//! Manager, Secret Service on Linux), never on disk.

use keyring::{Entry, Error};

const SERVICE: &str = "com.microboxlabs.trama";
const SESSION: &str = "modulariot-session";

fn entry(account: &str) -> Result<Entry, String> {
    Entry::new(SERVICE, account).map_err(|e| e.to_string())
}

fn read(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn write(account: &str, value: &str) -> Result<(), String> {
    entry(account)?.set_password(value).map_err(|e| e.to_string())
}

fn delete(account: &str) -> Result<(), String> {
    match entry(account)?.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn session_read() -> Result<Option<String>, String> {
    read(SESSION)
}

#[tauri::command]
pub fn session_write(value: String) -> Result<(), String> {
    write(SESSION, &value)
}

#[tauri::command]
pub fn session_delete() -> Result<(), String> {
    delete(SESSION)
}
