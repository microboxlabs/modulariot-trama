//! Connection types: their fields, the credential kinds they accept, how they
//! are tested and which operation kind they run. New types are new rows.

use crate::credentials::CredentialKind;
use serde::Serialize;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FieldType {
    Url,
    Dataset,
    Host,
    Port,
    Text,
    Path,
    Choice,
    Integer,
    /// Names separated by commas.
    List,
}

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(untagged)]
pub enum FieldDefault {
    Port(u16),
    Text(&'static str),
    Integer(u32),
}

#[derive(Serialize, Clone, Copy, Debug)]
pub struct Field {
    pub key: &'static str,
    #[serde(rename = "type")]
    pub kind: FieldType,
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<FieldDefault>,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub choices: &'static [&'static str],
    /// Bounds of an `Integer` field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<u32>,
    /// Fields of one section are shown together, apart from the main ones.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<&'static str>,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TestKind {
    HttpGet,
    SqlConnect,
    SqliteOpen,
    Bigquery,
    SapOdata,
    Salesforce,
    Odoo,
    None,
}

#[derive(Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TypeSpec {
    pub id: &'static str,
    pub label: &'static str,
    /// False for types shown as coming later; they cannot be created.
    pub available: bool,
    /// Part of the app, never created or stored: the ModularIoT session connection and the project's tables.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub builtin: bool,
    pub fields: &'static [Field],
    pub credentials: &'static [CredentialKind],
    /// False when the type can run without a credential (`NONE` or a file).
    pub credential_required: bool,
    pub test: TestKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<&'static str>,
    /// Shortest refresh interval of a board query on this type, above the board-wide minimum.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_refresh_seconds: Option<u32>,
    /// Rows are read only by the fixed queries of a data preparation (`export_query`): board queries,
    /// `query_run` and stored operations are refused with engine code `sap_preparation_only`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub preparation_only: bool,
}

const PG_TLS: &[&str] = &["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];
const MYSQL_TLS: &[&str] = &["disabled", "preferred", "required", "verify-ca", "verify-identity"];

const fn f(key: &'static str, kind: FieldType, required: bool) -> Field {
    Field { key, kind, required, default: None, choices: &[], min: None, max: None, section: None }
}

/// Pool settings of the PostgreSQL, MySQL and MariaDB types: (key, default, min, max).
pub const POOL_MAX: (&str, u32, u32, u32) = ("poolMaxConnections", 2, 1, 16);
pub const POOL_ACQUIRE: (&str, u32, u32, u32) = ("poolAcquireSeconds", 10, 1, 120);
pub const POOL_IDLE: (&str, u32, u32, u32) = ("poolIdleSeconds", 60, 10, 3600);
pub const POOL_LIFETIME: (&str, u32, u32, u32) = ("poolLifetimeSeconds", 1800, 60, 86_400);

/// The BigQuery bytes-billed cap in GB: (key, default, min, max).
pub const BIGQUERY_BILLED_GB: (&str, u32, u32, u32) = ("maxBytesBilledGb", 1, 1, 100);
/// Board queries on BigQuery run at most this often.
pub const BIGQUERY_MIN_REFRESH_S: u32 = 300;

/// SAP OData rows per page when the statement has no `$top`: (key, default, min, max).
pub const SAP_PAGE_SIZE: (&str, u32, u32, u32) = ("pageSize", 1000, 1, 5000);
/// The Salesforce REST API version a connection calls by default.
pub const SALESFORCE_API_VERSION: &str = "62.0";
/// Board queries on Salesforce and Odoo run at most this often.
pub const APP_MIN_REFRESH_S: u32 = 60;
pub const ODOO_APIS: &[&str] = &["json2", "jsonrpc"];

const fn integer(field: (&'static str, u32, u32, u32), section: &'static str) -> Field {
    let (key, default, min, max) = field;
    Field { key, kind: FieldType::Integer, required: false, default: Some(FieldDefault::Integer(default)), choices: &[], min: Some(min), max: Some(max), section: Some(section) }
}

const fn pool(field: (&'static str, u32, u32, u32)) -> Field {
    integer(field, "pool")
}

const fn sql_fields(port: u16, database_required: bool, tls: &'static [&'static str]) -> [Field; 9] {
    [
        f("host", FieldType::Host, true),
        Field { default: Some(FieldDefault::Port(port)), ..f("port", FieldType::Port, false) },
        f("database", FieldType::Text, database_required),
        Field { default: Some(FieldDefault::Text(tls[tls.len() - 1])), choices: tls, ..f("tls", FieldType::Choice, false) },
        f("caCert", FieldType::Path, false),
        pool(POOL_MAX),
        pool(POOL_ACQUIRE),
        pool(POOL_IDLE),
        pool(POOL_LIFETIME),
    ]
}

const SAP_FIELDS: [Field; 4] = [
    f("target", FieldType::Url, true),
    f("sapClient", FieldType::Text, false),
    f("services", FieldType::List, false),
    integer(SAP_PAGE_SIZE, "paging"),
];
const SALESFORCE_FIELDS: [Field; 2] = [
    f("target", FieldType::Url, true),
    Field { default: Some(FieldDefault::Text(SALESFORCE_API_VERSION)), ..f("apiVersion", FieldType::Text, false) },
];
const ODOO_FIELDS: [Field; 3] = [
    f("target", FieldType::Url, true),
    f("database", FieldType::Text, true),
    Field { default: Some(FieldDefault::Text("json2")), choices: ODOO_APIS, ..f("api", FieldType::Choice, false) },
];

const PG_FIELDS: [Field; 9] = sql_fields(5432, true, PG_TLS);
const MYSQL_FIELDS: [Field; 9] = sql_fields(3306, false, MYSQL_TLS);
const LOGIN: &[CredentialKind] = &[CredentialKind::UsernamePassword];
const HTTP: &[CredentialKind] = &[
    CredentialKind::None,
    CredentialKind::Bearer,
    CredentialKind::ApiKeyHeader,
    CredentialKind::ApiKeyQuery,
    CredentialKind::Basic,
    CredentialKind::CustomHeader,
    CredentialKind::OAuth2ClientCredentials,
];

pub const TYPES: &[TypeSpec] = &[
    TypeSpec {
        id: "POSTGREST",
        label: "PostgREST",
        available: true,
        builtin: false,
        fields: &[f("target", FieldType::Url, true)],
        credentials: HTTP,
        credential_required: false,
        test: TestKind::HttpGet,
        operation: Some("HTTP_GET"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "POSTGRESQL",
        label: "PostgreSQL",
        available: true,
        builtin: false,
        fields: &PG_FIELDS,
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::SqlConnect,
        operation: Some("SQL"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "MYSQL",
        label: "MySQL",
        available: true,
        builtin: false,
        fields: &MYSQL_FIELDS,
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::SqlConnect,
        operation: Some("SQL"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "MARIADB",
        label: "MariaDB",
        available: true,
        builtin: false,
        fields: &MYSQL_FIELDS,
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::SqlConnect,
        operation: Some("SQL"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "SQLITE",
        label: "SQLite",
        available: true,
        builtin: false,
        fields: &[f("path", FieldType::Path, true)],
        credentials: &[],
        credential_required: false,
        test: TestKind::SqliteOpen,
        operation: Some("SQL"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "BIGQUERY",
        label: "BigQuery",
        available: true,
        builtin: false,
        fields: &[f("target", FieldType::Dataset, true), integer(BIGQUERY_BILLED_GB, "cost")],
        credentials: &[CredentialKind::ServiceAccount, CredentialKind::Bearer],
        credential_required: true,
        test: TestKind::Bigquery,
        operation: Some("SQL"),
        min_refresh_seconds: Some(BIGQUERY_MIN_REFRESH_S),
        preparation_only: false,
    },
    TypeSpec {
        id: "SAP_ODATA",
        label: "SAP OData",
        available: true,
        builtin: false,
        fields: &SAP_FIELDS,
        credentials: &[CredentialKind::Basic, CredentialKind::OAuth2ClientCredentials, CredentialKind::Bearer],
        credential_required: true,
        test: TestKind::SapOdata,
        operation: Some("ODATA"),
        min_refresh_seconds: None,
        preparation_only: true,
    },
    TypeSpec {
        id: "SALESFORCE",
        label: "Salesforce",
        available: false,
        builtin: false,
        fields: &SALESFORCE_FIELDS,
        credentials: &[CredentialKind::OAuth2ClientCredentials, CredentialKind::Bearer],
        credential_required: true,
        test: TestKind::Salesforce,
        operation: Some("SOQL"),
        min_refresh_seconds: Some(APP_MIN_REFRESH_S),
        preparation_only: false,
    },
    TypeSpec {
        id: "ODOO",
        label: "Odoo",
        available: false,
        builtin: false,
        fields: &ODOO_FIELDS,
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::Odoo,
        operation: Some("ODOO"),
        min_refresh_seconds: Some(APP_MIN_REFRESH_S),
        preparation_only: false,
    },
    TypeSpec {
        id: "MAPBOX",
        label: "Mapbox",
        available: true,
        builtin: false,
        fields: &[],
        credentials: &[CredentialKind::ApiKeyQuery],
        credential_required: true,
        test: TestKind::HttpGet,
        operation: None,
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "MODULARIOT",
        label: "ModularIoT",
        available: true,
        builtin: true,
        fields: &[],
        credentials: &[],
        credential_required: false,
        test: TestKind::None,
        operation: Some("HTTP_GET"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "PROJECT",
        label: "Datos del proyecto",
        available: true,
        builtin: true,
        fields: &[],
        credentials: &[],
        credential_required: false,
        test: TestKind::None,
        operation: Some("SQL"),
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "SQLSERVER",
        label: "Microsoft SQL Server",
        available: false,
        builtin: false,
        fields: &[],
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::None,
        operation: None,
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "MONGODB",
        label: "MongoDB",
        available: false,
        builtin: false,
        fields: &[],
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::None,
        operation: None,
        min_refresh_seconds: None,
        preparation_only: false,
    },
    TypeSpec {
        id: "REDIS",
        label: "Redis",
        available: false,
        builtin: false,
        fields: &[],
        credentials: LOGIN,
        credential_required: true,
        test: TestKind::None,
        operation: None,
        min_refresh_seconds: None,
        preparation_only: false,
    },
];

/// The longest `min_refresh_seconds` of any type: the floor to use when a connection's type is unknown.
pub fn longest_min_refresh_seconds() -> u64 {
    TYPES.iter().filter_map(|t| t.min_refresh_seconds).max().map_or(0, u64::from)
}

pub fn spec(id: &str) -> Option<&'static TypeSpec> {
    TYPES.iter().find(|t| t.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The UI mirror in src/connections/registry.ts is checked against the same file.
    #[test]
    fn matches_the_ui_snapshot() {
        let snapshot: serde_json::Value = serde_json::from_str(include_str!("../../../../src/connections/registry.snapshot.json")).unwrap();
        let ours = serde_json::json!({ "types": TYPES, "credentials": crate::credentials::KINDS });
        assert_eq!(ours, snapshot, "update src/connections/registry.snapshot.json:\n{}", serde_json::to_string_pretty(&ours).unwrap());
    }
}
