use tauri::menu::Menu;
use tauri::{AppHandle, Emitter, Runtime};

/// Menu ids the webview receives in the `app-menu` event.
pub const RELEASE_NOTES: &str = "release-notes";
pub const CHECK_UPDATES: &str = "check-updates";

/// The default menu with "Novedades" and "Buscar actualizaciones…" under the app's About item.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    #[cfg(target_os = "macos")]
    if let Some(app_menu) = menu.items()?.first().and_then(|item| item.as_submenu().cloned()) {
        use tauri::menu::MenuItem;
        let notes = MenuItem::with_id(app, RELEASE_NOTES, "Novedades de Trama", true, None::<&str>)?;
        let updates = MenuItem::with_id(app, CHECK_UPDATES, "Buscar actualizaciones…", true, None::<&str>)?;
        app_menu.insert_items(&[&notes, &updates], 1)?;
    }
    Ok(menu)
}

pub fn on_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    if id == RELEASE_NOTES || id == CHECK_UPDATES {
        let _ = app.emit("app-menu", id);
    }
}
