//! One GET against a datasource with its credential, classified. The body is
//! never read, and messages are fixed strings.

use crate::credentials::Resolved;
use crate::datasources::{DataSource, DataSourceKind};
use reqwest::header::{HeaderName, HeaderValue};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;

pub const TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTest {
    /// False when this kind of datasource cannot be exercised from here.
    pub testable: bool,
    pub success: bool,
    pub tested_at: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

pub fn untested(message: &str) -> ConnectionTest {
    ConnectionTest { testable: true, success: false, tested_at: crate::now(), message: message.into(), status: None }
}

fn not_testable(message: &str) -> ConnectionTest {
    ConnectionTest { testable: false, ..untested(message) }
}

/// Headers and query pairs from a credential, refused as a whole when one
/// would not make a valid header.
pub fn apply(url: &mut Url, credential: &Resolved) -> Option<Vec<(HeaderName, HeaderValue)>> {
    let mut out = Vec::new();
    if let Resolved::HttpAuth { headers, query } = credential {
        for (name, value) in headers {
            let mut v = HeaderValue::from_str(value).ok()?;
            v.set_sensitive(true);
            out.push((HeaderName::from_bytes(name.as_bytes()).ok()?, v));
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
        }
    }
    Some(out)
}

pub async fn test(http: &Client, ds: &DataSource, credential: Option<Resolved>, timeout: Duration) -> ConnectionTest {
    if ds.kind == DataSourceKind::Bigquery {
        return not_testable("BigQuery connections cannot be tested here yet");
    }
    let credential = credential.unwrap_or(Resolved::None);
    if credential == Resolved::ServiceAccount {
        return not_testable("A service-account credential needs its provider's client to be exercised, which this datasource type does not use");
    }
    let Ok(mut url) = Url::parse(&ds.target) else {
        return untested("The target is not a URL");
    };
    let Some(headers) = apply(&mut url, &credential) else {
        return untested("The credential cannot be sent as a request header");
    };
    let mut req = http.get(url).header("accept", "application/json").timeout(timeout);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let res = match req.send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return untested("The target did not answer in time"),
        Err(_) => return untested("Could not reach the target"),
    };
    let status = res.status().as_u16();
    drop(res);
    let anonymous = credential == Resolved::None;
    let (success, message) = match status {
        401 | 403 if anonymous => (false, "The target requires a credential and none is configured".to_string()),
        401 | 403 => (false, "The target refused the credential".to_string()),
        404 => (false, "The target answered 404".to_string()),
        300..=399 => (
            false,
            "The target answered with a redirect, which is not followed: the destination would decide where the credential is sent".to_string(),
        ),
        200..=299 => (true, "The target answered".to_string()),
        s => (false, format!("The target answered {s}")),
    };
    ConnectionTest { testable: true, success, tested_at: crate::now(), message, status: Some(status) }
}
