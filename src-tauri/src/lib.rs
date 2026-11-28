mod ai;
mod apps;
pub mod mcp;
mod prefs;
mod secrets;

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_oauth::init())
        .setup(|app| {
            if let Err(e) = mcp::host::start(app.handle()) {
                eprintln!("Trama MCP host did not start: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            secrets::session_read,
            secrets::session_write,
            secrets::session_delete,
            secrets::secret_store_kind,
            ai::ai_apps_detect,
            ai::ai_app_connect,
            ai::ai_app_disconnect,
            ai::ai_app_login,
            ai::ai_send,
            ai::ai_app_icon,
            ai::ai_reset,
            prefs::ai_prefs_read,
            prefs::ai_prefs_write,
            mcp::host::mcp_ready,
            mcp::host::mcp_reply,
            mcp::host::mcp_bridge
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app");
    app.run(|_, event| {
        if let tauri::RunEvent::Exit = event {
            mcp::host::stop();
        }
    });
}
