//! Watching and driving running profiles from the window (48), and having
//! profiles follow what is done in one (47). The engine does the work; these
//! check the profiles and pass the calls on.

use std::time::Duration;

use serde_json::{json, Value};

use super::{check_id, coded, launcher};
use crate::engine;

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
  format!("{e:#}")
}

fn engine_err((code, message): (String, String)) -> String {
  err(if code == "error" { anyhow::anyhow!(message) } else { coded(&code, message) })
}

fn running(id: &str) -> CmdResult<()> {
  check_id(id).map_err(err)?;
  match launcher::run_info(id).map(|r| r.state) {
    Some(s) if s == "running" || s == "unresponsive" => Ok(()),
    _ => Err(err(coded("not_running", "the profile is not open"))),
  }
}

/// Starts a view of a running profile; its pictures come as engine events.
#[tauri::command]
pub async fn screen_open(profile_id: String) -> CmdResult<Value> {
  running(&profile_id)?;
  engine::get().call_coded("screen.open", json!({ "id": profile_id }), Duration::from_secs(30)).await.map_err(engine_err)
}

#[tauri::command]
pub async fn screen_close(view: String) -> CmdResult<()> {
  engine::get().call_coded("screen.close", json!({ "view": view }), Duration::from_secs(10)).await.map_err(engine_err)?;
  Ok(())
}

/// Mouse, keys and tab actions for a view, in order.
#[tauri::command]
pub async fn screen_input(view: String, events: Vec<Value>) -> CmdResult<()> {
  if events.len() > 200 {
    return Err(err(coded("bad_request", "too many events at once")));
  }
  engine::get().call_coded("screen.input", json!({ "view": view, "events": events }), Duration::from_secs(10)).await.map_err(engine_err)?;
  Ok(())
}

/// The window (re)loaded: views it had open are not watched any more.
#[tauri::command]
pub async fn screen_close_all() -> CmdResult<()> {
  if engine::get().status().running {
    let _ = engine::get().call_coded("screen.closeAll", json!({}), Duration::from_secs(10)).await;
  }
  Ok(())
}

/// What is done in `leader` is done in each of `followers` too.
#[tauri::command]
pub async fn mirror_start(leader: String, followers: Vec<String>, scroll: bool, delay_ms: Option<[u64; 2]>) -> CmdResult<Value> {
  running(&leader)?;
  if followers.is_empty() || followers.len() > 100 {
    return Err(err(coded("bad_request", "choose 1 to 100 profiles to follow")));
  }
  for id in &followers {
    running(id)?;
  }
  if crate::automation::recipes::recording_profiles().contains(&leader) {
    return Err(err(coded("busy", "the main profile is recording a recipe")));
  }
  let v = engine::get()
    .call_coded("mirror.start", json!({ "leader": leader, "followers": followers, "scroll": scroll, "delayMs": delay_ms.unwrap_or([0, 0]) }), Duration::from_secs(60))
    .await
    .map_err(engine_err)?;
  super::log_history(&leader, "mirror", json!({ "followers": followers.len() }));
  Ok(v)
}

#[tauri::command]
pub async fn mirror_stop() -> CmdResult<()> {
  engine::get().call_coded("mirror.stop", json!({}), Duration::from_secs(30)).await.map_err(engine_err)?;
  Ok(())
}

#[tauri::command]
pub async fn mirror_status() -> CmdResult<Value> {
  if !engine::get().status().running {
    return Ok(Value::Null);
  }
  engine::get().call_coded("mirror.state", json!({}), Duration::from_secs(10)).await.map_err(engine_err)
}

/// Takes one profile out of the mirror.
#[tauri::command]
pub async fn mirror_remove(profile_id: String) -> CmdResult<()> {
  engine::get().call_coded("mirror.remove", json!({ "id": profile_id }), Duration::from_secs(10)).await.map_err(engine_err)?;
  Ok(())
}
