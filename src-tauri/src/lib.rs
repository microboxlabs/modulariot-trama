use tauri::Manager;
mod ai;
mod app_link;
pub mod apps;
mod attachments;
mod board_assets;
mod dashboard;
pub mod dictation;
mod live;
#[cfg(not(windows))]
mod menu;
mod platform_http;
pub mod mcp;
mod prefs;
mod project_bundle;
mod projects;
pub mod sessions;
mod secrets;
mod sharing;

pub fn run() {
    let builder = app_link::plugins(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_oauth::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    // Windows keeps its shortcuts in the webview; a native menu bar would sit above the app's own bar.
    #[cfg(not(windows))]
    let builder = builder.menu(|app| menu::build(app)).on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()));
    let app = builder
        .manage(projects::OpenedProjectFiles::default())
        .setup(|app| {
            app_link::register(app);
            let data = projects::app_data()?;
            let reg = projects::Projects::load(data.join("projects.json"));
            let old = data.join("boards");
            if old.is_dir() {
                let migration = reg.restore_current(&projects::default_parent()?).and_then(|()| {
                    match reg.snapshot().current {
                        Some(id) => projects::migrate(&old, &reg.root(&id)?),
                        None => Ok(Vec::new()),
                    }
                });
                match migration {
                    Ok(moved) if !moved.is_empty() => eprintln!("Trama moved {} boards into the current project", moved.len()),
                    Ok(_) => {}
                    Err(e) => eprintln!("Trama board migration: {e}"),
                }
            }
            app.manage(reg);
            if let Err(e) = platform_http::allow(app.handle()) {
                eprintln!("Trama platform HTTP scope: {e}");
            }
            app.manage(sessions::Sessions::default());
            app.manage(attachments::Attachments::default());
            app.manage(dashboard::Dashboard::default());
            app.manage(live::Live::start(app.handle())?);
            app.manage(live::Lookups::default());
            if let Err(e) = mcp::host::start(app.handle()) {
                eprintln!("Trama MCP host did not start: {e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                attachments::on_drop(window.app_handle(), paths);
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_link::oidc_app_link,
            secrets::session_read,
            secrets::session_write,
            secrets::session_delete,
            secrets::refresh_token_read,
            secrets::refresh_token_write,
            secrets::refresh_token_delete,
            secrets::secret_store_kind,
            ai::ai_apps_detect,
            ai::ai_app_connect,
            ai::ai_app_disconnect,
            ai::ai_send,
            ai::pty_start,
            ai::session_index_read,
            ai::session_index_write,
            attachments::attachments_pick,
            attachments::attachments_commit,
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
            projects::project_remove,
            projects::project_reveal,
            projects::project_export,
            projects::board_export_write,
            projects::project_import,
            projects::project_opened_files,
            projects::boards_list,
            projects::board_read,
            projects::board_write,
            projects::board_set_archived,
            projects::board_delete,
            board_assets::board_asset_put,
            board_assets::board_asset_read,
            board_assets::board_assets_prune,
            board_assets::board_image_pick,
            board_assets::board_image_source,
            prefs::ai_prefs_write,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::dictation_settings,
            mcp::host::mcp_ready,
            mcp::host::mcp_reply,
            mcp::host::mcp_bridge,
            dashboard::dashboard_connection_types,
            dashboard::dashboard_connections,
            dashboard::dashboard_connection_save,
            dashboard::dashboard_connection_delete,
            dashboard::dashboard_connection_test,
            dashboard::dashboard_connection_test_draft,
            dashboard::dashboard_credentials,
            dashboard::dashboard_credential_save,
            dashboard::dashboard_credential_delete,
            dashboard::dashboard_credential_test,
            dashboard::dashboard_activity,
            dashboard::dashboard_operations,
            dashboard::dashboard_operation_save,
            dashboard::dashboard_operation_delete,
            dashboard::dashboard_operation_run,
            dashboard::dashboard_query_run,
            dashboard::dashboard_connection_schema,
            dashboard::mapbox_public_token,
            dashboard::platform_session_set,
            sharing::share_publish,
            live::live_watch,
            live::live_refresh,
            live::live_read,
            live::live_lookup,
            live::live_lookup_cancel
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app");
    app.run(|app, event| {
        if let tauri::RunEvent::Exit = event {
            app.state::<sessions::Sessions>().stop_all();
            mcp::host::stop();
            if let Ok(client) = app.state::<dashboard::Dashboard>().local.opened() {
                tauri::async_runtime::block_on(async { tokio::time::timeout(std::time::Duration::from_secs(2), client.close_pools()).await.ok() });
            }
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            projects::queue_opened_files(app, urls);
        }
    });
}
