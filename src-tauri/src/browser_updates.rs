//! Background upkeep of browser builds and the GeoIP database: a check shortly
//! after start and then every few hours, an optional automatic download of a
//! new build, and removal of builds it replaced.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::{engine, settings};

pub const UPDATES_EVENT: &str = "browsers://updates";
const FIRST_CHECK: Duration = Duration::from_secs(20);
const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

static CHECKING: AtomicBool = AtomicBool::new(false);
/// Jobs this module started, whose completion may remove older builds.
static AUTO_JOBS: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
static RESTART_PENDING: AtomicBool = AtomicBool::new(false);

pub fn start(app: AppHandle) {
  let engine = engine::get();
  let handle = app.clone();
  engine.on_event(move |event| on_engine_event(&handle, event));

  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(FIRST_CHECK).await;
    loop {
      let s = settings::get();
      if s.check_browser_updates && has_installed_any().await {
        if let Err(e) = check_now(&app, true).await {
          tracing::info!("browser update check: {e}");
        }
      }
      if s.auto_update_geoip {
        geoip_upkeep().await;
      }
      tokio::time::sleep(INTERVAL).await;
    }
  });
}

/// Only builds the user already has get checked on a timer: no network calls
/// for someone who has not set anything up yet.
async fn has_installed_any() -> bool {
  match engine::get().call("browsers.installed", json!({}), Duration::from_secs(60)).await {
    Ok(Value::Array(items)) => !items.is_empty(),
    _ => false,
  }
}

async fn geoip_upkeep() {
  let e = engine::get();
  let installed = e
    .call("geoip.status", json!({}), Duration::from_secs(30))
    .await
    .ok()
    .and_then(|s| s.get("installed").and_then(Value::as_bool))
    .unwrap_or(false);
  // First download happens when the user (or a launch) asks for it.
  if !installed {
    return;
  }
  if let Err(err) = e.call("geoip.update", json!({}), Duration::from_secs(1800)).await {
    tracing::info!("GeoIP refresh: {err}");
  }
}

/// Ask the engine which engines have a newer build; tell the window; in
/// automatic mode start the downloads.
pub async fn check_now(app: &AppHandle, automatic: bool) -> Result<Value, String> {
  if CHECKING.swap(true, Ordering::SeqCst) {
    return Err("a check is already running".into());
  }
  let result = run_check(app, automatic).await;
  CHECKING.store(false, Ordering::SeqCst);
  result
}

async fn run_check(app: &AppHandle, automatic: bool) -> Result<Value, String> {
  let s = settings::get();
  let e = engine::get();
  let report = e
    .call("browsers.checkUpdates", json!({ "includePrerelease": s.include_prerelease }), Duration::from_secs(120))
    .await?;
  let _ = app.emit(UPDATES_EVENT, &report);
  if automatic && s.auto_update_browsers {
    for entry in report.as_array().into_iter().flatten() {
      let wanted = entry.get("updateAvailable").and_then(Value::as_bool).unwrap_or(false)
        && entry.get("newestInstalled").is_some_and(|v| !v.is_null());
      if !wanted {
        continue;
      }
      let engine_id = entry.get("engine").and_then(Value::as_str).unwrap_or_default();
      let id = entry.pointer("/latest/id").and_then(Value::as_str).unwrap_or_default();
      match e.call("browsers.install", json!({ "engine": engine_id, "id": id }), Duration::from_secs(120)).await {
        Ok(job) => {
          tracing::info!(engine = engine_id, version = id, "downloading browser update");
          if let Some(job_id) = job.get("jobId").and_then(Value::as_str) {
            AUTO_JOBS.lock().insert(job_id.to_string());
          }
        }
        Err(err) => tracing::warn!(engine = engine_id, "browser update download: {err}"),
      }
    }
  }
  Ok(report)
}

fn on_engine_event(app: &AppHandle, event: &Value) {
  if event.get("type").and_then(Value::as_str) != Some("browser-job") {
    return;
  }
  let phase = event.get("phase").and_then(Value::as_str).unwrap_or_default();
  if !matches!(phase, "done" | "error" | "cancelled") {
    return;
  }
  let job_id = event.get("jobId").and_then(Value::as_str).unwrap_or_default().to_string();
  let automatic = AUTO_JOBS.lock().remove(&job_id);
  if automatic && phase == "done" && settings::get().remove_old_browsers {
    let engine_id = event.get("engine").and_then(Value::as_str).unwrap_or_default().to_string();
    let keep = event.pointer("/installed/id").and_then(Value::as_str).unwrap_or_default().to_string();
    tauri::async_runtime::spawn(remove_older(engine_id, keep));
  }
  if RESTART_PENDING.load(Ordering::SeqCst) {
    restart_engine_when_idle(app.clone());
  }
}

/// Remove the builds of `engine_id` other than `keep` and the user's default.
async fn remove_older(engine_id: String, keep: String) {
  let e = engine::get();
  let pinned = settings::get().default_browser_versions.get(&engine_id).cloned();
  let Ok(Value::Array(items)) = e.call("browsers.installed", json!({ "engine": engine_id }), Duration::from_secs(60)).await
  else {
    return;
  };
  for item in items {
    let id = item.get("id").and_then(Value::as_str).unwrap_or_default();
    if id.is_empty() || id == keep || pinned.as_deref() == Some(id) {
      continue;
    }
    match e.call("browsers.remove", json!({ "engine": engine_id, "id": id }), Duration::from_secs(120)).await {
      Ok(_) => tracing::info!(engine = %engine_id, version = id, "removed replaced browser build"),
      Err(err) => tracing::warn!(engine = %engine_id, version = id, "could not remove old build: {err}"),
    }
  }
}

/// Restart the engine so it picks up changed settings, but not in the middle
/// of a download: then it waits for the download to end.
pub fn restart_engine_when_idle(app: AppHandle) {
  let _ = app;
  tauri::async_runtime::spawn(async move {
    let e = engine::get();
    if !e.status().running {
      RESTART_PENDING.store(false, Ordering::SeqCst);
      return;
    }
    let busy = match e.call("browsers.jobs", json!({}), Duration::from_secs(10)).await {
      Ok(Value::Array(jobs)) => !jobs.is_empty(),
      _ => false,
    };
    if busy {
      RESTART_PENDING.store(true, Ordering::SeqCst);
      return;
    }
    RESTART_PENDING.store(false, Ordering::SeqCst);
    if let Err(err) = e.restart().await {
      tracing::warn!("engine restart: {err}");
    }
  });
}
