use crate::apps::{self, AppId, AppStatus, Bridge};
use crate::mcp::channel::IDENTIFIER;
use serde::Serialize;
use std::path::PathBuf;
#[cfg(not(windows))]
use std::process::Command;

fn bridge() -> Result<Bridge, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(Bridge { command: exe.to_string_lossy().into_owned(), args: vec!["mcp".into()] })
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

/// Hands a prompt to an app that does not run inside Trama: Claude Desktop through its
/// documented link, Cursor by opening it (the composer copies the prompt).
#[tauri::command]
pub async fn ai_send(id: String, prompt: String) -> Result<Sent, String> {
    blocking(move || send_to_app(&id, &prompt)).await
}

fn send_to_app(id: &str, prompt: &str) -> Result<Sent, String> {
    let app = AppId::parse(id)?;
    match app {
        AppId::ClaudeDesktop => {
            let prompt: String = prompt.chars().take(12_000).collect();
            let url = format!("claude://claude.ai/new?q={}", encode(&prompt));
            #[cfg(windows)]
            tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())?;
            #[cfg(not(windows))]
            Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
            Ok(Sent { prefilled: true })
        }
        AppId::Cursor => {
            #[cfg(windows)]
            {
                let exe = apps::app_bundle(AppId::Cursor).or_else(|| apps::find_bin("cursor")).ok_or("La app no está instalada.")?;
                apps::quiet_command(exe).spawn().map_err(|e| e.to_string())?;
            }
            #[cfg(not(windows))]
            Command::new("/usr/bin/open").args(["-a", "Cursor"]).status().map_err(|e| e.to_string())?;
            Ok(Sent { prefilled: false })
        }
        _ => Err("Esta app se ejecuta dentro de Trama: usa la sesión del proyecto.".into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    run: u64,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn pty_start<R: tauri::Runtime>(
    handle: tauri::AppHandle<R>,
    project: String,
    app: String,
    prompt: Option<String>,
    mode: String,
    cols: u16,
    rows: u16,
    model: Option<String>,
    resume: Option<String>,
    session_id: Option<String>,
    images: Option<Vec<String>>,
    effort: Option<String>,
    permission: Option<String>,
) -> Result<Started, String> {
    use tauri::Manager;
    let id = AppId::parse(&app)?;
    let (root, name) = {
        let reg = handle.state::<crate::projects::Projects>();
        let root = reg.root(&project)?;
        let name = reg.snapshot().projects.into_iter().find(|p| p.id == project).map(|p| p.name).unwrap_or_default();
        (root, name)
    };
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = crate::sessions::session_dir(&project)?;
    let opts = crate::sessions::Options { model, resume, session_id, images: images.unwrap_or_default(), effort, permission };
    let launch = crate::sessions::launch_with(id, &exe, &dir, &name, prompt.as_deref(), crate::sessions::Mode::parse(&mode), &opts)?;
    let sessions = handle.state::<crate::sessions::Sessions>();
    let run = sessions.start(&handle, &project, &root, launch, id, cols.max(20), rows.max(5))?;
    Ok(Started { run })
}

#[tauri::command]
pub fn pty_write(sessions: tauri::State<'_, crate::sessions::Sessions>, project: String, data: String) -> Result<(), String> {
    sessions.write(&project, &data)
}

#[tauri::command]
pub fn pty_resize(sessions: tauri::State<'_, crate::sessions::Sessions>, project: String, cols: u16, rows: u16) {
    sessions.resize(&project, cols.max(20), rows.max(5));
}

#[tauri::command]
pub fn pty_stop(sessions: tauri::State<'_, crate::sessions::Sessions>, project: String) {
    sessions.stop(&project);
}

/// The project's session list, kept by Trama in its own app data.
#[tauri::command]
pub fn session_index_read(project: String) -> Result<String, String> {
    if !crate::projects::valid_board_id(&project) {
        return Err("Proyecto no válido.".into());
    }
    Ok(std::fs::read_to_string(crate::sessions::session_dir(&project)?.join("index.json")).unwrap_or_else(|_| "[]".into()))
}

#[tauri::command]
pub fn session_index_write(project: String, text: String) -> Result<(), String> {
    if !crate::projects::valid_board_id(&project) || serde_json::from_str::<Vec<serde_json::Value>>(&text).is_err() {
        return Err("Índice no válido.".into());
    }
    let dir = crate::sessions::session_dir(&project)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("index.json"), text).map_err(|e| e.to_string())
}

/// Opens the person's own terminal in the project folder with the app's CLI.
#[tauri::command]
pub async fn pty_external<R: tauri::Runtime>(handle: tauri::AppHandle<R>, project: String, app: String) -> Result<(), String> {
    use tauri::Manager;
    let id = AppId::parse(&app)?;
    let root = handle.state::<crate::projects::Projects>().root(&project)?;
    blocking(move || apps::open_terminal(&scripts()?, &root, &app_bin(id)?, &[])).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn encodes_prompts_for_the_deep_link() {
        assert_eq!(super::encode("Hola, ¿qué tal?"), "Hola%2C%20%C2%BFqu%C3%A9%20tal%3F");
    }
}
