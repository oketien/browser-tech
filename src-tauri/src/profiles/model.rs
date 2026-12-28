//! What a profile is, on disk and over IPC.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const ENGINES: &[&str] = &["camouwolf", "camoucat"];
pub const OSES: &[&str] = &["windows", "macos", "linux"];
pub const PROXY_KINDS: &[&str] = &["none", "http", "https", "socks4", "socks5", "xray", "wireguard", "amneziawg"];
/// Kinds the engine runs a tunnel process for, from `config`.
pub const TUNNEL_KINDS: &[&str] = &["xray", "wireguard", "amneziawg"];
pub const CLEAR_KINDS: &[&str] = &["cookies", "history", "cache", "siteData", "sessions", "downloads"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxySettings {
  /// none, http, https, socks4, socks5, or a tunnel: xray (a vmess://,
  /// vless://, trojan://, ss:// or hysteria2:// link), wireguard or amneziawg (a .conf).
  pub kind: String,
  /// For a tunnel, the server it reaches (shown, not used to connect).
  pub host: String,
  pub port: u16,
  pub username: String,
  pub password: String,
  /// A tunnel's link or config.
  pub config: String,
  /// CA certificates (PEM) the browser trusts, e.g. of a proxy that inspects
  /// HTTPS. The profile's own: a library proxy does not replace them.
  pub certificates: Vec<String>,
  /// A proxy from the proxy library (group F); wins over the fields above,
  /// which keep a copy of it.
  pub proxy_id: Option<String>,
  /// Hosts that skip the proxy ("*.example.com", "10.0.0.5").
  pub bypass: Vec<String>,
  /// Change the exit every so many minutes while it runs (0: only by hand).
  pub rotate_every_min: u32,
  /// Rotate through the library's proxies of this group.
  pub rotate_group: Option<String>,
  /// Call the library proxy's change-IP link to rotate.
  pub rotate_link: bool,
}

impl ProxySettings {
  /// Has rotation of any kind been set up?
  pub fn rotates(&self) -> bool {
    self.rotate_group.as_deref().is_some_and(|g| !g.is_empty()) || self.rotate_link
  }
}

impl ProxySettings {
  #[allow(dead_code)] // the launcher (group E)
  pub fn is_set(&self) -> bool {
    self.proxy_id.is_some() || (self.kind != "none" && !self.kind.is_empty() && (!self.host.is_empty() || (self.is_tunnel() && !self.config.is_empty())))
  }

  pub fn is_tunnel(&self) -> bool {
    TUNNEL_KINDS.contains(&self.kind.as_str())
  }
}

/// A value taken from the proxy's IP (auto) or set by hand (manual).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoValue {
  pub mode: String,
  pub value: String,
}

impl Default for AutoValue {
  fn default() -> Self {
    Self { mode: "auto".into(), value: String::new() }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Geolocation {
  /// auto (from the IP), manual, or block (sites are refused).
  pub mode: String,
  pub latitude: f64,
  pub longitude: f64,
  pub accuracy: f64,
}

impl Default for Geolocation {
  fn default() -> Self {
    Self { mode: "auto".into(), latitude: 0.0, longitude: 0.0, accuracy: 100.0 }
  }
}

/// What to delete from the browser's data each time it closes.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ClearOnClose {
  pub cookies: bool,
  pub history: bool,
  pub cache: bool,
  pub site_data: bool,
  pub sessions: bool,
  pub downloads: bool,
}

impl ClearOnClose {
  #[allow(dead_code)] // the launcher (group E), after the browser closes
  pub fn kinds(&self) -> Vec<&'static str> {
    let mut out = Vec::new();
    for (on, kind) in [
      (self.cookies, "cookies"),
      (self.history, "history"),
      (self.cache, "cache"),
      (self.site_data, "siteData"),
      (self.sessions, "sessions"),
      (self.downloads, "downloads"),
    ] {
      if on {
        out.push(kind);
      }
    }
    out
  }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TotpEntry {
  pub id: String,
  pub label: String,
  pub issuer: String,
  /// Base32. Never sent to the window.
  pub secret: String,
  pub algorithm: String,
  pub digits: u32,
  pub period: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LockInfo {
  pub salt: String,
  pub check: String,
  pub hint: String,
  /// Keep the browser data encrypted while the profile is closed.
  pub encrypt_data: bool,
}

/// The parts of a profile a person chooses: what a create form, a template
/// and a bulk edit carry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileSettings {
  pub name: String,
  pub engine: String,
  /// An installed build id ("158.0.8127.36-1"); none: the engine's default.
  pub browser_version: Option<String>,
  /// auto, windows, macos or linux.
  pub os: String,
  pub group_id: Option<String>,
  pub tags: Vec<String>,
  pub status_id: Option<String>,
  pub notes: String,
  pub proxy: ProxySettings,
  pub locale: AutoValue,
  pub timezone: AutoValue,
  pub geolocation: Geolocation,
  pub start_urls: Vec<String>,
  /// Bounds for the fingerprint draw (screen, cpu, ...); group D fills this out.
  pub fingerprint_options: Value,
  pub ephemeral: bool,
  pub clear_on_close: ClearOnClose,
  /// Ids from the extension library (extensions.json); the group's come on top.
  pub extensions: Vec<String>,
  /// Meant to run without a proxy or VPN: the launch guard (Settings,
  /// `requireProxy`) lets it open on the machine's own IP.
  pub allow_direct: bool,
}

impl Default for ProfileSettings {
  fn default() -> Self {
    Self {
      name: String::new(),
      engine: "camouwolf".into(),
      browser_version: None,
      os: "auto".into(),
      group_id: None,
      tags: Vec::new(),
      status_id: None,
      notes: String::new(),
      proxy: ProxySettings { kind: "none".into(), ..Default::default() },
      locale: AutoValue::default(),
      timezone: AutoValue::default(),
      geolocation: Geolocation::default(),
      start_urls: Vec::new(),
      fingerprint_options: Value::Object(Default::default()),
      ephemeral: false,
      clear_on_close: ClearOnClose::default(),
      extensions: Vec::new(),
      allow_direct: false,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
  pub id: String,
  pub name: String,
  pub engine: String,
  pub browser_version: Option<String>,
  /// The OS the fingerprint claims.
  pub os: String,
  pub group_id: Option<String>,
  /// The sync team it belongs to (J2); none: this account's own.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub team: Option<String>,
  pub tags: Vec<String>,
  pub status_id: Option<String>,
  pub notes: String,
  pub proxy: ProxySettings,
  pub locale: AutoValue,
  pub timezone: AutoValue,
  pub geolocation: Geolocation,
  pub start_urls: Vec<String>,
  pub fingerprint_options: Value,
  pub ephemeral: bool,
  pub clear_on_close: ClearOnClose,
  pub extensions: Vec<String>,
  /// See ProfileSettings::allow_direct.
  pub allow_direct: bool,

  /// Summary of fingerprint.json (the engine writes the full record).
  pub fingerprint: Option<Value>,
  pub totp: Vec<TotpEntry>,
  pub lock: Option<LockInfo>,
  pub pinned: bool,
  /// Manual order in the list.
  pub order: f64,
  pub created_at: DateTime<Utc>,
  pub updated_at: DateTime<Utc>,
  pub last_opened_at: Option<DateTime<Utc>>,
  pub open_count: u64,
  pub run_seconds: u64,
  /// Requests and bytes the browser moved, over every run.
  pub traffic_requests: u64,
  pub traffic_bytes: u64,
  /// In the trash since.
  pub deleted_at: Option<DateTime<Utc>>,
  /// Engine the data folder was made by, when it was switched (18b).
  pub previous_engine: Option<String>,
  /// Keys this version does not know, kept as they were.
  #[serde(flatten)]
  pub extra: BTreeMap<String, Value>,
}

impl Default for Profile {
  fn default() -> Self {
    let now = Utc::now();
    let s = ProfileSettings::default();
    Self {
      id: String::new(),
      name: String::new(),
      engine: s.engine,
      browser_version: None,
      os: "windows".into(),
      group_id: None,
      team: None,
      tags: Vec::new(),
      status_id: None,
      notes: String::new(),
      proxy: s.proxy,
      locale: s.locale,
      timezone: s.timezone,
      geolocation: s.geolocation,
      start_urls: Vec::new(),
      fingerprint_options: s.fingerprint_options,
      ephemeral: false,
      clear_on_close: ClearOnClose::default(),
      extensions: Vec::new(),
      allow_direct: false,
      fingerprint: None,
      totp: Vec::new(),
      lock: None,
      pinned: false,
      order: 0.0,
      created_at: now,
      updated_at: now,
      last_opened_at: None,
      open_count: 0,
      run_seconds: 0,
      traffic_requests: 0,
      traffic_bytes: 0,
      deleted_at: None,
      previous_engine: None,
      extra: BTreeMap::new(),
    }
  }
}

/// Keys a patch from the window may not touch: they change only through
/// their own commands (lock, fingerprint, trash, engine switch).
pub const PROTECTED_KEYS: &[&str] = &[
  "id",
  "engine",
  "fingerprint",
  "totp",
  "lock",
  "createdAt",
  "updatedAt",
  "lastOpenedAt",
  "openCount",
  "runSeconds",
  "trafficRequests",
  "trafficBytes",
  "deletedAt",
  "previousEngine",
  "team",
];

/// Fields a locked profile hides until it is unlocked.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Secrets {
  pub proxy: ProxySettings,
  pub notes: String,
  pub totp: Vec<TotpEntry>,
  pub start_urls: Vec<String>,
}

impl Profile {
  pub fn apply_settings(&mut self, s: &ProfileSettings) {
    self.name = s.name.clone();
    self.engine = s.engine.clone();
    self.browser_version = s.browser_version.clone();
    self.group_id = s.group_id.clone();
    self.tags = s.tags.clone();
    self.status_id = s.status_id.clone();
    self.notes = s.notes.clone();
    self.proxy = s.proxy.clone();
    self.locale = s.locale.clone();
    self.timezone = s.timezone.clone();
    self.geolocation = s.geolocation.clone();
    self.start_urls = s.start_urls.clone();
    self.fingerprint_options = s.fingerprint_options.clone();
    self.ephemeral = s.ephemeral;
    self.clear_on_close = s.clear_on_close.clone();
    self.extensions = s.extensions.clone();
    self.allow_direct = s.allow_direct;
  }

  pub fn settings(&self) -> ProfileSettings {
    ProfileSettings {
      name: self.name.clone(),
      engine: self.engine.clone(),
      browser_version: self.browser_version.clone(),
      os: self.os.clone(),
      group_id: self.group_id.clone(),
      tags: self.tags.clone(),
      status_id: self.status_id.clone(),
      notes: self.notes.clone(),
      proxy: self.proxy.clone(),
      locale: self.locale.clone(),
      timezone: self.timezone.clone(),
      geolocation: self.geolocation.clone(),
      start_urls: self.start_urls.clone(),
      fingerprint_options: self.fingerprint_options.clone(),
      ephemeral: self.ephemeral,
      clear_on_close: self.clear_on_close.clone(),
      extensions: self.extensions.clone(),
      allow_direct: self.allow_direct,
    }
  }

  pub fn take_secrets(&mut self) -> Secrets {
    Secrets {
      proxy: std::mem::replace(&mut self.proxy, ProxySettings { kind: "none".into(), ..Default::default() }),
      notes: std::mem::take(&mut self.notes),
      totp: std::mem::take(&mut self.totp),
      start_urls: std::mem::take(&mut self.start_urls),
    }
  }

  #[allow(dead_code)] // the launcher (group E)
  pub fn secrets(&self) -> Secrets {
    Secrets { proxy: self.proxy.clone(), notes: self.notes.clone(), totp: self.totp.clone(), start_urls: self.start_urls.clone() }
  }

  pub fn put_secrets(&mut self, s: Secrets) {
    self.proxy = s.proxy;
    self.notes = s.notes;
    self.totp = s.totp;
    self.start_urls = s.start_urls;
  }
}

fn clip(s: &str, max: usize) -> String {
  s.chars().take(max).collect()
}

/// Make whatever arrived (a patch, an import, a hand-edited file) valid.
pub fn sanitize(p: &mut ProfileSettings) {
  p.name = clip(p.name.trim(), 200);
  if !ENGINES.contains(&p.engine.as_str()) {
    p.engine = "camouwolf".into();
  }
  if p.browser_version.as_deref().is_some_and(|v| v.is_empty() || !v.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))) {
    p.browser_version = None;
  }
  if p.os != "auto" && !OSES.contains(&p.os.as_str()) {
    p.os = "auto".into();
  }
  let mut tags: Vec<String> = Vec::new();
  for t in &p.tags {
    let t = clip(t.trim(), 50);
    if !t.is_empty() && !tags.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
      tags.push(t);
    }
  }
  p.tags = tags;
  p.notes = clip(&p.notes, 200_000);
  if !PROXY_KINDS.contains(&p.proxy.kind.as_str()) {
    p.proxy.kind = "none".into();
  }
  p.proxy.host = clip(p.proxy.host.trim(), 255);
  p.proxy.username = clip(&p.proxy.username, 255);
  p.proxy.password = clip(&p.proxy.password, 255);
  p.proxy.config = clip(p.proxy.config.trim(), 64 * 1024);
  p.proxy.certificates = p.proxy.certificates.iter().map(|c| clip(c.trim(), 64 * 1024)).filter(|c| !c.is_empty()).take(50).collect();
  p.proxy.bypass = p.proxy.bypass.iter().map(|h| clip(h.trim(), 255).to_lowercase()).filter(|h| !h.is_empty()).take(500).collect();
  p.proxy.rotate_every_min = p.proxy.rotate_every_min.min(24 * 60);
  for v in [&mut p.locale, &mut p.timezone] {
    if v.mode != "manual" {
      v.mode = "auto".into();
    }
    v.value = clip(v.value.trim(), 100);
  }
  let g = &mut p.geolocation;
  if !matches!(g.mode.as_str(), "auto" | "manual" | "block") {
    g.mode = "auto".into();
  }
  g.latitude = if g.latitude.is_finite() { g.latitude.clamp(-90.0, 90.0) } else { 0.0 };
  g.longitude = if g.longitude.is_finite() { g.longitude.clamp(-180.0, 180.0) } else { 0.0 };
  g.accuracy = if g.accuracy.is_finite() { g.accuracy.clamp(1.0, 100_000.0) } else { 100.0 };
  p.start_urls = p.start_urls.iter().map(|u| clip(u.trim(), 4096)).filter(|u| !u.is_empty()).take(50).collect();
  if !p.fingerprint_options.is_object() {
    p.fingerprint_options = Value::Object(Default::default());
  }
  if let Some(fo) = p.fingerprint_options.as_object_mut() {
    sanitize_fonts(fo);
    if fo.get("displayProfile").is_some_and(|v| !v.is_null()) && display_profile_of(&fo["displayProfile"]).is_none() {
      fo.remove("displayProfile");
    }
  }
}

/// The most fonts a profile adds, and the longest family name.
const MAX_FONTS: usize = 300;
/// The largest ICC profile a profile keeps (display profiles are a few KB;
/// ones with calibration curves some tens).
pub const MAX_ICC_BYTES: usize = 512 * 1024;

/// fingerprintOptions.fonts: family names, trimmed, each once.
fn sanitize_fonts(fo: &mut serde_json::Map<String, Value>) {
  let Some(list) = fo.get("fonts").and_then(Value::as_array) else {
    fo.remove("fonts");
    fo.remove("customFontsOnly");
    return;
  };
  let mut seen = std::collections::HashSet::new();
  let fonts: Vec<Value> = list
    .iter()
    .filter_map(Value::as_str)
    .map(|f| clip(f.trim(), 100))
    .filter(|f| !f.is_empty() && !f.chars().any(char::is_control) && seen.insert(f.to_lowercase()))
    .take(MAX_FONTS)
    .map(Value::String)
    .collect();
  if fonts.is_empty() {
    fo.remove("fonts");
    fo.remove("customFontsOnly");
  } else {
    fo.insert("fonts".into(), Value::Array(fonts));
  }
}

/// The ICC bytes of fingerprintOptions.displayProfile ({name, data: base64}),
/// if they are an ICC profile: its declared size fits and "acsp" is at 36.
pub fn display_profile_of(v: &Value) -> Option<Vec<u8>> {
  let data = v.get("data")?.as_str()?;
  if data.len() > MAX_ICC_BYTES * 4 / 3 + 4 {
    return None;
  }
  let bytes = data_encoding::BASE64.decode(data.as_bytes()).ok()?;
  let declared = u32::from_be_bytes(bytes.get(0..4)?.try_into().ok()?) as usize;
  (bytes.len() >= 128 && bytes.len() <= MAX_ICC_BYTES && &bytes[36..40] == b"acsp" && declared >= 128 && declared <= bytes.len()).then_some(bytes)
}

pub fn sanitize_profile(p: &mut Profile) {
  let mut s = p.settings();
  // The stored OS is the fingerprint's, never "auto".
  let os = p.os.clone();
  sanitize(&mut s);
  p.apply_settings(&s);
  p.os = if OSES.contains(&os.as_str()) { os } else { "windows".into() };
  if p.name.is_empty() {
    p.name = "Profile".into();
  }
  if !p.order.is_finite() {
    p.order = 0.0;
  }
}

pub fn valid_id(id: &str) -> bool {
  !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg(test)]
mod tests {
  use super::*;

  fn icc(len: usize, declared: u32) -> Vec<u8> {
    let mut b = vec![0u8; len];
    b[0..4].copy_from_slice(&declared.to_be_bytes());
    b[36..40].copy_from_slice(b"acsp");
    b
  }

  #[test]
  fn sanitize_keeps_fonts_and_an_icc_profile_only_when_valid() {
    let good = data_encoding::BASE64.encode(&icc(200, 200));
    let mut s = ProfileSettings {
      fingerprint_options: serde_json::json!({
        "fonts": [" Roboto ", "roboto", "", "Noto\nSans", 3, "Ubuntu"],
        "customFontsOnly": true,
        "displayProfile": { "name": "x.icc", "data": good },
      }),
      ..Default::default()
    };
    sanitize(&mut s);
    assert_eq!(s.fingerprint_options["fonts"], serde_json::json!(["Roboto", "Ubuntu"]));
    assert_eq!(s.fingerprint_options["customFontsOnly"], true);
    assert!(display_profile_of(&s.fingerprint_options["displayProfile"]).is_some());

    for bad in [
      data_encoding::BASE64.encode(b"not an icc profile at all"),
      data_encoding::BASE64.encode(&icc(200, 400)),
      data_encoding::BASE64.encode(&{ let mut b = icc(200, 200); b[36] = b'x'; b }),
      "%%%".to_string(),
    ] {
      let mut s = ProfileSettings {
        fingerprint_options: serde_json::json!({ "fonts": [], "customFontsOnly": true, "displayProfile": { "name": "x", "data": bad } }),
        ..Default::default()
      };
      sanitize(&mut s);
      assert_eq!(s.fingerprint_options, serde_json::json!({}), "{bad}");
    }
  }

  #[test]
  fn sanitize_repairs_bad_values() {
    let mut s = ProfileSettings {
      name: "  Shop  ".into(),
      engine: "netscape".into(),
      os: "beos".into(),
      tags: vec![" a ".into(), "A".into(), "".into(), "b".into()],
      browser_version: Some("../x".into()),
      ..Default::default()
    };
    s.proxy.kind = "ftp".into();
    s.geolocation.latitude = 400.0;
    s.geolocation.mode = "x".into();
    s.locale.mode = "weird".into();
    s.start_urls = vec!["  ".into(), " https://a ".into()];
    sanitize(&mut s);
    assert_eq!(s.name, "Shop");
    assert_eq!(s.engine, "camouwolf");
    assert_eq!(s.os, "auto");
    assert_eq!(s.tags, vec!["a", "b"]);
    assert_eq!(s.browser_version, None);
    assert_eq!(s.proxy.kind, "none");
    assert_eq!((s.geolocation.latitude, s.geolocation.mode.as_str()), (90.0, "auto"));
    assert_eq!(s.locale.mode, "auto");
    assert_eq!(s.start_urls, vec!["https://a"]);
  }

  #[test]
  fn unknown_keys_survive() {
    let p: Profile = serde_json::from_value(serde_json::json!({ "id": "x", "name": "n", "futureField": 7 })).unwrap();
    assert_eq!(p.extra.get("futureField"), Some(&serde_json::json!(7)));
    let back = serde_json::to_value(&p).unwrap();
    assert_eq!(back["futureField"], 7);
    assert_eq!(back["engine"], "camouwolf");
  }

  #[test]
  fn secrets_move_out_and_back() {
    let mut p = Profile { notes: "n".into(), start_urls: vec!["u".into()], ..Default::default() };
    p.proxy.host = "h".into();
    let s = p.take_secrets();
    assert!(p.notes.is_empty() && p.proxy.host.is_empty() && p.start_urls.is_empty());
    p.put_secrets(s);
    assert_eq!((p.notes.as_str(), p.proxy.host.as_str()), ("n", "h"));
  }
}
