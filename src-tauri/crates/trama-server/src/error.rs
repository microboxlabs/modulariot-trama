use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use serde_json::{json, Map, Value};

/// Every error code the API answers, with its HTTP status. The contract snapshot lists the same table.
pub const CODES: &[(&str, u16)] = &[
    ("invalid_request", 400),
    ("invalid_board", 400),
    ("invalid_asset", 400),
    ("invalid_thumbnail", 400),
    ("organization_required", 400),
    ("unauthenticated", 401),
    ("ticket_invalid", 401),
    ("forbidden", 403),
    ("not_member", 403),
    ("email_unverified", 403),
    ("plan_required", 403),
    ("plan_limit", 403),
    ("not_found", 404),
    ("already_shared", 409),
    ("not_live", 409),
    ("body_too_large", 413),
    ("upload_list_mismatch", 422),
    ("connection_not_listed", 422),
    ("connection_unused", 422),
    ("credential_not_listed", 422),
    ("invalid_connection", 422),
    ("invalid_credential", 422),
    ("sqlite_not_publishable", 422),
    ("connection_type_not_publishable", 422),
    ("ca_cert_not_publishable", 422),
    ("platform_session_not_publishable", 422),
    ("private_address", 422),
    ("host_unresolvable", 422),
    ("asset_missing", 422),
    ("too_many_invites", 422),
    ("invitee_not_member", 422),
    ("key_not_shown", 422),
    ("rate_limited", 429),
    ("internal", 500),
    ("lookup_failed", 502),
    ("directory_unavailable", 503),
];

#[derive(Debug)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
    pub details: Map<String, Value>,
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        debug_assert!(CODES.iter().any(|(c, _)| *c == code), "{code}");
        Self { code, message: message.into(), details: Map::new() }
    }

    pub fn with(mut self, key: &str, value: impl Serialize) -> Self {
        self.details.insert(key.into(), json!(value));
        self
    }

    pub fn status(&self) -> StatusCode {
        let code = CODES.iter().find(|(c, _)| *c == self.code).map_or(500, |(_, s)| *s);
        StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    pub fn unauthenticated() -> Self {
        Self::new("unauthenticated", "Inicia sesión para continuar.")
    }

    pub fn forbidden() -> Self {
        Self::new("forbidden", "No tienes acceso a esta pizarra.")
    }

    pub fn email_unverified() -> Self {
        Self::new("email_unverified", "Confirma tu correo desde el mensaje que te enviamos y vuelve a intentarlo.")
    }

    pub fn not_found() -> Self {
        Self::new("not_found", "No existe o ya no está compartida.")
    }

    /// Logs the cause, which may name files or SQL, and answers a fixed text.
    pub fn internal(cause: impl std::fmt::Display) -> Self {
        tracing::error!(error = %cause, "internal error");
        Self::new("internal", "Error interno del servidor.")
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        Self::internal(e)
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        Self::internal(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = json!({ "code": self.code, "message": self.message });
        if !self.details.is_empty() {
            body["details"] = Value::Object(self.details.clone());
        }
        (self.status(), Json(json!({ "error": body }))).into_response()
    }
}
