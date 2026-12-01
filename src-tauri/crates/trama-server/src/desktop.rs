//! `GET /desktop/callback`: the identity provider returns the desktop app's sign-in here, and the
//! page hands `code`, `state`, `error` and `error_description` to the app's URL scheme.

use axum::http::{header, HeaderValue};
use axum::response::{IntoResponse, Response};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

pub const PATH: &str = "/desktop/callback";

/// The desktop app's URL scheme: its bundle identifier (`src-tauri/tauri.conf.json`).
pub const APP_SCHEME: &str = "com.microboxlabs.trama";

pub const SCRIPT: &str = include_str!("desktop_callback.js");

const STYLE: &str = "\
:root{color-scheme:light dark;--canvas:#fcfcfb;--card:#fff;--ink:#141414;--muted:#6b6b70;--inverse:#141414;--onInverse:#fff;--shadow:rgba(0,0,0,.08)}\
@media (prefers-color-scheme:dark){:root{--canvas:#111827;--card:#1f2937;--ink:#f3f4f6;--muted:#9ca3af;--inverse:#f3f4f6;--onInverse:#111827;--shadow:rgba(0,0,0,.4)}}\
body{margin:0;min-height:100vh;display:flex;padding:24px;box-sizing:border-box;background:var(--canvas);color:var(--ink);font:13px/1.45 system-ui,-apple-system,\"Segoe UI\",sans-serif}\
main{margin:auto;width:min(400px,100%);box-sizing:border-box;display:flex;flex-direction:column;align-items:flex-start;gap:10px;padding:28px;border-radius:16px;background:var(--card);box-shadow:0 0 0 1px var(--shadow),0 4px 14px var(--shadow)}\
h1{margin:6px 0 0;font-size:17px;font-weight:650}\
p{margin:0;color:var(--muted)}\
a{display:inline-flex;align-items:center;height:32px;padding:0 14px;border-radius:9px;font-size:13px;font-weight:600;text-decoration:none;background:var(--inverse);color:var(--onInverse)}\
a:hover{opacity:.88}\
[hidden]{display:none}";

fn hash(source: &str) -> String {
    format!("'sha256-{}'", STANDARD.encode(Sha256::digest(source.as_bytes())))
}

static PAGE: LazyLock<String> = LazyLock::new(|| {
    format!(
        "<!doctype html><html lang=\"es\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><title>Trama</title><style>{STYLE}</style></head>\
<body><main data-target=\"{APP_SCHEME}://callback\"><h1>Volviendo a Trama…</h1><p id=\"note\"></p><a id=\"open\" hidden>Abrir Trama</a></main><script>{SCRIPT}</script></body></html>"
    )
});

/// Only this page's own script and style run; nothing loads from elsewhere.
pub static POLICY: LazyLock<String> = LazyLock::new(|| {
    format!(
        "default-src 'none'; script-src {}; style-src {}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        hash(SCRIPT),
        hash(STYLE)
    )
});

pub async fn callback() -> Response {
    let mut res = PAGE.as_str().into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if let Ok(v) = HeaderValue::from_str(&POLICY) {
        h.insert(header::CONTENT_SECURITY_POLICY, v);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::{APP_SCHEME, PAGE, POLICY, SCRIPT, STYLE};

    #[test]
    fn the_scheme_is_the_desktop_app_identifier() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], APP_SCHEME);
    }

    #[test]
    fn the_policy_allows_exactly_the_inline_script_and_style() {
        assert!(PAGE.contains(&format!("<script>{SCRIPT}</script>")) && PAGE.contains(&format!("<style>{STYLE}</style>")));
        assert!(!POLICY.contains("unsafe") && !POLICY.contains("http"));
        assert_eq!(POLICY.matches("'sha256-").count(), 2);
    }
}
