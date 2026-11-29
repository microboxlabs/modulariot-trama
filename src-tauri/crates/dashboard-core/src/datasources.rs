use crate::error::{Error, Result};
use crate::net::secure_url_problem;
use crate::parse::{as_object, optional_string, reject_unknown, require_string};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum DataSourceKind {
    Postgrest,
    Bigquery,
}

impl DataSourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DataSourceKind::Postgrest => "POSTGREST",
            DataSourceKind::Bigquery => "BIGQUERY",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "POSTGREST" => Some(DataSourceKind::Postgrest),
            "BIGQUERY" => Some(DataSourceKind::Bigquery),
            _ => None,
        }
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
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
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

/// The server's `parseDataSourceInput`.
pub fn parse_input(body: &Value) -> Result<DataSourceInput> {
    let raw = as_object(body)?;
    reject_unknown(raw, &["name", "type", "description", "isActive", "target", "credentialRef"])?;
    let kind = raw
        .get("type")
        .and_then(Value::as_str)
        .and_then(DataSourceKind::parse)
        .ok_or_else(|| Error::invalid("\"type\" must be one of POSTGREST, BIGQUERY"))?;
    let is_active = raw.get("isActive").and_then(Value::as_bool).ok_or_else(|| Error::invalid("\"isActive\" must be a boolean"))?;
    let target = require_string(raw, "target")?;
    match kind {
        DataSourceKind::Postgrest => {
            if let Some(problem) = secure_url_problem(&target, "A PostgREST datasource target") {
                return Err(Error::invalid(problem));
            }
        }
        DataSourceKind::Bigquery => {
            if parse_bigquery_target(&target).is_none() {
                return Err(Error::invalid(
                    "A BigQuery datasource target is a dataset: project.dataset, or dataset alone when the credential names the project",
                ));
            }
        }
    }
    let description = optional_string(raw, "description")?;
    let credential_ref = optional_string(raw, "credentialRef")?;
    Ok(DataSourceInput { name: require_string(raw, "name")?, kind, description, is_active, target, credential_ref })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(target: &str, kind: &str) -> Value {
        json!({ "name": "Flota", "type": kind, "isActive": true, "target": target })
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
    }

    #[test]
    fn refuses_unknown_fields_and_wrong_types() {
        let mut b = body("https://data.example.com", "POSTGREST");
        b["token"] = "x".into();
        assert_eq!(parse_input(&b).unwrap_err().message, "Unknown field \"token\"");
        let mut b = body("https://data.example.com", "POSTGREST");
        b["isActive"] = "yes".into();
        assert!(parse_input(&b).is_err());
        assert!(parse_input(&body("https://data.example.com", "MYSQL")).is_err());
        let mut b = body("https://data.example.com", "POSTGREST");
        b["description"] = Value::Null;
        assert_eq!(parse_input(&b).unwrap().description, None);
    }
}
