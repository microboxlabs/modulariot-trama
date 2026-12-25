//! Recipes in the app: the embedded catalog, the expansion of a recipe into its
//! boards, and `recetas.json`, the recipes installed in the open project.

use crate::projects::Projects;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Once;
use trama_recipes::{Bindings, BoardTemplate, Package, Parameter, Severity, System};

pub const INSTALLED_FILE: &str = "recetas.json";

static WRITES: AtomicU64 = AtomicU64::new(0);

/// The `{code, message}` string the webview reads, as the prep commands return it.
fn coded(code: &str, message: impl Into<String>) -> String {
    serde_json::json!({ "code": code, "message": message.into() }).to_string()
}

fn open_root(reg: &Projects) -> Result<PathBuf, String> {
    reg.current_root().ok_or_else(|| coded("no_project", "No project is open in Trama; open a project first"))
}

pub fn read_installed(path: &Path) -> Result<Option<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| coded("bad_json", format!("{INSTALLED_FILE} of the project is not valid JSON: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(coded("io", format!("{INSTALLED_FILE} of the project cannot be read: {e}"))),
    }
}

/// Writes to a temporary file in the same folder, then renames it over `path`.
pub fn write_installed(path: &Path, value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Err(coded("bad_value", format!("{INSTALLED_FILE} cannot be null")));
    }
    let mut text = serde_json::to_string_pretty(value).map_err(|e| coded("bad_value", e.to_string()))?;
    text.push('\n');
    let tmp = path.with_extension(format!("json.tmp-{}-{}", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)));
    std::fs::write(&tmp, text).map_err(|e| coded("io", format!("{INSTALLED_FILE} cannot be written: {e}")))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        coded("io", format!("{INSTALLED_FILE} cannot be written: {e}"))
    })
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub version: String,
    pub title: String,
    pub summary: String,
    pub questions: Vec<String>,
    pub systems: Vec<System>,
    pub parameters: Vec<Parameter>,
    pub tables: Vec<TableSummary>,
    pub boards: Vec<BoardSummary>,
    pub controls: Vec<ControlSummary>,
    /// `LEEME.md`, Markdown.
    pub readme: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct TableSummary {
    pub name: String,
    pub title: String,
    pub description: String,
}

/// An analysis board: its template path and its title with the parameter defaults.
#[derive(Serialize, Debug, PartialEq)]
pub struct BoardSummary {
    pub path: String,
    pub title: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct ControlSummary {
    pub id: String,
    pub title: String,
    pub says: String,
    pub severity: Severity,
}

fn tables(p: &Package) -> Vec<TableSummary> {
    p.manifest().tables.iter().map(|t| TableSummary { name: t.name.clone(), title: t.title.clone(), description: t.description.clone() }).collect()
}

pub fn summary(p: &Package) -> Summary {
    let m = p.manifest();
    let titles = p.boards(&Bindings::default()).unwrap_or_default();
    Summary {
        id: m.id.clone(),
        version: m.version.clone(),
        title: m.title.clone(),
        summary: m.summary.clone(),
        questions: m.questions.clone(),
        systems: m.systems.clone(),
        parameters: m.parameters.clone(),
        tables: tables(p),
        boards: m.boards.iter().zip(titles).map(|(path, b)| BoardSummary { path: path.clone(), title: b.title }).collect(),
        controls: m.controls.iter().map(|c| ControlSummary { id: c.id.clone(), title: c.title.clone(), says: c.says.clone(), severity: c.severity }).collect(),
        readme: p.leeme().to_string(),
    }
}

/// The boards one installation creates, in this order.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Expansion {
    pub prep_board: BoardTemplate,
    pub boards: Vec<BoardTemplate>,
    pub controls_board: Option<BoardTemplate>,
    pub tables: Vec<TableSummary>,
}

pub fn expand(recipe_id: &str, bindings: &Bindings) -> Result<Expansion, String> {
    let p = trama_recipes::package(recipe_id).ok_or_else(|| coded("recipe_not_found", format!("No recipe \"{recipe_id}\" in the catalog")))?;
    expansion(p, bindings)
}

/// A binding problem is the JSON of its `Problem`: code, message, and the field it is in.
fn expansion(p: &Package, bindings: &Bindings) -> Result<Expansion, String> {
    let problem = |e: trama_recipes::Problem| serde_json::to_string(&e).unwrap_or_else(|_| coded(&e.code, e.message.clone()));
    Ok(Expansion {
        prep_board: p.prep_board(bindings).map_err(problem)?,
        boards: p.boards(bindings).map_err(problem)?,
        controls_board: p.controls_board(),
        tables: tables(p),
    })
}

/// The recipes of the catalog, with what the person reads before installing one.
#[tauri::command]
pub fn recipes_catalog() -> Vec<Summary> {
    static LOGGED: Once = Once::new();
    LOGGED.call_once(|| {
        for p in trama_recipes::problems() {
            eprintln!("Trama recipe left out of the catalog: {p}");
        }
    });
    trama_recipes::catalog().iter().map(summary).collect()
}

/// The board templates of a recipe with its connections and parameters in place.
#[tauri::command]
pub fn recipe_expand(recipe_id: String, bindings: Bindings) -> Result<Expansion, String> {
    expand(&recipe_id, &bindings)
}

/// The parsed `recetas.json` of the open project, or null when the file does not exist.
#[tauri::command]
pub async fn recipes_installed_read(reg: tauri::State<'_, Projects>) -> Result<Option<Value>, String> {
    read_installed(&open_root(&reg)?.join(INSTALLED_FILE))
}

#[tauri::command]
pub async fn recipes_installed_write(reg: tauri::State<'_, Projects>, value: Value) -> Result<(), String> {
    write_installed(&open_root(&reg)?.join(INSTALLED_FILE), &value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Package {
        Package::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("crates/trama-recipes/tests/fixtures/cobranza-demo")).unwrap()
    }

    #[test]
    fn a_summary_carries_what_the_catalog_shows() {
        let v = serde_json::to_value(summary(&fixture())).unwrap();
        assert_eq!(v["id"], "cobranza-demo");
        assert_eq!(v["systems"][0], json!({ "role": "erp", "type": "SAP_ODATA", "label": "ERP de pedidos", "requires": ["API_SALES_ORDER_SRV/A_SalesOrder"] }));
        assert_eq!(v["parameters"][1]["default"], 0);
        assert_eq!(v["tables"][0], json!({ "name": "cob_pedidos", "title": "Pedidos con factura", "description": "Un pedido por fila, con su cuenta y su factura cuando la tiene." }));
        assert_eq!(v["boards"], json!([{ "path": "pizarras/1-resumen.json", "title": "Ventas por región desde 2026-01-01" }]));
        assert_eq!(v["controls"][0]["severity"], "critico");
        assert!(v["readme"].as_str().unwrap().starts_with("# Pedidos"));
    }

    #[test]
    fn an_expansion_has_the_prep_analysis_and_controls_boards() {
        let bindings: Bindings = serde_json::from_value(json!({ "connections": { "erp": "c1", "crm": "c2", "contabilidad": "c3" } })).unwrap();
        let v = serde_json::to_value(expansion(&fixture(), &bindings).unwrap()).unwrap();
        let keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, ["prepBoard", "boards", "controlsBoard", "tables"]);
        assert!(v["prepBoard"]["title"].as_str().unwrap().starts_with("Preparación · "));
        assert_eq!(v["boards"].as_array().unwrap().len(), 1);
        assert!(v["controlsBoard"]["title"].as_str().unwrap().starts_with("Controles · "));
        let missing: Value = serde_json::from_str(&expansion(&fixture(), &Bindings::default()).unwrap_err()).unwrap();
        assert_eq!((missing["code"].as_str(), missing["field"].as_str()), (Some("missing_connection"), Some("connections.erp")));
        let unknown: Value = serde_json::from_str(&expand("no-existe", &Bindings::default()).unwrap_err()).unwrap();
        assert_eq!(unknown["code"], "recipe_not_found");
    }

    #[test]
    fn a_missing_file_reads_as_none_and_a_written_one_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(INSTALLED_FILE);
        assert_eq!(read_installed(&path).unwrap(), None);
        let value = json!({ "recetas": [{ "id": "ventas", "version": "1.0.0" }] });
        write_installed(&path, &value).unwrap();
        assert_eq!(read_installed(&path).unwrap(), Some(value));
        let names: Vec<String> = std::fs::read_dir(dir.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, [INSTALLED_FILE], "no temporary file stays behind");
    }

    #[test]
    fn invalid_json_and_null_are_coded_errors() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(INSTALLED_FILE);
        std::fs::write(&path, "{ not json").unwrap();
        let read: Value = serde_json::from_str(&read_installed(&path).unwrap_err()).unwrap();
        assert_eq!(read["code"], "bad_json");
        let write: Value = serde_json::from_str(&write_installed(&path, &Value::Null).unwrap_err()).unwrap();
        assert_eq!(write["code"], "bad_value");
    }
}
