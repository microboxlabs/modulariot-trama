//! One interactive agent CLI per project, running in a pseudo-terminal inside the
//! project folder. The webview shows the terminal and types into it; Claude Code
//! sessions also report what they do through hooks (`trama hook <event>`).

use crate::apps::{self, AppId};
use crate::mcp::channel::{self, HOST_PID_ENV, IDENTIFIER};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Runtime};

pub const HOOK_EVENTS: [&str; 6] = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"];

struct Session {
    run: u64,
    app: AppId,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct Sessions {
    map: Mutex<HashMap<String, Session>>,
    runs: AtomicU64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    New,
    Continue,
    Login,
}

impl Mode {
    pub fn parse(s: &str) -> Mode {
        match s {
            "continue" => Mode::Continue,
            "login" => Mode::Login,
            _ => Mode::New,
        }
    }
}

pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
}

/// Per-launch choices from the composer, validated before they become arguments.
#[derive(Default, Clone, Debug)]
pub struct Options {
    pub model: Option<String>,
    /// Resume this session id instead of starting a new one.
    pub resume: Option<String>,
    /// Id to give a new session, for CLIs that accept one.
    pub session_id: Option<String>,
    /// Project-relative image paths to attach to the initial prompt, for CLIs with an image flag.
    pub images: Vec<String>,
    /// Reasoning effort level, for CLIs that document one.
    pub effort: Option<String>,
    /// Permission or approval mode, for CLIs that document one. Modes that skip all checks are refused.
    pub permission: Option<String>,
}

/// Start arguments for a reasoning effort level, only with the values each CLI documents:
/// code.claude.com/docs/en/model-config, learn.chatgpt.com/docs/config-file/config-reference,
/// antigravity.google/docs/cli/commands/effort, docs.github.com/en/copilot/reference/copilot-cli-reference.
pub fn effort_args(app: AppId, level: &str) -> Result<Vec<String>, String> {
    let ok = |levels: &[&str]| levels.contains(&level);
    match app {
        AppId::ClaudeCode if ok(&["low", "medium", "high", "xhigh", "max"]) => Ok(vec!["--effort".into(), level.into()]),
        AppId::Codex if ok(&["low", "medium", "high", "xhigh"]) => Ok(vec!["-c".into(), format!("model_reasoning_effort=\"{level}\"")]),
        AppId::Antigravity if ok(&["low", "medium", "high"]) => Ok(vec!["--effort".into(), level.into()]),
        AppId::Copilot if ok(&["low", "medium", "high"]) => Ok(vec![format!("--effort={level}")]),
        _ => Err("Nivel de razonamiento no válido.".into()),
    }
}

/// Start arguments for a permission mode. Modes that skip every check are never accepted.
pub fn permission_args(app: AppId, mode: &str) -> Result<Vec<String>, String> {
    let ok = |modes: &[&str]| modes.contains(&mode);
    let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    match app {
        AppId::ClaudeCode if ok(&["default", "acceptEdits", "plan", "auto"]) => Ok(v(&["--permission-mode", mode])),
        AppId::Codex if mode == "read-only" => Ok(v(&["--sandbox", "read-only", "--ask-for-approval", "on-request"])),
        AppId::Codex if mode == "workspace" => Ok(v(&["--sandbox", "workspace-write", "--ask-for-approval", "on-request"])),
        AppId::Gemini if ok(&["default", "auto_edit", "plan"]) => Ok(v(&["--approval-mode", mode])),
        AppId::Antigravity if ok(&["accept-edits", "auto", "plan"]) => Ok(vec![format!("--mode={mode}")]),
        _ => Err("Modo de permisos no válido.".into()),
    }
}

pub fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 60 && m.chars().all(|c| c.is_ascii_alphanumeric() || " ._-()[]".contains(c))
}

pub fn valid_session_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn valid_rel(p: &str) -> bool {
    !p.is_empty() && !p.starts_with('/') && !p.split('/').any(|s| s == ".." || s.is_empty())
}

impl Options {
    pub fn check(&self) -> Result<(), String> {
        if self.model.as_deref().is_some_and(|m| !valid_model(m)) {
            return Err("Modelo no válido.".into());
        }
        for id in [&self.resume, &self.session_id].into_iter().flatten() {
            if !valid_session_id(id) {
                return Err("Identificador de sesión no válido.".into());
            }
        }
        if self.images.iter().any(|p| !valid_rel(p)) {
            return Err("Ruta de imagen no válida.".into());
        }
        Ok(())
    }
}

pub fn session_dir(project_id: &str) -> Result<PathBuf, String> {
    dirs::data_dir()
        .map(|d| d.join(IDENTIFIER).join("sessions").join(project_id))
        .ok_or_else(|| "Sin carpeta de datos".into())
}

/// Claude Code settings for a Trama session: allow Trama's MCP tools and report events
/// through hooks. Lives in Trama's app data, never in the project.
pub fn claude_settings(exe: &Path, log: &Path) -> Value {
    let exe = exe.to_string_lossy();
    let log = log.to_string_lossy();
    let mut hooks = serde_json::Map::new();
    for event in HOOK_EVENTS {
        let mut entry = json!({ "hooks": [hook_command(&exe, event, &log, cfg!(windows))] });
        if event == "PreToolUse" || event == "PostToolUse" {
            entry["matcher"] = json!("*");
        }
        hooks.insert(event.into(), json!([entry]));
    }
    let mut settings = json!({
        "permissions": { "allow": ["mcp__trama"], "ask": ["mcp__trama__board_delete"] },
        "hooks": hooks,
    });
    if let Some(command) = status_line_command(&exe, cfg!(windows)) {
        settings["statusLine"] = json!({ "type": "command", "command": command });
    }
    settings
}

/// On Windows `args` makes Claude Code (2.1.139 or later) start the program with no shell, which there is Git Bash
/// or PowerShell. Elsewhere the shell form runs on every Claude Code version.
fn hook_command(exe: &str, event: &str, log: &str, windows: bool) -> Value {
    if windows {
        json!({ "type": "command", "command": exe, "args": ["hook", event, log], "timeout": 5 })
    } else {
        let command = format!("{} hook {event} {}", shell_quote(exe), shell_quote(log));
        json!({ "type": "command", "command": command, "timeout": 5 })
    }
}

/// No status line on Windows: it has no `args` form, so without Git Bash Claude Code runs it in PowerShell,
/// and endpoint protection (Sophos Lockdown) kills Claude Code for starting PowerShell under a WebView app.
fn status_line_command(exe: &str, windows: bool) -> Option<String> {
    (!windows).then(|| format!("{} statusline", shell_quote(exe)))
}

pub fn mcp_config(exe: &Path) -> Value {
    json!({ "mcpServers": { "trama": { "type": "stdio", "command": exe.to_string_lossy(), "args": ["mcp"] } } })
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The command line for each CLI, using its documented way to take an initial prompt
/// and, where it has one, a session-scoped way to load Trama's MCP server.
pub fn launch(app: AppId, exe: &Path, dir: &Path, project_name: &str, prompt: Option<&str>, mode: Mode) -> Result<Launch, String> {
    launch_with(app, exe, dir, project_name, prompt, mode, &Options::default())
}

pub fn launch_with(app: AppId, exe: &Path, dir: &Path, project_name: &str, prompt: Option<&str>, mode: Mode, o: &Options) -> Result<Launch, String> {
    o.check()?;
    let bin = |name: &str| apps::find_bin(name).ok_or_else(|| format!("{name} no está instalado."));
    let mut args: Vec<String> = vec![];
    let model = |flag: &str, args: &mut Vec<String>| -> Result<(), String> {
        if let Some(m) = &o.model {
            args.extend([flag.to_string(), m.clone()]);
        }
        if let Some(e) = &o.effort {
            args.extend(effort_args(app, e)?);
        }
        if let Some(p) = &o.permission {
            args.extend(permission_args(app, p)?);
        }
        Ok(())
    };
    let program = match app {
        AppId::ClaudeCode => {
            let program = bin("claude")?;
            if mode == Mode::Login {
                return Ok(Launch { program, args: vec!["auth".into(), "login".into()] });
            }
            let settings = dir.join("claude-settings.json");
            let mcp = dir.join("mcp.json");
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            std::fs::write(&settings, claude_settings(exe, &dir.join("events.jsonl")).to_string()).map_err(|e| e.to_string())?;
            std::fs::write(&mcp, mcp_config(exe).to_string()).map_err(|e| e.to_string())?;
            args.extend([
                "--remote-control".into(),
                format!("Trama · {project_name}"),
                "--settings".into(),
                settings.to_string_lossy().into_owned(),
                "--mcp-config".into(),
                mcp.to_string_lossy().into_owned(),
            ]);
            model("--model", &mut args)?;
            match (&o.resume, mode) {
                (Some(id), _) => args.extend(["--resume".into(), id.clone()]),
                (None, Mode::Continue) => args.push("--continue".into()),
                _ => {
                    if let Some(id) = &o.session_id {
                        args.extend(["--session-id".into(), id.clone()]);
                    }
                }
            }
            program
        }
        AppId::Codex => {
            let program = bin("codex")?;
            if mode == Mode::Login {
                return Ok(Launch { program, args: vec!["login".into()] });
            }
            args.extend([
                "-c".into(),
                format!("mcp_servers.trama.command={}", json!(exe.to_string_lossy())),
                "-c".into(),
                "mcp_servers.trama.args=[\"mcp\"]".into(),
                "-c".into(),
                format!("mcp_servers.trama.env_vars=[\"{HOST_PID_ENV}\"]"),
            ]);
            model("--model", &mut args)?;
            for img in &o.images {
                args.extend(["--image".into(), img.clone()]);
            }
            match (&o.resume, mode) {
                (Some(id), _) => args.extend(["resume".into(), id.clone()]),
                (None, Mode::Continue) => args.extend(["resume".into(), "--last".into()]),
                _ => {}
            }
            program
        }
        AppId::Copilot => {
            let program = bin("copilot")?;
            if mode == Mode::Login {
                return Ok(Launch { program, args: vec!["login".into()] });
            }
            args.extend(["--additional-mcp-config".into(), mcp_config(exe).to_string()]);
            if let Some(e) = &o.effort {
                args.extend(effort_args(app, e)?);
            }
            for img in &o.images {
                args.extend(["--attachment".into(), img.clone()]);
            }
            if mode == Mode::Continue {
                args.push("--continue".into());
            }
            if let Some(p) = prompt {
                args.extend(["-i".into(), p.into()]);
            }
            return Ok(Launch { program, args });
        }
        AppId::Gemini | AppId::Antigravity => {
            let program = bin(if app == AppId::Gemini { "gemini" } else { "agy" })?;
            model("--model", &mut args)?;
            if mode == Mode::Continue {
                args.extend(if app == AppId::Antigravity { vec!["--continue".into()] } else { vec!["--resume".into(), "latest".into()] });
            }
            if let Some(p) = prompt {
                args.extend(["-i".into(), p.into()]);
            }
            return Ok(Launch { program, args });
        }
        AppId::Grok => {
            let program = bin("grok")?;
            if mode == Mode::Login {
                return Ok(Launch { program, args: vec!["login".into()] });
            }
            match (&o.resume, mode) {
                (Some(id), _) => args.extend(["--resume".into(), id.clone()]),
                (None, Mode::Continue) => args.push("--continue".into()),
                _ => {
                    if let Some(id) = &o.session_id {
                        args.extend(["--session-id".into(), id.clone()]);
                    }
                }
            }
            program
        }
        AppId::ClaudeDesktop | AppId::Cursor => return Err("Esta app no se ejecuta en una terminal.".into()),
    };
    if let Some(p) = prompt {
        // --mcp-config takes several values, so the prompt must follow `--`.
        if app == AppId::ClaudeCode {
            args.push("--".into());
        }
        args.push(p.into());
    }
    Ok(Launch { program, args })
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Output<'a> {
    project: &'a str,
    run: u64,
    data: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Exit<'a> {
    project: &'a str,
    run: u64,
    code: u32,
    success: bool,
}

/// Splits bytes into the longest valid UTF-8 prefix and the incomplete tail to carry over.
pub fn utf8_split(buf: &[u8]) -> (String, Vec<u8>) {
    match std::str::from_utf8(buf) {
        Ok(s) => (s.to_string(), vec![]),
        Err(e) if e.error_len().is_none() => {
            let (ok, rest) = buf.split_at(e.valid_up_to());
            (String::from_utf8_lossy(ok).into_owned(), rest.to_vec())
        }
        Err(_) => (String::from_utf8_lossy(buf).into_owned(), vec![]),
    }
}

impl Sessions {
    #[allow(clippy::too_many_arguments)]
    pub fn start<R: Runtime>(
        &self,
        handle: &AppHandle<R>,
        project_id: &str,
        root: &Path,
        launch: Launch,
        app: AppId,
        cols: u16,
        rows: u16,
    ) -> Result<u64, String> {
        self.stop(project_id);
        let pty = native_pty_system()
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())?;
        let mut cmd = CommandBuilder::new(&launch.program);
        cmd.args(&launch.args);
        cmd.cwd(root);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("PATH", apps::child_path_for(&launch.program));
        cmd.env("TRAMA_PROJECT", project_id);
        cmd.env(HOST_PID_ENV, std::process::id().to_string());
        let mut child = pty.slave.spawn_command(cmd).map_err(|e| format!("No se pudo iniciar: {e}"))?;
        drop(pty.slave);
        let run = self.runs.fetch_add(1, Ordering::SeqCst) + 1;
        let killer = child.clone_killer();
        let mut reader = pty.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pty.master.take_writer().map_err(|e| e.to_string())?;

        let h = handle.clone();
        let project = project_id.to_string();
        std::thread::spawn(move || {
            let mut buf = [0u8; 16 * 1024];
            let mut carry: Vec<u8> = vec![];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        carry.extend_from_slice(&buf[..n]);
                        let (text, rest) = utf8_split(&carry);
                        carry = rest;
                        if !text.is_empty() {
                            let _ = h.emit_to("main", "session-output", Output { project: &project, run, data: &text });
                        }
                    }
                }
            }
        });
        let h = handle.clone();
        let project = project_id.to_string();
        std::thread::spawn(move || {
            let status = child.wait();
            let (code, success) = status.map(|s| (s.exit_code(), s.success())).unwrap_or((1, false));
            let _ = h.emit_to("main", "session-exit", Exit { project: &project, run, code, success });
        });
        self.map.lock().unwrap().insert(project_id.into(), Session { run, app, master: pty.master, writer, killer });
        Ok(run)
    }

    pub fn write(&self, project_id: &str, data: &str) -> Result<(), String> {
        let mut map = self.map.lock().unwrap();
        let s = map.get_mut(project_id).ok_or("No hay una sesión abierta.")?;
        s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
        s.writer.flush().map_err(|e| e.to_string())
    }

    pub fn resize(&self, project_id: &str, cols: u16, rows: u16) {
        if let Some(s) = self.map.lock().unwrap().get(project_id) {
            let _ = s.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    pub fn stop(&self, project_id: &str) {
        if let Some(mut s) = self.map.lock().unwrap().remove(project_id) {
            let _ = s.killer.kill();
        }
    }

    pub fn stop_all(&self) {
        let mut map = self.map.lock().unwrap();
        for (_, mut s) in map.drain() {
            let _ = s.killer.kill();
        }
    }

    pub fn running(&self, project_id: &str) -> Option<(u64, AppId)> {
        self.map.lock().unwrap().get(project_id).map(|s| (s.run, s.app))
    }
}

// ---------- hooks ----------

/// The part of a hook's input Trama keeps: event, ids, tool name, a notification category and,
/// for Stop, the agent's last message. Prompts, tool inputs and outputs are not kept.
pub fn summarise_hook(event: &str, input: &Value, final_text: Option<String>) -> Value {
    let s = |k: &str| input.get(k).and_then(Value::as_str).map(str::to_string);
    let category = s("message").map(|m| {
        let m = m.to_lowercase();
        if m.contains("permission") {
            "permission"
        } else if m.contains("waiting for your input") || m.contains("waiting for input") {
            "idle"
        } else {
            "other"
        }
    });
    json!({
        "event": event,
        "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
        "sessionId": s("session_id"),
        "cwd": s("cwd"),
        "tool": s("tool_name"),
        "permissionMode": s("permission_mode"),
        "effort": input.pointer("/effort/level").and_then(Value::as_str),
        "notification": category,
        "finalText": final_text,
    })
}

/// Text of the last assistant message in a Claude Code transcript (JSON lines).
pub fn last_assistant_text(transcript: &str) -> Option<String> {
    transcript.lines().rev().find_map(|line| {
        let v: Value = serde_json::from_str(line).ok()?;
        if v.get("type").and_then(Value::as_str) != Some("assistant") {
            return None;
        }
        let parts: Vec<&str> = v
            .pointer("/message/content")?
            .as_array()?
            .iter()
            .filter(|c| c.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|c| c.get("text").and_then(Value::as_str))
            .collect();
        let text = parts.join("\n").trim().to_string();
        (!text.is_empty()).then(|| text.chars().take(4000).collect())
    })
}

/// The agent's last message: the Stop hook's `last_assistant_message`, else the transcript.
pub fn final_text(input: &Value) -> Option<String> {
    if let Some(t) = input.get("last_assistant_message").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()) {
        return Some(t.chars().take(4000).collect());
    }
    let path = input.get("transcript_path").and_then(Value::as_str)?;
    last_assistant_text(&std::fs::read_to_string(path).ok()?)
}

/// The figures Trama keeps from Claude Code's status line input (code.claude.com/docs/en/statusline).
pub fn summarise_status(input: &Value) -> Value {
    let pct = |p: &str| input.pointer(p).and_then(Value::as_f64).map(|v| v.clamp(0.0, 100.0).round());
    json!({
        "event": "Status",
        "sessionId": input.get("session_id").and_then(Value::as_str),
        "contextPercent": pct("/context_window/used_percentage"),
        "limitPercent": pct("/rate_limits/five_hour/used_percentage"),
        "effort": input.pointer("/effort/level").and_then(Value::as_str),
        "model": input.pointer("/model/display_name").and_then(Value::as_str),
    })
}

/// The line Claude Code shows under its prompt in a Trama session.
pub fn status_line(s: &Value) -> String {
    let mut parts = vec!["Trama".to_string()];
    if let Some(m) = s["model"].as_str() {
        parts.push(m.to_string());
    }
    if let Some(p) = s["contextPercent"].as_f64() {
        parts.push(format!("contexto {p}%"));
    }
    parts.join(" · ")
}

fn forward(args: Value) {
    let mut args = args;
    args["project"] = json!(std::env::var("TRAMA_PROJECT").ok());
    if let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
        rt.block_on(async {
            let call = channel::Call { tool: "__hook".into(), args, client: "hook".into(), cwd: None };
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), channel::send(call)).await;
        });
    }
}

/// `trama statusline`: reports usage figures to Trama and prints a short status line.
pub fn run_status_line() -> i32 {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let summary = summarise_status(&serde_json::from_str(&raw).unwrap_or(Value::Null));
    println!("{}", status_line(&summary));
    forward(summary);
    0
}

/// `trama hook <event> <log>`: never fails and never prints, so it cannot disturb the agent.
pub fn run_hook(event: &str, log: Option<&str>) -> i32 {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let input: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    let summary = summarise_hook(event, &input, if event == "Stop" { final_text(&input) } else { None });
    // Sessions started by 0.1.0 pass the log in TRAMA_SESSION_LOG and outlive the update.
    if let Some(log) = log.map(std::ffi::OsString::from).or_else(|| std::env::var_os("TRAMA_SESSION_LOG")) {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
            let _ = writeln!(f, "{summary}");
        }
    }
    forward(summary);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summarises_hooks_without_prompts_or_tool_data() {
        let input = json!({
            "session_id": "s1", "cwd": "/p", "tool_name": "mcp__trama__board_patch",
            "tool_input": { "secret": "x" }, "prompt": "private prompt",
        });
        let s = summarise_hook("PreToolUse", &input, None);
        assert_eq!(s["tool"], "mcp__trama__board_patch");
        assert_eq!(s["sessionId"], "s1");
        let text = s.to_string();
        assert!(!text.contains("private prompt") && !text.contains("secret"));
        let n = summarise_hook("Notification", &json!({ "message": "Claude needs your permission to use Bash" }), None);
        assert_eq!(n["notification"], "permission");
        let n = summarise_hook("Notification", &json!({ "message": "Claude is waiting for your input" }), None);
        assert_eq!(n["notification"], "idle");
    }

    #[test]
    fn reads_the_last_assistant_text_from_a_transcript() {
        let t = [
            json!({ "type": "user", "message": { "content": "hola" } }).to_string(),
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Primero" }] } }).to_string(),
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "name": "x" }] } }).to_string(),
            json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Listo: 3 notas." }] } }).to_string(),
            "not json".into(),
        ]
        .join("\n");
        assert_eq!(last_assistant_text(&t).as_deref(), Some("Listo: 3 notas."));
        assert_eq!(last_assistant_text(""), None);
        assert_eq!(final_text(&json!({ "last_assistant_message": "  listo  " })).as_deref(), Some("listo"));
        assert_eq!(final_text(&json!({ "transcript_path": "/nonexistent" })), None);
    }

    #[test]
    fn builds_claude_settings_with_trama_permissions_and_all_hooks() {
        let s = claude_settings(Path::new("/Apps/Trama/trama"), Path::new("/data/events.jsonl"));
        assert_eq!(s["permissions"]["allow"], json!(["mcp__trama"]));
        assert_eq!(s["permissions"]["ask"], json!(["mcp__trama__board_delete"]));
        for e in HOOK_EVENTS {
            assert_eq!(s["hooks"][e][0]["hooks"][0], hook_command("/Apps/Trama/trama", e, "/data/events.jsonl", cfg!(windows)));
        }
        let unix = hook_command("/Apps/My Trama/trama", "Stop", "/data/events.jsonl", false);
        assert_eq!(unix["command"], "'/Apps/My Trama/trama' hook Stop '/data/events.jsonl'");
        assert!(unix.get("args").is_none());
        let windows = hook_command(r"C:\Trama\trama.exe", "Stop", r"C:\data\events.jsonl", true);
        assert_eq!(windows["command"], r"C:\Trama\trama.exe");
        assert_eq!(windows["args"], json!(["hook", "Stop", r"C:\data\events.jsonl"]));
        assert_eq!(s["hooks"]["PreToolUse"][0]["matcher"], "*");
        assert!(!s.to_string().contains("TRAMA_SESSION_LOG"));
    }

    #[test]
    fn windows_sessions_have_no_status_line() {
        assert_eq!(status_line_command("/Apps/My Trama/trama", false).unwrap(), "'/Apps/My Trama/trama' statusline");
        assert_eq!(status_line_command(r"C:\Users\ana\AppData\Local\Trama\trama.exe", true), None);
    }

    #[test]
    fn claude_prompt_follows_the_option_terminator() {
        if apps::find_bin("claude").is_none() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("trama-launch-{}", std::process::id()));
        let l = launch(AppId::ClaudeCode, Path::new("/x/trama"), &dir, "P", Some("hola"), Mode::New).unwrap();
        let n = l.args.len();
        assert_eq!(&l.args[n - 2..], ["--", "hola"]);
        assert!(l.args.windows(2).any(|w| w[0] == "--remote-control" && w[1] == "Trama · P"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn launch_options_are_validated() {
        assert!(Options { model: Some("sonnet".into()), ..Default::default() }.check().is_ok());
        assert!(Options { model: Some("Claude Opus 5.5 (thinking)".into()), ..Default::default() }.check().is_ok());
        assert!(Options { model: Some("x; rm -rf /".into()), ..Default::default() }.check().is_err());
        assert!(Options { resume: Some("e4bd7f67-4a5a-47c7-842e-5c7d50522efa".into()), ..Default::default() }.check().is_ok());
        assert!(Options { resume: Some("../x".into()), ..Default::default() }.check().is_err());
        assert!(Options { images: vec!["adjuntos/2026-11-28/a.png".into()], ..Default::default() }.check().is_ok());
        assert!(Options { images: vec!["../secret.png".into()], ..Default::default() }.check().is_err());
        assert!(Options { images: vec!["/etc/a.png".into()], ..Default::default() }.check().is_err());
    }

    #[test]
    fn effort_and_permission_take_only_documented_values() {
        assert_eq!(effort_args(AppId::ClaudeCode, "xhigh").unwrap(), ["--effort", "xhigh"]);
        assert_eq!(effort_args(AppId::Codex, "high").unwrap(), ["-c", "model_reasoning_effort=\"high\""]);
        assert_eq!(effort_args(AppId::Copilot, "low").unwrap(), ["--effort=low"]);
        assert!(effort_args(AppId::Codex, "max").is_err());
        assert!(effort_args(AppId::Gemini, "high").is_err());
        assert!(effort_args(AppId::Grok, "high").is_err());
        assert!(effort_args(AppId::ClaudeCode, "high; rm").is_err());
        assert_eq!(permission_args(AppId::ClaudeCode, "plan").unwrap(), ["--permission-mode", "plan"]);
        assert_eq!(permission_args(AppId::Codex, "read-only").unwrap(), ["--sandbox", "read-only", "--ask-for-approval", "on-request"]);
        assert_eq!(permission_args(AppId::Antigravity, "plan").unwrap(), ["--mode=plan"]);
        for (app, mode) in [
            (AppId::ClaudeCode, "bypassPermissions"),
            (AppId::ClaudeCode, "dontAsk"),
            (AppId::Codex, "danger-full-access"),
            (AppId::Gemini, "yolo"),
            (AppId::Copilot, "allow-all"),
            (AppId::Grok, "always-approve"),
        ] {
            assert!(permission_args(app, mode).is_err(), "{mode}");
        }
    }

    #[test]
    fn reads_usage_from_the_status_line_input() {
        let s = summarise_status(&json!({
            "session_id": "s1", "model": { "display_name": "Opus" },
            "context_window": { "used_percentage": 41.6 }, "rate_limits": { "five_hour": { "used_percentage": 12 } },
            "effort": { "level": "high" }, "transcript_path": "/private",
        }));
        assert_eq!((s["contextPercent"].as_f64(), s["limitPercent"].as_f64()), (Some(42.0), Some(12.0)));
        assert_eq!(s["effort"], "high");
        assert!(!s.to_string().contains("/private"));
        assert_eq!(status_line(&s), "Trama · Opus · contexto 42%");
        assert_eq!(status_line(&summarise_status(&Value::Null)), "Trama");
    }

    #[test]
    fn keeps_incomplete_utf8_for_the_next_read() {
        let bytes = "añ".as_bytes();
        let (a, rest) = utf8_split(&bytes[..2]);
        assert_eq!((a.as_str(), rest.len()), ("a", 1));
        let mut joined = rest;
        joined.extend_from_slice(&bytes[2..]);
        assert_eq!(utf8_split(&joined).0, "ñ");
    }
}
