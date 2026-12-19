//! Errors as the app reads them: `{"error":{"code":"...","message":"..."}}`.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

#[derive(Debug)]
pub struct ApiError {
  pub status: StatusCode,
  pub code: &'static str,
  pub message: String,
  /// Extra fields beside code and message (a conflict's current object).
  pub extra: Option<Value>,
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
  pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
    Self { status, code, message: message.into(), extra: None }
  }
  pub fn bad(message: impl Into<String>) -> Self {
    Self::new(StatusCode::BAD_REQUEST, "bad_request", message)
  }
  pub fn unauthorized() -> Self {
    Self::new(StatusCode::UNAUTHORIZED, "unauthorized", "sign in again")
  }
  pub fn forbidden(message: impl Into<String>) -> Self {
    Self::new(StatusCode::FORBIDDEN, "forbidden", message)
  }
  pub fn not_found(what: &str) -> Self {
    Self::new(StatusCode::NOT_FOUND, "not_found", format!("{what} not found"))
  }
  pub fn conflict(code: &'static str, message: impl Into<String>, extra: Value) -> Self {
    Self { status: StatusCode::CONFLICT, code, message: message.into(), extra: Some(extra) }
  }
  pub fn too_many() -> Self {
    Self::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "too many attempts, wait a few minutes")
  }
}

impl From<anyhow::Error> for ApiError {
  fn from(e: anyhow::Error) -> Self {
    tracing::error!("internal error: {e:#}");
    Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", "the server could not do this")
  }
}

impl From<rusqlite::Error> for ApiError {
  fn from(e: rusqlite::Error) -> Self {
    anyhow::Error::from(e).into()
  }
}

impl IntoResponse for ApiError {
  fn into_response(self) -> Response {
    let mut error = json!({ "code": self.code, "message": self.message });
    if let (Some(Value::Object(extra)), Value::Object(e)) = (self.extra, &mut error) {
      e.extend(extra);
    }
    (self.status, Json(json!({ "error": error }))).into_response()
  }
}
