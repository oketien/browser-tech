//! Shared sessions (88): someone lets others watch, and maybe drive, a
//! browser that runs on their machine.
//!
//! The server passes sealed messages between the sharer's app and the
//! viewers and keeps nothing of them: the key is in the link's fragment,
//! which browsers never send. It knows who shares, until when, and whether
//! viewers may send input (it drops their messages when not). A share can be
//! sent to people who are in a team with the sharer; the app seals the link
//! to each one's public key.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::auth::Session;
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::{util, AppState};

const MAX_ACTIVE: i64 = 20;
const MAX_VIEWERS: usize = 20;
const MAX_INVITES: usize = 50;
const MAX_MESSAGE: usize = 4 << 20;
/// Frames waiting for a slow viewer: older ones are dropped, not queued.
const VIEWER_QUEUE: usize = 6;
const HOST_QUEUE: usize = 256;

/// Close codes the apps read: the share is gone, over, or the secret is wrong.
pub const GONE: u16 = 4404;
pub const ENDED: u16 = 4410;
pub const FORBIDDEN: u16 = 4403;
pub const FULL: u16 = 4429;

/* ------------------------------------------------------------ live rooms */

struct Room {
  control: bool,
  host: Option<(u64, mpsc::Sender<Message>)>,
  viewers: HashMap<u64, mpsc::Sender<Message>>,
}

#[derive(Default)]
pub struct Hub {
  rooms: Mutex<HashMap<String, Room>>,
  next: Mutex<u64>,
}

fn text(v: Value) -> Message {
  Message::Text(v.to_string().into())
}

fn close(code: u16, why: &str) -> Message {
  Message::Close(Some(CloseFrame { code, reason: why.to_string().into() }))
}

impl Hub {
  fn id(&self) -> u64 {
    let mut n = self.next.lock();
    *n += 1;
    *n
  }

  fn tell_host(room: &Room) {
    if let Some((_, tx)) = &room.host {
      let _ = tx.try_send(text(json!({ "type": "viewers", "count": room.viewers.len() })));
    }
  }

  fn tell_viewers(room: &Room) {
    let m = text(json!({ "type": "host", "online": room.host.is_some() }));
    for tx in room.viewers.values() {
      let _ = tx.try_send(m.clone());
    }
  }

  /// Ends a share for everyone connected to it. `why` ("stopped" or
  /// "expired") travels as the close reason, so viewers can say which.
  pub fn end(&self, id: &str, code: u16, why: &str) {
    let Some(room) = self.rooms.lock().remove(id) else { return };
    if let Some((_, tx)) = room.host {
      let _ = tx.try_send(close(code, why));
    }
    for tx in room.viewers.into_values() {
      let _ = tx.try_send(close(code, why));
    }
  }

  pub fn set_control(&self, id: &str, control: bool) {
    if let Some(r) = self.rooms.lock().get_mut(id) {
      r.control = control;
    }
  }

  fn counts(&self, id: &str) -> (usize, bool) {
    self.rooms.lock().get(id).map_or((0, false), |r| (r.viewers.len(), r.host.is_some()))
  }
}

/* ------------------------------------------------------------ records */

struct Share {
  owner: String,
  secret: String,
  control: bool,
  expires_at: i64,
  ended: bool,
}

fn share(c: &Connection, id: &str) -> ApiResult<Option<Share>> {
  Ok(
    c.query_row("SELECT owner_id, host_secret, control, expires_at, ended FROM shares WHERE id = ?1", [id], |r| {
      Ok(Share { owner: r.get(0)?, secret: r.get(1)?, control: r.get(2)?, expires_at: r.get(3)?, ended: r.get(4)? })
    })
    .optional()?,
  )
}

fn live(sh: &Share) -> bool {
  !sh.ended && sh.expires_at > util::unix()
}

fn invitees(c: &Connection, id: &str) -> ApiResult<Vec<String>> {
  let mut st = c.prepare("SELECT user_id FROM share_invites WHERE share_id = ?1")?;
  let rows = st.query_map([id], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
  Ok(rows)
}

fn inbox_event(users: Vec<String>) -> Event {
  Event { space: String::new(), users: Some(users), joined: None, data: json!({ "type": "share" }) }
}

/* ------------------------------------------------------------ the sharer */

#[derive(Deserialize)]
pub struct CreateBody {
  #[serde(default)]
  control: bool,
  /// How long the link works, 5 minutes to a day.
  minutes: i64,
}

pub async fn create(State(s): State<AppState>, me: Session, Json(b): Json<CreateBody>) -> ApiResult<Json<Value>> {
  let minutes = b.minutes.clamp(5, 24 * 60);
  let id = util::new_id();
  let secret = util::new_token("sh_");
  let hash = util::sha256_hex(&secret);
  let now = util::unix();
  let expires_at = now + minutes * 60;
  let (sid, owner) = (id.clone(), me.user_id.clone());
  s.db
    .call(move |c| {
      let active: i64 = c.query_row("SELECT COUNT(*) FROM shares WHERE owner_id = ?1 AND ended = 0 AND expires_at > ?2", params![owner, now], |r| r.get(0))?;
      if active >= MAX_ACTIVE {
        return Err(ApiError::new(StatusCode::CONFLICT, "too_many_shares", "at most 20 shares at a time; stop one first"));
      }
      c.execute(
        "INSERT INTO shares (id, owner_id, host_secret, control, created_at, expires_at, ended) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
        params![sid, owner, hash, b.control, now, expires_at],
      )?;
      Ok(())
    })
    .await?;
  tracing::info!(user = %me.user_id, minutes, control = b.control, "share started");
  Ok(Json(json!({ "id": id, "hostSecret": secret, "expiresAt": expires_at, "control": b.control })))
}

pub async fn list(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  let owner = me.user_id.clone();
  let rows = s
    .db
    .call(move |c| {
      let mut st = c.prepare("SELECT id, control, created_at, expires_at FROM shares WHERE owner_id = ?1 AND ended = 0 AND expires_at > ?2 ORDER BY created_at DESC")?;
      let rows = st
        .query_map(params![owner, util::unix()], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?)))?
        .collect::<Result<Vec<_>, _>>()?;
      let mut out = Vec::new();
      for (id, control, created, expires) in rows {
        let to: Vec<String> = invitees(c, &id)?;
        out.push((id, control, created, expires, to));
      }
      Ok(out)
    })
    .await?;
  let shares: Vec<Value> = rows
    .into_iter()
    .map(|(id, control, created, expires, to)| {
      let (viewers, online) = s.shares.counts(&id);
      json!({ "id": id, "control": control, "createdAt": created, "expiresAt": expires, "viewers": viewers, "hostOnline": online, "sentTo": to })
    })
    .collect();
  Ok(Json(json!({ "shares": shares })))
}

#[derive(Deserialize)]
pub struct UpdateBody {
  control: Option<bool>,
}

pub async fn update(State(s): State<AppState>, me: Session, Path(id): Path<String>, Json(b): Json<UpdateBody>) -> ApiResult<Json<Value>> {
  let sid = id.clone();
  let control = s
    .db
    .call(move |c| {
      let sh = share(c, &sid)?.filter(live).ok_or_else(|| ApiError::not_found("share"))?;
      if sh.owner != me.user_id {
        return Err(ApiError::forbidden("only the person sharing changes it"));
      }
      let control = b.control.unwrap_or(sh.control);
      c.execute("UPDATE shares SET control = ?1 WHERE id = ?2", params![control, sid])?;
      Ok(control)
    })
    .await?;
  s.shares.set_control(&id, control);
  Ok(Json(json!({ "ok": true, "control": control })))
}

pub async fn stop(State(s): State<AppState>, me: Session, Path(id): Path<String>) -> ApiResult<Json<Value>> {
  let sid = id.clone();
  let users = s
    .db
    .call(move |c| {
      let sh = share(c, &sid)?.ok_or_else(|| ApiError::not_found("share"))?;
      if sh.owner != me.user_id {
        return Err(ApiError::forbidden("only the person sharing stops it"));
      }
      let users = invitees(c, &sid)?;
      c.execute("UPDATE shares SET ended = 1 WHERE id = ?1", [&sid])?;
      c.execute("DELETE FROM share_invites WHERE share_id = ?1", [&sid])?;
      Ok(users)
    })
    .await?;
  s.shares.end(&id, ENDED, "stopped");
  if !users.is_empty() {
    let _ = s.events.send(inbox_event(users));
  }
  Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct Invite {
  #[serde(rename = "userId")]
  user_id: String,
  /// The link and what it shows, sealed to the person's public key.
  sealed: String,
}

#[derive(Deserialize)]
pub struct InviteBody {
  invites: Vec<Invite>,
}

/// Sends the share to people the sharer is in a team with.
pub async fn invite(State(s): State<AppState>, me: Session, Path(id): Path<String>, Json(b): Json<InviteBody>) -> ApiResult<Json<Value>> {
  if b.invites.is_empty() || b.invites.len() > MAX_INVITES {
    return Err(ApiError::bad("send the share to 1 to 50 people"));
  }
  for i in &b.invites {
    util::b64("sealed", &i.sealed, 16, 8192)?;
  }
  let sid = id.clone();
  let sent = s
    .db
    .call(move |c| {
      let sh = share(c, &sid)?.filter(live).ok_or_else(|| ApiError::not_found("share"))?;
      if sh.owner != me.user_id {
        return Err(ApiError::forbidden("only the person sharing sends it"));
      }
      let mut sent = Vec::new();
      for i in b.invites {
        if i.user_id == me.user_id {
          continue;
        }
        let together: bool = c.query_row(
          "SELECT EXISTS (SELECT 1 FROM members a JOIN members b ON a.space_id = b.space_id JOIN spaces s ON s.id = a.space_id WHERE s.kind = 'team' AND a.user_id = ?1 AND b.user_id = ?2)",
          params![me.user_id, i.user_id],
          |r| r.get(0),
        )?;
        if !together {
          return Err(ApiError::forbidden("a share goes only to people in a team with you"));
        }
        c.execute(
          "INSERT OR REPLACE INTO share_invites (share_id, user_id, from_user, sealed, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
          params![sid, i.user_id, me.user_id, i.sealed, util::unix()],
        )?;
        sent.push(i.user_id);
      }
      Ok(sent)
    })
    .await?;
  let n = sent.len();
  if !sent.is_empty() {
    let _ = s.events.send(inbox_event(sent));
  }
  Ok(Json(json!({ "ok": true, "sent": n })))
}

/* ------------------------------------------------------------ the people it is sent to */

pub async fn inbox(State(s): State<AppState>, me: Session) -> ApiResult<Json<Value>> {
  let user = me.user_id.clone();
  let items = s
    .db
    .call(move |c| {
      let mut st = c.prepare(
        "SELECT i.share_id, i.from_user, u.name, i.sealed, i.created_at, s.expires_at, s.control FROM share_invites i \
         JOIN shares s ON s.id = i.share_id JOIN users u ON u.id = i.from_user \
         WHERE i.user_id = ?1 AND s.ended = 0 AND s.expires_at > ?2 ORDER BY i.created_at DESC",
      )?;
      let rows = st
        .query_map(params![user, util::unix()], |r| {
          Ok(json!({
            "shareId": r.get::<_, String>(0)?, "fromId": r.get::<_, String>(1)?, "fromName": r.get::<_, String>(2)?,
            "sealed": r.get::<_, String>(3)?, "sentAt": r.get::<_, i64>(4)?, "expiresAt": r.get::<_, i64>(5)?, "control": r.get::<_, bool>(6)?,
          }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  Ok(Json(json!({ "items": items })))
}

pub async fn dismiss(State(s): State<AppState>, me: Session, Path(id): Path<String>) -> ApiResult<Json<Value>> {
  let user = me.user_id.clone();
  s.db.call(move |c| Ok(c.execute("DELETE FROM share_invites WHERE share_id = ?1 AND user_id = ?2", params![id, user])?)).await?;
  Ok(Json(json!({ "ok": true })))
}

/* ------------------------------------------------------------ the live line */

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct HostQ {
  secret: String,
}

/// Why a socket is refused, said with a close code (a browser's WebSocket
/// cannot read an HTTP status).
async fn check(s: &AppState, id: &str, secret: Option<String>) -> Result<bool, (u16, &'static str)> {
  let sid = id.to_string();
  let gone = (GONE, "gone");
  let sh = s.db.call(move |c| share(c, &sid)).await.map_err(|_| gone)?.ok_or(gone)?;
  if !live(&sh) {
    return Err((ENDED, if sh.ended { "stopped" } else { "expired" }));
  }
  if let Some(secret) = secret {
    if util::sha256_hex(&secret) != sh.secret {
      return Err((FORBIDDEN, "forbidden"));
    }
  }
  Ok(sh.control)
}

pub async fn host_socket(State(s): State<AppState>, Path(id): Path<String>, Query(q): Query<HostQ>, ws: WebSocketUpgrade) -> Response {
  let verdict = check(&s, &id, Some(q.secret)).await;
  ws.max_message_size(MAX_MESSAGE).on_upgrade(move |socket| async move {
    match verdict {
      Ok(control) => run(s, id, socket, true, control).await,
      Err((code, why)) => refuse(socket, code, why).await,
    }
  })
}

pub async fn view_socket(State(s): State<AppState>, Path(id): Path<String>, ws: WebSocketUpgrade) -> Response {
  let verdict = check(&s, &id, None).await;
  ws.max_message_size(MAX_MESSAGE).on_upgrade(move |socket| async move {
    match verdict {
      Ok(control) => run(s, id, socket, false, control).await,
      Err((code, why)) => refuse(socket, code, why).await,
    }
  })
}

async fn refuse(mut socket: WebSocket, code: u16, why: &str) {
  let _ = socket.send(close(code, why)).await;
}

async fn run(s: AppState, id: String, mut socket: WebSocket, is_host: bool, control: bool) {
  let me = s.shares.id();
  let (tx, mut rx) = mpsc::channel::<Message>(if is_host { HOST_QUEUE } else { VIEWER_QUEUE });
  let full = {
    let mut rooms = s.shares.rooms.lock();
    let room = rooms.entry(id.clone()).or_insert_with(|| Room { control, host: None, viewers: HashMap::new() });
    if is_host {
      // A reconnecting app takes over from its own stale line.
      if let Some((_, old)) = room.host.replace((me, tx.clone())) {
        let _ = old.try_send(close(1000, "replaced"));
      }
      Hub::tell_viewers(room);
      Hub::tell_host(room);
    } else {
      if room.viewers.len() < MAX_VIEWERS {
        room.viewers.insert(me, tx.clone());
        let _ = tx.try_send(text(json!({ "type": "host", "online": room.host.is_some() })));
        Hub::tell_host(room);
      }
    }
    !is_host && !room.viewers.contains_key(&me)
  };
  if full {
    let _ = socket.send(close(FULL, "too many viewers")).await;
    return;
  }
  let mut ping = tokio::time::interval(Duration::from_secs(25));
  ping.tick().await;
  loop {
    tokio::select! {
      out = rx.recv() => {
        let Some(m) = out else { break };
        let closing = matches!(m, Message::Close(_));
        if socket.send(m).await.is_err() || closing {
          break;
        }
      }
      inc = socket.recv() => {
        let Some(Ok(m)) = inc else { break };
        match m {
          Message::Binary(b) => {
            let rooms = s.shares.rooms.lock();
            let Some(room) = rooms.get(&id) else { break };
            if is_host {
              if room.host.as_ref().is_some_and(|(h, _)| *h == me) {
                for v in room.viewers.values() {
                  // A viewer that cannot keep up misses frames, not the others.
                  let _ = v.try_send(Message::Binary(b.clone()));
                }
              }
            } else if room.control {
              if let Some((_, h)) = &room.host {
                let _ = h.try_send(Message::Binary(b));
              }
            }
          }
          Message::Close(_) => break,
          _ => {}
        }
      }
      _ = ping.tick() => {
        if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
          break;
        }
      }
    }
  }
  let mut rooms = s.shares.rooms.lock();
  if let Some(room) = rooms.get_mut(&id) {
    if is_host {
      if room.host.as_ref().is_some_and(|(h, _)| *h == me) {
        room.host = None;
        Hub::tell_viewers(room);
      }
    } else if room.viewers.remove(&me).is_some() {
      Hub::tell_host(room);
    }
    if room.host.is_none() && room.viewers.is_empty() {
      rooms.remove(&id);
    }
  }
}

/* ------------------------------------------------------------ upkeep and the web viewer */

/// Ends shares whose time ran out, every 30 seconds.
pub fn start(s: AppState) {
  tokio::spawn(async move {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    loop {
      tick.tick().await;
      let _ = expire(&s).await;
    }
  });
}

pub async fn expire(s: &AppState) -> ApiResult<usize> {
  let gone = s
    .db
    .call(|c| {
      let now = util::unix();
      let mut st = c.prepare("SELECT id FROM shares WHERE ended = 0 AND expires_at <= ?1")?;
      let ids = st.query_map([now], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
      let mut users = Vec::new();
      for id in &ids {
        users.extend(invitees(c, id)?);
        c.execute("UPDATE shares SET ended = 1 WHERE id = ?1", [id])?;
        c.execute("DELETE FROM share_invites WHERE share_id = ?1", [id])?;
      }
      // Ended shares are kept a week (the sharer's list), then forgotten.
      c.execute("DELETE FROM shares WHERE ended = 1 AND expires_at < ?1", [now - 7 * 86400])?;
      Ok((ids, users))
    })
    .await?;
  for id in &gone.0 {
    s.shares.end(id, ENDED, "expired");
  }
  if !gone.1.is_empty() {
    let _ = s.events.send(inbox_event(gone.1));
  }
  Ok(gone.0.len())
}

const VIEWER_HTML: &str = include_str!("viewer.html");

/// The page a share link opens in a browser without the app.
pub async fn page() -> Response {
  (
    StatusCode::OK,
    [
      (header::CONTENT_TYPE, "text/html; charset=utf-8"),
      (
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ),
      (header::REFERRER_POLICY, "no-referrer"),
      (header::CACHE_CONTROL, "no-store"),
    ],
    VIEWER_HTML,
  )
    .into_response()
}
