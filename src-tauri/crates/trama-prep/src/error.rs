//! Errors with a stable snake_case `code` and an English message that names the
//! column, value, input or file involved. Serialised as `{ code, message }`.

use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Error {
    pub code: String,
    pub message: String,
    /// The recipe node the error belongs to, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

impl Error {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), node: None }
    }
    pub fn at(mut self, node: &str) -> Self {
        self.node = Some(node.to_string());
        self
    }
    pub(crate) fn io(what: &str, e: impl fmt::Display) -> Self {
        Self::new("io", format!("{what}: {e}"))
    }
    pub(crate) fn cancelled() -> Self {
        Self::new("cancelled", "The run was cancelled")
    }
    pub fn is(&self, code: &str) -> bool {
        self.code == code
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;
