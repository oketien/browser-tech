//! The API's routes, version 1. Each one calls what the window's command
//! calls, so a profile made or opened by a script looks and behaves the same.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use super::{ApiError, ApiResult, Ctx};
use crate::profiles::launcher::{self, LaunchOpts};
use crate::profiles::{self, extensions, proxies, sitedata};
use crate::{engine, settings};

type Q = Query<HashMap<String, String>>;

/// Every route, for `GET /api/v1` and the window's reference.
pub const ROUTES: &[(&str, &str)] = &[
  ("GET", "/api/v1/status"),
  ("GET", "/api/v1/profiles"),
  ("POST", "/api/v1/profiles"),
  ("GET", "/api/v1/profiles/{id}"),
  ("PATCH", "/api/v1/profiles/{id}"),
  ("DELETE", "/api/v1/profiles/{id}"),
  ("POST", "/api/v1/profiles/{id}/restore"),
  ("POST", "/api/v1/profiles/{id}/start"),
  ("POST", "/api/v1/profiles/{id}/stop"),
  ("POST", "/api/v1/profiles/{id}/kill"),
  ("GET", "/api/v1/profiles/{id}/automation"),
  ("POST", "/api/v1/profiles/{id}/open"),
  ("GET", "/api/v1/profiles/{id}/tabs"),
  ("GET", "/api/v1/profiles/{id}/cookies"),
  ("POST", "/api/v1/profiles/{id}/cookies"),
  ("POST", "/api/v1/profiles/{id}/fingerprint"),
  ("GET", "/api/v1/running"),
  ("POST", "/api/v1/stop-all"),
  ("GET", "/api/v1/groups"),
  ("POST", "/api/v1/groups"),
  ("GET", "/api/v1/proxies"),
  ("POST", "/api/v1/proxies"),
  ("GET", "/api/v1/extensions"),
];

pub fn router(ctx: Arc<Ctx>) -> Router {
  Router::new()
    .route("/api/v1", get(index))
    .route("/api/v1/status", get(status))
    .route("/api/v1/profiles", get(list_profiles).post(create_profiles))
    .route("/api/v1/profiles/{id}", get(get_profile).patch(patch_profile).delete(delete_profile))
    .route("/api/v1/profiles/{id}/restore", post(restore))
    .route("/api/v1/profiles/{id}/start", post(start))
    .route("/api/v1/profiles/{id}/stop", post(stop))
    .route("/api/v1/profiles/{id}/kill", post(kill))
    .route("/api/v1/profiles/{id}/automation", get(automation))
    .route("/api/v1/profiles/{id}/open", post(open_url))
    .route("/api/v1/profiles/{id}/tabs", get(tabs))
    .route("/api/v1/profiles/{id}/cookies", get(cookies).post(set_cookies))
    .route("/api/v1/profiles/{id}/fingerprint", post(regenerate))
    .route("/api/v1/running", get(running))
    .route("/api/v1/stop-all", post(stop_all))
    .route("/api/v1/groups", get(groups).post(create_group))
    .route("/api/v1/proxies", get(list_proxies).post(create_proxy))
    .route("/api/v1/extensions", get(list_extensions))
    .fallback(not_found)
    .with_state(ctx)
}

async fn not_found() -> ApiError {
  ApiError::new(StatusCode::NOT_FOUND, "not_found", "no such route; GET /api/v1 lists them")
}

/// A JSON body, or {} when there is none.
fn body(b: &Bytes) -> Result<Value, ApiError> {
  if b.iter().all(u8::is_ascii_whitespace) {
    return Ok(json!({}));
  }
  serde_json::from_slice(b).map_err(|e| ApiError::bad(format!("the body is not JSON: {e}")))
}

fn flag(q: &HashMap<String, String>, k: &str) -> Option<bool> {
  q.get(k).map(|v| matches!(v.as_str(), "1" | "true" | "yes"))
}

/* ------------------------------------------------------------ app */

async fn index() -> ApiResult {
  let routes: Vec<Value> = ROUTES.iter().map(|(m, p)| json!({ "method": m, "path": p })).collect();
  Ok(Json(json!({ "version": 1, "routes": routes })))
}

async fn status(State(ctx): State<Arc<Ctx>>) -> ApiResult {
  let e = engine::get().status();
  Ok(Json(json!({
    "app": { "name": "Camou Manager", "version": env!("CARGO_PKG_VERSION"), "os": std::env::consts::OS },
    "engine": e,
    "api": { "version": 1, "port": ctx.port },
    "running": launcher::running_count(),
    "profiles": profiles::store_read().profiles.values().filter(|p| p.deleted_at.is_none()).count(),
  })))
}

/* ------------------------------------------------------------ profiles */

async fn list_profiles(Query(q): Q) -> ApiResult {
  let search = q.get("search").map(|s| s.to_lowercase()).filter(|s| !s.is_empty());
  let group = q.get("group").filter(|s| !s.is_empty()).map(|g| group_id_of(g)).transpose()?;
  let trash = flag(&q, "trash").unwrap_or(false);
  let running = flag(&q, "running");
  let limit = q.get("limit").and_then(|v| v.parse::<usize>().ok()).unwrap_or(usize::MAX);
  let offset = q.get("offset").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
  let all: Vec<Value> = profiles::list()
    .into_iter()
    .filter(|p| p["deletedAt"].is_null() != trash)
    .filter(|p| search.as_ref().is_none_or(|s| p["name"].as_str().unwrap_or("").to_lowercase().contains(s) || p["notes"].as_str().unwrap_or("").to_lowercase().contains(s)))
    .filter(|p| group.as_ref().is_none_or(|g| p["groupId"].as_str() == Some(g.as_str())))
    .filter(|p| q.get("tag").is_none_or(|t| p["tags"].as_array().is_some_and(|a| a.iter().any(|x| x.as_str() == Some(t.as_str())))))
    .filter(|p| q.get("engine").is_none_or(|e| p["engine"].as_str() == Some(e.as_str())))
    .filter(|p| running.is_none_or(|r| p["running"].as_bool() == Some(r)))
    .collect();
  let total = all.len();
  let items: Vec<Value> = all.into_iter().skip(offset).take(limit).collect();
  Ok(Json(json!({ "total": total, "items": items })))
}

/// A group by id or by name.
fn group_id_of(g: &str) -> Result<String, ApiError> {
  let lib = profiles::library();
  lib
    .groups
    .iter()
    .find(|x| x.id == g)
    .or_else(|| lib.groups.iter().find(|x| x.name.eq_ignore_ascii_case(g.trim())))
    .map(|x| x.id.clone())
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "not_found", format!("no group “{g}”")))
}

/// What a script finds easier to write: "proxy" as one line
/// ("socks5://user:pass@host:port", "host:port:user:pass", a vless:// link),
/// "group" as a name.
fn shorthand(s: &mut Value) -> Result<(), ApiError> {
  let Some(o) = s.as_object_mut() else { return Err(ApiError::bad("the profile settings must be an object")) };
  if let Some(line) = o.get("proxy").and_then(Value::as_str).map(str::trim).map(str::to_string) {
    let v = if line.is_empty() || line.eq_ignore_ascii_case("none") {
      json!({ "kind": "none", "proxyId": null })
    } else {
      let e = proxies::parse_line(&line, "http").ok_or_else(|| ApiError::bad(format!("cannot read the proxy “{line}”")))?;
      json!({ "kind": e.kind, "host": e.host, "port": e.port, "username": e.username, "password": e.password, "config": e.config, "proxyId": null })
    };
    o.insert("proxy".into(), v);
  }
  if let Some(g) = o.remove("group") {
    let id = match g.as_str().map(str::trim) {
      Some("") | None => Value::Null,
      Some(name) => json!(group_id_of(name)?),
    };
    o.insert("groupId".into(), id);
  }
  Ok(())
}

async fn create_profiles(b: Bytes) -> ApiResult {
  let mut b = body(&b)?;
  // Either the window's shape {settings, count, namePattern} or the settings alone.
  let mut input = if b.get("settings").is_some() {
    b
  } else {
    let o = b.as_object_mut().ok_or_else(|| ApiError::bad("the body must be an object"))?;
    let mut meta = serde_json::Map::new();
    for k in ["count", "namePattern", "startNumber", "password", "passwordHint", "encryptData"] {
      if let Some(v) = o.remove(k) {
        meta.insert(k.into(), v);
      }
    }
    meta.insert("settings".into(), b);
    Value::Object(meta)
  };
  shorthand(&mut input["settings"])?;
  if input["settings"].get("engine").is_none() {
    input["settings"]["engine"] = json!(settings::get().default_engine);
  }
  if input["settings"].get("os").is_none() {
    input["settings"]["os"] = json!("auto");
  }
  let input: profiles::CreateInput = serde_json::from_value(input).map_err(|e| ApiError::bad(e.to_string()))?;
  let r = profiles::create(input).await?;
  if r.ids.is_empty() {
    return Err(r.error.map(ApiError::from).unwrap_or_else(|| ApiError::bad("no profile was made")));
  }
  let items: Vec<Value> = r.ids.iter().filter_map(|id| profiles::get(id).ok()).map(|p| profiles::view(&p)).collect();
  Ok(Json(json!({ "items": items, "failed": r.failed, "error": r.error })))
}

async fn get_profile(Path(id): Path<String>) -> ApiResult {
  Ok(Json(profiles::view(&profiles::get(&id)?)))
}

async fn patch_profile(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let mut patch = body(&b)?;
  shorthand(&mut patch)?;
  Ok(Json(profiles::update(&id, patch).await?))
}

async fn delete_profile(Path(id): Path<String>, Query(q): Q) -> ApiResult {
  profiles::get(&id)?;
  let permanent = flag(&q, "permanent").unwrap_or(false);
  let r = if permanent { profiles::delete_permanently(std::slice::from_ref(&id))? } else { profiles::trash(std::slice::from_ref(&id))? };
  if r.updated.is_empty() {
    return Err(ApiError::new(StatusCode::CONFLICT, "busy", "the profile is open, locked or busy; close it first"));
  }
  Ok(Json(json!({ "id": id, "deleted": if permanent { "permanently" } else { "trash" } })))
}

async fn restore(Path(id): Path<String>) -> ApiResult {
  profiles::restore(std::slice::from_ref(&id))?;
  Ok(Json(profiles::view(&profiles::get(&id)?)))
}

/* ------------------------------------------------------------ running */

/// Waits until the profile is open (another call may be opening it).
async fn wait_running(id: &str, secs: u64) -> Result<(), ApiError> {
  for _ in 0..secs * 4 {
    match launcher::run_info(id).map(|r| r.state) {
      Some(s) if s == "running" || s == "unresponsive" => return Ok(()),
      Some(_) => tokio::time::sleep(Duration::from_millis(250)).await,
      None => return Err(ApiError::new(StatusCode::CONFLICT, "not_running", "the profile closed while it was opening")),
    }
  }
  Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "timeout", "the profile did not finish opening"))
}

/// Opens the profile (or finds it open) and says where to connect.
async fn start(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let opts = LaunchOpts {
    headless: b["headless"].as_bool().unwrap_or(false),
    remote_debugging: b["remoteDebugging"].as_bool().unwrap_or(false),
  };
  let mut started = false;
  if launcher::run_info(&id).is_none() {
    match launcher::launch_opts(&id, opts).await {
      Ok(_) => started = true,
      Err(e) if format!("{e}").starts_with("[running]") => {}
      Err(e) => return Err(e.into()),
    }
  }
  wait_running(&id, 180).await?;
  if let Some(url) = b["url"].as_str().filter(|u| !u.trim().is_empty()) {
    launcher::control(&id, "openUrl", json!({ "url": url })).await?;
  }
  let automation = launcher::automation(&id).await?;
  Ok(Json(json!({ "started": started, "profile": profiles::view(&profiles::get(&id)?), "automation": automation })))
}

/// Closes the profile and waits until its data is put away, so it can open again at once.
async fn stop(Path(id): Path<String>) -> ApiResult {
  profiles::get(&id)?;
  launcher::close(&id).await?;
  for _ in 0..240 {
    if launcher::run_info(&id).is_none() {
      return Ok(Json(json!({ "id": id, "stopped": true })));
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
  }
  Ok(Json(json!({ "id": id, "stopped": false })))
}

async fn kill(Path(id): Path<String>) -> ApiResult {
  profiles::get(&id)?;
  launcher::kill(&id).await?;
  Ok(Json(json!({ "id": id, "killed": true })))
}

async fn automation(Path(id): Path<String>) -> ApiResult {
  profiles::get(&id)?;
  Ok(Json(launcher::automation(&id).await?))
}

async fn open_url(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let url = b["url"].as_str().filter(|u| !u.trim().is_empty()).ok_or_else(|| ApiError::bad("url is required"))?;
  Ok(Json(launcher::control(&id, "openUrl", json!({ "url": url })).await?))
}

async fn tabs(Path(id): Path<String>) -> ApiResult {
  Ok(Json(launcher::control(&id, "tabs", json!({})).await?))
}

async fn running() -> ApiResult {
  let items: Vec<Value> = profiles::list()
    .into_iter()
    .filter(|p| p["running"].as_bool() == Some(true))
    .map(|p| json!({ "id": p["id"], "name": p["name"], "engine": p["engine"], "run": p["run"] }))
    .collect();
  Ok(Json(json!({ "items": items })))
}

async fn stop_all() -> ApiResult {
  let ids: Vec<String> = profiles::list().into_iter().filter(|p| p["running"].as_bool() == Some(true)).filter_map(|p| p["id"].as_str().map(str::to_string)).collect();
  let mut set = tokio::task::JoinSet::new();
  for id in ids.clone() {
    set.spawn(async move { launcher::close(&id).await });
  }
  while set.join_next().await.is_some() {}
  Ok(Json(json!({ "stopped": ids })))
}

/* ------------------------------------------------------------ data */

async fn cookies(Path(id): Path<String>, Query(q): Q) -> ApiResult {
  Ok(Json(sitedata::cookies_list(&id, flag(&q, "expired").unwrap_or(false)).await?))
}

/// {cookies: [...]}, a bare array, {text: "<Netscape or JSON file>"}, or the
/// window's {set, remove, clear}.
async fn set_cookies(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let w: sitedata::CookieWrite = if let Some(text) = b.get("text").and_then(Value::as_str) {
    let set = engine::get().call("transfer.parseCookies", json!({ "text": text }), Duration::from_secs(60)).await.map_err(ApiError::from)?;
    if set.as_array().is_none_or(Vec::is_empty) {
      return Err(ApiError::bad("no cookies found in the text"));
    }
    let clear = if b["replace"].as_bool() == Some(true) { json!("all") } else { Value::Null };
    serde_json::from_value(json!({ "set": set, "clear": clear })).map_err(|e| ApiError::bad(e.to_string()))?
  } else if b.is_array() {
    serde_json::from_value(json!({ "set": b })).map_err(|e| ApiError::bad(e.to_string()))?
  } else if let Some(list) = b.get("cookies") {
    serde_json::from_value(json!({ "set": list })).map_err(|e| ApiError::bad(e.to_string()))?
  } else {
    serde_json::from_value(b).map_err(|e| ApiError::bad(e.to_string()))?
  };
  Ok(Json(sitedata::cookies_write(&id, w).await?))
}

async fn regenerate(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let os = b["os"].as_str().map(str::to_string);
  Ok(Json(profiles::regenerate(&id, os).await?))
}

/* ------------------------------------------------------------ library */

async fn groups() -> ApiResult {
  Ok(Json(json!({ "items": profiles::library().groups })))
}

async fn create_group(b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let input: profiles::commands::GroupInput =
    serde_json::from_value(json!({ "name": b["name"], "color": b["color"] })).map_err(|e| ApiError::bad(e.to_string()))?;
  Ok(Json(json!(profiles::commands::groups_save(input)?)))
}

async fn list_proxies() -> ApiResult {
  Ok(Json(json!({ "items": proxies::list() })))
}

/// {line: "socks5://user:pass@host:port", name?} or a whole entry.
async fn create_proxy(b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let mut entry = if let Some(line) = b.get("line").and_then(Value::as_str) {
    proxies::parse_line(line, "http").ok_or_else(|| ApiError::bad(format!("cannot read the proxy “{line}”")))?
  } else {
    serde_json::from_value::<proxies::ProxyEntry>(b.clone()).map_err(|e| ApiError::bad(e.to_string()))?
  };
  if let Some(n) = b.get("name").and_then(Value::as_str) {
    entry.name = n.to_string();
  }
  entry.id = String::new();
  Ok(Json(json!(proxies::save_entry(entry).await?)))
}

async fn list_extensions() -> ApiResult {
  Ok(Json(json!({ "items": extensions::list() })))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn proxy_lines_become_settings() {
    let mut s = json!({ "name": "a", "proxy": "socks5://u:p@10.0.0.2:1080" });
    shorthand(&mut s).unwrap();
    assert_eq!(s["proxy"]["kind"], "socks5");
    assert_eq!(s["proxy"]["host"], "10.0.0.2");
    assert_eq!(s["proxy"]["port"], 1080);
    assert_eq!(s["proxy"]["username"], "u");
    let mut s = json!({ "proxy": "none" });
    shorthand(&mut s).unwrap();
    assert_eq!(s["proxy"]["kind"], "none");
    assert!(shorthand(&mut json!({ "proxy": "not a proxy at all" })).is_err());
  }

  #[test]
  fn empty_bodies_are_objects() {
    assert_eq!(body(&Bytes::from_static(b"")).unwrap(), json!({}));
    assert_eq!(body(&Bytes::from_static(b" \n")).unwrap(), json!({}));
    assert!(body(&Bytes::from_static(b"{nope")).is_err());
  }
}
