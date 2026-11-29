//! One check against a datasource with its credential, classified by stage.
//! For HTTP the body is never read, and messages are fixed strings.

use crate::credentials::Resolved;
use crate::error::{Error, ErrorKind, Stage};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<Stage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// The engine's error text, secrets removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl ConnectionTest {
    pub fn passed(message: &str) -> Self {
        Self { testable: true, success: true, tested_at: crate::now(), message: message.into(), status: None, stage: None, code: None, detail: None }
    }

    pub fn failed(e: &Error) -> Self {
        Self {
            testable: true,
            success: false,
            tested_at: crate::now(),
            message: e.message.clone(),
            status: e.status,
            stage: e.stage,
            code: e.code.clone(),
            detail: e.detail.clone(),
        }
    }

    pub fn not_testable(message: &str) -> Self {
        Self { testable: false, success: false, ..Self::passed(message) }
    }

    /// The failure as an error, to record it.
    pub fn error(&self) -> Option<Error> {
        (!self.success && self.testable).then(|| {
            let mut e = Error::new(ErrorKind::Upstream, self.message.clone()).with_code(self.code.clone()).with_detail(self.detail.clone());
            e.stage = self.stage;
            e.status = self.status;
            e
        })
    }
}

pub fn untested(message: &str) -> ConnectionTest {
    ConnectionTest::failed(&Error::new(ErrorKind::Upstream, message).at(Stage::Config))
}

/// Headers and query pairs from a credential, refused as a whole when one
/// would not make a valid header.
pub fn apply(url: &mut Url, credential: &Resolved) -> Option<Vec<(HeaderName, HeaderValue)>> {
    let mut out = Vec::new();
    if let Resolved::HttpAuth { headers, query, .. } = credential {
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

/// Resolves `host` first so a name that does not exist reads as a DNS failure.
pub async fn lookup(host: &str, port: u16, timeout: Duration) -> Result<(), Error> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let dns = |m: &str| Error::new(ErrorKind::Upstream, m).at(Stage::Dns);
    match tokio::time::timeout(timeout, tokio::net::lookup_host((host, port))).await {
        Err(_) => Err(dns("The host name did not resolve in time")),
        Ok(Err(_)) => Err(dns("The host name does not resolve")),
        Ok(Ok(mut addrs)) => addrs.next().map(|_| ()).ok_or_else(|| dns("The host name has no address")),
    }
}

pub async fn test_http(http: &Client, target: &str, credential: &Resolved, timeout: Duration) -> ConnectionTest {
    if !matches!(credential, Resolved::None | Resolved::HttpAuth { .. }) {
        return ConnectionTest::not_testable("This kind of credential is not sent over HTTP");
    }
    let Ok(mut url) = Url::parse(target) else {
        return untested("The target is not a URL");
    };
    if let (Some(host), Some(port)) = (url.host_str().map(str::to_string), url.port_or_known_default()) {
        if let Err(e) = lookup(&host, port, timeout).await {
            return ConnectionTest::failed(&e);
        }
    }
    let Some(headers) = apply(&mut url, credential) else {
        return ConnectionTest::failed(&Error::new(ErrorKind::Credential, "The credential cannot be sent as a request header").at(Stage::Credential));
    };
    let mut req = http.get(url).header("accept", "application/json").timeout(timeout);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let res = match req.send().await {
        Ok(r) => r,
        Err(e) if e.is_timeout() => return ConnectionTest::failed(&Error::new(ErrorKind::Upstream, "The target did not answer in time").at(Stage::Tcp)),
        Err(e) => return ConnectionTest::failed(&Error::new(ErrorKind::Upstream, "Could not reach the target").at(crate::run::transport_stage(&e))),
    };
    let status = res.status().as_u16();
    drop(res);
    let anonymous = *credential == Resolved::None;
    let fail = |stage: Stage, m: &str| ConnectionTest::failed(&Error::new(ErrorKind::Upstream, m).at(stage).with_status(status));
    match status {
        401 | 403 if anonymous => fail(Stage::Auth, "The target requires a credential and none is configured"),
        401 | 403 => fail(Stage::Auth, "The target refused the credential"),
        404 => fail(Stage::Http, "The target answered 404"),
        300..=399 => fail(
            Stage::Http,
            "The target answered with a redirect, which is not followed: the destination would decide where the credential is sent",
        ),
        200..=299 => ConnectionTest { status: Some(status), ..ConnectionTest::passed("The target answered") },
        s => fail(Stage::Http, &format!("The target answered {s}")),
    }
}
