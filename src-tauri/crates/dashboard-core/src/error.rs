use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// The body or arguments are invalid. HTTP 400.
    Invalid,
    /// No such datasource, credential or operation. HTTP 404.
    NotFound,
    /// The datasource or operation is switched off.
    Inactive,
    /// This datasource type cannot run or be tested here yet.
    Unsupported,
    /// The credential is missing or cannot be used for this request.
    Credential,
    /// The target refused, failed or answered something that is not rows.
    Upstream,
    /// The answer exceeded a row, byte, column or time limit.
    Limit,
    /// Too many operations running at once.
    Busy,
    /// The object is still in use, for example a credential named by connections.
    Conflict,
    /// The local database or the key failed.
    Storage,
}

/// Where a test or run failed.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Config,
    Credential,
    Dns,
    Tcp,
    Tls,
    Auth,
    Http,
    Query,
    Limit,
    /// The run went past its time limit.
    Timeout,
}

/// Messages never contain a secret or a body the target sent. `detail` may
/// hold the engine's own error text, with secrets removed.
#[derive(Debug, Clone, PartialEq)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
    /// What the target answered, for `Upstream`.
    pub status: Option<u16>,
    pub stage: Option<Stage>,
    /// The engine's error code, such as a SQLSTATE or a MySQL error number.
    pub code: Option<String>,
    pub detail: Option<String>,
    /// 1-based character offset into the statement where the engine found the problem.
    pub position: Option<u32>,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), status: None, stage: None, code: None, detail: None, position: None }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::Invalid, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorKind::NotFound, message)
    }
    pub(crate) fn storage(e: impl fmt::Display) -> Self {
        Self::new(ErrorKind::Storage, format!("Local database error: {e}"))
    }
    pub(crate) fn at(mut self, stage: Stage) -> Self {
        self.stage = Some(stage);
        self
    }
    pub(crate) fn with_status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }
    pub(crate) fn with_code(mut self, code: Option<String>) -> Self {
        self.code = code;
        self
    }
    pub(crate) fn with_detail(mut self, detail: Option<String>) -> Self {
        self.detail = detail;
        self
    }
    pub(crate) fn with_position(mut self, position: Option<u32>) -> Self {
        self.position = position;
        self
    }

    /// Stable snake_case code for tool answers.
    pub fn code(&self) -> &'static str {
        match self.kind {
            ErrorKind::Invalid => "invalid",
            ErrorKind::NotFound => "not_found",
            ErrorKind::Inactive => "inactive",
            ErrorKind::Unsupported => "unsupported",
            ErrorKind::Credential => "credential",
            ErrorKind::Upstream => "upstream",
            ErrorKind::Limit => "limit",
            ErrorKind::Busy => "busy",
            ErrorKind::Conflict => "conflict",
            ErrorKind::Storage => "storage",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::storage(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;
