//! Accounts, devices and sign-in.
//!
//! The app derives two keys from the password with Argon2id: one to sign in
//! (sent here, stored only as an Argon2 hash) and one that encrypts the
//! account's private key (never sent). The private key unwraps the keys of
//! the spaces. A new device can also sign in by a code another signed-in
//! device approves; that device hands over the private key sealed to a key
//! only the new device holds.

use std::time::Duration;

use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::util::{self, b64, ClientIp};
use crate::AppState;

const DEVICE_CODE_TTL: i64 = 600;
const MINUTE: Duration = Duration::from_secs(60);
/// Wrong passwords per email before sign-in pauses for that email.
const MAX_FAILS: u32 = 10;
const FAIL_WINDOW: Duration = Duration::from_secs(900);

/* ------------------------------------------------------------ session */

#[derive(Debug, Clone)]
pub struct Session {
  pub id: String,
  pub user_id: String,
  pub device_name: String,
  pub is_admin: bool,
}

impl FromRequestParts<AppState> for Session {
  type Rejection = ApiError;
  async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
    let header = parts.headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    let token = header.strip_prefix("Bearer ").unwrap_or("").trim().to_string();
    if !token.starts_with("cs_") {
      return Err(ApiError::unauthorized());
    }
    let ip = ClientIp::from_request_parts(parts, state).await?.0;
    let hash = util::sha256_hex(&token);
    state
      .db
      .call(move |c| {
        let row = c
          .query_row(
            "SELECT s.id, s.user_id, s.device_name, u.is_admin, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?1",
            [&hash],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, bool>(3)?, r.get::<_, bool>(4)?)),
          )
          .optional()?;
        let Some((id, user_id, device_name, is_admin, disabled)) = row else {
          return Err(ApiError::unauthorized());
        };
        if disabled {
          return Err(ApiError::new(StatusCode::FORBIDDEN, "account_disabled", "this account was turned off by the server's admin"));
        }
        let stale = (chrono::Utc::now() - chrono::Duration::seconds(60)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        c.execute("UPDATE sessions SET last_seen = ?1, last_ip = ?2 WHERE id = ?3 AND (last_seen < ?4 OR last_ip <> ?2)", params![util::now(), ip, id, stale])?;
        Ok(Session { id, user_id, device_name, is_admin })
      })
      .await
  }
}

/* ------------------------------------------------------------ shapes */

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Device {
  pub name: String,
  pub os: String,
}

impl Device {
  fn clean(&self) -> (String, String) {
    let name = util::clean_text(&self.name, 80);
    (if name.is_empty() { "Unknown device".into() } else { name }, util::clean_text(&self.os, 20))
  }
}

/// What the device needs to unlock: the private key sealed with the key
/// from the password, the KDF settings and the salt.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSecret {
  pub auth_key: String,
  pub salt: String,
  pub kdf: Value,
  pub private_key: String,
}

fn check_kdf(kdf: &Value) -> ApiResult<String> {
  let alg = kdf.get("alg").and_then(Value::as_str).unwrap_or("");
  let m = kdf.get("m").and_then(Value::as_u64).unwrap_or(0);
  let t = kdf.get("t").and_then(Value::as_u64).unwrap_or(0);
  let p = kdf.get("p").and_then(Value::as_u64).unwrap_or(0);
  if alg != "argon2id" || !(19_456..=1_048_576).contains(&m) || !(1..=10).contains(&t) || !(1..=8).contains(&p) {
    return Err(ApiError::bad("unsupported key derivation settings"));
  }
  Ok(json!({ "alg": alg, "m": m, "t": t, "p": p }).to_string())
}

pub fn default_kdf() -> Value {
  json!({ "alg": "argon2id", "m": 65536, "t": 3, "p": 1 })
}

fn user_json(c: &Connection, user_id: &str) -> ApiResult<Value> {
  Ok(c.query_row("SELECT id, email, name, is_admin, created_at FROM users WHERE id = ?1", [user_id], |r| {
    Ok(json!({ "id": r.get::<_, String>(0)?, "email": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?, "isAdmin": r.get::<_, bool>(3)?, "createdAt": r.get::<_, String>(4)? }))
  })?)
}

fn keys_json(c: &Connection, user_id: &str) -> ApiResult<Value> {
  Ok(c.query_row("SELECT public_key, private_key, salt, kdf FROM users WHERE id = ?1", [user_id], |r| {
    Ok(json!({
      "publicKey": r.get::<_, String>(0)?,
      "privateKey": r.get::<_, String>(1)?,
      "salt": r.get::<_, String>(2)?,
      "kdf": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or(Value::Null),
    }))
  })?)
}

fn new_session(c: &Connection, user_id: &str, device: &Device, ip: &str) -> ApiResult<(String, String)> {
  let (name, os) = device.clean();
  let token = util::new_token("cs_");
  let id = util::new_id();
  let now = util::now();
  c.execute(
    "INSERT INTO sessions (id, user_id, token_hash, device_name, device_os, created_at, last_seen, last_ip) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
    params![id, user_id, util::sha256_hex(&token), name, os, now, ip],
  )?;
  Ok((token, id))
}

pub fn signup_mode(c: &Connection, default: &str) -> ApiResult<String> {
  let users: i64 = c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
  if users == 0 {
    return Ok("first".into());
  }
  Ok(db::meta_get(c, "signup")?.unwrap_or_else(|| default.to_string()))
}

/* ------------------------------------------------------------ info */

pub async fn info(State(s): State<AppState>) -> ApiResult<Json<Value>> {
  let default = s.cfg.signup.clone();
  let mode = s.db.call(move |c| signup_mode(c, &default)).await?;
  Ok(Json(json!({
    "server": "camou-sync",
    "version": env!("CARGO_PKG_VERSION"),
    "protocol": 1,
    "signup": if mode == "first" { "open" } else { mode.as_str() },
    "firstUser": mode == "first",
    "quotaBytes": s.cfg.quota_bytes,
    "maxBlobBytes": s.cfg.max_blob_bytes,
    "maxObjectBytes": s.cfg.max_object_bytes,
  })))
}

#[derive(Deserialize)]
pub struct EmailIn {
  email: String,
}

/// The salt and KDF settings to derive the sign-in key. Unknown emails get
/// a made-up salt that stays the same, so this does not tell who has an account.
pub async fn prelogin(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<EmailIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("pre:{ip}"), 60, MINUTE)?;
  let email = b.email.trim().to_lowercase();
  let fake_salt = data_encoding::BASE64.encode(&util::hmac(&s.secret, format!("salt:{email}").as_bytes())[..16]);
  let found = s
    .db
    .call(move |c| Ok(c.query_row("SELECT salt, kdf FROM users WHERE email = ?1", [&email], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).optional()?))
    .await?;
  Ok(Json(match found {
    Some((salt, kdf)) => json!({ "salt": salt, "kdf": serde_json::from_str::<Value>(&kdf).unwrap_or_else(|_| default_kdf()) }),
    None => json!({ "salt": fake_salt, "kdf": default_kdf() }),
  }))
}

/* ------------------------------------------------------------ register */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterIn {
  email: String,
  #[serde(default)]
  name: String,
  #[serde(flatten)]
  secret: NewSecret,
  public_key: String,
  recovery_auth: String,
  recovery_key: String,
  #[serde(default)]
  invite: String,
  #[serde(default)]
  device: Device,
  /// The personal space's key, sealed to the account's public key.
  space_key: String,
}

pub async fn register(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<RegisterIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("reg:{ip}"), 10, Duration::from_secs(3600))?;
  let email = b.email.trim().to_lowercase();
  if !util::valid_email(&email) {
    return Err(ApiError::bad("enter a valid email"));
  }
  let name = {
    let n = util::clean_text(&b.name, 80);
    if n.is_empty() { email.split('@').next().unwrap_or("").to_string() } else { n }
  };
  let auth = b64("authKey", &b.secret.auth_key, 32, 32)?;
  b64("salt", &b.secret.salt, 16, 64)?;
  let kdf = check_kdf(&b.secret.kdf)?;
  b64("publicKey", &b.public_key, 32, 32)?;
  b64("privateKey", &b.secret.private_key, 40, 512)?;
  let recovery = b64("recoveryAuth", &b.recovery_auth, 32, 32)?;
  b64("recoveryKey", &b.recovery_key, 40, 512)?;
  b64("spaceKey", &b.space_key, 40, 512)?;
  let auth_hash = util::hash_secret(&auth)?;
  let recovery_hash = util::hash_secret(&recovery)?;
  let default = s.cfg.signup.clone();
  let out = s
    .db
    .call(move |c| {
      let tx = c.transaction()?;
      let mode = signup_mode(&tx, &default)?;
      let mut invite_id = None;
      match mode.as_str() {
        "first" | "open" => {}
        "invite" => {
          let code = b.invite.trim().to_lowercase();
          if code.is_empty() {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "invite_required", "this server needs an invite code to sign up"));
          }
          let found: Option<(String, i64, Option<String>)> = tx
            .query_row("SELECT id, expires_at, used_by FROM invites WHERE code_hash = ?1", [util::sha256_hex(&code)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
          match found {
            Some((id, expires, None)) if expires > util::unix() => invite_id = Some(id),
            _ => return Err(ApiError::new(StatusCode::FORBIDDEN, "invite_invalid", "the invite code is wrong, used or expired")),
          }
        }
        _ => return Err(ApiError::new(StatusCode::FORBIDDEN, "signup_closed", "this server does not take new accounts")),
      }
      let taken: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM users WHERE email = ?1)", [&email], |r| r.get(0))?;
      if taken {
        return Err(ApiError::new(StatusCode::CONFLICT, "email_taken", "an account with this email already exists"));
      }
      let user_id = util::new_id();
      let now = util::now();
      tx.execute(
        "INSERT INTO users (id, email, name, auth_hash, salt, kdf, public_key, private_key, recovery_hash, recovery_key, is_admin, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
        params![user_id, email, name, auth_hash, b.secret.salt.trim(), kdf, b.public_key.trim(), b.secret.private_key.trim(), recovery_hash, b.recovery_key.trim(), mode == "first", now],
      )?;
      if let Some(id) = invite_id {
        tx.execute("UPDATE invites SET used_by = ?1 WHERE id = ?2", params![user_id, id])?;
      }
      let space_id = util::new_id();
      tx.execute("INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?1, 'personal', '', ?2, ?3)", params![space_id, user_id, now])?;
      tx.execute("INSERT INTO members (space_id, user_id, role, added_at, added_by) VALUES (?1, ?2, 'owner', ?3, ?2)", params![space_id, user_id, now])?;
      tx.execute("INSERT INTO space_keys (space_id, key_version, user_id, wrapped) VALUES (?1, 1, ?2, ?3)", params![space_id, user_id, b.space_key.trim()])?;
      let (token, session_id) = new_session(&tx, &user_id, &b.device, &ip)?;
      let user = user_json(&tx, &user_id)?;
      tx.commit()?;
      tracing::info!(user = %user_id, "account created");
      Ok(json!({ "token": token, "sessionId": session_id, "user": user }))
    })
    .await?;
  Ok(Json(out))
}

/* ------------------------------------------------------------ login */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginIn {
  email: String,
  auth_key: String,
  #[serde(default)]
  device: Device,
}

pub async fn login(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<LoginIn>) -> ApiResult<Json<Value>> {
  let email = b.email.trim().to_lowercase();
  s.limiter.check(&format!("login-ip:{ip}"), 30, Duration::from_secs(600))?;
  let fails = format!("login-fail:{email}");
  if s.limiter.count(&fails, FAIL_WINDOW) >= MAX_FAILS {
    return Err(ApiError::too_many());
  }
  let auth = b64("authKey", &b.auth_key, 32, 32)?;
  let state = s.clone();
  let out = s
    .db
    .call(move |c| {
      let row: Option<(String, String, bool)> =
        c.query_row("SELECT id, auth_hash, disabled FROM users WHERE email = ?1", [&email], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
      let Some((user_id, hash, disabled)) = row else {
        util::verify_nothing(&auth);
        state.limiter.hit(&fails, MAX_FAILS, FAIL_WINDOW);
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "wrong_login", "the email or password is wrong"));
      };
      if !util::verify_secret(&auth, &hash) {
        state.limiter.hit(&fails, MAX_FAILS, FAIL_WINDOW);
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "wrong_login", "the email or password is wrong"));
      }
      if disabled {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "account_disabled", "this account was turned off by the server's admin"));
      }
      state.limiter.clear(&fails);
      let (token, session_id) = new_session(c, &user_id, &b.device, &ip)?;
      Ok(json!({ "token": token, "sessionId": session_id, "user": user_json(c, &user_id)?, "keys": keys_json(c, &user_id)? }))
    })
    .await?;
  Ok(Json(out))
}

pub async fn logout(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  s.db.call(move |c| Ok(c.execute("DELETE FROM sessions WHERE id = ?1", [&me.id])?)).await?;
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ recovery */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverIn {
  email: String,
  recovery_auth: String,
  /// Only to read the private key with the recovery code, before setting a password.
  #[serde(default)]
  check_only: bool,
  new: Option<NewSecret>,
  /// A new recovery code's proof and sealed key: the used code stops working.
  #[serde(default)]
  new_recovery_auth: Option<String>,
  #[serde(default)]
  new_recovery_key: Option<String>,
  #[serde(default)]
  device: Device,
}

/// Sign in with the recovery code to set a new password. Every other device
/// is signed out, and a new recovery code can replace the used one.
pub async fn recover(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<RecoverIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("recover:{ip}"), 10, Duration::from_secs(900))?;
  let email = b.email.trim().to_lowercase();
  s.limiter.check(&format!("recover-mail:{email}"), 10, Duration::from_secs(3600))?;
  let proof = b64("recoveryAuth", &b.recovery_auth, 32, 32)?;
  let new = match (&b.new, b.check_only) {
    (Some(n), false) => {
      let auth = b64("authKey", &n.auth_key, 32, 32)?;
      b64("salt", &n.salt, 16, 64)?;
      b64("privateKey", &n.private_key, 40, 512)?;
      let next = match (&b.new_recovery_auth, &b.new_recovery_key) {
        (Some(a), Some(k)) => {
          let a = b64("newRecoveryAuth", a, 32, 32)?;
          b64("newRecoveryKey", k, 40, 512)?;
          Some((util::hash_secret(&a)?, k.trim().to_string()))
        }
        (None, None) => None,
        _ => return Err(ApiError::bad("send both parts of the new recovery code")),
      };
      Some((util::hash_secret(&auth)?, n.salt.trim().to_string(), check_kdf(&n.kdf)?, n.private_key.trim().to_string(), next))
    }
    (_, true) => None,
    (None, false) => return Err(ApiError::bad("the new password is missing")),
  };
  let out = s
    .db
    .call(move |c| {
      let row: Option<(String, String, String)> =
        c.query_row("SELECT id, recovery_hash, recovery_key FROM users WHERE email = ?1", [&email], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
      let Some((user_id, hash, recovery_key)) = row.filter(|(_, h, _)| util::verify_secret(&proof, h)).or_else(|| {
        util::verify_nothing(&proof);
        None
      }) else {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "wrong_recovery", "the email or recovery code is wrong"));
      };
      let _ = hash;
      let Some((auth_hash, salt, kdf, private_key, next)) = new else {
        return Ok(json!({ "recoveryKey": recovery_key }));
      };
      let tx = c.transaction()?;
      tx.execute(
        "UPDATE users SET auth_hash = ?1, salt = ?2, kdf = ?3, private_key = ?4, updated_at = ?5 WHERE id = ?6",
        params![auth_hash, salt, kdf, private_key, util::now(), user_id],
      )?;
      let rotated = next.is_some();
      if let Some((recovery_hash, recovery_key)) = next {
        tx.execute("UPDATE users SET recovery_hash = ?1, recovery_key = ?2 WHERE id = ?3", params![recovery_hash, recovery_key, user_id])?;
      }
      tx.execute("DELETE FROM sessions WHERE user_id = ?1", [&user_id])?;
      let (token, session_id) = new_session(&tx, &user_id, &b.device, &ip)?;
      let out = json!({ "token": token, "sessionId": session_id, "user": user_json(&tx, &user_id)?, "keys": keys_json(&tx, &user_id)?, "recoveryRotated": rotated });
      tx.commit()?;
      tracing::info!(user = %user_id, "password reset with the recovery code");
      Ok(out)
    })
    .await?;
  Ok(Json(out))
}

/* ------------------------------------------------------------ account */

pub async fn account(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| Ok(json!({ "user": user_json(c, &me.user_id)?, "keys": keys_json(c, &me.user_id)?, "sessionId": me.id })))
    .await?;
  Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordIn {
  auth_key: String,
  new: NewSecret,
  #[serde(default)]
  sign_out_others: bool,
}

pub async fn change_password(State(s): State<AppState>, me: Session, Json(b): Json<PasswordIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("pw:{}", me.user_id), 10, Duration::from_secs(900))?;
  let old = b64("authKey", &b.auth_key, 32, 32)?;
  let new = b64("new.authKey", &b.new.auth_key, 32, 32)?;
  b64("new.salt", &b.new.salt, 16, 64)?;
  b64("new.privateKey", &b.new.private_key, 40, 512)?;
  let kdf = check_kdf(&b.new.kdf)?;
  let new_hash = util::hash_secret(&new)?;
  s.db
    .call(move |c| {
      let hash: String = c.query_row("SELECT auth_hash FROM users WHERE id = ?1", [&me.user_id], |r| r.get(0))?;
      if !util::verify_secret(&old, &hash) {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "wrong_password", "the current password is wrong"));
      }
      let tx = c.transaction()?;
      tx.execute(
        "UPDATE users SET auth_hash = ?1, salt = ?2, kdf = ?3, private_key = ?4, updated_at = ?5 WHERE id = ?6",
        params![new_hash, b.new.salt.trim(), kdf, b.new.private_key.trim(), util::now(), me.user_id],
      )?;
      if b.sign_out_others {
        tx.execute("DELETE FROM sessions WHERE user_id = ?1 AND id <> ?2", params![me.user_id, me.id])?;
      }
      tx.commit()?;
      Ok(())
    })
    .await?;
  Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct NameIn {
  name: String,
}

pub async fn rename(State(s): State<AppState>, me: Session, Json(b): Json<NameIn>) -> ApiResult<Json<Value>> {
  let name = util::clean_text(&b.name, 80);
  if name.is_empty() {
    return Err(ApiError::bad("the name is empty"));
  }
  let out = s
    .db
    .call(move |c| {
      c.execute("UPDATE users SET name = ?1, updated_at = ?2 WHERE id = ?3", params![name, util::now(), me.user_id])?;
      user_json(c, &me.user_id)
    })
    .await?;
  Ok(Json(json!({ "user": out })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteAccountIn {
  auth_key: String,
}

/// Delete the account, its personal space and every file in it. Teams it
/// owns must have another owner first.
pub async fn delete_account(State(s): State<AppState>, me: Session, Json(b): Json<DeleteAccountIn>) -> ApiResult<Json<Value>> {
  let auth = b64("authKey", &b.auth_key, 32, 32)?;
  let spaces = s
    .db
    .call(move |c| {
      let hash: String = c.query_row("SELECT auth_hash FROM users WHERE id = ?1", [&me.user_id], |r| r.get(0))?;
      if !util::verify_secret(&auth, &hash) {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "wrong_password", "the password is wrong"));
      }
      let teams: i64 = c.query_row("SELECT COUNT(*) FROM spaces WHERE owner_id = ?1 AND kind = 'team'", [&me.user_id], |r| r.get(0))?;
      if teams > 0 {
        return Err(ApiError::new(StatusCode::CONFLICT, "owns_teams", "give your teams another owner or delete them first"));
      }
      let tx = c.transaction()?;
      let spaces: Vec<String> = {
        let mut st = tx.prepare("SELECT id FROM spaces WHERE owner_id = ?1")?;
        let rows = st.query_map([&me.user_id], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
        rows
      };
      for id in &spaces {
        tx.execute("DELETE FROM spaces WHERE id = ?1", [id])?;
      }
      tx.execute("DELETE FROM users WHERE id = ?1", [&me.user_id])?;
      tx.commit()?;
      Ok(spaces)
    })
    .await?;
  for id in spaces {
    let _ = tokio::fs::remove_dir_all(s.blobs_dir.join(&id)).await;
  }
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ devices */

pub async fn devices(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let mut st = c.prepare("SELECT id, device_name, device_os, created_at, last_seen, last_ip FROM sessions WHERE user_id = ?1 ORDER BY last_seen DESC")?;
      let rows = st
        .query_map([&me.user_id], |r| {
          let id: String = r.get(0)?;
          Ok(json!({
            "id": id, "current": id == me.id, "name": r.get::<_, String>(1)?, "os": r.get::<_, String>(2)?,
            "createdAt": r.get::<_, String>(3)?, "lastSeen": r.get::<_, String>(4)?, "lastIp": r.get::<_, String>(5)?,
          }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "devices": out })))
}

pub async fn revoke_device(State(s): State<AppState>, me: Session, Path(id): Path<String>) -> ApiResult<Json<Value>> {
  let n = s.db.call(move |c| Ok(c.execute("DELETE FROM sessions WHERE id = ?1 AND user_id = ?2", params![id, me.user_id])?)).await?;
  if n == 0 {
    return Err(ApiError::not_found("device"));
  }
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ device codes */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStartIn {
  #[serde(default)]
  device: Device,
  /// A key made for this sign-in only; the approving device seals the
  /// account's private key to it.
  public_key: String,
}

pub async fn device_start(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<DeviceStartIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("dev:{ip}"), 20, Duration::from_secs(600))?;
  b64("publicKey", &b.public_key, 32, 32)?;
  let (name, os) = b.device.clean();
  let device_code = util::new_token("dc_");
  let hash = util::sha256_hex(&device_code);
  let user_code = s
    .db
    .call(move |c| {
      c.execute("DELETE FROM device_codes WHERE expires_at < ?1", [util::unix()])?;
      for _ in 0..10 {
        let code = util::user_code();
        let n = c.execute(
          "INSERT OR IGNORE INTO device_codes (code_hash, user_code, device_name, device_os, public_key, status, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)",
          params![hash, code, name, os, b.public_key.trim(), util::now(), util::unix() + DEVICE_CODE_TTL],
        )?;
        if n == 1 {
          return Ok(code);
        }
      }
      Err(anyhow::anyhow!("no free device code").into())
    })
    .await?;
  Ok(Json(json!({ "deviceCode": device_code, "userCode": user_code, "expiresIn": DEVICE_CODE_TTL, "interval": 3 })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePollIn {
  device_code: String,
}

pub async fn device_poll(State(s): State<AppState>, ClientIp(ip): ClientIp, Json(b): Json<DevicePollIn>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("poll:{ip}"), 120, MINUTE)?;
  let hash = util::sha256_hex(b.device_code.trim());
  let out = s
    .db
    .call(move |c| {
      type Pending = (String, String, String, Option<String>, Option<String>, i64);
      let row: Option<Pending> = c
        .query_row("SELECT status, device_name, device_os, user_id, sealed, expires_at FROM device_codes WHERE code_hash = ?1", [&hash], |r| {
          Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
        })
        .optional()?;
      let Some((status, name, os, user_id, sealed, expires)) = row else {
        return Err(ApiError::new(StatusCode::GONE, "code_expired", "the code expired; start again"));
      };
      match status.as_str() {
        "denied" => {
          c.execute("DELETE FROM device_codes WHERE code_hash = ?1", [&hash])?;
          Err(ApiError::new(StatusCode::FORBIDDEN, "code_denied", "the sign-in was refused on the other device"))
        }
        "approved" => {
          let user_id = user_id.unwrap_or_default();
          let tx = c.transaction()?;
          tx.execute("DELETE FROM device_codes WHERE code_hash = ?1", [&hash])?;
          let (token, session_id) = new_session(&tx, &user_id, &Device { name, os }, &ip)?;
          let out = json!({
            "status": "approved", "token": token, "sessionId": session_id, "user": user_json(&tx, &user_id)?,
            "keys": keys_json(&tx, &user_id)?, "sealed": sealed,
          });
          tx.commit()?;
          Ok(out)
        }
        _ if expires < util::unix() => Err(ApiError::new(StatusCode::GONE, "code_expired", "the code expired; start again")),
        _ => Ok(json!({ "status": "pending" })),
      }
    })
    .await?;
  Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserCodeQ {
  user_code: String,
}

fn norm_code(c: &str) -> String {
  let s: String = c.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect();
  if s.len() == 8 { format!("{}-{}", &s[..4], &s[4..]) } else { s }
}

pub async fn device_lookup(State(s): State<AppState>, me: Session, Query(q): Query<UserCodeQ>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("lookup:{}", me.user_id), 30, MINUTE)?;
  let code = norm_code(&q.user_code);
  let out = s
    .db
    .call(move |c| {
      c.query_row(
        "SELECT device_name, device_os, public_key, created_at FROM device_codes WHERE user_code = ?1 AND status = 'pending' AND expires_at >= ?2",
        params![code, util::unix()],
        |r| Ok(json!({ "device": { "name": r.get::<_, String>(0)?, "os": r.get::<_, String>(1)? }, "publicKey": r.get::<_, String>(2)?, "createdAt": r.get::<_, String>(3)? })),
      )
      .optional()?
      .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "code_unknown", "no device is waiting with this code"))
    })
    .await?;
  Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproveIn {
  user_code: String,
  /// The account's private key sealed to the waiting device's key.
  sealed: String,
}

pub async fn device_approve(State(s): State<AppState>, me: Session, Json(b): Json<ApproveIn>) -> ApiResult<Json<Value>> {
  b64("sealed", &b.sealed, 40, 1024)?;
  let code = norm_code(&b.user_code);
  let n = s
    .db
    .call(move |c| {
      Ok(c.execute(
        "UPDATE device_codes SET status = 'approved', user_id = ?1, sealed = ?2 WHERE user_code = ?3 AND status = 'pending' AND expires_at >= ?4",
        params![me.user_id, b.sealed.trim(), code, util::unix()],
      )?)
    })
    .await?;
  if n == 0 {
    return Err(ApiError::new(StatusCode::NOT_FOUND, "code_unknown", "no device is waiting with this code"));
  }
  Ok(Json(json!({ "ok": true })))
}

pub async fn device_deny(State(s): State<AppState>, _me: Session, Json(b): Json<UserCodeQ>) -> ApiResult<Json<Value>> {
  let code = norm_code(&b.user_code);
  s.db.call(move |c| Ok(c.execute("UPDATE device_codes SET status = 'denied' WHERE user_code = ?1 AND status = 'pending'", [code])?)).await?;
  Ok(Json(json!({ "ok": true })))
}
