//! The island config (TOML): the project, the engine, the connections, the recipes,
//! ModularIoT and the sharing server. A relative path starts at the folder of the config file.

use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// The project folder; tables go to its `datos/` folder.
    pub project: PathBuf,
    /// The project's name in events; default the folder name.
    #[serde(default)]
    pub name: Option<String>,
    /// The DuckDB CLI the desktop app uses (version 2.0.1); `run` and `verify` need it.
    #[serde(default)]
    pub duckdb: Option<PathBuf>,
    #[serde(default)]
    pub connections: BTreeMap<String, Connection>,
    #[serde(default)]
    pub recipes: Vec<RecipeConfig>,
    #[serde(default)]
    pub modulariot: Option<Modulariot>,
    /// The sharing server `serve` connects to.
    #[serde(default)]
    pub server: Option<Server>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub settings: Option<toml::Table>,
    /// `kind` and the credential fields; `<field>_env` reads `<field>` from that environment variable.
    #[serde(default)]
    pub credential: Option<toml::Table>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct RecipeConfig {
    pub id: String,
    /// A recipe folder on disk instead of the recipe embedded in this build.
    #[serde(default)]
    pub path: Option<PathBuf>,
    /// Role to the name of a connection of this file.
    #[serde(default)]
    pub connections: BTreeMap<String, String>,
    #[serde(default)]
    pub parameters: toml::Table,
    /// FILE role to the file its source loads on every run.
    #[serde(default)]
    pub files: BTreeMap<String, PathBuf>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Modulariot {
    pub url: String,
    pub org: String,
    /// Environment variable with the M2M bearer token.
    pub token_env: String,
    #[serde(default = "default_attempts")]
    pub attempts: u32,
}

fn default_attempts() -> u32 {
    5
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Server {
    pub url: String,
    /// Environment variable with the runner's token.
    pub token_env: String,
}

/// https, or http to this computer.
fn secure(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.scheme() == "https" || (u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))))
}

pub fn to_json(v: &toml::Value) -> Value {
    match v {
        toml::Value::String(s) => Value::String(s.clone()),
        toml::Value::Integer(i) => Value::from(*i),
        toml::Value::Float(f) => serde_json::Number::from_f64(*f).map_or(Value::Null, Value::Number),
        toml::Value::Boolean(b) => Value::Bool(*b),
        toml::Value::Datetime(d) => Value::String(d.to_string()),
        toml::Value::Array(a) => Value::Array(a.iter().map(to_json).collect()),
        toml::Value::Table(t) => Value::Object(t.iter().map(|(k, v)| (k.clone(), to_json(v))).collect()),
    }
}

/// `~/…` from the home folder, a relative path from `base`.
fn absolute(base: &Path, p: &Path) -> PathBuf {
    if let (Ok(rest), Some(home)) = (p.strip_prefix("~"), std::env::var_os("HOME")) {
        return PathBuf::from(home).join(rest);
    }
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    }
}

impl Config {
    pub fn parse(text: &str, base: &Path) -> Result<Config, String> {
        let mut c: Config = toml::from_str(text).map_err(|e| format!("La configuración no es válida: {e}"))?;
        c.project = absolute(base, &c.project);
        c.duckdb = c.duckdb.map(|d| absolute(base, &d));
        for r in &mut c.recipes {
            r.path = r.path.as_ref().map(|p| absolute(base, p));
            for f in r.files.values_mut() {
                *f = absolute(base, f);
            }
            for (role, connection) in &r.connections {
                if !c.connections.contains_key(connection) {
                    return Err(format!("recipes {}: el rol {role} usa la conexión \"{connection}\", que no está en [connections]", r.id));
                }
            }
        }
        for (name, conn) in &mut c.connections {
            if conn.kind == "SQLITE" {
                if let Some(toml::Value::String(path)) = conn.settings.as_mut().and_then(|s| s.get_mut("path")) {
                    *path = absolute(base, Path::new(path.as_str())).to_string_lossy().to_string();
                }
            }
            if name.trim().is_empty() {
                return Err("Una conexión no tiene nombre".into());
            }
        }
        if let Some(m) = &c.modulariot {
            if !secure(&m.url) {
                return Err("modulariot.url usa https; http solo en este computador (127.0.0.1 o localhost)".into());
            }
            if m.attempts == 0 {
                return Err("modulariot.attempts es 1 o más".into());
            }
        }
        if c.server.as_ref().is_some_and(|s| !secure(&s.url)) {
            return Err("server.url usa https; http solo en este computador (127.0.0.1 o localhost)".into());
        }
        Ok(c)
    }

    pub fn load(path: &Path) -> Result<Config, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Config::parse(&text, path.parent().unwrap_or(Path::new(".")))
    }

    /// The project's name in events.
    pub fn project_name(&self) -> String {
        self.name.clone().unwrap_or_else(|| self.project.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default())
    }
}

impl Connection {
    /// The datasource body of `dashboard-core`.
    pub fn datasource(&self, name: &str) -> Value {
        let mut body = Map::new();
        body.insert("name".into(), Value::String(name.into()));
        body.insert("type".into(), Value::String(self.kind.clone()));
        body.insert("isActive".into(), Value::Bool(true));
        if let Some(t) = &self.target {
            body.insert("target".into(), Value::String(t.clone()));
        }
        if let Some(s) = &self.settings {
            body.insert("settings".into(), to_json(&toml::Value::Table(s.clone())));
        }
        if self.credential.is_some() {
            body.insert("credentialRef".into(), Value::String(name.into()));
        }
        Value::Object(body)
    }

    /// The credential body, secrets read from the environment. A secret field written in
    /// the file is refused, so the file holds no secret.
    pub fn credential_body(&self, name: &str, env: &dyn Fn(&str) -> Option<String>) -> Result<Option<Value>, String> {
        let Some(table) = &self.credential else { return Ok(None) };
        let kind = table.get("kind").and_then(toml::Value::as_str).ok_or_else(|| format!("connections.{name}.credential no tiene kind"))?;
        let secrets: Vec<&str> = dashboard_core::credentials::KINDS
            .iter()
            .find(|k| k.kind.as_str() == kind)
            .map(|k| k.fields.iter().filter(|f| f.secret).map(|f| f.key).collect())
            .unwrap_or_default();
        let mut body = Map::new();
        for (key, value) in table {
            if let Some(field) = key.strip_suffix("_env") {
                let var = value.as_str().ok_or_else(|| format!("connections.{name}.credential.{key} es el nombre de una variable de entorno"))?;
                let secret = env(var).filter(|v| !v.is_empty()).ok_or_else(|| format!("Falta la variable de entorno {var} (connections.{name}.credential.{key})"))?;
                body.insert(field.to_string(), Value::String(secret));
            } else if secrets.contains(&key.as_str()) {
                return Err(format!("connections.{name}.credential.{key} es un secreto: escribe {key}_env = \"<VARIABLE>\" y pon el valor en esa variable de entorno"));
            } else {
                body.insert(key.clone(), to_json(value));
            }
        }
        Ok(Some(Value::Object(body)))
    }
}

impl RecipeConfig {
    pub fn parameters_json(&self) -> BTreeMap<String, Value> {
        self.parameters.iter().map(|(k, v)| (k.clone(), to_json(v))).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TEXT: &str = r#"
project = "proyecto"
duckdb = "/opt/duckdb/duckdb"

[connections.erp]
type = "SAP_ODATA"
target = "http://127.0.0.1:18082/sap/opu/odata/sap/"
settings = { sapClient = "100" }
credential = { kind = "BASIC", username = "TRAMA_DEMO", password_env = "SAP_PASSWORD" }

[connections.bodega]
type = "SQLITE"
settings = { path = "bodega.sqlite" }

[[recipes]]
id = "cobranza-demo"
connections = { erp = "erp" }
parameters = { desde = "2026-01-01", minimo = 10 }
files = { metas = "metas.csv" }

[modulariot]
url = "http://127.0.0.1:18084"
org = "demo"
token_env = "MIOT_TOKEN"
"#;

    #[test]
    fn paths_are_relative_to_the_config_and_secrets_come_from_the_environment() {
        let c = Config::parse(TEXT, Path::new("/srv/isla")).unwrap();
        assert_eq!(c.project, Path::new("/srv/isla/proyecto"));
        assert_eq!(c.duckdb.as_deref(), Some(Path::new("/opt/duckdb/duckdb")));
        if let Some(home) = std::env::var_os("HOME") {
            let c = Config::parse(&TEXT.replace("/opt/duckdb/duckdb", "~/duckdb"), Path::new("/srv")).unwrap();
            assert_eq!(c.duckdb, Some(Path::new(&home).join("duckdb")));
        }
        assert!(c.server.is_none());
        assert_eq!(c.recipes[0].files["metas"], Path::new("/srv/isla/metas.csv"));
        assert_eq!(c.recipes[0].parameters_json()["minimo"], json!(10));
        assert_eq!(c.project_name(), "proyecto");
        assert_eq!(c.modulariot.as_ref().unwrap().attempts, 5);
        let erp = &c.connections["erp"];
        assert_eq!(
            erp.datasource("erp"),
            json!({ "name": "erp", "type": "SAP_ODATA", "isActive": true, "target": "http://127.0.0.1:18082/sap/opu/odata/sap/", "settings": { "sapClient": "100" }, "credentialRef": "erp" })
        );
        let env = |v: &str| (v == "SAP_PASSWORD").then(|| "s3cret".to_string());
        assert_eq!(erp.credential_body("erp", &env).unwrap().unwrap(), json!({ "kind": "BASIC", "username": "TRAMA_DEMO", "password": "s3cret" }));
        let missing = erp.credential_body("erp", &|_| None).unwrap_err();
        assert!(missing.contains("SAP_PASSWORD") && !missing.contains("s3cret"));
        assert_eq!(c.connections["bodega"].datasource("bodega")["settings"]["path"], "/srv/isla/bodega.sqlite");
        assert_eq!(c.connections["bodega"].credential_body("bodega", &env).unwrap(), None);
    }

    #[test]
    fn a_secret_in_the_file_and_unknown_fields_are_refused() {
        let plain = TEXT.replace("password_env = \"SAP_PASSWORD\"", "password = \"s3cret\"");
        let c = Config::parse(&plain, Path::new("/srv")).unwrap();
        let e = c.connections["erp"].credential_body("erp", &|_| None).unwrap_err();
        assert!(e.contains("password_env"), "{e}");
        assert!(Config::parse(&format!("{TEXT}\nextra = 1\n"), Path::new("/srv")).is_err());
        let bad = TEXT.replace("connections = { erp = \"erp\" }", "connections = { erp = \"sap\" }");
        assert!(Config::parse(&bad, Path::new("/srv")).unwrap_err().contains("\"sap\""));
        let open = TEXT.replace("http://127.0.0.1:18084", "http://miot.example.com");
        assert!(Config::parse(&open, Path::new("/srv")).unwrap_err().contains("https"));
        let lookalike = TEXT.replace("http://127.0.0.1:18084", "http://127.0.0.1.example.com");
        assert!(Config::parse(&lookalike, Path::new("/srv")).unwrap_err().contains("https"));
    }

    const RUNNER: &str = r#"
project = "~/trama-nodo"

[server]
url = "https://trama.example.com"
token_env = "TRAMA_RUNNER_TOKEN"

[connections."3f0c2a8e-crm"]
type = "SALESFORCE"
target = "http://127.0.0.1:18081"
credential = { kind = "OAUTH2_CLIENT_CREDENTIALS", tokenUrl = "http://127.0.0.1:18081/services/oauth2/token", clientId = "trama-demo", clientSecret_env = "CRM_SECRET" }
"#;

    #[test]
    fn a_runner_config_has_a_server_and_no_engine() {
        let c = Config::parse(RUNNER, Path::new("/srv")).unwrap();
        let server = c.server.as_ref().unwrap();
        assert_eq!((server.url.as_str(), server.token_env.as_str()), ("https://trama.example.com", "TRAMA_RUNNER_TOKEN"));
        assert_eq!(c.duckdb, None);
        assert!(c.connections.contains_key("3f0c2a8e-crm"));
        let local = RUNNER.replace("https://trama.example.com", "http://localhost:8080");
        assert!(Config::parse(&local, Path::new("/srv")).is_ok());
        let plain = RUNNER.replace("https://trama.example.com", "http://trama.example.com");
        assert!(Config::parse(&plain, Path::new("/srv")).unwrap_err().contains("server.url"));
        let token = RUNNER.replace("token_env = \"TRAMA_RUNNER_TOKEN\"", "token_env = \"TRAMA_RUNNER_TOKEN\"\ntoken = \"r1.s3cret\"");
        assert!(Config::parse(&token, Path::new("/srv")).unwrap_err().contains("token"), "the token is read only from the environment");
        assert!(Config::parse(&RUNNER.replace("token_env = \"TRAMA_RUNNER_TOKEN\"\n", ""), Path::new("/srv")).is_err());
    }
}
