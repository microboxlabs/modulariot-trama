//! Images of a board's notes, in `pizarras/<board id>/` next to the board file. Names are
//! `<32 hex of sha256>.<ext>`; notes point at them as `asset:<name>`.

use crate::attachments::Attachments;
use crate::projects::{board_path, Projects, BOARDS};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, Runtime, State};

pub const MAX_BYTES: usize = 10 * 1024 * 1024;
const EXTS: [&str; 5] = ["png", "jpg", "gif", "webp", "svg"];
const HASH_LEN: usize = 32;

/// The stored extension for these bytes, or None when they are not an image Trama shows.
pub fn kind_of(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(4096)]).to_ascii_lowercase();
    let head = head.trim_start_matches('\u{feff}').trim_start();
    if head.starts_with('<') && head.contains("<svg") {
        return Some("svg");
    }
    None
}

pub fn valid_name(name: &str) -> bool {
    let Some((stem, ext)) = name.split_once('.') else { return false };
    stem.len() == HASH_LEN && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && EXTS.contains(&ext)
}

/// The asset folder of a board; refuses invalid board ids.
pub fn dir(root: &Path, board: &str) -> Result<PathBuf, String> {
    board_path(root, board)?;
    Ok(root.join(BOARDS).join(board))
}

fn checked_dir(root: &Path, board: &str) -> Result<PathBuf, String> {
    let d = dir(root, board)?;
    if std::fs::symlink_metadata(&d).is_ok_and(|m| !m.is_dir()) {
        return Err("La carpeta de imágenes de la pizarra no es válida.".into());
    }
    Ok(d)
}

fn file(root: &Path, board: &str, name: &str) -> Result<PathBuf, String> {
    if !valid_name(name) {
        return Err("Nombre de imagen no válido.".into());
    }
    Ok(checked_dir(root, board)?.join(name))
}

pub fn write(root: &Path, board: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_BYTES {
        return Err(format!("La imagen pesa más de {} MB.", MAX_BYTES / 1_048_576));
    }
    let ext = kind_of(bytes).ok_or("El archivo no es una imagen PNG, JPEG, WebP, GIF o SVG.")?;
    let hash: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
    let name = format!("{}.{ext}", &hash[..HASH_LEN]);
    let path = file(root, board, &name)?;
    if path.is_file() {
        return Ok(name);
    }
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(name)
}

pub fn read(root: &Path, board: &str, name: &str) -> Result<Vec<u8>, String> {
    let path = file(root, board, name)?;
    if std::fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file()) {
        return Err("Imagen no válida.".into());
    }
    std::fs::read(&path).map_err(|_| format!("No existe la imagen {name}"))
}

/// Removes the board's images not named in `keep`; other files are left alone.
pub fn prune(root: &Path, board: &str, keep: &[String]) -> Result<usize, String> {
    let d = checked_dir(root, board)?;
    let Ok(entries) = std::fs::read_dir(&d) else { return Ok(0) };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if valid_name(&name) && !keep.contains(&name) && entry.file_type().is_ok_and(|t| t.is_file()) {
            std::fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
            removed += 1;
        }
    }
    let _ = std::fs::remove_dir(&d);
    Ok(removed)
}

pub fn remove_all(root: &Path, board: &str) -> Result<(), String> {
    prune(root, board, &[]).map(|_| ())
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> Result<&'a str, String> {
    request.headers().get(name).and_then(|v| v.to_str().ok()).ok_or_else(|| format!("Falta {name}."))
}

#[tauri::command]
pub fn board_asset_put(reg: State<'_, Projects>, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Err("Se esperaban los bytes de la imagen.".into()) };
    let root = reg.root(header(&request, "project")?)?;
    write(&root, header(&request, "board")?, bytes)
}

#[tauri::command]
pub fn board_asset_read(reg: State<'_, Projects>, project: String, board: String, name: String) -> Result<Response, String> {
    Ok(Response::new(read(&reg.root(&project)?, &board, &name)?))
}

#[tauri::command]
pub fn board_assets_prune(reg: State<'_, Projects>, project: String, board: String, keep: Vec<String>) -> Result<usize, String> {
    prune(&reg.root(&project)?, &board, &keep)
}

/// The picker for note images; the picked files are read later by token, like attachments.
#[tauri::command]
pub async fn board_image_pick<R: Runtime>(app: AppHandle<R>) -> Result<Vec<crate::attachments::Picked>, String> {
    use tauri_plugin_dialog::DialogExt;
    let files = app.dialog().file().set_title("Agregar imagen").add_filter("Imágenes", &["png", "jpg", "jpeg", "gif", "webp", "svg"])
        .blocking_pick_files().unwrap_or_default();
    let reg = app.state::<Attachments>();
    Ok(files.into_iter().filter_map(|f| f.into_path().ok()).filter_map(|p| reg.register(p)).collect())
}

/// The bytes of a picked or dropped image file, so the webview can scale it before storing it.
#[tauri::command]
pub fn board_image_source<R: Runtime>(app: AppHandle<R>, token: String) -> Result<Response, String> {
    let path = app.state::<Attachments>().path(&token).ok_or("Ese archivo ya no está disponible.")?;
    let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES as u64 {
        return Err(format!("La imagen pesa más de {} MB.", MAX_BYTES / 1_048_576));
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    kind_of(&bytes).ok_or("El archivo no es una imagen PNG, JPEG, WebP, GIF o SVG.")?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000rest";

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("trama-assets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(BOARDS)).unwrap();
        d
    }

    #[test]
    fn sniffs_the_image_types_it_shows() {
        assert_eq!(kind_of(PNG), Some("png"));
        assert_eq!(kind_of(&[0xff, 0xd8, 0xff, 0xe0]), Some("jpg"));
        assert_eq!(kind_of(b"GIF89a...."), Some("gif"));
        assert_eq!(kind_of(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(kind_of(b"\xef\xbb\xbf  <?xml version=\"1.0\"?><svg xmlns=\"http://www.w3.org/2000/svg\"/>"), Some("svg"));
        assert_eq!(kind_of(b"<html><script>"), None);
        assert_eq!(kind_of(b"plain text"), None);
    }

    #[test]
    fn writes_by_content_hash_and_reads_back() {
        let root = temp("write");
        let name = write(&root, "b_one", PNG).unwrap();
        assert!(valid_name(&name) && name.ends_with(".png"));
        assert_eq!(write(&root, "b_one", PNG).unwrap(), name);
        assert_eq!(read(&root, "b_one", &name).unwrap(), PNG);
        assert!(root.join(BOARDS).join("b_one").join(&name).is_file());
        assert!(write(&root, "b_one", b"not an image").is_err());
        assert!(write(&root, "b_one", &vec![0u8; MAX_BYTES + 1]).is_err());
    }

    #[test]
    fn refuses_paths_outside_the_board_folder() {
        let root = temp("traversal");
        std::fs::write(root.join("secret.png"), PNG).unwrap();
        for name in ["../secret.png", "../../secret.png", "/etc/passwd", "a/b.png", "..", "", "0123456789abcdef0123456789abcdef.exe", "0123456789ABCDEF0123456789ABCDEF.png", "0123456789abcdef0123456789abcdef.png/..", "0123456789abcdef0123456789abcde.png"] {
            assert!(read(&root, "b_one", name).is_err(), "{name}");
        }
        for board in ["..", "../x", "a/b", "", "b one"] {
            assert!(write(&root, board, PNG).is_err(), "{board}");
            assert!(prune(&root, board, &[]).is_err(), "{board}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlinked_board_folder() {
        let root = temp("symlink");
        let outside = temp("symlink-outside");
        std::os::unix::fs::symlink(&outside, root.join(BOARDS).join("b_link")).unwrap();
        assert!(write(&root, "b_link", PNG).is_err());
        assert!(prune(&root, "b_link", &[]).is_err());
    }

    #[test]
    fn prunes_unreferenced_images_and_keeps_other_files() {
        let root = temp("prune");
        let a = write(&root, "b_one", PNG).unwrap();
        let b = write(&root, "b_one", b"GIF89a-other").unwrap();
        let d = dir(&root, "b_one").unwrap();
        std::fs::write(d.join("notes.txt"), "mine").unwrap();
        assert_eq!(prune(&root, "b_one", std::slice::from_ref(&a)).unwrap(), 1);
        assert!(d.join(&a).is_file() && !d.join(&b).exists() && d.join("notes.txt").is_file());
        remove_all(&root, "b_one").unwrap();
        assert!(!d.join(&a).exists() && d.join("notes.txt").is_file());
        std::fs::remove_file(d.join("notes.txt")).unwrap();
        remove_all(&root, "b_one").unwrap();
        assert!(!d.exists());
    }
}
