//! Sign-in return to the app's own URL scheme (RFC 8252 §7.1). Release builds use it; debug builds
//! (`pnpm tauri dev`) keep the loopback server, since the scheme is registered only by an installed bundle.
use tauri::{Manager, Runtime};

/// Single-instance goes first so that Windows and Linux hand the link to the running app.
pub fn plugins<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    let builder = if cfg!(debug_assertions) {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
    };
    builder.plugin(tauri_plugin_deep_link::init())
}

/// An AppImage has no installer to register the scheme.
pub fn register<R: Runtime>(_app: &tauri::App<R>) {
    #[cfg(all(target_os = "linux", not(debug_assertions)))]
    {
        use tauri_plugin_deep_link::DeepLinkExt;
        if let Err(e) = _app.deep_link().register_all() {
            eprintln!("Trama sign-in link registration: {e}");
        }
    }
}

fn redirect_uri(debug: bool, identifier: &str) -> Option<String> {
    (!debug).then(|| format!("{identifier}://callback"))
}

/// The link the sign-in returns on, on the app's scheme, or None to use the loopback server.
#[tauri::command]
pub fn oidc_app_link<R: Runtime>(app: tauri::AppHandle<R>) -> Option<String> {
    redirect_uri(cfg!(debug_assertions), &app.config().identifier)
}

#[cfg(test)]
mod tests {
    use super::redirect_uri;

    #[test]
    fn debug_builds_use_the_loopback_server() {
        assert_eq!(redirect_uri(true, "com.microboxlabs.trama"), None);
        assert_eq!(redirect_uri(false, "com.microboxlabs.trama").as_deref(), Some("com.microboxlabs.trama://callback"));
    }

    #[test]
    fn the_registered_scheme_is_the_identifier() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let identifier = conf["identifier"].as_str().unwrap();
        assert_eq!(conf["plugins"]["deep-link"]["desktop"]["schemes"], serde_json::json!([identifier]));
    }
}
