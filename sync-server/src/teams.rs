//! Teams (group J2): spaces shared by several accounts.
//!
//! The owner and admins add people by email, give them a role and, for
//! members and viewers, the folders (profile groups) they may use. The team's
//! key is sealed to each member's public key by the app that adds them; the
//! server never sees it. When someone leaves, the app that removes them makes
//! a new key for everyone who stays, so what is written afterwards is closed
//! to them.

use std::collections::{BTreeMap, HashSet};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Session;
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::objects::{access, log_activity, Access, LOCK_TTL};
use crate::{util, AppState};

/// Roles given to others; "owner" moves only by handing the team over.
const ROLES: &[&str] = &["admin", "member", "viewer"];
const MAX_MEMBERS: i64 = 500;
const MAX_OWNED: i64 = 50;
const MAX_FOLDERS: usize = 500;

fn team_access(c: &Connection, space: &str, user: &str) -> ApiResult<Access> {
  let a = access(c, space, user)?;
  if a.space_kind != "team" {
    return Err(ApiError::not_found("team"));
  }
  Ok(a)
}

fn check_wrapped(v: &str) -> ApiResult<String> {
  util::b64("wrapped", v, 40, 512)?;
  Ok(v.trim().to_string())
}

fn clean_folders(list: Vec<String>) -> ApiResult<Vec<String>> {
  let mut seen = HashSet::new();
  let mut out = Vec::new();
  for f in list {
    let f = f.trim().to_string();
    if !util::valid_object_id(&f) {
      return Err(ApiError::bad("bad folder id"));
    }
    if seen.insert(f.clone()) {
      out.push(f);
    }
  }
  if out.len() > MAX_FOLDERS {
    return Err(ApiError::bad("too many folders"));
  }
  Ok(out)
}

fn role_of(c: &Connection, space: &str, user: &str) -> ApiResult<Option<String>> {
  Ok(c.query_row("SELECT role FROM members WHERE space_id = ?1 AND user_id = ?2", params![space, user], |r| r.get(0)).optional()?)
}

fn member_ids(c: &Connection, space: &str) -> ApiResult<Vec<String>> {
  let mut st = c.prepare("SELECT user_id FROM members WHERE space_id = ?1")?;
  let rows = st.query_map([space], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
  Ok(rows)
}

fn user_name(c: &Connection, user: &str) -> String {
  c.query_row("SELECT name FROM users WHERE id = ?1", [user], |r| r.get(0)).unwrap_or_default()
}

/* ------------------------------------------------------------ people */

#[derive(Deserialize)]
pub struct LookupQ {
  email: String,
}

/// Find an account to add: its id, name and public key (to seal the team key to).
pub async fn lookup(State(s): State<AppState>, me: Session, Query(q): Query<LookupQ>) -> ApiResult<Json<Value>> {
  s.limiter.check(&format!("lookup:{}", me.user_id), 60, std::time::Duration::from_secs(900))?;
  let email = q.email.trim().to_lowercase();
  let out = s
    .db
    .call(move |c| {
      c.query_row("SELECT id, name, email, public_key FROM users WHERE email = ?1 AND disabled = 0", [&email], |r| {
        Ok(json!({ "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "email": r.get::<_, String>(2)?, "publicKey": r.get::<_, String>(3)? }))
      })
      .optional()?
      .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no_account", "no account on this server has that email"))
    })
    .await?;
  Ok(Json(out))
}

/* ------------------------------------------------------------ teams */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateIn {
  name: String,
  /// The new team key, sealed to the creator.
  wrapped: String,
}

pub async fn create(State(s): State<AppState>, me: Session, Json(b): Json<CreateIn>) -> ApiResult<Json<Value>> {
  let name = util::clean_text(&b.name, 80);
  if name.is_empty() {
    return Err(ApiError::bad("the team needs a name"));
  }
  let wrapped = check_wrapped(&b.wrapped)?;
  let user = me.user_id.clone();
  let id = s
    .db
    .call(move |c| {
      let owned: i64 = c.query_row("SELECT COUNT(*) FROM spaces WHERE owner_id = ?1 AND kind = 'team'", [&user], |r| r.get(0))?;
      if owned >= MAX_OWNED {
        return Err(ApiError::new(StatusCode::CONFLICT, "too_many_teams", "an account can own at most 50 teams"));
      }
      let tx = c.transaction()?;
      let id = util::new_id();
      let now = util::now();
      tx.execute("INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?1, 'team', ?2, ?3, ?4)", params![id, name, user, now])?;
      tx.execute("INSERT INTO members (space_id, user_id, role, added_at, added_by) VALUES (?1, ?2, 'owner', ?3, ?2)", params![id, user, now])?;
      tx.execute("INSERT INTO space_keys (space_id, key_version, user_id, wrapped) VALUES (?1, 1, ?2, ?3)", params![id, user, wrapped])?;
      log_activity(&tx, &id, (&user, &me.device_name), "team-create", "team", &id, json!({ "name": name }))?;
      tx.commit()?;
      Ok(id)
    })
    .await?;
  let _ = s.events.send(Event::spaces(&id, vec![me.user_id], true));
  Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
pub struct RenameIn {
  name: String,
}

pub async fn rename(State(s): State<AppState>, me: Session, Path(space): Path<String>, Json(b): Json<RenameIn>) -> ApiResult<Json<Value>> {
  let name = util::clean_text(&b.name, 80);
  if name.is_empty() {
    return Err(ApiError::bad("the team needs a name"));
  }
  let sp = space.clone();
  let users = s
    .db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      if !a.manages() {
        return Err(ApiError::forbidden("only the team's owner and admins rename it"));
      }
      c.execute("UPDATE spaces SET name = ?1 WHERE id = ?2", params![name, sp])?;
      log_activity(c, &sp, (&me.user_id, &me.device_name), "team-rename", "team", &sp, json!({ "name": name }))?;
      member_ids(c, &sp)
    })
    .await?;
  let _ = s.events.send(Event::spaces(&space, users, true));
  Ok(Json(json!({ "ok": true })))
}

/// Delete the team and everything in it (the owner only).
pub async fn delete(State(s): State<AppState>, me: Session, Path(space): Path<String>) -> ApiResult<Json<Value>> {
  let sp = space.clone();
  let users = s
    .db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      if a.role != "owner" {
        return Err(ApiError::forbidden("only the team's owner deletes it"));
      }
      let users = member_ids(c, &sp)?;
      c.execute("DELETE FROM spaces WHERE id = ?1", [&sp])?;
      c.execute("DELETE FROM space_keys WHERE space_id = ?1", [&sp])?;
      tracing::info!(team = %sp, "team deleted");
      Ok(users)
    })
    .await?;
  let _ = tokio::fs::remove_dir_all(s.blobs_dir.join(&space)).await;
  let _ = s.events.send(Event::spaces(&space, users, false));
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ members */

pub async fn members(State(s): State<AppState>, me: Session, Path(space): Path<String>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = team_access(c, &space, &me.user_id)?;
      let mut st = c.prepare(
        "SELECT m.user_id, u.name, u.email, u.public_key, m.role, m.folders, m.added_at, m.added_by, COALESCE(ab.name, ''),
                (SELECT MAX(last_seen) FROM sessions WHERE user_id = m.user_id),
                (SELECT MAX(key_version) FROM space_keys k WHERE k.space_id = m.space_id AND k.user_id = m.user_id),
                u.disabled
         FROM members m JOIN users u ON u.id = m.user_id LEFT JOIN users ab ON ab.id = m.added_by
         WHERE m.space_id = ?1
         ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, u.name COLLATE NOCASE",
      )?;
      let rows = st
        .query_map([&space], |r| {
          Ok(json!({
            "userId": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?, "email": r.get::<_, String>(2)?, "publicKey": r.get::<_, String>(3)?,
            "role": r.get::<_, String>(4)?, "folders": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])),
            "addedAt": r.get::<_, String>(6)?, "addedBy": r.get::<_, String>(8)?, "lastSeen": r.get::<_, Option<String>>(9)?,
            "keyVersion": r.get::<_, Option<i64>>(10)?.unwrap_or(0), "disabled": r.get::<_, bool>(11)?,
          }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      let (name, owner, created): (String, String, String) = c.query_row("SELECT name, owner_id, created_at FROM spaces WHERE id = ?1", [&space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
      Ok(json!({ "team": { "id": space, "name": name, "ownerId": owner, "createdAt": created, "keyVersion": a.key_version, "role": a.role }, "members": rows }))
    })
    .await?;
  Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappedKey {
  version: i64,
  wrapped: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddIn {
  user_id: String,
  role: String,
  #[serde(default)]
  folders: Vec<String>,
  /// Every key version of the team the adder has, sealed to the new member.
  keys: Vec<WrappedKey>,
}

pub async fn add_member(State(s): State<AppState>, me: Session, Path(space): Path<String>, Json(b): Json<AddIn>) -> ApiResult<Json<Value>> {
  if !ROLES.contains(&b.role.as_str()) {
    return Err(ApiError::bad("role must be admin, member or viewer"));
  }
  let folders = if b.role == "admin" { Vec::new() } else { clean_folders(b.folders)? };
  let mut keys = Vec::new();
  for k in &b.keys {
    keys.push((k.version, check_wrapped(&k.wrapped)?));
  }
  let sp = space.clone();
  let user = b.user_id.clone();
  s.db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      if !a.manages() {
        return Err(ApiError::forbidden("only the team's owner and admins add people"));
      }
      if b.role == "admin" && a.role != "owner" {
        return Err(ApiError::forbidden("only the owner makes admins"));
      }
      let found: Option<bool> = c.query_row("SELECT disabled FROM users WHERE id = ?1", [&user], |r| r.get(0)).optional()?;
      match found {
        None => return Err(ApiError::new(StatusCode::NOT_FOUND, "no_account", "no account on this server has that email")),
        Some(true) => return Err(ApiError::forbidden("that account is turned off")),
        Some(false) => {}
      }
      if role_of(c, &sp, &user)?.is_some() {
        return Err(ApiError::new(StatusCode::CONFLICT, "already_member", "already in the team"));
      }
      let count: i64 = c.query_row("SELECT COUNT(*) FROM members WHERE space_id = ?1", [&sp], |r| r.get(0))?;
      if count >= MAX_MEMBERS {
        return Err(ApiError::new(StatusCode::CONFLICT, "team_full", "a team has at most 500 people"));
      }
      if !keys.iter().any(|(v, _)| *v == a.key_version) || keys.iter().any(|(v, _)| *v < 1 || *v > a.key_version) {
        return Err(ApiError::bad("send the team's current key for the new member"));
      }
      let tx = c.transaction()?;
      tx.execute(
        "INSERT INTO members (space_id, user_id, role, folders, added_at, added_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![sp, user, b.role, serde_json::to_string(&folders).unwrap_or_else(|_| "[]".into()), util::now(), me.user_id],
      )?;
      for (v, w) in &keys {
        tx.execute(
          "INSERT INTO space_keys (space_id, key_version, user_id, wrapped) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO UPDATE SET wrapped = ?4",
          params![sp, v, user, w],
        )?;
      }
      log_activity(&tx, &sp, (&me.user_id, &me.device_name), "member-add", "member", &user, json!({ "role": b.role, "name": user_name(&tx, &user) }))?;
      tx.commit()?;
      Ok(())
    })
    .await?;
  let _ = s.events.send(Event::spaces(&space, vec![b.user_id.clone()], true));
  let _ = s.events.send(Event::members(&space));
  Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct UpdateIn {
  role: Option<String>,
  folders: Option<Vec<String>>,
}

pub async fn update_member(State(s): State<AppState>, me: Session, Path((space, user)): Path<(String, String)>, Json(b): Json<UpdateIn>) -> ApiResult<Json<Value>> {
  if let Some(r) = &b.role {
    if !ROLES.contains(&r.as_str()) {
      return Err(ApiError::bad("role must be admin, member or viewer"));
    }
  }
  let folders = b.folders.map(clean_folders).transpose()?;
  let sp = space.clone();
  let target = user.clone();
  s.db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      if !a.manages() {
        return Err(ApiError::forbidden("only the team's owner and admins change roles"));
      }
      let Some(now) = role_of(c, &sp, &target)? else { return Err(ApiError::not_found("member")) };
      if now == "owner" {
        return Err(ApiError::forbidden("hand the team over to change the owner"));
      }
      if a.role != "owner" && (now == "admin" || b.role.as_deref() == Some("admin")) {
        return Err(ApiError::forbidden("only the owner changes admins"));
      }
      let role = b.role.clone().unwrap_or(now);
      let tx = c.transaction()?;
      tx.execute("UPDATE members SET role = ?1 WHERE space_id = ?2 AND user_id = ?3", params![role, sp, target])?;
      if role == "admin" {
        tx.execute("UPDATE members SET folders = '[]' WHERE space_id = ?1 AND user_id = ?2", params![sp, target])?;
      } else if let Some(f) = &folders {
        tx.execute("UPDATE members SET folders = ?1 WHERE space_id = ?2 AND user_id = ?3", params![serde_json::to_string(f).unwrap_or_else(|_| "[]".into()), sp, target])?;
      }
      log_activity(&tx, &sp, (&me.user_id, &me.device_name), "member-update", "member", &target, json!({ "role": role, "folders": folders, "name": user_name(&tx, &target) }))?;
      tx.commit()?;
      Ok(())
    })
    .await?;
  // Their app reads its role again; everyone's member list changes.
  let _ = s.events.send(Event::spaces(&space, vec![user], true));
  let _ = s.events.send(Event::members(&space));
  Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoveIn {
  /// The new key version and the new key sealed to each person who stays.
  key_version: i64,
  keys: BTreeMap<String, String>,
}

/// Take someone out of the team, or leave it yourself. The team key changes
/// with it (unless nobody stays).
pub async fn remove_member(State(s): State<AppState>, me: Session, Path((space, user)): Path<(String, String)>, Json(b): Json<RemoveIn>) -> ApiResult<Json<Value>> {
  let sp = space.clone();
  let target = user.clone();
  let leaving = user == me.user_id;
  s.db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      let Some(role) = role_of(c, &sp, &target)? else { return Err(ApiError::not_found("member")) };
      if role == "owner" {
        return Err(ApiError::forbidden(if leaving { "hand the team over before leaving it" } else { "the owner cannot be removed" }));
      }
      if !leaving && (!a.manages() || (a.role != "owner" && role == "admin")) {
        return Err(ApiError::forbidden("you cannot remove this person"));
      }
      let stay: HashSet<String> = member_ids(c, &sp)?.into_iter().filter(|u| *u != target).collect();
      let given: HashSet<String> = b.keys.keys().cloned().collect();
      if b.key_version != a.key_version + 1 || given != stay {
        return Err(ApiError::conflict(
          "rekey_needed",
          "send a new team key for everyone who stays",
          json!({ "keyVersion": a.key_version + 1, "members": stay.iter().collect::<Vec<_>>() }),
        ));
      }
      let mut keys = Vec::new();
      for (u, w) in &b.keys {
        keys.push((u.clone(), check_wrapped(w)?));
      }
      let tx = c.transaction()?;
      tx.execute("DELETE FROM members WHERE space_id = ?1 AND user_id = ?2", params![sp, target])?;
      tx.execute("DELETE FROM space_keys WHERE space_id = ?1 AND user_id = ?2", params![sp, target])?;
      for (u, w) in &keys {
        tx.execute("INSERT INTO space_keys (space_id, key_version, user_id, wrapped) VALUES (?1, ?2, ?3, ?4)", params![sp, b.key_version, u, w])?;
      }
      tx.execute("UPDATE spaces SET key_version = ?1 WHERE id = ?2", params![b.key_version, sp])?;
      // Profiles they had open are free again.
      tx.execute("DELETE FROM locks WHERE space_id = ?1 AND user_id = ?2", params![sp, target])?;
      tx.execute("UPDATE usage SET ended = 1 WHERE space_id = ?1 AND user_id = ?2 AND ended = 0", params![sp, target])?;
      let name = user_name(&tx, &target);
      log_activity(&tx, &sp, (&me.user_id, &me.device_name), if leaving { "member-leave" } else { "member-remove" }, "member", &target, json!({ "name": name }))?;
      tx.commit()?;
      Ok(())
    })
    .await?;
  let _ = s.events.send(Event::spaces(&space, vec![user], false));
  let _ = s.events.send(Event::members(&space));
  Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerIn {
  user_id: String,
}

/// Hand the team to another member; the old owner stays as an admin.
pub async fn transfer(State(s): State<AppState>, me: Session, Path(space): Path<String>, Json(b): Json<OwnerIn>) -> ApiResult<Json<Value>> {
  let sp = space.clone();
  let target = b.user_id.clone();
  let me_id = me.user_id.clone();
  s.db
    .call(move |c| {
      let a = team_access(c, &sp, &me.user_id)?;
      if a.role != "owner" {
        return Err(ApiError::forbidden("only the owner hands the team over"));
      }
      if target == me.user_id || role_of(c, &sp, &target)?.is_none() {
        return Err(ApiError::bad("pick another member of the team"));
      }
      let tx = c.transaction()?;
      tx.execute("UPDATE members SET role = 'owner', folders = '[]' WHERE space_id = ?1 AND user_id = ?2", params![sp, target])?;
      tx.execute("UPDATE members SET role = 'admin' WHERE space_id = ?1 AND user_id = ?2", params![sp, me.user_id])?;
      tx.execute("UPDATE spaces SET owner_id = ?1 WHERE id = ?2", params![target, sp])?;
      log_activity(&tx, &sp, (&me.user_id, &me.device_name), "team-transfer", "member", &target, json!({ "name": user_name(&tx, &target) }))?;
      tx.commit()?;
      Ok(())
    })
    .await?;
  let _ = s.events.send(Event::spaces(&space, vec![me_id, b.user_id], true));
  let _ = s.events.send(Event::members(&space));
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ numbers */

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct StatsQ {
  days: Option<i64>,
}

#[derive(Default)]
struct Tally {
  opens: i64,
  seconds: i64,
  last: i64,
  last_user: String,
  others: HashSet<String>,
}

impl Tally {
  fn add(&mut self, start: i64, secs: i64, user: &str, other: &str) {
    self.opens += 1;
    self.seconds += secs;
    if start >= self.last {
      self.last = start;
      self.last_user = user.to_string();
    }
    self.others.insert(other.to_string());
  }
}

fn iso(unix: i64) -> Value {
  if unix <= 0 {
    return Value::Null;
  }
  chrono::DateTime::from_timestamp(unix, 0).map_or(Value::Null, |t| json!(t.to_rfc3339()))
}

/// Who used which profile, for how long, over the last `days` days. Owners
/// and admins see everyone; others see their own numbers.
pub async fn stats(State(s): State<AppState>, me: Session, Path(space): Path<String>, Query(q): Query<StatsQ>) -> ApiResult<Json<Value>> {
  let days = q.days.unwrap_or(30).clamp(1, 180);
  let out = s
    .db
    .call(move |c| {
      let a = team_access(c, &space, &me.user_id)?;
      let only: Option<String> = (!a.manages()).then(|| me.user_id.clone());
      let now = util::unix();
      let since = now - days * 86400;
      let mut st = c.prepare(
        "SELECT user_id, object_id, started_at, last_at, ended FROM usage WHERE space_id = ?1 AND started_at >= ?2 AND (?3 IS NULL OR user_id = ?3)",
      )?;
      let rows = st
        .query_map(params![space, since, only], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, bool>(4)?)))?
        .collect::<Result<Vec<_>, _>>()?;
      let mut users: BTreeMap<String, Tally> = BTreeMap::new();
      let mut objects: BTreeMap<String, Tally> = BTreeMap::new();
      let mut by_day: BTreeMap<String, (i64, i64)> = BTreeMap::new();
      let mut open_now = 0;
      for (user, object, start, last, ended) in rows {
        // Still open: up to now, unless the lock ran out.
        let end = if ended { last } else { now.min(last + LOCK_TTL) };
        if !ended && last + LOCK_TTL >= now {
          open_now += 1;
        }
        let secs = (end - start).max(0);
        users.entry(user.clone()).or_default().add(start, secs, &user, &object);
        objects.entry(object.clone()).or_default().add(start, secs, &user, &user);
        let day = chrono::DateTime::from_timestamp(start, 0).map(|t| t.format("%Y-%m-%d").to_string()).unwrap_or_default();
        let d = by_day.entry(day).or_default();
        d.0 += 1;
        d.1 += secs;
      }
      // Changes made to profiles and folders, per person: the browser data
      // saved after each use is not an edit.
      let since_iso = iso(since).as_str().unwrap_or("").to_string();
      let mut st = c.prepare(
        "SELECT user_id, COUNT(*) FROM activity WHERE space_id = ?1 AND at >= ?2 AND action IN ('create', 'update', 'delete', 'restore') AND object_kind IN ('profile', 'group') AND (?3 IS NULL OR user_id = ?3) GROUP BY user_id",
      )?;
      let edits: BTreeMap<String, i64> = st.query_map(params![space, since_iso, only], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
      let mut people: HashSet<String> = users.keys().cloned().collect();
      people.extend(edits.keys().cloned());
      match &only {
        None => people.extend(member_ids(c, &space)?),
        // Others always see their own row, even with nothing in it yet.
        Some(me) => {
          people.insert(me.clone());
        }
      }
      let mut members: Vec<Value> = people
        .iter()
        .map(|u| {
          let t = users.get(u);
          json!({
            "userId": u, "name": user_name(c, u), "opens": t.map_or(0, |t| t.opens), "seconds": t.map_or(0, |t| t.seconds),
            "lastAt": iso(t.map_or(0, |t| t.last)), "profiles": t.map_or(0, |t| t.others.len()), "edits": edits.get(u).copied().unwrap_or(0),
          })
        })
        .collect();
      members.sort_by(|x, y| y["seconds"].as_i64().cmp(&x["seconds"].as_i64()).then(y["edits"].as_i64().cmp(&x["edits"].as_i64())));
      let mut profiles: Vec<Value> = objects
        .iter()
        .map(|(id, t)| {
          json!({
            "objectId": id, "opens": t.opens, "seconds": t.seconds, "lastAt": iso(t.last), "lastUserId": t.last_user,
            "lastUser": user_name(c, &t.last_user), "people": t.others.len(),
          })
        })
        .collect();
      profiles.sort_by(|x, y| y["seconds"].as_i64().cmp(&x["seconds"].as_i64()));
      let mut day_list = Vec::new();
      for i in (0..days).rev() {
        let day = chrono::DateTime::from_timestamp(now - i * 86400, 0).map(|t| t.format("%Y-%m-%d").to_string()).unwrap_or_default();
        let (opens, seconds) = by_day.get(&day).copied().unwrap_or((0, 0));
        day_list.push(json!({ "day": day, "opens": opens, "seconds": seconds }));
      }
      let total_opens: i64 = users.values().map(|t| t.opens).sum();
      let total_seconds: i64 = users.values().map(|t| t.seconds).sum();
      Ok(json!({
        "days": days, "everyone": only.is_none(),
        "totals": { "opens": total_opens, "seconds": total_seconds, "openNow": open_now, "people": users.len(), "profiles": objects.len() },
        "members": members, "profiles": profiles, "byDay": day_list,
      }))
    })
    .await?;
  Ok(Json(out))
}
