//! Lets the WebView's HTTP client reach the identity provider and the platform API named by the build's
//! `MIOT_OIDC_ISSUER`, `MIOT_OIDC_CLIENT_ID` and `MIOT_API_URL`.
use tauri::{ipc::CapabilityBuilder, Manager, Runtime, Url};

fn present(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|v| !v.is_empty())
}

fn http_url(raw: &str) -> Option<Url> {
    Url::parse(raw).ok().filter(|u| matches!(u.scheme(), "https" | "http") && u.host().is_some())
}

/// URL patterns for the `http:default` scope: every path of the issuer's origin (discovery and token
/// endpoints), and `/api/v1/*` under the API base.
pub fn allowed_urls(issuer: Option<&str>, client_id: Option<&str>, api: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    if let (Some(issuer), Some(_)) = (present(issuer).and_then(http_url), present(client_id)) {
        out.push(format!("{}/*", issuer.origin().ascii_serialization()));
    }
    if let Some(api) = present(api).filter(|a| http_url(a).is_some()) {
        out.push(format!("{}/api/v1/*", api.trim_end_matches('/')));
    }
    out
}

pub fn allow<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    let urls = allowed_urls(option_env!("MIOT_OIDC_ISSUER"), option_env!("MIOT_OIDC_CLIENT_ID"), option_env!("MIOT_API_URL"));
    if urls.is_empty() {
        return Ok(());
    }
    let scope = urls.into_iter().map(|url| serde_json::json!({ "url": url })).collect();
    app.add_capability(CapabilityBuilder::new("platform-http").window("main").permission_scoped("http:default", scope, vec![]))
}

#[cfg(test)]
mod tests {
    use super::allowed_urls;

    #[test]
    fn issuer_needs_a_client_id_and_api_keeps_its_prefix() {
        assert_eq!(
            allowed_urls(Some("https://id.example.com/"), Some("app"), Some("https://api.example.com/gw/")),
            ["https://id.example.com/*", "https://api.example.com/gw/api/v1/*"]
        );
        assert_eq!(allowed_urls(Some("https://id.example.com/"), None, None), Vec::<String>::new());
        assert_eq!(allowed_urls(Some("http://127.0.0.1:9000/realm"), Some("app"), Some(" ")), ["http://127.0.0.1:9000/*"]);
        assert_eq!(allowed_urls(Some("file:///etc"), Some("app"), Some("nope")), Vec::<String>::new());
    }
}
