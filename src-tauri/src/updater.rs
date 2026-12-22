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
  /// What keeps updates off when not configured: "endpoint" (no feed) or
  /// "pubkey" (a feed but no key to check its signatures).
  pub missing: Option<&'static str>,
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

/// The feed and key a release build carries (release.yml sets them from the
/// repository), used while the settings name no feed of their own.
const BUILT_ENDPOINT: Option<&str> = option_env!("CAMOU_UPDATE_ENDPOINT");
const BUILT_PUBKEY: Option<&str> = option_env!("CAMOU_UPDATE_PUBKEY");

/// The feed and key to use: the settings' pair when they name a feed (a key
/// from elsewhere could never check it), otherwise the built-in pair.
fn feed(own_endpoint: &str, own_pubkey: &str, built: (Option<&str>, Option<&str>)) -> (String, String) {
  if !own_endpoint.trim().is_empty() {
    return (own_endpoint.trim().to_string(), own_pubkey.trim().to_string());
  }
  (built.0.unwrap_or("").trim().to_string(), built.1.unwrap_or("").trim().to_string())
}

/// The part of the feed that is missing, if any.
fn missing_part(endpoint: &str, pubkey: &str) -> Option<&'static str> {
  if endpoint.is_empty() {
    Some("endpoint")
  } else if pubkey.is_empty() {
    Some("pubkey")
  } else {
    None
  }
}

pub async fn check(app: &AppHandle) -> anyhow::Result<UpdateInfo> {
  let current_version = app.package_info().version.to_string();
  let s = settings::get();
  let (endpoint, pubkey) = feed(&s.update_endpoint, &s.update_pubkey, (BUILT_ENDPOINT, BUILT_PUBKEY));
  if let Some(missing) = missing_part(&endpoint, &pubkey) {
    return Ok(UpdateInfo {
      configured: false,
      missing: Some(missing),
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
    missing: None,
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

#[cfg(test)]
mod tests {
  use super::{feed, missing_part};

  #[test]
  fn says_which_part_of_the_feed_is_missing() {
    assert_eq!(missing_part("", ""), Some("endpoint"));
    assert_eq!(missing_part("", "KEY"), Some("endpoint"));
    assert_eq!(missing_part("https://mine/latest.json", ""), Some("pubkey"));
    assert_eq!(missing_part("https://mine/latest.json", "KEY"), None);
  }

  #[test]
  fn own_feed_wins_and_keeps_its_own_key() {
    let built = (Some("https://built/latest.json"), Some("BUILTKEY"));
    assert_eq!(feed(" https://mine/latest.json ", "MYKEY", built), ("https://mine/latest.json".into(), "MYKEY".into()));
    // A feed of one's own with no key stays unusable rather than borrowing ours.
    assert_eq!(feed("https://mine/latest.json", "", built), ("https://mine/latest.json".into(), String::new()));
  }

  #[test]
  fn built_feed_fills_in_when_settings_are_empty() {
    assert_eq!(feed("", "", (Some("https://built/latest.json"), Some("BUILTKEY"))), ("https://built/latest.json".into(), "BUILTKEY".into()));
    assert_eq!(feed("  ", "MYKEY", (None, None)), (String::new(), String::new()));
  }
}
