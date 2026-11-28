//! Detects the Claude apps on this machine. Claude Code is asked through its
//! documented `claude auth status` command; its credential files are never read.

use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCode {
    version: Option<String>,
    logged_in: bool,
    auth_method: Option<String>,
    email: Option<String>,
    org_name: Option<String>,
    subscription: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeApps {
    code: Option<ClaudeCode>,
    desktop: bool,
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Apps started from Finder do not get the shell PATH, so the usual install
/// locations are checked too.
fn find_claude() -> Option<PathBuf> {
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(h) = home() {
        dirs.push(h.join(".local/bin"));
        dirs.push(h.join(".claude/local"));
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs.into_iter().map(|d| d.join(exe)).find(|p| p.is_file())
}

fn run(bin: &Path, args: &[&str]) -> Option<String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < Duration::from_secs(10) => {
                std::thread::sleep(Duration::from_millis(50))
            }
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

fn detect_code() -> Option<ClaudeCode> {
    let bin = find_claude()?;
    let version = run(&bin, &["-v"]).filter(|s| !s.is_empty());
    let status: Value = run(&bin, &["auth", "status"])
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    Some(ClaudeCode {
        version,
        logged_in: status.get("loggedIn").and_then(Value::as_bool).unwrap_or(false),
        auth_method: text(&status, "authMethod"),
        email: text(&status, "email"),
        org_name: text(&status, "orgName"),
        subscription: text(&status, "subscriptionType"),
    })
}

fn detect_desktop() -> bool {
    if cfg!(target_os = "macos") {
        let mut apps = vec![PathBuf::from("/Applications/Claude.app")];
        if let Some(h) = home() {
            apps.push(h.join("Applications/Claude.app"));
        }
        apps.iter().any(|p| p.is_dir())
    } else if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .map(|d| PathBuf::from(d).join("AnthropicClaude").is_dir())
            .unwrap_or(false)
    } else {
        false
    }
}

#[tauri::command]
pub async fn claude_detect() -> ClaudeApps {
    tauri::async_runtime::spawn_blocking(|| ClaudeApps {
        code: detect_code(),
        desktop: detect_desktop(),
    })
    .await
    .unwrap_or(ClaudeApps { code: None, desktop: false })
}
