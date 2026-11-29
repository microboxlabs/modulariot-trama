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
    /// The local database or the key failed.
    Storage,
}

/// Messages never contain a secret or a body the target sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Error {
    pub kind: ErrorKind,
    pub message: String,
    /// What the target answered, for `Upstream`.
    pub status: Option<u16>,
}

impl Error {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), status: None }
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
