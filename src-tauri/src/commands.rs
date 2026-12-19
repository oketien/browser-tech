//! Commands the frontend calls through `invoke`.

use std::sync::atomic::Ordering;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

use crate::{browser_updates, default_browser, diagnostics, engine, logging, paths, settings, tray, updater};

type CmdResult<T> = Result<T, String>;

pub(crate) fn err<E: std::fmt::Display>(e: E) -> String {
  let message = logging::redact(&e.to_string());
  tracing::warn!("command failed: {message}");
  message
}

pub const SETTINGS_EVENT: &str = "settings://changed";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
  pub name: String,
  pub version: String,
  pub os: String,
  pub arch: String,
  pub portable: bool,
  pub started_hidden: bool,
  pub paths: paths::AppPaths,
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
  AppInfo {
    name: app.package_info().name.clone(),
    version: app.package_info().version.to_string(),
    os: std::env::consts::OS.to_string(),
    arch: std::env::consts::ARCH.to_string(),
    portable: paths::get().portable,
    started_hidden: crate::STARTED_HIDDEN.load(Ordering::SeqCst),
    paths: paths::get().clone(),
  }
}

/// The window's first paint is done: show it, unless the app started hidden.
#[tauri::command]
pub fn frontend_ready(app: AppHandle) {
  crate::FRONTEND_READY.store(true, Ordering::SeqCst);
  if !crate::STARTED_HIDDEN.load(Ordering::SeqCst) || !crate::PENDING_LINKS.lock().is_empty() {
    tray::show_main_window(&app);
  }
}

#[tauri::command]
pub fn take_pending_links() -> Vec<String> {
  std::mem::take(&mut *crate::PENDING_LINKS.lock())
}

/// The local API: running or not, where, and why not.
#[tauri::command]
pub fn api_status() -> crate::api::Status {
  crate::api::status()
}

/// Where secrets are kept and whether they can be read (Settings → Security).
#[tauri::command]
pub fn vault_status() -> serde_json::Value {
  crate::vault::status()
}

/// A new vault key when the old one is gone; the window restarts the app.
#[tauri::command]
pub fn vault_reset() -> CmdResult<serde_json::Value> {
  crate::vault::reset().map_err(err)
}

#[tauri::command]
pub fn api_regenerate_token() -> CmdResult<settings::Settings> {
  crate::api::regenerate_token().map_err(err)
}

const SDK_PYTHON: &str = include_str!("../../sdk/python/camou_manager.py");
const SDK_NODE: &str = include_str!("../../sdk/node/camou-manager.mjs");
const SDK_NODE_TYPES: &str = include_str!("../../sdk/node/camou-manager.d.ts");

/// Saves an SDK file where the user chose (the Node one with its types beside it).
#[tauri::command]
pub fn api_save_sdk(kind: String, path: String) -> CmdResult<()> {
  let path = std::path::PathBuf::from(path);
  let write = |p: &std::path::Path, text: &str| std::fs::write(p, text).map_err(|e| err(format!("{}: {e}", p.display())));
  match kind.as_str() {
    "python" => write(&path, SDK_PYTHON),
    "node" => {
      write(&path, SDK_NODE)?;
      let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("camou-manager").to_string();
      write(&path.with_file_name(format!("{stem}.d.ts")), SDK_NODE_TYPES)
    }
    _ => Err(err(format!("unknown SDK {kind}"))),
  }
}

/// Where a script connects to a running profile.
#[tauri::command]
pub async fn profile_automation(id: String) -> CmdResult<serde_json::Value> {
  crate::profiles::launcher::automation(&id).await.map_err(err)
}

#[tauri::command]
pub fn get_settings() -> settings::Settings {
  settings::get()
}

#[tauri::command]
pub fn update_settings(app: AppHandle, patch: Value) -> CmdResult<settings::Settings> {
  let (before, after) = settings::update(patch).map_err(err)?;
  apply_side_effects(&app, &before, &after);
  let _ = app.emit(SETTINGS_EVENT, &after);
  crate::sync::changed();
  Ok(after)
}

/// Settings from sync: the same as a change made in the window.
pub fn apply_settings_patch(patch: Value) -> anyhow::Result<settings::Settings> {
  let (before, after) = settings::update(patch)?;
  if let Some(app) = crate::profiles::app() {
    apply_side_effects(app, &before, &after);
    let _ = app.emit(SETTINGS_EVENT, &after);
  }
  Ok(after)
}

#[tauri::command]
pub fn reset_settings(app: AppHandle) -> CmdResult<settings::Settings> {
  let before = settings::get();
  let after = settings::reset().map_err(err)?;
  apply_side_effects(&app, &before, &after);
  let _ = app.emit(SETTINGS_EVENT, &after);
  Ok(after)
}

fn apply_side_effects(app: &AppHandle, before: &settings::Settings, after: &settings::Settings) {
  if before.language != after.language {
    tray::refresh(app);
  }
  if before.show_tray_icon != after.show_tray_icon {
    if after.show_tray_icon {
      if let Err(e) = tray::create(app) {
        tracing::warn!("tray icon: {e}");
      }
    } else {
      tray::remove(app);
    }
  }
  if before.launch_at_login != after.launch_at_login {
    sync_autostart(app, after.launch_at_login);
  }
  if before.log_level != after.log_level {
    logging::set_level(&after.log_level);
  }
  if before.log_retention_days != after.log_retention_days {
    logging::prune(after.log_retention_days);
  }
  // The engine reads these when it starts: restart it once it is idle.
  if before.telemetry_enabled != after.telemetry_enabled
    || before.github_token != after.github_token
    || before.node_path != after.node_path
  {
    browser_updates::restart_engine_when_idle(app.clone());
  }
  if before.api_enabled != after.api_enabled || before.api_port != after.api_port || before.api_token != after.api_token {
    crate::api::apply();
  }
  if before.geoip_source != after.geoip_source && !after.geoip_source.is_empty() {
    let source = after.geoip_source.clone();
    tauri::async_runtime::spawn(async move {
      let r = engine::get()
        .call("geoip.activate", serde_json::json!({ "source": source }), std::time::Duration::from_secs(30))
        .await;
      if let Err(e) = r {
        tracing::warn!("GeoIP source switch: {e}");
      }
    });
  }
}

pub fn sync_autostart(app: &AppHandle, enabled: bool) {
  let launcher = app.autolaunch();
  let result = if enabled { launcher.enable() } else { launcher.disable() };
  match result {
    Ok(()) => tracing::info!(enabled, "launch at login updated"),
    Err(e) => tracing::warn!(enabled, "launch at login: {e}"),
  }
}

#[tauri::command]
pub fn autostart_enabled(app: AppHandle) -> bool {
  app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
pub fn log_entries() -> Vec<logging::LogEntry> {
  logging::live_entries()
}

#[tauri::command]
pub fn log_files() -> Vec<logging::LogFile> {
  logging::log_files()
}

#[tauri::command]
pub fn read_log_file(name: String, max_lines: Option<usize>) -> CmdResult<Vec<String>> {
  logging::read_log_file(&name, max_lines.unwrap_or(5000).min(50_000)).map_err(err)
}

#[tauri::command]
pub fn clear_logs() -> usize {
  let removed = logging::clear_files();
  tracing::info!(removed, "logs cleared");
  removed
}

#[tauri::command]
pub fn log_from_frontend(level: String, message: String) {
  logging::log_from_frontend(&level, &message);
}

#[tauri::command]
pub fn get_diagnostics(app: AppHandle) -> diagnostics::Diagnostics {
  diagnostics::collect(&app.package_info().version.to_string())
}

#[tauri::command]
pub async fn export_bug_report(app: AppHandle, path: String, note: Option<String>) -> CmdResult<()> {
  let version = app.package_info().version.to_string();
  tauri::async_runtime::spawn_blocking(move || {
    diagnostics::export_bug_report(std::path::Path::new(&path), &version, note.as_deref().unwrap_or(""))
  })
  .await
  .map_err(err)?
  .map_err(err)?;
  tracing::info!("bug report exported");
  Ok(())
}

/// Open one of the app's own folders in the file manager.
#[tauri::command]
pub fn open_app_folder(app: AppHandle, which: String) -> CmdResult<()> {
  let p = paths::get();
  let path = match which.as_str() {
    "data" => &p.root,
    "logs" => &p.logs_dir,
    "profiles" => &p.profiles_dir,
    "browsers" => &p.browsers_dir,
    _ => return Err("unknown folder".into()),
  };
  app.opener().open_path(path.display().to_string(), None::<&str>).map_err(err)
}

#[tauri::command]
pub fn default_browser_status() -> default_browser::DefaultBrowserStatus {
  default_browser::status()
}

#[tauri::command]
pub fn set_default_browser(enabled: bool) -> CmdResult<default_browser::DefaultBrowserStatus> {
  let result = if enabled { default_browser::set_default() } else { default_browser::unset_default() };
  let status = result.map_err(err)?;
  tracing::info!(enabled, is_default = status.is_default, "default browser changed");
  Ok(status)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> CmdResult<updater::UpdateInfo> {
  updater::check(&app).await.map_err(err)
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> CmdResult<()> {
  updater::install(&app).await.map_err(err)
}

#[tauri::command]
pub fn set_running_profiles(app: AppHandle, profiles: Vec<tray::RunningProfile>) {
  tray::set_running(&app, profiles);
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
  crate::quit(&app);
}

#[tauri::command]
pub fn show_window(app: AppHandle) {
  tray::show_main_window(&app);
}

#[tauri::command]
pub fn hide_window(app: AppHandle) {
  if let Some(w) = app.get_webview_window("main") {
    let _ = w.hide();
  }
}

/* ------------------------------------------------------------- engine */

/// Call a whitelisted engine method (browsers.*, geoip.*, engine.info).
#[tauri::command]
pub async fn engine_call(method: String, params: Option<Value>) -> CmdResult<Value> {
  let timeout = engine::allowed(&method).ok_or_else(|| format!("unknown engine method {method}"))?;
  engine::get()
    .call(&method, params.unwrap_or(Value::Object(Default::default())), timeout)
    .await
    .map_err(err)
}

#[tauri::command]
pub fn engine_status() -> engine::EngineStatus {
  engine::get().status()
}

#[tauri::command]
pub async fn engine_restart() -> CmdResult<engine::EngineStatus> {
  engine::get().restart().await.map_err(err)
}

/// Check every engine for a newer build now (the scheduler does it daily).
#[tauri::command]
pub async fn browsers_check_updates(app: AppHandle) -> CmdResult<Value> {
  browser_updates::check_now(&app, false).await.map_err(err)
}

/// Show a file or folder of ours in the system file manager.
#[tauri::command]
pub fn reveal_path(app: AppHandle, path: String) -> CmdResult<()> {
  let target = std::path::PathBuf::from(&path);
  let root = &paths::get().root;
  let inside = target.canonicalize().ok().zip(root.canonicalize().ok()).is_some_and(|(t, r)| t.starts_with(r));
  if !inside {
    return Err(err("only files of this app can be shown"));
  }
  app.opener().reveal_item_in_dir(&target).map_err(err)
}

/// Opens a file of this app (a run's screenshot) in the program the system uses for it.
#[tauri::command]
pub fn open_app_file(app: AppHandle, path: String) -> CmdResult<()> {
  let target = std::path::PathBuf::from(&path);
  let root = &paths::get().root;
  let inside = target.canonicalize().ok().zip(root.canonicalize().ok()).is_some_and(|(t, r)| t.starts_with(r));
  if !inside || !target.is_file() {
    return Err(err("only files of this app can be opened"));
  }
  app.opener().open_path(target.display().to_string(), None::<&str>).map_err(err)
}
