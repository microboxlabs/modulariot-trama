use crate::error::{Error, Result};
use crate::net::secure_url_problem;
use crate::parse::{as_object, optional_string, reject_unknown, require_string};
use crate::registry::{self, FieldDefault, FieldType};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::net::IpAddr;
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "UPPERCASE")]
pub enum DataSourceKind {
    Postgrest,
    Postgresql,
    Mysql,
    Mariadb,
    Sqlite,
    Bigquery,
    #[serde(rename = "SAP_ODATA")]
    SapOdata,
    Salesforce,
    Odoo,
    Mapbox,
    Modulariot,
    Project,
}

const KINDS: [DataSourceKind; 12] = [
    DataSourceKind::Postgrest,
    DataSourceKind::Postgresql,
    DataSourceKind::Mysql,
    DataSourceKind::Mariadb,
    DataSourceKind::Sqlite,
    DataSourceKind::Bigquery,
    DataSourceKind::SapOdata,
    DataSourceKind::Salesforce,
    DataSourceKind::Odoo,
    DataSourceKind::Mapbox,
    DataSourceKind::Modulariot,
    DataSourceKind::Project,
];

impl DataSourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DataSourceKind::Postgrest => "POSTGREST",
            DataSourceKind::Postgresql => "POSTGRESQL",
            DataSourceKind::Mysql => "MYSQL",
            DataSourceKind::Mariadb => "MARIADB",
            DataSourceKind::Sqlite => "SQLITE",
            DataSourceKind::Bigquery => "BIGQUERY",
            DataSourceKind::SapOdata => "SAP_ODATA",
            DataSourceKind::Salesforce => "SALESFORCE",
            DataSourceKind::Odoo => "ODOO",
            DataSourceKind::Mapbox => "MAPBOX",
            DataSourceKind::Modulariot => "MODULARIOT",
            DataSourceKind::Project => "PROJECT",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        KINDS.into_iter().find(|k| k.as_str() == s)
    }

    pub fn spec(self) -> &'static registry::TypeSpec {
        registry::spec(self.as_str()).expect("every kind has a registry row")
    }

    pub fn is_sql(self) -> bool {
        matches!(self, DataSourceKind::Postgresql | DataSourceKind::Mysql | DataSourceKind::Mariadb | DataSourceKind::Sqlite)
    }

    /// SAP, Salesforce and Odoo: an HTTP API read with the type's own statement language.
    pub fn is_app(self) -> bool {
        matches!(self, DataSourceKind::SapOdata | DataSourceKind::Salesforce | DataSourceKind::Odoo)
    }
}

/// Safe to serialize: no secret, only the ref of the credential.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataSource {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: DataSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_active: bool,
    /// The URL or dataset; for database types, `host:port/database` or the file path.
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
    /// The type's fields other than `target`, defaults applied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Map<String, Value>>,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DataSourceInput {
    pub name: String,
    pub kind: DataSourceKind,
    pub description: Option<String>,
    pub is_active: bool,
    pub target: String,
    pub credential_ref: Option<String>,
    pub settings: Option<Map<String, Value>>,
}

/// The libpq `sslmode` set; MySQL and MariaDB name the same modes
/// `disabled`, `preferred`, `required`, `verify-ca` and `verify-identity`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tls {
    Disable,
    Allow,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

impl Tls {
    /// The mode named `name` for `kind`. `verify`, `require` and `disable`,
    /// stored before the full sets, are read as aliases.
    pub fn parse(kind: DataSourceKind, name: &str) -> Option<Self> {
        let mysql = matches!(kind, DataSourceKind::Mysql | DataSourceKind::Mariadb);
        Some(match (name, mysql) {
            ("disable", _) | ("disabled", true) => Tls::Disable,
            ("allow", false) => Tls::Allow,
            ("prefer", false) | ("preferred", true) => Tls::Prefer,
            ("require", _) | ("required", true) => Tls::Require,
            ("verify-ca", _) => Tls::VerifyCa,
            ("verify", _) | ("verify-full", false) | ("verify-identity", true) => Tls::VerifyFull,
            _ => return None,
        })
    }

    pub fn name(self, kind: DataSourceKind) -> &'static str {
        let mysql = matches!(kind, DataSourceKind::Mysql | DataSourceKind::Mariadb);
        match (self, mysql) {
            (Tls::Disable, false) => "disable",
            (Tls::Disable, true) => "disabled",
            (Tls::Allow, false) => "allow",
            (Tls::Prefer, false) => "prefer",
            (Tls::Allow | Tls::Prefer, true) => "preferred",
            (Tls::Require, false) => "require",
            (Tls::Require, true) => "required",
            (Tls::VerifyCa, _) => "verify-ca",
            (Tls::VerifyFull, false) => "verify-full",
            (Tls::VerifyFull, true) => "verify-identity",
        }
    }
}

/// Rewrites an alias in `settings.tls` to the engine's mode name.
pub fn normalize_settings(kind: DataSourceKind, settings: &mut Map<String, Value>) {
    if let Some(Value::String(name)) = settings.get_mut("tls") {
        if let Some(mode) = Tls::parse(kind, name) {
            *name = mode.name(kind).to_string();
        }
    }
}

/// Where a network database is, read from stored settings.
#[derive(Clone, Debug, PartialEq)]
pub struct Endpoint {
    pub host: String,
    pub port: u16,
    pub database: Option<String>,
    pub tls: Tls,
    /// A PEM file of CA certificates, read when connecting.
    pub ca_cert: Option<String>,
}

impl DataSource {
    pub fn endpoint(&self) -> Option<Endpoint> {
        let s = self.settings.as_ref()?;
        Some(Endpoint {
            host: s.get("host")?.as_str()?.to_string(),
            port: s.get("port")?.as_u64().and_then(|p| u16::try_from(p).ok())?,
            database: s.get("database").and_then(Value::as_str).map(str::to_string),
            tls: s.get("tls").and_then(Value::as_str).and_then(|t| Tls::parse(self.kind, t)).unwrap_or(Tls::VerifyFull),
            ca_cert: s.get("caCert").and_then(Value::as_str).map(str::to_string),
        })
    }

    /// The pool settings, with defaults for connections saved before they existed.
    pub fn pool_settings(&self) -> PoolSettings {
        let get = |(key, default, min, max): (&str, u32, u32, u32)| {
            self.settings.as_ref().and_then(|s| s.get(key)).and_then(Value::as_u64).map_or(default, |n| n.clamp(u64::from(min), u64::from(max)) as u32)
        };
        let secs = |f| Duration::from_secs(u64::from(get(f)));
        PoolSettings { max: get(registry::POOL_MAX), acquire: secs(registry::POOL_ACQUIRE), idle: secs(registry::POOL_IDLE), lifetime: secs(registry::POOL_LIFETIME) }
    }

    /// PostgreSQL, MySQL and MariaDB connections run through a pool.
    pub fn pooled(&self) -> bool {
        matches!(self.kind, DataSourceKind::Postgresql | DataSourceKind::Mysql | DataSourceKind::Mariadb)
    }

    /// BigQuery's `maximumBytesBilled`: the connection's GB setting, 1 GB for connections saved before it existed.
    pub fn bytes_billed_cap(&self) -> u64 {
        let (key, default, min, max) = registry::BIGQUERY_BILLED_GB;
        let gb = self.settings.as_ref().and_then(|s| s.get(key)).and_then(Value::as_u64).map_or(u64::from(default), |n| n.clamp(u64::from(min), u64::from(max)));
        gb * 1_000_000_000
    }

    pub fn sqlite_path(&self) -> Option<&str> {
        self.settings.as_ref()?.get("path")?.as_str()
    }

    /// A text setting, trimmed; `None` when absent or empty.
    pub fn setting(&self, key: &str) -> Option<&str> {
        self.settings.as_ref()?.get(key)?.as_str().map(str::trim).filter(|s| !s.is_empty())
    }

    /// The SAP page size, the default for connections saved before it existed.
    pub fn page_size(&self) -> u32 {
        let (key, default, min, max) = registry::SAP_PAGE_SIZE;
        self.settings.as_ref().and_then(|s| s.get(key)).and_then(Value::as_u64).map_or(default, |n| n.clamp(u64::from(min), u64::from(max)) as u32)
    }

    /// The names of a list setting.
    pub fn list(&self, key: &str) -> Vec<String> {
        self.setting(key).map(list_items).unwrap_or_default()
    }
}

/// The items of a list setting: separated by commas, trimmed, empty ones left out.
pub fn list_items(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

const MAX_LIST_ITEMS: usize = 50;

fn list_ok(raw: &str) -> bool {
    let items = list_items(raw);
    raw.len() <= 4096
        && !items.is_empty()
        && items.len() <= MAX_LIST_ITEMS
        && items.iter().all(|i| i.len() <= 256 && i.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.;=/".contains(&b)) && !i.split('/').any(|seg| seg.is_empty() || seg == "." || seg == ".."))
}

/// `62.0`: digits, a dot, digits.
fn api_version_ok(v: &str) -> bool {
    v.split_once('.').is_some_and(|(a, b)| !a.is_empty() && a.len() <= 3 && !b.is_empty() && b.len() <= 2 && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit()))
}

/// Odoo's database name pattern; the name also goes in the X-Odoo-Database header.
fn odoo_database_ok(v: &str) -> bool {
    !v.is_empty() && v.len() <= 63 && v.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PoolSettings {
    pub max: u32,
    /// Longest wait for a free connection, connecting included.
    pub acquire: Duration,
    pub idle: Duration,
    pub lifetime: Duration,
}

/// `project.dataset`, or `dataset` alone when the credential names the project.
pub fn parse_bigquery_target(target: &str) -> Option<(Option<&str>, &str)> {
    let (project, dataset) = match target.rfind('.') {
        Some(i) => (Some(&target[..i]), &target[i + 1..]),
        None => (None, target),
    };
    let dataset_ok = !dataset.is_empty() && dataset.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let project_ok = project.is_none_or(|p| {
        let b = p.as_bytes();
        b.len() >= 2
            && b[0].is_ascii_lowercase()
            && (b[b.len() - 1].is_ascii_lowercase() || b[b.len() - 1].is_ascii_digit())
            && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b':' | b'-'))
    });
    (dataset_ok && project_ok).then_some((project, dataset))
}

fn host_ok(host: &str) -> bool {
    if host.len() > 253 || host.is_empty() {
        return false;
    }
    if host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().is_ok() {
        return true;
    }
    host.split('.').all(|label| {
        !label.is_empty() && label.len() <= 63 && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') && !label.starts_with('-')
    })
}

fn display_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Checks the type's fields other than `target` and applies defaults.
fn parse_fields(kind: DataSourceKind, raw: Option<&Value>) -> Result<Map<String, Value>> {
    let spec = kind.spec();
    let mut given = match raw {
        Some(Value::Object(m)) => m.clone(),
        None | Some(Value::Null) => Map::new(),
        Some(_) => return Err(Error::invalid("\"settings\" must be an object")),
    };
    normalize_settings(kind, &mut given);
    let fields = spec.fields.iter().filter(|f| f.key != "target");
    let keys: Vec<&str> = fields.clone().map(|f| f.key).collect();
    if let Some(k) = given.keys().find(|k| !keys.contains(&k.as_str())) {
        return Err(Error::invalid(format!("Unknown setting \"{k}\" for {}", spec.label)));
    }
    let mut out = Map::new();
    for field in fields {
        let value = match (given.get(field.key), field.default) {
            (None | Some(Value::Null), Some(FieldDefault::Port(p))) => Value::from(p),
            (None | Some(Value::Null), Some(FieldDefault::Text(t))) => Value::from(t),
            (None | Some(Value::Null), Some(FieldDefault::Integer(n))) => Value::from(n),
            (None | Some(Value::Null), None) if field.required => return Err(Error::invalid(format!("\"{}\" is required", field.key))),
            (None | Some(Value::Null), None) => continue,
            (Some(v), _) => v.clone(),
        };
        let ok = match field.kind {
            FieldType::Port => value.as_u64().is_some_and(|p| (1..=65_535).contains(&p)),
            FieldType::Host => value.as_str().is_some_and(host_ok),
            FieldType::Choice => value.as_str().is_some_and(|s| field.choices.contains(&s)),
            FieldType::Path => value.as_str().is_some_and(|s| std::path::Path::new(s).is_absolute() && !s.contains('\0') && s.len() <= 4096),
            FieldType::Integer => value.as_u64().is_some_and(|n| n >= u64::from(field.min.unwrap_or(0)) && n <= u64::from(field.max.unwrap_or(u32::MAX))),
            FieldType::List => value.as_str().is_some_and(list_ok),
            _ => value.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= 128 && !s.contains('\0')),
        };
        if !ok {
            let what = match field.kind {
                FieldType::Port => "a port from 1 to 65535".to_string(),
                FieldType::Host => "a host name or IP address, without scheme, user or path".to_string(),
                FieldType::Choice => format!("one of {}", field.choices.join(", ")),
                FieldType::Path => "an absolute file path".to_string(),
                FieldType::Integer => format!("a whole number from {} to {}", field.min.unwrap_or(0), field.max.unwrap_or(u32::MAX)),
                FieldType::List => format!("1 to {MAX_LIST_ITEMS} names separated by commas, each of letters, digits and _ - . ; = /"),
                _ => "a non-empty string of at most 128 characters".to_string(),
            };
            return Err(Error::invalid(format!("\"{}\" for {} must be {what}", field.key, spec.label)));
        }
        out.insert(field.key.into(), value);
    }
    Ok(out)
}

/// Checks the type's fields, applies defaults and derives `target`.
fn parse_settings(kind: DataSourceKind, raw: Option<&Value>) -> Result<(String, Map<String, Value>)> {
    let out = parse_fields(kind, raw)?;
    let target = match kind {
        DataSourceKind::Sqlite => out["path"].as_str().unwrap_or_default().to_string(),
        _ => {
            let host = out["host"].as_str().unwrap_or_default();
            let base = format!("{}:{}", display_host(host), out["port"]);
            match out.get("database").and_then(Value::as_str) {
                Some(db) => format!("{base}/{db}"),
                None => base,
            }
        }
    };
    Ok((target, out))
}

/// The server's `parseDataSourceInput`, plus `settings` for database types.
pub fn parse_input(body: &Value) -> Result<DataSourceInput> {
    let raw = as_object(body)?;
    reject_unknown(raw, &["name", "type", "description", "isActive", "target", "credentialRef", "settings"])?;
    let names = KINDS.iter().map(|k| k.as_str()).collect::<Vec<_>>().join(", ");
    let kind = raw
        .get("type")
        .and_then(Value::as_str)
        .and_then(DataSourceKind::parse)
        .ok_or_else(|| Error::invalid(format!("\"type\" must be one of {names}")))?;
    if kind.spec().builtin {
        return Err(Error::invalid(format!("The {} connection is part of Trama and is not created", kind.spec().label)));
    }
    if !kind.spec().available {
        return Err(Error::invalid(format!("{} connections cannot be created yet", kind.spec().label)));
    }
    let is_active = raw.get("isActive").and_then(Value::as_bool).ok_or_else(|| Error::invalid("\"isActive\" must be a boolean"))?;
    let (target, settings) = match kind {
        DataSourceKind::Postgrest => {
            if raw.get("settings").is_some_and(|s| !s.is_null()) {
                return Err(Error::invalid("PostgREST takes \"target\", not \"settings\""));
            }
            let target = require_string(raw, "target")?;
            if let Some(problem) = secure_url_problem(&target, "A PostgREST datasource target") {
                return Err(Error::invalid(problem));
            }
            (target, None)
        }
        DataSourceKind::Bigquery => {
            let target = require_string(raw, "target")?;
            if parse_bigquery_target(&target).is_none() {
                return Err(Error::invalid(
                    "A BigQuery datasource target is a dataset: project.dataset, or dataset alone when the credential names the project",
                ));
            }
            (target, Some(parse_fields(kind, raw.get("settings"))?))
        }
        kind if kind.is_app() => {
            let target = require_string(raw, "target")?.trim().to_string();
            let what = format!("A {} connection URL", kind.spec().label);
            if let Some(problem) = secure_url_problem(&target, &what) {
                return Err(Error::invalid(problem));
            }
            if url::Url::parse(&target).is_ok_and(|u| u.query().is_some()) {
                return Err(Error::invalid(format!("{what} has a query string; write the base URL without one")));
            }
            let settings = parse_fields(kind, raw.get("settings"))?;
            if kind == DataSourceKind::Salesforce && !settings.get("apiVersion").and_then(Value::as_str).is_some_and(api_version_ok) {
                return Err(Error::invalid("\"apiVersion\" for Salesforce is a version such as 62.0"));
            }
            if kind == DataSourceKind::Odoo && !settings.get("database").and_then(Value::as_str).is_some_and(odoo_database_ok) {
                return Err(Error::invalid("\"database\" for Odoo is the database name: letters, digits, _, . or -"));
            }
            (target, Some(settings))
        }
        DataSourceKind::Mapbox => {
            if raw.get("settings").is_some_and(|s| !s.is_null()) || raw.get("target").is_some_and(|t| !t.is_null()) {
                return Err(Error::invalid("A Mapbox connection takes neither \"target\" nor \"settings\""));
            }
            (crate::mapbox::TEST_URL.to_string(), None)
        }
        _ => {
            let (target, settings) = parse_settings(kind, raw.get("settings"))?;
            (target, Some(settings))
        }
    };
    let description = optional_string(raw, "description")?;
    let credential_ref = optional_string(raw, "credentialRef")?;
    if kind == DataSourceKind::Sqlite && credential_ref.is_some() {
        return Err(Error::invalid("A SQLite file takes no credential"));
    }
    Ok(DataSourceInput { name: require_string(raw, "name")?, kind, description, is_active, target, credential_ref, settings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(target: &str, kind: &str) -> Value {
        json!({ "name": "Flota", "type": kind, "isActive": true, "target": target })
    }

    fn db(kind: &str, settings: Value) -> Result<DataSourceInput> {
        parse_input(&json!({ "name": "Ventas", "type": kind, "isActive": true, "settings": settings }))
    }

    #[test]
    fn checks_targets_on_write() {
        assert!(parse_input(&body("https://data.example.com/rest/v1", "POSTGREST")).is_ok());
        assert!(parse_input(&body("http://127.0.0.1:3000", "POSTGREST")).is_ok());
        assert!(parse_input(&body("http://data.example.com", "POSTGREST")).unwrap_err().message.contains("https"));
        assert!(parse_input(&body("https://u:p@data.example.com", "POSTGREST")).is_err());
        assert!(parse_input(&body("my-project.sales", "BIGQUERY")).is_ok());
        assert!(parse_input(&body("sales", "BIGQUERY")).is_ok());
        assert!(parse_input(&body("https://x", "BIGQUERY")).is_err());
        let bq = |settings: Value| parse_input(&json!({ "name": "Ventas", "type": "BIGQUERY", "isActive": true, "target": "acme-project.sales", "settings": settings }));
        assert_eq!(parse_input(&body("acme-project.sales", "BIGQUERY")).unwrap().settings.unwrap()["maxBytesBilledGb"], 1);
        assert_eq!(bq(json!({ "maxBytesBilledGb": 25 })).unwrap().settings.unwrap()["maxBytesBilledGb"], 25);
        for bad in [json!(0), json!(101), json!(1.5), json!("2")] {
            assert!(bq(json!({ "maxBytesBilledGb": bad })).unwrap_err().message.contains("whole number from 1 to 100"), "{bad}");
        }
        assert!(bq(json!({ "host": "h" })).unwrap_err().message.contains("Unknown setting"));
        let mapbox = parse_input(&json!({ "name": "Mapas", "type": "MAPBOX", "isActive": true })).unwrap();
        assert_eq!(mapbox.target, crate::mapbox::TEST_URL);
        assert!(parse_input(&body("https://api.mapbox.com", "MAPBOX")).is_err());
    }

    #[test]
    fn refuses_unknown_fields_and_wrong_types() {
        let mut b = body("https://data.example.com", "POSTGREST");
        b["token"] = "x".into();
        assert_eq!(parse_input(&b).unwrap_err().message, "Unknown field \"token\"");
        let mut b = body("https://data.example.com", "POSTGREST");
        b["isActive"] = "yes".into();
        assert!(parse_input(&b).is_err());
        assert!(parse_input(&body("https://data.example.com", "ORACLE")).is_err());
        let mut b = body("https://data.example.com", "POSTGREST");
        b["description"] = Value::Null;
        assert_eq!(parse_input(&b).unwrap().description, None);
    }

    #[test]
    fn tls_modes_are_the_engine_names_and_old_values_are_aliases() {
        let tls = |kind: &str, mode: &str| db(kind, json!({ "host": "db.example.com", "database": "v", "tls": mode })).map(|d| d.settings.unwrap()["tls"].clone());
        for mode in ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"] {
            assert_eq!(tls("POSTGRESQL", mode).unwrap(), mode);
        }
        for mode in ["disabled", "preferred", "required", "verify-ca", "verify-identity"] {
            assert_eq!(tls("MYSQL", mode).unwrap(), mode);
            assert_eq!(tls("MARIADB", mode).unwrap(), mode);
        }
        for (old, pg, my) in [("verify", "verify-full", "verify-identity"), ("require", "require", "required"), ("disable", "disable", "disabled")] {
            assert_eq!((tls("POSTGRESQL", old).unwrap(), tls("MYSQL", old).unwrap()), (pg.into(), my.into()));
        }
        let wrong = tls("MYSQL", "verify-full").unwrap_err().message;
        assert!(wrong.contains("disabled, preferred, required, verify-ca, verify-identity"), "{wrong}");
        assert!(tls("POSTGRESQL", "preferred").is_err());

        let stored = |kind: DataSourceKind, mode: &str| DataSource {
            id: "d".into(),
            name: "n".into(),
            kind,
            description: None,
            is_active: true,
            target: String::new(),
            credential_ref: None,
            settings: json!({ "host": "h", "port": 5432, "tls": mode }).as_object().cloned(),
            updated_at: String::new(),
        };
        assert_eq!(stored(DataSourceKind::Postgresql, "verify").endpoint().unwrap().tls, Tls::VerifyFull);
        assert_eq!(stored(DataSourceKind::Mysql, "require").endpoint().unwrap().tls, Tls::Require);
        assert_eq!(stored(DataSourceKind::Mariadb, "disable").endpoint().unwrap().tls, Tls::Disable);
        assert_eq!(stored(DataSourceKind::Postgresql, "prefer").endpoint().unwrap().tls, Tls::Prefer);
        let old = stored(DataSourceKind::Postgresql, "verify").pool_settings();
        assert_eq!((old.max, old.acquire, old.idle, old.lifetime), (2, Duration::from_secs(10), Duration::from_secs(60), Duration::from_secs(1800)), "saved before pools");
    }

    #[test]
    fn database_settings_get_defaults_and_a_target() {
        let pg = db("POSTGRESQL", json!({ "host": "db.example.com", "database": "ventas" })).unwrap();
        assert_eq!(pg.target, "db.example.com:5432/ventas");
        assert_eq!(
            pg.settings.unwrap(),
            json!({ "host": "db.example.com", "port": 5432, "database": "ventas", "tls": "verify-full",
                    "poolMaxConnections": 2, "poolAcquireSeconds": 10, "poolIdleSeconds": 60, "poolLifetimeSeconds": 1800 })
            .as_object()
            .unwrap()
            .clone()
        );
        assert_eq!(db("MYSQL", json!({ "host": "h", "poolMaxConnections": 16 })).unwrap().settings.unwrap()["poolMaxConnections"], 16);
        for (key, bad) in [("poolMaxConnections", json!(0)), ("poolMaxConnections", json!(17)), ("poolIdleSeconds", json!(5)), ("poolAcquireSeconds", json!("10")), ("poolLifetimeSeconds", json!(1.5))] {
            let e = db("POSTGRESQL", json!({ "host": "h", "database": "v", key: bad })).unwrap_err();
            assert!(e.message.contains("whole number"), "{key}: {}", e.message);
        }
        assert_eq!(db("MYSQL", json!({ "host": "h" })).unwrap().settings.unwrap()["tls"], "verify-identity");
        let my = db("MYSQL", json!({ "host": "::1", "tls": "disabled" })).unwrap();
        assert_eq!(my.target, "[::1]:3306");
        assert!(db("POSTGRESQL", json!({ "host": "db.example.com" })).unwrap_err().message.contains("database"));
        assert!(db("POSTGRESQL", json!({ "host": "db.example.com", "database": "v", "tls": "disable" })).is_ok());
        for host in ["postgres://db.example.com", "u@db.example.com", "db.example.com/x", "a b", ""] {
            assert!(db("MARIADB", json!({ "host": host })).is_err(), "{host}");
        }
        assert!(db("MYSQL", json!({ "host": "h", "port": 70000 })).is_err());
        assert!(db("MYSQL", json!({ "host": "h", "password": "x" })).unwrap_err().message.contains("Unknown setting"));
        assert_eq!(db("SQLITE", json!({ "path": "/tmp/a.db" })).unwrap().target, "/tmp/a.db");
        assert!(db("SQLITE", json!({ "path": "a.db" })).is_err());
        let ca = db("POSTGRESQL", json!({ "host": "h", "database": "v", "tls": "verify-ca", "caCert": "/etc/ssl/ca.pem" })).unwrap();
        assert_eq!(ca.settings.unwrap()["caCert"], "/etc/ssl/ca.pem");
        assert!(db("POSTGRESQL", json!({ "host": "h", "database": "v", "caCert": "ca.pem" })).is_err());
        let mut b = json!({ "name": "x", "type": "SQLITE", "isActive": true, "settings": { "path": "/tmp/a.db" }, "credentialRef": "r" });
        assert!(parse_input(&b).is_err());
        b["type"] = "POSTGREST".into();
        assert!(parse_input(&b).is_err());
    }
}
