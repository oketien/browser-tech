//! For the server's admins (the first account, and whom it names): accounts,
//! invite codes and who may sign up.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{signup_mode, Session};
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::objects::usage_of;
use crate::util;
use crate::AppState;

fn require_admin(me: &Session) -> ApiResult<()> {
  if me.is_admin {
    Ok(())
  } else {
    Err(ApiError::forbidden("only the server's admins can do this"))
  }
}

pub fn list_users(c: &Connection) -> ApiResult<Vec<Value>> {
  let mut st = c.prepare(
    "SELECT u.id, u.email, u.name, u.is_admin, u.disabled, u.created_at,
       (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id), (SELECT MAX(last_seen) FROM sessions s WHERE s.user_id = u.id),
       (SELECT id FROM spaces p WHERE p.owner_id = u.id AND p.kind = 'personal')
     FROM users u ORDER BY u.created_at",
  )?;
  let rows = st
    .query_map([], |r| {
      Ok((
        json!({
          "id": r.get::<_, String>(0)?, "email": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?, "isAdmin": r.get::<_, bool>(3)?,
          "disabled": r.get::<_, bool>(4)?, "createdAt": r.get::<_, String>(5)?, "devices": r.get::<_, i64>(6)?, "lastSeen": r.get::<_, Option<String>>(7)?,
        }),
        r.get::<_, Option<String>>(8)?,
      ))
    })?
    .collect::<Result<Vec<_>, _>>()?;
  let mut out = Vec::new();
  for (mut v, space) in rows {
    v["bytes"] = json!(match space {
      Some(s) => usage_of(c, &s)?.0,
      None => 0,
    });
    out.push(v);
  }
  Ok(out)
}

pub async fn users(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  let out = s.db.call(|c| list_users(c)).await?;
  Ok(Json(json!({ "users": out })))
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct UserPatch {
  disabled: Option<bool>,
  is_admin: Option<bool>,
}

pub async fn update_user(State(s): State<AppState>, me: Session, Path(id): Path<String>, Json(b): Json<UserPatch>) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  if id == me.user_id && (b.disabled == Some(true) || b.is_admin == Some(false)) {
    return Err(ApiError::bad("you cannot turn off or demote your own account"));
  }
  s.db
    .call(move |c| {
      let tx = c.transaction()?;
      let n: i64 = tx.query_row("SELECT COUNT(*) FROM users WHERE id = ?1", [&id], |r| r.get(0))?;
      if n == 0 {
        return Err(ApiError::not_found("account"));
      }
      if let Some(d) = b.disabled {
        tx.execute("UPDATE users SET disabled = ?1, updated_at = ?2 WHERE id = ?3", params![d, util::now(), id])?;
        if d {
          tx.execute("DELETE FROM sessions WHERE user_id = ?1", [&id])?;
        }
      }
      if let Some(a) = b.is_admin {
        tx.execute("UPDATE users SET is_admin = ?1, updated_at = ?2 WHERE id = ?3", params![a, util::now(), id])?;
      }
      tx.commit()?;
      Ok(())
    })
    .await?;
  Ok(Json(json!({ "ok": true })))
}

pub async fn delete_user(State(s): State<AppState>, me: Session, Path(id): Path<String>) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  if id == me.user_id {
    return Err(ApiError::bad("delete your own account from your account page"));
  }
  let spaces = s
    .db
    .call(move |c| {
      let teams: i64 = c.query_row("SELECT COUNT(*) FROM spaces WHERE owner_id = ?1 AND kind = 'team'", [&id], |r| r.get(0))?;
      if teams > 0 {
        return Err(ApiError::new(StatusCode::CONFLICT, "owns_teams", "this account owns teams; give them another owner first"));
      }
      let tx = c.transaction()?;
      let spaces: Vec<String> = {
        let mut st = tx.prepare("SELECT id FROM spaces WHERE owner_id = ?1")?;
        let rows = st.query_map([&id], |r| r.get(0))?.collect::<Result<Vec<_>, _>>()?;
        rows
      };
      for sp in &spaces {
        tx.execute("DELETE FROM spaces WHERE id = ?1", [sp])?;
      }
      if tx.execute("DELETE FROM users WHERE id = ?1", [&id])? == 0 {
        return Err(ApiError::not_found("account"));
      }
      tx.commit()?;
      Ok(spaces)
    })
    .await?;
  for sp in spaces {
    let _ = tokio::fs::remove_dir_all(s.blobs_dir.join(sp)).await;
  }
  Ok(Json(json!({ "ok": true })))
}

pub fn make_invite(c: &Connection, by: &str, note: &str, days: i64) -> ApiResult<(String, String)> {
  // Three groups from the same easy-to-read letters as device codes (60 bits,
  // single use, expiring, rate-limited at sign-up).
  let code = format!("inv-{}-{}", util::user_code(), &util::user_code()[..4]).to_lowercase();
  let id = util::new_id();
  c.execute(
    "INSERT INTO invites (id, code_hash, note, created_by, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    params![id, util::sha256_hex(&code), note, by, util::now(), util::unix() + days.clamp(1, 365) * 86400],
  )?;
  Ok((id, code))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct InviteIn {
  note: String,
  days: Option<i64>,
}

pub async fn create_invite(State(s): State<AppState>, me: Session, Json(b): Json<InviteIn>) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  let note = util::clean_text(&b.note, 120);
  let (id, code) = s.db.call(move |c| make_invite(c, &me.user_id, &note, b.days.unwrap_or(7))).await?;
  Ok(Json(json!({ "id": id, "code": code })))
}

pub async fn invites(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  let out = s
    .db
    .call(|c| {
      let mut st = c.prepare(
        "SELECT i.id, i.note, i.created_at, i.expires_at, u.email FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 200",
      )?;
      let rows = st
        .query_map([], |r| {
          Ok(json!({ "id": r.get::<_, String>(0)?, "note": r.get::<_, String>(1)?, "createdAt": r.get::<_, String>(2)?, "expiresAt": r.get::<_, i64>(3)?,
            "usedBy": r.get::<_, Option<String>>(4)? }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "invites": out })))
}

pub async fn delete_invite(State(s): State<AppState>, me: Session, Path(id): Path<String>) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  s.db.call(move |c| Ok(c.execute("DELETE FROM invites WHERE id = ?1", [&id])?)).await?;
  Ok(Json(json!({ "ok": true })))
}

pub async fn settings(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  let default = s.cfg.signup.clone();
  let mode = s.db.call(move |c| signup_mode(c, &default)).await?;
  Ok(Json(json!({ "signup": mode, "quotaBytes": s.cfg.quota_bytes, "keepVersions": s.cfg.keep_versions, "keepDays": s.cfg.keep_days })))
}

#[derive(Deserialize)]
pub struct SettingsIn {
  signup: String,
}

pub async fn update_settings(State(s): State<AppState>, me: Session, Json(b): Json<SettingsIn>) -> ApiResult<Json<Value>> {
  require_admin(&me)?;
  if !["open", "invite", "closed"].contains(&b.signup.as_str()) {
    return Err(ApiError::bad("signup must be open, invite or closed"));
  }
  s.db.call(move |c| Ok(db::meta_set(c, "signup", &b.signup)?)).await?;
  Ok(Json(json!({ "ok": true })))
}

pub fn find_user(c: &Connection, email: &str) -> ApiResult<String> {
  c.query_row("SELECT id FROM users WHERE email = ?1", [email.trim().to_lowercase()], |r| r.get(0)).optional()?.ok_or_else(|| ApiError::not_found("account"))
}
