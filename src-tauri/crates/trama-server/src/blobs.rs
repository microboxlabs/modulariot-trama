//! Board images and thumbnails. Keys are built by the server from checked
//! parts, such as `assets/<scope hash>/<name>`; a disk folder holds them today.

use sha2::{Digest, Sha256};
use std::io;
use std::path::PathBuf;

pub trait Blobs: Send + Sync {
    fn put(&self, key: &str, bytes: &[u8]) -> io::Result<()>;
    fn get(&self, key: &str) -> io::Result<Option<Vec<u8>>>;
    fn delete(&self, key: &str) -> io::Result<()>;
}

pub fn asset_key(scope: &str, name: &str) -> String {
    let hash: String = Sha256::digest(scope.as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("assets/{hash}/{name}")
}

pub fn thumbnail_key(share: &str, version: i64, ext: &str) -> String {
    format!("thumbnails/{share}/{version}.{ext}")
}

fn safe(key: &str) -> bool {
    !key.is_empty() && key.split('/').all(|p| !p.is_empty() && p != "." && p != ".." && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-'))
}

pub struct DiskBlobs {
    root: PathBuf,
}

impl DiskBlobs {
    pub fn new(root: PathBuf) -> io::Result<Self> {
        std::fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    fn path(&self, key: &str) -> io::Result<PathBuf> {
        if !safe(key) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "blob key"));
        }
        Ok(self.root.join(key))
    }
}

impl Blobs for DiskBlobs {
    fn put(&self, key: &str, bytes: &[u8]) -> io::Result<()> {
        let path = self.path(key)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension(format!("tmp{}", crate::ids::random_id()));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(tmp, path)
    }

    fn get(&self, key: &str) -> io::Result<Option<Vec<u8>>> {
        match std::fs::read(self.path(key)?) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn delete(&self, key: &str) -> io::Result<()> {
        match std::fs::remove_file(self.path(key)?) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_keys_that_leave_the_folder() {
        let dir = std::env::temp_dir().join(format!("trama-blobs-{}", crate::ids::random_id()));
        let b = DiskBlobs::new(dir.clone()).unwrap();
        b.put("assets/x/a.png", b"1").unwrap();
        assert_eq!(b.get("assets/x/a.png").unwrap().unwrap(), b"1");
        for bad in ["../x", "assets/../../x", "/etc/passwd", "a//b", ""] {
            assert!(b.put(bad, b"1").is_err(), "{bad}");
        }
        b.delete("assets/x/a.png").unwrap();
        b.delete("assets/x/a.png").unwrap();
        assert!(b.get("assets/x/a.png").unwrap().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
