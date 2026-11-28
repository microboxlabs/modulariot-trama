use tauri::Manager;
mod ai;
pub mod apps;
pub mod mcp;
mod prefs;
mod projects;
pub mod sessions;
mod secrets;

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_oauth::init())
        .setup(|app| {
            let data = projects::app_data()?;
            let reg = projects::Projects::load(data.join("projects.json"));
            let old = data.join("boards");
            if old.is_dir() {
                match reg.current_or_default(&projects::default_parent()?).and_then(|p| projects::migrate(&old, &p.path)) {
                    Ok(moved) if !moved.is_empty() => eprintln!("Trama moved {} boards into the current project", moved.len()),
                    Ok(_) => {}
                    Err(e) => eprintln!("Trama board migration: {e}"),
                }
            }
            app.manage(reg);
            app.manage(sessions::Sessions::default());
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
            ai::ai_send,
            ai::pty_start,
            ai::pty_write,
            ai::pty_resize,
            ai::pty_stop,
            ai::pty_external,
            ai::ai_reset,
            prefs::ai_prefs_read,
            projects::projects_state,
            projects::project_create,
            projects::project_add_folder,
            projects::project_open,
            projects::project_reveal,
            projects::boards_list,
            projects::board_read,
            projects::board_write,
            projects::board_delete,
            prefs::ai_prefs_write,
            mcp::host::mcp_ready,
            mcp::host::mcp_reply,
            mcp::host::mcp_bridge
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app");
    app.run(|app, event| {
        if let tauri::RunEvent::Exit = event {
            app.state::<sessions::Sessions>().stop_all();
            mcp::host::stop();
        }
    });
}
