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
/// Settings the engine reads at start changed; it restarts once idle.
static RESTART_PENDING: AtomicBool = AtomicBool::new(false);
/// One restart decision at a time, so two changes in a row never restart at once.
static RESTART_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));
/// A task waits for the last open profile to close.
static WAITING_FOR_PROFILES: AtomicBool = AtomicBool::new(false);
const PROFILES_POLL: Duration = Duration::from_secs(2);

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
  if phase == "done" {
    let engine_id = event.get("engine").and_then(Value::as_str).unwrap_or_default().to_string();
    let keep = event.pointer("/installed/id").and_then(Value::as_str).unwrap_or_default().to_string();
    let remove = automatic && settings::get().remove_old_browsers;
    tauri::async_runtime::spawn(async move {
      if remove {
        remove_older(engine_id.clone(), keep).await;
      }
      refresh_fingerprints(&engine_id).await;
    });
  }
  let _ = app;
  if RESTART_PENDING.load(Ordering::SeqCst) {
    tauri::async_runtime::spawn(restart_if_pending());
  }
}

/// Remove the builds of `engine_id` that `keep` replaced, except the ones
/// still wanted: the user's default, builds profiles are set to use (an
/// anti-detect profile keeps its browser version on purpose), and builds a
/// browser runs from (the engine refuses those as well).
async fn remove_older(engine_id: String, keep: String) {
  let e = engine::get();
  let default = settings::get().default_browser_versions.get(&engine_id).cloned();
  let Ok(Value::Array(items)) = e.call("browsers.installed", json!({ "engine": engine_id }), Duration::from_secs(60)).await
  else {
    return;
  };
  for item in items {
    let id = item.get("id").and_then(Value::as_str).unwrap_or_default();
    if id.is_empty() || id == keep {
      continue;
    }
    let pinned_by = crate::profiles::using_build(&engine_id, id);
    let running = item.get("inUseBy").and_then(Value::as_array).map_or(0, Vec::len);
    if let Some(why) = kept_because(default.as_deref() == Some(id), &pinned_by, running) {
      tracing::info!(engine = %engine_id, version = id, "kept the replaced browser build: {why}");
      continue;
    }
    match e.call("browsers.remove", json!({ "engine": engine_id, "id": id }), Duration::from_secs(120)).await {
      Ok(_) => tracing::info!(engine = %engine_id, version = id, "removed replaced browser build"),
      Err(err) => tracing::warn!(engine = %engine_id, version = id, "could not remove old build: {err}"),
    }
  }
}

/// A build of `engine_id` came or went: its profiles may now open with
/// another one, whose version their user agent takes. Their summaries are
/// read again so the app shows what sites will get.
async fn refresh_fingerprints(engine_id: &str) {
  if engine_id.is_empty() {
    return;
  }
  let ids: Vec<String> = crate::profiles::list()
    .iter()
    .filter(|p| p.get("engine").and_then(Value::as_str) == Some(engine_id))
    .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
    .collect();
  for id in ids {
    if let Err(e) = crate::profiles::refresh_fingerprint(&id).await {
      tracing::warn!(%id, "could not read the fingerprint again after a browser change: {e:#}");
    }
  }
}

/// Why a replaced build is not removed, if it is still wanted.
fn kept_because(is_default: bool, pinned_by: &[String], running: usize) -> Option<String> {
  if is_default {
    Some("it is the default build".into())
  } else if !pinned_by.is_empty() {
    Some(format!("profiles are set to use it ({})", pinned_by.join(", ")))
  } else if running > 0 {
    Some(format!("{running} open profile(s) run on it"))
  } else {
    None
  }
}

/// Restart the engine so it picks up changed settings, once it is idle. Not
/// while a profile is open: the engine's exit would close every browser it
/// runs, so it waits until the last profile has closed. Not in the middle of
/// a download either: it waits for the download to end.
pub fn restart_engine_when_idle(app: AppHandle) {
  let _ = app;
  RESTART_PENDING.store(true, Ordering::SeqCst);
  tauri::async_runtime::spawn(restart_if_pending());
}

async fn restart_if_pending() {
  let _one = RESTART_LOCK.lock().await;
  if !RESTART_PENDING.load(Ordering::SeqCst) || crate::profiles::launcher::is_shutting_down() {
    return;
  }
  let e = engine::get();
  if !e.status().running {
    // Not started yet (or stopped): the next start reads the new settings.
    RESTART_PENDING.store(false, Ordering::SeqCst);
    return;
  }
  if crate::profiles::launcher::running_count() > 0 {
    wait_for_profiles();
    return;
  }
  let busy = match e.call("browsers.jobs", json!({}), Duration::from_secs(10)).await {
    Ok(Value::Array(jobs)) => !jobs.is_empty(),
    _ => false,
  };
  // Stays pending: the end of the download (on_engine_event) comes back here.
  if busy {
    return;
  }
  // A profile may have opened while the engine was asked.
  if crate::profiles::launcher::running_count() > 0 {
    wait_for_profiles();
    return;
  }
  RESTART_PENDING.store(false, Ordering::SeqCst);
  tracing::info!("restarting the engine for changed settings");
  if let Err(err) = e.restart().await {
    tracing::warn!("engine restart: {err}");
  }
}

/// Come back once no profile is open (one waiting task at most).
fn wait_for_profiles() {
  if WAITING_FOR_PROFILES.swap(true, Ordering::SeqCst) {
    return;
  }
  tracing::info!("settings changed: the engine restarts once no profile is open");
  tauri::async_runtime::spawn(async {
    while crate::profiles::launcher::running_count() > 0 {
      tokio::time::sleep(PROFILES_POLL).await;
    }
    WAITING_FOR_PROFILES.store(false, Ordering::SeqCst);
    restart_if_pending().await;
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn replaced_builds_still_wanted_are_kept() {
    assert_eq!(kept_because(false, &[], 0), None);
    assert!(kept_because(true, &[], 0).is_some());
    assert_eq!(kept_because(false, &["Shop 1".into()], 0).as_deref(), Some("profiles are set to use it (Shop 1)"));
    assert!(kept_because(false, &[], 1).is_some());
  }
}
