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
  ("POST", "/api/v1/proxies/check"),
  ("GET", "/api/v1/extensions"),
  ("GET", "/api/v1/recipes"),
  ("POST", "/api/v1/recipes"),
  ("GET", "/api/v1/recipes/{id}"),
  ("PATCH", "/api/v1/recipes/{id}"),
  ("DELETE", "/api/v1/recipes/{id}"),
  ("POST", "/api/v1/recipes/{id}/run"),
  ("GET", "/api/v1/runs"),
  ("GET", "/api/v1/runs/{id}"),
  ("POST", "/api/v1/runs/{id}/cancel"),
  ("GET", "/api/v1/tables"),
  ("GET", "/api/v1/tables/{id}/rows"),
  ("POST", "/api/v1/tables/{id}/rows"),
  ("DELETE", "/api/v1/tables/{id}"),
  ("GET", "/api/v1/tasks"),
  ("POST", "/api/v1/tasks/{id}/run"),
  ("GET", "/api/v1/agent/handoff"),
  ("POST", "/api/v1/agent/questions/{id}/answer"),
  ("POST", "/api/v1/profiles/{id}/take-control"),
  ("POST", "/api/v1/profiles/{id}/return-control"),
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
    .route("/api/v1/proxies/check", post(check_proxies))
    .route("/api/v1/extensions", get(list_extensions))
    .route("/api/v1/recipes", get(list_recipes).post(create_recipe))
    .route("/api/v1/recipes/{id}", get(get_recipe).patch(patch_recipe).delete(delete_recipe))
    .route("/api/v1/recipes/{id}/run", post(run_recipe))
    .route("/api/v1/runs", get(list_runs))
    .route("/api/v1/runs/{id}", get(get_run))
    .route("/api/v1/runs/{id}/cancel", post(cancel_run))
    .route("/api/v1/tables", get(list_tables))
    .route("/api/v1/tables/{id}/rows", get(table_rows).post(append_rows))
    .route("/api/v1/tables/{id}", axum::routing::delete(delete_table))
    .route("/api/v1/tasks", get(list_tasks))
    .route("/api/v1/tasks/{id}/run", post(run_task))
    .route("/api/v1/agent/handoff", get(agent_handoff))
    .route("/api/v1/agent/questions/{id}/answer", post(answer_question))
    .route("/api/v1/profiles/{id}/take-control", post(take_control))
    .route("/api/v1/profiles/{id}/return-control", post(return_control))
    .route("/mcp", post(super::mcp::handle).get(super::mcp::no_stream).delete(super::mcp::no_stream))
    // After the routes: it applies to those already added.
    .method_not_allowed_fallback(method_not_allowed)
    .fallback(not_found)
    .with_state(ctx)
}

async fn not_found() -> ApiError {
  ApiError::new(StatusCode::NOT_FOUND, "not_found", "no such route; GET /api/v1 lists them")
}

/// A known route with another method: the same JSON error as every other one
/// (axum's own 405 has an empty body).
async fn method_not_allowed() -> ApiError {
  ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "this route does not take that method; GET /api/v1 lists each route's methods")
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
  Ok(Json(create_profiles_value(body(&b)?).await?))
}

/// Makes profiles from the API's body shape; the MCP and agent tools use it too.
pub(crate) async fn create_profiles_value(mut b: Value) -> Result<Value, ApiError> {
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
  input["settings"]["engine"] = match input["settings"].get("engine").filter(|e| !e.is_null()) {
    Some(e) => json!(engine_of(e)?),
    None => json!(settings::get().default_engine),
  };
  if input["settings"].get("os").is_none() {
    input["settings"]["os"] = json!("auto");
  }
  let input: profiles::CreateInput = serde_json::from_value(input).map_err(|e| ApiError::bad(e.to_string()))?;
  let r = profiles::create(input).await?;
  if r.ids.is_empty() {
    return Err(r.error.map(ApiError::from).unwrap_or_else(|| ApiError::bad("no profile was made")));
  }
  let items: Vec<Value> = r.ids.iter().filter_map(|id| profiles::get(id).ok()).map(|p| profiles::view(&p)).collect();
  Ok(json!({ "items": items, "failed": r.failed, "error": r.error }))
}

async fn get_profile(Path(id): Path<String>) -> ApiResult {
  Ok(Json(profiles::view(&profiles::get(&id)?)))
}

/// The engine a script names, in any case. Anything else is refused: the
/// profile store would quietly turn it into a Camouwolf profile.
fn engine_of(v: &Value) -> Result<String, ApiError> {
  let name = v.as_str().map(|s| s.trim().to_lowercase()).unwrap_or_default();
  if profiles::ENGINES.contains(&name.as_str()) {
    Ok(name)
  } else {
    Err(ApiError::bad(format!("unknown engine {v}: use {}", profiles::ENGINES.iter().map(|e| format!("\"{e}\"")).collect::<Vec<_>>().join(" or "))))
  }
}

async fn patch_profile(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let mut patch = body(&b)?;
  // The engine is not changed by a patch (the app's "Switch browser engine"
  // moves the data and makes a new fingerprint); sending the profile's own back is fine.
  if let Some(e) = patch.get("engine").filter(|e| !e.is_null()) {
    let engine = engine_of(e)?;
    if engine != profiles::get(&id)?.engine {
      return Err(ApiError::bad("a profile's engine cannot be changed through the API; use “Switch browser engine” in the app"));
    }
  }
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
  let stopped = launcher::close_and_wait(&id, 60).await?;
  Ok(Json(json!({ "id": id, "stopped": stopped })))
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
  for id in ids {
    set.spawn(async move {
      let r = launcher::close_and_wait(&id, 60).await;
      (id, r)
    });
  }
  // Like POST /profiles/{id}/stop: the answer comes once each profile is down,
  // so the next call on it (edit, start, delete) does not find it closing.
  let (mut stopped, mut failed) = (Vec::new(), Vec::new());
  while let Some(joined) = set.join_next().await {
    match joined {
      Ok((id, Ok(true))) => stopped.push(json!(id)),
      Ok((id, Ok(false))) => failed.push(json!({ "id": id, "error": "still closing after 60 s" })),
      Ok((id, Err(e))) => failed.push(json!({ "id": id, "error": crate::logging::redact(&format!("{e:#}")) })),
      Err(e) => tracing::warn!("closing a profile failed: {e}"),
    }
  }
  Ok(Json(json!({ "stopped": stopped, "failed": failed })))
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
    // With its code: unreadable text (bad_cookies) is the caller's mistake, a 400.
    let set = engine::get().call_coded("transfer.parseCookies", json!({ "text": text }), Duration::from_secs(60)).await.map_err(ApiError::from)?;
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
    serde_json::from_value(json!({ "name": b["name"], "color": b["color"], "allowDirect": b["allowDirect"] })).map_err(|e| ApiError::bad(e.to_string()))?;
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

/// {ids?: [...], lookup?: true}: checks those proxies (all without ids) and
/// returns each one's result, as kept on it: alive, exit IP and place,
/// latency, and whether it carries UDP (udp, udpIp, udpError).
async fn check_proxies(b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let ids: Vec<String> = match b.get("ids") {
    None | Some(Value::Null) => proxies::list().iter().filter_map(|p| p["id"].as_str().map(str::to_string)).collect(),
    Some(v) => serde_json::from_value(v.clone()).map_err(|_| ApiError::bad("ids must be a list of proxy ids"))?,
  };
  let lookup = b.get("lookup").and_then(Value::as_bool).unwrap_or(true);
  let summary = proxies::check(ids.clone(), lookup).await?;
  let items: Vec<Value> = ids
    .iter()
    .filter_map(|id| proxies::get(id))
    .map(|e| json!({ "id": e.id, "name": e.name, "kind": e.kind, "host": e.host, "port": e.port, "check": e.check }))
    .collect();
  Ok(Json(json!({ "total": summary["total"], "alive": summary["alive"], "items": items })))
}

async fn list_extensions() -> ApiResult {
  Ok(Json(json!({ "items": extensions::list() })))
}


/* ------------------------------------------------------------ automation */

use crate::automation::{handoff, recipes, runs, tables, tasks};

fn recipe_summary(r: &recipes::Recipe) -> Value {
  json!({
    "id": r.id, "name": r.name, "description": r.description, "variables": r.variables,
    "steps": r.steps.len(), "updatedAt": r.updated_at, "lastRunAt": r.last_run_at,
  })
}

async fn list_recipes() -> ApiResult {
  Ok(Json(json!({ "items": recipes::list().iter().map(recipe_summary).collect::<Vec<_>>() })))
}

/// A recipe as exported from the app, or a bare {name, steps, …}.
async fn create_recipe(b: Bytes) -> ApiResult {
  let r = recipes::import_value(body(&b)?)?;
  Ok(Json(serde_json::to_value(r).unwrap_or_default()))
}

async fn get_recipe(Path(id): Path<String>) -> ApiResult {
  Ok(Json(serde_json::to_value(recipes::find(&id)?).unwrap_or_default()))
}

async fn patch_recipe(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let patch = body(&b)?;
  let mut r = serde_json::to_value(recipes::find(&id)?).unwrap_or_default();
  for k in ["name", "description", "variables", "steps"] {
    if let Some(v) = patch.get(k) {
      r[k] = v.clone();
    }
  }
  let r: recipes::Recipe = serde_json::from_value(r).map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", e.to_string()))?;
  Ok(Json(serde_json::to_value(recipes::save(r)?).unwrap_or_default()))
}

async fn delete_recipe(Path(id): Path<String>) -> ApiResult {
  let r = recipes::find(&id)?;
  recipes::delete(&r.id)?;
  Ok(Json(json!({ "deleted": r.id })))
}

/// Profiles by id or name; groups by id or name.
fn resolve(list: &Value, groups: bool) -> Result<Vec<String>, ApiError> {
  let items: Vec<String> = match list {
    Value::Null => vec![],
    Value::String(s) => vec![s.clone()],
    Value::Array(a) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
    _ => return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "give a list of ids or names")),
  };
  let store = profiles::STORE.read();
  items
    .into_iter()
    .map(|key| {
      let lower = key.trim().to_lowercase();
      let found = if groups {
        store.library.groups.iter().find(|g| g.id == key || g.name.to_lowercase() == lower).map(|g| g.id.clone())
      } else {
        store
          .profiles
          .get(&key)
          .filter(|p| p.deleted_at.is_none())
          .map(|p| p.id.clone())
          .or_else(|| store.profiles.values().find(|p| p.deleted_at.is_none() && p.name.to_lowercase() == lower).map(|p| p.id.clone()))
      };
      found.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "not_found", format!("no {} \"{key}\"", if groups { "group" } else { "profile" })))
    })
    .collect()
}

/// Waits up to `secs` for a run to end; the run as it is then.
async fn wait_run(id: &str, secs: u64) -> Result<runs::Run, ApiError> {
  let end = std::time::Instant::now() + Duration::from_secs(secs.min(3600));
  loop {
    let r = runs::get(id)?;
    if r.state != "running" || std::time::Instant::now() >= end {
      return Ok(r);
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
  }
}

/// Body: {profiles, groups, tags, vars, dataTable, dataMode, concurrency,
/// headless, keepOpen, retries, outputTable, wait (seconds)} and the other
/// RunRequest fields. With `wait` the answer is the finished run.
async fn run_recipe(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let mut b = body(&b)?;
  let recipe = recipes::find(&id)?;
  let profile_ids = resolve(&b["profiles"], false)?;
  let group_ids = resolve(&b["groups"], true)?;
  let wait = b["wait"].as_u64().unwrap_or(0);
  if let Value::Object(o) = &mut b {
    for k in ["profiles", "groups", "wait"] {
      o.remove(k);
    }
  }
  let mut req: runs::RunRequest = serde_json::from_value(b).map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, "bad_request", e.to_string()))?;
  req.recipe_id = recipe.id;
  req.profile_ids.extend(profile_ids);
  req.group_ids.extend(group_ids);
  req.source = "api".into();
  let run = runs::start(req)?;
  let r = if wait > 0 { wait_run(&run, wait).await? } else { runs::get(&run)? };
  Ok(Json(serde_json::to_value(r).unwrap_or_default()))
}

async fn list_runs(Query(q): Q) -> ApiResult {
  let limit = q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50);
  let recipe = match q.get("recipe") {
    Some(k) => Some(recipes::find(k)?.id),
    None => None,
  };
  Ok(Json(json!({ "items": runs::list(limit, recipe.as_deref()) })))
}

/// `?wait=seconds` holds the answer until the run ends.
async fn get_run(Path(id): Path<String>, Query(q): Q) -> ApiResult {
  let wait = q.get("wait").and_then(|v| v.parse().ok()).unwrap_or(0);
  Ok(Json(serde_json::to_value(wait_run(&id, wait).await?).unwrap_or_default()))
}

async fn cancel_run(Path(id): Path<String>) -> ApiResult {
  runs::cancel(&id)?;
  Ok(Json(json!({ "cancelled": id })))
}

async fn list_tables() -> ApiResult {
  Ok(Json(json!({ "items": tables::list() })))
}

async fn table_rows(Path(id): Path<String>, Query(q): Q) -> ApiResult {
  let offset = q.get("offset").and_then(|v| v.parse().ok()).unwrap_or(0);
  let limit = q.get("limit").and_then(|v| v.parse().ok()).unwrap_or(1000);
  let page = tables::rows(&id, offset, limit, q.get("search").map(String::as_str).unwrap_or(""))?;
  let rows: Vec<Value> = page.rows.into_iter().map(|(_, r)| Value::Object(r)).collect();
  Ok(Json(json!({ "table": page.table, "total": page.total, "offset": offset, "rows": rows })))
}

/// Rows as an array of objects, or {rows: [...]}; the table is made when no table has the name.
async fn append_rows(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  let list = b.get("rows").cloned().unwrap_or(b);
  let Value::Array(items) = list else { return Err(ApiError::new(StatusCode::BAD_REQUEST, "bad_request", "give rows: an array of objects")) };
  let rows: Vec<tables::Row> = items.into_iter().filter_map(|v| v.as_object().cloned()).collect();
  let added = rows.len();
  let t = tables::append(&id, rows)?;
  Ok(Json(json!({ "table": t, "added": added })))
}

async fn delete_table(Path(id): Path<String>) -> ApiResult {
  tables::delete(&id)?;
  Ok(Json(json!({ "deleted": id })))
}

async fn list_tasks() -> ApiResult {
  Ok(Json(tasks::list()))
}

/* ------------------------------------------------------------ the user in the agent's loop */

/// The questions AI agents wait on, and the profiles the user has taken over.
async fn agent_handoff() -> ApiResult {
  Ok(Json(handoff::view()))
}

/// {"answer": "…"} or {"dismiss": true}.
async fn answer_question(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  handoff::answer(&id, b["answer"].as_str(), b["dismiss"] == json!(true)).await?;
  Ok(Json(json!({ "answered": id })))
}

/// The user (a script on their behalf) takes a running profile: agents using it wait, MCP clients are refused.
async fn take_control(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  profiles::get(&id)?;
  let t = handoff::TakeOver { by: "user".into(), source: "user".into(), reason: b["reason"].as_str().unwrap_or("").to_string(), chat: None };
  let h = handoff::take_over(&id, t).await?;
  Ok(Json(serde_json::to_value(h).unwrap_or_default()))
}

/// Gives a profile back to the agents, with {"note": "…"} for them.
async fn return_control(Path(id): Path<String>, b: Bytes) -> ApiResult {
  let b = body(&b)?;
  profiles::get(&id)?;
  let h = handoff::give_back_profile(&id, b["note"].as_str()).await?;
  Ok(Json(json!({ "returned": h.profile_id, "holdId": h.id })))
}

/// A recipe task answers with its run (GET /runs/{id} follows it); an AI agent
/// task with the chat it started, which is not a run.
async fn run_task(Path(id): Path<String>) -> ApiResult {
  let kind = tasks::kind_of(&id);
  let started = tasks::start(&id, "api")?;
  if kind.as_deref() == Some("agent") {
    return Ok(Json(json!({ "started": true, "kind": "agent", "taskId": id, "chatId": started })));
  }
  Ok(Json(serde_json::to_value(runs::get(&started)?).unwrap_or_default()))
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

  #[test]
  fn engines_are_named_exactly() {
    assert_eq!(engine_of(&json!("camoucat")).unwrap(), "camoucat");
    assert_eq!(engine_of(&json!(" Camouwolf ")).unwrap(), "camouwolf");
    for bad in [json!("netscape"), json!("camoucatt"), json!(""), json!(3)] {
      let e = engine_of(&bad).unwrap_err();
      assert_eq!((e.status, e.code.as_str()), (StatusCode::BAD_REQUEST, "bad_request"), "{bad}");
    }
  }

  #[tokio::test]
  async fn an_unknown_engine_makes_no_profile() {
    // Refused before anything is written (the store would turn it into Camouwolf).
    let e = create_profiles_value(json!({ "name": "Netscape?", "engine": "netscape" })).await.unwrap_err();
    assert_eq!(e.status, StatusCode::BAD_REQUEST);
    assert!(e.message.contains("unknown engine \"netscape\""), "{}", e.message);
    let e = create_profiles_value(json!({ "settings": { "name": "X", "engine": "Firefox" }, "count": 2 })).await.unwrap_err();
    assert_eq!(e.status, StatusCode::BAD_REQUEST);
  }

  /// One raw HTTP/1.1 request to the router: (status line, headers and body).
  async fn raw(method: &str, path: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = router(Arc::new(Ctx { port, token: "t".into() }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    server.abort();
    out
  }

  #[tokio::test]
  async fn a_wrong_method_gets_a_json_error() {
    for (method, path) in [("PUT", "/api/v1/status"), ("DELETE", "/api/v1/groups"), ("PUT", "/api/v1/profiles"), ("GET", "/api/v1/stop-all")] {
      let r = raw(method, path).await;
      assert!(r.starts_with("HTTP/1.1 405"), "{method} {path}: {r}");
      assert!(r.to_ascii_lowercase().contains("content-type: application/json"), "{method} {path}: {r}");
      assert!(r.contains(r#""code":"method_not_allowed""#), "{method} {path}: {r}");
    }
    // A route that does not exist is still a 404.
    let r = raw("GET", "/api/v1/nothing-here").await;
    assert!(r.starts_with("HTTP/1.1 404") && r.contains(r#""code":"not_found""#), "{r}");
  }
}
