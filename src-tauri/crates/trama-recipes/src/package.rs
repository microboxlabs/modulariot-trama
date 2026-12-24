//! A recipe package: `receta.json` and the other text files of its folder.

use crate::manifest::{Control, Expected, Manifest, Parameter, Source, Step, System, Table};
use crate::problem::{Problem, Report};
use crate::validate::{EXPECTED, LEEME, MANIFEST};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::Path;

const TEXT: &[&str] = &["json", "md", "sql"];
const FIELDS: &[&str] = &["format", "id", "version", "title", "summary", "questions", "systems", "parameters", "sources", "steps", "tables", "boards", "controls"];
const REQUIRED: &[&str] = &["format", "id", "version", "title", "summary", "questions", "systems", "sources", "tables"];

#[derive(Debug, Clone)]
pub struct Package {
    folder: String,
    files: BTreeMap<String, String>,
    manifest: Manifest,
}

impl Package {
    /// A package from its folder name and its files by path relative to the folder.
    pub fn from_files(folder: impl Into<String>, files: BTreeMap<String, String>) -> Result<Package, Vec<Problem>> {
        let folder = folder.into();
        let Some(text) = files.get(MANIFEST) else {
            return Err(vec![Problem::new(&folder, MANIFEST, "", "missing_file", "The folder has no receta.json")]);
        };
        let manifest = parse_manifest(&folder, text)?;
        Ok(Package { folder, files, manifest })
    }

    /// Reads the `.json`, `.md` and `.sql` files under `dir`.
    pub fn load(dir: &Path) -> Result<Package, Vec<Problem>> {
        let folder = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut files = BTreeMap::new();
        read_dir(dir, dir, &mut files).map_err(|e| vec![Problem::new(&folder, "", "", "io", format!("{}: {e}", dir.display()))])?;
        Package::from_files(folder, files)
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    pub fn id(&self) -> &str {
        &self.manifest.id
    }

    pub fn folder(&self) -> &str {
        &self.folder
    }

    pub fn file(&self, path: &str) -> Option<&str> {
        self.files.get(path).map(String::as_str)
    }

    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.files.keys().map(String::as_str)
    }

    /// The text of `LEEME.md`, empty when the package has none.
    pub fn leeme(&self) -> &str {
        self.file(LEEME).unwrap_or_default()
    }

    /// `pruebas/esperado.json`.
    pub fn expected(&self) -> Result<Expected, Problem> {
        let text = self.file(EXPECTED).ok_or_else(|| Problem::new(self.id(), EXPECTED, "", "missing_file", "The recipe has no pruebas/esperado.json"))?;
        serde_json::from_str(text).map_err(|e| Problem::new(self.id(), EXPECTED, "", "bad_json", e.to_string()))
    }

    pub fn validate(&self) -> Result<(), Vec<Problem>> {
        let problems = self.check();
        if problems.is_empty() {
            Ok(())
        } else {
            Err(problems)
        }
    }
}

fn read_dir(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        if path.is_dir() {
            read_dir(root, &path, out)?;
        } else if path.extension().and_then(OsStr::to_str).is_some_and(|e| TEXT.contains(&e)) {
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            out.insert(rel, std::fs::read_to_string(&path)?);
        }
    }
    Ok(())
}

fn item_problem<T: DeserializeOwned>(v: &Value) -> Option<String> {
    serde_json::from_value::<T>(v.clone()).err().map(|e| e.to_string())
}

/// The manifest, or its problems with the field of each: serde names the rule, the
/// walk below names where it is.
fn parse_manifest(folder: &str, text: &str) -> Result<Manifest, Vec<Problem>> {
    let mut r = Report::new(folder);
    let value: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            r.add(MANIFEST, "", "bad_json", e.to_string());
            return Err(r.out);
        }
    };
    let whole = match serde_json::from_value::<Manifest>(value.clone()) {
        Ok(m) => return Ok(m),
        Err(e) => e,
    };
    let Some(o) = value.as_object() else {
        r.add(MANIFEST, "", "bad_manifest", "receta.json is one JSON object");
        return Err(r.out);
    };
    for key in o.keys().filter(|k| !FIELDS.contains(&k.as_str())) {
        r.add(MANIFEST, key.as_str(), "unknown_field", format!("Unknown field \"{key}\"; the fields are {}", FIELDS.join(", ")));
    }
    for key in REQUIRED.iter().filter(|k| !o.contains_key(**k)) {
        r.add(MANIFEST, *key, "missing_field", format!("Field \"{key}\" is required"));
    }
    let lists: [(&str, fn(&Value) -> Option<String>); 6] = [
        ("systems", item_problem::<System>),
        ("parameters", item_problem::<Parameter>),
        ("sources", item_problem::<Source>),
        ("steps", item_problem::<Step>),
        ("tables", item_problem::<Table>),
        ("controls", item_problem::<Control>),
    ];
    for (key, problem) in lists {
        match o.get(key) {
            Some(Value::Array(items)) => {
                for (i, item) in items.iter().enumerate() {
                    if let Some(why) = problem(item) {
                        r.add(MANIFEST, format!("{key}[{i}]"), "bad_manifest", why);
                    }
                }
            }
            Some(_) => r.add(MANIFEST, key, "bad_manifest", format!("\"{key}\" is a list")),
            None => {}
        }
    }
    if r.out.is_empty() {
        r.add(MANIFEST, "", "bad_manifest", whole.to_string());
    }
    Err(r.out)
}
