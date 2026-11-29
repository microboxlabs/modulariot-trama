//! Last successful reading per query key, in a folder of this user.
//! Files are named by a hash of the key and pruned by age to stay bounded.
//! A disabled cache keeps nothing.

use super::Reading;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const MAX_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_FILES: usize = 200;
/// A reading larger than this is not cached.
pub const MAX_ENTRY: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Entry {
    key: String,
    reading: Reading,
}

pub struct Cache {
    dir: Option<PathBuf>,
    max_bytes: u64,
    max_files: usize,
}

impl Cache {
    pub fn new(dir: PathBuf, max_bytes: u64, max_files: usize) -> Self {
        Self { dir: Some(dir), max_bytes, max_files }
    }

    pub fn disabled() -> Self {
        Self { dir: None, max_bytes: 0, max_files: 0 }
    }

    fn path(dir: &Path, key: &str) -> PathBuf {
        let hash = Sha256::digest(key.as_bytes());
        let name: String = hash.iter().take(16).map(|b| format!("{b:02x}")).collect();
        dir.join(format!("{name}.json"))
    }

    pub fn read(&self, key: &str) -> Option<Reading> {
        let text = std::fs::read(Self::path(self.dir.as_ref()?, key)).ok()?;
        let entry: Entry = serde_json::from_slice(&text).ok()?;
        (entry.key == key).then_some(entry.reading)
    }

    pub fn write(&self, key: &str, reading: &Reading) -> std::io::Result<()> {
        let Some(dir) = &self.dir else { return Ok(()) };
        let text = serde_json::to_vec(&Entry { key: key.into(), reading: reading.clone() })?;
        if text.len() > MAX_ENTRY {
            let _ = std::fs::remove_file(Self::path(dir, key));
            return Ok(());
        }
        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
        let path = Self::path(dir, key);
        let tmp = path.with_extension("tmp");
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
            std::io::Write::write_all(&mut opts.open(&tmp)?, &text)?;
        }
        std::fs::rename(tmp, path)?;
        self.prune(dir);
        Ok(())
    }

    /// Keeps the newest files within the file and byte limits.
    fn prune(&self, dir: &Path) {
        let Ok(dir) = std::fs::read_dir(dir) else { return };
        let mut files: Vec<_> = dir
            .filter_map(Result::ok)
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                Some((m.modified().ok()?, m.len(), e.path()))
            })
            .collect();
        files.sort_by(|a, b| b.0.cmp(&a.0));
        let mut total = 0;
        for (i, (_, len, path)) in files.into_iter().enumerate() {
            total += len;
            if i >= self.max_files || total > self.max_bytes {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}
