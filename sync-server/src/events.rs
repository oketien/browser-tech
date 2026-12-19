//! Live notices to signed-in apps (Server-Sent Events): something changed in
//! a space, a profile was opened or closed, the account joined or left a space.

use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use futures_util::Stream;
use parking_lot::RwLock;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use crate::auth::Session;
use crate::error::ApiResult;
use crate::AppState;

#[derive(Debug, Clone)]
pub struct Event {
  pub space: String,
  /// Only for these accounts (membership changes); none: everyone in the space.
  pub users: Option<Vec<String>>,
  /// The space was added to (true) or taken from (false) `users`.
  pub joined: Option<bool>,
  pub data: Value,
}

impl Event {
  pub fn change(space: &str, seq: i64) -> Self {
    Self { space: space.into(), users: None, joined: None, data: json!({ "type": "change", "space": space, "seq": seq }) }
  }
  pub fn lock(space: &str, object: &str, lock: Option<Value>) -> Self {
    Self { space: space.into(), users: None, joined: None, data: json!({ "type": "lock", "space": space, "objectId": object, "lock": lock }) }
  }
  pub fn spaces(space: &str, users: Vec<String>, joined: bool) -> Self {
    Self { space: space.into(), users: Some(users), joined: Some(joined), data: json!({ "type": "spaces", "space": space }) }
  }
  pub fn members(space: &str) -> Self {
    Self { space: space.into(), users: None, joined: None, data: json!({ "type": "members", "space": space }) }
  }
}

pub async fn stream(State(s): State<AppState>, me: Session) -> ApiResult<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>> {
  let rx = s.events.subscribe();
  let user = me.user_id.clone();
  let mine: HashSet<String> = s
    .db
    .call(move |c| {
      let mut st = c.prepare("SELECT space_id FROM members WHERE user_id = ?1")?;
      let rows = st.query_map([&user], |r| r.get::<_, String>(0))?.collect::<Result<HashSet<_>, _>>()?;
      Ok(rows)
    })
    .await?;
  let mine = Arc::new(RwLock::new(mine));
  let user = me.user_id;
  let hello = tokio_stream::once(Ok(SseEvent::default().event("hello").data(json!({ "type": "hello" }).to_string())));
  let events = BroadcastStream::new(rx).filter_map(move |e| {
    let e = match e {
      Ok(e) => e,
      // Fell behind: tell the app to look at everything again.
      Err(_) => return Some(Ok(SseEvent::default().event("resync").data(json!({ "type": "resync" }).to_string()))),
    };
    if let Some(users) = &e.users {
      if !users.contains(&user) {
        return None;
      }
      if e.joined == Some(true) {
        mine.write().insert(e.space.clone());
      } else if e.joined == Some(false) {
        mine.write().remove(&e.space);
      }
    } else if !mine.read().contains(&e.space) {
      return None;
    }
    let name = e.data["type"].as_str().unwrap_or("message").to_string();
    Some(Ok(SseEvent::default().event(name).data(e.data.to_string())))
  });
  Ok(Sse::new(hello.chain(events)).keep_alive(KeepAlive::new().interval(Duration::from_secs(20))))
}
