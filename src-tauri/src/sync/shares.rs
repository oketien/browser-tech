//! Shared sessions (88): let someone watch, and maybe drive, a profile that
//! runs here, through the sync server.
//!
//! The picture and the input are sealed with a key made for each share; the
//! key travels only in the link's fragment (after #), which no server sees.
//! People in a team with the sharer can be sent the link: it is sealed to
//! their public key, so the server cannot read that either.

use std::collections::HashMap;
use std::time::Duration;

use data_encoding::BASE64URL_NOPAD;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::Emitter;

use super::account::Account;
use super::crypto;
use crate::engine;
use crate::profiles::coded;

type CmdResult<T> = Result<T, String>;

/// The window refreshes its share lists on this.
pub const SHARES_EVENT: &str = "sync://shares";

fn err(e: anyhow::Error) -> String {
  format!("{e:#}")
}

fn api_err(e: super::api::ApiError) -> String {
  err(super::api_error(e))
}

fn signed_in() -> CmdResult<Account> {
  super::account().ok_or_else(|| err(coded("sync_signed_out", "sign in to sync first")))
}

fn engine_err((code, message): (String, String)) -> String {
  err(if code == "error" { anyhow::anyhow!(message) } else { coded(&code, message) })
}

/// What this app shares now: the link is only known here.
#[derive(Clone)]
struct Mine {
  profile: String,
  link: String,
}

static MINE: Lazy<Mutex<HashMap<String, Mine>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn emit_changed() {
  if let Some(app) = crate::profiles::app() {
    let _ = app.emit(SHARES_EVENT, ());
  }
}

/// The server said something about shares sent to this account.
pub fn on_server_event() {
  emit_changed();
}

/// Follows the engine: a share ends when its profile closes.
pub fn init() {
  engine::get().on_event(|event| {
    if event["type"] != "share" {
      return;
    }
    if event["op"] == "ended" {
      let id = event["share"].as_str().unwrap_or("").to_string();
      let was_mine = MINE.lock().remove(&id).is_some();
      // Closed under its viewers: the server ends it too, so the people it
      // was sent to stop seeing it.
      if was_mine && event["reason"] == "closed" {
        if let Some(a) = super::account() {
          tauri::async_runtime::spawn(async move {
            let _ = a.api().delete(&format!("/shares/{id}")).await;
          });
        }
      }
    }
    emit_changed();
  });
}

fn ws_base(server: &str) -> String {
  if let Some(rest) = server.strip_prefix("https://") {
    format!("wss://{rest}")
  } else if let Some(rest) = server.strip_prefix("http://") {
    format!("ws://{rest}")
  } else {
    server.to_string()
  }
}

fn running(id: &str) -> CmdResult<()> {
  match crate::profiles::launcher::run_info(id).map(|r| r.state) {
    Some(s) if s == "running" || s == "unresponsive" => Ok(()),
    _ => Err(err(coded("not_running", "the profile is not open"))),
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitee {
  user_id: String,
  public_key: String,
}

/// Starts sharing a running profile. The link works until it is stopped,
/// the profile closes or `minutes` pass.
#[tauri::command]
pub async fn share_start(profile_id: String, control: bool, minutes: i64, invitees: Vec<Invitee>) -> CmdResult<Value> {
  let a = signed_in()?;
  running(&profile_id)?;
  let p = crate::profiles::get(&profile_id).map_err(err)?;
  let created = a.api().post("/shares", json!({ "control": control, "minutes": minutes })).await.map_err(api_err)?;
  let id = created["id"].as_str().unwrap_or("").to_string();
  let secret = created["hostSecret"].as_str().unwrap_or("");
  let key = crate::profiles::secure::random_bytes::<32>();
  let key_text = BASE64URL_NOPAD.encode(&key);
  let url = format!("{}/api/v1/shares/{id}/host?secret={secret}", ws_base(&a.server));
  let hosted = engine::get()
    .call_coded("share.host", json!({ "id": profile_id, "share": id, "url": url, "key": key_text, "control": control }), Duration::from_secs(30))
    .await;
  if let Err(e) = hosted {
    let _ = a.api().delete(&format!("/shares/{id}")).await;
    return Err(engine_err(e));
  }
  let link = format!("{}/s/{id}#k={key_text}", a.server);
  MINE.lock().insert(id.clone(), Mine { profile: profile_id.clone(), link: link.clone() });
  let mut sent = 0;
  if !invitees.is_empty() {
    let from = if a.name.trim().is_empty() { a.email.clone() } else { a.name.clone() };
    let note = json!({ "link": link, "profileName": p.name, "from": from, "control": control }).to_string();
    let mut invites = Vec::new();
    for i in invitees.iter().filter(|i| i.user_id != a.user_id) {
      let pk = crypto::public_from_b64(&i.public_key).map_err(err)?;
      invites.push(json!({ "userId": i.user_id, "sealed": crypto::b64(&crypto::seal_to(&pk, note.as_bytes())) }));
    }
    if !invites.is_empty() {
      match a.api().post(&format!("/shares/{id}/invites"), json!({ "invites": invites })).await {
        Ok(v) => sent = v["sent"].as_i64().unwrap_or(0),
        Err(e) => {
          // The share runs; only sending it failed. Say so.
          let _ = share_stop_inner(&a, &id).await;
          return Err(api_err(e));
        }
      }
    }
  }
  crate::profiles::log_history(&profile_id, "shared", json!({ "control": control, "minutes": minutes, "sentTo": sent }));
  emit_changed();
  Ok(json!({ "id": id, "link": link, "expiresAt": created["expiresAt"], "control": control, "sent": sent }))
}

async fn share_stop_inner(a: &Account, id: &str) -> CmdResult<()> {
  MINE.lock().remove(id);
  let _ = engine::get().call_coded("share.stop", json!({ "share": id }), Duration::from_secs(10)).await;
  match a.api().delete(&format!("/shares/{id}")).await {
    Ok(_) => Ok(()),
    Err(e) if e.is("not_found") => Ok(()),
    Err(e) => Err(api_err(e)),
  }
}

#[tauri::command]
pub async fn share_stop(id: String) -> CmdResult<()> {
  let a = signed_in()?;
  share_stop_inner(&a, &id).await?;
  emit_changed();
  Ok(())
}

/// Lets viewers drive the browser, or only watch.
#[tauri::command]
pub async fn share_update(id: String, control: bool) -> CmdResult<()> {
  let a = signed_in()?;
  a.api().call(Method::PATCH, &format!("/shares/{id}"), Some(json!({ "control": control }))).await.map_err(api_err)?;
  let _ = engine::get().call_coded("share.update", json!({ "share": id, "control": control }), Duration::from_secs(10)).await;
  emit_changed();
  Ok(())
}

/// What this account shares now, with the links this app made.
#[tauri::command]
pub async fn share_list() -> CmdResult<Value> {
  let a = signed_in()?;
  let v = a.api().get("/shares").await.map_err(api_err)?;
  let here = engine::get().call_coded("share.list", json!({}), Duration::from_secs(10)).await.unwrap_or(Value::Null);
  let mine = MINE.lock().clone();
  let shares: Vec<Value> = v["shares"]
    .as_array()
    .cloned()
    .unwrap_or_default()
    .into_iter()
    .map(|mut s| {
      let id = s["id"].as_str().unwrap_or("").to_string();
      let local = mine.get(&id);
      let on = here.as_array().and_then(|l| l.iter().find(|h| h["share"] == json!(id))).cloned();
      s["profileId"] = json!(local.map(|m| m.profile.clone()));
      s["link"] = json!(local.map(|m| m.link.clone()));
      // Started from another device (or before this app restarted).
      s["here"] = json!(on.is_some());
      s
    })
    .collect();
  Ok(json!({ "shares": shares }))
}

/// Shares sent to this account, opened with its private key.
#[tauri::command]
pub async fn share_inbox() -> CmdResult<Value> {
  let a = signed_in()?;
  let me = a.keypair().map_err(err)?;
  let v = a.api().get("/shares/inbox").await.map_err(api_err)?;
  let items: Vec<Value> = v["items"]
    .as_array()
    .cloned()
    .unwrap_or_default()
    .into_iter()
    .filter_map(|it| {
      let sealed = crypto::unb64(it["sealed"].as_str()?).ok()?;
      let note: Value = serde_json::from_slice(&crypto::open_sealed(&me, &sealed).ok()?).ok()?;
      let link = note["link"].as_str()?;
      // The link must point at this account's server and this share.
      let share = it["shareId"].as_str()?;
      if !link.starts_with(&format!("{}/s/{share}#", a.server)) {
        return None;
      }
      Some(json!({
        "shareId": share, "link": link, "profileName": note["profileName"], "from": it["fromName"], "fromId": it["fromId"],
        "sentAt": it["sentAt"], "expiresAt": it["expiresAt"], "control": it["control"],
      }))
    })
    .collect();
  Ok(json!({ "items": items }))
}

#[tauri::command]
pub async fn share_dismiss(id: String) -> CmdResult<()> {
  let a = signed_in()?;
  a.api().delete(&format!("/shares/inbox/{id}")).await.map_err(api_err)?;
  emit_changed();
  Ok(())
}

/// Where a link's session is: the socket to watch it on, its id and key.
pub fn parse_link(link: &str) -> anyhow::Result<(String, String, String)> {
  let bad = || coded("share_link", "this is not a share link (it looks like https://…/s/…#k=…)");
  let u = url::Url::parse(link.trim()).map_err(|_| bad())?;
  if !matches!(u.scheme(), "http" | "https") {
    return Err(bad());
  }
  let key = u
    .fragment()
    .and_then(|f| f.split('&').find_map(|kv| kv.strip_prefix("k=")))
    .filter(|k| BASE64URL_NOPAD.decode(k.trim_end_matches('=').as_bytes()).is_ok_and(|b| b.len() == 32))
    .ok_or_else(|| coded("share_key", "the link has no key (the part after #): copy the whole link"))?;
  let path = u.path().trim_end_matches('/');
  let (base, id) = path.rsplit_once("/s/").ok_or_else(bad)?;
  if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
    return Err(bad());
  }
  let host = u.host_str().ok_or_else(bad)?;
  let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
  let scheme = if u.scheme() == "https" { "wss" } else { "ws" };
  Ok((format!("{scheme}://{host}{port}{base}/api/v1/shares/{id}/view"), id.to_string(), key.trim_end_matches('=').to_string()))
}

/// Watches a session someone shares, in the app's viewer. No account needed.
#[tauri::command]
pub async fn share_join(link: String) -> CmdResult<Value> {
  let (url, share, key) = parse_link(&link).map_err(err)?;
  let v = engine::get()
    .call_coded("share.join", json!({ "url": url, "share": share, "key": key }), Duration::from_secs(30))
    .await
    .map_err(engine_err)?;
  Ok(json!({ "view": v["view"], "share": share }))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_share_links() {
    let k = BASE64URL_NOPAD.encode(&[7u8; 32]);
    let (url, id, key) = parse_link(&format!("https://sync.example.com/s/ab12-cd#k={k}")).unwrap();
    assert_eq!((url.as_str(), id.as_str(), key.as_str()), ("wss://sync.example.com/api/v1/shares/ab12-cd/view", "ab12-cd", k.as_str()));
    let (url, ..) = parse_link(&format!("http://192.168.1.5:8787/camou/s/x1#k={k}")).unwrap();
    assert_eq!(url, "ws://192.168.1.5:8787/camou/api/v1/shares/x1/view");
    assert!(parse_link("https://sync.example.com/s/ab12").is_err(), "no key");
    assert!(parse_link(&format!("https://sync.example.com/s/ab12#k={}", &k[..20])).is_err(), "short key");
    assert!(parse_link(&format!("https://sync.example.com/x/ab12#k={k}")).is_err());
    assert!(parse_link(&format!("file:///s/ab12#k={k}")).is_err());
  }
}
