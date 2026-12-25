//! The remote config of the platform: `plan.json` (recipes, schedules, run requests, limits) and
//! `connections.json` (sealed connections and the board server), its hash, and the copy the
//! island keeps of the last one it applied.

use crate::schedule::Schedule;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

pub const PLAN: &str = "plan.json";
pub const CONNECTIONS: &str = "connections.json";
pub const MAX_BYTES: usize = 256 * 1024;
const MAX_RECIPES: usize = 50;
const MAX_BINDINGS: usize = 20;
const MAX_PARAMETERS: usize = 50;
const MAX_REQUESTS: usize = 20;
const MAX_NAME: usize = 80;

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub recipe: String,
    /// Recipe role to connection name.
    pub connections: BTreeMap<String, String>,
    pub parameters: BTreeMap<String, Value>,
    /// FILE role to an absolute path on the island.
    pub files: BTreeMap<String, PathBuf>,
    pub schedule: Option<Schedule>,
    /// The schedule as the plan wrote it.
    pub schedule_json: Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub id: String,
    pub recipe: String,
    pub at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub concurrent_runs: usize,
    pub run_seconds: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { concurrent_runs: 1, run_seconds: 3600 }
    }
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Plan {
    pub number: u64,
    pub recipes: Vec<Entry>,
    pub requests: Vec<Request>,
    pub limits: Limits,
    pub serve_tables: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPlan {
    format: u32,
    #[serde(default)]
    number: u64,
    #[serde(default)]
    recipes: Vec<RawEntry>,
    #[serde(default)]
    requests: Vec<RawRequest>,
    #[serde(default)]
    limits: RawLimits,
    #[serde(default)]
    serve_tables: bool,
}

#[derive(Deserialize)]
struct RawEntry {
    recipe: String,
    #[serde(default)]
    connections: BTreeMap<String, String>,
    #[serde(default)]
    parameters: Map<String, Value>,
    #[serde(default)]
    files: BTreeMap<String, String>,
    #[serde(default)]
    schedule: Value,
}

#[derive(Deserialize)]
struct RawRequest {
    id: String,
    recipe: String,
    at: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawLimits {
    #[serde(default)]
    concurrent_runs: Option<u64>,
    #[serde(default)]
    run_seconds: Option<u64>,
}

/// `[a-z0-9][a-z0-9-]{0,79}`.
pub fn recipe_id(id: &str) -> bool {
    let b = id.as_bytes();
    (1..=MAX_NAME).contains(&b.len()) && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn name_ok(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= MAX_NAME
}

impl Plan {
    /// A `plan.json` body, checked as the contract says. Messages name the field, not its value.
    pub fn parse(bytes: &[u8]) -> Result<Plan, String> {
        if bytes.len() > MAX_BYTES {
            return Err("plan.json pasa de 256 KiB".into());
        }
        let raw: RawPlan = serde_json::from_slice(bytes).map_err(|e| format!("plan.json no se entiende (línea {}, columna {})", e.line(), e.column()))?;
        if raw.format != 1 {
            return Err(format!("plan.json tiene el formato {}; esta versión lee el 1", raw.format));
        }
        if raw.recipes.len() > MAX_RECIPES {
            return Err(format!("El plan tiene más de {MAX_RECIPES} recetas"));
        }
        let mut seen = HashSet::new();
        let mut recipes = Vec::with_capacity(raw.recipes.len());
        for (i, e) in raw.recipes.into_iter().enumerate() {
            let at = format!("recipes[{i}]");
            if !recipe_id(&e.recipe) {
                return Err(format!("{at}.recipe no es un id de receta"));
            }
            if !seen.insert(e.recipe.clone()) {
                return Err(format!("La receta {} está dos veces en el plan", e.recipe));
            }
            let at = format!("La receta {}", e.recipe);
            if e.connections.len() > MAX_BINDINGS || e.connections.iter().any(|(role, name)| !name_ok(role) || !name_ok(name)) {
                return Err(format!("{at}: connections tiene hasta {MAX_BINDINGS} roles, cada rol y conexión de 1 a {MAX_NAME} caracteres"));
            }
            if e.parameters.len() > MAX_PARAMETERS || e.parameters.values().any(|v| !matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_))) {
                return Err(format!("{at}: parameters tiene hasta {MAX_PARAMETERS} valores de texto, número o sí/no"));
            }
            if e.files.len() > MAX_BINDINGS || e.files.iter().any(|(role, path)| !name_ok(role) || !Path::new(path).is_absolute()) {
                return Err(format!("{at}: files tiene hasta {MAX_BINDINGS} roles, cada uno con una ruta absoluta"));
            }
            let schedule = Schedule::parse(&e.schedule).map_err(|why| format!("{at}: schedule {why}"))?;
            recipes.push(Entry {
                recipe: e.recipe,
                connections: e.connections,
                parameters: e.parameters.into_iter().collect(),
                files: e.files.into_iter().map(|(role, path)| (role, PathBuf::from(path))).collect(),
                schedule,
                schedule_json: e.schedule,
            });
        }
        if raw.requests.len() > MAX_REQUESTS {
            return Err(format!("El plan tiene más de {MAX_REQUESTS} pedidos de ejecución"));
        }
        let mut requests = Vec::with_capacity(raw.requests.len());
        for (i, r) in raw.requests.into_iter().enumerate() {
            if !name_ok(&r.id) || !recipe_id(&r.recipe) || r.at.parse::<jiff::Timestamp>().is_err() {
                return Err(format!("requests[{i}] necesita id, recipe y at (fecha ISO)"));
            }
            requests.push(Request { id: r.id, recipe: r.recipe, at: r.at });
        }
        let concurrent_runs = raw.limits.concurrent_runs.unwrap_or(1);
        if !(1..=4).contains(&concurrent_runs) {
            return Err("limits.concurrentRuns va de 1 a 4".into());
        }
        let run_seconds = raw.limits.run_seconds.unwrap_or(3600);
        if !(60..=21_600).contains(&run_seconds) {
            return Err("limits.runSeconds va de 60 a 21600".into());
        }
        Ok(Plan { number: raw.number, recipes, requests, limits: Limits { concurrent_runs: concurrent_runs as usize, run_seconds }, serve_tables: raw.serve_tables })
    }

    pub fn entry(&self, recipe: &str) -> Option<&Entry> {
        self.recipes.iter().find(|e| e.recipe == recipe)
    }
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
pub struct SealedConnection {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub sealed: String,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SealedBoardServer {
    pub runner_id: String,
    pub sealed: String,
}

/// `connections.json`.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Sealed {
    pub format: u32,
    #[serde(default)]
    pub connections: Vec<SealedConnection>,
    #[serde(default)]
    pub board_server: Option<SealedBoardServer>,
}

impl Sealed {
    pub fn parse(bytes: &[u8]) -> Result<Sealed, String> {
        let s: Sealed = serde_json::from_slice(bytes).map_err(|e| format!("connections.json no se entiende (línea {}, columna {})", e.line(), e.column()))?;
        if s.format != 1 {
            return Err(format!("connections.json tiene el formato {}; esta versión lee el 1", s.format));
        }
        Ok(s)
    }
}

/// SHA-256 of the `plan.json` bytes, one 0 byte and the `connections.json` bytes.
pub fn hash(plan: &[u8], connections: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(plan);
    h.update([0u8]);
    h.update(connections);
    h.finalize().to_vec()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok()).collect()
}

/// `datos/isla/plan.json`: the last remote config the island applied.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Saved {
    pub format: u32,
    pub hash: String,
    pub plan: Value,
    pub connections: Value,
}

pub fn saved_path(data: &Path) -> PathBuf {
    crate::identity::folder(data).join(PLAN)
}

impl Saved {
    pub fn new(hash: &[u8], plan: &[u8], connections: &[u8]) -> Result<Saved, String> {
        let value = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).map_err(|e| e.to_string());
        Ok(Saved { format: 1, hash: hex(hash), plan: value(plan)?, connections: value(connections)? })
    }

    pub fn hash_bytes(&self) -> Vec<u8> {
        unhex(&self.hash).unwrap_or_default()
    }

    pub fn load(path: &Path) -> Result<Option<Saved>, String> {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
        std::fs::write(&tmp, serde_json::to_string_pretty(self).map_err(|e| e.to_string())?).map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(v: Value) -> Vec<u8> {
        serde_json::to_vec(&v).unwrap()
    }

    fn example() -> Value {
        json!({
            "format": 1,
            "number": 3,
            "recipes": [
                {
                    "recipe": "sap-pedido-a-cobro",
                    "connections": { "sap": "sap-produccion" },
                    "parameters": { "desde": "2026-01-01", "minimo": 5, "activos": true },
                    "files": { "fbl5n": "/datos/entrada/fbl5n.xlsx" },
                    "schedule": { "every": "6h" }
                },
                {
                    "recipe": "salesforce-embudo",
                    "connections": { "crm": "salesforce" },
                    "parameters": {},
                    "files": {},
                    "schedule": { "at": ["06:00", "18:00"], "timeZone": "America/Santiago" }
                },
                { "recipe": "stock-diario", "schedule": null }
            ],
            "requests": [{ "id": "4b9e7c1a-0000-4000-8000-000000000001", "recipe": "salesforce-embudo", "at": "2026-12-24T10:00:00Z" }],
            "limits": { "concurrentRuns": 1, "runSeconds": 3600 },
            "serveTables": true
        })
    }

    #[test]
    fn the_contract_example_parses() {
        let p = Plan::parse(&body(example())).unwrap();
        assert_eq!((p.number, p.recipes.len(), p.requests.len(), p.serve_tables), (3, 3, 1, true));
        assert_eq!(p.limits, Limits { concurrent_runs: 1, run_seconds: 3600 });
        let sap = p.entry("sap-pedido-a-cobro").unwrap();
        assert_eq!(sap.connections["sap"], "sap-produccion");
        assert_eq!(sap.parameters["minimo"], json!(5));
        assert_eq!(sap.files["fbl5n"], PathBuf::from("/datos/entrada/fbl5n.xlsx"));
        assert_eq!(sap.schedule_json, json!({ "every": "6h" }));
        assert!(p.entry("stock-diario").unwrap().schedule.is_none());
        let empty = Plan::parse(br#"{"format":1,"number":0,"recipes":[],"requests":[],"limits":{},"serveTables":false}"#).unwrap();
        assert_eq!(empty, Plan::default());
    }

    #[test]
    fn limits_and_structure_are_checked() {
        let with = |path: &str, value: Value| {
            let mut v = example();
            *v.pointer_mut(path).unwrap() = value;
            Plan::parse(&body(v))
        };
        assert_eq!(with("/limits", json!({})).unwrap().limits, Limits::default());
        assert_eq!(with("/limits", json!({ "concurrentRuns": 4, "runSeconds": 60 })).unwrap().limits, Limits { concurrent_runs: 4, run_seconds: 60 });
        assert!(with("/limits", json!({ "concurrentRuns": 0 })).unwrap_err().contains("concurrentRuns"));
        assert!(with("/limits", json!({ "concurrentRuns": 5 })).is_err());
        assert!(with("/limits", json!({ "runSeconds": 59 })).unwrap_err().contains("runSeconds"));
        assert!(with("/limits", json!({ "runSeconds": 21601 })).is_err());
        assert!(with("/format", json!(2)).unwrap_err().contains("formato 2"));
        assert!(with("/recipes/0/recipe", json!("Mayúsculas")).unwrap_err().contains("recipes[0]"));
        assert!(with("/recipes/0/recipe", json!("-guion")).is_err());
        assert!(with("/recipes/0/recipe", json!("a".repeat(81))).is_err());
        assert!(with("/recipes/1/recipe", json!("sap-pedido-a-cobro")).unwrap_err().contains("dos veces"));
        assert!(with("/recipes/0/parameters/desde", json!({ "anidado": 1 })).unwrap_err().contains("parameters"));
        assert!(with("/recipes/0/parameters/desde", json!(null)).is_err());
        assert!(with("/recipes/0/files/fbl5n", json!("entrada/fbl5n.xlsx")).unwrap_err().contains("ruta absoluta"));
        assert!(with("/recipes/0/connections/sap", json!("")).unwrap_err().contains("connections"));
        assert!(with("/recipes/0/schedule", json!({ "every": "1m" })).unwrap_err().contains("schedule every"));
        let secret = with("/recipes/0/schedule", json!({ "at": ["06:00"], "timeZone": "valor-secreto" })).unwrap_err();
        assert!(!secret.contains("valor-secreto"), "{secret}");
        assert!(with("/requests/0/at", json!("ayer")).unwrap_err().contains("requests[0]"));
        assert!(with("/recipes", json!((0..51).map(|i| json!({ "recipe": format!("r{i}") })).collect::<Vec<_>>())).is_err());
        assert!(with("/requests", json!((0..21).map(|i| json!({ "id": format!("q{i}"), "recipe": "r", "at": "2026-12-24T10:00:00Z" })).collect::<Vec<_>>())).is_err());
        assert!(with("/recipes/0/parameters", json!((0..51).map(|i| (format!("p{i}"), json!(i))).collect::<Map<String, Value>>())).is_err());
        assert!(with("/recipes/0/connections", json!((0..21).map(|i| (format!("r{i}"), json!("c"))).collect::<Map<String, Value>>())).is_err());
        let mut big = example();
        big["recipes"][0]["parameters"]["relleno"] = json!("x".repeat(MAX_BYTES));
        assert!(Plan::parse(&body(big)).unwrap_err().contains("256 KiB"));
        assert!(Plan::parse(b"{").unwrap_err().contains("no se entiende"));
    }

    #[test]
    fn the_hash_joins_both_bodies_with_a_zero_byte_and_the_saved_copy_keeps_it() {
        let plan = br#"{"format":1,"number":0,"recipes":[],"requests":[],"limits":{},"serveTables":false}"#;
        let connections = br#"{"format":1,"connections":[],"boardServer":null}"#;
        let mut joined = plan.to_vec();
        joined.push(0);
        joined.extend_from_slice(connections);
        assert_eq!(hash(plan, connections), Sha256::digest(&joined).to_vec());
        assert_ne!(hash(plan, connections), hash(&joined, b""));

        let sealed = Sealed::parse(br#"{"format":1,"connections":[{"name":"erp","type":"POSTGRESQL","sealed":"AAAA"}],"boardServer":{"runnerId":"r1","sealed":"BBBB"}}"#).unwrap();
        assert_eq!(sealed.connections[0].kind, "POSTGRESQL");
        assert_eq!(sealed.board_server.unwrap().runner_id, "r1");
        assert!(Sealed::parse(br#"{"format":2}"#).is_err());

        let dir = tempfile::tempdir().unwrap();
        let path = saved_path(dir.path());
        assert_eq!(Saved::load(&path).unwrap(), None);
        let saved = Saved::new(&hash(plan, connections), plan, connections).unwrap();
        saved.save(&path).unwrap();
        let back = Saved::load(&path).unwrap().unwrap();
        assert_eq!(back.hash_bytes(), hash(plan, connections));
        assert_eq!(back.hash.len(), 64);
        assert_eq!(Plan::parse(&serde_json::to_vec(&back.plan).unwrap()).unwrap(), Plan::default());
    }
}
