//! Approved Python programs, by project folder, board and node: the SHA-256 of each
//! program the person approved. Kept in one file the app keeps outside project folders.

use crate::error::{Error, Result};
use crate::layout;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Approval {
    project: String,
    board: String,
    node: String,
    code_hash: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    approvals: Vec<Approval>,
}

pub struct Approvals {
    file: PathBuf,
    write: Mutex<()>,
}

/// The SHA-256 of the program's UTF-8 text, lowercase hex.
pub fn code_hash(code: &str) -> String {
    Sha256::digest(code.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn project_key(project: &Path) -> String {
    std::fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf()).to_string_lossy().into_owned()
}

impl Approvals {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        Self { file: file.into(), write: Mutex::default() }
    }

    fn read(&self) -> Stored {
        layout::read_json(&self.file).unwrap_or_default()
    }

    /// Records that the person approved the program of `node` whose hash is `code_hash`.
    pub fn approve(&self, project: &Path, board: &str, node: &str, code_hash: &str) -> Result<()> {
        if code_hash.len() != 64 || !code_hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(Error::new("bad_hash", "The code hash is not a lowercase hex SHA-256"));
        }
        layout::segment(board)?;
        layout::segment(node)?;
        let _guard = self.write.lock().unwrap_or_else(PoisonError::into_inner);
        let mut stored = self.read();
        let approval = Approval { project: project_key(project), board: board.into(), node: node.into(), code_hash: code_hash.into() };
        if !stored.approvals.contains(&approval) {
            stored.approvals.push(approval);
            if let Some(dir) = self.file.parent() {
                std::fs::create_dir_all(dir).map_err(|e| Error::io("The approvals folder cannot be created", e))?;
            }
            layout::write_json(&self.file, &stored)?;
        }
        Ok(())
    }

    /// Whether the person approved this exact program for the node.
    pub fn approved(&self, project: &Path, board: &str, node: &str, code: &str) -> bool {
        let (project, hash) = (project_key(project), code_hash(code));
        self.read().approvals.iter().any(|a| a.project == project && a.board == board && a.node == node && a.code_hash == hash)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_approved_program_of_the_node_is_approved() {
        let dir = std::env::temp_dir().join(format!("trama-approvals-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = Approvals::new(dir.join("datos-app").join("aprobaciones.json"));
        let project = dir.join("proyecto");
        std::fs::create_dir_all(&project).unwrap();
        let code = "print('hola')";
        assert_eq!(code_hash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert!(!a.approved(&project, "b1", "n1", code));
        a.approve(&project, "b1", "n1", &code_hash(code)).unwrap();
        a.approve(&project, "b1", "n1", &code_hash(code)).unwrap();
        assert!(a.approved(&project, "b1", "n1", code));
        assert!(!a.approved(&project, "b1", "n1", "print('chao')"));
        assert!(!a.approved(&project, "b1", "n2", code));
        assert!(!a.approved(&dir, "b1", "n1", code));
        assert_eq!(a.read().approvals.len(), 1);
        assert_eq!(a.approve(&project, "b1", "n1", "ABC").unwrap_err().code, "bad_hash");
        assert!(a.approve(&project, "../b", "n1", &code_hash(code)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
