//! Spaces and what is in them: encrypted objects with versions, file chunks,
//! restore points, locks and the activity log.
//!
//! An object is one thing the app syncs (a profile, a proxy, a group, the
//! file list of a profile's browser data...). Its body is ciphertext. A write
//! names the version it was based on; when someone else wrote in between, the
//! answer is 409 with the current object, and the app merges and tries again.

use std::collections::HashSet;
use std::path::PathBuf;

use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::Json;
use data_encoding::BASE64;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Session;
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::util;
use crate::AppState;

pub const LOCK_TTL: i64 = 120;
const PAGE_BYTES: usize = 24 << 20;

/* ------------------------------------------------------------ access */

#[derive(Debug, Clone)]
pub struct Access {
  pub space: String,
  pub space_kind: String,
  pub role: String,
  /// Folders (profile groups) a member is limited to; empty: all.
  pub folders: Vec<String>,
  pub key_version: i64,
}

impl Access {
  pub fn manages(&self) -> bool {
    matches!(self.role.as_str(), "owner" | "admin")
  }
  /// A member limited to folders sees only what is filed in them (not what
  /// is filed nowhere).
  pub fn can_read(&self, folder: &str) -> bool {
    self.folders.is_empty() || self.folders.iter().any(|f| f == folder)
  }
  /// Owners and admins write anything; members what they can see, except
  /// the team's folders themselves; viewers only the browser data of
  /// profiles they use.
  pub fn can_write(&self, kind: &str, folder: &str) -> bool {
    match self.role.as_str() {
      "owner" | "admin" => true,
      "member" => self.can_read(folder) && !(self.space_kind == "team" && kind == "group"),
      "viewer" => kind == "data" && self.can_read(folder),
      _ => false,
    }
  }
  pub fn can_use(&self, folder: &str) -> bool {
    self.can_read(folder)
  }
}

pub fn access(c: &Connection, space: &str, user: &str) -> ApiResult<Access> {
  c.query_row(
    "SELECT s.kind, m.role, m.folders, s.key_version FROM members m JOIN spaces s ON s.id = m.space_id WHERE m.space_id = ?1 AND m.user_id = ?2",
    params![space, user],
    |r| {
      Ok(Access {
        space: space.to_string(),
        space_kind: r.get(0)?,
        role: r.get(1)?,
        folders: serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default(),
        key_version: r.get(3)?,
      })
    },
  )
  .optional()?
  .ok_or_else(|| ApiError::not_found("space"))
}

pub fn log_activity(c: &Connection, space: &str, (user, device): (&str, &str), action: &str, kind: &str, id: &str, detail: Value) -> rusqlite::Result<()> {
  c.execute(
    "INSERT INTO activity (space_id, at, user_id, device_name, action, object_kind, object_id, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    params![space, util::now(), user, device, action, kind, id, detail.to_string()],
  )?;
  Ok(())
}

/* ------------------------------------------------------------ spaces */

pub async fn spaces(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let mut st = c.prepare(
        "SELECT s.id, s.kind, s.name, s.owner_id, s.seq, s.key_version, s.created_at, m.role, m.folders
         FROM members m JOIN spaces s ON s.id = m.space_id WHERE m.user_id = ?1 ORDER BY s.kind DESC, s.created_at",
      )?;
      let rows = st
        .query_map([&me.user_id], |r| {
          Ok((
            r.get::<_, String>(0)?,
            json!({
              "id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?, "name": r.get::<_, String>(2)?, "ownerId": r.get::<_, String>(3)?,
              "seq": r.get::<_, i64>(4)?, "keyVersion": r.get::<_, i64>(5)?, "createdAt": r.get::<_, String>(6)?, "role": r.get::<_, String>(7)?,
              "folders": serde_json::from_str::<Value>(&r.get::<_, String>(8)?).unwrap_or(json!([])),
            }),
          ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      let mut out = Vec::new();
      for (id, mut v) in rows {
        let mut st = c.prepare("SELECT key_version, wrapped FROM space_keys WHERE space_id = ?1 AND user_id = ?2 ORDER BY key_version")?;
        let keys = st
          .query_map(params![id, me.user_id], |r| Ok(json!({ "version": r.get::<_, i64>(0)?, "wrapped": r.get::<_, String>(1)? })))?
          .collect::<Result<Vec<_>, _>>()?;
        v["keys"] = json!(keys);
        out.push(v);
      }
      Ok(out)
    })
    .await?;
  Ok(Json(json!({ "spaces": out })))
}

/* ------------------------------------------------------------ objects */

const ITEM_COLUMNS: &str = "o.kind, o.id, o.version, o.seq, o.deleted, o.key_version, o.body, o.blobs, o.folder, o.updated_at, o.updated_by, o.device, COALESCE(u.name, '')";

fn item(r: &rusqlite::Row, with_body: bool) -> rusqlite::Result<Value> {
  let body: Vec<u8> = r.get(6)?;
  let mut v = json!({
    "kind": r.get::<_, String>(0)?, "id": r.get::<_, String>(1)?, "version": r.get::<_, i64>(2)?, "seq": r.get::<_, i64>(3)?,
    "deleted": r.get::<_, bool>(4)?, "keyVersion": r.get::<_, i64>(5)?, "size": body.len(),
    "blobs": serde_json::from_str::<Value>(&r.get::<_, String>(7)?).unwrap_or(json!([])), "folder": r.get::<_, String>(8)?,
    "updatedAt": r.get::<_, String>(9)?, "updatedBy": { "id": r.get::<_, String>(10)?, "name": r.get::<_, String>(12)? }, "device": r.get::<_, String>(11)?,
  });
  if with_body {
    v["body"] = json!(BASE64.encode(&body));
  }
  Ok(v)
}

fn current(c: &Connection, space: &str, kind: &str, id: &str) -> rusqlite::Result<Option<Value>> {
  c.query_row(
    &format!("SELECT {ITEM_COLUMNS} FROM objects o LEFT JOIN users u ON u.id = o.updated_by WHERE o.space_id = ?1 AND o.kind = ?2 AND o.id = ?3"),
    params![space, kind, id],
    |r| item(r, true),
  )
  .optional()
}

#[derive(Deserialize)]
pub struct ChangesQ {
  #[serde(default)]
  since: i64,
  #[serde(default)]
  limit: Option<usize>,
}

/// Everything written after `since`, oldest first, in pages.
pub async fn changes(State(s): State<AppState>, me: Session, Path(space): Path<String>, Query(q): Query<ChangesQ>) -> ApiResult<Json<Value>> {
  let limit = q.limit.unwrap_or(500).clamp(1, 1000);
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let space_seq: i64 = c.query_row("SELECT seq FROM spaces WHERE id = ?1", [&space], |r| r.get(0))?;
      let mut st = c.prepare(&format!(
        "SELECT {ITEM_COLUMNS} FROM objects o LEFT JOIN users u ON u.id = o.updated_by WHERE o.space_id = ?1 AND o.seq > ?2 ORDER BY o.seq LIMIT ?3"
      ))?;
      let mut rows = st.query(params![space, q.since, limit as i64 + 1])?;
      let (mut items, mut bytes, mut last, mut more) = (Vec::new(), 0usize, q.since, false);
      while let Some(r) = rows.next()? {
        if items.len() >= limit || (bytes >= PAGE_BYTES && !items.is_empty()) {
          more = true;
          break;
        }
        let mut v = item(r, true)?;
        last = v["seq"].as_i64().unwrap_or(last);
        if !a.can_read(v["folder"].as_str().unwrap_or("")) {
          // Moved out of what this member may see: the app drops its copy.
          v = json!({ "kind": v["kind"], "id": v["id"], "version": v["version"], "seq": v["seq"], "hidden": true });
        }
        bytes += v.get("body").and_then(Value::as_str).map_or(0, str::len);
        items.push(v);
      }
      Ok(json!({ "items": items, "seq": if more { last } else { space_seq.max(last) }, "more": more, "spaceSeq": space_seq }))
    })
    .await?;
  Ok(Json(out))
}

pub async fn get_object(State(s): State<AppState>, me: Session, Path((space, kind, id)): Path<(String, String, String)>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let v = current(c, &space, &kind, &id)?.ok_or_else(|| ApiError::not_found("object"))?;
      if !a.can_read(v["folder"].as_str().unwrap_or("")) {
        return Err(ApiError::not_found("object"));
      }
      Ok(v)
    })
    .await?;
  Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutIn {
  base_version: i64,
  body: String,
  #[serde(default)]
  key_version: Option<i64>,
  #[serde(default)]
  blobs: Vec<String>,
  #[serde(default)]
  folder: String,
  /// What the activity log says happened (open, close, restore...).
  #[serde(default)]
  action: String,
}

struct Write {
  space: String,
  kind: String,
  id: String,
  base_version: i64,
  body: Vec<u8>,
  key_version: Option<i64>,
  blobs: Vec<String>,
  folder: String,
  deleted: bool,
  action: String,
}

pub async fn put_object(
  State(s): State<AppState>,
  me: Session,
  Path((space, kind, id)): Path<(String, String, String)>,
  Json(b): Json<PutIn>,
) -> ApiResult<Json<Value>> {
  if !util::valid_kind(&kind) || !util::valid_object_id(&id) {
    return Err(ApiError::bad("bad object kind or id"));
  }
  let body = util::b64("body", &b.body, 1, s.cfg.max_object_bytes)?;
  if b.blobs.len() > 500_000 || b.blobs.iter().any(|x| !util::valid_blob_id(x)) {
    return Err(ApiError::bad("bad file chunk list"));
  }
  if b.folder.len() > 128 {
    return Err(ApiError::bad("bad folder"));
  }
  let w = Write {
    space,
    kind,
    id,
    base_version: b.base_version,
    body,
    key_version: b.key_version,
    blobs: b.blobs,
    folder: b.folder,
    deleted: false,
    action: util::clean_text(&b.action, 32),
  };
  Ok(Json(write(&s, me, w).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteQ {
  base_version: i64,
}

pub async fn delete_object(
  State(s): State<AppState>,
  me: Session,
  Path((space, kind, id)): Path<(String, String, String)>,
  Query(q): Query<DeleteQ>,
) -> ApiResult<Json<Value>> {
  if !util::valid_kind(&kind) || !util::valid_object_id(&id) {
    return Err(ApiError::bad("bad object kind or id"));
  }
  let w = Write { space, kind, id, base_version: q.base_version, body: Vec::new(), key_version: None, blobs: Vec::new(), folder: String::new(), deleted: true, action: String::new() };
  Ok(Json(write(&s, me, w).await?))
}

async fn write(s: &AppState, me: Session, w: Write) -> ApiResult<Value> {
  let (out, seq, space) = s
    .db
    .call(move |c| {
      let tx = c.transaction()?;
      let a = access(&tx, &w.space, &me.user_id)?;
      let now: Option<(i64, String, bool)> = tx
        .query_row("SELECT version, folder, deleted FROM objects WHERE space_id = ?1 AND kind = ?2 AND id = ?3", params![w.space, w.kind, w.id], |r| {
          Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
      let (version, old_folder, was_deleted) = now.clone().unwrap_or((0, String::new(), true));
      // A delete keeps the folder, so members who could see it learn of it.
      let folder = if w.deleted { old_folder.clone() } else { w.folder.clone() };
      if !a.can_write(&w.kind, &folder) || (now.is_some() && !a.can_write(&w.kind, &old_folder)) {
        return Err(ApiError::forbidden("your role in this space cannot change this"));
      }
      if version != w.base_version {
        let cur = current(&tx, &w.space, &w.kind, &w.id)?.unwrap_or(Value::Null);
        return Err(ApiError::conflict("version_conflict", "changed elsewhere since you last synced", json!({ "current": cur })));
      }
      if w.deleted && (now.is_none() || was_deleted) {
        return Ok((json!({ "version": version, "seq": 0, "unchanged": true }), 0, w.space));
      }
      let key_version = w.key_version.unwrap_or(a.key_version);
      if key_version < 1 || key_version > a.key_version {
        return Err(ApiError::bad("unknown key version"));
      }
      if !w.blobs.is_empty() {
        let have = blob_set(&tx, &w.space, &w.blobs)?;
        let missing: Vec<&String> = w.blobs.iter().filter(|b| !have.contains(*b)).take(1000).collect();
        if !missing.is_empty() {
          return Err(ApiError::conflict("missing_blobs", "upload the file chunks first", json!({ "missing": missing })));
        }
      }
      let seq: i64 = tx.query_row("UPDATE spaces SET seq = seq + 1 WHERE id = ?1 RETURNING seq", [&w.space], |r| r.get(0))?;
      let version = version + 1;
      let stamp = util::now();
      let mut blobs = w.blobs.clone();
      blobs.sort();
      blobs.dedup();
      let blobs = serde_json::to_string(&blobs).unwrap_or_else(|_| "[]".into());
      tx.execute(
        "INSERT INTO objects (space_id, kind, id, version, seq, deleted, key_version, body, blobs, folder, updated_at, updated_by, device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(space_id, kind, id) DO UPDATE SET version = ?4, seq = ?5, deleted = ?6, key_version = ?7, body = ?8, blobs = ?9, folder = ?10,
           updated_at = ?11, updated_by = ?12, device = ?13",
        params![w.space, w.kind, w.id, version, seq, w.deleted, key_version, w.body, blobs, folder, stamp, me.user_id, me.device_name],
      )?;
      tx.execute(
        "INSERT INTO versions (space_id, kind, id, version, deleted, key_version, body, blobs, folder, updated_at, updated_by, device)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![w.space, w.kind, w.id, version, w.deleted, key_version, w.body, blobs, folder, stamp, me.user_id, me.device_name],
      )?;
      let action = if !w.action.is_empty() {
        w.action.clone()
      } else if w.deleted {
        "delete".into()
      } else if was_deleted {
        "create".into()
      } else {
        "update".into()
      };
      log_activity(&tx, &w.space, (&me.user_id, &me.device_name), &action, &w.kind, &w.id, json!({ "version": version }))?;
      tx.commit()?;
      Ok((json!({ "version": version, "seq": seq, "updatedAt": stamp }), seq, w.space))
    })
    .await?;
  if seq > 0 {
    let _ = s.events.send(Event::change(&space, seq));
  }
  Ok(out)
}

fn blob_set(c: &Connection, space: &str, ids: &[String]) -> rusqlite::Result<HashSet<String>> {
  let mut have = HashSet::new();
  let mut st = c.prepare_cached("SELECT 1 FROM blobs WHERE space_id = ?1 AND id = ?2")?;
  for id in ids {
    if st.exists(params![space, id])? {
      have.insert(id.clone());
    }
  }
  Ok(have)
}

pub async fn versions(State(s): State<AppState>, me: Session, Path((space, kind, id)): Path<(String, String, String)>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let mut st = c.prepare(
        "SELECT o.kind, o.id, o.version, 0, o.deleted, o.key_version, x'', o.blobs, o.folder, o.updated_at, o.updated_by, o.device, COALESCE(u.name, ''), length(o.body)
         FROM versions o LEFT JOIN users u ON u.id = o.updated_by WHERE o.space_id = ?1 AND o.kind = ?2 AND o.id = ?3 ORDER BY o.version DESC",
      )?;
      let rows = st
        .query_map(params![space, kind, id], |r| {
          let mut v = item(r, false)?;
          v["size"] = json!(r.get::<_, i64>(13)?);
          if let Some(o) = v.as_object_mut() {
            o.remove("seq");
            o.insert("files".into(), json!(o.get("blobs").and_then(Value::as_array).map_or(0, Vec::len)));
            o.remove("blobs");
          }
          Ok(v)
        })?
        .collect::<Result<Vec<_>, _>>()?;
      let rows: Vec<Value> = rows.into_iter().filter(|v| a.can_read(v["folder"].as_str().unwrap_or(""))).collect();
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "versions": out })))
}

pub async fn get_version(
  State(s): State<AppState>,
  me: Session,
  Path((space, kind, id, version)): Path<(String, String, String, i64)>,
) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let v = c
        .query_row(
          "SELECT o.kind, o.id, o.version, 0, o.deleted, o.key_version, o.body, o.blobs, o.folder, o.updated_at, o.updated_by, o.device, COALESCE(u.name, '')
           FROM versions o LEFT JOIN users u ON u.id = o.updated_by WHERE o.space_id = ?1 AND o.kind = ?2 AND o.id = ?3 AND o.version = ?4",
          params![space, kind, id, version],
          |r| item(r, true),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("version"))?;
      if !a.can_read(v["folder"].as_str().unwrap_or("")) {
        return Err(ApiError::not_found("version"));
      }
      Ok(v)
    })
    .await?;
  Ok(Json(out))
}

/* ------------------------------------------------------------ blobs */

pub fn blob_path(s: &AppState, space: &str, id: &str) -> PathBuf {
  s.blobs_dir.join(space).join(&id[..2]).join(id)
}

#[derive(Deserialize)]
pub struct IdsIn {
  ids: Vec<String>,
}

pub async fn missing_blobs(State(s): State<AppState>, me: Session, Path(space): Path<String>, Json(b): Json<IdsIn>) -> ApiResult<Json<Value>> {
  if b.ids.len() > 20_000 || b.ids.iter().any(|x| !util::valid_blob_id(x)) {
    return Err(ApiError::bad("bad file chunk list"));
  }
  let out = s
    .db
    .call(move |c| {
      access(c, &space, &me.user_id)?;
      let have = blob_set(c, &space, &b.ids)?;
      Ok(b.ids.into_iter().filter(|x| !have.contains(x)).collect::<Vec<_>>())
    })
    .await?;
  Ok(Json(json!({ "missing": out })))
}

pub fn usage_of(c: &Connection, space: &str) -> rusqlite::Result<(i64, i64, i64)> {
  let blobs: (i64, i64) = c.query_row("SELECT COALESCE(SUM(size), 0), COUNT(*) FROM blobs WHERE space_id = ?1", [space], |r| Ok((r.get(0)?, r.get(1)?)))?;
  let bodies: i64 = c.query_row("SELECT COALESCE(SUM(length(body)), 0) FROM versions WHERE space_id = ?1", [space], |r| r.get(0))?;
  Ok((blobs.0 + bodies, blobs.1, bodies))
}

fn quota_of(s: &AppState, c: &Connection, space: &str) -> rusqlite::Result<u64> {
  let own: i64 = c.query_row("SELECT quota_bytes FROM spaces WHERE id = ?1", [space], |r| r.get(0))?;
  Ok(if own > 0 { own as u64 } else { s.cfg.quota_bytes })
}

pub async fn put_blob(State(s): State<AppState>, me: Session, Path((space, id)): Path<(String, String)>, body: Bytes) -> ApiResult<Json<Value>> {
  if !util::valid_blob_id(&id) {
    return Err(ApiError::bad("bad file chunk id"));
  }
  if body.is_empty() || body.len() > s.cfg.max_blob_bytes + 1024 {
    return Err(ApiError::bad("the file chunk is empty or too big"));
  }
  let size = body.len() as i64;
  let state = s.clone();
  let (sp, bid) = (space.clone(), id.clone());
  let exists = s
    .db
    .call(move |c| {
      access(c, &sp, &me.user_id)?;
      if c.query_row("SELECT 1 FROM blobs WHERE space_id = ?1 AND id = ?2", params![sp, bid], |_| Ok(())).optional()?.is_some() {
        return Ok(true);
      }
      let quota = quota_of(&state, c, &sp)?;
      if quota > 0 && usage_of(c, &sp)?.0 as u64 + size as u64 > quota {
        return Err(ApiError::new(StatusCode::INSUFFICIENT_STORAGE, "quota", "the space is full; free some room or ask the server's admin for more"));
      }
      Ok(false)
    })
    .await?;
  if exists {
    return Ok(Json(json!({ "ok": true, "existed": true })));
  }
  let path = blob_path(&s, &space, &id);
  let dir = path.parent().map(PathBuf::from).unwrap_or_default();
  tokio::fs::create_dir_all(&dir).await.map_err(anyhow::Error::from)?;
  let tmp = dir.join(format!(".{id}.{}", util::new_id()));
  tokio::fs::write(&tmp, &body).await.map_err(anyhow::Error::from)?;
  if let Ok(f) = tokio::fs::File::open(&tmp).await {
    let _ = f.sync_all().await;
  }
  tokio::fs::rename(&tmp, &path).await.map_err(anyhow::Error::from)?;
  s.db
    .call(move |c| {
      c.execute("INSERT OR IGNORE INTO blobs (space_id, id, size, created_at) VALUES (?1, ?2, ?3, ?4)", params![space, id, size, util::unix()])?;
      Ok(())
    })
    .await?;
  Ok(Json(json!({ "ok": true })))
}

pub async fn get_blob(State(s): State<AppState>, me: Session, Path((space, id)): Path<(String, String)>) -> ApiResult<Response> {
  if !util::valid_blob_id(&id) {
    return Err(ApiError::bad("bad file chunk id"));
  }
  let (sp, bid) = (space.clone(), id.clone());
  s.db
    .call(move |c| {
      access(c, &sp, &me.user_id)?;
      c.query_row("SELECT 1 FROM blobs WHERE space_id = ?1 AND id = ?2", params![sp, bid], |_| Ok(())).optional()?.ok_or_else(|| ApiError::not_found("file chunk"))
    })
    .await?;
  let bytes = tokio::fs::read(blob_path(&s, &space, &id)).await.map_err(|_| ApiError::not_found("file chunk"))?;
  Ok(Response::builder()
    .header(header::CONTENT_TYPE, "application/octet-stream")
    .header(header::CONTENT_LENGTH, bytes.len())
    .body(Body::from(bytes))
    .map_err(anyhow::Error::from)?)
}

pub async fn usage(State(s): State<AppState>, me: Session, Path(space): Path<String>) -> ApiResult<Json<Value>> {
  let state = s.clone();
  let out = s
    .db
    .call(move |c| {
      access(c, &space, &me.user_id)?;
      let (bytes, blobs, bodies) = usage_of(c, &space)?;
      let objects: i64 = c.query_row("SELECT COUNT(*) FROM objects WHERE space_id = ?1 AND deleted = 0", [&space], |r| r.get(0))?;
      Ok(json!({ "bytes": bytes, "fileChunks": blobs, "objectBytes": bodies, "objects": objects, "quotaBytes": quota_of(&state, c, &space)? }))
    })
    .await?;
  Ok(Json(out))
}

/* ------------------------------------------------------------ restore points */

pub fn snapshot_now(c: &Connection, space: &str, user: &str, label: &str, auto: bool) -> rusqlite::Result<String> {
  let seq: i64 = c.query_row("SELECT seq FROM spaces WHERE id = ?1", [space], |r| r.get(0))?;
  let mut st = c.prepare("SELECT kind, id, version FROM objects WHERE space_id = ?1 AND deleted = 0")?;
  let mut map = serde_json::Map::new();
  for row in st.query_map([space], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))? {
    let (kind, id, version) = row?;
    map.insert(format!("{kind}/{id}"), json!(version));
  }
  let id = util::new_id();
  c.execute(
    "INSERT INTO snapshots (id, space_id, label, auto, seq, map, created_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    params![id, space, label, auto, seq, Value::Object(map).to_string(), util::now(), user],
  )?;
  Ok(id)
}

#[derive(Deserialize)]
pub struct SnapshotIn {
  #[serde(default)]
  label: String,
}

pub async fn create_snapshot(State(s): State<AppState>, me: Session, Path(space): Path<String>, Json(b): Json<SnapshotIn>) -> ApiResult<Json<Value>> {
  let label = util::clean_text(&b.label, 120);
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      if a.role == "viewer" || (a.space_kind == "team" && !a.manages()) {
        return Err(ApiError::forbidden("only the team's owner and admins make restore points"));
      }
      let id = snapshot_now(c, &space, &me.user_id, &label, false)?;
      log_activity(c, &space, (&me.user_id, &me.device_name), "snapshot", "snapshot", &id, json!({ "label": label }))?;
      Ok(json!({ "id": id }))
    })
    .await?;
  Ok(Json(out))
}

pub async fn snapshots(State(s): State<AppState>, me: Session, Path(space): Path<String>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      access(c, &space, &me.user_id)?;
      let mut st = c.prepare(
        "SELECT p.id, p.label, p.auto, p.seq, p.created_at, COALESCE(u.name, ''), (SELECT COUNT(*) FROM json_each(p.map)) FROM snapshots p LEFT JOIN users u ON u.id = p.created_by
         WHERE p.space_id = ?1 ORDER BY p.created_at DESC",
      )?;
      let rows = st
        .query_map([&space], |r| {
          Ok(json!({ "id": r.get::<_, String>(0)?, "label": r.get::<_, String>(1)?, "auto": r.get::<_, bool>(2)?, "seq": r.get::<_, i64>(3)?,
            "createdAt": r.get::<_, String>(4)?, "createdBy": r.get::<_, String>(5)?, "objects": r.get::<_, i64>(6)? }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "snapshots": out })))
}

pub async fn get_snapshot(State(s): State<AppState>, me: Session, Path((space, id)): Path<(String, String)>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let (label, created_at, map): (String, String, String) = c
        .query_row("SELECT label, created_at, map FROM snapshots WHERE id = ?1 AND space_id = ?2", params![id, space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?
        .ok_or_else(|| ApiError::not_found("restore point"))?;
      let mut map: serde_json::Map<String, Value> = serde_json::from_str(&map).unwrap_or_default();
      if !a.folders.is_empty() {
        // Keep only what this member may see.
        let mut st = c.prepare_cached("SELECT folder FROM versions WHERE space_id = ?1 AND kind = ?2 AND id = ?3 AND version = ?4")?;
        map.retain(|k, v| {
          let Some((kind, oid)) = k.split_once('/') else { return false };
          st.query_row(params![space, kind, oid, v.as_i64().unwrap_or(0)], |r| r.get::<_, String>(0)).ok().is_some_and(|f| a.can_read(&f))
        });
      }
      Ok(json!({ "id": id, "label": label, "createdAt": created_at, "objects": map }))
    })
    .await?;
  Ok(Json(out))
}

pub async fn delete_snapshot(State(s): State<AppState>, me: Session, Path((space, id)): Path<(String, String)>) -> ApiResult<Json<Value>> {
  s.db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      let by: String = c
        .query_row("SELECT created_by FROM snapshots WHERE id = ?1 AND space_id = ?2", params![id, space], |r| r.get(0))
        .optional()?
        .ok_or_else(|| ApiError::not_found("restore point"))?;
      if by != me.user_id && !a.manages() {
        return Err(ApiError::forbidden("only who made it, the owner or an admin can delete this restore point"));
      }
      c.execute("DELETE FROM snapshots WHERE id = ?1", [&id])?;
      Ok(())
    })
    .await?;
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ locks */

fn lock_json(r: &rusqlite::Row) -> rusqlite::Result<Value> {
  Ok(json!({
    "objectId": r.get::<_, String>(0)?, "userId": r.get::<_, String>(1)?, "userName": r.get::<_, String>(2)?, "sessionId": r.get::<_, String>(3)?,
    "deviceName": r.get::<_, String>(4)?, "since": r.get::<_, String>(5)?, "expiresAt": r.get::<_, i64>(6)?,
  }))
}

const LOCK_SELECT: &str = "SELECT l.object_id, l.user_id, COALESCE(u.name, ''), l.session_id, l.device_name, l.acquired_at, l.expires_at FROM locks l LEFT JOIN users u ON u.id = l.user_id";

pub async fn locks(State(s): State<AppState>, me: Session, Path(space): Path<String>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      access(c, &space, &me.user_id)?;
      let mut st = c.prepare(&format!("{LOCK_SELECT} WHERE l.space_id = ?1 AND l.expires_at >= ?2"))?;
      let rows = st.query_map(params![space, util::unix()], lock_json)?.collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "locks": out, "ttl": LOCK_TTL })))
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct LockIn {
  /// The profile's folder, checked against what the member may use.
  folder: String,
}

/// Take or renew the lock on a profile while it is open on this device.
pub async fn lock(State(s): State<AppState>, me: Session, Path((space, object)): Path<(String, String)>, body: Bytes) -> ApiResult<Json<Value>> {
  if !util::valid_object_id(&object) {
    return Err(ApiError::bad("bad id"));
  }
  // The body is optional.
  let folder = serde_json::from_slice::<LockIn>(&body).unwrap_or_default().folder;
  let sp = space.clone();
  let obj = object.clone();
  let (out, fresh) = s
    .db
    .call(move |c| {
      let a = access(c, &sp, &me.user_id)?;
      // The profile's folder as stored, when the server has it.
      let stored: Option<String> = c
        .query_row("SELECT folder FROM objects WHERE space_id = ?1 AND kind = 'profile' AND id = ?2 AND deleted = 0", params![sp, obj], |r| r.get(0))
        .optional()?;
      let folder = stored.unwrap_or(folder);
      if !a.can_use(&folder) {
        return Err(ApiError::forbidden("you cannot use this profile"));
      }
      let tx = c.transaction()?;
      let held = tx.query_row(&format!("{LOCK_SELECT} WHERE l.space_id = ?1 AND l.object_id = ?2"), params![sp, obj], lock_json).optional()?;
      let now = util::unix();
      let fresh = match &held {
        Some(h) if h["expiresAt"].as_i64().unwrap_or(0) >= now && h["sessionId"] != json!(me.id) => {
          return Err(ApiError::conflict("locked", "someone else has this profile open", json!({ "holder": h })));
        }
        Some(h) => h["sessionId"] != json!(me.id),
        None => true,
      };
      if fresh {
        tx.execute(
          "INSERT INTO locks (space_id, object_id, user_id, session_id, device_name, acquired_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(space_id, object_id) DO UPDATE SET user_id = ?3, session_id = ?4, device_name = ?5, acquired_at = ?6, expires_at = ?7",
          params![sp, obj, me.user_id, me.id, me.device_name, util::now(), now + LOCK_TTL],
        )?;
        log_activity(&tx, &sp, (&me.user_id, &me.device_name), "open", "profile", &obj, json!({}))?;
        // Time in use, for the team's numbers.
        tx.execute("UPDATE usage SET ended = 1 WHERE space_id = ?1 AND object_id = ?2 AND ended = 0", params![sp, obj])?;
        tx.execute(
          "INSERT INTO usage (space_id, object_id, user_id, device_name, session_id, started_at, last_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
          params![sp, obj, me.user_id, me.device_name, me.id, now],
        )?;
      } else {
        tx.execute("UPDATE locks SET expires_at = ?1 WHERE space_id = ?2 AND object_id = ?3", params![now + LOCK_TTL, sp, obj])?;
        tx.execute("UPDATE usage SET last_at = ?1 WHERE space_id = ?2 AND object_id = ?3 AND session_id = ?4 AND ended = 0", params![now, sp, obj, me.id])?;
      }
      let out = tx.query_row(&format!("{LOCK_SELECT} WHERE l.space_id = ?1 AND l.object_id = ?2"), params![sp, obj], lock_json)?;
      tx.commit()?;
      Ok((out, fresh))
    })
    .await?;
  if fresh {
    let _ = s.events.send(Event::lock(&space, &object, Some(out.clone())));
  }
  Ok(Json(json!({ "lock": out, "ttl": LOCK_TTL })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct UnlockQ {
  force: bool,
  /// The browser never started: the open does not count in the usage.
  failed: bool,
}

pub async fn unlock(State(s): State<AppState>, me: Session, Path((space, object)): Path<(String, String)>, Query(q): Query<UnlockQ>) -> ApiResult<Json<Value>> {
  let sp = space.clone();
  let obj = object.clone();
  let n = s
    .db
    .call(move |c| {
      let a = access(c, &sp, &me.user_id)?;
      let n = if q.force {
        let holder: Option<String> = c.query_row("SELECT user_id FROM locks WHERE space_id = ?1 AND object_id = ?2", params![sp, obj], |r| r.get(0)).optional()?;
        if holder.as_deref().is_some_and(|h| h != me.user_id) && !a.manages() {
          return Err(ApiError::forbidden("only the owner or an admin can take a profile from someone else"));
        }
        c.execute("DELETE FROM locks WHERE space_id = ?1 AND object_id = ?2", params![sp, obj])?
      } else {
        c.execute("DELETE FROM locks WHERE space_id = ?1 AND object_id = ?2 AND session_id = ?3", params![sp, obj, me.id])?
      };
      if n > 0 {
        let action = if q.force {
          "force-close"
        } else if q.failed {
          "open-failed"
        } else {
          "close"
        };
        log_activity(c, &sp, (&me.user_id, &me.device_name), action, "profile", &obj, json!({}))?;
        // A forced close ends the holder's time at their last renewal.
        if q.failed && !q.force {
          c.execute("DELETE FROM usage WHERE space_id = ?1 AND object_id = ?2 AND session_id = ?3 AND ended = 0", params![sp, obj, me.id])?;
        } else if q.force {
          c.execute("UPDATE usage SET ended = 1 WHERE space_id = ?1 AND object_id = ?2 AND ended = 0", params![sp, obj])?;
        } else {
          c.execute("UPDATE usage SET ended = 1, last_at = ?1 WHERE space_id = ?2 AND object_id = ?3 AND ended = 0", params![util::unix(), sp, obj])?;
        }
      }
      Ok(n)
    })
    .await?;
  if n > 0 {
    let _ = s.events.send(Event::lock(&space, &object, None));
  }
  Ok(Json(json!({ "ok": true, "released": n > 0 })))
}

/* ------------------------------------------------------------ activity */

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ActivityQ {
  before: Option<i64>,
  limit: Option<i64>,
  user: Option<String>,
  object: Option<String>,
}

pub async fn activity(State(s): State<AppState>, me: Session, Path(space): Path<String>, Query(q): Query<ActivityQ>) -> ApiResult<Json<Value>> {
  let out = s
    .db
    .call(move |c| {
      let a = access(c, &space, &me.user_id)?;
      if a.space_kind == "team" && !a.manages() && q.user.as_deref() != Some(me.user_id.as_str()) {
        return Err(ApiError::forbidden("only the team's owner and admins see everyone's activity"));
      }
      let limit = q.limit.unwrap_or(200).clamp(1, 1000);
      let mut st = c.prepare(
        "SELECT a.seq, a.at, a.user_id, COALESCE(u.name, ''), a.device_name, a.action, a.object_kind, a.object_id, a.detail FROM activity a LEFT JOIN users u ON u.id = a.user_id
         WHERE a.space_id = ?1 AND a.seq < ?2 AND (?3 IS NULL OR a.user_id = ?3) AND (?4 IS NULL OR a.object_id = ?4) ORDER BY a.seq DESC LIMIT ?5",
      )?;
      let rows = st
        .query_map(params![space, q.before.unwrap_or(i64::MAX), q.user, q.object, limit], |r| {
          Ok(json!({
            "seq": r.get::<_, i64>(0)?, "at": r.get::<_, String>(1)?, "userId": r.get::<_, String>(2)?, "userName": r.get::<_, String>(3)?,
            "device": r.get::<_, String>(4)?, "action": r.get::<_, String>(5)?, "kind": r.get::<_, String>(6)?, "objectId": r.get::<_, String>(7)?,
            "detail": serde_json::from_str::<Value>(&r.get::<_, String>(8)?).unwrap_or(Value::Null),
          }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "items": out })))
}
