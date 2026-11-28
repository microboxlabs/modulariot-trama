use crate::apps::{self, AppId, AppStatus, Bridge};
use crate::mcp::channel::IDENTIFIER;
use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;

fn bridge() -> Result<Bridge, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(Bridge { command: exe.to_string_lossy().into_owned(), args: vec!["mcp".into()] })
}

fn workspace() -> Result<PathBuf, String> {
    dirs::data_dir().map(|d| d.join(IDENTIFIER).join("workspace")).ok_or_else(|| "Sin carpeta de datos".into())
}

fn scripts() -> Result<PathBuf, String> {
    dirs::cache_dir().map(|d| d.join(IDENTIFIER).join("terminal")).ok_or_else(|| "Sin carpeta de caché".into())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    status: AppStatus,
    backup: Option<String>,
}

#[tauri::command]
pub async fn ai_apps_detect() -> Result<Vec<AppStatus>, String> {
    blocking(|| Ok(apps::detect_all(&bridge()?))).await
}

#[tauri::command]
pub async fn ai_app_connect(id: String) -> Result<Changed, String> {
    blocking(move || {
        let app = AppId::parse(&id)?;
        let b = bridge()?;
        let backup = apps::connect(app, &b)?;
        Ok(Changed { status: apps::detect(app, &b), backup: backup.map(|p| p.to_string_lossy().into_owned()) })
    })
    .await
}

#[tauri::command]
pub async fn ai_app_disconnect(id: String) -> Result<Changed, String> {
    blocking(move || {
        let app = AppId::parse(&id)?;
        let backup = apps::disconnect(app)?;
        Ok(Changed { status: apps::detect(app, &bridge()?), backup: backup.map(|p| p.to_string_lossy().into_owned()) })
    })
    .await
}

#[tauri::command]
pub async fn ai_app_login(id: String) -> Result<(), String> {
    blocking(move || {
        let app = AppId::parse(&id)?;
        let args = apps::login_args(app).ok_or("Esta app inicia sesión desde su propia ventana.")?;
        let bin = app_bin(app)?;
        apps::open_terminal(&scripts()?, &workspace()?, &bin, &args)
    })
    .await
}

fn app_bin(app: AppId) -> Result<PathBuf, String> {
    let name = match app {
        AppId::ClaudeCode => "claude",
        AppId::Codex => "codex",
        AppId::Gemini => "gemini",
        AppId::Grok => "grok",
        AppId::Copilot => "copilot",
        AppId::Antigravity => "agy",
        _ => return Err("No es una app de terminal.".into()),
    };
    apps::find_bin(name).ok_or_else(|| "La app no está instalada.".into())
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The installed app's own icon as a PNG data URL, or None for apps without a bundle.
#[tauri::command]
pub async fn ai_app_icon(id: String) -> Result<Option<String>, String> {
    use base64::Engine;
    blocking(move || {
        let app = AppId::parse(&id)?;
        let cache = dirs::cache_dir().map(|d| d.join(IDENTIFIER).join("icons")).ok_or("Sin carpeta de caché")?;
        Ok(apps::icon_png(app, &cache)
            .map(|png| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png))))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    id: &'static str,
    backup: Option<String>,
    error: Option<String>,
}

/// Removes Trama from every app that has a `trama` entry, the same way Quitar
/// does, and forgets the person's AI choices.
pub fn reset_all(bridge: &Bridge) -> Vec<Removed> {
    let mut out = vec![];
    for status in apps::detect_all(bridge) {
        if !status.has_entry() {
            continue;
        }
        let app = AppId::parse(status.id()).expect("known app");
        match apps::disconnect(app) {
            Ok(backup) => out.push(Removed { id: app.key(), backup: backup.map(|p| p.to_string_lossy().into_owned()), error: None }),
            Err(e) => out.push(Removed { id: app.key(), backup: None, error: Some(e) }),
        }
    }
    if let Some(p) = crate::prefs::path() {
        let _ = std::fs::remove_file(p);
    }
    out
}

#[tauri::command]
pub async fn ai_reset() -> Result<Vec<Removed>, String> {
    blocking(|| Ok(reset_all(&bridge()?))).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sent {
    /// true when the prompt was placed in the app; false when the person must paste it.
    prefilled: bool,
}

/// Hands a prompt to the AI app. The conversation then runs in that app.
#[tauri::command]
pub async fn ai_send(id: String, prompt: String) -> Result<Sent, String> {
    blocking(move || {
        let app = AppId::parse(&id)?;
        let prompt: String = prompt.chars().take(12_000).collect();
        match app {
            AppId::ClaudeDesktop => {
                let url = format!("claude://claude.ai/new?q={}", encode(&prompt));
                Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
                Ok(Sent { prefilled: true })
            }
            AppId::Cursor => {
                Command::new("/usr/bin/open").args(["-a", "Cursor"]).status().map_err(|e| e.to_string())?;
                Ok(Sent { prefilled: false })
            }
            AppId::Gemini | AppId::Copilot | AppId::Antigravity => {
                apps::open_terminal(&scripts()?, &workspace()?, &app_bin(app)?, &["-i".into(), prompt])?;
                Ok(Sent { prefilled: true })
            }
            _ => {
                apps::open_terminal(&scripts()?, &workspace()?, &app_bin(app)?, &[prompt])?;
                Ok(Sent { prefilled: true })
            }
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn encodes_prompts_for_the_deep_link() {
        assert_eq!(super::encode("Hola, ¿qué tal?"), "Hola%2C%20%C2%BFqu%C3%A9%20tal%3F");
    }
}
