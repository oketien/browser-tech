//! Teams (J2): what the window calls to make a team, add and remove people,
//! set their roles and folders, and move profiles in and out.
//!
//! A team has a key of its own. Adding someone seals every version of it to
//! their public key; taking someone out makes a new version, sealed to each
//! person who stays, so what is written from then on is closed to them.

use serde_json::{json, Value};

use super::account::Account;
use super::crypto;
use super::engine::{self, TeamInfo};
use crate::profiles::coded;

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
  format!("{e:#}")
}

fn api_err(e: super::api::ApiError) -> String {
  err(super::api_error(e))
}

fn signed_in() -> CmdResult<Account> {
  super::account().ok_or_else(|| err(coded("sync_signed_out", "sign in to sync first")))
}

/// The teams, as the server says now.
async fn refresh(a: &Account) -> CmdResult<Vec<TeamInfo>> {
  engine::spaces(a).await.map_err(err)?;
  Ok(super::teams())
}

fn team(id: &str) -> CmdResult<TeamInfo> {
  super::teams().into_iter().find(|t| t.id == id).ok_or_else(|| err(coded("team_gone", "this account is not in that team (any more)")))
}

fn sync_soon() {
  if !super::config().paused {
    super::WAKE.notify_one();
  }
}

fn seal_for(public_key: &str, raw: &[u8]) -> CmdResult<String> {
  let pk = crypto::public_from_b64(public_key).map_err(err)?;
  Ok(crypto::b64(&crypto::seal_to(&pk, raw)))
}

#[tauri::command]
pub async fn sync_teams() -> CmdResult<Value> {
  let a = signed_in()?;
  Ok(json!(refresh(&a).await?))
}

#[tauri::command]
pub async fn sync_team_create(name: String) -> CmdResult<Value> {
  let a = signed_in()?;
  let me = a.keypair().map_err(err)?;
  let raw = crate::profiles::secure::random_bytes::<32>();
  let wrapped = crypto::b64(&crypto::seal_to(&me.public, &raw[..]));
  let res = a.api().post("/teams", json!({ "name": name.trim(), "wrapped": wrapped })).await.map_err(api_err)?;
  refresh(&a).await?;
  sync_soon();
  Ok(res)
}

#[tauri::command]
pub async fn sync_team_rename(team: String, name: String) -> CmdResult<Value> {
  let a = signed_in()?;
  a.api().call(reqwest::Method::PATCH, &format!("/teams/{team}"), Some(json!({ "name": name.trim() }))).await.map_err(api_err)?;
  Ok(json!(refresh(&a).await?))
}

/// Delete a team for everyone. Its profiles go from every member's devices.
#[tauri::command]
pub async fn sync_team_delete(team: String) -> CmdResult<Value> {
  let a = signed_in()?;
  a.api().delete(&format!("/teams/{team}")).await.map_err(api_err)?;
  let teams = refresh(&a).await?;
  sync_soon();
  Ok(json!(teams))
}

/// The team and its people. Each person's key fingerprint lets members
/// check, by another channel, that the server gave the right key.
#[tauri::command]
pub async fn sync_team_members(team: String) -> CmdResult<Value> {
  let a = signed_in()?;
  let mut v = a.api().get(&format!("/teams/{team}/members")).await.map_err(api_err)?;
  if let Some(list) = v["members"].as_array_mut() {
    for m in list {
      let fp = crypto::key_fingerprint(m["publicKey"].as_str().unwrap_or(""));
      m["fingerprint"] = json!(fp);
    }
  }
  Ok(v)
}

/// Find an account on the server by email, to add it.
#[tauri::command]
pub async fn sync_team_lookup(email: String) -> CmdResult<Value> {
  let a = signed_in()?;
  let q = url_encode(email.trim());
  let mut v = a.api().get(&format!("/users/lookup?email={q}")).await.map_err(api_err)?;
  let fp = crypto::key_fingerprint(v["publicKey"].as_str().unwrap_or(""));
  v["fingerprint"] = json!(fp);
  Ok(v)
}

fn url_encode(s: &str) -> String {
  s.bytes()
    .map(|b| match b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
      _ => format!("%{b:02X}"),
    })
    .collect()
}

/// Add someone: every version of the team key this device has, sealed to
/// them, so they can read what was written before too.
#[tauri::command]
pub async fn sync_team_add(team: String, user_id: String, public_key: String, role: String, folders: Vec<String>) -> CmdResult<Value> {
  let a = signed_in()?;
  refresh(&a).await?;
  let t = self::team(&team)?;
  if t.no_key {
    return Err(err(coded("sync_no_key", "this device cannot open the team's key yet")));
  }
  let mut keys = Vec::new();
  for (version, raw) in engine::raw_keys(&team) {
    keys.push(json!({ "version": version, "wrapped": seal_for(&public_key, &raw[..])? }));
  }
  if !keys.iter().any(|k| k["version"] == json!(t.key_version)) {
    return Err(err(coded("sync_no_key", "this device does not have the team's current key; sync, then try again")));
  }
  let res = a
    .api()
    .post(&format!("/teams/{team}/members"), json!({ "userId": user_id, "role": role, "folders": folders, "keys": keys }))
    .await
    .map_err(api_err)?;
  Ok(res)
}

/// Change someone's role or the folders they reach.
#[tauri::command]
pub async fn sync_team_update(team: String, user_id: String, role: Option<String>, folders: Option<Vec<String>>) -> CmdResult<Value> {
  let a = signed_in()?;
  let mut body = json!({});
  if let Some(r) = role {
    body["role"] = json!(r);
  }
  if let Some(f) = folders {
    body["folders"] = json!(f);
  }
  let res = a.api().call(reqwest::Method::PATCH, &format!("/teams/{team}/members/{user_id}"), Some(body)).await.map_err(api_err)?;
  refresh(&a).await?;
  Ok(res)
}

/// Take someone out (or leave, with your own id): a new team key for
/// everyone who stays.
async fn remove(a: &Account, team: &str, user_id: &str) -> CmdResult<Value> {
  for _ in 0..3 {
    let t = refresh(a).await?.into_iter().find(|t| t.id == team).ok_or_else(|| err(coded("team_gone", "this account is not in that team (any more)")))?;
    let list = a.api().get(&format!("/teams/{team}/members")).await.map_err(api_err)?;
    let raw = crate::profiles::secure::random_bytes::<32>();
    let mut keys = serde_json::Map::new();
    for m in list["members"].as_array().into_iter().flatten() {
      let id = m["userId"].as_str().unwrap_or("");
      if id == user_id {
        continue;
      }
      keys.insert(id.to_string(), json!(seal_for(m["publicKey"].as_str().unwrap_or(""), &raw[..])?));
    }
    let body = json!({ "keyVersion": t.key_version + 1, "keys": keys });
    match a.api().post(&format!("/teams/{team}/members/{user_id}/remove"), body).await {
      Ok(v) => {
        refresh(a).await.ok();
        sync_soon();
        return Ok(v);
      }
      // Someone joined or left meanwhile: once more with the new list.
      Err(e) if e.is("rekey_needed") => continue,
      Err(e) => return Err(api_err(e)),
    }
  }
  Err(err(coded("rekey_needed", "the team changed while this was sent; try again")))
}

#[tauri::command]
pub async fn sync_team_remove(team: String, user_id: String) -> CmdResult<Value> {
  let a = signed_in()?;
  remove(&a, &team, &user_id).await
}

/// Leave a team. Its profiles go from this account's devices.
#[tauri::command]
pub async fn sync_team_leave(team: String) -> CmdResult<Value> {
  let a = signed_in()?;
  let me = a.user_id.clone();
  remove(&a, &team, &me).await
}

/// Hand the team to another member.
#[tauri::command]
pub async fn sync_team_transfer(team: String, user_id: String) -> CmdResult<Value> {
  let a = signed_in()?;
  a.api().post(&format!("/teams/{team}/owner"), json!({ "userId": user_id })).await.map_err(api_err)?;
  Ok(json!(refresh(&a).await?))
}

/// Who opened which of the team's profiles, how often and how long.
#[tauri::command]
pub async fn sync_team_stats(team: String, days: Option<i64>) -> CmdResult<Value> {
  let a = signed_in()?;
  let d = days.unwrap_or(30).clamp(1, 180);
  a.api().get(&format!("/teams/{team}/stats?days={d}")).await.map_err(api_err)
}

/// Move profiles into a team (into one of its folders, or none), or back to
/// this account's own space (`team` none). Open profiles cannot move.
#[tauri::command]
pub async fn sync_move_profiles(ids: Vec<String>, team: Option<String>, group: Option<String>) -> CmdResult<Value> {
  let a = signed_in()?;
  let teams = refresh(&a).await?;
  let folder = group.clone().unwrap_or_default();
  if let Some(t) = team.as_deref() {
    let info = teams.iter().find(|x| x.id == t).ok_or_else(|| err(coded("team_gone", "this account is not in that team")))?;
    if info.no_key {
      return Err(err(coded("sync_no_key", "this device cannot open the team's key yet")));
    }
    if !info.can_file(&folder) {
      return Err(err(coded("team_forbidden", "your role in this team does not allow adding profiles there")));
    }
  }
  let lib = crate::profiles::library();
  if let Some(g) = group.as_deref() {
    let ok = lib.groups.iter().any(|x| x.id == g && x.team == team);
    if !ok {
      return Err(err(coded("bad_request", "that group is not in the chosen place")));
    }
  }
  let mut moved = Vec::new();
  let mut skipped = Vec::new();
  for id in &ids {
    let Ok(p) = crate::profiles::get(id) else { continue };
    if p.team == team && p.group_id == group {
      continue;
    }
    if crate::profiles::is_running(id) {
      skipped.push(id.clone());
      continue;
    }
    // Taking a profile out of a team deletes it there: the role must allow it.
    if let Some(from) = p.team.as_deref() {
      let can = teams.iter().any(|t| t.id == from && t.can_file(p.group_id.as_deref().unwrap_or("")));
      if !can {
        skipped.push(id.clone());
        continue;
      }
    }
    moved.push(id.clone());
  }
  let (to_team, to_group, list) = (team.clone(), group.clone(), moved.clone());
  crate::profiles::mutate_library(move |_, profiles| {
    for id in &list {
      if let Some(p) = profiles.get_mut(id) {
        p.team = to_team.clone();
        p.group_id = to_group.clone();
      }
    }
    Ok(((), list.clone()))
  })
  .map_err(err)?;
  for id in &moved {
    // Its browser data goes up again, to the new place.
    super::mark_dirty(id);
  }
  sync_soon();
  Ok(json!({ "moved": moved, "skipped": skipped }))
}
