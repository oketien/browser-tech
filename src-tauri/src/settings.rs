//! App settings: one JSON file, saved on every change.
//!
//! Unknown keys are kept, so a newer version's settings survive a downgrade,
//! and every field has a default, so an older file loads into a newer version.

use std::collections::BTreeMap;

use once_cell::sync::OnceCell;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::paths;

static SETTINGS: OnceCell<RwLock<Settings>> = OnceCell::new();

pub const DEFAULT_API_PORT: u16 = 50325;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
  System,
  Light,
  Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
  /// One of i18n::LANGUAGES ("vi", "en", "de"…). A fresh install starts in
  /// the system's (i18n::from_system); a file without one keeps "vi".
  pub language: String,
  pub theme: Theme,
  /// Accent colour as #rrggbb.
  pub accent_color: String,
  /// Interface zoom, 0.8 to 1.4.
  pub ui_scale: f64,
  pub sound_enabled: bool,
  /// 0.0 to 1.0.
  pub sound_volume: f64,
  /// Closing the window hides it to the tray instead of quitting.
  pub close_to_tray: bool,
  pub show_tray_icon: bool,
  pub launch_at_login: bool,
  /// Start hidden in the tray when launched at login.
  pub start_minimized: bool,
  pub check_updates_on_start: bool,
  /// Update feed (Tauri updater JSON). Empty: updates are off.
  pub update_endpoint: String,
  /// Minisign public key the update feed is signed with.
  pub update_pubkey: String,
  /// Action id -> key combo ("Mod+K"). Missing ids use the built-in default.
  pub shortcuts: BTreeMap<String, String>,
  pub onboarding_done: bool,
  pub dismissed_tips: Vec<String>,
  pub show_tips: bool,
  /// Version whose "what's new" the user last saw.
  pub last_seen_version: String,
  /// "info", "debug" or "trace".
  pub log_level: String,
  pub log_retention_days: u32,
  /// Ask which profile opens a link handed over by the OS.
  pub ask_profile_for_links: bool,
  /// Profile id that opens links without asking, when set.
  pub default_link_profile: Option<String>,
  pub sidebar_collapsed: bool,
  /// Engine a new profile gets: "camouwolf" (Chromium) or "camoucat" (Firefox).
  pub default_engine: String,
  /// Engine id -> installed version id new profiles use. Missing: the newest installed.
  pub default_browser_versions: BTreeMap<String, String>,
  /// Check the release feeds for new browser builds at start and daily.
  pub check_browser_updates: bool,
  /// Download a new build by itself when one appears.
  pub auto_update_browsers: bool,
  /// Offer prerelease (alpha / beta) builds.
  pub include_prerelease: bool,
  /// After an update, remove older builds no profile is pinned to.
  pub remove_old_browsers: bool,
  /// camoucore telemetry (api.camoufox.com). Off unless the user turns it on.
  pub telemetry_enabled: bool,
  /// Linux: a hidden Camouwolf runs headed on an Xvfb display of its own
  /// instead of Chromium's headless mode, which a page can sometimes tell.
  pub hidden_virtual_display: bool,
  /// GeoIP database source name; empty: camoucore's default.
  pub geoip_source: String,
  /// Refresh the GeoIP database when it is over a week old.
  pub auto_update_geoip: bool,
  /// Node.js the engine runs on; empty: bundled, then PATH.
  pub node_path: String,
  /// GitHub token for the release feeds (lifts the anonymous rate limit). Optional.
  pub github_token: String,
  /// Days a deleted profile stays in the trash (0: until emptied by hand).
  pub trash_retention_days: u32,
  /// How many profiles a bulk open starts at the same time.
  pub launch_parallel: u32,
  /// Launch guard: a profile that would browse from this machine's own IP
  /// (no proxy or VPN) does not open, unless it or its group allows a direct
  /// connection. Off by default: profiles made before it, and a first run
  /// with no proxies yet, keep opening as they did.
  pub require_proxy: bool,
  /// The local API (group I): off until the user turns it on.
  pub api_enabled: bool,
  pub api_port: u16,
  /// What a script sends to use the API; made when the API is first turned on.
  pub api_token: String,
  /// The MCP server at /mcp on the API, for AI agents (on with the API).
  pub mcp_enabled: bool,
  /// STUN server (host:port) the proxy check asks through each proxy to see
  /// whether it carries UDP; empty: the engine's public default.
  pub proxy_check_stun: String,
  /// Keys this version does not know, kept as they were.
  #[serde(flatten)]
  pub extra: BTreeMap<String, Value>,
}

impl Default for Settings {
  fn default() -> Self {
    Self {
      language: "vi".into(),
      theme: Theme::System,
      accent_color: DEFAULT_ACCENT.into(),
      ui_scale: 1.0,
      sound_enabled: true,
      sound_volume: 0.5,
      close_to_tray: true,
      show_tray_icon: true,
      launch_at_login: false,
      start_minimized: true,
      check_updates_on_start: true,
      update_endpoint: String::new(),
      update_pubkey: String::new(),
      shortcuts: BTreeMap::new(),
      onboarding_done: false,
      dismissed_tips: Vec::new(),
      show_tips: true,
      last_seen_version: String::new(),
      log_level: "info".into(),
      log_retention_days: 14,
      ask_profile_for_links: true,
      default_link_profile: None,
      sidebar_collapsed: false,
      default_engine: "camouwolf".into(),
      default_browser_versions: BTreeMap::new(),
      check_browser_updates: true,
      auto_update_browsers: false,
      include_prerelease: false,
      remove_old_browsers: false,
      telemetry_enabled: false,
      hidden_virtual_display: true,
      geoip_source: String::new(),
      auto_update_geoip: true,
      node_path: String::new(),
      github_token: String::new(),
      trash_retention_days: 30,
      launch_parallel: 3,
      require_proxy: false,
      api_enabled: false,
      api_port: DEFAULT_API_PORT,
      api_token: String::new(),
      mcp_enabled: true,
      proxy_check_stun: String::new(),
      extra: BTreeMap::new(),
    }
  }
}

impl Settings {
  fn sanitized(mut self) -> Self {
    // A tag from a script or a hand-edited file ("de-DE", "EN") becomes the
    // app's code; anything it does not speak, the default.
    self.language = crate::i18n::normalize(&self.language).unwrap_or(crate::i18n::DEFAULT).into();
    self.ui_scale = self.ui_scale.clamp(0.8, 1.4);
    self.sound_volume = self.sound_volume.clamp(0.0, 1.0);
    if !is_hex_color(&self.accent_color) {
      self.accent_color = Settings::default().accent_color;
    }
    if !matches!(self.default_engine.as_str(), "camouwolf" | "camoucat") {
      self.default_engine = "camouwolf".into();
    }
    if !matches!(self.log_level.as_str(), "info" | "debug" | "trace") {
      self.log_level = "info".into();
    }
    self.log_retention_days = self.log_retention_days.clamp(1, 365);
    self.trash_retention_days = self.trash_retention_days.min(3650);
    self.launch_parallel = self.launch_parallel.clamp(1, 10);
    if self.api_port < 1024 {
      self.api_port = DEFAULT_API_PORT;
    }
    self.proxy_check_stun = self.proxy_check_stun.trim().chars().take(255).collect();
    self
  }
}

fn is_hex_color(s: &str) -> bool {
  s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// The accent a new install starts with.
const DEFAULT_ACCENT: &str = "#2563eb";
/// The earlier default (purple). A file that still holds it never had an
/// accent picked, as the settings page no longer offers it: it takes the new one.
const OLD_DEFAULT_ACCENT: &str = "#6d5efc";

pub fn load() -> Settings {
  let path = &paths::get().settings_file;
  let mut reseal = false;
  let settings = match std::fs::read(path) {
    Ok(bytes) => match crate::vault::from_slice_sealed::<Settings>(&bytes, SECRET_FIELDS) {
      Ok((mut s, found)) => {
        reseal = found.plain > 0 && crate::vault::ready();
        if s.accent_color.eq_ignore_ascii_case(OLD_DEFAULT_ACCENT) {
          s.accent_color = DEFAULT_ACCENT.into();
        }
        s
      }
      Err(err) => {
        // Keep the unreadable file for inspection rather than overwrite it.
        let backup = path.with_extension(format!(
          "broken-{}.json",
          chrono::Local::now().format("%Y%m%d-%H%M%S")
        ));
        let _ = std::fs::copy(path, &backup);
        tracing::warn!(error = %err, backup = %backup.display(), "settings file unreadable, using defaults");
        Settings::default()
      }
    },
    // First start: speak the system's language when the app has it.
    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings { language: crate::i18n::system_language().into(), ..Settings::default() },
    Err(_) => Settings::default(),
  };
  let settings = settings.sanitized();
  SETTINGS.get_or_init(|| RwLock::new(settings.clone()));
  if reseal {
    // Tokens from before the vault: sealed now.
    let _ = save(&settings);
  }
  settings
}

pub fn get() -> Settings {
  SETTINGS.get().expect("settings::load runs at startup").read().clone()
}

/// Kept sealed in the file (see vault.rs).
const SECRET_FIELDS: &[&str] = &["githubToken", "apiToken"];

fn save(settings: &Settings) -> anyhow::Result<()> {
  let bytes = crate::vault::to_vec_sealed(settings, SECRET_FIELDS)?;
  paths::write_atomic(&paths::get().settings_file, &bytes)?;
  Ok(())
}

/// Merge `patch` (a partial settings object) into the settings and save.
/// Returns the settings before and after.
pub fn update(patch: Value) -> anyhow::Result<(Settings, Settings)> {
  let lock = SETTINGS.get().expect("settings::load runs at startup");
  let mut guard = lock.write();
  let before = guard.clone();
  let mut merged = serde_json::to_value(&*guard)?;
  merge(&mut merged, patch);
  let after: Settings = serde_json::from_value::<Settings>(merged)?.sanitized();
  save(&after)?;
  *guard = after.clone();
  Ok((before, after))
}

/// Shallow merge for top-level keys; objects one level down (`shortcuts`)
/// merge key by key, and a null value there removes the key.
fn merge(target: &mut Value, patch: Value) {
  let (Value::Object(target), Value::Object(patch)) = (target, patch) else {
    return;
  };
  for (key, value) in patch {
    match (target.get_mut(&key), value) {
      (Some(Value::Object(existing)), Value::Object(inner)) => {
        for (k, v) in inner {
          if v.is_null() {
            existing.remove(&k);
          } else {
            existing.insert(k, v);
          }
        }
      }
      (_, value) => {
        target.insert(key, value);
      }
    }
  }
}

pub fn reset() -> anyhow::Result<Settings> {
  let lock = SETTINGS.get().expect("settings::load runs at startup");
  let mut guard = lock.write();
  let fresh = Settings {
    onboarding_done: guard.onboarding_done,
    last_seen_version: guard.last_seen_version.clone(),
    ..Settings::default()
  };
  save(&fresh)?;
  *guard = fresh.clone();
  Ok(fresh)
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn merge_nested_objects_and_removes_nulls() {
    let mut target = json!({"a": 1, "shortcuts": {"x": "Mod+K", "y": "Mod+L"}});
    merge(&mut target, json!({"a": 2, "shortcuts": {"x": null, "z": "Mod+P"}}));
    assert_eq!(target, json!({"a": 2, "shortcuts": {"y": "Mod+L", "z": "Mod+P"}}));
  }

  #[test]
  fn unknown_keys_survive_a_round_trip() {
    let s: Settings = serde_json::from_value(json!({"futureKey": [1, 2], "theme": "dark"})).unwrap();
    assert_eq!(s.theme, Theme::Dark);
    let back = serde_json::to_value(&s).unwrap();
    assert_eq!(back["futureKey"], json!([1, 2]));
  }

  #[test]
  fn launch_guard_is_off_unless_turned_on() {
    // A settings file from before the guard opens profiles as it did.
    let old: Settings = serde_json::from_value(json!({ "theme": "dark" })).unwrap();
    assert!(!old.require_proxy);
    assert!(!Settings::default().require_proxy);
    let on: Settings = serde_json::from_value(json!({ "requireProxy": true })).unwrap();
    assert!(on.require_proxy);
    assert_eq!(serde_json::to_value(&on).unwrap()["requireProxy"], json!(true));
    // A patch from the window or a restored backup turns it on and off.
    let mut v = serde_json::to_value(Settings::default()).unwrap();
    merge(&mut v, json!({ "requireProxy": true }));
    assert!(serde_json::from_value::<Settings>(v).unwrap().require_proxy);
  }

  #[test]
  fn sanitize_clamps_and_repairs() {
    let s = Settings {
      language: "xx".into(),
      ui_scale: 9.0,
      accent_color: "red".into(),
      ..Settings::default()
    }
    .sanitized();
    assert_eq!(s.language, "vi");
    assert_eq!(s.ui_scale, 1.4);
    assert_eq!(s.accent_color, DEFAULT_ACCENT);
  }

  #[test]
  fn languages_old_and_new() {
    let lang = |v: Value| serde_json::from_value::<Settings>(v).unwrap().sanitized().language;
    // Files from before the nine new languages load as they were.
    assert_eq!(lang(json!({ "language": "vi" })), "vi");
    assert_eq!(lang(json!({ "language": "en" })), "en");
    // A file with no language at all is an old one: Vietnamese, not the system's.
    assert_eq!(lang(json!({ "theme": "dark" })), "vi");
    for code in crate::i18n::LANGUAGES {
      assert_eq!(lang(json!({ "language": code })), code);
    }
    // Tags from a script or a hand edit become the app's codes.
    assert_eq!(lang(json!({ "language": "de-DE" })), "de");
    assert_eq!(lang(json!({ "language": "PT_br" })), "pt");
    assert_eq!(lang(json!({ "language": "it" })), "vi");
  }
}
