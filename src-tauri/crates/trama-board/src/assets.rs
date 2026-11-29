//! Images of a board's notes. Names are `<32 hex of sha256>.<ext>`; notes point at them as `asset:<name>`.

use sha2::{Digest, Sha256};

pub const MAX_BYTES: usize = 10 * 1024 * 1024;
pub const EXTS: [&str; 5] = ["png", "jpg", "gif", "webp", "svg"];
pub const HASH_LEN: usize = 32;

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

/// The content name of these bytes, or None when they are not an image.
pub fn name_of(bytes: &[u8]) -> Option<String> {
    let ext = kind_of(bytes)?;
    let hash: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
    Some(format!("{}.{ext}", &hash[..HASH_LEN]))
}
