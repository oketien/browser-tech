//! The user in the AI agent's loop (M2): questions the agent asks in the
//! middle of a task (ask_user), and profiles the user takes over from it to
//! solve a captcha or log in, then gives back with a note (the agent can ask
//! for that itself: request_takeover).
//!
//! The waiting happens in the engine's loop (engine/src/agent.ts), so it can
//! last as long as the user needs. Here is what the window, the profile list,
//! the REST API and the MCP tools see: the open questions and the profiles in
//! the user's hands. The engine is told when the user answers or gives a
//! profile back (agent.answer, agent.control). Nothing is kept on disk: a
//! question or a take-over lives as long as the run of its chat.

use std::collections::HashMap;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

use super::agent;
use crate::engine;
use crate::profiles::launcher;
use crate::profiles::{app, coded, new_id, STORE};

pub const EVENT: &str = "agent://handoff";
const NOTE_MAX: usize = 4000;
/// Profiles remembered per chat for "take control" (the newest last).
const DRIVING_MAX: usize = 20;

/// A question the agent waits on.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Question {
  pub id: String,
  pub chat_id: String,
  /// The model's tool call: how the engine knows the question.
  pub call_id: String,
  pub chat_title: String,
  pub text: String,
  pub choices: Vec<String>,
  pub asked_at: DateTime<Utc>,
  pub expires_at: DateTime<Utc>,
}

/// A profile in the user's hands: the agent's browser tools on it wait (the
/// app's agent) or are refused (MCP clients) until the user gives it back.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hold {
  pub id: String,
  pub profile_id: String,
  pub profile_name: String,
  /// user (took it) or agent (asked for it).
  pub by: String,
  /// Who asked, when the agent did: "agent" (the app's chat) or "mcp".
  pub source: String,
  pub reason: String,
  pub since: DateTime<Utc>,
  /// The chat it was taken in or asked from: it ends with that chat's run.
  pub chat_id: Option<String>,
  /// Running chats told about it: their agents wait for it to end.
  pub chats: Vec<String>,
  /// An agent is waiting for it to end right now.
  pub waiting: bool,
}

impl Hold {
  /// What the engine is told.
  pub fn for_engine(&self) -> Value {
    json!({ "id": self.id, "profileId": self.profile_id, "name": self.profile_name, "by": self.by, "reason": self.reason })
  }
}

#[derive(Debug, Default)]
struct State {
  questions: Vec<Question>,
  /// By profile id.
  holds: HashMap<String, Hold>,
  /// Profiles each running chat has used.
  driving: HashMap<String, Vec<String>>,
  /// A note the user left giving back a profile an MCP client asked for:
  /// it goes with that client's next call on the profile.
  mcp_notes: HashMap<String, String>,
}

impl State {
  /// Takes a profile, or joins the take-over already on it (one per profile).
  fn hold(&mut self, h: Hold) -> (Hold, bool) {
    if let Some(cur) = self.holds.get_mut(&h.profile_id) {
      for c in h.chats {
        if !cur.chats.contains(&c) {
          cur.chats.push(c);
        }
      }
      if cur.reason.is_empty() && !h.reason.is_empty() {
        cur.reason = h.reason;
      }
      if cur.chat_id.is_none() {
        cur.chat_id = h.chat_id;
      }
      return (cur.clone(), false);
    }
    self.mcp_notes.remove(&h.profile_id);
    self.holds.insert(h.profile_id.clone(), h.clone());
    (h, true)
  }

  fn release(&mut self, profile_id: &str) -> Option<Hold> {
    self.holds.remove(profile_id)
  }

  /// A chat runs into a take-over it was not told of: it is from now on.
  fn attach(&mut self, profile_id: &str, chat: &str) -> Option<Hold> {
    let h = self.holds.get_mut(profile_id)?;
    if !h.chats.iter().any(|c| c == chat) {
      h.chats.push(chat.to_string());
    }
    Some(h.clone())
  }

  fn drove(&mut self, chat: &str, profile_id: &str) {
    let list = self.driving.entry(chat.to_string()).or_default();
    list.retain(|p| p != profile_id);
    list.push(profile_id.to_string());
    if list.len() > DRIVING_MAX {
      list.remove(0);
    }
  }

  /// Running chats that have used a profile.
  fn drivers(&self, profile_id: &str) -> Vec<String> {
    let mut out: Vec<String> = self.driving.iter().filter(|(_, l)| l.iter().any(|p| p == profile_id)).map(|(c, _)| c.clone()).collect();
    out.sort();
    out
  }

  /// A chat's run ended: its questions go, and the take-overs made in it end;
  /// others only stop telling it.
  fn chat_ended(&mut self, chat: &str) -> (Vec<Question>, Vec<Hold>) {
    let (gone, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.questions).into_iter().partition(|q| q.chat_id == chat);
    self.questions = kept;
    let ended: Vec<String> = self.holds.values().filter(|h| h.chat_id.as_deref() == Some(chat)).map(|h| h.profile_id.clone()).collect();
    let released = ended.iter().filter_map(|p| self.holds.remove(p)).collect();
    for h in self.holds.values_mut() {
      h.chats.retain(|c| c != chat);
    }
    self.driving.remove(chat);
    (gone, released)
  }

  fn view(&self) -> Value {
    let mut holds: Vec<&Hold> = self.holds.values().collect();
    holds.sort_by_key(|h| h.since);
    json!({ "questions": self.questions, "holds": holds, "driving": self.driving })
  }
}

static STATE: Lazy<Mutex<State>> = Lazy::new(|| Mutex::new(State::default()));

/// Everything open now, for the window and GET /api/v1/agent/handoff.
pub fn view() -> Value {
  STATE.lock().view()
}

fn emit() {
  if let Some(app) = app() {
    let _ = app.emit(EVENT, view());
  }
}

pub fn held(profile_id: &str) -> Option<Hold> {
  STATE.lock().holds.get(profile_id).cloned()
}

pub fn drove(chat: &str, profile_id: &str) {
  STATE.lock().drove(chat, profile_id);
}

/// A chat's agent ran into a take-over: it waits for it to end.
pub fn attach(profile_id: &str, chat: &str) -> Option<Hold> {
  let h = STATE.lock().attach(profile_id, chat);
  emit();
  h
}

/// The engine says a chat's agent now waits for the user to give a profile back.
pub fn set_waiting(hold_id: &str) {
  let changed = {
    let mut st = STATE.lock();
    match st.holds.values_mut().find(|h| h.id == hold_id) {
      Some(h) if !h.waiting => {
        h.waiting = true;
        true
      }
      _ => false,
    }
  };
  if changed {
    emit();
  }
}

pub fn take_mcp_note(profile_id: &str) -> Option<String> {
  STATE.lock().mcp_notes.remove(profile_id)
}

/// Brings the window up when the agent needs the user: from the tray, and a
/// flash in the taskbar. The window plays a sound and shows where to answer.
fn call_attention() {
  let Some(app) = app() else { return };
  let Some(w) = app.get_webview_window("main") else { return };
  if !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false) {
    let _ = w.unminimize();
    let _ = w.show();
  }
  if !w.is_focused().unwrap_or(false) {
    let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
  }
}

/* ------------------------------------------------------------ questions */

/// The engine says a chat's agent asked something.
pub fn on_ask(chat: &str, chat_title: &str, call_id: &str, text: &str, choices: Vec<String>, timeout_sec: u64) -> Question {
  let now = Utc::now();
  let q = Question {
    id: new_id(),
    chat_id: chat.to_string(),
    call_id: call_id.to_string(),
    chat_title: chat_title.to_string(),
    text: text.to_string(),
    choices,
    asked_at: now,
    expires_at: now + chrono::Duration::seconds(timeout_sec.min(7 * 24 * 3600) as i64),
  };
  STATE.lock().questions.push(q.clone());
  emit();
  call_attention();
  q
}

/// The engine says a question is settled (answered, timed out, Stop).
pub fn on_asked(chat: &str, call_id: &str) {
  let gone = {
    let mut st = STATE.lock();
    let before = st.questions.len();
    st.questions.retain(|q| !(q.chat_id == chat && q.call_id == call_id));
    st.questions.len() != before
  };
  if gone {
    emit();
  }
}

/// The user answers a question (or closes it without an answer).
pub async fn answer(question_id: &str, text: Option<&str>, dismiss: bool) -> Result<()> {
  let q = STATE.lock().questions.iter().find(|q| q.id == question_id).cloned().ok_or_else(|| coded("question_gone", "no such question: it was answered, timed out or the agent stopped"))?;
  let text = text.map(str::trim).unwrap_or("");
  if !dismiss && text.is_empty() {
    return Err(coded("bad_request", "write an answer"));
  }
  let r = engine::get()
    .call_coded("agent.answer", json!({ "session": q.chat_id, "id": q.call_id, "answer": text.chars().take(NOTE_MAX).collect::<String>(), "dismiss": dismiss }), Duration::from_secs(15))
    .await
    .map_err(|(code, message)| coded(&code, message))?;
  on_asked(&q.chat_id, &q.call_id);
  if r["ok"] != json!(true) {
    return Err(coded("question_gone", "the question is no longer waiting for an answer"));
  }
  Ok(())
}

/* ------------------------------------------------------------ take-overs */

/// Who takes a profile, and for whom.
#[derive(Debug, Clone, Default)]
pub struct TakeOver {
  /// user or agent.
  pub by: String,
  /// agent (the app's chat), mcp, or user (the window, the REST API).
  pub source: String,
  pub reason: String,
  /// The chat it is taken in (the window's chat) or asked from (request_takeover).
  pub chat: Option<String>,
}

/// A profile by id or exact name (any case), as the tools find them.
fn find_profile(key: &str) -> Result<(String, String)> {
  let key = key.trim();
  let lower = key.to_lowercase();
  let store = STORE.read();
  store
    .profiles
    .get(key)
    .filter(|p| p.deleted_at.is_none())
    .or_else(|| store.profiles.values().find(|p| p.deleted_at.is_none() && p.name.to_lowercase() == lower))
    .map(|p| (p.id.clone(), p.name.clone()))
    .ok_or_else(|| coded("not_found", format!("no profile \"{key}\"")))
}

async fn tell_engine(chat: &str, params: Value) {
  let mut p = params;
  p["session"] = json!(chat);
  if let Err((code, message)) = engine::get().call_coded("agent.control", p, Duration::from_secs(15)).await {
    tracing::warn!(chat, "could not tell the agent about a take-over: {message} ({code})");
  }
}

/// Puts the profile's tab (and window) in front for the user.
pub async fn show(profile_id: &str) -> Result<()> {
  engine::get().call_coded("browser.focus", json!({ "id": profile_id }), Duration::from_secs(20)).await.map_err(|(code, message)| coded(&code, message))?;
  Ok(())
}

/// The user takes a running profile (or the agent asks them to): the agents
/// that use it wait, its window comes to the front.
pub async fn take_over(profile: &str, t: TakeOver) -> Result<Hold> {
  let (profile_id, name) = find_profile(profile)?;
  if !launcher::run_info(&profile_id).is_some_and(|r| r.state == "running" || r.state == "unresponsive") {
    return Err(coded("not_running", format!("\"{name}\" is not running: open it first")));
  }
  if let Some(chat) = &t.chat {
    if !agent::is_running(chat) {
      return Err(coded("not_running", "the agent is not working in this chat"));
    }
  }
  let (hold, new, before) = {
    let mut st = STATE.lock();
    let before = st.holds.get(&profile_id).map(|h| h.chats.clone()).unwrap_or_default();
    let mut chats = st.drivers(&profile_id);
    if let Some(c) = &t.chat {
      if !chats.contains(c) {
        chats.push(c.clone());
      }
    }
    let (hold, new) = st.hold(Hold {
      id: new_id(),
      profile_id: profile_id.clone(),
      profile_name: name.clone(),
      by: if t.by == "agent" { "agent".into() } else { "user".into() },
      source: t.source.clone(),
      reason: t.reason.trim().chars().take(500).collect(),
      since: Utc::now(),
      chat_id: t.chat.clone(),
      chats,
      waiting: false,
    });
    (hold, new, before)
  };
  emit();
  if new {
    tracing::info!(profile = %profile_id, by = %hold.by, source = %hold.source, "profile taken over");
    watch(hold.clone());
  }
  // The chats that use the profile (and had not heard of it yet) wait for it.
  for chat in hold.chats.iter().filter(|c| !before.contains(c)) {
    agent::log_takeover(chat, &hold);
    tell_engine(chat, json!({ "op": "hold", "hold": hold.for_engine() })).await;
  }
  // The app's window first (its bar has "Return control"), then the
  // profile's browser over it, where the user is to work.
  if hold.by == "agent" {
    call_attention();
  }
  if let Err(e) = show(&profile_id).await {
    tracing::debug!(profile = %profile_id, "could not bring the profile to the front: {e:#}");
  }
  Ok(hold)
}

/// The user gives a profile back, with a note for the agent. `closed`: its
/// browser was closed instead.
pub async fn give_back(profile_id: &str, note: Option<&str>, closed: bool) -> Result<Option<Hold>> {
  let note: String = note.map(str::trim).unwrap_or("").chars().take(NOTE_MAX).collect();
  let Some(hold) = STATE.lock().release(profile_id) else { return Ok(None) };
  tracing::info!(profile = %profile_id, closed, "profile given back");
  if hold.source == "mcp" && !note.is_empty() {
    STATE.lock().mcp_notes.insert(profile_id.to_string(), note.clone());
  }
  emit();
  for chat in &hold.chats {
    agent::log_handback(chat, &hold, &note, closed);
    tell_engine(chat, json!({ "op": "return", "hold": hold.for_engine(), "note": note, "closed": closed })).await;
  }
  Ok(Some(hold))
}

/// Gives a profile back by id or name (the window and the REST API).
pub async fn give_back_profile(profile: &str, note: Option<&str>) -> Result<Hold> {
  let (id, name) = find_profile(profile)?;
  give_back(&id, note, false).await?.ok_or_else(|| coded("not_held", format!("nobody has taken over \"{name}\"")))
}

/// A take-over ends by itself when the profile's browser closes.
fn watch(hold: Hold) {
  tauri::async_runtime::spawn(async move {
    loop {
      tokio::time::sleep(Duration::from_secs(2)).await;
      if held(&hold.profile_id).is_none_or(|h| h.id != hold.id) {
        return;
      }
      if launcher::run_info(&hold.profile_id).is_none() {
        let _ = give_back(&hold.profile_id, None, true).await;
        return;
      }
    }
  });
}

/// A chat's run ended (done, Stop, an error) or the chat was deleted: what
/// it waited on goes away.
pub fn chat_ended(chat: &str) {
  let (questions, released) = STATE.lock().chat_ended(chat);
  if questions.is_empty() && released.is_empty() {
    return;
  }
  emit();
  // Other chats that waited on a take-over made in this one go on.
  for hold in released {
    for other in hold.chats.clone().into_iter().filter(|c| c.as_str() != chat) {
      let hold = hold.clone();
      tauri::async_runtime::spawn(async move {
        agent::log_handback(&other, &hold, "", false);
        tell_engine(&other, json!({ "op": "return", "hold": hold.for_engine(), "note": "" })).await;
      });
    }
  }
}

/// Tests put a take-over in place without a running browser.
#[cfg(test)]
pub(crate) fn hold_for_tests(h: Hold) {
  STATE.lock().hold(h);
}

#[cfg(test)]
pub(crate) fn release_for_tests(profile_id: &str) {
  STATE.lock().release(profile_id);
}

#[cfg(test)]
mod tests {
  use super::*;

  fn hold(profile: &str, chat: Option<&str>, chats: &[&str]) -> Hold {
    Hold {
      id: new_id(),
      profile_id: profile.into(),
      profile_name: format!("Name {profile}"),
      by: "user".into(),
      source: "user".into(),
      reason: String::new(),
      since: Utc::now(),
      chat_id: chat.map(str::to_string),
      chats: chats.iter().map(|c| c.to_string()).collect(),
      waiting: false,
    }
  }

  fn question(chat: &str, call: &str) -> Question {
    Question { id: new_id(), chat_id: chat.into(), call_id: call.into(), chat_title: "T".into(), text: "?".into(), choices: vec![], asked_at: Utc::now(), expires_at: Utc::now() }
  }

  #[test]
  fn one_take_over_per_profile_and_later_chats_join_it() {
    let mut st = State::default();
    let (first, new) = st.hold(hold("p1", Some("c1"), &["c1"]));
    assert!(new);
    let mut again = hold("p1", None, &["c2", "c1"]);
    again.reason = "captcha".into();
    let (joined, new) = st.hold(again);
    assert!(!new);
    assert_eq!(joined.id, first.id, "the first take-over stays");
    assert_eq!(joined.chats, vec!["c1", "c2"]);
    assert_eq!(joined.reason, "captcha");
    assert_eq!(joined.chat_id.as_deref(), Some("c1"));
    assert_eq!(st.attach("p1", "c3").unwrap().chats, vec!["c1", "c2", "c3"]);
    assert_eq!(st.attach("p1", "c3").unwrap().chats.len(), 3, "once");
    assert!(st.attach("p2", "c3").is_none());
    assert_eq!(st.release("p1").unwrap().id, first.id);
    assert!(st.release("p1").is_none());
  }

  #[test]
  fn a_chat_ending_clears_its_questions_and_take_overs() {
    let mut st = State::default();
    st.questions.push(question("c1", "call_1"));
    st.questions.push(question("c2", "call_1"));
    st.hold(hold("p1", Some("c1"), &["c1", "c2"]));
    st.hold(hold("p2", None, &["c1"]));
    st.drove("c1", "p1");
    let (gone, released) = st.chat_ended("c1");
    assert_eq!(gone.iter().map(|q| q.chat_id.as_str()).collect::<Vec<_>>(), ["c1"]);
    assert_eq!(released.iter().map(|h| h.profile_id.as_str()).collect::<Vec<_>>(), ["p1"], "the take-over made in the chat ends");
    assert_eq!(released[0].chats, vec!["c1", "c2"], "with the chats to tell");
    assert_eq!(st.questions.len(), 1);
    let kept = &st.holds["p2"];
    assert!(kept.chats.is_empty(), "one made elsewhere stays, without the chat");
    assert!(st.driving.is_empty());
    assert_eq!(st.chat_ended("c1"), (vec![], vec![]));
  }

  #[test]
  fn chats_remember_the_profiles_they_drive() {
    let mut st = State::default();
    st.drove("c1", "p1");
    st.drove("c1", "p2");
    st.drove("c1", "p1");
    st.drove("c2", "p1");
    assert_eq!(st.driving["c1"], vec!["p2", "p1"], "the newest last, once");
    assert_eq!(st.drivers("p1"), vec!["c1", "c2"]);
    assert!(st.drivers("p3").is_empty());
    for i in 0..30 {
      st.drove("c3", &format!("x{i}"));
    }
    assert_eq!(st.driving["c3"].len(), DRIVING_MAX);
    assert_eq!(st.driving["c3"].last().unwrap(), "x29");
  }

  #[test]
  fn a_new_take_over_drops_an_old_note_and_the_view_lists_everything() {
    let mut st = State::default();
    st.mcp_notes.insert("p1".into(), "old".into());
    st.hold(hold("p1", None, &[]));
    assert!(st.mcp_notes.is_empty(), "a note from before does not reach the next call");
    st.questions.push(question("c1", "call_9"));
    let v = st.view();
    assert_eq!(v["holds"][0]["profileId"], "p1");
    assert_eq!(v["holds"][0]["profileName"], "Name p1");
    assert_eq!(v["questions"][0]["callId"], "call_9");
    let e = st.holds["p1"].for_engine();
    assert_eq!((e["profileId"].as_str(), e["name"].as_str(), e["by"].as_str()), (Some("p1"), Some("Name p1"), Some("user")));
  }
}
