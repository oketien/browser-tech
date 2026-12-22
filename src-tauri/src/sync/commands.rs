//! What the window calls for sync.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::Emitter;

use super::{account, engine, local, state};
use crate::profiles::coded;

type CmdResult<T> = Result<T, String>;

fn err(e: anyhow::Error) -> String {
  format!("{e:#}")
}

fn signed_in() -> CmdResult<account::Account> {
  super::account().ok_or_else(|| err(coded("sync_signed_out", "sign in to sync first")))
}

#[tauri::command]
pub fn sync_status() -> Value {
  super::status()
}

#[tauri::command]
pub async fn sync_server_info(server: String) -> CmdResult<Value> {
  let server = super::api::normalize_server(&server).map_err(err)?;
  let mut info = super::api::Api::new(&server, None).info().await.map_err(|e| err(e.into_anyhow()))?;
  info["server"] = json!(server);
  info["insecure"] = json!(super::api::is_insecure_remote(&server));
  Ok(info)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterIn {
  server: String,
  email: String,
  #[serde(default)]
  name: String,
  password: String,
  #[serde(default)]
  invite: String,
}

#[tauri::command]
pub async fn sync_register(input: RegisterIn) -> CmdResult<Value> {
  let r = account::register(&input.server, &input.email, &input.name, &input.password, &input.invite).await.map_err(err)?;
  let view = r.account.view();
  super::signed_in(r.account);
  Ok(json!({ "account": view, "recoveryCode": r.recovery_code }))
}

#[tauri::command]
pub async fn sync_login(server: String, email: String, password: String) -> CmdResult<Value> {
  let a = account::login(&server, &email, &password).await.map_err(err)?;
  let view = a.view();
  super::signed_in(a);
  Ok(view)
}

#[tauri::command]
pub async fn sync_device_start(server: String) -> CmdResult<Value> {
  let out = account::device_start(&server).await.map_err(err)?;
  // Wait for the other device in the background; the window hears the end.
  tauri::async_runtime::spawn(async move {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(600);
    loop {
      if !account::device_waiting() {
        return;
      }
      let result = account::device_poll().await;
      let payload = match result {
        Ok(None) if std::time::Instant::now() < deadline => continue,
        Ok(None) => {
          account::device_cancel();
          json!({ "ok": false, "error": "[sync_code_expired] the code expired; start again" })
        }
        Ok(Some(a)) => {
          let view = a.view();
          super::signed_in(a);
          json!({ "ok": true, "account": view })
        }
        Err(e) => json!({ "ok": false, "error": format!("{e:#}") }),
      };
      if let Some(app) = crate::profiles::app() {
        let _ = app.emit(super::DEVICE_EVENT, payload);
      }
      return;
    }
  });
  Ok(out)
}

#[tauri::command]
pub fn sync_device_cancel() {
  account::device_cancel();
}

#[tauri::command]
pub async fn sync_device_lookup(code: String) -> CmdResult<Value> {
  account::device_lookup(&signed_in()?, &code).await.map_err(err)
}

#[tauri::command]
pub async fn sync_device_approve(code: String, public_key: String) -> CmdResult<()> {
  account::device_approve(&signed_in()?, &code, &public_key).await.map_err(err)
}

#[tauri::command]
pub async fn sync_device_deny(code: String) -> CmdResult<()> {
  account::device_deny(&signed_in()?, &code).await.map_err(err)
}

#[tauri::command]
pub async fn sync_recover(server: String, email: String, code: String, password: String) -> CmdResult<Value> {
  let (a, code) = account::recover(&server, &email, &code, &password).await.map_err(err)?;
  let view = a.view();
  super::signed_in(a);
  Ok(json!({ "account": view, "recoveryCode": code }))
}

#[tauri::command]
pub async fn sync_change_password(current: String, password: String, sign_out_others: bool) -> CmdResult<()> {
  account::change_password(&signed_in()?, &current, &password, sign_out_others).await.map_err(err)
}

#[tauri::command]
pub async fn sync_logout() -> CmdResult<()> {
  super::sign_out().await;
  Ok(())
}

#[tauri::command]
pub async fn sync_delete_account(password: String) -> CmdResult<()> {
  account::delete_account(&signed_in()?, &password).await.map_err(err)?;
  super::sign_out().await;
  Ok(())
}

#[tauri::command]
pub async fn sync_devices() -> CmdResult<Value> {
  signed_in()?.api().get("/devices").await.map_err(|e| err(super::api_error(e)))
}

#[tauri::command]
pub async fn sync_revoke_device(id: String) -> CmdResult<()> {
  signed_in()?.api().delete(&format!("/devices/{id}")).await.map_err(|e| err(super::api_error(e)))?;
  Ok(())
}

#[tauri::command]
pub async fn sync_rename(name: String) -> CmdResult<Value> {
  let a = signed_in()?;
  let res = a.api().post("/account/name", json!({ "name": name })).await.map_err(|e| err(super::api_error(e)))?;
  let mut a2 = a.clone();
  a2.name = res["user"]["name"].as_str().unwrap_or(&a.name).to_string();
  account::store(&a2).map_err(err)?;
  let view = a2.view();
  *super::ACCOUNT.write() = Some(a2);
  super::emit_status();
  Ok(view)
}

#[tauri::command]
pub async fn sync_config_save(patch: Value) -> CmdResult<Value> {
  let before = super::config();
  let mut v = serde_json::to_value(&before).map_err(|e| e.to_string())?;
  if let (Some(o), Some(p)) = (v.as_object_mut(), patch.as_object()) {
    for (k, x) in p {
      o.insert(k.clone(), x.clone());
    }
  }
  let after: super::Config = serde_json::from_value(v).map_err(|e| e.to_string())?;
  super::save_config(&after).map_err(err)?;
  // A kind turned on, or a profile no longer skipped: read everything again.
  let more = (!before.profiles && after.profiles)
    || (!before.browser_data && after.browser_data)
    || (!before.proxies && after.proxies)
    || (!before.extensions && after.extensions)
    || (!before.automation && after.automation)
    || (!before.settings && after.settings)
    || before.skip_profiles.iter().any(|id| !after.skip_profiles.contains(id));
  if more {
    let _guard = super::PASS.lock().await;
    super::reset_cursors();
  }
  super::emit_status();
  super::changed();
  Ok(super::status())
}

/// The first sync on this device: send the profiles already here, or keep
/// them on this device only.
#[tauri::command]
pub async fn sync_first_choice(upload_existing: bool) -> CmdResult<Value> {
  let mut c = super::config();
  if !upload_existing {
    let ids: Vec<String> = crate::profiles::store_read().profiles.keys().cloned().collect();
    for id in ids {
      if !c.skip_profiles.contains(&id) {
        c.skip_profiles.push(id);
      }
    }
  }
  c.first_sync_done = true;
  super::save_config(&c).map_err(err)?;
  super::sync_now(false).await.map_err(err)?;
  Ok(super::status())
}

#[tauri::command]
pub async fn sync_now(full: bool) -> CmdResult<Value> {
  super::sync_now(full).await.map_err(err)?;
  Ok(super::status())
}

/// Profiles kept on this device only, or synced again.
#[tauri::command]
pub async fn sync_skip_profiles(ids: Vec<String>, skip: bool) -> CmdResult<Value> {
  let mut c = super::config();
  for id in &ids {
    if skip && !c.skip_profiles.contains(id) {
      c.skip_profiles.push(id.clone());
    } else if !skip {
      c.skip_profiles.retain(|x| x != id);
    }
  }
  sync_config_save(json!({ "skipProfiles": c.skip_profiles })).await
}

#[tauri::command]
pub fn sync_locks() -> Value {
  json!(super::remote_locks())
}

/// Take a profile from a device that left it open (it crashed, it is off).
#[tauri::command]
pub async fn sync_force_unlock(id: String) -> CmdResult<()> {
  let a = signed_in()?;
  let team = crate::profiles::get(&id).ok().and_then(|p| p.team);
  let ctx = engine::ctx_for(&a, team.as_deref()).await.map_err(err)?;
  ctx.api.delete(&format!("/spaces/{}/locks/{id}?force=true", ctx.space)).await.map_err(|e| err(super::api_error(e)))?;
  super::REMOTE_LOCKS.lock().remove(&id);
  super::emit_locks();
  Ok(())
}

#[tauri::command]
pub async fn sync_conflicts() -> CmdResult<Value> {
  signed_in()?;
  let teams = super::teams();
  let mut list: Vec<Value> = super::all_conflicts()
    .into_iter()
    .map(|(space, c)| {
      let mut v = json!(c);
      if let Some(t) = teams.iter().find(|t| t.id == space) {
        v["team"] = json!(t.id);
        v["teamName"] = json!(t.name);
      }
      v
    })
    .collect();
  list.sort_by(|a, b| b["at"].as_str().cmp(&a["at"].as_str()));
  Ok(json!(list))
}

#[tauri::command]
pub async fn sync_conflicts_clear(id: Option<String>) -> CmdResult<()> {
  signed_in()?;
  let _guard = super::PASS.lock().await;
  for space in super::space_ids() {
    let mut st = state::load(&space);
    let n = st.conflicts.len();
    match &id {
      Some(id) => st.conflicts.retain(|c| &c.id != id),
      None => st.conflicts.clear(),
    }
    if st.conflicts.len() != n {
      state::save(&space, &st).map_err(err)?;
    }
  }
  super::STATUS.lock().conflicts = super::all_conflicts().len();
  super::emit_status();
  Ok(())
}

#[tauri::command]
pub async fn sync_versions(kind: String, id: String, team: Option<String>) -> CmdResult<Value> {
  let a = signed_in()?;
  let ctx = engine::ctx_for(&a, team.as_deref()).await.map_err(err)?;
  ctx.api.get(&format!("/spaces/{}/objects/{kind}/{id}/versions", ctx.space)).await.map_err(|e| err(super::api_error(e)))
}

/// Make an old version the current one again, here and everywhere.
#[tauri::command]
pub async fn sync_restore_version(kind: String, id: String, version: i64, team: Option<String>) -> CmdResult<Value> {
  let a = signed_in()?;
  let ctx = engine::ctx_for(&a, team.as_deref()).await.map_err(err)?;
  {
    let _guard = super::PASS.lock().await;
    restore_one(&ctx, &kind, &id, version).await.map_err(err)?;
  }
  super::sync_now(false).await.map_err(err)?;
  Ok(super::status())
}

async fn restore_one(ctx: &engine::Ctx, kind: &str, id: &str, version: i64) -> anyhow::Result<()> {
  let old = ctx.api.get(&format!("/spaces/{}/objects/{kind}/{id}/versions/{version}", ctx.space)).await.map_err(super::api_error)?;
  let current = match ctx.api.get(&format!("/spaces/{}/objects/{kind}/{id}", ctx.space)).await {
    Ok(v) => v["version"].as_i64().unwrap_or(0),
    Err(e) if e.is("not_found") => 0,
    Err(e) => return Err(super::api_error(e)),
  };
  if old["deleted"] == json!(true) {
    if current > 0 {
      ctx.api.delete(&format!("/spaces/{}/objects/{kind}/{id}?baseVersion={current}", ctx.space)).await.map_err(super::api_error)?;
    }
    return Ok(());
  }
  let r = engine::open_item(ctx, &old)?;
  // Sealed again with today's key: the old one may be gone.
  let sealed = ctx.key.seal_object(&ctx.space, kind, id, serde_json::to_vec(&r.body)?.as_slice());
  ctx
    .api
    .put(
      &format!("/spaces/{}/objects/{kind}/{id}", ctx.space),
      json!({ "baseVersion": current, "body": super::crypto::b64(&sealed), "keyVersion": ctx.key_version, "blobs": old["blobs"], "folder": old["folder"], "action": "restore" }),
    )
    .await
    .map_err(super::api_error)?;
  // Whatever this device has of it is older now: take the server's.
  let key = local::key_of(kind, id);
  let mut st = state::load(&ctx.space);
  if let Some(rec) = st.objects.get_mut(&key) {
    rec.h = "restore".into();
  }
  st.seq = 0;
  state::save(&ctx.space, &st)?;
  if kind == "data" {
    super::mark_dirty(id);
  }
  Ok(())
}

#[tauri::command]
pub async fn sync_snapshots() -> CmdResult<Value> {
  let a = signed_in()?;
  let ctx = engine::ctx(&a).await.map_err(err)?;
  ctx.api.get(&format!("/spaces/{}/snapshots", ctx.space)).await.map_err(|e| err(super::api_error(e)))
}

#[tauri::command]
pub async fn sync_snapshot_create(label: String) -> CmdResult<Value> {
  let a = signed_in()?;
  super::sync_now(false).await.map_err(err)?;
  let ctx = engine::ctx(&a).await.map_err(err)?;
  ctx.api.post(&format!("/spaces/{}/snapshots", ctx.space), json!({ "label": label })).await.map_err(|e| err(super::api_error(e)))
}

#[tauri::command]
pub async fn sync_snapshot_delete(id: String) -> CmdResult<()> {
  let a = signed_in()?;
  let ctx = engine::ctx(&a).await.map_err(err)?;
  ctx.api.delete(&format!("/spaces/{}/snapshots/{id}", ctx.space)).await.map_err(|e| err(super::api_error(e)))?;
  Ok(())
}

/// Put everything back as it was at a restore point. What was made after it
/// is deleted (and stays in the version history).
#[tauri::command]
pub async fn sync_snapshot_restore(id: String) -> CmdResult<Value> {
  let a = signed_in()?;
  super::sync_now(false).await.map_err(err)?;
  let ctx = engine::ctx(&a).await.map_err(err)?;
  let snap = ctx.api.get(&format!("/spaces/{}/snapshots/{id}", ctx.space)).await.map_err(|e| err(super::api_error(e)))?;
  let wanted = snap["objects"].as_object().cloned().unwrap_or_default();
  let cfg = super::config();
  let mut done = 0;
  {
    let _guard = super::PASS.lock().await;
    let st = state::load(&ctx.space);
    for (key, rec) in &st.objects {
      let (kind, oid) = key.split_once('/').unwrap_or(("", ""));
      if !engine::kind_on(&cfg, kind) {
        continue;
      }
      match wanted.get(key).and_then(Value::as_i64) {
        Some(v) if v == rec.v && !rec.d => {}
        Some(v) => {
          restore_one(&ctx, kind, oid, v).await.map_err(err)?;
          done += 1;
        }
        None if !rec.d && ctx.api.delete(&format!("/spaces/{}/objects/{kind}/{oid}?baseVersion={}", ctx.space, rec.v)).await.is_ok() => {
          done += 1;
        }
        None => {}
      }
    }
    for (key, v) in &wanted {
      if st.objects.contains_key(key) {
        continue;
      }
      let (kind, oid) = key.split_once('/').unwrap_or(("", ""));
      if engine::kind_on(&cfg, kind) {
        restore_one(&ctx, kind, oid, v.as_i64().unwrap_or(0)).await.map_err(err)?;
        done += 1;
      }
    }
  }
  super::sync_now(false).await.map_err(err)?;
  Ok(json!({ "restored": done }))
}

#[tauri::command]
pub async fn sync_usage() -> CmdResult<Value> {
  let a = signed_in()?;
  let ctx = engine::ctx(&a).await.map_err(err)?;
  ctx.api.get(&format!("/spaces/{}/usage", ctx.space)).await.map_err(|e| err(super::api_error(e)))
}

#[tauri::command]
pub async fn sync_activity(before: Option<i64>, team: Option<String>) -> CmdResult<Value> {
  let a = signed_in()?;
  let ctx = engine::ctx_for(&a, team.as_deref()).await.map_err(err)?;
  let mut q = Vec::new();
  if let Some(b) = before {
    q.push(format!("before={b}"));
  }
  // A team's members and viewers see only what they did themselves; the
  // owner and admins see everyone's.
  let everyone = ctx.team.as_ref().is_none_or(|t| t.manages());
  if !everyone {
    q.push(format!("user={}", a.user_id));
  }
  let q = if q.is_empty() { String::new() } else { format!("?{}", q.join("&")) };
  let mut out = ctx.api.get(&format!("/spaces/{}/activity{q}", ctx.space)).await.map_err(|e| err(super::api_error(e)))?;
  out["everyone"] = json!(everyone);
  Ok(out)
}

/// The server's admin pages (accounts, invites, sign-up), for admins.
#[tauri::command]
pub async fn sync_admin(method: String, path: String, body: Option<Value>) -> CmdResult<Value> {
  let a = signed_in()?;
  if !path.starts_with("/admin/") || path.contains("..") {
    return Err("only admin pages".into());
  }
  let m = match method.as_str() {
    "GET" => Method::GET,
    "POST" => Method::POST,
    "PATCH" => Method::PATCH,
    "DELETE" => Method::DELETE,
    _ => return Err("bad method".into()),
  };
  a.api().call(m, &path, body).await.map_err(|e| err(super::api_error(e)))
}
