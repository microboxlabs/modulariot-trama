//! The install file of `agent --config`: the DuckDB CLI, a folder of client recipes, whether
//! run reports carry error messages, and connections that never leave this computer. A relative
//! path starts at the folder of the file.

use crate::config::{absolute, Connection};
use crate::source::Spec;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(deny_unknown_fields)]
pub struct Install {
    /// Default: `duckdb` in PATH.
    #[serde(default)]
    pub duckdb: Option<PathBuf>,
    /// One folder per recipe id, for recipes outside the catalog of this build.
    #[serde(default)]
    pub recipes_dir: Option<PathBuf>,
    #[serde(default)]
    pub send_error_text: bool,
    #[serde(default)]
    pub connections: BTreeMap<String, Connection>,
}

/// A connection of the install file, with its secrets; without them it is not usable.
#[derive(Clone, Debug)]
pub struct Local {
    pub name: String,
    pub kind: String,
    pub spec: Result<Spec, String>,
}

/// `name` in the folders of `PATH`.
pub fn in_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join(name)).find(|p| p.is_file())
}

impl Install {
    pub fn parse(text: &str, base: &Path) -> Result<Install, String> {
        let mut i: Install = toml::from_str(text).map_err(|e| format!("El archivo de instalación no es válido: {e}"))?;
        i.duckdb = i.duckdb.map(|d| absolute(base, &d));
        i.recipes_dir = i.recipes_dir.map(|d| absolute(base, &d));
        for (name, c) in &mut i.connections {
            if name.trim().is_empty() {
                return Err("Una conexión no tiene nombre".into());
            }
            c.absolute_paths(base);
        }
        Ok(i)
    }

    pub fn load(path: &Path) -> Result<Install, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Install::parse(&text, path.parent().unwrap_or(Path::new(".")))
    }

    /// The DuckDB CLI: the configured path, or `duckdb` in PATH.
    pub fn duckdb_path(&self) -> Option<PathBuf> {
        match &self.duckdb {
            Some(p) => Some(p.clone()),
            None => in_path(if cfg!(windows) { "duckdb.exe" } else { "duckdb" }),
        }
    }

    /// Each connection with its secrets from `env`.
    pub fn local(&self, env: &dyn Fn(&str) -> Option<String>) -> Vec<Local> {
        self.connections.iter().map(|(name, c)| Local { name: name.clone(), kind: c.kind.clone(), spec: c.spec(name, env) }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = r#"
duckdb = "bin/duckdb"
recipes_dir = "/recetas"
send_error_text = true

[connections.erp]
type = "POSTGRESQL"
settings = { host = "db.local", port = 5432, database = "ventas" }
credential = { kind = "USERNAME_PASSWORD", username = "lector", password_env = "ERP_PASSWORD" }

[connections.bodega]
type = "SQLITE"
settings = { path = "bodega.sqlite" }
"#;

    #[test]
    fn paths_start_at_the_file_and_secrets_come_from_the_environment() {
        let i = Install::parse(TEXT, Path::new("/srv/isla")).unwrap();
        assert_eq!(i.duckdb_path(), Some(PathBuf::from("/srv/isla/bin/duckdb")));
        assert_eq!(i.recipes_dir, Some(PathBuf::from("/recetas")));
        assert!(i.send_error_text);
        let env = |v: &str| (v == "ERP_PASSWORD").then(|| "clave-de-prueba".to_string());
        let local = i.local(&env);
        let bodega = local[0].spec.as_ref().unwrap();
        assert_eq!((local[0].name.as_str(), local[0].kind.as_str(), bodega.settings.as_ref().unwrap()["path"].as_str()), ("bodega", "SQLITE", Some("/srv/isla/bodega.sqlite")));
        assert_eq!(local[1].spec.as_ref().unwrap().credential.as_ref().unwrap()["password"], "clave-de-prueba");
        let missing = i.local(&|_| None);
        assert!(missing[1].spec.as_ref().unwrap_err().contains("ERP_PASSWORD"));

        let empty = Install::parse("", Path::new("/srv")).unwrap();
        assert!(!empty.send_error_text && empty.connections.is_empty() && empty.recipes_dir.is_none());
        assert!(Install::parse("project = \"x\"", Path::new("/srv")).unwrap_err().contains("project"));
        let secret = TEXT.replace("password_env = \"ERP_PASSWORD\"", "password = \"s3cret\"");
        let refused = Install::parse(&secret, Path::new("/srv")).unwrap().local(&env);
        assert!(refused[1].spec.as_ref().unwrap_err().contains("password_env"));
    }
}
