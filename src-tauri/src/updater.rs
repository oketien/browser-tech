//! App self-update, through the Tauri updater with the feed and key from settings.

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::settings;

pub const PROGRESS_EVENT: &str = "update://progress";

static PENDING: Mutex<Option<Update>> = Mutex::new(None);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
  pub configured: bool,
  pub available: bool,
  pub current_version: String,
  pub version: Option<String>,
  pub notes: Option<String>,
  pub date: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
  pub downloaded: u64,
  pub total: Option<u64>,
  pub done: bool,
}

pub async fn check(app: &AppHandle) -> anyhow::Result<UpdateInfo> {
  let current_version = app.package_info().version.to_string();
  let s = settings::get();
  let endpoint = s.update_endpoint.trim().to_string();
  let pubkey = s.update_pubkey.trim().to_string();
  if endpoint.is_empty() || pubkey.is_empty() {
    return Ok(UpdateInfo {
      configured: false,
      available: false,
      current_version,
      version: None,
      notes: None,
      date: None,
    });
  }
  let updater = app
    .updater_builder()
    .endpoints(vec![endpoint.parse()?])?
    .pubkey(pubkey)
    .build()?;
  let update = updater.check().await?;
  let info = UpdateInfo {
    configured: true,
    available: update.is_some(),
    current_version,
    version: update.as_ref().map(|u| u.version.clone()),
    notes: update.as_ref().and_then(|u| u.body.clone()),
    date: update.as_ref().and_then(|u| u.date.map(|d| d.to_string())),
  };
  *PENDING.lock() = update;
  Ok(info)
}

/// Download and install the update found by the last check. The app restarts
/// afterwards (the frontend calls the process plugin's relaunch).
pub async fn install(app: &AppHandle) -> anyhow::Result<()> {
  let update = PENDING.lock().take().ok_or_else(|| anyhow::anyhow!("no update to install; check first"))?;
  let mut downloaded: u64 = 0;
  let progress_app = app.clone();
  let done_app = app.clone();
  update
    .download_and_install(
      move |chunk, total| {
        downloaded += chunk as u64;
        let _ = progress_app.emit(PROGRESS_EVENT, Progress { downloaded, total, done: false });
      },
      move || {
        let _ = done_app.emit(PROGRESS_EVENT, Progress { downloaded: 0, total: None, done: true });
      },
    )
    .await?;
  tracing::info!("update installed");
  Ok(())
}
