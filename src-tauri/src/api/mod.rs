//! The local API (group I): an HTTP server on 127.0.0.1 that scripts, the
//! SDKs and (later) AI agents use to manage profiles and to get the address
//! that drives a running one with Playwright or Puppeteer.
//!
//! It is off until the user turns it on. Every request needs the token; a
//! request from a web page (it carries an Origin) or for another host name
//! (DNS rebinding) is refused before the token is even looked at. While it
//! runs, `<data>/api.json` says where it is, for the SDKs to find.

mod mcp;
pub(crate) mod routes;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Json;
use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::Emitter;
use tokio::sync::oneshot;

use crate::{logging, paths, settings};

pub const STATUS_EVENT: &str = "api://status";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
  pub running: bool,
  pub port: u16,
  pub url: String,
  /// Why it is not running although it is turned on (the port is taken).
  pub error: Option<String>,
  pub requests: u64,
}

struct Running {
  port: u16,
  token: String,
  stop: oneshot::Sender<()>,
  /// Resolves once the server has let go of its port.
  stopped: oneshot::Receiver<()>,
}

static STATUS: Lazy<RwLock<Status>> = Lazy::new(|| RwLock::new(Status::default()));
static RUNNING: Lazy<Mutex<Option<Running>>> = Lazy::new(|| Mutex::new(None));
/// One apply at a time: a settings change while the server starts waits for it.
static APPLYING: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));
static REQUESTS: AtomicU64 = AtomicU64::new(0);

pub struct Ctx {
  pub port: u16,
  token: String,
}

pub fn status() -> Status {
  let mut s = STATUS.read().clone();
  s.requests = REQUESTS.load(Ordering::Relaxed);
  s
}

/// Start, stop or move the server to match the settings. Called at startup and
/// whenever the API settings change.
pub fn apply() {
  tauri::async_runtime::spawn(async {
    apply_now().await;
  });
}

pub fn new_token() -> String {
  data_encoding::BASE64URL_NOPAD.encode(&crate::profiles::secure::random_bytes::<32>())
}

/// A new token: scripts that use the old one stop working.
pub fn regenerate_token() -> anyhow::Result<settings::Settings> {
  let (_, after) = settings::update(json!({ "apiToken": new_token() }))?;
  if let Some(app) = crate::profiles::app() {
    let _ = app.emit(crate::commands::SETTINGS_EVENT, &after);
  }
  apply();
  Ok(after)
}

async fn apply_now() {
  let _one = APPLYING.lock().await;
  let mut s = settings::get();
  if s.api_enabled && s.api_token.trim().is_empty() {
    match settings::update(json!({ "apiToken": new_token() })) {
      Ok((_, after)) => {
        if let Some(app) = crate::profiles::app() {
          let _ = app.emit(crate::commands::SETTINGS_EVENT, &after);
        }
        s = after;
      }
      Err(e) => tracing::warn!("could not save a new API token: {e:#}"),
    }
  }
  let same = RUNNING.lock().as_ref().is_some_and(|r| r.port == s.api_port && r.token == s.api_token);
  if s.api_enabled && same {
    return;
  }
  if let Some(stopped) = stop_now() {
    // The new server may want the same port: wait until the old one closed it.
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), stopped).await;
  }
  if !s.api_enabled {
    set_status(Status::default());
    return;
  }
  let port = s.api_port;
  let mut tries = 0;
  let listener = loop {
    match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
      Ok(l) => break l,
      // A port just let go of can take a moment to be free again.
      Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 10 => {
        tries += 1;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
      }
      Err(e) => {
        tracing::warn!(port, "the API could not listen: {e}");
        set_status(Status { port, error: Some(e.to_string()), ..Default::default() });
        return;
      }
    }
  };
  let ctx = Arc::new(Ctx { port, token: s.api_token.clone() });
  let app = routes::router(ctx.clone()).layer(middleware::from_fn_with_state(ctx, guard));
  let (stop, stop_rx) = oneshot::channel::<()>();
  let (done, stopped) = oneshot::channel::<()>();
  tauri::async_runtime::spawn(async move {
    // On the stop signal the server drops its listener at once, then lets
    // requests already running finish.
    let served = axum::serve(listener, app).with_graceful_shutdown(async {
      let _ = stop_rx.await;
    });
    if let Err(e) = served.await {
      tracing::warn!("the API stopped: {e}");
    }
    let _ = done.send(());
  });
  *RUNNING.lock() = Some(Running { port, token: s.api_token.clone(), stop, stopped });
  let url = format!("http://127.0.0.1:{port}");
  write_discovery(&url, port, &s.api_token);
  tracing::info!(port, "local API listening");
  set_status(Status { running: true, port, url, ..Default::default() });
}

/// Stops the server; the receiver resolves once it no longer listens.
fn stop_now() -> Option<oneshot::Receiver<()>> {
  let _ = std::fs::remove_file(discovery_file());
  let r = RUNNING.lock().take()?;
  let _ = r.stop.send(());
  tracing::info!(port = r.port, "local API stopped");
  Some(r.stopped)
}

/// The app is quitting.
pub fn shutdown() {
  stop_now();
}

fn set_status(s: Status) {
  *STATUS.write() = s;
  if let Some(app) = crate::profiles::app() {
    let _ = app.emit(STATUS_EVENT, status());
  }
}

pub fn discovery_file() -> std::path::PathBuf {
  paths::get().root.join("api.json")
}

/// Where the SDKs look for the server: readable by this user only.
fn write_discovery(url: &str, port: u16, token: &str) {
  let body = json!({
    "url": url,
    "port": port,
    "token": token,
    "pid": std::process::id(),
    "version": env!("CARGO_PKG_VERSION"),
  });
  let file = discovery_file();
  let tmp = file.with_extension("json.tmp");
  let written = (|| -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
      use std::os::unix::fs::OpenOptionsExt;
      o.mode(0o600);
    }
    use std::io::Write;
    let mut f = o.open(&tmp)?;
    f.write_all(serde_json::to_string_pretty(&body).unwrap_or_default().as_bytes())?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, &file)
  })();
  if let Err(e) = written {
    tracing::warn!("could not write {}: {e}", file.display());
  }
}

/* ------------------------------------------------------------ the guard */

/// Equal in time whatever the first difference: the token is not guessed a
/// character at a time.
fn same_secret(a: &str, b: &str) -> bool {
  let (a, b) = (a.as_bytes(), b.as_bytes());
  let mut diff = a.len() ^ b.len();
  for i in 0..a.len().max(b.len()) {
    diff |= (a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0)) as usize;
  }
  diff == 0
}

fn host_ok(headers: &HeaderMap, port: u16) -> bool {
  let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok()) else { return false };
  [format!("127.0.0.1:{port}"), format!("localhost:{port}"), format!("[::1]:{port}")].iter().any(|h| h.eq_ignore_ascii_case(host))
}

fn token_of<'a>(headers: &'a HeaderMap, query: Option<&'a str>) -> Option<&'a str> {
  if let Some(v) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
    let v = v.trim();
    return Some(v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")).unwrap_or(v).trim());
  }
  if let Some(v) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
    return Some(v.trim());
  }
  query?.split('&').find_map(|kv| kv.strip_prefix("token="))
}

async fn guard(State(ctx): State<Arc<Ctx>>, req: Request, next: Next) -> Response {
  let headers = req.headers();
  if !host_ok(headers, ctx.port) {
    return ApiError::new(StatusCode::FORBIDDEN, "forbidden", "unexpected Host header").into_response();
  }
  if headers.contains_key(header::ORIGIN) {
    return ApiError::new(StatusCode::FORBIDDEN, "forbidden", "web pages may not use the local API").into_response();
  }
  if !token_of(headers, req.uri().query()).is_some_and(|t| same_secret(t, &ctx.token)) {
    return ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "a valid API token is required").into_response();
  }
  REQUESTS.fetch_add(1, Ordering::Relaxed);
  let method = req.method().clone();
  let path = req.uri().path().to_string();
  let res = next.run(req).await;
  tracing::info!(target: "api", "{method} {path} -> {}", res.status().as_u16());
  res
}

/* ------------------------------------------------------------ errors */

#[derive(Debug)]
pub struct ApiError {
  status: StatusCode,
  pub(crate) code: String,
  pub(crate) message: String,
}

impl ApiError {
  pub fn new(status: StatusCode, code: &str, message: impl Into<String>) -> Self {
    Self { status, code: code.into(), message: message.into() }
  }
  pub fn bad(message: impl Into<String>) -> Self {
    Self::new(StatusCode::BAD_REQUEST, "bad_request", message)
  }
}

/// "[code] message", as the app's errors carry their code.
pub fn split_code(text: &str) -> (String, String) {
  if let Some(rest) = text.strip_prefix('[') {
    if let Some((code, msg)) = rest.split_once("] ") {
      if !code.is_empty() && code.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
        return (code.to_string(), msg.to_string());
      }
    }
  }
  ("error".to_string(), text.to_string())
}

/// The HTTP status of an app or engine error code: 4xx for what the caller can
/// fix or wait out, 5xx only for failures of the app or of what it depends on.
pub fn status_of(code: &str) -> StatusCode {
  match code {
    // The caller's input: the engine's bad_cookie, bad_cookies, bad_archive, bad_file, …
    "bad_request" | "fingerprint" | "proxy" | "proxy_auth" | "proxy_missing" | "share_link" | "share_key" => StatusCode::BAD_REQUEST,
    c if c.starts_with("bad_") => StatusCode::BAD_REQUEST,
    "unauthorized" => StatusCode::UNAUTHORIZED,
    "forbidden" | "team_forbidden" | "sync_forbidden" | "sync_team_forbidden" | "wrong_password" | "password_required" => StatusCode::FORBIDDEN,
    "not_found" | "team_gone" => StatusCode::NOT_FOUND,
    "running" | "busy" | "exists" | "not_running" | "agent_busy" | "stale_ref" => StatusCode::CONFLICT,
    // An agent's question already settled; a profile nobody has taken over.
    "question_gone" | "not_held" => StatusCode::CONFLICT,
    "too_large" => StatusCode::PAYLOAD_TOO_LARGE,
    // The launch guard: the profile has no proxy or VPN. Not worth a retry
    // until its proxy or the setting changes (409 is for "wait and retry").
    "no_proxy" => StatusCode::PRECONDITION_FAILED,
    // Open on another device (sync), or locked by its password here.
    "locked" | "sync_locked" | "vault_locked" => StatusCode::LOCKED,
    "unsupported" | "unsupported_os" => StatusCode::NOT_IMPLEMENTED,
    // Something the app talks to failed: the profile's proxy, a server.
    "proxy_down" | "proxy_dns" | "network" | "http" | "provider" => StatusCode::BAD_GATEWAY,
    // The app cannot do it now: no (or a damaged) browser build, the engine down, …
    "no_build" | "damaged" | "engine_stopped" | "disk_full" | "sync_offline" | "not_installed" | "tool_missing" => StatusCode::SERVICE_UNAVAILABLE,
    "timeout" => StatusCode::GATEWAY_TIMEOUT,
    _ => StatusCode::INTERNAL_SERVER_ERROR,
  }
}

/// Some codes carry only a name in their message, which the window words
/// in its language ("The proxy {{message}} does not answer"); a script
/// reading the API gets the whole sentence.
fn explain(code: &str, message: String) -> String {
  match code {
    "proxy_down" => format!("the proxy {message} does not answer; check it, then open the profile again"),
    "proxy_dns" => format!("the proxy host {message} cannot be found"),
    "sync_locked" => format!("the profile is open on {message}; close it there first"),
    _ => message,
  }
}

impl ApiError {
  /// An error with its app or engine code: the status follows the code.
  pub fn coded(code: impl Into<String>, message: impl Into<String>) -> Self {
    let code = code.into();
    let message = explain(&code, message.into());
    Self { status: status_of(&code), code, message }
  }
}

impl From<anyhow::Error> for ApiError {
  fn from(e: anyhow::Error) -> Self {
    let (code, message) = split_code(&format!("{e:#}"));
    Self::coded(code, message)
  }
}

impl From<String> for ApiError {
  fn from(e: String) -> Self {
    let (code, message) = split_code(&e);
    Self::coded(code, message)
  }
}

/// An engine call's (code, message).
impl From<(String, String)> for ApiError {
  fn from((code, message): (String, String)) -> Self {
    Self::coded(code, message)
  }
}

impl IntoResponse for ApiError {
  fn into_response(self) -> Response {
    let body = json!({ "error": { "code": self.code, "message": logging::redact(&self.message) } });
    (self.status, Json(body)).into_response()
  }
}

pub type ApiResult = Result<Json<Value>, ApiError>;

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn tokens_compare_whole() {
    assert!(same_secret("abc", "abc"));
    assert!(!same_secret("abc", "abd"));
    assert!(!same_secret("abc", "abcd"));
    assert!(!same_secret("", "a"));
  }

  #[test]
  fn hosts_and_tokens() {
    let mut h = HeaderMap::new();
    h.insert(header::HOST, "127.0.0.1:50325".parse().unwrap());
    assert!(host_ok(&h, 50325));
    assert!(!host_ok(&h, 50326));
    h.insert(header::HOST, "evil.example:50325".parse().unwrap());
    assert!(!host_ok(&h, 50325));
    h.insert(header::AUTHORIZATION, "Bearer xyz".parse().unwrap());
    assert_eq!(token_of(&h, None), Some("xyz"));
    let empty = HeaderMap::new();
    assert_eq!(token_of(&empty, Some("a=1&token=t0k")), Some("t0k"));
    assert_eq!(token_of(&empty, None), None);
  }

  #[test]
  fn codes_become_statuses() {
    let e: ApiError = anyhow::anyhow!("[not_found] no profile x").into();
    assert_eq!(e.status, StatusCode::NOT_FOUND);
    assert_eq!(e.message, "no profile x");
    let e: ApiError = "plain failure".to_string().into();
    assert_eq!((e.status, e.code.as_str()), (StatusCode::INTERNAL_SERVER_ERROR, "error"));
    assert_eq!(split_code("[Weird] x").0, "error");
  }

  #[test]
  fn client_mistakes_and_upstream_failures_are_not_server_errors() {
    // The engine's codes for unreadable input: the caller's mistake.
    for code in ["bad_cookie", "bad_cookies", "bad_archive", "bad_file", "bad_request"] {
      assert_eq!(status_of(code), StatusCode::BAD_REQUEST, "{code}");
    }
    let e: ApiError = ("bad_cookies".to_string(), "no cookies found".to_string()).into();
    assert_eq!((e.status, e.code.as_str()), (StatusCode::BAD_REQUEST, "bad_cookies"));
    // Open on another device: wait or pick another profile.
    let e: ApiError = anyhow::anyhow!("[sync_locked] Office PC (Alice)").into();
    assert_eq!((e.status, e.code.as_str()), (StatusCode::LOCKED, "sync_locked"));
    assert_eq!(e.message, "the profile is open on Office PC (Alice); close it there first");
    assert_eq!(status_of("sync_offline"), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(status_of("sync_forbidden"), StatusCode::FORBIDDEN);
    assert_eq!(status_of("sync_team_forbidden"), StatusCode::FORBIDDEN);
    // The profile's proxy is down: a bad gateway, with a whole sentence.
    let e: ApiError = anyhow::anyhow!("[proxy_down] 127.0.0.1:43411").into();
    assert_eq!((e.status, e.code.as_str()), (StatusCode::BAD_GATEWAY, "proxy_down"));
    assert_eq!(e.message, "the proxy 127.0.0.1:43411 does not answer; check it, then open the profile again");
    let e: ApiError = anyhow::anyhow!("[proxy_dns] nowhere.invalid:1080").into();
    assert_eq!((e.status, e.message.as_str()), (StatusCode::BAD_GATEWAY, "the proxy host nowhere.invalid:1080 cannot be found"));
    assert_eq!(status_of("agent_busy"), StatusCode::CONFLICT);
    assert_eq!(status_of("question_gone"), StatusCode::CONFLICT);
    assert_eq!(status_of("no_proxy"), StatusCode::PRECONDITION_FAILED);
    assert_eq!(status_of("timeout"), StatusCode::GATEWAY_TIMEOUT);
    // Other codes keep their message as it is.
    let e: ApiError = anyhow::anyhow!("[busy] the profile is starting or closing").into();
    assert_eq!((e.status, e.message.as_str()), (StatusCode::CONFLICT, "the profile is starting or closing"));
  }
}
