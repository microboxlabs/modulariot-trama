//! `receta.json` and `pruebas/esperado.json`, as Contract 4 defines them.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use trama_prep::recipe::{Check, Example, ExpectedColumn, Technique};

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub format: u32,
    pub id: String,
    pub version: String,
    pub title: String,
    pub summary: String,
    pub questions: Vec<String>,
    pub systems: Vec<System>,
    #[serde(default)]
    pub parameters: Vec<Parameter>,
    pub sources: Vec<Source>,
    #[serde(default)]
    pub steps: Vec<Step>,
    pub tables: Vec<Table>,
    #[serde(default)]
    pub boards: Vec<String>,
    #[serde(default)]
    pub controls: Vec<Control>,
}

/// A system the recipe reads, bound to one connection (or a dropped file) at install.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct System {
    pub role: String,
    /// A connection type id, or `FILE`.
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    pub requires: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ParameterType {
    Text,
    Number,
    Date,
    Boolean,
}

impl ParameterType {
    pub fn as_str(self) -> &'static str {
        match self {
            ParameterType::Text => "text",
            ParameterType::Number => "number",
            ParameterType::Date => "date",
            ParameterType::Boolean => "boolean",
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Parameter {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ParameterType,
    pub title: String,
    pub default: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub name: String,
    pub title: String,
    /// The role of a system.
    pub system: String,
    /// Query text in the query kind of the system's connection type; none for `FILE`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
    pub expects: Vec<ExpectedColumn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<Example>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub name: String,
    pub title: String,
    pub technique: Technique,
    pub says: String,
    pub inputs: Vec<String>,
    /// Path of the step's SELECT in the package: `pasos/<file>.sql`.
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Check>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Table {
    pub name: String,
    pub title: String,
    pub input: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub columns: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Check>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Aviso,
    Critico,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Aviso => "aviso",
            Severity::Critico => "critico",
        }
    }
}

/// A rule checked on the published tables: each row of `sql` is an open finding.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control {
    pub id: String,
    pub title: String,
    pub says: String,
    pub severity: Severity,
    pub sql: String,
    /// Columns of `sql` that identify a finding across runs.
    pub key: Vec<String>,
    /// Text of the finding; `{column}` takes that column of the row.
    pub message: String,
    /// `{column: header}`: the columns of `sql` the controls board shows, in this order.
    /// Empty: every column under its own name.
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub labels: Map<String, Value>,
}

/// `pruebas/esperado.json`: what one run on the simulator data must give.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Expected {
    #[serde(default)]
    pub tables: BTreeMap<String, ExpectedTable>,
    #[serde(default)]
    pub values: Vec<ExpectedValue>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedTable {
    pub rows: u64,
}

/// One SELECT on the published tables; the first column of its first row is compared.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedValue {
    pub title: String,
    pub sql: String,
    pub expected: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tolerance: Option<f64>,
}
