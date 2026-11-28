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

/// AI credentials are named `ai.<provider>.<kind>`; anything else is refused so
/// the webview cannot reach the sign-in session or other entries.
fn ai_account(name: &str) -> Result<String, String> {
    let parts: Vec<&str> = name.split('.').collect();
    let ok = parts.len() == 3
        && parts[0] == "ai"
        && !parts[1].is_empty()
        && parts[1].chars().all(|c| c.is_ascii_lowercase())
        && (parts[2] == "subscription" || parts[2] == "api");
    if ok {
        Ok(name.to_string())
    } else {
        Err("invalid secret name".into())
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

#[tauri::command]
pub fn secret_read(name: String) -> Result<Option<String>, String> {
    read(&ai_account(&name)?)
}

#[tauri::command]
pub fn secret_write(name: String, value: String) -> Result<(), String> {
    write(&ai_account(&name)?, &value)
}

#[tauri::command]
pub fn secret_delete(name: String) -> Result<(), String> {
    delete(&ai_account(&name)?)
}

#[cfg(test)]
mod tests {
    use super::ai_account;

    #[test]
    fn accepts_only_ai_entries() {
        assert!(ai_account("ai.openai.api").is_ok());
        assert!(ai_account("ai.copilot.subscription").is_ok());
        assert!(ai_account("modulariot-session").is_err());
        assert!(ai_account("ai.openai.other").is_err());
        assert!(ai_account("ai.Open-AI.api").is_err());
        assert!(ai_account("ai..api").is_err());
    }
}
