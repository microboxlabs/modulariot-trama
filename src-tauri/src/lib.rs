mod claude;
mod secrets;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_oauth::init())
        .invoke_handler(tauri::generate_handler![
            secrets::session_read,
            secrets::session_write,
            secrets::session_delete,
            secrets::secret_read,
            secrets::secret_write,
            secrets::secret_delete,
            claude::claude_detect
        ])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
