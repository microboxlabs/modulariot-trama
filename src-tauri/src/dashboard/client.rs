//! HTTP client for one dashboard server (`@microboxlabs/miot-dashboard-server`).
//! The local sidecar is one instance; a remote server is another, with its own
//! base URL, tenant, scope and bearer source.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tauri_plugin_http::reqwest::{self, Method, Url};

pub trait Bearer: Send + Sync {
    fn token(&self) -> Result<String, String>;
}

#[derive(Debug, Clone, PartialEq)]
pub struct Error {
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<Error> for String {
    fn from(e: Error) -> String {
        e.message
    }
}

fn local(message: impl Into<String>) -> Error {
    Error { status: None, message: message.into() }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataSource {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_active: bool,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
    pub updated_at: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataSourceInput {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_active: bool,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialSummary {
    #[serde(rename = "ref")]
    pub reference: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    pub updated_at: String,
}

#[derive(Clone)]
pub struct DashboardClient {
    http: reqwest::Client,
    base: Url,
    tenant: String,
    scope: String,
    bearer: Arc<dyn Bearer>,
}

impl DashboardClient {
    pub fn new(base: Url, tenant: &str, scope: &str, bearer: Arc<dyn Bearer>) -> Result<Self, Error> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| local(e.to_string()))?;
        Ok(Self { http, base, tenant: tenant.into(), scope: scope.into(), bearer })
    }

    fn url(&self, tail: &[&str]) -> Result<Url, Error> {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|_| local("Dirección de servidor no válida"))?
            .pop_if_empty()
            .extend(["tenants", &self.tenant, "scopes", &self.scope])
            .extend(tail);
        Ok(url)
    }

    /// The `data` member of the answer; `None` for 204.
    async fn call(&self, method: Method, tail: &[&str], body: Option<&Value>) -> Result<Option<Value>, Error> {
        let mut req = self.http.request(method, self.url(tail)?).bearer_auth(self.bearer.token().map_err(local)?);
        if let Some(body) = body {
            req = req
                .header("content-type", "application/json")
                .body(serde_json::to_vec(body).map_err(|e| local(e.to_string()))?);
        }
        let res = req.send().await.map_err(|_| local("El servidor de conexiones no respondió"))?;
        let status = res.status();
        let bytes = res.bytes().await.map_err(|_| local("El servidor de conexiones cortó la respuesta"))?;
        if status == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }
        let json: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if !status.is_success() {
            let message = json
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("El servidor de conexiones respondió {status}"));
            return Err(Error { status: Some(status.as_u16()), message });
        }
        Ok(json.get("data").cloned())
    }

    async fn data<T: for<'de> Deserialize<'de>>(&self, method: Method, tail: &[&str], body: Option<&Value>) -> Result<T, Error> {
        let data = self.call(method, tail, body).await?.ok_or_else(|| local("Respuesta vacía"))?;
        serde_json::from_value(data).map_err(|e| local(format!("Respuesta inesperada: {e}")))
    }

    pub async fn datasources(&self) -> Result<Vec<DataSource>, Error> {
        self.data(Method::GET, &["datasources"], None).await
    }

    pub async fn datasource(&self, id: &str) -> Result<Option<DataSource>, Error> {
        match self.data(Method::GET, &["datasources", id], None).await {
            Err(Error { status: Some(404), .. }) => Ok(None),
            other => other.map(Some),
        }
    }

    pub async fn create_datasource(&self, input: &DataSourceInput) -> Result<DataSource, Error> {
        let body = serde_json::to_value(input).map_err(|e| local(e.to_string()))?;
        self.data(Method::POST, &["datasources"], Some(&body)).await
    }

    pub async fn put_datasource(&self, id: &str, input: &DataSourceInput) -> Result<DataSource, Error> {
        let body = serde_json::to_value(input).map_err(|e| local(e.to_string()))?;
        self.data(Method::PUT, &["datasources", id], Some(&body)).await
    }

    pub async fn delete_datasource(&self, id: &str) -> Result<(), Error> {
        self.call(Method::DELETE, &["datasources", id], None).await.map(|_| ())
    }

    /// `{testable, success, status?, testedAt, message}` as the server reports it.
    pub async fn test_datasource(&self, id: &str) -> Result<Value, Error> {
        self.data(Method::POST, &["datasources", id, "test"], None).await
    }

    pub async fn credentials(&self) -> Result<Vec<CredentialSummary>, Error> {
        self.data(Method::GET, &["credentials"], None).await
    }

    /// `input` is a credential as the server accepts it, secret included. Only the summary comes back.
    pub async fn put_credential(&self, reference: &str, input: &Value) -> Result<CredentialSummary, Error> {
        self.data(Method::PUT, &["credentials", reference], Some(input)).await
    }

    pub async fn delete_credential(&self, reference: &str) -> Result<(), Error> {
        self.call(Method::DELETE, &["credentials", reference], None).await.map(|_| ())
    }
}
