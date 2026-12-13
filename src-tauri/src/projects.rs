//! A Trama project is an ordinary folder the person chooses (by default ~/Trama/<name>):
//! boards in `pizarras/`, agent instructions in CLAUDE.md and AGENTS.md, and the agent's
//! own files in `trabajo/`. The webview reaches files only through these commands, and
//! only inside registered project roots.

use crate::mcp::channel::IDENTIFIER;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const BOARDS: &str = "pizarras";
pub const WORK: &str = "trabajo";
pub const EXPORTS: &str = "exportaciones";
const EXT: &str = "trama";
pub const DEFAULT_NAME: &str = "Mis pizarras";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// Stable identity, independent of where the folder is.
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub last_opened: u64,
    /// Colour palette of its boards; absent for the app's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub palette: Option<String>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Registry {
    pub projects: Vec<Project>,
    pub current: Option<String>,
    #[serde(default)]
    initialized: bool,
    #[serde(default)]
    removed_projects: Vec<Project>,
}

impl Registry {
    fn current_project(&self) -> Option<&Project> {
        let id = self.current.as_ref()?;
        self.projects.iter().find(|project| &project.id == id)
    }

    fn most_recent_available(&self) -> Option<String> {
        self.projects.iter().filter(|project| project.path.is_dir())
            .max_by_key(|project| project.last_opened).map(|project| project.id.clone())
    }

    fn activate(&mut self, id: &str) -> Result<Project, String> {
        let project = self.projects.iter_mut().find(|project| project.id == id).ok_or("Proyecto desconocido.")?;
        if !project.path.is_dir() {
            return Err(format!("La carpeta {} ya no existe.", project.path.display()));
        }
        ensure_layout(&project.path, &project.name)?;
        project.last_opened = now();
        self.current = Some(project.id.clone());
        self.initialized = true;
        Ok(project.clone())
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn new_id() -> String {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("system randomness");
    format!("p_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

pub fn app_data() -> Result<PathBuf, String> {
    dirs::data_dir().map(|d| d.join(IDENTIFIER)).ok_or_else(|| "Sin carpeta de datos".into())
}

pub fn default_parent() -> Result<PathBuf, String> {
    dirs::home_dir().map(|h| h.join("Trama")).ok_or_else(|| "Sin carpeta personal".into())
}

pub fn valid_board_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// A folder name from a project name: no path separators, no leading dots, trimmed.
pub fn folder_name(name: &str) -> Result<String, String> {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':' | '\0') || c.is_control() { '-' } else { c })
        .collect();
    let cleaned = cleaned.trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() || cleaned.chars().count() > 80 {
        return Err("El nombre debe tener entre 1 y 80 caracteres.".into());
    }
    Ok(cleaned)
}

/// Path of a board file inside a project; refuses anything that could leave `<root>/pizarras`.
pub fn board_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_board_id(id) {
        return Err("Identificador de pizarra no válido.".into());
    }
    Ok(root.join(BOARDS).join(format!("{id}.{EXT}")))
}

// ---------- managed block ----------

pub const BEGIN: &str = "<!-- trama:inicio · Trama mantiene este bloque; tu texto fuera de él se conserva -->";
pub const END: &str = "<!-- trama:fin -->";

/// Replaces the managed block, or appends it, keeping everything else byte for byte.
pub fn upsert_block(existing: &str, body: &str) -> String {
    let block = format!("{BEGIN}\n{}\n{END}", body.trim_end());
    if let (Some(a), Some(b)) = (existing.find(BEGIN), existing.find(END)) {
        if b > a {
            return format!("{}{}{}", &existing[..a], block, &existing[b + END.len()..]);
        }
    }
    if existing.trim().is_empty() {
        return format!("{block}\n");
    }
    let sep = if existing.ends_with("\n\n") { "" } else if existing.ends_with('\n') { "\n" } else { "\n\n" };
    format!("{existing}{sep}{block}\n")
}

pub fn instructions(name: &str) -> String {
    format!(
        "# Proyecto de Trama: {name}\n\n\
         Esta carpeta es un proyecto de Trama, una app de pizarras que la persona tiene abierta mientras trabajas.\n\n\
         - Las pizarras están en `{BOARDS}/` como archivos `.trama`. No las edites como archivos: usa solo las herramientas MCP de Trama (`board_*`), así la persona ve cada cambio y puede deshacerlo.\n\
         - Antes de editar, llama a `board_reference` una vez para conocer el formato, las medidas y el flujo de trabajo.\n\
         - Si la persona pregunta por sus datos o su operación, o empieza un tema nuevo, llama a `discovery_guide` antes de proponer o construir nada.\n\
         - Guarda lo que produzcas al analizar (extractos de datos, scripts, notas largas) en `{WORK}/`.\n\
         - Si Trama responde `wrong_project`, la persona tiene abierto otro proyecto: pídele que abra este en Trama."
    )
}

/// Creates the project layout and writes the managed block into CLAUDE.md and AGENTS.md.
pub fn ensure_layout(root: &Path, name: &str) -> Result<(), String> {
    for dir in [root.to_path_buf(), root.join(BOARDS), root.join(WORK)] {
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let body = instructions(name);
    for file in ["CLAUDE.md", "AGENTS.md"] {
        let p = root.join(file);
        let existing = std::fs::read_to_string(&p).unwrap_or_default();
        let next = upsert_block(&existing, &body);
        if next != existing {
            std::fs::write(&p, next).map_err(|e| format!("{}: {e}", p.display()))?;
        }
    }
    Ok(())
}

// ---------- registry ----------

pub struct Projects {
    file: PathBuf,
    state: Mutex<Registry>,
    board_writes: Mutex<()>,
}

impl Projects {
    pub fn load(file: PathBuf) -> Self {
        let state = std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str::<Registry>(&t).ok())
            .unwrap_or_default();
        Self { file, state: Mutex::new(state), board_writes: Mutex::new(()) }
    }

    fn save(&self, r: &Registry) -> Result<(), String> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(r).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(tmp, &self.file).map_err(|e| e.to_string())
    }

    pub fn snapshot(&self) -> Registry {
        self.state.lock().unwrap().clone()
    }

    pub(crate) fn board_call_block(&self, cwd: Option<&Path>) -> Option<(&'static str, String)> {
        let registry = self.state.lock().unwrap();
        if registry.initialized && registry.current.is_none() {
            return Some(("no_project", "No project is open in Trama. Ask the person to open a project.".into()));
        }
        let cwd = cwd?;
        let registered = registry.projects.iter().map(|project| (project, false));
        let removed = registry.removed_projects.iter().map(|project| (project, true));
        let (project, was_removed) = registered.chain(removed).filter(|(project, _)| cwd.starts_with(&project.path))
            .max_by_key(|(project, _)| project.path.components().count())?;
        was_removed.then(|| ("project_removed", format!(
            "The project \"{}\" was removed from Trama. Ask the person to open its folder again.",
            project.name,
        )))
    }

    /// The folder of the project open in Trama.
    pub fn current_root(&self) -> Option<PathBuf> {
        let registry = self.state.lock().unwrap();
        registry.current_project().map(|p| p.path.clone())
    }

    /// The folder of the registered project `cwd` is in, the innermost when projects nest.
    pub fn root_containing(&self, cwd: &Path) -> Option<PathBuf> {
        let registry = self.state.lock().unwrap();
        registry.projects.iter().filter(|p| cwd.starts_with(&p.path)).max_by_key(|p| p.path.components().count()).map(|p| p.path.clone())
    }

    pub fn root(&self, id: &str) -> Result<PathBuf, String> {
        self.state
            .lock()
            .unwrap()
            .projects
            .iter()
            .find(|p| p.id == id)
            .map(|p| p.path.clone())
            .ok_or_else(|| "Proyecto desconocido.".into())
    }

    /// Registers an existing folder (or returns it if already registered) and makes it current.
    pub fn add(&self, path: &Path, name: Option<&str>) -> Result<Project, String> {
        let path = std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))?;
        if !path.is_dir() {
            return Err("No es una carpeta.".into());
        }
        let mut registry = self.state.lock().unwrap();
        let mut next = registry.clone();
        let id = match next.projects.iter().find(|p| p.path == path) {
            Some(p) => p.id.clone(),
            None => {
                let project = if let Some(index) = next.removed_projects.iter().position(|p| p.path == path) {
                    next.removed_projects.remove(index)
                } else {
                    let name = name.map(str::to_string).unwrap_or_else(|| {
                        path.file_name().map_or_else(|| "Proyecto".into(), |file| file.to_string_lossy().into_owned())
                    });
                    Project { id: new_id(), name, path, last_opened: 0, palette: None }
                };
                let id = project.id.clone();
                next.projects.push(project);
                id
            }
        };
        let project = next.activate(&id)?;
        self.save(&next)?;
        *registry = next;
        Ok(project)
    }

    /// Creates `<parent>/<name>` (it must not exist or be empty) and registers it.
    pub fn create(&self, parent: &Path, name: &str) -> Result<Project, String> {
        let folder = folder_name(name)?;
        let path = parent.join(&folder);
        if path.exists() && std::fs::read_dir(&path).map(|mut d| d.next().is_some()).unwrap_or(true) {
            return Err(format!("Ya existe una carpeta «{folder}» con contenido. Ábrela con «Abrir carpeta existente».", folder = folder));
        }
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        self.add(&path, Some(name.trim()))
    }

    pub fn open(&self, id: &str) -> Result<Project, String> {
        let mut registry = self.state.lock().unwrap();
        let mut next = registry.clone();
        let project = next.activate(id)?;
        self.save(&next)?;
        *registry = next;
        Ok(project)
    }

    pub fn set_palette(&self, id: &str, palette: Option<String>) -> Result<(), String> {
        let mut registry = self.state.lock().unwrap();
        let mut next = registry.clone();
        next.projects.iter_mut().find(|p| p.id == id).ok_or("Proyecto desconocido.")?.palette = palette;
        self.save(&next)?;
        *registry = next;
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut registry = self.state.lock().unwrap();
        let index = registry.projects.iter().position(|p| p.id == id).ok_or("Proyecto desconocido.")?;
        let mut next = registry.clone();
        next.removed_projects.push(next.projects.remove(index));
        if next.current.as_deref() == Some(id) {
            next.current = None;
            if let Some(replacement) = next.most_recent_available() {
                next.activate(&replacement)?;
            }
        }
        next.initialized = true;
        self.save(&next)?;
        *registry = next;
        Ok(())
    }

    pub fn restore_current(&self, parent: &Path) -> Result<(), String> {
        let mut registry = self.state.lock().unwrap();
        let available = registry.current_project().filter(|project| project.path.is_dir())
            .map(|project| project.id.clone()).or_else(|| registry.most_recent_available());
        if available.is_some() || registry.initialized {
            let mut next = registry.clone();
            if let Some(id) = available {
                next.activate(&id)?;
            } else {
                next.current = None;
            }
            self.save(&next)?;
            *registry = next;
            return Ok(());
        }
        drop(registry);
        let path = parent.join(DEFAULT_NAME);
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        self.add(&path, Some(DEFAULT_NAME)).map(drop)
    }
}

// ---------- migration ----------

/// Moves boards from the old hidden folder into a project: copy, verify, then delete the original.
/// Safe to run again; a board whose name exists with different content in the project is left in place.
pub fn migrate(old_dir: &Path, project_root: &Path) -> Result<Vec<String>, String> {
    let mut moved = vec![];
    let Ok(entries) = std::fs::read_dir(old_dir) else { return Ok(moved) };
    let dest_dir = project_root.join(BOARDS);
    std::fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let src = entry.path();
        if src.extension().and_then(|e| e.to_str()) != Some(EXT) || !src.is_file() {
            continue;
        }
        let bytes = std::fs::read(&src).map_err(|e| e.to_string())?;
        let dest = dest_dir.join(entry.file_name());
        match std::fs::read(&dest) {
            Ok(existing) if existing == bytes => {}
            Ok(_) => continue,
            Err(_) => {
                std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
                if std::fs::read(&dest).map_err(|e| e.to_string())? != bytes {
                    return Err(format!("La copia de {} no coincide; no se borró el original.", src.display()));
                }
            }
        }
        std::fs::remove_file(&src).map_err(|e| e.to_string())?;
        moved.push(entry.file_name().to_string_lossy().into_owned());
    }
    if std::fs::read_dir(old_dir).map(|mut d| d.next().is_none()).unwrap_or(false) {
        let _ = std::fs::remove_dir(old_dir);
    }
    Ok(moved)
}

// ---------- commands ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsState {
    projects: Vec<Project>,
    current: Option<Project>,
}

fn state_of(p: &Projects) -> ProjectsState {
    let snapshot = p.snapshot();
    let current = snapshot.current_project().cloned();
    let mut projects = snapshot.projects;
    projects.sort_by(|a, b| b.last_opened.cmp(&a.last_opened));
    ProjectsState { projects, current }
}

type Reg<'a> = tauri::State<'a, Projects>;

#[tauri::command]
pub fn projects_state(reg: Reg) -> Result<ProjectsState, String> {
    reg.restore_current(&default_parent()?)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_create(reg: Reg, name: String) -> Result<ProjectsState, String> {
    reg.create(&default_parent()?, &name)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_add_folder(reg: Reg, path: String) -> Result<ProjectsState, String> {
    reg.add(Path::new(&path), None)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_open(reg: Reg, id: String) -> Result<ProjectsState, String> {
    reg.open(&id)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_set_palette(reg: Reg, id: String, palette: Option<String>) -> Result<ProjectsState, String> {
    reg.set_palette(&id, palette)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_remove(reg: Reg, id: String) -> Result<ProjectsState, String> {
    reg.remove(&id)?;
    Ok(state_of(&reg))
}

#[tauri::command]
pub fn project_reveal(reg: Reg, id: String, board: Option<String>) -> Result<(), String> {
    let root = reg.root(&id)?;
    let mut open = std::process::Command::new("/usr/bin/open");
    if let Some(id) = board {
        open.arg("-R").arg(board_path(&root, &id)?);
    } else {
        open.arg(root);
    }
    let status = open.status().map_err(|e| e.to_string())?;
    if status.success() { Ok(()) } else { Err("No se pudo abrir Finder".into()) }
}

#[tauri::command]
pub async fn project_export(reg: Reg<'_>, id: String, destination: PathBuf) -> Result<(), String> {
    let project = reg.snapshot().projects.into_iter().find(|project| project.id == id)
        .ok_or("Proyecto desconocido.")?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::project_bundle::export(&project.path, &project.name, &destination)
            .map_err(|error| format!("No se pudo exportar el proyecto. {error}"))
    }).await.map_err(|error| error.to_string())?
}

/// Writes a board export the person chose in a save dialog or a folder: a `.trama` board file, a `.png` or `.svg` image or an `.html` document.
/// With `fresh`, an existing file is left alone and the answer is `false`.
#[tauri::command]
pub async fn board_export_write(webview: tauri::Webview, destination: PathBuf, data: String, fresh: Option<bool>) -> Result<bool, String> {
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !crate::dashboard::app_page(&page) {
        return Err("Solo la ventana de Trama puede exportar.".into());
    }
    if !destination.is_absolute() || !destination.extension().is_some_and(|e| e == "trama" || e == "png" || e == "svg" || e == "html") {
        return Err("Guarda la exportación como .trama, .png, .svg o .html.".into());
    }
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).map_err(|_| "La exportación no es válida.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || write_export(&destination, &bytes, fresh.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

/// Writes an export made for an AI app into `<project>/exportaciones/`, numbering the name
/// instead of replacing a file; returns the absolute path written.
#[tauri::command]
pub async fn project_export_save(webview: tauri::Webview, reg: Reg<'_>, project: String, name: String, data: String) -> Result<PathBuf, String> {
    let page = webview.url().map_err(|e| e.to_string())?;
    if webview.label() != "main" || !crate::dashboard::app_page(&page) {
        return Err("Solo la ventana de Trama puede exportar.".into());
    }
    let root = reg.root(&project)?;
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).map_err(|_| "La exportación no es válida.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || save_in_exports(&root, &name, &bytes))
        .await
        .map_err(|e| e.to_string())?
}

fn export_name_ok(name: &str) -> bool {
    let path = Path::new(name);
    name.len() <= 200
        && !name.starts_with('.')
        && path.file_name().is_some_and(|f| f == name)
        && path.extension().is_some_and(|e| e == "png" || e == "svg" || e == "html")
}

fn save_in_exports(root: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    if !export_name_ok(name) {
        return Err("El nombre de la exportación no es válido.".into());
    }
    let dir = root.join(EXPORTS);
    std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear la carpeta de exportaciones. {e}"))?;
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    for n in 1..1000 {
        let file = if n == 1 { name.to_string() } else { format!("{stem} ({n}).{ext}") };
        let path = dir.join(file);
        if write_export(&path, bytes, true)? {
            return Ok(path);
        }
    }
    Err(format!("Ya hay demasiados archivos llamados «{name}» en la carpeta."))
}

fn write_export(destination: &std::path::Path, bytes: &[u8], fresh: bool) -> Result<bool, String> {
    use std::io::Write;
    if !fresh {
        return std::fs::write(destination, bytes).map(|_| true).map_err(|e| format!("No se pudo guardar el archivo. {e}"));
    }
    match std::fs::OpenOptions::new().write(true).create_new(true).open(destination) {
        Ok(mut file) => file.write_all(bytes).map(|_| true).map_err(|e| format!("No se pudo guardar el archivo. {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(format!("No se pudo guardar el archivo. {e}")),
    }
}

#[tauri::command]
pub async fn project_import(reg: Reg<'_>, source: PathBuf, parent: PathBuf) -> Result<ProjectsState, String> {
    let imported = tauri::async_runtime::spawn_blocking(move || {
        crate::project_bundle::import(&source, &parent)
            .map_err(|error| format!("No se pudo importar el proyecto. {error}"))
    }).await.map_err(|error| error.to_string())??;
    reg.add(&imported.path, Some(&imported.name)).map_err(|error| {
        format!("El proyecto quedó en «{}». No se pudo abrir en Trama. {error}", imported.path.display())
    })?;
    Ok(state_of(&reg))
}

#[derive(Default)]
pub struct OpenedProjectFiles(Mutex<Vec<PathBuf>>);

#[tauri::command]
pub fn project_opened_files(files: tauri::State<'_, OpenedProjectFiles>) -> Vec<PathBuf> {
    std::mem::take(&mut *files.0.lock().unwrap())
}

#[cfg(target_os = "macos")]
pub fn queue_opened_files(app: &tauri::AppHandle, urls: Vec<tauri::Url>) {
    use tauri::{Emitter, Manager};
    let files: Vec<_> = urls.into_iter().filter_map(|url| url.to_file_path().ok())
        .filter(|path| crate::project_bundle::is_project_file(path)).collect();
    if !files.is_empty() {
        app.state::<OpenedProjectFiles>().0.lock().unwrap().extend(files);
        let _ = app.emit("project-files-opened", ());
    }
}

#[tauri::command]
pub fn boards_list(reg: Reg, project: String) -> Result<Vec<String>, String> {
    let dir = reg.root(&project)?.join(BOARDS);
    let mut out = vec![];
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some(EXT) {
            if let Ok(text) = std::fs::read_to_string(&p) {
                out.push(text);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn board_read(reg: Reg, project: String, id: String) -> Result<String, String> {
    std::fs::read_to_string(board_path(&reg.root(&project)?, &id)?).map_err(|_| format!("No existe la pizarra {id}"))
}

#[tauri::command]
pub fn board_write(reg: Reg, project: String, id: String, text: String) -> Result<(), String> {
    let path = board_path(&reg.root(&project)?, &id)?;
    let _guard = reg.board_writes.lock().unwrap();
    write_board_content(&path, &text)
}

const ARCHIVED_AT: &str = "archivedAt";

fn write_board_content(path: &Path, text: &str) -> Result<(), String> {
    let saved_archive = match std::fs::read_to_string(path) {
        Ok(current) => serde_json::from_str::<Map<String, Value>>(&current).ok()
            .map(|mut fields| fields.remove(ARCHIVED_AT)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    if let Some(saved_archive) = saved_archive {
        let mut fields = board_fields(text)?;
        if fields.get(ARCHIVED_AT) != saved_archive.as_ref() {
            match saved_archive {
                Some(value) => { fields.insert(ARCHIVED_AT.into(), value); }
                None => { fields.remove(ARCHIVED_AT); }
            }
            return write_board_file(path, &Value::Object(fields).to_string());
        }
    }
    write_board_file(path, text)
}

fn board_fields(text: &str) -> Result<Map<String, Value>, String> {
    serde_json::from_str(text).map_err(|e| e.to_string())
}

fn write_board_file(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension("trama.tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn board_set_archived(
    reg: Reg, project: String, id: String, archived: bool, updated_at: String,
) -> Result<Option<String>, String> {
    let path = board_path(&reg.root(&project)?, &id)?;
    let _guard = reg.board_writes.lock().unwrap();
    archive_board_file(&path, archived, &updated_at)
}

fn archive_board_file(path: &Path, archived: bool, updated_at: &str) -> Result<Option<String>, String> {
    let mut fields = board_fields(&std::fs::read_to_string(path).map_err(|e| e.to_string())?)?;
    let archive_date = if archived {
        let date = fields.get(ARCHIVED_AT).and_then(Value::as_str).filter(|date| !date.is_empty())
            .unwrap_or(updated_at).to_owned();
        fields.insert(ARCHIVED_AT.into(), Value::String(date.clone()));
        Some(date)
    } else {
        fields.remove(ARCHIVED_AT);
        None
    };
    fields.insert("updatedAt".into(), Value::String(updated_at.into()));
    write_board_file(path, &Value::Object(fields).to_string())?;
    Ok(archive_date)
}

#[tauri::command]
pub fn board_delete(reg: Reg, project: String, id: String, expected: Option<String>) -> Result<bool, String> {
    let root = reg.root(&project)?;
    let path = board_path(&root, &id)?;
    let _guard = reg.board_writes.lock().unwrap();
    let removed = remove_board_file(&path, expected.as_deref())?;
    if removed {
        if let Err(e) = crate::board_assets::remove_all(&root, &id) {
            eprintln!("Trama could not remove the images of board {id}: {e}");
        }
    }
    Ok(removed)
}

fn remove_board_file(path: &Path, expected: Option<&str>) -> Result<bool, String> {
    if let Some(expected) = expected {
        match std::fs::read_to_string(path) {
            Ok(current) if current == expected => {}
            Ok(_) => return Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.to_string()),
        }
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(expected.is_none()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("trama-projects-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn fresh_export_keeps_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Pizarra.png");
        assert!(write_export(&path, b"one", true).unwrap());
        assert!(!write_export(&path, b"two", true).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"one");
        assert!(write_export(&path, b"three", false).unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"three");
    }

    #[test]
    fn agent_exports_stay_in_the_exports_folder_and_never_replace_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let first = save_in_exports(dir.path(), "Ventas.png", b"one").unwrap();
        let second = save_in_exports(dir.path(), "Ventas.png", b"two").unwrap();
        assert_eq!(first, dir.path().join("exportaciones/Ventas.png"));
        assert_eq!(second, dir.path().join("exportaciones/Ventas (2).png"));
        assert_eq!(std::fs::read(&first).unwrap(), b"one");
        for bad in ["../x.png", "a/b.png", ".png", "x.exe", "x"] {
            assert!(save_in_exports(dir.path(), bad, b"x").is_err(), "{bad}");
        }
    }

    #[test]
    fn conditional_board_delete_preserves_changed_content() {
        let path = temp("conditional-delete").join("board.trama");
        std::fs::write(&path, "updated").unwrap();
        assert!(!remove_board_file(&path, Some("old")).unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "updated");
        assert!(remove_board_file(&path, Some("updated")).unwrap());
        assert!(!path.exists());
    }

    #[test]
    fn archive_and_content_writes_preserve_each_others_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("board.trama");
        let read = || {
            serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap()
        };
        let edited = r#"{"archivedAt":"","nodes":{"latest":{"id":"latest"}}}"#;
        write_board_content(&path, edited).unwrap();
        assert_eq!(archive_board_file(&path, true, "first").unwrap().as_deref(), Some("first"));
        assert_eq!(read()["nodes"]["latest"]["id"], "latest");

        write_board_content(&path, r#"{"title":"Editada","archivedAt":""}"#).unwrap();
        assert_eq!(read()["title"], "Editada");
        assert_eq!(archive_board_file(&path, true, "later").unwrap().as_deref(), Some("first"));
        let stale = read().to_string();

        assert_eq!(archive_board_file(&path, false, "restored").unwrap(), None);
        write_board_content(&path, &stale).unwrap();
        assert!(read().get(ARCHIVED_AT).is_none());
        assert_eq!(read()["title"], "Editada");
    }

    #[test]
    fn board_paths_never_leave_the_project() {
        let root = Path::new("/p");
        assert_eq!(board_path(root, "b_1a2b").unwrap(), Path::new("/p/pizarras/b_1a2b.trama"));
        for bad in ["../x", "a/b", "..", "", "b.trama", "x\0", &"a".repeat(65)] {
            assert!(board_path(root, bad).is_err(), "{bad:?}");
        }
        assert_eq!(folder_name("  ../Ventas/Q4  ").unwrap(), "-Ventas-Q4");
        assert!(folder_name("   ").is_err());
    }

    #[test]
    fn managed_block_keeps_the_persons_text() {
        let first = upsert_block("", "uno");
        assert_eq!(first, format!("{BEGIN}\nuno\n{END}\n"));
        let mine = format!("# Mis notas\n\n{first}\nMás texto mío.\n");
        let updated = upsert_block(&mine, "dos");
        assert_eq!(updated, format!("# Mis notas\n\n{BEGIN}\ndos\n{END}\n\nMás texto mío.\n"));
        assert_eq!(upsert_block(&updated, "dos"), updated);
        assert_eq!(upsert_block("Hola", "x"), format!("Hola\n\n{BEGIN}\nx\n{END}\n"));
    }

    #[test]
    fn migration_copies_verifies_and_is_idempotent() {
        let old = temp("old");
        let root = temp("root");
        std::fs::write(old.join("b_1.trama"), "{\"a\":1}").unwrap();
        std::fs::write(old.join("b_2.trama"), "{\"b\":2}").unwrap();
        std::fs::write(old.join("notes.txt"), "keep").unwrap();
        std::fs::create_dir_all(root.join(BOARDS)).unwrap();
        std::fs::write(root.join(BOARDS).join("b_2.trama"), "{\"other\":true}").unwrap();
        let mut moved = migrate(&old, &root).unwrap();
        moved.sort();
        assert_eq!(moved, ["b_1.trama"]);
        assert_eq!(std::fs::read_to_string(root.join(BOARDS).join("b_1.trama")).unwrap(), "{\"a\":1}");
        assert!(!old.join("b_1.trama").exists());
        assert!(old.join("b_2.trama").exists(), "a conflicting board stays where it was");
        assert!(migrate(&old, &root).unwrap().is_empty());
        assert!(migrate(&root.join("missing"), &root).unwrap().is_empty());
    }

    #[test]
    fn registry_creates_opens_and_lays_out_projects() {
        let parent = temp("parent");
        let reg = Projects::load(parent.join("projects.json"));
        reg.restore_current(&parent).unwrap();
        let default_project = state_of(&reg).current.unwrap();
        assert_eq!(default_project.name, DEFAULT_NAME);
        assert!(default_project.path.join(BOARDS).is_dir() && default_project.path.join(WORK).is_dir());
        let claude = std::fs::read_to_string(default_project.path.join("CLAUDE.md")).unwrap();
        assert!(claude.contains(BEGIN) && claude.contains("board_reference"));
        let sales = reg.create(&parent, "Ventas").unwrap();
        assert_ne!(default_project.id, sales.id);
        assert_eq!(reg.snapshot().current.as_deref(), Some(sales.id.as_str()));
        assert!(reg.create(&parent, "Ventas").is_err());
        let design = reg.create(&parent, "Diseño").unwrap();
        let delivery = reg.create(&parent, "Entrega").unwrap();
        let again = Projects::load(parent.join("projects.json"));
        again.restore_current(&parent).unwrap();
        assert_eq!(state_of(&again).current.unwrap().id, delivery.id);
        for project in [&default_project, &sales, &design, &delivery] {
            assert_eq!(again.root(&project.id).unwrap(), project.path);
            assert!(project.path.join(BOARDS).is_dir());
        }
        assert_eq!(reg.add(&sales.path, None).unwrap().id, sales.id);
    }

    #[test]
    fn removing_projects_preserves_files_and_the_empty_registry() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path();
        let file = parent.join("projects.json");
        let reg = Projects::load(file.clone());
        reg.restore_current(parent).unwrap();
        let initial = state_of(&reg).current.unwrap();
        let board = board_path(&initial.path, "b_keep").unwrap();
        std::fs::write(&board, "keep").unwrap();
        let second = reg.create(parent, "Segundo").unwrap();
        let third = reg.create(parent, "Tercero").unwrap();

        reg.remove(&second.id).unwrap();
        assert_eq!(state_of(&reg).current.unwrap().id, third.id);
        assert!(reg.root(&second.id).is_err());
        assert_eq!(reg.board_call_block(Some(&second.path.join(WORK))).unwrap().0, "project_removed");
        assert!(reg.board_call_block(Some(&third.path)).is_none());
        reg.remove(&third.id).unwrap();
        assert_eq!(state_of(&reg).current.unwrap().id, initial.id);
        reg.remove(&initial.id).unwrap();

        let reopened = Projects::load(file);
        reopened.restore_current(parent).unwrap();
        let state = state_of(&reopened);
        assert!(state.projects.is_empty() && state.current.is_none());
        assert_eq!(reopened.board_call_block(None).unwrap().0, "no_project");
        assert_eq!(std::fs::read_to_string(board).unwrap(), "keep");
        assert_eq!(reopened.add(&initial.path, None).unwrap().id, initial.id);
        assert!(reopened.board_call_block(Some(&initial.path)).is_none());
    }

    #[test]
    fn prepares_replacement_and_does_not_restore_a_removed_default() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path();
        let file = parent.join("projects.json");
        let reg = Projects::load(file.clone());
        reg.restore_current(parent).unwrap();
        let initial = state_of(&reg).current.unwrap();
        let replacement = reg.create(parent, "Externo").unwrap();
        reg.open(&initial.id).unwrap();
        std::fs::remove_dir(replacement.path.join(BOARDS)).unwrap();

        reg.remove(&initial.id).unwrap();
        assert_eq!(state_of(&reg).current.unwrap().id, replacement.id);
        assert!(replacement.path.join(BOARDS).is_dir());

        std::fs::rename(&replacement.path, parent.join("Desconectado")).unwrap();
        let reopened = Projects::load(file);
        reopened.restore_current(parent).unwrap();
        let state = state_of(&reopened);
        assert!(state.current.is_none());
        assert_eq!(state.projects[0].id, replacement.id);
        assert!(initial.path.is_dir());
    }
}
