//! AI apps on this machine and whether Trama's MCP is registered in them.
//! Status comes from each app's own documented commands; credential files and
//! keychain items are never read. Registration uses the app's documented
//! `mcp add`/`mcp remove` command, or for apps without one (Claude Desktop,
//! Cursor) a merge into its MCP config file after a timestamped backup.

use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const SERVER: &str = "trama";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AppId {
    ClaudeDesktop,
    ClaudeCode,
    Codex,
    Gemini,
    Antigravity,
    Grok,
    Copilot,
    Cursor,
}

impl AppId {
    pub const ALL: [AppId; 8] = [AppId::ClaudeDesktop, AppId::ClaudeCode, AppId::Codex, AppId::Gemini, AppId::Antigravity, AppId::Grok, AppId::Copilot, AppId::Cursor];

    pub fn key(self) -> &'static str {
        match self {
            AppId::ClaudeDesktop => "claude-desktop",
            AppId::ClaudeCode => "claude-code",
            AppId::Codex => "codex",
            AppId::Gemini => "gemini",
            AppId::Grok => "grok",
            AppId::Antigravity => "antigravity",
            AppId::Copilot => "copilot",
            AppId::Cursor => "cursor",
        }
    }

    pub fn parse(s: &str) -> Result<AppId, String> {
        AppId::ALL.into_iter().find(|a| a.key() == s).ok_or_else(|| format!("unknown app {s}"))
    }

    fn cli(self) -> Option<&'static str> {
        match self {
            AppId::ClaudeCode => Some("claude"),
            AppId::Codex => Some("codex"),
            AppId::Gemini => Some("gemini"),
            AppId::Grok => Some("grok"),
            AppId::Antigravity => Some("agy"),
            AppId::Copilot => Some("copilot"),
            AppId::Cursor => Some("cursor"),
            AppId::ClaudeDesktop => None,
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Registration {
    /// Registered with this executable.
    Yes,
    /// A `trama` entry exists but runs another command (an older or other copy of Trama).
    Other,
    No,
    Unknown,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    id: &'static str,
    installed: bool,
    version: Option<String>,
    /// None when the app has no documented way to ask.
    signed_in: Option<bool>,
    account: Option<String>,
    registration: Registration,
    /// Set for apps that must be restarted to load a config change.
    needs_restart: bool,
}

impl AppStatus {
    pub fn id(&self) -> &'static str {
        self.id
    }

    /// A `trama` entry exists in this app, pointing at this or another copy of Trama.
    pub fn has_entry(&self) -> bool {
        self.installed && matches!(self.registration, Registration::Yes | Registration::Other)
    }
}

pub struct Bridge {
    pub command: String,
    pub args: Vec<String>,
}

fn home() -> Option<PathBuf> {
    dirs::home_dir()
}

/// Apps started from Finder do not get the shell PATH, so the usual install
/// locations are searched too, including nvm's per-version npm prefixes.
fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    #[cfg(windows)]
    {
        if let Some(appdata) = dirs::data_dir() {
            dirs.push(appdata.join("npm"));
        }
        if let Some(h) = home() {
            dirs.push(h.join(".local").join("bin"));
            dirs.push(h.join(".bun").join("bin"));
        }
    }
    #[cfg(not(windows))]
    unix_search_dirs(&mut dirs);
    dirs
}

#[cfg(not(windows))]
fn unix_search_dirs(dirs: &mut Vec<PathBuf>) {
    if let Some(h) = home() {
        dirs.push(h.join(".local/bin"));
        dirs.push(h.join(".claude/local"));
        dirs.push(h.join(".npm-global/bin"));
        dirs.push(h.join(".bun/bin"));
        if let Ok(rd) = std::fs::read_dir(h.join(".nvm/versions/node")) {
            let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
            v.sort();
            dirs.extend(v.into_iter().rev());
        }
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs.push(PathBuf::from("/usr/bin"));
}

/// On Windows npm installs a `.cmd` shim, native installers an `.exe`.
pub fn find_bin(name: &str) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) { vec![format!("{name}.exe"), format!("{name}.cmd")] } else { vec![name.to_string()] };
    search_dirs().into_iter().find_map(|d| names.iter().map(|n| d.join(n)).find(|p| p.is_file()))
}

pub fn child_path_for(bin: &Path) -> std::ffi::OsString {
    child_path(bin)
}

/// PATH for child processes: the tool's own directory first, so `#!/usr/bin/env node` scripts find their node.
fn child_path(bin: &Path) -> std::ffi::OsString {
    let mut dirs = vec![bin.parent().map(Path::to_path_buf).unwrap_or_default()];
    dirs.extend(search_dirs());
    std::env::join_paths(dirs).unwrap_or_default()
}

pub struct Output {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// A command that never opens a console window on Windows (npm `.cmd` shims run through cmd.exe).
pub fn quiet_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn run(bin: &Path, args: &[&str], timeout: Duration) -> Option<Output> {
    let mut child = quiet_command(bin)
        .args(args)
        .env("PATH", child_path(bin))
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    Some(Output {
        ok: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&out.stderr).trim().to_string(),
    })
}

const QUICK: Duration = Duration::from_secs(10);
const SLOW: Duration = Duration::from_secs(30);

fn first_version(s: &str) -> Option<String> {
    s.split_whitespace()
        .find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()) && w.contains('.'))
        .map(|w| w.trim_end_matches([',', ')']).to_string())
}

pub fn config_path(app: AppId) -> Option<PathBuf> {
    match app {
        AppId::ClaudeDesktop => {
            if cfg!(target_os = "macos") {
                home().map(|h| h.join("Library/Application Support/Claude/claude_desktop_config.json"))
            } else {
                dirs::config_dir().map(|d| d.join("Claude/claude_desktop_config.json"))
            }
        }
        AppId::Cursor => home().map(|h| h.join(".cursor/mcp.json")),
        _ => None,
    }
}

#[cfg(windows)]
pub fn app_bundle(app: AppId) -> Option<PathBuf> {
    let local = dirs::data_local_dir()?;
    let exe = match app {
        AppId::ClaudeDesktop => local.join("AnthropicClaude").join("claude.exe"),
        AppId::Cursor => local.join("Programs").join("cursor").join("Cursor.exe"),
        _ => return None,
    };
    exe.is_file().then_some(exe)
}

#[cfg(windows)]
fn bundle_version(_exe: &Path) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub fn app_bundle(app: AppId) -> Option<PathBuf> {
    let name = match app {
        AppId::ClaudeDesktop => "Claude.app",
        AppId::Cursor => "Cursor.app",
        _ => return None,
    };
    let mut places = vec![PathBuf::from("/Applications").join(name)];
    if let Some(h) = home() {
        places.push(h.join("Applications").join(name));
    }
    places.into_iter().find(|p| p.is_dir())
}

#[cfg(not(windows))]
fn bundle_version(bundle: &Path) -> Option<String> {
    let plutil = Path::new("/usr/bin/plutil");
    let plist = bundle.join("Contents/Info.plist");
    run(plutil, &["-extract", "CFBundleShortVersionString", "raw", &plist.to_string_lossy()], QUICK)
        .filter(|o| o.ok && !o.stdout.is_empty())
        .map(|o| o.stdout)
}

fn read_json(path: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Some(json!({}))),
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("{} no es JSON válido: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn entry_registration(entry: Option<&Value>, bridge: &Bridge) -> Registration {
    match entry {
        None => Registration::No,
        Some(e) if e.get("command").and_then(Value::as_str) == Some(bridge.command.as_str()) => Registration::Yes,
        Some(_) => Registration::Other,
    }
}

pub fn file_registration(path: &Path, bridge: &Bridge) -> Registration {
    match read_json(path) {
        Ok(Some(v)) => entry_registration(v.get("mcpServers").and_then(|s| s.get(SERVER)), bridge),
        Ok(None) => Registration::No,
        Err(_) => Registration::Unknown,
    }
}

fn backup(path: &Path) -> Result<Option<PathBuf>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let name = format!("{}.trama-backup-{secs}", path.file_name().unwrap().to_string_lossy());
    let dest = path.with_file_name(name);
    std::fs::copy(path, &dest).map_err(|e| e.to_string())?;
    Ok(Some(dest))
}

fn write_json(path: &Path, v: &Value) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut text = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    text.push('\n');
    let tmp = path.with_extension("json.trama-tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Adds or replaces `mcpServers.trama`, keeping everything else; backs the file up first.
pub fn file_add(path: &Path, entry: Value) -> Result<Option<PathBuf>, String> {
    let mut v = read_json(path)?.unwrap_or_else(|| json!({}));
    let root = v.as_object_mut().ok_or_else(|| format!("{} no es un objeto JSON", path.display()))?;
    let servers = root.entry("mcpServers").or_insert_with(|| Value::Object(Map::new()));
    let servers = servers.as_object_mut().ok_or("mcpServers no es un objeto")?;
    servers.insert(SERVER.into(), entry);
    let saved = backup(path)?;
    write_json(path, &v)?;
    Ok(saved)
}

/// Removes only `mcpServers.trama` (and `mcpServers` if that leaves it empty); backs the file up first.
pub fn file_remove(path: &Path) -> Result<Option<PathBuf>, String> {
    let Some(mut v) = read_json(path)? else { return Ok(None) };
    let Some(root) = v.as_object_mut() else { return Ok(None) };
    let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else { return Ok(None) };
    if servers.shift_remove(SERVER).is_none() {
        return Ok(None);
    }
    if servers.is_empty() {
        root.shift_remove("mcpServers");
    }
    let saved = backup(path)?;
    write_json(path, &v)?;
    Ok(saved)
}

fn cli_registration(app: AppId, bin: &Path, bridge: &Bridge) -> Registration {
    match app {
        AppId::ClaudeCode => match run(bin, &["mcp", "get", SERVER], SLOW) {
            None => Registration::Unknown,
            Some(o) if !o.ok => {
                if o.stdout.contains("No MCP server") || o.stderr.contains("No MCP server") {
                    Registration::No
                } else {
                    Registration::Unknown
                }
            }
            Some(o) if o.stdout.contains(&bridge.command) => Registration::Yes,
            Some(_) => Registration::Other,
        },
        AppId::Codex => match run(bin, &["mcp", "get", SERVER, "--json"], QUICK) {
            None => Registration::Unknown,
            Some(o) if !o.ok => Registration::No,
            Some(o) => match serde_json::from_str::<Value>(&o.stdout) {
                Ok(v) => {
                    let cmd = v.pointer("/transport/command").or_else(|| v.get("command")).and_then(Value::as_str);
                    if cmd == Some(bridge.command.as_str()) { Registration::Yes } else { Registration::Other }
                }
                Err(_) => Registration::Unknown,
            },
        },
        AppId::Copilot => match run(bin, &["mcp", "get", SERVER, "--json"], QUICK) {
            None => Registration::Unknown,
            Some(o) if !o.ok => Registration::No,
            Some(o) if o.stdout.contains(&bridge.command) => Registration::Yes,
            Some(_) => Registration::Other,
        },
        AppId::Grok => match run(bin, &["mcp", "list", "--json"], QUICK) {
            Some(o) if o.ok => match serde_json::from_str::<Vec<Value>>(&o.stdout) {
                Ok(list) => match list.iter().find(|e| e.get("name").and_then(Value::as_str) == Some(SERVER)) {
                    None => Registration::No,
                    Some(e) => entry_registration(Some(e), bridge),
                },
                Err(_) => Registration::Unknown,
            },
            _ => Registration::Unknown,
        },
        AppId::Gemini | AppId::Antigravity => match run(bin, &["mcp", "list"], SLOW) {
            None => Registration::Unknown,
            Some(o) => {
                let text = format!("{}\n{}", o.stdout, o.stderr);
                let line = text.lines().find(|l| l.split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_').any(|w| w == SERVER));
                match line {
                    None => Registration::No,
                    Some(l) if l.contains(&bridge.command) => Registration::Yes,
                    Some(_) => Registration::Other,
                }
            }
        },
        _ => Registration::Unknown,
    }
}

pub fn detect(app: AppId, bridge: &Bridge) -> AppStatus {
    let mut s = AppStatus {
        id: app.key(),
        installed: false,
        version: None,
        signed_in: None,
        account: None,
        registration: Registration::No,
        needs_restart: app == AppId::ClaudeDesktop,
    };
    match app {
        AppId::ClaudeDesktop | AppId::Cursor => {
            let bundle = app_bundle(app);
            let cli = app.cli().and_then(find_bin);
            s.installed = bundle.is_some() || cli.is_some();
            s.version = bundle.as_deref().and_then(bundle_version);
            if s.installed {
                s.registration = config_path(app).map(|p| file_registration(&p, bridge)).unwrap_or(Registration::Unknown);
            }
        }
        _ => {
            let Some(bin) = find_bin(app.cli().unwrap()) else { return s };
            s.installed = true;
            s.version = run(&bin, &["--version"], QUICK).and_then(|o| first_version(&o.stdout));
            match app {
                AppId::ClaudeCode => {
                    let status = run(&bin, &["auth", "status"], QUICK)
                        .and_then(|o| serde_json::from_str::<Value>(&o.stdout).ok())
                        .unwrap_or(Value::Null);
                    s.signed_in = Some(status.get("loggedIn").and_then(Value::as_bool).unwrap_or(false));
                    s.account = status.get("email").and_then(Value::as_str).map(str::to_string);
                }
                AppId::Codex => s.signed_in = run(&bin, &["login", "status"], QUICK).map(|o| o.ok),
                _ => {}
            }
            s.registration = cli_registration(app, &bin, bridge);
        }
    }
    s
}

pub fn detect_all(bridge: &Bridge) -> Vec<AppStatus> {
    std::thread::scope(|scope| {
        let handles: Vec<_> = AppId::ALL.into_iter().map(|a| scope.spawn(move || detect(a, bridge))).collect();
        handles.into_iter().map(|h| h.join().expect("detection thread")).collect()
    })
}

fn cli_or_err(app: AppId) -> Result<PathBuf, String> {
    app.cli().and_then(find_bin).ok_or_else(|| "La app no está instalada.".to_string())
}

fn checked(o: Option<Output>) -> Result<(), String> {
    match o {
        Some(o) if o.ok => Ok(()),
        Some(o) => Err(if o.stderr.is_empty() { o.stdout } else { o.stderr }.chars().take(300).collect()),
        None => Err("El comando no respondió a tiempo.".into()),
    }
}

/// The exact command line Trama runs to register itself in each CLI.
pub fn add_args(app: AppId, bridge: &Bridge) -> Vec<String> {
    let mut args: Vec<String> = match app {
        AppId::ClaudeCode => ["mcp", "add", "--transport", "stdio", "--scope", "user", SERVER, "--"].map(String::from).to_vec(),
        AppId::Codex => ["mcp", "add", SERVER, "--"].map(String::from).to_vec(),
        AppId::Gemini => ["mcp", "add", "-s", "user", SERVER].map(String::from).to_vec(),
        AppId::Grok => ["mcp", "add", "-s", "user", SERVER, "--"].map(String::from).to_vec(),
        AppId::Copilot => ["mcp", "add", SERVER, "--"].map(String::from).to_vec(),
        AppId::Antigravity => ["mcp", "add", SERVER].map(String::from).to_vec(),
        _ => return vec![],
    };
    args.push(bridge.command.clone());
    args.extend(bridge.args.iter().cloned());
    args
}

pub fn remove_args(app: AppId) -> Vec<&'static str> {
    match app {
        AppId::ClaudeCode => vec!["mcp", "remove", SERVER, "--scope", "user"],
        AppId::Codex => vec!["mcp", "remove", SERVER],
        AppId::Gemini => vec!["mcp", "remove", "-s", "user", SERVER],
        AppId::Grok => vec!["mcp", "remove", "-s", "user", SERVER],
        AppId::Copilot => vec!["mcp", "remove", SERVER],
        AppId::Antigravity => vec!["mcp", "remove", SERVER],
        _ => vec![],
    }
}

fn file_entry(app: AppId, bridge: &Bridge) -> Value {
    match app {
        AppId::Cursor => json!({ "type": "stdio", "command": bridge.command, "args": bridge.args }),
        _ => json!({ "command": bridge.command, "args": bridge.args }),
    }
}

/// Registers Trama's MCP in the app. Returns the backup file written, if any.
pub fn connect(app: AppId, bridge: &Bridge) -> Result<Option<PathBuf>, String> {
    match app {
        AppId::ClaudeDesktop | AppId::Cursor => file_add(&config_path(app).ok_or("Sin carpeta de configuración")?, file_entry(app, bridge)),
        _ => {
            let bin = cli_or_err(app)?;
            if cli_registration(app, &bin, bridge) == Registration::Other {
                checked(run(&bin, &remove_args(app), SLOW))?;
            }
            let args = add_args(app, bridge);
            checked(run(&bin, &args.iter().map(String::as_str).collect::<Vec<_>>(), SLOW))?;
            Ok(None)
        }
    }
}

pub fn disconnect(app: AppId) -> Result<Option<PathBuf>, String> {
    match app {
        AppId::ClaudeDesktop | AppId::Cursor => file_remove(&config_path(app).ok_or("Sin carpeta de configuración")?),
        _ => {
            let bin = cli_or_err(app)?;
            checked(run(&bin, &remove_args(app), SLOW))?;
            Ok(None)
        }
    }
}

#[cfg(not(windows))]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(windows)]
fn ps_quote(s: &str) -> String {
    let mut out = String::from("'");
    for c in s.chars() {
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(c);
        }
        out.push(c);
    }
    out.push('\'');
    out
}

fn script_name(dir: &Path, ext: &str) -> PathBuf {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    dir.join(format!("trama-{ms}.{ext}"))
}

/// Opens the person's terminal running `program args…` in `cwd`, through a
/// `.command` file so no Automation permission is needed.
#[cfg(not(windows))]
pub fn open_terminal(dir: &Path, cwd: &Path, program: &Path, args: &[String]) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("Abrir la terminal solo está disponible en macOS y Windows por ahora.".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(cwd).map_err(|e| e.to_string())?;
    let script = script_name(dir, "command");
    let line: Vec<String> = std::iter::once(program.to_string_lossy().into_owned()).chain(args.iter().cloned()).map(|a| shell_quote(&a)).collect();
    let body = format!(
        "#!/bin/zsh -l\nrm -f {}\nexport PATH={}\ncd {} || exit 1\n{}\n",
        shell_quote(&script.to_string_lossy()),
        shell_quote(&child_path(program).to_string_lossy()),
        shell_quote(&cwd.to_string_lossy()),
        line.join(" ")
    );
    std::fs::write(&script, body).map_err(|e| e.to_string())?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Command::new("/usr/bin/open").arg(&script).status().map_err(|e| e.to_string())?;
    Ok(())
}

/// Opens a new PowerShell console running `program args…` in `cwd`, through a `.ps1` file.
#[cfg(windows)]
pub fn open_terminal(dir: &Path, cwd: &Path, program: &Path, args: &[String]) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(cwd).map_err(|e| e.to_string())?;
    let script = script_name(dir, "ps1");
    std::fs::write(&script, powershell_script(&script, cwd, program, args)).map_err(|e| e.to_string())?;
    Command::new("powershell.exe")
        .args(["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script)
        .current_dir(cwd)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page.
#[cfg(windows)]
fn powershell_script(script: &Path, cwd: &Path, program: &Path, args: &[String]) -> String {
    let line: Vec<String> = std::iter::once(program.to_string_lossy().into_owned()).chain(args.iter().cloned()).map(|a| ps_quote(&a)).collect();
    format!(
        "\u{feff}Remove-Item -LiteralPath {}\r\n$env:PATH = {}\r\nSet-Location -LiteralPath {}\r\n& {}\r\n",
        ps_quote(&script.to_string_lossy()),
        ps_quote(&child_path(program).to_string_lossy()),
        ps_quote(&cwd.to_string_lossy()),
        line.join(" ")
    )
}


#[cfg(test)]
mod tests {
    use super::*;

    fn bridge() -> Bridge {
        Bridge { command: "/Apps/Trama/trama".into(), args: vec!["mcp".into()] }
    }

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("trama-apps-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.join("claude_desktop_config.json")
    }

    #[test]
    fn adds_trama_and_keeps_other_servers_and_settings() {
        let path = temp("add");
        std::fs::write(&path, r#"{"globalShortcut":"","mcpServers":{"dashboards":{"command":"node","args":["x.mjs"],"env":{"K":"v"}}},"zeta":1}"#).unwrap();
        let saved = file_add(&path, json!({ "command": "/Apps/Trama/trama", "args": ["mcp"] })).unwrap().unwrap();
        assert!(saved.file_name().unwrap().to_string_lossy().starts_with("claude_desktop_config.json.trama-backup-"));
        let before: Value = serde_json::from_str(&std::fs::read_to_string(&saved).unwrap()).unwrap();
        assert!(before["mcpServers"].get("trama").is_none());
        let after: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after["mcpServers"]["dashboards"], json!({"command":"node","args":["x.mjs"],"env":{"K":"v"}}));
        assert_eq!(after["zeta"], 1);
        let keys: Vec<_> = after.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["globalShortcut", "mcpServers", "zeta"]);
        assert_eq!(file_registration(&path, &bridge()), Registration::Yes);
    }

    #[test]
    fn remove_undoes_exactly_the_addition() {
        let path = temp("remove");
        let original = json!({"mcpServers":{"dashboards":{"command":"node"}},"other":true});
        std::fs::write(&path, serde_json::to_string(&original).unwrap()).unwrap();
        file_add(&path, json!({ "command": "/Apps/Trama/trama", "args": ["mcp"] })).unwrap();
        file_remove(&path).unwrap();
        let after: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after, original);
        assert_eq!(file_registration(&path, &bridge()), Registration::No);
        assert_eq!(file_remove(&path).unwrap(), None);
    }

    #[test]
    fn creates_a_missing_file_and_drops_an_empty_server_map_on_removal() {
        let path = temp("missing");
        assert_eq!(file_add(&path, json!({ "command": "/other/trama" })).unwrap(), None);
        assert_eq!(file_registration(&path, &bridge()), Registration::Other);
        file_remove(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap().trim(), "{}");
    }

    #[test]
    fn refuses_to_touch_invalid_json() {
        let path = temp("invalid");
        std::fs::write(&path, "{ not json").unwrap();
        assert!(file_add(&path, json!({})).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
    }

    #[test]
    fn builds_the_documented_cli_commands() {
        let b = bridge();
        assert_eq!(add_args(AppId::ClaudeCode, &b).join(" "), "mcp add --transport stdio --scope user trama -- /Apps/Trama/trama mcp");
        assert_eq!(add_args(AppId::Codex, &b).join(" "), "mcp add trama -- /Apps/Trama/trama mcp");
        assert_eq!(add_args(AppId::Gemini, &b).join(" "), "mcp add -s user trama /Apps/Trama/trama mcp");
        assert_eq!(remove_args(AppId::ClaudeCode).join(" "), "mcp remove trama --scope user");
        assert_eq!(remove_args(AppId::Gemini).join(" "), "mcp remove -s user trama");
        assert_eq!(add_args(AppId::Grok, &b).join(" "), "mcp add -s user trama -- /Apps/Trama/trama mcp");
        assert_eq!(remove_args(AppId::Grok).join(" "), "mcp remove -s user trama");
        assert_eq!(add_args(AppId::Copilot, &b).join(" "), "mcp add trama -- /Apps/Trama/trama mcp");
        assert_eq!(remove_args(AppId::Copilot).join(" "), "mcp remove trama");
        assert_eq!(add_args(AppId::Antigravity, &b).join(" "), "mcp add trama /Apps/Trama/trama mcp");
        assert_eq!(remove_args(AppId::Antigravity).join(" "), "mcp remove trama");
    }

    #[cfg(windows)]
    #[test]
    fn powershell_script_quotes_every_part() {
        let s = powershell_script(Path::new(r"C:\t\trama-1.ps1"), Path::new(r"C:\Proyectos\Señal"), Path::new(r"C:\npm\claude.cmd"), &["a'b".into()]);
        assert!(s.starts_with('\u{feff}'));
        assert!(s.contains(r"Remove-Item -LiteralPath 'C:\t\trama-1.ps1'"));
        assert!(s.contains(r"Set-Location -LiteralPath 'C:\Proyectos\Señal'"));
        assert!(s.contains(r"& 'C:\npm\claude.cmd' 'a''b'"));
    }

    #[cfg(windows)]
    #[test]
    fn runs_a_cmd_shim_and_reads_its_output() {
        let dir = temp("cmd").parent().unwrap().to_path_buf();
        let shim = dir.join("tool.cmd");
        std::fs::write(&shim, "@echo off\r\necho tool 1.2.3 %1\r\n").unwrap();
        let out = run(&shim, &["--version"], QUICK).unwrap();
        assert!(out.ok);
        assert_eq!(first_version(&out.stdout).as_deref(), Some("1.2.3"));
    }

    #[test]
    fn quotes_shell_arguments() {
        #[cfg(not(windows))]
        assert_eq!(shell_quote("it's \"$HOME\""), r#"'it'\''s "$HOME"'"#);
        #[cfg(windows)]
        assert_eq!(ps_quote("it's $env:HOME ‘x’"), "'it''s $env:HOME ‘‘x’’'");
        assert_eq!(first_version("2.1.332 (Claude Code)").as_deref(), Some("2.1.332"));
        assert_eq!(first_version("codex-cli 0.98.0").as_deref(), Some("0.98.0"));
    }
}


