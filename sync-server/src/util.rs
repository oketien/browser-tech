//! Small helpers: randomness, hashing, time, rate limits, the caller's address.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::request::Parts;
use data_encoding::{BASE64, BASE64URL_NOPAD, HEXLOWER};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::error::{ApiError, ApiResult};
use crate::AppState;

pub fn random<const N: usize>() -> [u8; N] {
  let mut b = [0u8; N];
  OsRng.fill_bytes(&mut b);
  b
}

pub fn new_id() -> String {
  uuid::Uuid::new_v4().to_string()
}

pub fn new_token(prefix: &str) -> String {
  format!("{prefix}{}", BASE64URL_NOPAD.encode(&random::<32>()))
}

pub fn sha256_hex(s: &str) -> String {
  HEXLOWER.encode(&Sha256::digest(s.as_bytes()))
}

pub fn hmac(key: &[u8], data: &[u8]) -> [u8; 32] {
  let mut m = Hmac::<Sha256>::new_from_slice(key).expect("any key length");
  m.update(data);
  m.finalize().into_bytes().into()
}

pub fn now() -> String {
  chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn unix() -> i64 {
  chrono::Utc::now().timestamp()
}

/// Base64 that must decode to between `min` and `max` bytes.
pub fn b64(field: &str, v: &str, min: usize, max: usize) -> ApiResult<Vec<u8>> {
  let b = BASE64.decode(v.trim().as_bytes()).map_err(|_| ApiError::bad(format!("{field} is not base64")))?;
  if b.len() < min || b.len() > max {
    return Err(ApiError::bad(format!("{field} has the wrong length")));
  }
  Ok(b)
}

pub fn hash_secret(secret: &[u8]) -> ApiResult<String> {
  let salt = SaltString::generate(&mut OsRng);
  Ok(Argon2::default().hash_password(secret, &salt).map_err(|e| anyhow::anyhow!("hashing: {e}"))?.to_string())
}

pub fn verify_secret(secret: &[u8], hash: &str) -> bool {
  PasswordHash::new(hash).is_ok_and(|h| Argon2::default().verify_password(secret, &h).is_ok())
}

/// Spend the same time as a real check, for accounts that do not exist.
pub fn verify_nothing(secret: &[u8]) {
  static DUMMY: once_cell_lite::Lazy = once_cell_lite::Lazy::new();
  let _ = verify_secret(secret, DUMMY.get());
}

mod once_cell_lite {
  use std::sync::OnceLock;
  pub struct Lazy(OnceLock<String>);
  impl Lazy {
    pub const fn new() -> Self {
      Self(OnceLock::new())
    }
    pub fn get(&self) -> &str {
      self.0.get_or_init(|| super::hash_secret(b"nothing").unwrap_or_default())
    }
  }
}

/// A code people read and type: XXXX-XXXX without look-alike letters.
pub fn user_code() -> String {
  const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let b = random::<8>();
  let s: String = b.iter().map(|x| ALPHABET[(*x as usize) % ALPHABET.len()] as char).collect();
  format!("{}-{}", &s[..4], &s[4..])
}

pub fn valid_email(e: &str) -> bool {
  let e = e.trim();
  e.len() <= 254 && e.split_once('@').is_some_and(|(a, b)| !a.is_empty() && b.contains('.') && !b.starts_with('.') && !b.ends_with('.')) && !e.contains(char::is_whitespace)
}

pub fn valid_kind(k: &str) -> bool {
  (1..=32).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn valid_object_id(k: &str) -> bool {
  (1..=128).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

pub fn valid_blob_id(k: &str) -> bool {
  k.len() == 64 && k.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn clean_text(s: &str, max: usize) -> String {
  s.chars().filter(|c| !c.is_control()).take(max).collect::<String>().trim().to_string()
}

/// Attempts per key in a sliding window.
#[derive(Default)]
pub struct Limiter(Mutex<HashMap<String, (u32, Instant)>>);

impl Limiter {
  /// Count one attempt; false when there were already `max` in `window`.
  pub fn hit(&self, key: &str, max: u32, window: Duration) -> bool {
    let mut m = self.0.lock();
    let now = Instant::now();
    if m.len() > 50_000 {
      m.retain(|_, (_, at)| now.duration_since(*at) < Duration::from_secs(3600));
    }
    let e = m.entry(key.to_string()).or_insert((0, now));
    if now.duration_since(e.1) >= window {
      *e = (0, now);
    }
    e.0 += 1;
    e.0 <= max
  }

  pub fn check(&self, key: &str, max: u32, window: Duration) -> ApiResult<()> {
    if self.hit(key, max, window) {
      Ok(())
    } else {
      Err(ApiError::too_many())
    }
  }

  /// Attempts counted for `key` in the current window, without adding one.
  pub fn count(&self, key: &str, window: Duration) -> u32 {
    self.0.lock().get(key).filter(|(_, at)| Instant::now().duration_since(*at) < window).map_or(0, |(n, _)| *n)
  }

  pub fn clear(&self, key: &str) {
    self.0.lock().remove(key);
  }
}

/// The caller's address, or the reverse proxy's view of it when trusted.
pub struct ClientIp(pub String);

impl FromRequestParts<AppState> for ClientIp {
  type Rejection = ApiError;
  async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
    if state.cfg.trust_proxy {
      let forwarded = parts.headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).and_then(|v| v.split(',').next()).map(|v| v.trim().to_string());
      let real = parts.headers.get("x-real-ip").and_then(|v| v.to_str().ok()).map(|v| v.trim().to_string());
      if let Some(ip) = forwarded.or(real).filter(|v| !v.is_empty()) {
        return Ok(Self(ip));
      }
    }
    let ip = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string()).unwrap_or_else(|| "local".into());
    Ok(Self(ip))
  }
}
