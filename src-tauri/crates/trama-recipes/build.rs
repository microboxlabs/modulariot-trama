//! Embeds every `recetas/<id>/` folder of the repository: one `include_str!` per
//! text file, so a changed recipe file rebuilds the crate.

use std::ffi::OsStr;
use std::fmt::Write;
use std::path::{Path, PathBuf};

const TEXT: &[&str] = &["json", "md", "sql"];

fn files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            files(root, &path, out);
        } else if path.extension().and_then(OsStr::to_str).is_some_and(|e| TEXT.contains(&e)) {
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            out.push((rel, path));
        }
    }
}

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let root = manifest.join("../../../recetas");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut folders: Vec<PathBuf> = std::fs::read_dir(&root)
        .map(|entries| entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect())
        .unwrap_or_default();
    folders.retain(|p| !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')));
    folders.sort();
    let mut code = String::from("pub(crate) static EMBEDDED: &[(&str, &[(&str, &str)])] = &[\n");
    for folder in folders {
        let id = folder.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let mut found = Vec::new();
        files(&folder, &folder, &mut found);
        found.sort();
        let _ = writeln!(code, "    ({id:?}, &[");
        for (rel, path) in found {
            let abs = std::fs::canonicalize(&path).unwrap_or(path);
            let _ = writeln!(code, "        ({rel:?}, include_str!({:?})),", abs.to_string_lossy());
        }
        code.push_str("    ]),\n");
    }
    code.push_str("];\n");
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("cargo sets OUT_DIR")).join("embedded.rs");
    std::fs::write(out, code).expect("the embedded table is written");
}
