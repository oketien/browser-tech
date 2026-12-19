//! Talking to the sync server.

use std::time::Duration;

use anyhow::Result;
use once_cell::sync::Lazy;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::profiles::coded;

/// The TLS code the updater already brings (ring).
#[allow(deprecated)]
fn tls_provider() {
  let _ = rustls::crypto::ring::default_provider().install_default();
}

static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
  tls_provider();
  reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(15))
    .timeout(Duration::from_secs(300))
    .user_agent(concat!("camou-manager/", env!("CARGO_PKG_VERSION")))
    .build()
    .expect("HTTP client")
});

/// A long-lived connection for the live events: no overall timeout.
static STREAM: Lazy<reqwest::Client> = Lazy::new(|| {
  tls_provider();
  reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(15))
    .read_timeout(Duration::from_secs(70))
    .user_agent(concat!("camou-manager/", env!("CARGO_PKG_VERSION")))
    .build()
    .expect("HTTP client")
});

#[derive(Debug)]
pub enum ApiError {
  /// The server answered with an error.
  Server { code: String, message: String, extra: Value },
  /// Could not reach it.
  Network(String),
}

impl ApiError {
  pub fn code(&self) -> &str {
    match self {
      Self::Server { code, .. } => code,
      Self::Network(_) => "offline",
    }
  }
  pub fn is(&self, code: &str) -> bool {
    self.code() == code
  }
  pub fn extra(&self) -> &Value {
    match self {
      Self::Server { extra, .. } => extra,
      Self::Network(_) => &Value::Null,
    }
  }
  /// For the window: "[sync_code] message".
  pub fn into_anyhow(self) -> anyhow::Error {
    match self {
      Self::Server { code, message, .. } => coded(&format!("sync_{code}"), message),
      Self::Network(m) => coded("sync_offline", m),
    }
  }
}

impl std::fmt::Display for ApiError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    match self {
      Self::Server { code, message, .. } => write!(f, "[sync_{code}] {message}"),
      Self::Network(m) => write!(f, "[sync_offline] {m}"),
    }
  }
}

impl std::error::Error for ApiError {}

pub type ApiResult<T> = std::result::Result<T, ApiError>;

/// http(s)://host[:port] without a trailing slash or path.
pub fn normalize_server(input: &str) -> Result<String> {
  let mut s = input.trim().trim_end_matches('/').to_string();
  if !s.contains("://") {
    s = format!("https://{s}");
  }
  let u = url::Url::parse(&s).map_err(|_| coded("bad_request", "the server address is not valid"))?;
  if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none_or(str::is_empty) {
    return Err(coded("bad_request", "the server address must start with https:// or http://"));
  }
  let mut out = format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""));
  if let Some(p) = u.port() {
    out.push_str(&format!(":{p}"));
  }
  let path = u.path().trim_end_matches('/');
  if !path.is_empty() && path != "/" {
    out.push_str(path);
  }
  Ok(out)
}

/// Plain HTTP is only for this computer or the local network.
pub fn is_insecure_remote(server: &str) -> bool {
  let Ok(u) = url::Url::parse(server) else { return false };
  if u.scheme() != "http" {
    return false;
  }
  match u.host() {
    Some(url::Host::Domain(d)) => !(d == "localhost" || d.ends_with(".local") || d.ends_with(".lan") || d.ends_with(".home.arpa")),
    Some(url::Host::Ipv4(ip)) => !(ip.is_loopback() || ip.is_private() || ip.is_link_local()),
    Some(url::Host::Ipv6(ip)) => !(ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00),
    None => true,
  }
}

#[derive(Clone)]
pub struct Api {
  pub server: String,
  pub token: Option<String>,
}

impl Api {
  pub fn new(server: &str, token: Option<String>) -> Self {
    Self { server: server.trim_end_matches('/').to_string(), token }
  }

  fn url(&self, path: &str) -> String {
    format!("{}/api/v1{path}", self.server)
  }

  fn request(&self, method: Method, path: &str) -> reqwest::RequestBuilder {
    let mut r = HTTP.request(method, self.url(path));
    if let Some(t) = &self.token {
      r = r.bearer_auth(t);
    }
    r
  }

  async fn finish(res: std::result::Result<reqwest::Response, reqwest::Error>) -> ApiResult<reqwest::Response> {
    let res = res.map_err(|e| ApiError::Network(network_message(&e)))?;
    let status = res.status();
    if status.is_success() {
      return Ok(res);
    }
    let body: Value = res.json().await.unwrap_or(Value::Null);
    let e = &body["error"];
    let code = e["code"].as_str().map(str::to_string).unwrap_or_else(|| match status {
      StatusCode::NOT_FOUND => "not_found".into(),
      StatusCode::UNAUTHORIZED => "unauthorized".into(),
      s if s.is_server_error() => "server".into(),
      _ => "http".into(),
    });
    let message = e["message"].as_str().map(str::to_string).unwrap_or_else(|| format!("the server answered {status}"));
    Err(ApiError::Server { code, message, extra: e.clone() })
  }

  pub async fn call(&self, method: Method, path: &str, body: Option<Value>) -> ApiResult<Value> {
    let mut r = self.request(method, path);
    if let Some(b) = body {
      r = r.json(&b);
    }
    let res = Self::finish(r.send().await).await?;
    res.json::<Value>().await.map_err(|e| ApiError::Network(format!("unreadable answer: {e}")))
  }

  pub async fn get(&self, path: &str) -> ApiResult<Value> {
    self.call(Method::GET, path, None).await
  }

  pub async fn post(&self, path: &str, body: Value) -> ApiResult<Value> {
    self.call(Method::POST, path, Some(body)).await
  }

  pub async fn put(&self, path: &str, body: Value) -> ApiResult<Value> {
    self.call(Method::PUT, path, Some(body)).await
  }

  pub async fn delete(&self, path: &str) -> ApiResult<Value> {
    self.call(Method::DELETE, path, None).await
  }

  pub async fn put_bytes(&self, path: &str, bytes: Vec<u8>) -> ApiResult<()> {
    let r = self.request(Method::PUT, path).header("content-type", "application/octet-stream").body(bytes);
    Self::finish(r.send().await).await?;
    Ok(())
  }

  pub async fn get_bytes(&self, path: &str) -> ApiResult<Vec<u8>> {
    let res = Self::finish(self.request(Method::GET, path).send().await).await?;
    Ok(res.bytes().await.map_err(|e| ApiError::Network(network_message(&e)))?.to_vec())
  }

  /// The live events: Server-Sent Events, one JSON per message.
  pub async fn events(&self) -> ApiResult<reqwest::Response> {
    let mut r = STREAM.get(self.url("/events")).header("accept", "text/event-stream");
    if let Some(t) = &self.token {
      r = r.bearer_auth(t);
    }
    Self::finish(r.send().await).await
  }

  pub async fn info(&self) -> ApiResult<Value> {
    let v = self.get("/info").await?;
    if v["server"] != json!("camou-sync") {
      return Err(ApiError::Server {
        code: "not_sync_server".into(),
        message: "this address is not a Camou Sync server".into(),
        extra: Value::Null,
      });
    }
    Ok(v)
  }
}

fn network_message(e: &reqwest::Error) -> String {
  if e.is_timeout() {
    "the server did not answer in time".into()
  } else if e.is_connect() {
    "could not connect to the server".into()
  } else {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(x) = src {
      s = format!("{s}: {x}");
      src = x.source();
    }
    s
  }
}

/// This computer's name, for the device list.
pub fn device() -> Value {
  let name = sysinfo::System::host_name().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| "Camou Manager".into());
  json!({ "name": name, "os": std::env::consts::OS })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn server_addresses() {
    assert_eq!(normalize_server("sync.example.com").unwrap(), "https://sync.example.com");
    assert_eq!(normalize_server(" http://10.0.0.5:8787/ ").unwrap(), "http://10.0.0.5:8787");
    assert_eq!(normalize_server("https://ex.com/camou/").unwrap(), "https://ex.com/camou");
    assert!(normalize_server("ftp://x").is_err());
    assert!(is_insecure_remote("http://sync.example.com"));
    assert!(is_insecure_remote("http://8.8.8.8:8787"));
    assert!(!is_insecure_remote("http://192.168.1.4:8787"));
    assert!(!is_insecure_remote("http://localhost:8787"));
    assert!(!is_insecure_remote("https://sync.example.com"));
  }
}
